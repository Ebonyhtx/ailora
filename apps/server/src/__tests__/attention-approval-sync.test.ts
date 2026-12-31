import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HumanCheckpointRequestSchema } from '@ailora/protocol';
import { ApprovalGate, CheckpointStore } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { AuthAndPairingService, createInteractionApp } from '../interaction/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate } from '../steward/index.js';

const NOW_ISO = '2026-12-30T10:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-attention-approval-sync-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const auth = new AuthAndPairingService(db);
  const creds = auth.issueDeviceCredentials({ name: 'Sync Test CLI', platform: 'cli' });
  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  const checkpointStore = new CheckpointStore(db);
  const attentionGate = new AttentionGate(db, { dataDir: dir });
  let flushed = 0;

  const { app } = createInteractionApp({
    db,
    auth,
    wsHub: {
      flushPendingEvents() {
        flushed += 1;
      },
    } as never,
    router: { setRuntimeContext() {} } as never,
    runStore,
    approvalGate,
    steward: {} as never,
    projector: {} as never,
    attentionGate,
    gateway: {
      deleteEphemeralSecret() {
        return true;
      },
    } as never,
    dataDir: dir,
  });

  const headers = {
    authorization: `Bearer ${creds.deviceToken}`,
    'content-type': 'application/json',
  };

  function seedRun(
    id: string,
    status: 'awaiting_approval' | 'awaiting_user' | 'running' = 'running',
  ) {
    db.prepare(
      `INSERT INTO runs (
         id, thread_id, mode, title, status, durability,
         max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id,
         created_at, updated_at, recovery_state_json
       ) VALUES (?, 'thread_main', 'react', ?, ?, 'async', 12, 1.0, 60000, ?, ?, ?, ?, '{}')`,
    ).run(id, `任务 ${id}`, status, `idem_${id}`, `tr_${id}`, NOW_ISO, NOW_ISO);
  }

  function insertCardMessage(input: {
    readonly id: string;
    readonly runId: string;
    readonly payload: Record<string, unknown>;
  }) {
    db.prepare(
      `INSERT INTO messages (
         id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
       ) VALUES (?, 'thread_main', 'card', ?, NULL, ?, 1, ?)`,
    ).run(input.id, JSON.stringify({ id: input.id, ...input.payload }), input.runId, NOW_ISO);
  }

  function getAttentionRow(id: string) {
    return db
      .prepare('SELECT id, resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
      .get(id) as
      { id: string; resolved_at: string | null; suppressed_reason: string | null } | undefined;
  }

  return {
    db,
    app,
    headers,
    deviceId: creds.deviceId,
    runStore,
    approvalGate,
    checkpointStore,
    attentionGate,
    seedRun,
    insertCardMessage,
    getAttentionRow,
    getFlushedCount: () => flushed,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('ADR-0117 approval & checkpoint attention_queue sync', () => {
  it('immediately resolves linked attention_queue rows when approvals are approved, denied, changes_requested, or revoked without touching unrelated rows', async () => {
    const h = createHarness();
    try {
      const futureIso = new Date(Date.now() + 15 * 60_000).toISOString();

      // 1. Approved approval: resolves heartbeat, card_message_id, card $.attention_id, and run_id approval rows;
      //    preserves unrelated run_alert (handoff) on same run and other pending approval rows.
      h.seedRun('run_apr_approve', 'awaiting_approval');
      const aprApprove = h.approvalGate.createPendingApproval({
        runId: 'run_apr_approve',
        cardMessageId: 'msg_apr_approve',
        connector: 'email',
        destination: 'alice@example.com',
        useCase: 'send_email',
        impactSummary: '发送确认邮件给 Alice',
        scope: 'once',
        riskTier: 'medium',
        expiresAt: futureIso,
      });
      const attApproveHeartbeat = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: aprApprove.id,
        title: '等待你确认：发送确认邮件给 Alice',
        urgency: 0.9,
        actionability: 0.92,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${aprApprove.id}`,
        nowIso: NOW_ISO,
      });
      const attApproveCard = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'msg_apr_approve',
        title: '卡片关联确认',
        urgency: 0.85,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: 'test:apr_card_ref',
        nowIso: NOW_ISO,
      });
      const attApproveJsonRef = h.attentionGate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'opaque_card_link',
        title: '卡片 content_json attention_id',
        urgency: 0.7,
        actionability: 0.8,
        requiresExplicitApproval: true,
        dedupeKey: 'test:apr_json_ref',
        nowIso: NOW_ISO,
      });
      const attApproveRunRef = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'run_apr_approve',
        title: '运行级待确认',
        urgency: 0.8,
        actionability: 0.85,
        requiresExplicitApproval: true,
        dedupeKey: 'test:apr_run_ref',
        nowIso: NOW_ISO,
      });
      const attUnrelatedHandoff = h.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_apr_approve',
        title: '有结果待呈现：无关交接提醒',
        urgency: 0.62,
        actionability: 0.66,
        dedupeKey: 'heartbeat:handoff:hnd_keep_unrelated',
        nowIso: NOW_ISO,
      });
      h.insertCardMessage({
        id: 'msg_apr_approve',
        runId: 'run_apr_approve',
        payload: {
          kind: 'approval',
          approval_id: aprApprove.id,
          attention_id: attApproveJsonRef.id,
          status: 'pending',
        },
      });

      // Another unrelated pending approval that MUST stay untouched
      h.seedRun('run_apr_other', 'awaiting_approval');
      const aprOther = h.approvalGate.createPendingApproval({
        runId: 'run_apr_other',
        cardMessageId: 'msg_apr_other',
        connector: 'http',
        destination: 'example.org',
        useCase: 'worker_web_fetch',
        impactSummary: '访问外部站点',
        scope: 'once',
        riskTier: 'low',
        expiresAt: futureIso,
      });
      const attOtherPending = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: aprOther.id,
        title: '等待你确认：访问外部站点',
        urgency: 0.88,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${aprOther.id}`,
        nowIso: NOW_ISO,
      });

      const approveRes = await h.app.request(`/api/approvals/${aprApprove.id}/decide`, {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(approveRes.status).toBe(200);
      for (const id of [
        attApproveHeartbeat.id,
        attApproveCard.id,
        attApproveJsonRef.id,
        attApproveRunRef.id,
      ]) {
        const row = h.getAttentionRow(id);
        expect(row?.resolved_at).toBeTruthy();
        expect(row?.suppressed_reason).toBe('approved');
      }
      expect(h.getAttentionRow(attUnrelatedHandoff.id)?.resolved_at).toBeNull();
      expect(h.getAttentionRow(attOtherPending.id)?.resolved_at).toBeNull();

      // 2. Denied approval
      h.seedRun('run_apr_deny', 'awaiting_approval');
      const aprDeny = h.approvalGate.createPendingApproval({
        runId: 'run_apr_deny',
        cardMessageId: 'msg_apr_deny',
        connector: 'email',
        destination: 'bob@example.com',
        useCase: 'send_email',
        impactSummary: '发邮件给 Bob',
        scope: 'once',
        riskTier: 'medium',
        expiresAt: futureIso,
      });
      const attDeny = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: aprDeny.id,
        title: '等待你确认：发邮件给 Bob',
        urgency: 0.9,
        actionability: 0.92,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${aprDeny.id}`,
        nowIso: NOW_ISO,
      });
      const denyRes = await h.app.request(`/api/approvals/${aprDeny.id}/decide`, {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({ decision: 'denied' }),
      });
      expect(denyRes.status).toBe(200);
      expect(h.getAttentionRow(attDeny.id)).toMatchObject({
        suppressed_reason: 'denied',
      });
      expect(h.getAttentionRow(attDeny.id)?.resolved_at).toBeTruthy();

      // 3. changes_requested approval
      h.seedRun('run_apr_changes', 'awaiting_approval');
      const aprChanges = h.approvalGate.createPendingApproval({
        runId: 'run_apr_changes',
        cardMessageId: 'msg_apr_changes',
        connector: 'email',
        destination: 'carol@example.com',
        useCase: 'send_email',
        impactSummary: '发邮件给 Carol',
        scope: 'once',
        riskTier: 'medium',
        expiresAt: futureIso,
      });
      const attChanges = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: aprChanges.id,
        title: '等待你确认：发邮件给 Carol',
        urgency: 0.9,
        actionability: 0.92,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${aprChanges.id}`,
        nowIso: NOW_ISO,
      });
      const changesRes = await h.app.request(`/api/approvals/${aprChanges.id}/decide`, {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({ decision: 'changes_requested', comment: '改成更简短的版本' }),
      });
      expect(changesRes.status).toBe(200);
      expect(h.getAttentionRow(attChanges.id)?.resolved_at).toBeTruthy();
      expect(h.getAttentionRow(attChanges.id)?.suppressed_reason).toBe('changes_requested');

      // 4. Revoked approval
      const revokeRes = await h.app.request(`/api/approvals/${aprOther.id}/revoke`, {
        method: 'POST',
        headers: h.headers,
      });
      expect(revokeRes.status).toBe(200);
      expect(h.getAttentionRow(attOtherPending.id)?.resolved_at).toBeTruthy();
      expect(h.getAttentionRow(attOtherPending.id)?.suppressed_reason).toBe('revoked');

      // 5. Expired approval decided/dismissed cleans up its stale attention row
      h.seedRun('run_apr_expired', 'awaiting_approval');
      const pastCreatedMs = Date.parse('2026-01-01T00:00:00.000Z');
      const pastExpiresIso = '2026-01-01T00:05:00.000Z';
      const aprExpired = h.approvalGate.createPendingApproval({
        runId: 'run_apr_expired',
        cardMessageId: 'msg_apr_expired',
        connector: 'http',
        destination: 'expired.example',
        useCase: 'worker_web_fetch',
        impactSummary: '已过期请求',
        scope: 'once',
        riskTier: 'low',
        expiresAt: pastExpiresIso,
        nowMs: pastCreatedMs,
      });
      const attExpired = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: aprExpired.id,
        title: '等待你确认：已过期请求',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${aprExpired.id}`,
        nowIso: NOW_ISO,
      });
      const expiredDecideRes = await h.app.request(`/api/approvals/${aprExpired.id}/decide`, {
        method: 'POST',
        headers: h.headers,
        body: JSON.stringify({ decision: 'approve' }),
      });
      expect(expiredDecideRes.status).toBeGreaterThanOrEqual(400);
      expect(h.getAttentionRow(attExpired.id)?.resolved_at).toBeTruthy();
      expect(h.getAttentionRow(attExpired.id)?.suppressed_reason).toBe('expired');

      // 6. Dismissing an expired approval resolves any dangling open attention row
      h.seedRun('run_apr_dismiss', 'awaiting_approval');
      const aprDismiss = h.approvalGate.createPendingApproval({
        runId: 'run_apr_dismiss',
        cardMessageId: 'msg_apr_dismiss',
        connector: 'http',
        destination: 'dismiss.example',
        useCase: 'worker_web_fetch',
        impactSummary: '待忽略的已过期请求',
        scope: 'once',
        riskTier: 'low',
        expiresAt: pastExpiresIso,
        nowMs: pastCreatedMs,
      });
      const attDismiss = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: aprDismiss.id,
        title: '等待你确认：待忽略的已过期请求',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${aprDismiss.id}`,
        nowIso: NOW_ISO,
      });
      const dismissRes = await h.app.request(`/api/approvals/${aprDismiss.id}/dismiss`, {
        method: 'POST',
        headers: h.headers,
      });
      expect(dismissRes.status).toBe(200);
      expect(h.getAttentionRow(attDismiss.id)?.resolved_at).toBeTruthy();
      expect(h.getAttentionRow(attDismiss.id)?.suppressed_reason).toBe('dismissed');
    } finally {
      h.cleanup();
    }
  });

  it('immediately resolves linked attention_queue rows when human checkpoints are approved, changes_requested, or rejected', async () => {
    const h = createHarness();
    try {
      // 1. Approved checkpoint
      h.seedRun('run_cp_approve', 'awaiting_user');
      const cpApprove = h.checkpointStore.createPendingWithCard({
        runId: 'run_cp_approve',
        threadId: 'thread_main',
        cardMessageId: 'msg_cp_approve',
        request: HumanCheckpointRequestSchema.parse({
          kind: 'plan',
          title: '确认执行计划',
          prompt: '是否按此方案继续？',
        }),
        nowMs: NOW_MS,
      });
      const attCpHeartbeat = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: cpApprove.checkpoint.id,
        title: '等待你确认：确认执行计划',
        urgency: 0.84,
        actionability: 0.88,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:checkpoint:${cpApprove.checkpoint.id}`,
        nowIso: NOW_ISO,
      });
      const attCpAwaitingRun = h.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_cp_approve',
        title: '有一项任务在等你：任务 run_cp_approve',
        urgency: 0.8,
        actionability: 0.84,
        dedupeKey: 'heartbeat:awaiting_run:run_cp_approve',
        nowIso: NOW_ISO,
      });
      const attCpCardAttention = h.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'cp_card_custom_ref',
        title: '卡片关联检查点提醒',
        urgency: 0.8,
        actionability: 0.8,
        dedupeKey: 'test:cp_card_att',
        nowIso: NOW_ISO,
      });
      const attCpUnrelatedHandoff = h.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_cp_approve',
        title: '有结果待呈现：检查点无关交接',
        urgency: 0.62,
        actionability: 0.66,
        dedupeKey: 'heartbeat:handoff:hnd_cp_unrelated',
        nowIso: NOW_ISO,
      });
      // Inject attention_id into the checkpoint card message JSON
      const rawCard = h.db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get('msg_cp_approve') as { content_json: string };
      h.db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
        JSON.stringify({
          ...(JSON.parse(rawCard.content_json) as Record<string, unknown>),
          attention_id: attCpCardAttention.id,
        }),
        'msg_cp_approve',
      );

      const approveCpRes = await h.app.request(
        `/api/checkpoints/${cpApprove.checkpoint.id}/decide`,
        {
          method: 'POST',
          headers: h.headers,
          body: JSON.stringify({ decision: 'approved' }),
        },
      );
      expect(approveCpRes.status).toBe(200);
      for (const id of [attCpHeartbeat.id, attCpAwaitingRun.id, attCpCardAttention.id]) {
        expect(h.getAttentionRow(id)?.resolved_at).toBeTruthy();
        expect(h.getAttentionRow(id)?.suppressed_reason).toBe('approved');
      }
      expect(h.getAttentionRow(attCpUnrelatedHandoff.id)?.resolved_at).toBeNull();

      // 2. changes_requested checkpoint
      h.seedRun('run_cp_changes', 'awaiting_user');
      const cpChanges = h.checkpointStore.createPendingWithCard({
        runId: 'run_cp_changes',
        threadId: 'thread_main',
        cardMessageId: 'msg_cp_changes',
        request: HumanCheckpointRequestSchema.parse({
          kind: 'aesthetic',
          title: '确认配色方向',
          prompt: '这版配色合适吗？',
        }),
        nowMs: NOW_MS,
      });
      const attCpChanges = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: cpChanges.checkpoint.id,
        title: '等待你确认：确认配色方向',
        urgency: 0.84,
        actionability: 0.88,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:checkpoint:${cpChanges.checkpoint.id}`,
        nowIso: NOW_ISO,
      });
      const changesCpRes = await h.app.request(
        `/api/checkpoints/${cpChanges.checkpoint.id}/decide`,
        {
          method: 'POST',
          headers: h.headers,
          body: JSON.stringify({ decision: 'changes_requested', comment: '更柔和一点' }),
        },
      );
      expect(changesCpRes.status).toBe(200);
      expect(h.getAttentionRow(attCpChanges.id)?.resolved_at).toBeTruthy();
      expect(h.getAttentionRow(attCpChanges.id)?.suppressed_reason).toBe('changes_requested');

      // 3. rejected checkpoint also resolves sibling pending checkpoints cancelled on the same run
      h.seedRun('run_cp_reject', 'awaiting_user');
      const cpRejectPrimary = h.checkpointStore.createPendingWithCard({
        runId: 'run_cp_reject',
        threadId: 'thread_main',
        cardMessageId: 'msg_cp_reject_1',
        request: HumanCheckpointRequestSchema.parse({
          checkpoint_key: 'step_1',
          kind: 'direction',
          title: '确认方向 A',
          prompt: '走方向 A 吗？',
        }),
        nowMs: NOW_MS,
      });
      const cpRejectSibling = h.checkpointStore.createPendingWithCard({
        runId: 'run_cp_reject',
        threadId: 'thread_main',
        cardMessageId: 'msg_cp_reject_2',
        request: HumanCheckpointRequestSchema.parse({
          checkpoint_key: 'step_2',
          kind: 'delivery',
          title: '确认方向 B',
          prompt: '走方向 B 吗？',
        }),
        nowMs: NOW_MS + 1000,
      });
      const attRejectPrimary = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: cpRejectPrimary.checkpoint.id,
        title: '等待你确认：确认方向 A',
        urgency: 0.84,
        actionability: 0.88,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:checkpoint:${cpRejectPrimary.checkpoint.id}`,
        nowIso: NOW_ISO,
      });
      const attRejectSibling = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: cpRejectSibling.checkpoint.id,
        title: '等待你确认：确认方向 B',
        urgency: 0.84,
        actionability: 0.88,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:checkpoint:${cpRejectSibling.checkpoint.id}`,
        nowIso: NOW_ISO,
      });
      const rejectCpRes = await h.app.request(
        `/api/checkpoints/${cpRejectPrimary.checkpoint.id}/decide`,
        {
          method: 'POST',
          headers: h.headers,
          body: JSON.stringify({ decision: 'rejected' }),
        },
      );
      expect(rejectCpRes.status).toBe(200);
      expect(h.getAttentionRow(attRejectPrimary.id)?.resolved_at).toBeTruthy();
      expect(h.getAttentionRow(attRejectPrimary.id)?.suppressed_reason).toBe('rejected');
      expect(h.getAttentionRow(attRejectSibling.id)?.resolved_at).toBeTruthy();
      expect(h.getAttentionRow(attRejectSibling.id)?.suppressed_reason).toBe('rejected');
    } finally {
      h.cleanup();
    }
  });

  it('allows dismissUnread to clear orphan/historical kind=approval rows while strictly protecting truly pending approvals and checkpoints', () => {
    const h = createHarness();
    try {
      const futureIso = '2027-01-01T00:00:00.000Z';

      // A. Orphan kind='approval' row with NO matching row in approvals or human_checkpoints
      const orphanApproval = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'apr_missing_orphan',
        title: '孤儿审批提醒',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: 'heartbeat:approval:apr_missing_orphan',
        nowIso: NOW_ISO,
      });

      // B. Historical kind='approval' row linked to an ALREADY approved approval
      h.seedRun('run_hist_apr', 'running');
      const historicalApr = h.approvalGate.createPendingApproval({
        runId: 'run_hist_apr',
        cardMessageId: 'msg_hist_apr',
        connector: 'http',
        destination: 'docs.example',
        useCase: 'worker_web_fetch',
        impactSummary: '已处理的旧审批',
        scope: 'once',
        riskTier: 'low',
        expiresAt: futureIso,
        nowMs: NOW_MS,
      });
      h.approvalGate.decideApproval(
        historicalApr.id,
        { decision: 'approve', decided_by_device_id: h.deviceId },
        { nowMs: NOW_MS + 1000 },
      );
      const historicalAprAttention = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: historicalApr.id,
        title: '历史审批残留',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${historicalApr.id}`,
        nowIso: NOW_ISO,
      });

      // C. Historical kind='approval' row linked to an ALREADY approved checkpoint
      h.seedRun('run_hist_cp', 'running');
      const historicalCp = h.checkpointStore.createPendingWithCard({
        runId: 'run_hist_cp',
        threadId: 'thread_main',
        cardMessageId: 'msg_hist_cp',
        request: HumanCheckpointRequestSchema.parse({
          kind: 'plan',
          title: '已确认旧检查点',
          prompt: '确认吗？',
        }),
        nowMs: NOW_MS,
      });
      h.checkpointStore.applyDecision({
        checkpoint: historicalCp.checkpoint,
        status: 'approved',
        decisionComment: null,
        decidedByDeviceId: h.deviceId,
        nowMs: NOW_MS + 1000,
      });
      const historicalCpAttention = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: historicalCp.checkpoint.id,
        title: '历史检查点残留',
        urgency: 0.85,
        actionability: 0.85,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:checkpoint:${historicalCp.checkpoint.id}`,
        nowIso: NOW_ISO,
      });

      // D. Truly PENDING approval (must remain STRICTLY PROTECTED across id, run_id, card_message_id, dedupe_key, and $.attention_id)
      h.seedRun('run_active_apr', 'awaiting_approval');
      const pendingApr = h.approvalGate.createPendingApproval({
        runId: 'run_active_apr',
        cardMessageId: 'msg_active_apr',
        connector: 'email',
        destination: 'vip@example.com',
        useCase: 'send_email',
        impactSummary: '待审批外发邮件',
        scope: 'once',
        riskTier: 'high',
        expiresAt: futureIso,
        nowMs: NOW_MS,
      });
      const pendingAprById = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: pendingApr.id,
        title: '活跃审批按 approval_id',
        urgency: 0.95,
        actionability: 0.95,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${pendingApr.id}`,
        nowIso: NOW_ISO,
      });
      const pendingAprByRun = h.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_active_apr',
        title: '活跃审批按 run_id',
        urgency: 0.9,
        actionability: 0.9,
        dedupeKey: 'test:pending_apr_run',
        nowIso: NOW_ISO,
      });
      const pendingAprByDedupeOnly = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'custom_alias_ref',
        title: '活跃审批仅靠 dedupe_key',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${pendingApr.id}`,
        nowIso: NOW_ISO,
      });
      expect(pendingAprByDedupeOnly.id).toBe(pendingAprById.id); // deduped onto pendingAprById
      const pendingAprByJson = h.attentionGate.evaluateAndEnqueue({
        kind: 'digest',
        refId: 'opaque_pending_apr_json',
        title: '活跃审批按卡片 attention_id',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: 'test:pending_apr_json',
        nowIso: NOW_ISO,
      });
      h.insertCardMessage({
        id: 'msg_active_apr',
        runId: 'run_active_apr',
        payload: {
          kind: 'approval',
          approval_id: pendingApr.id,
          attention_id: pendingAprByJson.id,
          status: 'pending',
        },
      });

      // E. Truly PENDING human checkpoint (must remain STRICTLY PROTECTED)
      h.seedRun('run_active_cp', 'awaiting_user');
      const pendingCp = h.checkpointStore.createPendingWithCard({
        runId: 'run_active_cp',
        threadId: 'thread_main',
        cardMessageId: 'msg_active_cp',
        request: HumanCheckpointRequestSchema.parse({
          kind: 'delivery',
          title: '活跃交付检查点',
          prompt: '确认交付吗？',
        }),
        nowMs: NOW_MS,
      });
      const pendingCpById = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: pendingCp.checkpoint.id,
        title: '活跃检查点按 checkpoint_id',
        urgency: 0.92,
        actionability: 0.92,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:checkpoint:${pendingCp.checkpoint.id}`,
        nowIso: NOW_ISO,
      });
      const pendingCpByRun = h.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'run_active_cp',
        title: '活跃检查点按 run_id',
        urgency: 0.9,
        actionability: 0.9,
        dedupeKey: 'heartbeat:awaiting_run:run_active_cp',
        nowIso: NOW_ISO,
      });

      const protectedIds = [
        pendingAprById.id,
        pendingAprByRun.id,
        pendingAprByJson.id,
        pendingCpById.id,
        pendingCpByRun.id,
      ];

      // Single-item dismissal of every truly pending item MUST be a complete no-op
      for (const id of protectedIds) {
        const res = h.attentionGate.dismissUnread({ id }, '2026-12-30T10:05:00.000Z');
        expect(res).toEqual({ dismissed: 0, dismissed_ids: [] });
        expect(h.getAttentionRow(id)?.resolved_at).toBeNull();
      }

      // Single-item dismissal of orphan kind='approval' succeeds cleanly
      const orphanDismiss = h.attentionGate.dismissUnread(
        { id: orphanApproval.id },
        '2026-12-30T10:06:00.000Z',
      );
      expect(orphanDismiss).toEqual({
        dismissed: 1,
        dismissed_ids: [orphanApproval.id],
      });
      expect(h.getAttentionRow(orphanApproval.id)?.resolved_at).toBe('2026-12-30T10:06:00.000Z');

      // dismissUnread({ all: true }) dismisses ONLY historical/orphan rows and leaves ALL pending rows intact
      const allDismiss = h.attentionGate.dismissUnread({ all: true }, '2026-12-30T10:07:00.000Z');
      expect(allDismiss.dismissed).toBe(2);
      expect(allDismiss.dismissed_ids).toEqual(
        expect.arrayContaining([historicalAprAttention.id, historicalCpAttention.id]),
      );
      expect(h.getAttentionRow(historicalAprAttention.id)?.resolved_at).toBe(
        '2026-12-30T10:07:00.000Z',
      );
      expect(h.getAttentionRow(historicalCpAttention.id)?.resolved_at).toBe(
        '2026-12-30T10:07:00.000Z',
      );
      for (const id of protectedIds) {
        expect(h.getAttentionRow(id)?.resolved_at).toBeNull();
      }
    } finally {
      h.cleanup();
    }
  });

  it('scopes AttentionGate.resolveAttention({ refId, kind }) with AND rather than OR so sibling kind rows are preserved', () => {
    const h = createHarness();
    try {
      const target = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'apr_target',
        title: '目标审批',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: 'test:and_target',
        nowIso: NOW_ISO,
      });
      const sibling = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'apr_sibling',
        title: '另一个审批',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: 'test:and_sibling',
        nowIso: NOW_ISO,
      });
      const sameRefDifferentKind = h.attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: 'apr_target',
        title: '同 ref 但不同 kind',
        urgency: 0.7,
        actionability: 0.7,
        dedupeKey: 'test:and_diff_kind',
        nowIso: NOW_ISO,
      });

      const resolved = h.attentionGate.resolveAttention(
        { refId: 'apr_target', kind: 'approval' },
        '2026-12-30T10:10:00.000Z',
        'approved',
      );
      expect(resolved).toBe(1);
      expect(h.getAttentionRow(target.id)?.resolved_at).toBe('2026-12-30T10:10:00.000Z');
      expect(h.getAttentionRow(sibling.id)?.resolved_at).toBeNull();
      expect(h.getAttentionRow(sameRefDifferentKind.id)?.resolved_at).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('keeps run-scoped approval attention untouched on /reissue when the new reissued approval is pending while resolving the old expired approval reminder', async () => {
    const h = createHarness();
    try {
      h.seedRun('run_reissue_sync', 'awaiting_approval');
      const pastCreatedMs = Date.parse('2026-01-01T00:00:00.000Z');
      const pastExpiresIso = '2026-01-01T00:05:00.000Z';
      const oldApr = h.approvalGate.createPendingApproval({
        runId: 'run_reissue_sync',
        cardMessageId: 'msg_reissue_old',
        connector: 'http',
        destination: 'reissue.example',
        useCase: 'worker_web_fetch',
        impactSummary: '需要重发的确认',
        scope: 'once',
        riskTier: 'low',
        expiresAt: pastExpiresIso,
        nowMs: pastCreatedMs,
      });
      h.insertCardMessage({
        id: 'msg_reissue_old',
        runId: 'run_reissue_sync',
        payload: { kind: 'approval', approval_id: oldApr.id, status: 'pending' },
      });
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO run_checkpoints (
               checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
             ) VALUES ('chk_reissue_1', 'run_reissue_sync', NULL, 1, 'async', ?, 'awaiting_approval', ?)`,
          )
          .run(JSON.stringify({ awaiting: 'approval', approval_id: oldApr.id }), NOW_ISO);
      });

      const oldApprovalAtt = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: oldApr.id,
        title: '旧审批提醒',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: `heartbeat:approval:${oldApr.id}`,
        nowIso: NOW_ISO,
      });
      const runApprovalAtt = h.attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: 'run_reissue_sync',
        title: '任务仍在等待确认',
        urgency: 0.85,
        actionability: 0.85,
        requiresExplicitApproval: true,
        dedupeKey: 'test:reissue_run_att',
        nowIso: NOW_ISO,
      });

      const reissueRes = await h.app.request(`/api/approvals/${oldApr.id}/reissue`, {
        method: 'POST',
        headers: h.headers,
      });
      expect(reissueRes.status).toBe(200);
      expect(h.getAttentionRow(oldApprovalAtt.id)?.resolved_at).toBeTruthy();
      expect(h.getAttentionRow(oldApprovalAtt.id)?.suppressed_reason).toBe('reissued');
      // Because a new pending approval exists for run_reissue_sync, the run-scoped approval reminder stays open & protected.
      expect(h.getAttentionRow(runApprovalAtt.id)?.resolved_at).toBeNull();
      expect(
        h.attentionGate.dismissUnread({ id: runApprovalAtt.id }, '2026-12-30T10:15:00.000Z')
          .dismissed,
      ).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

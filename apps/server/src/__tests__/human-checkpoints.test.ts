import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  HumanCheckpointRequestSchema,
  canonicalSpendFingerprint,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  ApprovalGate,
  AutonomyGrantStore,
  CheckpointStore,
  PreapprovalStore,
  buildPaymentApprovalRequest,
  buildSpendCheckpointRequest,
  enrichCheckpointRecordForDisplay,
  writeApprovalCardInTx,
  type SpendPaymentContext,
} from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  AuthAndPairingService,
  createInteractionApp,
  decideHumanCheckpoint,
  dismissExpiredApproval,
  reissueExpiredApproval,
} from '../interaction/index.js';
import { RunStore, createSqliteFallbackDeskBridge } from '../orchestrator/index.js';
import { runNightlyHousekeeping } from '../steward/housekeeping.js';
import { normalizeWorkerCheckpointRequest } from '../worker/checkpoint-evidence.js';

const T0 = Date.parse('2026-12-17T10:00:00.000Z');

function insertDevice(db: ReturnType<typeof openAiloraDatabase>, id = 'dev_test'): void {
  const nowIso = new Date(T0).toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES (?, 'Test Device', 'web', 'pub', ?, ?, ?)`,
  ).run(id, `hash_${id}`, nowIso, nowIso);
}

function insertRun(
  db: ReturnType<typeof openAiloraDatabase>,
  id: string,
  status = 'running',
  recoveryState?: Record<string, unknown>,
): void {
  const nowIso = new Date(T0).toISOString();
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, mode, title, status, durability,
       max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id,
       created_at, updated_at, recovery_state_json
     ) VALUES (?, 'thread_main', 'react', ?, ?, 'async', 12, 1.0, 60000, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    `任务 ${id}`,
    status,
    `idem_${id}`,
    `tr_${id}`,
    nowIso,
    nowIso,
    recoveryState ? JSON.stringify(recoveryState) : '{}',
  );
}

function baseRequest(overrides: Record<string, unknown> = {}) {
  return HumanCheckpointRequestSchema.parse({
    kind: 'plan',
    title: '确认方案',
    prompt: '按这个方案继续吗？',
    ...overrides,
  });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-checkpoint-test-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  insertDevice(db);
  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  const checkpointStore = new CheckpointStore(db);
  const preapprovalStore = new PreapprovalStore(db);
  const authorizer = new ActionAuthorizer({ approvalGate, preapprovalStore });
  return {
    dir,
    db,
    runStore,
    approvalGate,
    checkpointStore,
    preapprovalStore,
    authorizer,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makePending(
  h: ReturnType<typeof setup>,
  input: {
    runId: string;
    cardMessageId: string;
    request?: ReturnType<typeof baseRequest>;
    paymentRequest?: ReturnType<typeof buildPaymentApprovalRequest>;
    mergedPayment?: boolean;
    nowMs?: number;
  },
) {
  return h.checkpointStore.createPendingWithCard({
    runId: input.runId,
    threadId: 'thread_main',
    cardMessageId: input.cardMessageId,
    request: input.request ?? baseRequest(),
    ...(input.paymentRequest ? { paymentRequest: input.paymentRequest } : {}),
    ...(input.mergedPayment ? { mergedPayment: true } : {}),
    nowMs: input.nowMs ?? T0,
  });
}

function cardPayload(
  db: ReturnType<typeof openAiloraDatabase>,
  cardMessageId: string,
): Record<string, unknown> {
  const row = db.prepare('SELECT content_json FROM messages WHERE id = ?').get(cardMessageId) as
    { content_json: string } | undefined;
  return JSON.parse(row?.content_json ?? '{}') as Record<string, unknown>;
}

describe('ADR-0050 worker evidence normalization and checkpoint requests', () => {
  it('validates paths, publishes media into run-scoped library, scrubs text, and enforces spend fields', () => {
    const h = setup();
    try {
      insertRun(h.db, 'run_ck');
      insertRun(h.db, 'run_other');
      const workspace = join(h.dir, 'tasks', 'run_ck');
      mkdirSync(workspace, { recursive: true });
      const png = Buffer.alloc(33);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      png.writeUInt32BE(13, 8);
      png.write('IHDR', 12, 'latin1');
      png.writeUInt32BE(64, 16);
      png.writeUInt32BE(32, 20);
      png[24] = 8;
      png[25] = 6;
      writeFileSync(join(workspace, 'preview.png'), png);
      const wav = Buffer.alloc(44 + 16000);
      wav.write('RIFF', 0, 'latin1');
      wav.writeUInt32LE(36 + 16000, 4);
      wav.write('WAVE', 8, 'latin1');
      wav.write('fmt ', 12, 'latin1');
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(8000, 24);
      wav.writeUInt32LE(16000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36, 'latin1');
      wav.writeUInt32LE(16000, 40);
      writeFileSync(join(workspace, 'clip.wav'), wav);
      const deskBridge = createSqliteFallbackDeskBridge(h.db, h.dir, () => {});
      const params = {
        db: h.db,
        dataDir: h.dir,
        workspaceSubdir: 'tasks/run_ck',
        runId: 'run_ck',
        deskBridge,
      };

      const ok = normalizeWorkerCheckpointRequest(
        {
          checkpoint_key: 'design',
          kind: 'aesthetic',
          title: '选一个封面方向',
          prompt: '左边和右边你更喜欢哪一版？',
          evidence: [
            { kind: 'image', title: '方案 A', path_ref: 'preview.png' },
            { kind: 'text', title: '备注', text: `卡号 4111 1111 1111 1111 ${'长'.repeat(2500)}` },
            { kind: 'link', title: '参考链接', path_ref: 'https://example.com/ref' },
            { kind: 'audio', title: '试听', path_ref: 'clip.wav' },
          ],
        },
        params,
      );
      expect(ok.ok).toBe(true);
      if (!ok.ok) throw new Error('expected normalized request');
      expect(ok.request.kind).toBe('aesthetic');
      expect(ok.request.evidence).toHaveLength(4);
      const image = ok.request.evidence[0]!;
      expect(image.kind).toBe('image');
      expect(image.mime_type).toBe('image/png');
      expect(image.bytes).toBe(png.byteLength);
      expect(image.width).toBe(64);
      expect(image.height).toBe(32);
      const audio = ok.request.evidence[3]!;
      expect(audio.kind).toBe('audio');
      expect(audio.mime_type).toBe('audio/wav');
      expect(audio.duration_ms).toBe(1000);
      expect(image.library_item_id).toMatch(/^lib_/);
      expect(image.path_ref).toBe('tasks/run_ck/preview.png');
      const lib = h.db
        .prepare('SELECT source_run_id, mime_type, bytes FROM library_items WHERE id = ?')
        .get(image.library_item_id!) as { source_run_id: string; mime_type: string; bytes: number };
      expect(lib).toMatchObject({
        source_run_id: 'run_ck',
        mime_type: 'image/png',
        bytes: png.byteLength,
      });
      const textEvidence = ok.request.evidence[1]!;
      expect(textEvidence.kind).toBe('text');
      expect(textEvidence.text?.length).toBe(2000);
      expect(textEvidence.text).not.toContain('4111');
      expect(textEvidence.text).toContain('[已隐去]');

      // Re-running normalization reuses the same published Collection item idempotently.
      const again = normalizeWorkerCheckpointRequest(
        {
          kind: 'aesthetic',
          title: '再看一次',
          prompt: '同一张图',
          evidence: [{ kind: 'image', title: '方案 A', path_ref: 'preview.png' }],
        },
        params,
      );
      expect(again.ok).toBe(true);
      if (again.ok) {
        expect(again.request.evidence[0]?.library_item_id).toBe(image.library_item_id);
      }

      for (const bad of [
        { path_ref: '../outside.png' },
        { path_ref: 'tasks/run_other/preview.png' },
        { path_ref: 'missing.png' },
      ]) {
        const res = normalizeWorkerCheckpointRequest(
          {
            kind: 'aesthetic',
            title: '坏路径',
            prompt: '坏路径',
            evidence: [{ kind: 'image', title: 'x', ...bad }],
          },
          params,
        );
        expect(res.ok).toBe(false);
      }
      const wrongKind = normalizeWorkerCheckpointRequest(
        {
          kind: 'aesthetic',
          title: '类型不符',
          prompt: '类型不符',
          evidence: [{ kind: 'pdf', title: 'x', path_ref: 'preview.png' }],
        },
        params,
      );
      expect(wrongKind.ok).toBe(false);

      // Cross-run library items are rejected.
      const otherLibId = 'lib_other_run';
      h.db
        .prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, 'run_other', 'other', 'media', 'image/png', 'hash_other', 'library/other.png', 10, '[]', ?)`,
        )
        .run(otherLibId, new Date(T0).toISOString());
      const crossRun = normalizeWorkerCheckpointRequest(
        {
          kind: 'aesthetic',
          title: '跨任务',
          prompt: '跨任务',
          evidence: [{ kind: 'image', title: 'x', library_item_id: otherLibId }],
        },
        params,
      );
      expect(crossRun.ok).toBe(false);

      // >12 evidence items, unsafe link, and spend validation errors fail closed.
      const tooMany = normalizeWorkerCheckpointRequest(
        {
          kind: 'plan',
          title: '太多',
          prompt: '太多',
          evidence: Array.from({ length: 13 }, (_, i) => ({
            kind: 'text',
            title: `t${i}`,
            text: 'x',
          })),
        },
        params,
      );
      expect(tooMany.ok).toBe(false);
      const badLink = normalizeWorkerCheckpointRequest(
        {
          kind: 'plan',
          title: '坏链接',
          prompt: '坏链接',
          evidence: [{ kind: 'link', title: 'x', path_ref: 'file:///etc/passwd' }],
        },
        params,
      );
      expect(badLink.ok).toBe(false);
      const missingQuote = normalizeWorkerCheckpointRequest(
        {
          kind: 'spend',
          title: '购买',
          prompt: '确认购买吗？',
          spend: { amount: 12.5, currency: 'usd' },
        },
        params,
      );
      expect(missingQuote.ok).toBe(false);
      const validSpend = normalizeWorkerCheckpointRequest(
        {
          kind: 'spend',
          title: '购买',
          prompt: '确认购买吗？',
          spend: {
            amount: 12.5,
            currency: 'usd',
            quote_ref: 'quote-123',
            balance_text: '页面显示余额 $50 token=abcdef123456',
          },
        },
        params,
      );
      expect(validSpend.ok).toBe(true);
      if (validSpend.ok) {
        expect(validSpend.request.spend?.currency).toBe('USD');
        expect(validSpend.request.spend?.balance_text).not.toContain('abcdef123456');
      }
      const spendKindMismatch = normalizeWorkerCheckpointRequest(
        {
          kind: 'plan',
          title: 'x',
          prompt: 'x',
          spend: { amount: 1, currency: 'USD', quote_ref: 'q' },
        },
        params,
      );
      expect(spendKindMismatch.ok).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0050 checkpoint decisions, recovery, and run cancellation', () => {
  it('approves/changes/rejects durably with progress, steer, interrupted recovery, and stop cancellation', () => {
    const h = setup();
    try {
      const progressNotes: Array<Record<string, unknown>> = [];
      const cancelledRuns: Array<{ runId: string; reason?: string }> = [];
      let resumedCount = 0;
      const deps = {
        db: h.db,
        runStore: h.runStore,
        approvalGate: h.approvalGate,
        progress: {
          note: (note: Record<string, unknown>) => {
            progressNotes.push(note);
          },
        } as never,
        onRunResumed: () => {
          resumedCount += 1;
        },
        onRunCancelled: (runId: string, reason?: string) => {
          cancelledRuns.push({ runId, ...(reason ? { reason } : {}) });
        },
        wsHub: { flushPendingEvents() {} },
      };

      // Approved
      insertRun(h.db, 'run_cp1');
      h.runStore.transitionRun('run_cp1', 'awaiting_user', { reason: 'test' });
      const cp1 = makePending(h, { runId: 'run_cp1', cardMessageId: 'msg_cp1' });
      const approved = decideHumanCheckpoint(deps, {
        checkpointId: cp1.checkpoint.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
        nowMs: T0,
      });
      expect(approved.checkpoint.status).toBe('approved');
      expect(approved.run.status).toBe('running');
      expect(approved.run.lease_owner).toBe('resume_pending');
      expect(cardPayload(h.db, 'msg_cp1')['status']).toBe('approved');
      expect(
        h.runStore.getLatestCheckpoint<Record<string, unknown>>('run_cp1')?.state,
      ).toMatchObject({
        checkpoint_decision: { checkpoint_id: cp1.checkpoint.id, decision: 'approved' },
      });
      expect(progressNotes.at(-1)).toMatchObject({
        state: 'working',
        reason: 'checkpoint_approved',
      });
      expect(resumedCount).toBe(1);
      expect(() =>
        decideHumanCheckpoint(deps, {
          checkpointId: cp1.checkpoint.id,
          decision: { decision: 'approved' },
          actorDeviceId: 'dev_test',
          nowMs: T0 + 1000,
        }),
      ).toThrowError(/already approved/);

      // changes_requested queues a durable steer and keeps the run alive.
      insertRun(h.db, 'run_cp2');
      h.runStore.transitionRun('run_cp2', 'awaiting_user', { reason: 'test' });
      const cp2 = makePending(h, { runId: 'run_cp2', cardMessageId: 'msg_cp2' });
      decideHumanCheckpoint(deps, {
        checkpointId: cp2.checkpoint.id,
        decision: { decision: 'changes_requested', comment: '把标题改短一点' },
        actorDeviceId: 'dev_test',
        nowMs: T0 + 2000,
      });
      const steer = h.db
        .prepare(
          "SELECT payload_json FROM router_signals WHERE run_id = 'run_cp2' AND signal_type = 'worker.steer'",
        )
        .get() as { payload_json: string };
      const steerPayload = JSON.parse(steer.payload_json) as Record<string, unknown>;
      expect(String(steerPayload['instruction'])).toContain('把标题改短一点');
      expect(steerPayload['via']).toBe('checkpoint_changes_requested');
      const cp2Row = h.checkpointStore.getById(cp2.checkpoint.id);
      expect(cp2Row?.status).toBe('changes_requested');
      expect(cp2Row?.decision_comment).toBe('把标题改短一点');
      expect(h.runStore.getRunById('run_cp2')?.status).toBe('running');

      // Rejected cancels the run, cancels other pending cards, and never invokes run resume.
      insertRun(h.db, 'run_cp3');
      h.runStore.transitionRun('run_cp3', 'awaiting_user', { reason: 'test' });
      const cp3 = makePending(h, { runId: 'run_cp3', cardMessageId: 'msg_cp3' });
      const beforeResume = resumedCount;
      const rejected = decideHumanCheckpoint(deps, {
        checkpointId: cp3.checkpoint.id,
        decision: { decision: 'rejected' },
        actorDeviceId: 'dev_test',
        nowMs: T0 + 3000,
      });
      expect(rejected.checkpoint.status).toBe('rejected');
      expect(rejected.run.status).toBe('cancelled');
      expect(resumedCount).toBe(beforeResume);
      expect(progressNotes.at(-1)).toMatchObject({
        state: 'idle',
        reason: 'checkpoint_rejected',
        terminal: true,
      });
      expect(cancelledRuns).toContainEqual({ runId: 'run_cp3', reason: 'checkpoint_rejected' });

      // Startup recovery interrupts awaiting_user but keeps the pending checkpoint decidable.
      insertRun(h.db, 'run_cp4');
      h.runStore.transitionRun('run_cp4', 'awaiting_user', { reason: 'test' });
      const cp4 = makePending(h, { runId: 'run_cp4', cardMessageId: 'msg_cp4' });
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `UPDATE runs SET status = 'interrupted', recovery_state_json = ? WHERE id = 'run_cp4'`,
          )
          .run(
            JSON.stringify({
              previous_status: 'awaiting_user',
              reason: 'startup_restart',
              interrupted_at: new Date(T0).toISOString(),
            }),
          );
      });
      const recovered = decideHumanCheckpoint(deps, {
        checkpointId: cp4.checkpoint.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
        nowMs: T0 + 4000,
      });
      expect(recovered.run.status).toBe('running');
      expect(JSON.parse(recovered.run.recovery_state_json ?? '{}')).toMatchObject({
        previous_status: 'awaiting_user',
      });
      expect(JSON.parse(recovered.run.recovery_state_json ?? '{}').resumed_at).toBeDefined();

      // Stopping a run cancels its pending checkpoint and hides the card.
      insertRun(h.db, 'run_cp5');
      const cp5 = makePending(h, { runId: 'run_cp5', cardMessageId: 'msg_cp5' });
      const stopped = h.runStore.requestExplicitStop('run_cp5', new Date(T0 + 5000).toISOString());
      expect(stopped.status).toBe('cancelled');
      expect(h.checkpointStore.getById(cp5.checkpoint.id)?.status).toBe('cancelled');
      expect(cardPayload(h.db, 'msg_cp5')['status']).toBe('cancelled');
      expect(h.checkpointStore.hasPendingForRun('run_cp5')).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0050 spend hard gate and D12 merged checkpoint/payment binding', () => {
  const context: SpendPaymentContext = {
    connector: 'browser',
    destination: 'shop.example.com',
    use_case: 'browser_purchase',
    impact_summary: '确认支付 $12.5 给 Bookshop',
  };
  const facts = { amount: 12.5, currency: 'USD', target: 'Bookshop' };

  it('blocks spend without an approved spend checkpoint, keeps payment approval red line, and consumes both once', () => {
    const h = setup();
    try {
      insertRun(h.db, 'run_spend');
      const requestBase = {
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        run_id: 'run_spend',
        risk_tier: 'high' as const,
        impact_summary: context.impact_summary,
        spend: facts,
        nowMs: T0,
      };
      const missing = (() => {
        try {
          h.authorizer.authorize(requestBase);
          return null;
        } catch (err) {
          return err as AiloraError;
        }
      })();
      expect(missing?.code).toBe('ERR_HUMAN_CHECKPOINT_REQUIRED');
      const details = missing?.details ?? {};
      const cpReq = details['checkpoint_request'] as Record<string, unknown>;
      expect(cpReq['kind']).toBe('spend');
      expect(cpReq['spend']).toEqual(facts);
      expect(details['merge_payment']).toBe(true);
      expect(details['spend_fingerprint']).toBe(canonicalSpendFingerprint(facts));
      expect((details['payment_request'] as Record<string, unknown>)['risk_tier']).toBe('high');
      expect((details['payment_request'] as Record<string, unknown>)['allowed_scopes']).toEqual([
        'once',
      ]);
      expect(
        h.db.prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE run_id = 'run_spend'").get(),
      ).toEqual({ cnt: 0 });

      // A pre-existing payment approval without spend checkpoint is never enough.
      insertRun(h.db, 'run_pay_only');
      const payOnly = h.approvalGate.createPendingApproval({
        runId: 'run_pay_only',
        cardMessageId: 'msg_pay_only',
        connector: 'browser',
        destination: 'shop.example.com',
        useCase: 'browser_purchase',
        impactSummary: context.impact_summary,
        scope: 'once',
        riskTier: 'high',
        nowMs: T0,
      });
      h.approvalGate.decideApproval(
        payOnly.id,
        { decision: 'approve', decided_by_device_id: 'dev_test' },
        { nowMs: T0 + 500 },
      );
      expect(() =>
        h.authorizer.authorize({
          ...requestBase,
          run_id: 'run_pay_only',
          nowMs: T0 + 1000,
        }),
      ).toThrowError(/human spend checkpoint/i);
      expect(h.approvalGate.getById(payOnly.id)?.consumed_at).toBeNull();

      // Spend-only checkpoint still requires payment approval, then consumes both atomically.
      const spendRequest = buildSpendCheckpointRequest(facts, {
        impactSummary: context.impact_summary,
      });
      const spendCreated = makePending(h, {
        runId: 'run_spend',
        cardMessageId: 'msg_spend_only',
        request: spendRequest,
      });
      h.checkpointStore.applyDecision({
        checkpoint: spendCreated.checkpoint,
        status: 'approved',
        decisionComment: null,
        decidedByDeviceId: 'dev_test',
        nowMs: T0 + 2000,
      });
      const needsPayment = (() => {
        try {
          h.authorizer.authorize({ ...requestBase, nowMs: T0 + 3000 });
          return null;
        } catch (err) {
          return err as AiloraError;
        }
      })();
      expect(needsPayment?.code).toBe('ERR_APPROVAL_REQUIRED');
      expect(
        (needsPayment?.details?.['approval_request'] as Record<string, unknown>)['risk_tier'],
      ).toBe('high');
      expect(h.checkpointStore.getById(spendCreated.checkpoint.id)?.consumed_at).toBeNull();

      const payment = h.approvalGate.createPendingApproval({
        runId: 'run_spend',
        cardMessageId: 'msg_spend_pay',
        connector: 'browser',
        destination: 'shop.example.com',
        useCase: 'browser_purchase',
        impactSummary: context.impact_summary,
        scope: 'once',
        riskTier: 'high',
        nowMs: T0 + 3000,
      });
      h.approvalGate.decideApproval(
        payment.id,
        { decision: 'approve', decided_by_device_id: 'dev_test' },
        { nowMs: T0 + 3500 },
      );
      const allowed = h.authorizer.authorize({ ...requestBase, nowMs: T0 + 4000 });
      expect(allowed.mode).toBe('approval');
      expect(allowed.mode === 'approval' ? allowed.spend_checkpoint_id : undefined).toBe(
        spendCreated.checkpoint.id,
      );
      expect(h.checkpointStore.getById(spendCreated.checkpoint.id)?.consumed_at).not.toBeNull();
      expect(h.approvalGate.getById(payment.id)?.consumed_at).not.toBeNull();

      // A consumed spend checkpoint cannot be reused for a second payment.
      expect(() => h.authorizer.authorize({ ...requestBase, nowMs: T0 + 5000 })).toThrowError(
        /human spend checkpoint/i,
      );
    } finally {
      h.cleanup();
    }
  });

  it('merges spend + payment into one decision (D12), rejects fact changes, and recovers expired payment confirmations', () => {
    const h = setup();
    try {
      const requestBase = {
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        risk_tier: 'high' as const,
        impact_summary: context.impact_summary,
        spend: facts,
      };
      const spendRequest = buildSpendCheckpointRequest(facts, {
        impactSummary: context.impact_summary,
      });
      const paymentRequest = buildPaymentApprovalRequest(context);

      insertRun(h.db, 'run_merge');
      h.runStore.transitionRun('run_merge', 'awaiting_user', { reason: 'test' });
      const merged = makePending(h, {
        runId: 'run_merge',
        cardMessageId: 'msg_merge',
        request: spendRequest,
        paymentRequest,
        mergedPayment: true,
      });
      expect(merged.record.linked_approval_id).toBeNull();
      expect(cardPayload(h.db, 'msg_merge')).toMatchObject({
        kind: 'checkpoint',
        merged_payment: true,
        spend_fingerprint: canonicalSpendFingerprint(facts),
      });
      const display = enrichCheckpointRecordForDisplay(h.db, merged.checkpoint);
      expect(display.merged_payment).toBe(true);
      expect(display.payment_request).toMatchObject({
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
      });
      expect(display.payment_approval).toMatchObject({
        connector: 'browser',
        destination: 'shop.example.com',
        risk_tier: 'high',
        scope: 'once',
      });
      const deps = {
        db: h.db,
        runStore: h.runStore,
        approvalGate: h.approvalGate,
        onRunResumed: () => {},
        wsHub: { flushPendingEvents() {} },
      };
      const decided = decideHumanCheckpoint(deps, {
        checkpointId: merged.checkpoint.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
        nowMs: T0 + 1000,
      });
      expect(decided.checkpoint.status).toBe('approved');
      expect(decided.checkpoint.linked_approval_id).toBeTruthy();
      const approval = h.approvalGate.getById(decided.checkpoint.linked_approval_id!);
      expect(approval).toMatchObject({
        status: 'approved',
        risk_tier: 'high',
        scope: 'once',
        checkpoint_id: merged.checkpoint.id,
        spend_fingerprint: canonicalSpendFingerprint(facts),
        granted_by_device_id: 'dev_test',
      });
      expect(approval?.expires_at).toBe(new Date(T0 + 1000 + 15 * 60 * 1000).toISOString());
      const audits = h.db
        .prepare(
          `SELECT action, actor, target_ref FROM audit_logs
           WHERE action IN ('checkpoint.approved', 'approval.approved')
           ORDER BY rowid ASC`,
        )
        .all() as Array<{ action: string; actor: string; target_ref: string }>;
      expect(audits.map((a) => a.action)).toEqual(
        expect.arrayContaining(['checkpoint.approved', 'approval.approved']),
      );
      expect(audits.every((a) => a.actor === 'dev_test')).toBe(true);

      // Runtime retry passes both gates once and consumes both records atomically.
      const ok = h.authorizer.authorize({
        ...requestBase,
        run_id: 'run_merge',
        nowMs: T0 + 2000,
      });
      expect(ok.mode).toBe('approval');
      expect(h.checkpointStore.getById(merged.checkpoint.id)?.consumed_at).not.toBeNull();
      expect(h.approvalGate.getById(approval!.id)?.consumed_at).not.toBeNull();

      // Any fact change invalidates the binding and requires a fresh checkpoint.
      insertRun(h.db, 'run_merge_change');
      h.runStore.transitionRun('run_merge_change', 'awaiting_user', { reason: 'test' });
      const mergedChange = makePending(h, {
        runId: 'run_merge_change',
        cardMessageId: 'msg_merge_change',
        request: spendRequest,
        paymentRequest,
        mergedPayment: true,
      });
      decideHumanCheckpoint(deps, {
        checkpointId: mergedChange.checkpoint.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
        nowMs: T0 + 3000,
      });
      const changedApprovalId = h.checkpointStore.getById(
        mergedChange.checkpoint.id,
      )?.linked_approval_id;
      for (const changed of [
        { ...facts, amount: 99 },
        { ...facts, target: 'OtherShop' },
        { ...facts, currency: 'EUR' },
        { ...facts, quote_ref: 'other-quote' },
      ]) {
        expect(() =>
          h.authorizer.authorize({
            ...requestBase,
            run_id: 'run_merge_change',
            spend: changed,
            nowMs: T0 + 4000,
          }),
        ).toThrowError(/human spend checkpoint/i);
      }
      expect(h.checkpointStore.getById(mergedChange.checkpoint.id)?.consumed_at).toBeNull();
      expect(h.approvalGate.getById(changedApprovalId!)?.consumed_at).toBeNull();

      // Payment confirmation expiry leaves spend approved; reconfirming only payment works.
      insertRun(h.db, 'run_merge_expire');
      h.runStore.transitionRun('run_merge_expire', 'awaiting_user', { reason: 'test' });
      const mergedExpire = makePending(h, {
        runId: 'run_merge_expire',
        cardMessageId: 'msg_merge_expire',
        request: spendRequest,
        paymentRequest,
        mergedPayment: true,
      });
      const decidedExpire = decideHumanCheckpoint(deps, {
        checkpointId: mergedExpire.checkpoint.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
        nowMs: T0 + 5000,
      });
      const expiredApprovalId = decidedExpire.checkpoint.linked_approval_id!;
      const expiredNow = T0 + 5000 + 16 * 60 * 1000;
      expect(h.approvalGate.expireStaleApprovals(expiredNow)).toBeGreaterThanOrEqual(1);
      expect(h.approvalGate.getById(expiredApprovalId)?.status).toBe('expired');
      expect(h.checkpointStore.getById(mergedExpire.checkpoint.id)?.status).toBe('approved');
      expect(h.checkpointStore.getById(mergedExpire.checkpoint.id)?.consumed_at).toBeNull();
      const expired = (() => {
        try {
          h.authorizer.authorize({
            ...requestBase,
            run_id: 'run_merge_expire',
            nowMs: expiredNow,
          });
          return null;
        } catch (err) {
          return err as AiloraError;
        }
      })();
      expect(expired?.code).toBe('ERR_PAYMENT_APPROVAL_EXPIRED');
      expect(expired?.details?.['checkpoint_id']).toBe(mergedExpire.checkpoint.id);
      expect(expired?.details?.['spend_fingerprint']).toBe(canonicalSpendFingerprint(facts));
      expect(expired?.details?.['previous_approval_id']).toBe(expiredApprovalId);

      // Reconfirming payment creates a new bound once approval; spend is not re-asked.
      const reconfirm = h.approvalGate.createPendingApproval({
        runId: 'run_merge_expire',
        cardMessageId: 'msg_merge_reconfirm',
        connector: 'browser',
        destination: 'shop.example.com',
        useCase: 'browser_purchase',
        impactSummary: context.impact_summary,
        scope: 'once',
        riskTier: 'high',
        checkpointId: mergedExpire.checkpoint.id,
        spendFingerprint: canonicalSpendFingerprint(facts),
        reissuedFromApprovalId: expiredApprovalId,
        nowMs: expiredNow,
      });
      h.checkpointStore.linkApproval(mergedExpire.checkpoint.id, reconfirm.id, expiredNow);
      h.approvalGate.decideApproval(
        reconfirm.id,
        { decision: 'approve', decided_by_device_id: 'dev_test' },
        { nowMs: expiredNow + 1000 },
      );
      const retried = h.authorizer.authorize({
        ...requestBase,
        run_id: 'run_merge_expire',
        nowMs: expiredNow + 2000,
      });
      expect(retried.mode).toBe('approval');
      expect(h.approvalGate.getById(reconfirm.id)?.consumed_at).not.toBeNull();
      expect(h.checkpointStore.getById(mergedExpire.checkpoint.id)?.consumed_at).not.toBeNull();
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0050 D4/D11 approval expiry dismissal, reissue, and HTTP routes', () => {
  it('dismisses expired approvals idempotently, reissues a fresh pending card, and refuses ended runs', () => {
    const h = setup();
    try {
      insertRun(h.db, 'run_ap', 'awaiting_approval');
      const approval = h.approvalGate.createPendingApproval({
        runId: 'run_ap',
        cardMessageId: 'msg_ap',
        connector: 'http',
        destination: 'example.com',
        useCase: 'worker_web_fetch',
        impactSummary: 'Read example.com',
        scope: 'once',
        riskTier: 'low',
        actionContext: {
          runner_permission_request_id: 'perm_reissue',
          required_paths: ['src/a.ts'],
        },
        nowMs: T0,
      });
      writeApprovalCardInTx(h.db, {
        threadId: 'thread_main',
        runId: 'run_ap',
        cardMessageId: 'msg_ap',
        approvalId: approval.id,
        title: 'Read example.com',
        prompt: 'Read example.com',
        connector: 'http',
        destination: 'example.com',
        riskTier: 'low',
        expiresAt: approval.expires_at,
        useCase: 'worker_web_fetch',
      });
      withImmediateTx(h.db, () => {
        h.db
          .prepare(
            `INSERT INTO run_checkpoints (
               checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
             ) VALUES ('chk_wait_ap', 'run_ap', NULL, 0, 'async', ?, 'awaiting_approval', ?)`,
          )
          .run(
            JSON.stringify({ awaiting: 'approval', approval_id: approval.id }),
            new Date(T0).toISOString(),
          );
      });
      const expiredAt = T0 + 16 * 60 * 1000;
      expect(h.approvalGate.expireStaleApprovals(expiredAt)).toBe(1);
      expect(cardPayload(h.db, 'msg_ap')['status']).toBe('expired');

      const deps = { db: h.db, runStore: h.runStore, approvalGate: h.approvalGate };
      const dismissed = dismissExpiredApproval(deps, {
        approvalId: approval.id,
        actorDeviceId: 'dev_test',
        nowMs: expiredAt + 1000,
      });
      expect(dismissed.status).toBe('expired');
      expect(dismissed.dismissed_at).not.toBeNull();
      expect(dismissed.dismissed_by_device_id).toBe('dev_test');
      expect(h.runStore.requireRun('run_ap').status).toBe('awaiting_approval');
      expect(cardPayload(h.db, 'msg_ap')['dismissed_at']).toBeDefined();
      const dismissedAgain = dismissExpiredApproval(deps, {
        approvalId: approval.id,
        actorDeviceId: 'dev_other',
        nowMs: expiredAt + 2000,
      });
      expect(dismissedAgain.dismissed_by_device_id).toBe('dev_test');
      const audit = h.db
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'approval.dismissed'")
        .get() as { cnt: number };
      expect(audit.cnt).toBe(1);

      // Reissue works even after dismissal (ledger retains the action) and binds the run's new wait.
      const reissued = reissueExpiredApproval(deps, {
        approvalId: approval.id,
        actorDeviceId: 'dev_test',
        nowMs: expiredAt + 3000,
      });
      expect(reissued.original_approval_id).toBe(approval.id);
      expect(reissued.approval.status).toBe('pending');
      expect(reissued.approval.reissued_from_approval_id).toBe(approval.id);
      const reissuedContext = JSON.parse(
        (
          h.db
            .prepare('SELECT context_json FROM approvals WHERE id = ?')
            .get(reissued.approval.id) as { context_json: string }
        ).context_json,
      ) as { action_context?: Record<string, unknown> };
      expect(reissuedContext.action_context).toMatchObject({
        runner_permission_request_id: 'perm_reissue',
        required_paths: ['src/a.ts'],
      });
      expect(reissued.approval.expires_at).not.toBeNull();
      expect(Date.parse(reissued.approval.expires_at!)).toBeGreaterThan(expiredAt + 3000);
      expect(cardPayload(h.db, 'msg_ap')['status']).toBe('reissued');
      expect(h.runStore.requireRun('run_ap').status).toBe('awaiting_approval');
      const latest = h.runStore.getLatestCheckpoint<Record<string, unknown>>('run_ap');
      expect(latest?.state).toMatchObject({
        awaiting: 'approval',
        approval_id: reissued.approval.id,
      });
      expect(() =>
        reissueExpiredApproval(deps, {
          approvalId: approval.id,
          actorDeviceId: 'dev_test',
          nowMs: expiredAt + 4000,
        }),
      ).toThrowError(/already reissued/);

      // Ended runs cannot reissue expired approvals.
      insertRun(h.db, 'run_ap_ended', 'cancelled');
      const endedApproval = h.approvalGate.createPendingApproval({
        runId: 'run_ap_ended',
        cardMessageId: 'msg_ap_ended',
        connector: 'http',
        destination: 'example.com',
        useCase: 'worker_web_fetch',
        impactSummary: 'Read example.com',
        scope: 'once',
        riskTier: 'low',
        nowMs: T0,
      });
      h.approvalGate.expireStaleApprovals(expiredAt);
      const endedError = (() => {
        try {
          reissueExpiredApproval(deps, {
            approvalId: endedApproval.id,
            actorDeviceId: 'dev_test',
            nowMs: expiredAt + 5000,
          });
          return null;
        } catch (err) {
          return err as AiloraError;
        }
      })();
      expect(endedError?.code).toBe('ERR_CONFLICT');
      expect(endedError?.details?.['run_ended']).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('serves checkpoint decisions, requests, and run detail over authenticated HTTP routes', async () => {
    const h = setup();
    try {
      const auth = new AuthAndPairingService(h.db);
      const creds = auth.issueDeviceCredentials({ name: 'Test CLI', platform: 'cli' });
      const progressNotes: Array<Record<string, unknown>> = [];
      let resumed = 0;
      const { app } = createInteractionApp({
        db: h.db,
        auth,
        wsHub: { flushPendingEvents() {} } as never,
        router: { setRuntimeContext() {} } as never,
        runStore: h.runStore,
        approvalGate: h.approvalGate,
        steward: {} as never,
        projector: {} as never,
        attentionGate: {} as never,
        gateway: {} as never,
        dataDir: h.dir,
        progress: {
          note: (note: Record<string, unknown>) => {
            progressNotes.push(note);
          },
        } as never,
        onRunResumed: () => {
          resumed += 1;
        },
      });
      const headers = {
        authorization: `Bearer ${creds.deviceToken}`,
        'content-type': 'application/json',
      };

      insertRun(h.db, 'run_http');
      h.runStore.transitionRun('run_http', 'awaiting_user', { reason: 'test' });
      const cp = makePending(h, {
        runId: 'run_http',
        cardMessageId: 'msg_http',
        request: baseRequest({
          evidence: [{ kind: 'text', title: '当前草稿', text: '第一版思路' }],
        }),
      });

      const unauth = await app.request(`/api/checkpoints/${cp.checkpoint.id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(unauth.status).toBe(401);

      const decision = await app.request(`/api/checkpoints/${cp.checkpoint.id}/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved' }),
      });
      expect(decision.status).toBe(200);
      const decisionBody = (await decision.json()) as {
        ok: boolean;
        checkpoint: { status: string };
        run: { status: string };
      };
      expect(decisionBody).toMatchObject({
        ok: true,
        checkpoint: { status: 'approved' },
        run: { status: 'running' },
      });
      expect(resumed).toBe(1);
      expect(progressNotes.at(-1)).toMatchObject({ state: 'working' });

      const requestsRes = await app.request('/api/requests', { headers });
      expect(requestsRes.status).toBe(200);
      const requestsBody = (await requestsRes.json()) as {
        items: Array<Record<string, unknown>>;
      };
      expect(
        requestsBody.items.some(
          (item) =>
            item['source_kind'] === 'checkpoint' && item['checkpoint_id'] === cp.checkpoint.id,
        ),
      ).toBe(true);

      const detailRes = await app.request(`/api/requests/${cp.checkpoint.id}`, { headers });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as Record<string, unknown>;
      expect(detail['source_kind']).toBe('checkpoint');
      expect(detail['evidence']).toEqual([{ kind: 'text', title: '当前草稿', text: '第一版思路' }]);
      expect((detail['checkpoint'] as Record<string, unknown>)['status']).toBe('approved');

      const runRes = await app.request('/api/runs/run_http', { headers });
      expect(runRes.status).toBe(200);
      const runBody = (await runRes.json()) as {
        checkpoints: Array<{ id: string; status: string }>;
        pending_checkpoint: unknown;
      };
      expect(runBody.checkpoints.some((c) => c.id === cp.checkpoint.id)).toBe(true);
      expect(runBody.pending_checkpoint).toBeNull();

      // Merged spend+payment checkpoints expose payment disclosure facts on both detail surfaces.
      insertRun(h.db, 'run_http_merge');
      h.runStore.transitionRun('run_http_merge', 'awaiting_user', { reason: 'test' });
      const mergedContext: SpendPaymentContext = {
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        impact_summary: '确认支付 $12.5 给 Bookshop',
      };
      const mergedFacts = { amount: 12.5, currency: 'USD', target: 'Bookshop' };
      const mergedHttp = makePending(h, {
        runId: 'run_http_merge',
        cardMessageId: 'msg_http_merge',
        request: buildSpendCheckpointRequest(mergedFacts, {
          impactSummary: mergedContext.impact_summary,
        }),
        paymentRequest: buildPaymentApprovalRequest(mergedContext),
        mergedPayment: true,
      });
      const mergedDetailRes = await app.request(`/api/requests/${mergedHttp.checkpoint.id}`, {
        headers,
      });
      expect(mergedDetailRes.status).toBe(200);
      const mergedDetail = (await mergedDetailRes.json()) as {
        checkpoint: Record<string, unknown>;
      };
      expect(mergedDetail.checkpoint['merged_payment']).toBe(true);
      expect(mergedDetail.checkpoint['payment_request']).toMatchObject({
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
      });
      expect(mergedDetail.checkpoint['payment_approval']).toMatchObject({
        connector: 'browser',
        destination: 'shop.example.com',
        risk_tier: 'high',
        scope: 'once',
      });
      const mergedRunRes = await app.request('/api/runs/run_http_merge', { headers });
      expect(mergedRunRes.status).toBe(200);
      const mergedRunBody = (await mergedRunRes.json()) as {
        checkpoints: Array<Record<string, unknown>>;
        pending_checkpoint: Record<string, unknown> | null;
      };
      const mergedInRun = mergedRunBody.checkpoints.find(
        (entry) => entry['id'] === mergedHttp.checkpoint.id,
      );
      expect(mergedInRun?.['merged_payment']).toBe(true);
      expect(mergedInRun?.['payment_approval']).toMatchObject({
        connector: 'browser',
        risk_tier: 'high',
        scope: 'once',
      });
      expect(mergedRunBody.pending_checkpoint?.['merged_payment']).toBe(true);
      expect(mergedRunBody.pending_checkpoint?.['payment_approval']).toMatchObject({
        connector: 'browser',
        risk_tier: 'high',
        scope: 'once',
      });

      // ADR-0083 unified autonomy-grant view + unified revoke endpoint.
      const authGrant = new AutonomyGrantStore(h.db).createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['authorized.example'] },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_auth',
        actorDeviceId: 'dev_test',
      }).grant;
      const authListRes = await app.request('/api/authorizations', { headers });
      expect(authListRes.status).toBe(200);
      const authList = (await authListRes.json()) as {
        items: Array<Record<string, unknown>>;
      };
      expect(authList.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: authGrant.id,
            kind: 'read_source',
            title_zh: '只读 · authorized.example',
          }),
        ]),
      );
      const authRevokeRes = await app.request(`/api/authorizations/${authGrant.id}/revoke`, {
        method: 'POST',
        headers,
      });
      expect(authRevokeRes.status).toBe(200);
      expect(await authRevokeRes.json()).toMatchObject({
        ok: true,
        id: authGrant.id,
        kind: 'autonomy_grant',
      });
      const authAfter = (await (await app.request('/api/authorizations', { headers })).json()) as {
        items: Array<Record<string, unknown>>;
      };
      expect(authAfter.items.some((item) => item['id'] === authGrant.id)).toBe(false);
      const authMissingRes = await app.request('/api/authorizations/auth_missing/revoke', {
        method: 'POST',
        headers,
      });
      expect(authMissingRes.status).toBe(404);
      // Unified authorization routes inherit session auth; connector policy rejects fake modes.
      expect((await app.request('/api/authorizations')).status).toBe(401);
      expect(
        (
          await app.request(`/api/authorizations/${authGrant.id}/revoke`, {
            method: 'POST',
          })
        ).status,
      ).toBe(401);
      const httpPolicyReject = await app.request('/api/connector-policies/http', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ mode: 'allow' }),
      });
      expect(httpPolicyReject.status).toBe(400);
      const httpPolicyBody = (await httpPolicyReject.json()) as {
        error?: { code?: string };
      };
      expect(httpPolicyBody.error?.code).toBe('ERR_VALIDATION');
      expect(
        (
          await app.request('/api/connector-policies/mcp:srv1', {
            method: 'PUT',
            headers,
            body: JSON.stringify({ mode: 'ask' }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await app.request('/api/connector-policies/browser', {
            method: 'PUT',
            headers,
            body: JSON.stringify({ mode: 'allow' }),
          })
        ).status,
      ).toBe(200);

      // Invalid strict decision body is rejected.
      insertRun(h.db, 'run_http_bad');
      h.runStore.transitionRun('run_http_bad', 'awaiting_user', { reason: 'test' });
      const cpBad = makePending(h, {
        runId: 'run_http_bad',
        cardMessageId: 'msg_http_bad',
      });
      const invalid = await app.request(`/api/checkpoints/${cpBad.checkpoint.id}/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approved', extra: true }),
      });
      expect(invalid.status).toBe(400);
    } finally {
      h.cleanup();
    }
  });

  it('never trusts client biometric_verified and omits it from every approval response DTO', async () => {
    const h = setup();
    try {
      const auth = new AuthAndPairingService(h.db);
      const creds = auth.issueDeviceCredentials({ name: 'DTO CLI', platform: 'cli' });
      const { app } = createInteractionApp({
        db: h.db,
        auth,
        wsHub: { flushPendingEvents() {} } as never,
        router: { setRuntimeContext() {} } as never,
        runStore: h.runStore,
        approvalGate: h.approvalGate,
        steward: {} as never,
        projector: {} as never,
        attentionGate: {
          getCapsuleItems: () => [],
          getDigestItems: () => [],
        } as never,
        gateway: {} as never,
        dataDir: h.dir,
      });
      const headers = {
        authorization: `Bearer ${creds.deviceToken}`,
        'content-type': 'application/json',
      };
      const expectNoBiometricKey = (payload: unknown) => {
        expect(JSON.stringify(payload)).not.toContain('biometric_verified');
      };

      insertRun(h.db, 'run_dto');
      const nowMs = Date.now();
      const pending = h.approvalGate.createPendingApproval({
        runId: 'run_dto',
        cardMessageId: 'msg_dto_decide',
        connector: 'email',
        destination: 'alice@example.com',
        useCase: 'send_reply',
        impactSummary: 'Send reply to Alice',
        scope: 'once',
        riskTier: 'high',
        nowMs,
      });
      // Legacy pending row with 1: a client-supplied flag must neither be accepted nor trusted.
      h.db.prepare('UPDATE approvals SET biometric_verified = 1 WHERE id = ?').run(pending.id);

      const flaggedDecision = await app.request(`/api/approvals/${pending.id}/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          decision: 'approve',
          scope: 'once',
          biometric_verified: true,
        }),
      });
      expect(flaggedDecision.status).toBe(400);
      const flaggedBody = (await flaggedDecision.json()) as {
        error?: { code?: string };
      };
      expect(flaggedBody.error?.code).toBe('ERR_VALIDATION');
      const stillPending = h.db
        .prepare('SELECT status, biometric_verified FROM approvals WHERE id = ?')
        .get(pending.id) as { status: string; biometric_verified: number };
      expect(stillPending).toEqual({ status: 'pending', biometric_verified: 1 });

      const decided = await app.request(`/api/approvals/${pending.id}/decide`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve', scope: 'once' }),
      });
      expect(decided.status).toBe(200);
      const decidedBody = (await decided.json()) as Record<string, unknown>;
      expectNoBiometricKey(decidedBody);
      const decidedRow = h.db
        .prepare('SELECT status, biometric_verified FROM approvals WHERE id = ?')
        .get(pending.id) as { status: string; biometric_verified: number };
      expect(decidedRow).toEqual({ status: 'approved', biometric_verified: 0 });
      const auditRow = h.db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'approval.approved' AND target_ref = ?",
        )
        .get(pending.id) as { metadata_json: string };
      expect(auditRow.metadata_json).not.toContain('biometric_verified');

      const pending2 = h.approvalGate.createPendingApproval({
        runId: 'run_dto',
        cardMessageId: 'msg_dto_pending',
        connector: 'email',
        destination: 'bob@example.com',
        useCase: 'send_reply',
        impactSummary: 'Send reply to Bob',
        scope: 'once',
        riskTier: 'medium',
        nowMs: nowMs + 1000,
      });
      // A legacy value of 1 must still be stripped from every response DTO.
      h.db.prepare('UPDATE approvals SET biometric_verified = 1 WHERE id = ?').run(pending2.id);

      const approvalsRes = await app.request('/api/approvals', { headers });
      expect(approvalsRes.status).toBe(200);
      const approvalsBody = (await approvalsRes.json()) as {
        items: Array<Record<string, unknown>>;
      };
      expect(approvalsBody.items.some((item) => item['id'] === pending2.id)).toBe(true);
      expectNoBiometricKey(approvalsBody);

      const requestsRes = await app.request('/api/requests', { headers });
      expect(requestsRes.status).toBe(200);
      const requestsBody = (await requestsRes.json()) as {
        items: Array<Record<string, unknown>>;
      };
      expect(requestsBody.items.some((item) => item['approval_id'] === pending2.id)).toBe(true);
      expectNoBiometricKey(requestsBody);

      const detailRes = await app.request(`/api/requests/${pending2.id}`, { headers });
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as Record<string, unknown>;
      expect((detailBody['approval'] as Record<string, unknown>)['id']).toBe(pending2.id);
      expectNoBiometricKey(detailBody);

      const capsuleRes = await app.request('/api/attention/capsule', { headers });
      expect(capsuleRes.status).toBe(200);
      const capsuleBody = (await capsuleRes.json()) as Record<string, unknown>;
      expect(
        (capsuleBody['pending_approvals'] as Array<Record<string, unknown>>).some(
          (item) => item['id'] === pending2.id,
        ),
      ).toBe(true);
      expectNoBiometricKey(capsuleBody);

      const interactRes = await app.request(`/api/cards/${pending2.id}/interact`, {
        method: 'POST',
        headers,
      });
      expect(interactRes.status).toBe(200);
      const interactBody = (await interactRes.json()) as Record<string, unknown>;
      expect((interactBody['approval'] as Record<string, unknown>)['id']).toBe(pending2.id);
      expectNoBiometricKey(interactBody);
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0050 evidence lifecycle protection', () => {
  it('keeps pending checkpoint workspace and evidence library item through housekeeping until decided', () => {
    const h = setup();
    try {
      const nowMs = Date.now();
      const oldIso = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
      const oldMs = nowMs - 10 * 24 * 60 * 60 * 1000;
      insertRun(h.db, 'run_ev');
      h.db
        .prepare("UPDATE runs SET status = 'completed', updated_at = ? WHERE id = 'run_ev'")
        .run(oldIso);
      const workspace = join(h.dir, 'tasks', 'run_ev');
      const workspaceFile = join(workspace, 'evidence.png');
      mkdirSync(workspace, { recursive: true });
      writeFileSync(workspaceFile, 'png-bytes');
      utimesSync(workspaceFile, oldMs / 1000, oldMs / 1000);
      utimesSync(workspace, oldMs / 1000, oldMs / 1000);
      const libDir = join(h.dir, 'library');
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, 'lib_ev.png'), 'png-bytes');
      h.db
        .prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at, deleted_at
           ) VALUES ('lib_ev', 'run_ev', '证据图', 'media', 'image/png', 'hash_ev', 'library/lib_ev.png', 9, '[]', ?, ?)`,
        )
        .run(oldIso, oldIso);
      makePending(h, {
        runId: 'run_ev',
        cardMessageId: 'msg_ev_cp',
        request: baseRequest({
          kind: 'aesthetic',
          evidence: [
            {
              kind: 'image',
              title: '证据图',
              library_item_id: 'lib_ev',
              mime_type: 'image/png',
            },
          ],
        }),
        nowMs,
      });

      const first = runNightlyHousekeeping({
        db: h.db,
        dataDir: h.dir,
        nowMs,
        taskTtlMs: 24 * 60 * 60 * 1000,
        trashRetentionMs: 24 * 60 * 60 * 1000,
      });
      expect(first.deletedTaskDirs).toBe(0);
      expect(first.purgedTrashItems).toBe(0);
      expect(existsSync(workspace)).toBe(true);
      expect(h.db.prepare("SELECT id FROM library_items WHERE id = 'lib_ev'").get()).toEqual({
        id: 'lib_ev',
      });

      // Once the checkpoint is no longer pending, normal retention applies.
      h.db
        .prepare("UPDATE human_checkpoints SET status = 'approved' WHERE run_id = 'run_ev'")
        .run();
      const second = runNightlyHousekeeping({
        db: h.db,
        dataDir: h.dir,
        nowMs: nowMs + 1_000,
        taskTtlMs: 24 * 60 * 60 * 1000,
        trashRetentionMs: 24 * 60 * 60 * 1000,
      });
      expect(second.deletedTaskDirs).toBe(1);
      expect(second.purgedTrashItems).toBe(1);
      expect(existsSync(workspace)).toBe(false);
      expect(
        h.db.prepare("SELECT id FROM library_items WHERE id = 'lib_ev'").get(),
      ).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { canonicalSpendFingerprint } from '@ailora/protocol';
import {
  ApprovalGate,
  CheckpointStore,
  buildPaymentApprovalRequest,
  buildSpendCheckpointRequest,
  type SpendPaymentContext,
} from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { decideHumanCheckpoint } from '../interaction/checkpoint-routes.js';
import { ModelGateway } from '../llm/index.js';
import { RunWorker, RunStore, createSqliteFallbackDeskBridge } from '../orchestrator/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  WorkerRegistry,
  type WorkerAdapter,
} from '../worker/index.js';

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const USAGE = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function textResponse(text: string): MockResponse {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: USAGE,
    warnings: [],
  };
}

function toolResponse(toolName: string, input: unknown, id = `tc_${toolName}`): MockResponse {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId: id,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: USAGE,
    warnings: [],
  };
}

function setupRuntime(handler: (options: unknown) => MockResponse) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-checkpoint-runtime-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
  ).run(nowIso, nowIso);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('checkpoint-runtime-test-master-key-32bytes');
  vault.setSecret('cred://openai', 'sk-checkpoint-runtime-fake');
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => handler(options),
    doStream: async () => {
      throw new Error('unexpected stream');
    },
  });
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'checkpoint-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () => model,
  });
  const runStore = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  const checkpointStore = new CheckpointStore(db);
  const deskBridge = createSqliteFallbackDeskBridge(db, dir, () => {});
  return {
    dir,
    db,
    vault,
    gateway,
    runStore,
    approvalGate,
    checkpointStore,
    deskBridge,
    cleanup() {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function spawnRun(store: RunStore, key: string, title = '确认方案后再做'): string {
  return store.spawnRun({
    schema_version: '1.0',
    idempotency_key: key,
    trace_id: `tr_${key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title,
    intent: title,
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: { max_rounds: 6, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
    input_refs: [],
  }).run.id;
}

function makeWorker(
  h: ReturnType<typeof setupRuntime>,
  options: {
    readonly registry?: WorkerRegistry;
    readonly progress?: Array<{ state: string; reason: string }>;
  } = {},
) {
  const registry = options.registry ?? new WorkerRegistry();
  if (!registry.get('builtin')) registry.register(new BuiltinGeneralWorkerAdapter());
  return new RunWorker(h.db, h.runStore, h.gateway, undefined, {
    dataDir: h.dir,
    approvalGate: h.approvalGate,
    deskBridge: h.deskBridge,
    workerRegistry: registry,
    ...(options.progress
      ? {
          onProgress: (event) => {
            options.progress!.push({ state: event.state, reason: event.reason });
          },
        }
      : {}),
  });
}

function checkpointDeps(h: ReturnType<typeof setupRuntime>, onResumed?: () => void) {
  return {
    db: h.db,
    runStore: h.runStore,
    approvalGate: h.approvalGate,
    onRunResumed: onResumed,
    wsHub: { flushPendingEvents() {} },
  };
}

describe('ADR-0050 runtime checkpoint suspension and resume', () => {
  it('suspends on request_human_checkpoint, resumes with approval decision context, and rejects cleanly', async () => {
    const calls: Array<{ raw: string }> = [];
    let phase: 'first' | 'resume' = 'first';
    let resumedStep = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      calls.push({ raw });
      if (phase === 'first') {
        if (calls.length === 1) {
          return toolResponse('request_human_checkpoint', {
            checkpoint_key: 'plan-v1',
            kind: 'plan',
            title: '确认方案',
            prompt: '按这个方案继续吗？',
            evidence: [{ kind: 'text', title: '方案说明', text: '先写大纲，再补正文。' }],
          });
        }
        return textResponse('等待确认。');
      }
      // Resumed execution: finish after the decision suffix is present.
      resumedStep += 1;
      if (resumedStep === 1) {
        return toolResponse('send_message', {
          to: 'main',
          kind: 'done',
          content: '按确认方案完成了。',
        });
      }
      return textResponse('已完成。');
    });
    try {
      const progress: Array<{ state: string; reason: string }> = [];
      const worker = makeWorker(h, { progress });
      const runId = spawnRun(h.runStore, 'ck:runtime-approve');
      await worker.drainQueuedRuns(1);
      const waiting = h.runStore.requireRun(runId);
      expect(waiting.status).toBe('awaiting_user');
      const checkpointRow = h.db
        .prepare('SELECT * FROM human_checkpoints WHERE run_id = ?')
        .get(runId) as {
        id: string;
        status: string;
        title: string;
        card_message_id: string;
      };
      expect(checkpointRow.status).toBe('pending');
      expect(checkpointRow.title).toBe('确认方案');
      const card = JSON.parse(
        (
          h.db
            .prepare('SELECT content_json FROM messages WHERE id = ?')
            .get(checkpointRow.card_message_id) as { content_json: string }
        ).content_json,
      ) as Record<string, unknown>;
      expect(card).toMatchObject({
        kind: 'checkpoint',
        checkpoint_kind: 'plan',
        status: 'pending',
        evidence: [{ kind: 'text', title: '方案说明', text: '先写大纲，再补正文。' }],
      });
      // Worker never emits its own user bubbles/cards to interaction_cards.
      expect(
        h.db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'assistant'")
          .get(runId),
      ).toEqual({ cnt: 0 });
      expect(
        h.db.prepare('SELECT COUNT(*) AS cnt FROM interaction_cards WHERE run_id = ?').get(runId),
      ).toEqual({ cnt: 0 });
      const handoffRaw = h.db
        .prepare(
          'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
        )
        .get(runId) as { structured_json: string };
      const handoff = JSON.parse(handoffRaw.structured_json) as Record<string, unknown>;
      expect(handoff['status']).toBe('blocked_needs_user');
      expect((handoff['failure'] as Record<string, unknown>)['failure_class']).toBe(
        'needs_user_decision',
      );
      expect(handoff['checkpoint_refs']).toEqual([checkpointRow.id]);
      expect(progress.some((p) => p.state === 'awaiting_user')).toBe(true);

      let resumed = 0;
      decideHumanCheckpoint(
        checkpointDeps(h, () => (resumed += 1)),
        {
          checkpointId: checkpointRow.id,
          decision: { decision: 'approved' },
          actorDeviceId: 'dev_test',
        },
      );
      expect(resumed).toBe(1);
      phase = 'resume';
      await worker.drainQueuedRuns(1);
      const done = h.runStore.requireRun(runId);
      expect(done.status).toBe('completed');
      const resumedCall = calls.find((c) => c.raw.includes('human_checkpoint_decision'));
      expect(resumedCall).toBeTruthy();
      expect(resumedCall!.raw).toContain('用户已同意');
      const injected = h.db
        .prepare('SELECT injected_at FROM human_checkpoints WHERE id = ?')
        .get(checkpointRow.id) as { injected_at: string | null };
      expect(injected.injected_at).not.toBeNull();
      expect(
        h.db
          .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = ?')
          .get(runId, 'assistant'),
      ).toEqual({ cnt: 0 });
    } finally {
      h.cleanup();
    }
  });

  it('tells resumed workers to finish directly after an approved delivery checkpoint without re-reading files', async () => {
    const calls: Array<{ raw: string }> = [];
    let phase: 'first' | 'resume' = 'first';
    let resumedStep = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      calls.push({ raw });
      if (phase === 'first') {
        if (calls.length === 1) {
          return toolResponse('request_human_checkpoint', {
            checkpoint_key: 'delivery-v1',
            kind: 'delivery',
            title: '确认交付',
            prompt: '请确认是否按当前版本交付。',
            evidence: [{ kind: 'text', title: '交付说明', text: '夜读应用已经完成。' }],
          });
        }
        return textResponse('等待确认。');
      }
      resumedStep += 1;
      if (resumedStep === 1) {
        return toolResponse('send_message', {
          to: 'main',
          kind: 'done',
          content: '交付已确认。',
        });
      }
      return textResponse('交付已确认。');
    });
    try {
      const worker = makeWorker(h);
      const runId = spawnRun(h.runStore, 'ck:runtime-delivery-approve');
      await worker.drainQueuedRuns(1);
      const cp = h.db.prepare('SELECT id FROM human_checkpoints WHERE run_id = ?').get(runId) as {
        id: string;
      };
      phase = 'resume';
      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: cp.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('completed');
      const resumedCall = calls.find((call) => call.raw.includes('human_checkpoint_decision'));
      expect(resumedCall).toBeTruthy();
      expect(resumedCall!.raw).toContain('用户已确认按当前版本交付，未提出修改');
      expect(resumedCall!.raw).toContain('不要重新读取、检查或修改已有文件');
      expect(resumedCall!.raw).toContain('直接调用 finish');
    } finally {
      h.cleanup();
    }
  });

  it('includes approved comments and non-delivery guidance in resumed checkpoint context', async () => {
    const cases = [
      {
        key: 'ck:approved-comment',
        kind: 'delivery' as const,
        comment: '请保持暖色并调大字号',
        expected: '用户备注：请保持暖色并调大字号',
        forbidden: '用户已确认按当前版本交付，未提出修改',
      },
      {
        key: 'ck:approved-direction',
        kind: 'direction' as const,
        comment: null,
        expected: '该项已经确认；请继续原计划的后续步骤',
        forbidden: '用户已确认按当前版本交付，未提出修改',
      },
    ];
    for (const testCase of cases) {
      const calls: Array<{ raw: string }> = [];
      let phase: 'first' | 'resume' = 'first';
      let resumedStep = 0;
      const h = setupRuntime((options) => {
        const raw = JSON.stringify(options);
        calls.push({ raw });
        if (phase === 'first') {
          if (calls.length === 1) {
            return toolResponse('request_human_checkpoint', {
              checkpoint_key: `${testCase.key}-v1`,
              kind: testCase.kind,
              title: '确认方向',
              prompt: '请确认后继续。',
              evidence: [{ kind: 'text', title: '说明', text: '等待确认。' }],
            });
          }
          return textResponse('等待确认。');
        }
        resumedStep += 1;
        if (resumedStep === 1) {
          return toolResponse('send_message', {
            to: 'main',
            kind: 'done',
            content: '已继续完成。',
          });
        }
        return textResponse('已继续完成。');
      });
      try {
        const worker = makeWorker(h);
        const runId = spawnRun(h.runStore, testCase.key);
        await worker.drainQueuedRuns(1);
        const cp = h.db.prepare('SELECT id FROM human_checkpoints WHERE run_id = ?').get(runId) as {
          id: string;
        };
        phase = 'resume';
        decideHumanCheckpoint(checkpointDeps(h), {
          checkpointId: cp.id,
          decision: testCase.comment
            ? { decision: 'approved', comment: testCase.comment }
            : { decision: 'approved' },
          actorDeviceId: 'dev_test',
        });
        await worker.drainQueuedRuns(1);
        expect(h.runStore.requireRun(runId).status).toBe('completed');
        const resumedCall = calls.find((call) => call.raw.includes('human_checkpoint_decision'));
        expect(resumedCall).toBeTruthy();
        expect(resumedCall!.raw).toContain(testCase.expected);
        expect(resumedCall!.raw).not.toContain(testCase.forbidden);
      } finally {
        h.cleanup();
      }
    }
  });

  it('injects changes_requested as a durable steer note and cancels without model calls on rejection', async () => {
    let phase: 'first' | 'resume' = 'first';
    let resumedStep = 0;
    const seenOnResume: string[] = [];
    let firstCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (phase === 'first') {
        firstCalls += 1;
        if (firstCalls === 1) {
          return toolResponse('request_human_checkpoint', {
            kind: 'direction',
            title: '选一个方向',
            prompt: '选 A 还是 B？',
          });
        }
        return textResponse('等待选择。');
      }
      if (raw.includes('human_checkpoint_decision')) seenOnResume.push(raw);
      resumedStep += 1;
      if (resumedStep === 1) {
        return toolResponse('send_message', {
          to: 'main',
          kind: 'done',
          content: '已按意见调整。',
        });
      }
      return textResponse('调整完成。');
    });
    try {
      const worker = makeWorker(h);
      const runId = spawnRun(h.runStore, 'ck:runtime-change');
      await worker.drainQueuedRuns(1);
      const cp = h.db.prepare('SELECT id FROM human_checkpoints WHERE run_id = ?').get(runId) as {
        id: string;
      };
      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: cp.id,
        decision: { decision: 'changes_requested', comment: '请选 B 并补一句理由' },
        actorDeviceId: 'dev_test',
      });
      const steer = h.db
        .prepare(
          "SELECT payload_json FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer'",
        )
        .get(runId) as { payload_json: string };
      expect(JSON.parse(steer.payload_json)['instruction']).toContain('请选 B 并补一句理由');
      phase = 'resume';
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('completed');
      expect(seenOnResume.some((raw) => raw.includes('请选 B 并补一句理由'))).toBe(true);

      // Rejected checkpoint cancels immediately without invoking the model again.
      let rejectCalls = 0;
      const h2 = setupRuntime(() => {
        rejectCalls += 1;
        return toolResponse('request_human_checkpoint', {
          kind: 'plan',
          title: '确认一下',
          prompt: '继续吗？',
        });
      });
      try {
        const worker2 = makeWorker(h2);
        const run2 = spawnRun(h2.runStore, 'ck:runtime-reject');
        await worker2.drainQueuedRuns(1);
        const callsAfterSuspend = rejectCalls;
        expect(callsAfterSuspend).toBeGreaterThan(0);
        const cp2 = h2.db
          .prepare('SELECT id FROM human_checkpoints WHERE run_id = ?')
          .get(run2) as { id: string };
        const rejected = decideHumanCheckpoint(checkpointDeps(h2), {
          checkpointId: cp2.id,
          decision: { decision: 'rejected' },
          actorDeviceId: 'dev_test',
        });
        expect(rejected.run.status).toBe('cancelled');
        await worker2.drainQueuedRuns(1);
        expect(rejectCalls).toBe(callsAfterSuspend);
        expect(
          h2.db.prepare('SELECT status FROM human_checkpoints WHERE id = ?').get(cp2.id),
        ).toEqual({ status: 'rejected' });
      } finally {
        h2.cleanup();
      }
    } finally {
      h.cleanup();
    }
  });
});

describe('ADR-0050 builtin-sops checkpoint handlers (D12 merge and payment reconfirm)', () => {
  const spendContext: SpendPaymentContext = {
    connector: 'browser',
    destination: 'shop.example.com',
    use_case: 'browser_purchase',
    impact_summary: '确认支付 $12.5 给 Bookshop',
  };
  const spendFacts = { amount: 12.5, currency: 'USD', target: 'Bookshop' };

  it('creates one merged spend+payment card when facts are complete and binds approval on decision', async () => {
    const spendRequest = buildSpendCheckpointRequest(spendFacts, {
      impactSummary: spendContext.impact_summary,
    });
    const paymentRequest = buildPaymentApprovalRequest(spendContext);
    const fingerprint = canonicalSpendFingerprint(spendFacts);
    let call = 0;
    const h = setupRuntime((options) => textResponse(JSON.stringify(options)));
    try {
      const adapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Merge Interruption Adapter',
        isAvailable: () => true,
        execute: async () => {
          call += 1;
          if (call === 1) {
            return {
              status: 'interrupted',
              summary: '等待确认',
              artifacts: [],
              acceptancePassed: false,
              interruption: {
                awaiting: 'checkpoint',
                checkpoint_request: spendRequest,
                payment_request: paymentRequest,
                merge_payment: true,
                spend_fingerprint: fingerprint,
              },
            };
          }
          return {
            status: 'completed',
            summary: '已完成。',
            artifacts: [],
            acceptancePassed: true,
          };
        },
      };
      const registry = new WorkerRegistry();
      registry.register(adapter);
      const worker = makeWorker(h, { registry });
      const runId = spawnRun(h.runStore, 'ck:merge-runtime');
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      const cpRow = h.db.prepare('SELECT * FROM human_checkpoints WHERE run_id = ?').get(runId) as {
        id: string;
        card_message_id: string;
        payment_request_json: string;
        spend_fingerprint: string;
      };
      expect(cpRow.spend_fingerprint).toBe(fingerprint);
      expect(JSON.parse(cpRow.payment_request_json)).toMatchObject({
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
      });
      const card = JSON.parse(
        (
          h.db
            .prepare('SELECT content_json FROM messages WHERE id = ?')
            .get(cpRow.card_message_id) as { content_json: string }
        ).content_json,
      ) as Record<string, unknown>;
      expect(card).toMatchObject({
        kind: 'checkpoint',
        merged_payment: true,
        spend_fingerprint: fingerprint,
      });
      expect((card['payment_approval'] as Record<string, unknown>)['risk_tier']).toBe('high');
      expect((card['payment_approval'] as Record<string, unknown>)['scope']).toBe('once');

      const decided = decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: cpRow.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      expect(decided.run.status).toBe('running');
      const linkedApprovalId = decided.checkpoint.linked_approval_id!;
      const approval = h.approvalGate.getById(linkedApprovalId);
      expect(approval).toMatchObject({
        status: 'approved',
        risk_tier: 'high',
        scope: 'once',
        checkpoint_id: cpRow.id,
        spend_fingerprint: fingerprint,
        granted_by_device_id: 'dev_test',
      });

      // Incomplete spend facts never merge: payment_request_json stays empty even if offered.
      const incompleteRequest = buildSpendCheckpointRequest(
        { target: 'Bookshop' },
        { impactSummary: spendContext.impact_summary },
      );
      let call2 = 0;
      const h2 = setupRuntime(() => textResponse('unused'));
      try {
        const adapter2: WorkerAdapter = {
          kind: 'builtin',
          label: 'No Merge Adapter',
          isAvailable: () => true,
          execute: async () => {
            call2 += 1;
            return {
              status: 'interrupted',
              summary: '等待确认',
              artifacts: [],
              acceptancePassed: false,
              interruption: {
                awaiting: 'checkpoint',
                checkpoint_request: incompleteRequest,
                payment_request: paymentRequest,
                merge_payment: true,
                spend_fingerprint: canonicalSpendFingerprint({ target: 'Bookshop' }),
              },
            };
          },
        };
        const registry2 = new WorkerRegistry();
        registry2.register(adapter2);
        const worker2 = makeWorker(h2, { registry: registry2 });
        const run2 = spawnRun(h2.runStore, 'ck:no-merge');
        await worker2.drainQueuedRuns(1);
        expect(call2).toBe(1);
        const cp2 = h2.db
          .prepare(
            'SELECT payment_request_json, card_message_id FROM human_checkpoints WHERE run_id = ?',
          )
          .get(run2) as { payment_request_json: string; card_message_id: string };
        expect(cp2.payment_request_json).toBe('{}');
        expect(
          JSON.parse(
            (
              h2.db
                .prepare('SELECT content_json FROM messages WHERE id = ?')
                .get(cp2.card_message_id) as {
                content_json: string;
              }
            ).content_json,
          ).merged_payment,
        ).toBe(false);
      } finally {
        h2.cleanup();
      }
    } finally {
      h.cleanup();
    }
  });

  it('reissues only the payment confirmation when the bound payment approval expires', async () => {
    let call = 0;
    const h = setupRuntime(() => textResponse('unused'));
    try {
      const runId = spawnRun(h.runStore, 'ck:reconfirm-runtime');
      // Seed an approved spend checkpoint with an expired bound payment approval.
      const spendRequest = buildSpendCheckpointRequest(spendFacts, {
        impactSummary: spendContext.impact_summary,
      });
      const paymentRequest = buildPaymentApprovalRequest(spendContext);
      const cp = h.checkpointStore.createPendingWithCard({
        runId,
        threadId: 'thread_main',
        cardMessageId: 'msg_reconfirm_cp',
        request: spendRequest,
        paymentRequest,
        mergedPayment: true,
      });
      h.checkpointStore.applyDecision({
        checkpoint: cp.checkpoint,
        status: 'approved',
        decisionComment: null,
        decidedByDeviceId: 'dev_test',
      });
      const oldApproval = h.approvalGate.createPendingApproval({
        runId,
        cardMessageId: 'msg_old_payment',
        connector: 'browser',
        destination: 'shop.example.com',
        useCase: 'browser_purchase',
        impactSummary: spendContext.impact_summary,
        scope: 'once',
        riskTier: 'high',
        checkpointId: cp.checkpoint.id,
        spendFingerprint: canonicalSpendFingerprint(spendFacts),
        nowMs: Date.now() - 20 * 60 * 1000,
      });
      h.approvalGate.decideApproval(
        oldApproval.id,
        { decision: 'approve', decided_by_device_id: 'dev_test' },
        { nowMs: Date.now() - 20 * 60 * 1000 },
      );
      h.approvalGate.expireStaleApprovals(Date.now());
      h.checkpointStore.linkApproval(cp.checkpoint.id, oldApproval.id);

      const adapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Reconfirm Adapter',
        isAvailable: () => true,
        execute: async () => {
          call += 1;
          return {
            status: 'interrupted',
            summary: '等待重新确认支付',
            artifacts: [],
            acceptancePassed: false,
            interruption: {
              awaiting: 'payment_reconfirm',
              checkpoint_id: cp.checkpoint.id,
              spend_fingerprint: canonicalSpendFingerprint(spendFacts),
              spend: spendRequest.spend!,
              payment_request: paymentRequest,
              previous_approval_id: oldApproval.id,
            },
          };
        },
      };
      const registry = new WorkerRegistry();
      registry.register(adapter);
      const worker = makeWorker(h, { registry });
      await worker.drainQueuedRuns(1);
      expect(call).toBe(1);
      const waiting = h.runStore.requireRun(runId);
      expect(waiting.status).toBe('awaiting_approval');
      const newApprovalRow = h.db
        .prepare(
          `SELECT id, status, checkpoint_id, spend_fingerprint, reissued_from_approval_id, card_message_id
           FROM approvals WHERE run_id = ? AND id <> ? ORDER BY created_at DESC LIMIT 1`,
        )
        .get(runId, oldApproval.id) as {
        id: string;
        status: string;
        checkpoint_id: string;
        spend_fingerprint: string;
        reissued_from_approval_id: string;
        card_message_id: string;
      };
      expect(newApprovalRow).toMatchObject({
        status: 'pending',
        checkpoint_id: cp.checkpoint.id,
        spend_fingerprint: canonicalSpendFingerprint(spendFacts),
        reissued_from_approval_id: oldApproval.id,
      });
      const card = JSON.parse(
        (
          h.db
            .prepare('SELECT content_json FROM messages WHERE id = ?')
            .get(newApprovalRow.card_message_id) as { content_json: string }
        ).content_json,
      ) as Record<string, unknown>;
      expect(card).toMatchObject({
        kind: 'approval',
        title: '支付确认已过期',
        payment_reconfirm: true,
        checkpoint_id: cp.checkpoint.id,
      });
      expect(h.checkpointStore.getById(cp.checkpoint.id)?.status).toBe('approved');
      expect(h.checkpointStore.getById(cp.checkpoint.id)?.consumed_at).toBeNull();
      expect(h.checkpointStore.getById(cp.checkpoint.id)?.linked_approval_id).toBe(
        newApprovalRow.id,
      );
      const cpState = h.runStore.getLatestCheckpoint<Record<string, unknown>>(runId)?.state;
      expect(cpState).toMatchObject({
        awaiting: 'approval',
        approval_id: newApprovalRow.id,
        checkpoint_id: cp.checkpoint.id,
        payment_reconfirm: true,
      });
      const reissueAudit = h.db
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'approval.reissued'")
        .get() as { cnt: number };
      expect(reissueAudit.cnt).toBe(1);
    } finally {
      h.cleanup();
    }
  });
});

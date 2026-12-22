import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import type { VerificationBrief } from '@ailora/protocol';
import { ApprovalGate, CheckpointStore } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { SYSTEM_META_KEYS, writeSystemMeta } from '../config/system-meta.js';
import { updateRunBrief } from '../orchestrator/brief-revisions.js';
import { enqueueSteer } from '../orchestrator/signal-bus.js';
import { decideHumanCheckpoint } from '../interaction/checkpoint-routes.js';
import { ModelGateway } from '../llm/index.js';
import {
  RunWorker,
  RunStore,
  createSqliteFallbackDeskBridge,
  extendEvaluatorBudgetForUser,
  getTaskPausedReason,
  resumePausedRun,
} from '../orchestrator/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { BuiltinGeneralWorkerAdapter, WorkerRegistry } from '../worker/index.js';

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

function makePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function isEvaluatorPrompt(raw: string): boolean {
  return raw.includes('Ailora Clean-Room Evaluator');
}

function evaluatorPass(
  raw: string,
  idSuffix = 'pass',
  criteria: readonly string[] = [],
): MockResponse {
  const refs = [
    ...raw
      .replace(
        /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
        '',
      )
      .matchAll(/ev_[0-9a-f]{24}/g),
  ].map((match) => match[0]);
  if (refs.length === 0) {
    return toolResponse('artifact_glob', { pattern: '*' }, `tc_eval_glob_${idSuffix}`);
  }
  const ref = refs[refs.length - 1]!;
  return toolResponse(
    'submit_verdict',
    {
      verdict: 'pass',
      summary: '客观要求满足。',
      evidence_refs: [ref],
      criteria: criteria.map((criterion) => ({
        criterion,
        status: 'satisfied' as const,
        evidence_refs: [ref],
      })),
    },
    `tc_eval_verdict_${idSuffix}`,
  );
}

function setupRuntime(handler: (options: unknown) => MockResponse) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-human-routing-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
  ).run(nowIso, nowIso);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('human-routing-test-master-key-32bytes');
  vault.setSecret('cred://openai', 'sk-human-routing-fake');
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
          modelId: 'routing-mock',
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

function spawnRun(
  store: RunStore,
  key: string,
  brief: VerificationBrief,
  options: { readonly title?: string; readonly criteria?: readonly string[] } = {},
): string {
  return store.spawnRun({
    schema_version: '1.0',
    idempotency_key: key,
    trace_id: `tr_${key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: options.title ?? '交付检查',
    intent: options.title ?? '交付检查',
    acceptance_criteria: [...(options.criteria ?? [])],
    mode: 'react',
    credential_scope: [],
    constraints: { max_rounds: 8, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
    input_refs: [],
    verification_brief: brief,
  }).run.id;
}

function writeWorkspaceFile(
  h: ReturnType<typeof setupRuntime>,
  runId: string,
  rel: string,
  bytes: Buffer | string,
): void {
  const dir = join(h.dir, 'tasks', runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, rel), bytes);
}

function makeWorker(
  h: ReturnType<typeof setupRuntime>,
  presentations: Array<{ action: string; includeDeliverables: boolean }>,
) {
  const registry = new WorkerRegistry();
  registry.register(new BuiltinGeneralWorkerAdapter());
  return new RunWorker(h.db, h.runStore, h.gateway, undefined, {
    dataDir: h.dir,
    approvalGate: h.approvalGate,
    deskBridge: h.deskBridge,
    workerRegistry: registry,
    onPresentation: async (request) => {
      presentations.push({
        action: request.runtimeAction,
        includeDeliverables: request.includeDeliverables,
      });
      return {
        deliverToChat: true,
        action: request.runtimeAction,
        safeSummaryKey: request.runtimeSafeSummaryKey,
        presentationText: '已经准备好交付。',
        includeDeliverables: request.includeDeliverables,
      };
    },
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

describe('ADR-0051 human delivery routing, media floor checks, and verifier boundary', () => {
  it('routes image deliverables through deterministic checks to a delivery checkpoint and delivers only after approval', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        verifierCalls += 1;
        return evaluatorPass(raw, `media_${verifierCalls}`);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '海报已经画好。', deliverable_paths: ['poster.png'] },
          `tc_finish_${workerCalls}`,
        );
      }
      return textResponse('海报已完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:media:approve',
        {
          deliverable_count: 1,
          artifact_kind: 'image_png',
          artifact_kinds: ['image_png'],
        },
        { title: '做一张海报' },
      );
      const runRow = h.runStore.requireRun(runId);
      expect(runRow.verification_route).toBe('independent_eval');
      expect(runRow.route_rule_id).toBe('R-EVAL-01');
      expect(runRow.route_human_checkpoint_required).toBe(1);
      expect(JSON.parse(runRow.route_human_checkpoint_reasons_json ?? '[]')).toContain(
        'human_only_artifact_kind',
      );
      writeWorkspaceFile(h, runId, 'poster.png', makePng(64, 32));

      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);
      const waiting = h.runStore.requireRun(runId);
      expect(waiting.status).toBe('awaiting_user');
      const rows = h.checkpointStore.listRowsByRun(runId);
      expect(rows).toHaveLength(1);
      const checkpoint = rows[0]!;
      expect(checkpoint.kind).toBe('delivery');
      expect(checkpoint.status).toBe('pending');
      expect(checkpoint.checkpoint_key).toMatch(/^delivery:/);
      const card = JSON.parse(
        (
          h.db
            .prepare('SELECT content_json FROM messages WHERE id = ?')
            .get(checkpoint.card_message_id) as { content_json: string }
        ).content_json,
      ) as Record<string, unknown>;
      expect(card).toMatchObject({
        kind: 'checkpoint',
        checkpoint_kind: 'delivery',
        status: 'pending',
      });
      const evidence = card['evidence'] as Array<Record<string, unknown>>;
      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject({
        kind: 'image',
        title: expect.stringContaining('poster'),
        mime_type: 'image/png',
      });
      expect(typeof evidence[0]?.['library_item_id']).toBe('string');
      expect(verifierCalls).toBeGreaterThanOrEqual(1);
      expect(
        h.db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE agent_role = 'verifier'").get(),
      ).not.toEqual({ cnt: 0 });
      expect(
        h.db
          .prepare('SELECT COUNT(*) AS cnt FROM verification_decisions WHERE run_id = ?')
          .get(runId),
      ).not.toEqual({ cnt: 0 });
      expect(presentations).toHaveLength(0);
      // No worker bubbles/cards leaked as assistant messages.
      expect(
        h.db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'assistant'")
          .get(runId),
      ).toEqual({ cnt: 0 });

      const verifierCallsBeforeApprove = verifierCalls;
      let resumed = 0;
      decideHumanCheckpoint(
        checkpointDeps(h, () => (resumed += 1)),
        {
          checkpointId: checkpoint.id,
          decision: { decision: 'approved' },
          actorDeviceId: 'dev_test',
        },
      );
      expect(resumed).toBe(1);
      await worker.drainQueuedRuns(1);
      const done = h.runStore.requireRun(runId);
      expect(done.status).toBe('completed');
      expect(h.checkpointStore.getById(checkpoint.id)?.status).toBe('approved');
      expect(presentations.some((p) => p.action === 'deliver')).toBe(true);
      // Human approval of the unchanged frozen snapshot reuses the verified snapshot result
      // instead of dispatching a duplicate Clean-Room Evaluator run.
      expect(verifierCalls).toBe(verifierCallsBeforeApprove);
      const handoffRow = h.db
        .prepare(
          'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
        )
        .get(runId) as { structured_json: string };
      const handoff = JSON.parse(handoffRow.structured_json) as Record<string, unknown>;
      expect(handoff['status']).toBe('completed');
      expect(handoff['checkpoint_refs']).toEqual([checkpoint.id]);
      const acceptanceEvidence = handoff['acceptance_evidence'] as Array<Record<string, unknown>>;
      expect(
        acceptanceEvidence.some(
          (entry) =>
            entry['kind'] === 'human' &&
            entry['check_id'] === 'human.checkpoint' &&
            entry['status'] === 'passed' &&
            entry['evidence_ref'] === checkpoint.id,
        ),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('replays clean approved human gates without rerunning the worker model or evaluator', async () => {
    let workerCalls = 0;
    let evaluatorCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        evaluatorCalls += 1;
        return evaluatorPass(raw, `clean_gate_${evaluatorCalls}`, ['短文存在']);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '短文写好了。', deliverable_paths: ['a.md'] },
          `tc_clean_finish_${workerCalls}`,
        );
      }
      return textResponse('短文已完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:clean-gate-replay',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风温柔'],
          human_checkpoints: [{ id: 'tone-review', kind: 'aesthetic', title: '确认文风' }],
        },
        { title: '写一篇温柔短文', criteria: ['短文存在'] },
      );
      writeWorkspaceFile(h, runId, 'a.md', '# 短文\n\n温柔的文字。\n');
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      const initialRows = h.checkpointStore.listRowsByRun(runId);
      expect(initialRows).toHaveLength(1);
      expect(initialRows[0]?.checkpoint_key).toBe('tone-review');
      expect(initialRows[0]?.status).toBe('pending');
      const workerCallsAfterFirst = workerCalls;
      const evaluatorCallsAfterFirst = evaluatorCalls;
      expect(workerCallsAfterFirst).toBeGreaterThan(0);
      expect(evaluatorCallsAfterFirst).toBeGreaterThanOrEqual(1);

      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: initialRows[0]!.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);
      // Clean approval replays the finished deliverables: no worker rerun, no duplicate eval.
      expect(workerCalls).toBe(workerCallsAfterFirst);
      expect(evaluatorCalls).toBe(evaluatorCallsAfterFirst);
      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      const gatedRows = h.checkpointStore.listRowsByRun(runId);
      expect(gatedRows).toHaveLength(2);
      expect(gatedRows[0]?.status).toBe('approved');
      expect(gatedRows[1]?.kind).toBe('delivery');
      expect(gatedRows[1]?.status).toBe('pending');

      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: gatedRows[1]!.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);
      expect(workerCalls).toBe(workerCallsAfterFirst);
      expect(evaluatorCalls).toBe(evaluatorCallsAfterFirst);
      const done = h.runStore.requireRun(runId);
      expect(done.status).toBe('completed');
      expect(done.acceptance_status).toBe('verified_pass');
      expect(presentations.some((item) => item.action === 'deliver')).toBe(true);
      expect(
        h.db
          .prepare(
            'SELECT COUNT(*) AS cnt FROM human_checkpoints WHERE run_id = ? AND injected_at IS NULL',
          )
          .get(runId),
      ).toEqual({ cnt: 0 });
      expect(
        h.db
          .prepare(
            `SELECT value_json FROM run_context
             WHERE run_id = ? AND key = 'acceptance_pending_gate_deliverables_v1'`,
          )
          .get(runId),
      ).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  it('does not replay stale deliverables when a brief revision arrives during a clean human gate', async () => {
    let workerCalls = 0;
    let evaluatorCalls = 0;
    const workerPrompts: string[] = [];
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        evaluatorCalls += 1;
        const criteria = raw.includes('标题温柔') ? ['短文存在', '标题温柔'] : ['短文存在'];
        return evaluatorPass(raw, `brief_gate_${evaluatorCalls}`, criteria);
      }
      workerCalls += 1;
      workerPrompts.push(raw);
      return toolResponse(
        'finish',
        { summary: '短文写好了。', deliverable_paths: ['a.md'] },
        `tc_brief_finish_${workerCalls}`,
      );
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:brief-revision-during-gate',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风温柔'],
          human_checkpoints: [{ id: 'tone-review', kind: 'aesthetic', title: '确认文风' }],
        },
        { title: '写一篇温柔短文', criteria: ['短文存在'] },
      );
      writeWorkspaceFile(h, runId, 'a.md', '# 短文\n\n温柔的文字。\n');
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      const checkpoint = h.checkpointStore.listRowsByRun(runId)[0]!;
      const workerCallsAfterFirst = workerCalls;

      updateRunBrief({
        db: h.db,
        runId,
        createdBy: 'user',
        instruction: '请把标题改得更温柔一些',
        acceptanceCriteria: ['短文存在', '标题温柔'],
      });
      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: checkpoint.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);
      expect(workerCalls).toBeGreaterThan(workerCallsAfterFirst);
      expect(
        workerPrompts.some(
          (prompt) => prompt.includes('请把标题改得更温柔一些') && prompt.includes('标题温柔'),
        ),
      ).toBe(true);
      const pendingSignals = h.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM router_signals
           WHERE run_id = ? AND signal_type = 'worker.steer' AND status = 'pending'`,
        )
        .get(runId);
      expect(pendingSignals).toEqual({ cnt: 0 });
    } finally {
      h.cleanup();
    }
  });

  it('does not replay stale deliverables when a mid-flight steer is pending at a clean human gate', async () => {
    let workerCalls = 0;
    let evaluatorCalls = 0;
    const workerPrompts: string[] = [];
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        evaluatorCalls += 1;
        return evaluatorPass(raw, `steer_gate_${evaluatorCalls}`, ['短文存在']);
      }
      workerCalls += 1;
      workerPrompts.push(raw);
      return toolResponse(
        'finish',
        { summary: '短文写好了。', deliverable_paths: ['a.md'] },
        `tc_steer_finish_${workerCalls}`,
      );
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:steer-during-gate',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风温柔'],
          human_checkpoints: [{ id: 'tone-review', kind: 'aesthetic', title: '确认文风' }],
        },
        { title: '写一篇温柔短文', criteria: ['短文存在'] },
      );
      writeWorkspaceFile(h, runId, 'a.md', '# 短文\n\n温柔的文字。\n');
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      const checkpoint = h.checkpointStore.listRowsByRun(runId)[0]!;
      const workerCallsAfterFirst = workerCalls;

      enqueueSteer(h.db, {
        runId,
        threadId: 'thread_main',
        instruction: '请在结尾补一句晚安',
      });
      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: checkpoint.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);
      expect(workerCalls).toBeGreaterThan(workerCallsAfterFirst);
      expect(workerPrompts.some((prompt) => prompt.includes('请在结尾补一句晚安'))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('re-runs the evaluator when artifacts change after a requested-change checkpoint', async () => {
    let workerCalls = 0;
    let evaluatorCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        evaluatorCalls += 1;
        return evaluatorPass(raw, `changed_${evaluatorCalls}`, ['内容准确']);
      }
      workerCalls += 1;
      if (workerCalls === 1) {
        return toolResponse(
          'finish',
          { summary: '初稿写好了。', deliverable_paths: ['essay.md'] },
          'tc_changed_finish_initial',
        );
      }
      if (workerCalls === 2) {
        return toolResponse('read', { path: 'essay.md' }, 'tc_changed_read');
      }
      if (workerCalls === 3) {
        return toolResponse(
          'write',
          {
            path: 'essay.md',
            content: '# 随笔\n\n第二版，文字更克制，内容准确。\n',
          },
          'tc_changed_write',
        );
      }
      if (workerCalls === 4) {
        return toolResponse(
          'finish',
          { summary: '已按意见修改。', deliverable_paths: ['essay.md'] },
          'tc_changed_finish',
        );
      }
      return textResponse('已完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:changed-artifact',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风克制'],
        },
        { title: '写一篇随笔', criteria: ['内容准确'] },
      );
      writeWorkspaceFile(h, runId, 'essay.md', '# 随笔\n\n第一版。\n');
      const worker = makeWorker(h, []);
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      const firstCheckpoint = h.checkpointStore.listRowsByRun(runId)[0]!;
      const evaluatorCallsBeforeChanges = evaluatorCalls;
      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: firstCheckpoint.id,
        decision: { decision: 'changes_requested', comment: '请再克制一些' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      expect(evaluatorCalls).toBeGreaterThan(evaluatorCallsBeforeChanges);
      const checkpoints = h.checkpointStore.listRowsByRun(runId);
      expect(checkpoints).toHaveLength(2);
      expect(checkpoints[0]?.status).toBe('changes_requested');
      expect(checkpoints[1]?.status).toBe('pending');
      expect(checkpoints[1]?.checkpoint_key).not.toBe(firstCheckpoint.checkpoint_key);
      expect(readFileSync(join(h.dir, 'tasks', runId, 'essay.md'), 'utf8')).toContain('第二版');
      expect(
        (
          h.db
            .prepare('SELECT COUNT(*) AS cnt FROM verification_decisions WHERE run_id = ?')
            .get(runId) as { cnt: number }
        ).cnt,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      h.cleanup();
    }
  });

  it('keeps the human delivery checkpoint for external image commitments and fallback route data', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        verifierCalls += 1;
        return evaluatorPass(raw, `ext_${verifierCalls}`);
      }
      workerCalls += 1;
      if (workerCalls === 1) {
        return toolResponse(
          'finish',
          { summary: '对外发布的海报已画好。', deliverable_paths: ['poster.png'] },
          `tc_finish_${workerCalls}`,
        );
      }
      return textResponse('海报已完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:media:external',
        {
          deliverable_count: 1,
          artifact_kind: 'image_png',
          artifact_kinds: ['image_png'],
          external_commitment: true,
        },
        { title: '对外发布一张海报' },
      );
      const runRow = h.runStore.requireRun(runId);
      expect(runRow.verification_route).toBe('independent_eval');
      expect(runRow.route_rule_id).toBe('R-EVAL-EXT-01');
      expect(runRow.route_human_checkpoint_required).toBe(1);
      expect(JSON.parse(runRow.route_human_checkpoint_reasons_json ?? '[]')).toEqual(
        expect.arrayContaining(['external_commitment', 'human_only_artifact_kind']),
      );
      writeWorkspaceFile(h, runId, 'poster.png', makePng(64, 32));
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);
      expect(verifierCalls).toBeGreaterThanOrEqual(1);
      const waiting = h.runStore.requireRun(runId);
      expect(waiting.status).toBe('awaiting_user');
      const rows = h.checkpointStore.listRowsByRun(runId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.kind).toBe('delivery');
      expect(rows[0]?.status).toBe('pending');
      expect(presentations).toHaveLength(0);

      // Defense in depth: even if persisted route metadata was missing the human flag, the
      // human-only brief artifact kind still forces a delivery checkpoint.
      const fallbackRunId = spawnRun(
        h.runStore,
        'human:media:route-fallback',
        {
          deliverable_count: 1,
          artifact_kind: 'image_png',
          artifact_kinds: ['image_png'],
        },
        { title: '兜底交付检查' },
      );
      h.db
        .prepare(
          `UPDATE runs SET verification_route = 'check_plus_verifier', route_rule_id = 'R-COMPLEX-01',
             route_human_checkpoint_required = 0, route_human_checkpoint_reasons_json = '[]'
           WHERE id = ?`,
        )
        .run(fallbackRunId);
      writeWorkspaceFile(h, fallbackRunId, 'poster.png', makePng(32, 32));
      workerCalls = 0;
      verifierCalls = 0;
      await worker.drainQueuedRuns(1);
      const fallbackWaiting = h.runStore.requireRun(fallbackRunId);
      expect(fallbackWaiting.status).toBe('awaiting_user');
      const fallbackRows = h.checkpointStore.listRowsByRun(fallbackRunId);
      expect(fallbackRows.some((row) => row.kind === 'delivery' && row.status === 'pending')).toBe(
        true,
      );
    } finally {
      h.cleanup();
    }
  });

  it('keeps verifier scoped to objective criteria and requires a human checkpoint for subjective criteria with changes/reject lifecycle', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const verifierPrompts: string[] = [];
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        verifierCalls += 1;
        verifierPrompts.push(raw);
        return evaluatorPass(raw, `text_${verifierCalls}`, ['内容准确']);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '文章写好了。', deliverable_paths: ['essay.md'] },
          `tc_finish_${workerCalls}`,
        );
      }
      return textResponse('文章已完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:verifier-then-human',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风克制'],
        },
        { title: '写一篇随笔', criteria: ['内容准确'] },
      );
      const runRow = h.runStore.requireRun(runId);
      expect(runRow.verification_route).toBe('independent_eval');
      expect(runRow.route_rule_id).toBe('R-EVAL-01');
      expect(runRow.route_human_checkpoint_required).toBe(1);
      expect(JSON.parse(runRow.route_human_checkpoint_reasons_json ?? '[]')).toContain(
        'declared_human_criteria',
      );
      writeWorkspaceFile(h, runId, 'essay.md', '# 随笔\n\n内容准确，条理清楚。\n');

      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);
      expect(verifierCalls).toBeGreaterThanOrEqual(1);
      for (const prompt of verifierPrompts) {
        expect(prompt).not.toContain('文风克制');
        expect(prompt).toContain('withheld from evaluator');
      }
      const verification = h.db
        .prepare(
          'SELECT verdict FROM verification_decisions WHERE run_id = ? ORDER BY checked_at DESC LIMIT 1',
        )
        .get(runId) as { verdict: string };
      expect(verification.verdict).toBe('pass');
      const waiting = h.runStore.requireRun(runId);
      expect(waiting.status).toBe('awaiting_user');
      const checkpoints = h.checkpointStore.listRowsByRun(runId);
      expect(checkpoints).toHaveLength(1);
      const first = h.checkpointStore.getById(checkpoints[0]!.id)!;
      expect(first.kind).toBe('delivery');
      expect(first.status).toBe('pending');
      expect(first.prompt).toContain('需要你亲自判断');
      expect(first.prompt).toContain('文风克制');
      expect(first.evidence.length).toBeGreaterThan(0);
      expect(first.evidence[0]?.kind).toBe('document');

      // Request changes: resumes worker, re-enters acceptance, and asks for approval again.
      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: first.id,
        decision: { decision: 'changes_requested', comment: '文风再克制一些' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);
      const waitingAfterChanges = h.runStore.requireRun(runId);
      expect(waitingAfterChanges.status).toBe('awaiting_user');
      const afterChanges = h.checkpointStore.listRowsByRun(runId);
      expect(afterChanges).toHaveLength(2);
      expect(afterChanges[0]?.status).toBe('changes_requested');
      const second = afterChanges[1]!;
      expect(second.status).toBe('pending');
      expect(second.checkpoint_key).toBe(first.checkpoint_key);
      expect(second.id).not.toBe(first.id);
      const steer = h.db
        .prepare(
          "SELECT payload_json FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer' ORDER BY created_at DESC LIMIT 1",
        )
        .get(runId) as { payload_json: string };
      expect(steer.payload_json).toContain('文风再克制一些');

      // Reject: cancels the run without any further model call or user bubble.
      const callsBeforeReject = workerCalls + verifierCalls;
      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: second.id,
        decision: { decision: 'rejected' },
        actorDeviceId: 'dev_test',
      });
      const cancelled = h.runStore.requireRun(runId);
      expect(cancelled.status).toBe('cancelled');
      await worker.drainQueuedRuns(1);
      expect(workerCalls + verifierCalls).toBe(callsBeforeReject);
      expect(
        h.db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'assistant'")
          .get(runId),
      ).toEqual({ cnt: 0 });
    } finally {
      h.cleanup();
    }
  });

  it('replays repaired deliverables after clean delivery approval without rerunning the worker', async () => {
    let mode: 'initial' | 'repair' | 'resume' = 'initial';
    let initialCalls = 0;
    let repairCalls = 0;
    let resumeCalls = 0;
    const finishSummaries: string[] = [];
    let evaluatorSessions = 0;
    const h = setupRuntime((options) => {
      const rawOptions = JSON.stringify(options);
      if (isEvaluatorPrompt(rawOptions)) {
        const refs = [
          ...rawOptions
            .replace(
              /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
              '',
            )
            .matchAll(/ev_[0-9a-f]{24}/g),
        ].map((match) => match[0]);
        if (refs.length === 0) {
          evaluatorSessions += 1;
          return toolResponse(
            'artifact_glob',
            { pattern: '*' },
            `tc_repair_eval_glob_${evaluatorSessions}`,
          );
        }
        const ref = refs[refs.length - 1]!;
        if (evaluatorSessions === 1) {
          return toolResponse(
            'submit_verdict',
            {
              verdict: 'needs_fix',
              summary: '交付内容为空，需要补全正文。',
              evidence_refs: [ref],
              required_changes: ['补全正文内容'],
              criteria: [{ criterion: '内容完整', status: 'failed', evidence_refs: [ref] }],
            },
            'tc_repair_eval_needs_fix',
          );
        }
        return toolResponse(
          'submit_verdict',
          {
            verdict: 'pass',
            summary: '修复后的内容满足要求。',
            evidence_refs: [ref],
            criteria: [{ criterion: '内容完整', status: 'satisfied', evidence_refs: [ref] }],
          },
          `tc_repair_eval_pass_${evaluatorSessions}`,
        );
      }
      const prompt = ((options as { prompt?: Array<{ role: string; content: unknown }> }).prompt ??
        []) as Array<{ role: string; content: unknown }>;
      const lastUser = [...prompt].reverse().find((m) => m.role === 'user');
      const rawUser = JSON.stringify(lastUser?.content ?? '');
      const currentMode: 'initial' | 'repair' | 'resume' = rawUser.includes(
        'human_checkpoint_decision',
      )
        ? 'resume'
        : rawUser.includes('acceptance_feedback')
          ? 'repair'
          : 'initial';
      if (currentMode !== mode) {
        mode = currentMode;
        initialCalls = 0;
        repairCalls = 0;
        resumeCalls = 0;
      }
      if (mode === 'repair') {
        repairCalls += 1;
        if (repairCalls === 1) {
          return toolResponse('read', { path: 'essay.md' }, 'tc_repair_read');
        }
        if (repairCalls === 2) {
          return toolResponse(
            'write',
            {
              path: 'essay.md',
              content: `# 随笔

文风克制，内容准确。
`,
            },
            'tc_repair_write',
          );
        }
        if (repairCalls === 3) {
          finishSummaries.push('修复完成');
          return toolResponse(
            'finish',
            { summary: '修复完成', deliverable_paths: ['essay.md'] },
            'tc_repair_finish',
          );
        }
        return textResponse('修复已完成。');
      }
      if (mode === 'resume') {
        resumeCalls += 1;
        if (resumeCalls === 1) {
          finishSummaries.push('确认后交付');
          return toolResponse(
            'finish',
            { summary: '确认后交付', deliverable_paths: ['essay.md'] },
            'tc_resume_finish',
          );
        }
        return textResponse('确认后交付。');
      }
      initialCalls += 1;
      if (initialCalls === 1) {
        finishSummaries.push('等待修复');
        return toolResponse(
          'finish',
          { summary: '等待修复', deliverable_paths: ['essay.md'] },
          'tc_initial_finish',
        );
      }
      return textResponse('等待修复。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:repair-then-checkpoint',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风克制'],
        },
        { title: '写一篇随笔', criteria: ['内容完整'] },
      );
      expect(h.runStore.requireRun(runId).verification_route).toBe('independent_eval');
      // First pass delivers an empty file so the deterministic check triggers a reserved repair.
      writeWorkspaceFile(h, runId, 'essay.md', '');
      const worker = makeWorker(h, []);
      await worker.drainQueuedRuns(1);
      // read -> write -> finish; finish is terminal so there is no extra confirmation call.
      expect(repairCalls).toBe(3);
      const waiting = h.runStore.requireRun(runId);
      expect(waiting.status).toBe('awaiting_user');
      const checkpoint = h.checkpointStore
        .listRowsByRun(runId)
        .find((row) => row.kind === 'delivery');
      expect(checkpoint?.status).toBe('pending');
      expect(
        h.db
          .prepare(
            "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'active_attempt_idempotency_key'",
          )
          .get(runId),
      ).toBeUndefined();
      const finishStepsBefore = (
        h.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ? AND capability = 'worker.finish'",
          )
          .get(runId) as { cnt: number }
      ).cnt;
      expect(finishStepsBefore).toBe(2);

      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: checkpoint!.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);
      const done = h.runStore.requireRun(runId);
      expect(done.status).toBe('completed');
      expect(done.acceptance_status).toBe('verified_pass');
      // A clean approval replays the repaired deliverable snapshot captured at the gate; it must
      // neither rerun the worker nor replay a stale repair idempotency finish result.
      expect(resumeCalls).toBe(0);
      const finishStepsAfter = (
        h.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ? AND capability = 'worker.finish'",
          )
          .get(runId) as { cnt: number }
      ).cnt;
      expect(finishStepsAfter).toBe(finishStepsBefore);
      expect(
        h.db
          .prepare(
            "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'active_attempt_idempotency_key'",
          )
          .get(runId),
      ).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  it('never reaches human checkpoint or evaluator when the carrier floor keeps failing and fuses exhaust', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        verifierCalls += 1;
        return evaluatorPass(raw, `det_${verifierCalls}`);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '画好了。', deliverable_paths: ['broken.png'] },
          `tc_finish_${workerCalls}`,
        );
      }
      return textResponse('完成了。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:det-fail',
        {
          deliverable_count: 1,
          artifact_kind: 'image_png',
          artifact_kinds: ['image_png'],
          human_judgment_criteria: ['画面是否合意'],
        },
        { title: '画一张海报' },
      );
      writeWorkspaceFile(h, runId, 'broken.png', 'not-a-png-file');
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);
      const finalRun = h.runStore.requireRun(runId);
      expect(finalRun.status).not.toBe('awaiting_user');
      expect(verifierCalls).toBe(0);
      expect(
        h.db.prepare('SELECT COUNT(*) AS cnt FROM human_checkpoints WHERE run_id = ?').get(runId),
      ).toEqual({ cnt: 0 });
      expect(
        h.db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'card'")
          .get(runId),
      ).toEqual({ cnt: 0 });
      expect(
        h.db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE agent_role = 'verifier'").get(),
      ).toEqual({ cnt: 0 });
      expect(workerCalls).toBeGreaterThanOrEqual(3);
    } finally {
      h.cleanup();
    }
  });

  it('preserves human routing fields when reconcileRoute upgrades a check_only run', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        verifierCalls += 1;
        return evaluatorPass(raw, `reconcile_${verifierCalls}`);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '两篇短文写好了。', deliverable_paths: ['a.md', 'b.md'] },
          `tc_finish_${workerCalls}`,
        );
      }
      return textResponse('短文已完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:reconcile-check-only',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          check_criteria: [{ check_id: 'doc.file_exists' }],
        },
        { title: '写两篇短文' },
      );
      expect(h.runStore.requireRun(runId).verification_route).toBe('independent_eval');
      // Simulate a brief revision that added human criteria without yet recomputing the route:
      // reconcileRoute must re-derive with human fields and upgrade instead of dropping them.
      h.db.prepare('UPDATE runs SET verification_brief_json = ? WHERE id = ?').run(
        JSON.stringify({
          deliverable_count: 2,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document', 'markdown_document'],
          check_criteria: [{ check_id: 'doc.file_exists' }],
          human_judgment_criteria: ['文风温柔'],
          human_checkpoints: [{ id: 'tone-review', kind: 'aesthetic', title: '确认文风' }],
        }),
        runId,
      );
      writeWorkspaceFile(h, runId, 'a.md', '# 第一篇\n\n温柔的文字。\n');
      writeWorkspaceFile(h, runId, 'b.md', '# 第二篇\n\n克制的文字。\n');

      const worker = makeWorker(h, []);
      await worker.drainQueuedRuns(1);

      const updated = h.runStore.requireRun(runId);
      expect(updated.verification_route).toBe('independent_eval');
      expect(updated.route_rule_id).toBe('R-EVAL-01');
      expect(updated.route_human_checkpoint_required).toBe(1);
      const reasons = JSON.parse(updated.route_human_checkpoint_reasons_json ?? '[]') as string[];
      expect(reasons).toContain('declared_human_criteria');
      expect(reasons).toContain('declared_checkpoint');
      expect(updated.status).toBe('awaiting_user');
      expect(verifierCalls).toBeGreaterThanOrEqual(1);
      expect(h.checkpointStore.listRowsByRun(runId).some((row) => row.status === 'pending')).toBe(
        true,
      );
    } finally {
      h.cleanup();
    }
  });

  it('replays finish deliverables on budget-checkpoint resume without rerunning the worker model', async () => {
    let workerCalls = 0;
    let evaluatorCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        evaluatorCalls += 1;
        return evaluatorPass(raw, `budget_resume_${evaluatorCalls}`, ['短文存在']);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '短文写好了。', deliverable_paths: ['a.md'] },
          `tc_budget_finish_${workerCalls}`,
        );
      }
      return textResponse('短文已完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:budget-checkpoint-replay',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
        },
        { title: '写一篇短文', criteria: ['短文存在'] },
      );
      writeWorkspaceFile(h, runId, 'a.md', '# 短文\n\n内容完整。\n');
      const budgetState = {
        version: 1,
        tier: 'light',
        elasticity: 1,
        reference: { calls: 30, time_ms: 180_000 },
        soft: { calls: 30, time_ms: 180_000, cost_usd: null },
        hard: { cost_usd: 1, remaining_task_usd: 1 },
        consumed: { calls: 30, cost_usd: 0.001, time_ms: 1000 },
        continuations: 0,
        user_added: { cost_usd: 0 },
        checkpoint: { state: 'none', last_at: null },
      };
      h.db
        .prepare(
          `INSERT INTO task_acceptance_state (root_run_id, evaluator_budget_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(root_run_id) DO UPDATE SET evaluator_budget_json = excluded.evaluator_budget_json`,
        )
        .run(runId, JSON.stringify(budgetState), new Date().toISOString());

      const worker = makeWorker(h, []);
      await worker.drainQueuedRuns(1);
      const paused = h.runStore.requireRun(runId);
      expect(paused.status).toBe('paused');
      expect(getTaskPausedReason(h.db, runId)).toBe('budget_checkpoint');
      const workerCallsAfterPause = workerCalls;
      const evaluatorCallsAfterPause = evaluatorCalls;
      expect(workerCallsAfterPause).toBeGreaterThan(0);
      expect(evaluatorCallsAfterPause).toBe(0);
      const savedRaw = h.db
        .prepare(
          `SELECT value_json FROM run_context
           WHERE run_id = ? AND key = 'acceptance_budget_resume_deliverables_v1'`,
        )
        .get(runId) as { value_json: string } | undefined;
      expect(savedRaw).toBeDefined();
      const saved = JSON.parse(savedRaw!.value_json) as Array<{ path?: string }>;
      expect(saved).toHaveLength(1);
      expect(saved[0]?.path).toMatch(/a\.md$/);

      // Explicitly extend budget and resume: acceptance replays the saved finish deliverables and
      // re-runs only the evaluator; the worker model is never invoked again.
      expect(extendEvaluatorBudgetForUser(h.db, runId, 0.5)).toBe(true);
      h.db.prepare('UPDATE runs SET max_cost_usd = max_cost_usd + ? WHERE id = ?').run(0.5, runId);
      h.db
        .prepare('UPDATE task_acceptance_state SET paused_reason = NULL WHERE root_run_id = ?')
        .run(runId);
      resumePausedRun({ db: h.db, store: h.runStore, runId });
      await worker.drainQueuedRuns(1);

      expect(workerCalls).toBe(workerCallsAfterPause);
      expect(evaluatorCalls).toBeGreaterThan(evaluatorCallsAfterPause);
      const done = h.runStore.requireRun(runId);
      expect(done.status).toBe('completed');
      expect(done.acceptance_status).toBe('verified_pass');
      expect(
        h.db
          .prepare(
            `SELECT value_json FROM run_context
             WHERE run_id = ? AND key = 'acceptance_budget_resume_deliverables_v1'`,
          )
          .get(runId),
      ).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  it('does not replay saved deliverables on budget resume when a steer is pending', async () => {
    let workerCalls = 0;
    let evaluatorCalls = 0;
    const workerPrompts: string[] = [];
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        evaluatorCalls += 1;
        return evaluatorPass(raw, `budget_steer_${evaluatorCalls}`, ['短文存在']);
      }
      workerCalls += 1;
      workerPrompts.push(raw);
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '短文写好了。', deliverable_paths: ['a.md'] },
          `tc_budget_steer_finish_${workerCalls}`,
        );
      }
      return textResponse('短文已完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'human:text:budget-checkpoint-steer',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
        },
        { title: '写一篇短文', criteria: ['短文存在'] },
      );
      writeWorkspaceFile(h, runId, 'a.md', '# 短文\n\n内容完整。\n');
      const budgetState = {
        version: 1,
        tier: 'light',
        elasticity: 1,
        reference: { calls: 30, time_ms: 180_000 },
        soft: { calls: 30, time_ms: 180_000, cost_usd: null },
        hard: { cost_usd: 1, remaining_task_usd: 1 },
        consumed: { calls: 30, cost_usd: 0.001, time_ms: 1000 },
        continuations: 0,
        user_added: { cost_usd: 0 },
        checkpoint: { state: 'none', last_at: null },
      };
      h.db
        .prepare(
          `INSERT INTO task_acceptance_state (root_run_id, evaluator_budget_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(root_run_id) DO UPDATE SET evaluator_budget_json = excluded.evaluator_budget_json`,
        )
        .run(runId, JSON.stringify(budgetState), new Date().toISOString());
      const worker = makeWorker(h, []);
      await worker.drainQueuedRuns(1);
      expect(h.runStore.requireRun(runId).status).toBe('paused');
      const workerCallsAfterPause = workerCalls;

      enqueueSteer(h.db, {
        runId,
        threadId: 'thread_main',
        instruction: '请补充一句结尾。',
      });
      expect(extendEvaluatorBudgetForUser(h.db, runId, 0.5)).toBe(true);
      h.db.prepare('UPDATE runs SET max_cost_usd = max_cost_usd + ? WHERE id = ?').run(0.5, runId);
      h.db
        .prepare('UPDATE task_acceptance_state SET paused_reason = NULL WHERE root_run_id = ?')
        .run(runId);
      resumePausedRun({ db: h.db, store: h.runStore, runId });
      await worker.drainQueuedRuns(1);

      expect(workerCalls).toBeGreaterThan(workerCallsAfterPause);
      expect(workerPrompts.some((prompt) => prompt.includes('请补充一句结尾。'))).toBe(true);
      expect(
        h.db
          .prepare(
            `SELECT value_json FROM run_context
             WHERE run_id = ? AND key = 'acceptance_budget_resume_deliverables_v1'`,
          )
          .get(runId),
      ).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  it('reconciles a valid-manifest check_only run when the brief adds human criteria', async () => {
    let workerCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        return evaluatorPass(raw, 'valid_manifest');
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '短文写好了。', deliverable_paths: ['a.md'] },
          `tc_finish_valid_${workerCalls}`,
        );
      }
      return textResponse('短文已完成。');
    });
    try {
      const runId = spawnRun(h.runStore, 'human:text:reconcile-valid-manifest', {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        artifact_kinds: ['markdown_document'],
        check_criteria: [{ check_id: 'doc.file_exists' }],
      });
      expect(h.runStore.requireRun(runId).verification_route).toBe('independent_eval');
      h.db.prepare('UPDATE runs SET verification_brief_json = ? WHERE id = ?').run(
        JSON.stringify({
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          check_criteria: [{ check_id: 'doc.file_exists' }],
          human_judgment_criteria: ['文风温柔'],
        }),
        runId,
      );
      writeWorkspaceFile(h, runId, 'a.md', '# 短文\n\n温柔的文字。\n');

      const worker = makeWorker(h, []);
      await worker.drainQueuedRuns(1);

      const updated = h.runStore.requireRun(runId);
      expect(updated.verification_route).toBe('independent_eval');
      expect(updated.route_rule_id).toBe('R-EVAL-01');
      expect(updated.route_human_checkpoint_required).toBe(1);
      const reasons = JSON.parse(updated.route_human_checkpoint_reasons_json ?? '[]') as string[];
      expect(reasons).toContain('declared_human_criteria');
      expect(updated.status).toBe('awaiting_user');
      expect(h.checkpointStore.listRowsByRun(runId).some((row) => row.status === 'pending')).toBe(
        true,
      );
    } finally {
      h.cleanup();
    }
  });

  it('auto-approves local delivery gates with honest audit and not_applicable evidence when ADR-0074 auto mode is enabled', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        verifierCalls += 1;
        return evaluatorPass(raw, `auto_local_${verifierCalls}`, ['内容准确']);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '文章写好了。', deliverable_paths: ['essay.md'] },
          `tc_finish_${workerCalls}`,
        );
      }
      return textResponse('文章已完成。');
    });
    try {
      writeSystemMeta(
        h.db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const runId = spawnRun(
        h.runStore,
        'human:text:auto-local-delivery',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风克制'],
        },
        { title: '写一篇随笔', criteria: ['内容准确'] },
      );
      writeWorkspaceFile(h, runId, 'essay.md', '# 随笔\n\n内容准确，条理清楚。\n');
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);

      expect(workerCalls).toBeGreaterThanOrEqual(1);
      expect(verifierCalls).toBeGreaterThanOrEqual(1);
      const done = h.runStore.requireRun(runId);
      expect(done.status).toBe('completed');
      expect(done.acceptance_status).toBe('verified_pass');
      expect(h.checkpointStore.listRowsByRun(runId)).toHaveLength(0);
      expect(presentations.some((item) => item.action === 'deliver')).toBe(true);

      const audits = h.db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'checkpoint.auto_passed' AND target_ref = ?",
        )
        .all(runId) as Array<{ metadata_json: string }>;
      expect(audits).toHaveLength(1);
      const metadata = JSON.parse(audits[0]!.metadata_json) as {
        checkpoint_keys?: string[];
        approved_checkpoint_ids?: string[];
      };
      expect(metadata.checkpoint_keys?.some((key) => key.startsWith('delivery:'))).toBe(true);
      expect(metadata.approved_checkpoint_ids).toEqual([]);

      const handoffRow = h.db
        .prepare(
          'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
        )
        .get(runId) as { structured_json: string };
      const handoff = JSON.parse(handoffRow.structured_json) as Record<string, unknown>;
      expect(handoff['status']).toBe('completed');
      expect(handoff['checkpoint_refs']).toBeUndefined();
      const acceptanceEvidence = handoff['acceptance_evidence'] as Array<Record<string, unknown>>;
      expect(
        acceptanceEvidence.some(
          (entry) =>
            entry['kind'] === 'human' &&
            entry['check_id'] === 'human.checkpoint' &&
            entry['status'] === 'not_applicable' &&
            entry['summary_ref'] === 'auto_approved_by_user_pref',
        ),
      ).toBe(true);
      expect(
        acceptanceEvidence.some(
          (entry) =>
            entry['kind'] === 'human' &&
            entry['check_id'] === 'human.checkpoint' &&
            entry['status'] === 'passed',
        ),
      ).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  it('keeps manual approval refs and passed human evidence when other local gates auto-pass', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        verifierCalls += 1;
        return evaluatorPass(raw, `auto_mixed_${verifierCalls}`, ['内容准确']);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '文章写好了。', deliverable_paths: ['essay.md'] },
          `tc_finish_${workerCalls}`,
        );
      }
      return textResponse('文章已完成。');
    });
    try {
      writeSystemMeta(
        h.db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const runId = spawnRun(
        h.runStore,
        'human:text:mixed-manual-auto',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风克制'],
          human_checkpoints: [
            { id: 'pick_direction', kind: 'direction', title: '确认方向', required: true },
            { id: 'look_check', kind: 'aesthetic', title: '确认观感', required: true },
          ],
        },
        { title: '写一篇随笔', criteria: ['内容准确'] },
      );
      writeWorkspaceFile(h, runId, 'essay.md', '# 随笔\n\n内容准确，条理清楚。\n');
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);

      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      const initialRows = h.checkpointStore.listRowsByRun(runId);
      expect(initialRows).toHaveLength(1);
      expect(initialRows[0]?.checkpoint_key).toBe('pick_direction');
      expect(initialRows[0]?.status).toBe('pending');
      const approvedId = initialRows[0]!.id;
      const workerCallsAfterFirst = workerCalls;
      const verifierCallsAfterFirst = verifierCalls;

      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: approvedId,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);

      expect(workerCalls).toBe(workerCallsAfterFirst);
      expect(verifierCalls).toBe(verifierCallsAfterFirst);
      const done = h.runStore.requireRun(runId);
      expect(done.status).toBe('completed');
      expect(done.acceptance_status).toBe('verified_pass');
      expect(presentations.some((item) => item.action === 'deliver')).toBe(true);
      const finalRows = h.checkpointStore.listRowsByRun(runId);
      expect(finalRows).toHaveLength(1);
      expect(finalRows[0]?.id).toBe(approvedId);
      expect(finalRows[0]?.status).toBe('approved');

      const handoffRow = h.db
        .prepare(
          'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
        )
        .get(runId) as { structured_json: string };
      const handoff = JSON.parse(handoffRow.structured_json) as Record<string, unknown>;
      expect(handoff['status']).toBe('completed');
      expect(handoff['checkpoint_refs']).toEqual([approvedId]);
      const acceptanceEvidence = handoff['acceptance_evidence'] as Array<Record<string, unknown>>;
      expect(
        acceptanceEvidence.some(
          (entry) =>
            entry['kind'] === 'human' &&
            entry['check_id'] === 'human.checkpoint' &&
            entry['status'] === 'passed' &&
            entry['evidence_ref'] === approvedId,
        ),
      ).toBe(true);
      expect(
        acceptanceEvidence.some(
          (entry) =>
            entry['kind'] === 'human' &&
            entry['check_id'] === 'human.checkpoint' &&
            entry['status'] === 'not_applicable',
        ),
      ).toBe(false);

      const audits = h.db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'checkpoint.auto_passed' AND target_ref = ?",
        )
        .all(runId) as Array<{ metadata_json: string }>;
      expect(audits).toHaveLength(1);
      const metadata = JSON.parse(audits[0]!.metadata_json) as {
        checkpoint_keys?: string[];
        approved_checkpoint_ids?: string[];
      };
      expect(metadata.checkpoint_keys).toEqual(
        expect.arrayContaining(['look_check', expect.stringMatching(/^delivery:/)]),
      );
      expect(metadata.approved_checkpoint_ids).toEqual([approvedId]);
    } finally {
      h.cleanup();
    }
  });

  it('keeps audit evidence when a declared local checkpoint auto-passes and delivery was already manually approved', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (isEvaluatorPrompt(raw)) {
        verifierCalls += 1;
        return evaluatorPass(raw, `auto_satisfied_${verifierCalls}`, ['内容准确']);
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '文章写好了。', deliverable_paths: ['essay.md'] },
          `tc_finish_${workerCalls}`,
        );
      }
      return textResponse('文章已完成。');
    });
    try {
      const baseBrief: VerificationBrief = {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        artifact_kinds: ['markdown_document'],
        human_judgment_criteria: ['文风克制'],
      };
      const runId = spawnRun(h.runStore, 'human:text:satisfied-auto-audit', baseBrief, {
        title: '写一篇随笔',
        criteria: ['内容准确'],
      });
      writeWorkspaceFile(h, runId, 'essay.md', '# 随笔\n\n内容准确，条理清楚。\n');
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);

      expect(h.runStore.requireRun(runId).status).toBe('awaiting_user');
      const initialRows = h.checkpointStore.listRowsByRun(runId);
      expect(initialRows).toHaveLength(1);
      const deliveryRow = initialRows[0]!;
      expect(deliveryRow.checkpoint_key).toMatch(/^delivery:/);
      expect(deliveryRow.status).toBe('pending');

      updateRunBrief({
        db: h.db,
        runId,
        createdBy: 'user',
        instruction: '补上观感确认',
        verificationBrief: {
          ...baseBrief,
          human_checkpoints: [
            { id: 'look_check', kind: 'aesthetic', title: '确认观感', required: true },
          ],
        },
      });
      writeSystemMeta(
        h.db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      decideHumanCheckpoint(checkpointDeps(h), {
        checkpointId: deliveryRow.id,
        decision: { decision: 'approved' },
        actorDeviceId: 'dev_test',
      });
      await worker.drainQueuedRuns(1);

      const done = h.runStore.requireRun(runId);
      expect(done.status).toBe('completed');
      expect(done.acceptance_status).toBe('verified_pass');
      expect(presentations.some((item) => item.action === 'deliver')).toBe(true);
      const finalRows = h.checkpointStore.listRowsByRun(runId);
      expect(finalRows).toHaveLength(1);
      expect(finalRows[0]?.id).toBe(deliveryRow.id);
      expect(finalRows[0]?.status).toBe('approved');

      const handoffRow = h.db
        .prepare(
          'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
        )
        .get(runId) as { structured_json: string };
      const handoff = JSON.parse(handoffRow.structured_json) as Record<string, unknown>;
      expect(handoff['status']).toBe('completed');
      expect(handoff['checkpoint_refs']).toEqual([deliveryRow.id]);
      const acceptanceEvidence = handoff['acceptance_evidence'] as Array<Record<string, unknown>>;
      expect(
        acceptanceEvidence.some(
          (entry) =>
            entry['kind'] === 'human' &&
            entry['check_id'] === 'human.checkpoint' &&
            entry['status'] === 'passed' &&
            entry['evidence_ref'] === deliveryRow.id,
        ),
      ).toBe(true);
      expect(
        acceptanceEvidence.some(
          (entry) =>
            entry['kind'] === 'human' &&
            entry['check_id'] === 'human.checkpoint' &&
            entry['status'] === 'not_applicable',
        ),
      ).toBe(false);

      const audits = h.db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'checkpoint.auto_passed' AND target_ref = ?",
        )
        .all(runId) as Array<{ metadata_json: string }>;
      expect(audits).toHaveLength(1);
      const metadata = JSON.parse(audits[0]!.metadata_json) as {
        checkpoint_keys?: string[];
        approved_checkpoint_ids?: string[];
      };
      expect(metadata.checkpoint_keys).toEqual(['look_check']);
      expect(metadata.approved_checkpoint_ids).toEqual([deliveryRow.id]);
    } finally {
      h.cleanup();
    }
  });
});

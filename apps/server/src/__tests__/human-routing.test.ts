import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import type { VerificationBrief } from '@ailora/protocol';
import { ApprovalGate, CheckpointStore } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { decideHumanCheckpoint } from '../interaction/checkpoint-routes.js';
import { ModelGateway } from '../llm/index.js';
import { RunWorker, RunStore, createSqliteFallbackDeskBridge } from '../orchestrator/index.js';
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
      if (raw.includes('Ailora Verifier')) {
        verifierCalls += 1;
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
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
      expect(runRow.verification_route).toBe('human_checkpoint');
      expect(runRow.route_rule_id).toBe('R-HUMAN-01');
      expect(runRow.route_human_checkpoint_required).toBe(1);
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
        width: 64,
        height: 32,
      });
      expect(typeof evidence[0]?.['library_item_id']).toBe('string');
      expect(verifierCalls).toBe(0);
      expect(
        h.db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE agent_role = 'verifier'").get(),
      ).toEqual({ cnt: 0 });
      expect(
        h.db
          .prepare('SELECT COUNT(*) AS cnt FROM verification_decisions WHERE run_id = ?')
          .get(runId),
      ).toEqual({ cnt: 0 });
      expect(presentations).toHaveLength(0);
      // No worker bubbles/cards leaked as assistant messages.
      expect(
        h.db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'assistant'")
          .get(runId),
      ).toEqual({ cnt: 0 });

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

  it('keeps the human delivery checkpoint for external image commitments and fallback route data', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (raw.includes('Ailora Verifier')) {
        verifierCalls += 1;
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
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
      expect(runRow.verification_route).toBe('external_commitment');
      expect(runRow.route_rule_id).toBe('R-EXT-01');
      expect(runRow.route_human_checkpoint_required).toBe(1);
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
      if (raw.includes('Ailora Verifier')) {
        verifierCalls += 1;
        verifierPrompts.push(raw);
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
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
      expect(runRow.verification_route).toBe('check_plus_verifier');
      expect(runRow.route_rule_id).toBe('R-COMPLEX-01');
      expect(runRow.route_human_checkpoint_required).toBe(1);
      writeWorkspaceFile(h, runId, 'essay.md', '# 随笔\n\n内容准确，条理清楚。\n');

      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);
      expect(verifierCalls).toBeGreaterThanOrEqual(1);
      for (const prompt of verifierPrompts) {
        expect(prompt).not.toContain('文风克制');
        expect(prompt).toContain('Never judge aesthetics');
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

  it('does not replay a stale repair idempotency key after an approved delivery checkpoint', async () => {
    let mode: 'initial' | 'repair' | 'resume' = 'initial';
    let initialCalls = 0;
    let repairCalls = 0;
    let resumeCalls = 0;
    const finishSummaries: string[] = [];
    const h = setupRuntime((options) => {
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
        { title: '写一篇随笔' },
      );
      expect(h.runStore.requireRun(runId).verification_route).toBe('human_checkpoint');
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
      expect(done.acceptance_status).toBe('passed');
      expect(resumeCalls).toBeGreaterThanOrEqual(1);
      expect(finishSummaries.at(-1)).toBe('确认后交付');
      // A fresh post-checkpoint attempt must actually execute finish instead of replaying the
      // repair attempt's cached finish result (which would leave finish state unset).
      const finishStepsAfter = (
        h.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ? AND capability = 'worker.finish'",
          )
          .get(runId) as { cnt: number }
      ).cnt;
      expect(finishStepsAfter).toBe(finishStepsBefore + 1);
    } finally {
      h.cleanup();
    }
  });

  it('never reaches human checkpoint or verifier when deterministic checks keep failing and repair caps exhaust', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (raw.includes('Ailora Verifier')) {
        verifierCalls += 1;
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
      }
      workerCalls += 1;
      if (workerCalls % 2 === 1) {
        return toolResponse(
          'finish',
          { summary: '写好了。', deliverable_paths: ['empty.md'] },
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
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风克制'],
        },
        { title: '写一篇随笔', criteria: ['内容准确'] },
      );
      writeWorkspaceFile(h, runId, 'empty.md', '');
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
      expect(workerCalls).toBeGreaterThanOrEqual(2);
    } finally {
      h.cleanup();
    }
  });

  it('preserves human routing fields when reconcileRoute upgrades a check_only run', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (raw.includes('Ailora Verifier')) {
        verifierCalls += 1;
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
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
      expect(h.runStore.requireRun(runId).verification_route).toBe('check_only');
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
      expect(updated.verification_route).toBe('human_checkpoint');
      expect(updated.route_rule_id).toBe('R-HUMAN-01');
      expect(updated.route_human_checkpoint_required).toBe(1);
      const reasons = JSON.parse(updated.route_human_checkpoint_reasons_json ?? '[]') as string[];
      expect(reasons).toContain('declared_human_criteria');
      expect(reasons).toContain('declared_checkpoint');
      expect(updated.status).toBe('awaiting_user');
      expect(verifierCalls).toBe(0);
      expect(h.checkpointStore.listRowsByRun(runId).some((row) => row.status === 'pending')).toBe(
        true,
      );
    } finally {
      h.cleanup();
    }
  });

  it('reconciles a valid-manifest check_only run when the brief adds human criteria', async () => {
    let workerCalls = 0;
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (raw.includes('Ailora Verifier')) {
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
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
      expect(h.runStore.requireRun(runId).verification_route).toBe('check_only');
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
      expect(updated.verification_route).toBe('human_checkpoint');
      expect(updated.route_rule_id).toBe('R-HUMAN-01');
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
});

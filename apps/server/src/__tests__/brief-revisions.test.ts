import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import type { VerificationBrief } from '@ailora/protocol';
import { ApprovalGate, CheckpointStore } from '../approval/index.js';
import {
  getBriefRevisionStatus,
  openAiloraDatabase,
  readBriefAckState,
  runMigrations,
} from '../db/index.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import { ModelGateway } from '../llm/index.js';
import {
  RunWorker,
  RunStore,
  createSqliteFallbackDeskBridge,
  listRunBriefRevisions,
  updateRunBrief,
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

function setupRuntime(handler: (options: unknown) => MockResponse) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-brief-revisions-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('brief-revisions-test-master-key-32bytes');
  vault.setSecret('cred://openai', 'sk-brief-revisions-fake');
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
          modelId: 'brief-revisions-mock',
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
    title: options.title ?? '简报版本测试',
    intent: options.title ?? '简报版本测试',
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

describe('ADR-0052 run brief versioning and steer acceptance sync', () => {
  it('records initial revisions, increments versions atomically, and enqueues versioned steer signals', () => {
    const h = setupRuntime(() => textResponse('unused'));
    try {
      const runId = spawnRun(
        h.runStore,
        'brief:unit:increment',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          verify_depth: 'deep',
        },
        { criteria: ['内容准确'] },
      );
      const initial = listRunBriefRevisions(h.db, runId);
      expect(initial).toHaveLength(1);
      expect(initial[0]?.version).toBe(1);
      expect(initial[0]?.cause).toBe('initial');
      expect(initial[0]?.acked_at).toBeNull();
      expect(h.runStore.requireRun(runId).brief_version).toBe(1);

      const first = updateRunBrief({
        db: h.db,
        runId,
        createdBy: 'main',
        acceptanceCriteria: ['内容准确', '语气克制'],
        instruction: '请把语气收紧一些',
        via: 'test',
        auditAction: 'worker.steer',
      });
      expect(first.version).toBe(2);
      expect(first.previous_version).toBe(1);
      expect(first.acknowledged).toBe(false);
      expect(first.pending).toBe(true);
      expect(first.criteria_changed).toBe(true);
      expect(first.signal_id).toBeTruthy();
      expect(first.routeDecision.route).toBe('independent_eval');
      const runAfter = h.runStore.requireRun(runId);
      expect(runAfter.brief_version).toBe(2);
      expect(JSON.parse(runAfter.acceptance_criteria_json ?? '[]')).toEqual([
        '内容准确',
        '语气克制',
      ]);
      expect(runAfter.verification_route).toBe('independent_eval');

      const revision = listRunBriefRevisions(h.db, runId);
      expect(revision).toHaveLength(2);
      expect(revision[0]?.version).toBe(2);
      expect(revision[0]?.acked_at).toBeNull();
      expect(revision[0]?.created_by).toBe('main');
      expect(getBriefRevisionStatus(h.db, runId).pending).toBe(true);

      const signal = h.db
        .prepare(
          "SELECT payload_json FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer'",
        )
        .get(runId) as { payload_json: string };
      expect(JSON.parse(signal.payload_json)).toMatchObject({
        run_id: runId,
        action: 'steer',
        instruction: '请把语气收紧一些',
        brief_version: 2,
      });
      const audit = h.db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE target_ref = ? AND action = 'worker.steer'",
        )
        .get(runId) as { metadata_json: string };
      expect(JSON.parse(audit.metadata_json)).toMatchObject({
        brief_version: 2,
        signal_id: first.signal_id,
      });

      const second = updateRunBrief({
        db: h.db,
        runId,
        createdBy: 'main',
        acceptanceCriteria: ['内容准确', '语气克制', '结构清晰'],
      });
      expect(second.version).toBe(3);
      expect(second.signal_id).toBeNull();
      expect(h.runStore.requireRun(runId).brief_version).toBe(3);
      expect(listRunBriefRevisions(h.db, runId)).toHaveLength(3);
    } finally {
      h.cleanup();
    }
  });

  it('rejects unknown and terminal runs without mutating revisions', () => {
    const h = setupRuntime(() => textResponse('unused'));
    try {
      expect(() =>
        updateRunBrief({ db: h.db, runId: 'run_missing', createdBy: 'main' }),
      ).toThrowError(/not found/i);
      const runId = spawnRun(
        h.runStore,
        'brief:unit:terminal',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
        },
        { criteria: ['内容准确'] },
      );
      h.db.prepare("UPDATE runs SET status = 'completed' WHERE id = ?").run(runId);
      expect(() =>
        updateRunBrief({
          db: h.db,
          runId,
          createdBy: 'main',
          acceptanceCriteria: ['新的要求'],
        }),
      ).toThrowError(/cannot accept brief revisions/i);
      expect(h.runStore.requireRun(runId).brief_version).toBe(1);
      expect(listRunBriefRevisions(h.db, runId)).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it('prevents silent route downgrade while allowing real upgrades', () => {
    const h = setupRuntime(() => textResponse('unused'));
    try {
      const semanticRun = spawnRun(
        h.runStore,
        'brief:route:no-downgrade',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          verify_depth: 'deep',
        },
        {
          criteria: ['内容准确'],
        },
      );
      expect(h.runStore.requireRun(semanticRun).verification_route).toBe('independent_eval');
      const downgrade = updateRunBrief({
        db: h.db,
        runId: semanticRun,
        createdBy: 'main',
        acceptanceCriteria: [],
        verificationBrief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          verify_depth: 'auto',
        },
      });
      expect(downgrade.route_downgrade_prevented).toBe(true);
      expect(downgrade.routeDecision.route).toBe('independent_eval');
      expect(downgrade.routeDecision.matched_rule_id).toBe('R-EVAL-01');
      const semanticRow = h.runStore.requireRun(semanticRun);
      expect(semanticRow.verification_route).toBe('independent_eval');
      expect(semanticRow.brief_version).toBe(2);

      const imageRun = spawnRun(h.runStore, 'brief:route:human-no-downgrade', {
        deliverable_count: 1,
        artifact_kind: 'image_png',
        artifact_kinds: ['image_png'],
      });
      expect(h.runStore.requireRun(imageRun).verification_route).toBe('independent_eval');
      expect(h.runStore.requireRun(imageRun).route_human_checkpoint_required).toBe(1);
      const imageDowngrade = updateRunBrief({
        db: h.db,
        runId: imageRun,
        createdBy: 'main',
        verificationBrief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
        },
      });
      expect(imageDowngrade.route_downgrade_prevented).toBe(true);
      expect(imageDowngrade.routeDecision.route).toBe('independent_eval');
      expect(imageDowngrade.routeDecision.human_checkpoint_required).toBe(true);
      expect(imageDowngrade.routeDecision.human_checkpoint_reasons).toContain(
        'human_only_artifact_kind',
      );

      const simpleBrief: VerificationBrief = {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        artifact_kinds: ['markdown_document'],
      };
      const simpleRun = spawnRun(h.runStore, 'brief:route:upgrade', simpleBrief, {
        criteria: [],
      });
      expect(h.runStore.requireRun(simpleRun).verification_route).toBe('surface_only');
      const standaloneStyleUpdate = updateRunBrief({
        db: h.db,
        runId: simpleRun,
        createdBy: 'main',
        verificationBrief: {
          ...simpleBrief,
          human_judgment_criteria: ['版式是否合意'],
        },
      });
      expect(standaloneStyleUpdate.route_downgrade_prevented).toBe(false);
      expect(standaloneStyleUpdate.routeDecision.route).toBe('surface_only');
      expect(standaloneStyleUpdate.routeDecision.matched_rule_id).toBe('R-SURFACE-01');
      expect(standaloneStyleUpdate.routeDecision.human_checkpoint_required).toBe(false);

      const upgrade = updateRunBrief({
        db: h.db,
        runId: simpleRun,
        createdBy: 'main',
        verificationBrief: {
          ...simpleBrief,
          human_judgment_criteria: ['版式是否合意'],
          human_checkpoints: [
            { id: 'layout_review', kind: 'aesthetic', title: '确认版式', required: true },
          ],
        },
      });
      expect(upgrade.route_downgrade_prevented).toBe(false);
      expect(upgrade.routeDecision.route).toBe('surface_only');
      expect(upgrade.routeDecision.matched_rule_id).toBe('R-SURFACE-01');
      expect(upgrade.routeDecision.human_checkpoint_required).toBe(true);
      expect(upgrade.routeDecision.human_checkpoint_reasons).toEqual(
        expect.arrayContaining(['declared_checkpoint', 'declared_human_criteria']),
      );
    } finally {
      h.cleanup();
    }
  });

  it('steer_worker and the steer API surface brief_version with pending acknowledgement', async () => {
    const h = setupRuntime(() => textResponse('unused'));
    try {
      const runId = spawnRun(
        h.runStore,
        'brief:tool:steer',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
        },
        { criteria: ['内容准确'] },
      );
      const tools = createInteractionAgentTools({
        db: h.db,
        runStore: h.runStore,
        threadId: 'thread_main',
        traceId: 'tr_brief_steer',
        dataDir: h.dir,
        flushEvents: () => undefined,
      });
      type Exec = (
        input: Record<string, unknown>,
        options: unknown,
      ) => Promise<Record<string, unknown>>;
      const exec = (name: string, input: Record<string, unknown>) =>
        (tools[name] as unknown as { execute: Exec }).execute(input, {});
      const result = await exec('steer_worker', {
        run_id: runId,
        action: 'steer',
        instruction: '请把语气收紧一些',
        acceptance_criteria: ['新要求：语气更克制'],
      });
      expect(result['ok']).toBe(true);
      expect(result['brief_version']).toBe(2);
      expect(result['acknowledged']).toBe(false);
      expect(result['pending']).toBe(true);
      expect(result['signal_id']).toBeTruthy();
      const row = h.runStore.requireRun(runId);
      expect(row.brief_version).toBe(2);
      expect(JSON.parse(row.acceptance_criteria_json ?? '[]')).toEqual(['新要求：语气更克制']);
      expect(listRunBriefRevisions(h.db, runId)[0]?.acked_at).toBeNull();
      expect(getBriefRevisionStatus(h.db, runId).pending).toBe(true);
      const signal = h.db
        .prepare(
          "SELECT payload_json FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer'",
        )
        .get(runId) as { payload_json: string };
      expect(JSON.parse(signal.payload_json)).toMatchObject({
        instruction: '请把语气收紧一些',
        brief_version: 2,
      });
      const invalidNonSteer = await exec('steer_worker', {
        run_id: runId,
        action: 'pause',
        acceptance_criteria: ['不应生效'],
      });
      expect(invalidNonSteer['ok']).toBe(false);
      expect(invalidNonSteer['error']).toContain('只能与 action="steer"');
      expect(h.runStore.requireRun(runId).brief_version).toBe(2);
    } finally {
      h.cleanup();
    }
  });

  it('injects the revised brief into the worker, requires acknowledgement before finish, and verifies the latest criteria', async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    let briefUpdated = false;
    let onFirstWorkerCall: (() => void) | null = null;
    const workerPrompts: string[] = [];
    const verifierPrompts: string[] = [];
    const h = setupRuntime((options) => {
      const raw = JSON.stringify(options);
      if (raw.includes('Ailora Clean-Room Evaluator')) {
        verifierCalls += 1;
        verifierPrompts.push(raw);
        const refs = [
          ...raw
            .replace(
              /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
              '',
            )
            .matchAll(/ev_[0-9a-f]{24}/g),
        ].map((match) => match[0]);
        if (refs.length === 0) {
          return toolResponse('artifact_read', { path: '随笔.md' }, 'tc_evaluator_read');
        }
        const ref = refs[refs.length - 1]!;
        return toolResponse(
          'submit_verdict',
          {
            verdict: 'pass',
            summary: '最新要求已满足。',
            evidence_refs: [ref],
            criteria: [
              { criterion: '新要求：语气克制', status: 'satisfied', evidence_refs: [ref] },
            ],
          },
          'tc_evaluator_verdict',
        );
      }
      workerCalls += 1;
      workerPrompts.push(raw);
      if (!briefUpdated) {
        briefUpdated = true;
        onFirstWorkerCall?.();
        return toolResponse(
          'finish',
          { summary: '旧稿完成。', deliverable_paths: ['essay.md'] },
          'tc_finish_old',
        );
      }
      if (workerCalls === 2) {
        return textResponse('等待新要求确认。');
      }
      if (workerCalls === 3) {
        return toolResponse(
          'finish',
          { summary: '已按新要求写好。', deliverable_paths: ['essay.md'] },
          'tc_finish_new',
        );
      }
      return textResponse('已按新要求完成。');
    });
    try {
      const runId = spawnRun(
        h.runStore,
        'brief:worker:ack-and-acceptance',
        {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          verify_depth: 'deep',
        },
        { title: '写一篇随笔', criteria: ['旧要求：内容准确'] },
      );
      expect(h.runStore.requireRun(runId).verification_route).toBe('independent_eval');
      writeWorkspaceFile(h, runId, 'essay.md', '# 随笔\n\n内容准确。\n');
      onFirstWorkerCall = () => {
        updateRunBrief({
          db: h.db,
          runId,
          createdBy: 'main',
          acceptanceCriteria: ['新要求：语气克制'],
          instruction: '请按新要求调整',
          via: 'test',
        });
      };
      const presentations: Array<{ action: string; includeDeliverables: boolean }> = [];
      const worker = makeWorker(h, presentations);
      await worker.drainQueuedRuns(1);

      const completed = h.runStore.requireRun(runId);
      expect(completed.status).toBe('completed');
      expect(completed.brief_version).toBe(2);
      // finish is terminal (stopWhenToolNames), so no extra post-finish confirmation call is made.
      expect(workerCalls).toBe(3);
      expect(verifierCalls).toBeGreaterThanOrEqual(1);
      // With terminal finish, the refused old finish result and the brief revision arrive together
      // on the next worker round before the worker acknowledges and finishes again.
      expect(workerPrompts[1]).toContain('尚未确认');
      expect(workerPrompts[1]).toContain('brief_revision');
      expect(workerPrompts[1]).toContain('version=\\"2\\"');
      expect(workerPrompts[1]).toContain('新要求：语气克制');
      for (const prompt of verifierPrompts) {
        expect(prompt).toContain('新要求：语气克制');
        expect(prompt).not.toContain('旧要求：内容准确');
      }
      const revisions = listRunBriefRevisions(h.db, runId);
      expect(revisions[0]?.version).toBe(2);
      expect(revisions[0]?.acked_at).not.toBeNull();
      expect(revisions[0]?.ack_note).toContain('affects_current_step=true');
      expect(readBriefAckState(h.db, runId)?.version).toBe(2);
      expect(getBriefRevisionStatus(h.db, runId).pending).toBe(false);
      const ackEvent = h.db
        .prepare(
          "SELECT payload_json FROM event_log WHERE event_type = 'brief.acked' AND entity_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(runId) as { payload_json: string } | undefined;
      expect(ackEvent).toBeDefined();
      expect(JSON.parse(ackEvent!.payload_json)).toMatchObject({
        run_id: runId,
        brief_version: 2,
      });
      const briefStep = h.db
        .prepare(
          "SELECT name, capability, status FROM run_steps WHERE run_id = ? AND capability = 'worker.brief'",
        )
        .get(runId) as { name: string; status: string } | undefined;
      expect(briefStep?.name).toContain('第 2 版');
      expect(briefStep?.status).toBe('succeeded');
      const handoffRow = h.db
        .prepare(
          'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
        )
        .get(runId) as { structured_json: string };
      const handoff = JSON.parse(handoffRow.structured_json) as {
        brief?: { brief_version?: number; acceptance_criteria?: string[] };
      };
      expect(handoff.brief?.brief_version).toBe(2);
      expect(handoff.brief?.acceptance_criteria).toContain('新要求：语气克制');
      expect(presentations.length).toBe(1);
    } finally {
      h.cleanup();
    }
  });
});

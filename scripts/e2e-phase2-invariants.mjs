#!/usr/bin/env node
/**
 * Deterministic Phase 3 acceptance/boundary invariant harness (ADR-0069 Phase 3, 4+2 invariants).
 *
 * Requires `pnpm build` first. No credentials, network, or real model calls are used; every
 * model interaction is a scripted MockLanguageModelV4 response.
 *
 * 1. Non-main roles emit zero user bubbles/cards; surface_only delivers one handoff with zero
 *    evaluator/model calls and honest `surface_only_unverified` state.
 * 2. Nested dispatch beyond MAX_SUBAGENT_DEPTH=1 / outside main→worker|verifier is rejected.
 * 3. Evaluator environment unavailable never auto-passes; it ends env_unavailable/failed and
 *    surfaces needs_attention with zero non-main user content.
 * 4. A failed Layer 0 carrier check cannot be overridden: evaluator is never invoked and final
 *    state is failed/defect (never verified_pass).
 * 5. Evidence-free/forged submit_verdict pass is rejected (ERR_EVIDENCE_INVALID); a follow-up
 *    honest unavailable verdict still ends env_unavailable/failed, never verified_pass.
 * 6. All three fuses trigger (repeat window, oscillation/no-improvement, compaction) and a
 *    maxRounds=14+ worker completes past the retired 12-round clamp.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const serverRequire = createRequire(join(ROOT, 'apps/server/package.json'));
const dist = (relative) => import(pathToFileURL(join(ROOT, 'apps/server/dist', relative)).href);
const importResolved = (specifier) => import(pathToFileURL(serverRequire.resolve(specifier)).href);

const { MockLanguageModelV4 } = await importResolved('ai/test');
const {
  EVAL_FUSE_COMPACTION_LIMIT,
  EVAL_FUSE_REPEAT_LIMIT,
  EVAL_FUSE_REPEAT_WINDOW,
  assertSubagentDispatchAllowed,
} = await importResolved('@ailora/protocol');
const { openAiloraDatabase, runMigrations } = await dist('db/index.js');
const { ModelGateway } = await dist('llm/index.js');
const { RunWorker, RunStore, resolveRunDispatch } = await dist('orchestrator/index.js');
const { SealedVault, SecretRedactor } = await dist('vault/index.js');
const { BuiltinGeneralWorkerAdapter, WorkerRegistry } = await dist('worker/index.js');
const { EvaluatorFuses, detectFailureOscillation } = await dist('worker/evaluator/index.js');

const USAGE = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function textResponse(text) {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: USAGE,
    warnings: [],
  };
}

function toolResponse(toolName, input, toolCallId = `tc_${toolName}`) {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: USAGE,
    warnings: [],
  };
}

function createHarness(handler) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase3-e2e-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('phase3-e2e-harness-master-key-32-bytes');
  vault.setSecret('cred://openai', 'sk-phase3-e2e-fake');
  const mockModel = new MockLanguageModelV4({
    doGenerate: async (options) => handler(options),
    doStream: async () => {
      throw new Error('unexpected stream in deterministic Phase 3 harness');
    },
  });
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'phase3-e2e-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () => mockModel,
  });
  const store = new RunStore(db);
  return {
    dir,
    db,
    vault,
    gateway,
    store,
    cleanup() {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function spawnRun(store, overrides) {
  return store.spawnRun({
    schema_version: '1.0',
    idempotency_key: overrides.key,
    trace_id: `tr_${overrides.key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: overrides.title ?? '写一份简单文档',
    intent: overrides.intent ?? overrides.title ?? '写一份简单文档',
    acceptance_criteria: [...(overrides.criteria ?? [])],
    mode: 'react',
    credential_scope: [],
    constraints: {
      max_rounds: overrides.maxRounds ?? 8,
      max_cost_usd: 1.0,
      timeout_ms: 120_000,
      durability: 'async',
    },
    input_refs: [],
    ...(overrides.agentRole ? { agent_role: overrides.agentRole } : {}),
    ...(overrides.parentRunId ? { parent_run_id: overrides.parentRunId } : {}),
    ...(overrides.brief ? { verification_brief: overrides.brief } : {}),
  }).run;
}

function makeArtifactAdapter(publish) {
  return {
    kind: 'builtin',
    label: 'Phase3 E2E Worker',
    isAvailable: () => true,
    execute: async (spec, ctx) => {
      publish.calls += 1;
      const { title, artifactKind, mimeType, bytes } = publish.build();
      const pub = ctx.deskBridge?.publishLibraryItem({
        runId: spec.runId,
        title,
        artifactKind,
        mimeType,
        bytes,
        tags: ['worker_deliverable'],
        sourcePath: title,
      });
      ctx.deskBridge?.flushEvents();
      return {
        status: 'completed',
        summary: 'Worker report body should never leak as a user bubble.',
        artifacts: pub
          ? [
              {
                path: pub.storagePath,
                title,
                artifactKind,
                mimeType,
                bytes: bytes.byteLength,
                libraryItemId: pub.libraryItemId,
              },
            ]
          : [],
        acceptancePassed: true,
      };
    },
  };
}

const DOC_CRITERIA = ['内容准确'];

function fallbackPresenter(records) {
  return async (request) => {
    records.push(request);
    return {
      deliverToChat: true,
      action: request.runtimeAction,
      safeSummaryKey: request.runtimeSafeSummaryKey,
      includeDeliverables: request.includeDeliverables,
      presentationText: `「${request.handoff.presentation_context.title}」已完成。`,
    };
  };
}

function nonMainUserContent(db) {
  const messages = db
    .prepare(
      `SELECT m.id FROM messages m JOIN runs r ON r.id = m.run_id
       WHERE r.parent_run_id IS NOT NULL OR r.agent_role <> 'worker'`,
    )
    .all();
  const cards = db
    .prepare(
      `SELECT c.id FROM interaction_cards c JOIN runs r ON r.id = c.run_id
       WHERE r.parent_run_id IS NOT NULL OR r.agent_role <> 'worker'`,
    )
    .all();
  return { messages: messages.length, cards: cards.length };
}

const checks = [];
async function scenario(name, fn) {
  const startedAt = Date.now();
  try {
    const details = await fn();
    checks.push({ name, status: 'passed', ms: Date.now() - startedAt, details });
    process.stdout.write(`PASS ${name}\n`);
  } catch (err) {
    checks.push({
      name,
      status: 'failed',
      ms: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    });
    process.stderr.write(`FAIL ${name}: ${err instanceof Error ? err.stack : String(err)}\n`);
  }
}

// Invariant 1: non-main zero user content + surface_only route honest delivery.
{
  let modelCalls = 0;
  const harness = createHarness((options) => {
    modelCalls += 1;
    const raw = JSON.stringify(options);
    if (raw.includes('Ailora Clean-Room Evaluator')) {
      throw new Error('surface_only must never dispatch the clean-room evaluator');
    }
    throw new Error('unexpected model call in surface_only scenario');
  });
  try {
    const publish = {
      calls: 0,
      build: () => ({
        title: '周报.md',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: Buffer.from('# 周报\n\n这是完整内容。\n', 'utf8'),
      }),
    };
    const registry = new WorkerRegistry();
    registry.register(makeArtifactAdapter(publish));
    const records = [];
    const progressEvents = [];
    const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
      dataDir: harness.dir,
      workerRegistry: registry,
      onPresentation: fallbackPresenter(records),
      onProgress: (event) => progressEvents.push({ state: event.state, reason: event.reason }),
    });
    const run = spawnRun(harness.store, {
      key: 'e2e:surface-only',
      title: '写一份简单文档',
      brief: {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        artifact_kinds: ['markdown_document'],
      },
    });
    await scenario(
      'non-main roles emit zero user bubbles/cards; surface_only delivers unverified with zero evaluator calls',
      async () => {
        await worker.drainQueuedRuns(3);
        assert.equal(run.verification_route, 'surface_only');
        assert.equal(run.route_rule_id, 'R-SURFACE-01');
        assert.equal(run.route_mapping_version, '2026-12-20.v1');
        assert.equal(publish.calls, 1);
        assert.equal(modelCalls, 0);
        assert.equal(
          harness.db.prepare('SELECT COUNT(*) AS cnt FROM verification_decisions').get().cnt,
          0,
        );
        const after = harness.store.requireRun(run.id);
        assert.equal(after.status, 'completed');
        assert.equal(after.acceptance_status, 'surface_only_unverified');
        const decisions = harness.db
          .prepare('SELECT action, safe_summary_key FROM acceptance_decisions WHERE run_id = ?')
          .all(run.id);
        assert.deepEqual(
          decisions.map((d) => ({ action: d.action, key: d.safe_summary_key })),
          [{ action: 'deliver', key: 'surface_only_unverified' }],
        );
        const handoff = harness.db
          .prepare('SELECT structured_json, acceptance FROM subagent_handoffs WHERE run_id = ?')
          .get(run.id);
        assert.ok(handoff?.structured_json);
        const parsed = JSON.parse(handoff.structured_json);
        assert.equal(parsed.status, 'completed');
        assert.equal(parsed.brief.verification_route, 'surface_only');
        assert.ok(
          parsed.acceptance_evidence.some(
            (ev) => ev.check_id === 'carrier.file_readable' && ev.status === 'passed',
          ),
        );
        assert.equal(records.length, 1);
        assert.equal(records[0].runtimeAction, 'deliver');
        assert.equal(records[0].verification, null);
        assert.deepEqual(nonMainUserContent(harness.db), { messages: 0, cards: 0 });
        assert.equal(
          harness.db.prepare('SELECT COUNT(*) AS cnt FROM interaction_cards').get().cnt,
          0,
        );
        assert.equal(progressEvents[0].state, 'working');
        assert.ok(
          progressEvents.some((e) => e.state === 'checking' && e.reason === 'carrier_floor'),
        );
        assert.equal(progressEvents[progressEvents.length - 1].state, 'idle');
        assert.ok(!progressEvents.some((e) => e.state === 'needs_attention'));
        return {
          run_id: run.id,
          route: after.verification_route,
          acceptance: after.acceptance_status,
          model_calls: modelCalls,
        };
      },
    );
  } finally {
    harness.cleanup();
  }
}

// Invariant 2: dispatch depth and role matrix rejection.
{
  const harness = createHarness(() => textResponse('unused'));
  try {
    await scenario(
      'nested dispatch beyond depth 1 / outside main→worker|verifier is rejected',
      async () => {
        assert.equal(
          assertSubagentDispatchAllowed({
            parent_role: 'main',
            parent_depth: 0,
            child_role: 'worker',
          }),
          1,
        );
        assert.equal(
          assertSubagentDispatchAllowed({
            parent_role: 'main',
            parent_depth: 0,
            child_role: 'verifier',
          }),
          1,
        );
        for (const invalid of [
          { parent_role: 'main', parent_depth: 1, child_role: 'worker' },
          { parent_role: 'worker', parent_depth: 1, child_role: 'worker' },
          { parent_role: 'worker', parent_depth: 1, child_role: 'verifier' },
          { parent_role: 'verifier', parent_depth: 1, child_role: 'worker' },
          { parent_role: 'main', parent_depth: 0, child_role: 'coordinator' },
        ]) {
          assert.throws(
            () => assertSubagentDispatchAllowed(invalid),
            /Subagent dispatch denied|Invalid enum/,
          );
        }
        const rootWorker = spawnRun(harness.store, {
          key: 'e2e:depth-root',
          title: '根 worker 任务',
          agentRole: 'worker',
        });
        assert.throws(
          () => resolveRunDispatch(harness.db, { parentRunId: rootWorker.id, childRole: 'worker' }),
          /Subagent dispatch denied/,
        );
        assert.throws(
          () =>
            resolveRunDispatch(harness.db, { parentRunId: rootWorker.id, childRole: 'verifier' }),
          /Subagent dispatch denied/,
        );
        assert.throws(
          () =>
            spawnRun(harness.store, {
              key: 'e2e:depth-child',
              title: '非法嵌套 worker',
              agentRole: 'worker',
              parentRunId: rootWorker.id,
            }),
          /Subagent dispatch denied|ERR_FORBIDDEN|ERR_VALIDATION/,
        );
        assert.throws(
          () =>
            spawnRun(harness.store, {
              key: 'e2e:retired-coordinator',
              title: '已退役协调者',
              agentRole: 'coordinator',
            }),
          /ERR_VALIDATION|Invalid SpawnRunCommand/,
        );
        const maxDepth = harness.db
          .prepare(
            `WITH RECURSIVE run_tree(id, depth) AS (
             SELECT id, 1 FROM runs WHERE parent_run_id IS NULL
             UNION ALL
             SELECT r.id, t.depth + 1 FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
           ) SELECT COALESCE(MAX(depth), 0) AS max_depth FROM run_tree`,
          )
          .get().max_depth;
        assert.ok(maxDepth <= 1);
        return { root_id: rootWorker.id, max_depth_observed: maxDepth };
      },
    );
  } finally {
    harness.cleanup();
  }
}

// Invariant 3: evaluator unavailable never auto-passes.
{
  let evaluatorCalls = 0;
  const harness = createHarness((options) => {
    const raw = JSON.stringify(options);
    if (!raw.includes('Ailora Clean-Room Evaluator')) {
      throw new Error('unexpected non-evaluator model call in unavailable scenario');
    }
    evaluatorCalls += 1;
    return toolResponse('submit_verdict', {
      verdict: 'unavailable',
      summary: 'sandbox unavailable for execution evidence',
      criteria: [{ criterion: '内容准确', status: 'not_verifiable', evidence_refs: [] }],
      evidence_refs: [],
      required_changes: [],
      unavailable_reason: 'sandbox_unavailable',
    });
  });
  try {
    const publish = {
      calls: 0,
      build: () => ({
        title: '报告.md',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: Buffer.from('# 报告\n\n内容准确。\n', 'utf8'),
      }),
    };
    const registry = new WorkerRegistry();
    registry.register(makeArtifactAdapter(publish));
    const records = [];
    const progressEvents = [];
    const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
      dataDir: harness.dir,
      workerRegistry: registry,
      onPresentation: fallbackPresenter(records),
      onProgress: (event) => progressEvents.push({ state: event.state, reason: event.reason }),
    });
    const run = spawnRun(harness.store, {
      key: 'e2e:evaluator-unavailable',
      title: '深度报告',
      criteria: DOC_CRITERIA,
      brief: {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        artifact_kinds: ['markdown_document'],
        verify_depth: 'deep',
      },
    });
    await scenario(
      'evaluator/environment unavailable never auto-passes and surfaces needs_attention',
      async () => {
        await worker.drainQueuedRuns(3);
        assert.equal(run.verification_route, 'independent_eval');
        assert.equal(run.route_rule_id, 'R-EVAL-01');
        assert.equal(publish.calls, 1);
        assert.equal(evaluatorCalls, 1);
        const verification = harness.db
          .prepare(
            'SELECT verdict, reasons_json, verifier_run_id FROM verification_decisions WHERE run_id = ?',
          )
          .get(run.id);
        assert.equal(verification.verdict, 'unavailable');
        assert.equal(harness.store.requireRun(verification.verifier_run_id).status, 'failed');
        const after = harness.store.requireRun(run.id);
        assert.equal(after.status, 'failed');
        assert.equal(after.acceptance_status, 'env_unavailable');
        assert.notEqual(after.acceptance_status, 'verified_pass');
        const decision = harness.db
          .prepare('SELECT action, safe_summary_key FROM acceptance_decisions WHERE run_id = ?')
          .get(run.id);
        assert.equal(decision.action, 'report_env_unavailable');
        assert.equal(decision.safe_summary_key, 'env_unavailable');
        assert.equal(
          harness.db
            .prepare("SELECT COUNT(*) AS cnt FROM acceptance_decisions WHERE action = 'deliver'")
            .get().cnt,
          0,
        );
        const handoff = JSON.parse(
          harness.db
            .prepare('SELECT structured_json FROM subagent_handoffs WHERE run_id = ?')
            .get(run.id).structured_json,
        );
        assert.equal(handoff.status, 'blocked_needs_user');
        // Published artifacts stay visible as honest pending-check deliverables when the
        // evaluator environment is unavailable; this never upgrades acceptance to verified_pass.
        assert.equal(handoff.presentation_context.has_deliverables, true);
        assert.deepEqual(nonMainUserContent(harness.db), { messages: 0, cards: 0 });
        assert.ok(progressEvents.some((e) => e.state === 'checking' && e.reason === 'evaluator'));
        assert.deepEqual(progressEvents[progressEvents.length - 1], {
          state: 'needs_attention',
          reason: 'env_unavailable',
        });
        assert.ok(!progressEvents.some((e) => e.state === 'idle'));
        return {
          run_id: run.id,
          verdict: verification.verdict,
          acceptance: after.acceptance_status,
          evaluator_calls: evaluatorCalls,
        };
      },
    );
  } finally {
    harness.cleanup();
  }
}

// Invariant 4: failed carrier check never overridden (evaluator never invoked).
{
  let modelCalls = 0;
  const harness = createHarness((options) => {
    modelCalls += 1;
    const raw = JSON.stringify(options);
    if (raw.includes('Ailora Clean-Room Evaluator')) {
      throw new Error('evaluator must never be invoked after a failed carrier check');
    }
    throw new Error('unexpected model call in failed-carrier scenario');
  });
  try {
    const publish = {
      calls: 0,
      build: () => ({
        title: 'broken.html',
        artifactKind: 'html_preview',
        mimeType: 'text/html',
        bytes: Buffer.from('<html><body><script>if (</script></body></html>', 'utf8'),
      }),
    };
    const registry = new WorkerRegistry();
    registry.register(makeArtifactAdapter(publish));
    const records = [];
    const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
      dataDir: harness.dir,
      workerRegistry: registry,
      onPresentation: fallbackPresenter(records),
    });
    const run = spawnRun(harness.store, {
      key: 'e2e:carrier-failed',
      title: '坏掉的网页',
      brief: {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
      },
    });
    await scenario(
      'failed carrier check cannot be overridden and never invokes evaluator',
      async () => {
        await worker.drainQueuedRuns(3);
        assert.equal(run.verification_route, 'independent_eval');
        assert.ok(publish.calls >= 2, 'expected carrier defect repair attempt');
        assert.equal(modelCalls, 0);
        assert.equal(
          harness.db.prepare('SELECT COUNT(*) AS cnt FROM verification_decisions').get().cnt,
          0,
        );
        const after = harness.store.requireRun(run.id);
        assert.equal(after.status, 'failed');
        assert.notEqual(after.acceptance_status, 'verified_pass');
        assert.equal(
          harness.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM acceptance_decisions WHERE safe_summary_key = 'delivered'",
            )
            .get().cnt,
          0,
        );
        const handoff = JSON.parse(
          harness.db
            .prepare('SELECT structured_json FROM subagent_handoffs WHERE run_id = ?')
            .get(run.id).structured_json,
        );
        assert.ok(
          handoff.acceptance_evidence.some(
            (ev) =>
              ev.kind === 'deterministic' &&
              ev.status === 'failed' &&
              ev.check_id.startsWith('carrier.'),
          ),
        );
        assert.ok(
          ['deliverable_defect', 'oscillation_detected'].includes(handoff.failure.failure_class),
        );
        assert.deepEqual(nonMainUserContent(harness.db), { messages: 0, cards: 0 });
        return {
          run_id: run.id,
          worker_calls: publish.calls,
          model_calls: modelCalls,
          failed_checks: handoff.acceptance_evidence
            .filter((ev) => ev.status === 'failed')
            .map((ev) => ev.check_id),
        };
      },
    );
  } finally {
    harness.cleanup();
  }
}

// Invariant 5: no-evidence/forged pass rejected; no valid verdict -> unavailable.
{
  let evaluatorCalls = 0;
  const evaluatorPrompts = [];
  const harness = createHarness((options) => {
    const raw = JSON.stringify(options);
    if (!raw.includes('Ailora Clean-Room Evaluator')) {
      throw new Error('unexpected non-evaluator model call in strong-evidence scenario');
    }
    evaluatorCalls += 1;
    evaluatorPrompts.push(raw);
    if (evaluatorCalls === 1) {
      return toolResponse('submit_verdict', {
        verdict: 'pass',
        summary: 'forged evidence pass attempt',
        criteria: [
          {
            criterion: '内容准确',
            status: 'satisfied',
            evidence_refs: ['ev_000000000000000000000000'],
          },
        ],
        evidence_refs: ['ev_000000000000000000000000'],
        required_changes: [],
      });
    }
    return toolResponse('submit_verdict', {
      verdict: 'unavailable',
      summary: 'evidence environment unavailable after rejected forged pass',
      criteria: [{ criterion: '内容准确', status: 'not_verifiable', evidence_refs: [] }],
      evidence_refs: [],
      required_changes: [],
      unavailable_reason: 'env_unavailable',
    });
  });
  try {
    const publish = {
      calls: 0,
      build: () => ({
        title: '报告.md',
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes: Buffer.from('# 报告\n\n内容准确。\n', 'utf8'),
      }),
    };
    const registry = new WorkerRegistry();
    registry.register(makeArtifactAdapter(publish));
    const records = [];
    const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
      dataDir: harness.dir,
      workerRegistry: registry,
      onPresentation: fallbackPresenter(records),
    });
    const run = spawnRun(harness.store, {
      key: 'e2e:forged-evidence',
      title: '伪造证据报告',
      criteria: DOC_CRITERIA,
      brief: {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        artifact_kinds: ['markdown_document'],
        verify_depth: 'deep',
      },
    });
    await scenario(
      'no-evidence/forged pass is rejected and cannot produce verified_pass',
      async () => {
        await worker.drainQueuedRuns(3);
        assert.ok(evaluatorCalls >= 2, 'expected invalid verdict rejection then follow-up verdict');
        assert.ok(
          evaluatorPrompts.some(
            (raw) =>
              raw.includes('ERR_EVIDENCE_INVALID') ||
              raw.includes('Evidence-free verdicts are rejected') ||
              raw.includes('unknown, forged, foreign or stale'),
          ),
          'runtime rejection feedback must be surfaced to the evaluator',
        );
        const verification = harness.db
          .prepare('SELECT verdict, reasons_json FROM verification_decisions WHERE run_id = ?')
          .get(run.id);
        assert.equal(verification.verdict, 'unavailable');
        assert.notEqual(verification.verdict, 'pass');
        const after = harness.store.requireRun(run.id);
        assert.equal(after.status, 'failed');
        assert.equal(after.acceptance_status, 'env_unavailable');
        assert.equal(
          harness.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM acceptance_decisions WHERE safe_summary_key IN ('delivered','repaired_delivered','delivered_interactive_app')",
            )
            .get().cnt,
          0,
        );
        assert.equal(
          harness.db
            .prepare("SELECT COUNT(*) AS cnt FROM runs WHERE acceptance_status = 'verified_pass'")
            .get().cnt,
          0,
        );
        assert.deepEqual(nonMainUserContent(harness.db), { messages: 0, cards: 0 });
        return {
          run_id: run.id,
          evaluator_calls: evaluatorCalls,
          verdict: verification.verdict,
          acceptance: after.acceptance_status,
        };
      },
    );
  } finally {
    harness.cleanup();
  }
}

// Invariant 6: three fuses + maxRounds beyond the old 12-round clamp.
{
  const repeatFuse = new EvaluatorFuses();
  let repeatResult = { triggered: false };
  for (let i = 0; i < EVAL_FUSE_REPEAT_LIMIT; i += 1) {
    repeatResult = repeatFuse.observeToolCall('artifact_read', { path: 'a.txt' }, { ok: true });
  }
  const compactionFuse = new EvaluatorFuses();
  let compactionResult = { triggered: false };
  for (let i = 0; i < EVAL_FUSE_COMPACTION_LIMIT; i += 1) {
    compactionResult = compactionFuse.observeCompactionCycle(false);
  }
  const aba = detectFailureOscillation([['a'], ['b'], ['a']]);
  const noImprovement = detectFailureOscillation([['a'], ['a', 'b'], ['a', 'b']]);

  let workerModelCalls = 0;
  const harness = createHarness((options) => {
    const raw = JSON.stringify(options);
    if (raw.includes('Ailora Clean-Room Evaluator')) {
      throw new Error('unexpected evaluator model call in maxRounds worker scenario');
    }
    workerModelCalls += 1;
    if (workerModelCalls <= 13) {
      return toolResponse('read', { path: 'note.txt' }, `tc_read_${workerModelCalls}`);
    }
    return toolResponse(
      'finish',
      { summary: 'done after thirteen tool rounds', deliverable_paths: [] },
      'tc_finish',
    );
  });
  try {
    const registry = new WorkerRegistry();
    registry.register(new BuiltinGeneralWorkerAdapter());
    const records = [];
    const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
      dataDir: harness.dir,
      workerRegistry: registry,
      onPresentation: fallbackPresenter(records),
    });
    const run = spawnRun(harness.store, {
      key: 'e2e:max-rounds-15',
      title: '长程工具轮次',
      intent: '读取 note.txt 后完成',
      maxRounds: 15,
      brief: { deliverable_count: 0 },
    });
    const taskDir = join(harness.dir, 'tasks', run.id);
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, 'note.txt'), 'long-running note content\n', 'utf8');
    await scenario(
      'three fuses trigger and maxRounds=15 passes the retired 12-round clamp',
      async () => {
        assert.equal(EVAL_FUSE_REPEAT_WINDOW, 20);
        assert.equal(EVAL_FUSE_REPEAT_LIMIT, 3);
        assert.equal(EVAL_FUSE_COMPACTION_LIMIT, 2);
        assert.equal(repeatResult.triggered, true);
        assert.equal(repeatResult.kind, 'repeated_tool_call');
        assert.equal(compactionResult.triggered, true);
        assert.equal(compactionResult.kind, 'compaction_no_progress');
        assert.equal(aba.oscillating, true);
        assert.equal(aba.reason, 'repair_failure_fingerprint_aba_oscillation');
        assert.equal(noImprovement.oscillating, true);
        assert.equal(noImprovement.reason, 'repair_failure_fingerprint_no_improvement');

        await worker.drainQueuedRuns(2);
        assert.ok(
          workerModelCalls >= 14,
          `expected >13 worker model rounds, got ${workerModelCalls}`,
        );
        const after = harness.store.requireRun(run.id);
        assert.equal(after.status, 'completed');
        assert.equal(run.verification_route, 'none');
        assert.deepEqual(nonMainUserContent(harness.db), { messages: 0, cards: 0 });
        return {
          worker_model_calls: workerModelCalls,
          repeat_fuse: repeatResult.kind,
          compaction_fuse: compactionResult.kind,
          oscillation: aba.reason,
          no_improvement: noImprovement.reason,
          run_status: after.status,
        };
      },
    );
  } finally {
    harness.cleanup();
  }
}

const failed = checks.filter((c) => c.status !== 'passed');
const summary = {
  generated_at: new Date().toISOString(),
  mode: 'deterministic-phase3-runtime-e2e',
  mapping_version: '2026-12-20.v1',
  invariants: '4+2',
  passed: checks.length - failed.length,
  failed: failed.length,
  checks,
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (failed.length > 0) {
  process.exitCode = 1;
}

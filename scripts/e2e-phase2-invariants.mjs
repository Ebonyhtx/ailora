#!/usr/bin/env node
/**
 * Deterministic Phase 2 (ADR-0040/0041/0042) runtime E2E invariant harness.
 *
 * Runs the built server runtime (SQLite migrations, RunStore, RunWorker,
 * WatchObserver deterministic gate, graded verification/acceptance pipeline, main
 * presentation exit and Gateway) against a scripted model, and asserts the four hard
 * agent-boundary invariants with non-vacuous triggers:
 *
 *   1. check_only routes dispatch zero verifiers and produce one structured handoff;
 *   2. a failed deterministic check is never overridden by a verifier (repairs cap at 2);
 *   3. verifier unavailable never auto-passes and explicitly tells the user;
 *   4. subagent/non-main roles emit zero direct user bubbles/cards, and nested dispatch
 *      beyond MAX_SUBAGENT_DEPTH=1 (or outside the two-layer role matrix) is rejected.
 *
 * Requires `pnpm build` first. No credentials, network, or real model calls are used.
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
const { assertSubagentDispatchAllowed } = await importResolved('@ailora/protocol');
const { getBriefRevisionStatus, openAiloraDatabase, runMigrations, withImmediateTx } =
  await dist('db/index.js');
const { ModelGateway } = await dist('llm/index.js');
const {
  RunWorker,
  RunStore,
  parseRunRecoveryState,
  createSqliteFallbackDeskBridge,
  redoInterruptedRun,
  resolveRunDispatch,
  resumeInterruptedRun,
  runStartupRecovery,
  updateRunBrief,
} = await dist('orchestrator/index.js');
const { SealedVault, SecretRedactor } = await dist('vault/index.js');
const { BuiltinGeneralWorkerAdapter, WorkerRegistry } = await dist('worker/index.js');
const {
  ActionAuthorizer,
  ApprovalGate,
  CheckpointStore,
  PreapprovalStore,
  buildPaymentApprovalRequest,
} = await dist('approval/index.js');
const { decideHumanCheckpoint } = await dist('interaction/index.js');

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

function toolResponse(toolName, input) {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId: `tc_${toolName}`,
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
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase2-e2e-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('phase2-e2e-harness-master-key-32-bytes');
  vault.setSecret('cred://openai', 'sk-phase2-e2e-fake');
  const mockModel = new MockLanguageModelV4({
    doGenerate: async (options) => handler(options),
    doStream: async () => {
      throw new Error('unexpected stream in deterministic Phase 2 harness');
    },
  });
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'phase2-e2e-mock',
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
    constraints: { max_rounds: 8, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
    input_refs: [],
    ...(overrides.agentRole ? { agent_role: overrides.agentRole } : {}),
    ...(overrides.parentRunId ? { parent_run_id: overrides.parentRunId } : {}),
    ...(overrides.brief ? { verification_brief: overrides.brief } : {}),
  }).run;
}

function makeMarkdownAdapter(state) {
  return {
    kind: 'builtin',
    label: 'Phase2 E2E Worker',
    isAvailable: () => true,
    execute: async (spec, ctx) => {
      state.calls += 1;
      const title = '周报.md';
      const content = state.empty ? '' : '# 周报\n\n这是完整内容。\n';
      const bytes = Buffer.from(content, 'utf8');
      const pub = ctx.deskBridge?.publishLibraryItem({
        runId: spec.runId,
        title,
        artifactKind: 'markdown',
        mimeType: 'text/markdown',
        bytes,
        tags: ['worker_deliverable'],
        sourcePath: title,
      });
      ctx.deskBridge?.flushEvents();
      const artifacts = pub
        ? [
            {
              path: pub.storagePath,
              title,
              artifactKind: 'markdown',
              mimeType: 'text/markdown',
              bytes: bytes.byteLength,
              libraryItemId: pub.libraryItemId,
            },
          ]
        : [];
      return {
        status: 'completed',
        summary: 'Worker raw report run_secret tasks/run_secret/app.md',
        artifacts,
        acceptancePassed: true,
      };
    },
  };
}

const DOC_CHECK_CRITERIA = [
  { check_id: 'doc.file_exists' },
  { check_id: 'doc.non_empty' },
  { check_id: 'doc.encoding_format_parseable' },
  { check_id: 'doc.links_reachable' },
];

function testPresentationText(input) {
  const title = input.title || '这件事';
  if (input.safeSummaryKey === 'verifier_unavailable') {
    return `这次「${title}」我没能完成最后一道核对，所以暂时不把它当作已经确认好的成品交给你；你愿意先收下，还是等我稍后再试一次？`;
  }
  if (input.safeSummaryKey === 'delivery_failed') {
    return `这次「${title}」没能顺利完成。我先停在这里，没把半成品当成结果交给你；你说一声，我再接着处理。`;
  }
  if (input.safeSummaryKey === 'degraded_delivered') {
    return input.hasDeliverables
      ? `「${title}」已经做好了一部分，成品放在下面的卡片里；还有一处没能完全达到约定，我先如实停在这里。`
      : `「${title}」这次没能完全达到约定，我先停在这里，等你说一声再接着处理。`;
  }
  if (input.safeSummaryKey === 'delivered_with_warning') {
    return input.hasDeliverables
      ? `「${title}」已经做好了，成品放在下面的卡片里。这一版按离线方式核对过，没有做实时预览。`
      : `「${title}」已经做好了。这一版按离线方式核对过，没有做实时预览。`;
  }
  if (input.hasDeliverables) return `「${title}」已经做好了，成品放在下面的卡片里。`;
  return `「${title}」已经做好了。`;
}

function fallbackPresenter(records) {
  return async (request) => {
    records.push(request);
    return {
      deliverToChat: true,
      action: request.runtimeAction,
      safeSummaryKey: request.runtimeSafeSummaryKey,
      includeDeliverables: request.includeDeliverables,
      presentationText: testPresentationText({
        safeSummaryKey: request.runtimeSafeSummaryKey,
        title: request.handoff.presentation_context.title,
        hasDeliverables: request.handoff.presentation_context.has_deliverables,
        isInteractiveApp: request.handoff.presentation_context.is_interactive_app,
      }),
    };
  };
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

let modelCalls = 0;
const probe = createHarness((options) => {
  modelCalls += 1;
  const raw = JSON.stringify(options);
  if (raw.includes('Ailora Verifier')) {
    throw new Error('verifier must never be invoked for a check_only run');
  }
  if (raw.includes('Main-Agent acceptance/presentation turn')) {
    return textResponse('「周报」已经做好了。');
  }
  throw new Error('unexpected model call in check_only scenario');
});
try {
  const adapterState = { calls: 0 };
  const registry = new WorkerRegistry();
  registry.register(makeMarkdownAdapter(adapterState));
  const records = [];
  const progressEvents = [];
  const worker = new RunWorker(probe.db, probe.store, probe.gateway, undefined, {
    dataDir: probe.dir,
    workerRegistry: registry,
    onPresentation: fallbackPresenter(records),
    onProgress: (event) => progressEvents.push({ state: event.state, reason: event.reason }),
  });
  const run = spawnRun(probe.store, {
    key: 'e2e:check-only',
    title: '写一份简单文档',
    brief: {
      deliverable_count: 1,
      artifact_kind: 'markdown_document',
      artifact_kinds: ['markdown_document'],
      check_criteria: DOC_CHECK_CRITERIA,
    },
  });
  await worker.drainQueuedRuns(3);
  await scenario('check_only: zero verifier, structured handoff, delivered', async () => {
    assert.equal(run.verification_route, 'check_only');
    assert.equal(run.route_rule_id, 'R-SIMPLE-01');
    assert.equal(adapterState.calls, 1);
    assert.equal(modelCalls, 0);
    assert.equal(
      probe.db.prepare('SELECT COUNT(*) AS cnt FROM verification_decisions').get().cnt,
      0,
    );
    const after = probe.store.requireRun(run.id);
    assert.equal(after.status, 'completed');
    assert.equal(after.acceptance_status, 'passed');
    const decisions = probe.db
      .prepare('SELECT action, safe_summary_key FROM acceptance_decisions WHERE run_id = ?')
      .all(run.id);
    assert.deepEqual(
      decisions.map((d) => ({ action: d.action, key: d.safe_summary_key })),
      [{ action: 'deliver', key: 'delivered' }],
    );
    const handoff = probe.db
      .prepare('SELECT structured_json, acceptance FROM subagent_handoffs WHERE run_id = ?')
      .get(run.id);
    assert.ok(handoff && handoff.structured_json);
    const parsed = JSON.parse(handoff.structured_json);
    assert.equal(handoff.acceptance, 'passed');
    assert.equal(parsed.status, 'completed');
    assert.equal(parsed.brief.verification_route, 'check_only');
    assert.equal(parsed.verification_refs, undefined);
    assert.ok(
      parsed.acceptance_evidence.some(
        (ev) => ev.check_id === 'doc.non_empty' && ev.status === 'passed',
      ),
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].runtimeAction, 'deliver');
    assert.equal(records[0].verification, null);
    const nonMainBubbles = probe.db
      .prepare(
        `SELECT m.id FROM messages m JOIN runs r ON r.id = m.run_id
         WHERE r.parent_run_id IS NOT NULL OR r.agent_role <> 'worker'`,
      )
      .all();
    assert.equal(nonMainBubbles.length, 0);
    const nonMainCards = probe.db
      .prepare(
        `SELECT c.id FROM interaction_cards c JOIN runs r ON r.id = c.run_id
         WHERE r.parent_run_id IS NOT NULL OR r.agent_role <> 'worker'`,
      )
      .all();
    assert.equal(nonMainCards.length, 0);
    assert.equal(progressEvents[0].state, 'working');
    assert.ok(progressEvents.some((e) => e.state === 'checking'));
    assert.equal(progressEvents[progressEvents.length - 1].state, 'idle');
    assert.ok(!progressEvents.some((e) => e.state === 'needs_attention'));
    assert.ok(progressEvents.every((e) => Object.keys(e).sort().join(',') === 'reason,state'));
    return {
      run_id: run.id,
      route: after.verification_route,
      adapter_calls: adapterState.calls,
      model_calls: modelCalls,
      progress_states: progressEvents.map((e) => e.state),
    };
  });
} finally {
  probe.cleanup();
}

let failingCheckModelCalls = 0;
const failing = createHarness(() => {
  failingCheckModelCalls += 1;
  throw new Error('no verifier/model call allowed after a failed deterministic check');
});
try {
  const adapterState = { calls: 0, empty: true };
  const registry = new WorkerRegistry();
  registry.register(makeMarkdownAdapter(adapterState));
  const records = [];
  const progressEvents = [];
  const worker = new RunWorker(failing.db, failing.store, failing.gateway, undefined, {
    dataDir: failing.dir,
    workerRegistry: registry,
    onPresentation: fallbackPresenter(records),
    onProgress: (event) => progressEvents.push({ state: event.state, reason: event.reason }),
  });
  const run = spawnRun(failing.store, {
    key: 'e2e:failed-check',
    title: '坏掉的文档',
    criteria: ['内容准确'],
    brief: {
      deliverable_count: 1,
      artifact_kind: 'markdown_document',
      artifact_kinds: ['markdown_document'],
      check_criteria: DOC_CHECK_CRITERIA,
    },
  });
  await worker.drainQueuedRuns(3);
  await scenario(
    'failed deterministic check: never verifier-overridden, repairs cap at 2',
    async () => {
      assert.equal(run.verification_route, 'check_plus_verifier');
      assert.equal(adapterState.calls, 3);
      assert.equal(failingCheckModelCalls, 0);
      assert.equal(
        failing.db.prepare('SELECT COUNT(*) AS cnt FROM verification_decisions').get().cnt,
        0,
      );
      const after = failing.store.requireRun(run.id);
      assert.equal(after.status, 'failed');
      assert.equal(after.acceptance_status, 'failed');
      const decisions = failing.db
        .prepare(
          'SELECT action, safe_summary_key FROM acceptance_decisions WHERE run_id = ? ORDER BY created_at ASC, id ASC',
        )
        .all(run.id);
      assert.deepEqual(
        decisions.map((d) => d.action),
        ['repair', 'repair', 'degrade'],
      );
      assert.equal(decisions[2].safe_summary_key, 'degraded_delivered');
      const handoff = JSON.parse(
        failing.db
          .prepare('SELECT structured_json FROM subagent_handoffs WHERE run_id = ?')
          .get(run.id).structured_json,
      );
      assert.equal(handoff.status, 'partial');
      assert.equal(handoff.failure.failure_class, 'deliverable_defect');
      assert.ok(
        handoff.acceptance_evidence.some(
          (ev) =>
            ev.kind === 'deterministic' &&
            ev.status === 'failed' &&
            ev.check_id === 'doc.non_empty',
        ),
      );
      const state = failing.db
        .prepare('SELECT repair_attempts FROM task_acceptance_state WHERE root_run_id = ?')
        .get(run.id);
      assert.equal(state.repair_attempts, 2);
      assert.equal(records.length, 1);
      assert.equal(records[0].verification, null);
      assert.ok(progressEvents.some((e) => e.reason === 'repair_retry' && e.state === 'working'));
      assert.ok(!progressEvents.some((e) => e.state === 'needs_attention'));
      assert.equal(progressEvents[progressEvents.length - 1].state, 'idle');
      return {
        run_id: run.id,
        adapter_calls: adapterState.calls,
        decisions: decisions.map((d) => d.action),
        progress_states: progressEvents.map((e) => e.state),
        failed_checks: handoff.acceptance_evidence
          .filter((ev) => ev.status === 'failed')
          .map((ev) => ev.check_id),
      };
    },
  );
} finally {
  failing.cleanup();
}

let verifierCalls = 0;
const unavailable = createHarness((options) => {
  const raw = JSON.stringify(options);
  if (raw.includes('Ailora Verifier')) {
    verifierCalls += 1;
    return textResponse('this is not a json verdict');
  }
  throw new Error('unexpected model call outside verifier');
});
try {
  const adapterState = { calls: 0 };
  const registry = new WorkerRegistry();
  registry.register(makeMarkdownAdapter(adapterState));
  const records = [];
  const progressEvents = [];
  const worker = new RunWorker(unavailable.db, unavailable.store, unavailable.gateway, undefined, {
    dataDir: unavailable.dir,
    workerRegistry: registry,
    onPresentation: fallbackPresenter(records),
    onProgress: (event) => progressEvents.push({ state: event.state, reason: event.reason }),
  });
  const run = spawnRun(unavailable.store, {
    key: 'e2e:verifier-unavailable',
    title: '深度报告',
    criteria: ['内容准确'],
    brief: {
      deliverable_count: 1,
      artifact_kind: 'markdown_document',
      artifact_kinds: ['markdown_document'],
    },
  });
  await worker.drainQueuedRuns(3);
  await scenario(
    'verifier unavailable: never auto-passes, tells user, zero verifier bubbles',
    async () => {
      assert.equal(run.verification_route, 'check_plus_verifier');
      assert.equal(adapterState.calls, 1);
      assert.equal(verifierCalls, 2);
      const verification = unavailable.db
        .prepare(
          'SELECT verdict, reasons_json, verifier_run_id FROM verification_decisions WHERE run_id = ?',
        )
        .get(run.id);
      assert.equal(verification.verdict, 'unavailable');
      assert.match(verification.reasons_json, /unparseable_verifier_output/);
      assert.ok(verification.verifier_run_id);
      assert.equal(unavailable.store.requireRun(verification.verifier_run_id).status, 'failed');
      const after = unavailable.store.requireRun(run.id);
      assert.equal(after.acceptance_status, 'failed');
      const decision = unavailable.db
        .prepare('SELECT action, safe_summary_key FROM acceptance_decisions WHERE run_id = ?')
        .get(run.id);
      assert.equal(decision.action, 'report_verifier_unavailable');
      assert.equal(decision.safe_summary_key, 'verifier_unavailable');
      assert.equal(
        unavailable.db
          .prepare("SELECT COUNT(*) AS cnt FROM acceptance_decisions WHERE action = 'deliver'")
          .get().cnt,
        0,
      );
      const handoff = JSON.parse(
        unavailable.db
          .prepare('SELECT structured_json FROM subagent_handoffs WHERE run_id = ?')
          .get(run.id).structured_json,
      );
      assert.equal(handoff.status, 'blocked_needs_user');
      assert.equal(handoff.failure.failure_class, 'verifier_unavailable');
      assert.equal(handoff.presentation_context.has_deliverables, false);
      const messages = unavailable.db
        .prepare(
          "SELECT content_json, run_id FROM messages WHERE role = 'ailora' ORDER BY created_at ASC",
        )
        .all();
      assert.ok(messages.length >= 1);
      const text = messages.map((m) => JSON.parse(m.content_json).text ?? '').join('\n');
      assert.match(text, /没能完成最后一道核对/);
      assert.match(text, /再试一次/);
      assert.ok(!text.includes('Worker raw report'));
      assert.ok(!text.includes('delivery_group'));
      const verifierRun = unavailable.store.requireRun(verification.verifier_run_id);
      const verifierMessages = unavailable.db
        .prepare('SELECT id FROM messages WHERE run_id = ?')
        .all(verifierRun.id);
      const verifierCards = unavailable.db
        .prepare('SELECT id FROM interaction_cards WHERE run_id = ?')
        .all(verifierRun.id);
      assert.equal(verifierMessages.length, 0);
      assert.equal(verifierCards.length, 0);
      const nonMainMessages = unavailable.db
        .prepare(
          `SELECT m.id FROM messages m JOIN runs r ON r.id = m.run_id
         WHERE r.agent_role <> 'worker'`,
        )
        .all();
      assert.equal(nonMainMessages.length, 0);
      assert.ok(progressEvents.some((e) => e.state === 'checking' && e.reason === 'verifier'));
      assert.deepEqual(progressEvents[progressEvents.length - 1], {
        state: 'needs_attention',
        reason: 'verifier_unavailable',
      });
      assert.ok(!progressEvents.some((e) => e.state === 'idle'));
      return {
        run_id: run.id,
        verifier_run_id: verifierRun.id,
        decision: decision.action,
        progress_states: progressEvents.map((e) => e.state),
        user_text: text.slice(0, 120),
      };
    },
  );
} finally {
  unavailable.cleanup();
}

const depth = createHarness(() => textResponse('unused'));
try {
  await scenario(
    'depth & role boundaries: two-layer matrix rejects nested dispatch and retired coordinator',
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
      assert.throws(
        () =>
          assertSubagentDispatchAllowed({
            parent_role: 'main',
            parent_depth: 0,
            child_role: 'coordinator',
          }),
        /Subagent dispatch denied|Invalid enum/,
      );
      assert.throws(
        () =>
          assertSubagentDispatchAllowed({
            parent_role: 'worker',
            parent_depth: 1,
            child_role: 'worker',
          }),
        /Subagent dispatch denied/,
      );
      assert.throws(
        () =>
          assertSubagentDispatchAllowed({
            parent_role: 'worker',
            parent_depth: 1,
            child_role: 'verifier',
          }),
        /Subagent dispatch denied/,
      );
      assert.throws(
        () =>
          assertSubagentDispatchAllowed({
            parent_role: 'coordinator',
            parent_depth: 1,
            child_role: 'worker',
          }),
        /Subagent dispatch denied|Invalid enum/,
      );

      const rootWorker = spawnRun(depth.store, {
        key: 'e2e:depth-root',
        title: '根 worker 任务',
        agentRole: 'worker',
      });
      assert.throws(
        () => resolveRunDispatch(depth.db, { parentRunId: rootWorker.id, childRole: 'worker' }),
        /Subagent dispatch denied/,
      );
      assert.throws(
        () => resolveRunDispatch(depth.db, { parentRunId: rootWorker.id, childRole: 'verifier' }),
        /Subagent dispatch denied/,
      );
      assert.throws(
        () =>
          spawnRun(depth.store, {
            key: 'e2e:depth-child',
            title: '非法嵌套 worker',
            agentRole: 'worker',
            parentRunId: rootWorker.id,
          }),
        /Subagent dispatch denied|ERR_FORBIDDEN|ERR_VALIDATION/,
      );
      assert.throws(
        () =>
          spawnRun(depth.store, {
            key: 'e2e:retired-coordinator',
            title: '已退役协调者',
            agentRole: 'coordinator',
          }),
        /ERR_VALIDATION|Invalid SpawnRunCommand/,
      );

      // Historical coordinator rows stay readable in the DB but cannot create new children.
      const legacyCoordinatorId = 'run_e2e_legacy_coordinator';
      withImmediateTx(depth.db, () => {
        depth.db
          .prepare(
            `INSERT INTO runs (
             id, thread_id, parent_run_id, idempotency_key, trace_id, title, mode, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', NULL, 'k_e2e_legacy_coord', 'tr_legacy', 'Legacy coordinator',
             'react', 'interrupted', 'coordinator', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
          )
          .run(legacyCoordinatorId);
      });
      assert.throws(
        () =>
          resolveRunDispatch(depth.db, {
            parentRunId: legacyCoordinatorId,
            childRole: 'worker',
          }),
        /Subagent dispatch denied/,
      );
      assert.throws(
        () =>
          resolveRunDispatch(depth.db, {
            parentRunId: legacyCoordinatorId,
            childRole: 'verifier',
          }),
        /Subagent dispatch denied/,
      );

      const maxDepth = depth.db
        .prepare(
          `WITH RECURSIVE run_tree(id, depth) AS (
           SELECT id, 1 FROM runs WHERE parent_run_id IS NULL
           UNION ALL
           SELECT r.id, t.depth + 1 FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT COALESCE(MAX(depth), 0) AS max_depth FROM run_tree`,
        )
        .get().max_depth;
      assert.ok(maxDepth <= 1);
      assert.equal(
        depth.db.prepare('SELECT COUNT(*) AS cnt FROM runs WHERE agent_role = ?').get('verifier')
          .cnt,
        0,
      );
      return {
        root_id: rootWorker.id,
        max_depth_observed: maxDepth,
      };
    },
  );
} finally {
  depth.cleanup();
}

let recoveryModelCalls = 0;
const recovery = createHarness(() => {
  recoveryModelCalls += 1;
  throw new Error('no model call allowed during startup recovery or resume/redo');
});
try {
  await scenario(
    'startup recovery: unfinished/legacy runs interrupted, state/artifacts/handoff preserved, resume & redo',
    async () => {
      const nowIso = '2026-12-17T12:00:00.000Z';
      const resumeSource = spawnRun(recovery.store, {
        key: 'e2e:recovery-resume',
        title: '中断后续跑',
        criteria: ['保留上下文'],
        brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
        },
      });
      const redoSource = spawnRun(recovery.store, {
        key: 'e2e:recovery-redo',
        title: '旧协议重做',
        intent: '写一份周报',
        criteria: ['包含结论'],
        brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
        },
      });
      recovery.store.transitionRun(resumeSource.id, 'running', {
        leaseOwner: 'worker-pool',
        nowIso,
      });
      recovery.store.transitionRun(redoSource.id, 'running', {
        leaseOwner: 'worker-pool',
        nowIso,
      });
      recovery.db
        .prepare('UPDATE runs SET route_mapping_version = NULL, route_rule_id = NULL WHERE id = ?')
        .run(redoSource.id);
      const runningStep = recovery.store.reserveStep({
        runId: resumeSource.id,
        stepIndex: 1,
        name: '写文件',
        capability: 'worker.write',
        idempotencyKey: `${resumeSource.id}:s1`,
        nowIso,
      });
      recovery.db
        .prepare(
          `INSERT INTO subagent_handoffs (
             handoff_id, run_id, thread_id, structured_json, presentation_title,
             presentation_text, content_hash, created_at, updated_at
           ) VALUES ('hof_recovery', ?, 'thread_main', ?, '中断后续跑', '', 'hash_recovery', ?, ?)`,
        )
        .run(
          resumeSource.id,
          JSON.stringify({ status: 'failed', summary: '中断前草稿' }),
          nowIso,
          nowIso,
        );
      recovery.db
        .prepare(
          `INSERT INTO library_items (
             id, title, artifact_kind, mime_type, storage_path, content_hash, bytes,
             source_run_id, created_at
           ) VALUES ('lib_recovery', '草稿', 'markdown', 'text/markdown', 'tasks/x/draft.md', 'h_rec', 10, ?, ?)`,
        )
        .run(resumeSource.id, nowIso);

      const report = runStartupRecovery({ db: recovery.db, nowIso });
      assert.equal(recoveryModelCalls, 0);
      assert.ok(report.interruptedRuns >= 2);
      assert.equal(report.legacyRuns, 1);
      assert.equal(report.interruptedSteps, 1);
      const beforeResume = recovery.store.requireRun(resumeSource.id);
      assert.equal(beforeResume.status, 'interrupted');
      assert.equal(beforeResume.lease_owner, null);
      const resumeState = parseRunRecoveryState(beforeResume.recovery_state_json);
      assert.equal(resumeState.previous_status, 'running');
      assert.equal(resumeState.reason, 'startup_restart');
      assert.equal(resumeState.legacy_protocol, false);
      const redoState = parseRunRecoveryState(
        recovery.store.requireRun(redoSource.id).recovery_state_json,
      );
      assert.equal(redoState.previous_status, 'running');
      assert.equal(redoState.reason, 'legacy_upgrade');
      assert.equal(redoState.legacy_protocol, true);
      assert.equal(
        recovery.db.prepare('SELECT status FROM run_steps WHERE id = ?').get(runningStep.step.id)
          .status,
        'interrupted',
      );
      assert.equal(
        recovery.db
          .prepare("SELECT source_run_id FROM library_items WHERE id = 'lib_recovery'")
          .get().source_run_id,
        resumeSource.id,
      );
      assert.equal(
        recovery.db
          .prepare('SELECT COUNT(*) AS cnt FROM subagent_handoffs WHERE run_id = ?')
          .get(resumeSource.id).cnt,
        1,
      );
      assert.equal(
        runStartupRecovery({ db: recovery.db, nowIso: '2026-12-17T12:01:00.000Z' }).interruptedRuns,
        0,
      );

      const resumed = resumeInterruptedRun({
        db: recovery.db,
        store: recovery.store,
        runId: resumeSource.id,
        instruction: '先补一句总结',
        nowIso: '2026-12-17T12:02:00.000Z',
      });
      assert.equal(resumed.status, 'running');
      assert.equal(resumed.lease_owner, 'resume_pending');
      const resumedRecovery = parseRunRecoveryState(resumed.recovery_state_json);
      assert.equal(resumedRecovery.resume_instruction, '先补一句总结');
      assert.ok(resumedRecovery.resumed_at);
      assert.equal(
        recovery.db
          .prepare(
            "SELECT status FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer'",
          )
          .get(resumeSource.id).status,
        'pending',
      );

      const redone = redoInterruptedRun({
        db: recovery.db,
        store: recovery.store,
        runId: redoSource.id,
        instruction: '更精简',
        nowIso: '2026-12-17T12:03:00.000Z',
      });
      assert.notEqual(redone.newRun.id, redoSource.id);
      assert.equal(redone.newRun.status, 'queued');
      assert.ok(redone.newRun.route_mapping_version);
      const redoCheckpoint = recovery.store.getLatestCheckpoint(redone.newRun.id);
      assert.match(String(redoCheckpoint.state.intent), /更精简/);
      assert.equal(
        parseRunRecoveryState(redone.newRun.recovery_state_json).redo_of_run_id,
        redoSource.id,
      );
      const sourceAfter = recovery.store.requireRun(redoSource.id);
      assert.equal(sourceAfter.status, 'cancelled');
      assert.equal(
        parseRunRecoveryState(sourceAfter.recovery_state_json).redone_as_run_id,
        redone.newRun.id,
      );
      assert.equal(recoveryModelCalls, 0);
      return {
        interrupted_runs: report.interruptedRuns,
        legacy_runs: report.legacyRuns,
        resume_run_id: resumeSource.id,
        redo_run_id: redone.newRun.id,
        redo_of_run_id: redoSource.id,
        model_calls: recoveryModelCalls,
      };
    },
  );
} finally {
  recovery.cleanup();
}

await scenario(
  'human checkpoint: zero non-main bubbles and approve/changes/reject lifecycle',
  async () => {
    const modes = ['approved', 'changes_requested', 'rejected'];
    const summary = {};
    for (const mode of modes) {
      let firstCalls = 0;
      let resumedStep = 0;
      let modelCallsForMode = 0;
      const resumedRaw = [];
      const harness = createHarness((options) => {
        modelCallsForMode += 1;
        const raw = JSON.stringify(options);
        if (raw.includes('human_checkpoint_decision')) {
          resumedRaw.push(raw);
          resumedStep += 1;
          if (resumedStep === 1) {
            return toolResponse('finish', {
              summary: mode === 'approved' ? '按确认方案完成。' : '已按意见调整。',
            });
          }
          return textResponse('完成。');
        }
        firstCalls += 1;
        if (firstCalls === 1) {
          return toolResponse('request_human_checkpoint', {
            checkpoint_key: 'plan-v1',
            kind: 'plan',
            title: '确认方案',
            prompt: '按这个方案继续吗？',
            evidence: [{ kind: 'text', title: '方案说明', text: '先写大纲，再补正文。' }],
          });
        }
        return textResponse('等待确认。');
      });
      try {
        const nowIso = new Date().toISOString();
        harness.db
          .prepare(
            `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
             VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
          )
          .run(nowIso, nowIso);
        const run = spawnRun(harness.store, {
          key: `e2e:checkpoint-${mode}`,
          title: '确认方案后再做',
        });
        const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
          dataDir: harness.dir,
        });
        await worker.drainQueuedRuns(2);
        const waiting = harness.store.requireRun(run.id);
        assert.equal(waiting.status, 'awaiting_user');
        const cp = harness.db
          .prepare(
            'SELECT id, status, title, card_message_id FROM human_checkpoints WHERE run_id = ?',
          )
          .get(run.id);
        assert.equal(cp.status, 'pending');
        const card = JSON.parse(
          harness.db
            .prepare('SELECT content_json FROM messages WHERE id = ?')
            .get(cp.card_message_id).content_json,
        );
        assert.equal(card.kind, 'checkpoint');
        assert.equal(card.status, 'pending');
        assert.equal(
          harness.db
            .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'assistant'")
            .get(run.id).cnt,
          0,
        );
        assert.equal(
          harness.db
            .prepare('SELECT COUNT(*) AS cnt FROM interaction_cards WHERE run_id = ?')
            .get(run.id).cnt,
          0,
        );
        const handoff = JSON.parse(
          harness.db
            .prepare(
              'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
            )
            .get(run.id).structured_json,
        );
        assert.equal(handoff.status, 'blocked_needs_user');
        assert.equal(handoff.failure.failure_class, 'needs_user_decision');
        assert.deepEqual(handoff.checkpoint_refs, [cp.id]);

        const beforeDecisionCalls = modelCallsForMode;
        const decided = decideHumanCheckpoint(
          {
            db: harness.db,
            runStore: harness.store,
            wsHub: { flushPendingEvents() {} },
          },
          {
            checkpointId: cp.id,
            decision:
              mode === 'changes_requested'
                ? { decision: 'changes_requested', comment: '请按方案 B 调整' }
                : { decision: mode },
            actorDeviceId: 'dev_test',
          },
        );
        if (mode === 'rejected') {
          assert.equal(decided.run.status, 'cancelled');
          assert.equal(decided.checkpoint.status, 'rejected');
          await worker.drainQueuedRuns(2);
          assert.equal(modelCallsForMode, beforeDecisionCalls);
          assert.equal(
            harness.db.prepare('SELECT status FROM human_checkpoints WHERE id = ?').get(cp.id)
              .status,
            'rejected',
          );
          summary[mode] = { status: 'cancelled', model_calls: modelCallsForMode };
        } else {
          assert.equal(decided.run.status, 'running');
          if (mode === 'changes_requested') {
            const steer = harness.db
              .prepare(
                "SELECT payload_json FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer'",
              )
              .get(run.id);
            assert.ok(JSON.parse(steer.payload_json).instruction.includes('方案 B'));
          }
          await worker.drainQueuedRuns(2);
          const done = harness.store.requireRun(run.id);
          assert.equal(done.status, 'completed');
          assert.ok(
            resumedRaw.some((raw) =>
              mode === 'approved' ? raw.includes('用户已同意') : raw.includes('方案 B'),
            ),
          );
          assert.ok(
            harness.db.prepare('SELECT injected_at FROM human_checkpoints WHERE id = ?').get(cp.id)
              .injected_at,
          );
          assert.equal(
            harness.db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'assistant'",
              )
              .get(run.id).cnt,
            0,
          );
          assert.equal(
            harness.db
              .prepare('SELECT COUNT(*) AS cnt FROM interaction_cards WHERE run_id = ?')
              .get(run.id).cnt,
            0,
          );
          summary[mode] = { status: 'completed', model_calls: modelCallsForMode };
        }
      } finally {
        harness.cleanup();
      }
    }
    return summary;
  },
);

await scenario(
  'spend hard gate: missing checkpoint blocks, merged decision consumes both once',
  async () => {
    const harness = createHarness(() => {
      throw new Error('spend gate scenario must not call a model');
    });
    try {
      const nowIso = new Date().toISOString();
      harness.db
        .prepare(
          `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
        )
        .run(nowIso, nowIso);
      const run = spawnRun(harness.store, { key: 'e2e:spend-gate', title: '买一本书' });
      harness.store.transitionRun(run.id, 'running', {
        leaseOwner: 'test',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const gate = new ApprovalGate(harness.db);
      const preapprovalStore = new PreapprovalStore(harness.db);
      const checkpointStore = new CheckpointStore(harness.db);
      const authorizer = new ActionAuthorizer({ approvalGate: gate, preapprovalStore });
      const facts = { amount: 12.5, currency: 'USD', target: 'Bookshop' };
      const context = {
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        impact_summary: '确认支付 $12.5 给 Bookshop',
      };
      const requestBase = {
        ...context,
        run_id: run.id,
        risk_tier: 'high',
        spend: facts,
      };
      let missingError = null;
      try {
        authorizer.authorize(requestBase);
      } catch (err) {
        missingError = err;
      }
      assert.equal(missingError?.code, 'ERR_HUMAN_CHECKPOINT_REQUIRED');
      assert.equal(
        harness.db.prepare('SELECT COUNT(*) AS cnt FROM approvals WHERE run_id = ?').get(run.id)
          .cnt,
        0,
      );
      const created = checkpointStore.createPendingWithCard({
        runId: run.id,
        threadId: 'thread_main',
        cardMessageId: 'msg_spend_card',
        request: {
          kind: 'spend',
          title: '确认支付',
          prompt: '确认支付 $12.5？',
          evidence: [],
          allow_comment: true,
          spend: facts,
        },
        paymentRequest: buildPaymentApprovalRequest(context),
        mergedPayment: true,
      });
      harness.store.transitionRun(run.id, 'awaiting_user', { reason: 'test' });
      const decided = decideHumanCheckpoint(
        {
          db: harness.db,
          runStore: harness.store,
          approvalGate: gate,
          wsHub: { flushPendingEvents() {} },
        },
        {
          checkpointId: created.checkpoint.id,
          decision: { decision: 'approved' },
          actorDeviceId: 'dev_test',
        },
      );
      assert.equal(decided.run.status, 'running');
      const approval = gate.getById(decided.checkpoint.linked_approval_id);
      assert.equal(approval.status, 'approved');
      assert.equal(approval.risk_tier, 'high');
      assert.equal(approval.scope, 'once');
      const authorized = authorizer.authorize({ ...requestBase, nowMs: Date.now() });
      assert.equal(authorized.mode, 'approval');
      assert.ok(checkpointStore.getById(created.checkpoint.id).consumed_at);
      assert.ok(gate.getById(approval.id).consumed_at);
      let secondError = null;
      try {
        authorizer.authorize({ ...requestBase, nowMs: Date.now() + 1000 });
      } catch (err) {
        secondError = err;
      }
      assert.equal(secondError?.code, 'ERR_HUMAN_CHECKPOINT_REQUIRED');
      return {
        checkpoint_id: created.checkpoint.id,
        approval_id: approval.id,
        consumed_once: true,
      };
    } finally {
      harness.cleanup();
    }
  },
);

function makeTestPng(width, height) {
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

await scenario(
  'human_checkpoint routing: media deterministic floor, zero verifier, approval before delivery',
  async () => {
    const png = makeTestPng(64, 32);
    let verifierCalls = 0;
    let workerCalls = 0;
    const harness = createHarness((options) => {
      const raw = JSON.stringify(options);
      if (raw.includes('Ailora Verifier')) {
        verifierCalls += 1;
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
      }
      workerCalls += 1;
      return textResponse('completed');
    });
    try {
      const nowIso = new Date().toISOString();
      harness.db
        .prepare(
          `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
           VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
        )
        .run(nowIso, nowIso);
      const registry = new WorkerRegistry();
      registry.register({
        kind: 'builtin',
        label: 'Media Worker',
        isAvailable: () => true,
        execute: async (spec, ctx) => {
          workerCalls += 1;
          const title = 'poster.png';
          const pub = ctx.deskBridge?.publishLibraryItem({
            runId: spec.runId,
            title,
            artifactKind: 'media',
            mimeType: 'image/png',
            bytes: png,
            tags: ['worker_deliverable'],
            sourcePath: title,
          });
          ctx.deskBridge?.flushEvents();
          return {
            status: 'completed',
            summary: '海报已生成。',
            artifacts: pub
              ? [
                  {
                    path: pub.storagePath,
                    title,
                    artifactKind: 'media',
                    mimeType: 'image/png',
                    bytes: png.byteLength,
                    libraryItemId: pub.libraryItemId,
                  },
                ]
              : [],
            acceptancePassed: true,
          };
        },
      });
      const presentations = [];
      const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
        dataDir: harness.dir,
        workerRegistry: registry,
        onPresentation: fallbackPresenter(presentations),
      });
      const run = spawnRun(harness.store, {
        key: 'e2e:human-media-route',
        title: '做一张海报',
        brief: {
          deliverable_count: 1,
          artifact_kind: 'image_png',
          artifact_kinds: ['image_png'],
        },
      });
      assert.equal(run.verification_route, 'human_checkpoint');
      assert.equal(run.route_rule_id, 'R-HUMAN-01');
      assert.equal(run.route_human_checkpoint_required, 1);
      await worker.drainQueuedRuns(2);
      const waiting = harness.store.requireRun(run.id);
      assert.equal(waiting.status, 'awaiting_user');
      const cp = harness.db.prepare('SELECT * FROM human_checkpoints WHERE run_id = ?').get(run.id);
      assert.equal(cp.kind, 'delivery');
      assert.equal(cp.status, 'pending');
      assert.match(cp.checkpoint_key, /^delivery:/);
      const card = JSON.parse(
        harness.db.prepare('SELECT content_json FROM messages WHERE id = ?').get(cp.card_message_id)
          .content_json,
      );
      assert.equal(card.kind, 'checkpoint');
      assert.equal(card.checkpoint_kind, 'delivery');
      assert.equal(card.evidence.length, 1);
      assert.equal(card.evidence[0].kind, 'image');
      assert.equal(card.evidence[0].width, 64);
      assert.equal(card.evidence[0].height, 32);
      assert.equal(verifierCalls, 0);
      assert.equal(
        harness.db.prepare("SELECT COUNT(*) AS cnt FROM runs WHERE agent_role = 'verifier'").get()
          .cnt,
        0,
      );
      assert.equal(presentations.length, 0);
      assert.equal(
        harness.db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'assistant'")
          .get(run.id).cnt,
        0,
      );
      assert.equal(
        harness.db
          .prepare('SELECT COUNT(*) AS cnt FROM interaction_cards WHERE run_id = ?')
          .get(run.id).cnt,
        0,
      );

      decideHumanCheckpoint(
        {
          db: harness.db,
          runStore: harness.store,
          wsHub: { flushPendingEvents() {} },
        },
        {
          checkpointId: cp.id,
          decision: { decision: 'approved' },
          actorDeviceId: 'dev_test',
        },
      );
      await worker.drainQueuedRuns(2);
      const done = harness.store.requireRun(run.id);
      assert.equal(done.status, 'completed');
      assert.equal(
        harness.db.prepare('SELECT status FROM human_checkpoints WHERE id = ?').get(cp.id).status,
        'approved',
      );
      assert.equal(presentations.length, 1);
      assert.equal(presentations[0].runtimeAction, 'deliver');
      assert.equal(presentations[0].includeDeliverables, true);
      const handoff = JSON.parse(
        harness.db
          .prepare(
            'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
          )
          .get(run.id).structured_json,
      );
      assert.equal(handoff.status, 'completed');
      assert.deepEqual(handoff.checkpoint_refs, [cp.id]);
      assert.ok(
        handoff.acceptance_evidence.some(
          (entry) =>
            entry.kind === 'human' &&
            entry.check_id === 'human.checkpoint' &&
            entry.status === 'passed' &&
            entry.evidence_ref === cp.id,
        ),
      );
      assert.equal(verifierCalls, 0);
      return {
        route: run.verification_route,
        checkpoint_id: cp.id,
        verifier_calls: verifierCalls,
        worker_calls: workerCalls,
      };
    } finally {
      harness.cleanup();
    }
  },
);

await scenario(
  'media deterministic failure repairs under caps and never reaches a human checkpoint or verifier',
  async () => {
    let verifierCalls = 0;
    let workerExecutions = 0;
    const badPng = Buffer.from('not-a-real-png', 'utf8');
    const harness = createHarness((options) => {
      if (JSON.stringify(options).includes('Ailora Verifier')) {
        verifierCalls += 1;
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
      }
      return textResponse('completed');
    });
    try {
      const registry = new WorkerRegistry();
      registry.register({
        kind: 'builtin',
        label: 'Corrupt Media Worker',
        isAvailable: () => true,
        execute: async (spec, ctx) => {
          workerExecutions += 1;
          const title = 'broken.png';
          const pub = ctx.deskBridge?.publishLibraryItem({
            runId: spec.runId,
            title,
            artifactKind: 'media',
            mimeType: 'image/png',
            bytes: badPng,
            tags: ['worker_deliverable'],
            sourcePath: title,
          });
          ctx.deskBridge?.flushEvents();
          return {
            status: 'completed',
            summary: '海报已生成。',
            artifacts: pub
              ? [
                  {
                    path: pub.storagePath,
                    title,
                    artifactKind: 'media',
                    mimeType: 'image/png',
                    bytes: badPng.byteLength,
                    libraryItemId: pub.libraryItemId,
                  },
                ]
              : [],
            acceptancePassed: true,
          };
        },
      });
      const presentations = [];
      const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
        dataDir: harness.dir,
        workerRegistry: registry,
        onPresentation: fallbackPresenter(presentations),
      });
      const run = spawnRun(harness.store, {
        key: 'e2e:human-media-corrupt',
        title: '做一张海报',
        brief: {
          deliverable_count: 1,
          artifact_kind: 'image_png',
          artifact_kinds: ['image_png'],
        },
      });
      await worker.drainQueuedRuns(2);
      const done = harness.store.requireRun(run.id);
      assert.notEqual(done.status, 'awaiting_user');
      assert.ok(workerExecutions >= 2, 'expected deterministic repair attempts');
      assert.equal(verifierCalls, 0);
      assert.equal(
        harness.db
          .prepare('SELECT COUNT(*) AS cnt FROM human_checkpoints WHERE run_id = ?')
          .get(run.id).cnt,
        0,
      );
      assert.equal(
        harness.db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ? AND role = 'card'")
          .get(run.id).cnt,
        0,
      );
      return { status: done.status, worker_executions: workerExecutions };
    } finally {
      harness.cleanup();
    }
  },
);

await scenario(
  'brief revision steer: worker acknowledges the new brief, finish waits, and acceptance uses the latest criteria',
  async () => {
    let workerCalls = 0;
    let verifierCalls = 0;
    let briefUpdated = false;
    let onFirstWorkerCall = null;
    const workerPrompts = [];
    const verifierPrompts = [];
    const harness = createHarness((options) => {
      const raw = JSON.stringify(options);
      if (raw.includes('Ailora Verifier')) {
        verifierCalls += 1;
        verifierPrompts.push(raw);
        return textResponse('{"verdict":"pass","reasons":[],"required_changes":[]}');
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
      if (workerCalls === 2) return textResponse('等待新要求确认。');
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
      const approvalGate = new ApprovalGate(harness.db);
      const deskBridge = createSqliteFallbackDeskBridge(harness.db, harness.dir, () => {});
      const registry = new WorkerRegistry();
      registry.register(new BuiltinGeneralWorkerAdapter());
      const presentations = [];
      const worker = new RunWorker(harness.db, harness.store, harness.gateway, undefined, {
        dataDir: harness.dir,
        approvalGate,
        deskBridge,
        workerRegistry: registry,
        onPresentation: fallbackPresenter(presentations),
      });
      const run = spawnRun(harness.store, {
        key: 'e2e:brief-revision',
        title: '写一篇随笔',
        criteria: ['旧要求：内容准确'],
        brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
        },
      });
      const taskDir = join(harness.dir, 'tasks', run.id);
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(join(taskDir, 'essay.md'), '# 随笔\n\n内容准确。\n', 'utf8');
      onFirstWorkerCall = () => {
        updateRunBrief({
          db: harness.db,
          runId: run.id,
          createdBy: 'main',
          acceptanceCriteria: ['新要求：语气克制'],
          instruction: '请按新要求调整',
          via: 'e2e_phase2',
        });
      };
      await worker.drainQueuedRuns(1);
      const completed = harness.store.requireRun(run.id);
      assert.equal(completed.status, 'completed');
      assert.equal(completed.brief_version, 2);
      // finish is terminal (stopWhenToolNames), so the refused old finish + brief revision land
      // on the next round together and no extra post-finish confirmation call is made.
      assert.equal(workerCalls, 3, 'expected finish guard to defer completion until ack');
      assert.ok(verifierCalls >= 1, 'expected semantic verifier for check_plus route');
      assert.ok(workerPrompts[1].includes('尚未确认'), 'finish should wait for brief ack');
      assert.ok(workerPrompts[1].includes('brief_revision'));
      assert.ok(workerPrompts[1].includes('新要求：语气克制'));
      for (const prompt of verifierPrompts) {
        assert.ok(prompt.includes('新要求：语气克制'));
        assert.ok(!prompt.includes('旧要求：内容准确'));
      }
      const revision = harness.db
        .prepare(
          'SELECT version, acked_at, ack_note FROM run_brief_revisions WHERE run_id = ? ORDER BY version DESC LIMIT 1',
        )
        .get(run.id);
      assert.equal(revision.version, 2);
      assert.ok(revision.acked_at);
      assert.ok(revision.ack_note.includes('affects_current_step=true'));
      assert.equal(getBriefRevisionStatus(harness.db, run.id).pending, false);
      const ackEvent = harness.db
        .prepare(
          "SELECT payload_json FROM event_log WHERE event_type = 'brief.acked' AND entity_id = ? ORDER BY seq DESC LIMIT 1",
        )
        .get(run.id);
      assert.equal(JSON.parse(ackEvent.payload_json).brief_version, 2);
      const handoff = JSON.parse(
        harness.db
          .prepare(
            'SELECT structured_json FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
          )
          .get(run.id).structured_json,
      );
      assert.equal(handoff.brief.brief_version, 2);
      assert.ok(handoff.brief.acceptance_criteria.includes('新要求：语气克制'));
      assert.equal(presentations.length, 1);
      return {
        route: completed.verification_route,
        brief_version: completed.brief_version,
        worker_calls: workerCalls,
        verifier_calls: verifierCalls,
      };
    } finally {
      harness.cleanup();
    }
  },
);

const failed = checks.filter((c) => c.status !== 'passed');
const summary = {
  generated_at: new Date().toISOString(),
  mode: 'deterministic-phase2-runtime-e2e',
  mapping_version: '2026-12-17.v1',
  passed: checks.length - failed.length,
  failed: failed.length,
  checks,
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (failed.length > 0) {
  process.exitCode = 1;
}

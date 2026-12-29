import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  ROUTE_MAPPING_VERSION,
  WsServerFrameSchema,
  type LlmStreamActivityEvent,
  type RunLiveActivity,
} from '@ailora/protocol';
import { ConnectorPolicyStore, PreapprovalStore } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { RealtimeWsHub } from '../interaction/ws-hub.js';
import { readRunsPayload, registerRunsRoutes } from '../interaction/routes/runs-routes.js';
import type { HonoEnv, InteractionRouteDeps } from '../interaction/routes/shared.js';
import type { ModelGateway } from '../llm/index.js';
import {
  RunLiveActivityRegistry,
  RunStore,
  RunWorker,
  sanitizeLiveActivityToolName,
} from '../orchestrator/index.js';
import { runCleanRoomEvaluator } from '../orchestrator/acceptance/evaluator-dispatch.js';
import { WatchObserver } from '../watch/index.js';
import {
  WorkerRegistry,
  WorkerRuntimeRegistry,
  wrapBuiltinAdapter,
  type WorkerAdapter,
  type WorkerExecutionContext,
  type WorkerStreamProgressOptions,
} from '../worker/index.js';

describe('ADR-0116 E4: Live run activity registry, WS/HTTP delivery, and worker/verifier wiring', () => {
  it('throttles steady-state stream ticks at ~1Hz, broadcasts phase/tool transitions immediately, and strips unsafe tool names', () => {
    const broadcasts: RunLiveActivity[] = [];
    const registry = new RunLiveActivityRegistry({
      throttleMs: 1000,
      onBroadcast: (activity) => broadcasts.push(activity),
    });

    const first = registry.record({
      runId: 'run_live_1',
      threadId: 'thread_main',
      phase: 'thinking',
      stepIndex: 0,
      streamedBytes: 120,
      elapsedMs: 500,
      nowMs: 10_000,
    });
    expect(first.phase).toBe('thinking');
    expect(broadcasts).toHaveLength(1);
    expect(registry.getLastActivityMs('run_live_1')).toBe(10_000);

    // Same phase within throttle window -> updates in-memory state & lastActivityMs without broadcasting.
    registry.record({
      runId: 'run_live_1',
      threadId: 'thread_main',
      phase: 'thinking',
      stepIndex: 0,
      streamedBytes: 512,
      elapsedMs: 900,
      nowMs: 10_400,
    });
    expect(broadcasts).toHaveLength(1);
    expect(registry.getLastActivityMs('run_live_1')).toBe(10_400);
    expect(registry.get('run_live_1')?.streamed_bytes).toBe(512);

    // After throttle window -> broadcasts updated metrics.
    registry.record({
      runId: 'run_live_1',
      threadId: 'thread_main',
      phase: 'thinking',
      stepIndex: 0,
      streamedBytes: 1024,
      elapsedMs: 1600,
      nowMs: 11_100,
    });
    expect(broadcasts).toHaveLength(2);

    // Phase change -> broadcasts immediately even within 100ms.
    registry.record({
      runId: 'run_live_1',
      threadId: 'thread_main',
      phase: 'writing_tool',
      stepIndex: 0,
      toolName: 'write',
      streamedBytes: 2048,
      elapsedMs: 1700,
      nowMs: 11_200,
    });
    expect(broadcasts).toHaveLength(3);
    expect(broadcasts[2]?.phase).toBe('writing_tool');
    expect(broadcasts[2]?.tool_name).toBe('write');

    // Tool name change within same phase -> broadcasts immediately.
    registry.record({
      runId: 'run_live_1',
      threadId: 'thread_main',
      phase: 'writing_tool',
      stepIndex: 1,
      toolName: 'browser',
      streamedBytes: 2400,
      elapsedMs: 1800,
      nowMs: 11_300,
    });
    expect(broadcasts).toHaveLength(4);
    expect(broadcasts[3]?.tool_name).toBe('browser');

    // Unsafe tool names (prose, arguments, paths) are dropped cleanly; long safe identifiers cap at 80 chars.
    expect(sanitizeLiveActivityToolName('write /etc/passwd')).toBeUndefined();
    expect(sanitizeLiveActivityToolName('Thinking about private notes...')).toBeUndefined();
    expect(sanitizeLiveActivityToolName('../secret/path')).toBeUndefined();
    expect(sanitizeLiveActivityToolName('a'.repeat(120))).toHaveLength(80);
    expect(sanitizeLiveActivityToolName('mcp:github:create_issue')).toBe('mcp:github:create_issue');

    const sanitized = registry.record({
      runId: 'run_live_1',
      threadId: 'thread_main',
      phase: 'executing_tool',
      toolName: 'shell --cmd "cat /secret"',
      streamedBytes: 2400,
      elapsedMs: 1900,
      nowMs: 11_400,
    });
    expect(sanitized.tool_name).toBeUndefined();

    registry.clear('run_live_1');
    expect(registry.get('run_live_1')).toBeNull();
    expect(registry.getLastActivityMs('run_live_1')).toBeNull();
  });

  it('broadcasts transient run.activity WS frames and hydrates live_activity on GET /api/runs and GET /api/runs/:id', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-e4-routes-'));
    try {
      runMigrations(db);
      const runStore = new RunStore(db);
      const wsHub = new RealtimeWsHub(db);
      const frames: string[] = [];
      wsHub.addClient({
        readyState: 1,
        send: (data) => frames.push(data),
      });

      const registry = new RunLiveActivityRegistry({
        onBroadcast: (activity) => wsHub.broadcastRunActivity(activity),
      });
      wsHub.setRunLiveActivityProvider((runId) => registry.get(runId));

      const running = runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'e4-route-running',
        trace_id: 'tr-e4-routes',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '制作专注计时器',
        intent: '做一个离线专注计时器',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 6, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
        input_refs: [],
      }).run;
      runStore.transitionRun(running.id, 'running');

      const eventSeqBefore = wsHub.getLatestSeq();
      registry.record({
        runId: running.id,
        threadId: running.thread_id,
        phase: 'writing_tool',
        stepIndex: 1,
        toolName: 'write',
        streamedBytes: 18_842,
        elapsedMs: 14_000,
        nowMs: Date.parse('2026-12-30T12:00:14.000Z'),
      });

      // Zero SQLite event_log writes for transient activity frames.
      expect(wsHub.getLatestSeq()).toBe(eventSeqBefore);
      expect(frames).toHaveLength(1);
      const parsedFrame = WsServerFrameSchema.parse(JSON.parse(frames[0]!));
      expect(parsedFrame.kind).toBe('run.activity');
      if (parsedFrame.kind === 'run.activity') {
        expect(parsedFrame.activity.run_id).toBe(running.id);
        expect(parsedFrame.activity.phase).toBe('writing_tool');
        expect(parsedFrame.activity.tool_name).toBe('write');
        expect(parsedFrame.activity.streamed_bytes).toBe(18_842);
      }

      const app = new Hono<HonoEnv>();
      const routeDeps = {
        db,
        runStore,
        wsHub,
        workspaceDataDir: dir,
        connectorPolicy: new ConnectorPolicyStore(db),
        preapprovalStore: new PreapprovalStore(db),
      } as unknown as InteractionRouteDeps;
      registerRunsRoutes(app, routeDeps);

      // Hydrates via wsHub provider (production wiring through createInteractionApp)
      const listPayload = readRunsPayload(routeDeps);
      const listed = listPayload.items.find((item) => item.id === running.id);
      expect(listed?.live_activity?.phase).toBe('writing_tool');
      expect(listed?.live_activity?.streamed_bytes).toBe(18_842);

      const detailRes = await app.request(`/api/runs/${running.id}`);
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as { live_activity: RunLiveActivity | null };
      expect(detailJson.live_activity?.phase).toBe('writing_tool');
      expect(detailJson.live_activity?.tool_name).toBe('write');

      // Also supports explicit deps.getRunLiveActivity override
      const explicitActivity: RunLiveActivity = {
        run_id: running.id,
        thread_id: running.thread_id,
        phase: 'verifying',
        streamed_bytes: 0,
        elapsed_ms: 5000,
        updated_at: '2026-12-30T12:00:20.000Z',
      };
      const directList = readRunsPayload({
        ...routeDeps,
        getRunLiveActivity: (id) => (id === running.id ? explicitActivity : null),
      });
      expect(directList.items.find((item) => item.id === running.id)?.live_activity?.phase).toBe(
        'verifying',
      );

      // Once run leaves running, HTTP hydration returns null even if stale memory existed.
      runStore.transitionRun(running.id, 'completed');
      const doneDetailRes = await app.request(`/api/runs/${running.id}`);
      const doneDetailJson = (await doneDetailRes.json()) as {
        live_activity: RunLiveActivity | null;
      };
      expect(doneDetailJson.live_activity).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wires RunWorker stream progress and tool execution into RunLiveActivityRegistry and clears/resolves liveness on exit', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-e4-worker-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const seenActivities: RunLiveActivity[] = [];
      const clearedRuns: string[] = [];
      const registry = new RunLiveActivityRegistry({
        throttleMs: 0,
        onBroadcast: (activity) => seenActivities.push(activity),
      });
      const observer = new WatchObserver(db, {
        stallThresholdMs: 60_000,
        getLastLiveActivityMs: (runId) => registry.getLastActivityMs(runId),
      });

      const fakeGateway = {
        generateText: async (req: {
          readonly onStreamProgress?: ((event: LlmStreamActivityEvent) => void) | undefined;
          readonly onToolExecutionStart?:
            ((info: { readonly toolName: string; readonly input?: unknown }) => void) | undefined;
        }) => {
          req.onStreamProgress?.({
            phase: 'thinking',
            stepIndex: 0,
            streamedChars: 120,
            streamedBytes: 240,
            elapsedMs: 12_000,
          });
          req.onStreamProgress?.({
            phase: 'writing_tool',
            stepIndex: 0,
            toolName: 'write',
            streamedChars: 4000,
            streamedBytes: 8192,
            elapsedMs: 15_000,
          });
          req.onToolExecutionStart?.({
            toolName: 'browser',
            input: { url: 'https://internal.secret/path' },
          });
          return { text: 'done', responseMessages: [] };
        },
      } as unknown as ModelGateway;

      const stubAdapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Stub Live Activity Worker',
        isAvailable: () => true,
        execute: async (spec, ctx: WorkerExecutionContext & WorkerStreamProgressOptions) => {
          // Simulate a stale open liveness row before execution finishes to verify exit cleanup.
          withImmediateTx(db, () => {
            db.prepare(
              `INSERT INTO watch_findings (
                 id, run_id, concern, severity, fingerprint, summary, details_json, status, created_at, updated_at
               ) VALUES ('wf_stale_1', ?, 'liveness', 'warn', 'stalled:0', 'stale test', '{}', 'open', '2026-12-30T10:00:00.000Z', '2026-12-30T10:00:00.000Z')`,
            ).run(spec.runId);
          });
          await ctx.gateway.generateText({
            tier: 'balanced',
            scenario: 'creation',
            plane: 'capabilities',
            traceId: spec.traceId,
            runId: spec.runId,
            messages: [{ role: 'user', content: 'run' }],
            ...(ctx.onStreamProgress ? { onStreamProgress: ctx.onStreamProgress } : {}),
          });
          return {
            status: 'completed',
            summary: '已完成整理。',
            artifacts: [],
            acceptancePassed: true,
          };
        },
      };

      const workerRegistry = new WorkerRegistry();
      workerRegistry.register(stubAdapter);
      const workerRuntimeRegistry = new WorkerRuntimeRegistry();
      workerRuntimeRegistry.register(wrapBuiltinAdapter(stubAdapter));

      const runWorker = new RunWorker(db, store, fakeGateway, undefined, {
        dataDir: dir,
        watchObserver: observer,
        liveActivityRegistry: registry,
        onLivenessClear: (runId) => clearedRuns.push(runId),
        workerRegistry,
        workerRuntimeRegistry,
        onPresentation: (req) => ({
          deliverToChat: true,
          action: req.runtimeAction,
          safeSummaryKey: req.runtimeSafeSummaryKey,
          presentationText: '已经为你整理好了。',
          includeDeliverables: false,
        }),
      });

      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'e4-worker-live-run',
        trace_id: 'tr-e4-worker',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '调研并整理摘要',
        intent: '调研主题并口头总结',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 3, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
        input_refs: [],
      }).run;

      const drained = await runWorker.drainQueuedRuns(1);
      expect(drained).toBe(1);

      expect(seenActivities.some((a) => a.run_id === run.id && a.phase === 'thinking')).toBe(true);
      expect(
        seenActivities.some(
          (a) =>
            a.run_id === run.id &&
            a.phase === 'writing_tool' &&
            a.tool_name === 'write' &&
            a.streamed_bytes === 8192,
        ),
      ).toBe(true);
      expect(
        seenActivities.some(
          (a) => a.run_id === run.id && a.phase === 'executing_tool' && a.tool_name === 'browser',
        ),
      ).toBe(true);
      // Zero raw tool arguments or prose leaked into activity objects.
      for (const activity of seenActivities) {
        expect(JSON.stringify(activity)).not.toContain('internal.secret');
      }

      // Registry is cleared and stale open liveness finding is resolved on exit.
      expect(registry.get(run.id)).toBeNull();
      expect(clearedRuns).toContain(run.id);
      const findings = observer.listFindingsForRun(run.id);
      expect(findings).toHaveLength(1);
      expect(findings[0]?.status).toBe('resolved');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps clean-room evaluator progress onto verifying phase on the root subject run without exposing hidden verifier run IDs', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-e4-eval-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const broadcasts: RunLiveActivity[] = [];
      const registry = new RunLiveActivityRegistry({
        throttleMs: 0,
        onBroadcast: (activity) => broadcasts.push(activity),
      });

      const subjectRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'e4-eval-subject',
        trace_id: 'tr-e4-eval',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '制作专注计时器',
        intent: '制作专注计时器',
        acceptance_criteria: ['计时器可用'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 5, max_cost_usd: 2.0, timeout_ms: 120_000, durability: 'async' },
        input_refs: [],
      }).run;
      store.transitionRun(subjectRun.id, 'running');

      const artifactFile = join(dir, 'note.md');
      writeFileSync(artifactFile, '# 计时器说明\n\n完整内容。\n', 'utf8');

      const mockGateway = {
        isTierReady: () => true,
        getBindingForScenario: () => ({ contextWindow: 128_000 }),
        generateText: async (req: {
          readonly onStreamProgress?: ((event: LlmStreamActivityEvent) => void) | undefined;
          readonly onToolExecutionStart?:
            ((info: { readonly toolName: string }) => void) | undefined;
        }) => {
          req.onStreamProgress?.({
            phase: 'thinking',
            stepIndex: 0,
            streamedChars: 300,
            streamedBytes: 600,
            elapsedMs: 4500,
          });
          req.onToolExecutionStart?.({ toolName: 'verify_browser' });
          return {
            text: '',
            responseMessages: [],
            toolCalls: [],
            toolResults: [],
          };
        },
      } as unknown as ModelGateway;

      const outcome = await runCleanRoomEvaluator({
        db,
        dataDir: dir,
        store,
        gateway: mockGateway,
        subjectRun,
        handoffId: 'ho_eval_1',
        goal: '验证文档完整',
        criteria: ['内容完整'],
        artifacts: [
          {
            artifactId: 'art_1',
            title: 'note.md',
            kind: 'markdown_document',
            artifactKind: 'markdown_document',
            storagePath: 'note.md',
            mimeType: 'text/markdown',
            bytes: 32,
          },
        ],
        carrierEvidence: [],
        verificationRoute: 'independent_eval',
        routeDecision: {
          route: 'independent_eval',
          matched_rule_id: 'R-EVAL-01',
          mapping_version: ROUTE_MAPPING_VERSION,
          reason_codes: [],
          human_checkpoint_required: false,
          human_checkpoint_reasons: [],
          criterion_check_ids: [],
          artifact_kind: 'markdown_document',
        },
        brief: { deliverable_count: 1 },
        workspaceSubdir: `tasks/${subjectRun.id}`,
        attempt: 0,
        threadId: subjectRun.thread_id,
        traceId: subjectRun.trace_id,
        abortSignal: new AbortController().signal,
        liveActivityRegistry: registry,
      });

      expect(outcome.verifierRunId).toBeTruthy();
      expect(broadcasts.length).toBeGreaterThanOrEqual(2);
      // Every verifying tick maps strictly onto the root subject run ID — never the hidden verifier run ID!
      expect(broadcasts.every((entry) => entry.run_id === subjectRun.id)).toBe(true);
      expect(broadcasts.every((entry) => entry.phase === 'verifying')).toBe(true);
      expect(broadcasts.some((entry) => entry.run_id === outcome.verifierRunId)).toBe(false);
      expect(broadcasts.some((entry) => entry.streamed_bytes === 600)).toBe(true);
      expect(broadcasts.some((entry) => entry.tool_name === 'verify_browser')).toBe(true);
      expect(registry.getLastActivityMs(subjectRun.id)).not.toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

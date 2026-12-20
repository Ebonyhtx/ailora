import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentProfileCard, WorkerRuntimeEvent } from '@ailora/protocol';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import {
  resolveDelegateRuntimeSelection,
  createInteractionAgentTools,
} from '../interaction/tools.js';
import { RunStore, RunWorker } from '../orchestrator/index.js';
import type { ModelGateway } from '../llm/index.js';
import { BuiltinGeneralWorkerAdapter } from '../worker/builtin-agent.js';
import {
  BuiltinWorkerBackend,
  WorkerRuntime,
  WorkerRuntimeRegistry,
  wrapBuiltinAdapter,
  type WorkerRuntimeBackend,
} from '../worker/index.js';

const NOW = '2026-12-21T07:00:00.000Z';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function card(overrides: Partial<AgentProfileCard> & { id: string }): AgentProfileCard {
  return {
    display_name: overrides.id,
    runtime_kind: 'acp',
    capabilities: ['documents'],
    tool_families: ['files'],
    workspace_requirements: [],
    online: true,
    local_only: true,
    allowed_workspaces: [],
    ...overrides,
  };
}

function profileSource(profiles: readonly AgentProfileCard[], onRead?: () => void) {
  return vi.fn(async () => {
    onRead?.();
    return profiles;
  });
}

describe('ADR-0071 WorkerRuntime and registry', () => {
  it('wraps builtin adapter and lists profiles with availability filtering', async () => {
    const registry = new WorkerRuntimeRegistry();
    const builtin = registry.register(wrapBuiltinAdapter(new BuiltinGeneralWorkerAdapter()));
    expect(builtin.kind).toBe('builtin');
    expect(builtin.runtimeKind).toBe('builtin');
    expect(builtin.isAvailable()).toBe(true);
    expect(await builtin.describeCapabilities()).toEqual([
      expect.objectContaining({
        id: 'builtin:ailora',
        runtime_kind: 'builtin',
        online: true,
      }),
    ]);

    const a2a: WorkerRuntimeBackend = {
      kind: 'a2a',
      label: 'Fake A2A',
      runtimeKind: 'a2a',
      isAvailable: () => false,
      execute: async () => {
        throw new Error('not executed');
      },
      describeCapabilities: () => [card({ id: 'a2a:fake', runtime_kind: 'a2a', online: true })],
    };
    registry.register(a2a);
    expect(registry.get('acp')).toBeNull();
    expect(() => registry.register(a2a)).toThrow(/already registered/i);

    const profiles = await registry.listProfiles();
    expect(profiles.find((p) => p.id === 'builtin:ailora')?.online).toBe(true);
    // Runtime-level availability false forces card offline even if card says online.
    expect(profiles.find((p) => p.id === 'a2a:fake')?.online).toBe(false);

    const throwing: WorkerRuntimeBackend = {
      kind: 'acp',
      label: 'Broken ACP',
      runtimeKind: 'acp',
      isAvailable: () => true,
      execute: async () => {
        throw new Error('not executed');
      },
      describeCapabilities: () => {
        throw new Error('discovery down');
      },
    };
    registry.register(throwing);
    const afterThrow = await registry.listProfiles();
    expect(afterThrow.some((p) => p.id === 'a2a:fake')).toBe(true);
  });

  it('spawns, streams events, steers and cancels through a runtime handle', async () => {
    const observed: { release: (() => void) | null; signal: AbortSignal | null } = {
      release: null,
      signal: null,
    };
    const backend: WorkerRuntimeBackend = {
      kind: 'acp',
      label: 'Test ACP',
      runtimeKind: 'acp',
      isAvailable: () => true,
      describeCapabilities: () => [],
      execute: async (_spec, ctx) => {
        observed.signal = ctx.abortSignal;
        ctx.onRuntimeEvent?.({ kind: 'progress', state: 'working', message: 'start' });
        await new Promise<void>((resolve) => {
          observed.release = resolve;
          if (ctx.abortSignal.aborted) resolve();
          else ctx.abortSignal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          status: 'cancelled',
          summary: 'stopped',
          artifacts: [],
          acceptancePassed: false,
        };
      },
    };
    const runtime = new WorkerRuntime(backend);
    const events: WorkerRuntimeEvent[] = [];
    const unsubscribe = runtime.subscribe((event) => events.push(event));
    const abort = new AbortController();
    const handle = await runtime.spawn(
      {
        runId: 'run_rt',
        threadId: 'thread_main',
        traceId: 'tr',
        title: 't',
        intent: 'i',
        mode: 'react',
        adapter: 'acp',
        acceptanceCriteria: [],
        workspaceSubdir: 'runs/run_rt',
        maxRounds: 1,
        maxCostUsd: 1,
        timeoutMs: 5000,
        inputRefs: [],
      },
      {
        db: {} as never,
        dataDir: '/tmp',
        gateway: {} as never,
        approvalGate: {} as never,
        abortSignal: abort.signal,
        drainSteers: () => [],
      },
      { dispatchId: 'dsp_fixed' },
    );
    expect(handle.dispatchId).toBe('dsp_fixed');
    handle.steer('please focus on tests');
    expect(events).toEqual([
      { kind: 'progress', state: 'working', message: 'start' },
      { kind: 'update', message: 'please focus on tests' },
    ]);
    expect(runtime.cancel('run_rt')).toBe(true);
    expect(observed.signal?.aborted).toBe(true);
    observed.release?.();
    expect(await handle.result).toMatchObject({ status: 'cancelled' });
    expect(runtime.cancel('run_rt')).toBe(false);
    unsubscribe();
  });

  it('wraps BuiltinWorkerBackend and defaults RunWorker to the builtin runtime only', () => {
    const builtin = new BuiltinWorkerBackend();
    expect(builtin.kind).toBe('builtin');
    expect(builtin.runtimeKind).toBe('builtin');
    expect(builtin.label.length).toBeGreaterThan(0);
    const registry = new WorkerRuntimeRegistry();
    registry.register(builtin);
    expect(registry.get('builtin')?.isAvailable()).toBe(true);
    expect(registry.get('acp')).toBeNull();
  });
});

describe('ADR-0071 delegate_worker runtime selection', () => {
  it('keeps builtin default, rejects legacy adapters/conflicts, and selects deterministically', async () => {
    const noProfiles = profileSource([]);
    expect(
      await resolveDelegateRuntimeSelection(
        { runtimeProfiles: noProfiles },
        { worker_profile: 'builtin' },
      ),
    ).toEqual({
      ok: true,
      selection: {
        backend: 'builtin',
        target_agent: null,
        profile_id: 'builtin:ailora',
        display_name: 'Ailora',
        runner_device_id: null,
        runner_device_name: null,
        reason: 'default_builtin',
      },
    });
    expect(noProfiles).not.toHaveBeenCalled();

    for (const legacy of ['codex', 'claude_code', 'http_agent'] as const) {
      const res = await resolveDelegateRuntimeSelection(
        { runtimeProfiles: noProfiles },
        { worker_profile: legacy },
      );
      expect(res).toMatchObject({ ok: false, error_code: 'ERR_VALIDATION' });
    }
    expect(
      await resolveDelegateRuntimeSelection(
        { runtimeProfiles: noProfiles },
        { worker_profile: 'acp', runtime_backend: 'a2a' },
      ),
    ).toMatchObject({ ok: false, error_code: 'ERR_VALIDATION' });

    const profiles = [
      card({ id: 'z-coder', display_name: 'Z Coder', runtime_kind: 'acp' }),
      card({ id: 'a-coder', display_name: 'A Coder', runtime_kind: 'acp' }),
      card({ id: 'offline-coder', display_name: 'Offline', runtime_kind: 'acp', online: false }),
      card({ id: 'remote-doc', display_name: 'Remote Doc', runtime_kind: 'a2a' }),
      card({
        id: 'degraded-coder',
        display_name: 'Degraded',
        runtime_kind: 'acp',
        health: 'offline',
      }),
    ];
    const source = profileSource(profiles);
    const acpAuto = await resolveDelegateRuntimeSelection(
      { runtimeProfiles: source },
      { worker_profile: 'acp' },
    );
    expect(acpAuto).toEqual({
      ok: true,
      selection: {
        backend: 'acp',
        target_agent: 'a-coder',
        profile_id: 'a-coder',
        display_name: 'A Coder',
        runner_device_id: null,
        runner_device_name: null,
        reason: 'auto_profile',
      },
    });
    const named = await resolveDelegateRuntimeSelection(
      { runtimeProfiles: source },
      { worker_profile: 'builtin', target_agent: 'z coder' },
    );
    expect(named).toMatchObject({
      ok: true,
      selection: {
        backend: 'acp',
        target_agent: 'z-coder',
        profile_id: 'z-coder',
        reason: 'user_named',
      },
    });
    const a2aNamed = await resolveDelegateRuntimeSelection(
      { runtimeProfiles: source },
      { worker_profile: 'builtin', target_agent: 'REMOTE DOC' },
    );
    expect(a2aNamed).toMatchObject({
      ok: true,
      selection: { backend: 'a2a', target_agent: 'remote-doc', reason: 'user_named' },
    });
    expect(
      await resolveDelegateRuntimeSelection(
        { runtimeProfiles: source },
        { worker_profile: 'builtin', target_agent: 'ghost' },
      ),
    ).toMatchObject({ ok: false, error_code: 'ERR_AGENT_NOT_FOUND' });

    const offlineOnly = profileSource([
      card({ id: 'offline-coder', runtime_kind: 'acp', online: false }),
    ]);
    expect(
      await resolveDelegateRuntimeSelection(
        { runtimeProfiles: offlineOnly },
        { worker_profile: 'acp' },
      ),
    ).toMatchObject({ ok: false, error_code: 'ERR_RUNNER_UNAVAILABLE' });
    expect(
      await resolveDelegateRuntimeSelection(
        { runtimeProfiles: offlineOnly },
        { worker_profile: 'a2a' },
      ),
    ).toMatchObject({ ok: false, error_code: 'ERR_AGENT_NOT_FOUND' });
  });

  it('persists runner_device_id and rejects ambiguous duplicate profiles across devices', async () => {
    const profiles = [
      card({
        id: 'dup-coder',
        display_name: 'Shared Coder',
        runtime_kind: 'acp',
        runner_device_id: 'dev_b',
        runner_device_name: 'Runner B',
      }),
      card({
        id: 'dup-coder',
        display_name: 'Shared Coder',
        runtime_kind: 'acp',
        runner_device_id: 'dev_a',
        runner_device_name: 'Runner A',
      }),
    ];
    const source = profileSource(profiles);
    const auto = await resolveDelegateRuntimeSelection(
      { runtimeProfiles: source },
      { worker_profile: 'acp' },
    );
    expect(auto).toEqual({
      ok: true,
      selection: {
        backend: 'acp',
        target_agent: 'dup-coder',
        profile_id: 'dup-coder',
        display_name: 'Shared Coder',
        runner_device_id: 'dev_a',
        runner_device_name: 'Runner A',
        reason: 'auto_profile',
      },
    });
    const ambiguous = await resolveDelegateRuntimeSelection(
      { runtimeProfiles: source },
      { worker_profile: 'builtin', target_agent: 'Shared Coder' },
    );
    expect(ambiguous).toMatchObject({ ok: false, error_code: 'ERR_AGENT_NOT_FOUND' });
  });

  it('exposes delegate_worker tool wired with runtime profile provider', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    cleanups.push(() => db.close());
    const tools = createInteractionAgentTools({
      db,
      threadId: 'thread_main',
      traceId: 'tr_tools',
      runStore: new RunStore(db),
      runtimeProfiles: async () => [card({ id: 'a-coder', runtime_kind: 'acp' })],
    } as unknown as Parameters<typeof createInteractionAgentTools>[0]);
    expect(Object.keys(tools)).toContain('delegate_worker');
    expect(tools.delegate_worker).toBeTruthy();
  });

  it('persists runner_device_id/runner_profile_id into task_meta and rejects ambiguous duplicates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-p5-delegate-device-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const singleDevice = [
      card({
        id: 'dup-coder',
        display_name: 'Shared Coder',
        runtime_kind: 'acp',
        runner_device_id: 'dev_a',
        runner_device_name: 'Runner A',
      }),
    ];
    const makeTools = (profiles: readonly AgentProfileCard[]) =>
      createInteractionAgentTools({
        db,
        threadId: 'thread_main',
        traceId: 'tr_delegate_device',
        runStore: new RunStore(db),
        dataDir: dir,
        flushEvents: () => undefined,
        runtimeProfiles: async () => profiles,
      } as unknown as Parameters<typeof createInteractionAgentTools>[0]);
    const delegateOf = (tools: ReturnType<typeof createInteractionAgentTools>) =>
      tools.delegate_worker as unknown as {
        execute: (
          input: Record<string, unknown>,
          options: Record<string, unknown>,
        ) => Promise<{ ok: boolean; run_id?: string; error_code?: string }>;
      };

    const ok = await delegateOf(makeTools(singleDevice)).execute(
      { goal: '写一份文档', worker_profile: 'acp', target_agent: 'Shared Coder' },
      { toolCallId: 'tc_delegate_device_ok', messages: [] },
    );
    expect(ok.ok).toBe(true);
    expect(ok.run_id).toBeTruthy();
    const metaRow = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(ok.run_id!) as { value_json: string };
    const meta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
    expect(meta).toMatchObject({
      runtime_backend: 'acp',
      target_agent: 'dup-coder',
      runner_device_id: 'dev_a',
      runner_profile_id: 'dup-coder',
      runner_selection: {
        backend: 'acp',
        target_agent: 'dup-coder',
        profile_id: 'dup-coder',
        runner_device_id: 'dev_a',
        runner_device_name: 'Runner A',
        reason: 'user_named',
      },
    });

    const ambiguousProfiles = [
      ...singleDevice,
      card({
        id: 'dup-coder',
        display_name: 'Shared Coder',
        runtime_kind: 'acp',
        runner_device_id: 'dev_b',
        runner_device_name: 'Runner B',
      }),
    ];
    const runsBefore = (db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number })
      .cnt;
    const ambiguous = await delegateOf(makeTools(ambiguousProfiles)).execute(
      { goal: '写一份文档', worker_profile: 'acp', target_agent: 'Shared Coder' },
      { toolCallId: 'tc_delegate_device_ambig', messages: [] },
    );
    expect(ambiguous).toMatchObject({ ok: false, error_code: 'ERR_AGENT_NOT_FOUND' });
    expect((db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt).toBe(
      runsBefore,
    );
  });
});

describe('ADR-0071 RunWorker runtime-only dispatch', () => {
  it('fails historical external adapters with a read-only reason and never falls back to builtin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-p5-runworker-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const store = new RunStore(db);
    const worker = new RunWorker(db, store, {} as ModelGateway, undefined, { dataDir: dir });
    for (const [id, adapter] of [
      ['run_legacy_codex', 'codex'],
      ['run_missing_acp', 'acp'],
    ] as const) {
      db.prepare(
        `INSERT INTO runs (
           id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
           created_at, updated_at
         ) VALUES (?, 'thread_main', ?, ?, 'Runtime check', 'react', 'queued', ?, ?, ?)`,
      ).run(id, `idem_${id}`, `tr_${id}`, adapter, NOW, NOW);
    }
    await worker.drainQueuedRuns(5);
    const failedReason = (id: string): string | null => {
      const row = db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'run.status.failed' AND target_ref = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(id) as { metadata_json: string } | undefined;
      if (!row) return null;
      return String((JSON.parse(row.metadata_json) as Record<string, unknown>)['reason'] ?? '');
    };
    expect(store.getRunById('run_legacy_codex')?.status).toBe('failed');
    expect(failedReason('run_legacy_codex')).toBe('historical_adapter_read_only:codex');
    expect(store.getRunById('run_missing_acp')?.status).toBe('failed');
    expect(failedReason('run_missing_acp')).toBe('Missing runtime acp');
  });

  it('persists external runtime step progress through RunWorker buildContext', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-p5-runworker-steps-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const store = new RunStore(db);
    const runtimeRegistry = new WorkerRuntimeRegistry();
    runtimeRegistry.register({
      kind: 'acp',
      label: 'Stub ACP',
      runtimeKind: 'acp',
      isAvailable: () => true,
      describeCapabilities: () => [],
      execute: async (_spec, ctx) => {
        ctx.onStepProgress?.({
          name: '外部代理完成一步',
          capability: 'external.acp',
          ok: true,
        });
        return {
          status: 'completed',
          summary: '外部代理已完成。',
          artifacts: [],
          acceptancePassed: true,
        };
      },
    });
    db.prepare(
      `INSERT INTO runs (
         id, thread_id, idempotency_key, trace_id, title, mode, status, worker_adapter,
         created_at, updated_at
       ) VALUES ('run_external_steps', 'thread_main', 'idem_external_steps', 'tr_external_steps',
         '外部步骤测试', 'react', 'queued', 'acp', ?, ?)`,
    ).run(NOW, NOW);
    const worker = new RunWorker(db, store, {} as ModelGateway, undefined, {
      dataDir: dir,
      workerRuntimeRegistry: runtimeRegistry,
      onPresentation: async (request) => ({
        deliverToChat: true,
        action: request.runtimeAction,
        safeSummaryKey: request.runtimeSafeSummaryKey,
        presentationText: '已完成。',
        includeDeliverables: request.includeDeliverables,
      }),
    });
    await worker.drainQueuedRuns(5);
    const stepRow = db
      .prepare(
        "SELECT name, capability, status FROM run_steps WHERE run_id = 'run_external_steps' AND capability = 'external.acp' ORDER BY step_index ASC LIMIT 1",
      )
      .get() as { name: string; capability: string; status: string } | undefined;
    expect(stepRow).toMatchObject({
      name: '外部代理完成一步',
      capability: 'external.acp',
      status: 'succeeded',
    });
  });
});

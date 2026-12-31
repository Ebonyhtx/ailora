import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  RunStore,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
} from '../orchestrator/index.js';
import { WatchObserver, projectRunFootprint } from '../watch/index.js';

describe('apps/server READ-ONLY WATCH Observer (4 concerns + zero side mutations)', () => {
  it('records read-only liveness/cost findings with zero router signals while watchdog enforces loop/reopen', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const observer = new WatchObserver(db, {
        stallThresholdMs: 60_000,
        maxReopens: 3,
      });

      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-test-1',
          trace_id: 'tr-watch-1',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Stalled Looping Expensive Run',
          intent: 'Analyze workspace',
          acceptance_criteria: ['Produce summary_md'],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 6,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-12T10:00:00.000Z',
      ).run;

      store.transitionRun(run.id, 'running', {
        nowIso: '2026-12-12T10:00:01.000Z',
      });

      // Seed 3 identical steps, 85% cost, and 3 reopen checkpoints
      withImmediateTx(db, () => {
        for (let i = 1; i <= 3; i += 1) {
          db.prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, idempotency_key,
               status, error_code, started_at, finished_at
             ) VALUES (?, ?, ?, 'fetch_url', 'http.get', ?, 'failed', 'ERR_HTTP_TIMEOUT', ?, ?)`,
          ).run(
            `step_${i}`,
            run.id,
            i,
            `k_${i}`,
            '2026-12-12T10:00:10.000Z',
            '2026-12-12T10:00:15.000Z',
          );
        }

        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES ('mu_w1', ?, 'orchestrator', 'worker', 'openai', 'gpt-4o',
                     1000, 500, 0, 0, 0, 'miss', 120, 0.85, '2026-12-12T10:00:20.000Z')`,
        ).run(run.id);

        for (let r = 1; r <= 3; r += 1) {
          db.prepare(
            `INSERT INTO run_checkpoints (
               checkpoint_id, run_id, step_index, state_json, next_step, durability, created_at
             ) VALUES (?, ?, ?, '{}', 'reopen', 'async', '2026-12-12T10:00:25.000Z')`,
          ).run(`cp_reopen_${r}`, run.id, r);
        }
      });

      const msgCountBefore = (
        db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }
      ).cnt;
      const runBefore = store.requireRun(run.id);

      // WATCH records only read-only liveness/cost observations; loop/reopen belong to Watchdog.
      const firstFindings = observer.inspectAll(Date.parse('2026-12-12T10:02:30.000Z'));
      const concerns = new Set(firstFindings.map((f) => f.concern));
      expect(concerns.has('liveness')).toBe(true);
      expect(concerns.has('cost')).toBe(true);
      expect(concerns.has('progress')).toBe(false);
      expect(concerns.has('acceptance')).toBe(false);

      // Second pass at same moment deduplicates cleanly
      const secondFindings = observer.inspectAll(Date.parse('2026-12-12T10:02:30.000Z'));
      expect(secondFindings).toHaveLength(0);

      // Watchdog detects loop and reopen limit, then enforcement escalates the run.
      const loopFindings = inspectActiveRunsReadOnly(db, Date.parse('2026-12-12T10:02:30.000Z'));
      const loopReasons = loopFindings.filter((f) => f.runId === run.id).map((f) => f.reason);
      expect(loopReasons).toContain('loop_detected');
      expect(loopReasons).toContain('reopen_limit_exceeded');

      // Increase cost past 100% -> emits critical cost finding
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES ('mu_w2', ?, 'orchestrator', 'worker', 'openai', 'gpt-4o',
                     1000, 500, 0, 0, 0, 'miss', 80, 0.20, '2026-12-12T10:02:31.000Z')`,
        ).run(run.id);
      });
      const overBudgetFindings = observer.inspectAll(Date.parse('2026-12-12T10:02:32.000Z'));
      expect(
        overBudgetFindings.some((f) => f.concern === 'cost' && f.severity === 'critical'),
      ).toBe(true);

      // Strictly read-only over runs & messages
      const msgCountAfter = (
        db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }
      ).cnt;
      const runAfter = store.requireRun(run.id);
      expect(msgCountAfter).toBe(msgCountBefore);
      expect(runAfter.status).toBe(runBefore.status);
      expect(runAfter.updated_at).toBe(runBefore.updated_at);

      // Dead watch.* router signals are no longer written; enforcement lives in the Watchdog.
      const routerSignals = db
        .prepare('SELECT COUNT(*) AS cnt FROM router_signals WHERE run_id = ?')
        .get(run.id) as { cnt: number };
      expect(routerSignals.cnt).toBe(0);
      expect(enforceWatchdogFindings(store, loopFindings)).toBe(1);
      expect(store.requireRun(run.id).status).toBe('escalated');
    } finally {
      db.close();
    }
  });

  it('filters verifier child runs from the footprint projection', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const parentRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-parent',
        trace_id: 'tr_fp',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '父任务',
        intent: '写文档',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'worker',
      }).run;
      const workerChild = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-worker',
        trace_id: 'tr_fp',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '可见子任务',
        intent: '写文档',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'worker',
      }).run;
      const verifierChild = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-verifier',
        trace_id: 'tr_fp',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '内部核验子任务',
        intent: '核验',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        agent_role: 'verifier',
      }).run;
      // Legacy parent-linked rows are preserved read-only; inject the links directly.
      db.prepare('UPDATE runs SET parent_run_id = ? WHERE id IN (?, ?)').run(
        parentRun.id,
        workerChild.id,
        verifierChild.id,
      );
      const projection = projectRunFootprint(db, parentRun.id);
      expect(projection).toBeTruthy();
      expect(projection?.child_runs.map((child) => child.run_id)).toEqual([workerChild.id]);
      expect(projection?.child_runs.some((child) => child.run_id === verifierChild.id)).toBe(false);
      expect(projection?.workers.some((worker) => worker.id === verifierChild.id)).toBe(false);
    } finally {
      db.close();
    }
  });

  it('projects persisted plan steps and step evidence cleanly in read-only footprint projection', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'watch-footprint-legacy-plan',
        trace_id: 'tr_fp_plan_projection',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '计划投影',
        intent: '投影计划',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      const nowIso = '2026-12-17T01:00:00.000Z';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO run_plan_steps (
             id, run_id, seq, title, summary, status, acceptance_criterion, updated_at
           ) VALUES ('plan_proj_1', ?, 1, '计划标题。', '计划说明。', 'done', '验收条件。', ?)`,
        ).run(run.id, nowIso);
        db.prepare(
          `INSERT INTO run_steps (
             id, run_id, step_index, name, capability, status, idempotency_key,
             started_at, finished_at, detail_md, plan_step_id
           ) VALUES ('step_proj_1', ?, 0, '读取文件。', 'worker.read', 'succeeded', 'idem_plan_proj_1', ?, ?, '步骤详情。', 'plan_proj_1')`,
        ).run(run.id, nowIso, nowIso);
      });

      const projection = projectRunFootprint(db, run.id);
      expect(projection?.has_plan).toBe(true);
      expect(projection?.steps[0]?.title).toBe('计划标题。');
      expect(projection?.steps[0]?.summary).toBe('计划说明。');
      expect(projection?.steps[0]?.acceptance_criterion).toBe('验收条件。');
      expect(projection?.steps[0]?.evidence[0]?.name).toBe('读取文件。');
      expect(projection?.steps[0]?.evidence[0]?.detail_md).toBe('步骤详情。');
      expect(projection?.legacy_steps[0]?.name).toBe('读取文件。');
      expect(projection?.legacy_steps[0]?.detail_md).toBe('步骤详情。');
    } finally {
      db.close();
    }
  });
});

describe('Watchdog loop detection precision', () => {
  it('does not flag legitimate consecutive successful MCP/browser/edit steps as a loop', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-test-success-repeat',
          trace_id: 'tr-watch-success-repeat',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Repeated successful tool calls',
          intent: 'Run a multi-step interactive session',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 20,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-18T10:00:00.000Z',
      ).run;
      store.transitionRun(run.id, 'running', { nowIso: '2026-12-18T10:00:01.000Z' });
      withImmediateTx(db, () => {
        for (let i = 1; i <= 4; i += 1) {
          db.prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, idempotency_key,
               status, started_at, finished_at
             ) VALUES (?, ?, ?, 'browser click', 'browser', ?, 'succeeded', ?, ?)`,
          ).run(
            `step_ok_${i}`,
            run.id,
            i,
            `k_ok_${i}`,
            '2026-12-18T10:00:10.000Z',
            '2026-12-18T10:00:11.000Z',
          );
        }
      });
      const findings = inspectActiveRunsReadOnly(db, Date.parse('2026-12-18T10:00:30.000Z'));
      expect(findings.filter((f) => f.runId === run.id && f.reason === 'loop_detected')).toEqual(
        [],
      );
      expect(store.requireRun(run.id).status).toBe('running');
    } finally {
      db.close();
    }
  });

  it('does not flag failed edit retries with different mismatch details as a loop', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-test-edit-retry-details',
          trace_id: 'tr-watch-edit-retry-details',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Correcting patch mismatches',
          intent: 'Edit an app with corrected hunks',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 20,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-18T10:00:00.000Z',
      ).run;
      store.transitionRun(run.id, 'running', { nowIso: '2026-12-18T10:00:01.000Z' });
      const details = [
        'hunk 14 did not match exact text',
        'hunk 14 did not match exact text',
        'hunk 14 did not match any block',
      ];
      withImmediateTx(db, () => {
        for (let i = 0; i < details.length; i += 1) {
          db.prepare(
            `INSERT INTO run_steps (
               id, run_id, step_index, name, capability, idempotency_key,
               status, error_code, detail_md, started_at, finished_at
             ) VALUES (?, ?, ?, '编辑 apps/app/index.html', 'edit', ?, 'failed', 'EDGE_PATCH_MISMATCH', ?, ?, ?)`,
          ).run(
            `step_edit_${i}`,
            run.id,
            i + 1,
            `k_edit_${i}`,
            details[i]!,
            '2026-12-18T10:00:10.000Z',
            '2026-12-18T10:00:11.000Z',
          );
        }
      });
      const findings = inspectActiveRunsReadOnly(db, Date.parse('2026-12-18T10:00:30.000Z'));
      expect(findings.filter((f) => f.runId === run.id && f.reason === 'loop_detected')).toEqual(
        [],
      );
      expect(store.requireRun(run.id).status).toBe('running');
    } finally {
      db.close();
    }
  });
});

describe('WatchObserver honest liveness & auto-resolution (ADR-0116)', () => {
  it('suppresses false liveness findings during active streaming and auto-resolves recovered or settled runs', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      let liveMs: number | null = Date.parse('2026-12-30T10:04:50.000Z');
      const observer = new WatchObserver(db, {
        stallThresholdMs: 120_000,
        getLastLiveActivityMs: (runId) => (runId === run.id ? liveMs : null),
      });

      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-liveness-live-1',
          trace_id: 'tr-watch-live-1',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Long Streaming Single-Step Run',
          intent: 'Build interactive app',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 6,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-30T10:00:00.000Z',
      ).run;

      store.transitionRun(run.id, 'running', { nowIso: '2026-12-30T10:00:01.000Z' });

      // 5 minutes after last DB update, but live stream was active 10s ago -> zero liveness finding.
      const whileStreaming = observer.inspectAll(Date.parse('2026-12-30T10:05:00.000Z'));
      expect(whileStreaming.filter((f) => f.concern === 'liveness')).toHaveLength(0);
      expect(observer.listFindingsForRun(run.id)).toHaveLength(0);

      // Stream goes silent past stallThresholdMs -> genuine open liveness finding emitted.
      const whileStalled = observer.inspectAll(Date.parse('2026-12-30T10:08:00.000Z'));
      expect(whileStalled.filter((f) => f.concern === 'liveness')).toHaveLength(1);
      expect(observer.listFindingsForRun(run.id)[0]?.status).toBe('open');

      // Live streaming resumes -> next inspectAll auto-resolves the open liveness finding.
      liveMs = Date.parse('2026-12-30T10:08:25.000Z');
      const afterRecovery = observer.inspectAll(Date.parse('2026-12-30T10:08:30.000Z'));
      expect(afterRecovery.filter((f) => f.concern === 'liveness')).toHaveLength(0);
      const recoveredFindings = observer.listFindingsForRun(run.id);
      expect(recoveredFindings).toHaveLength(1);
      expect(recoveredFindings[0]?.status).toBe('resolved');
      expect(recoveredFindings[0]?.resolved_at).toBe('2026-12-30T10:08:30.000Z');

      // Another stall occurs, then the run completes -> inspectAll auto-resolves non-running runs.
      const stalledAgain = observer.inspectAll(Date.parse('2026-12-30T10:12:00.000Z'));
      expect(stalledAgain.filter((f) => f.concern === 'liveness')).toHaveLength(1);
      expect(observer.listFindingsForRun(run.id).filter((f) => f.status === 'open')).toHaveLength(
        1,
      );

      store.transitionRun(run.id, 'completed', { nowIso: '2026-12-30T10:12:10.000Z' });
      observer.inspectAll(Date.parse('2026-12-30T10:12:15.000Z'));
      const afterCompletion = observer.listFindingsForRun(run.id);
      expect(afterCompletion.every((f) => f.status === 'resolved')).toBe(true);
      expect(afterCompletion.every((f) => typeof f.resolved_at === 'string')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('resolveLivenessForRun resolves only open liveness findings and leaves other concerns intact', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const observer = new WatchObserver(db, { stallThresholdMs: 60_000 });
      const run = store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: 'watch-liveness-direct-resolve',
          trace_id: 'tr-watch-resolve',
          thread_id: 'thread_main',
          session_key: 'ailora:web:thread_main',
          title: 'Direct Liveness Resolve',
          intent: 'Test direct resolve',
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 3,
            max_cost_usd: 1.0,
            timeout_ms: 600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        '2026-12-30T11:00:00.000Z',
      ).run;
      store.transitionRun(run.id, 'running', { nowIso: '2026-12-30T11:00:01.000Z' });
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO model_usage (
             id, run_id, plane, layer, provider, model,
             input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
             thinking_tokens, cache_status, latency_ms, cost_usd, created_at
           ) VALUES ('mu_resolve_1', ?, 'orchestrator', 'worker', 'openai', 'gpt-4o',
                     1000, 500, 0, 0, 0, 'miss', 100, 0.85, '2026-12-30T11:00:10.000Z')`,
        ).run(run.id);
      });

      observer.inspectAll(Date.parse('2026-12-30T11:03:00.000Z'));
      const changed = observer.resolveLivenessForRun(run.id, '2026-12-30T11:03:30.000Z');
      expect(changed).toBe(1);
      expect(observer.resolveLivenessForRun(run.id, '2026-12-30T11:03:35.000Z')).toBe(0);

      const findings = observer.listFindingsForRun(run.id);
      const liveness = findings.find((f) => f.concern === 'liveness');
      const cost = findings.find((f) => f.concern === 'cost');
      expect(liveness?.status).toBe('resolved');
      expect(liveness?.resolved_at).toBe('2026-12-30T11:03:30.000Z');
      expect(cost?.status).toBe('open');
    } finally {
      db.close();
    }
  });
});

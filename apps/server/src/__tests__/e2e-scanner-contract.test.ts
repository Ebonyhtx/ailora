import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { RunStore } from '../orchestrator/index.js';
// @ts-expect-error root script helper is plain ESM without TypeScript declarations
import { buildCacheAudit } from '../../../../scripts/e2e-cache-audit.mjs';

interface E2eAgentHardeningHelpers {
  runWithScenarioTimeout: <T>(
    label: string,
    maxScenarioMs: number,
    fn: (signal: AbortSignal) => Promise<T> | T,
  ) => Promise<T>;
  auditSurfaceOnlyCompletedRuns: (rows: readonly Record<string, unknown>[]) => {
    badRuns: readonly Record<string, unknown>[];
    htmlFastTrackRuns: readonly Record<string, unknown>[];
    docSurfaceOnlyRuns: readonly Record<string, unknown>[];
  };
  assertNaturalHtmlFastTrackRun: (input: {
    run: Record<string, unknown>;
    verifierRuns?: readonly unknown[];
    humanCheckpoints?: readonly unknown[];
  }) => Record<string, unknown>;
  queryNaturalHtmlFastTrackGates: (
    queryFn: (sql: string, params?: readonly unknown[]) => readonly Record<string, unknown>[],
    runId: string,
  ) => {
    verifierRuns: readonly Record<string, unknown>[];
    humanCheckpoints: readonly Record<string, unknown>[];
  };
  auditFailClosedRoutingShare: (rows: readonly Record<string, unknown>[]) => {
    total: number;
    fcCount: number;
    fcShare: number;
    fcRuns: readonly Record<string, unknown>[];
  };
  auditOpenLivenessFindings: (
    rows: readonly Record<string, unknown>[],
  ) => readonly Record<string, unknown>[];
  validateRunActivityWsFrame: (frame: unknown) => { ok: boolean; reason?: string };
  auditReasoningReplayHttp400s: (
    events: readonly Record<string, unknown>[],
  ) => readonly Record<string, unknown>[];
  auditCacheBreakObservability: (
    cacheReport: Record<string, unknown>,
    usageRows: readonly Record<string, unknown>[],
  ) => { ok: boolean; reason?: string };
}

async function loadE2eHelpers(): Promise<E2eAgentHardeningHelpers> {
  const url = new URL('../../../../scripts/e2e-agent.mjs', import.meta.url).href;
  return (await import(url)) as unknown as E2eAgentHardeningHelpers;
}

describe('real-model E2E retired-label scanner contract', () => {
  it('blocks standalone/compound labels and allows natural identity prose', () => {
    const script = fileURLToPath(new URL('../../../../scripts/e2e-agent.mjs', import.meta.url));
    const output = execFileSync(process.execPath, [script, '--scanner-self-test'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(output).toContain('retired-label scanner self-test: ok');
  });
});

describe('ADR-0116 E6 real-model E2E harness hardening contracts', () => {
  it('allows verified_pass for single-file HTML fast-track while requiring surface_only_unverified for pure docs', async () => {
    const { auditSurfaceOnlyCompletedRuns, assertNaturalHtmlFastTrackRun } = await loadE2eHelpers();
    const htmlFastTrackRow = {
      id: 'run_html_fast',
      status: 'completed',
      verification_route: 'surface_only',
      route_rule_id: 'R-SURFACE-01',
      acceptance_status: 'verified_pass',
      route_reason_codes_json: JSON.stringify(['verified_single_html_fast_track']),
    };
    const docRow = {
      id: 'run_md_doc',
      status: 'completed',
      verification_route: 'surface_only',
      route_rule_id: 'R-SURFACE-01',
      acceptance_status: 'surface_only_unverified',
      route_reason_codes_json: JSON.stringify(['single_surface_only_artifact']),
    };
    const okAudit = auditSurfaceOnlyCompletedRuns([htmlFastTrackRow, docRow]);
    expect(okAudit.badRuns).toHaveLength(0);
    expect(okAudit.htmlFastTrackRuns).toHaveLength(1);
    expect(okAudit.docSurfaceOnlyRuns).toHaveLength(1);

    // Pure document claiming verified_pass without browser smoke receipt must still fail.
    const badDocAudit = auditSurfaceOnlyCompletedRuns([
      { ...docRow, acceptance_status: 'verified_pass' },
    ]);
    expect(badDocAudit.badRuns).toHaveLength(1);
    expect(badDocAudit.badRuns[0]?.['expected_acceptance_status']).toBe('surface_only_unverified');

    // Single-file HTML fast-track with zero verifier runs and zero human checkpoints passes.
    expect(
      assertNaturalHtmlFastTrackRun({
        run: htmlFastTrackRow,
        verifierRuns: [],
        humanCheckpoints: [],
      }),
    ).toMatchObject({
      route_rule_id: 'R-SURFACE-01',
      acceptance_status: 'verified_pass',
      verifier_runs: 0,
      human_checkpoints: 0,
    });

    // Any verifier dispatch or human checkpoint on natural single-file HTML must fail.
    expect(() =>
      assertNaturalHtmlFastTrackRun({
        run: htmlFastTrackRow,
        verifierRuns: [{ verification_id: 'vd_1', verdict: 'pass' }],
        humanCheckpoints: [],
      }),
    ).toThrow(/verifier run/i);
    expect(() =>
      assertNaturalHtmlFastTrackRun({
        run: htmlFastTrackRow,
        verifierRuns: [],
        humanCheckpoints: [{ id: 'cp_1', checkpoint_key: 'delivery', status: 'pending' }],
      }),
    ).toThrow(/human checkpoint/i);
  });

  it('queries real SQLite verification_decisions and human_checkpoints schemas in queryNaturalHtmlFastTrackGates', async () => {
    const { queryNaturalHtmlFastTrackGates, assertNaturalHtmlFastTrackRun } =
      await loadE2eHelpers();
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = '2026-12-30T04:00:00.000Z';
      const store = new RunStore(db);
      const queryFn = (sql: string, params: readonly unknown[] = []) =>
        db.prepare(sql).all(...(params as string[])) as Record<string, unknown>[];

      const spawnFastTrackRun = (key: string) => {
        const spawned = store.spawnRun(
          {
            schema_version: '1.0',
            idempotency_key: key,
            trace_id: `tr_${key}`,
            thread_id: 'thread_main',
            session_key: 'ailora:web:thread_main',
            title: `Fast-track HTML ${key}`,
            intent: 'Build a single-file timer app',
            acceptance_criteria: [],
            mode: 'react',
            credential_scope: [],
            constraints: {
              max_rounds: 4,
              max_cost_usd: 1.0,
              timeout_ms: 60_000,
              durability: 'async',
            },
            input_refs: [],
          },
          nowIso,
        );
        db.prepare(
          `UPDATE runs
           SET status = 'completed',
               acceptance_status = 'verified_pass',
               verification_route = 'surface_only',
               route_rule_id = 'R-SURFACE-01',
               route_reason_codes_json = '["verified_single_html_fast_track"]',
               updated_at = ?
           WHERE id = ?`,
        ).run(nowIso, spawned.run.id);
        return queryFn(
          `SELECT id, status, acceptance_status, verification_route, route_rule_id, route_reason_codes_json
           FROM runs WHERE id = ?`,
          [spawned.run.id],
        )[0]!;
      };

      // 1) Clean fast-track run: zero rows in verification_decisions and human_checkpoints passes.
      const cleanRun = spawnFastTrackRun('sql-clean');
      const cleanRunId = String(cleanRun['id']);
      const cleanGates = queryNaturalHtmlFastTrackGates(queryFn, cleanRunId);
      expect(cleanGates.verifierRuns).toEqual([]);
      expect(cleanGates.humanCheckpoints).toEqual([]);
      expect(
        assertNaturalHtmlFastTrackRun({
          run: cleanRun,
          verifierRuns: cleanGates.verifierRuns,
          humanCheckpoints: cleanGates.humanCheckpoints,
        }),
      ).toMatchObject({
        verification_route: 'surface_only',
        route_rule_id: 'R-SURFACE-01',
        acceptance_status: 'verified_pass',
        verifier_runs: 0,
        human_checkpoints: 0,
      });

      // 2) Real verification_decisions row (using real column verification_id) causes failure.
      db.prepare(
        `INSERT INTO verification_decisions (
           verification_id, run_id, handoff_id, verdict, checked_at, created_at
         ) VALUES ('vd_real_1', ?, 'ho_real_1', 'pass', ?, ?)`,
      ).run(cleanRunId, nowIso, nowIso);
      const withVerifier = queryNaturalHtmlFastTrackGates(queryFn, cleanRunId);
      expect(withVerifier.verifierRuns).toEqual([
        { verification_id: 'vd_real_1', verdict: 'pass' },
      ]);
      expect(() =>
        assertNaturalHtmlFastTrackRun({
          run: cleanRun,
          verifierRuns: withVerifier.verifierRuns,
          humanCheckpoints: withVerifier.humanCheckpoints,
        }),
      ).toThrow(/verifier run/i);

      // 3) Real human_checkpoints row (real table + checkpoint_key column) causes failure.
      const cpRun = spawnFastTrackRun('sql-checkpoint');
      const cpRunId = String(cpRun['id']);
      db.prepare(
        `INSERT INTO human_checkpoints (
           id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt, status, created_at, updated_at
         ) VALUES ('hc_real_1', ?, 'thread_main', 'msg_hc_real_1', 'delivery_review', 'delivery', 'Confirm delivery', 'Approve?', 'pending', ?, ?)`,
      ).run(cpRunId, nowIso, nowIso);
      const withCheckpoint = queryNaturalHtmlFastTrackGates(queryFn, cpRunId);
      expect(withCheckpoint.verifierRuns).toEqual([]);
      expect(withCheckpoint.humanCheckpoints).toEqual([
        { id: 'hc_real_1', checkpoint_key: 'delivery_review', status: 'pending' },
      ]);
      expect(() =>
        assertNaturalHtmlFastTrackRun({
          run: cpRun,
          verifierRuns: withCheckpoint.verifierRuns,
          humanCheckpoints: withCheckpoint.humanCheckpoints,
        }),
      ).toThrow(/human checkpoint/i);
    } finally {
      db.close();
    }
  });

  it('enforces opts.maxScenarioMs deterministically via AbortController + Promise.race', async () => {
    const { runWithScenarioTimeout } = await loadE2eHelpers();
    let aborted = false;
    await expect(
      runWithScenarioTimeout('A04 (hung scenario)', 35, (signal) => {
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise(() => {
          // intentionally never resolves
        });
      }),
    ).rejects.toThrow(/exceeded maxScenarioMs \(35ms\)/);
    expect(aborted).toBe(true);

    const fastValue = await runWithScenarioTimeout('A01 (fast)', 500, async () => 'ok');
    expect(fastValue).toBe('ok');
  });

  it('audits fc_share === 0, zero open liveness rows on non-running runs, run.activity WS strictness, HTTP 400 telemetry, and cache_break_reason observability', async () => {
    const {
      auditFailClosedRoutingShare,
      auditOpenLivenessFindings,
      validateRunActivityWsFrame,
      auditReasoningReplayHttp400s,
      auditCacheBreakObservability,
    } = await loadE2eHelpers();

    // fc_share === 0 check
    expect(
      auditFailClosedRoutingShare([
        { id: 'r1', route_rule_id: 'R-SURFACE-01' },
        { id: 'r2', route_rule_id: 'R-EVAL-01' },
      ]),
    ).toMatchObject({ total: 2, fcCount: 0, fcShare: 0 });
    expect(
      auditFailClosedRoutingShare([
        { id: 'r1', route_rule_id: 'R-SURFACE-01' },
        { id: 'r2', route_rule_id: 'R-EVAL-FC-01' },
      ]),
    ).toMatchObject({ total: 2, fcCount: 1, fcShare: 0.5 });

    // Open liveness findings on completed runs must be flagged while active running stays ignored
    const openLiveness = auditOpenLivenessFindings([
      { id: 'wf1', run_id: 'r_done', concern: 'liveness', status: 'open', run_status: 'completed' },
      {
        id: 'wf2',
        run_id: 'r_done2',
        concern: 'liveness',
        status: 'resolved',
        run_status: 'completed',
      },
      { id: 'wf3', run_id: 'r_live', concern: 'liveness', status: 'open', run_status: 'running' },
    ]);
    expect(openLiveness).toHaveLength(1);
    expect(openLiveness[0]?.['id']).toBe('wf1');

    // run.activity WS schema validity & zero subagent prose leak
    const validFrame = {
      kind: 'run.activity',
      activity: {
        run_id: 'run_1',
        thread_id: 'thread_main',
        phase: 'writing_tool',
        step_index: 1,
        tool_name: 'write',
        streamed_bytes: 2048,
        elapsed_ms: 4200,
        updated_at: '2026-12-30T04:15:00.000Z',
      },
    };
    expect(validateRunActivityWsFrame(validFrame)).toEqual({ ok: true });
    expect(
      validateRunActivityWsFrame({
        ...validFrame,
        activity: { ...validFrame.activity, thinking: 'leaked subagent thought' },
      }).ok,
    ).toBe(false);
    expect(
      validateRunActivityWsFrame({
        ...validFrame,
        activity: { ...validFrame.activity, text: 'leaked prose' },
      }).ok,
    ).toBe(false);
    expect(
      validateRunActivityWsFrame({
        ...validFrame,
        activity: { ...validFrame.activity, phase: 'invalid_phase' },
      }).ok,
    ).toBe(false);

    // Multi-step reasoning replay zero HTTP 400 telemetry check (supports both model_id and model)
    const http400s = auditReasoningReplayHttp400s([
      { seq: 1, entity_id: 'req_1', payload_json: JSON.stringify({ http_status: 200, ok: true }) },
      {
        seq: 2,
        entity_id: 'req_2',
        payload_json: JSON.stringify({
          http_status: 400,
          ok: false,
          provider: 'openai_compatible',
          model_id: 'deepseek-v4.1-flash-1214',
          usage_scope: 'worker',
          run_id: 'run_1',
        }),
      },
      {
        seq: 3,
        entity_id: 'req_3',
        payload_json: JSON.stringify({
          http_status: 400,
          ok: false,
          provider: 'openai_compatible',
          model: 'deepseek-reasoner',
          usage_scope: 'worker',
          run_id: 'run_2',
        }),
      },
    ]);
    expect(http400s).toHaveLength(2);
    expect(http400s[0]).toMatchObject({
      entity_id: 'req_2',
      model: 'deepseek-v4.1-flash-1214',
      http_status: 400,
    });
    expect(http400s[1]).toMatchObject({
      entity_id: 'req_3',
      model: 'deepseek-reasoner',
      http_status: 400,
    });

    // cache_break_reason observability check
    const goodUsage = [
      {
        run_id: null,
        plane: 'interaction',
        layer: 'main',
        usage_scope: 'main_turn',
        provider: 'openai_compatible',
        model: 'deepseek-reasoner',
        input_tokens: 15_000,
        output_tokens: 600,
        cache_read_tokens: 0,
        cache_status: 'miss',
        cache_break_reason: 'cold_start',
        cost_usd: 0.01,
      },
      {
        run_id: null,
        plane: 'interaction',
        layer: 'main',
        usage_scope: 'main_turn',
        provider: 'openai_compatible',
        model: 'deepseek-reasoner',
        input_tokens: 18_000,
        output_tokens: 500,
        cache_read_tokens: 17_000,
        cache_status: 'hit',
        cache_break_reason: null,
        cost_usd: 0.005,
      },
    ];
    expect(auditCacheBreakObservability(buildCacheAudit(goodUsage), goodUsage).ok).toBe(true);

    const blindUsage = [
      {
        ...goodUsage[0],
        cache_status: 'miss',
        cache_break_reason: null,
      },
    ];
    expect(auditCacheBreakObservability(buildCacheAudit(blindUsage), blindUsage).ok).toBe(false);
  });
});

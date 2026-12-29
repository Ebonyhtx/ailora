// @ts-expect-error root script helper is plain ESM without TypeScript declarations
import { buildCacheAudit, normalizeUsageScope } from '../../../../scripts/e2e-cache-audit.mjs';
import { describe, expect, it } from 'vitest';

function usage(overrides: Record<string, unknown>) {
  return {
    run_id: null,
    plane: 'interaction',
    layer: 'main',
    usage_scope: 'main_turn',
    provider: 'openai',
    model: 'gpt-5',
    input_tokens: 20_000,
    output_tokens: 1_000,
    cache_read_tokens: 0,
    cost_usd: 0.01,
    ...overrides,
  };
}

describe('ADR-0075 Phase 2 E2E cache observability helper', () => {
  it('separates usage scopes/contexts and excludes each context cold first call', () => {
    const rows = [
      // main conversation context (run_id null): cold first call excluded.
      usage({ input_tokens: 20_000, cache_read_tokens: 0 }),
      usage({ input_tokens: 30_000, cache_read_tokens: 29_000 }),
      usage({ input_tokens: 40_000, cache_read_tokens: 38_000 }),
      // worker run context.
      usage({
        run_id: 'run_worker_1',
        plane: 'capabilities',
        layer: 'worker',
        usage_scope: 'worker',
        input_tokens: 10_000,
        cache_read_tokens: 0,
      }),
      usage({
        run_id: 'run_worker_1',
        plane: 'capabilities',
        layer: 'worker',
        usage_scope: 'worker',
        input_tokens: 100_000,
        cache_read_tokens: 96_000,
      }),
      // verifier sibling context with only one cold call.
      usage({
        run_id: 'run_verifier_1',
        plane: 'capabilities',
        layer: 'verifier',
        usage_scope: 'verifier',
        input_tokens: 50_000,
        cache_read_tokens: 0,
      }),
      // sidecar title call (<1024 tokens) must not pollute main_turn.
      usage({
        plane: 'interaction',
        layer: 'main',
        usage_scope: 'sidecar',
        input_tokens: 300,
        cache_read_tokens: 0,
      }),
    ];
    const audit = buildCacheAudit(rows, { diagnosticFloor: 0.97, shortChatFloor: 0.9 });
    expect(audit.cacheAudit).toHaveLength(4);
    const main = audit.cacheAudit.find(
      (entry: Record<string, unknown>) =>
        entry.run_id === '__interaction__' && entry.scope === 'main_turn',
    );
    expect(main).toMatchObject({
      cold_calls: 1,
      warm_calls: 2,
      warm_input_tokens: 70_000,
      warm_cache_read_tokens: 67_000,
      warm_cache_hit_rate: Number((67_000 / 70_000).toFixed(4)),
      short_chat_group: true,
      diagnostic_warning: null,
      gate_status: 'diagnostic_only',
    });
    const worker = audit.cacheAudit.find(
      (entry: Record<string, unknown>) => entry.scope === 'worker',
    );
    expect(worker).toMatchObject({
      run_id: 'run_worker_1',
      cold_calls: 1,
      warm_calls: 1,
      warm_input_tokens: 100_000,
      warm_cache_read_tokens: 96_000,
      warm_cache_hit_rate: 0.96,
      long_run: true,
      diagnostic_warning: expect.stringContaining('diagnostic floor'),
    });
    const verifier = audit.cacheAudit.find(
      (entry: Record<string, unknown>) => entry.scope === 'verifier',
    );
    expect(verifier).toMatchObject({
      cold_calls: 1,
      warm_calls: 0,
      warm_cache_hit_rate: null,
    });
    const sidecar = audit.cacheAudit.find(
      (entry: Record<string, unknown>) => entry.scope === 'sidecar',
    );
    expect(sidecar).toMatchObject({ provider_calls: 1, warm_calls: 0 });
    expect(audit.warnings).toHaveLength(1);
    expect(audit.scopeAudit.map((entry: Record<string, unknown>) => entry.scope)).toEqual([
      'main_turn',
      'sidecar',
      'verifier',
      'worker',
    ]);
    const mainScope = audit.scopeAudit.find(
      (entry: Record<string, unknown>) => entry.scope === 'main_turn',
    );
    expect(mainScope).toMatchObject({
      contexts: 1,
      provider_calls: 3,
      cold_calls: 1,
      warm_calls: 2,
      warm_input_tokens: 70_000,
      warm_cache_read_tokens: 67_000,
    });
  });

  it('reports lower warm hits as diagnostics only and never throws', () => {
    const rows = [
      usage({
        run_id: 'run_bad',
        plane: 'capabilities',
        layer: 'worker',
        usage_scope: 'worker',
        input_tokens: 50_000,
        cache_read_tokens: 0,
      }),
      usage({
        run_id: 'run_bad',
        plane: 'capabilities',
        layer: 'worker',
        usage_scope: 'worker',
        input_tokens: 60_000,
        cache_read_tokens: 30_000,
      }),
    ];
    let audit: ReturnType<typeof buildCacheAudit> | undefined;
    expect(() => {
      audit = buildCacheAudit(rows, { diagnosticFloor: 0.97 });
    }).not.toThrow();
    expect(audit?.warnings).toHaveLength(1);
    expect(audit?.cacheAudit[0]).toMatchObject({
      warm_cache_hit_rate: 0.5,
      gate_status: 'diagnostic_only',
      diagnostic_floor: 0.97,
    });
  });

  it('normalizes legacy rows without usage_scope from plane and layer', () => {
    expect(normalizeUsageScope({ plane: 'interaction', layer: 'main' })).toBe('main_turn');
    expect(normalizeUsageScope({ plane: 'capabilities', layer: 'worker' })).toBe('worker');
    expect(normalizeUsageScope({ plane: 'capabilities', layer: 'verifier' })).toBe('verifier');
    expect(normalizeUsageScope({ plane: 'steward', layer: 'steward' })).toBe('steward');
    expect(normalizeUsageScope({ plane: 'orchestrator', layer: 'main' })).toBe('sidecar');
    expect(normalizeUsageScope({ plane: 'orchestrator', layer: 'verifier' })).toBe('sidecar');
    expect(normalizeUsageScope({ plane: 'orchestrator', layer: 'worker' })).toBe('worker');
    expect(normalizeUsageScope({ plane: 'interaction', layer: 'verifier' })).toBe('sidecar');
    expect(normalizeUsageScope({ plane: 'unknown', layer: '' })).toBe('unknown');
  });

  it('tracks non-null cache_break_reason observability per context, scope, and overall without throwing', () => {
    const rows = [
      usage({
        input_tokens: 20_000,
        cache_read_tokens: 0,
        cache_status: 'miss',
        cache_break_reason: 'cold_start',
      }),
      usage({
        input_tokens: 30_000,
        cache_read_tokens: 28_500,
        cache_status: 'hit',
        cache_break_reason: null,
      }),
      usage({
        run_id: 'run_worker_obs',
        plane: 'capabilities',
        layer: 'worker',
        usage_scope: 'worker',
        input_tokens: 18_000,
        cache_read_tokens: 0,
        cache_status: 'miss',
        cache_break_reason: 'cold_start',
      }),
      usage({
        run_id: 'run_worker_obs',
        plane: 'capabilities',
        layer: 'worker',
        usage_scope: 'worker',
        input_tokens: 24_000,
        cache_read_tokens: 0,
        cache_status: 'miss',
        cache_break_reason: 'prefix_changed',
      }),
      usage({
        run_id: 'run_worker_obs',
        plane: 'capabilities',
        layer: 'worker',
        usage_scope: 'worker',
        input_tokens: 28_000,
        cache_read_tokens: 0,
        cache_status: 'miss',
        cache_break_reason: null,
      }),
    ];
    const audit = buildCacheAudit(rows, { diagnosticFloor: 0.97, shortChatFloor: 0.9 });
    expect(audit.observability).toEqual({
      total_rows: 5,
      non_null_reason_rows: 3,
      miss_rows: 4,
      miss_without_reason_rows: 1,
      reason_counts: {
        cold_start: 2,
        prefix_changed: 1,
      },
      has_observability: true,
    });
    const workerCtx = audit.cacheAudit.find(
      (entry: Record<string, unknown>) => entry.run_id === 'run_worker_obs',
    );
    expect(workerCtx).toMatchObject({
      cache_break_reasons: { cold_start: 1, prefix_changed: 1 },
      warm_cache_break_reasons: { prefix_changed: 1 },
      non_null_cache_break_reasons: 2,
      miss_calls: 3,
      miss_without_reason_calls: 1,
    });
    const workerScope = audit.scopeAudit.find(
      (entry: Record<string, unknown>) => entry.scope === 'worker',
    );
    expect(workerScope).toMatchObject({
      cache_break_reasons: { cold_start: 1, prefix_changed: 1 },
      non_null_cache_break_reasons: 2,
      miss_calls: 3,
      miss_without_reason_calls: 1,
    });
  });
});

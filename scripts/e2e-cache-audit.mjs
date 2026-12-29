/**
 * Pure prompt-cache observability helpers for the real-model E2E audit (ADR-0075).
 * Cache floors are diagnostic metrics only: this module never throws or fails a release.
 * Warm statistics are computed per usage_scope/context and each context's cold first
 * provider call is excluded so main-turn, worker, verifier, sidecar and steward prefixes
 * are never averaged into one misleading number.
 */

export const USAGE_SCOPES = ['main_turn', 'sidecar', 'worker', 'verifier', 'steward', 'unknown'];

export function normalizeUsageScope(row) {
  const raw = typeof row?.usage_scope === 'string' ? row.usage_scope : '';
  if (USAGE_SCOPES.includes(raw)) return raw;
  const plane = String(row?.plane ?? 'unknown');
  const layer = String(row?.layer ?? '');
  // Keep this order identical to ModelGateway.deriveUsageScope so legacy rows without
  // usage_scope (e.g. plugin-dry-run orchestrator/verifier calls) attribute the same way.
  if (plane === 'steward' || layer === 'steward') return 'steward';
  if (plane === 'capabilities') {
    if (layer === 'verifier') return 'verifier';
    return layer === 'worker' ? 'worker' : 'unknown';
  }
  if (plane === 'interaction') return layer === 'main' ? 'main_turn' : 'sidecar';
  if (plane === 'orchestrator') return layer === 'worker' ? 'worker' : 'sidecar';
  return 'unknown';
}

function num(value) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function sum(rows, field) {
  return rows.reduce((total, row) => total + num(row[field]), 0);
}

function normalizeCacheBreakReason(row) {
  const raw = typeof row?.cache_break_reason === 'string' ? row.cache_break_reason.trim() : '';
  return raw.length > 0 ? raw : null;
}

function summarizeCacheBreakReasons(rows) {
  const reasonCounts = {};
  let nonNullReasonRows = 0;
  let missRows = 0;
  let missWithoutReasonRows = 0;
  for (const row of rows) {
    const reason = normalizeCacheBreakReason(row);
    if (reason) {
      nonNullReasonRows += 1;
      reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    }
    const status = typeof row?.cache_status === 'string' ? row.cache_status.trim() : '';
    if (status === 'miss') {
      missRows += 1;
      if (!reason) missWithoutReasonRows += 1;
    }
  }
  return {
    reasonCounts,
    nonNullReasonRows,
    missRows,
    missWithoutReasonRows,
  };
}

function mergeReasonCounts(target, source) {
  for (const [reason, count] of Object.entries(source)) {
    target[reason] = (target[reason] ?? 0) + count;
  }
}

export function computeWarmCacheStats(rows) {
  const bigRows = rows.filter((row) => num(row.input_tokens) >= 1024);
  const coldRow = bigRows.length > 0 ? bigRows[0] : null;
  const warmRows = bigRows.slice(1);
  const warmInput = sum(warmRows, 'input_tokens');
  const warmCache = sum(warmRows, 'cache_read_tokens');
  return {
    coldRow,
    warmRows,
    warmInput,
    warmCache,
    warmHit: warmInput > 0 ? warmCache / warmInput : null,
  };
}

export function contextKeyForUsageRow(row) {
  const runId = row.run_id ? String(row.run_id) : 'interaction';
  const scope = normalizeUsageScope(row);
  const plane = String(row.plane ?? 'unknown');
  const provider = String(row.provider ?? 'unknown');
  const model = String(row.model ?? 'unknown');
  return `${runId}::${scope}::${plane}::${provider}::${model}`;
}

/**
 * @param {Array<Record<string, unknown>>} rows model_usage rows in chronological order.
 * @param {{ diagnosticFloor?: number, shortChatFloor?: number }} [options]
 */
export function buildCacheAudit(rows, options = {}) {
  const diagnosticFloor = Number.isFinite(options.diagnosticFloor) ? options.diagnosticFloor : 0.97;
  const shortChatFloor = Number.isFinite(options.shortChatFloor) ? options.shortChatFloor : 0.9;
  const contexts = new Map();
  for (const row of rows) {
    const key = contextKeyForUsageRow(row);
    if (!contexts.has(key)) contexts.set(key, []);
    contexts.get(key).push(row);
  }

  const warnings = [];
  const cacheAudit = [];
  const scopeTotals = new Map();

  for (const [contextKey, contextRows] of contexts.entries()) {
    const sample = contextRows[0] ?? {};
    const runId = sample.run_id ? String(sample.run_id) : '__interaction__';
    const scope = normalizeUsageScope(sample);
    const plane = String(sample.plane ?? 'unknown');
    const provider = String(sample.provider ?? 'unknown');
    const model = String(sample.model ?? 'unknown');
    const input = sum(contextRows, 'input_tokens');
    const output = sum(contextRows, 'output_tokens');
    const cacheRead = sum(contextRows, 'cache_read_tokens');
    const cost = sum(contextRows, 'cost_usd');
    const bigRows = contextRows.filter((row) => num(row.input_tokens) >= 1024);
    const warm = computeWarmCacheStats(contextRows);
    const reasonSummary = summarizeCacheBreakReasons(contextRows);
    const warmReasonSummary = summarizeCacheBreakReasons(warm.warmRows);
    const isLongRun = runId !== '__interaction__' && bigRows.length >= 2 && input >= 80_000;
    const isShortChatGroup =
      runId === '__interaction__' &&
      scope === 'main_turn' &&
      bigRows.length >= 2 &&
      input >= 20_000;
    const floor = isLongRun ? diagnosticFloor : isShortChatGroup ? shortChatFloor : null;
    const floorApplied = floor !== null && warm.warmHit !== null;
    const diagnosticWarning =
      floorApplied && warm.warmHit < floor
        ? `${runId}/${scope}: warm cache hit ${(warm.warmHit * 100).toFixed(1)}% < diagnostic floor ${(floor * 100).toFixed(1)}% (context ${plane}/${provider}/${model}, ${contextRows.length} calls, ${warm.warmRows.length} warm calls)`
        : null;
    if (diagnosticWarning) warnings.push(diagnosticWarning);

    const entry = {
      run_id: runId,
      scope,
      context_key: contextKey,
      planes: [plane],
      plane,
      provider,
      model,
      provider_calls: contextRows.length,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cacheRead,
      cost_usd: Number(cost.toFixed(6)),
      cache_hit_rate: input > 0 ? Number((cacheRead / input).toFixed(4)) : 0,
      cold_calls: warm.coldRow ? 1 : 0,
      warm_calls: warm.warmRows.length,
      warm_input_tokens: warm.warmInput,
      warm_cache_read_tokens: warm.warmCache,
      warm_cache_hit_rate: warm.warmHit !== null ? Number(warm.warmHit.toFixed(4)) : null,
      cache_break_reasons: reasonSummary.reasonCounts,
      warm_cache_break_reasons: warmReasonSummary.reasonCounts,
      non_null_cache_break_reasons: reasonSummary.nonNullReasonRows,
      miss_calls: reasonSummary.missRows,
      miss_without_reason_calls: reasonSummary.missWithoutReasonRows,
      long_run: isLongRun,
      short_chat_group: isShortChatGroup,
      diagnostic_floor: floor,
      floor_applied: floor,
      diagnostic_warning: diagnosticWarning,
      gate_status: 'diagnostic_only',
    };
    cacheAudit.push(entry);

    const scopeCur = scopeTotals.get(scope) ?? {
      scope,
      contexts: 0,
      provider_calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cost_usd: 0,
      cold_calls: 0,
      warm_calls: 0,
      warm_input_tokens: 0,
      warm_cache_read_tokens: 0,
      cache_break_reasons: {},
      non_null_cache_break_reasons: 0,
      miss_calls: 0,
      miss_without_reason_calls: 0,
      warnings: 0,
    };
    scopeCur.contexts += 1;
    scopeCur.provider_calls += contextRows.length;
    scopeCur.input_tokens += input;
    scopeCur.output_tokens += output;
    scopeCur.cache_read_tokens += cacheRead;
    scopeCur.cost_usd += cost;
    scopeCur.cold_calls += warm.coldRow ? 1 : 0;
    scopeCur.warm_calls += warm.warmRows.length;
    scopeCur.warm_input_tokens += warm.warmInput;
    scopeCur.warm_cache_read_tokens += warm.warmCache;
    mergeReasonCounts(scopeCur.cache_break_reasons, reasonSummary.reasonCounts);
    scopeCur.non_null_cache_break_reasons += reasonSummary.nonNullReasonRows;
    scopeCur.miss_calls += reasonSummary.missRows;
    scopeCur.miss_without_reason_calls += reasonSummary.missWithoutReasonRows;
    if (diagnosticWarning) scopeCur.warnings += 1;
    scopeTotals.set(scope, scopeCur);
  }

  const scopeAudit = [...scopeTotals.values()]
    .map((entry) => ({
      scope: entry.scope,
      contexts: entry.contexts,
      provider_calls: entry.provider_calls,
      input_tokens: entry.input_tokens,
      output_tokens: entry.output_tokens,
      cache_read_tokens: entry.cache_read_tokens,
      cost_usd: Number(entry.cost_usd.toFixed(6)),
      cache_hit_rate:
        entry.input_tokens > 0
          ? Number((entry.cache_read_tokens / entry.input_tokens).toFixed(4))
          : 0,
      cold_calls: entry.cold_calls,
      warm_calls: entry.warm_calls,
      warm_input_tokens: entry.warm_input_tokens,
      warm_cache_read_tokens: entry.warm_cache_read_tokens,
      warm_cache_hit_rate:
        entry.warm_input_tokens > 0
          ? Number((entry.warm_cache_read_tokens / entry.warm_input_tokens).toFixed(4))
          : null,
      cache_break_reasons: entry.cache_break_reasons,
      non_null_cache_break_reasons: entry.non_null_cache_break_reasons,
      miss_calls: entry.miss_calls,
      miss_without_reason_calls: entry.miss_without_reason_calls,
      diagnostic_warnings: entry.warnings,
    }))
    .sort((a, b) => a.scope.localeCompare(b.scope));

  const allBigRows = rows.filter((row) => num(row.input_tokens) >= 1024);
  const overallReasons = summarizeCacheBreakReasons(rows);
  return {
    cacheAudit,
    scopeAudit,
    warnings,
    observability: {
      total_rows: rows.length,
      non_null_reason_rows: overallReasons.nonNullReasonRows,
      miss_rows: overallReasons.missRows,
      miss_without_reason_rows: overallReasons.missWithoutReasonRows,
      reason_counts: overallReasons.reasonCounts,
      has_observability: overallReasons.nonNullReasonRows > 0,
    },
    overall: {
      provider_calls: rows.length,
      input_tokens: sum(rows, 'input_tokens'),
      output_tokens: sum(rows, 'output_tokens'),
      cache_read_tokens: sum(rows, 'cache_read_tokens'),
      cost_usd: sum(rows, 'cost_usd'),
      big_calls: allBigRows.length,
      context_count: contexts.size,
      non_null_cache_break_reasons: overallReasons.nonNullReasonRows,
      miss_calls: overallReasons.missRows,
      miss_without_reason_calls: overallReasons.missWithoutReasonRows,
      cache_break_reasons: overallReasons.reasonCounts,
    },
  };
}

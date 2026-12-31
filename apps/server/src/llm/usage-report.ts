import type { DatabaseSync } from 'node:sqlite';
import { estimateCatalogCostUsd, PRICING_CATALOG_CHECKED_AT } from '@ailora/model-option-map';
import type { CacheStatus, ModelLayer, ServerPlane } from './gateway-helpers.js';
export interface UsageSummaryRow {
  readonly plane: ServerPlane;
  readonly provider: string;
  readonly model: string;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly costUsd: number;
  readonly priced?: boolean | undefined;
  readonly pricingStatus?: 'priced' | 'free' | 'unknown' | undefined;
}

export interface UsageBreakdownReport {
  readonly totals: {
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cache_write_tokens: number;
    readonly thinking_tokens: number;
    readonly cache_hit_rate: number;
    readonly cost_usd: number;
    readonly priced_tokens: number;
    readonly unpriced_tokens: number;
    readonly unpriced_calls: number;
    readonly pricing_catalog_updated_at: string;
  };
  readonly by_plane: readonly {
    readonly plane: ServerPlane;
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cost_usd: number;
  }[];
  readonly by_layer: readonly {
    readonly layer: ModelLayer;
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly thinking_tokens: number;
    readonly cost_usd: number;
  }[];
  readonly daily: readonly {
    readonly date: string;
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cost_usd: number;
  }[];
  readonly by_model: readonly UsageSummaryRow[];
}

function normalizeUsageLayer(raw: string | null | undefined): ModelLayer {
  switch (raw) {
    case 'main':
    case 'worker':
    case 'verifier': // Historical read-only compatibility for pre-ADR-0123 model_usage rows.
    case 'steward':
      return raw;
    case 'chat':
    case 'router':
      return 'main';
    case 'watch':
    case 'attention':
      return 'steward';
    default:
      return 'steward';
  }
}

function formatLocalDay(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

export function computeUsageSummary(
  db: DatabaseSync,
  sinceIso?: string,
): readonly UsageSummaryRow[] {
  const sql = sinceIso
    ? `SELECT plane, provider, model, COUNT(*) AS calls,
              SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens,
              SUM(cache_read_tokens) AS cache_read_tokens,
              SUM(cost_usd) AS cost_usd
       FROM model_usage
       WHERE created_at >= ?
       GROUP BY plane, provider, model
       ORDER BY cost_usd DESC`
    : `SELECT plane, provider, model, COUNT(*) AS calls,
              SUM(input_tokens) AS input_tokens,
              SUM(output_tokens) AS output_tokens,
              SUM(cache_read_tokens) AS cache_read_tokens,
              SUM(cost_usd) AS cost_usd
       FROM model_usage
       GROUP BY plane, provider, model
       ORDER BY cost_usd DESC`;

  const stmt = db.prepare(sql);
  const rows = (sinceIso ? stmt.all(sinceIso) : stmt.all()) as Array<{
    plane: ServerPlane;
    provider: string;
    model: string;
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cost_usd: number;
  }>;

  return rows.map((row) => ({
    plane: row.plane,
    provider: row.provider,
    model: row.model,
    calls: row.calls,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    costUsd: Math.round(row.cost_usd * 1_000_000) / 1_000_000,
  }));
}

export function computeUsageBreakdown(
  db: DatabaseSync,
  sinceIso: string | undefined,
  timeZone: string,
): UsageBreakdownReport {
  const rawSql = sinceIso
    ? `SELECT plane, COALESCE(layer, 'main') AS layer, provider, model,
              input_tokens, output_tokens, cache_read_tokens,
              COALESCE(cache_write_tokens, 0) AS cache_write_tokens,
              COALESCE(thinking_tokens, 0) AS thinking_tokens,
              COALESCE(cache_status, 'unknown') AS cache_status,
              cost_usd, created_at
       FROM model_usage
       WHERE created_at >= ?
       ORDER BY created_at ASC`
    : `SELECT plane, COALESCE(layer, 'main') AS layer, provider, model,
              input_tokens, output_tokens, cache_read_tokens,
              COALESCE(cache_write_tokens, 0) AS cache_write_tokens,
              COALESCE(thinking_tokens, 0) AS thinking_tokens,
              COALESCE(cache_status, 'unknown') AS cache_status,
              cost_usd, created_at
       FROM model_usage
       ORDER BY created_at ASC`;

  const stmt = db.prepare(rawSql);
  const rawRows = (sinceIso ? stmt.all(sinceIso) : stmt.all()) as Array<{
    plane: ServerPlane;
    layer: string | null;
    provider: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    thinking_tokens: number;
    cache_status: CacheStatus;
    cost_usd: number;
    created_at: string;
  }>;

  const planeMap = new Map<
    ServerPlane,
    {
      calls: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cost_usd: number;
    }
  >();
  const layerMap = new Map<
    ModelLayer,
    {
      calls: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      thinking_tokens: number;
      cost_usd: number;
    }
  >();
  const dailyMap = new Map<
    string,
    {
      calls: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cost_usd: number;
    }
  >();
  const modelMap = new Map<
    string,
    {
      plane: ServerPlane;
      provider: string;
      model: string;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      costUsd: number;
      priced: boolean;
      pricingStatus: 'priced' | 'free' | 'unknown';
    }
  >();

  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let thinkingTokens = 0;
  let cacheKnownInputTokens = 0;
  let cacheKnownReadTokens = 0;
  let costUsd = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;
  let unpricedCalls = 0;

  for (const row of rawRows) {
    const rowTokens = Math.max(0, row.input_tokens) + Math.max(0, row.output_tokens);
    let effectiveCost = row.cost_usd > 0 ? row.cost_usd : 0;
    let pricingStatus: 'priced' | 'free' | 'unknown' = row.cost_usd > 0 ? 'priced' : 'unknown';
    if (row.cost_usd <= 0) {
      const estimate = estimateCatalogCostUsd({
        provider: row.provider,
        model: row.model,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheReadTokens: row.cache_read_tokens,
        timestamp: row.created_at,
      });
      effectiveCost = estimate.costUsd;
      pricingStatus = estimate.status;
    }
    const rowPriced = pricingStatus !== 'unknown';
    if (rowPriced) {
      pricedTokens += rowTokens;
    } else {
      unpricedTokens += rowTokens;
      unpricedCalls += 1;
    }

    calls += 1;
    inputTokens += row.input_tokens;
    outputTokens += row.output_tokens;
    cacheReadTokens += row.cache_read_tokens;
    cacheWriteTokens += row.cache_write_tokens;
    thinkingTokens += row.thinking_tokens;
    costUsd += effectiveCost;

    // Strictly exclude cache_status='unknown' from cache_hit_rate denominator
    if (row.cache_status === 'hit' || row.cache_status === 'miss') {
      cacheKnownInputTokens += row.input_tokens;
      cacheKnownReadTokens += row.cache_read_tokens;
    }

    const pCur = planeMap.get(row.plane) ?? {
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cost_usd: 0,
    };
    pCur.calls += 1;
    pCur.input_tokens += row.input_tokens;
    pCur.output_tokens += row.output_tokens;
    pCur.cache_read_tokens += row.cache_read_tokens;
    pCur.cost_usd += effectiveCost;
    planeMap.set(row.plane, pCur);

    const normalizedLayer = normalizeUsageLayer(row.layer);
    const lCur = layerMap.get(normalizedLayer) ?? {
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      thinking_tokens: 0,
      cost_usd: 0,
    };
    lCur.calls += 1;
    lCur.input_tokens += row.input_tokens;
    lCur.output_tokens += row.output_tokens;
    lCur.cache_read_tokens += row.cache_read_tokens;
    lCur.thinking_tokens += row.thinking_tokens;
    lCur.cost_usd += effectiveCost;
    layerMap.set(normalizedLayer, lCur);

    const dayKey = formatLocalDay(row.created_at, timeZone);
    const dCur = dailyMap.get(dayKey) ?? {
      calls: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cost_usd: 0,
    };
    dCur.calls += 1;
    dCur.input_tokens += row.input_tokens;
    dCur.output_tokens += row.output_tokens;
    dCur.cache_read_tokens += row.cache_read_tokens;
    dCur.cost_usd += effectiveCost;
    dailyMap.set(dayKey, dCur);

    const modelKey = `${row.plane}:${row.provider}:${row.model}`;
    const mCur = modelMap.get(modelKey) ?? {
      plane: row.plane,
      provider: row.provider,
      model: row.model,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: 0,
      priced: true,
      pricingStatus: 'priced',
    };
    mCur.calls += 1;
    mCur.inputTokens += row.input_tokens;
    mCur.outputTokens += row.output_tokens;
    mCur.cacheReadTokens += row.cache_read_tokens;
    mCur.costUsd += effectiveCost;
    if (!rowPriced) {
      mCur.priced = false;
      mCur.pricingStatus = 'unknown';
    } else if (mCur.pricingStatus !== 'unknown') {
      mCur.pricingStatus = pricingStatus === 'free' ? 'free' : 'priced';
    }
    modelMap.set(modelKey, mCur);
  }

  const byPlane = [...planeMap.entries()]
    .map(([plane, v]) => ({
      plane,
      calls: v.calls,
      input_tokens: v.input_tokens,
      output_tokens: v.output_tokens,
      cache_read_tokens: v.cache_read_tokens,
      cost_usd: Math.round(v.cost_usd * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd);

  const byLayer = [...layerMap.entries()]
    .map(([layer, v]) => ({
      layer,
      calls: v.calls,
      input_tokens: v.input_tokens,
      output_tokens: v.output_tokens,
      cache_read_tokens: v.cache_read_tokens,
      thinking_tokens: v.thinking_tokens,
      cost_usd: Math.round(v.cost_usd * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd);

  const daily = [...dailyMap.entries()]
    .map(([date, v]) => ({
      date,
      calls: v.calls,
      input_tokens: v.input_tokens,
      output_tokens: v.output_tokens,
      cache_read_tokens: v.cache_read_tokens,
      cost_usd: Math.round(v.cost_usd * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const byModel = [...modelMap.values()]
    .map((m) => ({
      plane: m.plane,
      provider: m.provider,
      model: m.model,
      calls: m.calls,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheReadTokens: m.cacheReadTokens,
      costUsd: Math.round(m.costUsd * 1_000_000) / 1_000_000,
      priced: m.priced,
      pricingStatus: m.pricingStatus,
    }))
    .sort(
      (a, b) =>
        b.costUsd - a.costUsd || b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
    );

  return {
    totals: {
      calls,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      thinking_tokens: thinkingTokens,
      cache_hit_rate:
        cacheKnownInputTokens > 0
          ? Math.round((cacheKnownReadTokens / cacheKnownInputTokens) * 1000) / 1000
          : 0,
      cost_usd: Math.round(costUsd * 1_000_000) / 1_000_000,
      priced_tokens: pricedTokens,
      unpriced_tokens: unpricedTokens,
      unpriced_calls: unpricedCalls,
      pricing_catalog_updated_at: PRICING_CATALOG_CHECKED_AT,
    },
    by_plane: byPlane,
    by_layer: byLayer,
    daily,
    by_model: byModel,
  };
}

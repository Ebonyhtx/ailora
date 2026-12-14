import {
  MODEL_PRICE_CATALOG,
  PRICING_CATALOG_CHECKED_AT,
  type ModelPriceRule,
} from './pricing-catalog.js';

export { MODEL_PRICE_CATALOG, PRICING_CATALOG_CHECKED_AT } from './pricing-catalog.js';
export type {
  ModelPricePeakWindow,
  ModelPriceRule,
  ModelPriceTier,
} from './pricing-catalog.js';

export type ModelPriceStatus = 'priced' | 'free' | 'unknown';

export interface ModelPriceLookup {
  readonly status: ModelPriceStatus;
  readonly providerId?: string | undefined;
  readonly providerLabel?: string | undefined;
  readonly model?: string | undefined;
  readonly ruleId?: string | undefined;
  readonly currency?: 'USD' | undefined;
  readonly inputPer1M?: number | undefined;
  readonly outputPer1M?: number | undefined;
  readonly cacheReadPer1M?: number | undefined;
  readonly cacheWritePer1M?: number | undefined;
  readonly stale?: boolean | undefined;
  readonly effectiveFrom?: string | undefined;
  readonly effectiveUntil?: string | undefined;
  readonly sourceUrl?: string | undefined;
  readonly checkedAt?: string | undefined;
  readonly note?: string | undefined;
}

export interface CatalogCostEstimate {
  readonly status: ModelPriceStatus;
  readonly costUsd: number;
  readonly pricedTokens: number;
  readonly totalTokens: number;
  readonly lookup: ModelPriceLookup;
}

const PROVIDER_FAMILIES: Readonly<Record<string, string>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  gemini: 'google',
  deepseek: 'deepseek',
  qwen: 'qwen',
  dashscope: 'qwen',
  alibaba: 'qwen',
  'alibaba-cloud': 'qwen',
  zhipu: 'zhipu',
  'z-ai': 'zhipu',
  zai: 'zhipu',
  bigmodel: 'zhipu',
  glm: 'zhipu',
  kimi: 'kimi',
  moonshot: 'kimi',
  minimax: 'minimax',
  xai: 'xai',
  x: 'xai',
  grok: 'xai',
};

const LOCAL_PROVIDERS = new Set(['local', 'ollama', 'lmstudio', 'llama', 'llamacpp']);

/**
 * Normalizes model IDs so dated snapshots/prefixes/separator variants resolve to one key.
 */
export function normalizeModelKey(raw: string): string {
  let key = raw.trim().toLowerCase();
  key = key.replace(/^[^/]+\//, '');
  key = key.replace(/[._:]/g, '-');
  key = key.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|\d{8})$/, '');
  key = key.replace(/-(latest|preview)$/, '');
  key = key.replace(/-+/g, '-');
  return key;
}

function inferFamilyFromToken(token: string | null | undefined): string | null {
  if (!token) return null;
  const clean = token.trim().toLowerCase();
  return PROVIDER_FAMILIES[clean] ?? null;
}

function inferFamilyFromModelKey(key: string): string | null {
  if (/^(?:gpt-|o\d|chatgpt-|text-embedding)/.test(key)) return 'openai';
  if (/^claude-/.test(key)) return 'anthropic';
  if (/^gemini-/.test(key)) return 'google';
  if (/^deepseek-/.test(key)) return 'deepseek';
  if (/^(?:qwen|qwq|qvq)/.test(key)) return 'qwen';
  if (/^glm-/.test(key)) return 'zhipu';
  if (/^kimi-/.test(key)) return 'kimi';
  if (/^minimax-/.test(key)) return 'minimax';
  if (/^grok-/.test(key)) return 'xai';
  return null;
}

function isLocalProvider(provider: string): boolean {
  return LOCAL_PROVIDERS.has(provider.trim().toLowerCase());
}

function isLocalModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return lower.startsWith('local/') || lower.startsWith('ollama/') || lower.includes(':latest');
}

function dateOnly(timestamp: string | undefined): string {
  if (!timestamp) return new Date().toISOString().slice(0, 10);
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) return new Date().toISOString().slice(0, 10);
  return parsed.toISOString().slice(0, 10);
}

function matchesModel(rule: ModelPriceRule, modelKey: string): boolean {
  if (normalizeModelKey(rule.model) === modelKey) return true;
  return (rule.aliases ?? []).some((alias) => normalizeModelKey(alias) === modelKey);
}

function isWithinPeak(rule: ModelPriceRule, timestamp: string | undefined): number {
  if (!rule.peakWindows || rule.peakWindows.length === 0) return 1;
  const date = timestamp ? new Date(timestamp) : new Date();
  if (Number.isNaN(date.getTime())) return 1;
  const day = date.getUTCDay();
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  let multiplier = 1;
  for (const window of rule.peakWindows) {
    if (window.days === 'weekdays' && (day === 0 || day === 6)) continue;
    if (minute >= window.startMinuteUtc && minute < window.endMinuteUtc) {
      multiplier *= window.multiplier;
    }
  }
  return multiplier;
}

function resolveRule(
  provider: string,
  model: string,
  timestamp: string | undefined,
): { readonly rule: ModelPriceRule | null; readonly stale: boolean } {
  const rawModel = model.trim().toLowerCase();
  const slashIndex = rawModel.indexOf('/');
  const explicitPrefix = slashIndex > 0 ? rawModel.slice(0, slashIndex) : null;
  const modelKey = normalizeModelKey(model);
  const family =
    inferFamilyFromToken(explicitPrefix) ??
    inferFamilyFromModelKey(modelKey) ??
    inferFamilyFromToken(provider);

  let candidates = MODEL_PRICE_CATALOG.filter((rule) => matchesModel(rule, modelKey));
  if (family) {
    const familyMatches = candidates.filter((rule) => rule.provider === family);
    if (familyMatches.length > 0) candidates = familyMatches;
  }
  if (candidates.length === 0) return { rule: null, stale: false };

  const date = dateOnly(timestamp);
  const active = candidates.filter(
    (rule) =>
      (!rule.effectiveFrom || rule.effectiveFrom <= date) &&
      (!rule.effectiveUntil || rule.effectiveUntil >= date),
  );
  if (active.length > 0) return { rule: active[active.length - 1] ?? null, stale: false };

  const past = candidates
    .filter((rule) => !rule.effectiveFrom || rule.effectiveFrom <= date)
    .sort((a, b) => (b.effectiveFrom ?? '').localeCompare(a.effectiveFrom ?? ''));
  if (past.length > 0) return { rule: past[0] ?? null, stale: true };

  return { rule: candidates[0] ?? null, stale: true };
}

export function lookupModelPrice(input: {
  readonly provider: string;
  readonly model: string;
  readonly inputTokens?: number | undefined;
  readonly timestamp?: string | undefined;
}): ModelPriceLookup {
  if (isLocalProvider(input.provider) || isLocalModel(input.model)) {
    return { status: 'free', providerLabel: 'Local', model: input.model };
  }

  const { rule, stale } = resolveRule(input.provider, input.model, input.timestamp);
  if (!rule) {
    return { status: 'unknown', model: input.model };
  }

  let inputPer1M = rule.inputPer1M;
  let outputPer1M = rule.outputPer1M;
  let cacheReadPer1M = rule.cacheReadPer1M;
  let cacheWritePer1M = rule.cacheWritePer1M;

  const inputTokens = input.inputTokens ?? 0;
  if (rule.tiers && rule.tiers.length > 0) {
    const matchedTier = [...rule.tiers]
      .filter((tier) => inputTokens >= tier.minInputTokens)
      .sort((a, b) => b.minInputTokens - a.minInputTokens)[0];
    if (matchedTier) {
      inputPer1M = matchedTier.inputPer1M;
      outputPer1M = matchedTier.outputPer1M;
      cacheReadPer1M = matchedTier.cacheReadPer1M ?? cacheReadPer1M;
      cacheWritePer1M = matchedTier.cacheWritePer1M ?? cacheWritePer1M;
    }
  }

  const peakMultiplier = isWithinPeak(rule, input.timestamp);
  if (peakMultiplier !== 1) {
    inputPer1M *= peakMultiplier;
    outputPer1M *= peakMultiplier;
    if (cacheReadPer1M !== undefined) cacheReadPer1M *= peakMultiplier;
    if (cacheWritePer1M !== undefined) cacheWritePer1M *= peakMultiplier;
  }

  return {
    status: 'priced',
    providerId: rule.provider,
    providerLabel: rule.providerLabel,
    model: rule.model,
    ruleId: rule.id,
    currency: rule.currency ?? 'USD',
    inputPer1M,
    outputPer1M,
    ...(cacheReadPer1M !== undefined ? { cacheReadPer1M } : {}),
    ...(cacheWritePer1M !== undefined ? { cacheWritePer1M } : {}),
    stale,
    ...(rule.effectiveFrom ? { effectiveFrom: rule.effectiveFrom } : {}),
    ...(rule.effectiveUntil ? { effectiveUntil: rule.effectiveUntil } : {}),
    sourceUrl: rule.sourceUrl,
    checkedAt: rule.checkedAt,
    ...(rule.note ? { note: rule.note } : {}),
  };
}

export function estimateCatalogCostUsd(input: {
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly timestamp?: string | undefined;
}): CatalogCostEstimate {
  const totalTokens = Math.max(0, input.inputTokens) + Math.max(0, input.outputTokens);
  const lookup = lookupModelPrice({
    provider: input.provider,
    model: input.model,
    inputTokens: input.inputTokens,
    ...(input.timestamp ? { timestamp: input.timestamp } : {}),
  });

  if (lookup.status === 'free') {
    return { status: 'free', costUsd: 0, pricedTokens: totalTokens, totalTokens, lookup };
  }
  if (lookup.status !== 'priced' || lookup.inputPer1M === undefined || lookup.outputPer1M === undefined) {
    return { status: 'unknown', costUsd: 0, pricedTokens: 0, totalTokens, lookup };
  }

  const inputTokens = Math.max(0, input.inputTokens);
  const cacheReadTokens = Math.max(0, input.cacheReadTokens);
  const nonCachedInput = Math.max(0, inputTokens - cacheReadTokens);
  const cacheRate = lookup.cacheReadPer1M ?? lookup.inputPer1M * 0.25;
  const cost =
    (nonCachedInput / 1_000_000) * lookup.inputPer1M +
    (cacheReadTokens / 1_000_000) * cacheRate +
    (Math.max(0, input.outputTokens) / 1_000_000) * lookup.outputPer1M;

  return {
    status: 'priced',
    costUsd: Math.round(cost * 1_000_000) / 1_000_000,
    pricedTokens: totalTokens,
    totalTokens,
    lookup,
  };
}

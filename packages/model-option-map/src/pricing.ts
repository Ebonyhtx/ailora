import { MODEL_PRICE_CATALOG, type ModelPriceRule } from './pricing-catalog.js';

export { MODEL_PRICE_CATALOG, PRICING_CATALOG_CHECKED_AT } from './pricing-catalog.js';
export type { ModelPricePeakWindow, ModelPriceRule, ModelPriceTier } from './pricing-catalog.js';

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

/**
 * Ordered canonical candidates for a model ID: exact canonical key first, then namespace and
 * snapshot/date-suffix-stripped variants. Only suffixes that look like real dates/tags are
 * stripped, and callers only accept a stripped candidate when it matches the catalog.
 */
export function modelKeyCandidates(raw: string): string[] {
  const keys: string[] = [];
  const add = (value: string) => {
    const normalized = normalizeModelKey(value);
    if (normalized && !keys.includes(normalized)) keys.push(normalized);
  };
  const rawLower = raw.trim().toLowerCase();
  if (!rawLower) return keys;
  add(rawLower);
  if (rawLower.includes('/')) {
    const segments = rawLower.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last) add(last);
  }
  const seeds = [...keys];
  for (const seed of seeds) {
    let current = seed;
    for (let i = 0; i < 3; i += 1) {
      let next = current.replace(/@\d+$/, '');
      next = next.replace(/-(latest|preview)$/, '');
      const mmdd = /-(\d{2})(\d{2})$/.exec(next);
      if (mmdd) {
        const month = Number.parseInt(mmdd[1] ?? '', 10);
        const day = Number.parseInt(mmdd[2] ?? '', 10);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
          next = next.slice(0, next.length - mmdd[0].length);
        }
      }
      next = next.replace(/-+/g, '-').replace(/^-|-$/g, '');
      if (!next || next === current) break;
      add(next);
      current = next;
    }
  }
  return keys;
}

function inferFamilyFromToken(token: string | null | undefined): string | null {
  if (!token) return null;
  const clean = token.trim().toLowerCase();
  return PROVIDER_FAMILIES[clean] ?? null;
}

function inferFamilyFromHints(hints: {
  readonly templateId?: string | undefined;
  readonly baseUrl?: string | undefined;
}): string | null {
  const template = hints.templateId?.trim().toLowerCase();
  if (template) {
    const direct = PROVIDER_FAMILIES[template];
    if (direct) return direct;
    if (template.includes('deepseek')) return 'deepseek';
    if (template.includes('anthropic') || template.includes('claude')) return 'anthropic';
    if (template.includes('gemini') || template.includes('google')) return 'google';
    if (template.includes('qwen') || template.includes('dashscope')) return 'qwen';
    if (template.includes('glm') || template.includes('zhipu') || template.includes('bigmodel'))
      return 'zhipu';
    if (template.includes('kimi') || template.includes('moonshot')) return 'kimi';
    if (template.includes('minimax')) return 'minimax';
    if (template.includes('grok') || template.includes('xai')) return 'xai';
  }
  if (hints.baseUrl) {
    try {
      const host = new URL(hints.baseUrl).hostname.toLowerCase();
      const rules: ReadonlyArray<readonly [string, string]> = [
        ['deepseek.com', 'deepseek'],
        ['openai.com', 'openai'],
        ['anthropic.com', 'anthropic'],
        ['googleapis.com', 'google'],
        ['dashscope.aliyuncs.com', 'qwen'],
        ['bigmodel.cn', 'zhipu'],
        ['moonshot.cn', 'kimi'],
        ['minimax.io', 'minimax'],
        ['minimax.chat', 'minimax'],
        ['x.ai', 'xai'],
      ];
      for (const [suffix, family] of rules) {
        if (host === suffix || host.endsWith(`.${suffix}`)) return family;
      }
    } catch {
      return null;
    }
  }
  return null;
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

function matchesAnyModelKey(rule: ModelPriceRule, modelKeys: readonly string[]): boolean {
  const ruleKeys = [normalizeModelKey(rule.model), ...(rule.aliases ?? []).map(normalizeModelKey)];
  return modelKeys.some((key) => ruleKeys.includes(key));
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
  hints: {
    readonly templateId?: string | undefined;
    readonly baseUrl?: string | undefined;
  } = {},
): { readonly rule: ModelPriceRule | null; readonly stale: boolean } {
  const rawModel = model.trim().toLowerCase();
  const slashIndex = rawModel.indexOf('/');
  const explicitPrefix = slashIndex > 0 ? rawModel.slice(0, slashIndex) : null;
  const keys = modelKeyCandidates(model);
  const family =
    inferFamilyFromToken(explicitPrefix) ??
    keys.map((key) => inferFamilyFromModelKey(key)).find((value) => value !== null) ??
    inferFamilyFromHints(hints) ??
    inferFamilyFromToken(provider);

  let candidates: readonly ModelPriceRule[] = [];
  for (const key of keys) {
    const exact = MODEL_PRICE_CATALOG.filter((rule) => matchesAnyModelKey(rule, [key]));
    if (exact.length > 0) {
      candidates = exact;
      break;
    }
  }
  if (family) {
    const familyMatches = candidates.filter((rule) => rule.provider === family);
    if (familyMatches.length > 0) candidates = familyMatches;
  }
  if (candidates.length === 0) return { rule: null, stale: false };
  if (!family && new Set(candidates.map((rule) => rule.provider)).size > 1) {
    return { rule: null, stale: false };
  }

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
  readonly templateId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly applyTimeWindows?: boolean | undefined;
}): ModelPriceLookup {
  if (isLocalProvider(input.provider) || isLocalModel(input.model)) {
    return { status: 'free', providerLabel: 'Local', model: input.model };
  }

  const { rule, stale } = resolveRule(input.provider, input.model, input.timestamp, {
    templateId: input.templateId,
    baseUrl: input.baseUrl,
  });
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

  const peakMultiplier = input.applyTimeWindows === false ? 1 : isWithinPeak(rule, input.timestamp);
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
  readonly templateId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly applyTimeWindows?: boolean | undefined;
}): CatalogCostEstimate {
  const totalTokens = Math.max(0, input.inputTokens) + Math.max(0, input.outputTokens);
  const lookup = lookupModelPrice({
    provider: input.provider,
    model: input.model,
    inputTokens: input.inputTokens,
    ...(input.timestamp ? { timestamp: input.timestamp } : {}),
    ...(input.templateId ? { templateId: input.templateId } : {}),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    ...(input.applyTimeWindows === false ? { applyTimeWindows: false } : {}),
  });

  if (lookup.status === 'free') {
    return { status: 'free', costUsd: 0, pricedTokens: totalTokens, totalTokens, lookup };
  }
  if (
    lookup.status !== 'priced' ||
    lookup.inputPer1M === undefined ||
    lookup.outputPer1M === undefined
  ) {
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

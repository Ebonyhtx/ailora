/**
 * ADR-0070 Tier 0: full context accounting + hysteresis thresholds.
 *
 * All token counts use one deterministic CJK/Latin-aware estimator so compaction,
 * context-status, and prompt assembly agree on the same "full ledger".
 */

export const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;
export const THREAD_CONTEXT_ASYNC_SOFT_WATER_RATIO = 0.6;
export const THREAD_CONTEXT_HIGH_WATER_RATIO = 0.75;
export const THREAD_CONTEXT_LOW_WATER_RATIO = 0.4;
export const THREAD_CONTEXT_HARD_WATER_RATIO = 0.9;
export const MAX_CONTEXT_EPISODES = 3;
export const DEFAULT_KEEP_RECENT = 8;
export const RECENT_RAW_MESSAGE_LIMIT = 60;

export type ContextLevel = 'relaxed' | 'normal' | 'crowded';

export interface ContextBudgetParts {
  readonly frozenPrefixTokens: number;
  readonly directContractTokens: number;
  readonly toolSchemaTokens: number;
  readonly episodeTokens: number;
  readonly pinnedFactTokens: number;
  readonly historyMessageTokens: number;
  readonly recalledClaimTokens: number;
  readonly memoryUpdateTokens: number;
  readonly attachmentTokens: number;
  readonly currentUserTokens: number;
}

export interface ThreadContextBudgetBreakdown extends ContextBudgetParts {
  readonly totalTokens: number;
  readonly contextWindowTokens: number;
  readonly asyncSoftWaterTokens: number;
  readonly highWaterTokens: number;
  readonly lowWaterTokens: number;
  readonly hardLimitTokens: number;
  readonly pressureRatio: number;
  readonly level: ContextLevel;
  readonly shouldCompactAsyncSoft: boolean;
  readonly shouldCompactSoft: boolean;
  readonly shouldCompactHard: boolean;
}

export interface ContextThresholds {
  readonly contextWindowTokens: number;
  readonly asyncSoftWaterTokens: number;
  readonly highWaterTokens: number;
  readonly lowWaterTokens: number;
  readonly hardLimitTokens: number;
}

/**
 * CJK/Latin-aware deterministic token estimator used for budgeting without a tokenizer dependency.
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) {
      nonAscii += 1;
    } else {
      ascii += 1;
    }
  }
  return Math.ceil(nonAscii * 1.15 + ascii / 3.8);
}

export function resolveContextThresholds(contextWindow?: number | undefined): ContextThresholds {
  const contextWindowTokens = Math.max(
    8_192,
    Math.floor(contextWindow ?? DEFAULT_MODEL_CONTEXT_WINDOW),
  );
  return {
    contextWindowTokens,
    asyncSoftWaterTokens: Math.floor(contextWindowTokens * THREAD_CONTEXT_ASYNC_SOFT_WATER_RATIO),
    highWaterTokens: Math.floor(contextWindowTokens * THREAD_CONTEXT_HIGH_WATER_RATIO),
    lowWaterTokens: Math.floor(contextWindowTokens * THREAD_CONTEXT_LOW_WATER_RATIO),
    hardLimitTokens: Math.floor(contextWindowTokens * THREAD_CONTEXT_HARD_WATER_RATIO),
  };
}

export function buildContextBudgetBreakdown(
  parts: ContextBudgetParts,
  contextWindow?: number | undefined,
): ThreadContextBudgetBreakdown {
  const thresholds = resolveContextThresholds(contextWindow);
  const totalTokens =
    Math.max(0, Math.floor(parts.frozenPrefixTokens)) +
    Math.max(0, Math.floor(parts.directContractTokens)) +
    Math.max(0, Math.floor(parts.toolSchemaTokens)) +
    Math.max(0, Math.floor(parts.episodeTokens)) +
    Math.max(0, Math.floor(parts.pinnedFactTokens)) +
    Math.max(0, Math.floor(parts.historyMessageTokens)) +
    Math.max(0, Math.floor(parts.recalledClaimTokens)) +
    Math.max(0, Math.floor(parts.memoryUpdateTokens)) +
    Math.max(0, Math.floor(parts.attachmentTokens)) +
    Math.max(0, Math.floor(parts.currentUserTokens));
  const pressureRatio =
    Math.round((totalTokens / thresholds.contextWindowTokens) * 10_000) / 10_000;
  const level: ContextLevel =
    pressureRatio < THREAD_CONTEXT_LOW_WATER_RATIO
      ? 'relaxed'
      : pressureRatio < THREAD_CONTEXT_HIGH_WATER_RATIO
        ? 'normal'
        : 'crowded';
  return {
    ...parts,
    totalTokens,
    ...thresholds,
    pressureRatio,
    level,
    shouldCompactAsyncSoft: totalTokens >= thresholds.asyncSoftWaterTokens,
    shouldCompactSoft: totalTokens >= thresholds.highWaterTokens,
    shouldCompactHard: totalTokens >= thresholds.hardLimitTokens,
  };
}

export function emptyContextBudgetParts(): ContextBudgetParts {
  return {
    frozenPrefixTokens: 0,
    directContractTokens: 0,
    toolSchemaTokens: 0,
    episodeTokens: 0,
    pinnedFactTokens: 0,
    historyMessageTokens: 0,
    recalledClaimTokens: 0,
    memoryUpdateTokens: 0,
    attachmentTokens: 0,
    currentUserTokens: 0,
  };
}

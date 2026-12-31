import type { DatabaseSync } from 'node:sqlite';
import {
  stepCountIs,
  type LanguageModelUsage,
  type ModelMessage,
  type PrepareStepFunction,
  type StopCondition,
  type ToolSet,
} from 'ai';
import { AiloraError } from '@ailora/protocol';
import {
  estimateCostUsd,
  inferModelCapabilities,
  pruneOldToolInputsAtHighWater,
} from './catalog.js';
import {
  deriveUsageScope,
  estimatePromptTextTokens,
  normalizeUsage,
  type GenerateChatRequest,
  type ModelLayer,
} from './gateway-helpers.js';
import type { ResolvedModelBinding } from './model-binding.js';
import {
  assertReasoningOutputBudget,
  minimumStepOutputTokensForBinding,
  resolveActiveThinkingBudgetTokens,
  resolveMaxOutputTokensForBinding,
  resolveTotalOutputCapForBinding,
  type OutputBudgetContext,
} from './output-budget.js';

export interface RepairCostGuard {
  readonly runId: string;
  readonly baselineRunCostUsd: number;
  readonly remainingUsd: number;
  readonly treeCostUsd: number;
}

export interface TaskBudgetGuard {
  readonly rootRunId: string;
  readonly maxCostUsd: number;
  readonly treeCostUsd: number;
}

export function findRunRootId(db: DatabaseSync, runId: string): string {
  let cursor = runId;
  const seen = new Set<string>();
  const stmt = db.prepare('SELECT parent_run_id FROM runs WHERE id = ?');
  while (!seen.has(cursor)) {
    seen.add(cursor);
    const row = stmt.get(cursor) as { parent_run_id: string | null } | undefined;
    if (!row?.parent_run_id) return cursor;
    cursor = row.parent_run_id;
  }
  return cursor;
}

export function getRepairWindowCostUsd(
  db: DatabaseSync,
  rootRunId: string,
  excludedRunIds: readonly string[],
): number {
  const excluded = new Set(excludedRunIds);
  const rows = db
    .prepare(
      `WITH RECURSIVE run_tree(id) AS (
         SELECT ?
         UNION ALL
         SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
       )
       SELECT run_id, COALESCE(SUM(cost_usd), 0) AS cost FROM model_usage
       WHERE run_id IN (SELECT id FROM run_tree)
       GROUP BY run_id`,
    )
    .all(rootRunId) as Array<{ run_id: string; cost: number }>;
  let total = 0;
  for (const row of rows) {
    if (excluded.has(row.run_id)) continue;
    if (typeof row.cost === 'number' && Number.isFinite(row.cost)) total += row.cost;
  }
  return total;
}

export const WARM_CACHE_PREFIX_CONSERVATIVE_RATIO = 0.75;
export const MIN_CACHEABLE_PREFIX_TOKENS = 1_024;

/**
 * Character-based upper-bound token estimate for serialized prompt/tool payloads using Ailora's
 * CJK/Latin-aware `estimatePromptTextTokens` estimator (avoiding `Buffer.byteLength`'s 3–5×
 * UTF-8 inflation on CJK text). Real `model_usage` accumulation remains the final hard gate
 * whenever `max_cost_usd > 0`.
 */
export function estimatePayloadTokensUpperBound(payload: unknown, overheadTokens = 256): number {
  const overhead = Math.max(0, Math.floor(overheadTokens));
  if (payload === undefined || payload === null) return overhead;
  try {
    const serialized = typeof payload === 'string' ? payload : (JSON.stringify(payload) ?? '');
    return estimatePromptTextTokens(serialized) + overhead;
  } catch {
    return 16_384;
  }
}

export function readRepairCostGuard(
  db: DatabaseSync,
  runId: string | undefined,
): RepairCostGuard | null {
  if (!runId) return null;
  const rootId = findRunRootId(db, runId);
  const candidates = rootId === runId ? [rootId] : [rootId, runId];
  for (const guardRunId of candidates) {
    const guardRow = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'repair_cost_guard'")
      .get(guardRunId) as { value_json: string } | undefined;
    if (!guardRow) continue;
    try {
      const guard = JSON.parse(guardRow.value_json) as {
        baseline_run_cost_usd?: unknown;
        remaining_usd?: unknown;
        excluded_run_ids?: unknown;
      };
      // Explicit `null`, non-finite, or `<= 0` repair cost guards denote unlimited budget
      // (matching `readTaskBudgetGuard`'s `max_cost_usd <= 0` convention); never coerce `null`
      // to `$0` and abort the run. Finite positive `> 0` caps remain strictly enforced.
      if (
        typeof guard.remaining_usd !== 'number' ||
        !Number.isFinite(guard.remaining_usd) ||
        guard.remaining_usd <= 0
      ) {
        continue;
      }
      const baselineRunCostUsd =
        typeof guard.baseline_run_cost_usd === 'number' &&
        Number.isFinite(guard.baseline_run_cost_usd)
          ? guard.baseline_run_cost_usd
          : 0;
      const remainingUsd = guard.remaining_usd;
      const excludedRunIds = Array.isArray(guard.excluded_run_ids)
        ? guard.excluded_run_ids.filter((id): id is string => typeof id === 'string')
        : [];
      // Pre-existing concurrent siblings are excluded from this repair's cost accounting;
      // they must not inherit the repair budget cap or fail with retry_budget_exceeded.
      if (excludedRunIds.includes(runId)) continue;
      return {
        runId: guardRunId,
        baselineRunCostUsd,
        remainingUsd,
        treeCostUsd: getRepairWindowCostUsd(db, guardRunId, excludedRunIds),
      };
    } catch {
      // malformed guard never crashes the model call; normal run budget still applies
    }
  }
  return null;
}

export function throwRetryBudgetExceeded(
  traceId: string,
  runId: string,
  spentSinceRepairUsd: number,
  remainingUsd: number,
): never {
  throw new AiloraError('ERR_CONFLICT', `Repair retry budget exhausted for run "${runId}"`, {
    traceId,
    details: {
      reason: 'retry_budget_exceeded',
      spent_since_repair_usd: Math.max(0, spentSinceRepairUsd),
      remaining_usd: remainingUsd,
    },
  });
}

export function throwSubtreeBudgetExceeded(
  traceId: string,
  runId: string,
  rootRunId: string,
  spentUsd: number,
  maxCostUsd: number,
): never {
  throw new AiloraError(
    'ERR_CONFLICT',
    `Task subtree cost budget exceeded for run "${runId}" ($${spentUsd.toFixed(4)} / $${maxCostUsd.toFixed(4)})`,
    {
      traceId,
      details: {
        reason: 'run_budget_exceeded',
        scope: 'task_subtree',
        root_run_id: rootRunId,
        spent_usd: spentUsd,
        max_cost_usd: maxCostUsd,
      },
    },
  );
}

/**
 * Ordinary runs use their parent lineage root. A root-sibling Clean-Room Evaluator run
 * resolves back to the subject task root so its spend is counted against the same task
 * max_cost_usd hard gate as worker/repair calls.
 */
export function resolveTaskRootForBudget(db: DatabaseSync, runId: string): string {
  const rootId = findRunRootId(db, runId);
  const row = db.prepare('SELECT agent_role, parent_run_id FROM runs WHERE id = ?').get(rootId) as
    { agent_role: string | null; parent_run_id: string | null } | undefined;
  if (!row || row.parent_run_id) return rootId;
  if (row.agent_role === 'verifier') {
    const metaRow = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(rootId) as { value_json: string } | undefined;
    if (metaRow) {
      try {
        const meta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
        const explicitRoot = meta['evaluator_task_root_run_id'];
        if (typeof explicitRoot === 'string' && explicitRoot.length > 0) {
          return findRunRootId(db, explicitRoot);
        }
        const subjectRunId = meta['subject_run_id'];
        if (typeof subjectRunId === 'string' && subjectRunId.length > 0) {
          return findRunRootId(db, subjectRunId);
        }
      } catch {
        // malformed task meta falls back to the run's own root
      }
    }
  }
  return rootId;
}

export function getTaskCostSetUsd(
  db: DatabaseSync,
  rootRunId: string,
  excludedRunIds: readonly string[] = [],
): number {
  const excluded = new Set(excludedRunIds);
  const rows = db
    .prepare(
      `WITH RECURSIVE task_tree(id) AS (
         SELECT ?
         UNION ALL
         SELECT r.id FROM runs r JOIN task_tree t ON r.parent_run_id = t.id
       ),
       cost_runs(id) AS (
         SELECT id FROM task_tree
         UNION
         SELECT rc.run_id
         FROM run_context rc
         JOIN runs r ON r.id = rc.run_id
         WHERE rc.key = 'task_meta'
           AND r.agent_role = 'verifier'
           AND json_valid(rc.value_json)
           AND (
             json_extract(rc.value_json, '$.evaluator_task_root_run_id') = ?
             OR json_extract(rc.value_json, '$.subject_run_id') IN (SELECT id FROM task_tree)
           )
       )
       SELECT run_id, COALESCE(SUM(cost_usd), 0) AS cost FROM model_usage
       WHERE run_id IN (SELECT id FROM cost_runs)
       GROUP BY run_id`,
    )
    .all(rootRunId, rootRunId) as Array<{ run_id: string; cost: number }>;
  let total = 0;
  for (const row of rows) {
    if (excluded.has(row.run_id)) continue;
    if (typeof row.cost === 'number' && Number.isFinite(row.cost)) total += row.cost;
  }
  return total;
}

/** Recursive subtree SUM(model_usage.cost_usd) against the task root run's max_cost_usd. */
export function readTaskBudgetGuard(
  db: DatabaseSync,
  runId: string | undefined,
): TaskBudgetGuard | null {
  if (!runId) return null;
  const rootRunId = resolveTaskRootForBudget(db, runId);
  const row = db.prepare('SELECT max_cost_usd FROM runs WHERE id = ?').get(rootRunId) as
    { max_cost_usd: number } | undefined;
  if (!row || !(row.max_cost_usd > 0)) return null;
  return {
    rootRunId,
    maxCostUsd: row.max_cost_usd,
    treeCostUsd: getTaskCostSetUsd(db, rootRunId),
  };
}

export function assertRunBudgetAvailable(
  db: DatabaseSync,
  runId: string | undefined,
  traceId: string,
): void {
  if (!runId) return;
  const run = db.prepare('SELECT max_cost_usd FROM runs WHERE id = ?').get(runId) as
    { max_cost_usd: number } | undefined;
  if (!run) return;

  const spentRow = db
    .prepare('SELECT total_cost_usd FROM v_run_cost WHERE run_id = ?')
    .get(runId) as { total_cost_usd: number } | undefined;
  if (run.max_cost_usd > 0 && spentRow && spentRow.total_cost_usd >= run.max_cost_usd) {
    throw new AiloraError(
      'ERR_CONFLICT',
      `Run "${runId}" cost budget exceeded ($${spentRow.total_cost_usd.toFixed(4)} / $${run.max_cost_usd.toFixed(4)})`,
      {
        traceId,
        details: {
          reason: 'run_budget_exceeded',
          spent_usd: spentRow.total_cost_usd,
          max_cost_usd: run.max_cost_usd,
        },
      },
    );
  }
  const taskGuard = readTaskBudgetGuard(db, runId);
  if (taskGuard && taskGuard.treeCostUsd >= taskGuard.maxCostUsd - 1e-9) {
    throwSubtreeBudgetExceeded(
      traceId,
      runId,
      taskGuard.rootRunId,
      taskGuard.treeCostUsd,
      taskGuard.maxCostUsd,
    );
  }
  const guard = readRepairCostGuard(db, runId);
  if (guard) {
    const spentSinceRepair = Math.max(0, guard.treeCostUsd - guard.baselineRunCostUsd);
    if (guard.remainingUsd <= 1e-9 || spentSinceRepair >= guard.remainingUsd - 1e-9) {
      throwRetryBudgetExceeded(traceId, runId, spentSinceRepair, guard.remainingUsd);
    }
  }
}

export function buildStepExecutionControls(
  db: DatabaseSync,
  params: {
    readonly req: GenerateChatRequest;
    readonly binding: ResolvedModelBinding;
    readonly layer: ModelLayer;
    readonly providerOptions: Record<string, Record<string, unknown>> | undefined;
    readonly hinted: {
      readonly system: string | undefined;
      readonly messages: ModelMessage[] | undefined;
    };
    readonly sortedTools: ToolSet | undefined;
  },
): {
  readonly initialMaxOutputTokens: number;
  readonly stopConditions: Array<StopCondition<ToolSet>>;
  readonly prepareStep: PrepareStepFunction<ToolSet> | undefined;
} {
  const { req, binding, layer, providerOptions, hinted, sortedTools } = params;
  const candidate = binding.candidate;
  const usageScope = deriveUsageScope(req, layer);
  const outputBudgetContext: OutputBudgetContext = {
    scenario: req.scenario ?? binding.scenario,
    layer,
    usageScope,
    providerOptions,
  };
  const configuredMaxOutputTokens = resolveMaxOutputTokensForBinding(
    binding,
    req.maxOutputTokens,
    outputBudgetContext,
  );
  const { budgetTokens: activeThinkingBudget, addedByAnthropicSdk } =
    resolveActiveThinkingBudgetTokens(binding, providerOptions);
  const outputCap = resolveTotalOutputCapForBinding(
    binding,
    req.maxTotalOutputTokens,
    sortedTools !== undefined ? (req.maxSteps ?? 6) : 1,
  );
  const minimumStepOutputTokens = minimumStepOutputTokensForBinding(
    binding,
    req.maxOutputTokens,
    req.maxTotalOutputTokens,
    outputBudgetContext,
  );
  const inferredMeta = inferModelCapabilities(candidate);
  const inferredContextWindow = inferredMeta.contextWindow;
  const promptCachingEnabled =
    candidate.capabilities?.promptCaching === false
      ? false
      : inferredMeta.capabilities.promptCaching === true ||
        (candidate.cacheReadCostPer1M !== undefined &&
          candidate.cacheReadCostPer1M >= 0 &&
          candidate.cacheReadCostPer1M < candidate.inputCostPer1M);
  const repairGuard = readRepairCostGuard(db, req.runId);
  const repairSpentBefore = repairGuard
    ? Math.max(0, repairGuard.treeCostUsd - repairGuard.baselineRunCostUsd)
    : 0;
  const taskGuard = readTaskBudgetGuard(db, req.runId);
  const taskSpentBefore = taskGuard?.treeCostUsd ?? 0;

  const estimateInputCostUsd = (inputTokens: number, cachedPrefixTokens = 0): number => {
    const totalInput = Math.max(0, Math.ceil(inputTokens));
    const cacheRead = promptCachingEnabled
      ? Math.min(totalInput, Math.max(0, Math.floor(cachedPrefixTokens)))
      : 0;
    return estimateCostUsd(candidate, {
      inputTokens: totalInput,
      outputTokens: 0,
      cacheReadTokens: cacheRead,
      timestamp: new Date().toISOString(),
    });
  };
  const outputPricePerToken =
    estimateCostUsd(candidate, {
      inputTokens: 0,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      timestamp: new Date().toISOString(),
    }) / 1_000_000;
  const affordableOutputTokens = (
    remainingUsd: number,
    promptTokensUpperBound: number,
    cachedPrefixTokens = 0,
  ): number => {
    if (remainingUsd <= 1e-9) return 0;
    if (!(outputPricePerToken > 0)) return Number.POSITIVE_INFINITY;
    const inputCost = estimateInputCostUsd(promptTokensUpperBound, cachedPrefixTokens);
    const available = remainingUsd - inputCost - 1e-9;
    if (available <= 0) return 0;
    // Leave one token of price-rounding margin; fail closed instead of forcing a call
    // that cannot fit even one output token.
    const tokens = Math.floor(available / outputPricePerToken) - 1;
    return tokens >= 1 ? tokens : 0;
  };
  const estimatePromptBudget = (input: {
    readonly instructions: unknown;
    readonly prompt?: string | undefined;
    readonly messages: readonly ModelMessage[];
    readonly tools?: ToolSet | undefined;
    readonly warm: boolean;
    readonly observedCacheReadTokens?: number | undefined;
  }): { readonly totalTokens: number; readonly cachedPrefixTokens: number } => {
    const staticPrefixTokens =
      (input.instructions !== undefined && input.instructions !== null && input.instructions !== ''
        ? estimatePayloadTokensUpperBound(input.instructions, 0)
        : 0) + (input.tools ? estimatePayloadTokensUpperBound(input.tools, 0) : 0);
    const priorMessages = input.messages.length > 1 ? input.messages.slice(0, -1) : [];
    const trailingMessage =
      input.messages.length > 0 ? input.messages[input.messages.length - 1] : undefined;
    const priorMessagesTokens =
      priorMessages.length > 0 ? estimatePayloadTokensUpperBound(priorMessages, 0) : 0;
    const trailingTokens =
      (trailingMessage !== undefined ? estimatePayloadTokensUpperBound(trailingMessage, 0) : 0) +
      (input.prompt ? estimatePayloadTokensUpperBound(input.prompt, 0) : 0);
    const totalTokens = staticPrefixTokens + priorMessagesTokens + trailingTokens + 256;
    const cacheablePrefixTokens = staticPrefixTokens + priorMessagesTokens;
    const observedCacheRead = Math.max(0, Math.floor(input.observedCacheReadTokens ?? 0));
    const cachedPrefixTokens =
      promptCachingEnabled && input.warm && cacheablePrefixTokens >= MIN_CACHEABLE_PREFIX_TOKENS
        ? Math.max(
            observedCacheRead,
            Math.floor(cacheablePrefixTokens * WARM_CACHE_PREFIX_CONSERVATIVE_RATIO),
          )
        : observedCacheRead;
    return { totalTokens, cachedPrefixTokens };
  };
  const totalOutputTokens = (
    steps: ReadonlyArray<{ readonly usage: LanguageModelUsage }>,
  ): number => steps.reduce((sum, step) => sum + normalizeUsage(step.usage).outputTokens, 0);
  const stepsCostUsd = (steps: ReadonlyArray<{ readonly usage: LanguageModelUsage }>): number => {
    let total = 0;
    for (const step of steps) {
      const tokens = normalizeUsage(step.usage);
      total += estimateCostUsd(candidate, {
        ...tokens,
        timestamp: new Date().toISOString(),
      });
    }
    return total;
  };
  const toSdkStepTokens = (totalAllowance: number): number =>
    addedByAnthropicSdk ? totalAllowance - activeThinkingBudget : totalAllowance;

  let initialMaxOutputTokens = configuredMaxOutputTokens;
  if (outputCap !== undefined) {
    initialMaxOutputTokens = Math.min(initialMaxOutputTokens, toSdkStepTokens(outputCap));
  }
  let cachedInitialPromptBudget:
    { readonly totalTokens: number; readonly cachedPrefixTokens: number } | undefined;
  const getInitialPromptBudget = () => {
    if (!cachedInitialPromptBudget) {
      const initialMessages = hinted.messages ?? req.messages ?? [];
      const priorSlice = initialMessages.length > 1 ? initialMessages.slice(0, -1) : [];
      const hasWarmHistory =
        taskSpentBefore > 0 ||
        repairSpentBefore > 0 ||
        priorSlice.some((m) => m.role === 'assistant' || m.role === 'tool');
      cachedInitialPromptBudget = estimatePromptBudget({
        instructions: hinted.system ?? req.system ?? '',
        prompt: req.prompt ?? '',
        messages: initialMessages,
        tools: sortedTools,
        warm: hasWarmHistory,
      });
    }
    return cachedInitialPromptBudget;
  };
  if (repairGuard) {
    const remainingBudget = repairGuard.remainingUsd - repairSpentBefore;
    if (remainingBudget <= 1e-9) {
      throwRetryBudgetExceeded(
        req.traceId,
        req.runId ?? '',
        repairSpentBefore,
        repairGuard.remainingUsd,
      );
    }
    const { totalTokens, cachedPrefixTokens } = getInitialPromptBudget();
    const affordable = affordableOutputTokens(remainingBudget, totalTokens, cachedPrefixTokens);
    if (affordable <= 0) {
      throwRetryBudgetExceeded(
        req.traceId,
        req.runId ?? '',
        repairSpentBefore,
        repairGuard.remainingUsd,
      );
    }
    initialMaxOutputTokens = Math.min(initialMaxOutputTokens, toSdkStepTokens(affordable));
  }
  if (taskGuard) {
    const remainingBudget = taskGuard.maxCostUsd - taskSpentBefore;
    if (remainingBudget <= 1e-9) {
      throwSubtreeBudgetExceeded(
        req.traceId,
        req.runId ?? '',
        taskGuard.rootRunId,
        taskSpentBefore,
        taskGuard.maxCostUsd,
      );
    }
    const { totalTokens, cachedPrefixTokens } = getInitialPromptBudget();
    const affordable = affordableOutputTokens(remainingBudget, totalTokens, cachedPrefixTokens);
    if (affordable <= 0) {
      throwSubtreeBudgetExceeded(
        req.traceId,
        req.runId ?? '',
        taskGuard.rootRunId,
        taskSpentBefore,
        taskGuard.maxCostUsd,
      );
    }
    initialMaxOutputTokens = Math.min(initialMaxOutputTokens, toSdkStepTokens(affordable));
  }

  const stopConditions: Array<StopCondition<ToolSet>> = [stepCountIs(req.maxSteps ?? 6)];
  if (outputCap !== undefined) {
    stopConditions.push(({ steps }) => totalOutputTokens(steps) >= outputCap);
  }
  if (req.stopWhenToolNames && req.stopWhenToolNames.length > 0) {
    const stopToolNames = new Set(req.stopWhenToolNames);
    stopConditions.push(({ steps }) => {
      const lastStep = steps[steps.length - 1];
      return Boolean(lastStep?.toolCalls?.some((call) => stopToolNames.has(call.toolName)));
    });
  }
  if (req.stopWhen) {
    const predicate = req.stopWhen;
    stopConditions.push(() => Boolean(predicate()));
  }
  const estimateNextStepInputCostUsd = (lastStep: {
    readonly usage: LanguageModelUsage;
    readonly toolResults?: unknown;
  }): number => {
    const lastUsage = normalizeUsage(lastStep.usage);
    const toolResultTokens = estimatePayloadTokensUpperBound(lastStep.toolResults ?? [], 0);
    const nextInputUpper = lastUsage.inputTokens + lastUsage.outputTokens + toolResultTokens + 128;
    const warmCachedPrefix =
      promptCachingEnabled && lastUsage.inputTokens >= MIN_CACHEABLE_PREFIX_TOKENS
        ? Math.max(
            lastUsage.cacheReadTokens,
            Math.floor(lastUsage.inputTokens * WARM_CACHE_PREFIX_CONSERVATIVE_RATIO),
          )
        : lastUsage.cacheReadTokens;
    return estimateInputCostUsd(nextInputUpper, warmCachedPrefix);
  };
  if (repairGuard) {
    stopConditions.push(({ steps }) => {
      const spent = repairSpentBefore + stepsCostUsd(steps);
      const remaining = repairGuard.remainingUsd - spent;
      if (remaining <= 1e-9) return true;
      const lastStep = steps[steps.length - 1];
      if (!lastStep) return false;
      const nextInputCost = estimateNextStepInputCostUsd(lastStep);
      return remaining <= nextInputCost + outputPricePerToken + 1e-9;
    });
  }
  if (taskGuard) {
    stopConditions.push(({ steps }) => {
      const spent = taskSpentBefore + stepsCostUsd(steps);
      const remaining = taskGuard.maxCostUsd - spent;
      if (remaining <= 1e-9) return true;
      const lastStep = steps[steps.length - 1];
      if (!lastStep) return false;
      const nextInputCost = estimateNextStepInputCostUsd(lastStep);
      return remaining <= nextInputCost + outputPricePerToken + 1e-9;
    });
  }

  const prepareStep: PrepareStepFunction<ToolSet> | undefined =
    sortedTools !== undefined || outputCap !== undefined || repairGuard || taskGuard
      ? ({ steps, messages, instructions }) => {
          let stepMaxOutputTokens = configuredMaxOutputTokens;
          let capActive = false;
          const applyStepCap = (cap: number): void => {
            capActive = true;
            stepMaxOutputTokens = Math.min(stepMaxOutputTokens, cap);
          };
          if (outputCap !== undefined) {
            applyStepCap(toSdkStepTokens(outputCap - totalOutputTokens(steps)));
          }
          let cachedStepPromptBudget:
            { readonly totalTokens: number; readonly cachedPrefixTokens: number } | undefined;
          const getStepPromptBudget = () => {
            if (!cachedStepPromptBudget) {
              const lastStep = steps[steps.length - 1];
              const lastUsage = lastStep ? normalizeUsage(lastStep.usage) : undefined;
              const typedMessages = messages as readonly ModelMessage[];
              const priorSlice = typedMessages.length > 1 ? typedMessages.slice(0, -1) : [];
              const warm =
                steps.length > 0 ||
                taskSpentBefore > 0 ||
                repairSpentBefore > 0 ||
                priorSlice.some((m) => m.role === 'assistant' || m.role === 'tool');
              cachedStepPromptBudget = estimatePromptBudget({
                instructions: instructions ?? null,
                messages: typedMessages,
                tools: sortedTools,
                warm,
                observedCacheReadTokens: lastUsage?.cacheReadTokens,
              });
            }
            return cachedStepPromptBudget;
          };
          if (repairGuard) {
            const spent = repairSpentBefore + stepsCostUsd(steps);
            const remainingBudget = repairGuard.remainingUsd - spent;
            if (remainingBudget <= 1e-9) {
              applyStepCap(0);
            } else {
              const { totalTokens, cachedPrefixTokens } = getStepPromptBudget();
              applyStepCap(
                toSdkStepTokens(
                  affordableOutputTokens(remainingBudget, totalTokens, cachedPrefixTokens),
                ),
              );
            }
          }
          if (taskGuard) {
            const spent = taskSpentBefore + stepsCostUsd(steps);
            const remainingBudget = taskGuard.maxCostUsd - spent;
            if (remainingBudget <= 1e-9) {
              applyStepCap(0);
            } else {
              const { totalTokens, cachedPrefixTokens } = getStepPromptBudget();
              applyStepCap(
                toSdkStepTokens(
                  affordableOutputTokens(remainingBudget, totalTokens, cachedPrefixTokens),
                ),
              );
            }
          }
          if (capActive) {
            if (
              binding.outputPolicy.reasoningEnabled &&
              stepMaxOutputTokens < minimumStepOutputTokens
            ) {
              throw new AiloraError(
                'ERR_LLM_OUTPUT_BUDGET',
                `Remaining output budget ${stepMaxOutputTokens} cannot fit reasoning level "${binding.reasoningLevel}" (minimum ${minimumStepOutputTokens} tokens per step)`,
                {
                  details: {
                    model: candidate.modelId,
                    reasoningLevel: binding.reasoningLevel,
                    remainingOutputTokens: stepMaxOutputTokens,
                    minimumOutputTokens: minimumStepOutputTokens,
                  },
                },
              );
            }
            stepMaxOutputTokens = Math.max(1, Math.floor(stepMaxOutputTokens));
          }
          // ADR-0116 K2.1: keep hot-path multi-step tool loops strictly append-only;
          // only prune old completed tool inputs outside a >=40k protected tail when
          // estimated prompt tokens exceed 70% of contextWindow and >=20k are reclaimable.
          const prunedMessages = pruneOldToolInputsAtHighWater(messages as ModelMessage[], {
            contextWindow: inferredContextWindow,
            instructions,
          });
          const messagesChanged = prunedMessages !== messages;
          if (!capActive && !messagesChanged) return {};
          return {
            ...(capActive ? { maxOutputTokens: stepMaxOutputTokens } : {}),
            ...(messagesChanged ? { messages: prunedMessages } : {}),
          };
        }
      : undefined;

  assertReasoningOutputBudget({
    binding,
    providerOptions,
    maxOutputTokens: initialMaxOutputTokens,
    requestedMaxOutputTokens: req.maxOutputTokens,
    visibleOutputCap: req.maxTotalOutputTokens,
  });

  return {
    initialMaxOutputTokens: Math.max(1, Math.floor(initialMaxOutputTokens)),
    stopConditions,
    prepareStep,
  };
}

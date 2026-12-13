import type { ModelOptionRule, RuleTier } from './types.js';

export const RULE_TIER_ORDER: readonly RuleTier[] = [
  'builtinProviderModelRules',
  'templateModelRules',
  'providerSiteRules',
  'modelApiRules',
  'modelRules',
];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Standard RFC 7396 JSON Merge Patch.
 * `null` values in `patch` delete the target key; nested plain objects merge recursively;
 * arrays and scalars replace the target value wholesale.
 */
export function applyMergePatch(
  target: Record<string, unknown>,
  patch: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target };

  for (const [key, patchValue] of Object.entries(patch)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    if (patchValue === null) {
      delete result[key];
      continue;
    }
    const existing = result[key];
    if (isPlainRecord(patchValue)) {
      const baseChild = isPlainRecord(existing) ? existing : {};
      result[key] = applyMergePatch(baseChild, patchValue);
    } else if (Array.isArray(patchValue)) {
      result[key] = [...patchValue];
    } else {
      result[key] = patchValue;
    }
  }

  return result;
}

function collectLeafEntries(
  obj: Readonly<Record<string, unknown>>,
  prefix = '',
): Array<{ readonly path: string; readonly value: unknown }> {
  const out: Array<{ readonly path: string; readonly value: unknown }> = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (isPlainRecord(v)) {
      out.push(...collectLeafEntries(v, path));
    } else {
      out.push({ path, value: v });
    }
  }
  return out;
}

export interface RuleConflict {
  readonly tier: RuleTier;
  readonly path: string;
  readonly ruleA: string;
  readonly ruleB: string;
}

/**
 * Detects conflicting leaf writes among matched rules sharing the same tier and priority.
 * Fails closed when contradictory rules exist at identical specificity.
 */
export function detectRuleConflicts(
  matchedRules: readonly ModelOptionRule[],
): readonly RuleConflict[] {
  const seen = new Map<string, { readonly ruleId: string; readonly serialized: string }>();
  const conflicts: RuleConflict[] = [];

  for (const rule of matchedRules) {
    const prio = rule.priority ?? 0;
    for (const leaf of collectLeafEntries(rule.mergePatch)) {
      const key = `${rule.tier}|${prio}|${leaf.path}`;
      const serialized = JSON.stringify(leaf.value);
      const prev = seen.get(key);
      if (prev && prev.serialized !== serialized) {
        conflicts.push({
          tier: rule.tier,
          path: leaf.path,
          ruleA: prev.ruleId,
          ruleB: rule.id,
        });
      } else if (!prev) {
        seen.set(key, { ruleId: rule.id, serialized });
      }
    }
  }

  return conflicts;
}

/**
 * Composes matched rules in strict 5-tier ascending specificity order
 * (`builtinProviderModelRules` lowest -> `modelRules` highest).
 */
export function composeMatchedRulePatches(
  matchedRules: readonly ModelOptionRule[],
  options: { readonly throwOnSameTierConflict?: boolean | undefined } = {},
): Record<string, unknown> {
  if (options.throwOnSameTierConflict) {
    const conflicts = detectRuleConflicts(matchedRules);
    if (conflicts.length > 0) {
      const first = conflicts[0]!;
      throw new Error(
        `Conflicting model option rules in tier "${first.tier}" on path "${first.path}": ${first.ruleA} vs ${first.ruleB}`,
      );
    }
  }

  const ordered = [...matchedRules].sort((a, b) => {
    const tierDiff = RULE_TIER_ORDER.indexOf(a.tier) - RULE_TIER_ORDER.indexOf(b.tier);
    if (tierDiff !== 0) return tierDiff;
    const prioDiff = (a.priority ?? 0) - (b.priority ?? 0);
    if (prioDiff !== 0) return prioDiff;
    return a.id.localeCompare(b.id);
  });

  let acc: Record<string, unknown> = {};
  for (const rule of ordered) {
    acc = applyMergePatch(acc, rule.mergePatch);
  }
  return acc;
}

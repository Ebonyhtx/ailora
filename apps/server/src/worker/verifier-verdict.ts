import type { VerificationVerdict } from '@ailora/protocol';
import { projectModelText } from '../llm/projection.js';

export const VERIFIER_VERDICT_MAX_ITEMS = 16;
export const VERIFIER_VERDICT_MAX_ITEM_CHARS = 500;

export interface StrictVerifierVerdict {
  readonly verdict: VerificationVerdict;
  readonly reasons: readonly string[];
  readonly required_changes: readonly string[];
}

const VERDICTS: ReadonlySet<string> = new Set(['pass', 'needs_fix', 'reject', 'unavailable']);
const REQUIRED_KEYS = ['verdict', 'reasons', 'required_changes'] as const;

function boundedStrings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    out.push(entry.slice(0, VERIFIER_VERDICT_MAX_ITEM_CHARS));
  }
  return out.slice(0, VERIFIER_VERDICT_MAX_ITEMS);
}

/**
 * Shared strict verifier-verdict parser (ADR-0069; temporary until Phase 3 replaces the old
 * verifier loop). Accepts ONLY a bare JSON object with exactly
 * `{"verdict":"pass|needs_fix|reject|unavailable","reasons":[],"required_changes":[]}`.
 * Markdown fences, prose prefixes/suffixes, result aliases, extra/missing keys, and
 * non-string list entries are rejected. Item counts/strings are bounded deterministically.
 */
export function parseVerifierVerdictStrict(raw: string): StrictVerifierVerdict | null {
  if (typeof raw !== 'string') return null;
  const projected = projectModelText(raw).trim();
  if (!projected.startsWith('{') || !projected.endsWith('}')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(projected);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.length !== REQUIRED_KEYS.length ||
    !REQUIRED_KEYS.every((key) => Object.prototype.hasOwnProperty.call(obj, key))
  ) {
    return null;
  }
  const verdictRaw = obj['verdict'];
  if (typeof verdictRaw !== 'string' || !VERDICTS.has(verdictRaw)) return null;
  const reasons = boundedStrings(obj['reasons']);
  if (!reasons) return null;
  const requiredChanges = boundedStrings(obj['required_changes']);
  if (!requiredChanges) return null;
  return {
    verdict: verdictRaw as VerificationVerdict,
    reasons,
    required_changes: requiredChanges,
  };
}

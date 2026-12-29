import type { DatabaseSync } from 'node:sqlite';
import {
  SubmitVerdictSchema,
  type EvaluatorEvidenceLedgerEntry,
  type SubmitVerdict,
  type VerificationVerdict,
} from '@ailora/protocol';
import type { EvaluatorEvidenceLedger } from './evidence.js';

export const EVALUATOR_VERDICT_CONTEXT_KEY = 'evaluator_verdict_v1';

export interface EvaluatorVerdictSummary {
  readonly verdict: VerificationVerdict;
  readonly reasons: readonly string[];
  readonly evidence_refs: readonly string[];
  readonly required_changes: readonly string[];
  readonly criteria: readonly {
    readonly criterion_id?: string | undefined;
    readonly criterion: string;
    readonly status: 'satisfied' | 'failed' | 'not_verifiable' | 'not_applicable';
    readonly evidence_refs: readonly string[];
  }[];
  readonly unavailable_reason?: string | undefined;
  readonly verifier_profile: 'evaluator:clean-room';
}

export type VerdictValidationResult =
  | { readonly ok: true; readonly verdict: EvaluatorVerdictSummary }
  | {
      readonly ok: false;
      readonly errorCode: 'ERR_EVIDENCE_INVALID' | 'ERR_VERDICT_INVALID';
      readonly invalidRefs: readonly string[];
      readonly message: string;
      readonly guidance: string;
    };

/**
 * ADR-0113 zero-list structural evidence mapping: replaces legacy bilingual prose regex
 * heuristics with structural artifact-kind requirements. Renderable UI/HTML artifacts require
 * live browser evidence (`verify_browser`) to pass; non-UI artifacts accept any usable ledger
 * evidence ref produced in this evaluator session.
 */
export function evaluatorCriterionEvidenceGroups(
  _criterion: string,
  uiArtifact = false,
): readonly (readonly string[])[] {
  return uiArtifact ? [['verify_browser']] : [];
}

function normalizeCriterionText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function evidenceUsableForPass(entry: EvaluatorEvidenceLedgerEntry | undefined): boolean {
  if (!entry) return false;
  if (entry.availability === 'unavailable') return false;
  if (
    entry.kind === 'inspect_image' &&
    entry.availability !== undefined &&
    entry.availability !== 'full'
  ) {
    return false;
  }
  if (entry.ok === false) return false;
  if (entry.failure_flags && entry.failure_flags.length > 0) return false;
  return true;
}

export interface VerdictValidationOptions {
  readonly uiArtifact?: boolean | undefined;
}

export function validateSubmitVerdict(
  rawInput: unknown,
  ledger: EvaluatorEvidenceLedger,
  expectedCriteria?: readonly string[],
  options?: VerdictValidationOptions,
): VerdictValidationResult {
  const parsed = SubmitVerdictSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      errorCode: 'ERR_VERDICT_INVALID',
      invalidRefs: [],
      message: parsed.error.issues
        .map((issue) => issue.message)
        .join('; ')
        .slice(0, 300),
      guidance: 'Call submit_verdict again with the structured schema fields.',
    };
  }
  const input: SubmitVerdict = parsed.data;
  const normalizedExpected = (expectedCriteria ?? [])
    .map(normalizeCriterionText)
    .filter((criterion) => criterion.length > 0);
  const packetHasNoCriteria = expectedCriteria !== undefined && normalizedExpected.length === 0;
  if (packetHasNoCriteria && input.criteria.length > 0) {
    return {
      ok: false,
      errorCode: 'ERR_VERDICT_INVALID',
      invalidRefs: [],
      message: 'Packet has no objective criteria; do not invent criteria.',
      guidance: 'Submit an empty criteria list (criteria: []) instead of inventing criteria.',
    };
  }
  const matchedExpected: Array<{ readonly id: string; readonly text: string } | undefined> = [];
  if (normalizedExpected.length > 0) {
    const expectedEntries = normalizedExpected.map((text, index) => ({
      id: `c${index + 1}`,
      text,
    }));
    const allowedById = new Map<string, { readonly id: string; readonly text: string }>();
    const allowedByText = new Map<string, { readonly id: string; readonly text: string }>();
    for (const entry of expectedEntries) {
      allowedById.set(entry.id.toLowerCase(), entry);
      if (!allowedByText.has(entry.text)) {
        allowedByText.set(entry.text, entry);
      }
    }
    const seenIds = new Set<string>();
    for (const criterion of input.criteria) {
      const normalizedId = criterion.criterion_id?.trim().toLowerCase();
      const matchedById = normalizedId ? allowedById.get(normalizedId) : undefined;
      const normalizedText = normalizeCriterionText(criterion.criterion);
      const matched = matchedById ?? allowedByText.get(normalizedText);
      if (!matched) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: `Criterion "${criterion.criterion.slice(0, 120)}" is not in the evaluation packet.`,
          guidance:
            'Match each packet criterion by its criterion_id (c1, c2, ...) or exact packet criterion text; do not invent criteria.',
        };
      }
      if (seenIds.has(matched.id)) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: `Criterion "${matched.id}" ("${matched.text.slice(0, 100)}") is duplicated.`,
          guidance: 'Report each packet criterion exactly once.',
        };
      }
      seenIds.add(matched.id);
      matchedExpected.push(matched);
    }
    const missing = expectedEntries.filter((entry) => !seenIds.has(entry.id));
    if (missing.length > 0) {
      return {
        ok: false,
        errorCode: 'ERR_VERDICT_INVALID',
        invalidRefs: [],
        message: `Missing packet criteria: ${missing
          .slice(0, 3)
          .map((entry) => `${entry.id}: ${entry.text}`)
          .join('; ')
          .slice(0, 280)}`,
        guidance:
          'Include every packet criterion (by criterion_id or exact text) with an honest status before submitting a verdict.',
      };
    }
  }
  const allRefs = new Set<string>([...input.evidence_refs]);
  for (const criterion of input.criteria) {
    for (const ref of criterion.evidence_refs) allRefs.add(ref);
  }
  const validation = ledger.validateRefs([...allRefs]);
  if (!validation.ok) {
    return {
      ok: false,
      errorCode: 'ERR_EVIDENCE_INVALID',
      invalidRefs: validation.invalidRefs,
      message: 'One or more evidence_ref values are unknown, forged, foreign or stale.',
      guidance:
        'Only cite evidence_ref values returned by tools in this evaluator session; re-inspect and submit again.',
    };
  }

  const citedRefs = [...allRefs];
  if (input.verdict === 'unavailable') {
    if (!input.unavailable_reason) {
      return {
        ok: false,
        errorCode: 'ERR_VERDICT_INVALID',
        invalidRefs: [],
        message: 'unavailable verdict requires unavailable_reason.',
        guidance: 'Provide unavailable_reason when environment or evidence is unavailable.',
      };
    }
  } else {
    if (citedRefs.length === 0) {
      return {
        ok: false,
        errorCode: 'ERR_EVIDENCE_INVALID',
        invalidRefs: [],
        message: 'Evidence-free verdicts are rejected; cite at least one real evidence_ref.',
        guidance: 'Gather evidence with a tool and cite its evidence_ref.',
      };
    }
    if (input.verdict === 'pass') {
      const failedCriterion = input.criteria.find(
        (criterion) => criterion.status === 'failed' || criterion.status === 'not_verifiable',
      );
      if (failedCriterion) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: 'pass verdict cannot contain failed/not_verifiable criteria.',
          guidance: 'Use needs_fix/reject or mark criteria honestly.',
        };
      }
      const notApplicableCriterion = input.criteria.find(
        (criterion) => criterion.status === 'not_applicable',
      );
      if (notApplicableCriterion) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: 'pass verdict cannot mark packet criteria not_applicable.',
          guidance:
            'Every packet criterion must be satisfied for pass (no optional criteria exist); use needs_fix/reject when a criterion cannot be satisfied.',
        };
      }
      const satisfiedCriteria = input.criteria.filter(
        (criterion) => criterion.status === 'satisfied',
      );
      if (!packetHasNoCriteria && satisfiedCriteria.length === 0) {
        return {
          ok: false,
          errorCode: 'ERR_VERDICT_INVALID',
          invalidRefs: [],
          message: 'pass verdict requires at least one satisfied criterion.',
          guidance: 'Mark every packet criterion satisfied with matching evidence_ref citations.',
        };
      }
      const failedRefs = citedRefs.filter((ref) => !evidenceUsableForPass(ledger.get(ref)));
      if (failedRefs.length > 0) {
        return {
          ok: false,
          errorCode: 'ERR_EVIDENCE_INVALID',
          invalidRefs: failedRefs,
          message: 'pass verdict cites failed, unavailable or defect evidence.',
          guidance:
            'Cite only successful evidence for pass; failed execution/browser/image evidence cannot prove a criterion.',
        };
      }
      if (options?.uiArtifact === true) {
        const hasUsableBrowserRef = citedRefs.some((ref) => {
          const entry = ledger.get(ref);
          return entry?.kind === 'verify_browser' && evidenceUsableForPass(entry);
        });
        if (!hasUsableBrowserRef) {
          return {
            ok: false,
            errorCode: 'ERR_EVIDENCE_INVALID',
            invalidRefs: citedRefs,
            message:
              'UI/HTML pass verdict requires at least one usable verify_browser evidence_ref.',
            guidance:
              'Run verify_browser against the frozen UI artifact and cite its passing evidence_ref.',
          };
        }
      }
      for (const criterion of input.criteria) {
        if (criterion.status !== 'satisfied') continue;
        if (criterion.evidence_refs.length === 0) {
          return {
            ok: false,
            errorCode: 'ERR_EVIDENCE_INVALID',
            invalidRefs: [],
            message: `Satisfied criterion "${criterion.criterion.slice(0, 80)}" has no evidence_ref.`,
            guidance:
              'Every satisfied criterion must cite at least one evidence_ref from this session.',
          };
        }
        const hasUsableEvidence = criterion.evidence_refs.some(
          (ref) => Boolean(ledger.get(ref)) && evidenceUsableForPass(ledger.get(ref)),
        );
        if (!hasUsableEvidence) {
          return {
            ok: false,
            errorCode: 'ERR_EVIDENCE_INVALID',
            invalidRefs: criterion.evidence_refs,
            message: `Criterion "${criterion.criterion.slice(0, 80)}" has no successful evidence_ref.`,
            guidance: 'Cite successful evidence or mark the criterion honestly.',
          };
        }
      }
    }
  }

  const reasons = [
    input.summary.trim(),
    ...input.criteria
      .map((criterion, index) => ({
        status: criterion.status,
        label: matchedExpected[index]?.text ?? criterion.criterion,
      }))
      .filter((criterion) => criterion.status === 'failed')
      .map((criterion) => `${criterion.label}: ${criterion.status}`)
      .slice(0, 8),
  ].filter((item) => item.length > 0);
  const summary: EvaluatorVerdictSummary = {
    verdict: input.verdict,
    reasons: reasons.length > 0 ? reasons : [input.summary.trim()],
    evidence_refs: [
      ...input.evidence_refs,
      ...input.criteria.flatMap((c) => c.evidence_refs),
    ].filter((ref, index, array) => array.indexOf(ref) === index),
    required_changes: [...input.required_changes],
    criteria: input.criteria.map((criterion, index) => {
      const matched = matchedExpected[index];
      const resolvedId = matched?.id ?? criterion.criterion_id;
      return {
        ...(resolvedId ? { criterion_id: resolvedId } : {}),
        criterion: matched?.text ?? criterion.criterion,
        status: criterion.status,
        evidence_refs: [...criterion.evidence_refs],
      };
    }),
    ...(input.unavailable_reason ? { unavailable_reason: input.unavailable_reason } : {}),
    verifier_profile: 'evaluator:clean-room',
  };
  return { ok: true, verdict: summary };
}

export function fallbackEvaluatorVerdict(summary: string, reason: string): EvaluatorVerdictSummary {
  return {
    verdict: 'unavailable',
    reasons: [summary.slice(0, 480), reason.slice(0, 200)],
    evidence_refs: [],
    required_changes: [],
    criteria: [],
    unavailable_reason:
      reason === 'model_unavailable' ||
      reason === 'browser_unavailable' ||
      reason === 'sandbox_unavailable' ||
      reason === 'budget_exhausted' ||
      reason === 'missing_artifact' ||
      reason === 'env_unavailable'
        ? reason
        : 'env_unavailable',
    verifier_profile: 'evaluator:clean-room',
  };
}

export function persistEvaluatorVerdict(
  db: DatabaseSync,
  evaluatorRunId: string,
  verdict: EvaluatorVerdictSummary,
): void {
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO run_context (run_id, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(run_id, key) DO UPDATE SET
       value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(
    evaluatorRunId,
    EVALUATOR_VERDICT_CONTEXT_KEY,
    JSON.stringify({ version: 1, run_id: evaluatorRunId, verdict }),
    nowIso,
  );
}

export function loadPersistedEvaluatorVerdict(
  db: DatabaseSync,
  evaluatorRunId: string,
): EvaluatorVerdictSummary | null {
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(evaluatorRunId, EVALUATOR_VERDICT_CONTEXT_KEY) as { value_json: string } | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.value_json) as { verdict?: unknown };
    if (!parsed || typeof parsed !== 'object' || !parsed.verdict) return null;
    const verdict = parsed.verdict as Partial<EvaluatorVerdictSummary>;
    if (
      !verdict ||
      typeof verdict !== 'object' ||
      !['pass', 'needs_fix', 'reject', 'unavailable'].includes(String(verdict.verdict))
    ) {
      return null;
    }
    return {
      verdict: verdict.verdict as VerificationVerdict,
      reasons: Array.isArray(verdict.reasons) ? verdict.reasons.map(String).slice(0, 32) : [],
      evidence_refs: Array.isArray(verdict.evidence_refs)
        ? verdict.evidence_refs.map(String).slice(0, 64)
        : [],
      required_changes: Array.isArray(verdict.required_changes)
        ? verdict.required_changes.map(String).slice(0, 32)
        : [],
      criteria: Array.isArray(verdict.criteria) ? verdict.criteria : [],
      ...(typeof verdict.unavailable_reason === 'string'
        ? { unavailable_reason: verdict.unavailable_reason }
        : {}),
      verifier_profile: 'evaluator:clean-room',
    };
  } catch {
    return null;
  }
}

export function evaluatorVerdictToJson(verdict: EvaluatorVerdictSummary): string {
  return JSON.stringify(verdict);
}

const ALLOWED_VERDICT_SUMMARY_KEYS = new Set([
  'verdict',
  'reasons',
  'evidence_refs',
  'required_changes',
  'criteria',
  'unavailable_reason',
  'verifier_profile',
]);

export function parseEvaluatorVerdictSummary(raw: string): EvaluatorVerdictSummary | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_VERDICT_SUMMARY_KEYS.has(key)) return null;
    }
    if (!['pass', 'needs_fix', 'reject', 'unavailable'].includes(String(parsed['verdict']))) {
      return null;
    }
    if (
      parsed['verifier_profile'] !== undefined &&
      parsed['verifier_profile'] !== 'evaluator:clean-room'
    ) {
      return null;
    }
    const boundList = (value: unknown, maxItems: number, maxChars: number): string[] =>
      Array.isArray(value)
        ? value.slice(0, maxItems).map((item) => String(item).slice(0, maxChars))
        : [];
    return {
      verdict: parsed['verdict'] as VerificationVerdict,
      reasons: boundList(parsed['reasons'], 16, 500),
      evidence_refs: boundList(parsed['evidence_refs'], 64, 160),
      required_changes: boundList(parsed['required_changes'], 16, 500),
      criteria: Array.isArray(parsed['criteria'])
        ? (parsed['criteria'] as EvaluatorVerdictSummary['criteria']).slice(0, 64)
        : [],
      ...(typeof parsed['unavailable_reason'] === 'string'
        ? { unavailable_reason: parsed['unavailable_reason'] }
        : {}),
      verifier_profile: 'evaluator:clean-room',
    };
  } catch {
    return null;
  }
}

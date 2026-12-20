import {
  type AcceptanceEvidence,
  type FailureClass,
  type VerificationDecision,
  type VerificationVerdict,
} from '@ailora/protocol';

export interface NormalizedInspection {
  readonly passed: boolean;
  readonly status: 'passed' | 'failed' | 'unavailable' | 'not_applicable';
  readonly note: string;
  readonly acceptance_evidence: AcceptanceEvidence[];
  readonly failure_class?:
    'missing_artifact' | 'deliverable_defect' | 'env_unavailable' | undefined;
  readonly static_floor_used: boolean;
  readonly carrier_floor_used?: boolean | undefined;
}

export function evidenceFromInspection(
  checks: readonly AcceptanceEvidence[] | undefined,
  fallback?: readonly AcceptanceEvidence[] | undefined,
): AcceptanceEvidence[] {
  const seen = new Set<string>();
  const merged: AcceptanceEvidence[] = [];
  for (const entry of [...(checks ?? []), ...(fallback ?? [])]) {
    const key = [
      entry.check_id,
      entry.kind,
      entry.status,
      entry.summary_ref,
      entry.evidence_ref ?? '',
      entry.warning_code ?? '',
    ].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
    if (merged.length >= 64) break;
  }
  return merged;
}

export function normalizeInspectionResult(raw: unknown): NormalizedInspection {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const passed = obj['passed'] === true;
  const rawStatus = typeof obj['status'] === 'string' ? obj['status'] : undefined;
  const status: 'passed' | 'failed' | 'unavailable' | 'not_applicable' =
    rawStatus === 'passed' ||
    rawStatus === 'failed' ||
    rawStatus === 'unavailable' ||
    rawStatus === 'not_applicable'
      ? rawStatus
      : passed
        ? 'passed'
        : 'failed';
  const evidence = Array.isArray(obj['acceptance_evidence'])
    ? (obj['acceptance_evidence'] as AcceptanceEvidence[])
    : [];
  const fc = obj['failure_class'];
  const failureClass =
    fc === 'missing_artifact' ||
    fc === 'deliverable_defect' ||
    fc === 'env_unavailable' ||
    fc === 'verifier_unavailable'
      ? fc === 'verifier_unavailable'
        ? ('env_unavailable' as const)
        : fc
      : undefined;
  return {
    passed,
    status,
    note: typeof obj['note'] === 'string' ? obj['note'] : passed ? 'OK' : 'check_failed',
    acceptance_evidence: evidence,
    ...(failureClass ? { failure_class: failureClass } : {}),
    static_floor_used: obj['static_floor_used'] === true,
    carrier_floor_used: obj['carrier_floor_used'] === true,
  };
}

export function verifierEvidence(decision: VerificationDecision): AcceptanceEvidence {
  const status =
    decision.verdict === 'pass'
      ? 'passed'
      : decision.verdict === 'unavailable'
        ? 'unavailable'
        : 'failed';
  return {
    check_id: 'verifier.semantic_review',
    kind: 'verifier',
    status,
    summary_ref: decision.verification_id,
    ...(decision.verifier_profile ? { evidence_ref: decision.verifier_profile } : {}),
  };
}

export function failureFeedbackNote(params: {
  readonly failureClass: FailureClass;
  readonly checks?: readonly AcceptanceEvidence[] | undefined;
  readonly verification?: VerificationDecision | null | undefined;
  readonly note?: string | undefined;
}): string {
  const parts: string[] = [];
  if (params.checks && params.checks.length > 0) {
    const failed = params.checks.filter(
      (entry) => entry.status === 'failed' || entry.status === 'unavailable',
    );
    if (failed.length > 0) {
      parts.push(...failed.map((entry) => `${entry.check_id}: ${entry.summary_ref.slice(0, 240)}`));
    }
  }
  if (params.verification && params.verification.verdict !== 'pass') {
    if (params.verification.required_changes.length > 0) {
      parts.push(...params.verification.required_changes.slice(0, 8));
    } else if (params.verification.reasons.length > 0) {
      parts.push(...params.verification.reasons.slice(0, 8));
    }
  }
  if (parts.length === 0 && params.note) parts.push(params.note);
  if (parts.length === 0) parts.push('上一轮产物未通过检查，请修正后重新整理交付物。');
  return `检查未通过：${parts.join('；').slice(0, 1400)}`;
}

export function failureFingerprintSet(params: {
  readonly inspection?: NormalizedInspection | undefined;
  readonly verification?: VerificationDecision | null | undefined;
}): string[] {
  const out: string[] = [];
  if (params.inspection) {
    for (const entry of params.inspection.acceptance_evidence) {
      if (entry.status === 'failed' || entry.status === 'unavailable') {
        out.push(`${entry.check_id}:${entry.summary_ref.slice(0, 160)}`);
      }
    }
    if (out.length === 0 && params.inspection.note) {
      out.push(`inspection:${params.inspection.note.slice(0, 160)}`);
    }
  }
  if (params.verification && params.verification.verdict !== 'pass') {
    for (const change of params.verification.required_changes.slice(0, 12)) {
      out.push(`verifier:${change.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
    }
    if (params.verification.required_changes.length === 0) {
      for (const reason of params.verification.reasons.slice(0, 8)) {
        out.push(`verifier:${reason.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
      }
    }
    if (out.length === 0) out.push(`verifier:${params.verification.verdict}`);
  }
  return [...new Set(out.filter(Boolean))].sort();
}

export function verdictToAcceptanceState(verdict: VerificationVerdict): string {
  switch (verdict) {
    case 'pass':
      return 'verified_pass';
    case 'unavailable':
      return 'env_unavailable';
    default:
      return 'failed';
  }
}

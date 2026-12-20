import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  EvaluatorEvidenceKind,
  EvaluatorEvidenceLedgerEntry,
  InspectImageCheck,
} from '@ailora/protocol';

const LEDGER_CONTEXT_KEY = 'evaluator_evidence_v1';
const MAX_LEDGER_ENTRIES = 500;

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',')}}`;
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export interface EvidenceValidationResult {
  readonly ok: boolean;
  readonly invalidRefs: readonly string[];
  readonly reason?: string | undefined;
}

/**
 * Per-evaluator-session evidence ledger. Refs are host-generated opaque values bound to the
 * evaluator run id, session epoch and frozen artifact snapshot; they can never be forged from
 * prompt/artifact content or replayed from another run/session.
 */
export class EvaluatorEvidenceLedger {
  private readonly entries = new Map<string, EvaluatorEvidenceLedgerEntry>();
  private readonly order: string[] = [];
  private toolSeq = 0;
  readonly evaluatorRunId: string;
  readonly sessionEpoch: string;
  readonly artifactSha256: string;

  constructor(
    private readonly db: DatabaseSync,
    params: {
      readonly evaluatorRunId: string;
      readonly artifactSha256: string;
    },
  ) {
    this.evaluatorRunId = params.evaluatorRunId;
    this.artifactSha256 = params.artifactSha256;
    // Each execution session gets a fresh epoch. Persisted entries from a previous session
    // (even for the same evaluator run id after a crash/restart) are never valid again.
    this.sessionEpoch = randomUUID();
    this.persist();
  }

  private persist(): void {
    const payload = {
      version: 1,
      evaluator_run_id: this.evaluatorRunId,
      session_epoch: this.sessionEpoch,
      artifact_sha256: this.artifactSha256,
      entries: this.order
        .map((ref) => this.entries.get(ref))
        .filter((entry): entry is EvaluatorEvidenceLedgerEntry => Boolean(entry)),
    };
    try {
      this.db
        .prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(run_id, key) DO UPDATE SET
             value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(
          this.evaluatorRunId,
          LEDGER_CONTEXT_KEY,
          JSON.stringify(payload),
          new Date().toISOString(),
        );
    } catch {
      // Ledger persistence is best-effort; in-memory refs remain valid for this process.
    }
  }

  nextToolCallId(): string {
    this.toolSeq += 1;
    return `${this.evaluatorRunId}:${this.toolSeq}`;
  }

  add(input: {
    readonly kind: EvaluatorEvidenceKind;
    readonly toolName: string;
    readonly result: unknown;
    readonly toolCallId?: string | undefined;
    readonly artifactSha256?: string | undefined;
    readonly storagePath?: string | undefined;
    readonly availability?: 'full' | 'partial' | 'unavailable' | undefined;
    readonly ok?: boolean | undefined;
    readonly exitCode?: number | undefined;
    readonly failureFlags?: readonly string[] | undefined;
    readonly imageChecks?: readonly InspectImageCheck[] | undefined;
  }): EvaluatorEvidenceLedgerEntry {
    const ref = `ev_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const entry: EvaluatorEvidenceLedgerEntry = {
      evidence_ref: ref,
      evaluator_run_id: this.evaluatorRunId,
      session_epoch: this.sessionEpoch,
      ...(input.toolCallId ? { tool_call_id: input.toolCallId } : {}),
      tool_name: input.toolName,
      kind: input.kind,
      created_at: new Date().toISOString(),
      artifact_sha256: input.artifactSha256 ?? this.artifactSha256,
      ...(input.storagePath ? { storage_path: input.storagePath } : {}),
      result_sha256: sha256Text(stableStringify(input.result)),
      ...(input.availability ? { availability: input.availability } : {}),
      ...(input.ok !== undefined ? { ok: input.ok } : {}),
      ...(input.exitCode !== undefined ? { exit_code: input.exitCode } : {}),
      ...(input.failureFlags && input.failureFlags.length > 0
        ? { failure_flags: [...new Set(input.failureFlags)].slice(0, 16) }
        : {}),
      ...(input.imageChecks && input.imageChecks.length > 0
        ? { image_checks: [...new Set(input.imageChecks)].slice(0, 16) }
        : {}),
    };
    this.entries.set(ref, entry);
    this.order.push(ref);
    while (this.order.length > MAX_LEDGER_ENTRIES) {
      const oldest = this.order.shift();
      if (oldest) this.entries.delete(oldest);
    }
    this.persist();
    return entry;
  }

  get(ref: string): EvaluatorEvidenceLedgerEntry | undefined {
    return this.entries.get(ref);
  }

  list(): readonly EvaluatorEvidenceLedgerEntry[] {
    return this.order
      .map((ref) => this.entries.get(ref))
      .filter((entry): entry is EvaluatorEvidenceLedgerEntry => Boolean(entry));
  }

  size(): number {
    return this.order.length;
  }

  validateRefs(refs: readonly string[]): EvidenceValidationResult {
    const invalid: string[] = [];
    for (const ref of refs) {
      const entry = this.entries.get(ref);
      if (!entry) {
        invalid.push(ref);
        continue;
      }
      if (entry.evaluator_run_id !== this.evaluatorRunId) {
        invalid.push(ref);
        continue;
      }
      if (entry.session_epoch !== this.sessionEpoch) {
        invalid.push(ref);
        continue;
      }
      if (entry.artifact_sha256 && entry.artifact_sha256 !== this.artifactSha256) {
        invalid.push(ref);
        continue;
      }
    }
    if (invalid.length > 0) {
      return { ok: false, invalidRefs: invalid, reason: 'invalid_or_foreign_evidence_ref' };
    }
    return { ok: true, invalidRefs: [] };
  }
}

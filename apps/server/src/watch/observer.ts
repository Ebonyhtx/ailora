import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  CheckCriterionSchema,
  WORKER_STALL_TIMEOUT_MS,
  allowedCheckIdsForArtifactKind,
  deriveRouteDecision,
  isCheckOnlyArtifactKind,
  type AcceptanceEvidence,
  type BrowserToolBridge,
} from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';
import { projectModelText, type ModelGateway } from '../llm/index.js';
import {
  runDeterministicAcceptance,
  type AcceptanceCheckTarget,
  type CheckExecutionResult,
  type LinkChecker,
} from './acceptance-catalog.js';

export type WatchConcern = 'liveness' | 'progress' | 'acceptance' | 'cost';
export type WatchSeverity = 'info' | 'warn' | 'critical';

export interface WatchFindingRow {
  readonly id: string;
  readonly run_id: string;
  readonly concern: WatchConcern;
  readonly severity: WatchSeverity;
  readonly fingerprint: string;
  readonly summary: string;
  readonly details_json: string;
  readonly status: 'open' | 'acknowledged' | 'resolved' | 'dismissed';
  readonly created_at: string;
  readonly updated_at: string;
  readonly resolved_at: string | null;
}

/** Legacy option kept for caller compatibility; semantic excerpts are no longer judged here. */
export interface AcceptanceDeliverableExcerpt {
  readonly title: string;
  readonly text: string;
  readonly evidence?: string | undefined;
}

export interface AcceptanceInspectOptions {
  readonly artifacts?: readonly AcceptanceCheckTarget[] | undefined;
  readonly checkCriteria?: readonly unknown[] | undefined;
  readonly expectedArtifactKind?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly browserBridge?: Pick<BrowserToolBridge, 'verifyHtml'> | undefined;
  readonly linkChecker?: LinkChecker | undefined;
  /** Deprecated compatibility field; deterministic checks never use deliverable excerpts or LLM. */
  readonly deliverableExcerpts?: readonly AcceptanceDeliverableExcerpt[] | undefined;
}

export interface AcceptanceInspectionResult {
  readonly passed: boolean;
  readonly status: 'passed' | 'failed' | 'unavailable' | 'not_applicable';
  readonly note: string;
  readonly acceptance_evidence: readonly AcceptanceEvidence[];
  readonly checks: readonly CheckExecutionResult[];
  readonly failure_class?:
    'missing_artifact' | 'deliverable_defect' | 'verifier_unavailable' | undefined;
  readonly static_floor_used: boolean;
  readonly smoke_tested_in_browser: boolean;
}

export interface WatchObserverOptions {
  readonly stallThresholdMs?: number | undefined;
  readonly maxConsecutiveDuplicateSteps?: number | undefined;
  readonly maxReopens?: number | undefined;
  readonly dataDir?: string | undefined;
  readonly browserBridge?: Pick<BrowserToolBridge, 'verifyHtml'> | undefined;
  readonly linkChecker?: LinkChecker | undefined;
  /** Deprecated compatibility option; ADR-0042 forbids LLM/semantic calls in checks. */
  readonly gateway?: ModelGateway | undefined;
}

interface ActiveRunViewRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly status: string;
  readonly current_round: number;
  readonly max_rounds: number;
  readonly max_cost_usd: number;
  readonly timeout_ms: number;
  readonly acceptance_criteria_json: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly step_count: number;
  readonly last_step_at: string | null;
}

interface AcceptanceRunRow {
  readonly id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly summary_md: string | null;
  readonly acceptance_criteria_json: string;
  readonly status: string;
  readonly verification_route: string | null;
  readonly route_artifact_kind: string | null;
  readonly route_criterion_check_ids_json: string | null;
  readonly verification_brief_json: string | null;
}

function inferCanonicalKind(input: {
  readonly declaredKind?: string | undefined;
  readonly artifactKind?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly title?: string | undefined;
}): string {
  if (input.declaredKind && isCheckOnlyArtifactKind(input.declaredKind)) return input.declaredKind;
  if (input.declaredKind && input.declaredKind.trim()) return input.declaredKind.trim();
  const mime = (input.mimeType ?? '').toLowerCase();
  const title = input.title ?? '';
  const artifactKind = (input.artifactKind ?? '').toLowerCase();
  if (mime.includes('html') || /\.x?html?$/i.test(title) || artifactKind === 'html_preview') {
    return 'static_html';
  }
  if (
    mime.includes('markdown') ||
    /\.(?:md|markdown)$/i.test(title) ||
    artifactKind === 'markdown'
  ) {
    return 'markdown_document';
  }
  if (mime.includes('json') || /\.json$/i.test(title)) return 'json_data';
  if (mime.includes('csv') || /\.csv$/i.test(title)) return 'csv_data';
  if (mime.startsWith('text/') || /\.txt$/i.test(title)) return 'plain_text_document';
  if (artifactKind === 'code_diff' || /\.(?:patch|diff)$/i.test(title)) return 'code_patch';
  return 'unknown';
}

/**
 * Strictly READ-ONLY WATCH Observer (`apps/server/src/watch/`):
 * - `inspectAll` observes active runs/steps/cost/reopens and records advisory findings.
 * - `inspectAcceptance` is the ADR-0042 closed deterministic acceptance check gate:
 *   fact-only, no LLM calls, no artifact/run mutations, only reports structured evidence.
 */
export class WatchObserver {
  private readonly stallThresholdMs: number;
  private readonly maxConsecutiveDuplicateSteps: number;
  private readonly maxReopens: number;
  private readonly dataDir?: string | undefined;
  private readonly browserBridge?: Pick<BrowserToolBridge, 'verifyHtml'> | undefined;
  private readonly linkChecker?: LinkChecker | undefined;

  constructor(
    private readonly db: DatabaseSync,
    options: WatchObserverOptions = {},
  ) {
    this.stallThresholdMs = options.stallThresholdMs ?? WORKER_STALL_TIMEOUT_MS;
    this.maxConsecutiveDuplicateSteps = options.maxConsecutiveDuplicateSteps ?? 3;
    this.maxReopens = options.maxReopens ?? 3;
    this.dataDir = options.dataDir;
    this.browserBridge = options.browserBridge;
    this.linkChecker = options.linkChecker;
  }

  inspectAll(nowMs = Date.now()): readonly WatchFindingRow[] {
    const activeRuns = this.db
      .prepare('SELECT * FROM v_active_runs ORDER BY created_at ASC')
      .all() as unknown as ActiveRunViewRow[];

    const costStmt = this.db.prepare(
      'SELECT total_cost_usd, total_input_tokens, total_output_tokens FROM v_run_cost WHERE run_id = ?',
    );
    const stepsStmt = this.db.prepare(
      `SELECT name, capability, status, error_code
       FROM run_steps
       WHERE run_id = ?
       ORDER BY step_index DESC LIMIT 8`,
    );
    const reopenCountStmt = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM run_checkpoints
       WHERE run_id = ? AND next_step = 'reopen'`,
    );

    const emitted: WatchFindingRow[] = [];

    for (const run of activeRuns) {
      // 1. Liveness check (stalled running task)
      if (run.status === 'running') {
        const lastActivityMs = Date.parse(run.last_step_at ?? run.updated_at);
        if (Number.isFinite(lastActivityMs) && nowMs - lastActivityMs > this.stallThresholdMs) {
          const finding = this.recordFindingOnce({
            runId: run.run_id,
            threadId: run.thread_id,
            concern: 'liveness',
            severity: 'warn',
            fingerprint: `stalled:${run.step_count}`,
            summary: `Run "${run.title}" stalled with no step progress for ${Math.round((nowMs - lastActivityMs) / 1000)}s.`,
            details: { stall_ms: nowMs - lastActivityMs, step_count: run.step_count },
            signalLane: 'normal',
            signalType: 'watch.stalled',
          });
          if (finding) emitted.push(finding);
        }
      }

      // 2. Progress & loop detection (>= 3 identical consecutive tool/step signatures)
      const recentSteps = stepsStmt.all(run.run_id) as Array<{
        name: string;
        capability: string;
        status: string;
        error_code: string | null;
      }>;
      if (recentSteps.length >= this.maxConsecutiveDuplicateSteps) {
        const sigs = recentSteps.map((s) =>
          s.error_code ? `hash:${s.error_code}` : `${s.capability}:${projectModelText(s.name)}`,
        );
        const lead = sigs[0]!;
        const safeRunTitle = projectModelText(run.title);
        const safeLead = projectModelText(lead);
        let streak = 1;
        for (let i = 1; i < sigs.length; i += 1) {
          if (sigs[i] === lead) streak += 1;
          else break;
        }
        if (streak >= this.maxConsecutiveDuplicateSteps) {
          const finding = this.recordFindingOnce({
            runId: run.run_id,
            threadId: run.thread_id,
            concern: 'progress',
            severity: 'critical',
            fingerprint: `loop:${lead}`,
            summary: `Detected loop in "${safeRunTitle}": step "${safeLead}" repeated ${streak} consecutive times.`,
            details: { repeated_signature: lead, consecutive_count: streak },
            signalLane: 'urgent',
            signalType: 'watch.loop_detected',
          });
          if (finding) emitted.push(finding);
        }
      }

      // 3. Cost gate (80% soft warn, 100% hard critical)
      const costRow = costStmt.get(run.run_id) as
        | { total_cost_usd: number; total_input_tokens: number; total_output_tokens: number }
        | undefined;
      const spent = costRow?.total_cost_usd ?? 0;
      if (run.max_cost_usd > 0 && spent >= run.max_cost_usd) {
        const finding = this.recordFindingOnce({
          runId: run.run_id,
          threadId: run.thread_id,
          concern: 'cost',
          severity: 'critical',
          fingerprint: 'cost:100pct',
          summary: `Cost budget exceeded ($${spent.toFixed(4)} / $${run.max_cost_usd.toFixed(4)}).`,
          details: { spent_usd: spent, max_cost_usd: run.max_cost_usd },
          signalLane: 'urgent',
          signalType: 'watch.cost_exceeded',
        });
        if (finding) emitted.push(finding);
      } else if (run.max_cost_usd > 0 && spent >= run.max_cost_usd * 0.8) {
        const finding = this.recordFindingOnce({
          runId: run.run_id,
          threadId: run.thread_id,
          concern: 'cost',
          severity: 'warn',
          fingerprint: 'cost:80pct',
          summary: `Cost budget reached 80% ($${spent.toFixed(4)} / $${run.max_cost_usd.toFixed(4)}).`,
          details: { spent_usd: spent, max_cost_usd: run.max_cost_usd },
          signalLane: 'normal',
          signalType: 'watch.cost_warning',
        });
        if (finding) emitted.push(finding);
      }

      // 4. Reopen circuit breaker check
      const reopens = (reopenCountStmt.get(run.run_id) as { cnt: number }).cnt;
      if (reopens >= this.maxReopens) {
        const finding = this.recordFindingOnce({
          runId: run.run_id,
          threadId: run.thread_id,
          concern: 'acceptance',
          severity: 'critical',
          fingerprint: `circuit_open:${reopens}`,
          summary: `Run "${run.title}" tripped max_reopens=${this.maxReopens} circuit breaker.`,
          details: { reopens, max_reopens: this.maxReopens },
          signalLane: 'urgent',
          signalType: 'watch.circuit_open',
        });
        if (finding) emitted.push(finding);
      }
    }

    return emitted;
  }

  /**
   * ADR-0042 deterministic check gate. Read-only and fact-only: no LLM calls, no artifact
   * writes, no run/plan mutations. Never repairs or decides retries.
   */
  async inspectAcceptance(
    runId: string,
    _traceId: string,
    options: AcceptanceInspectOptions = {},
  ): Promise<AcceptanceInspectionResult> {
    const run = this.db
      .prepare(
        `SELECT id, thread_id, title, summary_md, acceptance_criteria_json, status,
                verification_route, route_artifact_kind, route_criterion_check_ids_json,
                verification_brief_json
         FROM runs WHERE id = ?`,
      )
      .get(runId) as AcceptanceRunRow | undefined;

    if (!run) {
      return {
        passed: false,
        status: 'failed',
        note: 'run_not_found',
        acceptance_evidence: [],
        checks: [],
        failure_class: 'deliverable_defect',
        static_floor_used: false,
        smoke_tested_in_browser: false,
      };
    }

    const reopens = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM run_checkpoints WHERE run_id = ? AND next_step = 'reopen'",
        )
        .get(runId) as { cnt: number }
    ).cnt;
    if (reopens >= this.maxReopens) {
      this.recordFindingOnce({
        runId,
        threadId: run.thread_id,
        concern: 'acceptance',
        severity: 'critical',
        fingerprint: `circuit_open:${reopens}`,
        summary: `Circuit breaker open after ${reopens} reopens.`,
        details: { reopens },
        signalLane: 'urgent',
        signalType: 'watch.circuit_open',
      });
      return {
        passed: false,
        status: 'failed',
        note: `circuit_breaker_open:${reopens}/${this.maxReopens}`,
        acceptance_evidence: [],
        checks: [],
        failure_class: 'deliverable_defect',
        static_floor_used: false,
        smoke_tested_in_browser: false,
      };
    }

    const route = run.verification_route ?? 'none';
    let brief: {
      deliverable_count?: number;
      artifact_kind?: string;
      artifact_kinds?: string[];
      check_criteria?: unknown[];
      external_commitment?: boolean;
      flags?: {
        cross_artifact_consistency?: boolean;
        external_fact_check?: boolean;
        dynamic_content?: boolean;
        interactive_semantics?: boolean;
        user_intent_alignment?: boolean;
      };
    } = {};
    try {
      const parsed = JSON.parse(run.verification_brief_json ?? '{}') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        brief = parsed as typeof brief;
      }
    } catch {
      brief = {};
    }

    let targets: AcceptanceCheckTarget[] = options.artifacts ? [...options.artifacts] : [];
    const expectedKind =
      options.expectedArtifactKind ??
      run.route_artifact_kind ??
      brief.artifact_kind ??
      (Array.isArray(brief.artifact_kinds) && brief.artifact_kinds.length === 1
        ? brief.artifact_kinds[0]
        : undefined);

    if (targets.length === 0 && !options.expectedArtifactKind) {
      const rows = this.db
        .prepare(
          `WITH RECURSIVE run_tree(id) AS (
             SELECT ?
             UNION ALL
             SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
           )
           SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.storage_path
           FROM library_items li
           WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
           ORDER BY li.created_at ASC`,
        )
        .all(runId) as Array<{
        id: string;
        title: string;
        artifact_kind: string;
        mime_type: string;
        storage_path: string;
      }>;
      targets = rows.map((row) => {
        const kind =
          route === 'check_only' && expectedKind
            ? expectedKind
            : inferCanonicalKind({
                artifactKind: row.artifact_kind,
                mimeType: row.mime_type,
                title: row.title,
              });
        return {
          artifactId: row.id,
          title: row.title,
          kind,
          storagePath: row.storage_path,
          mimeType: row.mime_type,
        };
      });
    }

    // Durable workspace-check verdict persisted by the worker (`run_context.acceptance_result`).
    // This is factual sandbox evidence (kind: 'sandbox'); it is read-only here and never calls a
    // model. Advisory checks (no acceptance criteria) never block delivery.
    let criteriaList: string[] = [];
    try {
      const parsedCriteria = JSON.parse(run.acceptance_criteria_json) as unknown;
      if (Array.isArray(parsedCriteria)) {
        criteriaList = parsedCriteria
          .map((item) => String(item).trim())
          .filter((item) => item.length > 0);
      }
    } catch {
      criteriaList = [];
    }
    const sandboxChecks: CheckExecutionResult[] = [];
    const sandboxEvidence: AcceptanceEvidence[] = [];
    const acceptanceResultRow = this.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'acceptance_result'")
      .get(runId) as { value_json: string } | undefined;
    if (acceptanceResultRow) {
      try {
        const persisted = JSON.parse(acceptanceResultRow.value_json) as {
          passed?: unknown;
          checks_run?: unknown;
          mode?: unknown;
          checks?: Array<{ name?: unknown; ok?: unknown }>;
          note?: unknown;
        };
        const checksRun = typeof persisted.checks_run === 'number' ? persisted.checks_run : 0;
        const mode = persisted.mode === 'advisory' ? 'advisory' : 'hard';
        if (criteriaList.length > 0 && checksRun > 0 && mode !== 'advisory') {
          const note =
            typeof persisted.note === 'string' && persisted.note.trim()
              ? persisted.note.trim().slice(0, 380)
              : undefined;
          const entries = Array.isArray(persisted.checks) ? persisted.checks : [];
          if (entries.length > 0) {
            for (const entry of entries.slice(0, 24)) {
              const rawName =
                typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : 'check';
              const ok = entry?.ok === true;
              const checkId = `sandbox.${rawName.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 60)}`;
              const summary = ok ? `${rawName}: passed` : (note ?? `${rawName}: failed`);
              const check: CheckExecutionResult = {
                check_id: checkId,
                kind: 'sandbox',
                status: ok ? 'passed' : 'failed',
                summary_ref: summary.slice(0, 400),
                evidence_ref: 'run_context.acceptance_result',
                ...(ok ? {} : { failure_class: 'deliverable_defect' as const }),
              };
              sandboxChecks.push(check);
              sandboxEvidence.push({
                check_id: check.check_id,
                kind: check.kind,
                status: check.status,
                summary_ref: check.summary_ref,
                ...(check.evidence_ref ? { evidence_ref: check.evidence_ref } : {}),
              });
            }
          }
          const persistedFailed =
            persisted.passed === false || sandboxChecks.some((c) => c.status === 'failed');
          if (persistedFailed && !sandboxChecks.some((c) => c.status === 'failed')) {
            const checkId = 'sandbox.declared_checks';
            const summary = (note ?? 'declared workspace checks failed').slice(0, 400);
            sandboxChecks.push({
              check_id: checkId,
              kind: 'sandbox',
              status: 'failed',
              summary_ref: summary,
              evidence_ref: 'run_context.acceptance_result',
              failure_class: 'deliverable_defect',
            });
            sandboxEvidence.push({
              check_id: checkId,
              kind: 'sandbox',
              status: 'failed',
              summary_ref: summary,
              evidence_ref: 'run_context.acceptance_result',
            });
          }
        }
      } catch {
        // Malformed persisted result never blocks; catalog checks below still decide facts.
      }
    }

    const rawBriefCriteria = Array.isArray(brief.check_criteria) ? brief.check_criteria : undefined;
    // Non-check_only routes already failed closed to `check_plus_verifier` when the brief
    // declared an invalid/unmapped criterion. That malformed entry is a brief defect recorded
    // on RouteDecision, not an artifact defect: feeding it back into the deterministic catalog
    // would fail every repair attempt on the same immutable brief. Only consume brief criteria
    // that the server-derived RouteDecision actually accepted (with their params); otherwise
    // let the catalog derive the default family checks.
    let routeCriterionIds: string[] = [];
    try {
      const parsedIds = JSON.parse(run.route_criterion_check_ids_json ?? '[]') as unknown;
      if (Array.isArray(parsedIds)) {
        routeCriterionIds = parsedIds.filter((id): id is string => typeof id === 'string');
      }
    } catch {
      routeCriterionIds = [];
    }
    if (
      route !== 'check_only' &&
      routeCriterionIds.length === 0 &&
      rawBriefCriteria &&
      rawBriefCriteria.length > 0
    ) {
      // Legacy rows may predate persisted route criterion ids; re-derive them server-side from
      // the brief instead of trusting raw criteria or silently dropping valid constraints.
      try {
        const derived = deriveRouteDecision({
          ...(typeof brief.deliverable_count === 'number'
            ? { deliverable_count: brief.deliverable_count }
            : {}),
          ...(typeof brief.artifact_kind === 'string'
            ? { artifact_kind: brief.artifact_kind }
            : {}),
          ...(Array.isArray(brief.artifact_kinds) ? { artifact_kinds: brief.artifact_kinds } : {}),
          check_criteria: rawBriefCriteria,
          ...(typeof brief.external_commitment === 'boolean'
            ? { external_commitment: brief.external_commitment }
            : {}),
          ...(brief.flags ? { flags: brief.flags } : {}),
        });
        routeCriterionIds = [...derived.criterion_check_ids];
      } catch {
        routeCriterionIds = [];
      }
    }
    const singleTargetKind = expectedKind ?? (targets.length === 1 ? targets[0]?.kind : undefined);
    const allowedCriteriaForKind = singleTargetKind
      ? allowedCheckIdsForArtifactKind(singleTargetKind)
      : null;
    const criteriaFromBrief =
      route === 'check_only'
        ? rawBriefCriteria
        : rawBriefCriteria?.filter((item) => {
            const parsedCriterion = CheckCriterionSchema.safeParse(item);
            if (!parsedCriterion.success) return false;
            const checkId = parsedCriterion.data.check_id;
            if (!routeCriterionIds.includes(checkId)) return false;
            if (
              allowedCriteriaForKind &&
              allowedCriteriaForKind.length > 0 &&
              !(allowedCriteriaForKind as readonly string[]).includes(checkId)
            ) {
              return false;
            }
            return true;
          });
    const checkCriteria =
      options.checkCriteria ??
      (criteriaFromBrief && criteriaFromBrief.length > 0 ? criteriaFromBrief : undefined);

    const explicitTargetCriteria =
      targets.length === 1 && targets[0]?.checks && targets[0]!.checks.length > 0
        ? targets[0]!.checks
        : undefined;
    const criteriaToValidate = explicitTargetCriteria ?? checkCriteria;
    const criteriaMissing = !criteriaToValidate || criteriaToValidate.length === 0;
    const criteriaInvalid =
      !criteriaMissing &&
      criteriaToValidate.some((item) => !CheckCriterionSchema.safeParse(item).success);
    if (route === 'check_only' && (criteriaMissing || criteriaInvalid)) {
      // check_only requires structured check predicates; fail closed on missing OR malformed
      // criteria instead of letting the catalog skip them into not_applicable/passed.
      const kind = expectedKind ?? targets[0]?.kind ?? '';
      const checkId = allowedCheckIdsForArtifactKind(kind)[0] ?? 'web.file_exists_readable';
      const failureNote = criteriaMissing ? 'missing_check_criteria' : 'invalid_check_criteria';
      const evidence: AcceptanceEvidence = {
        check_id: checkId,
        kind: 'deterministic',
        status: 'failed',
        summary_ref: failureNote,
      };
      this.recordFindingOnce({
        runId,
        threadId: run.thread_id,
        concern: 'acceptance',
        severity: 'warn',
        fingerprint: failureNote,
        summary: criteriaMissing
          ? 'check_only route is missing structured check criteria.'
          : 'check_only route has malformed structured check criteria.',
        details: { acceptance_evidence: evidence },
        signalLane: 'normal',
        signalType: 'watch.acceptance_failed',
      });
      return {
        passed: false,
        status: 'failed',
        note: failureNote,
        acceptance_evidence: [...sandboxEvidence, evidence],
        checks: [
          ...sandboxChecks,
          {
            check_id: checkId,
            kind: 'deterministic',
            status: 'failed',
            summary_ref: failureNote,
            failure_class: 'deliverable_defect',
          },
        ],
        failure_class: 'deliverable_defect',
        static_floor_used: false,
        smoke_tested_in_browser: false,
      };
    }

    const outcome = await runDeterministicAcceptance({
      runId,
      dataDir: options.dataDir ?? this.dataDir,
      targets,
      ...(expectedKind ? { expectedArtifactKind: expectedKind } : {}),
      ...(checkCriteria !== undefined ? { checkCriteria } : {}),
      browserBridge: options.browserBridge ?? this.browserBridge,
      linkChecker: options.linkChecker ?? this.linkChecker,
    });

    const sandboxFailed = sandboxChecks.some((c) => c.status === 'failed');
    const combinedChecks = [...sandboxChecks, ...outcome.checks];
    const combinedEvidence = [...sandboxEvidence, ...outcome.acceptance_evidence];
    let finalOutcome = {
      ...outcome,
      checks: combinedChecks,
      acceptance_evidence: combinedEvidence,
    };
    if (sandboxFailed) {
      const failedIds = sandboxChecks
        .filter((c) => c.status === 'failed')
        .map((c) => c.check_id)
        .join(',');
      finalOutcome = {
        ...finalOutcome,
        passed: false,
        status: 'failed',
        failure_class:
          outcome.failure_class === 'missing_artifact' ? 'missing_artifact' : 'deliverable_defect',
        note:
          outcome.status === 'failed'
            ? outcome.note
            : `sandbox_checks_failed:${failedIds}`.slice(0, 240),
      };
    } else if (outcome.status === 'not_applicable' && sandboxChecks.length > 0) {
      finalOutcome = {
        ...finalOutcome,
        passed: true,
        status: 'passed',
        note: 'OK',
      };
    }

    if (finalOutcome.status === 'failed' || finalOutcome.status === 'unavailable') {
      this.recordFindingOnce({
        runId,
        threadId: run.thread_id,
        concern: 'acceptance',
        severity: 'warn',
        fingerprint:
          finalOutcome.failure_class === 'missing_artifact'
            ? `deterministic_missing:${finalOutcome.note.slice(0, 80)}`
            : `deterministic_${finalOutcome.status}:${finalOutcome.note.slice(0, 80)}`,
        summary: finalOutcome.note,
        details: {
          status: finalOutcome.status,
          failure_class: finalOutcome.failure_class ?? null,
          acceptance_evidence: finalOutcome.acceptance_evidence,
        },
        signalLane: 'normal',
        signalType: 'watch.acceptance_failed',
      });
    }

    return finalOutcome;
  }

  listFindingsForRun(runId: string): readonly WatchFindingRow[] {
    return this.db
      .prepare('SELECT * FROM watch_findings WHERE run_id = ? ORDER BY created_at DESC')
      .all(runId) as unknown as WatchFindingRow[];
  }

  private recordFindingOnce(params: {
    readonly runId: string;
    readonly threadId: string;
    readonly concern: WatchConcern;
    readonly severity: WatchSeverity;
    readonly fingerprint: string;
    readonly summary: string;
    readonly details: Record<string, unknown>;
    readonly signalLane: 'urgent' | 'normal' | 'background';
    readonly signalType: string;
  }): WatchFindingRow | null {
    const nowIso = new Date().toISOString();
    const id = `wf_${randomUUID().slice(0, 12)}`;
    const sigId = `sig_${randomUUID().slice(0, 12)}`;
    const dedupKey = `watch:${params.runId}:${params.concern}:${params.fingerprint}`;

    return withImmediateTx(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM watch_findings
           WHERE run_id = ? AND concern = ? AND fingerprint = ? AND status = 'open'`,
        )
        .get(params.runId, params.concern, params.fingerprint) as unknown as
        WatchFindingRow | undefined;
      if (existing) {
        return null;
      }

      this.db
        .prepare(
          `INSERT INTO watch_findings (
             id, run_id, concern, severity, fingerprint, summary, details_json, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        )
        .run(
          id,
          params.runId,
          params.concern,
          params.severity,
          params.fingerprint,
          params.summary,
          JSON.stringify(params.details),
          nowIso,
          nowIso,
        );

      // Emit deduplicated advisory signal into router_signals (never touches messages or runs)
      const activeSig = this.db
        .prepare(
          `SELECT id FROM router_signals WHERE dedup_key = ? AND status IN ('pending', 'processing')`,
        )
        .get(dedupKey) as { id: string } | undefined;
      if (!activeSig) {
        this.db
          .prepare(
            `INSERT INTO router_signals (
               id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
               payload_json, status, attempts, available_at, created_at, updated_at
             ) VALUES (?, ?, 'watch', ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
          )
          .run(
            sigId,
            params.signalLane,
            params.signalType,
            params.threadId,
            params.runId,
            dedupKey,
            JSON.stringify({
              finding_id: id,
              concern: params.concern,
              severity: params.severity,
              summary: params.summary,
              ...params.details,
            }),
            nowIso,
            nowIso,
            nowIso,
          );
      }

      return this.db
        .prepare('SELECT * FROM watch_findings WHERE id = ?')
        .get(id) as unknown as WatchFindingRow | null;
    });
  }
}

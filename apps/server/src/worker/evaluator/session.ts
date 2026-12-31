import type {
  EvalBudgetTier,
  EvaluatorEvidenceLedgerEntry,
  InspectImageCheck,
  SubmitVerdict,
} from '@ailora/protocol';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../adapter.js';
import type { EvaluatorArtifactPreview } from './artifacts.js';
import { EvaluatorBudgetController, selectEvaluatorBudgetTier } from './budgets.js';
import { EvaluatorEvidenceLedger } from './evidence.js';
import { EvaluatorFuses, type EvaluatorFuseResult } from './fuses.js';
import {
  fallbackEvaluatorVerdict,
  persistEvaluatorVerdict,
  validateSubmitVerdict,
  type EvaluatorVerdictSummary,
} from './verdict.js';
import { prepareEvidenceDirectories } from './session/fs-guard.js';
import { executeVerifyExec } from './session/sandbox-exec.js';
import {
  cleanupVerifyJobs,
  executeVerifyJobKill,
  executeVerifyJobPoll,
  executeVerifyJobStart,
} from './session/sandbox-jobs.js';
import {
  buildArtifactPreviewWithEvidence,
  contextLibraryIds,
  ensureFrozenContextLibraryItem,
  isUiArtifactForVerdict,
  resolveSnapshot,
} from './session/snapshot.js';
import {
  executeArtifactGlob,
  executeArtifactGrep,
  executeArtifactRead,
} from './session/tools-artifact.js';
import { executeVerifyBrowser } from './session/tools-browser.js';
import { executeInspectImage } from './session/tools-image.js';
import { executeReadLibrary } from './session/tools-library.js';
import {
  isRecord,
  readString,
  type AddEvidenceInput,
  type CursorState,
  type EvaluatorSnapshotFile,
  type EvaluatorToolContext,
  type FrozenContextLibraryItem,
  type JobState,
  type PreviewEvidenceRef,
  type ResolvedSnapshot,
} from './session/types.js';

export {
  DEFAULT_ARTIFACT_READ_MAX_CHARS,
  EVALUATOR_EVIDENCE_CONTEXT_KEY,
  EVALUATOR_SNAPSHOT_METADATA_KEY,
  type EvaluatorSnapshotFile,
  type EvaluatorSnapshotMetadata,
} from './session/types.js';

/**
 * Clean-Room Evaluator runtime session. Owns the frozen artifact snapshot, evidence ledger,
 * elastic budget controller, three fuses, clean-room sandbox/browser bridges and the terminal
 * submit_verdict strong-evidence validation. No writes ever target the worker workspace or the
 * frozen /artifact snapshot.
 */
export class EvaluatorSession {
  readonly runId: string;
  readonly rootRunId: string;
  readonly snapshot: ResolvedSnapshot;
  readonly evidenceSubdir: string;
  readonly evidenceDirAbs: string;
  readonly ledger: EvaluatorEvidenceLedger;
  readonly fuses: EvaluatorFuses;
  readonly budget: EvaluatorBudgetController;
  readonly budgetTier: EvalBudgetTier;
  private readonly jobs = new Map<string, JobState>();
  private readonly cursorStates = new Map<string, CursorState>();
  private compactionProgressFlag = false;
  private lastCompactionProgressAt = Date.now();
  private submittedVerdictSummary: EvaluatorVerdictSummary | null = null;
  private finalVerdictSummary: EvaluatorVerdictSummary | null = null;
  private fuseState: EvaluatorFuseResult = { triggered: false };
  private toolCallCount = 0;
  private verdictRejections = 0;
  private cleanedUp = false;
  private cachedPreview: EvaluatorArtifactPreview | null = null;
  private readonly frozenContextLibrary = new Map<string, FrozenContextLibraryItem>();
  private readonly previewArtifactEvidence = new Map<string, PreviewEvidenceRef>();
  private readonly previewLibraryEvidence = new Map<string, PreviewEvidenceRef>();
  private readonly toolCtx: EvaluatorToolContext;

  constructor(
    readonly spec: WorkerTaskSpec,
    readonly ctx: WorkerExecutionContext,
  ) {
    this.runId = spec.runId;
    this.evidenceSubdir = `tasks/${this.runId}-evidence`;
    this.evidenceDirAbs = prepareEvidenceDirectories(ctx.dataDir, this.evidenceSubdir);
    const packet = this.verificationPacket();
    this.snapshot = resolveSnapshot(spec, ctx, this.runId, packet);
    this.ledger = new EvaluatorEvidenceLedger(ctx.db, {
      evaluatorRunId: this.runId,
      artifactSha256: this.snapshot.artifactSha256,
    });
    this.fuses = new EvaluatorFuses();
    const artifacts = Array.isArray(packet?.['artifacts'])
      ? (packet!['artifacts'] as unknown[])
      : [];
    const kinds = artifacts
      .map((entry) => {
        if (!isRecord(entry)) return undefined;
        const surface = readString(entry['presentation_surface']);
        if (surface === 'app_bundle') return 'app_bundle';
        return readString(entry['kind']);
      })
      .filter((kind): kind is string => Boolean(kind));
    const routeFlags = isRecord(packet?.['route_flags']) ? packet!['route_flags'] : {};
    const explicitTier = readString(spec.metadata?.['evaluator_budget_tier']);
    const tier = selectEvaluatorBudgetTier({
      deliverableCount: Math.max(artifacts.length, this.snapshot.files.length > 0 ? 1 : 0),
      artifactKinds: kinds,
      ...(explicitTier ? { explicitTier } : {}),
      flags: {
        cross_artifact_consistency: routeFlags['cross_artifact_consistency'] === true,
        external_fact_check: routeFlags['external_fact_check'] === true,
        dynamic_content: routeFlags['dynamic_content'] === true,
        interactive_semantics: routeFlags['interactive_semantics'] === true,
        user_intent_alignment: routeFlags['user_intent_alignment'] === true,
      },
    });
    this.budgetTier = tier;
    const elasticityRaw = spec.metadata?.['evaluator_elasticity'];
    const taskRootRunIdRaw = readString(spec.metadata?.['evaluator_task_root_run_id']);
    this.budget = new EvaluatorBudgetController(ctx.db, {
      runId: this.runId,
      tier,
      ...(typeof elasticityRaw === 'number' ? { elasticity: elasticityRaw } : {}),
      ...(taskRootRunIdRaw ? { taskRootRunId: taskRootRunIdRaw } : {}),
      evidenceCount: this.progressEvidenceCount(),
    });
    // Root run id is resolved by the budget controller; mirror it for reporting.
    this.rootRunId = this.budget.rootRunId;
    this.toolCtx = {
      runId: this.runId,
      spec: this.spec,
      ctx: this.ctx,
      snapshot: this.snapshot,
      evidenceSubdir: this.evidenceSubdir,
      evidenceDirAbs: this.evidenceDirAbs,
      ledger: this.ledger,
      jobs: this.jobs,
      cursorStates: this.cursorStates,
      frozenContextLibrary: this.frozenContextLibrary,
      previewArtifactEvidence: this.previewArtifactEvidence,
      previewLibraryEvidence: this.previewLibraryEvidence,
      verificationPacket: () => this.verificationPacket(),
      artifactPreview: () => this.artifactPreview(),
      addEvidence: (input) => this.addEvidence(input),
      markCompactionProgress: () => {
        this.compactionProgressFlag = true;
      },
    };
    // Freeze allowlisted context library text together with the artifact snapshot so later
    // live-disk edits cannot change what the evaluator may read.
    for (const itemId of contextLibraryIds(packet)) {
      ensureFrozenContextLibraryItem({
        itemId,
        packet,
        ctx: this.ctx,
        cache: this.frozenContextLibrary,
      });
    }
  }

  /**
   * Bounded untrusted preview of the frozen snapshot text artifacts plus allowlisted context
   * library items, injected into the evaluator's cold-start user prompt so large content stays
   * in the cached prefix instead of arriving as uncached tool results mid-session.
   */
  artifactPreview(): EvaluatorArtifactPreview {
    if (this.cachedPreview) return this.cachedPreview;
    this.cachedPreview = buildArtifactPreviewWithEvidence({
      snapshot: this.snapshot,
      evidenceSubdir: this.evidenceSubdir,
      packet: this.verificationPacket(),
      ctx: this.ctx,
      ledger: this.ledger,
      frozenContextLibrary: this.frozenContextLibrary,
      previewArtifactEvidence: this.previewArtifactEvidence,
      previewLibraryEvidence: this.previewLibraryEvidence,
    });
    return this.cachedPreview;
  }

  verificationPacket(): Record<string, unknown> | undefined {
    const packet = this.spec.metadata?.['verification_packet'];
    return isRecord(packet) ? packet : undefined;
  }

  isUiArtifact(): boolean {
    return isUiArtifactForVerdict(this.verificationPacket(), this.snapshot);
  }

  artifactFiles(): readonly EvaluatorSnapshotFile[] {
    return this.snapshot.files;
  }

  getSubmittedVerdict(): EvaluatorVerdictSummary | null {
    return this.submittedVerdictSummary;
  }

  getFinalVerdict(): EvaluatorVerdictSummary | null {
    return this.finalVerdictSummary;
  }

  getToolCallCount(): number {
    return this.toolCallCount;
  }

  getVerdictRejections(): number {
    return this.verdictRejections;
  }

  getFuseState(): EvaluatorFuseResult {
    return this.fuseState;
  }

  isFuseTriggered(): boolean {
    return this.fuseState.triggered;
  }

  private addEvidence(input: AddEvidenceInput): EvaluatorEvidenceLedgerEntry {
    const entry = this.ledger.add({
      kind: input.kind,
      toolName: input.toolName,
      result: input.result,
      ...(input.storagePath ? { storagePath: input.storagePath } : {}),
      ...(input.availability ? { availability: input.availability } : {}),
      ...(input.ok !== undefined ? { ok: input.ok } : {}),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      ...(input.failureFlags ? { failureFlags: input.failureFlags } : {}),
      ...(input.imageChecks ? { imageChecks: input.imageChecks } : {}),
    });
    if (input.countsAsProgress !== false) this.compactionProgressFlag = true;
    return entry;
  }

  /** Called by tool guards after every evaluator tool invocation (including rejected verdicts). */
  observeToolCall(name: string, args: unknown, result: unknown): EvaluatorFuseResult {
    this.toolCallCount += 1;
    this.budget.recordToolCall();
    const sanitized = (() => {
      if (!isRecord(result)) return result;
      const copy: Record<string, unknown> = { ...result };
      delete copy['evidence_ref'];
      delete copy['duration_ms'];
      delete copy['started_at'];
      delete copy['exited_at'];
      delete copy['next_cursor'];
      delete copy['elapsed_ms'];
      return copy;
    })();
    this.fuseState = this.fuses.observeToolCall(name, args, sanitized);
    return this.fuseState;
  }

  /**
   * Called at each compaction cycle boundary; a compaction cycle that produced no new usable
   * evidence or job-output growth counts toward the 2-cycle no-progress fuse.
   */
  observeCompactionCycle(): EvaluatorFuseResult {
    const hadProgress = this.compactionProgressFlag;
    this.compactionProgressFlag = false;
    this.lastCompactionProgressAt = Date.now();
    if (this.fuses.state().triggered) {
      this.fuseState = this.fuses.state();
      return this.fuseState;
    }
    this.fuseState = this.fuses.observeCompactionCycle(hadProgress);
    return this.fuseState;
  }

  resetCompactionProgress(): void {
    this.compactionProgressFlag = false;
  }

  getLastCompactionProgressAt(): number {
    return this.lastCompactionProgressAt;
  }

  private progressEvidenceCount(): number {
    // Frozen-preview evidence refs are issued while building the cold-start prompt (not as
    // agent progress), so exclude every `frozen_preview` ledger entry consistently at both
    // session construction and per-round budget checks.
    return this.ledger.list().filter((entry) => entry.tool_name !== 'frozen_preview').length;
  }

  checkBudgetBeforeRound(elapsedMs: number): {
    readonly action: 'continue' | 'checkpoint_continue' | 'stop';
    readonly reason?: 'hard_budget_exhausted' | 'budget_checkpoint' | undefined;
    readonly state: ReturnType<EvaluatorBudgetController['stateSnapshot']>;
  } {
    return this.budget.check(elapsedMs, this.progressEvidenceCount());
  }

  noteUserBudgetAddition(costUsd: number): void {
    this.budget.noteUserAddition(costUsd);
  }

  /**
   * Persists the final verdict (or an honest unavailable fallback when no valid verdict was
   * submitted) and returns it. Never fabricates a pass.
   */
  finalizeVerdict(fallbackReason?: string): EvaluatorVerdictSummary {
    if (this.finalVerdictSummary) return this.finalVerdictSummary;
    const verdict =
      fallbackReason !== undefined
        ? fallbackEvaluatorVerdict(fallbackReason, fallbackReason)
        : (this.submittedVerdictSummary ??
          fallbackEvaluatorVerdict(
            'Evaluator ended without a valid submit_verdict result.',
            'env_unavailable',
          ));
    this.finalVerdictSummary = verdict;
    persistEvaluatorVerdict(this.ctx.db, this.runId, verdict);
    return verdict;
  }

  // ---------------------------------------------------------------------------
  // Primitive 1-4: artifact_read / artifact_glob / artifact_grep / read_library
  // ---------------------------------------------------------------------------

  artifactRead(input: {
    readonly root?: 'artifact' | 'evidence' | 'scratch_logs' | undefined;
    readonly path: string;
    readonly start_line?: number | undefined;
    readonly end_line?: number | undefined;
    readonly max_chars?: number | undefined;
  }): Record<string, unknown> {
    return executeArtifactRead(this.toolCtx, input);
  }

  artifactGlob(input: {
    readonly pattern?: string | undefined;
    readonly limit?: number | undefined;
  }): Record<string, unknown> {
    return executeArtifactGlob(this.toolCtx, input);
  }

  async artifactGrep(input: {
    readonly query: string;
    readonly is_regex?: boolean | undefined;
    readonly include?: readonly string[] | undefined;
    readonly exclude?: readonly string[] | undefined;
    readonly context_lines?: number | undefined;
    readonly case_sensitive?: boolean | undefined;
    readonly multiline?: boolean | undefined;
    readonly max_hits?: number | undefined;
  }): Promise<Record<string, unknown>> {
    return executeArtifactGrep(this.toolCtx, input);
  }

  readLibrary(input: {
    readonly item_id: string;
    readonly cursor?: string | undefined;
    readonly max_chars?: number | undefined;
  }): Record<string, unknown> {
    return executeReadLibrary(this.toolCtx, input);
  }

  // ---------------------------------------------------------------------------
  // Primitive 5-6: verify_exec + verify_job_start/poll/kill (clean-room broker)
  // ---------------------------------------------------------------------------

  async verifyExec(input: {
    readonly argv: readonly string[];
    readonly cwd?: string | undefined;
    readonly timeout_ms?: number | undefined;
    readonly max_output_chars?: number | undefined;
    readonly stdin?: string | undefined;
  }): Promise<Record<string, unknown>> {
    return executeVerifyExec(this.toolCtx, input);
  }

  async verifyJobStart(input: {
    readonly argv: readonly string[];
    readonly cwd?: string | undefined;
    readonly label?: string | undefined;
    readonly timeout_ms?: number | undefined;
    readonly stdin?: string | undefined;
  }): Promise<Record<string, unknown>> {
    return executeVerifyJobStart(this.toolCtx, input);
  }

  async verifyJobPoll(input: {
    readonly job_id: string;
    readonly cursor?: number | undefined;
    readonly wait_ms?: number | undefined;
    readonly max_chars?: number | undefined;
  }): Promise<Record<string, unknown>> {
    return executeVerifyJobPoll(this.toolCtx, input);
  }

  async verifyJobKill(input: {
    readonly job_id: string;
    readonly signal?: 'SIGTERM' | 'SIGKILL' | undefined;
  }): Promise<Record<string, unknown>> {
    return executeVerifyJobKill(this.toolCtx, input);
  }

  // ---------------------------------------------------------------------------
  // Primitive 7-8: verify_browser + inspect_image
  // ---------------------------------------------------------------------------

  async verifyBrowser(input: {
    readonly artifact_path?: string | undefined;
    readonly steps?:
      | readonly {
          readonly action:
            | 'wait_for'
            | 'click'
            | 'fill'
            | 'press'
            | 'screenshot'
            | 'reload'
            | 'assert_visible'
            | 'assert_hidden'
            | 'assert_text'
            | 'assert_not_text';
          readonly selector?: string | undefined;
          readonly text?: string | undefined;
          readonly timeout_ms?: number | undefined;
        }[]
      | undefined;
    readonly viewport?: { readonly width: number; readonly height: number } | undefined;
    readonly full_page?: boolean | undefined;
    readonly timeout_ms?: number | undefined;
  }): Promise<Record<string, unknown>> {
    return executeVerifyBrowser(this.toolCtx, input);
  }

  async inspectImage(input: {
    readonly source: {
      readonly artifact_path?: string | undefined;
      readonly evidence_ref?: string | undefined;
    };
    readonly checks?: readonly InspectImageCheck[] | undefined;
  }): Promise<Record<string, unknown>> {
    return executeInspectImage(this.toolCtx, input);
  }

  // ---------------------------------------------------------------------------
  // Terminal submit_verdict strong evidence validation
  // ---------------------------------------------------------------------------

  submitVerdict(rawInput: SubmitVerdict | unknown): Record<string, unknown> {
    if (this.ctx.abortSignal.aborted) {
      return {
        ok: false,
        accepted: false,
        error_code: 'ERR_EVALUATOR_CANCELLED',
        message: 'Evaluator was cancelled before the verdict could be accepted.',
        invalid_refs: [],
        guidance: 'Do not retry after cancellation; the caller records an unavailable verdict.',
      };
    }
    const packetCriteriaRaw = this.verificationPacket()?.['criteria'];
    const packetCriteria = Array.isArray(packetCriteriaRaw)
      ? packetCriteriaRaw.filter((item): item is string => typeof item === 'string')
      : [];
    const validation = validateSubmitVerdict(rawInput, this.ledger, packetCriteria, {
      uiArtifact: this.isUiArtifact(),
    });
    if (!validation.ok) {
      this.verdictRejections += 1;
      // Rejection results become the uncached tail of the next correction turn; keep them
      // actionable but tightly bounded so repeated invalid submissions cannot blow the 97%
      // warm-cache budget.
      return {
        ok: false,
        accepted: false,
        error_code: validation.errorCode,
        message: validation.message.slice(0, 180),
        invalid_refs: validation.invalidRefs.slice(0, 8),
        guidance: validation.guidance.slice(0, 180),
      };
    }
    this.submittedVerdictSummary = validation.verdict;
    persistEvaluatorVerdict(this.ctx.db, this.runId, validation.verdict);
    return {
      ok: true,
      accepted: true,
      verdict: validation.verdict.verdict,
      summary: validation.verdict.reasons[0] ?? '',
      evidence_refs: validation.verdict.evidence_refs,
      required_changes: validation.verdict.required_changes,
    };
  }

  // ---------------------------------------------------------------------------
  // Cleanup: terminate any still-running verification jobs on session exit
  // ---------------------------------------------------------------------------

  async cleanup(): Promise<void> {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    await cleanupVerifyJobs(this.toolCtx);
  }
}

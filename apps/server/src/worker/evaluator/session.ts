import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_SANDBOX_IMAGE,
  clipUntrustedText,
  wrapUntrustedArtifact,
  type BrokerJobStartInput,
  type EvalBudgetTier,
  type EvaluatorEvidenceKind,
  type EvaluatorEvidenceLedgerEntry,
  type InspectImageCheck,
  type SubmitVerdict,
  InspectImageCheckSchema,
} from '@ailora/protocol';
import { guessMimeType, resolveSafeDataPath } from '../../config/workspace-fs.js';
import {
  extractReadableDocumentText,
  isExtractableOfficeDocument,
  isPlainTextMime,
} from '../../config/office-preview.js';
import { parseBundleManifestJson } from '../../config/bundle-static.js';
import { projectModelText } from '../../llm/projection.js';
import { searchWorkspace } from '../search-engine.js';
import { globToRegExp } from '../builtin-tool-utils.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../adapter.js';
import { EvaluatorBudgetController, selectEvaluatorBudgetTier } from './budgets.js';
import {
  buildEvaluatorArtifactPreview,
  buildEvaluatorLibraryPreviews,
  EVALUATOR_PREVIEW_TOTAL_CHARS,
  stageEvaluatorArtifacts,
  type EvaluatorArtifactPreview,
  type EvaluatorArtifactSource,
} from './artifacts.js';

export const DEFAULT_ARTIFACT_READ_MAX_CHARS = 24_576;
import { EvaluatorEvidenceLedger, sha256Text } from './evidence.js';
import { EvaluatorFuses, type EvaluatorFuseResult } from './fuses.js';
import {
  analyzeImage,
  ALL_INSPECT_IMAGE_CHECKS,
  DETERMINISTIC_IMAGE_CHECKS,
  VISION_IMAGE_CHECKS,
  detectImageFormat,
  type ImageVisionAnalyzer,
} from './image.js';
import {
  fallbackEvaluatorVerdict,
  persistEvaluatorVerdict,
  validateSubmitVerdict,
  type EvaluatorVerdictSummary,
} from './verdict.js';

export const EVALUATOR_SNAPSHOT_METADATA_KEY = 'evaluator_snapshot';
export const EVALUATOR_EVIDENCE_CONTEXT_KEY = 'evaluator_evidence_v1';

export interface EvaluatorSnapshotFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface EvaluatorSnapshotArtifactRef {
  readonly artifactId: string;
  readonly libraryItemId?: string | undefined;
  readonly storagePath?: string | undefined;
  readonly path: string;
  readonly surface: 'micro_card' | 'app_bundle';
  readonly directory: boolean;
  readonly bundleId?: string | undefined;
  readonly bundleManifestJson?: string | undefined;
}

export interface EvaluatorSnapshotMetadata {
  readonly snapshot_id: string;
  readonly artifact_subdir: string;
  readonly artifact_sha256: string;
  readonly entry_path: string;
  readonly entry_surface?: 'micro_card' | 'app_bundle' | undefined;
  readonly files: readonly EvaluatorSnapshotFile[];
  readonly artifacts?: readonly EvaluatorSnapshotArtifactRef[] | undefined;
  readonly evidence_subdir?: string | undefined;
}

interface ResolvedSnapshot {
  readonly snapshotId: string;
  readonly artifactSubdir: string;
  readonly artifactDirAbs: string;
  readonly artifactSha256: string;
  readonly entryPath: string;
  readonly entrySurface: 'micro_card' | 'app_bundle';
  readonly files: readonly EvaluatorSnapshotFile[];
  readonly artifacts: readonly EvaluatorSnapshotArtifactRef[];
}

interface FrozenContextLibraryItem {
  readonly itemId: string;
  readonly title: string;
  readonly artifactKind: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly createdAt: string;
  readonly storagePath: string;
  readonly rawContent: string;
  readonly sha256: string;
  readonly sourceTruncated: boolean;
}

const MAX_FROZEN_CONTEXT_LIBRARY_BYTES = 16 * 1024 * 1024;
const MAX_EVIDENCE_LOG_READ_BYTES = 16 * 1024 * 1024;
const MAX_ARTIFACT_READ_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_READ_BYTES = 50 * 1024 * 1024;
const MAX_SNAPSHOT_READ_BYTES = 64 * 1024 * 1024;
const HAS_PROC_FD = process.platform === 'linux' && existsSync('/proc/self/fd');
const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const DIR_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

function codedFsError(code: string, message: string): Error & { readonly code: string } {
  const error = new Error(message) as Error & { readonly code: string };
  Object.defineProperty(error, 'code', { value: code, enumerable: true });
  return error;
}

function evidencePathViolation(message: string): Error & { readonly code: string } {
  return codedFsError('ERR_EVIDENCE_PATH_VIOLATION', message);
}

interface JobState {
  readonly jobId: string;
  readonly approvalId: string;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly createdAtMs: number;
  status: 'running' | 'exited' | 'killed' | 'failed';
  exitCode: number | null;
  outputBytes: number;
  endedAt: string | null;
}

interface CursorState {
  readonly stdout: number;
  readonly stderr: number;
  readonly broker: number;
}

function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Wraps an evaluator-derived path/title so it stays untrusted data in tool results. */
function wrapEvaluatorText(source: string, value: string, maxContentChars = 1024): string {
  return wrapUntrustedArtifact(source, value, { maxContentChars });
}

function validateContainerCwd(raw: string | undefined):
  | { readonly ok: true; readonly cwd: string }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  const input = raw ?? '/scratch';
  if (typeof input !== 'string' || input.length === 0 || input.length > 512) {
    return { ok: false, error: 'cwd is invalid' };
  }
  if (input.includes('\0') || input.includes('\\')) {
    return { ok: false, error: 'cwd contains forbidden characters' };
  }
  const normalized = posix.normalize(input);
  if (normalized !== input.replace(/\/+$/, '') && normalized !== '/') {
    return { ok: false, error: 'cwd must be a normalized path under /scratch or /artifact' };
  }
  if (normalized.split('/').includes('..')) {
    return { ok: false, error: 'cwd cannot contain .. traversal' };
  }
  const allowed =
    normalized === '/scratch' ||
    normalized.startsWith('/scratch/') ||
    normalized === '/artifact' ||
    normalized.startsWith('/artifact/');
  if (!allowed) {
    return { ok: false, error: 'cwd must stay under /scratch or /artifact' };
  }
  return { ok: true, cwd: normalized };
}

function parseSnapshotMetadata(raw: unknown): EvaluatorSnapshotMetadata | null {
  if (!isRecord(raw)) return null;
  const snapshotId = readString(raw['snapshot_id']);
  const artifactSubdir = readString(raw['artifact_subdir']);
  const artifactSha256 = readString(raw['artifact_sha256']);
  const entryPath = readString(raw['entry_path']) ?? '/';
  if (!snapshotId || !artifactSubdir || !artifactSha256) return null;
  if (!/^artifacts\/[a-zA-Z0-9_-]+$/.test(artifactSubdir)) return null;
  const filesRaw = Array.isArray(raw['files']) ? raw['files'] : [];
  const files: EvaluatorSnapshotFile[] = [];
  for (const item of filesRaw) {
    if (!isRecord(item)) continue;
    const path = readString(item['path']);
    const sha = readString(item['sha256']);
    const bytes = readPositiveInt(item['bytes']);
    if (!path || !sha || bytes === undefined) continue;
    files.push({ path, sha256: sha, bytes });
  }
  const evidenceSubdir = readString(raw['evidence_subdir']);
  const rawSurface = readString(raw['entry_surface']);
  const entrySurface =
    rawSurface === 'app_bundle' || rawSurface === 'micro_card' ? rawSurface : undefined;
  const artifactsRaw = Array.isArray(raw['artifacts']) ? raw['artifacts'] : [];
  const artifacts: EvaluatorSnapshotArtifactRef[] = [];
  for (const item of artifactsRaw) {
    if (!isRecord(item)) continue;
    const artifactId = readString(item['artifactId']);
    const path = readString(item['path']);
    const surface = readString(item['surface']);
    if (!artifactId || !path || (surface !== 'micro_card' && surface !== 'app_bundle')) continue;
    const normalizedPath = path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalizedPath || normalizedPath.split('/').includes('..')) continue;
    const libraryItemId = readString(item['libraryItemId']);
    const storagePath = readString(item['storagePath']);
    const bundleId = readString(item['bundleId']);
    const bundleManifestJson = readString(item['bundleManifestJson']);
    artifacts.push({
      artifactId,
      ...(libraryItemId ? { libraryItemId } : {}),
      ...(storagePath ? { storagePath } : {}),
      path: normalizedPath,
      surface,
      directory: item['directory'] === true,
      ...(bundleId ? { bundleId } : {}),
      ...(bundleManifestJson ? { bundleManifestJson } : {}),
    });
  }
  return {
    snapshot_id: snapshotId,
    artifact_subdir: artifactSubdir,
    artifact_sha256: artifactSha256,
    entry_path: entryPath.startsWith('/') ? entryPath : `/${entryPath}`,
    ...(entrySurface ? { entry_surface: entrySurface } : {}),
    files,
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(evidenceSubdir ? { evidence_subdir: evidenceSubdir } : {}),
  };
}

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
  private nextCursor = 0;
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
  private readonly previewArtifactEvidence = new Map<
    string,
    { readonly ref: string; readonly sha256: string }
  >();
  private readonly previewLibraryEvidence = new Map<
    string,
    { readonly ref: string; readonly sha256: string }
  >();

  constructor(
    readonly spec: WorkerTaskSpec,
    readonly ctx: WorkerExecutionContext,
  ) {
    this.runId = spec.runId;
    this.evidenceSubdir = `tasks/${this.runId}-evidence`;
    this.evidenceDirAbs = this.prepareEvidenceDirectories();
    this.snapshot = this.resolveSnapshot();
    this.ledger = new EvaluatorEvidenceLedger(ctx.db, {
      evaluatorRunId: this.runId,
      artifactSha256: this.snapshot.artifactSha256,
    });
    this.fuses = new EvaluatorFuses();
    const packet = this.verificationPacket();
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
    // Freeze allowlisted context library text together with the artifact snapshot so later
    // live-disk edits cannot change what the evaluator may read.
    for (const itemId of this.contextLibraryIds()) {
      this.ensureFrozenContextLibraryItem(itemId);
    }
  }

  private prepareEvidenceDirectories(): string {
    const safe = resolveSafeDataPath(this.ctx.dataDir, this.evidenceSubdir);
    const abs = safe.absPath;
    this.assertSafeDirectoryChain(this.ctx.dataDir, this.evidenceSubdir, true);
    for (const sub of ['logs', 'jobs', 'scripts', 'screenshots']) {
      this.assertSafeDirectoryChain(abs, sub, true);
    }
    for (const dir of [
      abs,
      join(abs, 'logs'),
      join(abs, 'jobs'),
      join(abs, 'scripts'),
      join(abs, 'screenshots'),
    ]) {
      try {
        chmodSync(dir, 0o770);
      } catch {
        // Best-effort on Windows/non-POSIX mounts.
      }
    }
    return abs;
  }

  private resolveSnapshot(): ResolvedSnapshot {
    const fromMetadata = parseSnapshotMetadata(
      this.spec.metadata?.[EVALUATOR_SNAPSHOT_METADATA_KEY],
    );
    if (fromMetadata) {
      const safe = resolveSafeDataPath(this.ctx.dataDir, fromMetadata.artifact_subdir);
      return {
        snapshotId: fromMetadata.snapshot_id,
        artifactSubdir: fromMetadata.artifact_subdir,
        artifactDirAbs: safe.absPath,
        artifactSha256: fromMetadata.artifact_sha256,
        entryPath: fromMetadata.entry_path,
        entrySurface: fromMetadata.entry_surface ?? 'micro_card',
        files: fromMetadata.files,
        artifacts: fromMetadata.artifacts ?? [],
      };
    }
    const packet = this.verificationPacket();
    const packetArtifacts = Array.isArray(packet?.['artifacts']) ? packet!['artifacts'] : [];
    const sources: EvaluatorArtifactSource[] = [];
    for (const entry of packetArtifacts) {
      if (!isRecord(entry)) continue;
      const libraryItemId = readString(entry['library_item_id']);
      const row = libraryItemId
        ? (this.ctx.db
            .prepare(
              `SELECT id, title, artifact_kind, storage_path, mime_type, presentation_surface,
                      bundle_manifest_json
               FROM library_items WHERE id = ? AND deleted_at IS NULL`,
            )
            .get(libraryItemId) as
            | {
                id: string;
                title: string;
                artifact_kind: string;
                storage_path: string;
                mime_type?: string;
                presentation_surface?: string;
                bundle_manifest_json?: string | null;
              }
            | undefined)
        : undefined;
      sources.push({
        artifactId: libraryItemId ?? 'artifact',
        ...(libraryItemId ? { libraryItemId } : {}),
        title: row?.title ?? readString(entry['title']) ?? 'artifact',
        kind: row?.artifact_kind ?? readString(entry['kind']) ?? 'file',
        ...(row?.storage_path ? { storagePath: row.storage_path } : {}),
        ...(readString(entry['path_ref']) ? { pathRef: readString(entry['path_ref'])! } : {}),
        ...(row?.mime_type || readString(entry['mime_type'])
          ? { mimeType: (row?.mime_type ?? readString(entry['mime_type']))! }
          : {}),
        ...(row?.presentation_surface === 'app_bundle'
          ? {
              presentationSurface: 'app_bundle' as const,
              ...(row.bundle_manifest_json ? { bundleManifestJson: row.bundle_manifest_json } : {}),
            }
          : {}),
      });
    }
    const staged = stageEvaluatorArtifacts({
      dataDir: this.ctx.dataDir,
      runId: this.runId,
      artifacts: sources,
    });
    return {
      snapshotId: staged.snapshotId,
      artifactSubdir: staged.artifactSubdir,
      artifactDirAbs: staged.artifactDirAbs,
      artifactSha256: staged.artifactSha256,
      entryPath: staged.entryPath,
      entrySurface: staged.entrySurface,
      files: staged.files,
      artifacts: staged.artifacts,
    };
  }

  /**
   * Bounded untrusted preview of the frozen snapshot text artifacts plus allowlisted context
   * library items, injected into the evaluator's cold-start user prompt so large content stays
   * in the cached prefix instead of arriving as uncached tool results mid-session.
   */
  artifactPreview(): EvaluatorArtifactPreview {
    if (this.cachedPreview) return this.cachedPreview;
    const artifactPreview = buildEvaluatorArtifactPreview(
      this.snapshot.artifactDirAbs,
      this.snapshot.snapshotId,
      this.snapshot.files,
      this.snapshot.entryPath,
      (source, content, options) => wrapUntrustedArtifact(source, content, options),
    );
    const contextIdsRaw = this.verificationPacket()?.['context_library_item_ids'];
    const contextIds = Array.isArray(contextIdsRaw)
      ? contextIdsRaw.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const items: Array<{
      item_id: string;
      title: string;
      sha256: string;
      bytes: number;
      rawContent: string;
      sourceTruncated: boolean;
    }> = [];
    for (const itemId of contextIds) {
      const frozen = this.ensureFrozenContextLibraryItem(itemId);
      if (!frozen || frozen.bytes > 1024 * 1024) continue;
      items.push({
        item_id: frozen.itemId,
        title: frozen.title,
        sha256: frozen.sha256,
        bytes: frozen.bytes,
        rawContent: frozen.rawContent,
        sourceTruncated: frozen.sourceTruncated,
      });
    }
    const remaining = Math.max(
      0,
      EVALUATOR_PREVIEW_TOTAL_CHARS - artifactPreview.total_preview_chars,
    );
    const previewedBySha = new Map<string, string>();
    for (const file of artifactPreview.files) {
      if (file.complete && !previewedBySha.has(file.sha256)) {
        previewedBySha.set(file.sha256, file.path);
      }
    }
    const libraryItems = buildEvaluatorLibraryPreviews({
      items,
      remainingChars: remaining,
      dedupeBySha: previewedBySha,
      wrap: (source, content, options) => wrapUntrustedArtifact(source, content, options),
    });
    const libraryChars = libraryItems.reduce(
      (sum, item) => sum + (item.duplicate_of_artifact ? 0 : item.total_chars),
      0,
    );
    this.cachedPreview = this.attachPreviewEvidence({
      files: artifactPreview.files,
      ...(libraryItems.length > 0 ? { library_items: libraryItems } : {}),
      omitted_files: artifactPreview.omitted_files,
      total_preview_chars: artifactPreview.total_preview_chars + libraryChars,
    });
    return this.cachedPreview;
  }

  /**
   * Attaches real session evidence refs to frozen previews (both complete previews and bounded
   * `[0..previewed_chars]` slices of oversized files). The preview text is already part of the
   * immutable cold-start prompt, so issuing a preview ref eliminates wasted receipt round-trips;
   * incomplete previews still keep `preview_complete: false` so explicit `artifact_read` /
   * `read_library` calls return full requested content beyond the previewed prefix.
   */
  private attachPreviewEvidence(preview: EvaluatorArtifactPreview): EvaluatorArtifactPreview {
    const files = preview.files.map((file) => {
      const previewedChars = file.previewed_chars ?? (file.complete ? file.total_chars : 0);
      if (!file.complete && previewedChars <= 0) return file;
      const wrappedPath = wrapEvaluatorText(
        `artifact://${this.snapshot.snapshotId}/${file.path}`,
        file.path,
      );
      const payload = {
        root: 'artifact',
        path: wrappedPath,
        sha256: file.sha256,
        total_chars: file.total_chars,
        previewed_chars: previewedChars,
        preview_range: [0, previewedChars],
        content_omitted: true,
        content_in_preview: true,
        preview_path: wrappedPath,
        preview_complete: file.complete,
      };
      const entry = this.ledger.add({
        kind: 'artifact_read',
        toolName: 'frozen_preview',
        result: { ...payload, content_sha256: file.sha256 },
        storagePath: this.dataRelativeFor('artifact', file.path),
      });
      if (file.complete) {
        this.previewArtifactEvidence.set(file.path, {
          ref: entry.evidence_ref,
          sha256: file.sha256,
        });
      }
      return { ...file, evidence_ref: entry.evidence_ref };
    });
    const libraryItems = (preview.library_items ?? []).map((item) => {
      const previewedChars = item.previewed_chars ?? (item.complete ? item.total_chars : 0);
      if (!item.complete && previewedChars <= 0) return item;
      const frozen = this.ensureFrozenContextLibraryItem(item.item_id);
      if (!frozen) return item;
      const sourceUri = `library://${item.item_id}`;
      const duplicateRef = item.duplicate_of_artifact;
      const duplicateArtifactUri = duplicateRef
        ? `artifact://${this.snapshot.snapshotId}/${duplicateRef}`
        : undefined;
      const wrappedDuplicatePath = duplicateRef
        ? wrapEvaluatorText(`artifact://${this.snapshot.snapshotId}/${duplicateRef}`, duplicateRef)
        : undefined;
      const previewPath = duplicateArtifactUri
        ? wrapEvaluatorText(`${sourceUri}#preview-path`, duplicateArtifactUri)
        : sourceUri;
      const metadata = {
        title: wrapUntrustedArtifact(sourceUri, frozen.title),
        artifact_kind: frozen.artifactKind,
        mime_type: frozen.mimeType,
        bytes: frozen.bytes,
        created_at: frozen.createdAt,
      };
      const payload = {
        item_id: item.item_id,
        offset: 0,
        total_chars: item.total_chars,
        previewed_chars: previewedChars,
        preview_range: [0, previewedChars],
        content_sha256: item.sha256,
        metadata,
        source_uri: sourceUri,
        content_omitted: true,
        content_in_preview: true,
        preview_path: previewPath,
        preview_complete: item.complete,
        ...(wrappedDuplicatePath ? { duplicate_of_artifact: wrappedDuplicatePath } : {}),
      };
      const entry = this.ledger.add({
        kind: 'read_library',
        toolName: 'frozen_preview',
        result: payload,
        storagePath: frozen.storagePath,
      });
      if (item.complete) {
        this.previewLibraryEvidence.set(item.item_id, {
          ref: entry.evidence_ref,
          sha256: item.sha256,
        });
      }
      return { ...item, evidence_ref: entry.evidence_ref };
    });
    return {
      ...preview,
      files,
      ...(preview.library_items !== undefined ? { library_items: libraryItems } : {}),
    };
  }

  verificationPacket(): Record<string, unknown> | undefined {
    const packet = this.spec.metadata?.['verification_packet'];
    return isRecord(packet) ? packet : undefined;
  }

  isUiArtifact(): boolean {
    return this.isUiArtifactForVerdict();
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

  private addEvidence(input: {
    readonly kind: EvaluatorEvidenceKind;
    readonly toolName: string;
    readonly result: Record<string, unknown>;
    readonly storagePath?: string | undefined;
    readonly availability?: 'full' | 'partial' | 'unavailable' | undefined;
    readonly ok?: boolean | undefined;
    readonly exitCode?: number | undefined;
    readonly failureFlags?: readonly string[] | undefined;
    readonly imageChecks?: readonly InspectImageCheck[] | undefined;
    readonly countsAsProgress?: boolean | undefined;
  }): EvaluatorEvidenceLedgerEntry {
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
  // Path safety helpers
  // ---------------------------------------------------------------------------

  private normalizeRelPath(
    raw: string,
    rootPrefixes: readonly string[],
  ):
    | {
        readonly ok: true;
        readonly rel: string;
      }
    | {
        readonly ok: false;
        readonly error: string;
      } {
    let value = raw.replace(/\\/g, '/').trim();
    if (!value) return { ok: false, error: 'path is empty' };
    if (value.includes('\0')) return { ok: false, error: 'path contains NUL' };
    for (const prefix of rootPrefixes) {
      if (value === prefix || value === prefix.replace(/\/$/, '')) {
        return { ok: true, rel: '.' };
      }
      if (value.startsWith(`${prefix}/`)) {
        value = value.slice(prefix.length + 1);
        break;
      }
    }
    if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)) {
      return { ok: false, error: 'absolute paths are not allowed' };
    }
    const segments = value.split('/');
    for (const segment of segments) {
      if (segment === '..' || segment === '.') {
        return { ok: false, error: 'path traversal is not allowed' };
      }
      if (segment.length === 0) continue;
    }
    const rel = segments.filter((segment) => segment.length > 0).join('/');
    if (!rel) return { ok: false, error: 'path is empty' };
    return { ok: true, rel };
  }

  private resolveSafeFile(
    rootAbs: string,
    rawPath: string,
    rootPrefixes: readonly string[],
  ):
    | { readonly ok: true; readonly rel: string; readonly absPath: string }
    | {
        readonly ok: false;
        readonly error: string;
      } {
    const normalized = this.normalizeRelPath(rawPath, rootPrefixes);
    if (!normalized.ok) return normalized;
    const resolved = resolve(rootAbs, normalized.rel);
    if (resolved !== rootAbs && !resolved.startsWith(rootAbs + sep)) {
      return { ok: false, error: 'path escapes evaluator root' };
    }
    // Reject any symlink in the path chain, even if the final target stays inside the root.
    let cursor = rootAbs;
    for (const segment of normalized.rel.split('/').filter(Boolean)) {
      cursor = join(cursor, segment);
      try {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) {
          return { ok: false, error: 'symbolic links are not allowed' };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          return { ok: false, error: 'path could not be inspected safely' };
        }
        break;
      }
    }
    return { ok: true, rel: normalized.rel, absPath: resolved };
  }

  private procFdChild(dirFd: number, name: string): string {
    return `/proc/self/fd/${dirFd}/${name}`;
  }

  /** Legacy lstat-walk fallback for platforms without /proc/self/fd directory descriptors. */
  private assertSafeDirectoryChainLegacy(rootAbs: string, relDir: string, create: boolean): string {
    const root = resolve(rootAbs);
    let rootStat;
    try {
      rootStat = lstatSync(root);
    } catch {
      throw evidencePathViolation('Evaluator root directory is unavailable');
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw evidencePathViolation('Evaluator root is not a safe directory');
    }
    const segments = relDir.split(/[\\/]+/).filter((segment) => segment.length > 0);
    let cursor = root;
    for (const segment of segments) {
      if (segment === '.' || segment === '..' || segment.includes('\0')) {
        throw evidencePathViolation('Evaluator evidence path is invalid');
      }
      cursor = join(cursor, segment);
      let st;
      try {
        st = lstatSync(cursor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw evidencePathViolation('Evaluator evidence path could not be inspected safely');
        }
        if (!create) {
          throw error;
        }
        try {
          mkdirSync(cursor, { mode: 0o770 });
        } catch (mkdirError) {
          if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
        }
        try {
          st = lstatSync(cursor);
        } catch {
          throw evidencePathViolation('Evaluator evidence directory could not be verified');
        }
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw evidencePathViolation(
          'Evaluator evidence path cannot be or traverse a symbolic link or non-directory',
        );
      }
    }
    return cursor;
  }

  /**
   * Anchors a directory chain to open directory descriptors (Linux /proc/self/fd), so an
   * untrusted sandbox process cannot swap a parent directory for a symlink between validation
   * and file open/rename. On platforms without procfs it falls back to the lstat walk plus
   * post-open identity verification.
   */
  private openSafeDirFd(
    rootAbs: string,
    relDir: string,
    create: boolean,
  ): { readonly fd: number; readonly absDir: string } {
    if (!HAS_PROC_FD) {
      return { fd: -1, absDir: this.assertSafeDirectoryChainLegacy(rootAbs, relDir, create) };
    }
    const root = resolve(rootAbs);
    let fd: number;
    try {
      fd = openSync(root, DIR_OPEN_FLAGS);
    } catch {
      throw evidencePathViolation('Evaluator root directory is unavailable');
    }
    try {
      const rootStat = fstatSync(fd);
      if (!rootStat.isDirectory()) {
        throw evidencePathViolation('Evaluator root is not a safe directory');
      }
      let absDir = root;
      const segments = relDir.split(/[\\/]+/).filter((segment) => segment.length > 0);
      for (const segment of segments) {
        if (segment === '.' || segment === '..' || segment.includes('\0')) {
          throw evidencePathViolation('Evaluator evidence path is invalid');
        }
        const childPath = this.procFdChild(fd, segment);
        let childFd: number;
        try {
          childFd = openSync(childPath, DIR_OPEN_FLAGS);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' && create) {
            try {
              mkdirSync(childPath, { mode: 0o770 });
            } catch (mkdirError) {
              if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw evidencePathViolation(
                  'Evaluator evidence directory could not be created safely',
                );
              }
            }
            try {
              childFd = openSync(childPath, DIR_OPEN_FLAGS);
            } catch (retryError) {
              if ((retryError as NodeJS.ErrnoException).code === 'ENOENT') throw retryError;
              throw evidencePathViolation('Evaluator evidence directory could not be verified');
            }
          } else if (code === 'ENOENT') {
            throw error;
          } else {
            throw evidencePathViolation(
              'Evaluator evidence path cannot be or traverse a symbolic link or non-directory',
            );
          }
        }
        const childStat = fstatSync(childFd);
        if (!childStat.isDirectory()) {
          closeSync(childFd);
          throw evidencePathViolation(
            'Evaluator evidence path cannot be or traverse a symbolic link or non-directory',
          );
        }
        closeSync(fd);
        fd = childFd;
        absDir = join(absDir, segment);
      }
      return { fd, absDir };
    } catch (error) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure while unwinding
      }
      throw error;
    }
  }

  /**
   * Walks an existing directory chain under a trusted root without following symlinks, creating
   * missing components only when requested. Sandbox-writable mounts can contain planted links;
   * host-side reads/writes must never traverse them.
   */
  private assertSafeDirectoryChain(rootAbs: string, relDir: string, create: boolean): string {
    if (!HAS_PROC_FD) {
      return this.assertSafeDirectoryChainLegacy(rootAbs, relDir, create);
    }
    const opened = this.openSafeDirFd(rootAbs, relDir, create);
    closeSync(opened.fd);
    return opened.absDir;
  }

  /**
   * Post-open verification for platforms without dirfd anchoring: the opened descriptor must
   * still resolve inside the trusted root and match the on-disk path's inode identity.
   */
  private assertOpenedFileSafe(
    rootAbs: string,
    absPath: string,
    fdStat: ReturnType<typeof fstatSync>,
  ): void {
    let realRoot: string;
    let realFile: string;
    try {
      realRoot = realpathSync(resolve(rootAbs));
      realFile = realpathSync(absPath);
    } catch {
      throw evidencePathViolation('Evaluator file path changed during validation');
    }
    if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) {
      throw evidencePathViolation('Evaluator file path escaped its trusted root during validation');
    }
    let pathStat;
    try {
      pathStat = lstatSync(absPath);
    } catch {
      throw evidencePathViolation('Evaluator file path changed during validation');
    }
    if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
      throw evidencePathViolation(
        'Evaluator file path cannot be a symbolic link or non-regular file',
      );
    }
    if (pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
      throw evidencePathViolation('Evaluator file identity changed during validation');
    }
  }

  private resolveUnderTrustedRoot(
    rootAbs: string,
    pathOrRel: string,
  ): {
    readonly root: string;
    readonly absPath: string;
    readonly relPath: string;
  } {
    const root = resolve(rootAbs);
    const absPath = isAbsolute(pathOrRel) ? resolve(pathOrRel) : resolve(root, pathOrRel);
    if (absPath !== root && !absPath.startsWith(root + sep)) {
      throw evidencePathViolation('Evaluator path escapes its trusted root');
    }
    const relPath = relative(root, absPath);
    if (
      relPath.length === 0 ||
      isAbsolute(relPath) ||
      relPath.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.')
    ) {
      throw evidencePathViolation('Evaluator path is invalid');
    }
    return { root, absPath, relPath };
  }

  /** Reads a bounded regular file from an already-open descriptor. */
  private readBoundedFd(fd: number, maxBytes: number): Buffer {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw evidencePathViolation('Evaluator file is not a regular file');
    }
    if (fdStat.size > maxBytes) {
      throw codedFsError('ERR_FILE_TOO_LARGE', 'Evaluator file exceeds its read cap');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const remaining = maxBytes + 1 - total;
      const readLength = Math.min(chunk.length, remaining);
      const read = readSync(fd, chunk, 0, readLength, null);
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) {
        throw codedFsError('ERR_FILE_TOO_LARGE', 'Evaluator file exceeds its read cap');
      }
      chunks.push(Buffer.from(chunk.subarray(0, read)));
    }
    return Buffer.concat(chunks, total);
  }

  /**
   * Host-side evidence/snapshot read anchored to an open parent directory descriptor on Linux
   * (closing the parent-symlink TOCTOU), with post-open identity verification as the portable
   * fallback. O_NOFOLLOW rejects a symlink final component; the read is size-capped.
   */
  private safeReadUnderRoot(rootAbs: string, pathOrRel: string, maxBytes: number): Buffer {
    const { root, absPath, relPath } = this.resolveUnderTrustedRoot(rootAbs, pathOrRel);
    const segments = relPath.split(/[\\/]+/).filter((segment) => segment.length > 0);
    if (segments.length === 0) {
      throw evidencePathViolation('Evaluator file path is invalid');
    }
    const parentRel = segments.slice(0, -1).join(sep);
    const fileName = segments[segments.length - 1]!;
    if (HAS_PROC_FD) {
      const opened = this.openSafeDirFd(root, parentRel, false);
      try {
        const targetPath = this.procFdChild(opened.fd, fileName);
        let fd: number;
        try {
          fd = openSync(targetPath, constants.O_RDONLY | NOFOLLOW_FLAG);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') throw error;
          throw evidencePathViolation(
            'Evaluator file path cannot be a symbolic link or non-regular file',
          );
        }
        try {
          return this.readBoundedFd(fd, maxBytes);
        } finally {
          closeSync(fd);
        }
      } finally {
        closeSync(opened.fd);
      }
    }
    this.assertSafeDirectoryChainLegacy(root, parentRel, false);
    let st;
    try {
      st = lstatSync(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
      throw evidencePathViolation('Evaluator file could not be inspected safely');
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw evidencePathViolation(
        'Evaluator file path cannot be a symbolic link or non-regular file',
      );
    }
    if (st.size > maxBytes) {
      throw codedFsError('ERR_FILE_TOO_LARGE', 'Evaluator file exceeds its read cap');
    }
    const fd = openSync(absPath, constants.O_RDONLY | NOFOLLOW_FLAG);
    try {
      const fdStat = fstatSync(fd);
      this.assertOpenedFileSafe(root, absPath, fdStat);
      return this.readBoundedFd(fd, maxBytes);
    } finally {
      closeSync(fd);
    }
  }

  private safeReadUnderRootIfExists(
    rootAbs: string,
    pathOrRel: string,
    maxBytes: number,
  ): Buffer | null {
    try {
      return this.safeReadUnderRoot(rootAbs, pathOrRel, maxBytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Atomically writes a host-generated evidence file anchored to its validated parent dir. */
  private safeWriteUnderRoot(
    rootAbs: string,
    relPath: string,
    data: string | Buffer,
    mode = 0o660,
  ): void {
    const {
      root,
      absPath,
      relPath: normalizedRel,
    } = this.resolveUnderTrustedRoot(rootAbs, relPath);
    const segments = normalizedRel.split(/[\\/]+/).filter((segment) => segment.length > 0);
    if (segments.length === 0) {
      throw evidencePathViolation('Evaluator output path is invalid');
    }
    const dirRel = segments.slice(0, -1).join(sep);
    const fileName = segments[segments.length - 1]!;
    const tempName = `.tmp-${process.pid}-${randomUUID()}`;
    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    if (HAS_PROC_FD) {
      const opened = this.openSafeDirFd(root, dirRel, true);
      const tempPath = this.procFdChild(opened.fd, tempName);
      const targetPath = this.procFdChild(opened.fd, fileName);
      let fd = -1;
      let closed = false;
      try {
        fd = openSync(
          tempPath,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
          0o600,
        );
        const fdStat = fstatSync(fd);
        if (!fdStat.isFile()) {
          throw evidencePathViolation('Evaluator write target is not a regular file');
        }
        let written = 0;
        while (written < buffer.length) {
          const count = writeSync(fd, buffer, written, buffer.length - written);
          if (count <= 0) throw new Error('Evaluator evidence write made no progress');
          written += count;
        }
        try {
          fchmodSync(fd, mode);
        } catch {
          // Best-effort on non-POSIX mounts.
        }
        closeSync(fd);
        closed = true;
        try {
          const existing = lstatSync(targetPath);
          if (existing.isSymbolicLink() || !existing.isFile()) {
            throw evidencePathViolation(
              'Evaluator write target cannot be a symbolic link or non-regular file',
            );
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        renameSync(tempPath, targetPath);
      } catch (error) {
        if (!closed && fd >= 0) {
          try {
            closeSync(fd);
          } catch {
            // ignore close failure during cleanup
          }
        }
        try {
          rmSync(tempPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
        throw error;
      } finally {
        closeSync(opened.fd);
      }
      return;
    }
    const dirAbs = this.assertSafeDirectoryChainLegacy(root, dirRel, true);
    const tempAbs = join(dirAbs, tempName);
    const fd = openSync(
      tempAbs,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
      0o600,
    );
    let closed = false;
    let tempIdentity: { readonly dev: number; readonly ino: number } | null = null;
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) {
        throw evidencePathViolation('Evaluator write target is not a regular file');
      }
      this.assertOpenedFileSafe(root, tempAbs, fdStat);
      tempIdentity = { dev: fdStat.dev, ino: fdStat.ino };
      let written = 0;
      while (written < buffer.length) {
        const count = writeSync(fd, buffer, written, buffer.length - written);
        if (count <= 0) throw new Error('Evaluator evidence write made no progress');
        written += count;
      }
      try {
        fchmodSync(fd, mode);
      } catch {
        // Best-effort on non-POSIX mounts.
      }
      closeSync(fd);
      closed = true;
      // Revalidate the parent chain immediately before rename; the temp file itself is already
      // pinned inside the trusted root by the post-open identity check above.
      this.assertSafeDirectoryChainLegacy(root, dirRel, true);
      try {
        const existing = lstatSync(absPath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw evidencePathViolation(
            'Evaluator write target cannot be a symbolic link or non-regular file',
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      renameSync(tempAbs, absPath);
      if (tempIdentity) {
        const renamed = lstatSync(absPath);
        if (
          renamed.isSymbolicLink() ||
          !renamed.isFile() ||
          renamed.dev !== tempIdentity.dev ||
          renamed.ino !== tempIdentity.ino
        ) {
          throw evidencePathViolation('Evaluator write target changed during validation');
        }
        const realRoot = realpathSync(root);
        const realTarget = realpathSync(absPath);
        if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
          throw evidencePathViolation('Evaluator write target escaped its trusted root');
        }
      }
    } catch (error) {
      if (!closed) {
        try {
          closeSync(fd);
        } catch {
          // ignore close failure during cleanup
        }
      }
      try {
        rmSync(tempAbs, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw error;
    }
  }

  private safeWriteEvidence(relPath: string, data: string | Buffer, mode = 0o660): void {
    this.safeWriteUnderRoot(this.evidenceDirAbs, relPath, data, mode);
  }

  private safeReadEvidence(relPath: string, maxBytes = MAX_EVIDENCE_LOG_READ_BYTES): Buffer {
    return this.safeReadUnderRoot(this.evidenceDirAbs, relPath, maxBytes);
  }

  private safeReadEvidenceIfExists(
    relPath: string,
    maxBytes = MAX_EVIDENCE_LOG_READ_BYTES,
  ): Buffer | null {
    return this.safeReadUnderRootIfExists(this.evidenceDirAbs, relPath, maxBytes);
  }

  private rootFor(input: 'artifact' | 'evidence' | 'scratch_logs'): {
    readonly rootAbs: string;
    readonly prefixes: readonly string[];
  } {
    if (input === 'artifact') {
      return { rootAbs: this.snapshot.artifactDirAbs, prefixes: ['/artifact'] };
    }
    if (input === 'evidence') {
      return { rootAbs: this.evidenceDirAbs, prefixes: ['/evidence'] };
    }
    return {
      rootAbs: join(this.evidenceDirAbs, 'logs'),
      prefixes: ['/scratch/logs', '/evidence/logs'],
    };
  }

  private dataRelativeFor(root: 'artifact' | 'evidence' | 'scratch_logs', rel: string): string {
    if (root === 'artifact') return `${this.snapshot.artifactSubdir}/${rel}`;
    if (root === 'evidence') return `${this.evidenceSubdir}/${rel}`;
    return `${this.evidenceSubdir}/logs/${rel}`;
  }

  // ---------------------------------------------------------------------------
  // Primitive 1-3: artifact_read / artifact_glob / artifact_grep
  // ---------------------------------------------------------------------------

  artifactRead(input: {
    readonly root?: 'artifact' | 'evidence' | 'scratch_logs' | undefined;
    readonly path: string;
    readonly start_line?: number | undefined;
    readonly end_line?: number | undefined;
    readonly max_chars?: number | undefined;
  }): Record<string, unknown> {
    const root = input.root ?? 'artifact';
    let rawPath = input.path;
    if (root === 'scratch_logs') {
      rawPath = rawPath
        .replace(/^\/scratch\/logs\//, '')
        .replace(/^\/evidence\/logs\//, '')
        .replace(/^logs\//, '');
      if (rawPath.startsWith('/scratch/jobs/')) rawPath = rawPath.slice('/scratch/'.length);
    }
    if (root === 'scratch_logs' && rawPath.startsWith('jobs/')) {
      return this.artifactRead({
        root: 'evidence',
        path: rawPath,
        ...(input.start_line !== undefined ? { start_line: input.start_line } : {}),
        ...(input.end_line !== undefined ? { end_line: input.end_line } : {}),
        ...(input.max_chars !== undefined ? { max_chars: input.max_chars } : {}),
      });
    }
    const { rootAbs, prefixes } = this.rootFor(root);
    const resolved = this.resolveSafeFile(rootAbs, rawPath, prefixes);
    if (!resolved.ok) return { ok: false, error_code: 'ERR_PATH_VIOLATION', error: resolved.error };
    const source = `${root}://${this.snapshot.snapshotId}/${resolved.rel}`;
    const wrappedRel = wrapEvaluatorText(source, resolved.rel);
    let buffer: Buffer;
    try {
      buffer = this.safeReadUnderRoot(rootAbs, resolved.rel, MAX_ARTIFACT_READ_BYTES);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ERR_FILE_TOO_LARGE') {
        return {
          ok: false,
          error_code: 'ERR_FILE_TOO_LARGE',
          error: 'File exceeds 32 MiB read cap',
        };
      }
      if (code === 'ENOENT') {
        return {
          ok: false,
          error_code: 'ERR_NOT_FOUND',
          error: `File ${wrappedRel} not found`,
        };
      }
      return {
        ok: false,
        error_code: 'ERR_PATH_VIOLATION',
        error: `Path ${wrappedRel} could not be read safely`,
      };
    }
    if (buffer.includes(0)) {
      const mime = guessMimeType(resolved.absPath);
      return {
        ok: false,
        error_code: 'ERR_BINARY_FILE',
        error: `File ${wrappedRel} is binary (${mime}); use inspect_image or verify_browser for images.`,
        bytes: buffer.byteLength,
        mime_type: mime,
      };
    }
    const raw = buffer.toString('utf8');
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.max(1, input.start_line ?? 1);
    const endLine = Math.min(totalLines, input.end_line ?? totalLines);
    if (startLine > endLine && !(input.start_line === undefined && input.end_line === undefined)) {
      return { ok: false, error_code: 'ERR_VALIDATION', error: 'start_line must be <= end_line' };
    }
    const maxChars = input.max_chars ?? DEFAULT_ARTIFACT_READ_MAX_CHARS;
    const selected = lines.slice(startLine - 1, endLine).join('\n');
    const clipped = clipUntrustedText(selected, maxChars);
    const truncated = clipped.length < selected.length || startLine > 1 || endLine < totalLines;
    const sha256 = sha256Buffer(buffer);
    const wrappedPath = wrapEvaluatorText(source, resolved.rel);
    const previewFile =
      root === 'artifact' && input.start_line === undefined && input.end_line === undefined
        ? this.artifactPreview().files.find(
            (file) => file.path === resolved.rel && file.complete && file.sha256 === sha256,
          )
        : undefined;
    // A complete frozen preview already delivered the body in the cold-start prompt. When the
    // caller omits max_chars, asks for the default 8,000+ char page, or requests at least the
    // whole body, return a compact receipt instead of resending duplicated HTML/text; explicit
    // smaller ranges and max_chars requests still return content.
    if (
      previewFile &&
      (input.max_chars === undefined || input.max_chars >= 8_000 || raw.length <= maxChars)
    ) {
      const wrappedPreviewPath = wrapEvaluatorText(
        `artifact://${this.snapshot.snapshotId}/${previewFile.path}`,
        previewFile.path,
      );
      const payload = {
        root,
        path: wrappedPath,
        sha256,
        total_chars: raw.length,
        total_lines: totalLines,
        start_line: 1,
        end_line: totalLines,
        truncated: false,
        content_omitted: true,
        content_in_preview: true,
        preview_path: wrappedPreviewPath,
        preview_complete: true,
      };
      const preissued = this.previewArtifactEvidence.get(resolved.rel);
      const evidenceRef =
        previewFile.evidence_ref ??
        (preissued && preissued.sha256 === sha256
          ? preissued.ref
          : this.addEvidence({
              kind: 'artifact_read',
              toolName: 'artifact_read',
              result: { ...payload, content_sha256: sha256 },
              storagePath: this.dataRelativeFor(root, resolved.rel),
            }).evidence_ref);
      return {
        ok: true,
        ...payload,
        evidence_ref: evidenceRef,
      };
    }
    const payload = {
      root,
      path: wrappedPath,
      sha256,
      total_chars: raw.length,
      total_lines: totalLines,
      start_line: startLine,
      end_line: endLine,
      truncated,
      content: wrapUntrustedArtifact(source, clipped),
    };
    const entry = this.addEvidence({
      kind: 'artifact_read',
      toolName: 'artifact_read',
      result: { ...payload, content_sha256: sha256Text(payload.content) },
      storagePath: this.dataRelativeFor(root, resolved.rel),
    });
    return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
  }

  private walkArtifactFiles(rootAbs: string, limit = 5_000): string[] {
    const out: string[] = [];
    const visit = (dirAbs: string, relDir: string): void => {
      if (out.length >= limit) return;
      let entries;
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (out.length >= limit) return;
        const abs = join(dirAbs, entry.name);
        const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) visit(abs, rel);
        else if (st.isFile()) out.push(rel);
      }
    };
    if (existsSync(rootAbs)) visit(rootAbs, '');
    return out;
  }

  artifactGlob(input: {
    readonly pattern?: string | undefined;
    readonly limit?: number | undefined;
  }): Record<string, unknown> {
    const pattern = input.pattern ?? '*';
    const limit = input.limit ?? 120;
    const all = this.walkArtifactFiles(this.snapshot.artifactDirAbs);
    let matched: string[];
    if (pattern === '*' || pattern === '**' || pattern === '**/*') {
      matched = all;
    } else {
      let regex: RegExp;
      try {
        regex = globToRegExp(pattern);
      } catch {
        return { ok: false, error_code: 'ERR_VALIDATION', error: 'Invalid glob pattern' };
      }
      matched = all.filter((rel) => regex.test(rel) || regex.test(`/${rel}`));
    }
    matched.sort();
    const truncated = matched.length > limit;
    const matches = matched.slice(0, limit).map((rel) => {
      let bytes = 0;
      let sha256 = '';
      try {
        const buffer = this.safeReadUnderRoot(
          this.snapshot.artifactDirAbs,
          rel,
          MAX_ARTIFACT_READ_BYTES,
        );
        bytes = buffer.byteLength;
        sha256 = sha256Buffer(buffer);
      } catch {
        // Snapshot files were staged synchronously; unreadable entries stay zeroed.
      }
      return {
        path: wrapUntrustedArtifact(`artifact://${this.snapshot.snapshotId}/${rel}`, rel),
        bytes,
        sha256,
      };
    });
    const payload = { pattern, matches, truncated };
    const entry = this.addEvidence({
      kind: 'artifact_glob',
      toolName: 'artifact_glob',
      result: payload,
      storagePath: this.snapshot.artifactSubdir,
    });
    return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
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
    const maxHits = input.max_hits ?? 120;
    const result = await searchWorkspace({
      workspaceDir: this.snapshot.artifactDirAbs,
      query: input.query,
      ...(input.include ? { include: [...input.include] } : {}),
      ...(input.exclude ? { exclude: [...input.exclude] } : {}),
      contextLines: input.context_lines ?? 0,
      multiline: input.multiline ?? false,
      maxHits,
      maxFiles: 2_000,
      caseSensitive: input.case_sensitive ?? false,
      regex: input.is_regex ?? false,
      literal: !(input.is_regex ?? false),
    });
    if (result.error) {
      return {
        ok: false,
        error_code: 'ERR_SEARCH',
        error: wrapEvaluatorText(
          `artifact://${this.snapshot.snapshotId}#grep-error`,
          result.error,
          1000,
        ),
      };
    }
    const hits = result.hits.slice(0, maxHits).map((hit) => {
      const hitSource = `artifact://${this.snapshot.snapshotId}/${hit.path}:${hit.line}`;
      return {
        path: wrapUntrustedArtifact(hitSource, hit.path),
        line: hit.line,
        column: hit.column ?? 1,
        preview: wrapUntrustedArtifact(`${hitSource}#preview`, hit.text, {
          maxContentChars: 500,
        }),
        ...(hit.context_before
          ? {
              context_before: hit.context_before.map((line, index) =>
                wrapUntrustedArtifact(`${hitSource}#before${index}`, line, {
                  maxContentChars: 300,
                }),
              ),
            }
          : {}),
        ...(hit.context_after
          ? {
              context_after: hit.context_after.map((line, index) =>
                wrapUntrustedArtifact(`${hitSource}#after${index}`, line, {
                  maxContentChars: 300,
                }),
              ),
            }
          : {}),
      };
    });
    const payload = {
      query: input.query,
      hits,
      hit_count: hits.length,
      truncated: result.truncated || result.hits.length > maxHits,
      engine: result.engine,
    };
    const entry = this.addEvidence({
      kind: 'artifact_grep',
      toolName: 'artifact_grep',
      result: payload,
      storagePath: this.snapshot.artifactSubdir,
    });
    return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
  }

  // ---------------------------------------------------------------------------
  // Primitive 4: read_library (paginated, evaluator allowlist)
  // ---------------------------------------------------------------------------

  private safeSnapshotRel(raw: string | undefined): string | null {
    if (!raw) return null;
    let value = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    const subjectRunId = readString(this.spec.metadata?.['subject_run_id']);
    if (subjectRunId && value.startsWith(`tasks/${subjectRunId}/`)) {
      value = value.slice(`tasks/${subjectRunId}/`.length);
    }
    if (value.startsWith('library/')) value = value.slice('library/'.length);
    const parts = value.split('/').filter((part) => part && part !== '.');
    if (parts.length === 0 || parts.some((part) => part === '..')) return 'artifact';
    return parts.join('/');
  }

  private snapshotArtifactRef(itemId: string): EvaluatorSnapshotArtifactRef | undefined {
    return this.snapshot.artifacts.find(
      (artifact) => artifact.libraryItemId === itemId || artifact.artifactId === itemId,
    );
  }

  private contextLibraryIds(): Set<string> {
    const packet = this.verificationPacket();
    const raw = packet?.['context_library_item_ids'];
    return new Set(
      Array.isArray(raw)
        ? raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [],
    );
  }

  private isTextLibraryItem(mimeType: string, artifactKind: string, title = ''): boolean {
    return (
      isExtractableOfficeDocument(mimeType, title) ||
      isPlainTextMime(mimeType) ||
      artifactKind === 'markdown' ||
      artifactKind === 'table' ||
      artifactKind === 'code_diff'
    );
  }

  /**
   * Captures an allowlisted context library item once per evaluator session. The frozen text
   * serves both the bounded cold-start preview and cursor-paginated read_library calls, so large
   * context items remain verifiable without live disk reads mid-session.
   */
  private ensureFrozenContextLibraryItem(itemId: string): FrozenContextLibraryItem | null {
    const cached = this.frozenContextLibrary.get(itemId);
    if (cached) return cached;
    if (!this.contextLibraryIds().has(itemId)) return null;
    const row = this.ctx.db
      .prepare(
        `SELECT id, title, artifact_kind, mime_type, storage_path, bytes, created_at
         FROM library_items WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(itemId) as
      | {
          id: string;
          title: string;
          artifact_kind: string;
          mime_type: string;
          storage_path: string;
          bytes: number;
          created_at: string;
        }
      | undefined;
    if (!row || !this.isTextLibraryItem(row.mime_type, row.artifact_kind, row.title)) return null;
    try {
      resolveSafeDataPath(this.ctx.dataDir, row.storage_path);
      const bytes = this.safeReadUnderRoot(
        this.ctx.dataDir,
        row.storage_path,
        MAX_FROZEN_CONTEXT_LIBRARY_BYTES,
      );
      const extracted = extractReadableDocumentText({
        title: row.title,
        mimeType: row.mime_type,
        bytes,
        maxChars: MAX_FROZEN_CONTEXT_LIBRARY_BYTES,
      });
      if (extracted.text === null) return null;
      const rawContent = extracted.text;
      const frozen: FrozenContextLibraryItem = {
        itemId: row.id,
        title: row.title,
        artifactKind: row.artifact_kind,
        mimeType: row.mime_type,
        bytes: bytes.byteLength,
        createdAt: row.created_at,
        storagePath: row.storage_path,
        rawContent,
        sha256: sha256Text(rawContent),
        sourceTruncated: extracted.truncated,
      };
      this.frozenContextLibrary.set(itemId, frozen);
      return frozen;
    } catch {
      return null;
    }
  }

  /** Resolves the exact frozen snapshot file mapped to a manifest library item. */
  private snapshotLibraryFile(
    itemId: string,
  ): { readonly bytes: Buffer; readonly rel: string } | null {
    const mapping = this.snapshotArtifactRef(itemId);
    if (!mapping || mapping.directory) return null;
    const bytes = this.snapshotLibraryFileByRel(mapping.path);
    return bytes ? { bytes, rel: mapping.path } : null;
  }

  private snapshotLibraryFileByRel(rel: string): Buffer | null {
    const known = this.snapshot.files.find((file) => file.path === rel);
    if (!known) return null;
    const resolved = this.resolveSafeFile(this.snapshot.artifactDirAbs, rel, ['/artifact']);
    if (!resolved.ok) return null;
    try {
      const bytes = this.safeReadUnderRoot(
        this.snapshot.artifactDirAbs,
        resolved.rel,
        MAX_SNAPSHOT_READ_BYTES,
      );
      return sha256Buffer(bytes) === known.sha256 ? bytes : null;
    } catch {
      return null;
    }
  }

  /**
   * Locates the frozen snapshot entry for an app_bundle manifest under its exact staged bundle
   * root (mapping.path) so duplicate-titled bundles can never resolve to each other's files.
   */
  private findFrozenBundleEntryPath(
    manifest: {
      readonly entry: string;
      readonly files: readonly {
        readonly path: string;
        readonly sha256?: string | undefined;
        readonly bytes?: number | undefined;
      }[];
    },
    bundleRoot: string,
  ): string | null {
    const entryRel = manifest.entry.replace(/\\/g, '/').replace(/^\/+/, '');
    const root = bundleRoot.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!entryRel || !root) return null;
    const entryPath = `${root}/${entryRel}`;
    if (!this.snapshot.files.some((file) => file.path === entryPath)) return null;
    const matchesManifest = manifest.files.every((manifestFile) => {
      const fileRel = manifestFile.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!fileRel || fileRel.split('/').includes('..')) return false;
      const expectedPath = `${root}/${fileRel}`;
      const frozen = this.snapshot.files.find((file) => file.path === expectedPath);
      if (!frozen) return false;
      if (manifestFile.sha256 && frozen.sha256 !== manifestFile.sha256) return false;
      if (typeof manifestFile.bytes === 'number' && frozen.bytes !== manifestFile.bytes) {
        return false;
      }
      return true;
    });
    return matchesManifest ? entryPath : null;
  }

  /**
   * Resolves the requested browser entry against the frozen snapshot. For app bundles the entry
   * may be passed as `/`, the bundle-relative `index.html`, or the staged snapshot path; assets
   * are served relative to the bundle root so root-relative `/assets/...` references resolve.
   */
  private resolveFrozenBrowserEntry(rawPath: string | undefined): {
    readonly entryPath: string;
    readonly browserEntry: string;
    readonly bundleRoot: string;
  } | null {
    const defaultEntry = this.snapshot.entryPath.replace(/^\/+/, '');
    const raw = rawPath?.trim() ?? '';
    const normalized =
      raw === '' || raw === '/' ? defaultEntry : raw.replace(/^\/+/, '').replace(/^artifact\//, '');
    const defaultDir = posix.dirname(defaultEntry);
    const candidates = [normalized];
    if (defaultDir !== '.' && !normalized.includes('/')) {
      candidates.push(`${defaultDir}/${normalized}`);
    }
    for (const candidate of candidates) {
      if (!this.snapshot.files.some((file) => file.path === candidate)) continue;
      const bundleMapping = this.snapshot.artifacts.find(
        (artifact) =>
          artifact.surface === 'app_bundle' &&
          artifact.directory &&
          candidate.startsWith(`${artifact.path}/`),
      );
      if (bundleMapping) {
        return {
          entryPath: candidate,
          browserEntry: candidate.slice(bundleMapping.path.length + 1),
          bundleRoot: bundleMapping.path,
        };
      }
      const dir = posix.dirname(candidate);
      const bundleRoot = this.snapshot.entrySurface === 'app_bundle' && dir !== '.' ? dir : '';
      const browserEntry = bundleRoot ? candidate.slice(bundleRoot.length + 1) : candidate;
      return { entryPath: candidate, browserEntry, bundleRoot };
    }
    return null;
  }

  private allowedLibraryIds(): Set<string> {
    const packet = this.verificationPacket();
    const allowed = new Set<string>();
    const artifacts = Array.isArray(packet?.['artifacts']) ? packet!['artifacts'] : [];
    for (const entry of artifacts) {
      if (!isRecord(entry)) continue;
      const id = readString(entry['library_item_id']);
      if (id) allowed.add(id);
    }
    const contextIds = packet?.['context_library_item_ids'];
    if (Array.isArray(contextIds)) {
      for (const id of contextIds) {
        if (typeof id === 'string' && id.length > 0) allowed.add(id);
      }
    }
    return allowed;
  }

  readLibrary(input: {
    readonly item_id: string;
    readonly cursor?: string | undefined;
    readonly max_chars?: number | undefined;
  }): Record<string, unknown> {
    const allowed = this.allowedLibraryIds();
    if (allowed.size === 0 || !allowed.has(input.item_id)) {
      return {
        ok: false,
        error_code: 'ERR_LIBRARY_DENIED',
        error: 'Library item is outside the verification manifest.',
      };
    }
    const row = this.ctx.db
      .prepare(
        `SELECT id, title, artifact_kind, mime_type, storage_path, bytes, created_at,
                presentation_surface, bundle_manifest_json
         FROM library_items WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(input.item_id) as
      | {
          id: string;
          title: string;
          artifact_kind: string;
          mime_type: string;
          storage_path: string;
          bytes: number;
          created_at: string;
          presentation_surface?: string | null;
          bundle_manifest_json?: string | null;
        }
      | undefined;
    if (!row) {
      return {
        ok: false,
        error_code: 'ERR_NOT_FOUND',
        error: `Library item "${input.item_id}" not found.`,
      };
    }
    let rawContent: string | null = null;
    let sourceTruncated = false;
    let bundleMeta: Record<string, unknown> | undefined;
    const snapshotMapping = this.snapshotArtifactRef(row.id);
    const frozenFile = snapshotMapping ? this.snapshotLibraryFile(row.id) : null;
    if (row.presentation_surface === 'app_bundle' || snapshotMapping?.surface === 'app_bundle') {
      const librarySource = `library://${row.id}`;
      if (
        !snapshotMapping ||
        snapshotMapping.surface !== 'app_bundle' ||
        !snapshotMapping.directory
      ) {
        return {
          ok: false,
          error_code: 'ERR_NOT_FOUND',
          error: 'Frozen evaluator snapshot is missing this app bundle.',
        };
      }
      try {
        const frozenManifestJson = snapshotMapping.bundleManifestJson;
        const frozenBundleId = snapshotMapping.bundleId;
        if (!frozenManifestJson || !frozenBundleId) {
          return {
            ok: false,
            error_code: 'ERR_BUNDLE_INVALID',
            error: 'Frozen app bundle manifest metadata is missing from the evaluator snapshot.',
          };
        }
        const loaded = parseBundleManifestJson(frozenManifestJson);
        if (!loaded.ok || !loaded.manifest) {
          const detail = loaded.errors.join('; ') || 'App bundle manifest is invalid.';
          return {
            ok: false,
            error_code: 'ERR_BUNDLE_INVALID',
            error: wrapEvaluatorText(`${librarySource}#bundle-manifest-error`, detail, 1000),
          };
        }
        const frozenPath = this.findFrozenBundleEntryPath(loaded.manifest, snapshotMapping.path);
        const frozenEntry = frozenPath ? this.snapshotLibraryFileByRel(frozenPath) : null;
        if (!frozenEntry) {
          return {
            ok: false,
            error_code: 'ERR_NOT_FOUND',
            error: 'Frozen evaluator snapshot is missing the app bundle entry.',
          };
        }
        rawContent = frozenEntry.toString('utf8');
        bundleMeta = {
          bundle_id: frozenBundleId,
          entry: wrapEvaluatorText(`${librarySource}#bundle-entry`, loaded.manifest.entry),
          total_bytes: loaded.manifest.total_bytes,
          file_count: loaded.manifest.files.length,
          files: loaded.manifest.files.slice(0, 128).map((file, index) => ({
            path: wrapEvaluatorText(`${librarySource}#bundle-file/${index}`, file.path),
            bytes: file.bytes,
            mime_type: file.mime_type,
          })),
        };
      } catch (error) {
        return {
          ok: false,
          error_code: 'ERR_BUNDLE_INVALID',
          error: wrapEvaluatorText(
            `${librarySource}#bundle-error`,
            error instanceof Error ? error.message : 'Unable to read app bundle.',
            1000,
          ),
        };
      }
    } else if (snapshotMapping || !this.contextLibraryIds().has(row.id)) {
      if (!snapshotMapping || snapshotMapping.directory || !frozenFile) {
        return {
          ok: false,
          error_code: 'ERR_NOT_FOUND',
          error: 'Frozen evaluator snapshot is missing this library artifact.',
        };
      }
      if (this.isTextLibraryItem(row.mime_type, row.artifact_kind, row.title)) {
        const extracted = extractReadableDocumentText({
          title: row.title,
          mimeType: row.mime_type,
          bytes: frozenFile.bytes,
          maxChars: MAX_FROZEN_CONTEXT_LIBRARY_BYTES,
        });
        if (extracted.text !== null) {
          rawContent = extracted.text;
          sourceTruncated = extracted.truncated;
        }
      }
    } else {
      // Context library items are captured once per evaluator session; live disk reads are never
      // allowed mid-session because a later mutation would invalidate the snapshot claim. Small
      // completely previewed items return the compact preview receipt, while large/paginated
      // reads use the same frozen text with cursor pagination.
      const frozenContext = this.ensureFrozenContextLibraryItem(row.id);
      if (!frozenContext) {
        return {
          ok: false,
          error_code: 'ERR_NOT_FOUND',
          error:
            'Context library item is not frozen in the evaluator snapshot; live reads are disabled in the clean room.',
        };
      }
      const preview = this.artifactPreview();
      const contextPreview = preview.library_items?.find(
        (item) => item.item_id === row.id && item.complete,
      );
      const frozenChars = frozenContext.rawContent.length;
      const wantsPreviewReceipt =
        !input.cursor &&
        contextPreview !== undefined &&
        (input.max_chars === undefined ||
          input.max_chars >= 8_000 ||
          frozenChars <= input.max_chars);
      if (wantsPreviewReceipt && contextPreview) {
        const sourceUri = `library://${row.id}`;
        const metadata = {
          title: wrapUntrustedArtifact(sourceUri, row.title),
          artifact_kind: row.artifact_kind,
          mime_type: row.mime_type,
          bytes: row.bytes,
          created_at: row.created_at,
        };
        const duplicateRef = contextPreview.duplicate_of_artifact;
        const duplicateArtifactUri = duplicateRef
          ? `artifact://${this.snapshot.snapshotId}/${duplicateRef}`
          : undefined;
        const wrappedDuplicatePath = duplicateRef
          ? wrapEvaluatorText(
              `artifact://${this.snapshot.snapshotId}/${duplicateRef}`,
              duplicateRef,
            )
          : undefined;
        const previewPath = duplicateArtifactUri
          ? wrapEvaluatorText(`${sourceUri}#preview-path`, duplicateArtifactUri)
          : sourceUri;
        const payload = {
          item_id: row.id,
          offset: 0,
          total_chars: contextPreview.total_chars,
          content_sha256: contextPreview.sha256,
          metadata,
          source_uri: sourceUri,
          content_omitted: true,
          content_in_preview: true,
          preview_path: previewPath,
          preview_complete: true,
          ...(wrappedDuplicatePath ? { duplicate_of_artifact: wrappedDuplicatePath } : {}),
        };
        const preissued = this.previewLibraryEvidence.get(row.id);
        const evidenceRef =
          contextPreview.evidence_ref ??
          (preissued && preissued.sha256 === payload.content_sha256
            ? preissued.ref
            : this.addEvidence({
                kind: 'read_library',
                toolName: 'read_library',
                result: payload,
                storagePath: row.storage_path,
              }).evidence_ref);
        return {
          ok: true,
          item_id: row.id,
          content_omitted: true,
          content_in_preview: true,
          preview_path: previewPath,
          preview_complete: true,
          ...(wrappedDuplicatePath ? { duplicate_of_artifact: wrappedDuplicatePath } : {}),
          evidence_ref: evidenceRef,
        };
      }
      rawContent = frozenContext.rawContent;
      sourceTruncated = frozenContext.sourceTruncated;
    }
    const sourceUri = `library://${row.id}`;
    const maxChars = input.max_chars ?? 8_000;
    const totalChars = rawContent === null ? 0 : rawContent.length;
    const contentSha = rawContent === null ? null : sha256Text(rawContent);
    if (
      rawContent !== null &&
      !sourceTruncated &&
      !input.cursor &&
      (input.max_chars === undefined || input.max_chars >= 8_000 || totalChars <= maxChars) &&
      row.presentation_surface !== 'app_bundle'
    ) {
      const preview = this.artifactPreview();
      const manifestPreview = frozenFile
        ? preview.files.find(
            (file) =>
              file.path === frozenFile.rel &&
              file.complete &&
              file.sha256 === sha256Buffer(frozenFile.bytes),
          )
        : undefined;
      if (manifestPreview) {
        const metadata = {
          title: wrapUntrustedArtifact(sourceUri, row.title),
          artifact_kind: row.artifact_kind,
          mime_type: row.mime_type,
          bytes: row.bytes,
          created_at: row.created_at,
        };
        const payload = {
          item_id: row.id,
          offset: 0,
          total_chars: totalChars,
          content_sha256: contentSha,
          metadata,
          source_uri: sourceUri,
          content_omitted: true,
          content_in_preview: true,
          preview_path: wrapEvaluatorText(
            `artifact://${this.snapshot.snapshotId}/${manifestPreview.path}`,
            manifestPreview.path,
          ),
          preview_complete: true,
        };
        const preissued = this.previewLibraryEvidence.get(row.id);
        const evidenceRef =
          preissued && preissued.sha256 === contentSha
            ? preissued.ref
            : this.addEvidence({
                kind: 'read_library',
                toolName: 'read_library',
                result: payload,
                storagePath: row.storage_path,
              }).evidence_ref;
        return { ok: true, ...payload, evidence_ref: evidenceRef };
      }
    }
    let offset = 0;
    if (input.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as {
          v?: unknown;
          i?: unknown;
          h?: unknown;
          o?: unknown;
        };
        if (
          decoded.v !== 1 ||
          decoded.i !== row.id ||
          decoded.h !== contentSha ||
          typeof decoded.o !== 'number' ||
          !Number.isInteger(decoded.o) ||
          decoded.o < 0 ||
          decoded.o > totalChars
        ) {
          return {
            ok: false,
            error_code: 'ERR_CURSOR_INVALID',
            error: 'Pagination cursor is invalid or does not match this library item.',
          };
        }
        offset = decoded.o;
      } catch {
        return {
          ok: false,
          error_code: 'ERR_CURSOR_INVALID',
          error: 'Pagination cursor is malformed.',
        };
      }
    }
    let page: string | null = null;
    let nextCursor: string | undefined;
    if (rawContent !== null) {
      page = rawContent.slice(offset, offset + maxChars);
      if (offset + page.length < totalChars) {
        nextCursor = Buffer.from(
          JSON.stringify({ v: 1, i: row.id, h: contentSha, o: offset + page.length }),
          'utf8',
        ).toString('base64url');
      }
    }
    const metadata = {
      title: wrapUntrustedArtifact(sourceUri, row.title),
      artifact_kind: row.artifact_kind,
      mime_type: row.mime_type,
      bytes: row.bytes,
      created_at: row.created_at,
      ...(row.presentation_surface === 'app_bundle' ? { presentation_surface: 'app_bundle' } : {}),
      ...(bundleMeta ? { bundle: bundleMeta } : {}),
    };
    const payload = {
      item_id: row.id,
      offset,
      total_chars: totalChars,
      content_sha256: contentSha,
      metadata,
      source_uri: sourceUri,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      ...(page !== null
        ? {
            content: wrapUntrustedArtifact(sourceUri, page),
            content_truncated: Boolean(nextCursor) || sourceTruncated,
            ...(sourceTruncated ? { source_truncated: true } : {}),
          }
        : {
            content_unavailable:
              'non-text library item; inspect its metadata or the frozen artifact',
          }),
    };
    const entry = this.addEvidence({
      kind: 'read_library',
      toolName: 'read_library',
      result: payload,
      storagePath: row.storage_path,
    });
    return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
  }

  // ---------------------------------------------------------------------------
  // Primitive 5-6: verify_exec + verify_job_start/poll/kill (clean-room broker)
  // ---------------------------------------------------------------------------

  private sandboxUnavailable(error: string): Record<string, unknown> {
    return {
      ok: false,
      unavailable: true,
      error_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
      error,
    };
  }

  private evaluatorWorkspaceSubdir(): string {
    return `tasks/${this.runId}`;
  }

  private sandboxExecRequestLimits(timeoutMs: number): Record<string, unknown> {
    if (timeoutMs <= 60_000) {
      return { sandbox_profile: 'light' as const };
    }
    return { sandbox_profile: 'build' as const };
  }

  private sandboxJobRequestLimits(timeoutMs: number): Record<string, unknown> {
    if (timeoutMs <= 60_000) return { sandbox_profile: 'light' as const };
    if (timeoutMs <= 600_000) return { sandbox_profile: 'build' as const };
    // Legacy explicit limits for jobs beyond the build profile's 600s cap (broker TTL allows
    // up to 3600s); memory/cpus/pids stay within documented legacy caps.
    return {
      memory_mb: 1024,
      cpus: 2,
      pids_limit: 256,
      mounts: {
        artifact_subdir: this.snapshot.artifactSubdir,
        evidence_subdir: this.evidenceSubdir,
        scratch_mb: 1024,
      },
    };
  }

  private writeEvidenceScript(name: string, content: string): string {
    if (
      name.length === 0 ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('\0') ||
      name === '.' ||
      name === '..'
    ) {
      throw evidencePathViolation('Evaluator script name is invalid');
    }
    this.safeWriteEvidence(`scripts/${name}`, content, 0o660);
    return `/evidence/scripts/${name}`;
  }

  private buildShellMountPathExpression(rawPath: string): string | null {
    if (rawPath === '/artifact') return '"$a"';
    if (rawPath.startsWith('/artifact/')) {
      return `"$a"/${shellQuote(rawPath.slice('/artifact/'.length))}`;
    }
    if (rawPath === '/scratch') return '"$s"';
    if (rawPath.startsWith('/scratch/')) {
      return `"$s"/${shellQuote(rawPath.slice('/scratch/'.length))}`;
    }
    if (rawPath === '/evidence') return '"$e"';
    if (rawPath.startsWith('/evidence/')) {
      return `"$e"/${shellQuote(rawPath.slice('/evidence/'.length))}`;
    }
    return null;
  }

  private buildShellCwdExpression(containerCwd: string): string {
    return this.buildShellMountPathExpression(containerCwd) ?? shellQuote(containerCwd);
  }

  private buildShellArgExpression(arg: string): string {
    const direct = this.buildShellMountPathExpression(arg);
    if (direct) return direct;
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0 && arg.startsWith('-')) {
      const rhsExpr = this.buildShellMountPathExpression(arg.slice(eqIdx + 1));
      if (rhsExpr) {
        return `${shellQuote(arg.slice(0, eqIdx + 1))}${rhsExpr}`;
      }
    }
    return shellQuote(arg);
  }

  private buildExecScript(input: {
    readonly id: string;
    readonly argv: readonly string[];
    readonly cwd: string;
  }): string {
    const cmd = input.argv.map((arg) => this.buildShellArgExpression(arg)).join(' ');
    const cwdExpr = this.buildShellCwdExpression(input.cwd);
    return [
      '#!/bin/sh',
      'set +e',
      'umask 007',
      `id=${shellQuote(input.id)}`,
      's="${AILORA_SCRATCH_DIR:-/scratch}"',
      'e="${AILORA_EVIDENCE_DIR:-/evidence}"',
      'a="${AILORA_ARTIFACT_DIR:-/artifact}"',
      'd="$s/logs"',
      'mkdir -p "$d" || exit 96',
      'el="$e/logs"',
      'mkdir -p "$el" || exit 96',
      `cd ${cwdExpr} || { printf 'cwd_unavailable\\n' > "$el/$id.stderr.log"; printf '95\\n' > "$el/$id.exit_code"; exit 95; }`,
      `${cmd} >"$d/$id.stdout.log" 2>"$d/$id.stderr.log"`,
      'rc=$?',
      'cp "$d/$id.stdout.log" "$el/$id.stdout.log" 2>/dev/null || true',
      'cp "$d/$id.stderr.log" "$el/$id.stderr.log" 2>/dev/null || true',
      'printf \'%s\\n\' "$rc" > "$el/$id.exit_code"',
      'printf \'%s\\n\' "$rc"',
      'exit "$rc"',
      '',
    ].join('\n');
  }

  async verifyExec(input: {
    readonly argv: readonly string[];
    readonly cwd?: string | undefined;
    readonly timeout_ms?: number | undefined;
    readonly max_output_chars?: number | undefined;
    readonly stdin?: string | undefined;
  }): Promise<Record<string, unknown>> {
    if (!this.ctx.sandboxClient || this.ctx.sandboxAvailable === false) {
      return this.sandboxUnavailable(
        'Clean-room sandbox broker is unavailable; verify_exec cannot run (do not retry sandbox tools).',
      );
    }
    const cwdCheck = validateContainerCwd(input.cwd);
    if (!cwdCheck.ok) {
      return { ok: false, error_code: 'ERR_VALIDATION', error: cwdCheck.error };
    }
    if (input.argv.length === 0) {
      return { ok: false, error_code: 'ERR_VALIDATION', error: 'argv must not be empty' };
    }
    const timeoutMs = Math.min(Math.max(input.timeout_ms ?? 120_000, 1000), 600_000);
    const maxChars = Math.min(Math.max(input.max_output_chars ?? 400, 200), 16_000);
    const id = `xe_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const scriptName = `${id}.sh`;
    let scriptPath: string;
    try {
      scriptPath = this.writeEvidenceScript(
        scriptName,
        this.buildExecScript({ id, argv: input.argv, cwd: cwdCheck.cwd }),
      );
    } catch {
      return {
        ok: false,
        error_code: 'ERR_PATH_VIOLATION',
        error: 'Evaluator evidence script path is not safe to write.',
      };
    }
    const workspaceSubdir = this.evaluatorWorkspaceSubdir();
    const limits = this.sandboxExecRequestLimits(timeoutMs);
    try {
      const response = await this.ctx.sandboxClient.execJob(
        {
          job_id: id,
          run_id: this.runId,
          image: this.ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
          command: ['/bin/sh', scriptPath],
          env_safe: {},
          timeout_ms: timeoutMs,
          workspace_subdir: workspaceSubdir,
          mounts: {
            artifact_subdir: this.snapshot.artifactSubdir,
            evidence_subdir: this.evidenceSubdir,
          },
          network_profile: 'none',
          clean_room: true,
          ...(input.stdin !== undefined && !input.stdin.includes('\0')
            ? { stdin_text: input.stdin }
            : {}),
          ...(limits as object),
        },
        {
          use_case: 'worker_acceptance_check',
          risk_tier: 'low',
          impact_summary: `Clean-room evaluator verify_exec: ${input.argv[0] ?? 'command'}`,
          script_preview: input.argv.join(' ').slice(0, 900),
          actor: 'evaluator:clean-room',
        },
        this.ctx.abortSignal,
      );
      const stdoutBuf =
        this.safeReadEvidenceIfExists(`logs/${id}.stdout.log`, MAX_EVIDENCE_LOG_READ_BYTES) ??
        Buffer.from(response.stdout ?? '', 'utf8');
      const stderrBuf =
        this.safeReadEvidenceIfExists(`logs/${id}.stderr.log`, MAX_EVIDENCE_LOG_READ_BYTES) ??
        Buffer.from(response.stderr ?? '', 'utf8');
      const exitCode = response.exit_code ?? (response.timed_out ? 124 : 1);
      const stdoutText = stdoutBuf.toString('utf8');
      const stderrText = stderrBuf.toString('utf8');
      const logTruncated = stdoutText.length > maxChars || stderrText.length > maxChars;
      const result = {
        exit_code: exitCode,
        timed_out: response.timed_out,
        oom_killed: response.oom_killed,
        duration_ms: response.duration_ms,
        stdout_excerpt: wrapUntrustedArtifact(
          `evidence://${this.runId}/logs/${id}.stdout.log`,
          stdoutText,
          { maxContentChars: maxChars },
        ),
        stderr_excerpt: wrapUntrustedArtifact(
          `evidence://${this.runId}/logs/${id}.stderr.log`,
          stderrText,
          { maxContentChars: maxChars },
        ),
        stdout_bytes: stdoutBuf.byteLength,
        stderr_bytes: stderrBuf.byteLength,
        log_paths: {
          stdout: `/scratch/logs/${id}.stdout.log`,
          stderr: `/scratch/logs/${id}.stderr.log`,
          evidence_stdout: `logs/${id}.stdout.log`,
          evidence_stderr: `logs/${id}.stderr.log`,
        },
        log_sha256: {
          stdout: sha256Buffer(stdoutBuf),
          stderr: sha256Buffer(stderrBuf),
        },
      };
      const execOk = exitCode === 0 && !response.timed_out && !response.oom_killed;
      const execFailureFlags = [
        ...(exitCode !== 0 ? ['nonzero_exit'] : []),
        ...(response.timed_out ? ['timed_out'] : []),
        ...(response.oom_killed ? ['oom_killed'] : []),
      ];
      const entry = this.addEvidence({
        kind: 'verify_exec',
        toolName: 'verify_exec',
        result,
        storagePath: `${this.evidenceSubdir}/logs/${id}.stdout.log`,
        ok: execOk,
        exitCode,
        failureFlags: execFailureFlags,
      });
      // Keep the model-facing tool result lean for multi-turn prompt-cache reuse: false
      // timeout/OOM flags, zero stderr and byte counts for unclipped output add no information
      // (the same fields stay in the evidence ledger result). Clipped logs retain paths/hashes.
      return {
        ok: execOk,
        exit_code: result.exit_code,
        ...(result.timed_out ? { timed_out: true } : {}),
        ...(result.oom_killed ? { oom_killed: true } : {}),
        stdout_excerpt: result.stdout_excerpt,
        ...(stderrBuf.byteLength > 0 ? { stderr_excerpt: result.stderr_excerpt } : {}),
        ...(logTruncated
          ? {
              stdout_bytes: result.stdout_bytes,
              ...(stderrBuf.byteLength > 0 ? { stderr_bytes: result.stderr_bytes } : {}),
              log_paths: {
                stdout: result.log_paths.stdout,
                ...(stderrBuf.byteLength > 0 ? { stderr: result.log_paths.stderr } : {}),
              },
              log_sha256: {
                stdout: result.log_sha256.stdout,
                ...(stderrBuf.byteLength > 0 ? { stderr: result.log_sha256.stderr } : {}),
              },
            }
          : {}),
        evidence_ref: entry.evidence_ref,
      };
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        const code = String((error as { code?: unknown }).code ?? '');
        if (code === 'ERR_EVIDENCE_PATH_VIOLATION' || code === 'ERR_FILE_TOO_LARGE') {
          return {
            ok: false,
            error_code: code === 'ERR_FILE_TOO_LARGE' ? 'ERR_FILE_TOO_LARGE' : 'ERR_PATH_VIOLATION',
            error: 'Evaluator evidence log path is not safe to read.',
          };
        }
        if (code === 'ERR_SANDBOX_TIMEOUT' || code === 'ERR_SANDBOX_OOM') {
          let stdoutBuf: Buffer;
          let stderrBuf: Buffer;
          try {
            stdoutBuf =
              this.safeReadEvidenceIfExists(`logs/${id}.stdout.log`, MAX_EVIDENCE_LOG_READ_BYTES) ??
              Buffer.alloc(0);
            stderrBuf =
              this.safeReadEvidenceIfExists(`logs/${id}.stderr.log`, MAX_EVIDENCE_LOG_READ_BYTES) ??
              Buffer.alloc(0);
          } catch (readError) {
            const readCode = (readError as NodeJS.ErrnoException).code;
            return {
              ok: false,
              error_code:
                readCode === 'ERR_FILE_TOO_LARGE' ? 'ERR_FILE_TOO_LARGE' : 'ERR_PATH_VIOLATION',
              error: 'Evidence log could not be read safely.',
            };
          }
          const stdoutText = stdoutBuf.toString('utf8');
          const stderrText = stderrBuf.toString('utf8');
          const logTruncated = stdoutText.length > maxChars || stderrText.length > maxChars;
          const result = {
            exit_code: code === 'ERR_SANDBOX_TIMEOUT' ? 124 : 137,
            timed_out: code === 'ERR_SANDBOX_TIMEOUT',
            oom_killed: code === 'ERR_SANDBOX_OOM',
            duration_ms: timeoutMs,
            stdout_excerpt: wrapUntrustedArtifact(
              `evidence://${this.runId}/logs/${id}.stdout.log`,
              stdoutText,
              { maxContentChars: maxChars },
            ),
            stderr_excerpt: wrapUntrustedArtifact(
              `evidence://${this.runId}/logs/${id}.stderr.log`,
              stderrText,
              { maxContentChars: maxChars },
            ),
            stdout_bytes: stdoutBuf.byteLength,
            stderr_bytes: stderrBuf.byteLength,
            log_paths: {
              stdout: `/scratch/logs/${id}.stdout.log`,
              stderr: `/scratch/logs/${id}.stderr.log`,
              evidence_stdout: `logs/${id}.stdout.log`,
              evidence_stderr: `logs/${id}.stderr.log`,
            },
            log_sha256: {
              stdout: sha256Buffer(stdoutBuf),
              stderr: sha256Buffer(stderrBuf),
            },
          };
          const entry = this.addEvidence({
            kind: 'verify_exec',
            toolName: 'verify_exec',
            result,
            storagePath: `${this.evidenceSubdir}/logs/${id}.stdout.log`,
            ok: false,
            exitCode: code === 'ERR_SANDBOX_TIMEOUT' ? 124 : 137,
            failureFlags: [
              'nonzero_exit',
              ...(code === 'ERR_SANDBOX_TIMEOUT' ? ['timed_out'] : []),
              ...(code === 'ERR_SANDBOX_OOM' ? ['oom_killed'] : []),
            ],
          });
          return {
            ok: false,
            exit_code: result.exit_code,
            ...(result.timed_out ? { timed_out: true } : {}),
            ...(result.oom_killed ? { oom_killed: true } : {}),
            stdout_excerpt: result.stdout_excerpt,
            ...(stderrBuf.byteLength > 0 ? { stderr_excerpt: result.stderr_excerpt } : {}),
            ...(logTruncated
              ? {
                  stdout_bytes: result.stdout_bytes,
                  ...(stderrBuf.byteLength > 0 ? { stderr_bytes: result.stderr_bytes } : {}),
                  log_paths: {
                    stdout: result.log_paths.stdout,
                    ...(stderrBuf.byteLength > 0 ? { stderr: result.log_paths.stderr } : {}),
                  },
                  log_sha256: {
                    stdout: result.log_sha256.stdout,
                    ...(stderrBuf.byteLength > 0 ? { stderr: result.log_sha256.stderr } : {}),
                  },
                }
              : {}),
            evidence_ref: entry.evidence_ref,
          };
        }
      }
      return this.sandboxUnavailable(
        error instanceof Error ? error.message : 'Clean-room sandbox execution failed.',
      );
    }
  }

  private activeJobCount(): number {
    let count = 0;
    for (const job of this.jobs.values()) if (job.status === 'running') count += 1;
    return count;
  }

  async verifyJobStart(input: {
    readonly argv: readonly string[];
    readonly cwd?: string | undefined;
    readonly label?: string | undefined;
    readonly timeout_ms?: number | undefined;
    readonly stdin?: string | undefined;
  }): Promise<Record<string, unknown>> {
    if (!this.ctx.sandboxClient || this.ctx.sandboxAvailable === false) {
      return this.sandboxUnavailable(
        'Clean-room sandbox broker is unavailable; verify_job_start cannot run.',
      );
    }
    if (this.activeJobCount() >= 8) {
      return {
        ok: false,
        error_code: 'ERR_JOB_LIMIT',
        error: 'At most 8 concurrent verify_job tasks may run in one evaluator session.',
      };
    }
    const cwdCheck = validateContainerCwd(input.cwd);
    if (!cwdCheck.ok) {
      return { ok: false, error_code: 'ERR_VALIDATION', error: cwdCheck.error };
    }
    const timeoutMs = Math.min(Math.max(input.timeout_ms ?? 180_000, 1000), 900_000);
    const jobId = `vj_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const jobEvidenceDir = join(this.evidenceDirAbs, 'jobs', jobId);
    const cmd = input.argv.map((arg) => this.buildShellArgExpression(arg)).join(' ');
    const stdinRel =
      input.stdin !== undefined && !input.stdin.includes('\0')
        ? `jobs/${jobId}/stdin.txt`
        : undefined;
    const stdinExpr = stdinRel ? `"$e"/${shellQuote(stdinRel)}` : '/dev/null';
    const cwdExpr = this.buildShellCwdExpression(cwdCheck.cwd);
    const script = [
      '#!/bin/sh',
      'set +e',
      'umask 007',
      's="${AILORA_SCRATCH_DIR:-/scratch}"',
      'e="${AILORA_EVIDENCE_DIR:-/evidence}"',
      'a="${AILORA_ARTIFACT_DIR:-/artifact}"',
      `mkdir -p "$e/jobs/${jobId}" "$s/jobs" || exit 96`,
      `ln -sfn "$e/jobs/${jobId}" "$s/jobs/${jobId}" 2>/dev/null || true`,
      `cd ${cwdExpr} || { printf 'cwd_unavailable\\n' > "$e/jobs/${jobId}/stderr.log"; printf '95\\n' > "$e/jobs/${jobId}/exit_code"; exit 95; }`,
      `${cmd} < ${stdinExpr} > "$e/jobs/${jobId}/stdout.log" 2> "$e/jobs/${jobId}/stderr.log"`,
      'rc=$?',
      `printf '%s\\n' "$rc" > "$e/jobs/${jobId}/exit_code"`,
      'exit "$rc"',
      '',
    ].join('\n');
    let scriptPath: string;
    try {
      this.assertSafeDirectoryChain(this.evidenceDirAbs, `jobs/${jobId}`, true);
      if (stdinRel) {
        this.safeWriteEvidence(stdinRel, input.stdin ?? '', 0o660);
      }
      scriptPath = this.writeEvidenceScript(`${jobId}.sh`, script);
    } catch {
      return {
        ok: false,
        error_code: 'ERR_PATH_VIOLATION',
        error: 'Evaluator evidence job path is not safe to write.',
      };
    }
    const workspaceSubdir = this.evaluatorWorkspaceSubdir();
    const limits = this.sandboxJobRequestLimits(timeoutMs);
    try {
      const receipt = this.ctx.sandboxClient.authorizeSandboxAction({
        run_id: this.runId,
        workspace_subdir: workspaceSubdir,
        use_case: 'worker_acceptance_check',
        risk_tier: 'low',
        impact_summary: `Clean-room evaluator verify_job_start: ${input.label ?? input.argv[0] ?? 'job'}`,
        script_preview: input.argv.join(' ').slice(0, 900),
        actor: 'evaluator:clean-room',
      });
      const startInput: Omit<BrokerJobStartInput, 'use_case'> = {
        job_id: jobId,
        run_id: this.runId,
        image: this.ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
        command: ['/bin/sh', scriptPath],
        env_safe: {},
        ttl_ms: timeoutMs,
        workspace_subdir: workspaceSubdir,
        mounts: {
          artifact_subdir: this.snapshot.artifactSubdir,
          evidence_subdir: this.evidenceSubdir,
        },
        network_profile: 'none',
        clean_room: true,
        ...(limits as object),
      };
      const started = await this.ctx.sandboxClient.startJobWithReceipt(
        startInput,
        receipt,
        this.ctx.abortSignal,
      );
      const nowIso = new Date().toISOString();
      const stdoutRel = `jobs/${jobId}/stdout.log`;
      const stderrRel = `jobs/${jobId}/stderr.log`;
      const job: JobState = {
        jobId,
        approvalId: receipt.approval_id,
        stdoutPath: join(jobEvidenceDir, 'stdout.log'),
        stderrPath: join(jobEvidenceDir, 'stderr.log'),
        createdAtMs: Date.now(),
        status: 'running',
        exitCode: null,
        outputBytes: 0,
        endedAt: null,
      };
      this.jobs.set(jobId, job);
      const logPaths = {
        stdout: `/scratch/jobs/${jobId}/stdout.log`,
        stderr: `/scratch/jobs/${jobId}/stderr.log`,
        evidence_stdout: stdoutRel,
        evidence_stderr: stderrRel,
      };
      const payload = {
        job_id: jobId,
        status: 'running',
        started_at: started.started_at ?? nowIso,
        label: input.label ?? null,
        log_paths: logPaths,
      };
      const entry = this.addEvidence({
        kind: 'verify_job',
        toolName: 'verify_job_start',
        result: payload,
        storagePath: `${this.evidenceSubdir}/jobs/${jobId}`,
        ok: false,
        failureFlags: ['job_not_finished'],
        countsAsProgress: false,
      });
      return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        const code = String((error as { code?: unknown }).code ?? '');
        if (
          code === 'ERR_SANDBOX_BROKER_UNAVAILABLE' ||
          code === 'ERR_APPROVAL_REQUIRED' ||
          code === 'ERR_SANDBOX_IMAGE_MISSING'
        ) {
          return this.sandboxUnavailable(error.message);
        }
        return { ok: false, error_code: code || 'ERR_JOB_START', error: error.message };
      }
      return this.sandboxUnavailable(
        error instanceof Error ? error.message : 'Clean-room sandbox job start failed.',
      );
    }
  }

  private mapBrokerJobStatus(status: string): 'running' | 'exited' | 'killed' | 'failed' {
    if (status === 'exited') return 'exited';
    if (status === 'killed') return 'killed';
    if (status === 'failed') return 'failed';
    return 'running';
  }

  private readJobBuffers(
    job: JobState,
    brokerOutput: string,
  ): {
    readonly stdout: Buffer;
    readonly stderr: Buffer;
  } {
    const stdout = this.safeReadUnderRootIfExists(
      this.evidenceDirAbs,
      job.stdoutPath,
      MAX_EVIDENCE_LOG_READ_BYTES,
    );
    const stderr = this.safeReadUnderRootIfExists(
      this.evidenceDirAbs,
      job.stderrPath,
      MAX_EVIDENCE_LOG_READ_BYTES,
    );
    if (stdout === null && stderr === null) {
      return { stdout: Buffer.from(brokerOutput, 'utf8'), stderr: Buffer.alloc(0) };
    }
    return { stdout: stdout ?? Buffer.alloc(0), stderr: stderr ?? Buffer.alloc(0) };
  }

  async verifyJobPoll(input: {
    readonly job_id: string;
    readonly cursor?: number | undefined;
    readonly wait_ms?: number | undefined;
    readonly max_chars?: number | undefined;
  }): Promise<Record<string, unknown>> {
    const job = this.jobs.get(input.job_id);
    if (!job || !this.ctx.sandboxClient) {
      return {
        ok: false,
        error_code: 'ERR_UNKNOWN_JOB',
        error: `Unknown verify_job id "${input.job_id}" in this evaluator session.`,
      };
    }
    const maxChars = Math.min(Math.max(input.max_chars ?? 8_000, 200), 16_000);
    const waitMs = Math.min(Math.max(input.wait_ms ?? 0, 0), 30_000);
    const deadline = Date.now() + waitMs;
    let polled;
    try {
      for (;;) {
        polled = await this.ctx.sandboxClient.pollJob(
          {
            job_id: job.jobId,
            run_id: this.runId,
            use_case: 'worker_acceptance_check',
            approval_id: job.approvalId,
          },
          this.ctx.abortSignal,
        );
        const mapped = this.mapBrokerJobStatus(polled.status);
        if (mapped !== 'running' || Date.now() >= deadline || this.ctx.abortSignal.aborted) break;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(200, Math.max(1, deadline - Date.now()))),
        );
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        const code = String((error as { code?: unknown }).code ?? '');
        if (code === 'ERR_SANDBOX_BROKER_UNAVAILABLE') {
          return this.sandboxUnavailable(error.message);
        }
        return { ok: false, error_code: code || 'ERR_JOB_POLL', error: error.message };
      }
      return this.sandboxUnavailable(
        error instanceof Error ? error.message : 'Clean-room sandbox job poll failed.',
      );
    }
    if (!polled) {
      return this.sandboxUnavailable('Clean-room sandbox job poll returned no response.');
    }
    const mappedStatus = this.mapBrokerJobStatus(polled.status);
    const buffers = this.readJobBuffers(job, polled.output ?? '');
    const inputCursor = Math.max(0, Math.floor(input.cursor ?? 0));
    const cursorKey = `${job.jobId}:${inputCursor}`;
    const state = this.cursorStates.get(cursorKey) ?? { stdout: 0, stderr: 0, broker: 0 };
    const stdoutSlice = buffers.stdout.subarray(Math.min(state.stdout, buffers.stdout.length));
    const stderrSlice = buffers.stderr.subarray(Math.min(state.stderr, buffers.stderr.length));
    const stdoutText = stdoutSlice.toString('utf8');
    const stderrText = stderrSlice.toString('utf8');
    const stdoutDelta =
      stdoutText.length > 0
        ? wrapUntrustedArtifact(
            `evidence://${this.runId}/jobs/${job.jobId}/stdout.log`,
            stdoutText,
            { maxContentChars: maxChars },
          )
        : '';
    const stderrDelta =
      stderrText.length > 0
        ? wrapUntrustedArtifact(
            `evidence://${this.runId}/jobs/${job.jobId}/stderr.log`,
            stderrText,
            { maxContentChars: maxChars },
          )
        : '';
    const newStdoutOffset = buffers.stdout.length;
    const newStderrOffset = buffers.stderr.length;
    const nextCursor =
      inputCursor +
      Math.max(0, newStdoutOffset - state.stdout) +
      Math.max(0, newStderrOffset - state.stderr);
    if (this.cursorStates.size > 256) {
      const oldest = this.cursorStates.keys().next().value;
      if (oldest !== undefined) this.cursorStates.delete(oldest);
    }
    this.cursorStates.set(`${job.jobId}:${nextCursor}`, {
      stdout: newStdoutOffset,
      stderr: newStderrOffset,
      broker: 0,
    });
    const outputBytes = buffers.stdout.length + buffers.stderr.length;
    const grew = outputBytes > job.outputBytes;
    job.outputBytes = outputBytes;
    job.status = mappedStatus;
    job.exitCode = polled.exit_code ?? job.exitCode;
    if (mappedStatus !== 'running' && !job.endedAt) {
      job.endedAt = polled.ended_at ?? new Date().toISOString();
    }
    if (grew) this.compactionProgressFlag = true;
    const logPaths = {
      stdout: `/scratch/jobs/${job.jobId}/stdout.log`,
      stderr: `/scratch/jobs/${job.jobId}/stderr.log`,
      evidence_stdout: `jobs/${job.jobId}/stdout.log`,
      evidence_stderr: `jobs/${job.jobId}/stderr.log`,
    };
    const payload = {
      job_id: job.jobId,
      status: mappedStatus,
      ...(polled.exit_code !== null && polled.exit_code !== undefined
        ? { exit_code: polled.exit_code }
        : {}),
      stdout_delta: stdoutDelta,
      stderr_delta: stderrDelta,
      next_cursor: nextCursor,
      output_bytes: outputBytes,
      log_paths: logPaths,
    };
    const polledExitCode = typeof polled.exit_code === 'number' ? polled.exit_code : undefined;
    const jobExitedOk = mappedStatus === 'exited' && polledExitCode === 0;
    const jobFailureFlags = [
      ...(mappedStatus === 'running' ? ['job_running'] : []),
      ...(mappedStatus === 'killed' ? ['job_killed'] : []),
      ...(mappedStatus === 'failed' ? ['job_failed'] : []),
      ...(mappedStatus === 'exited' && polledExitCode !== 0 ? ['nonzero_exit'] : []),
      ...(mappedStatus === 'exited' && polledExitCode === undefined ? ['job_incomplete'] : []),
    ];
    const entry = this.addEvidence({
      kind: 'verify_job',
      toolName: 'verify_job_poll',
      result: {
        ...payload,
        ...(polledExitCode !== undefined ? { exit_code: polledExitCode } : {}),
        stdout_sha256: sha256Buffer(buffers.stdout),
        stderr_sha256: sha256Buffer(buffers.stderr),
      },
      storagePath: `${this.evidenceSubdir}/jobs/${job.jobId}`,
      ok: jobExitedOk,
      ...(polledExitCode !== undefined ? { exitCode: polledExitCode } : {}),
      failureFlags: jobFailureFlags,
      countsAsProgress: grew,
    });
    return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
  }

  async verifyJobKill(input: {
    readonly job_id: string;
    readonly signal?: 'SIGTERM' | 'SIGKILL' | undefined;
  }): Promise<Record<string, unknown>> {
    const job = this.jobs.get(input.job_id);
    if (!job || !this.ctx.sandboxClient) {
      return {
        ok: false,
        error_code: 'ERR_UNKNOWN_JOB',
        error: `Unknown verify_job id "${input.job_id}" in this evaluator session.`,
      };
    }
    try {
      if (job.status === 'running') {
        const killed = await this.ctx.sandboxClient.killPersistentJob(
          {
            job_id: job.jobId,
            run_id: this.runId,
            use_case: 'worker_acceptance_check',
            approval_id: job.approvalId,
          },
          this.ctx.abortSignal,
        );
        job.status = this.mapBrokerJobStatus(killed.status);
        if (job.status === 'running') job.status = 'killed';
        job.endedAt = new Date().toISOString();
      }
      const payload = {
        job_id: job.jobId,
        status: job.status,
        exited_at: job.endedAt ?? new Date().toISOString(),
        signal: input.signal ?? 'SIGTERM',
      };
      const entry = this.addEvidence({
        kind: 'verify_job',
        toolName: 'verify_job_kill',
        result: payload,
        storagePath: `${this.evidenceSubdir}/jobs/${job.jobId}`,
        ok: false,
        failureFlags: ['job_killed'],
        countsAsProgress: false,
      });
      return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
    } catch (error) {
      if (error instanceof Error && 'code' in error) {
        const code = String((error as { code?: unknown }).code ?? '');
        if (code === 'ERR_SANDBOX_BROKER_UNAVAILABLE') {
          return this.sandboxUnavailable(error.message);
        }
        return { ok: false, error_code: code || 'ERR_JOB_KILL', error: error.message };
      }
      return this.sandboxUnavailable(
        error instanceof Error ? error.message : 'Clean-room sandbox job kill failed.',
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Primitive 7: verify_browser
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
    const manager = this.ctx.browserSessionManager;
    if (!manager || typeof manager.verifyArtifact !== 'function') {
      return {
        ok: false,
        unavailable: true,
        unavailable_reason: 'browser_unavailable',
        error: 'Managed browser artifact verification is unavailable on this desk.',
      };
    }
    const resolvedEntry = this.resolveFrozenBrowserEntry(input.artifact_path);
    if (!resolvedEntry) {
      const rawPath = input.artifact_path?.trim() ?? '/';
      const requested =
        rawPath === '/' || rawPath.length === 0
          ? this.snapshot.entryPath.replace(/^\/+/, '')
          : rawPath.replace(/^\/+/, '').replace(/^artifact\//, '');
      const requestedPath = requested || 'index.html';
      return {
        ok: false,
        error_code: 'ERR_NOT_FOUND',
        error: `Artifact path ${wrapEvaluatorText(
          `artifact://${this.snapshot.snapshotId}/${requestedPath}`,
          requestedPath,
        )} is not part of the frozen artifact snapshot.`,
      };
    }
    if (this.snapshot.files.length === 0) {
      return {
        ok: false,
        error_code: 'ERR_MISSING_ARTIFACT',
        error: 'Frozen artifact snapshot has no renderable files.',
      };
    }
    const bundlePrefix = resolvedEntry.bundleRoot ? `${resolvedEntry.bundleRoot}/` : '';
    const browserFiles = this.snapshot.files
      .filter((file) => (bundlePrefix ? file.path.startsWith(bundlePrefix) : true))
      .map((file) => {
        const rel = bundlePrefix ? file.path.slice(bundlePrefix.length) : file.path;
        const bytes = this.safeReadUnderRoot(
          this.snapshot.artifactDirAbs,
          file.path,
          MAX_SNAPSHOT_READ_BYTES,
        );
        return {
          path: rel,
          mime_type: guessMimeType(rel),
          bytes,
          sha256: file.sha256,
        };
      });
    let result;
    try {
      result = await manager.verifyArtifact({
        runId: this.runId,
        bundleId: this.snapshot.snapshotId,
        entry: resolvedEntry.browserEntry,
        files: browserFiles,
        presentation_surface: this.snapshot.entrySurface,
        abortSignal: this.ctx.abortSignal,
        ...(input.steps ? { steps: input.steps } : {}),
        ...(input.viewport ? { viewport: input.viewport } : {}),
        ...(input.full_page !== undefined ? { full_page: input.full_page } : {}),
        ...(input.timeout_ms !== undefined ? { timeout_ms: input.timeout_ms } : {}),
      });
    } catch (error) {
      return {
        ok: false,
        unavailable: true,
        unavailable_reason: 'browser_unavailable',
        error: error instanceof Error ? error.message : 'Browser verification failed.',
      };
    }
    if (result.unavailable_reason || !result.verifiable) {
      return {
        ok: false,
        unavailable: true,
        unavailable_reason: result.unavailable_reason ?? 'browser_unavailable',
        error: result.error ?? 'Managed browser is unavailable for artifact verification.',
      };
    }
    const callId = `wb_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const screenshotRecords: { path: string; bytes: number }[] = [];
    for (const [index, shot] of result.screenshots.entries()) {
      const rel = `screenshots/${callId}-${index + 1}.png`;
      const buffer = Buffer.from(shot.data);
      try {
        this.safeWriteEvidence(rel, buffer, 0o660);
      } catch {
        return {
          ok: false,
          error_code: 'ERR_PATH_VIOLATION',
          error: 'Evaluator evidence screenshot path is not safe to write.',
        };
      }
      screenshotRecords.push({
        path: rel,
        bytes: buffer.byteLength,
      });
    }
    const allStepResults = result.step_results ?? [];
    const failedSteps = allStepResults.filter((item) => !item.ok);
    const browserFailureFlags = [
      ...(result.console_errors.length > 0 ? ['console_errors'] : []),
      ...(result.page_errors.length > 0 ? ['page_errors'] : []),
      ...(result.failed_requests.length > 0 ? ['failed_requests'] : []),
      ...(result.layout?.horizontal_overflow ? ['horizontal_overflow'] : []),
    ];
    const browserOk = result.ok && browserFailureFlags.length === 0;
    // Failed assertion step details are already returned once in `step_results`; the browser
    // engine mirrors them into `findings` for its own callers, so drop only the exact diagnostic
    // strings of failed steps from the evaluator tool result to keep the uncached prompt tail
    // compact on failure/retry turns. Never pattern-match `step N: ` alone: an ordinary finding
    // that happens to start with that prefix must be preserved.
    const failedStepDiagnostics = new Set(
      allStepResults.filter((item) => !item.ok).map((item) => `step ${item.step}: ${item.detail}`),
    );
    const genericFindings = result.findings.filter(
      (finding) => !failedStepDiagnostics.has(String(finding)),
    );
    const browserSource = `browser://${this.snapshot.snapshotId}/${callId}`;
    const wrapBrowserText = (suffix: string, text: string, maxChars?: number): string =>
      wrapUntrustedArtifact(
        `${browserSource}/${suffix}`,
        text,
        maxChars !== undefined ? { maxContentChars: maxChars } : undefined,
      );
    // Clean successes omit empty diagnostic arrays, synthetic-origin URL/screenshot paths and
    // settled step lists to keep the uncached evaluator tool-result tail tiny across turns.
    // Failure results retain full diagnostics (URL, errors, failed requests, findings, steps).
    const payload: Record<string, unknown> = {
      ...(browserOk ? {} : { url: wrapBrowserText('url', result.url) }),
      title: wrapBrowserText('title', result.title),
      ...(result.console_errors.length > 0
        ? {
            console_errors: [...result.console_errors]
              .slice(0, 64)
              .map((line, index) => wrapBrowserText(`console/${index}`, line)),
          }
        : {}),
      ...(result.page_errors.length > 0
        ? {
            page_errors: [...result.page_errors]
              .slice(0, 64)
              .map((line, index) => wrapBrowserText(`page-error/${index}`, line)),
          }
        : {}),
      ...(result.failed_requests.length > 0
        ? {
            failed_requests: result.failed_requests.slice(0, 64).map((item, index) => ({
              url: wrapBrowserText(`request/${index}`, item.url),
              ...(item.status !== undefined ? { status: item.status } : {}),
            })),
          }
        : {}),
      ...(!browserOk && screenshotRecords.length > 0
        ? { screenshots: screenshotRecords.map((item) => ({ path: item.path })) }
        : {}),
      ...(genericFindings.length > 0
        ? {
            findings: [...genericFindings]
              .slice(0, 32)
              .map((finding, index) => wrapBrowserText(`finding/${index}`, String(finding))),
          }
        : {}),
      // Successful per-step entries are summarized as counts to keep the cached prompt tail
      // compact; failed steps keep their full diagnostic detail.
      ...(allStepResults.length > 0
        ? {
            steps_total: allStepResults.length,
            steps_passed: allStepResults.length - failedSteps.length,
            ...(failedSteps.length > 0
              ? {
                  step_results: failedSteps.map((item, index) => ({
                    step: item.step,
                    action: item.action,
                    ok: item.ok,
                    detail: wrapBrowserText(`step/${index}/detail`, item.detail),
                  })),
                }
              : {}),
          }
        : {}),
      // Clean successes already have the complete frozen preview in the evaluator context; do not
      // resend a page excerpt as a fresh uncached tool-result tail on every successful browser
      // turn. Failures keep a short bounded excerpt for diagnosis.
      ...(!browserOk && result.page_excerpt
        ? { page_excerpt: wrapBrowserText('page_excerpt', result.page_excerpt, 80) }
        : {}),
      ...(result.webgl_available === false ? { webgl_available: false } : {}),
      ...(result.layout
        ? {
            layout: {
              horizontal_overflow: result.layout.horizontal_overflow,
              overflow_x: result.layout.overflow_x,
              viewport_width: result.layout.viewport_width,
              scroll_width: result.layout.scroll_width,
            },
          }
        : {}),
    };
    const entry = this.addEvidence({
      kind: 'verify_browser',
      toolName: 'verify_browser',
      result: {
        ...payload,
        ok: browserOk,
        screenshot_bytes: screenshotRecords.map((item) => item.bytes),
      },
      ...(screenshotRecords[0]
        ? { storagePath: `${this.evidenceSubdir}/${screenshotRecords[0].path}` }
        : { storagePath: `${this.evidenceSubdir}/screenshots` }),
      availability: browserOk ? 'full' : 'partial',
      ok: browserOk,
      failureFlags: browserFailureFlags,
    });
    return { ok: browserOk, ...payload, evidence_ref: entry.evidence_ref };
  }

  // ---------------------------------------------------------------------------
  // Primitive 8: inspect_image (deterministic pixels + honest vision)
  // ---------------------------------------------------------------------------

  private buildVisionAnalyzer(): ImageVisionAnalyzer | undefined {
    const gateway = this.ctx.gateway;
    const supports =
      typeof gateway.supportsVision === 'function' ? gateway.supportsVision() : false;
    if (!supports) return undefined;
    return {
      analyze: async ({ mimeType, base64, checks }) => {
        const image = Buffer.from(base64, 'base64');
        const prompt = [
          'You are inspecting a rendered artifact image for OBJECTIVE visible defects only.',
          'Return ONLY a JSON array (no markdown fence, no prose) of findings with shape:',
          '{"kind": <one of the requested check kinds>, "severity": "defect", "region"?: {"x":int,"y":int,"w":int,"h":int}, "description": string}. Report a finding only when the requested defect is visibly present; any finding makes the inspection unusable for a pass.',
          'Requested objective checks: ' + checks.join(', ') + '.',
          'Rules: Only report visible objective defects (visible error text, broken image/icons, clearly missing required region, obvious layout overflow clipped at viewport edges). Never judge aesthetics, style, taste, direction, pricing or subjective quality. If no objective defect is visible, return [].',
        ].join('\n');
        try {
          const visionPrefixSha256 = createHash('sha256')
            .update(`ailora:evaluator:vision:v1:${checks.join(',')}`, 'utf8')
            .digest('hex');
          const response = await gateway.generateText({
            tier: gateway.isTierReady('balanced') ? 'balanced' : 'deep',
            scenario: 'quick',
            plane: 'capabilities',
            layer: 'verifier',
            usageScope: 'verifier',
            traceId: this.spec.traceId,
            runId: this.runId,
            cacheKey: 'ailora:evaluator:vision:v1',
            prefixSha256: visionPrefixSha256,
            requireVision: true,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  { type: 'image', image, mediaType: mimeType },
                ],
              },
            ],
            maxOutputTokens: 900,
            maxSteps: 1,
            abortSignal: this.ctx.abortSignal,
          });
          const text = projectModelText(response.text).trim();
          const withoutFence = text
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();
          const start = withoutFence.indexOf('[');
          const end = withoutFence.lastIndexOf(']');
          if (start < 0 || end < start) return { ok: false as const, reason: 'model_unavailable' };
          const parsed = JSON.parse(withoutFence.slice(start, end + 1)) as unknown;
          if (!Array.isArray(parsed)) return { ok: false as const, reason: 'model_unavailable' };
          return { ok: true as const, findings: parsed };
        } catch {
          return { ok: false as const, reason: 'model_unavailable' };
        }
      },
    };
  }

  async inspectImage(input: {
    readonly source: {
      readonly artifact_path?: string | undefined;
      readonly evidence_ref?: string | undefined;
    };
    readonly checks?: readonly InspectImageCheck[] | undefined;
  }): Promise<Record<string, unknown>> {
    const artifactPath = input.source.artifact_path;
    const evidenceRef = input.source.evidence_ref;
    if ((artifactPath ? 1 : 0) + (evidenceRef ? 1 : 0) !== 1) {
      return {
        ok: false,
        error_code: 'ERR_VALIDATION',
        error: 'Provide exactly one of source.artifact_path or source.evidence_ref.',
      };
    }
    let absPath: string;
    let storagePath: string;
    let displayPath: string;
    let buffer: Buffer;
    if (artifactPath) {
      const resolved = this.resolveSafeFile(this.snapshot.artifactDirAbs, artifactPath, [
        '/artifact',
      ]);
      if (!resolved.ok) {
        return { ok: false, error_code: 'ERR_PATH_VIOLATION', error: resolved.error };
      }
      try {
        buffer = this.safeReadUnderRoot(
          this.snapshot.artifactDirAbs,
          resolved.rel,
          MAX_IMAGE_READ_BYTES,
        );
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          return {
            ok: false,
            error_code: 'ERR_NOT_FOUND',
            error: `Artifact image ${wrapEvaluatorText(
              `artifact://${this.snapshot.snapshotId}/${resolved.rel}`,
              resolved.rel,
            )} not found.`,
          };
        }
        if (code === 'ERR_FILE_TOO_LARGE') {
          return {
            ok: false,
            error_code: 'ERR_FILE_TOO_LARGE',
            error: 'Image exceeds 50 MiB limit.',
          };
        }
        return {
          ok: false,
          error_code: 'ERR_PATH_VIOLATION',
          error: 'Artifact image path could not be read safely.',
        };
      }
      absPath = resolved.absPath;
      storagePath = `${this.snapshot.artifactSubdir}/${resolved.rel}`;
      displayPath = resolved.rel;
    } else {
      const entry = this.ledger.get(evidenceRef!);
      if (!entry) {
        return {
          ok: false,
          error_code: 'ERR_EVIDENCE_INVALID',
          error: 'Unknown or foreign evidence_ref for image inspection.',
        };
      }
      if (entry.kind !== 'verify_browser' && entry.kind !== 'inspect_image') {
        return {
          ok: false,
          error_code: 'ERR_EVIDENCE_INVALID',
          error: 'Referenced evidence is not a stored browser or image capture.',
        };
      }
      if (
        entry.ok === false ||
        entry.availability === 'partial' ||
        entry.availability === 'unavailable' ||
        (entry.failure_flags && entry.failure_flags.length > 0)
      ) {
        return {
          ok: false,
          error_code: 'ERR_EVIDENCE_INVALID',
          error:
            'Cannot re-inspect failed, partial or unavailable evidence to manufacture a clean image pass; inspect the artifact directly or report the existing failure.',
        };
      }
      if (!entry.storage_path) {
        return {
          ok: false,
          error_code: 'ERR_EVIDENCE_INVALID',
          error: 'Referenced evidence has no stored image file.',
        };
      }
      let safe;
      try {
        safe = resolveSafeDataPath(this.ctx.dataDir, entry.storage_path);
      } catch {
        return {
          ok: false,
          error_code: 'ERR_EVIDENCE_INVALID',
          error: 'Referenced evidence image path is invalid.',
        };
      }
      try {
        buffer = this.safeReadUnderRoot(this.ctx.dataDir, safe.absPath, MAX_IMAGE_READ_BYTES);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ERR_FILE_TOO_LARGE') {
          return {
            ok: false,
            error_code: 'ERR_FILE_TOO_LARGE',
            error: 'Image exceeds 50 MiB limit.',
          };
        }
        if (code === 'ENOENT') {
          return {
            ok: false,
            error_code: 'ERR_EVIDENCE_INVALID',
            error: 'Referenced evidence image file is missing (stale evidence_ref).',
          };
        }
        return {
          ok: false,
          error_code: 'ERR_EVIDENCE_INVALID',
          error: 'Referenced evidence image path is not safe to read.',
        };
      }
      absPath = safe.absPath;
      storagePath = entry.storage_path;
      displayPath = entry.storage_path;
    }
    const mime = guessMimeType(absPath) || 'application/octet-stream';
    const displayRel = displayPath.startsWith(`${this.evidenceSubdir}/`)
      ? displayPath.slice(this.evidenceSubdir.length + 1)
      : displayPath;
    const imageSourceUri = artifactPath
      ? `artifact://${this.snapshot.snapshotId}/${displayPath}`
      : `evidence://${this.runId}/${displayRel}`;
    if (!mime.startsWith('image/')) {
      return {
        ok: false,
        error_code: 'ERR_VALIDATION',
        error: `File ${wrapEvaluatorText(imageSourceUri, displayPath)} is not an image (${mime}).`,
      };
    }
    // Only PNG pixels can be decoded for the deterministic blank/black/solid checks; defaulting
    // JPEG/WebP/GIF to those checks would force a permanent partial result even when real vision
    // checks succeed. Explicit checks are still honored exactly (and fail honestly if unavailable).
    const defaultChecks =
      detectImageFormat(buffer) === 'png' ? ALL_INSPECT_IMAGE_CHECKS : [...VISION_IMAGE_CHECKS];
    const requestedChecks = input.checks && input.checks.length > 0 ? input.checks : defaultChecks;
    const checks: InspectImageCheck[] = [];
    for (const rawCheck of requestedChecks) {
      const parsedCheck = InspectImageCheckSchema.safeParse(rawCheck);
      if (!parsedCheck.success) {
        return {
          ok: false,
          error_code: 'ERR_VALIDATION',
          error: `Unsupported inspect_image check "${String(rawCheck)}"; only objective visible-defect checks are supported. Aesthetic/subjective judgment belongs to human checkpoints.`,
        };
      }
      if (!checks.includes(parsedCheck.data)) checks.push(parsedCheck.data);
    }
    const sha256 = sha256Buffer(buffer);
    const analyzed = await analyzeImage({
      buffer,
      mimeType: mime,
      requestedChecks: checks,
      visionAnalyzer: this.buildVisionAnalyzer(),
    });
    const availability = analyzed.unavailable_reason
      ? analyzed.findings.length > 0 || analyzed.deterministic_checked || analyzed.vision_checked
        ? 'partial'
        : 'unavailable'
      : 'full';
    const wrappedFindings = analyzed.findings.map((finding, index) => ({
      ...finding,
      description: wrapUntrustedArtifact(`${imageSourceUri}#finding/${index}`, finding.description),
    }));
    const payload = {
      mime,
      width: analyzed.width,
      height: analyzed.height,
      sha256,
      checks,
      findings: wrappedFindings,
      deterministic_checked: analyzed.deterministic_checked,
      vision_checked: analyzed.vision_checked,
      available: availability === 'full',
      ...(analyzed.unavailable_reason ? { unavailable_reason: analyzed.unavailable_reason } : {}),
    };
    const completedImageChecks: InspectImageCheck[] = [
      ...(analyzed.deterministic_checked
        ? checks.filter((check) => DETERMINISTIC_IMAGE_CHECKS.has(check))
        : []),
      ...(analyzed.vision_checked ? checks.filter((check) => VISION_IMAGE_CHECKS.has(check)) : []),
    ];
    const imageFailureFlags = [
      ...(availability === 'partial' ? ['partial_evidence'] : []),
      ...(availability === 'unavailable' ? ['unavailable'] : []),
      ...(analyzed.findings.length > 0 ? ['defect_finding'] : []),
    ];
    const usable = availability === 'full' && !imageFailureFlags.includes('defect_finding');
    const entry = this.addEvidence({
      kind: 'inspect_image',
      toolName: 'inspect_image',
      result: payload,
      storagePath,
      availability,
      ok: usable,
      failureFlags: imageFailureFlags,
      imageChecks: completedImageChecks,
    });
    // Top-level ok reports whether the inspection itself completed (full availability); a defect
    // finding is a successful inspection whose ledger entry is marked unusable for pass.
    return {
      ok: availability === 'full',
      ...payload,
      usable_for_pass: usable,
      evidence_ref: entry.evidence_ref,
    };
  }

  // ---------------------------------------------------------------------------
  // Terminal submit_verdict strong evidence validation
  // ---------------------------------------------------------------------------

  private isUiArtifactForVerdict(): boolean {
    const artifactsRaw = this.verificationPacket()?.['artifacts'];
    if (Array.isArray(artifactsRaw)) {
      for (const item of artifactsRaw) {
        if (!isRecord(item)) continue;
        const kind = typeof item['kind'] === 'string' ? item['kind'] : '';
        const surface = item['presentation_surface'];
        const mime = typeof item['mime_type'] === 'string' ? item['mime_type'].toLowerCase() : '';
        if (
          kind === 'static_html' ||
          kind === 'html_preview' ||
          kind === 'app_bundle' ||
          surface === 'app_bundle' ||
          mime.startsWith('text/html')
        ) {
          return true;
        }
      }
    }
    return (
      this.snapshot.entrySurface === 'app_bundle' ||
      this.snapshot.files.some((file) => /\.html?$/i.test(file.path))
    );
  }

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
      uiArtifact: this.isUiArtifactForVerdict(),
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
    if (!this.ctx.sandboxClient) return;
    for (const job of this.jobs.values()) {
      if (job.status !== 'running') continue;
      try {
        await this.ctx.sandboxClient.killPersistentJob(
          {
            job_id: job.jobId,
            run_id: this.runId,
            use_case: 'worker_acceptance_check',
            approval_id: job.approvalId,
          },
          undefined,
        );
        job.status = 'killed';
        job.endedAt = new Date().toISOString();
      } catch {
        // Best-effort cleanup; the broker TTL will expire orphaned jobs.
      }
    }
  }
}

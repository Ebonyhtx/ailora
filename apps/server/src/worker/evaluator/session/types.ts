import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  wrapUntrustedArtifact,
  type EvaluatorEvidenceKind,
  type EvaluatorEvidenceLedgerEntry,
  type InspectImageCheck,
} from '@ailora/protocol';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../../adapter.js';
import type { EvaluatorArtifactPreview } from '../artifacts.js';
import type { EvaluatorEvidenceLedger } from '../evidence.js';

export const DEFAULT_ARTIFACT_READ_MAX_CHARS = 24_576;
export const EVALUATOR_SNAPSHOT_METADATA_KEY = 'evaluator_snapshot';
export const EVALUATOR_EVIDENCE_CONTEXT_KEY = 'evaluator_evidence_v1';

export const MAX_FROZEN_CONTEXT_LIBRARY_BYTES = 16 * 1024 * 1024;
export const MAX_EVIDENCE_LOG_READ_BYTES = 16 * 1024 * 1024;
export const MAX_ARTIFACT_READ_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_READ_BYTES = 50 * 1024 * 1024;
export const MAX_SNAPSHOT_READ_BYTES = 64 * 1024 * 1024;

export interface EvaluatorSnapshotFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface EvaluatorSnapshotArtifactRef {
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

export interface ResolvedSnapshot {
  readonly snapshotId: string;
  readonly artifactSubdir: string;
  readonly artifactDirAbs: string;
  readonly artifactSha256: string;
  readonly entryPath: string;
  readonly entrySurface: 'micro_card' | 'app_bundle';
  readonly files: readonly EvaluatorSnapshotFile[];
  readonly artifacts: readonly EvaluatorSnapshotArtifactRef[];
}

export interface FrozenContextLibraryItem {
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

export interface PreviewEvidenceRef {
  readonly ref: string;
  readonly sha256: string;
}

export interface JobState {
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

export interface CursorState {
  readonly stdout: number;
  readonly stderr: number;
  readonly broker: number;
}

export interface AddEvidenceInput {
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
}

export interface EvaluatorToolContext {
  readonly runId: string;
  readonly spec: WorkerTaskSpec;
  readonly ctx: WorkerExecutionContext;
  readonly snapshot: ResolvedSnapshot;
  readonly evidenceSubdir: string;
  readonly evidenceDirAbs: string;
  readonly ledger: EvaluatorEvidenceLedger;
  readonly jobs: Map<string, JobState>;
  readonly cursorStates: Map<string, CursorState>;
  readonly frozenContextLibrary: Map<string, FrozenContextLibraryItem>;
  readonly previewArtifactEvidence: Map<string, PreviewEvidenceRef>;
  readonly previewLibraryEvidence: Map<string, PreviewEvidenceRef>;
  readonly verificationPacket: () => Record<string, unknown> | undefined;
  readonly artifactPreview: () => EvaluatorArtifactPreview;
  readonly addEvidence: (input: AddEvidenceInput) => EvaluatorEvidenceLedgerEntry;
  readonly markCompactionProgress: () => void;
}

export function codedFsError(code: string, message: string): Error & { readonly code: string } {
  const error = new Error(message) as Error & { readonly code: string };
  Object.defineProperty(error, 'code', { value: code, enumerable: true });
  return error;
}

export function evidencePathViolation(message: string): Error & { readonly code: string } {
  return codedFsError('ERR_EVIDENCE_PATH_VIOLATION', message);
}

export function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

export function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Wraps an evaluator-derived path/title so it stays untrusted data in tool results. */
export function wrapEvaluatorText(source: string, value: string, maxContentChars = 1024): string {
  return wrapUntrustedArtifact(source, value, { maxContentChars });
}

export function validateContainerCwd(raw: string | undefined):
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

export function parseSnapshotMetadata(raw: unknown): EvaluatorSnapshotMetadata | null {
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

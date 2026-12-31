import { posix } from 'node:path';
import { wrapUntrustedArtifact } from '@ailora/protocol';
import { resolveSafeDataPath } from '../../../config/workspace-fs.js';
import {
  extractReadableDocumentText,
  isExtractableOfficeDocument,
  isPlainTextMime,
} from '../../../config/office-preview.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from '../../adapter.js';
import {
  buildEvaluatorArtifactPreview,
  buildEvaluatorLibraryPreviews,
  EVALUATOR_PREVIEW_TOTAL_CHARS,
  stageEvaluatorArtifacts,
  type EvaluatorArtifactPreview,
  type EvaluatorArtifactSource,
} from '../artifacts.js';
import { sha256Text, type EvaluatorEvidenceLedger } from '../evidence.js';
import { dataRelativeFor, resolveSafeFile, safeReadUnderRoot } from './fs-guard.js';
import {
  EVALUATOR_SNAPSHOT_METADATA_KEY,
  isRecord,
  MAX_FROZEN_CONTEXT_LIBRARY_BYTES,
  MAX_SNAPSHOT_READ_BYTES,
  parseSnapshotMetadata,
  readString,
  sha256Buffer,
  wrapEvaluatorText,
  type EvaluatorSnapshotArtifactRef,
  type FrozenContextLibraryItem,
  type PreviewEvidenceRef,
  type ResolvedSnapshot,
} from './types.js';

export function resolveSnapshot(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
  runId: string,
  packet: Record<string, unknown> | undefined,
): ResolvedSnapshot {
  const fromMetadata = parseSnapshotMetadata(spec.metadata?.[EVALUATOR_SNAPSHOT_METADATA_KEY]);
  if (fromMetadata) {
    const safe = resolveSafeDataPath(ctx.dataDir, fromMetadata.artifact_subdir);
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
  const packetArtifacts = Array.isArray(packet?.['artifacts']) ? packet!['artifacts'] : [];
  const sources: EvaluatorArtifactSource[] = [];
  for (const entry of packetArtifacts) {
    if (!isRecord(entry)) continue;
    const libraryItemId = readString(entry['library_item_id']);
    const row = libraryItemId
      ? (ctx.db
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
    dataDir: ctx.dataDir,
    runId,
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

export function snapshotArtifactRef(
  snapshot: ResolvedSnapshot,
  itemId: string,
): EvaluatorSnapshotArtifactRef | undefined {
  return snapshot.artifacts.find(
    (artifact) => artifact.libraryItemId === itemId || artifact.artifactId === itemId,
  );
}

export function contextLibraryIds(packet: Record<string, unknown> | undefined): Set<string> {
  const raw = packet?.['context_library_item_ids'];
  return new Set(
    Array.isArray(raw)
      ? raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [],
  );
}

export function allowedLibraryIds(packet: Record<string, unknown> | undefined): Set<string> {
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

export function isTextLibraryItem(mimeType: string, artifactKind: string, title = ''): boolean {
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
export function ensureFrozenContextLibraryItem(input: {
  readonly itemId: string;
  readonly packet: Record<string, unknown> | undefined;
  readonly ctx: WorkerExecutionContext;
  readonly cache: Map<string, FrozenContextLibraryItem>;
}): FrozenContextLibraryItem | null {
  const cached = input.cache.get(input.itemId);
  if (cached) return cached;
  if (!contextLibraryIds(input.packet).has(input.itemId)) return null;
  const row = input.ctx.db
    .prepare(
      `SELECT id, title, artifact_kind, mime_type, storage_path, bytes, created_at
       FROM library_items WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(input.itemId) as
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
  if (!row || !isTextLibraryItem(row.mime_type, row.artifact_kind, row.title)) return null;
  try {
    resolveSafeDataPath(input.ctx.dataDir, row.storage_path);
    const bytes = safeReadUnderRoot(
      input.ctx.dataDir,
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
    input.cache.set(input.itemId, frozen);
    return frozen;
  } catch {
    return null;
  }
}

/** Resolves the exact frozen snapshot file mapped to a manifest library item. */
export function snapshotLibraryFile(
  snapshot: ResolvedSnapshot,
  itemId: string,
): { readonly bytes: Buffer; readonly rel: string } | null {
  const mapping = snapshotArtifactRef(snapshot, itemId);
  if (!mapping || mapping.directory) return null;
  const bytes = snapshotLibraryFileByRel(snapshot, mapping.path);
  return bytes ? { bytes, rel: mapping.path } : null;
}

export function snapshotLibraryFileByRel(snapshot: ResolvedSnapshot, rel: string): Buffer | null {
  const known = snapshot.files.find((file) => file.path === rel);
  if (!known) return null;
  const resolved = resolveSafeFile(snapshot.artifactDirAbs, rel, ['/artifact']);
  if (!resolved.ok) return null;
  try {
    const bytes = safeReadUnderRoot(snapshot.artifactDirAbs, resolved.rel, MAX_SNAPSHOT_READ_BYTES);
    return sha256Buffer(bytes) === known.sha256 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Locates the frozen snapshot entry for an app_bundle manifest under its exact staged bundle
 * root (mapping.path) so duplicate-titled bundles can never resolve to each other's files.
 */
export function findFrozenBundleEntryPath(
  snapshot: ResolvedSnapshot,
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
  if (!snapshot.files.some((file) => file.path === entryPath)) return null;
  const matchesManifest = manifest.files.every((manifestFile) => {
    const fileRel = manifestFile.path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!fileRel || fileRel.split('/').includes('..')) return false;
    const expectedPath = `${root}/${fileRel}`;
    const frozen = snapshot.files.find((file) => file.path === expectedPath);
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
export function resolveFrozenBrowserEntry(
  snapshot: ResolvedSnapshot,
  rawPath: string | undefined,
): {
  readonly entryPath: string;
  readonly browserEntry: string;
  readonly bundleRoot: string;
} | null {
  const defaultEntry = snapshot.entryPath.replace(/^\/+/, '');
  const raw = rawPath?.trim() ?? '';
  const normalized =
    raw === '' || raw === '/' ? defaultEntry : raw.replace(/^\/+/, '').replace(/^artifact\//, '');
  const defaultDir = posix.dirname(defaultEntry);
  const candidates = [normalized];
  if (defaultDir !== '.' && !normalized.includes('/')) {
    candidates.push(`${defaultDir}/${normalized}`);
  }
  for (const candidate of candidates) {
    if (!snapshot.files.some((file) => file.path === candidate)) continue;
    const bundleMapping = snapshot.artifacts.find(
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
    const bundleRoot = snapshot.entrySurface === 'app_bundle' && dir !== '.' ? dir : '';
    const browserEntry = bundleRoot ? candidate.slice(bundleRoot.length + 1) : candidate;
    return { entryPath: candidate, browserEntry, bundleRoot };
  }
  return null;
}

export function isUiArtifactForVerdict(
  packet: Record<string, unknown> | undefined,
  snapshot: ResolvedSnapshot,
): boolean {
  const artifactsRaw = packet?.['artifacts'];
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
    snapshot.entrySurface === 'app_bundle' ||
    snapshot.files.some((file) => /\.html?$/i.test(file.path))
  );
}

/**
 * Attaches real session evidence refs to frozen previews (both complete previews and bounded
 * `[0..previewed_chars]` slices of oversized files). The preview text is already part of the
 * immutable cold-start prompt, so issuing a preview ref eliminates wasted receipt round-trips;
 * incomplete previews still keep `preview_complete: false` so explicit `artifact_read` /
 * `read_library` calls return full requested content beyond the previewed prefix.
 */
function attachPreviewEvidence(input: {
  readonly preview: EvaluatorArtifactPreview;
  readonly snapshot: ResolvedSnapshot;
  readonly evidenceSubdir: string;
  readonly packet: Record<string, unknown> | undefined;
  readonly ctx: WorkerExecutionContext;
  readonly ledger: EvaluatorEvidenceLedger;
  readonly frozenContextLibrary: Map<string, FrozenContextLibraryItem>;
  readonly previewArtifactEvidence: Map<string, PreviewEvidenceRef>;
  readonly previewLibraryEvidence: Map<string, PreviewEvidenceRef>;
}): EvaluatorArtifactPreview {
  const {
    preview,
    snapshot,
    evidenceSubdir,
    packet,
    ctx,
    ledger,
    frozenContextLibrary,
    previewArtifactEvidence,
    previewLibraryEvidence,
  } = input;
  const files = preview.files.map((file) => {
    const previewedChars = file.previewed_chars ?? (file.complete ? file.total_chars : 0);
    if (!file.complete && previewedChars <= 0) return file;
    const wrappedPath = wrapEvaluatorText(
      `artifact://${snapshot.snapshotId}/${file.path}`,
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
    const entry = ledger.add({
      kind: 'artifact_read',
      toolName: 'frozen_preview',
      result: { ...payload, content_sha256: file.sha256 },
      storagePath: dataRelativeFor(snapshot.artifactSubdir, evidenceSubdir, 'artifact', file.path),
    });
    if (file.complete) {
      previewArtifactEvidence.set(file.path, {
        ref: entry.evidence_ref,
        sha256: file.sha256,
      });
    }
    return { ...file, evidence_ref: entry.evidence_ref };
  });
  const libraryItems = (preview.library_items ?? []).map((item) => {
    const previewedChars = item.previewed_chars ?? (item.complete ? item.total_chars : 0);
    if (!item.complete && previewedChars <= 0) return item;
    const frozen = ensureFrozenContextLibraryItem({
      itemId: item.item_id,
      packet,
      ctx,
      cache: frozenContextLibrary,
    });
    if (!frozen) return item;
    const sourceUri = `library://${item.item_id}`;
    const duplicateRef = item.duplicate_of_artifact;
    const duplicateArtifactUri = duplicateRef
      ? `artifact://${snapshot.snapshotId}/${duplicateRef}`
      : undefined;
    const wrappedDuplicatePath = duplicateRef
      ? wrapEvaluatorText(`artifact://${snapshot.snapshotId}/${duplicateRef}`, duplicateRef)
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
    const entry = ledger.add({
      kind: 'read_library',
      toolName: 'frozen_preview',
      result: payload,
      storagePath: frozen.storagePath,
    });
    if (item.complete) {
      previewLibraryEvidence.set(item.item_id, {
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

/**
 * Bounded untrusted preview of the frozen snapshot text artifacts plus allowlisted context
 * library items, injected into the evaluator's cold-start user prompt so large content stays
 * in the cached prefix instead of arriving as uncached tool results mid-session.
 */
export function buildArtifactPreviewWithEvidence(input: {
  readonly snapshot: ResolvedSnapshot;
  readonly evidenceSubdir: string;
  readonly packet: Record<string, unknown> | undefined;
  readonly ctx: WorkerExecutionContext;
  readonly ledger: EvaluatorEvidenceLedger;
  readonly frozenContextLibrary: Map<string, FrozenContextLibraryItem>;
  readonly previewArtifactEvidence: Map<string, PreviewEvidenceRef>;
  readonly previewLibraryEvidence: Map<string, PreviewEvidenceRef>;
}): EvaluatorArtifactPreview {
  const artifactPreview = buildEvaluatorArtifactPreview(
    input.snapshot.artifactDirAbs,
    input.snapshot.snapshotId,
    input.snapshot.files,
    input.snapshot.entryPath,
    (source, content, options) => wrapUntrustedArtifact(source, content, options),
  );
  const contextIdsRaw = input.packet?.['context_library_item_ids'];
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
    const frozen = ensureFrozenContextLibraryItem({
      itemId,
      packet: input.packet,
      ctx: input.ctx,
      cache: input.frozenContextLibrary,
    });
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
  return attachPreviewEvidence({
    preview: {
      files: artifactPreview.files,
      ...(libraryItems.length > 0 ? { library_items: libraryItems } : {}),
      omitted_files: artifactPreview.omitted_files,
      total_preview_chars: artifactPreview.total_preview_chars + libraryChars,
    },
    snapshot: input.snapshot,
    evidenceSubdir: input.evidenceSubdir,
    packet: input.packet,
    ctx: input.ctx,
    ledger: input.ledger,
    frozenContextLibrary: input.frozenContextLibrary,
    previewArtifactEvidence: input.previewArtifactEvidence,
    previewLibraryEvidence: input.previewLibraryEvidence,
  });
}

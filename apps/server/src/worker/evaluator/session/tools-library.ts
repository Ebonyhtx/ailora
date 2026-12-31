import { wrapUntrustedArtifact } from '@ailora/protocol';
import { extractReadableDocumentText } from '../../../config/office-preview.js';
import { parseBundleManifestJson } from '../../../config/bundle-static.js';
import { sha256Text } from '../evidence.js';
import {
  allowedLibraryIds,
  contextLibraryIds,
  ensureFrozenContextLibraryItem,
  findFrozenBundleEntryPath,
  isTextLibraryItem,
  snapshotArtifactRef,
  snapshotLibraryFile,
  snapshotLibraryFileByRel,
} from './snapshot.js';
import {
  MAX_FROZEN_CONTEXT_LIBRARY_BYTES,
  sha256Buffer,
  wrapEvaluatorText,
  type EvaluatorToolContext,
} from './types.js';

export function executeReadLibrary(
  session: EvaluatorToolContext,
  input: {
    readonly item_id: string;
    readonly cursor?: string | undefined;
    readonly max_chars?: number | undefined;
  },
): Record<string, unknown> {
  const packet = session.verificationPacket();
  const allowed = allowedLibraryIds(packet);
  if (allowed.size === 0 || !allowed.has(input.item_id)) {
    return {
      ok: false,
      error_code: 'ERR_LIBRARY_DENIED',
      error: 'Library item is outside the verification manifest.',
    };
  }
  const row = session.ctx.db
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
  const snapshotMapping = snapshotArtifactRef(session.snapshot, row.id);
  const frozenFile = snapshotMapping ? snapshotLibraryFile(session.snapshot, row.id) : null;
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
      const frozenPath = findFrozenBundleEntryPath(
        session.snapshot,
        loaded.manifest,
        snapshotMapping.path,
      );
      const frozenEntry = frozenPath
        ? snapshotLibraryFileByRel(session.snapshot, frozenPath)
        : null;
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
  } else if (snapshotMapping || !contextLibraryIds(packet).has(row.id)) {
    if (!snapshotMapping || snapshotMapping.directory || !frozenFile) {
      return {
        ok: false,
        error_code: 'ERR_NOT_FOUND',
        error: 'Frozen evaluator snapshot is missing this library artifact.',
      };
    }
    if (isTextLibraryItem(row.mime_type, row.artifact_kind, row.title)) {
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
    const frozenContext = ensureFrozenContextLibraryItem({
      itemId: row.id,
      packet,
      ctx: session.ctx,
      cache: session.frozenContextLibrary,
    });
    if (!frozenContext) {
      return {
        ok: false,
        error_code: 'ERR_NOT_FOUND',
        error:
          'Context library item is not frozen in the evaluator snapshot; live reads are disabled in the clean room.',
      };
    }
    const preview = session.artifactPreview();
    const contextPreview = preview.library_items?.find(
      (item) => item.item_id === row.id && item.complete,
    );
    const frozenChars = frozenContext.rawContent.length;
    const wantsPreviewReceipt =
      !input.cursor &&
      contextPreview !== undefined &&
      (input.max_chars === undefined || input.max_chars >= 8_000 || frozenChars <= input.max_chars);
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
        ? `artifact://${session.snapshot.snapshotId}/${duplicateRef}`
        : undefined;
      const wrappedDuplicatePath = duplicateRef
        ? wrapEvaluatorText(
            `artifact://${session.snapshot.snapshotId}/${duplicateRef}`,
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
      const preissued = session.previewLibraryEvidence.get(row.id);
      const evidenceRef =
        contextPreview.evidence_ref ??
        (preissued && preissued.sha256 === payload.content_sha256
          ? preissued.ref
          : session.addEvidence({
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
    const preview = session.artifactPreview();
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
          `artifact://${session.snapshot.snapshotId}/${manifestPreview.path}`,
          manifestPreview.path,
        ),
        preview_complete: true,
      };
      const preissued = session.previewLibraryEvidence.get(row.id);
      const evidenceRef =
        preissued && preissued.sha256 === contentSha
          ? preissued.ref
          : session.addEvidence({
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
          content_unavailable: 'non-text library item; inspect its metadata or the frozen artifact',
        }),
  };
  const entry = session.addEvidence({
    kind: 'read_library',
    toolName: 'read_library',
    result: payload,
    storagePath: row.storage_path,
  });
  return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
}

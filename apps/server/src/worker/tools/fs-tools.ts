import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { extname, relative } from 'node:path';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  AiloraError,
  EVALUATOR_TOOL_DESCRIPTIONS,
  EVALUATOR_TOOL_INPUT_SCHEMAS,
  FileConflictDetailsSchema,
} from '@ailora/protocol';
import { loadStoredBundleManifest, readStoredBundleFile } from '../../config/bundle-static.js';
import {
  MAX_OFFICE_INPUT_BYTES,
  extractReadableDocumentText,
  isExtractableOfficeDocument,
  isPlainTextMime,
} from '../../config/office-preview.js';
import { isCanonicalSkillsStoreTarget } from '../../config/shared-workspace.js';
import { guessMimeType, resolveSafeDataPath } from '../../config/workspace-fs.js';
import type { WorkerDeliverable } from '../adapter.js';
import {
  applyFuzzyPatchHunk,
  applyUnifiedHunksToContent,
  buildEditDiffPreview,
  computeWorkspaceTextStats,
  derivePublishedCollectionTitle,
  globToRegExp,
  parseUnifiedDiff,
  resolveWorkerFile,
  resolveWorkspaceFileStrict,
  walkSafeFiles,
  type ParsedUnifiedHunk,
} from '../builtin-tool-utils.js';
import { atomicWriteUtf8, verifyReadHash, writeFilesAtomically } from '../file-ops.js';
import { bumpWorkspaceVersion, rememberLibraryRead, sha256Hex } from '../run-state.js';
import { searchWorkspace } from '../search-engine.js';
import { spillLargeToolOutput } from '../tool-contracts.js';
import type { WorkerToolsContext } from './context.js';
import { workerDisplayPath } from './skill-scope.js';

const RASTER_IMAGE_EXT_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

const AUDIO_EXT_MIME: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.wma': 'audio/x-ms-wma',
  '.amr': 'audio/amr',
};

const VIDEO_EXT_MIME: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.m4v': 'video/x-m4v',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
};

function classifyBinaryMedia(
  absPath: string,
  guessedMime: string,
): { readonly kind: 'image' | 'audio' | 'video' | 'pdf'; readonly mime: string } | null {
  if (guessedMime === 'application/pdf') return { kind: 'pdf', mime: guessedMime };
  const ext = extname(absPath).toLowerCase();
  if (ext in RASTER_IMAGE_EXT_MIME) {
    return { kind: 'image', mime: RASTER_IMAGE_EXT_MIME[ext]! };
  }
  if (guessedMime.startsWith('image/') && guessedMime !== 'image/svg+xml') {
    return { kind: 'image', mime: guessedMime };
  }
  if (ext in AUDIO_EXT_MIME) {
    return { kind: 'audio', mime: AUDIO_EXT_MIME[ext]! };
  }
  if (guessedMime.startsWith('audio/')) {
    return { kind: 'audio', mime: guessedMime };
  }
  if (ext in VIDEO_EXT_MIME) {
    return { kind: 'video', mime: VIDEO_EXT_MIME[ext]! };
  }
  if (guessedMime.startsWith('video/')) {
    return { kind: 'video', mime: guessedMime };
  }
  return null;
}

export type FsToolName =
  'read' | 'read_library' | 'write' | 'edit' | 'apply_patch' | 'glob' | 'grep';
export type FsToolsSet = Record<FsToolName, NonNullable<ToolSet[string]>>;

export interface CreateFsToolsOptions {
  readonly readOnly?: boolean | undefined;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function buildFileConflictResult(input: {
  readonly displayPath: string;
  readonly actualText: string;
  readonly actualHash?: string | undefined;
  readonly expectedHash?: string | undefined;
  readonly priorHash?: string | undefined;
  readonly error: string;
}): Record<string, unknown> {
  const actualSha256 = input.actualHash ?? sha256Hex(input.actualText);
  const candidateExpected = input.expectedHash ?? input.priorHash;
  const validExpected =
    candidateExpected && SHA256_HEX_RE.test(candidateExpected) ? candidateExpected : undefined;
  const details = FileConflictDetailsSchema.parse({
    path: input.displayPath,
    ...(validExpected ? { expected_sha256: validExpected } : {}),
    actual_sha256: actualSha256,
    actual_bytes: Buffer.byteLength(input.actualText, 'utf8'),
    hint: 'Concurrent modification detected. Call `read` to fetch the latest file content and SHA-256 hash before retrying.',
  });
  return {
    ok: false,
    code: 'ERR_FILE_CONFLICT',
    error_code: 'ERR_FILE_CONFLICT',
    http_status: 409,
    conflict: true,
    details,
    ...details,
    error: input.error,
  };
}

export function createFsTools(
  toolsCtx: WorkerToolsContext,
  options: CreateFsToolsOptions = {},
): FsToolsSet {
  const {
    spec,
    ctx,
    workspaceDir,
    state,
    ensurePreMutationSnapshot,
    localPolicyDenial,
    localPathPolicyDenial,
    persistReadHashes,
    toolIdemKey,
    wrapUntrustedArtifactText,
    cachedIdempotentResult,
    rememberIdempotentResult,
    startStep,
    endStep,
  } = toolsCtx;

  const isReadOnlyMode =
    options.readOnly === true ||
    spec.metadata?.['read_only'] === true ||
    spec.metadata?.['template'] === 'research';

  const normalizeSourceTagPath = (raw: string): string =>
    raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const findPublishedDeliverableBySource = (relNoSlash: string): WorkerDeliverable | undefined => {
    const sourceTagPrefix = 'worker_source_path:';
    const normalizedTarget = normalizeSourceTagPath(relNoSlash);
    const rows = ctx.db
      .prepare(
        `SELECT id, title, artifact_kind, mime_type, tags_json
         FROM library_items
         WHERE source_run_id = ? AND deleted_at IS NULL
         ORDER BY created_at ASC`,
      )
      .all(spec.runId) as Array<{
      id: string;
      title: string;
      artifact_kind: string;
      mime_type: string;
      tags_json: string;
    }>;
    for (const row of rows) {
      try {
        const tags = JSON.parse(row.tags_json) as unknown;
        if (!Array.isArray(tags)) continue;
        const matchesSource = tags.some(
          (tag) =>
            typeof tag === 'string' &&
            tag.startsWith(sourceTagPrefix) &&
            normalizeSourceTagPath(tag.slice(sourceTagPrefix.length)) === normalizedTarget,
        );
        if (!matchesSource) continue;
        const kind = row.artifact_kind;
        const artifactKind: WorkerDeliverable['artifactKind'] =
          kind === 'markdown' || kind === 'html_preview' || kind === 'file' ? kind : 'file';
        return {
          path: relNoSlash,
          title: row.title,
          artifactKind,
          mimeType: row.mime_type,
          bytes: 0,
          libraryItemId: row.id,
        };
      } catch {
        // Ignore malformed legacy tags and keep scanning.
      }
    }
    return undefined;
  };

  /**
   * Keeps a Collection item in sync when a file that was already published in this run
   * (including a prior repair attempt) is changed by edit/apply_patch. publishLibraryItem
   * upserts by (runId, sourcePath), so the same card is updated in place instead of forcing
   * the model to rewrite the whole file just to refresh the Collection.
   */
  const republishPublishedDeliverable = (input: {
    readonly relPosix: string;
    readonly absPath: string;
    readonly content?: string | undefined;
  }): string | undefined => {
    if (!ctx.deskBridge) return undefined;
    const normalized = input.relPosix.replace(/\\/g, '/');
    const relNoSlash = normalized.replace(/^\//, '');
    const existingIndex = state.deliverables.findIndex(
      (d) => d.path === relNoSlash || d.path === normalized,
    );
    const existing = existingIndex >= 0 ? state.deliverables[existingIndex] : undefined;
    if (existing?.boardId || existing?.isBoard) return undefined;
    const prior = existing?.libraryItemId ? existing : findPublishedDeliverableBySource(relNoSlash);
    if (!prior?.libraryItemId) return undefined;
    if (!existsSync(input.absPath) || !statSync(input.absPath).isFile()) return undefined;
    const content = input.content ?? readFileSync(input.absPath, 'utf8');
    const bytes = Buffer.from(content, 'utf8');
    const mimeType = guessMimeType(input.absPath);
    const artifactKind: WorkerDeliverable['artifactKind'] = input.absPath.endsWith('.html')
      ? 'html_preview'
      : input.absPath.endsWith('.md')
        ? 'markdown'
        : 'file';
    const title =
      prior.title ?? derivePublishedCollectionTitle(relNoSlash, content, undefined, artifactKind);
    const pub = ctx.deskBridge.publishLibraryItem({
      runId: spec.runId,
      title,
      artifactKind,
      mimeType,
      bytes,
      tags: ['worker_deliverable'],
      sourcePath: relNoSlash,
    });
    const deliverable: WorkerDeliverable = {
      path: relNoSlash,
      title,
      artifactKind,
      mimeType,
      bytes: bytes.byteLength,
      libraryItemId: pub.libraryItemId,
    };
    if (existingIndex >= 0) state.deliverables[existingIndex] = deliverable;
    else state.deliverables.push(deliverable);
    ctx.deskBridge.flushEvents();
    return pub.libraryItemId;
  };

  return {
    read: tool({
      description:
        'Read a file inside the current task workspace with optional 1-based line range. Returns deterministic whole-file `stats` (chars, non_whitespace_chars, cjk_chars, words, lines, paragraphs) so length/paragraph checks never require shell scripts.',
      inputSchema: z.object({
        path: z.string().min(1),
        start_line: z.number().int().min(1).optional(),
        end_line: z.number().int().min(1).optional(),
      }),
      execute: async ({ path, start_line, end_line }) => {
        const sid = startStep(`正在读取 ${path}`, 'worker.read', `目标路径：\`${path}\``, { path });
        let resolved: ReturnType<typeof resolveWorkerFile>;
        try {
          resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path);
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_AUTH_FORBIDDEN') {
            const denial = localPathPolicyDenial('read', err, path);
            endStep(
              sid,
              `读取 ${path} 被拒绝`,
              'worker.read',
              false,
              String(denial['error']),
              { path, policy_denied: true, reason_code: denial['reason_code'] },
              { path },
            );
            return denial;
          }
          const message = err instanceof Error ? err.message : 'Path is not allowed.';
          endStep(sid, `读取 ${path} 被拒绝`, 'worker.read', false, message, { path }, { path });
          return { ok: false, error: message };
        }
        if (!existsSync(resolved.absPath) || !statSync(resolved.absPath).isFile()) {
          endStep(
            sid,
            `读取 ${path} 未找到`,
            'worker.read',
            false,
            `未能找到文件 \`${resolved.relPosix}\`。`,
            { path },
            { path },
          );
          return { ok: false, error: `File "${resolved.relPosix}" not found.` };
        }
        const fileStat = statSync(resolved.absPath);
        const mime = guessMimeType(resolved.absPath);
        const mediaClass = classifyBinaryMedia(resolved.absPath, mime);
        if (mediaClass) {
          const displayPath = workerDisplayPath(resolved.relPosix, spec.workspaceSubdir);
          endStep(
            sid,
            mediaClass.kind === 'pdf' ? `查看文档 ${path}` : `查看媒体 ${path}`,
            'worker.read',
            true,
            `已查看${mediaClass.kind === 'pdf' ? 'PDF 文档' : '媒体文件'} \`${resolved.relPosix}\`（${mediaClass.mime}，${fileStat.size} 字节）。`,
            { path, mime: mediaClass.mime, media_kind: mediaClass.kind },
            { path },
          );
          if (mediaClass.kind === 'pdf') {
            return {
              ok: true,
              path: resolved.relPosix,
              workspace_path: displayPath,
              mime_type: mediaClass.mime,
              bytes: fileStat.size,
              binary: true,
              document_kind: 'pdf',
              note: 'PDF content is not UTF-8 text; inspect metadata only, do not decode bytes as text.',
            };
          }
          if (mediaClass.kind === 'image') {
            return {
              ok: true,
              path: resolved.relPosix,
              workspace_path: displayPath,
              mime_type: mediaClass.mime,
              bytes: fileStat.size,
              binary: true,
              media_kind: 'image',
              suggested_tool: 'inspect_image',
              next_steps: [
                `Call inspect_image({ path: "${displayPath}", question: "..." }) to view the image, read OCR text, slides, charts, or screenshots.`,
              ],
              note: `Binary image (${mediaClass.mime}, ${fileStat.size} bytes). Use inspect_image({ path: "${displayPath}", question?: "..." }) to inspect visual contents instead of reading raw bytes.`,
            };
          }
          if (mediaClass.kind === 'audio') {
            return {
              ok: true,
              path: resolved.relPosix,
              workspace_path: displayPath,
              mime_type: mediaClass.mime,
              bytes: fileStat.size,
              binary: true,
              media_kind: 'audio',
              suggested_tool: 'transcribe_audio',
              next_steps: [
                `Call transcribe_audio({ path: "${displayPath}" }) for local timestamped speech transcription (pass output_path for long recordings).`,
              ],
              note: `Binary audio (${mediaClass.mime}, ${fileStat.size} bytes). Use transcribe_audio({ path: "${displayPath}" }) to transcribe spoken audio locally instead of reading raw bytes.`,
            };
          }
          return {
            ok: true,
            path: resolved.relPosix,
            workspace_path: displayPath,
            mime_type: mediaClass.mime,
            bytes: fileStat.size,
            binary: true,
            media_kind: 'video',
            suggested_tool: 'transcribe_audio',
            suggested_tools: ['transcribe_audio', 'shell', 'inspect_image'],
            next_steps: [
              `Call transcribe_audio({ path: "${displayPath}" }) to transcribe the spoken audio track locally with timestamps.`,
              `Use shell with ffprobe/ffmpeg to extract sampled keyframes or a contact sheet from "${displayPath}", then call inspect_image({ path: "<extracted_frame.jpg>" }) to read visuals, slides, or on-screen subtitles.`,
            ],
            note: `Binary video (${mediaClass.mime}, ${fileStat.size} bytes). Use transcribe_audio({ path: "${displayPath}" }) for spoken audio and shell (ffmpeg) + inspect_image for visual keyframes or subtitles.`,
          };
        }
        const buf = readFileSync(resolved.absPath);
        const rawText = buf.toString('utf8');
        const hash = sha256Hex(rawText);
        state.readHashes.set(resolved.relPosix, hash);
        persistReadHashes();

        const allLines = rawText.split(/\r?\n/);
        const targetedRange = typeof start_line === 'number' || typeof end_line === 'number';
        const rangeStart = Math.max(1, start_line ?? 1);
        const rangeEnd = Math.min(
          allLines.length,
          end_line ?? Math.min(allLines.length, rangeStart + 400),
        );
        const targetedSpan = Math.max(0, rangeEnd - rangeStart + 1);
        // A file authored or edited by this run is authoritative; allow tiny targeted peeks
        // (<=20 lines) for real edits/debugging but collapse whole-file / broad re-reads to
        // metadata so a just-written payload is never duplicated into the prompt cache tail.
        const broadTargetedRead = targetedRange && targetedSpan > 20;
        const authoredReuseHash =
          ctx.repairAttempt === true
            ? undefined
            : state.writtenContentHashes.get(resolved.relPosix);
        if (
          authoredReuseHash &&
          authoredReuseHash === hash &&
          (!targetedRange || broadTargetedRead)
        ) {
          // Collapse the first redundant broad re-read right after a write/edit to protect
          // prompt cache, then release the one-shot guard so a follow-up read (for example after
          // tool-input compaction or when wiring cross-file DOM IDs) returns real content instead
          // of forcing the model into shell `sed`/`grep` workarounds.
          state.writtenContentHashes.delete(resolved.relPosix);
          endStep(
            sid,
            `读取 ${path}`,
            'worker.read',
            true,
            `\`${resolved.relPosix}\` was authored or edited by your own tool call in this run and is unchanged; reusing its authoritative stats instead of duplicating content.`,
            { path, reused_after_write: true },
            { path },
          );
          return {
            ok: true,
            path: resolved.relPosix,
            total_lines: allLines.length,
            stats: computeWorkspaceTextStats(rawText),
            content_hash: hash,
            reused_after_write: true,
            content_omitted: true,
            note: 'This file was authored or edited by your own tool call in this run and is unchanged on disk. Its persisted content and hash are authoritative; it is not repeated to protect prompt cache. Proceed with the next step or finish instead of re-reading; use a small targeted range (<=20 lines) only if a concrete edit needs exact lines.',
          };
        }
        const s = rangeStart;
        const e = rangeEnd;
        const sliced = allLines
          .slice(s - 1, e)
          .map((line, idx) => `${s + idx}| ${line}`)
          .join('\n');

        const budgeted = spillLargeToolOutput({
          dataDir: ctx.dataDir,
          runId: spec.runId,
          toolName: 'read',
          content: sliced,
        });
        const readText = budgeted.text;
        endStep(
          sid,
          `读取 ${path}`,
          'worker.read',
          true,
          `已读取 \`${resolved.relPosix}\` 第 ${s}–${e} 行（共 ${allLines.length} 行）。`,
          { path, s, e },
          { path, s, e },
        );
        return {
          ok: true,
          path: wrapUntrustedArtifactText(resolved.relPosix, 'path'),
          total_lines: allLines.length,
          stats: computeWorkspaceTextStats(rawText),
          content_hash: hash,
          spilled: budgeted.spilled,
          ...(budgeted.workspaceRelPath
            ? { spill_path: wrapUntrustedArtifactText(budgeted.workspaceRelPath, 'spill-path') }
            : {}),
          content: wrapUntrustedArtifactText(readText, resolved.relPosix),
        };
      },
    }),

    read_library: tool({
      description: EVALUATOR_TOOL_DESCRIPTIONS.read_library,
      inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.read_library,
      execute: async ({ item_id, cursor, max_chars }) => {
        const effectiveMaxChars = max_chars ?? 24_000;
        const row = ctx.db
          .prepare(
            `SELECT id, title, artifact_kind, mime_type, storage_path, bytes, source_run_id, created_at,
                    presentation_surface, bundle_manifest_json
             FROM library_items WHERE id = ? AND deleted_at IS NULL`,
          )
          .get(item_id) as
          | {
              id: string;
              title: string;
              artifact_kind: string;
              mime_type: string;
              storage_path: string;
              bytes: number;
              source_run_id: string | null;
              created_at: string;
              presentation_surface?: string;
              bundle_manifest_json?: string;
            }
          | undefined;
        if (!row) return { ok: false, error: `Library item "${item_id}" not found.` };
        const sid = startStep(
          `正在查阅收藏：${row.title}`,
          'worker.read_library',
          `读取收藏条目 \`${item_id}\`。`,
        );
        const paginate = (
          raw: string,
        ):
          | {
              readonly ok: true;
              readonly page: string;
              readonly offset: number;
              readonly nextCursor?: string;
            }
          | { readonly ok: false; readonly error: string } => {
          const contentSha = sha256Hex(raw);
          let offset = 0;
          if (cursor) {
            try {
              const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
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
                decoded.o > raw.length
              ) {
                return { ok: false, error: 'Pagination cursor is invalid or stale.' };
              }
              offset = decoded.o;
            } catch {
              return { ok: false, error: 'Pagination cursor is malformed.' };
            }
          }
          const page = raw.slice(offset, offset + effectiveMaxChars);
          const nextOffset = offset + page.length;
          const nextCursor =
            nextOffset < raw.length
              ? Buffer.from(
                  JSON.stringify({ v: 1, i: row.id, h: contentSha, o: nextOffset }),
                  'utf8',
                ).toString('base64url')
              : undefined;
          return {
            ok: true,
            page,
            offset,
            ...(nextCursor ? { nextCursor } : {}),
          };
        };
        if (row.presentation_surface === 'app_bundle') {
          try {
            const loaded = loadStoredBundleManifest(
              row.storage_path,
              row.bundle_manifest_json ?? '{}',
            );
            if (!loaded.ok || !loaded.manifest) {
              endStep(
                sid,
                `查阅收藏：${row.title}`,
                'worker.read_library',
                false,
                '应用包清单无效。',
                { item_id },
                { item_id },
              );
              return {
                ok: false,
                error: loaded.errors.join('; ') || 'App bundle manifest is invalid.',
              };
            }
            const entry = readStoredBundleFile(
              ctx.dataDir,
              row.storage_path,
              loaded.manifest,
              loaded.manifest.entry,
            );
            const raw = entry.bytes.toString('utf8');
            const paged = paginate(raw);
            if (!paged.ok) {
              endStep(
                sid,
                `查阅收藏：${row.title}`,
                'worker.read_library',
                false,
                paged.error,
                { item_id },
                { item_id },
              );
              return { ok: false, error: paged.error };
            }
            const content = paged.page;
            const truncated = raw.length > paged.offset + content.length;
            rememberLibraryRead(ctx.db, spec.runId, {
              item_id: row.id,
              title: row.title,
              artifact_kind: row.artifact_kind,
              mime_type: row.mime_type,
              content,
              truncated,
            });
            endStep(
              sid,
              `查阅收藏：${row.title}`,
              'worker.read_library',
              true,
              `已读取应用包收藏条目 \`${row.title}\` 的入口文件（${loaded.manifest.files.length} 个文件）。`,
              {
                item_id,
                truncated,
                presentation_surface: 'app_bundle',
              },
              { item_id },
            );
            return {
              ok: true,
              item_id: row.id,
              title: row.title,
              artifact_kind: row.artifact_kind,
              mime_type: row.mime_type,
              bytes: row.bytes,
              source_uri: `library://${row.id}`,
              created_at: row.created_at,
              presentation_surface: 'app_bundle',
              bundle: {
                bundle_id: loaded.bundleId,
                entry: loaded.manifest.entry,
                total_bytes: loaded.manifest.total_bytes,
                file_count: loaded.manifest.files.length,
                files: loaded.manifest.files.slice(0, 64).map((file) => ({
                  path: file.path,
                  bytes: file.bytes,
                  mime_type: file.mime_type,
                })),
              },
              offset: paged.offset,
              total_chars: raw.length,
              content_sha256: sha256Hex(raw),
              ...(paged.nextCursor ? { next_cursor: paged.nextCursor } : {}),
              truncated,
              content: wrapUntrustedArtifactText(content, `library://${row.id}`),
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Unable to read app bundle.';
            endStep(
              sid,
              `查阅收藏：${row.title}`,
              'worker.read_library',
              false,
              msg,
              { item_id },
              { item_id },
            );
            return { ok: false, error: msg };
          }
        }
        const isReadable =
          isExtractableOfficeDocument(row.mime_type, row.title) ||
          isPlainTextMime(row.mime_type) ||
          row.artifact_kind === 'markdown' ||
          row.artifact_kind === 'table' ||
          row.artifact_kind === 'code_diff';
        if (!isReadable) {
          endStep(
            sid,
            `查阅收藏：${row.title}`,
            'worker.read_library',
            true,
            `收藏条目 \`${row.title}\` 是非文本内容（${row.mime_type}，${row.bytes} 字节）。`,
            { item_id },
            { item_id },
          );
          return {
            ok: true,
            item_id: row.id,
            title: row.title,
            artifact_kind: row.artifact_kind,
            mime_type: row.mime_type,
            bytes: row.bytes,
            source_uri: `library://${row.id}`,
            created_at: row.created_at,
          };
        }
        try {
          const safe = resolveSafeDataPath(ctx.dataDir, row.storage_path);
          if (!existsSync(safe.absPath)) {
            endStep(
              sid,
              `查阅收藏：${row.title}`,
              'worker.read_library',
              false,
              '收藏文件缺失。',
              { item_id },
              { item_id },
            );
            return { ok: false, error: `Library item "${item_id}" file is missing.` };
          }
          const st = lstatSync(safe.absPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            endStep(
              sid,
              `查阅收藏：${row.title}`,
              'worker.read_library',
              false,
              '收藏文件不可读取。',
              { item_id },
              { item_id },
            );
            return {
              ok: false,
              error: `Library item "${item_id}" is not a readable regular file.`,
            };
          }
          if (st.size > MAX_OFFICE_INPUT_BYTES) {
            endStep(
              sid,
              `查阅收藏：${row.title}`,
              'worker.read_library',
              true,
              `收藏条目 \`${row.title}\` 体积超过单次正文抽取上限（${st.size} 字节）。`,
              { item_id },
              { item_id },
            );
            return {
              ok: true,
              item_id: row.id,
              title: row.title,
              artifact_kind: row.artifact_kind,
              mime_type: row.mime_type,
              bytes: row.bytes,
              source_uri: `library://${row.id}`,
              created_at: row.created_at,
              truncated: true,
              source_truncated: true,
            };
          }
          const extracted = extractReadableDocumentText({
            title: row.title,
            mimeType: row.mime_type,
            bytes: readFileSync(safe.absPath),
            maxChars: 512_000,
          });
          if (extracted.text === null) {
            endStep(
              sid,
              `查阅收藏：${row.title}`,
              'worker.read_library',
              true,
              `收藏条目 \`${row.title}\` 是二进制文件，无法直接抽取正文（${row.mime_type}，${row.bytes} 字节）。`,
              { item_id },
              { item_id },
            );
            return {
              ok: true,
              item_id: row.id,
              title: row.title,
              artifact_kind: row.artifact_kind,
              mime_type: row.mime_type,
              bytes: row.bytes,
              source_uri: `library://${row.id}`,
              created_at: row.created_at,
            };
          }
          const raw = extracted.text;
          const paged = paginate(raw);
          if (!paged.ok) {
            endStep(
              sid,
              `查阅收藏：${row.title}`,
              'worker.read_library',
              false,
              paged.error,
              { item_id },
              { item_id },
            );
            return { ok: false, error: paged.error };
          }
          const content = paged.page;
          const truncated = raw.length > paged.offset + content.length || extracted.truncated;
          rememberLibraryRead(ctx.db, spec.runId, {
            item_id: row.id,
            title: row.title,
            artifact_kind: row.artifact_kind,
            mime_type: row.mime_type,
            content,
            truncated,
          });
          endStep(
            sid,
            `查阅收藏：${row.title}`,
            'worker.read_library',
            true,
            `已读取收藏条目 \`${row.title}\`。`,
            { item_id, truncated },
            { item_id },
          );
          return {
            ok: true,
            item_id: row.id,
            title: row.title,
            artifact_kind: row.artifact_kind,
            mime_type: row.mime_type,
            bytes: row.bytes,
            source_uri: `library://${row.id}`,
            created_at: row.created_at,
            offset: paged.offset,
            total_chars: raw.length,
            content_sha256: sha256Hex(raw),
            ...(paged.nextCursor ? { next_cursor: paged.nextCursor } : {}),
            truncated,
            ...(extracted.truncated ? { source_truncated: true } : {}),
            content: wrapUntrustedArtifactText(content, `library://${row.id}`),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unable to read library item.';
          endStep(
            sid,
            `查阅收藏：${row.title}`,
            'worker.read_library',
            false,
            msg,
            { item_id },
            { item_id },
          );
          return { ok: false, error: msg };
        }
      },
    }),

    write: tool({
      description:
        'Write or overwrite a file atomically inside the task workspace. Existing files require a prior read unless `expected_hash` matches the current disk hash or `overwrite: true` is explicit. After a successful write, the exact content is already in context: never immediately `read` the same file back to verify it (only read again if you must make further edits or debug a failed check).',
      inputSchema: z.object({
        path: z.string().min(1),
        content: z.string(),
        artifact_title: z.string().max(160).optional(),
        publish_to_collection: z
          .boolean()
          .optional()
          .describe(
            'Set true ONLY for final user-requested Collection documents — NEVER for internal verification reports, build notes, or test logs (HTML apps publish solely via finish.publish_boards).',
          ),
        expected_hash: z.string().optional(),
        overwrite: z.boolean().optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({
        path,
        content,
        artifact_title,
        publish_to_collection,
        expected_hash,
        overwrite,
        idempotency_key,
      }) => {
        if (isReadOnlyMode) {
          return localPolicyDenial('write', 'read_only_workspace', { path });
        }
        if (isCanonicalSkillsStoreTarget(ctx.dataDir, path)) {
          return localPolicyDenial('write', 'canonical_skills_store_read_only', { path });
        }
        let resolved: ReturnType<typeof resolveWorkerFile>;
        try {
          resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path, {
            access: 'write',
          });
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_AUTH_FORBIDDEN') {
            return localPathPolicyDenial('write', err, path);
          }
          return { ok: false, error: err instanceof Error ? err.message : 'Path is not allowed.' };
        }
        if (isCanonicalSkillsStoreTarget(ctx.dataDir, resolved.absPath)) {
          return localPolicyDenial('write', 'canonical_skills_store_read_only', { path });
        }
        const newHash = sha256Hex(content);
        const idemKey = toolIdemKey('write', idempotency_key, {
          path: resolved.relPosix,
          content_hash: newHash,
        });
        const replayed = cachedIdempotentResult(idemKey, (cached) => {
          if (!existsSync(resolved.absPath)) return false;
          if (typeof cached['content_hash'] !== 'string') return true;
          return sha256Hex(readFileSync(resolved.absPath, 'utf8')) === cached['content_hash'];
        });
        if (replayed) return replayed;

        const sid = startStep(`正在写入 ${path}`, 'worker.write', `正在写入 \`${path}\`…`, {
          path,
        });
        const displayPath = workerDisplayPath(resolved.relPosix, spec.workspaceSubdir);
        let preflightDiskHash: string | null = null;
        if (existsSync(resolved.absPath) && statSync(resolved.absPath).isFile()) {
          const priorHash = state.readHashes.get(resolved.relPosix);
          const diskText = readFileSync(resolved.absPath, 'utf8');
          const diskHash = sha256Hex(diskText);
          preflightDiskHash = diskHash;
          const guard = verifyReadHash({
            relPath: resolved.relPosix,
            displayPath,
            actualHash: diskHash,
            priorHash,
            expectedHash: expected_hash,
            mode: 'overwrite',
            allowOverwrite: overwrite === true,
          });
          if (!guard.ok) {
            endStep(
              sid,
              `写入 ${path}`,
              'worker.write',
              false,
              guard.detailMd,
              { path, [guard.kind]: true },
              { path, [guard.kind]: true },
            );
            if (guard.kind === 'stale') {
              return buildFileConflictResult({
                displayPath,
                actualText: diskText,
                actualHash: diskHash,
                expectedHash: expected_hash,
                priorHash,
                error: guard.error,
              });
            }
            return { ok: false, error: guard.error };
          }
        }
        ensurePreMutationSnapshot();
        // Real-time SHA-256 optimistic lock check right before commit to catch concurrent writes.
        if (existsSync(resolved.absPath) && statSync(resolved.absPath).isFile()) {
          const liveText = readFileSync(resolved.absPath, 'utf8');
          const liveHash = sha256Hex(liveText);
          if (
            (preflightDiskHash !== null && liveHash !== preflightDiskHash) ||
            (preflightDiskHash === null && overwrite !== true)
          ) {
            const msg = `Concurrent modification detected on "${displayPath}" before write commit. Re-read the latest file and retry.`;
            endStep(sid, `写入 ${path}`, 'worker.write', false, msg, { path, conflict: true }, { path });
            return buildFileConflictResult({
              displayPath,
              actualText: liveText,
              actualHash: liveHash,
              expectedHash: expected_hash ?? preflightDiskHash ?? undefined,
              priorHash: state.readHashes.get(resolved.relPosix),
              error: msg,
            });
          }
        }
        atomicWriteUtf8(resolved.absPath, content, workspaceDir);
        state.readHashes.set(resolved.relPosix, newHash);
        state.writtenPaths.add(resolved.relPosix);
        state.writtenContentHashes.set(resolved.relPosix, newHash);
        persistReadHashes();
        bumpWorkspaceVersion(ctx.db, spec.runId);

        const mimeType = guessMimeType(resolved.absPath);
        const bytes = Buffer.byteLength(content, 'utf8');
        const artifactKind: WorkerDeliverable['artifactKind'] = resolved.absPath.endsWith('.html')
          ? 'html_preview'
          : resolved.absPath.endsWith('.md')
            ? 'markdown'
            : 'file';
        let publishedLibItemId: string | undefined;
        if (publish_to_collection) {
          const itemTitle = derivePublishedCollectionTitle(
            path,
            content,
            artifact_title,
            artifactKind,
          );
          const relPath = resolved.relPosix.replace(/^\//, '');
          if (ctx.deskBridge) {
            const pub = ctx.deskBridge.publishLibraryItem({
              runId: spec.runId,
              title: itemTitle,
              artifactKind,
              mimeType,
              bytes: Buffer.from(content, 'utf8'),
              tags: ['worker_deliverable'],
              sourcePath: relPath,
            });
            ctx.deskBridge.flushEvents();
            publishedLibItemId = pub.libraryItemId;
          }
          const deliverable: WorkerDeliverable = {
            path: relPath,
            title: itemTitle,
            artifactKind,
            mimeType,
            bytes,
            ...(publishedLibItemId ? { libraryItemId: publishedLibItemId } : {}),
          };
          const existingIndex = state.deliverables.findIndex((d) => d.path === relPath);
          if (existingIndex >= 0) {
            state.deliverables[existingIndex] = deliverable;
          } else {
            state.deliverables.push(deliverable);
          }
        }
        endStep(
          sid,
          `写入 ${path}`,
          'worker.write',
          true,
          `已写入 \`${resolved.relPosix}\`（${bytes} 字节）${publishedLibItemId ? '，并同步收进收藏。' : '。'}`,
          { path, bytes, libraryItemId: publishedLibItemId },
          { path },
        );
        const result = {
          ok: true,
          path: workerDisplayPath(resolved.relPosix, spec.workspaceSubdir),
          bytes,
          content_hash: newHash,
          content_stats: computeWorkspaceTextStats(content),
          ...(publishedLibItemId ? { published_library_item_id: publishedLibItemId } : {}),
        };
        rememberIdempotentResult(idemKey, 'write', result);
        return result;
      },
    }),

    edit: tool({
      description:
        'Apply surgical multi-hunk edits with preflight checks and atomic rollback. Defaults to exact/line-level matching; set `fuzzy: true` to allow indentation-normalized/anchored fuzzy matching (returns a visible diff preview). Editing a file already published to Collection updates the same Collection item in place.',
      inputSchema: z.object({
        path: z.string().min(1),
        expected_hash: z.string().optional(),
        fuzzy: z.boolean().default(false),
        idempotency_key: z.string().min(1).max(128).optional(),
        hunks: z
          .array(
            z.object({
              target: z.string().min(1),
              replacement: z.string(),
            }),
          )
          .min(1)
          .max(24),
      }),
      execute: async ({ path, expected_hash, fuzzy = false, idempotency_key, hunks }) => {
        if (isReadOnlyMode) {
          return localPolicyDenial('edit', 'read_only_workspace', { path });
        }
        if (isCanonicalSkillsStoreTarget(ctx.dataDir, path)) {
          return localPolicyDenial('edit', 'canonical_skills_store_read_only', { path });
        }
        let resolved: ReturnType<typeof resolveWorkerFile>;
        try {
          resolved = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, path, {
            access: 'write',
          });
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_AUTH_FORBIDDEN') {
            return localPathPolicyDenial('edit', err, path);
          }
          return { ok: false, error: err instanceof Error ? err.message : 'Path is not allowed.' };
        }
        if (isCanonicalSkillsStoreTarget(ctx.dataDir, resolved.absPath)) {
          return localPolicyDenial('edit', 'canonical_skills_store_read_only', { path });
        }
        const idemKey = toolIdemKey('edit', idempotency_key, {
          path: resolved.relPosix,
          ...(expected_hash ? { expected_hash } : {}),
          fuzzy,
          hunks,
        });
        const replayed = cachedIdempotentResult(idemKey, (cached) => {
          if (!existsSync(resolved.absPath)) return false;
          if (typeof cached['content_hash'] !== 'string') return true;
          return sha256Hex(readFileSync(resolved.absPath, 'utf8')) === cached['content_hash'];
        });
        if (replayed) return replayed;

        const sid = startStep(
          `正在编辑 ${path}`,
          'worker.edit',
          `计划修订 \`${path}\`（${hunks.length} 处）。`,
          { path },
        );
        if (!existsSync(resolved.absPath)) {
          endStep(
            sid,
            `编辑 ${path}`,
            'worker.edit',
            false,
            `文件 \`${resolved.relPosix}\` 不存在。`,
            { path },
            { path },
          );
          return { ok: false, error: `File "${resolved.relPosix}" does not exist.` };
        }
        const displayPath = workerDisplayPath(resolved.relPosix, spec.workspaceSubdir);
        const originalText = readFileSync(resolved.absPath, 'utf8');
        const actualHash = sha256Hex(originalText);
        const priorHash = state.readHashes.get(resolved.relPosix);
        const guard = verifyReadHash({
          relPath: resolved.relPosix,
          displayPath,
          actualHash,
          priorHash,
          expectedHash: expected_hash,
          mode: 'edit',
        });
        if (!guard.ok) {
          endStep(
            sid,
            `编辑 ${path}`,
            'worker.edit',
            false,
            guard.detailMd,
            { path, [guard.kind]: true },
            { path, [guard.kind]: true },
          );
          if (guard.kind === 'stale') {
            return buildFileConflictResult({
              displayPath,
              actualText: originalText,
              actualHash,
              expectedHash: expected_hash,
              priorHash,
              error: guard.error,
            });
          }
          return { ok: false, error: guard.error };
        }

        // Preflight & apply in memory first; roll back cleanly if any hunk fails
        let working = originalText;
        const tiersUsed: number[] = [];
        for (let idx = 0; idx < hunks.length; idx += 1) {
          const applied = applyFuzzyPatchHunk(working, hunks[idx]!, {
            allowFuzzy: fuzzy === true,
          });
          if (!applied.ok) {
            endStep(
              sid,
              `编辑 ${path}`,
              'worker.edit',
              false,
              `第 ${idx + 1} 处修订未能匹配上下文：${applied.error}`,
              { path, failedHunk: idx },
              { path, failedHunk: idx },
            );
            return { ok: false, error: `Hunk #${idx + 1} failed: ${applied.error}` };
          }
          working = applied.result.content;
          tiersUsed.push(applied.result.matchTier);
        }

        ensurePreMutationSnapshot();
        // Real-time SHA-256 optimistic lock check right before commit.
        const liveText = readFileSync(resolved.absPath, 'utf8');
        const liveHash = sha256Hex(liveText);
        if (liveHash !== actualHash) {
          const msg = `Concurrent modification detected on "${displayPath}" before edit commit. Re-read the latest file and retry.`;
          endStep(sid, `编辑 ${path}`, 'worker.edit', false, msg, { path, conflict: true }, { path });
          return buildFileConflictResult({
            displayPath,
            actualText: liveText,
            actualHash: liveHash,
            expectedHash: expected_hash ?? actualHash,
            priorHash,
            error: msg,
          });
        }
        const editWrite = writeFilesAtomically(
          [{ absPath: resolved.absPath, nextText: working, originalText }],
          workspaceDir,
        );
        if (!editWrite.ok) {
          endStep(
            sid,
            `编辑 ${path}`,
            'worker.edit',
            false,
            `写入 \`${resolved.relPosix}\` 失败，已回滚原始内容。`,
            { path },
            { path },
          );
          return { ok: false, error: editWrite.error };
        }

        const newHash = sha256Hex(working);
        state.readHashes.set(resolved.relPosix, newHash);
        state.writtenPaths.add(resolved.relPosix);
        state.writtenContentHashes.set(resolved.relPosix, newHash);
        persistReadHashes();
        bumpWorkspaceVersion(ctx.db, spec.runId);
        const publishedLibItemId = republishPublishedDeliverable({
          relPosix: resolved.relPosix,
          absPath: resolved.absPath,
          content: working,
        });
        const workspaceRelative = relative(workspaceDir, resolved.absPath).replace(/\\/g, '/');
        const diff = buildEditDiffPreview(
          workspaceRelative.startsWith('..') ? resolved.relPosix : workspaceRelative,
          hunks.map((hunk) => ({ target: hunk.target, replacement: hunk.replacement })),
          tiersUsed,
        );
        const fuzzyUsed = tiersUsed.some((tier) => tier >= 3);
        endStep(
          sid,
          `编辑 ${path}`,
          'worker.edit',
          true,
          `已精准完成 \`${resolved.relPosix}\` 的 ${hunks.length} 处修订${fuzzyUsed ? `（fuzzy 匹配层 ${tiersUsed.join('/')}）` : ''}${publishedLibItemId ? '，并原位同步更新收藏中的文档。' : '。'}\n\n\`\`\`diff\n${diff.slice(0, 1200)}\n\`\`\``,
          {
            path,
            hunks: hunks.length,
            fuzzyUsed,
            ...(publishedLibItemId ? { libraryItemId: publishedLibItemId } : {}),
          },
          { path, hunks: hunks.length },
        );
        const result = {
          ok: true,
          path: workerDisplayPath(resolved.relPosix, spec.workspaceSubdir),
          hunks_applied: hunks.length,
          match_tiers: tiersUsed,
          fuzzy_used: fuzzyUsed,
          diff: diff.length > 400 ? `${diff.slice(0, 400)}\n...[diff truncated]` : diff,
          ...(publishedLibItemId ? { published_library_item_id: publishedLibItemId } : {}),
        };
        rememberIdempotentResult(idemKey, 'edit', result);
        return result;
      },
    }),

    apply_patch: tool({
      description:
        'Apply a unified diff patch to files inside the task workspace. Exact/line-level context matching, read-hash guard, atomic multi-file write with rollback, optional dry_run preview.',
      inputSchema: z.object({
        patch: z.string().min(1).max(200_000),
        dry_run: z.boolean().default(false),
        expected_hashes: z.record(z.string()).optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({ patch, dry_run = false, expected_hashes, idempotency_key }) => {
        if (isReadOnlyMode && !dry_run) {
          return localPolicyDenial('apply_patch', 'read_only_workspace');
        }
        const sid = startStep(
          '正在应用补丁',
          'worker.apply_patch',
          `准备应用补丁（${patch.length} 字符）。`,
        );
        const parsed = parseUnifiedDiff(patch);
        if (!parsed.ok) {
          endStep(sid, '应用补丁', 'worker.apply_patch', false, parsed.error, {}, {});
          return { ok: false, error: parsed.error };
        }

        const targets: Array<{
          readonly relPosix: string;
          readonly relToWorkspace: string;
          readonly absPath: string;
          readonly hunks: ParsedUnifiedHunk[];
          readonly isNewFile: boolean;
          originalText: string;
          originalHash: string | null;
          nextText: string;
        }> = [];
        const seenPaths = new Set<string>();
        for (const file of parsed.files) {
          const rawPath = file.newPath ?? file.oldPath;
          if (!rawPath) {
            const msg = 'Patch file has no target path.';
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          if (isCanonicalSkillsStoreTarget(ctx.dataDir, rawPath)) {
            const denial = localPolicyDenial('apply_patch', 'canonical_skills_store_read_only', {
              path: rawPath,
            });
            endStep(
              sid,
              '应用补丁',
              'worker.apply_patch',
              false,
              String(denial['error']),
              { policy_denied: true, reason_code: denial['reason_code'] },
              {},
            );
            return denial;
          }
          let ws: ReturnType<typeof resolveWorkspaceFileStrict>;
          try {
            ws = resolveWorkspaceFileStrict(
              workspaceDir,
              ctx.dataDir,
              spec.workspaceSubdir,
              rawPath,
            );
          } catch (err) {
            if (err instanceof AiloraError && err.code === 'ERR_AUTH_FORBIDDEN') {
              const denial = localPathPolicyDenial('apply_patch', err, rawPath);
              endStep(
                sid,
                '应用补丁',
                'worker.apply_patch',
                false,
                String(denial['error']),
                { policy_denied: true, reason_code: denial['reason_code'] },
                {},
              );
              return denial;
            }
            throw err;
          }
          if (!ws.ok) {
            const denial = localPolicyDenial('apply_patch', ws.reasonCode, {
              path: rawPath,
            });
            endStep(
              sid,
              '应用补丁',
              'worker.apply_patch',
              false,
              String(denial['error']),
              { policy_denied: true, reason_code: denial['reason_code'] },
              {},
            );
            return denial;
          }
          if (isCanonicalSkillsStoreTarget(ctx.dataDir, ws.absPath)) {
            const denial = localPolicyDenial('apply_patch', 'canonical_skills_store_read_only', {
              path: rawPath,
            });
            endStep(
              sid,
              '应用补丁',
              'worker.apply_patch',
              false,
              String(denial['error']),
              { policy_denied: true, reason_code: denial['reason_code'] },
              {},
            );
            return denial;
          }
          if (seenPaths.has(ws.relPosix)) {
            const msg = `Patch modifies "${ws.relToWorkspace}" more than once.`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          seenPaths.add(ws.relPosix);
          targets.push({
            relPosix: ws.relPosix,
            relToWorkspace: ws.relToWorkspace,
            absPath: ws.absPath,
            hunks: [...file.hunks],
            isNewFile: file.oldPath === null,
            originalText: '',
            originalHash: null,
            nextText: '',
          });
        }

        const idemKey = toolIdemKey('apply_patch', idempotency_key, {
          patch,
          dry_run,
        });
        if (!dry_run) {
          const replayed = cachedIdempotentResult(idemKey, (cached) => {
            const cachedFiles = Array.isArray(cached['files'])
              ? (cached['files'] as Array<{ path?: unknown; content_hash?: unknown }>)
              : [];
            if (cachedFiles.length === 0) return false;
            for (const item of cachedFiles) {
              if (typeof item.path !== 'string') return false;
              const target = targets.find(
                (t) => t.relPosix === item.path || `/${t.relToWorkspace}` === item.path,
              );
              if (!target || !existsSync(target.absPath)) return false;
              if (
                typeof item.content_hash === 'string' &&
                sha256Hex(readFileSync(target.absPath, 'utf8')) !== item.content_hash
              ) {
                return false;
              }
            }
            return true;
          });
          if (replayed) return replayed;
        }

        // Preflight every file in memory; never partially mutate on error.
        for (const target of targets) {
          const exists = existsSync(target.absPath) && statSync(target.absPath).isFile();
          if (target.isNewFile && exists) {
            const msg = `New-file patch target "${target.relToWorkspace}" already exists.`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          if (!target.isNewFile && !exists) {
            const msg = `Patch target "${target.relToWorkspace}" does not exist.`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          target.originalText = exists ? readFileSync(target.absPath, 'utf8') : '';
          if (exists) {
            const actualHash = sha256Hex(target.originalText);
            target.originalHash = actualHash;
            const expected =
              expected_hashes?.[target.relToWorkspace] ??
              expected_hashes?.[`/${target.relToWorkspace}`] ??
              expected_hashes?.[target.relPosix] ??
              expected_hashes?.[target.relPosix.replace(/^\//, '')];
            const priorHash = state.readHashes.get(target.relPosix);
            const guard = verifyReadHash({
              relPath: target.relPosix,
              displayPath: target.relToWorkspace,
              actualHash,
              priorHash,
              expectedHash: expected,
              mode: 'apply',
            });
            if (!guard.ok) {
              endStep(sid, '应用补丁', 'worker.apply_patch', false, guard.detailMd, {}, {});
              if (guard.kind === 'stale') {
                return buildFileConflictResult({
                  displayPath: target.relToWorkspace,
                  actualText: target.originalText,
                  actualHash,
                  expectedHash: expected,
                  priorHash,
                  error: guard.error,
                });
              }
              return { ok: false, error: guard.error };
            }
          }
          const applied = applyUnifiedHunksToContent(target.originalText, target.hunks);
          if (!applied.ok) {
            const msg = `${target.relToWorkspace}: ${applied.error}`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, {}, {});
            return { ok: false, error: msg };
          }
          target.nextText = applied.content;
        }

        const fileSummaries = targets.map((target) => ({
          path: target.relPosix,
          workspace_path: target.relToWorkspace,
          hunks: target.hunks.length,
          bytes: Buffer.byteLength(target.nextText, 'utf8'),
          content_hash: sha256Hex(target.nextText),
        }));

        if (dry_run) {
          endStep(
            sid,
            '预览补丁',
            'worker.apply_patch',
            true,
            `补丁可干净应用（${targets.length} 个文件），本次仅预览未写入。`,
            { dryRun: true, files: targets.map((t) => t.relToWorkspace) },
            { files: targets.length },
          );
          return {
            ok: true,
            dry_run: true,
            files: fileSummaries,
            diff: patch.slice(0, 8_000),
          };
        }

        ensurePreMutationSnapshot();
        // Real-time SHA-256 optimistic lock check right before committing multi-file patch.
        for (const target of targets) {
          const liveExists = existsSync(target.absPath) && statSync(target.absPath).isFile();
          if (target.isNewFile && liveExists) {
            const liveText = readFileSync(target.absPath, 'utf8');
            const msg = `Concurrent file creation detected on "${target.relToWorkspace}" before patch commit.`;
            endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, { conflict: true }, {});
            return buildFileConflictResult({
              displayPath: target.relToWorkspace,
              actualText: liveText,
              error: msg,
            });
          }
          if (!target.isNewFile && liveExists && target.originalHash !== null) {
            const liveText = readFileSync(target.absPath, 'utf8');
            const liveHash = sha256Hex(liveText);
            if (liveHash !== target.originalHash) {
              const msg = `Concurrent modification detected on "${target.relToWorkspace}" before patch commit.`;
              endStep(sid, '应用补丁', 'worker.apply_patch', false, msg, { conflict: true }, {});
              return buildFileConflictResult({
                displayPath: target.relToWorkspace,
                actualText: liveText,
                actualHash: liveHash,
                expectedHash: target.originalHash,
                priorHash: state.readHashes.get(target.relPosix),
                error: msg,
              });
            }
          }
        }
        const patchWrite = writeFilesAtomically(
          targets.map((target) => ({
            absPath: target.absPath,
            nextText: target.nextText,
            originalText: target.originalText,
          })),
          workspaceDir,
        );
        if (!patchWrite.ok) {
          endStep(
            sid,
            '应用补丁',
            'worker.apply_patch',
            false,
            `写入失败，已回滚：${patchWrite.error}`,
            {},
            {},
          );
          return { ok: false, error: patchWrite.error };
        }

        for (const target of targets) {
          const hash = sha256Hex(target.nextText);
          state.readHashes.set(target.relPosix, hash);
          state.writtenPaths.add(target.relPosix);
          state.writtenContentHashes.set(target.relPosix, hash);
        }
        persistReadHashes();
        bumpWorkspaceVersion(ctx.db, spec.runId);
        const publishedByPath = new Map<string, string>();
        for (const target of targets) {
          const publishedId = republishPublishedDeliverable({
            relPosix: target.relPosix,
            absPath: target.absPath,
            content: target.nextText,
          });
          if (publishedId) publishedByPath.set(target.relPosix, publishedId);
        }
        endStep(
          sid,
          '应用补丁',
          'worker.apply_patch',
          true,
          `已应用补丁：${targets.length} 个文件（${targets.map((t) => t.relToWorkspace).join('、')}）。`,
          { files: targets.map((t) => t.relToWorkspace) },
          { files: targets.map((t) => t.relToWorkspace) },
        );
        const result = {
          ok: true,
          dry_run: false,
          files: fileSummaries.map((summary) => {
            const publishedId = publishedByPath.get(summary.path);
            return publishedId ? { ...summary, published_library_item_id: publishedId } : summary;
          }),
          diff: patch.slice(0, 8_000),
        };
        rememberIdempotentResult(idemKey, 'apply_patch', result);
        return result;
      },
    }),

    glob: tool({
      description: 'List workspace files matching a glob pattern safely.',
      inputSchema: z.object({
        pattern: z.string().default('*'),
        scope: z.enum(['task', 'library', 'all']).default('task'),
      }),
      execute: async ({ pattern, scope }) => {
        const sid = startStep(
          `正在检索 ${pattern}`,
          'worker.glob',
          `按模式 \`${pattern}\` 遍历文件…`,
        );
        if (scope !== 'task') {
          const denial = localPolicyDenial('glob', 'workspace_scope_forbidden', {
            metadata: { scope },
          });
          endStep(
            sid,
            `检索 ${pattern} 被拒绝`,
            'worker.glob',
            false,
            String(denial['agent_feedback'] ?? denial['error']),
            { pattern, scope, policy_denied: true, reason_code: denial['reason_code'] },
            { pattern, scope },
          );
          return { ...denial, files: [], count: 0 };
        }
        const roots = [spec.workspaceSubdir];
        const rx = globToRegExp(pattern);
        const matches: string[] = [];
        for (const r of roots) {
          for (const rel of walkSafeFiles(ctx.dataDir, r, 300)) {
            if (rx.test(rel) || rx.test(rel.split('/').at(-1) ?? rel)) {
              matches.push(`/${rel}`);
            }
          }
        }
        const budgeted = spillLargeToolOutput({
          dataDir: ctx.dataDir,
          runId: spec.runId,
          toolName: 'glob',
          content: matches.join('\n'),
        });
        endStep(
          sid,
          `检索文件 ${pattern}`,
          'worker.glob',
          true,
          `共命中 ${matches.length} 个文件。\n\n${matches
            .slice(0, 12)
            .map((m) => `- \`${m}\``)
            .join('\n')}`,
          { pattern, scope, count: matches.length },
          { pattern, scope },
        );
        const renderedGlobFiles = budgeted.spilled ? budgeted.text.split('\n') : matches;
        return {
          ok: true,
          count: matches.length,
          files: renderedGlobFiles,
          ...(budgeted.workspaceRelPath
            ? { spill_path: wrapUntrustedArtifactText(budgeted.workspaceRelPath, 'spill-path') }
            : {}),
        };
      },
    }),

    grep: tool({
      description:
        'Search task workspace files with a controlled ripgrep engine (deterministic TypeScript fallback): include/exclude globs, context lines, multiline regex, case sensitivity and hit limits. By default query is a literal substring; set is_regex=true for alternation (a|b), escapes, anchors or other regex syntax.',
      inputSchema: z.object({
        query: z.string().min(1).max(400),
        is_regex: z
          .boolean()
          .default(false)
          .describe(
            'Match query as a regular expression (supports alternation like a|b, escapes, anchors). Defaults to false: literal substring search.',
          ),
        scope: z.enum(['task', 'library', 'all']).default('task'),
        include: z.array(z.string().min(1).max(160)).max(20).optional(),
        exclude: z.array(z.string().min(1).max(160)).max(20).optional(),
        context_lines: z.number().int().min(0).max(8).default(0),
        multiline: z.boolean().default(false),
        case_sensitive: z.boolean().default(false),
        max_hits: z.number().int().min(1).max(500).default(120),
        symbols_only: z.boolean().default(false),
      }),
      execute: async ({
        query,
        is_regex,
        scope,
        include,
        exclude,
        context_lines,
        multiline,
        case_sensitive,
        max_hits,
        symbols_only,
      }) => {
        const sid = startStep(`正在搜索 ${query}`, 'worker.grep', `检索关键词：\`${query}\``);
        if (scope !== 'task') {
          const denial = localPolicyDenial('grep', 'workspace_scope_forbidden', {
            metadata: { scope },
          });
          endStep(
            sid,
            `搜索 ${query} 被拒绝`,
            'worker.grep',
            false,
            String(denial['agent_feedback'] ?? denial['error']),
            { query, scope, policy_denied: true, reason_code: denial['reason_code'] },
            { query, scope },
          );
          return { ...denial, hits: [] };
        }
        const res = await searchWorkspace({
          workspaceDir,
          query,
          ...(include ? { include } : {}),
          ...(exclude ? { exclude } : {}),
          contextLines: context_lines,
          multiline,
          maxHits: max_hits,
          caseSensitive: case_sensitive,
          regex: is_regex,
          literal: !is_regex,
          symbols: symbols_only,
        });
        if (res.error) {
          endStep(sid, `搜索 ${query}`, 'worker.grep', false, res.error, { query }, { query });
          return { ok: false, error: res.error };
        }
        const lines = res.hits.map((hit) => {
          const parts: string[] = [];
          if (hit.context_before) {
            hit.context_before.forEach((line, idx) => {
              parts.push(
                `/${hit.path}:${hit.line - hit.context_before!.length + idx}: ${line.slice(0, 220)}`,
              );
            });
          }
          parts.push(`/${hit.path}:${hit.line}: ${hit.text.slice(0, 260)}`);
          if (hit.context_after) {
            hit.context_after.forEach((line, idx) => {
              parts.push(`/${hit.path}:${hit.line + 1 + idx}: ${line.slice(0, 220)}`);
            });
          }
          return parts.join('\n');
        });
        const budgeted = spillLargeToolOutput({
          dataDir: ctx.dataDir,
          runId: spec.runId,
          toolName: 'grep',
          content: lines.join('\n'),
        });
        endStep(
          sid,
          `搜索 ${query}`,
          'worker.grep',
          true,
          `${res.engine} 引擎命中 ${res.hits.length} 处结果${res.truncated ? '（已截断）' : ''}。`,
          { query, count: res.hits.length, engine: res.engine, truncated: res.truncated },
          { query },
        );
        const regexSyntaxHint =
          !is_regex &&
          res.hits.length === 0 &&
          /[|\\()[\]{}^$*+?]/u.test(query) &&
          'No literal matches. The query contains regex syntax (for example | alternation or escapes); retry with is_regex=true.';
        return {
          ok: true,
          count: res.hits.length,
          engine: res.engine,
          truncated: res.truncated,
          files_searched: res.files_searched,
          // Keep only the single rendered `output` projection: duplicating a structured
          // `hits` array on top of `output` doubled tool-result tokens and broke warm
          // prompt-cache budgets for long runs.
          output: budgeted.text,
          ...(regexSyntaxHint ? { hint: regexSyntaxHint } : {}),
          ...(budgeted.workspaceRelPath
            ? { spill_path: wrapUntrustedArtifactText(budgeted.workspaceRelPath, 'spill-path') }
            : {}),
        };
      },
    }),
  };
}

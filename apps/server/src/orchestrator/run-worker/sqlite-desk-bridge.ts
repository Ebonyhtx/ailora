import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AppIconSpecSchema,
  BoardManifestSchema,
  MAX_BOARD_HTML_BYTES,
  formatApprovalDestinationLabel,
} from '@ailora/protocol';
import { writeApprovalCardInTx } from '../../approval/index.js';
import {
  purgeUnreferencedLibraryStoragePath,
  verifyStoredBundle,
} from '../../config/bundle-static.js';
import {
  appendAuditLog,
  appendEventLog,
  applySingleFileLibraryChange,
  createInitialLibraryRevision,
  isLibraryRevisionEligibleContent,
  isLibraryRevisionEligibleMetadata,
  parseJsonPreservingOverflow,
  pruneLibraryRevisionFilesForItem,
  readCurrentLibraryItemBytes,
  stringifyJsonPreservingOverflow,
  withImmediateTx,
  writeCurrentLibraryFileAtomic,
  writeCurrentLibraryFileUnversionedAtomic,
} from '../../db/index.js';
import type { WorkerDeskBridge } from '../../worker/index.js';
import {
  boardSourceTagsForRun,
  parseBoardDeclaredActions,
  syncBoardActionRoutines,
} from '../app-actions-service.js';
import { sha256Hex } from './resume-helpers.js';

/**
 * Keeps the raw package identity on the approval row for grants, while showing a readable
 * dependency-set label on the user-facing approval card instead of `package:...@digest`.
 */
export function formatApprovalCardDestination(useCase: string, destination: string): string {
  return formatApprovalDestinationLabel(useCase, destination, 'zh');
}

function resolveExistingRunId(
  db: DatabaseSync,
  candidate: string | null | undefined,
): string | null {
  if (!candidate) return null;
  try {
    return db.prepare('SELECT 1 FROM runs WHERE id = ?').get(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function createSqliteFallbackDeskBridge(
  db: DatabaseSync,
  dataDir: string,
  flushEvents: () => void,
): WorkerDeskBridge {
  return {
    applyAvatarPack: () => ({ packId: 'fallback', displayName: 'Ailora' }),
    publishBoard: (input) => {
      const nowIso = new Date().toISOString();
      type ExistingBoardRow = {
        id: string;
        slug: string;
        title: string;
        entry_library_item_id: string | null;
        config_json: string;
        source_run_id: string | null;
        deliverable_key: string;
      };
      const requestedKeyRaw = input.deliverableKey?.trim() || 'app';
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(requestedKeyRaw)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Invalid deliverable_key "${requestedKeyRaw}" for board publication`,
        );
      }
      const deliverableKey = requestedKeyRaw;
      let existing = input.boardId
        ? (db
            .prepare(
              'SELECT id, slug, title, entry_library_item_id, config_json, source_run_id, deliverable_key FROM boards WHERE id = ? AND deleted_at IS NULL',
            )
            .get(input.boardId) as ExistingBoardRow | undefined)
        : undefined;
      if (!existing && input.runId) {
        // Keyed 1:N boards: one run may own multiple apps; retries update the same key in place.
        existing = db
          .prepare(
            `SELECT id, slug, title, entry_library_item_id, config_json, source_run_id, deliverable_key FROM boards
             WHERE deleted_at IS NULL AND source_run_id = ? AND deliverable_key = ?
             ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(input.runId, deliverableKey) as ExistingBoardRow | undefined;
      }

      const boardId = existing?.id ?? input.boardId ?? `brd_${randomUUID().slice(0, 12)}`;
      const slug = existing?.slug ?? `board-${boardId.replace(/^brd_/, '')}`;
      const targetTitle = (input.title || existing?.title || '桌面应用').trim().slice(0, 60);

      let existingConfig: Record<string, unknown> = {};
      if (existing) {
        const parsedCfg = parseJsonPreservingOverflow(existing.config_json);
        if (
          parsedCfg.ok &&
          parsedCfg.value &&
          typeof parsedCfg.value === 'object' &&
          !Array.isArray(parsedCfg.value)
        ) {
          existingConfig = { ...(parsedCfg.value as Record<string, unknown>) };
        }
      }

      const surface = input.presentationSurface ?? 'micro_card';
      let storagePath: string;
      let contentHash: string;
      let byteCount: number;
      let bundleManifestJson = '{}';
      let bundleId: string | undefined;
      let bundleEntry: string | undefined;
      let normalizedHtml: string | undefined;
      if (surface === 'app_bundle') {
        if (!input.bundleStoragePath || !input.bundleManifestJson) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'App bundle publication requires bundleStoragePath and bundleManifestJson',
          );
        }
        const verified = verifyStoredBundle(
          dataDir,
          input.bundleStoragePath,
          input.bundleManifestJson,
          { checkSyntax: false },
        );
        if (!verified.ok) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Invalid app bundle: ${verified.errors.slice(0, 6).join('; ')}`,
          );
        }
        storagePath = verified.storagePath;
        bundleManifestJson = verified.manifestJson;
        bundleId = verified.bundleId;
        bundleEntry = verified.manifest.entry;
        contentHash = sha256Hex(bundleManifestJson);
        byteCount = verified.manifest.total_bytes;
      } else {
        if (typeof input.html !== 'string') {
          throw new AiloraError('ERR_VALIDATION', 'Micro-card publication requires html');
        }
        normalizedHtml = input.html;
        const boardHtmlBytes = Buffer.byteLength(normalizedHtml, 'utf8');
        if (boardHtmlBytes > MAX_BOARD_HTML_BYTES) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Board HTML exceeds the 1 MiB limit (${boardHtmlBytes} bytes).`,
          );
        }
        storagePath = `library/${boardId}.html`;
        contentHash = sha256Hex(normalizedHtml);
        byteCount = boardHtmlBytes;
      }

      const validatedAppIcon =
        input.appIcon !== undefined ? AppIconSpecSchema.parse(input.appIcon) : undefined;
      BoardManifestSchema.parse({
        schema_version: '1.0',
        id: boardId,
        slug,
        title: targetTitle.slice(0, 48),
        icon: 'layout-grid',
        ...(validatedAppIcon ? { app_icon: validatedAppIcon } : {}),
        kind: 'html_app',
        pinned_to_rail: true,
        entry_path: storagePath,
      });
      const reusableLib = existing?.entry_library_item_id
        ? (db
            .prepare('SELECT id, storage_path FROM library_items WHERE id = ?')
            .get(existing.entry_library_item_id) as
            { id: string; storage_path: string } | undefined)
        : input.entryLibraryItemId
          ? (db
              .prepare(
                `SELECT li.id, li.storage_path FROM library_items li
                 WHERE li.id = ? AND li.deleted_at IS NULL
                   AND NOT EXISTS (
                     SELECT 1 FROM boards b
                     WHERE b.entry_library_item_id = li.id AND b.deleted_at IS NULL
                   )`,
              )
              .get(input.entryLibraryItemId) as { id: string; storage_path: string } | undefined)
          : undefined;
      let libId = reusableLib?.id ?? existing?.entry_library_item_id ?? `lib_${randomUUID()}`;
      const resolvedSourceRunId = resolveExistingRunId(db, input.runId ?? existing?.source_run_id);
      const resolvedDeliverableKey = existing?.deliverable_key || deliverableKey;
      // Merge into the existing config without reading or rewriting legacy `state`: unknown
      // fields, declared `actions`, and any frozen legacy archive values (including overflow
      // numeric lexemes) stay byte-faithful via the overflow-preserving serializer.
      const nextConfig: Record<string, unknown> = { ...existingConfig };
      if (validatedAppIcon) nextConfig['app_icon'] = validatedAppIcon;
      if (surface === 'app_bundle') {
        delete nextConfig['html'];
        nextConfig['summary'] = input.summary;
        nextConfig['app_mode'] = input.appMode ?? 'interactive';
        nextConfig['presentation_surface'] = 'app_bundle';
        nextConfig['bundle_id'] = bundleId;
        nextConfig['entry_path'] = bundleEntry;
      } else {
        delete nextConfig['presentation_surface'];
        delete nextConfig['bundle_id'];
        delete nextConfig['entry_path'];
        nextConfig['html'] = normalizedHtml;
        nextConfig['summary'] = input.summary;
        nextConfig['app_mode'] = input.appMode ?? 'interactive';
      }
      const nextConfigJson = stringifyJsonPreservingOverflow(nextConfig);
      const nextActions = parseBoardDeclaredActions(nextConfigJson);

      let previousStoragePath: string | null = null;
      withImmediateTx(db, () => {
        if (reusableLib) {
          libId = reusableLib.id;
          previousStoragePath = reusableLib.storage_path;
          if (surface === 'app_bundle') {
            // App bundles never keep single-file inline revisions; converting a micro-card to
            // a bundle drops its revision metadata atomically (snapshot files are pruned after).
            db.prepare('DELETE FROM library_item_revisions WHERE item_id = ?').run(libId);
            db.prepare(
              `UPDATE library_items
               SET title = ?, artifact_kind = 'html_preview', mime_type = 'text/html',
                   content_hash = ?, storage_path = ?, bytes = ?, tags_json = '["board"]',
                   presentation_surface = ?, bundle_manifest_json = ?, deleted_at = NULL
               WHERE id = ?`,
            ).run(
              targetTitle,
              contentHash,
              storagePath,
              byteCount,
              surface,
              bundleManifestJson,
              libId,
            );
          } else {
            const htmlBytes = Buffer.from(normalizedHtml!, 'utf8');
            applySingleFileLibraryChange({
              db,
              dataDir,
              itemId: libId,
              title: targetTitle,
              bytes: htmlBytes,
              mimeType: 'text/html',
              nowIso,
              kind: 'updated',
              storagePathOverride: storagePath,
              allowAppBundleConversion: true,
            });
            db.prepare(
              `UPDATE library_items
               SET artifact_kind = 'html_preview', mime_type = 'text/html', tags_json = '["board"]',
                   presentation_surface = ?, bundle_manifest_json = ?, deleted_at = NULL
               WHERE id = ?`,
            ).run(surface, bundleManifestJson, libId);
          }
        } else if (surface === 'app_bundle') {
          db.prepare(
            `INSERT INTO library_items (
               id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes,
               tags_json, presentation_surface, bundle_manifest_json, created_at
             ) VALUES (?, ?, ?, 'html_preview', 'text/html', ?, ?, ?, '["board"]', ?, ?, ?)`,
          ).run(
            libId,
            resolvedSourceRunId ?? null,
            targetTitle,
            contentHash,
            storagePath,
            byteCount,
            surface,
            bundleManifestJson,
            nowIso,
          );
        } else {
          const htmlBytes = Buffer.from(normalizedHtml!, 'utf8');
          db.prepare(
            `INSERT INTO library_items (
               id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes,
               tags_json, presentation_surface, bundle_manifest_json, created_at
             ) VALUES (?, ?, ?, 'html_preview', 'text/html', ?, ?, ?, '["board"]', ?, ?, ?)`,
          ).run(
            libId,
            resolvedSourceRunId ?? null,
            targetTitle,
            contentHash,
            storagePath,
            byteCount,
            surface,
            bundleManifestJson,
            nowIso,
          );
          writeCurrentLibraryFileAtomic({
            db,
            dataDir,
            storagePath,
            bytes: htmlBytes,
            previousBytes: null,
          });
          createInitialLibraryRevision({
            db,
            dataDir,
            itemId: libId,
            title: targetTitle,
            bytes: htmlBytes,
            createdAt: nowIso,
          });
        }

        if (existing) {
          db.prepare(
            `UPDATE boards
             SET title = ?, entry_library_item_id = ?, config_json = ?,
                 source_run_id = ?, deliverable_key = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            targetTitle,
            libId,
            nextConfigJson,
            resolvedSourceRunId ?? null,
            resolvedDeliverableKey,
            nowIso,
            boardId,
          );
        } else {
          db.prepare(
            `INSERT INTO boards (
               id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
               config_json, source_run_id, deliverable_key, created_at, updated_at
             ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 1, 0, ?, ?, ?, ?, ?, ?)`,
          ).run(
            boardId,
            slug,
            targetTitle,
            libId,
            nextConfigJson,
            resolvedSourceRunId ?? null,
            resolvedDeliverableKey,
            nowIso,
            nowIso,
          );
        }
        syncBoardActionRoutines(db, {
          boardId,
          boardTitle: targetTitle,
          actions: nextActions,
          nowMs: Date.parse(nowIso),
        });

        appendEventLog(db, {
          eventType: 'board.updated',
          entityType: 'board',
          entityId: boardId,
          payload: {
            board_id: boardId,
            slug,
            title: targetTitle,
            presentation_surface: surface,
          },
          createdAt: nowIso,
        });
        appendAuditLog(db, {
          actor: 'worker:builtin',
          plane: 'orchestrator',
          action: existing ? 'board.updated' : 'board.created',
          targetRef: boardId,
          metadata: {
            title: targetTitle,
            run_id: input.runId ?? null,
            presentation_surface: surface,
          },
          timestamp: nowIso,
        });
      });
      if (previousStoragePath !== null && previousStoragePath !== storagePath) {
        purgeUnreferencedLibraryStoragePath(db, dataDir, previousStoragePath);
      }
      if (surface === 'app_bundle' && reusableLib) {
        pruneLibraryRevisionFilesForItem(db, dataDir, libId);
      }
      return { boardId, libraryItemId: libId, slug };
    },
    publishLibraryItem: (input) => {
      const nowIso = new Date().toISOString();
      const contentHash = createHash('sha256').update(input.bytes).digest('hex');
      const runSourceTags = input.runId ? boardSourceTagsForRun(db, input.runId) : [];
      const normalizeSourcePath = (raw: string): string =>
        raw.replace(/\\/g, '/').replace(/^\/+/, '');
      const normalizedSourcePath = input.sourcePath ? normalizeSourcePath(input.sourcePath) : null;
      const sourcePathTag = normalizedSourcePath
        ? `worker_source_path:${normalizedSourcePath}`
        : null;
      let existing: { id: string; storage_path: string } | undefined;
      if (input.runId && sourcePathTag) {
        const candidates = db
          .prepare(
            `SELECT id, storage_path, tags_json FROM library_items
             WHERE source_run_id = ? AND deleted_at IS NULL AND presentation_surface <> 'app_bundle'
             ORDER BY created_at ASC`,
          )
          .all(input.runId) as Array<{ id: string; storage_path: string; tags_json: string }>;
        const sourceTagPrefix = 'worker_source_path:';
        const matched = candidates.find((row) => {
          try {
            const tags = JSON.parse(row.tags_json) as unknown;
            return (
              Array.isArray(tags) &&
              tags.some(
                (tag) =>
                  typeof tag === 'string' &&
                  tag.startsWith(sourceTagPrefix) &&
                  normalizeSourcePath(tag.slice(sourceTagPrefix.length)) === normalizedSourcePath,
              )
            );
          } catch {
            return false;
          }
        });
        if (matched) existing = matched;
      }
      if (!existing && input.runId) {
        existing = db
          .prepare(
            `SELECT id, storage_path FROM library_items
             WHERE source_run_id = ? AND content_hash = ? AND deleted_at IS NULL
               AND presentation_surface <> 'app_bundle'
             ORDER BY created_at ASC LIMIT 1`,
          )
          .get(input.runId, contentHash) as { id: string; storage_path: string } | undefined;
      }
      if (existing) {
        const existingPath = existing.storage_path;
        const tags = Array.from(
          new Set([
            ...(input.tags ?? []),
            ...runSourceTags,
            ...(sourcePathTag ? [sourcePathTag] : []),
          ]),
        );
        withImmediateTx(db, () => {
          const current = db
            .prepare(
              `SELECT bytes, mime_type, content_hash, storage_path, presentation_surface
               FROM library_items WHERE id = ?`,
            )
            .get(existing!.id) as
            | {
                bytes: number;
                mime_type: string;
                content_hash: string;
                storage_path: string;
                presentation_surface: string;
              }
            | undefined;
          let revisionEligible = false;
          if (
            current &&
            current.presentation_surface !== 'app_bundle' &&
            isLibraryRevisionEligibleContent(input.bytes, input.mimeType) &&
            isLibraryRevisionEligibleMetadata(current.bytes, current.mime_type)
          ) {
            try {
              const oldBytes = readCurrentLibraryItemBytes(
                dataDir,
                current.storage_path,
                current.bytes,
                current.content_hash,
              );
              revisionEligible =
                oldBytes === null || isLibraryRevisionEligibleContent(oldBytes, current.mime_type);
            } catch {
              // Unreadable or metadata-mismatched legacy content is replaced atomically without
              // snapshotting unknown/garbled bytes.
              revisionEligible = false;
            }
          }
          if (revisionEligible) {
            applySingleFileLibraryChange({
              db,
              dataDir,
              itemId: existing!.id,
              title: input.title,
              bytes: input.bytes,
              mimeType: input.mimeType,
              nowIso,
              kind: 'updated',
            });
            db.prepare(
              `UPDATE library_items
               SET artifact_kind = ?, mime_type = ?, tags_json = ?
               WHERE id = ?`,
            ).run(input.artifactKind, input.mimeType, JSON.stringify(tags), existing!.id);
          } else {
            writeCurrentLibraryFileUnversionedAtomic({
              db,
              dataDir,
              storagePath: existingPath,
              bytes: input.bytes,
            });
            db.prepare(
              `UPDATE library_items
               SET title = ?, artifact_kind = ?, mime_type = ?, content_hash = ?, bytes = ?, tags_json = ?
               WHERE id = ?`,
            ).run(
              input.title,
              input.artifactKind,
              input.mimeType,
              contentHash,
              input.bytes.byteLength,
              JSON.stringify(tags),
              existing!.id,
            );
          }
          appendEventLog(db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: existing!.id,
            payload: { id: existing!.id, title: input.title, updated: true },
            createdAt: nowIso,
          });
        });
        return { libraryItemId: existing.id, storagePath: existingPath };
      }
      const libId = `lib_${randomUUID()}`;
      const ext = input.mimeType.includes('html')
        ? '.html'
        : input.mimeType.includes('markdown')
          ? '.md'
          : '.bin';
      const storagePath = `library/${libId}${ext}`;
      const tags = Array.from(
        new Set([
          ...(input.tags ?? []),
          ...runSourceTags,
          ...(sourcePathTag ? [sourcePathTag] : []),
        ]),
      );
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          libId,
          resolveExistingRunId(db, input.runId),
          input.title,
          input.artifactKind,
          input.mimeType,
          contentHash,
          storagePath,
          input.bytes.byteLength,
          JSON.stringify(tags),
          nowIso,
        );
        writeCurrentLibraryFileAtomic({
          db,
          dataDir,
          storagePath,
          bytes: input.bytes,
          previousBytes: null,
        });
        if (isLibraryRevisionEligibleContent(input.bytes, input.mimeType)) {
          createInitialLibraryRevision({
            db,
            dataDir,
            itemId: libId,
            title: input.title,
            bytes: input.bytes,
            createdAt: nowIso,
          });
        }
        appendEventLog(db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: libId,
          payload: { id: libId, title: input.title },
          createdAt: nowIso,
        });
      });
      return { libraryItemId: libId, storagePath };
    },
    emitApprovalCard: (input) => {
      writeApprovalCardInTx(db, {
        threadId: input.threadId,
        runId: input.runId,
        cardMessageId: input.cardMessageId,
        approvalId: input.approvalId,
        title: input.title,
        prompt: input.prompt,
        connector: input.connector,
        destination: input.destination,
        riskTier: input.riskTier,
        expiresAt: input.expiresAt,
        ...(input.routineId ? { routineId: input.routineId } : {}),
        ...(input.autonomyOffers ? { autonomyOffers: input.autonomyOffers } : {}),
        ...(input.useCase ? { useCase: input.useCase } : {}),
        ...(input.detail ? { detail: input.detail } : {}),
      });
    },
    flushEvents,
  };
}

import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { clearRunnerDevicesAndPairingCodes } from '../../db/index.js';
import {
  buildLegacyEpisodeFromSummary,
  computeEpisodeHash,
  type EpisodeSource,
} from '../../steward/index.js';
import type { BackupScope, RestorePreflightPlan, ThreadResolver } from './types.js';

export function clearRunnerAndStaleGrantsTx(
  db: DatabaseSync,
  scopeSet: ReadonlySet<BackupScope>,
  counts: Record<string, number>,
  nowIso: string,
): void {
  // ADR-0071: restore always invalidates existing outbound runner devices/pairing codes
  // (forced re-pair). Explicitly NULL run links before deleting devices.
  const runnerCleared = clearRunnerDevicesAndPairingCodes(db, { nowIso });
  counts['runner_devices_cleared'] = runnerCleared.clearedDevices;
  counts['runner_pairing_codes_cleared'] = runnerCleared.clearedCodes;
  // Existing target-database runner-workspace grants become orphaned when devices are
  // deleted above; clear them too so no active authorization points at a missing device.
  const existingRunnerGrants = db
    .prepare('SELECT id, scope_json FROM autonomy_grants')
    .all() as Array<{ id: string; scope_json: string }>;
  let runnerGrantsCleared = 0;
  const deleteGrant = db.prepare('DELETE FROM autonomy_grants WHERE id = ?');
  for (const row of existingRunnerGrants) {
    try {
      const scope = JSON.parse(row.scope_json) as { target_kind?: unknown };
      if (scope && typeof scope === 'object' && scope.target_kind === 'runner_workspace') {
        deleteGrant.run(row.id);
        runnerGrantsCleared += 1;
      }
    } catch {
      // Ignore malformed legacy scope JSON; it cannot be an active runner grant.
    }
  }
  if (runnerGrantsCleared > 0) counts['runner_workspace_grants_cleared'] = runnerGrantsCleared;
  // ADR-0093: whenever plugins or settings are restored, clear pre-existing mcp_tool grants
  // so restored/overwritten MCP servers never inherit stale approvals before re-confirmation.
  if (scopeSet.has('plugins') || scopeSet.has('settings')) {
    const mcpCleared = db.prepare("DELETE FROM autonomy_grants WHERE kind = 'mcp_tool'").run();
    if (Number(mcpCleared.changes) > 0) {
      counts['mcp_tool_grants_cleared'] = Number(mcpCleared.changes);
    }
  }
}

export function restoreConversationsTx(
  db: DatabaseSync,
  plan: RestorePreflightPlan,
): ThreadResolver {
  const { threads, messages, episodes, summaries, pinnedFacts, counts, nowIso } = plan;

  for (const t of threads) {
    db.prepare(
      `INSERT INTO threads (id, kind, title, parent_thread_id, parent_message_id, pinned, archived_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       kind = CASE
         WHEN threads.kind = 'workspace' OR excluded.kind = 'workspace' THEN 'workspace'
         ELSE excluded.kind
       END,
       title = excluded.title,
       parent_thread_id = excluded.parent_thread_id,
       parent_message_id = excluded.parent_message_id,
       pinned = excluded.pinned,
       archived_at = excluded.archived_at,
       updated_at = excluded.updated_at`,
    ).run(
      String(t['id']),
      String(t['kind'] ?? 'branch'),
      String(t['title'] ?? 'Restored Thread'),
      (t['parent_thread_id'] as string | null) ?? null,
      (t['parent_message_id'] as string | null) ?? null,
      Number(t['pinned'] ?? 0),
      (t['archived_at'] as string | null) ?? null,
      String(t['created_at'] ?? nowIso),
      String(t['updated_at'] ?? nowIso),
    );
  }

  const threadExists = (threadId: string): boolean =>
    Boolean(db.prepare('SELECT 1 FROM threads WHERE id = ?').get(threadId));
  const fallbackThreadId = threadExists('thread_main')
    ? 'thread_main'
    : ((
        db.prepare('SELECT id FROM threads ORDER BY created_at ASC LIMIT 1').get() as
          { id: string } | undefined
      )?.id ?? 'thread_main');
  const resolveRestoredThreadId = (raw: unknown): string => {
    const candidate = typeof raw === 'string' ? raw.trim() : '';
    return candidate && threadExists(candidate) ? candidate : fallbackThreadId;
  };

  for (const m of messages) {
    const msgId = String(m['id']);
    const threadId = String(m['thread_id'] ?? 'thread_main');
    const contentJson = String(m['content_json'] ?? '{}');
    db.prepare(
      `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
    ).run(
      msgId,
      threadId,
      String(m['role'] ?? 'ailora'),
      contentJson,
      (m['client_mutation_id'] as string | null) ?? null,
      (m['run_id'] as string | null) ?? null,
      Number(m['unread'] ?? 0),
      String(m['created_at'] ?? nowIso),
    );
  }

  // Restore immutable episodes by merge/skip only. Never UPDATE rows and never issue a
  // direct DELETE FROM thread_episodes while the parent thread exists (the immutability
  // trigger forbids that); replacing a thread must use DELETE FROM threads cascade.
  const insertEpisodeIgnore = db.prepare(
    `INSERT OR IGNORE INTO thread_episodes (
     id, thread_id, seq, from_message_id, to_message_id, from_rowid, to_rowid,
     summary_md, summary_json, entities_json, source, episode_hash, created_at
   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const e of episodes) {
    const episodeThreadId = resolveRestoredThreadId(e['thread_id']);
    const sourceRaw = String(e['source'] ?? 'extractive');
    const source: EpisodeSource =
      sourceRaw === 'model' || sourceRaw === 'legacy_import' ? sourceRaw : 'extractive';
    const fromMessageId =
      typeof e['from_message_id'] === 'string' && e['from_message_id'].length > 0
        ? e['from_message_id']
        : null;
    const fromRowid = typeof e['from_rowid'] === 'number' ? e['from_rowid'] : null;
    const input = {
      id: String(e['id']),
      thread_id: episodeThreadId,
      seq: Number(e['seq'] ?? 0),
      from_message_id: fromMessageId,
      to_message_id: String(e['to_message_id'] ?? ''),
      from_rowid: fromRowid,
      to_rowid: Number(e['to_rowid'] ?? 0),
      summary_md: String(e['summary_md'] ?? ''),
      summary_json: String(e['summary_json'] ?? '{}'),
      entities_json: String(e['entities_json'] ?? '{}'),
      source,
      created_at: String(e['created_at'] ?? nowIso),
    };
    if (!input.id || !input.to_message_id) continue;
    if (input.from_rowid !== null && !input.from_message_id) continue;
    let computed: string;
    try {
      computed = computeEpisodeHash(input);
    } catch {
      continue;
    }
    if (typeof e['episode_hash'] === 'string' && e['episode_hash'] !== computed) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Backup episode "${input.id}" failed immutable hash verification`,
      );
    }
    insertEpisodeIgnore.run(
      input.id,
      input.thread_id,
      input.seq,
      input.from_message_id,
      input.to_message_id,
      input.from_rowid,
      input.to_rowid,
      input.summary_md,
      input.summary_json,
      input.entities_json,
      input.source,
      computed,
      input.created_at,
    );
  }

  // Legacy backups carry only thread_summaries. Convert each thread's latest summary to
  // seq=0 legacy_import once (never rewrite an existing immutable episode).
  if (episodes.length === 0 && summaries.length > 0) {
    const latestByThread = new Map<string, Record<string, unknown>>();
    for (const s of summaries) {
      latestByThread.set(resolveRestoredThreadId(s['thread_id']), s);
    }
    const findMessage = db.prepare(
      'SELECT rowid, created_at FROM messages WHERE thread_id = ? AND id = ? LIMIT 1',
    );
    const firstMessage = db.prepare(
      'SELECT created_at FROM messages WHERE thread_id = ? ORDER BY rowid ASC LIMIT 1',
    );
    const episodeExists = db.prepare(
      'SELECT 1 FROM thread_episodes WHERE thread_id = ? AND seq = 0 LIMIT 1',
    );
    for (const [threadId, s] of latestByThread.entries()) {
      if (episodeExists.get(threadId)) continue;
      const upToMessageId = String(s['up_to_message_id'] ?? '');
      if (!upToMessageId) continue;
      const messageRow = findMessage.get(threadId, upToMessageId) as
        { rowid: number; created_at: string } | undefined;
      const first = firstMessage.get(threadId) as { created_at: string } | undefined;
      const legacy = buildLegacyEpisodeFromSummary({
        summaryId: String(s['id']),
        threadId,
        upToMessageId,
        toRowid: messageRow?.rowid ?? 0,
        summaryMd: String(s['summary_md'] ?? ''),
        createdAt: String(s['created_at'] ?? nowIso),
        fromCreatedAt: first?.created_at ?? null,
        toCreatedAt: messageRow?.created_at ?? null,
      });
      const legacyInsert = insertEpisodeIgnore.run(
        legacy.id,
        legacy.thread_id,
        legacy.seq,
        legacy.from_message_id,
        legacy.to_message_id,
        legacy.from_rowid,
        legacy.to_rowid,
        legacy.summary_md,
        legacy.summary_json,
        legacy.entities_json,
        legacy.source,
        computeEpisodeHash(legacy),
        legacy.created_at,
      );
      if (Number(legacyInsert.changes) > 0)
        counts['thread_episodes'] = (counts['thread_episodes'] ?? 0) + 1;
    }
  }

  for (const p of pinnedFacts) {
    const entityKind = p['entity_kind'];
    const entityId = typeof p['entity_id'] === 'string' ? p['entity_id'].trim() : '';
    if ((entityKind !== 'claim' && entityKind !== 'routine') || !entityId) continue;
    db.prepare(
      `INSERT OR IGNORE INTO thread_pinned_facts (thread_id, entity_kind, entity_id, created_at)
     VALUES (?, ?, ?, ?)`,
    ).run(
      resolveRestoredThreadId(p['thread_id']),
      entityKind,
      entityId,
      String(p['created_at'] ?? nowIso),
    );
  }

  return { threadExists, resolveRestoredThreadId };
}

export function restoreLibraryTx(
  db: DatabaseSync,
  plan: RestorePreflightPlan,
  restoredLibraryItemIds: readonly string[],
): void {
  const { scopeSet, libraryItems, restoredBundles, restoredLibraryRevisions, nowIso } = plan;

  const runExistsStmt = db.prepare('SELECT 1 FROM runs WHERE id = ? LIMIT 1');
  for (const item of libraryItems) {
    const itemId = String(item['id']);
    const rawSurface = item['presentation_surface'];
    const restoredBundle = restoredBundles.get(itemId);
    const presentationSurface = restoredBundle ? 'app_bundle' : 'micro_card';
    if (rawSurface !== undefined && rawSurface !== null) {
      const rawSurfaceStr = String(rawSurface);
      if (rawSurfaceStr !== 'micro_card' && rawSurfaceStr !== 'app_bundle') {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup item "${itemId}" has invalid presentation_surface "${rawSurfaceStr}"`,
        );
      }
    }
    const rawSourceRunId =
      typeof item['source_run_id'] === 'string' && item['source_run_id'].trim()
        ? item['source_run_id'].trim()
        : null;
    // Older backups may reference historical runs (including retired `verifier` runs) that do
    // not exist in a fresh target DB; unlink cleanly so PRAGMA foreign_key_check stays valid.
    const resolvedSourceRunId =
      rawSourceRunId && runExistsStmt.get(rawSourceRunId) ? rawSourceRunId : null;
    db.prepare(
      `INSERT INTO library_items (
       id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes,
       tags_json, created_at, presentation_surface, bundle_manifest_json
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       bytes = excluded.bytes,
       artifact_kind = excluded.artifact_kind,
       mime_type = excluded.mime_type,
       content_hash = excluded.content_hash,
       storage_path = excluded.storage_path,
       presentation_surface = excluded.presentation_surface,
       bundle_manifest_json = excluded.bundle_manifest_json`,
    ).run(
      itemId,
      resolvedSourceRunId,
      String(item['title'] ?? 'Restored Item'),
      String(item['artifact_kind'] ?? 'file'),
      String(item['mime_type'] ?? 'application/octet-stream'),
      String(item['content_hash'] ?? ''),
      restoredBundle
        ? restoredBundle.storagePath
        : String(item['storage_path'] ?? `library/${itemId}`),
      Number(item['bytes'] ?? 0),
      String(item['tags_json'] ?? '[]'),
      String(item['created_at'] ?? nowIso),
      presentationSurface,
      restoredBundle ? restoredBundle.manifestJson : '{}',
    );
  }

  if (scopeSet.has('library_files')) {
    const deleteRevisions = db.prepare('DELETE FROM library_item_revisions WHERE item_id = ?');
    for (const itemId of new Set(restoredLibraryItemIds)) {
      deleteRevisions.run(itemId);
    }
    const insertRevision = db.prepare(
      `INSERT INTO library_item_revisions
         (item_id, rev, title, content_hash, storage_path, bytes, chars, lines,
          change_summary_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of restoredLibraryRevisions) {
      insertRevision.run(
        String(row['item_id']),
        Number(row['rev']),
        String(row['title']),
        String(row['content_hash']),
        String(row['storage_path']),
        Number(row['bytes']),
        Number(row['chars']),
        Number(row['lines']),
        String(row['change_summary_json']),
        String(row['created_at']),
      );
    }
  }
}

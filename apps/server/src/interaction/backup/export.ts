import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  type Dirent,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AiloraError, PluginNameSchema, safeJsonParse } from '@ailora/protocol';
import {
  APP_KV_SPILL_THRESHOLD_BYTES,
  LIBRARY_REVISION_MAX_BYTES,
  libraryRevisionStoragePath,
  makeAppKvSpillPointer,
  parseAppKvSpillPointer,
  parseJsonPreservingOverflow,
  pathTraversesSymlink,
  workspaceBlobRelPath,
} from '../../db/index.js';
import { loadStoredBundleManifest, verifyStoredBundle } from '../../config/bundle-static.js';
import {
  PROVIDERS_V2_META_KEY,
  ProvidersConfigV2Schema,
  type ProvidersConfigV2,
} from '../../llm/index.js';
import {
  getWorkspaceStorageStats,
  loadCharacterState,
  workspaceDatabasePaths,
} from '../../steward/index.js';
import { resolveSafeDataPath } from '../library-fs.js';
import { createZipArchive, normalizeZipPath, type ZipInputEntry } from '../zip.js';
import {
  BACKUP_EXCLUDED_DIR_SEGMENTS,
  BACKUP_SHARED_WORKSPACE_EXPORT_SUBDIRS,
  isBlockedBackupBinaryPath,
  parseBackupScopeList,
  sanitizeVoiceConfigForBackup,
  type BackupPreviewReport,
  type BackupScope,
  type BackupScopeEstimate,
  type ScopedSnapshotPayload,
} from './types.js';

export function computeBackupPreview(db: DatabaseSync, dataDir: string): BackupPreviewReport {
  const storageStats = getWorkspaceStorageStats(dataDir);

  const threadCnt = (db.prepare('SELECT COUNT(*) AS cnt FROM threads').get() as { cnt: number })
    .cnt;
  const msgAgg = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(content_json)), 0) AS bytes FROM messages',
    )
    .get() as { cnt: number; bytes: number };
  const episodeAgg = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(summary_md) + LENGTH(summary_json) + LENGTH(entities_json)), 0) AS bytes FROM thread_episodes',
    )
    .get() as { cnt: number; bytes: number };
  const pinnedFactCnt = (
    db.prepare('SELECT COUNT(*) AS cnt FROM thread_pinned_facts').get() as { cnt: number }
  ).cnt;

  const claimsAgg = db
    .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(text)), 0) AS bytes FROM claims')
    .get() as { cnt: number; bytes: number };
  const docsAgg = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(content_md)), 0) AS bytes FROM identity_docs',
    )
    .get() as { cnt: number; bytes: number };
  const goalsCnt = (db.prepare('SELECT COUNT(*) AS cnt FROM goals').get() as { cnt: number }).cnt;

  const settingsAgg = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(value)), 0) AS bytes
       FROM system_meta
       WHERE key IN ('theme_id', 'ui_prefs_v1', 'character_config_v1', 'character_style_note_v1', 'approval_policy_v1', 'voice_config_v1', 'llm_providers_v2')`,
    )
    .get() as { cnt: number; bytes: number };
  const grantsAgg = db
    .prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(LENGTH(scope_json) + LENGTH(constraints_json) + 256), 0) AS bytes
       FROM autonomy_grants`,
    )
    .get() as { cnt: number; bytes: number };
  const emailAccountsAgg = db
    .prepare(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(LENGTH(address) + LENGTH(display_name) + LENGTH(smtp_host) + LENGTH(username) + 256), 0) AS bytes
       FROM email_accounts`,
    )
    .get() as { cnt: number; bytes: number };

  const libAgg = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(bytes), 0) AS bytes FROM library_items WHERE deleted_at IS NULL',
    )
    .get() as { cnt: number; bytes: number };

  const boardsAgg = db
    .prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(config_json)), 0) AS bytes FROM boards WHERE deleted_at IS NULL',
    )
    .get() as { cnt: number; bytes: number };

  const routinesCnt = (db.prepare('SELECT COUNT(*) AS cnt FROM routines').get() as { cnt: number })
    .cnt;

  let pluginCnt = 0;
  let pluginBytes = 0;
  try {
    const agg = db
      .prepare(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(manifest_sha256)), 0) AS bytes FROM plugins WHERE source_type <> 'builtin'",
      )
      .get() as { cnt: number; bytes: number };
    pluginCnt = agg.cnt;
    const compCnt = (
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name WHERE p.source_type <> 'builtin'",
        )
        .get() as { cnt: number }
    ).cnt;
    pluginBytes = agg.bytes + compCnt * 1024 + pluginCnt * 2048;
  } catch {
    pluginCnt = 0;
    pluginBytes = 0;
  }

  const scopes: BackupScopeEstimate[] = [
    {
      scope: 'conversations',
      count: threadCnt + msgAgg.cnt + episodeAgg.cnt + pinnedFactCnt,
      estimated_bytes: Math.max(0, msgAgg.bytes + episodeAgg.bytes + threadCnt * 256),
    },
    {
      scope: 'memories',
      count: claimsAgg.cnt + docsAgg.cnt + goalsCnt,
      estimated_bytes: claimsAgg.bytes + docsAgg.bytes + storageStats.memoryBytes + goalsCnt * 256,
    },
    {
      scope: 'settings',
      count: Math.max(1, settingsAgg.cnt + grantsAgg.cnt + emailAccountsAgg.cnt),
      estimated_bytes: Math.max(
        512,
        settingsAgg.bytes + grantsAgg.bytes + emailAccountsAgg.bytes + 256,
      ),
    },
    {
      scope: 'library_files',
      count: libAgg.cnt,
      estimated_bytes:
        Math.max(libAgg.bytes, storageStats.libraryBytes) +
        storageStats.sharedWorkspace.projects_bytes +
        storageStats.sharedWorkspace.files_bytes +
        storageStats.sharedWorkspace.agents_bytes,
    },
    {
      scope: 'boards_apps',
      count: boardsAgg.cnt,
      estimated_bytes: boardsAgg.bytes + boardsAgg.cnt * 256,
    },
    {
      scope: 'routines',
      count: routinesCnt,
      estimated_bytes: routinesCnt * 512,
    },
    {
      scope: 'plugins',
      count: pluginCnt,
      estimated_bytes: pluginBytes,
    },
  ];

  const total_estimated_bytes = scopes.reduce((acc, s) => acc + s.estimated_bytes, 0);
  return {
    total_estimated_bytes,
    note: 'Encrypted vault keys and API secrets are always excluded from backup bundles.',
    scopes,
  };
}

export function buildScopedSnapshot(
  db: DatabaseSync,
  scopes: readonly BackupScope[],
): ScopedSnapshotPayload {
  const scopeSet = new Set(scopes);
  const snapshot: {
    conversations?: ScopedSnapshotPayload['conversations'];
    memories?: ScopedSnapshotPayload['memories'];
    settings?: ScopedSnapshotPayload['settings'];
    library_files?: ScopedSnapshotPayload['library_files'];
    boards_apps?: ScopedSnapshotPayload['boards_apps'];
    routines?: ScopedSnapshotPayload['routines'];
    plugins?: ScopedSnapshotPayload['plugins'];
  } = {};

  if (scopeSet.has('conversations')) {
    snapshot.conversations = {
      threads: db.prepare('SELECT * FROM threads').all() as Array<Record<string, unknown>>,
      messages: db.prepare('SELECT * FROM messages').all() as Array<Record<string, unknown>>,
      thread_summaries: [],
      thread_episodes: db
        .prepare('SELECT * FROM thread_episodes ORDER BY thread_id ASC, seq ASC')
        .all() as Array<Record<string, unknown>>,
      thread_pinned_facts: db
        .prepare(
          'SELECT * FROM thread_pinned_facts ORDER BY thread_id ASC, entity_kind ASC, entity_id ASC',
        )
        .all() as Array<Record<string, unknown>>,
    };
  }

  if (scopeSet.has('memories')) {
    snapshot.memories = {
      goals: db.prepare('SELECT * FROM goals').all() as Array<Record<string, unknown>>,
      claims: db.prepare('SELECT * FROM claims').all() as Array<Record<string, unknown>>,
      identity_docs: db.prepare('SELECT * FROM identity_docs').all() as Array<
        Record<string, unknown>
      >,
      app_kv: db
        .prepare("SELECT * FROM app_kv WHERE owner_kind = 'goal' ORDER BY owner_id ASC, key ASC")
        .all() as Array<Record<string, unknown>>,
      goal_workspaces: db
        .prepare('SELECT * FROM goal_workspaces ORDER BY goal_id ASC')
        .all() as Array<Record<string, unknown>>,
      goal_workspace_revisions: db
        .prepare('SELECT * FROM goal_workspace_revisions ORDER BY goal_id ASC, rev ASC')
        .all() as Array<Record<string, unknown>>,
      goal_files: db
        .prepare('SELECT * FROM goal_files ORDER BY goal_id ASC, rev ASC, path ASC')
        .all() as Array<Record<string, unknown>>,
      goal_workspace_readme: db
        .prepare('SELECT * FROM goal_workspace_readme ORDER BY goal_id ASC')
        .all() as Array<Record<string, unknown>>,
    };
  }

  if (scopeSet.has('settings')) {
    const themeMeta = db.prepare("SELECT value FROM system_meta WHERE key = 'theme_id'").get() as
      { value: string } | undefined;
    const prefsRow = db.prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'").get() as
      { value: string } | undefined;
    const policyRow = db
      .prepare("SELECT value FROM system_meta WHERE key = 'approval_policy_v1'")
      .get() as { value: string } | undefined;
    const voiceConfigRow = db
      .prepare("SELECT value FROM system_meta WHERE key = 'voice_config_v1'")
      .get() as { value: string } | undefined;
    const modelRow = db
      .prepare('SELECT value FROM system_meta WHERE key = ?')
      .get(PROVIDERS_V2_META_KEY) as { value: string } | undefined;
    let modelConfig: ProvidersConfigV2 | null = null;
    if (modelRow) {
      try {
        const parsedModel = ProvidersConfigV2Schema.safeParse(safeJsonParse(modelRow.value));
        modelConfig = parsedModel.success ? parsedModel.data : null;
      } catch {
        modelConfig = null;
      }
    }
    snapshot.settings = {
      theme_id: themeMeta?.value ?? 'cotton-paper',
      ui_prefs: prefsRow ? safeJsonParse<Record<string, unknown>>(prefsRow.value) : null,
      character: loadCharacterState(db) as unknown as Record<string, unknown>,
      approval_policy: policyRow ? safeJsonParse<Record<string, unknown>>(policyRow.value) : null,
      voice_config: voiceConfigRow
        ? sanitizeVoiceConfigForBackup(safeJsonParse(voiceConfigRow.value))
        : null,
      model_config: modelConfig,
      autonomy_grants: db
        .prepare('SELECT * FROM autonomy_grants ORDER BY created_at ASC, id ASC')
        .all() as Array<Record<string, unknown>>,
      // Non-sensitive sender metadata; authorization codes stay in the encrypted vault
      // behind opaque cred:// handles and are never included in backups.
      email_accounts: db
        .prepare('SELECT * FROM email_accounts ORDER BY created_at ASC, id ASC')
        .all() as Array<Record<string, unknown>>,
    };
  }

  if (scopeSet.has('library_files')) {
    snapshot.library_files = {
      library_items: db
        .prepare('SELECT * FROM library_items WHERE deleted_at IS NULL')
        .all() as Array<Record<string, unknown>>,
      library_item_revisions: db
        .prepare(
          `SELECT r.* FROM library_item_revisions r
           JOIN library_items i ON i.id = r.item_id
           WHERE i.deleted_at IS NULL AND i.presentation_surface <> 'app_bundle'
           ORDER BY r.item_id ASC, r.rev ASC`,
        )
        .all() as Array<Record<string, unknown>>,
    };
  }

  if (scopeSet.has('boards_apps')) {
    snapshot.boards_apps = {
      boards: db.prepare('SELECT * FROM boards WHERE deleted_at IS NULL').all() as Array<
        Record<string, unknown>
      >,
      app_kv: db
        .prepare(
          `SELECT kv.* FROM app_kv kv
           JOIN boards b ON b.id = kv.owner_id
           WHERE kv.owner_kind = 'board' AND b.deleted_at IS NULL
           ORDER BY kv.owner_id ASC, kv.key ASC`,
        )
        .all() as Array<Record<string, unknown>>,
    };
  }

  if (scopeSet.has('routines')) {
    snapshot.routines = {
      routines: db.prepare('SELECT * FROM routines').all() as Array<Record<string, unknown>>,
    };
  }

  if (scopeSet.has('plugins')) {
    let pluginRows: Array<Record<string, unknown>> = [];
    let componentRows: Array<Record<string, unknown>> = [];
    try {
      pluginRows = db
        .prepare("SELECT * FROM plugins WHERE source_type <> 'builtin' ORDER BY name ASC")
        .all() as Array<Record<string, unknown>>;
      componentRows = db
        .prepare(
          `SELECT c.* FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
           WHERE p.source_type <> 'builtin' ORDER BY c.plugin_name ASC, c.component_type ASC, c.component_key ASC`,
        )
        .all() as Array<Record<string, unknown>>;
    } catch {
      pluginRows = [];
      componentRows = [];
    }
    snapshot.plugins = { plugins: pluginRows, components: componentRows };
  }

  return snapshot;
}

export function exportBackupZip(
  db: DatabaseSync,
  dataDir: string,
  requestedScopes: readonly BackupScope[],
): {
  readonly filename: string;
  readonly buffer: Buffer;
  readonly manifest: Record<string, unknown>;
} {
  const scopes = parseBackupScopeList(requestedScopes);
  const scopeSet = new Set(scopes);
  const snapshot = buildScopedSnapshot(db, scopes);
  // Legacy migration 0040 copies oversized boards.config_json.state values inline because SQL
  // migrations cannot write CAS files. Normalize those rows at export time into canonical spill
  // pointers plus synthetic blobs so the backup format keeps its >128 KiB spill invariant and
  // remains restorable without mutating the source database.
  const syntheticWorkspaceBlobs = new Map<string, Buffer>();
  const normalizeInlineAppKvRows = (rows: Array<Record<string, unknown>> | undefined): void => {
    for (const row of rows ?? []) {
      const valueJson = typeof row['value_json'] === 'string' ? row['value_json'] : '';
      if (!valueJson || parseAppKvSpillPointer(valueJson)) continue;
      const bytes = Buffer.byteLength(valueJson, 'utf8');
      if (bytes <= APP_KV_SPILL_THRESHOLD_BYTES) continue;
      if (!parseJsonPreservingOverflow(valueJson).ok) {
        throw new AiloraError('ERR_VALIDATION', 'Backup app_kv inline value is invalid JSON');
      }
      if (Number(row['bytes']) !== bytes) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Backup app_kv inline row byte count does not match its value_json',
        );
      }
      const ownerKind = String(row['owner_kind'] ?? '');
      const ownerId = String(row['owner_id'] ?? '');
      if ((ownerKind !== 'goal' && ownerKind !== 'board') || !ownerId) {
        throw new AiloraError('ERR_VALIDATION', 'Backup app_kv inline row has invalid owner');
      }
      const blob = Buffer.from(valueJson, 'utf8');
      const sha256 = createHash('sha256').update(blob).digest('hex');
      syntheticWorkspaceBlobs.set(workspaceBlobRelPath(ownerKind, ownerId, sha256), blob);
      row['value_json'] = makeAppKvSpillPointer(sha256, bytes);
      row['bytes'] = bytes;
    }
  };
  normalizeInlineAppKvRows(snapshot.memories?.app_kv);
  normalizeInlineAppKvRows(snapshot.boards_apps?.app_kv);
  const snapshotJson = JSON.stringify(snapshot, null, 2);
  const snapshotSha256 = createHash('sha256').update(snapshotJson, 'utf8').digest('hex');

  const entries: ZipInputEntry[] = [{ path: 'snapshot.json', data: snapshotJson }];

  let packagedFilesCount = 0;
  let packagedBundleFilesCount = 0;
  let packagedSharedWorkspaceFilesCount = 0;
  let packagedAvatarFilesCount = 0;
  const packagedZipPaths = new Set<string>();
  if (scopeSet.has('library_files') && snapshot.library_files) {
    const MAX_SINGLE_FILE = 50 * 1024 * 1024;
    for (const row of snapshot.library_files.library_items) {
      const storagePath = typeof row['storage_path'] === 'string' ? row['storage_path'] : '';
      if (!storagePath) continue;
      if (row['presentation_surface'] === 'app_bundle') {
        const manifestJson =
          typeof row['bundle_manifest_json'] === 'string' ? row['bundle_manifest_json'] : '{}';
        const loaded = loadStoredBundleManifest(storagePath, manifestJson);
        if (!loaded.ok || !loaded.manifest) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup cannot package invalid bundle "${String(row['id'] ?? '')}": ${loaded.errors.join('; ')}`,
          );
        }
        const verified = verifyStoredBundle(dataDir, storagePath, manifestJson, {
          checkSyntax: false,
        });
        if (!verified.ok) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup cannot package invalid bundle "${String(row['id'] ?? '')}": ${verified.errors.slice(0, 4).join('; ')}`,
          );
        }
        for (const file of verified.files) {
          // Package the exact bytes that verifyStoredBundle read through its no-follow
          // descriptor; never re-open the source path after verification.
          const blobRel = `${storagePath}/blobs/${file.sha256}`;
          const safe = resolveSafeDataPath(dataDir, blobRel);
          if (file.bytes.byteLength > MAX_SINGLE_FILE) continue;
          const normalized = normalizeZipPath(`files/${safe.relPosix.replace(/^\/+/, '')}`);
          if (packagedZipPaths.has(normalized)) continue;
          packagedZipPaths.add(normalized);
          entries.push({ path: normalized, data: file.bytes });
          packagedFilesCount += 1;
          packagedBundleFilesCount += 1;
        }
        continue;
      }
      try {
        const safe = resolveSafeDataPath(dataDir, storagePath);
        if (!existsSync(safe.absPath)) continue;
        const st = statSync(safe.absPath);
        if (!st.isFile() || st.size > MAX_SINGLE_FILE) continue;
        const normalized = normalizeZipPath(`files/${safe.relPosix.replace(/^\/+/, '')}`);
        if (packagedZipPaths.has(normalized)) continue;
        packagedZipPaths.add(normalized);
        entries.push({ path: normalized, data: readFileSync(safe.absPath) });
        packagedFilesCount += 1;
      } catch {
        // Ignore missing/unsafe entries cleanly
      }
    }
    for (const row of snapshot.library_files.library_item_revisions ?? []) {
      const itemId = String(row['item_id'] ?? '');
      const rev = Number(row['rev']);
      const contentHash = String(row['content_hash'] ?? '');
      const storagePath = String(row['storage_path'] ?? '');
      const bytes = Number(row['bytes']);
      if (!itemId || !Number.isInteger(rev) || rev < 1 || !/^[0-9a-f]{64}$/.test(contentHash)) {
        throw new AiloraError('ERR_VALIDATION', 'Backup Collection revision metadata is invalid');
      }
      if (storagePath !== libraryRevisionStoragePath(itemId, rev, contentHash)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision "${itemId}:${rev}" has a non-canonical snapshot path`,
        );
      }
      if (!Number.isInteger(bytes) || bytes < 0 || bytes > LIBRARY_REVISION_MAX_BYTES) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision "${itemId}:${rev}" has invalid size metadata`,
        );
      }
      let safe: ReturnType<typeof resolveSafeDataPath>;
      try {
        safe = resolveSafeDataPath(dataDir, storagePath);
      } catch (err) {
        if (
          err instanceof AiloraError &&
          err.details?.['reason_code'] === 'workspace_symlink_forbidden'
        ) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup Collection revision snapshot "${itemId}:${rev}" traverses a symbolic link`,
          );
        }
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup is missing Collection revision snapshot "${itemId}:${rev}"`,
        );
      }
      if (pathTraversesSymlink(dataDir, safe.absPath)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision snapshot "${itemId}:${rev}" traverses a symbolic link`,
        );
      }
      let revisionBytes: Buffer;
      try {
        const st = lstatSync(safe.absPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > LIBRARY_REVISION_MAX_BYTES) {
          throw new Error('not a bounded regular file');
        }
        revisionBytes = readFileSync(safe.absPath);
      } catch {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup is missing Collection revision snapshot "${itemId}:${rev}"`,
        );
      }
      const digest = createHash('sha256').update(revisionBytes).digest('hex');
      if (revisionBytes.byteLength !== bytes || digest !== contentHash) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision snapshot "${itemId}:${rev}" failed checksum/size validation`,
        );
      }
      const normalized = normalizeZipPath(`files/${storagePath}`);
      if (packagedZipPaths.has(normalized)) continue;
      packagedZipPaths.add(normalized);
      entries.push({ path: normalized, data: revisionBytes });
      packagedFilesCount += 1;
    }

    // ADR-0123: Export user persistent `<dataDir>/workspace/{projects,files,agents}` files while
    // explicitly excluding `.venv`, `venv`, `node_modules`, `__pycache__`, `.git`, `runs/`,
    // `.scratch/`, `tools/`, `goals/` (exported via CAS), `plugins/` (exported via plugins scope),
    // `plugin-data/`, `tasks/`, and symlinks.
    const workspaceRoot = resolve(dataDir, 'workspace');
    const MAX_SHARED_WORKSPACE_TOTAL = 250 * 1024 * 1024;
    let totalSharedWorkspaceBytes = 0;
    if (existsSync(workspaceRoot)) {
      let wsRootStat;
      try {
        wsRootStat = lstatSync(workspaceRoot);
      } catch {
        wsRootStat = null;
      }
      if (wsRootStat && !wsRootStat.isSymbolicLink() && wsRootStat.isDirectory()) {
        const walkPersistentDir = (dirAbs: string, relPrefix: string): void => {
          let dirEntries;
          try {
            dirEntries = readdirSync(dirAbs, { withFileTypes: true });
          } catch {
            return;
          }
          dirEntries.sort((a, b) => a.name.localeCompare(b.name));
          for (const ent of dirEntries) {
            if (BACKUP_EXCLUDED_DIR_SEGMENTS.has(ent.name.toLowerCase())) continue;
            const childAbs = join(dirAbs, ent.name);
            const relPosix = `${relPrefix}/${ent.name}`;
            if (isBlockedBackupBinaryPath(relPosix)) continue;
            let st;
            try {
              st = lstatSync(childAbs);
            } catch {
              continue;
            }
            if (st.isSymbolicLink()) continue;
            if (st.isDirectory()) {
              walkPersistentDir(childAbs, relPosix);
              continue;
            }
            if (!st.isFile() || st.size > MAX_SINGLE_FILE) continue;
            if (totalSharedWorkspaceBytes + st.size > MAX_SHARED_WORKSPACE_TOTAL) continue;
            try {
              const zipPath = normalizeZipPath(`files/${relPosix}`);
              if (packagedZipPaths.has(zipPath)) continue;
              packagedZipPaths.add(zipPath);
              entries.push({ path: zipPath, data: readFileSync(childAbs) });
              totalSharedWorkspaceBytes += st.size;
              packagedSharedWorkspaceFilesCount += 1;
              packagedFilesCount += 1;
            } catch {
              // Ignore unsafe filenames cleanly.
            }
          }
        };
        for (const subdir of BACKUP_SHARED_WORKSPACE_EXPORT_SUBDIRS) {
          const subAbs = join(workspaceRoot, subdir);
          if (!existsSync(subAbs)) continue;
          try {
            const subStat = lstatSync(subAbs);
            if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
          } catch {
            continue;
          }
          walkPersistentDir(subAbs, `workspace/${subdir}`);
        }
      }
    }
  }

  // ADR-0124 WS4: Export custom companion avatars (`<dataDir>/library/avatars/<packId>/<file>`)
  // whenever `settings` or `library_files` is included so custom avatars created via
  // `memory(action="set_avatar")` round-trip cleanly on both settings-only and full restores.
  if (scopeSet.has('settings') || scopeSet.has('library_files')) {
    const avatarsRoot = resolve(dataDir, 'library', 'avatars');
    const MAX_AVATAR_FILE = 25 * 1024 * 1024;
    const MAX_AVATAR_TOTAL = 100 * 1024 * 1024;
    let totalAvatarBytes = 0;
    if (existsSync(avatarsRoot) && !pathTraversesSymlink(dataDir, avatarsRoot)) {
      let rootStat;
      try {
        rootStat = lstatSync(avatarsRoot);
      } catch {
        rootStat = null;
      }
      if (rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory()) {
        let packDirs: Dirent[] = [];
        try {
          packDirs = readdirSync(avatarsRoot, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
          );
        } catch {
          packDirs = [];
        }
        for (const packEnt of packDirs) {
          if (!/^[a-z0-9_-]{1,36}$/i.test(packEnt.name)) continue;
          const packAbs = join(avatarsRoot, packEnt.name);
          let packStat;
          try {
            packStat = lstatSync(packAbs);
          } catch {
            continue;
          }
          if (packStat.isSymbolicLink() || !packStat.isDirectory()) continue;
          let assetEntries: Dirent[] = [];
          try {
            assetEntries = readdirSync(packAbs, { withFileTypes: true }).sort((a, b) =>
              a.name.localeCompare(b.name),
            );
          } catch {
            continue;
          }
          for (const assetEnt of assetEntries) {
            if (
              !/^[a-z0-9][a-z0-9_.-]{0,80}\.(?:png|jpg|jpeg|webp|mp4|webm|svg)$/i.test(
                assetEnt.name,
              )
            ) {
              continue;
            }
            if (assetEnt.name.includes('..')) continue;
            const assetAbs = join(packAbs, assetEnt.name);
            let assetStat;
            try {
              assetStat = lstatSync(assetAbs);
            } catch {
              continue;
            }
            if (assetStat.isSymbolicLink() || !assetStat.isFile()) continue;
            if (assetStat.size > MAX_AVATAR_FILE) continue;
            if (totalAvatarBytes + assetStat.size > MAX_AVATAR_TOTAL) continue;
            try {
              const zipPath = normalizeZipPath(
                `files/library/avatars/${packEnt.name}/${assetEnt.name}`,
              );
              if (packagedZipPaths.has(zipPath)) continue;
              packagedZipPaths.add(zipPath);
              entries.push({ path: zipPath, data: readFileSync(assetAbs) });
              totalAvatarBytes += assetStat.size;
              packagedAvatarFilesCount += 1;
              packagedFilesCount += 1;
            } catch {
              // Ignore unsafe filenames cleanly.
            }
          }
        }
      }
    }
  }

  let packagedWorkspaceBlobCount = 0;
  {
    const packagedCasPaths = new Set<string>();
    const addCasBlobBytes = (relPath: string, bytes: Buffer): void => {
      if (packagedCasPaths.has(relPath)) return;
      const sha = createHash('sha256').update(bytes).digest('hex');
      const expectedSha = relPath.split('/').at(-1) ?? '';
      if (sha !== expectedSha) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup workspace blob "${relPath}" failed SHA-256 verification`,
        );
      }
      packagedCasPaths.add(relPath);
      entries.push({
        path: normalizeZipPath(`files/${relPath}`),
        data: bytes,
      });
      packagedWorkspaceBlobCount += 1;
    };
    const addCasBlob = (relPath: string): void => {
      if (packagedCasPaths.has(relPath)) return;
      const safe = resolveSafeDataPath(dataDir, relPath);
      if (!existsSync(safe.absPath)) {
        throw new AiloraError('ERR_VALIDATION', `Backup is missing workspace blob "${relPath}"`);
      }
      addCasBlobBytes(relPath, readFileSync(safe.absPath));
    };
    const addAppKvBlobs = (rows: Array<Record<string, unknown>>): void => {
      for (const row of rows) {
        const valueJson = typeof row['value_json'] === 'string' ? row['value_json'] : '';
        const pointer = parseAppKvSpillPointer(valueJson);
        if (!pointer) continue;
        const ownerKind = String(row['owner_kind']);
        const ownerId = String(row['owner_id']);
        const relPath = `data/workspaces/${ownerKind}/${ownerId}/blobs/${pointer.sha256}`;
        const synthetic = syntheticWorkspaceBlobs.get(relPath);
        if (synthetic) addCasBlobBytes(relPath, synthetic);
        else addCasBlob(relPath);
      }
    };
    if (scopeSet.has('memories') && snapshot.memories) {
      for (const file of snapshot.memories.goal_files ?? []) {
        const goalId = String(file['goal_id'] ?? '');
        const sha = String(file['blob_sha256'] ?? '');
        addCasBlob(`data/goals/${goalId}/blobs/${sha}`);
      }
      addAppKvBlobs(snapshot.memories.app_kv ?? []);
    }
    if (scopeSet.has('boards_apps') && snapshot.boards_apps) {
      addAppKvBlobs(snapshot.boards_apps.app_kv ?? []);
    }
  }

  let packagedPluginFilesCount = 0;
  if (scopeSet.has('plugins') && snapshot.plugins) {
    const pluginsRoot = resolve(dataDir, 'workspace', 'plugins');
    const MAX_PLUGIN_FILE = 10 * 1024 * 1024;
    const MAX_PLUGIN_TOTAL = 100 * 1024 * 1024;
    let totalPluginBytes = 0;
    for (const pluginRow of snapshot.plugins.plugins) {
      const parsedName = PluginNameSchema.safeParse(pluginRow['name']);
      if (!parsedName.success) continue;
      const pluginName = parsedName.data;
      const root = resolve(pluginsRoot, pluginName);
      if (!root.startsWith(pluginsRoot + sep) || !existsSync(root)) continue;
      const walk = (dir: string, relDir: string): void => {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          const abs = join(dir, ent.name);
          const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
          const st = lstatSync(abs);
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) {
            walk(abs, rel);
            continue;
          }
          if (!st.isFile() || st.size > MAX_PLUGIN_FILE) continue;
          if (totalPluginBytes + st.size > MAX_PLUGIN_TOTAL) continue;
          try {
            const safeRel = normalizeZipPath(`plugins/${pluginName}/${rel}`);
            entries.push({ path: safeRel, data: readFileSync(abs) });
            totalPluginBytes += st.size;
            packagedPluginFilesCount += 1;
          } catch {
            // Ignore unsafe names cleanly
          }
        }
      };
      walk(root, '');
    }
  }

  // Optional file-backed SQLite consistent snapshot when DB resides on disk
  const diskDbPath = workspaceDatabasePaths(dataDir).dbPath;
  if (existsSync(diskDbPath)) {
    const tmpSnap = join(tmpdir(), `ailora-vac-${randomUUID().slice(0, 8)}.sqlite`);
    try {
      const escaped = tmpSnap.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}';`);
      if (existsSync(tmpSnap)) {
        // ADR-0071 / ADR-0120: the optional binary SQLite snapshot must never carry outbound
        // runner device token hashes/pairing codes or device-bound Web Push endpoints/VAPID metadata.
        const snapshotDb = new DatabaseSync(tmpSnap);
        try {
          snapshotDb.exec(
            `PRAGMA foreign_keys = OFF;
             PRAGMA secure_delete = ON;
             UPDATE runs SET runner_device_id = NULL WHERE runner_device_id IS NOT NULL;
             DELETE FROM runner_pairing_codes;
             DELETE FROM runner_devices;
             DELETE FROM push_subscriptions;
             DELETE FROM system_meta WHERE key = 'web_push_vapid_public_key';
             VACUUM;`,
          );
        } finally {
          snapshotDb.close();
        }
        entries.push({ path: 'snapshot/ailora-backup.sqlite', data: readFileSync(tmpSnap) });
      }
    } catch {
      // Skip SQLite binary copy silently for in-memory or locked test connections
    } finally {
      if (existsSync(tmpSnap)) {
        rmSync(tmpSnap, { force: true });
      }
    }
  }

  const exportedAt = new Date().toISOString();
  const manifest = {
    schema_version: '2.0',
    format: 'ailora-zip',
    exported_at: exportedAt,
    scopes,
    snapshot_sha256: snapshotSha256,
    counts: {
      threads: snapshot.conversations?.threads.length ?? 0,
      messages: snapshot.conversations?.messages.length ?? 0,
      thread_summaries: snapshot.conversations?.thread_summaries.length ?? 0,
      thread_episodes: snapshot.conversations?.thread_episodes?.length ?? 0,
      thread_pinned_facts: snapshot.conversations?.thread_pinned_facts?.length ?? 0,
      goals: snapshot.memories?.goals.length ?? 0,
      claims: snapshot.memories?.claims.length ?? 0,
      identity_docs: snapshot.memories?.identity_docs.length ?? 0,
      library_items: snapshot.library_files?.library_items.length ?? 0,
      library_binary_files: packagedFilesCount,
      library_bundle_files: packagedBundleFilesCount,
      shared_workspace_files: packagedSharedWorkspaceFilesCount,
      avatar_files: packagedAvatarFilesCount,
      boards: snapshot.boards_apps?.boards.length ?? 0,
      routines: snapshot.routines?.routines.length ?? 0,
      plugins: snapshot.plugins?.plugins.length ?? 0,
      plugin_components: snapshot.plugins?.components.length ?? 0,
      plugin_files: packagedPluginFilesCount,
      workspace_blobs: packagedWorkspaceBlobCount,
    },
    note: 'Vault encryption keys and raw API secrets reside solely in vault/vault.enc and are excluded cleanly.',
  };

  entries.unshift({ path: 'manifest.json', data: JSON.stringify(manifest, null, 2) });
  const buffer = createZipArchive(entries);
  const stamp = exportedAt.replace(/[-:]/g, '').slice(0, 15).replace('T', '-');
  return {
    filename: `ailora-backup-${stamp}.zip`,
    buffer,
    manifest,
  };
}

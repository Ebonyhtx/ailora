import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scrypt,
  type ScryptOptions,
} from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { isThemeId } from '@ailora/design-tokens';
import {
  AiloraError,
  AutonomyGrantSchema,
  DirectMcpServerCreateSchema,
  EmailAccountCreateSchema,
  normalizeBoundOwnerEmails,
  resolveEmailProviderEndpoint,
  type AutonomyGrant,
  type AutonomyGrantSpec,
  type EmailProvider,
  AppIconSpecSchema,
  PluginNameSchema,
  VoiceConfigSchema,
  type VoiceConfig,
  safeJsonParse,
} from '@ailora/protocol';
import { z } from 'zod';
import {
  APP_KV_SPILL_THRESHOLD_BYTES,
  GOAL_WORKSPACE_README_MAX_BYTES,
  LIBRARY_REVISION_MAX_BYTES,
  LibraryRevisionSummarySchema,
  appendAuditLog,
  appendEventLog,
  assertGoalWorkspaceReadmeRecord,
  clearRunnerDevicesAndPairingCodes,
  makeAppKvSpillPointer,
  onImmediateTxCommit,
  parseAppKvSpillPointer,
  parseAppKvSpillPointerShape,
  pathTraversesSymlink,
  libraryRevisionStoragePath,
  parseJsonPreservingOverflow,
  pruneLibraryRevisionFilesForItem,
  rebuildSearchIndex,
  refreshGoalWorkspaceReadme,
  stringifyJsonPreservingOverflow,
  PluginService,
  validateDirectMcpConfig,
  validateGoalWorkspacePath,
  validateOwnerId,
  withImmediateTx,
  workspaceBlobRelPath,
  writeCasBlob,
  writeSafeRevisionFile,
} from '../db/index.js';
import {
  computeMcpComponentDigest,
  deriveMcpEntryId,
  mcpDigestInputFromConfig,
  parsePluginFiles,
  sha256Hex,
} from '../config/plugin-format.js';
import {
  CATALOG_META_KEY,
  MODEL_PROFILES_META_KEY,
  PROVIDERS_V2_META_KEY,
  ProvidersConfigV2Schema,
  validateProvidersV2Payload,
  type ProvidersConfigV2,
} from '../llm/index.js';
import { RoutineConfigSchema } from '../orchestrator/index.js';
import { normalizeAutonomyGrantSpec } from '../approval/index.js';
import {
  buildLegacyEpisodeFromSummary,
  computeEpisodeHash,
  getWorkspaceStorageStats,
  loadCharacterState,
  workspaceDatabasePaths,
  type EpisodeSource,
} from '../steward/index.js';
import { resolveSafeDataPath, writeLibraryFile } from './library-fs.js';
import {
  loadStoredBundleManifest,
  validateBundleStaticFiles,
  validateBundleSurfaceCompatibility,
  verifyStoredBundle,
} from '../config/bundle-static.js';
import { createZipArchive, normalizeZipPath, readZipArchive, type ZipInputEntry } from './zip.js';

export const BACKUP_SCOPES = [
  'conversations',
  'memories',
  'settings',
  'library_files',
  'boards_apps',
  'routines',
  'plugins',
] as const;

export type BackupScope = (typeof BACKUP_SCOPES)[number];

export const BackupScopeSchema = z.enum(BACKUP_SCOPES);

function validateBackupOwnerId(label: string, raw: unknown): string {
  const ownerId = String(raw ?? '');
  try {
    return validateOwnerId(ownerId);
  } catch {
    throw new AiloraError('ERR_VALIDATION', `Backup ${label} id "${ownerId}" is invalid`);
  }
}

const RestoredUiPrefsSchema = z.object({
  font_scale: z.enum(['small', 'compact', 'comfortable', 'large', 'xlarge']).default('comfortable'),
  motion_intensity: z.enum(['full', 'soft', 'off']).default('full'),
  quiet_hours_enabled: z.boolean().default(true),
  quiet_hours_start: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .default('23:00'),
  quiet_hours_end: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .default('07:30'),
  proactive_reminders_enabled: z.boolean().default(true),
  max_proactive_per_day: z.number().int().min(0).max(999).default(3),
  heartbeat_enabled: z.boolean().default(true),
  heartbeat_checks_per_day: z.number().int().min(1).max(4).default(3),
  auto_approve_personality_edits: z.boolean().default(true),
  show_receipt_entry: z.boolean().default(false),
});

export interface BackupScopeEstimate {
  readonly scope: BackupScope;
  readonly count: number;
  readonly estimated_bytes: number;
}

export interface BackupPreviewReport {
  readonly total_estimated_bytes: number;
  readonly note: string;
  readonly scopes: readonly BackupScopeEstimate[];
}

export interface ScopedSnapshotPayload {
  readonly conversations?:
    | {
        readonly threads: Array<Record<string, unknown>>;
        readonly messages: Array<Record<string, unknown>>;
        /** Read-only legacy archive; new snapshots also carry thread_episodes. */
        readonly thread_summaries: Array<Record<string, unknown>>;
        readonly thread_episodes?: Array<Record<string, unknown>> | undefined;
        readonly thread_pinned_facts?: Array<Record<string, unknown>> | undefined;
      }
    | undefined;
  readonly memories?:
    | {
        readonly goals: Array<Record<string, unknown>>;
        readonly claims: Array<Record<string, unknown>>;
        readonly identity_docs: Array<Record<string, unknown>>;
        readonly app_kv?: Array<Record<string, unknown>> | undefined;
        readonly goal_workspaces?: Array<Record<string, unknown>> | undefined;
        readonly goal_workspace_revisions?: Array<Record<string, unknown>> | undefined;
        readonly goal_files?: Array<Record<string, unknown>> | undefined;
        readonly goal_workspace_readme?: Array<Record<string, unknown>> | undefined;
      }
    | undefined;
  readonly settings?:
    | {
        readonly theme_id: string;
        readonly ui_prefs: Record<string, unknown> | null;
        readonly character: Record<string, unknown>;
        readonly approval_policy: Record<string, unknown> | null;
        readonly voice_config?: Record<string, unknown> | null | undefined;
        readonly model_config?: ProvidersConfigV2 | null | undefined;
        readonly autonomy_grants?: Array<Record<string, unknown>> | undefined;
        readonly email_accounts?: Array<Record<string, unknown>> | undefined;
      }
    | undefined;
  readonly library_files?:
    | {
        readonly library_items: Array<Record<string, unknown>>;
        readonly library_item_revisions?: Array<Record<string, unknown>> | undefined;
      }
    | undefined;
  readonly boards_apps?:
    | {
        readonly boards: Array<Record<string, unknown>>;
        readonly app_kv?: Array<Record<string, unknown>> | undefined;
      }
    | undefined;
  readonly routines?:
    | {
        readonly routines: Array<Record<string, unknown>>;
      }
    | undefined;
  readonly plugins?:
    | {
        readonly plugins: Array<Record<string, unknown>>;
        readonly components: Array<Record<string, unknown>>;
      }
    | undefined;
}

export function sanitizeVoiceConfigForBackup(raw: unknown): VoiceConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clone: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (
    clone['cloud_volcengine'] &&
    typeof clone['cloud_volcengine'] === 'object' &&
    !Array.isArray(clone['cloud_volcengine'])
  ) {
    const volc = { ...(clone['cloud_volcengine'] as Record<string, unknown>) };
    delete volc['access_token_cred'];
    if (Object.keys(volc).length > 0) clone['cloud_volcengine'] = volc;
    else delete clone['cloud_volcengine'];
  }
  if (
    clone['cloud_dashscope'] &&
    typeof clone['cloud_dashscope'] === 'object' &&
    !Array.isArray(clone['cloud_dashscope'])
  ) {
    const dash = { ...(clone['cloud_dashscope'] as Record<string, unknown>) };
    delete dash['api_key_cred'];
    if (Object.keys(dash).length > 0) clone['cloud_dashscope'] = dash;
    else delete clone['cloud_dashscope'];
  }
  const parsed = VoiceConfigSchema.safeParse(clone);
  return parsed.success ? parsed.data : null;
}

export function parseBackupScopeList(raw?: readonly string[] | string | null): BackupScope[] {
  if (!raw) return [...BACKUP_SCOPES];
  const arr =
    typeof raw === 'string'
      ? raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : raw;
  if (arr.length === 0) return [...BACKUP_SCOPES];
  const deduped = new Set<BackupScope>();
  for (const item of arr) {
    const parsed = BackupScopeSchema.safeParse(item);
    if (parsed.success) deduped.add(parsed.data);
  }
  return deduped.size > 0 ? [...deduped] : [...BACKUP_SCOPES];
}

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
      estimated_bytes: Math.max(libAgg.bytes, storageStats.libraryBytes),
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
  if (scopeSet.has('library_files') && snapshot.library_files) {
    const MAX_SINGLE_FILE = 50 * 1024 * 1024;
    const packagedZipPaths = new Set<string>();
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

export const EncryptedBackupEnvelopeSchema = z
  .object({
    format: z.literal('ailora-enc-v1'),
    schema_version: z.literal('2.0'),
    created_at: z.string().datetime({ offset: true }),
    kdf: z
      .object({
        name: z.literal('scrypt'),
        N: z.number().int(),
        r: z.number().int(),
        p: z.number().int(),
        key_len: z.number().int(),
      })
      .strict(),
    salt_b64: z.string().min(8),
    iv_b64: z.string().min(8),
    auth_tag_b64: z.string().min(8),
    ciphertext_b64: z.string().min(16),
  })
  .strict();
export type EncryptedBackupEnvelope = z.infer<typeof EncryptedBackupEnvelopeSchema>;

const BACKUP_KDF_PARAMS = { name: 'scrypt' as const, N: 16_384, r: 8, p: 1, key_len: 32 };
const BACKUP_AAD = Buffer.from('ailora-enc-v1', 'utf8');
const scryptAsync = promisify<
  string | NodeJS.ArrayBufferView,
  string | NodeJS.ArrayBufferView,
  number,
  ScryptOptions,
  Buffer
>(
  scrypt as (
    password: string | NodeJS.ArrayBufferView,
    salt: string | NodeJS.ArrayBufferView,
    keylen: number,
    options: ScryptOptions,
    callback: (err: Error | null, derivedKey: Buffer) => void,
  ) => void,
);

/**
 * Wraps the selective backup ZIP in an authenticated AES-256-GCM envelope with a random
 * scrypt-derived key computed off the main event loop on libuv's threadpool. Passphrases are
 * never persisted or logged.
 */
export async function encryptBackupBuffer(
  zipBuffer: Buffer,
  passphrase: string,
  nowIso = new Date().toISOString(),
): Promise<EncryptedBackupEnvelope> {
  if (passphrase.length < 8) {
    throw new AiloraError('ERR_VALIDATION', 'Backup passphrase must be at least 8 characters');
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await scryptAsync(passphrase, salt, BACKUP_KDF_PARAMS.key_len, {
    N: BACKUP_KDF_PARAMS.N,
    r: BACKUP_KDF_PARAMS.r,
    p: BACKUP_KDF_PARAMS.p,
    maxmem: 64 * 1024 * 1024,
  });
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(BACKUP_AAD);
    const ciphertext = Buffer.concat([cipher.update(zipBuffer), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return EncryptedBackupEnvelopeSchema.parse({
      format: 'ailora-enc-v1',
      schema_version: '2.0',
      created_at: nowIso,
      kdf: BACKUP_KDF_PARAMS,
      salt_b64: salt.toString('base64'),
      iv_b64: iv.toString('base64'),
      auth_tag_b64: authTag.toString('base64'),
      ciphertext_b64: ciphertext.toString('base64'),
    });
  } finally {
    key.fill(0);
  }
}

export async function decryptBackupEnvelope(
  rawEnvelope: unknown,
  passphrase: string,
): Promise<Buffer> {
  const parsed = EncryptedBackupEnvelopeSchema.safeParse(rawEnvelope);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid encrypted backup envelope');
  }
  const envelope = parsed.data;
  if (passphrase.length < 8) {
    throw new AiloraError('ERR_VALIDATION', 'Backup passphrase is required');
  }
  const key = await scryptAsync(
    passphrase,
    Buffer.from(envelope.salt_b64, 'base64'),
    envelope.kdf.key_len,
    {
      N: envelope.kdf.N,
      r: envelope.kdf.r,
      p: envelope.kdf.p,
      maxmem: 64 * 1024 * 1024,
    },
  );
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv_b64, 'base64'));
    decipher.setAAD(BACKUP_AAD);
    decipher.setAuthTag(Buffer.from(envelope.auth_tag_b64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext_b64, 'base64')),
      decipher.final(),
    ]);
  } catch {
    throw new AiloraError(
      'ERR_VAULT_DECRYPT_FAILED',
      'Unable to decrypt backup (invalid passphrase or tampered envelope)',
    );
  } finally {
    key.fill(0);
  }
}

interface ParsedRestoreBundle {
  readonly scopes: BackupScope[];
  readonly snapshot: ScopedSnapshotPayload;
  readonly binaryFiles: ReadonlyMap<string, Buffer>;
  readonly pluginFiles: ReadonlyMap<string, ReadonlyMap<string, Buffer>>;
}

function parseZipRestoreInput(
  zipBuffer: Buffer,
  filterScopes?: readonly BackupScope[],
): ParsedRestoreBundle {
  const zipEntries = readZipArchive(zipBuffer);
  const byPath = new Map(zipEntries.map((e) => [e.path, e.data]));

  const snapEntry = byPath.get('snapshot.json');
  if (!snapEntry) {
    throw new AiloraError('ERR_VALIDATION', 'Backup ZIP missing snapshot.json');
  }
  const snapText = snapEntry.toString('utf8');

  const manifestEntry = byPath.get('manifest.json');
  if (manifestEntry) {
    const manifest = safeJsonParse<{ snapshot_sha256?: string; scopes?: string[] }>(
      manifestEntry.toString('utf8'),
    );
    if (manifest.snapshot_sha256) {
      const actual = createHash('sha256').update(snapText, 'utf8').digest('hex');
      if (actual !== manifest.snapshot_sha256) {
        throw new AiloraError('ERR_VALIDATION', 'Backup snapshot.json SHA-256 checksum mismatch');
      }
    }
  }

  const parsedSnap = safeJsonParse<ScopedSnapshotPayload>(snapText);
  const availableScopes = BACKUP_SCOPES.filter((s) => parsedSnap[s] !== undefined) as BackupScope[];
  const activeScopes =
    filterScopes && filterScopes.length > 0
      ? availableScopes.filter((s) => filterScopes.includes(s))
      : availableScopes;

  const binaryFiles = new Map<string, Buffer>();
  const pluginFiles = new Map<string, Map<string, Buffer>>();
  for (const entry of zipEntries) {
    if (entry.path.startsWith('files/') && entry.path.length > 6) {
      binaryFiles.set(entry.path.slice('files/'.length), entry.data);
    }
    if (entry.path.startsWith('plugins/')) {
      const rest = entry.path.slice('plugins/'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0 || slash === rest.length - 1) continue;
      const pluginName = rest.slice(0, slash);
      const rel = rest.slice(slash + 1);
      if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(pluginName) || pluginName.length > 64) continue;
      const map = pluginFiles.get(pluginName) ?? new Map<string, Buffer>();
      map.set(rel, entry.data);
      pluginFiles.set(pluginName, map);
    }
  }

  return {
    scopes: activeScopes,
    snapshot: parsedSnap,
    binaryFiles,
    pluginFiles,
  };
}

function parseLegacyJsonRestoreInput(
  rawData: Record<string, unknown>,
  filterScopes?: readonly BackupScope[],
): ParsedRestoreBundle {
  const arr = (k: string) =>
    Array.isArray(rawData[k]) ? (rawData[k] as Array<Record<string, unknown>>) : [];

  const binaryFiles = new Map<string, Buffer>();
  const libraryItems = arr('library_items');
  for (const item of libraryItems) {
    const rawPath = typeof item['storage_path'] === 'string' ? item['storage_path'].trim() : '';
    const contentB64 = typeof item['content_b64'] === 'string' ? item['content_b64'] : '';
    if (!rawPath || !contentB64) continue;
    // Reject traversal, backslashes, null bytes, and leading slashes in legacy JSON backup paths (ADR-0111).
    if (
      rawPath.includes('\0') ||
      rawPath.includes('\\') ||
      rawPath.startsWith('/') ||
      rawPath.split('/').some((seg) => seg === '..' || seg === '.')
    ) {
      continue;
    }
    binaryFiles.set(rawPath, Buffer.from(contentB64, 'base64'));
  }

  const snapshot: ScopedSnapshotPayload = {
    conversations: {
      threads: arr('threads'),
      messages: arr('messages'),
      thread_summaries: arr('thread_summaries'),
      thread_episodes: arr('thread_episodes'),
      thread_pinned_facts: arr('thread_pinned_facts'),
    },
    memories: {
      // Legacy backup JSON may still carry `sparks`; the retired table is ignored on restore.
      goals: arr('goals'),
      claims: arr('claims'),
      identity_docs: arr('identity_docs'),
    },
    settings: {
      theme_id: typeof rawData['theme_id'] === 'string' ? rawData['theme_id'] : 'cotton-paper',
      ui_prefs:
        rawData['ui_prefs'] && typeof rawData['ui_prefs'] === 'object'
          ? (rawData['ui_prefs'] as Record<string, unknown>)
          : null,
      character:
        rawData['character'] && typeof rawData['character'] === 'object'
          ? (rawData['character'] as Record<string, unknown>)
          : {},
      approval_policy: null,
    },
    library_files: {
      library_items: libraryItems,
      library_item_revisions: arr('library_item_revisions'),
    },
    boards_apps: {
      boards: arr('boards'),
    },
    routines: {
      routines: arr('routines'),
    },
  };

  const scopes = filterScopes && filterScopes.length > 0 ? [...filterScopes] : [...BACKUP_SCOPES];
  return { scopes, snapshot, binaryFiles, pluginFiles: new Map() };
}

export interface RestoreBackupOptions {
  /** Shared schema + outbound validator (from the ModelGateway) for restored settings. */
  readonly validateModelConfig?: ((raw: unknown) => Promise<ProvidersConfigV2>) | undefined;
  /** Deletes one-time elicitation vault handles abandoned when a plugin is replaced. */
  readonly deleteSecret?: ((handle: string) => boolean | void) | undefined;
}

export async function planAndRestoreBackup(
  db: DatabaseSync,
  workspaceDataDir: string,
  input:
    | {
        readonly format: 'zip';
        readonly zipBuffer: Buffer;
        readonly scopes?: readonly BackupScope[] | undefined;
      }
    | {
        readonly format: 'legacy_json';
        readonly data: Record<string, unknown>;
        readonly scopes?: readonly BackupScope[] | undefined;
      },
  dryRun: boolean,
  options: RestoreBackupOptions = {},
): Promise<{
  readonly ok: boolean;
  readonly dry_run: boolean;
  readonly scopes: readonly BackupScope[];
  readonly counts: Record<string, number>;
  readonly restored_at?: string | undefined;
}> {
  const bundle =
    input.format === 'zip'
      ? parseZipRestoreInput(input.zipBuffer, input.scopes)
      : parseLegacyJsonRestoreInput(input.data, input.scopes);

  const scopeSet = new Set(bundle.scopes);
  let restoredModelConfig: ProvidersConfigV2 | null = null;
  if (scopeSet.has('settings')) {
    const rawModelConfig = (bundle.snapshot.settings as { model_config?: unknown } | undefined)
      ?.model_config;
    // Old backups without `model_config` (or explicit null) leave the current config untouched.
    if (rawModelConfig !== undefined && rawModelConfig !== null) {
      const validator =
        options.validateModelConfig ?? ((raw: unknown) => validateProvidersV2Payload(raw, []));
      try {
        restoredModelConfig = await validator(rawModelConfig);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'invalid model configuration';
        if (err instanceof AiloraError) {
          throw new AiloraError(err.code, `Backup contains invalid model_config: ${message}`, {
            ...(err.details !== undefined ? { details: err.details } : {}),
            cause: err,
          });
        }
        throw new AiloraError('ERR_VALIDATION', `Backup contains invalid model_config: ${message}`);
      }
    }
  }
  const threads = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.threads ?? [])
    : [];
  const messages = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.messages ?? [])
    : [];
  const summaries = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.thread_summaries ?? [])
    : [];
  const episodes = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.thread_episodes ?? [])
    : [];
  const pinnedFacts = scopeSet.has('conversations')
    ? (bundle.snapshot.conversations?.thread_pinned_facts ?? [])
    : [];
  const restoredAutonomyGrants: Array<{
    readonly grant: AutonomyGrant;
    readonly spec: AutonomyGrantSpec;
  }> = [];
  let runnerWorkspaceGrantsSkipped = 0;
  if (scopeSet.has('settings')) {
    const rawGrants = (bundle.snapshot.settings as { autonomy_grants?: unknown } | undefined)
      ?.autonomy_grants;
    if (Array.isArray(rawGrants)) {
      for (const rawGrant of rawGrants) {
        if (!rawGrant || typeof rawGrant !== 'object' || Array.isArray(rawGrant)) continue;
        const row = rawGrant as Record<string, unknown>;
        const readJsonField = (objectKey: string, textKey: string): unknown => {
          if (row[objectKey] !== undefined) return row[objectKey];
          if (typeof row[textKey] !== 'string') return null;
          try {
            return JSON.parse(row[textKey] as string) as unknown;
          } catch {
            return null;
          }
        };
        const parsed = AutonomyGrantSchema.safeParse({
          id: row['id'],
          kind: row['kind'],
          scope: readJsonField('scope', 'scope_json'),
          constraints: readJsonField('constraints', 'constraints_json'),
          source_kind: row['source_kind'],
          source_ref: row['source_ref'] ?? null,
          created_by_device_id: row['created_by_device_id'] ?? null,
          created_at: row['created_at'],
          expires_at: row['expires_at'] ?? null,
          max_actions: row['max_actions'] ?? null,
          used_count: row['used_count'] ?? 0,
          last_used_at: row['last_used_at'] ?? null,
          revoked_at: row['revoked_at'] ?? null,
          revoked_by_device_id: row['revoked_by_device_id'] ?? null,
        });
        if (!parsed.success) continue;
        try {
          const spec = normalizeAutonomyGrantSpec({
            kind: parsed.data.kind,
            scope: parsed.data.scope,
            constraints: parsed.data.constraints,
          } as AutonomyGrantSpec);
          // ADR-0071 / ADR-0093: runner_devices are excluded from backups and restored MCP
          // servers always return unapproved (needs_approval), so neither runner-workspace nor
          // mcp_tool grants may survive backup restore as active authorizations.
          if (spec.kind === 'project' && spec.scope.target_kind === 'runner_workspace') {
            runnerWorkspaceGrantsSkipped += 1;
            continue;
          }
          if (spec.kind === 'mcp_tool') {
            continue;
          }
          restoredAutonomyGrants.push({ grant: parsed.data, spec });
        } catch {
          // Invalid or tampered grants are ignored instead of aborting the whole restore.
        }
      }
    }
  }
  const restoredEmailAccounts: Array<{
    readonly row: {
      readonly id: string;
      readonly provider: EmailProvider;
      readonly address: string;
      readonly display_name: string;
      readonly smtp_host: string;
      readonly smtp_port: number;
      readonly secure: number;
      readonly username: string;
      readonly vault_handle: string;
      readonly inbound_enabled: number;
      readonly webhook_secret_handle: string | null;
      readonly bound_owner_emails_json: string;
      readonly owner_auto_route: number;
      readonly created_at: string;
      readonly updated_at: string;
    };
  }> = [];
  if (scopeSet.has('settings')) {
    const rawAccounts = (bundle.snapshot.settings as { email_accounts?: unknown } | undefined)
      ?.email_accounts;
    if (Array.isArray(rawAccounts)) {
      for (const rawAccount of rawAccounts) {
        if (!rawAccount || typeof rawAccount !== 'object' || Array.isArray(rawAccount)) continue;
        const row = rawAccount as Record<string, unknown>;
        const id = typeof row['id'] === 'string' ? row['id'].trim() : '';
        const vaultHandle =
          typeof row['vault_handle'] === 'string' ? row['vault_handle'].trim() : '';
        const createdAt = typeof row['created_at'] === 'string' ? row['created_at'] : '';
        const updatedAt = typeof row['updated_at'] === 'string' ? row['updated_at'] : createdAt;
        if (!/^eml_[A-Za-z0-9_-]{1,120}$/.test(id)) continue;
        if (!/^cred:\/\/email_(?!wh_)[A-Za-z0-9._-]{1,120}$/.test(vaultHandle)) continue;
        if (!createdAt || !updatedAt) continue;
        if (Number.isNaN(Date.parse(createdAt)) || Number.isNaN(Date.parse(updatedAt))) continue;
        const rawProvider = typeof row['provider'] === 'string' ? row['provider'].trim() : 'smtp';
        if (rawProvider !== 'smtp' && rawProvider !== 'resend' && rawProvider !== 'agentmail') {
          continue;
        }
        const provider: EmailProvider = rawProvider;
        const endpoint = resolveEmailProviderEndpoint(provider);
        const inboundEnabled =
          provider !== 'smtp' &&
          (row['inbound_enabled'] === true ||
            row['inbound_enabled'] === 1 ||
            row['inbound_enabled'] === '1');
        const ownerAutoRoute = !(
          row['owner_auto_route'] === false ||
          row['owner_auto_route'] === 0 ||
          row['owner_auto_route'] === '0'
        );
        const rawBound =
          typeof row['bound_owner_emails_json'] === 'string'
            ? safeJsonParse<unknown>(row['bound_owner_emails_json'])
            : row['bound_owner_emails'];
        const boundOwnerEmails = Array.isArray(rawBound)
          ? normalizeBoundOwnerEmails(
              rawBound.filter((item): item is string => typeof item === 'string'),
            )
          : [];
        const rawWebhookHandle =
          typeof row['webhook_secret_handle'] === 'string'
            ? row['webhook_secret_handle'].trim()
            : '';
        const webhookSecretHandle =
          provider !== 'smtp' && /^cred:\/\/email_wh_[A-Za-z0-9._-]{1,100}$/.test(rawWebhookHandle)
            ? rawWebhookHandle
            : null;
        const parsed = EmailAccountCreateSchema.safeParse({
          provider,
          address: row['address'],
          display_name: typeof row['display_name'] === 'string' ? row['display_name'] : '',
          smtp_host: endpoint ? endpoint.host : row['smtp_host'],
          smtp_port: endpoint ? endpoint.port : row['smtp_port'],
          secure: endpoint
            ? endpoint.secure
            : row['secure'] === true || row['secure'] === 1 || row['secure'] === '1',
          username: typeof row['username'] === 'string' ? row['username'] : '',
          auth_code: 'restored-from-backup',
          inbound_enabled: inboundEnabled,
          bound_owner_emails: boundOwnerEmails,
          owner_auto_route: ownerAutoRoute,
        });
        if (!parsed.success) continue;
        const host = endpoint
          ? endpoint.host
          : parsed.data.smtp_host!.trim().toLowerCase().replace(/\.$/, '');
        if (
          !host ||
          host.length > 253 ||
          host.includes('/') ||
          host.includes('@') ||
          host.includes('*') ||
          host.includes('?') ||
          /\s/.test(host) ||
          /^[a-z][a-z0-9+.-]*:\/\//.test(host)
        ) {
          continue;
        }
        const safeBoundOwnerEmails = normalizeBoundOwnerEmails(
          parsed.data.bound_owner_emails,
        ).filter((addr) => addr !== parsed.data.address);
        restoredEmailAccounts.push({
          row: {
            id,
            provider,
            address: parsed.data.address,
            display_name: parsed.data.display_name,
            smtp_host: host,
            smtp_port: endpoint ? endpoint.port : parsed.data.smtp_port!,
            secure: (endpoint ? endpoint.secure : parsed.data.secure) ? 1 : 0,
            username: endpoint ? parsed.data.address : parsed.data.username || parsed.data.address,
            vault_handle: vaultHandle,
            inbound_enabled: inboundEnabled ? 1 : 0,
            webhook_secret_handle: webhookSecretHandle,
            bound_owner_emails_json: JSON.stringify(safeBoundOwnerEmails),
            owner_auto_route: ownerAutoRoute ? 1 : 0,
            created_at: createdAt,
            updated_at: updatedAt,
          },
        });
      }
    }
  }
  const goals = scopeSet.has('memories') ? (bundle.snapshot.memories?.goals ?? []) : [];
  const claims = scopeSet.has('memories') ? (bundle.snapshot.memories?.claims ?? []) : [];
  const identityDocs = scopeSet.has('memories')
    ? (bundle.snapshot.memories?.identity_docs ?? [])
    : [];
  const libraryItems = scopeSet.has('library_files')
    ? (bundle.snapshot.library_files?.library_items ?? [])
    : [];
  const restoredLibraryRevisions = scopeSet.has('library_files')
    ? (bundle.snapshot.library_files?.library_item_revisions ?? [])
    : [];
  const restoredBundles = new Map<
    string,
    { readonly storagePath: string; readonly manifestJson: string }
  >();
  const allowedBundleBlobPaths = new Set<string>();
  const allowedRevisionSnapshotPaths = new Set<string>();
  if (scopeSet.has('library_files')) {
    for (const item of libraryItems) {
      const itemId = String(item['id'] ?? '');
      const rawSurface = item['presentation_surface'];
      const surface =
        rawSurface === undefined || rawSurface === null ? 'micro_card' : String(rawSurface);
      if (surface !== 'micro_card' && surface !== 'app_bundle') {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup item "${itemId}" has invalid presentation_surface "${surface}"`,
        );
      }
      if (surface !== 'app_bundle') continue;
      const storagePath = typeof item['storage_path'] === 'string' ? item['storage_path'] : '';
      const manifestJson =
        typeof item['bundle_manifest_json'] === 'string' ? item['bundle_manifest_json'] : '';
      const loaded = loadStoredBundleManifest(storagePath, manifestJson);
      if (!loaded.ok || !loaded.manifest || !loaded.bundleId) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup bundle "${itemId}" has an invalid manifest: ${loaded.errors.join('; ')}`,
        );
      }
      const bundleFilesForValidation: Array<{ readonly path: string; readonly bytes: Uint8Array }> =
        [];
      for (const file of loaded.manifest.files) {
        const blobPath = `${storagePath}/blobs/${file.sha256}`;
        const blob = bundle.binaryFiles.get(blobPath);
        if (!blob) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup bundle "${itemId}" is missing blob for "${file.path}"`,
          );
        }
        const digest = createHash('sha256').update(blob).digest('hex');
        if (blob.byteLength !== file.bytes || digest !== file.sha256) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup bundle "${itemId}" failed checksum/size validation for "${file.path}"`,
          );
        }
        allowedBundleBlobPaths.add(blobPath);
        bundleFilesForValidation.push({ path: file.path, bytes: blob });
      }
      const bundleValidationErrors = [
        ...validateBundleStaticFiles(bundleFilesForValidation),
        ...validateBundleSurfaceCompatibility(bundleFilesForValidation),
      ];
      if (bundleValidationErrors.length > 0) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup bundle "${itemId}" failed static/surface validation: ${bundleValidationErrors
            .slice(0, 4)
            .join('; ')}`,
        );
      }
      restoredBundles.set(itemId, {
        storagePath,
        manifestJson: JSON.stringify(loaded.manifest),
      });
    }
    for (const storagePath of bundle.binaryFiles.keys()) {
      if (storagePath.startsWith('bundles/') && !allowedBundleBlobPaths.has(storagePath)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup contains an unreferenced bundle blob "${storagePath}"`,
        );
      }
    }
  }
  if (scopeSet.has('library_files')) {
    const restoredItemById = new Map<string, Record<string, unknown>>();
    for (const item of libraryItems) {
      restoredItemById.set(String(item['id'] ?? ''), item);
    }
    const revisionKeys = new Set<string>();
    for (const row of restoredLibraryRevisions) {
      const itemId = String(row['item_id'] ?? '');
      const item = restoredItemById.get(itemId);
      if (!item) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision references missing item "${itemId}"`,
        );
      }
      const surface = item['presentation_surface'];
      if (surface === 'app_bundle') {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision "${itemId}" belongs to an app bundle`,
        );
      }
      const rev = Number(row['rev']);
      if (!Number.isInteger(rev) || rev < 1) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision "${itemId}" has an invalid rev`,
        );
      }
      const key = `${itemId}:${rev}`;
      if (revisionKeys.has(key)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup contains duplicate Collection revision ${key}`,
        );
      }
      revisionKeys.add(key);
      const contentHash = String(row['content_hash'] ?? '');
      const storagePath = String(row['storage_path'] ?? '');
      const bytes = Number(row['bytes']);
      const chars = Number(row['chars']);
      const lines = Number(row['lines']);
      if (
        !/^[0-9a-f]{64}$/.test(contentHash) ||
        !Number.isInteger(bytes) ||
        bytes < 0 ||
        bytes > LIBRARY_REVISION_MAX_BYTES ||
        !Number.isInteger(chars) ||
        chars < 0 ||
        !Number.isInteger(lines) ||
        lines < 0 ||
        typeof row['title'] !== 'string' ||
        typeof row['created_at'] !== 'string'
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision "${key}" has invalid metadata`,
        );
      }
      if (storagePath !== libraryRevisionStoragePath(itemId, rev, contentHash)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision "${key}" has a non-canonical snapshot path`,
        );
      }
      let summaryValue: unknown;
      try {
        summaryValue = JSON.parse(String(row['change_summary_json'] ?? ''));
      } catch {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision "${key}" has an invalid change summary`,
        );
      }
      if (!LibraryRevisionSummarySchema.safeParse(summaryValue).success) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision "${key}" has an invalid change summary`,
        );
      }
      const blob = bundle.binaryFiles.get(storagePath);
      if (!blob) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup is missing Collection revision snapshot "${key}"`,
        );
      }
      const digest = createHash('sha256').update(blob).digest('hex');
      if (blob.byteLength !== bytes || digest !== contentHash) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Collection revision snapshot "${key}" failed checksum/size validation`,
        );
      }
      allowedRevisionSnapshotPaths.add(storagePath);
    }
    for (const storagePath of bundle.binaryFiles.keys()) {
      if (
        storagePath.startsWith('library-revisions/') &&
        !allowedRevisionSnapshotPaths.has(storagePath)
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup contains an unreferenced Collection revision snapshot "${storagePath}"`,
        );
      }
    }
  }
  const boards = scopeSet.has('boards_apps') ? (bundle.snapshot.boards_apps?.boards ?? []) : [];
  const routines = scopeSet.has('routines') ? (bundle.snapshot.routines?.routines ?? []) : [];
  const backupPlugins = scopeSet.has('plugins') ? (bundle.snapshot.plugins?.plugins ?? []) : [];
  const backupPluginComponents = scopeSet.has('plugins')
    ? (bundle.snapshot.plugins?.components ?? [])
    : [];
  const memoriesHasGoalCas =
    scopeSet.has('memories') && bundle.snapshot.memories?.goal_workspaces !== undefined;
  const memoriesHasAppKv =
    scopeSet.has('memories') && bundle.snapshot.memories?.app_kv !== undefined;
  const boardsHasAppKv =
    scopeSet.has('boards_apps') && bundle.snapshot.boards_apps?.app_kv !== undefined;
  const restoredGoalWorkspaces = memoriesHasGoalCas
    ? (bundle.snapshot.memories?.goal_workspaces ?? [])
    : [];
  const restoredGoalRevisions = memoriesHasGoalCas
    ? (bundle.snapshot.memories?.goal_workspace_revisions ?? [])
    : [];
  const restoredGoalFiles = memoriesHasGoalCas ? (bundle.snapshot.memories?.goal_files ?? []) : [];
  const restoredGoalReadmes = scopeSet.has('memories')
    ? (bundle.snapshot.memories?.goal_workspace_readme ?? [])
    : [];
  const restoredGoalAppKv = memoriesHasAppKv ? (bundle.snapshot.memories?.app_kv ?? []) : [];
  const restoredBoardAppKv = boardsHasAppKv ? (bundle.snapshot.boards_apps?.app_kv ?? []) : [];
  const allowedWorkspaceBlobPaths = new Set<string>();

  // Validate restored workspace bindings/threads before mutating anything.
  {
    const threadKinds = new Map<string, string>();
    const existingThreads = db.prepare('SELECT id, kind FROM threads').all() as Array<{
      id: string;
      kind: string;
    }>;
    for (const row of existingThreads) threadKinds.set(row.id, row.kind);
    if (scopeSet.has('conversations')) {
      for (const t of threads) {
        const id = String(t['id'] ?? '');
        if (id) threadKinds.set(id, String(t['kind'] ?? 'branch'));
      }
    }
    // Owner ids become disk path segments during CAS restore/delete; reject path-like ids before
    // any blob write or database mutation can use them.
    for (const g of goals) validateBackupOwnerId('Goal', g['id']);
    for (const b of boards) validateBackupOwnerId('App', b['id']);
    // Validate Goal parent references before mutation: reject non-string/malformed parents and
    // cycles so restored hierarchies stay finite for subtree lifecycle operations.
    const goalParentMap = new Map<string, string | null>();
    for (const g of goals) {
      const goalId = String(g['id']);
      const rawParent = g['parent_id'];
      if (rawParent !== null && rawParent !== undefined && typeof rawParent !== 'string') {
        throw new AiloraError('ERR_VALIDATION', `Backup Goal "${goalId}" has an invalid parent_id`);
      }
      const parentId =
        typeof rawParent === 'string' && rawParent.length > 0 && rawParent !== goalId
          ? rawParent
          : null;
      goalParentMap.set(goalId, parentId);
    }
    for (const goalId of goalParentMap.keys()) {
      const seen = new Set<string>();
      let cursor: string | null | undefined = goalId;
      while (cursor && goalParentMap.has(cursor)) {
        if (seen.has(cursor)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup Goal "${goalId}" parent hierarchy contains a cycle`,
          );
        }
        seen.add(cursor);
        cursor = goalParentMap.get(cursor) ?? null;
      }
    }
    const restoredGoalIds = new Set(goals.map((g) => String(g['id'] ?? '')));
    const restoredBoardIds = new Set(boards.map((b) => String(b['id'] ?? '')));
    const bindings: Array<{
      ownerKind: 'goal' | 'board';
      ownerId: string;
      threadId: string;
    }> = [];
    for (const g of goals) {
      const ws = g['workspace_thread_id'];
      if (typeof ws === 'string' && ws.length > 0) {
        bindings.push({ ownerKind: 'goal', ownerId: String(g['id']), threadId: ws });
      }
    }
    for (const b of boards) {
      const ws = b['workspace_thread_id'];
      if (typeof ws === 'string' && ws.length > 0) {
        bindings.push({ ownerKind: 'board', ownerId: String(b['id']), threadId: ws });
      }
    }
    const seenThreads = new Set<string>();
    const existingGoals = db
      .prepare('SELECT id, workspace_thread_id FROM goals WHERE workspace_thread_id IS NOT NULL')
      .all() as Array<{ id: string; workspace_thread_id: string }>;
    const existingBoards = db
      .prepare('SELECT id, workspace_thread_id FROM boards WHERE workspace_thread_id IS NOT NULL')
      .all() as Array<{ id: string; workspace_thread_id: string }>;
    for (const binding of bindings) {
      if (seenThreads.has(binding.threadId)) {
        throw new AiloraError(
          'ERR_CONFLICT',
          `Backup binds workspace thread "${binding.threadId}" to more than one owner`,
          { details: { conflict: 'shared_workspace_thread', thread_id: binding.threadId } },
        );
      }
      seenThreads.add(binding.threadId);
      if (threadKinds.get(binding.threadId) !== 'workspace') {
        throw new AiloraError(
          'ERR_CONFLICT',
          `Backup ${binding.ownerKind} "${binding.ownerId}" references a missing workspace thread`,
          {
            details: {
              conflict: 'missing_workspace_thread',
              owner_kind: binding.ownerKind,
              owner_id: binding.ownerId,
              workspace_thread_id: binding.threadId,
            },
          },
        );
      }
      for (const existing of existingGoals) {
        if (
          existing.workspace_thread_id === binding.threadId &&
          !restoredGoalIds.has(existing.id)
        ) {
          throw new AiloraError(
            'ERR_CONFLICT',
            'Backup workspace thread is currently bound to another Goal',
            { details: { conflict: 'workspace_thread_owned', thread_id: binding.threadId } },
          );
        }
      }
      for (const existing of existingBoards) {
        if (
          existing.workspace_thread_id === binding.threadId &&
          !restoredBoardIds.has(existing.id)
        ) {
          throw new AiloraError(
            'ERR_CONFLICT',
            'Backup workspace thread is currently bound to another App',
            { details: { conflict: 'workspace_thread_owned', thread_id: binding.threadId } },
          );
        }
      }
    }
  }

  // Validate Goal CAS metadata + referenced blobs and app_kv rows + spill blobs.
  {
    const goalExistsSomewhere = (goalId: string): boolean =>
      goals.some((g) => String(g['id'] ?? '') === goalId) ||
      Boolean(db.prepare('SELECT 1 FROM goals WHERE id = ?').get(goalId));
    const boardExistsSomewhere = (boardId: string): boolean =>
      boards.some((b) => String(b['id'] ?? '') === boardId) ||
      Boolean(db.prepare('SELECT 1 FROM boards WHERE id = ?').get(boardId));
    const revisionKeys = new Set<string>();
    const manifestFilesByRevision = new Map<
      string,
      Map<string, { readonly sha256: string; readonly bytes: number }>
    >();
    for (const rev of restoredGoalRevisions) {
      const goalId = validateBackupOwnerId('Goal revision', rev['goal_id']);
      const revNum = Number(rev['rev']);
      if (!goalId || !Number.isInteger(revNum) || revNum < 1) {
        throw new AiloraError('ERR_VALIDATION', 'Backup contains an invalid Goal revision');
      }
      if (!goalExistsSomewhere(goalId)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision references missing Goal "${goalId}"`,
        );
      }
      const key = `${goalId}:${revNum}`;
      if (revisionKeys.has(key)) {
        throw new AiloraError('ERR_VALIDATION', `Backup contains duplicate Goal revision ${key}`);
      }
      revisionKeys.add(key);
      const manifestJson = String(rev['manifest_json'] ?? '');
      let manifestValue: unknown;
      try {
        manifestValue = JSON.parse(manifestJson);
      } catch {
        throw new AiloraError('ERR_VALIDATION', `Backup Goal revision ${key} has invalid manifest`);
      }
      if (
        !manifestValue ||
        typeof manifestValue !== 'object' ||
        Array.isArray(manifestValue) ||
        (manifestValue as Record<string, unknown>)['version'] !== 1 ||
        !Array.isArray((manifestValue as Record<string, unknown>)['files'])
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision ${key} manifest must be version 1 with a files array`,
        );
      }
      const manifestFiles = new Map<string, { readonly sha256: string; readonly bytes: number }>();
      for (const rawEntry of (manifestValue as { files: unknown[] }).files) {
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup Goal revision ${key} manifest has an invalid file entry`,
          );
        }
        const entry = rawEntry as Record<string, unknown>;
        let path = '';
        try {
          path = validateGoalWorkspacePath(String(entry['path'] ?? ''));
        } catch {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup Goal revision ${key} manifest path is not canonical`,
          );
        }
        const sha256 = String(entry['sha256'] ?? '');
        const bytes = Number(entry['bytes']);
        if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(bytes) || bytes < 0) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup Goal revision ${key} manifest file "${path}" has invalid sha256/bytes`,
          );
        }
        if (manifestFiles.has(path)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup Goal revision ${key} manifest has duplicate file "${path}"`,
          );
        }
        manifestFiles.set(path, { sha256, bytes });
      }
      manifestFilesByRevision.set(key, manifestFiles);
    }
    for (const rev of restoredGoalRevisions) {
      const parentRaw = rev['parent_rev'];
      if (parentRaw !== null && parentRaw !== undefined) {
        const goalId = String(rev['goal_id']);
        const revNum = Number(rev['rev']);
        const parent = Number(parentRaw);
        if (
          !Number.isInteger(parent) ||
          parent < 1 ||
          parent >= revNum ||
          !revisionKeys.has(`${goalId}:${parent}`)
        ) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup Goal revision "${goalId}:${revNum}" has an invalid parent revision`,
          );
        }
      }
    }
    for (const ws of restoredGoalWorkspaces) {
      const goalId = validateBackupOwnerId('goal workspace', ws['goal_id']);
      const headRev = Number(ws['head_rev']);
      if (!goalId || !Number.isInteger(headRev) || headRev < 0) {
        throw new AiloraError('ERR_VALIDATION', 'Backup contains an invalid goal workspace');
      }
      if (!goalExistsSomewhere(goalId)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup goal workspace references missing Goal "${goalId}"`,
        );
      }
      if (headRev > 0 && !revisionKeys.has(`${goalId}:${headRev}`)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup goal workspace head_rev ${headRev} references a missing revision`,
        );
      }
    }
    const actualFilesByRevision = new Map<
      string,
      Map<string, { readonly sha256: string; readonly bytes: number }>
    >();
    for (const file of restoredGoalFiles) {
      const goalId = validateBackupOwnerId('Goal file', file['goal_id']);
      const revNum = Number(file['rev']);
      let path = '';
      try {
        path = validateGoalWorkspacePath(String(file['path'] ?? ''));
      } catch {
        throw new AiloraError('ERR_VALIDATION', 'Backup Goal file path is not canonical');
      }
      const fileRevisionKey = `${goalId}:${revNum}`;
      if (!revisionKeys.has(fileRevisionKey)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal file "${path}" references a missing revision`,
        );
      }
      const sha = String(file['blob_sha256'] ?? '');
      const bytes = Number(file['bytes']);
      if (!/^[0-9a-f]{64}$/.test(sha) || !Number.isInteger(bytes) || bytes < 0) {
        throw new AiloraError('ERR_VALIDATION', 'Backup Goal file has invalid blob metadata');
      }
      const actualForRev = actualFilesByRevision.get(fileRevisionKey) ?? new Map();
      if (actualForRev.has(path)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup contains duplicate Goal file "${path}" at ${fileRevisionKey}`,
        );
      }
      actualForRev.set(path, { sha256: sha, bytes });
      actualFilesByRevision.set(fileRevisionKey, actualForRev);
      const blobPath = `data/goals/${goalId}/blobs/${sha}`;
      const blob = bundle.binaryFiles.get(blobPath);
      if (!blob) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup is missing Goal workspace blob "${blobPath}"`,
        );
      }
      const digest = createHash('sha256').update(blob).digest('hex');
      if (blob.byteLength !== bytes || digest !== sha) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal workspace blob "${blobPath}" failed checksum/size validation`,
        );
      }
      allowedWorkspaceBlobPaths.add(blobPath);
    }
    for (const key of revisionKeys) {
      const manifestFiles = manifestFilesByRevision.get(key) ?? new Map();
      const actualFiles = actualFilesByRevision.get(key) ?? new Map();
      if (manifestFiles.size !== actualFiles.size) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal revision ${key} manifest does not match goal_files`,
        );
      }
      for (const [path, manifestEntry] of manifestFiles) {
        const actualEntry = actualFiles.get(path);
        if (
          !actualEntry ||
          actualEntry.sha256 !== manifestEntry.sha256 ||
          actualEntry.bytes !== manifestEntry.bytes
        ) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup Goal revision ${key} manifest file "${path}" does not match goal_files`,
          );
        }
      }
    }
    const validateAppKvRows = (
      rows: Array<Record<string, unknown>>,
      expectedKind: 'goal' | 'board',
    ): void => {
      for (const row of rows) {
        if (String(row['owner_kind'] ?? '') !== expectedKind) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup app_kv row for ${expectedKind} scope has invalid owner_kind`,
          );
        }
        const ownerId = validateBackupOwnerId(
          expectedKind === 'goal' ? 'Goal app_kv' : 'App app_kv',
          row['owner_id'],
        );
        if (
          expectedKind === 'goal' ? !goalExistsSomewhere(ownerId) : !boardExistsSomewhere(ownerId)
        ) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup app_kv row references missing ${expectedKind} "${ownerId}"`,
          );
        }
        const key = String(row['key'] ?? '');
        if (key.length < 1 || key.length > 128 || key.includes('\0')) {
          throw new AiloraError('ERR_VALIDATION', 'Backup app_kv key is invalid');
        }
        const dataClass = String(row['data_class'] ?? 'user_data');
        if (
          dataClass !== 'user_data' &&
          dataClass !== 'telemetry_snapshot' &&
          dataClass !== 'cache'
        ) {
          throw new AiloraError('ERR_VALIDATION', 'Backup app_kv data_class is invalid');
        }
        const bytes = Number(row['bytes']);
        const version = Number(row['version']);
        if (!Number.isInteger(bytes) || bytes < 0 || !Number.isInteger(version) || version < 1) {
          throw new AiloraError('ERR_VALIDATION', 'Backup app_kv metadata is invalid');
        }
        const valueJson = String(row['value_json'] ?? '');
        const pointer = parseAppKvSpillPointer(valueJson);
        if (pointer) {
          if (bytes !== pointer.bytes) {
            throw new AiloraError(
              'ERR_VALIDATION',
              'Backup app_kv spill row byte count does not match its pointer',
            );
          }
          if (valueJson !== makeAppKvSpillPointer(pointer.sha256, pointer.bytes)) {
            throw new AiloraError(
              'ERR_VALIDATION',
              'Backup app_kv spill pointer is not canonical JSON',
            );
          }
          const blobPath = `data/workspaces/${expectedKind}/${ownerId}/blobs/${pointer.sha256}`;
          const blob = bundle.binaryFiles.get(blobPath);
          if (!blob) {
            throw new AiloraError(
              'ERR_VALIDATION',
              `Backup is missing app_kv spill blob "${blobPath}"`,
            );
          }
          const digest = createHash('sha256').update(blob).digest('hex');
          if (blob.byteLength !== pointer.bytes || digest !== pointer.sha256) {
            throw new AiloraError(
              'ERR_VALIDATION',
              `Backup app_kv spill blob "${blobPath}" failed checksum/size validation`,
            );
          }
          if (!parseJsonPreservingOverflow(blob.toString('utf8')).ok) {
            throw new AiloraError(
              'ERR_VALIDATION',
              `Backup app_kv spill blob "${blobPath}" is not valid JSON`,
            );
          }
          allowedWorkspaceBlobPaths.add(blobPath);
        } else {
          const pointerShape = parseAppKvSpillPointerShape(valueJson);
          if (pointerShape && pointerShape.bytes > APP_KV_SPILL_THRESHOLD_BYTES) {
            throw new AiloraError(
              'ERR_VALIDATION',
              'Backup app_kv spill pointer is not canonical JSON',
            );
          }
          if (!parseJsonPreservingOverflow(valueJson).ok) {
            throw new AiloraError('ERR_VALIDATION', 'Backup app_kv value_json is invalid JSON');
          }
          const actualBytes = Buffer.byteLength(valueJson, 'utf8');
          if (bytes !== actualBytes) {
            throw new AiloraError(
              'ERR_VALIDATION',
              'Backup app_kv row byte count does not match its value_json',
            );
          }
          if (actualBytes > APP_KV_SPILL_THRESHOLD_BYTES) {
            throw new AiloraError(
              'ERR_VALIDATION',
              'Backup app_kv value above the spill threshold is not a spill pointer',
            );
          }
        }
      }
    };
    validateAppKvRows(restoredGoalAppKv, 'goal');
    validateAppKvRows(restoredBoardAppKv, 'board');
    const restoredGoalIds = new Set(goals.map((goal) => String(goal['id'] ?? '')));
    const readmeGoalIds = new Set<string>();
    for (const row of restoredGoalReadmes) {
      const parsed = assertGoalWorkspaceReadmeRecord(row);
      if (readmeGoalIds.has(parsed.goal_id)) {
        throw new AiloraError('ERR_VALIDATION', 'Backup contains duplicate Goal README rows');
      }
      readmeGoalIds.add(parsed.goal_id);
      if (!restoredGoalIds.has(parsed.goal_id)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup Goal README references missing Goal "${parsed.goal_id}"`,
        );
      }
      if (!(parsed.path === 'AILORA_README.md') || parsed.bytes > GOAL_WORKSPACE_README_MAX_BYTES) {
        throw new AiloraError('ERR_VALIDATION', 'Backup Goal README metadata is invalid');
      }
    }
    for (const storagePath of bundle.binaryFiles.keys()) {
      if (storagePath.startsWith('data/goals/') && scopeSet.has('memories')) {
        if (!allowedWorkspaceBlobPaths.has(storagePath)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup contains an unreferenced Goal workspace blob "${storagePath}"`,
          );
        }
      }
      if (storagePath.startsWith('data/workspaces/goal/') && scopeSet.has('memories')) {
        if (!allowedWorkspaceBlobPaths.has(storagePath)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup contains an unreferenced Goal workspace blob "${storagePath}"`,
          );
        }
      }
      if (storagePath.startsWith('data/workspaces/board/') && scopeSet.has('boards_apps')) {
        if (!allowedWorkspaceBlobPaths.has(storagePath)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Backup contains an unreferenced App workspace blob "${storagePath}"`,
          );
        }
      }
    }
  }

  const nowIso = new Date().toISOString();
  // Pre-Phase-4 backups have no app_kv table in their boards_apps scope and keep App state
  // inside boards.config_json.state. Normalize that legacy state into user_data app_kv rows
  // when the target has no newer user_data for the same App; legacy spill blobs are generated
  // from the normalized JSON so large state values keep the same >128 KiB CAS contract.
  const preparedBoardConfigJson = new Map<string, string>();
  const legacyBoardStateRows: Array<Record<string, unknown>> = [];
  const legacyGeneratedBlobs = new Map<string, Buffer>();
  let legacyStateKeysSkipped = 0;
  for (const b of boards) {
    const boardId = String(b['id'] ?? '');
    const parsedCfg = parseJsonPreservingOverflow(String(b['config_json'] ?? '{}'));
    let cfgObj: Record<string, unknown> = {};
    if (
      parsedCfg.ok &&
      parsedCfg.value &&
      typeof parsedCfg.value === 'object' &&
      !Array.isArray(parsedCfg.value)
    ) {
      cfgObj = parsedCfg.value as Record<string, unknown>;
    }
    // Keep the frozen `state` archive intact (matching migration 0040's read-only rollback
    // archive); only strip pre-0029 dead fields that the live schema no longer understands.
    const rawLegacyState = cfgObj['state'];
    delete cfgObj['data_bindings'];
    delete cfgObj['allowed_actions'];
    if ('app_icon' in cfgObj) {
      const parsedIcon = AppIconSpecSchema.safeParse(cfgObj['app_icon']);
      if (parsedIcon.success) cfgObj['app_icon'] = parsedIcon.data;
      else delete cfgObj['app_icon'];
    }
    preparedBoardConfigJson.set(
      boardId,
      parsedCfg.ok ? stringifyJsonPreservingOverflow(cfgObj) : '{}',
    );
    if (
      boardsHasAppKv ||
      !rawLegacyState ||
      typeof rawLegacyState !== 'object' ||
      Array.isArray(rawLegacyState)
    ) {
      continue;
    }
    const existingUserData = db
      .prepare(
        "SELECT 1 FROM app_kv WHERE owner_kind = 'board' AND owner_id = ? AND data_class = 'user_data' LIMIT 1",
      )
      .get(boardId);
    if (existingUserData) continue;
    const existingKeyStmt = db.prepare(
      "SELECT 1 FROM app_kv WHERE owner_kind = 'board' AND owner_id = ? AND key = ? LIMIT 1",
    );
    for (const [key, value] of Object.entries(rawLegacyState as Record<string, unknown>)) {
      if (value === undefined) continue;
      if (key.length < 1 || key.length > 128 || key.includes('\0')) {
        // Mirror migration 0040: invalid legacy keys remain only in the frozen archive.
        legacyStateKeysSkipped += 1;
        continue;
      }
      if (existingKeyStmt.get(boardId, key)) {
        // Never overwrite any newer app_kv row (including telemetry_snapshot/cache rows).
        continue;
      }
      let valueJson: string;
      try {
        valueJson = stringifyJsonPreservingOverflow(value);
      } catch {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Backup legacy App "${boardId}" state value for "${key}" is invalid JSON`,
        );
      }
      const bytes = Buffer.byteLength(valueJson, 'utf8');
      let storedValueJson = valueJson;
      if (bytes > APP_KV_SPILL_THRESHOLD_BYTES) {
        const sha = createHash('sha256').update(valueJson, 'utf8').digest('hex');
        const blobRel = workspaceBlobRelPath('board', boardId, sha);
        legacyGeneratedBlobs.set(blobRel, Buffer.from(valueJson, 'utf8'));
        storedValueJson = makeAppKvSpillPointer(sha, bytes);
      }
      legacyBoardStateRows.push({
        owner_kind: 'board',
        owner_id: boardId,
        key,
        value_json: storedValueJson,
        data_class: 'user_data',
        bytes,
        version: 1,
        updated_at: String(b['updated_at'] ?? nowIso),
      });
    }
  }

  const counts: Record<string, number> = {
    threads: threads.length,
    messages: messages.length,
    thread_summaries: summaries.length,
    thread_episodes: episodes.length,
    thread_pinned_facts: pinnedFacts.length,
    goals: goals.length,
    claims: claims.length,
    identity_docs: identityDocs.length,
    library_items: libraryItems.length,
    library_item_revisions: restoredLibraryRevisions.length,
    library_binary_files: scopeSet.has('library_files') ? bundle.binaryFiles.size : 0,
    boards: boards.length,
    app_kv_goal: restoredGoalAppKv.length,
    app_kv_board: restoredBoardAppKv.length + legacyBoardStateRows.length,
    ...(legacyStateKeysSkipped > 0
      ? { legacy_board_state_keys_skipped: legacyStateKeysSkipped }
      : {}),
    ...(runnerWorkspaceGrantsSkipped > 0
      ? { autonomy_grants_runner_workspace_skipped: runnerWorkspaceGrantsSkipped }
      : {}),
    goal_workspaces: restoredGoalWorkspaces.length,
    goal_workspace_revisions: restoredGoalRevisions.length,
    goal_files: restoredGoalFiles.length,
    goal_workspace_readme: restoredGoalReadmes.length,
    routines: routines.length,
    autonomy_grants: restoredAutonomyGrants.length,
    email_accounts: restoredEmailAccounts.length,
    plugins: backupPlugins.length,
    plugin_files: scopeSet.has('plugins')
      ? [...bundle.pluginFiles.values()].reduce((acc, map) => acc + map.size, 0)
      : 0,
  };

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      scopes: bundle.scopes,
      counts,
    };
  }

  const restoredLibraryItemIds = scopeSet.has('library_files')
    ? libraryItems.map((item) => String(item['id'] ?? '')).filter(Boolean)
    : [];
  const newlyWrittenRevisionPaths: string[] = [];
  const newlyWrittenBlobPaths: string[] = [];
  try {
    if (scopeSet.has('library_files')) {
      for (const storagePath of allowedRevisionSnapshotPaths) {
        const data = bundle.binaryFiles.get(storagePath);
        if (!data) continue;
        const targetAbs = resolveSafeDataPath(workspaceDataDir, storagePath).absPath;
        const existedBefore = existsSync(targetAbs);
        const writtenAbs = writeSafeRevisionFile(workspaceDataDir, storagePath, data);
        if (!existedBefore) newlyWrittenRevisionPaths.push(writtenAbs);
      }
      const SAFE_BACKUP_BINARY_PREFIXES = [
        'library/',
        'uploads/',
        'media/',
        'bundles/',
        'boards/',
        'goals/',
        'workspace/',
        'tasks/',
      ];
      for (const [storagePath, data] of bundle.binaryFiles.entries()) {
        let canonicalRel: string;
        try {
          canonicalRel = resolveSafeDataPath(workspaceDataDir, storagePath).relPosix.replace(
            /^\/+/,
            '',
          );
        } catch {
          continue;
        }
        if (canonicalRel.startsWith('data/')) continue;
        if (canonicalRel.startsWith('library-revisions/')) continue;
        if (!SAFE_BACKUP_BINARY_PREFIXES.some((prefix) => canonicalRel.startsWith(prefix))) {
          continue;
        }
        const lowerRel = canonicalRel.toLowerCase();
        if (
          lowerRel === 'workspace/plugins' ||
          lowerRel.startsWith('workspace/plugins/') ||
          lowerRel === 'workspace/plugin-data' ||
          lowerRel.startsWith('workspace/plugin-data/')
        ) {
          continue;
        }
        if (canonicalRel.startsWith('bundles/') && !allowedBundleBlobPaths.has(canonicalRel)) {
          continue;
        }
        try {
          writeLibraryFile(workspaceDataDir, canonicalRel, data);
        } catch {
          // Ignore unsafe paths cleanly
        }
      }
    }
    for (const storagePath of allowedWorkspaceBlobPaths) {
      const data = bundle.binaryFiles.get(storagePath);
      if (!data) continue;
      const targetAbs = resolveSafeDataPath(workspaceDataDir, storagePath).absPath;
      const existedBefore = existsSync(targetAbs);
      const written = writeCasBlob(workspaceDataDir, storagePath, data);
      if (!existedBefore) newlyWrittenBlobPaths.push(written.absPath);
    }
    for (const [storagePath, data] of legacyGeneratedBlobs) {
      const targetAbs = resolveSafeDataPath(workspaceDataDir, storagePath).absPath;
      const existedBefore = existsSync(targetAbs);
      const written = writeCasBlob(workspaceDataDir, storagePath, data);
      if (!existedBefore) newlyWrittenBlobPaths.push(written.absPath);
    }
    withImmediateTx(db, () => {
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
          (item['source_run_id'] as string | null) ?? null,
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

      for (const b of boards) {
        const boardId = String(b['id']);
        const restoredConfigJson = preparedBoardConfigJson.get(boardId) ?? '{}';
        const hasWorkspaceKey = Object.prototype.hasOwnProperty.call(b, 'workspace_thread_id');
        let boardWorkspaceThreadId: string | null = null;
        if (hasWorkspaceKey) {
          boardWorkspaceThreadId =
            typeof b['workspace_thread_id'] === 'string' ? b['workspace_thread_id'] : null;
        } else {
          const existingBoard = db
            .prepare('SELECT workspace_thread_id FROM boards WHERE id = ?')
            .get(boardId) as { workspace_thread_id: string | null } | undefined;
          boardWorkspaceThreadId = existingBoard?.workspace_thread_id ?? null;
        }
        db.prepare(
          `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
           config_json, archived_to_home_at, created_at, updated_at, workspace_thread_id
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           pinned_to_rail = excluded.pinned_to_rail,
           config_json = excluded.config_json,
           workspace_thread_id = excluded.workspace_thread_id,
           updated_at = excluded.updated_at`,
        ).run(
          boardId,
          String(b['slug']),
          String(b['title']),
          String(b['icon'] ?? 'layout-grid'),
          'html_app',
          Number(b['pinned_to_rail'] ?? 1),
          Number(b['sort_order'] ?? 0),
          null,
          restoredConfigJson,
          (b['archived_to_home_at'] as string | null) ?? null,
          String(b['created_at'] ?? nowIso),
          String(b['updated_at'] ?? nowIso),
          boardWorkspaceThreadId,
        );
      }

      for (const g of goals) {
        const goalId = String(g['id']);
        const hasWorkspaceKey = Object.prototype.hasOwnProperty.call(g, 'workspace_thread_id');
        let goalWorkspaceThreadId: string | null = null;
        if (hasWorkspaceKey) {
          goalWorkspaceThreadId =
            typeof g['workspace_thread_id'] === 'string' ? g['workspace_thread_id'] : null;
        } else {
          const existingGoal = db
            .prepare('SELECT workspace_thread_id FROM goals WHERE id = ?')
            .get(goalId) as { workspace_thread_id: string | null } | undefined;
          goalWorkspaceThreadId = existingGoal?.workspace_thread_id ?? null;
        }
        db.prepare(
          `INSERT INTO goals (
           id, kind, parent_id, title, subtitle, notes_md, status, thread_id,
           created_at, updated_at, workspace_thread_id
         )
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           subtitle = excluded.subtitle,
           notes_md = excluded.notes_md,
           status = excluded.status,
           thread_id = excluded.thread_id,
           workspace_thread_id = excluded.workspace_thread_id,
           updated_at = excluded.updated_at`,
        ).run(
          goalId,
          String(g['kind'] ?? 'goal'),
          String(g['title']),
          (g['subtitle'] as string | null) ?? null,
          (g['notes_md'] as string | null) ?? null,
          String(g['status'] ?? 'active'),
          resolveRestoredThreadId(g['thread_id']),
          String(g['created_at'] ?? nowIso),
          String(g['updated_at'] ?? nowIso),
          goalWorkspaceThreadId,
        );
      }

      if (memoriesHasGoalCas) {
        const restoredGoalIds = goals.map((g) => String(g['id']));
        const casGoalIds = new Set<string>(restoredGoalIds);
        for (const row of [
          ...restoredGoalWorkspaces,
          ...restoredGoalRevisions,
          ...restoredGoalFiles,
        ]) {
          casGoalIds.add(String(row['goal_id']));
        }
        for (const goalId of casGoalIds) {
          db.prepare('DELETE FROM goal_workspaces WHERE goal_id = ?').run(goalId);
          db.prepare('DELETE FROM goal_workspace_revisions WHERE goal_id = ?').run(goalId);
        }
        const sortedRevisions = [...restoredGoalRevisions].sort((a, b) => {
          const ga = String(a['goal_id']);
          const gb = String(b['goal_id']);
          if (ga !== gb) return ga.localeCompare(gb);
          return Number(a['rev']) - Number(b['rev']);
        });
        for (const rev of sortedRevisions) {
          db.prepare(
            `INSERT INTO goal_workspace_revisions
             (goal_id, rev, parent_rev, manifest_json, message_md, created_by_run_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            String(rev['goal_id']),
            Number(rev['rev']),
            rev['parent_rev'] === null || rev['parent_rev'] === undefined
              ? null
              : Number(rev['parent_rev']),
            String(rev['manifest_json']),
            (rev['message_md'] as string | null) ?? null,
            (rev['created_by_run_id'] as string | null) ?? null,
            String(rev['created_at'] ?? nowIso),
          );
        }
        for (const file of restoredGoalFiles) {
          db.prepare(
            `INSERT INTO goal_files (goal_id, rev, path, blob_sha256, bytes, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(
            String(file['goal_id']),
            Number(file['rev']),
            String(file['path']),
            String(file['blob_sha256']),
            Number(file['bytes']),
            String(file['created_at'] ?? nowIso),
          );
        }
        for (const ws of restoredGoalWorkspaces) {
          db.prepare(
            `INSERT INTO goal_workspaces (goal_id, head_rev, updated_at) VALUES (?, ?, ?)`,
          ).run(String(ws['goal_id']), Number(ws['head_rev']), String(ws['updated_at'] ?? nowIso));
        }
      }

      if (memoriesHasAppKv || boardsHasAppKv || legacyBoardStateRows.length > 0) {
        if (memoriesHasAppKv) {
          for (const g of goals) {
            db.prepare("DELETE FROM app_kv WHERE owner_kind = 'goal' AND owner_id = ?").run(
              String(g['id']),
            );
          }
        }
        if (boardsHasAppKv) {
          for (const b of boards) {
            db.prepare("DELETE FROM app_kv WHERE owner_kind = 'board' AND owner_id = ?").run(
              String(b['id']),
            );
          }
        }
        const upsertAppKv = db.prepare(
          `INSERT INTO app_kv
           (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_kind, owner_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           data_class = excluded.data_class,
           bytes = excluded.bytes,
           version = excluded.version,
           updated_at = excluded.updated_at`,
        );
        for (const row of [...restoredGoalAppKv, ...restoredBoardAppKv]) {
          upsertAppKv.run(
            String(row['owner_kind']),
            String(row['owner_id']),
            String(row['key']),
            String(row['value_json']),
            String(row['data_class'] ?? 'user_data'),
            Number(row['bytes']),
            Number(row['version']),
            String(row['updated_at'] ?? nowIso),
          );
        }
        const insertLegacyAppKv = db.prepare(
          `INSERT INTO app_kv
           (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_kind, owner_id, key) DO NOTHING`,
        );
        for (const row of legacyBoardStateRows) {
          insertLegacyAppKv.run(
            String(row['owner_kind']),
            String(row['owner_id']),
            String(row['key']),
            String(row['value_json']),
            String(row['data_class'] ?? 'user_data'),
            Number(row['bytes']),
            Number(row['version']),
            String(row['updated_at'] ?? nowIso),
          );
        }
      }

      for (const c of claims) {
        const claimId = String(c['id']);
        const topic = String(c['topic'] ?? 'fact');
        const text = String(c['text'] ?? '');
        const status = String(c['status'] ?? 'active');
        if (!text.trim()) continue;
        db.prepare(
          `INSERT INTO claims (
           id, topic, tier, text, salience, sensitivity,
           source_message_id, source_quote, source_uri, supersedes_claim_id,
           version, status, valid_at, invalid_at, last_accessed_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text, tier = excluded.tier, status = excluded.status, updated_at = excluded.updated_at`,
        ).run(
          claimId,
          topic,
          String(c['tier'] ?? 'archival'),
          text,
          Number(c['salience'] ?? 0.5),
          String(c['sensitivity'] ?? 'normal'),
          (c['source_message_id'] as string | null) ?? null,
          String(c['source_quote'] ?? text),
          (c['source_uri'] as string | null) ?? null,
          Number(c['version'] ?? 1),
          status,
          String(c['valid_at'] ?? nowIso),
          (c['invalid_at'] as string | null) ?? null,
          String(c['last_accessed_at'] ?? nowIso),
          String(c['created_at'] ?? nowIso),
          String(c['updated_at'] ?? nowIso),
        );
      }

      for (const doc of identityDocs) {
        db.prepare(
          `INSERT INTO identity_docs (doc_key, content_md, sha256, version, last_edited_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_key) DO UPDATE SET content_md = excluded.content_md, sha256 = excluded.sha256, version = excluded.version, updated_at = excluded.updated_at`,
        ).run(
          String(doc['doc_key']),
          String(doc['content_md']),
          String(doc['sha256']),
          Number(doc['version'] ?? 1),
          String(doc['last_edited_by'] ?? 'user'),
          String(doc['updated_at'] ?? nowIso),
        );
      }

      const legacyGoalByRoutine = new Map<
        string,
        { readonly goalId: string; readonly threadId: string }
      >();
      for (const g of goals) {
        const routinePointer = typeof g['routine_id'] === 'string' ? g['routine_id'] : null;
        if (!routinePointer || legacyGoalByRoutine.has(routinePointer)) continue;
        legacyGoalByRoutine.set(routinePointer, {
          goalId: String(g['id']),
          threadId: resolveRestoredThreadId(g['thread_id']),
        });
      }
      for (const r of routines) {
        const rawConfigJson = String(r['config_json'] ?? '{}');
        let configObj: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(rawConfigJson) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            configObj = parsed as Record<string, unknown>;
          }
        } catch {
          configObj = null;
        }
        // Normalize legacy/tampered snapshots to the strict RoutineConfigSchema contract so the
        // scheduler never picks up unknown fields or invalid bounds from a restored row.
        const parsedConfig = configObj ? RoutineConfigSchema.safeParse(configObj) : null;
        let normalizedConfig = parsedConfig?.success
          ? parsedConfig.data
          : RoutineConfigSchema.parse({});
        if (configObj && !parsedConfig?.success) {
          const candidate: Record<string, unknown> = {};
          for (const key of [
            'intent',
            'kind',
            'permission_mode',
            'worker_adapter',
            'one_shot',
            'target_thread_id',
            'remind_at',
            'time_zone',
            'max_rounds',
            'max_cost_usd',
            'timeout_ms',
            'credential_scope',
          ] as const) {
            if (key in configObj) candidate[key] = configObj[key];
          }
          const salvaged = RoutineConfigSchema.safeParse(candidate);
          if (salvaged.success) normalizedConfig = salvaged.data;
        }
        const configTargetThreadId =
          typeof normalizedConfig.target_thread_id === 'string'
            ? normalizedConfig.target_thread_id.trim()
            : '';
        const resolvedThreadId =
          configTargetThreadId && threadExists(configTargetThreadId)
            ? configTargetThreadId
            : resolveRestoredThreadId(r['thread_id']);
        const routineId = String(r['id']);
        const legacyGoalPointer = legacyGoalByRoutine.get(routineId);
        const rawGoalId =
          typeof r['goal_id'] === 'string'
            ? r['goal_id']
            : configObj && typeof configObj['goal_id'] === 'string'
              ? configObj['goal_id']
              : legacyGoalPointer && legacyGoalPointer.threadId === resolvedThreadId
                ? legacyGoalPointer.goalId
                : null;
        const candidateGoal = rawGoalId
          ? (db.prepare('SELECT id, thread_id, status FROM goals WHERE id = ?').get(rawGoalId) as
              { id: string; thread_id: string; status: string } | undefined)
          : undefined;
        const goalId =
          candidateGoal && candidateGoal.thread_id === resolvedThreadId ? candidateGoal.id : null;
        // Lifecycle-closed state is only meaningful while the canonical goal snapshot actually
        // restored as closed. Without it the routine would be hidden yet impossible to re-enable.
        const lifecyclePaused =
          r['paused_by'] === 'goal_lifecycle' &&
          goalId !== null &&
          candidateGoal !== undefined &&
          candidateGoal.status !== 'active';
        const pausedBy = lifecyclePaused ? 'goal_lifecycle' : null;
        const resumeEnabledRaw = r['resume_enabled'];
        const resumeEnabled =
          lifecyclePaused && (resumeEnabledRaw === 0 || resumeEnabledRaw === 1)
            ? resumeEnabledRaw
            : null;
        const finalConfig: Record<string, unknown> = { ...normalizedConfig };
        if (configTargetThreadId || (configObj && 'target_thread_id' in configObj)) {
          finalConfig['target_thread_id'] = resolvedThreadId;
        }
        delete finalConfig['goal_id'];
        const restoredConfig = RoutineConfigSchema.parse(finalConfig);
        const normalizedConfigJson = JSON.stringify(restoredConfig);
        const rawSopId = typeof r['sop_id'] === 'string' ? r['sop_id'] : null;
        const normalizedSopId =
          rawSopId === 'sop.agent.task'
            ? null
            : rawSopId === null
              ? restoredConfig.kind === 'agent'
                ? null
                : 'sop.digest.daily'
              : rawSopId;
        const restoredSourceText = typeof r['source_text'] === 'string' ? r['source_text'] : null;
        let restoredSourceMessageId =
          typeof r['source_message_id'] === 'string' ? r['source_message_id'] : null;
        if (restoredSourceMessageId) {
          const sourceMessage = db
            .prepare('SELECT thread_id FROM messages WHERE id = ?')
            .get(restoredSourceMessageId) as { thread_id: string } | undefined;
          if (!sourceMessage || sourceMessage.thread_id !== resolvedThreadId) {
            restoredSourceMessageId = null;
          }
        }
        db.prepare(
          `INSERT INTO routines (
           id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
           next_run_at, thread_id, goal_id, paused_by, resume_enabled,
           source_text, source_message_id, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
        ).run(
          routineId,
          String(r['title'] ?? 'Restored Routine'),
          String(r['cron_expr'] ?? '0 8 * * *'),
          normalizedSopId,
          normalizedConfigJson,
          String(r['misfire_policy'] ?? 'run_once'),
          Number(r['enabled'] ?? 1),
          String(r['next_run_at'] ?? nowIso),
          resolvedThreadId,
          goalId,
          pausedBy,
          resumeEnabled,
          restoredSourceText,
          restoredSourceMessageId,
          String(r['created_at'] ?? nowIso),
        );
      }

      // Restore subgoal parent links in a second pass so snapshot order never matters. Applied
      // links overwrite any stale parent on an existing Goal row; invalid/cross-thread parents
      // fall back to a top-level Goal instead of flattening valid trees or creating cycles.
      const restoredParents = new Map<string, string | null>();
      for (const g of goals) {
        const goalId = String(g['id']);
        const parentId =
          typeof g['parent_id'] === 'string' &&
          g['parent_id'].length > 0 &&
          g['parent_id'] !== goalId
            ? g['parent_id']
            : null;
        let resolvedParent: string | null = null;
        if (parentId) {
          const parent = db
            .prepare('SELECT id, thread_id FROM goals WHERE id = ?')
            .get(parentId) as { id: string; thread_id: string } | undefined;
          const child = db.prepare('SELECT thread_id FROM goals WHERE id = ?').get(goalId) as
            { thread_id: string } | undefined;
          if (parent && child && parent.thread_id === child.thread_id) resolvedParent = parentId;
        }
        restoredParents.set(goalId, resolvedParent);
      }
      for (const [goalId, parentId] of restoredParents) {
        db.prepare('UPDATE goals SET parent_id = ? WHERE id = ?').run(parentId, goalId);
      }

      if (scopeSet.has('settings') && bundle.snapshot.settings) {
        const st = bundle.snapshot.settings;
        if (typeof st.theme_id === 'string' && isThemeId(st.theme_id)) {
          db.prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('theme_id', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          ).run(st.theme_id, nowIso);
        }
        if (st.ui_prefs && typeof st.ui_prefs === 'object') {
          const parsedPrefs = RestoredUiPrefsSchema.safeParse(st.ui_prefs);
          if (parsedPrefs.success) {
            db.prepare(
              `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            ).run(JSON.stringify(parsedPrefs.data), nowIso);
          }
        }
        if (st.approval_policy && typeof st.approval_policy === 'object') {
          db.prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          ).run(JSON.stringify(st.approval_policy), nowIso);
        }
        if (st.voice_config && typeof st.voice_config === 'object') {
          const sanitizedVoice = sanitizeVoiceConfigForBackup(st.voice_config);
          if (sanitizedVoice) {
            db.prepare(
              `INSERT INTO system_meta (key, value, updated_at) VALUES ('voice_config_v1', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            ).run(JSON.stringify(sanitizedVoice), nowIso);
          }
        }
        const deviceExists = (deviceId: string | null): string | null => {
          if (!deviceId) return null;
          const row = db.prepare('SELECT id FROM devices WHERE id = ?').get(deviceId) as
            { id: string } | undefined;
          return row ? deviceId : null;
        };
        for (const { grant, spec } of restoredAutonomyGrants) {
          db.prepare(
            `INSERT INTO autonomy_grants (
               id, kind, scope_json, constraints_json, source_kind, source_ref,
               created_by_device_id, created_at, expires_at, max_actions, used_count,
               last_used_at, revoked_at, revoked_by_device_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               kind = excluded.kind,
               scope_json = excluded.scope_json,
               constraints_json = excluded.constraints_json,
               source_kind = excluded.source_kind,
               source_ref = excluded.source_ref,
               created_by_device_id = excluded.created_by_device_id,
               created_at = excluded.created_at,
               expires_at = excluded.expires_at,
               max_actions = excluded.max_actions,
               used_count = excluded.used_count,
               last_used_at = excluded.last_used_at,
               revoked_at = excluded.revoked_at,
               revoked_by_device_id = excluded.revoked_by_device_id`,
          ).run(
            grant.id,
            grant.kind,
            JSON.stringify(spec.scope),
            JSON.stringify(spec.constraints),
            grant.source_kind,
            grant.source_ref,
            deviceExists(grant.created_by_device_id),
            grant.created_at,
            grant.expires_at,
            grant.max_actions,
            grant.used_count,
            grant.last_used_at,
            grant.revoked_at,
            deviceExists(grant.revoked_by_device_id),
          );
        }
        // Restore must never let restored connection metadata reuse a local vault secret
        // that is not bound to it: only an existing target row with the exact same
        // connection identity may keep its local handle (and webhook secret handle); every
        // other restored/new row gets a fresh unconfigured `cred://email_…` handle and a
        // cleared webhook handle, requiring re-entry of credentials.
        const existingEmailAccounts = db
          .prepare(
            `SELECT id, provider, address, smtp_host, smtp_port, secure, username,
                    vault_handle, webhook_secret_handle
             FROM email_accounts`,
          )
          .all() as Array<{
          id: string;
          provider: string;
          address: string;
          smtp_host: string;
          smtp_port: number;
          secure: number;
          username: string;
          vault_handle: string;
          webhook_secret_handle: string | null;
        }>;
        const existingEmailById = new Map(existingEmailAccounts.map((row) => [row.id, row]));
        const existingEmailHandles = [
          ...new Set(
            existingEmailAccounts.flatMap((row) =>
              row.webhook_secret_handle
                ? [row.vault_handle, row.webhook_secret_handle]
                : [row.vault_handle],
            ),
          ),
        ];
        const usedEmailHandles = new Set(existingEmailHandles);
        const freshEmailRestoreHandle = (): string => {
          let candidate = '';
          do {
            candidate = `cred://email_restore_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
          } while (usedEmailHandles.has(candidate));
          usedEmailHandles.add(candidate);
          return candidate;
        };
        const emailConnectionIdentity = (row: {
          readonly provider: string;
          readonly address: string;
          readonly smtp_host: string;
          readonly smtp_port: number;
          readonly secure: number;
          readonly username: string;
        }): string =>
          `${row.provider}\u0000${row.address}\u0000${row.smtp_host}\u0000${row.smtp_port}\u0000${row.secure}\u0000${row.username}`;
        const restoredEmailIds = new Set(restoredEmailAccounts.map(({ row }) => row.id));
        const unRestoredEmailRows = existingEmailAccounts.filter(
          (row) => !restoredEmailIds.has(row.id),
        );
        const restoredEmailPlan = restoredEmailAccounts.map(({ row: account }) => {
          const existing = existingEmailById.get(account.id);
          const sameConnection =
            existing !== undefined &&
            existing.provider === account.provider &&
            existing.address === account.address &&
            existing.smtp_host === account.smtp_host &&
            existing.smtp_port === account.smtp_port &&
            existing.secure === account.secure &&
            existing.username === account.username;
          return {
            account,
            existing,
            sameConnection,
            identity: emailConnectionIdentity(account),
          };
        });
        const restoredKeepersByHandle = new Map<string, typeof restoredEmailPlan>();
        const restoredWebhookKeepersByHandle = new Map<string, typeof restoredEmailPlan>();
        for (const item of restoredEmailPlan) {
          if (!item.sameConnection || !item.existing) continue;
          const list = restoredKeepersByHandle.get(item.existing.vault_handle) ?? [];
          list.push(item);
          restoredKeepersByHandle.set(item.existing.vault_handle, list);
          if (item.existing.webhook_secret_handle) {
            const whList =
              restoredWebhookKeepersByHandle.get(item.existing.webhook_secret_handle) ?? [];
            whList.push(item);
            restoredWebhookKeepersByHandle.set(item.existing.webhook_secret_handle, whList);
          }
        }
        const emailHandlePlan = new Map<string, string>();
        const emailWebhookHandlePlan = new Map<string, string | null>();
        for (const item of restoredEmailPlan) {
          if (!item.sameConnection || !item.existing) {
            emailHandlePlan.set(item.account.id, freshEmailRestoreHandle());
            emailWebhookHandlePlan.set(item.account.id, null);
            continue;
          }
          const handle = item.existing.vault_handle;
          const conflictsUnrestored = unRestoredEmailRows.some(
            (row) => row.vault_handle === handle && emailConnectionIdentity(row) !== item.identity,
          );
          const conflictsRestored = (restoredKeepersByHandle.get(handle) ?? []).some(
            (other) => other.account.id !== item.account.id && other.identity !== item.identity,
          );
          emailHandlePlan.set(
            item.account.id,
            conflictsUnrestored || conflictsRestored ? freshEmailRestoreHandle() : handle,
          );
          const whHandle = item.existing.webhook_secret_handle;
          if (!whHandle || item.account.provider === 'smtp') {
            emailWebhookHandlePlan.set(item.account.id, null);
          } else {
            const whConflictsUnrestored = unRestoredEmailRows.some(
              (row) =>
                row.webhook_secret_handle === whHandle &&
                emailConnectionIdentity(row) !== item.identity,
            );
            const whConflictsRestored = (restoredWebhookKeepersByHandle.get(whHandle) ?? []).some(
              (other) => other.account.id !== item.account.id && other.identity !== item.identity,
            );
            emailWebhookHandlePlan.set(
              item.account.id,
              whConflictsUnrestored || whConflictsRestored ? null : whHandle,
            );
          }
        }
        for (const { row: account } of restoredEmailAccounts) {
          const vaultHandle = emailHandlePlan.get(account.id) ?? freshEmailRestoreHandle();
          const webhookHandle = emailWebhookHandlePlan.get(account.id) ?? null;
          db.prepare(
            `INSERT INTO email_accounts (
               id, provider, address, display_name, smtp_host, smtp_port, secure, username,
               vault_handle, inbound_enabled, webhook_secret_handle, bound_owner_emails_json,
               owner_auto_route, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               provider = excluded.provider,
               address = excluded.address,
               display_name = excluded.display_name,
               smtp_host = excluded.smtp_host,
               smtp_port = excluded.smtp_port,
               secure = excluded.secure,
               username = excluded.username,
               vault_handle = excluded.vault_handle,
               inbound_enabled = excluded.inbound_enabled,
               webhook_secret_handle = excluded.webhook_secret_handle,
               bound_owner_emails_json = excluded.bound_owner_emails_json,
               owner_auto_route = excluded.owner_auto_route,
               updated_at = excluded.updated_at`,
          ).run(
            account.id,
            account.provider,
            account.address,
            account.display_name,
            account.smtp_host,
            account.smtp_port,
            account.secure,
            account.username,
            vaultHandle,
            account.inbound_enabled,
            webhookHandle,
            account.bound_owner_emails_json,
            account.owner_auto_route,
            account.created_at,
            account.updated_at,
          );
        }
        // Rebound or replaced email rows abandon their former local vault handle(s). Delete
        // those secrets only after the restore transaction commits, and never while another
        // email row still references the handle.
        const finalEmailHandles = new Set(
          (
            db
              .prepare('SELECT vault_handle, webhook_secret_handle FROM email_accounts')
              .all() as Array<{
              vault_handle: string;
              webhook_secret_handle: string | null;
            }>
          ).flatMap((row) =>
            row.webhook_secret_handle
              ? [row.vault_handle, row.webhook_secret_handle]
              : [row.vault_handle],
          ),
        );
        const staleEmailHandles = existingEmailHandles.filter(
          (handle) => handle.startsWith('cred://email_') && !finalEmailHandles.has(handle),
        );
        if (staleEmailHandles.length > 0 && options.deleteSecret) {
          const removeSecret = options.deleteSecret;
          onImmediateTxCommit(db, () => {
            for (const handle of staleEmailHandles) {
              try {
                removeSecret(handle);
              } catch (error) {
                // A locked vault must not make cleanup silently disappear: keep the restore
                // committed, but record an audit trail so maintenance can follow up.
                appendAuditLog(db, {
                  actor: 'system:backup-restore',
                  plane: 'vault',
                  action: 'backup.vault_cleanup_failed',
                  targetRef: handle,
                  metadata: {
                    kind: 'email_account_rebind',
                    error_code: error instanceof AiloraError ? error.code : 'unknown',
                  },
                });
              }
            }
          });
        }
        if (restoredModelConfig) {
          const serialized = JSON.stringify(restoredModelConfig);
          const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
          const legacyStudio = (
            db
              .prepare('SELECT value FROM system_meta WHERE key = ?')
              .get(MODEL_PROFILES_META_KEY) as { value: string } | undefined
          )?.value;
          const legacyCatalog = (
            db.prepare('SELECT value FROM system_meta WHERE key = ?').get(CATALOG_META_KEY) as
              { value: string } | undefined
          )?.value;
          if (legacyStudio !== undefined || legacyCatalog !== undefined) {
            const archive = JSON.stringify({
              ...(legacyStudio !== undefined ? { llm_profiles_v1: legacyStudio } : {}),
              ...(legacyCatalog !== undefined ? { llm_catalog_v1: legacyCatalog } : {}),
            });
            const archiveSha = createHash('sha256').update(archive, 'utf8').digest('hex');
            db.prepare(
              `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
             VALUES (?, ?, ?, ?, 'user', 'legacy_model_config_archive', ?)`,
            ).run(`cfg_${randomUUID()}`, 'legacy_model_config', archiveSha, archive, nowIso);
          }
          db.prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          ).run(PROVIDERS_V2_META_KEY, serialized, nowIso);
          db.prepare('DELETE FROM system_meta WHERE key IN (?, ?)').run(
            MODEL_PROFILES_META_KEY,
            CATALOG_META_KEY,
          );
          db.prepare(
            `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
           VALUES (?, ?, ?, ?, 'user', 'backup_restore', ?)`,
          ).run(`cfg_${randomUUID()}`, PROVIDERS_V2_META_KEY, sha256, serialized, nowIso);
        }
      }

      if (scopeSet.has('plugins')) {
        const pluginService = new PluginService(db, workspaceDataDir);
        const allowedSources = new Set([
          'url',
          'upload',
          'directory',
          'conversation',
          'direct_mcp',
          'legacy-mcp',
          'legacy-skill',
          'legacy',
        ]);
        for (const row of backupPlugins) {
          const nameParsed = PluginNameSchema.safeParse(row['name']);
          if (!nameParsed.success || nameParsed.data === 'ailora-builtin') continue;
          const pluginName = nameParsed.data;
          const sourceRaw = typeof row['source_type'] === 'string' ? row['source_type'] : 'legacy';
          if (sourceRaw === 'direct_mcp') {
            // Direct MCP servers are stored purely in DB (no workspace archive dir). Restore
            // them strictly unapproved (`needs_approval` / `disabled`) so backup restore never
            // auto-executes a local command or remote endpoint without fresh user confirmation.
            const comps = backupPluginComponents.filter(
              (c) => c['plugin_name'] === pluginName && c['component_type'] === 'mcp',
            );
            if (comps.length === 0) continue;
            const validComps: Array<{
              readonly key: string;
              readonly displayName: string;
              readonly config: Record<string, unknown>;
              readonly digest: string;
              readonly egress: readonly string[];
              readonly enabled: number;
            }> = [];
            for (const comp of comps) {
              const key = typeof comp['component_key'] === 'string' ? comp['component_key'] : '';
              if (!key || !/^[a-z0-9_-]{2,64}$/.test(key)) continue;
              let rawCfg: Record<string, unknown>;
              try {
                const parsedCfg = JSON.parse(String(comp['config_json'] ?? '{}')) as unknown;
                if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) {
                  continue;
                }
                rawCfg = parsedCfg as Record<string, unknown>;
              } catch {
                continue;
              }
              const displayName = String(comp['display_name'] ?? rawCfg['name'] ?? key)
                .trim()
                .slice(0, 120);
              if (!displayName) continue;
              const schemaInput: Record<string, unknown> = {
                name: displayName,
                transport: rawCfg['transport'],
                endpoint_or_cmd: rawCfg['command_or_url'],
                ...(rawCfg['args'] !== undefined ? { args: rawCfg['args'] } : {}),
                ...(typeof rawCfg['cwd'] === 'string' && rawCfg['cwd'] !== '.'
                  ? { cwd: rawCfg['cwd'] }
                  : {}),
                ...(rawCfg['env'] !== undefined ? { env: rawCfg['env'] } : {}),
                ...(rawCfg['headers'] !== undefined ? { headers: rawCfg['headers'] } : {}),
                ...(rawCfg['egress_allowlist'] !== undefined
                  ? { allowlist: rawCfg['egress_allowlist'] }
                  : {}),
                ...(rawCfg['auth_mode'] !== undefined ? { auth_mode: rawCfg['auth_mode'] } : {}),
                ...(rawCfg['oauth'] !== undefined ? { oauth: rawCfg['oauth'] } : {}),
                ...(rawCfg['credential_handles'] !== undefined
                  ? { credential_handles: rawCfg['credential_handles'] }
                  : {}),
                ...(rawCfg['default_risk_tier'] !== undefined
                  ? { default_risk_tier: rawCfg['default_risk_tier'] }
                  : {}),
                ...(rawCfg['elicitation_policy'] !== undefined
                  ? { elicitation_policy: rawCfg['elicitation_policy'] }
                  : {}),
                ...(rawCfg['stateless'] !== undefined ? { stateless: rawCfg['stateless'] } : {}),
                ...(rawCfg['protocol_version'] !== undefined
                  ? { protocol_version: rawCfg['protocol_version'] }
                  : {}),
                ...(rawCfg['tool_overrides'] !== undefined
                  ? { tool_overrides: rawCfg['tool_overrides'] }
                  : {}),
              };
              const parsedDirect = DirectMcpServerCreateSchema.safeParse(schemaInput);
              if (!parsedDirect.success) continue;
              const directData = parsedDirect.data;
              let validatedDirect: {
                readonly endpointOrCmd: string;
                readonly allowlist: readonly string[];
              };
              try {
                validatedDirect = validateDirectMcpConfig({
                  transport: directData.transport,
                  endpoint_or_cmd: directData.endpoint_or_cmd,
                  args: directData.args,
                  cwd: directData.cwd,
                  env: directData.env,
                  headers: directData.headers,
                  allowlist: directData.allowlist,
                  auth_mode: directData.auth_mode,
                  oauth: directData.oauth as Record<string, unknown> | undefined,
                  confirmed: false,
                  requireConfirmationForStdio: false,
                });
              } catch {
                continue;
              }
              const serverKey =
                typeof rawCfg['server_key'] === 'string' &&
                /^[a-z0-9_-]{2,64}$/.test(rawCfg['server_key'])
                  ? rawCfg['server_key']
                  : key;
              const stableId =
                typeof rawCfg['id'] === 'string' && /^[a-z0-9_-]{2,64}$/.test(rawCfg['id'])
                  ? rawCfg['id']
                  : key;
              const cfg: Record<string, unknown> = {
                id: stableId,
                server_key: serverKey,
                name: displayName,
                transport: directData.transport,
                command_or_url: validatedDirect.endpointOrCmd,
                ...(directData.args && directData.args.length > 0
                  ? { args: [...directData.args] }
                  : {}),
                ...(directData.cwd ? { cwd: directData.cwd.trim() } : {}),
                ...(directData.env && Object.keys(directData.env).length > 0
                  ? { env: { ...directData.env } }
                  : {}),
                ...(directData.headers && Object.keys(directData.headers).length > 0
                  ? { headers: { ...directData.headers } }
                  : {}),
                egress_allowlist: [...validatedDirect.allowlist],
                auth_mode: directData.auth_mode,
                ...(directData.oauth ? { oauth: directData.oauth } : {}),
                ...(directData.credential_handles && directData.credential_handles.length > 0
                  ? { credential_handles: [...directData.credential_handles] }
                  : {}),
                default_risk_tier: directData.default_risk_tier,
                elicitation_policy:
                  directData.transport === 'stdio_sandbox' ? 'deny' : directData.elicitation_policy,
                stateless: directData.stateless ?? directData.transport !== 'stdio',
                ...(directData.protocol_version
                  ? { protocol_version: directData.protocol_version }
                  : {}),
                ...(directData.tool_overrides && Object.keys(directData.tool_overrides).length > 0
                  ? { tool_overrides: directData.tool_overrides }
                  : {}),
                manifest_sha256: sha256Hex(
                  `${directData.transport}:${validatedDirect.endpointOrCmd}`,
                ),
                plugin_version: '1.0.0',
              };
              const digest = computeMcpComponentDigest(
                '1.0.0',
                mcpDigestInputFromConfig(serverKey, cfg),
              );
              validComps.push({
                key,
                displayName,
                config: cfg,
                digest,
                egress: validatedDirect.allowlist,
                enabled: Number(comp['enabled']) === 1 ? 1 : 0,
              });
            }
            if (validComps.length === 0) continue;
            // Clean up any pre-existing OAuth tokens and elicitation secret handles before replacing.
            const abandonedDirectHandles = new Set<string>();
            const existingElic = db
              .prepare(
                'SELECT content_handle FROM approval_elicitation_context WHERE plugin_name = ? AND content_handle IS NOT NULL',
              )
              .all(pluginName) as Array<{ content_handle: string }>;
            for (const ctx of existingElic) abandonedDirectHandles.add(ctx.content_handle);
            const existingPluginRow = db
              .prepare('SELECT source_type, installed_at FROM plugins WHERE name = ?')
              .get(pluginName) as { source_type: string; installed_at: string } | undefined;
            const existingDirectComps = db
              .prepare(
                `SELECT component_key, digest, config_json FROM plugin_components
                 WHERE plugin_name = ? AND component_type = 'mcp'`,
              )
              .all(pluginName) as Array<{
              component_key: string;
              digest: string;
              config_json: string;
            }>;
            const oauthServerIds = new Set<string>();
            for (const oldComp of existingDirectComps) {
              oauthServerIds.add(oldComp.component_key);
              const parsedOld = safeJsonParse<Record<string, unknown>>(oldComp.config_json) ?? {};
              if (typeof parsedOld['id'] === 'string') oauthServerIds.add(parsedOld['id']);
              if (existingPluginRow) {
                oauthServerIds.add(
                  deriveMcpEntryId({
                    pluginName,
                    componentKey: oldComp.component_key,
                    digest: oldComp.digest,
                    sourceType: existingPluginRow.source_type,
                    installedAt: existingPluginRow.installed_at,
                    config: parsedOld,
                  }),
                );
              }
            }
            for (const comp of validComps) {
              oauthServerIds.add(comp.key);
              if (typeof comp.config['id'] === 'string') oauthServerIds.add(comp.config['id']);
            }
            for (const srvId of oauthServerIds) {
              const sessions = db
                .prepare('SELECT token_handle FROM mcp_oauth_sessions WHERE server_id = ?')
                .all(srvId) as Array<{ token_handle: string | null }>;
              for (const s of sessions) {
                if (s.token_handle) abandonedDirectHandles.add(s.token_handle);
              }
              db.prepare('DELETE FROM mcp_oauth_sessions WHERE server_id = ?').run(srvId);
            }
            if (abandonedDirectHandles.size > 0 && options.deleteSecret) {
              const removeSecret = options.deleteSecret;
              const handles = [...abandonedDirectHandles];
              onImmediateTxCommit(db, () => {
                for (const handle of handles) {
                  try {
                    removeSecret(handle);
                  } catch {
                    // Best-effort vault cleanup after restore.
                  }
                }
              });
            }
            db.prepare('DELETE FROM approval_elicitation_context WHERE plugin_name = ?').run(
              pluginName,
            );
            db.prepare("DELETE FROM plugins WHERE name = ? AND source_type <> 'builtin'").run(
              pluginName,
            );
            const pluginEnabled = Number(row['enabled']) === 1 ? 1 : 0;
            const pluginStatus = pluginEnabled === 1 ? 'needs_approval' : 'disabled';
            db.prepare(
              `INSERT INTO plugins (
                 name, display_name, description, version, source_type, source_ref,
                 archive_sha256, manifest_sha256, enabled, status, error_json, installed_at, updated_at
               ) VALUES (?, ?, ?, '1.0.0', 'direct_mcp', ?, NULL, ?, ?, ?, '{}', ?, ?)`,
            ).run(
              pluginName,
              String(row['display_name'] ?? pluginName).slice(0, 160),
              String(row['description'] ?? '').slice(0, 1000),
              typeof row['source_ref'] === 'string' ? row['source_ref'].slice(0, 500) : null,
              sha256Hex(`direct-mcp:${pluginName}:${validComps[0]!.digest}`),
              pluginEnabled,
              pluginStatus,
              nowIso,
              nowIso,
            );
            for (const comp of validComps) {
              const compStatus =
                pluginEnabled === 1 && comp.enabled === 1 ? 'needs_approval' : 'disabled';
              db.prepare(
                `INSERT INTO plugin_components (
                   plugin_name, component_type, component_key, source_path, display_name,
                   digest, enabled, status, config_json, allowed_tools_json, egress_domains_json,
                   vetting_status, quarantine_reason, approval_state, approved_digest, approval_id,
                   approved_at, error_json, created_at, updated_at
                 ) VALUES (
                   ?, 'mcp', ?, 'direct:mcp', ?, ?, ?, ?, ?, '[]', ?,
                   'verified', NULL, 'pending', NULL, NULL, NULL, '{}', ?, ?
                 )`,
              ).run(
                pluginName,
                comp.key,
                comp.displayName,
                comp.digest,
                comp.enabled,
                compStatus,
                JSON.stringify(comp.config),
                JSON.stringify(comp.egress),
                nowIso,
                nowIso,
              );
            }
            continue;
          }
          const files = bundle.pluginFiles.get(pluginName);
          if (!files || files.size === 0) continue;
          const sourceType = allowedSources.has(sourceRaw)
            ? (sourceRaw as
                | 'url'
                | 'upload'
                | 'directory'
                | 'conversation'
                | 'legacy-mcp'
                | 'legacy-skill'
                | 'legacy')
            : 'legacy';
          const sourceRef = typeof row['source_ref'] === 'string' ? row['source_ref'] : null;
          // Validate the restored package before replacing an existing plugin so an invalid or
          // tampered backup cannot delete the currently installed copy or overwrite another plugin
          // by putting a mismatched manifest name inside the directory entry.
          let parsedRestore;
          try {
            parsedRestore = parsePluginFiles(files);
          } catch {
            continue;
          }
          if (parsedRestore.manifest.name !== pluginName) continue;
          // Never restore runtime approvals: remove any prior row for this plugin first so the
          // package installs with MCP components pending approval and skills freshly re-vetted.
          // Any failure after this point aborts the restore transaction (filesystem swap rolls back).
          const abandonedHandles = (
            db
              .prepare(
                'SELECT content_handle FROM approval_elicitation_context WHERE plugin_name = ? AND content_handle IS NOT NULL',
              )
              .all(pluginName) as Array<{ content_handle: string }>
          ).map((ctx) => ctx.content_handle);
          if (abandonedHandles.length > 0 && options.deleteSecret) {
            const removeSecret = options.deleteSecret;
            onImmediateTxCommit(db, () => {
              for (const handle of abandonedHandles) {
                try {
                  removeSecret(handle);
                } catch {
                  // Retained context does not exist after restore; maintenance sweeps vault handles.
                }
              }
            });
          }
          db.prepare('DELETE FROM approval_elicitation_context WHERE plugin_name = ?').run(
            pluginName,
          );
          db.prepare("DELETE FROM plugins WHERE name = ? AND source_type <> 'builtin'").run(
            pluginName,
          );
          const restored = pluginService.installFiles(
            files,
            { sourceType, sourceRef },
            'backup_restore',
            nowIso,
          );
          pluginService.applyRestoredComponentState(restored.name, backupPluginComponents, nowIso);
          pluginService.reconcileRestoredHistory(restored.name, backupPluginComponents, nowIso);
          if (Number(row['enabled']) !== 1) {
            pluginService.setPluginEnabled(restored.name, false, 'backup_restore', nowIso);
          }
        }
        pluginService.ensureBuiltins(nowIso);
      }

      if (scopeSet.has('memories')) {
        const deleteReadme = db.prepare('DELETE FROM goal_workspace_readme WHERE goal_id = ?');
        for (const g of goals) deleteReadme.run(String(g['id']));
        const insertReadme = db.prepare(
          `INSERT INTO goal_workspace_readme
             (goal_id, path, rev, content_md, content_sha256, bytes, generated_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const row of restoredGoalReadmes) {
          const parsed = assertGoalWorkspaceReadmeRecord(row);
          insertReadme.run(
            parsed.goal_id,
            parsed.path,
            parsed.rev,
            parsed.content_md,
            parsed.content_sha256,
            parsed.bytes,
            String(row['generated_at'] ?? nowIso),
            String(row['updated_at'] ?? nowIso),
          );
        }
        for (const g of goals) {
          const goalId = String(g['id']);
          refreshGoalWorkspaceReadme(db, goalId, nowIso);
        }
      }

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Backup restore failed foreign_key_check', {
          details: { violations: fkViolations.slice(0, 10) },
        });
      }

      // ADR-0077: rebuild derived CJK search projections from restored messages/claims.
      rebuildSearchIndex(db, workspaceDataDir);

      appendAuditLog(db, {
        actor: 'user',
        plane: 'interaction',
        action: 'backup.restored',
        targetRef: 'workspace',
        metadata: counts,
        timestamp: nowIso,
      });
      appendEventLog(db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { restored_at: nowIso, scopes: bundle.scopes },
        createdAt: nowIso,
      });
    });
    for (const itemId of new Set(restoredLibraryItemIds)) {
      pruneLibraryRevisionFilesForItem(db, workspaceDataDir, itemId);
    }
  } catch (err) {
    // A failed DB restore must not leave newly written CAS/revision blobs unreferenced on disk.
    for (const absPath of [...newlyWrittenBlobPaths, ...newlyWrittenRevisionPaths]) {
      try {
        if (existsSync(absPath)) rmSync(absPath, { force: true });
      } catch {
        // Housekeeping GC remains the safety net.
      }
    }
    throw err;
  }

  return {
    ok: true,
    dry_run: false,
    scopes: bundle.scopes,
    counts,
    restored_at: nowIso,
  };
}

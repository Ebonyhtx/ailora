import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
} from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isThemeId } from '@ailora/design-tokens';
import { AiloraError, PluginNameSchema, safeJsonParse } from '@ailora/protocol';
import { z } from 'zod';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  PluginService,
  withImmediateTx,
} from '../db/index.js';
import { parsePluginFiles } from '../config/plugin-format.js';
import {
  CATALOG_META_KEY,
  MODEL_PROFILES_META_KEY,
  PROVIDERS_V2_META_KEY,
  ProvidersConfigV2Schema,
  validateProvidersV2Payload,
  type ProvidersConfigV2,
} from '../llm/index.js';
import { RoutineConfigSchema } from '../orchestrator/index.js';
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

const RestoredUiPrefsSchema = z
  .object({
    font_scale: z
      .enum(['small', 'compact', 'comfortable', 'large', 'xlarge'])
      .default('comfortable'),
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
  })
  .strict();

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
      }
    | undefined;
  readonly settings?:
    | {
        readonly theme_id: string;
        readonly ui_prefs: Record<string, unknown> | null;
        readonly character: Record<string, unknown>;
        readonly approval_policy: Record<string, unknown> | null;
        readonly model_config?: ProvidersConfigV2 | null | undefined;
      }
    | undefined;
  readonly library_files?:
    | {
        readonly library_items: Array<Record<string, unknown>>;
      }
    | undefined;
  readonly boards_apps?:
    | {
        readonly boards: Array<Record<string, unknown>>;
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
  const sumBytes = (
    db
      .prepare('SELECT COALESCE(SUM(LENGTH(summary_md)), 0) AS bytes FROM thread_summaries')
      .get() as {
      bytes: number;
    }
  ).bytes;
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
       WHERE key IN ('theme_id', 'ui_prefs_v1', 'character_config_v1', 'character_style_note_v1', 'approval_policy_v1', 'llm_providers_v2')`,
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
      estimated_bytes: Math.max(0, msgAgg.bytes + sumBytes + episodeAgg.bytes + threadCnt * 256),
    },
    {
      scope: 'memories',
      count: claimsAgg.cnt + docsAgg.cnt + goalsCnt,
      estimated_bytes: claimsAgg.bytes + docsAgg.bytes + storageStats.memoryBytes + goalsCnt * 256,
    },
    {
      scope: 'settings',
      count: Math.max(1, settingsAgg.cnt),
      estimated_bytes: Math.max(512, settingsAgg.bytes + 256),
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
      thread_summaries: db.prepare('SELECT * FROM thread_summaries').all() as Array<
        Record<string, unknown>
      >,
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
      model_config: modelConfig,
    };
  }

  if (scopeSet.has('library_files')) {
    snapshot.library_files = {
      library_items: db
        .prepare('SELECT * FROM library_items WHERE deleted_at IS NULL')
        .all() as Array<Record<string, unknown>>,
    };
  }

  if (scopeSet.has('boards_apps')) {
    snapshot.boards_apps = {
      boards: db.prepare('SELECT * FROM boards WHERE deleted_at IS NULL').all() as Array<
        Record<string, unknown>
      >,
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

/**
 * Wraps the selective backup ZIP in an authenticated AES-256-GCM envelope with a random
 * scrypt-derived key. Passphrases are never persisted or logged.
 */
export function encryptBackupBuffer(
  zipBuffer: Buffer,
  passphrase: string,
  nowIso = new Date().toISOString(),
): EncryptedBackupEnvelope {
  if (passphrase.length < 8) {
    throw new AiloraError('ERR_VALIDATION', 'Backup passphrase must be at least 8 characters');
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, BACKUP_KDF_PARAMS.key_len, {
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

export function decryptBackupEnvelope(rawEnvelope: unknown, passphrase: string): Buffer {
  const parsed = EncryptedBackupEnvelopeSchema.safeParse(rawEnvelope);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid encrypted backup envelope');
  }
  const envelope = parsed.data;
  if (passphrase.length < 8) {
    throw new AiloraError('ERR_VALIDATION', 'Backup passphrase is required');
  }
  const key = scryptSync(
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
    const storagePath = typeof item['storage_path'] === 'string' ? item['storage_path'] : '';
    const contentB64 = typeof item['content_b64'] === 'string' ? item['content_b64'] : '';
    if (storagePath && contentB64) {
      binaryFiles.set(storagePath, Buffer.from(contentB64, 'base64'));
    }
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
  const goals = scopeSet.has('memories') ? (bundle.snapshot.memories?.goals ?? []) : [];
  const claims = scopeSet.has('memories') ? (bundle.snapshot.memories?.claims ?? []) : [];
  const identityDocs = scopeSet.has('memories')
    ? (bundle.snapshot.memories?.identity_docs ?? [])
    : [];
  const libraryItems = scopeSet.has('library_files')
    ? (bundle.snapshot.library_files?.library_items ?? [])
    : [];
  const restoredBundles = new Map<
    string,
    { readonly storagePath: string; readonly manifestJson: string }
  >();
  const allowedBundleBlobPaths = new Set<string>();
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
  const boards = scopeSet.has('boards_apps') ? (bundle.snapshot.boards_apps?.boards ?? []) : [];
  const routines = scopeSet.has('routines') ? (bundle.snapshot.routines?.routines ?? []) : [];
  const backupPlugins = scopeSet.has('plugins') ? (bundle.snapshot.plugins?.plugins ?? []) : [];
  const backupPluginComponents = scopeSet.has('plugins')
    ? (bundle.snapshot.plugins?.components ?? [])
    : [];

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
    library_binary_files: scopeSet.has('library_files') ? bundle.binaryFiles.size : 0,
    boards: boards.length,
    routines: routines.length,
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

  const nowIso = new Date().toISOString();

  if (scopeSet.has('library_files')) {
    for (const [storagePath, data] of bundle.binaryFiles.entries()) {
      if (storagePath.startsWith('bundles/') && !allowedBundleBlobPaths.has(storagePath)) {
        continue;
      }
      try {
        writeLibraryFile(workspaceDataDir, storagePath, data);
      } catch {
        // Ignore unsafe paths cleanly
      }
    }
  }

  withImmediateTx(db, () => {
    for (const t of threads) {
      db.prepare(
        `INSERT INTO threads (id, kind, title, parent_thread_id, parent_message_id, pinned, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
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
      try {
        const parsed = JSON.parse(contentJson) as { text?: string };
        if (typeof parsed.text === 'string' && parsed.text.length > 0) {
          db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(msgId);
          db.prepare(
            'INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)',
          ).run(msgId, threadId, parsed.text);
        }
      } catch {
        // Ignore non-JSON bodies
      }
    }

    for (const s of summaries) {
      db.prepare(
        `INSERT INTO thread_summaries (id, thread_id, up_to_message_id, summary_md, token_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(
        String(s['id']),
        String(s['thread_id'] ?? 'thread_main'),
        String(s['up_to_message_id'] ?? ''),
        String(s['summary_md'] ?? ''),
        Number(s['token_count'] ?? 0),
        String(s['created_at'] ?? nowIso),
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

    for (const b of boards) {
      let restoredConfigJson = String(b['config_json'] ?? '{}');
      try {
        const parsedCfg = JSON.parse(restoredConfigJson) as unknown;
        if (parsedCfg && typeof parsedCfg === 'object' && !Array.isArray(parsedCfg)) {
          const cfgObj = parsedCfg as Record<string, unknown>;
          delete cfgObj['data_bindings'];
          delete cfgObj['allowed_actions'];
          restoredConfigJson = JSON.stringify(cfgObj);
        }
      } catch {
        restoredConfigJson = '{}';
      }
      db.prepare(
        `INSERT INTO boards (id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, archived_to_home_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, pinned_to_rail = excluded.pinned_to_rail, config_json = excluded.config_json, updated_at = excluded.updated_at`,
      ).run(
        String(b['id']),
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
      );
    }

    for (const g of goals) {
      db.prepare(
        `INSERT INTO goals (
           id, kind, parent_id, title, subtitle, notes_md, status, thread_id, created_at, updated_at
         )
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(
        String(g['id']),
        String(g['kind'] ?? 'goal'),
        String(g['title']),
        (g['subtitle'] as string | null) ?? null,
        (g['notes_md'] as string | null) ?? null,
        String(g['status'] ?? 'active'),
        resolveRestoredThreadId(g['thread_id']),
        String(g['created_at'] ?? nowIso),
        String(g['updated_at'] ?? nowIso),
      );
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
      if (status === 'active') {
        db.prepare('DELETE FROM claims_fts WHERE claim_id = ?').run(claimId);
        db.prepare('INSERT INTO claims_fts (claim_id, topic, text) VALUES (?, ?, ?)').run(
          claimId,
          topic,
          text,
        );
      }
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

    // Restore subgoal parent links in a second pass so snapshot order never matters.
    for (const g of goals) {
      const parentId = typeof g['parent_id'] === 'string' ? g['parent_id'] : null;
      const goalId = String(g['id']);
      if (!parentId || parentId === goalId) continue;
      const parent = db.prepare('SELECT id, thread_id FROM goals WHERE id = ?').get(parentId) as
        { id: string; thread_id: string } | undefined;
      const child = db.prepare('SELECT thread_id FROM goals WHERE id = ?').get(goalId) as
        { thread_id: string } | undefined;
      if (!parent || !child || parent.thread_id !== child.thread_id) continue;
      db.prepare('UPDATE goals SET parent_id = ? WHERE id = ? AND parent_id IS NULL').run(
        parentId,
        goalId,
      );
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
      if (restoredModelConfig) {
        const serialized = JSON.stringify(restoredModelConfig);
        const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
        const legacyStudio = (
          db.prepare('SELECT value FROM system_meta WHERE key = ?').get(MODEL_PROFILES_META_KEY) as
            { value: string } | undefined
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
        'legacy-mcp',
        'legacy-skill',
        'legacy',
      ]);
      for (const row of backupPlugins) {
        const nameParsed = PluginNameSchema.safeParse(row['name']);
        if (!nameParsed.success || nameParsed.data === 'ailora-builtin') continue;
        const pluginName = nameParsed.data;
        const files = bundle.pluginFiles.get(pluginName);
        if (!files || files.size === 0) continue;
        const sourceRaw = typeof row['source_type'] === 'string' ? row['source_type'] : 'legacy';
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

    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new AiloraError('ERR_TX_INVARIANT', 'Backup restore failed foreign_key_check', {
        details: { violations: fkViolations.slice(0, 10) },
      });
    }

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

  return {
    ok: true,
    dry_run: false,
    scopes: bundle.scopes,
    counts,
    restored_at: nowIso,
  };
}

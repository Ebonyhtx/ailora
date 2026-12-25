import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AGENT_PLUGIN_SCHEMA_URL,
  DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS,
  PLUGIN_CONSECUTIVE_FAILURE_QUARANTINE_THRESHOLD,
  PLUGIN_NAME_PATTERN,
  PluginComponentPatchSchema,
  PluginNameSchema,
  findDangerousSkillPatterns,
  isValidEgressDomain,
  CANONICAL_SKILL_TOOL_NAMES,
  MAX_SKILL_EGRESS_DOMAINS,
  type PluginApprovalState,
  type PluginComponentRecord,
  type PluginComponentStatus,
  type PluginComponentType,
  type PluginDetail,
  type PluginSourceType,
  type PluginStatus,
} from '@ailora/protocol';
import {
  SKILL_SLUG_RE,
  getSystemSkillAccessScope,
  isReservedSystemSkillSlug,
  parseSkillFrontmatter,
  readSystemSkillFile,
  scanSystemSkillSlugs,
  systemSkillDigest,
  type SkillAccessScope,
  type DiscoveredSkillEntry,
} from '../config/builtin-skills.js';
import {
  assertSafeRelativePluginPath,
  computeMcpComponentDigest,
  canonicalJson,
  deriveMcpEntryId,
  mcpDigestInputFromConfig,
  mergeRestoredMcpConfig,
  parsePluginFiles,
  readPluginArchiveToFiles,
  readPluginDirectoryToFiles,
  sanitizePluginNameSeed,
  sha256Hex,
  type ParsedPluginComponent,
  type ParsedPluginPackage,
} from '../config/plugin-format.js';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  onImmediateTxRollback,
  withImmediateTxIfNeeded,
} from './tx.js';

export const BUILTIN_PLUGIN_NAME = 'ailora-builtin';
const LEGACY_MIGRATION_META_KEY = 'plugins_legacy_migration_v1';
const STAGED_IMPORT_TTL_MS = 30 * 60 * 1000;
const MIGRATED_DBS = new WeakSet<DatabaseSync>();

export interface PluginServiceOptions {
  /** Optional best-effort secret cleanup used when a plugin is removed. */
  readonly deleteSecret?: ((handle: string) => void) | undefined;
}

interface PluginRow {
  readonly name: string;
  readonly display_name: string;
  readonly description: string;
  readonly version: string;
  readonly source_type: PluginSourceType;
  readonly source_ref: string | null;
  readonly archive_sha256: string | null;
  readonly manifest_sha256: string;
  readonly enabled: number;
  readonly status: string;
  readonly error_json: string;
  readonly installed_at: string;
  readonly updated_at: string;
}

interface ComponentRow {
  readonly plugin_name: string;
  readonly component_type: PluginComponentType;
  readonly component_key: string;
  readonly source_path: string;
  readonly display_name: string;
  readonly digest: string;
  readonly enabled: number;
  readonly status: string;
  readonly config_json: string;
  readonly allowed_tools_json: string;
  readonly egress_domains_json: string;
  readonly vetting_status: 'verified' | 'untrusted_quarantined' | null;
  readonly quarantine_reason: string | null;
  readonly approval_state: string;
  readonly approved_digest: string | null;
  readonly approval_id: string | null;
  readonly approved_at: string | null;
  readonly error_json: string;
  readonly usage_count: number;
  readonly success_count: number;
  readonly failure_count: number;
  readonly score: number;
  readonly last_used_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly previous_approved_digest: string | null;
  readonly previous_approved_at: string | null;
  readonly trial_status: string | null;
  readonly trial_result_json: string;
  readonly consecutive_failures: number;
}

export interface PluginStagePreview {
  readonly ticket_id: string;
  readonly plugin_name: string;
  readonly display_name: string;
  readonly version: string;
  readonly description: string;
  readonly source_type: PluginSourceType;
  readonly source_ref: string | null;
  readonly archive_sha256: string;
  readonly manifest_sha256: string;
  readonly warnings: readonly string[];
  readonly components: ReadonlyArray<Record<string, unknown>>;
  readonly requires_confirmation: true;
}

export interface StagedImportMeta {
  readonly ticket_id: string;
  readonly source_type: PluginSourceType;
  readonly source_ref: string | null;
  readonly archive_sha256: string;
  readonly created_at: string;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isPluginStatus(v: unknown): v is PluginStatus {
  return (
    v === 'ready' ||
    v === 'needs_approval' ||
    v === 'disabled' ||
    v === 'invalid' ||
    v === 'unsupported' ||
    v === 'quarantined' ||
    v === 'unavailable' ||
    v === 'error'
  );
}

function isComponentStatus(v: unknown): v is PluginComponentStatus {
  return (
    v === 'ready' ||
    v === 'needs_approval' ||
    v === 'disabled' ||
    v === 'invalid' ||
    v === 'unsupported' ||
    v === 'quarantined' ||
    v === 'unavailable'
  );
}

function isApprovalState(v: unknown): v is PluginApprovalState {
  return v === 'not_required' || v === 'pending' || v === 'approved' || v === 'revoked';
}

function secureDir(dir: string): void {
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on Windows / filesystems without POSIX modes.
  }
}

function rowToComponent(row: ComponentRow): PluginComponentRecord {
  const error = parseJson<Record<string, unknown>>(row.error_json, {});
  return {
    plugin_name: row.plugin_name,
    component_type: row.component_type,
    component_key: row.component_key,
    source_path: row.source_path,
    display_name: row.display_name,
    digest: row.digest,
    enabled: row.enabled === 1,
    status: isComponentStatus(row.status) ? row.status : 'invalid',
    config: parseJson<Record<string, unknown>>(row.config_json, {}),
    allowed_tools: parseJson<string[]>(row.allowed_tools_json, []),
    egress_domains: parseJson<string[]>(row.egress_domains_json, []),
    vetting_status: row.vetting_status,
    quarantine_reason: row.quarantine_reason,
    approval_state: isApprovalState(row.approval_state) ? row.approval_state : 'not_required',
    approved_digest: row.approved_digest,
    approval_id: row.approval_id,
    approved_at: row.approved_at,
    previous_approved_digest: row.previous_approved_digest,
    previous_approved_at: row.previous_approved_at,
    trial_status:
      row.trial_status === 'pending' ||
      row.trial_status === 'passed' ||
      row.trial_status === 'failed' ||
      row.trial_status === 'unavailable'
        ? row.trial_status
        : null,
    trial_result: parseJson<Record<string, unknown>>(row.trial_result_json ?? '{}', {}),
    consecutive_failures: Number(row.consecutive_failures ?? 0),
    rollback_available: Boolean(row.previous_approved_digest),
    error,
    usage_count: row.usage_count,
    success_count: row.success_count,
    failure_count: row.failure_count,
    score: row.score,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function componentRowFromParsed(
  pluginName: string,
  pluginVersion: string,
  comp: ParsedPluginComponent,
  nowIso: string,
  options?: {
    readonly approvalState?: PluginApprovalState | undefined;
    readonly approvalId?: string | null | undefined;
    readonly approvedAt?: string | null | undefined;
    readonly approvedDigest?: string | null | undefined;
    readonly status?: PluginComponentStatus | undefined;
    readonly enabled?: boolean | undefined;
    readonly configPatch?: Record<string, unknown> | undefined;
    readonly error?: Record<string, unknown> | undefined;
  },
): Record<string, unknown> {
  const config = {
    ...comp.config,
    ...(options?.configPatch ?? {}),
    plugin_version: pluginVersion,
  };
  const approvalState = options?.approvalState ?? comp.approvalState;
  const status = options?.status ?? comp.status;
  return {
    plugin_name: pluginName,
    component_type: comp.componentType,
    component_key: comp.componentKey,
    source_path: comp.sourcePath,
    display_name: comp.displayName,
    digest: comp.digest,
    enabled: (options?.enabled ?? comp.enabled) ? 1 : 0,
    status,
    config_json: JSON.stringify(config),
    allowed_tools_json: JSON.stringify(comp.allowedTools),
    egress_domains_json: JSON.stringify(comp.egressDomains),
    vetting_status: comp.vettingStatus,
    quarantine_reason: comp.quarantineReason,
    approval_state: approvalState,
    approved_digest: options?.approvedDigest ?? null,
    approval_id: options?.approvalId ?? null,
    approved_at: options?.approvedAt ?? null,
    error_json: JSON.stringify(options?.error ?? comp.error),
    previous_approved_digest: null,
    previous_approved_at: null,
    trial_status: null,
    trial_result_json: '{}',
    consecutive_failures: 0,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

export class PluginService {
  private schemaReadyCache = false;

  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir: string,
    private readonly options: PluginServiceOptions = {},
  ) {}

  pluginsRoot(): string {
    return join(this.dataDir, 'workspace', 'plugins');
  }

  pluginDataRoot(): string {
    return join(this.dataDir, 'workspace', 'plugin-data');
  }

  pluginRoot(name: string): string {
    const clean = PluginNameSchema.parse(name);
    return resolve(this.pluginsRoot(), clean);
  }

  pluginDataDir(name: string): string {
    const clean = PluginNameSchema.parse(name);
    return resolve(this.pluginDataRoot(), clean);
  }

  stagingRoot(): string {
    return join(this.dataDir, 'cache', 'plugin-staging');
  }

  private ensureSchema(): void {
    if (this.schemaReadyCache) return;
    try {
      this.db.prepare('SELECT 1 FROM plugins LIMIT 1').get();
      this.db.prepare('SELECT 1 FROM plugin_components LIMIT 1').get();
      this.schemaReadyCache = true;
    } catch {
      throw new AiloraError(
        'ERR_TX_INVARIANT',
        'Plugin tables are not migrated (0034_plugins.sql)',
      );
    }
  }

  private stageSnapshotFiles(
    name: string,
    files: ReadonlyMap<string, Buffer>,
  ): {
    readonly name: string;
    readonly stagingDir: string;
    readonly targetDir: string;
    readonly backupDir: string;
  } {
    PluginNameSchema.parse(name);
    const root = this.pluginsRoot();
    mkdirSync(root, { recursive: true });
    const suffix = randomUUID().slice(0, 8);
    const stagingDir = join(root, `.staging-${name}-${suffix}`);
    const targetDir = join(root, name);
    const backupDir = join(root, `.backup-${name}-${suffix}`);
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });
    secureDir(stagingDir);
    try {
      for (const [relRaw, data] of files) {
        const rel = assertSafeRelativePluginPath(relRaw);
        const abs = resolve(stagingDir, rel);
        if (!abs.startsWith(resolve(stagingDir) + sep)) {
          throw new AiloraError('ERR_VALIDATION', `Plugin path escapes snapshot: "${relRaw}"`);
        }
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, data);
      }
    } catch (err) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw err;
    }
    return { name, stagingDir, targetDir, backupDir };
  }

  private activateStagedSnapshot(staged: {
    readonly stagingDir: string;
    readonly targetDir: string;
    readonly backupDir: string;
  }): { readonly targetDir: string; readonly backupDir: string; readonly hadTarget: boolean } {
    let hadTarget = false;
    if (existsSync(staged.targetDir)) {
      if (lstatSync(staged.targetDir).isSymbolicLink()) {
        throw new AiloraError('ERR_VALIDATION', 'Plugin snapshot directory cannot be a symlink');
      }
      renameSync(staged.targetDir, staged.backupDir);
      hadTarget = true;
    }
    try {
      renameSync(staged.stagingDir, staged.targetDir);
    } catch (err) {
      if (hadTarget && existsSync(staged.backupDir) && !existsSync(staged.targetDir)) {
        try {
          renameSync(staged.backupDir, staged.targetDir);
        } catch {
          // Preserve original failure
        }
      }
      throw err;
    }
    return { targetDir: staged.targetDir, backupDir: staged.backupDir, hadTarget };
  }

  private rollbackActivatedSnapshot(swap: {
    readonly targetDir: string;
    readonly backupDir: string;
    readonly hadTarget: boolean;
  }): void {
    try {
      if (existsSync(swap.targetDir)) rmSync(swap.targetDir, { recursive: true, force: true });
      if (swap.hadTarget && existsSync(swap.backupDir)) {
        renameSync(swap.backupDir, swap.targetDir);
      }
    } catch {
      // Best-effort rollback; original database failure remains primary.
    }
  }

  private writeSnapshotFiles(name: string, files: ReadonlyMap<string, Buffer>): void {
    PluginNameSchema.parse(name);
    const root = this.pluginsRoot();
    mkdirSync(root, { recursive: true });
    const suffix = randomUUID().slice(0, 8);
    const stagingDir = join(root, `.staging-${name}-${suffix}`);
    const targetDir = join(root, name);
    const backupDir = join(root, `.backup-${name}-${suffix}`);
    rmSync(stagingDir, { recursive: true, force: true });
    mkdirSync(stagingDir, { recursive: true });
    secureDir(stagingDir);
    try {
      for (const [relRaw, data] of files) {
        const rel = assertSafeRelativePluginPath(relRaw);
        const abs = resolve(stagingDir, rel);
        if (!abs.startsWith(resolve(stagingDir) + sep)) {
          throw new AiloraError('ERR_VALIDATION', `Plugin path escapes snapshot: "${relRaw}"`);
        }
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, data);
      }
      let hadTarget = false;
      if (existsSync(targetDir)) {
        if (lstatSync(targetDir).isSymbolicLink()) {
          throw new AiloraError('ERR_VALIDATION', 'Plugin snapshot directory cannot be a symlink');
        }
        renameSync(targetDir, backupDir);
        hadTarget = true;
      }
      try {
        renameSync(stagingDir, targetDir);
        if (hadTarget) rmSync(backupDir, { recursive: true, force: true });
      } catch (err) {
        if (hadTarget && existsSync(backupDir) && !existsSync(targetDir)) {
          try {
            renameSync(backupDir, targetDir);
          } catch {
            // Preserve original failure
          }
        }
        throw err;
      }
    } catch (err) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw err;
    }
  }

  private readSnapshotFiles(name: string): Map<string, Buffer> | null {
    const root = this.pluginRoot(name);
    if (!existsSync(root)) return null;
    const out = new Map<string, Buffer>();
    const walk = (dir: string, relDir: string): void => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (relDir === '' && ent.name === '.history') continue;
        const abs = join(dir, ent.name);
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const stat = lstatSync(abs);
        if (stat.isSymbolicLink()) {
          throw new AiloraError('ERR_VALIDATION', `Plugin snapshot contains symlink "${rel}"`);
        }
        if (stat.isDirectory()) {
          walk(abs, rel);
        } else if (stat.isFile()) {
          out.set(assertSafeRelativePluginPath(rel), readFileSync(abs));
        }
      }
    };
    walk(root, '');
    return out;
  }

  private historyRoot(name: string): string {
    return join(this.pluginRoot(name), '.history');
  }

  private historySnapshotDir(name: string, digest: string): string | null {
    if (!/^[a-f0-9]{64}$/.test(digest)) return null;
    const root = this.historyRoot(name);
    const target = resolve(root, digest);
    if (!target.startsWith(root + sep)) return null;
    return target;
  }

  private readHistoryFiles(name: string): Map<string, Buffer> {
    const out = new Map<string, Buffer>();
    const root = this.historyRoot(name);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return out;
    let total = 0;
    const MAX_HISTORY_TOTAL = 100 * 1024 * 1024;
    const walk = (dir: string, relDir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const abs = join(dir, ent.name);
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walk(abs, rel);
          continue;
        }
        if (!st.isFile() || st.size > 10 * 1024 * 1024) continue;
        if (total + st.size > MAX_HISTORY_TOTAL) continue;
        try {
          out.set(`.history/${rel}`, readFileSync(abs));
          total += st.size;
        } catch {
          // Skip unreadable history entries.
        }
      }
    };
    walk(root, '');
    return out;
  }

  private readHistorySnapshot(name: string, digest: string): Map<string, Buffer> | null {
    const dir = this.historySnapshotDir(name, digest);
    if (!dir || !existsSync(dir) || lstatSync(dir).isSymbolicLink()) return null;
    const out = new Map<string, Buffer>();
    const walk = (current: string, relDir: string): boolean => {
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const ent of entries) {
        const abs = join(current, ent.name);
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        let st;
        try {
          st = lstatSync(abs);
        } catch {
          return false;
        }
        if (st.isSymbolicLink()) return false;
        if (st.isDirectory()) {
          if (!walk(abs, rel)) return false;
          continue;
        }
        if (!st.isFile() || st.size > 10 * 1024 * 1024) return false;
        try {
          out.set(assertSafeRelativePluginPath(rel), readFileSync(abs));
        } catch {
          return false;
        }
      }
      return true;
    };
    return walk(dir, '') ? out : null;
  }

  private writeHistorySnapshot(
    name: string,
    digest: string,
    files: ReadonlyMap<string, Buffer>,
  ): boolean {
    const dir = this.historySnapshotDir(name, digest);
    if (!dir) return false;
    let tmp: string | null = null;
    try {
      const expected = new Map<string, Buffer>();
      for (const [relRaw, data] of files) {
        if (relRaw.startsWith('.history/')) continue;
        expected.set(assertSafeRelativePluginPath(relRaw), data);
      }
      const pluginRoot = this.pluginRoot(name);
      const pluginStat = lstatSync(pluginRoot);
      if (pluginStat.isSymbolicLink() || !pluginStat.isDirectory()) return false;
      const root = this.historyRoot(name);
      let rootStat;
      try {
        rootStat = lstatSync(root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
        mkdirSync(root);
        try {
          rootStat = lstatSync(root);
        } catch {
          return false;
        }
      }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      try {
        const existing = lstatSync(dir);
        if (existing.isSymbolicLink() || !existing.isDirectory()) return false;
        // A digest directory already present is only accepted when every expected file matches
        // byte-for-byte and no extra/symlinked/corrupt entry exists; never trust a same-named dir.
        const existingFiles = this.readHistorySnapshot(name, digest);
        if (!existingFiles || existingFiles.size !== expected.size) return false;
        for (const [rel, data] of expected) {
          const recorded = existingFiles.get(rel);
          if (!recorded || !recorded.equals(data)) return false;
        }
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      tmp = join(root, `.tmp-${digest}-${randomUUID().slice(0, 8)}`);
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: false });
      const tmpStat = lstatSync(tmp);
      if (tmpStat.isSymbolicLink() || !tmpStat.isDirectory()) return false;
      for (const [rel, data] of expected) {
        const abs = resolve(tmp, rel);
        if (!abs.startsWith(tmp + sep)) return false;
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, data);
      }
      try {
        const raced = lstatSync(dir);
        if (raced.isSymbolicLink() || !raced.isDirectory()) return false;
        // Another writer won the race; accept it only if its contents match byte-for-byte.
        const racedFiles = this.readHistorySnapshot(name, digest);
        if (!racedFiles || racedFiles.size !== expected.size) return false;
        for (const [rel, data] of expected) {
          const recorded = racedFiles.get(rel);
          if (!recorded || !recorded.equals(data)) return false;
        }
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      renameSync(tmp, dir);
      tmp = null;
      return true;
    } catch {
      return false;
    } finally {
      if (tmp) {
        try {
          rmSync(tmp, { recursive: true, force: true });
        } catch {
          // best-effort temp cleanup
        }
      }
    }
  }

  private pruneHistorySnapshots(name: string, keepDigests: readonly string[]): void {
    const root = this.historyRoot(name);
    if (!existsSync(root) || lstatSync(root).isSymbolicLink()) return;
    try {
      const keep = new Set(keepDigests.filter(Boolean));
      const entries = readdirSync(root, { withFileTypes: true })
        .filter((ent) => ent.isDirectory() && /^[a-f0-9]{64}$/.test(ent.name))
        .map((ent) => {
          const abs = join(root, ent.name);
          let mtime = 0;
          try {
            mtime = lstatSync(abs).mtimeMs;
          } catch {
            // ignore race
          }
          return { name: ent.name, abs, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
      const protectedDigests = new Set(keep);
      const remaining: string[] = [];
      for (const entry of entries) {
        if (protectedDigests.has(entry.name)) continue;
        remaining.push(entry.abs);
      }
      // Keep at most two history snapshots per plugin (referenced ones + newest unreferenced).
      const allowedExtra = Math.max(0, 2 - Math.min(2, keep.size));
      for (const abs of remaining.slice(allowedExtra)) {
        rmSync(abs, { recursive: true, force: true });
      }
    } catch {
      // Best-effort pruning.
    }
  }

  private upsertPluginRow(input: {
    readonly name: string;
    readonly displayName: string;
    readonly description: string;
    readonly version: string;
    readonly sourceType: PluginSourceType;
    readonly sourceRef: string | null;
    readonly archiveSha256: string | null;
    readonly manifestSha256: string;
    readonly enabled: boolean;
    readonly status: PluginStatus;
    readonly error?: Record<string, unknown> | undefined;
    readonly nowIso: string;
  }): void {
    const existing = this.db.prepare('SELECT * FROM plugins WHERE name = ?').get(input.name) as
      PluginRow | undefined;
    const errorJson = JSON.stringify(input.error ?? {});
    if (
      existing &&
      existing.display_name === input.displayName &&
      existing.description === input.description &&
      existing.version === input.version &&
      existing.source_type === input.sourceType &&
      existing.source_ref === input.sourceRef &&
      existing.archive_sha256 === input.archiveSha256 &&
      existing.manifest_sha256 === input.manifestSha256 &&
      existing.enabled === (input.enabled ? 1 : 0) &&
      existing.status === input.status &&
      existing.error_json === errorJson
    ) {
      return;
    }
    this.db
      .prepare(
        `INSERT INTO plugins (
           name, display_name, description, version, source_type, source_ref,
           archive_sha256, manifest_sha256, enabled, status, error_json,
           installed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           display_name = excluded.display_name,
           description = excluded.description,
           version = excluded.version,
           source_type = excluded.source_type,
           source_ref = excluded.source_ref,
           archive_sha256 = excluded.archive_sha256,
           manifest_sha256 = excluded.manifest_sha256,
           enabled = excluded.enabled,
           status = excluded.status,
           error_json = excluded.error_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.name,
        input.displayName,
        input.description,
        input.version,
        input.sourceType,
        input.sourceRef,
        input.archiveSha256,
        input.manifestSha256,
        input.enabled ? 1 : 0,
        input.status,
        JSON.stringify(input.error ?? {}),
        existing?.installed_at ?? input.nowIso,
        input.nowIso,
      );
  }

  private computePluginStatus(enabled: boolean, components: readonly ComponentRow[]): PluginStatus {
    if (!enabled) return 'disabled';
    if (components.length === 0) return 'ready';
    if (components.some((c) => c.status === 'quarantined')) return 'quarantined';
    if (components.some((c) => c.status === 'invalid')) return 'invalid';
    if (components.some((c) => c.status === 'needs_approval')) return 'needs_approval';
    if (components.some((c) => c.status === 'unavailable')) return 'unavailable';
    if (components.some((c) => c.status === 'ready')) return 'ready';
    if (components.some((c) => c.status === 'unsupported')) return 'unsupported';
    if (components.some((c) => c.status === 'disabled')) return 'disabled';
    return 'ready';
  }

  /** Seeds the read-only built-in plugin from bundled docs/skills. */
  ensureBuiltins(nowIso = new Date().toISOString()): void {
    this.ensureSchema();
    const slugs = scanSystemSkillSlugs();
    const builtinComponents: Array<Record<string, unknown>> = [];
    for (const slug of slugs) {
      const file = readSystemSkillFile(slug);
      if (!file) continue;
      const meta = parseSkillFrontmatter(file.content, slug);
      const scope = getSystemSkillAccessScope(slug);
      const digest = systemSkillDigest(slug, file.content);
      builtinComponents.push({
        plugin_name: BUILTIN_PLUGIN_NAME,
        component_type: 'skill',
        component_key: slug,
        source_path: `docs/skills/${slug}/SKILL.md`,
        display_name: meta.name || slug,
        digest,
        enabled: 1,
        status: 'ready',
        config_json: JSON.stringify({
          skill_slug: slug,
          skill_dir: slug,
          skill_name: meta.name,
          skill_description: meta.description,
          skill_sha256: sha256Hex(file.content),
          builtin: true,
          plugin_version: '1.0.0',
        }),
        allowed_tools_json: JSON.stringify(scope.allowed_tools),
        egress_domains_json: JSON.stringify(scope.egress_domains),
        vetting_status: 'verified',
        quarantine_reason: null,
        approval_state: 'not_required',
        approved_digest: null,
        approval_id: null,
        approved_at: null,
        error_json: '{}',
        usage_count: 0,
        success_count: 0,
        failure_count: 0,
        score: 1.0,
        last_used_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      });
    }
    const manifestSha = sha256Hex(
      canonicalJson(
        builtinComponents.map((c) => ({ key: c['component_key'], digest: c['digest'] })),
      ),
    );
    withImmediateTxIfNeeded(this.db, () => {
      const existingPlugin = this.db
        .prepare('SELECT name FROM plugins WHERE name = ?')
        .get(BUILTIN_PLUGIN_NAME) as { name: string } | undefined;
      const existingCompRows = existingPlugin
        ? (this.db
            .prepare(
              "SELECT * FROM plugin_components WHERE plugin_name = ? AND component_type = 'skill'",
            )
            .all(BUILTIN_PLUGIN_NAME) as unknown as ComponentRow[])
        : [];
      const existingByKey = new Map(existingCompRows.map((r) => [r.component_key, r]));
      this.upsertPluginRow({
        name: BUILTIN_PLUGIN_NAME,
        displayName: 'Ailora 内置技能',
        description: '随应用提供的只读技能（内置插件）',
        version: '1.0.0',
        sourceType: 'builtin',
        sourceRef: null,
        archiveSha256: null,
        manifestSha256: manifestSha,
        enabled: true,
        status: 'ready',
        nowIso,
      });
      const seen = new Set<string>();
      for (const comp of builtinComponents) {
        const key = String(comp['component_key']);
        seen.add(key);
        const existing = existingByKey.get(key);
        if (!existing) {
          this.db
            .prepare(
              `INSERT INTO plugin_components (
                 plugin_name, component_type, component_key, source_path, display_name, digest,
                 enabled, status, config_json, allowed_tools_json, egress_domains_json,
                 vetting_status, quarantine_reason, approval_state, approved_digest,
                 approval_id, approved_at, error_json, usage_count, success_count,
                 failure_count, score, last_used_at, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1.0, NULL, ?, ?)`,
            )
            .run(
              comp['plugin_name'] as string,
              comp['component_type'] as string,
              key,
              comp['source_path'] as string,
              comp['display_name'] as string,
              comp['digest'] as string,
              comp['enabled'] as number,
              comp['status'] as string,
              comp['config_json'] as string,
              comp['allowed_tools_json'] as string,
              comp['egress_domains_json'] as string,
              comp['vetting_status'] as string,
              null,
              comp['approval_state'] as string,
              null,
              null,
              null,
              '{}',
              nowIso,
              nowIso,
            );
        } else {
          const unchanged =
            existing.source_path === comp['source_path'] &&
            existing.display_name === comp['display_name'] &&
            existing.digest === comp['digest'] &&
            existing.config_json === comp['config_json'] &&
            existing.allowed_tools_json === comp['allowed_tools_json'] &&
            existing.egress_domains_json === comp['egress_domains_json'] &&
            existing.status === 'ready' &&
            existing.enabled === 1 &&
            existing.vetting_status === 'verified' &&
            existing.quarantine_reason === null &&
            existing.approval_state === 'not_required' &&
            existing.error_json === '{}';
          if (!unchanged) {
            this.db
              .prepare(
                `UPDATE plugin_components
                 SET source_path = ?, display_name = ?, digest = ?, config_json = ?,
                     allowed_tools_json = ?, egress_domains_json = ?, status = 'ready',
                     enabled = 1, vetting_status = 'verified', quarantine_reason = NULL,
                     approval_state = 'not_required', error_json = '{}', updated_at = ?
                 WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
              )
              .run(
                comp['source_path'] as string,
                comp['display_name'] as string,
                comp['digest'] as string,
                comp['config_json'] as string,
                comp['allowed_tools_json'] as string,
                comp['egress_domains_json'] as string,
                nowIso,
                BUILTIN_PLUGIN_NAME,
                key,
              );
          }
        }
      }
      for (const key of existingByKey.keys()) {
        if (!seen.has(key)) {
          this.db
            .prepare(
              "DELETE FROM plugin_components WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?",
            )
            .run(BUILTIN_PLUGIN_NAME, key);
        }
      }
    });
  }

  private uniquePluginName(seed: string, sourceType: PluginSourceType, sourceRef: string): string {
    const base = sanitizePluginNameSeed(seed, sourceType);
    const existing = this.db
      .prepare('SELECT source_type, source_ref FROM plugins WHERE name = ?')
      .get(base) as { source_type: string; source_ref: string | null } | undefined;
    if (!existing || (existing.source_type === sourceType && existing.source_ref === sourceRef)) {
      return base;
    }
    const suffix = sha256Hex(`${sourceType}:${sourceRef}:${seed}`).slice(0, 8);
    const candidate = `${base.slice(0, 55)}-${suffix}`;
    if (!PLUGIN_NAME_PATTERN.test(candidate)) {
      throw new AiloraError('ERR_VALIDATION', `Unable to derive valid plugin name from "${seed}"`);
    }
    return candidate;
  }

  private migrateLegacyMcp(nowIso: string): void {
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = this.db.prepare('SELECT * FROM mcp_servers ORDER BY created_at ASC').all() as Array<
        Record<string, unknown>
      >;
    } catch {
      return;
    }
    for (const row of rows) {
      const id = String(row['id']);
      const existing = this.db
        .prepare("SELECT name FROM plugins WHERE source_type = 'legacy-mcp' AND source_ref = ?")
        .get(id) as { name: string } | undefined;
      if (existing) continue;
      const policies = parseJson<Record<string, unknown>>(
        String(row['tool_policies_json'] ?? '{}'),
        {},
      );
      const allowlist = parseJson<string[]>(String(row['allowlist_json'] ?? '[]'), []);
      const transport = row['transport'] === 'stdio_sandbox' ? 'stdio_sandbox' : 'streamable_http';
      const endpoint = String(row['endpoint_or_cmd']);
      const pluginName = this.uniquePluginName(`legacy-mcp-${id}`, 'legacy-mcp', id);
      const authModeRaw = policies['auth_mode'];
      const authMode =
        authModeRaw === 'none' ||
        authModeRaw === 'oauth2_pkce' ||
        authModeRaw === 'surrogate_header'
          ? authModeRaw
          : 'none';
      const defaultRiskRaw = policies['default_risk_tier'];
      const defaultRisk =
        defaultRiskRaw === 'low' || defaultRiskRaw === 'medium' || defaultRiskRaw === 'high'
          ? defaultRiskRaw
          : 'medium';
      const elicitationPolicy =
        policies['elicitation_policy'] === 'deny' ? 'deny' : 'approval_gated';
      const credHandles = Array.isArray(policies['credential_handles'])
        ? policies['credential_handles'].map((v) => String(v))
        : undefined;
      const args = Array.isArray(policies['args'])
        ? policies['args'].map((v) => String(v))
        : undefined;
      const protocolVersion =
        typeof policies['protocol_version'] === 'string' ? policies['protocol_version'] : undefined;
      const oauth =
        policies['oauth'] && typeof policies['oauth'] === 'object'
          ? (policies['oauth'] as Record<string, unknown>)
          : undefined;
      const toolOverrides =
        policies['tool_overrides'] && typeof policies['tool_overrides'] === 'object'
          ? policies['tool_overrides']
          : undefined;
      const stateless = typeof policies['stateless'] === 'boolean' ? policies['stateless'] : true;
      const config: Record<string, unknown> = {
        id,
        name: String(row['name'] ?? id),
        transport,
        stateless,
        command_or_url: endpoint,
        manifest_sha256: String(row['manifest_sha256']),
        egress_allowlist: allowlist,
        auth_mode: authMode,
        elicitation_policy: elicitationPolicy,
        default_risk_tier: defaultRisk,
        ...(protocolVersion ? { protocol_version: protocolVersion } : {}),
        ...(args && args.length > 0 ? { args } : {}),
        ...(credHandles && credHandles.length > 0 ? { credential_handles: credHandles } : {}),
        ...(oauth ? { oauth } : {}),
        ...(toolOverrides ? { tool_overrides: toolOverrides } : {}),
        plugin_name: pluginName,
        component_key: id,
        plugin_version: '1.0.0',
        legacy: true,
        legacy_server_id: id,
      };
      const digest = computeMcpComponentDigest('1.0.0', mcpDigestInputFromConfig(id, config));
      const enabled = Number(row['enabled']) === 1;
      const nowRowIso = nowIso;
      const manifestFiles = new Map<string, Buffer>();
      manifestFiles.set(
        'plugin.json',
        Buffer.from(
          JSON.stringify({
            $schema: AGENT_PLUGIN_SCHEMA_URL,
            name: pluginName,
            version: '1.0.0',
            description: `Imported legacy MCP server ${String(row['name'] ?? id)}`,
            displayName: String(row['name'] ?? id),
          }),
        ),
      );
      const mcpEntry =
        transport === 'streamable_http'
          ? {
              type: 'streamable-http',
              url: endpoint,
              ...(allowlist.length > 0 ? { allowlist } : {}),
            }
          : {
              type: 'stdio',
              command: endpoint,
              ...(args && args.length > 0 ? { args } : {}),
            };
      manifestFiles.set(
        'mcp.json',
        Buffer.from(JSON.stringify({ mcpServers: { [id]: mcpEntry } })),
      );
      this.writeSnapshotFiles(pluginName, manifestFiles);
      withImmediateTxIfNeeded(this.db, () => {
        const enabledFlag = enabled ? 1 : 0;
        const status: PluginStatus = enabled ? 'ready' : 'disabled';
        this.upsertPluginRow({
          name: pluginName,
          displayName: String(row['name'] ?? id),
          description: `从旧版 MCP 配置迁移（${transport}）`,
          version: '1.0.0',
          sourceType: 'legacy-mcp',
          sourceRef: id,
          archiveSha256: null,
          manifestSha256: String(row['manifest_sha256']),
          enabled,
          status,
          nowIso: nowRowIso,
        });
        this.db
          .prepare(
            `INSERT OR REPLACE INTO plugin_components (
               plugin_name, component_type, component_key, source_path, display_name, digest,
               enabled, status, config_json, allowed_tools_json, egress_domains_json,
               vetting_status, quarantine_reason, approval_state, approved_digest,
               approval_id, approved_at, error_json, usage_count, success_count,
               failure_count, score, last_used_at, created_at, updated_at
             ) VALUES (?, 'mcp', ?, ?, ?, ?, ?, ?, ?, '[]', ?, NULL, NULL, 'approved', ?, 'legacy-migration', ?, '{}', 0, 0, 0, 1.0, NULL, ?, ?)`,
          )
          .run(
            pluginName,
            id,
            `mcp.json#mcpServers.${id}`,
            String(row['name'] ?? id),
            digest,
            enabledFlag,
            enabled ? 'ready' : 'disabled',
            JSON.stringify(config),
            JSON.stringify(allowlist),
            digest,
            nowRowIso,
            String(row['created_at'] ?? nowRowIso),
            nowRowIso,
          );
        appendAuditLog(this.db, {
          actor: 'system:plugin-migration',
          plane: 'db',
          action: 'plugin.migrated_mcp',
          targetRef: pluginName,
          metadata: { legacy_id: id, transport },
          timestamp: nowRowIso,
        });
      });
    }
  }

  private buildLegacySkillFiles(input: {
    readonly pluginName: string;
    readonly slug: string;
    readonly content: string;
    readonly allowedTools: readonly string[];
    readonly egressDomains: readonly string[];
    readonly displayName: string;
    readonly description: string;
  }): Map<string, Buffer> {
    const files = new Map<string, Buffer>();
    files.set(
      'plugin.json',
      Buffer.from(
        JSON.stringify({
          $schema: AGENT_PLUGIN_SCHEMA_URL,
          name: input.pluginName,
          version: '1.0.0',
          description: input.description,
          displayName: input.displayName,
        }),
      ),
    );
    files.set(`skills/${input.slug}/SKILL.md`, Buffer.from(input.content, 'utf8'));
    files.set(
      'com.ailora/scopes.json',
      Buffer.from(
        JSON.stringify({
          [input.slug]: {
            allowed_tools: input.allowedTools,
            egress_domains: input.egressDomains,
          },
        }),
      ),
    );
    return files;
  }

  private migrateLegacySkills(nowIso: string): void {
    const customRoot = join(this.dataDir, 'workspace', 'custom-skills');
    if (!existsSync(customRoot)) return;
    let entries: string[] = [];
    try {
      entries = readdirSync(customRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
    } catch {
      return;
    }
    for (const slug of entries) {
      if (!SKILL_SLUG_RE.test(slug)) continue;
      const skillPath = join(customRoot, slug, 'SKILL.md');
      if (!existsSync(skillPath)) continue;
      const already = this.db
        .prepare(
          `SELECT p.name FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
           WHERE c.component_type = 'skill' AND c.component_key = ? AND p.source_type <> 'builtin'
           LIMIT 1`,
        )
        .get(slug) as { name: string } | undefined;
      if (already) continue;
      let content = '';
      try {
        const st = lstatSync(skillPath);
        if (!st.isFile() || st.isSymbolicLink() || st.size > 128 * 1024) continue;
        content = readFileSync(skillPath, 'utf8');
      } catch {
        continue;
      }
      const registryRow = this.db
        .prepare('SELECT * FROM skill_registry WHERE slug = ?')
        .get(slug) as
        | {
            name: string;
            description: string;
            source: string;
            status: string;
            allowed_tools_json: string;
            egress_domains_json: string;
            usage_count: number;
            success_count: number;
            failure_count: number;
            score: number;
            last_used_at: string | null;
            quarantine_reason: string | null;
          }
        | undefined;
      if (registryRow?.source === 'system') continue;
      const front = parseSkillFrontmatter(content, slug);
      let manifest: Record<string, unknown> | null = null;
      try {
        const manifestPath = join(customRoot, slug, 'manifest.json');
        if (existsSync(manifestPath)) {
          manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        }
      } catch {
        manifest = null;
      }
      const regTools = parseJson<string[]>(registryRow?.allowed_tools_json ?? '[]', []);
      const manifestTools = Array.isArray(manifest?.['allowed_tools'])
        ? (manifest!['allowed_tools'] as unknown[]).filter(
            (v): v is string => typeof v === 'string',
          )
        : [];
      const allowedTools =
        manifestTools.length > 0 ? manifestTools : regTools.length > 0 ? regTools : ['read'];
      const regDomains = parseJson<string[]>(registryRow?.egress_domains_json ?? '[]', []);
      const manifestDomains = Array.isArray(manifest?.['egress_domains'])
        ? (manifest!['egress_domains'] as unknown[]).filter(
            (v): v is string => typeof v === 'string',
          )
        : [];
      const egressDomains = manifestDomains.length > 0 ? manifestDomains : regDomains;
      const computedSha = sha256Hex(content);
      let quarantineReason: string | null = null;
      if (!manifest) {
        quarantineReason = 'manifest_missing';
      } else if (manifest['sha256'] !== computedSha) {
        quarantineReason = 'sha256_mismatch';
      } else if (manifest['vetting_status'] !== 'verified') {
        quarantineReason = 'manifest_not_verified';
      }
      if (
        !Array.isArray(allowedTools) ||
        allowedTools.length === 0 ||
        allowedTools.some((t) => typeof t !== 'string' || t.trim() === '*' || t.trim().length < 2)
      ) {
        quarantineReason = quarantineReason ?? 'invalid_allowed_tools';
      }
      if (egressDomains.some((d) => d.trim() === '*')) {
        quarantineReason = quarantineReason ?? 'wildcard_egress_domain';
      }
      if (findDangerousSkillPatterns(content).length > 0) {
        quarantineReason = quarantineReason ?? 'unsafe_skill_pattern';
      }
      const pluginName = this.uniquePluginName(`legacy-skill-${slug}`, 'legacy-skill', slug);
      const displayName = String(manifest?.['name'] ?? front.name ?? registryRow?.name ?? slug);
      const description = String(
        manifest?.['description'] ?? front.description ?? registryRow?.description ?? '',
      ).slice(0, 1000);
      const files = this.buildLegacySkillFiles({
        pluginName,
        slug,
        content,
        allowedTools,
        egressDomains,
        displayName,
        description,
      });
      let parsed: ParsedPluginPackage;
      try {
        parsed = parsePluginFiles(files);
      } catch {
        continue;
      }
      const comp = parsed.components.find((c) => c.componentType === 'skill');
      if (!comp) continue;
      const broaderScope =
        allowedTools.some((t) => !DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS.includes(t)) ||
        egressDomains.length > 0;
      const legacyStatus = registryRow?.status ?? 'active';
      let status: PluginComponentStatus;
      let approvalState: PluginApprovalState;
      let vettingStatus: 'verified' | 'untrusted_quarantined' | null = 'verified';
      if (quarantineReason || legacyStatus === 'quarantined' || comp.status === 'quarantined') {
        status = 'quarantined';
        approvalState = 'not_required';
        vettingStatus = 'untrusted_quarantined';
        quarantineReason = quarantineReason ?? comp.quarantineReason ?? 'legacy_quarantined';
      } else if (legacyStatus === 'deprecated' || legacyStatus === 'candidate') {
        status = 'disabled';
        approvalState = broaderScope ? 'approved' : 'not_required';
      } else {
        status = 'ready';
        approvalState = broaderScope ? 'approved' : 'not_required';
      }
      const config = {
        ...comp.config,
        skill_dir: slug,
        skill_slug: slug,
        skill_name: displayName,
        skill_description: description,
        skill_sha256: computedSha,
        legacy: true,
        plugin_version: '1.0.0',
      };
      const normalizedLegacyTools = [...comp.allowedTools];
      const normalizedLegacyDomains = [...comp.egressDomains];
      this.writeSnapshotFiles(pluginName, files);
      withImmediateTxIfNeeded(this.db, () => {
        this.upsertPluginRow({
          name: pluginName,
          displayName,
          description,
          version: '1.0.0',
          sourceType: 'legacy-skill',
          sourceRef: slug,
          archiveSha256: null,
          manifestSha256: parsed.manifestSha256,
          enabled: true,
          status:
            status === 'quarantined' ? 'quarantined' : status === 'disabled' ? 'disabled' : 'ready',
          nowIso,
        });
        this.db
          .prepare(
            `INSERT OR REPLACE INTO plugin_components (
               plugin_name, component_type, component_key, source_path, display_name, digest,
               enabled, status, config_json, allowed_tools_json, egress_domains_json,
               vetting_status, quarantine_reason, approval_state, approved_digest,
               approval_id, approved_at, error_json, usage_count, success_count,
               failure_count, score, last_used_at, created_at, updated_at
             ) VALUES (?, 'skill', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            pluginName,
            slug,
            `skills/${slug}/SKILL.md`,
            displayName,
            comp.digest,
            status === 'disabled' ? 0 : 1,
            status,
            JSON.stringify(config),
            JSON.stringify(normalizedLegacyTools),
            JSON.stringify(normalizedLegacyDomains),
            vettingStatus,
            quarantineReason,
            approvalState,
            approvalState === 'approved' ? comp.digest : null,
            approvalState === 'approved' ? 'legacy-migration' : null,
            approvalState === 'approved' ? nowIso : null,
            quarantineReason ? JSON.stringify({ reason: quarantineReason }) : '{}',
            registryRow?.usage_count ?? 0,
            registryRow?.success_count ?? 0,
            registryRow?.failure_count ?? 0,
            registryRow?.score ?? 1.0,
            registryRow?.last_used_at ?? null,
            nowIso,
            nowIso,
          );
        appendAuditLog(this.db, {
          actor: 'system:plugin-migration',
          plane: 'db',
          action: 'plugin.migrated_skill',
          targetRef: pluginName,
          metadata: { legacy_slug: slug, status },
          timestamp: nowIso,
        });
      });
    }
  }

  private cleanupStaleStaging(nowMs: number): void {
    try {
      const root = this.stagingRoot();
      if (!existsSync(root)) return;
      for (const ent of readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const abs = join(root, ent.name);
        try {
          const st = lstatSync(abs);
          if (st.isSymbolicLink()) continue;
          if (nowMs - st.mtimeMs > STAGED_IMPORT_TTL_MS) {
            rmSync(abs, { recursive: true, force: true });
          }
        } catch {
          // Ignore races with concurrent confirm/cancel.
        }
      }
    } catch {
      // Staging cleanup is best-effort.
    }
  }

  private expireStalePluginCards(nowIso: string): void {
    try {
      const nowMs = Date.parse(nowIso);
      const stale = this.db
        .prepare(
          `SELECT id, message_id FROM interaction_cards
           WHERE card_kind IN ('plugin_setup', 'plugin_component_approval')
             AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .all(nowIso) as Array<{ id: string; message_id: string }>;
      if (stale.length === 0) return;
      withImmediateTxIfNeeded(this.db, () => {
        for (const card of stale) {
          this.db
            .prepare(
              `UPDATE interaction_cards SET status = 'expired', resolved_at = ?, updated_at = ?
               WHERE id = ? AND status = 'pending'`,
            )
            .run(nowIso, nowIso, card.id);
          const msg = this.db
            .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
            .get(card.message_id) as { content_json: string } | undefined;
          if (msg) {
            try {
              const parsed = JSON.parse(msg.content_json) as Record<string, unknown>;
              this.db
                .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
                .run(JSON.stringify({ ...parsed, status: 'expired' }), card.message_id);
            } catch {
              // Preserve malformed legacy card payloads.
            }
          }
        }
      });
      void nowMs;
    } catch {
      // Card expiry cleanup is best-effort.
    }
  }

  /**
   * Idempotently seeds built-ins and migrates legacy `mcp_servers` / `custom-skills` /
   * `skill_registry` data into the unified plugins tables (single source of truth).
   */
  ensureMigrated(nowIso = new Date().toISOString()): void {
    if (MIGRATED_DBS.has(this.db)) return;
    this.ensureSchema();
    this.ensureBuiltins(nowIso);
    let legacyDone = false;
    try {
      const marker = this.db
        .prepare('SELECT value FROM system_meta WHERE key = ?')
        .get(LEGACY_MIGRATION_META_KEY) as { value: string } | undefined;
      legacyDone = Boolean(marker?.value);
    } catch {
      legacyDone = false;
    }
    if (!legacyDone) {
      this.migrateLegacyMcp(nowIso);
      this.migrateLegacySkills(nowIso);
      withImmediateTxIfNeeded(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(LEGACY_MIGRATION_META_KEY, nowIso, nowIso);
      });
    }
    this.cleanupStaleStaging(Date.parse(nowIso));
    this.expireStalePluginCards(nowIso);
    MIGRATED_DBS.add(this.db);
  }

  /** Test/admin helper to clear the process-level migration shortcut after wiping legacy data. */
  static resetMigrationCacheForTests(db: DatabaseSync): void {
    MIGRATED_DBS.delete(db);
  }

  listPlugins(): readonly PluginDetail[] {
    this.ensureMigrated();
    return this.readPluginDetails();
  }

  /** Strictly read-only listing for GET routes; never initializes schema or legacy data. */
  listPluginsReadOnly(): readonly PluginDetail[] {
    try {
      return this.readPluginDetails();
    } catch {
      return [];
    }
  }

  private readPluginDetails(): readonly PluginDetail[] {
    const plugins = this.db
      .prepare("SELECT * FROM plugins ORDER BY source_type = 'builtin' DESC, display_name ASC")
      .all() as unknown as PluginRow[];
    const comps = this.db
      .prepare('SELECT * FROM plugin_components ORDER BY component_type ASC, component_key ASC')
      .all() as unknown as ComponentRow[];
    const byPlugin = new Map<string, ComponentRow[]>();
    for (const comp of comps) {
      const list = byPlugin.get(comp.plugin_name) ?? [];
      list.push(comp);
      byPlugin.set(comp.plugin_name, list);
    }
    return plugins.map((p) => this.mapPluginDetail(p, byPlugin.get(p.name) ?? []));
  }

  private mapPluginDetail(p: PluginRow, comps: readonly ComponentRow[]): PluginDetail {
    return {
      name: p.name,
      display_name: p.display_name,
      description: p.description,
      version: p.version,
      source_type: p.source_type,
      source_ref: p.source_ref,
      archive_sha256: p.archive_sha256,
      manifest_sha256: p.manifest_sha256,
      enabled: p.enabled === 1,
      status: isPluginStatus(p.status) ? p.status : 'error',
      error: parseJson<Record<string, unknown>>(p.error_json, {}),
      installed_at: p.installed_at,
      updated_at: p.updated_at,
      built_in: p.source_type === 'builtin',
      components: comps.map((comp) => {
        const record = rowToComponent(comp);
        const rollbackAvailable = Boolean(
          record.previous_approved_digest &&
          this.historySnapshotDir(p.name, record.previous_approved_digest) &&
          existsSync(this.historySnapshotDir(p.name, record.previous_approved_digest)!),
        );
        return { ...record, rollback_available: rollbackAvailable };
      }),
    };
  }

  getPlugin(name: string): PluginDetail | null {
    this.ensureMigrated();
    const row = this.db.prepare('SELECT * FROM plugins WHERE name = ?').get(name) as
      PluginRow | undefined;
    if (!row) return null;
    const comps = this.db
      .prepare(
        'SELECT * FROM plugin_components WHERE plugin_name = ? ORDER BY component_type ASC, component_key ASC',
      )
      .all(name) as unknown as ComponentRow[];
    return this.mapPluginDetail(row, comps);
  }

  requirePlugin(name: string): PluginDetail {
    const plugin = this.getPlugin(name);
    if (!plugin) throw new AiloraError('ERR_NOT_FOUND', `Plugin "${name}" not found`);
    return plugin;
  }

  private getComponentRow(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
  ): ComponentRow {
    const row = this.db
      .prepare(
        'SELECT * FROM plugin_components WHERE plugin_name = ? AND component_type = ? AND component_key = ?',
      )
      .get(pluginName, componentType, key) as ComponentRow | undefined;
    if (!row) {
      throw new AiloraError('ERR_NOT_FOUND', `Plugin component "${pluginName}/${key}" not found`);
    }
    return row;
  }

  private refreshPluginStatus(pluginName: string, nowIso: string): void {
    const plugin = this.db.prepare('SELECT enabled FROM plugins WHERE name = ?').get(pluginName) as
      { enabled: number } | undefined;
    if (!plugin) return;
    const comps = this.db
      .prepare('SELECT * FROM plugin_components WHERE plugin_name = ?')
      .all(pluginName) as unknown as ComponentRow[];
    const status = this.computePluginStatus(plugin.enabled === 1, comps);
    this.db
      .prepare('UPDATE plugins SET status = ?, updated_at = ? WHERE name = ?')
      .run(status, nowIso, pluginName);
  }

  private upsertParsedComponents(
    pluginName: string,
    pluginVersion: string,
    parsed: ParsedPluginPackage,
    nowIso: string,
    existingByKey: Map<string, ComponentRow>,
    options?: {
      readonly preserveApprovals?: boolean | undefined;
      readonly usageFromLegacy?: boolean | undefined;
      readonly previousApprovedByKey?:
        ReadonlyMap<string, { readonly digest: string; readonly at: string }> | undefined;
    },
  ): void {
    const seen = new Set<string>();
    for (const comp of parsed.components) {
      const keyId = `${comp.componentType}:${comp.componentKey}`;
      seen.add(keyId);
      const prev = existingByKey.get(keyId);
      const sameDigest = prev !== undefined && prev.digest === comp.digest;
      let approvalState = comp.approvalState;
      let approvalId: string | null = null;
      let approvedAt: string | null = null;
      let approvedDigest: string | null = null;
      let status = comp.status;
      let enabled = comp.enabled;
      if (options?.preserveApprovals && prev && sameDigest) {
        const prevApproval = isApprovalState(prev.approval_state)
          ? prev.approval_state
          : 'not_required';
        approvalState = comp.approvalState === 'not_required' ? 'not_required' : prevApproval;
        if (
          prev.status === 'quarantined' &&
          prev.vetting_status === 'verified' &&
          prev.quarantine_reason === 'consecutive_failures_3'
        ) {
          status = 'quarantined';
          enabled = false;
        } else if (comp.status === 'invalid' || comp.status === 'unsupported') {
          // Reinstalling the same digest never launders invalid/unsupported components into
          // disabled/ready; they must keep blocking until the package itself is fixed.
          status = comp.status;
          enabled = false;
          approvalState = comp.approvalState;
          approvalId = null;
          approvedAt = null;
          approvedDigest = null;
        } else if (comp.approvalState === 'not_required') {
          enabled = prev.enabled === 1;
          status =
            comp.status === 'quarantined' ? 'quarantined' : enabled ? comp.status : 'disabled';
        } else {
          if (prevApproval === 'approved' && prev.approved_digest === comp.digest) {
            approvalId = prev.approval_id;
            approvedAt = prev.approved_at;
            approvedDigest = prev.approved_digest;
            status = prev.enabled === 1 ? 'ready' : 'disabled';
            enabled = prev.enabled === 1;
          } else if (prevApproval === 'revoked') {
            status =
              comp.status === 'quarantined'
                ? 'quarantined'
                : prev.enabled === 1
                  ? 'needs_approval'
                  : 'disabled';
            enabled = prev.enabled === 1;
          } else if (prevApproval === 'pending') {
            status =
              comp.status === 'quarantined'
                ? 'quarantined'
                : prev.enabled === 1
                  ? 'needs_approval'
                  : 'disabled';
            enabled = prev.enabled === 1;
          } else if (prevApproval === 'approved') {
            status = comp.status === 'quarantined' ? 'quarantined' : comp.status;
          }
        }
      }
      if (
        comp.componentType === 'mcp' &&
        status !== 'needs_approval' &&
        status !== 'invalid' &&
        status !== 'unsupported'
      ) {
        if (approvalState === 'approved' && approvedDigest === comp.digest) {
          status = enabled ? 'ready' : 'disabled';
        } else if (comp.status === 'needs_approval' && !options?.preserveApprovals) {
          status = 'needs_approval';
          approvalState = 'pending';
        }
      }
      if (comp.componentType === 'skill') {
        const broader = Boolean(comp.config['broader_scope']);
        if (broader && comp.status !== 'quarantined' && comp.status !== 'invalid') {
          if (approvalState === 'approved' && approvedDigest === comp.digest) {
            status = enabled ? 'ready' : 'disabled';
          } else if (!options?.preserveApprovals) {
            approvalState = 'pending';
            status = enabled ? 'needs_approval' : 'disabled';
          }
        }
      }
      const config =
        comp.componentType === 'skill'
          ? {
              ...comp.config,
              skill_sha256:
                comp.config['skill_sha256'] ??
                (() => {
                  const dir = String(comp.config['skill_dir'] ?? comp.componentKey);
                  const bytes = parsed.files.get(`skills/${dir}/SKILL.md`);
                  return bytes ? sha256Hex(bytes) : undefined;
                })(),
            }
          : comp.config;
      const previousFromUpdate = options?.previousApprovedByKey?.get(keyId);
      const previousDigest = previousFromUpdate
        ? previousFromUpdate.digest
        : sameDigest && prev
          ? prev.previous_approved_digest
          : null;
      const previousAt = previousFromUpdate
        ? previousFromUpdate.at
        : sameDigest && prev
          ? prev.previous_approved_at
          : null;
      const nextTrialStatus = sameDigest && prev ? prev.trial_status : null;
      const nextTrialResultJson = sameDigest && prev ? prev.trial_result_json : '{}';
      const nextConsecutiveFailures = sameDigest && prev ? prev.consecutive_failures : 0;
      const row = componentRowFromParsed(pluginName, pluginVersion, comp, nowIso, {
        approvalState,
        approvalId,
        approvedAt,
        approvedDigest,
        status,
        enabled,
        configPatch: config,
      });
      if (prev) {
        this.db
          .prepare(
            `UPDATE plugin_components SET
               source_path = ?, display_name = ?, digest = ?, enabled = ?, status = ?,
               config_json = ?, allowed_tools_json = ?, egress_domains_json = ?,
               vetting_status = ?, quarantine_reason = ?, approval_state = ?,
               approved_digest = ?, approval_id = ?, approved_at = ?, error_json = ?,
               previous_approved_digest = ?, previous_approved_at = ?,
               trial_status = ?, trial_result_json = ?, consecutive_failures = ?,
               updated_at = ?
             WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
          )
          .run(
            row['source_path'] as string,
            row['display_name'] as string,
            row['digest'] as string,
            row['enabled'] as number,
            row['status'] as string,
            row['config_json'] as string,
            row['allowed_tools_json'] as string,
            row['egress_domains_json'] as string,
            row['vetting_status'] as string | null,
            row['quarantine_reason'] as string | null,
            row['approval_state'] as string,
            row['approved_digest'] as string | null,
            row['approval_id'] as string | null,
            row['approved_at'] as string | null,
            row['error_json'] as string,
            previousDigest,
            previousAt,
            nextTrialStatus,
            nextTrialResultJson,
            nextConsecutiveFailures,
            nowIso,
            pluginName,
            comp.componentType,
            comp.componentKey,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO plugin_components (
               plugin_name, component_type, component_key, source_path, display_name, digest,
               enabled, status, config_json, allowed_tools_json, egress_domains_json,
               vetting_status, quarantine_reason, approval_state, approved_digest,
               approval_id, approved_at, error_json, usage_count, success_count,
               failure_count, score, last_used_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1.0, NULL, ?, ?)`,
          )
          .run(
            row['plugin_name'] as string,
            row['component_type'] as string,
            row['component_key'] as string,
            row['source_path'] as string,
            row['display_name'] as string,
            row['digest'] as string,
            row['enabled'] as number,
            row['status'] as string,
            row['config_json'] as string,
            row['allowed_tools_json'] as string,
            row['egress_domains_json'] as string,
            row['vetting_status'] as string | null,
            row['quarantine_reason'] as string | null,
            row['approval_state'] as string,
            row['approved_digest'] as string | null,
            row['approval_id'] as string | null,
            row['approved_at'] as string | null,
            row['error_json'] as string,
            nowIso,
            nowIso,
          );
      }
    }
    for (const [keyId, prev] of existingByKey) {
      if (seen.has(keyId)) continue;
      this.db
        .prepare(
          'DELETE FROM plugin_components WHERE plugin_name = ? AND component_type = ? AND component_key = ?',
        )
        .run(pluginName, prev.component_type, prev.component_key);
    }
  }

  private commitPackage(
    parsed: ParsedPluginPackage,
    meta: {
      readonly sourceType: PluginSourceType;
      readonly sourceRef: string | null;
      readonly archiveSha256?: string | null | undefined;
    },
    actor: string,
    nowIso: string,
  ): PluginDetail {
    if (parsed.manifest.name === BUILTIN_PLUGIN_NAME) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin name is reserved');
    }
    const existing = this.db
      .prepare('SELECT * FROM plugins WHERE name = ?')
      .get(parsed.manifest.name) as PluginRow | undefined;
    if (existing?.source_type === 'builtin') {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugins are read-only');
    }
    const existingCompRows = existing
      ? (this.db
          .prepare('SELECT * FROM plugin_components WHERE plugin_name = ?')
          .all(parsed.manifest.name) as unknown as ComponentRow[])
      : [];
    const existingByKey = new Map<string, ComponentRow>();
    for (const row of existingCompRows) {
      existingByKey.set(`${row.component_type}:${row.component_key}`, row);
    }
    const existingFiles = existing ? this.readSnapshotFiles(parsed.manifest.name) : null;
    const previousApprovedByKey = new Map<
      string,
      { readonly digest: string; readonly at: string }
    >();
    const keepHistoryDigests: string[] = [];
    if (existing && existingFiles) {
      for (const row of existingCompRows) {
        const keyId = `${row.component_type}:${row.component_key}`;
        if (row.approval_state === 'approved' && row.previous_approved_digest) {
          keepHistoryDigests.push(row.previous_approved_digest);
        }
        const approvedDigest =
          row.approval_state === 'approved' && row.approved_digest ? row.approved_digest : null;
        if (!approvedDigest) continue;
        const nextComp = parsed.components.find(
          (comp) =>
            comp.componentType === row.component_type && comp.componentKey === row.component_key,
        );
        if (nextComp && nextComp.digest === approvedDigest) continue;
        if (this.writeHistorySnapshot(parsed.manifest.name, approvedDigest, existingFiles)) {
          previousApprovedByKey.set(keyId, {
            digest: approvedDigest,
            at: row.approved_at ?? nowIso,
          });
          keepHistoryDigests.push(approvedDigest);
        }
      }
    }
    if (existing) this.pruneHistorySnapshots(parsed.manifest.name, keepHistoryDigests);
    const filesForStaging = new Map<string, Buffer>(parsed.files);
    const refreshedHistory = existing
      ? this.readHistoryFiles(parsed.manifest.name)
      : new Map<string, Buffer>();
    for (const [rel, data] of refreshedHistory) {
      filesForStaging.set(rel, data);
    }
    const stagedSnapshot = this.stageSnapshotFiles(parsed.manifest.name, filesForStaging);
    let snapshotActivated = false;
    try {
      withImmediateTxIfNeeded(this.db, () => {
        const enabled = existing ? existing.enabled === 1 : true;
        this.upsertPluginRow({
          name: parsed.manifest.name,
          displayName: parsed.displayName,
          description: parsed.description,
          version: parsed.version,
          sourceType: meta.sourceType,
          sourceRef: meta.sourceRef,
          archiveSha256: meta.archiveSha256 ?? parsed.archiveSha256,
          manifestSha256: parsed.manifestSha256,
          enabled,
          status: 'ready',
          error: parsed.warnings.length > 0 ? { warnings: parsed.warnings } : {},
          nowIso,
        });
        this.upsertParsedComponents(
          parsed.manifest.name,
          parsed.version,
          parsed,
          nowIso,
          existingByKey,
          {
            preserveApprovals: Boolean(existing),
            ...(previousApprovedByKey.size > 0 ? { previousApprovedByKey } : {}),
          },
        );
        this.refreshPluginStatus(parsed.manifest.name, nowIso);
        appendAuditLog(this.db, {
          actor,
          plane: 'capabilities',
          action: existing ? 'plugin.updated' : 'plugin.installed',
          targetRef: parsed.manifest.name,
          metadata: {
            source_type: meta.sourceType,
            source_ref: meta.sourceRef,
            archive_sha256: meta.archiveSha256 ?? parsed.archiveSha256,
            manifest_sha256: parsed.manifestSha256,
            components: parsed.components.map((c) => ({
              type: c.componentType,
              key: c.componentKey,
              status: c.status,
              approval_state: c.approvalState,
            })),
          },
          timestamp: nowIso,
        });
        appendEventLog(this.db, {
          eventType: 'settings.updated',
          entityType: 'plugin',
          entityId: parsed.manifest.name,
          payload: { plugin_name: parsed.manifest.name, status: 'installed' },
          createdAt: nowIso,
        });
        const activated = this.activateStagedSnapshot(stagedSnapshot);
        snapshotActivated = true;
        onImmediateTxRollback(this.db, () => this.rollbackActivatedSnapshot(activated));
        onImmediateTxCommit(this.db, () => {
          if (activated.hadTarget && existsSync(activated.backupDir)) {
            rmSync(activated.backupDir, { recursive: true, force: true });
          }
        });
      });
    } catch (err) {
      if (!snapshotActivated) {
        rmSync(stagedSnapshot.stagingDir, { recursive: true, force: true });
      }
      throw err;
    }
    return this.requirePlugin(parsed.manifest.name);
  }

  private previewFromParsed(parsed: ParsedPluginPackage): ReadonlyArray<Record<string, unknown>> {
    return parsed.components.map((c) => ({
      component_type: c.componentType,
      component_key: c.componentKey,
      display_name: c.displayName,
      source_path: c.sourcePath,
      digest: c.digest,
      enabled: c.enabled,
      status: c.status,
      approval_state: c.approvalState,
      allowed_tools: [...c.allowedTools],
      egress_domains: [...c.egressDomains],
      vetting_status: c.vettingStatus,
      quarantine_reason: c.quarantineReason,
      error: c.error,
      config: c.config,
    }));
  }

  stageFiles(
    files: ReadonlyMap<string, Buffer>,
    meta: {
      readonly sourceType: PluginSourceType;
      readonly sourceRef: string | null;
      readonly archiveSha256?: string | undefined;
    },
    nowIso = new Date().toISOString(),
  ): PluginStagePreview {
    this.ensureSchema();
    const parsed = parsePluginFiles(files, { archiveSha256: meta.archiveSha256 });
    if (parsed.manifest.name === BUILTIN_PLUGIN_NAME) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin name is reserved');
    }
    const ticketId = `plt_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const stageDir = join(this.stagingRoot(), ticketId);
    rmSync(stageDir, { recursive: true, force: true });
    mkdirSync(stageDir, { recursive: true });
    secureDir(stageDir);
    for (const [relRaw, bytes] of files) {
      const rel = assertSafeRelativePluginPath(relRaw);
      const abs = resolve(stageDir, 'files', rel);
      const base = resolve(stageDir, 'files');
      if (!abs.startsWith(base + sep)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Staged plugin path escapes directory: "${relRaw}"`,
        );
      }
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, bytes);
    }
    const archiveSha = meta.archiveSha256 ?? parsed.archiveSha256;
    const stageMeta: StagedImportMeta = {
      ticket_id: ticketId,
      source_type: meta.sourceType,
      source_ref: meta.sourceRef,
      archive_sha256: archiveSha,
      created_at: nowIso,
    };
    writeFileSync(join(stageDir, 'meta.json'), JSON.stringify(stageMeta, null, 2));
    return {
      ticket_id: ticketId,
      plugin_name: parsed.manifest.name,
      display_name: parsed.displayName,
      version: parsed.version,
      description: parsed.description,
      source_type: meta.sourceType,
      source_ref: meta.sourceRef,
      archive_sha256: archiveSha,
      manifest_sha256: parsed.manifestSha256,
      warnings: parsed.warnings,
      components: this.previewFromParsed(parsed),
      requires_confirmation: true,
    };
  }

  stageArchive(
    zipBuffer: Buffer,
    meta: {
      readonly sourceType: PluginSourceType;
      readonly sourceRef: string | null;
      readonly archiveSha256?: string | undefined;
    },
  ): PluginStagePreview {
    const { files, archiveSha256 } = readPluginArchiveToFiles(zipBuffer);
    return this.stageFiles(files, {
      sourceType: meta.sourceType,
      sourceRef: meta.sourceRef,
      archiveSha256: meta.archiveSha256 ?? archiveSha256,
    });
  }

  stageDirectory(
    directoryPath: string,
    sourceType: PluginSourceType = 'directory',
  ): PluginStagePreview {
    const files = readPluginDirectoryToFiles(directoryPath);
    return this.stageFiles(files, {
      sourceType,
      sourceRef: directoryPath,
      archiveSha256: undefined,
    });
  }

  private loadStagedImport(ticketId: string): {
    readonly meta: StagedImportMeta;
    readonly files: Map<string, Buffer>;
  } {
    if (!/^plt_[a-zA-Z0-9]{6,32}$/.test(ticketId)) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid plugin confirmation ticket');
    }
    const stageDir = join(this.stagingRoot(), ticketId);
    const metaPath = join(stageDir, 'meta.json');
    if (!existsSync(metaPath)) {
      throw new AiloraError('ERR_NOT_FOUND', `Plugin import ticket "${ticketId}" not found`);
    }
    let meta: StagedImportMeta;
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8')) as StagedImportMeta;
    } catch {
      throw new AiloraError('ERR_VALIDATION', 'Invalid plugin import staging metadata');
    }
    const filesRoot = join(stageDir, 'files');
    const files = new Map<string, Buffer>();
    if (existsSync(filesRoot)) {
      const walk = (dir: string, relDir: string): void => {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          const abs = join(dir, ent.name);
          const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
          const st = lstatSync(abs);
          if (st.isSymbolicLink()) {
            throw new AiloraError('ERR_VALIDATION', `Staged plugin contains symlink "${rel}"`);
          }
          if (st.isDirectory()) walk(abs, rel);
          else if (st.isFile()) files.set(assertSafeRelativePluginPath(rel), readFileSync(abs));
        }
      };
      walk(filesRoot, '');
    }
    return { meta, files };
  }

  confirmStagedImport(
    ticketId: string,
    decision: 'confirm' | 'cancel',
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail | { readonly ok: true; readonly cancelled: true; readonly ticket_id: string } {
    const { meta, files } = this.loadStagedImport(ticketId);
    const stageDir = join(this.stagingRoot(), ticketId);
    if (decision === 'cancel') {
      rmSync(stageDir, { recursive: true, force: true });
      withImmediateTxIfNeeded(this.db, () => {
        appendAuditLog(this.db, {
          actor,
          plane: 'capabilities',
          action: 'plugin.import_cancelled',
          targetRef: ticketId,
          metadata: { source_type: meta.source_type, source_ref: meta.source_ref },
          timestamp: nowIso,
        });
      });
      return { ok: true, cancelled: true, ticket_id: ticketId };
    }
    const parsed = parsePluginFiles(files, { archiveSha256: meta.archive_sha256 });
    const detail = this.commitPackage(
      parsed,
      {
        sourceType: meta.source_type,
        sourceRef: meta.source_ref,
        archiveSha256: meta.archive_sha256,
      },
      actor,
      nowIso,
    );
    rmSync(stageDir, { recursive: true, force: true });
    return detail;
  }

  installFiles(
    files: ReadonlyMap<string, Buffer>,
    meta: {
      readonly sourceType: PluginSourceType;
      readonly sourceRef: string | null;
      readonly archiveSha256?: string | undefined;
    },
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureSchema();
    const parsed = parsePluginFiles(files, { archiveSha256: meta.archiveSha256 });
    return this.commitPackage(parsed, meta, actor, nowIso);
  }

  installArchive(
    zipBuffer: Buffer,
    meta: {
      readonly sourceType: PluginSourceType;
      readonly sourceRef: string | null;
      readonly archiveSha256?: string | undefined;
    },
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    const { files, archiveSha256 } = readPluginArchiveToFiles(zipBuffer);
    return this.installFiles(
      files,
      {
        sourceType: meta.sourceType,
        sourceRef: meta.sourceRef,
        archiveSha256: meta.archiveSha256 ?? archiveSha256,
      },
      actor,
      nowIso,
    );
  }

  /**
   * Re-applies backup-stored non-secret MCP auth/policy config and enabled flags after a
   * package restore, while resetting runtime approvals (MCP always needs re-approval; skills
   * re-vet from restored files).
   */
  applyRestoredComponentState(
    pluginName: string,
    backupComponents: readonly Record<string, unknown>[],
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureSchema();
    const plugin = this.requirePlugin(pluginName);
    withImmediateTxIfNeeded(this.db, () => {
      for (const backup of backupComponents) {
        if (String(backup['plugin_name'] ?? '') !== pluginName) continue;
        const type = String(backup['component_type'] ?? '');
        const key = String(backup['component_key'] ?? '');
        if (!key) continue;
        const current = this.db
          .prepare(
            'SELECT * FROM plugin_components WHERE plugin_name = ? AND component_type = ? AND component_key = ?',
          )
          .get(pluginName, type, key) as ComponentRow | undefined;
        if (!current) continue;
        const parsedBackupConfig = parseJson<Record<string, unknown>>(
          String(backup['config_json'] ?? '{}'),
          {},
        );
        const currentConfig = parseJson<Record<string, unknown>>(current.config_json, {});
        const desiredEnabled = Number(backup['enabled']) === 1 ? 1 : 0;
        let nextConfig = currentConfig;
        let nextDigest = current.digest;
        let nextEnabled = desiredEnabled;
        let nextStatus: PluginComponentStatus = current.status as PluginComponentStatus;
        let nextApprovalState: PluginApprovalState = 'not_required';
        if (type === 'mcp') {
          if (current.status === 'invalid' || current.status === 'unsupported') continue;
          const rawKey = String(currentConfig['server_key'] ?? key);
          nextConfig = mergeRestoredMcpConfig(currentConfig, parsedBackupConfig, rawKey);
          nextConfig['plugin_version'] = plugin.version;
          nextDigest = computeMcpComponentDigest(
            plugin.version,
            mcpDigestInputFromConfig(rawKey, nextConfig),
          );
          nextApprovalState = 'pending';
          nextStatus = desiredEnabled === 1 ? 'needs_approval' : 'disabled';
        } else if (type === 'skill') {
          if (current.status === 'invalid' || current.status === 'unsupported') continue;
          const broader = Boolean(currentConfig['broader_scope']);
          if (
            current.status === 'quarantined' ||
            current.vetting_status === 'untrusted_quarantined'
          ) {
            nextEnabled = 0;
            nextStatus = 'quarantined';
            nextApprovalState = 'not_required';
          } else if (!desiredEnabled) {
            nextEnabled = 0;
            nextStatus = 'disabled';
            nextApprovalState = broader ? 'pending' : 'not_required';
          } else {
            nextApprovalState = broader ? 'pending' : 'not_required';
            nextStatus = broader ? 'needs_approval' : 'ready';
          }
        } else {
          continue;
        }
        this.db
          .prepare(
            `UPDATE plugin_components
             SET enabled = ?, status = ?, config_json = ?, digest = ?,
                 approval_state = ?, approved_digest = NULL, approval_id = NULL, approved_at = NULL,
                 updated_at = ?
             WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
          )
          .run(
            nextEnabled,
            nextStatus,
            JSON.stringify(nextConfig),
            nextDigest,
            nextApprovalState,
            nowIso,
            pluginName,
            type,
            key,
          );
      }
      this.refreshPluginStatus(pluginName, nowIso);
    });
    return this.requirePlugin(pluginName);
  }

  /**
   * After backup restore, runtime trial/quarantine counters are reset (never trusted from a
   * backup); previous_approved_* pointers are retained only when the restored `.history/<digest>`
   * snapshot exists and its parsed component digest matches the recorded digest. Otherwise the
   * pointers are cleared so rollback fails closed.
   */
  reconcileRestoredHistory(
    pluginName: string,
    backupComponents: readonly Record<string, unknown>[] = [],
    nowIso = new Date().toISOString(),
  ): void {
    this.ensureSchema();
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) return;
    const currentRows = this.db
      .prepare('SELECT * FROM plugin_components WHERE plugin_name = ?')
      .all(pluginName) as unknown as ComponentRow[];
    let changed = false;
    withImmediateTxIfNeeded(this.db, () => {
      for (const row of currentRows) {
        const backup = backupComponents.find(
          (item) =>
            String(item['plugin_name'] ?? '') === pluginName &&
            String(item['component_type'] ?? '') === row.component_type &&
            String(item['component_key'] ?? '') === row.component_key,
        );
        let prevDigest: string | null = null;
        let prevAt: string | null = null;
        const candidate =
          backup && typeof backup['previous_approved_digest'] === 'string'
            ? backup['previous_approved_digest']
            : null;
        if (candidate && /^[a-f0-9]{64}$/.test(candidate)) {
          const historyFiles = this.readHistorySnapshot(pluginName, candidate);
          if (historyFiles && historyFiles.size > 0) {
            try {
              const parsed = parsePluginFiles(historyFiles);
              const matched = parsed.components.find(
                (comp) =>
                  comp.componentType === row.component_type &&
                  comp.componentKey === row.component_key &&
                  comp.digest === candidate,
              );
              if (parsed.manifest.name === pluginName && matched) {
                prevDigest = candidate;
                prevAt =
                  typeof backup?.['previous_approved_at'] === 'string'
                    ? backup['previous_approved_at']
                    : null;
              }
            } catch {
              prevDigest = null;
              prevAt = null;
            }
          }
        }
        this.db
          .prepare(
            `UPDATE plugin_components
             SET previous_approved_digest = ?, previous_approved_at = ?,
                 consecutive_failures = 0, trial_status = NULL,
                 trial_result_json = '{}', updated_at = ?
             WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
          )
          .run(prevDigest, prevAt, nowIso, pluginName, row.component_type, row.component_key);
        if (
          prevDigest !== row.previous_approved_digest ||
          prevAt !== row.previous_approved_at ||
          row.consecutive_failures !== 0 ||
          row.trial_status !== null
        ) {
          changed = true;
        }
      }
      if (changed) this.refreshPluginStatus(pluginName, nowIso);
    });
  }

  setPluginEnabled(
    name: string,
    enabled: boolean,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(name);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugins cannot be disabled or enabled');
    }
    withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare('UPDATE plugins SET enabled = ?, updated_at = ? WHERE name = ?')
        .run(enabled ? 1 : 0, nowIso, name);
      this.refreshPluginStatus(name, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: enabled ? 'plugin.enabled' : 'plugin.disabled',
        targetRef: name,
        metadata: { enabled },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'plugin',
        entityId: name,
        payload: { plugin_name: name, enabled },
        createdAt: nowIso,
      });
    });
    return this.requirePlugin(name);
  }

  removePlugin(
    name: string,
    actor: string,
    nowIso = new Date().toISOString(),
    preserveCardId?: string,
  ): void {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(name);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugins cannot be removed');
    }
    const secretHandles = new Set<string>();
    withImmediateTxIfNeeded(this.db, () => {
      // 1. Resolve one-time elicitation approvals and pending artifact secrets before removing.
      const contexts = this.db
        .prepare(
          'SELECT approval_id, content_handle FROM approval_elicitation_context WHERE plugin_name = ?',
        )
        .all(name) as Array<{ approval_id: string; content_handle: string | null }>;
      for (const ctx of contexts) {
        if (ctx.content_handle) secretHandles.add(ctx.content_handle);
        const approval = this.db
          .prepare('SELECT id, card_message_id, status FROM approvals WHERE id = ?')
          .get(ctx.approval_id) as
          { id: string; card_message_id: string; status: string } | undefined;
        if (!approval) continue;
        if (approval.status === 'pending') {
          this.db
            .prepare(
              `UPDATE approvals SET status = 'denied', decided_at = ?,
                 dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ? AND status = 'pending'`,
            )
            .run(nowIso, nowIso, approval.id);
          this.db
            .prepare(
              `UPDATE interaction_cards SET status = 'dismissed', resolved_at = ?, updated_at = ?
               WHERE approval_id = ? AND status = 'pending'`,
            )
            .run(nowIso, nowIso, approval.id);
          const cardMsg = this.db
            .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
            .get(approval.card_message_id) as { content_json: string } | undefined;
          if (cardMsg) {
            try {
              const parsed = JSON.parse(cardMsg.content_json) as Record<string, unknown>;
              this.db
                .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
                .run(
                  JSON.stringify({ ...parsed, status: 'denied', dismissed_at: nowIso }),
                  approval.card_message_id,
                );
            } catch {
              // Preserve malformed historical card payloads.
            }
          }
        }
      }
      // Keep rows with a vault handle as consumed tombstones until the secret deletion succeeds,
      // so transient vault failures remain retryable by maintenance instead of becoming orphans.
      this.db
        .prepare(
          `UPDATE approval_elicitation_context
           SET consumed_at = COALESCE(consumed_at, ?), updated_at = ?
           WHERE plugin_name = ? AND content_handle IS NOT NULL`,
        )
        .run(nowIso, nowIso, name);
      this.db
        .prepare(
          'DELETE FROM approval_elicitation_context WHERE plugin_name = ? AND content_handle IS NULL',
        )
        .run(name);

      // 2. Dismiss stale plugin setup/component cards targeting this plugin.
      const pluginCards = this.db
        .prepare(
          `SELECT id, message_id, questions_json FROM interaction_cards
           WHERE card_kind IN ('plugin_setup', 'plugin_component_approval') AND status = 'pending'`,
        )
        .all() as Array<{ id: string; message_id: string; questions_json: string }>;
      for (const card of pluginCards) {
        if (preserveCardId && card.id === preserveCardId) continue;
        const params = parseJson<Record<string, unknown>>(card.questions_json, {});
        if (params['plugin_name'] !== name) continue;
        this.db
          .prepare(
            `UPDATE interaction_cards SET status = 'dismissed', resolved_at = ?, updated_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(nowIso, nowIso, card.id);
        const cardMsg = this.db
          .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
          .get(card.message_id) as { content_json: string } | undefined;
        if (cardMsg) {
          try {
            const parsed = JSON.parse(cardMsg.content_json) as Record<string, unknown>;
            this.db
              .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
              .run(
                JSON.stringify({ ...parsed, status: 'dismissed', dismissed_at: nowIso }),
                card.message_id,
              );
          } catch {
            // Preserve malformed historical card payloads.
          }
        }
      }

      // 3. Clear OAuth sessions/tokens bound to this plugin's MCP components.
      const mcpServerIds = new Set<string>();
      for (const comp of plugin.components) {
        if (comp.component_type !== 'mcp') continue;
        const config = comp.config;
        mcpServerIds.add(comp.component_key);
        if (typeof config['id'] === 'string') mcpServerIds.add(config['id']);
        mcpServerIds.add(
          deriveMcpEntryId({
            pluginName: name,
            componentKey: comp.component_key,
            digest: comp.digest,
            sourceType: plugin.source_type,
            installedAt: plugin.installed_at,
            config,
          }),
        );
      }
      if (plugin.source_ref && plugin.source_type === 'legacy-mcp') {
        mcpServerIds.add(plugin.source_ref);
      }
      for (const serverId of mcpServerIds) {
        const sessions = this.db
          .prepare('SELECT token_handle FROM mcp_oauth_sessions WHERE server_id = ?')
          .all(serverId) as Array<{ token_handle: string | null }>;
        for (const session of sessions) {
          if (session.token_handle) secretHandles.add(session.token_handle);
        }
        this.db.prepare('DELETE FROM mcp_oauth_sessions WHERE server_id = ?').run(serverId);
      }

      this.db.prepare('DELETE FROM plugins WHERE name = ?').run(name);

      // 4. Remove archival legacy rows so a removed migrated plugin cannot be resurrected.
      if (plugin.source_type === 'legacy-mcp' && plugin.source_ref) {
        this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(plugin.source_ref);
      } else if (plugin.source_type === 'legacy-skill' && plugin.source_ref) {
        this.db.prepare('DELETE FROM skill_registry WHERE slug = ?').run(plugin.source_ref);
      }

      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.removed',
        targetRef: name,
        metadata: {
          source_type: plugin.source_type,
          components: plugin.components.map((c) => ({
            type: c.component_type,
            key: c.component_key,
          })),
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'plugin',
        entityId: name,
        payload: { plugin_name: name, removed: true },
        createdAt: nowIso,
      });
    });
    for (const handle of secretHandles) {
      if (!this.options.deleteSecret) continue;
      try {
        this.options.deleteSecret(handle);
        this.db
          .prepare('DELETE FROM approval_elicitation_context WHERE content_handle = ?')
          .run(handle);
      } catch {
        // Keep the consumed row + pointer so maintenance can retry the vault deletion.
      }
    }
    const root = this.pluginRoot(name);
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
    const dataRoot = this.pluginDataDir(name);
    if (existsSync(dataRoot)) rmSync(dataRoot, { recursive: true, force: true });
    if (
      plugin.source_type === 'legacy-skill' &&
      plugin.source_ref &&
      SKILL_SLUG_RE.test(plugin.source_ref)
    ) {
      const legacyDir = resolve(this.dataDir, 'workspace', 'custom-skills', plugin.source_ref);
      const legacyRoot = resolve(this.dataDir, 'workspace', 'custom-skills');
      if (
        legacyDir.startsWith(legacyRoot + sep) &&
        existsSync(legacyDir) &&
        lstatSync(legacyDir).isDirectory() &&
        !lstatSync(legacyDir).isSymbolicLink()
      ) {
        rmSync(legacyDir, { recursive: true, force: true });
      }
    }
  }

  private baseComponentStatus(
    row: ComponentRow,
    pluginVersion: string,
    config: Record<string, unknown>,
  ): PluginComponentStatus {
    if (row.status === 'invalid') return 'invalid';
    if (row.status === 'unsupported') return 'unsupported';
    if (row.vetting_status === 'untrusted_quarantined') return 'quarantined';
    if (row.component_type === 'skill') {
      const broader = Boolean(config['broader_scope']);
      if (broader && !(row.approval_state === 'approved' && row.approved_digest === row.digest)) {
        return 'needs_approval';
      }
      return 'ready';
    }
    if (row.component_type === 'mcp') {
      if (row.approval_state === 'approved' && row.approved_digest === row.digest) return 'ready';
      return 'needs_approval';
    }
    if (row.status === 'unsupported') return 'unsupported';
    if (row.status === 'invalid') return 'invalid';
    return 'ready';
  }

  approveComponent(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    actor: string,
    approvalId?: string | undefined,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components do not need approval');
    }
    const row = this.getComponentRow(pluginName, componentType, key);
    if (row.status === 'quarantined' || row.vetting_status === 'untrusted_quarantined') {
      throw new AiloraError(
        'ERR_APPROVAL_DENIED',
        'Quarantined components cannot be approved until re-vetted cleanly',
      );
    }
    if (row.status === 'invalid' || row.status === 'unsupported') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Component "${key}" is ${row.status} and cannot be approved`,
      );
    }
    const config = parseJson<Record<string, unknown>>(row.config_json, {});
    withImmediateTxIfNeeded(this.db, () => {
      const enabled = row.enabled === 1;
      const status: PluginComponentStatus = enabled ? 'ready' : 'disabled';
      this.db
        .prepare(
          `UPDATE plugin_components
           SET approval_state = 'approved', approved_digest = ?, approval_id = ?, approved_at = ?,
               status = ?, error_json = '{}', updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(
          row.digest,
          approvalId ?? `pca_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          nowIso,
          status,
          nowIso,
          pluginName,
          componentType,
          key,
        );
      this.refreshPluginStatus(pluginName, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.component.approved',
        targetRef: `${pluginName}/${key}`,
        metadata: {
          plugin_name: pluginName,
          component_type: componentType,
          component_key: key,
          digest: row.digest,
          plugin_version: plugin.version,
          ...(config['transport'] ? { transport: config['transport'] } : {}),
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'plugin_component',
        entityId: `${pluginName}:${key}`,
        payload: { plugin_name: pluginName, component_key: key, approval_state: 'approved' },
        createdAt: nowIso,
      });
    });
    return this.requirePlugin(pluginName);
  }

  revokeComponent(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
    }
    const row = this.getComponentRow(pluginName, componentType, key);
    if (row.approval_state === 'not_required') {
      throw new AiloraError('ERR_VALIDATION', 'Component does not have an approval to revoke');
    }
    withImmediateTxIfNeeded(this.db, () => {
      const status: PluginComponentStatus =
        row.enabled === 1
          ? row.status === 'quarantined'
            ? 'quarantined'
            : 'needs_approval'
          : 'disabled';
      this.db
        .prepare(
          `UPDATE plugin_components
           SET approval_state = 'revoked', approved_digest = NULL, approved_at = NULL,
               status = ?, updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(status, nowIso, pluginName, componentType, key);
      this.refreshPluginStatus(pluginName, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.component.revoked',
        targetRef: `${pluginName}/${key}`,
        metadata: {
          plugin_name: pluginName,
          component_type: componentType,
          component_key: key,
          digest: row.digest,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'plugin_component',
        entityId: `${pluginName}:${key}`,
        payload: { plugin_name: pluginName, component_key: key, approval_state: 'revoked' },
        createdAt: nowIso,
      });
    });
    return this.requirePlugin(pluginName);
  }

  /**
   * Single-level rollback to the previously approved version of a component. The historical
   * snapshot is a whole plugin package captured at that approval, so restoring it restores the
   * plugin's files, components and approvals atomically to that snapshot (other components
   * return to the same point); requires `.history/<previous_approved_digest>/` to exist and
   * match the recorded digest, and throws a structured conflict without touching the current
   * version on any mismatch.
   */
  rollbackComponent(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
    }
    const row = this.getComponentRow(pluginName, componentType, key);
    const previousDigest = row.previous_approved_digest;
    if (!previousDigest) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'No previous approved version is available to roll back',
      );
    }
    const historyFiles = this.readHistorySnapshot(pluginName, previousDigest);
    if (!historyFiles || historyFiles.size === 0) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Previous approved snapshot is missing or unreadable; current version was not changed',
      );
    }
    let parsed: ParsedPluginPackage;
    try {
      parsed = parsePluginFiles(historyFiles);
    } catch {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Previous approved snapshot is invalid; current version was not changed',
      );
    }
    if (parsed.manifest.name !== pluginName) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Previous approved snapshot belongs to a different plugin; current version was not changed',
      );
    }
    const rolledComponent = parsed.components.find(
      (comp) => comp.componentType === componentType && comp.componentKey === key,
    );
    if (!rolledComponent || rolledComponent.digest !== previousDigest) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Previous approved snapshot digest mismatch; current version was not changed',
      );
    }
    const existingCompRows = this.db
      .prepare('SELECT * FROM plugin_components WHERE plugin_name = ?')
      .all(pluginName) as unknown as ComponentRow[];
    const existingByKey = new Map<string, ComponentRow>();
    for (const existing of existingCompRows) {
      existingByKey.set(`${existing.component_type}:${existing.component_key}`, existing);
    }
    // Preserve the current version in local history before swapping files, then carry every
    // existing `.history/` snapshot into the staged tree so rolling back one component never
    // destroys other components' rollback snapshots or the current version.
    const currentFiles = this.readSnapshotFiles(pluginName);
    if (!currentFiles || currentFiles.size === 0) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Current plugin files are missing or unreadable; current version was not changed',
      );
    }
    if (!this.writeHistorySnapshot(pluginName, row.digest, currentFiles)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Could not preserve the current plugin version in local history; current version was not changed',
      );
    }
    const preservedHistory = this.readHistoryFiles(pluginName);
    const filesForStaging = new Map<string, Buffer>(historyFiles);
    for (const [rel, data] of preservedHistory) {
      filesForStaging.set(rel, data);
    }
    const staged = this.stageSnapshotFiles(pluginName, filesForStaging);
    let snapshotActivated = false;
    try {
      withImmediateTxIfNeeded(this.db, () => {
        this.upsertPluginRow({
          name: pluginName,
          displayName: parsed.displayName,
          description: parsed.description,
          version: parsed.version,
          sourceType: plugin.source_type,
          sourceRef: plugin.source_ref ?? null,
          archiveSha256: plugin.archive_sha256 ?? null,
          manifestSha256: parsed.manifestSha256,
          enabled: plugin.enabled,
          status: 'ready',
          error: parsed.warnings.length > 0 ? { warnings: parsed.warnings } : {},
          nowIso,
        });
        this.upsertParsedComponents(pluginName, parsed.version, parsed, nowIso, existingByKey, {
          preserveApprovals: true,
        });
        const enabled = row.enabled === 1;
        const status: PluginComponentStatus = enabled ? 'ready' : 'disabled';
        this.db
          .prepare(
            `UPDATE plugin_components
             SET approval_state = 'approved', approved_digest = ?, approved_at = ?,
                 status = ?, enabled = ?, previous_approved_digest = NULL,
                 previous_approved_at = NULL, consecutive_failures = 0,
                 trial_status = NULL, trial_result_json = '{}',
                 quarantine_reason = NULL, vetting_status = ?,
                 error_json = '{}', updated_at = ?
             WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
          )
          .run(
            previousDigest,
            row.previous_approved_at ?? nowIso,
            status,
            enabled ? 1 : 0,
            rolledComponent.vettingStatus ?? 'verified',
            nowIso,
            pluginName,
            componentType,
            key,
          );
        // Reconcile rollback pointers for every component after the snapshot swap: any pointer
        // whose `.history/<digest>` snapshot is missing/unreadable is cleared rather than left
        // dangling (non-restored components keep valid snapshots preserved above).
        const pointerRows = this.db
          .prepare(
            `SELECT component_type, component_key, previous_approved_digest
             FROM plugin_components
             WHERE plugin_name = ? AND previous_approved_digest IS NOT NULL`,
          )
          .all(pluginName) as Array<{
          component_type: string;
          component_key: string;
          previous_approved_digest: string;
        }>;
        for (const pointerRow of pointerRows) {
          const pointerSnapshot = this.readHistorySnapshot(
            pluginName,
            pointerRow.previous_approved_digest,
          );
          if (!pointerSnapshot || pointerSnapshot.size === 0) {
            this.db
              .prepare(
                `UPDATE plugin_components
                 SET previous_approved_digest = NULL, previous_approved_at = NULL, updated_at = ?
                 WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
              )
              .run(nowIso, pluginName, pointerRow.component_type, pointerRow.component_key);
          }
        }
        this.refreshPluginStatus(pluginName, nowIso);
        appendAuditLog(this.db, {
          actor,
          plane: 'capabilities',
          action: 'plugin.component.rolled_back',
          targetRef: `${pluginName}/${key}`,
          metadata: {
            plugin_name: pluginName,
            component_type: componentType,
            component_key: key,
            from_digest: row.digest,
            to_digest: previousDigest,
          },
          timestamp: nowIso,
        });
        appendEventLog(this.db, {
          eventType: 'settings.updated',
          entityType: 'plugin_component',
          entityId: `${pluginName}:${key}`,
          payload: {
            plugin_name: pluginName,
            component_key: key,
            rolled_back_digest: previousDigest,
          },
          createdAt: nowIso,
        });
        const activated = this.activateStagedSnapshot(staged);
        snapshotActivated = true;
        onImmediateTxRollback(this.db, () => this.rollbackActivatedSnapshot(activated));
        onImmediateTxCommit(this.db, () => {
          if (activated.hadTarget && existsSync(activated.backupDir)) {
            rmSync(activated.backupDir, { recursive: true, force: true });
          }
        });
      });
    } catch (err) {
      if (!snapshotActivated) {
        rmSync(staged.stagingDir, { recursive: true, force: true });
      }
      throw err;
    }
    return this.requirePlugin(pluginName);
  }

  /**
   * Manual recovery for runtime consecutive-failure quarantine only. Malicious/static-vetting
   * quarantine (`untrusted_quarantined`) can never be bypassed here and requires reinstallation
   * or fresh vetting.
   */
  restoreComponent(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
    }
    const row = this.getComponentRow(pluginName, componentType, key);
    if (row.vetting_status === 'untrusted_quarantined') {
      throw new AiloraError(
        'ERR_APPROVAL_DENIED',
        'Untrusted-quarantined components cannot be restored manually; reinstall or re-vet them',
      );
    }
    if (row.status !== 'quarantined' || row.quarantine_reason !== 'consecutive_failures_3') {
      throw new AiloraError('ERR_VALIDATION', 'Component is not quarantined by runtime failures');
    }
    const config = parseJson<Record<string, unknown>>(row.config_json, {});
    withImmediateTxIfNeeded(this.db, () => {
      const status: PluginComponentStatus =
        row.enabled === 1
          ? this.baseComponentStatus(
              {
                ...row,
                status: 'ready',
                quarantine_reason: null,
                vetting_status: row.vetting_status ?? 'verified',
              },
              plugin.version,
              config,
            )
          : 'disabled';
      this.db
        .prepare(
          `UPDATE plugin_components
           SET status = ?, quarantine_reason = NULL, consecutive_failures = 0,
               error_json = '{}', updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(status, nowIso, pluginName, componentType, key);
      this.refreshPluginStatus(pluginName, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.component.restored',
        targetRef: `${pluginName}/${key}`,
        metadata: {
          plugin_name: pluginName,
          component_type: componentType,
          component_key: key,
          consecutive_failures_reset: true,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'plugin_component',
        entityId: `${pluginName}:${key}`,
        payload: { plugin_name: pluginName, component_key: key, restored: true },
        createdAt: nowIso,
      });
    });
    return this.requirePlugin(pluginName);
  }

  /** Persists one plugin dry-run trial result without ever auto-approving or enabling changes. */
  recordDryRunResult(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    trialStatus: 'pending' | 'passed' | 'failed' | 'unavailable',
    trialResult: Record<string, unknown>,
    actor: string,
    nowIso = new Date().toISOString(),
    expectedDigest?: string | undefined,
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
    }
    this.getComponentRow(pluginName, componentType, key);
    withImmediateTxIfNeeded(this.db, () => {
      if (expectedDigest) {
        const result = this.db
          .prepare(
            `UPDATE plugin_components
             SET trial_status = ?, trial_result_json = ?, updated_at = ?
             WHERE plugin_name = ? AND component_type = ? AND component_key = ? AND digest = ?`,
          )
          .run(
            trialStatus,
            JSON.stringify(trialResult),
            nowIso,
            pluginName,
            componentType,
            key,
            expectedDigest,
          );
        if (Number(result.changes) === 0) {
          throw new AiloraError(
            'ERR_CONFLICT',
            'Plugin component changed while dry-run was executing; the stale trial result was not recorded',
          );
        }
      } else {
        this.db
          .prepare(
            `UPDATE plugin_components
             SET trial_status = ?, trial_result_json = ?, updated_at = ?
             WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
          )
          .run(trialStatus, JSON.stringify(trialResult), nowIso, pluginName, componentType, key);
      }
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.component.dry_run',
        targetRef: `${pluginName}/${key}`,
        metadata: {
          plugin_name: pluginName,
          component_type: componentType,
          component_key: key,
          trial_status: trialStatus,
        },
        timestamp: nowIso,
      });
    });
    return this.requirePlugin(pluginName);
  }

  /** Records MCP runtime outcomes and auto-quarantines after 3 consecutive failures. */
  recordMcpOutcome(
    pluginName: string,
    componentKey: string,
    ok: boolean,
    errorSummary?: string | undefined,
    nowIso = new Date().toISOString(),
  ): void {
    this.recordRuntimeOutcome('mcp', componentKey, ok, errorSummary, nowIso, pluginName);
  }

  setComponentEnabled(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    enabled: boolean,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
    }
    const row = this.getComponentRow(pluginName, componentType, key);
    if (row.vetting_status === 'untrusted_quarantined' || row.status === 'quarantined') {
      if (enabled) {
        throw new AiloraError('ERR_APPROVAL_DENIED', 'Quarantined components cannot be enabled');
      }
    }
    if (row.status === 'invalid' || row.status === 'unsupported') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Component "${key}" is ${row.status} and cannot be toggled`,
      );
    }
    const config = parseJson<Record<string, unknown>>(row.config_json, {});
    withImmediateTxIfNeeded(this.db, () => {
      const status = enabled
        ? this.baseComponentStatus({ ...row, enabled: 1 }, plugin.version, config)
        : 'disabled';
      this.db
        .prepare(
          `UPDATE plugin_components SET enabled = ?, status = ?, updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(enabled ? 1 : 0, status, nowIso, pluginName, componentType, key);
      this.refreshPluginStatus(pluginName, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: enabled ? 'plugin.component.enabled' : 'plugin.component.disabled',
        targetRef: `${pluginName}/${key}`,
        metadata: { plugin_name: pluginName, component_key: key, enabled },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'plugin_component',
        entityId: `${pluginName}:${key}`,
        payload: { plugin_name: pluginName, component_key: key, enabled },
        createdAt: nowIso,
      });
    });
    return this.requirePlugin(pluginName);
  }

  patchComponent(
    pluginName: string,
    key: string,
    rawPatch: unknown,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
    }
    const parsedPatch = PluginComponentPatchSchema.safeParse(rawPatch);
    if (!parsedPatch.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid plugin component configuration', {
        details: { issues: parsedPatch.error.issues },
      });
    }
    const row = this.db
      .prepare(
        `SELECT * FROM plugin_components WHERE plugin_name = ? AND component_key = ?
         ORDER BY CASE component_type WHEN 'mcp' THEN 0 ELSE 1 END LIMIT 1`,
      )
      .get(pluginName, key) as ComponentRow | undefined;
    if (!row) {
      throw new AiloraError('ERR_NOT_FOUND', `Plugin component "${pluginName}/${key}" not found`);
    }
    if (row.component_type !== 'mcp') {
      throw new AiloraError('ERR_VALIDATION', 'Only MCP component policy can be edited here');
    }
    if (
      row.status === 'invalid' ||
      row.status === 'unsupported' ||
      row.status === 'quarantined' ||
      row.vetting_status === 'untrusted_quarantined'
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Component "${key}" is ${row.status} and cannot be configured`,
      );
    }
    const config = parseJson<Record<string, unknown>>(row.config_json, {});
    const transport = String(config['transport'] ?? config['type'] ?? '');
    if (
      (transport === 'stdio_sandbox' || transport === 'stdio') &&
      parsedPatch.data.elicitation_policy !== undefined
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'stdio MCP components do not support elicitation policy (always declined)',
      );
    }
    const nextConfig: Record<string, unknown> = {
      ...config,
      ...(parsedPatch.data.elicitation_policy
        ? { elicitation_policy: parsedPatch.data.elicitation_policy }
        : {}),
      ...(parsedPatch.data.default_risk_tier
        ? { default_risk_tier: parsedPatch.data.default_risk_tier }
        : {}),
    };
    const serverKey = String(config['server_key'] ?? row.component_key);
    const nextDigest = computeMcpComponentDigest(
      String(nextConfig['plugin_version'] ?? plugin.version),
      mcpDigestInputFromConfig(serverKey, nextConfig),
    );
    const capturePreviousApproved =
      nextDigest !== row.digest &&
      row.approval_state === 'approved' &&
      row.approved_digest === row.digest;
    let previousDigestForPatch: string | null = row.previous_approved_digest;
    let previousAtForPatch: string | null = row.previous_approved_at;
    if (capturePreviousApproved) {
      const currentFiles = this.readSnapshotFiles(pluginName);
      if (currentFiles && this.writeHistorySnapshot(pluginName, row.digest, currentFiles)) {
        previousDigestForPatch = row.digest;
        previousAtForPatch = row.approved_at ?? nowIso;
      } else {
        previousDigestForPatch = null;
        previousAtForPatch = null;
      }
    }
    withImmediateTxIfNeeded(this.db, () => {
      const digestChanged = nextDigest !== row.digest;
      const approvalState = digestChanged ? 'pending' : row.approval_state;
      const status: PluginComponentStatus = digestChanged
        ? row.enabled === 1
          ? 'needs_approval'
          : 'disabled'
        : (row.status as PluginComponentStatus);
      this.db
        .prepare(
          `UPDATE plugin_components SET config_json = ?, digest = ?, approval_state = ?,
             approved_digest = ?, approved_at = ?, status = ?,
             previous_approved_digest = ?, previous_approved_at = ?,
             consecutive_failures = CASE WHEN ? THEN 0 ELSE consecutive_failures END,
             trial_status = CASE WHEN ? THEN NULL ELSE trial_status END,
             trial_result_json = CASE WHEN ? THEN '{}' ELSE trial_result_json END,
             updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(
          JSON.stringify(nextConfig),
          nextDigest,
          approvalState,
          digestChanged ? null : row.approved_digest,
          digestChanged ? null : row.approved_at,
          status,
          previousDigestForPatch,
          previousAtForPatch,
          digestChanged ? 1 : 0,
          digestChanged ? 1 : 0,
          digestChanged ? 1 : 0,
          nowIso,
          pluginName,
          row.component_type,
          row.component_key,
        );
      this.refreshPluginStatus(pluginName, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.component.updated',
        targetRef: `${pluginName}/${row.component_key}`,
        metadata: {
          plugin_name: pluginName,
          component_key: row.component_key,
          changes: parsedPatch.data,
          digest_changed: digestChanged,
        },
        timestamp: nowIso,
      });
    });
    return this.requirePlugin(pluginName);
  }

  /** Legacy `/api/mcp-servers/:id` PATCH compatibility shim, validated and audited like plugins. */
  updateLegacyMcpComponent(
    pluginName: string,
    key: string,
    patch: {
      readonly name?: string | undefined;
      readonly allowlist?: readonly string[] | undefined;
    },
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    this.ensureMigrated(nowIso);
    const plugin = this.requirePlugin(pluginName);
    if (plugin.built_in) {
      throw new AiloraError('ERR_VALIDATION', 'Built-in plugin components are read-only');
    }
    const row = this.getComponentRow(pluginName, 'mcp', key);
    if (
      row.status === 'invalid' ||
      row.status === 'unsupported' ||
      row.status === 'quarantined' ||
      row.status === 'unavailable' ||
      row.vetting_status === 'untrusted_quarantined'
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Component "${key}" is ${row.status} and cannot be configured`,
      );
    }
    const config = parseJson<Record<string, unknown>>(row.config_json, {});
    const nextConfig: Record<string, unknown> = {
      ...config,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.allowlist !== undefined
        ? { egress_allowlist: patch.allowlist.map((h) => h.toLowerCase()) }
        : {}),
    };
    const serverKey = String(nextConfig['server_key'] ?? key);
    const nextDigest = computeMcpComponentDigest(
      plugin.version,
      mcpDigestInputFromConfig(serverKey, nextConfig),
    );
    const nextDisplayName = patch.name?.trim() ?? row.display_name;
    const nextEgressJson =
      patch.allowlist !== undefined
        ? JSON.stringify(patch.allowlist.map((h) => h.toLowerCase()))
        : row.egress_domains_json;
    withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          `UPDATE plugin_components
           SET display_name = ?, config_json = ?, egress_domains_json = ?, digest = ?,
               approval_state = 'pending', approved_digest = NULL, approved_at = NULL,
               status = CASE WHEN enabled = 1 THEN 'needs_approval' ELSE 'disabled' END,
               updated_at = ?
           WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = ?`,
        )
        .run(
          nextDisplayName,
          JSON.stringify(nextConfig),
          nextEgressJson,
          nextDigest,
          nowIso,
          pluginName,
          key,
        );
      this.refreshPluginStatus(pluginName, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.component.updated',
        targetRef: `${pluginName}/${key}`,
        metadata: {
          plugin_name: pluginName,
          component_key: key,
          via_route: '/api/mcp-servers',
          changes: {
            ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
            ...(patch.allowlist !== undefined
              ? { allowlist: patch.allowlist.map((h) => h.toLowerCase()) }
              : {}),
          },
          digest: nextDigest,
          approval_reset: true,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'plugin_component',
        entityId: `${pluginName}:${key}`,
        payload: { plugin_name: pluginName, component_key: key, approval_state: 'pending' },
        createdAt: nowIso,
      });
    });
    return this.requirePlugin(pluginName);
  }

  // ---------------------------------------------------------------------------
  // Skill integration (shared by worker skill catalog, read_skill/save_skill, steward)
  // ---------------------------------------------------------------------------

  private skillContentForComponent(
    plugin: PluginRow,
    row: ComponentRow,
    config: Record<string, unknown>,
  ): { readonly content: string; readonly filePath: string } | null {
    if (plugin.source_type === 'builtin') {
      const builtin = readSystemSkillFile(row.component_key);
      if (!builtin) return null;
      return { content: builtin.content, filePath: builtin.filePath };
    }
    const root = this.pluginRoot(plugin.name);
    const skillDir = String(config['skill_dir'] ?? row.component_key);
    const rel = `skills/${skillDir}/SKILL.md`;
    try {
      const clean = assertSafeRelativePluginPath(rel);
      const abs = resolve(root, clean);
      if (!abs.startsWith(resolve(root) + sep)) return null;
      if (!existsSync(abs)) return null;
      if (lstatSync(abs).isSymbolicLink()) return null;
      return { content: readFileSync(abs, 'utf8'), filePath: abs };
    } catch {
      return null;
    }
  }

  private quarantineSkillComponent(
    pluginName: string,
    row: ComponentRow,
    reason: string,
    nowIso: string,
    auditActor: string,
  ): void {
    try {
      withImmediateTxIfNeeded(this.db, () => {
        this.db
          .prepare(
            `UPDATE plugin_components
             SET status = 'quarantined', vetting_status = 'untrusted_quarantined',
                 quarantine_reason = ?, error_json = ?, updated_at = ?
             WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
          )
          .run(
            reason.slice(0, 400),
            JSON.stringify({ reason: reason.slice(0, 400) }),
            nowIso,
            pluginName,
            row.component_key,
          );
        const pluginRow = this.db
          .prepare('SELECT enabled FROM plugins WHERE name = ?')
          .get(pluginName) as { enabled: number } | undefined;
        if (pluginRow) this.refreshPluginStatus(pluginName, nowIso);
        appendAuditLog(this.db, {
          actor: auditActor,
          plane: 'capabilities',
          action: 'skill.quarantined_on_load',
          targetRef: row.component_key,
          metadata: { plugin_name: pluginName, reason: reason.slice(0, 240) },
          timestamp: nowIso,
        });
      });
    } catch {
      // best-effort quarantine; caller already hides the skill
    }
  }

  private resolveUsableSkillRows(slugRaw: string): Array<{
    readonly plugin: PluginRow;
    readonly row: ComponentRow;
    readonly config: Record<string, unknown>;
  }> {
    const slug = slugRaw.trim().toLowerCase();
    if (!SKILL_SLUG_RE.test(slug)) return [];
    const rows = this.db
      .prepare(
        `SELECT c.* FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'skill' AND c.component_key = ?
           AND p.enabled = 1 AND c.enabled = 1
         ORDER BY CASE WHEN p.source_type = 'builtin' THEN 0 ELSE 1 END, p.name ASC`,
      )
      .all(slug) as unknown as ComponentRow[];
    const out: Array<{ plugin: PluginRow; row: ComponentRow; config: Record<string, unknown> }> =
      [];
    const nowIso = new Date().toISOString();
    for (const row of rows) {
      const plugin = this.db
        .prepare('SELECT * FROM plugins WHERE name = ?')
        .get(row.plugin_name) as PluginRow | undefined;
      if (!plugin) continue;
      const config = parseJson<Record<string, unknown>>(row.config_json, {});
      if (row.status === 'quarantined' || row.vetting_status === 'untrusted_quarantined') continue;
      if (row.status !== 'ready') continue;
      if (
        row.approval_state !== 'not_required' &&
        !(row.approval_state === 'approved' && row.approved_digest === row.digest)
      ) {
        continue;
      }
      const file = this.skillContentForComponent(plugin, row, config);
      if (!file) {
        this.quarantineSkillComponent(
          plugin.name,
          row,
          'skill_file_missing',
          nowIso,
          'system:skill-load',
        );
        continue;
      }
      if (plugin.source_type !== 'builtin') {
        const expectedSha =
          typeof config['skill_sha256'] === 'string' ? config['skill_sha256'] : null;
        const actualSha = sha256Hex(file.content);
        if (expectedSha && expectedSha !== actualSha) {
          this.quarantineSkillComponent(
            plugin.name,
            row,
            'digest_mismatch',
            nowIso,
            'system:skill-load',
          );
          continue;
        }
        const danger = findDangerousSkillPatterns(file.content);
        if (danger.length > 0) {
          this.quarantineSkillComponent(
            plugin.name,
            row,
            danger.join(','),
            nowIso,
            'system:skill-load',
          );
          continue;
        }
      }
      out.push({ plugin, row, config });
    }
    return out;
  }

  discoverSkills(): readonly DiscoveredSkillEntry[] {
    this.ensureMigrated();
    const all = this.db
      .prepare(
        `SELECT c.component_key FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'skill' AND p.enabled = 1 AND c.enabled = 1 AND c.status = 'ready'
         ORDER BY c.component_key ASC`,
      )
      .all() as Array<{ component_key: string }>;
    const seen = new Set<string>();
    const out: DiscoveredSkillEntry[] = [];
    for (const item of all) {
      if (seen.has(item.component_key)) continue;
      const resolved = this.resolveUsableSkillRows(item.component_key);
      const found = resolved[0];
      if (!found) continue;
      const file = this.skillContentForComponent(found.plugin, found.row, found.config);
      if (!file) continue;
      seen.add(item.component_key);
      const meta = parseSkillFrontmatter(
        file.content,
        String(found.config['skill_name'] ?? found.row.display_name ?? item.component_key),
      );
      const isBuiltin = found.plugin.source_type === 'builtin';
      out.push({
        slug: item.component_key,
        name: String(found.config['skill_name'] ?? meta.name ?? found.row.display_name),
        description: String(
          found.config['skill_description'] ?? meta.description ?? found.row.display_name,
        ).slice(0, 300),
        source: isBuiltin ? 'system' : 'custom',
        learned: !isBuiltin,
        filePath: file.filePath,
      });
    }
    return out.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  readSkill(slugRaw: string): {
    readonly ok: boolean;
    readonly error?: string | undefined;
    readonly entry?: DiscoveredSkillEntry | undefined;
    readonly content?: string | undefined;
    readonly scope?: SkillAccessScope | undefined;
    readonly manifest?: import('@ailora/protocol').SkillManifest | undefined;
  } {
    this.ensureMigrated();
    const slug = slugRaw.trim().toLowerCase();
    if (!SKILL_SLUG_RE.test(slug)) {
      return { ok: false, error: `Invalid skill slug "${slugRaw}".` };
    }
    const resolved = this.resolveUsableSkillRows(slug);
    const found = resolved[0];
    if (!found) {
      const any = this.db
        .prepare(
          `SELECT c.status, c.vetting_status, p.source_type FROM plugin_components c
           JOIN plugins p ON p.name = c.plugin_name
           WHERE c.component_type = 'skill' AND c.component_key = ? LIMIT 1`,
        )
        .get(slug) as
        { status: string; vetting_status: string | null; source_type: string } | undefined;
      if (any && (any.status === 'quarantined' || any.vetting_status === 'untrusted_quarantined')) {
        return { ok: false, error: `Skill "${slug}" is isolated (quarantined).` };
      }
      if (any && any.status === 'needs_approval') {
        return { ok: false, error: `Skill "${slug}" is awaiting component approval.` };
      }
      if (any && any.status === 'disabled') {
        return { ok: false, error: `Skill "${slug}" is isolated (disabled).` };
      }
      return { ok: false, error: `Skill "${slug}" not found.` };
    }
    const file = this.skillContentForComponent(found.plugin, found.row, found.config);
    if (!file) return { ok: false, error: `Skill "${slug}" could not be read.` };
    const isBuiltin = found.plugin.source_type === 'builtin';
    const meta = parseSkillFrontmatter(file.content, slug);
    const entry: DiscoveredSkillEntry = {
      slug,
      name: String(found.config['skill_name'] ?? meta.name ?? found.row.display_name),
      description: String(
        found.config['skill_description'] ?? meta.description ?? found.row.display_name,
      ).slice(0, 300),
      source: isBuiltin ? 'system' : 'custom',
      learned: !isBuiltin,
      filePath: file.filePath,
    };
    const scope: SkillAccessScope = isBuiltin
      ? getSystemSkillAccessScope(slug)
      : {
          slug,
          name: entry.name,
          allowed_tools: parseJson<string[]>(found.row.allowed_tools_json, []),
          egress_domains: parseJson<string[]>(found.row.egress_domains_json, []),
          verified: found.row.vetting_status === 'verified',
          custom: true,
        };
    return {
      ok: true,
      entry,
      content: file.content,
      scope,
      ...(found.row.component_type === 'skill' && !isBuiltin
        ? {
            manifest: {
              schema_version: '1.0' as const,
              name: /^[a-z0-9][a-z0-9-]{1,63}$/.test(slug)
                ? slug
                : slug.replace(/_/g, '-').slice(0, 64),
              description:
                entry.description.length >= 4
                  ? entry.description.slice(0, 400)
                  : `${entry.name} playbook`,
              version: '1.0.0',
              sha256: sha256Hex(file.content),
              allowed_tools: scope.allowed_tools as string[],
              egress_domains: scope.egress_domains as string[],
              vetting_status: 'verified' as const,
            },
          }
        : {}),
    };
  }

  resolveSkillScope(slug: string): SkillAccessScope | null {
    const res = this.readSkill(slug);
    return res.ok && res.scope ? res.scope : null;
  }

  buildConversationSkillFiles(input: {
    readonly pluginName: string;
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly instructionsMd: string;
    readonly allowedTools: readonly string[];
    readonly egressDomains: readonly string[];
    readonly nowIso: string;
  }): Map<string, Buffer> {
    const fullMd = [
      '---',
      `name: ${JSON.stringify(input.name)}`,
      `description: ${JSON.stringify(input.description)}`,
      'learned: true',
      `updated_at: ${JSON.stringify(input.nowIso)}`,
      '---',
      '',
      input.instructionsMd.trim(),
      '',
    ].join('\n');
    return this.buildLegacySkillFiles({
      pluginName: input.pluginName,
      slug: input.slug,
      content: fullMd,
      allowedTools: input.allowedTools,
      egressDomains: input.egressDomains,
      displayName: input.name,
      description: input.description,
    });
  }

  nextConversationPluginName(slug: string): string {
    const cleanSlug = slug.trim().toLowerCase();
    const existing = this.db
      .prepare(
        `SELECT p.name FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'skill' AND c.component_key = ? AND p.source_type = 'conversation'
         LIMIT 1`,
      )
      .get(cleanSlug) as { name: string } | undefined;
    if (existing) return existing.name;
    return this.uniquePluginName(
      `conversation-${cleanSlug.replace(/_/g, '-')}`,
      'conversation',
      cleanSlug,
    );
  }

  /**
   * Worker `save_skill` / conversation draft persistence. Default minimal read-only scopes
   * require no approval; broader scopes create a pending component approval.
   */
  private validateConversationSkill(input: {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly instructionsMd: string;
    readonly allowedTools?: readonly string[] | undefined;
    readonly egressDomains?: readonly string[] | undefined;
  }):
    | {
        readonly ok: true;
        readonly slug: string;
        readonly safeName: string;
        readonly safeDesc: string;
        readonly allowedTools: string[];
        readonly egressDomains: string[];
      }
    | { readonly ok: false; readonly error: string } {
    const slug = input.slug.trim().toLowerCase();
    if (!SKILL_SLUG_RE.test(slug)) {
      return {
        ok: false,
        error:
          'Skill slug must be 2..48 lowercase alphanumeric characters, hyphens, or underscores.',
      };
    }
    if (isReservedSystemSkillSlug(slug)) {
      return { ok: false, error: `Skill slug "${slug}" is reserved for a system playbook.` };
    }
    if (!input.instructionsMd || input.instructionsMd.trim().length === 0) {
      return { ok: false, error: 'Skill instructions_md must not be empty.' };
    }
    if (input.instructionsMd.length > 100_000) {
      return { ok: false, error: 'Skill instructions_md must be at most 100000 characters.' };
    }
    const safeDesc = input.description
      .replace(/[\r\n]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!safeDesc) return { ok: false, error: 'Skill description must not be empty.' };
    if (safeDesc.length > 300) {
      return { ok: false, error: 'Skill description must be at most 300 characters.' };
    }
    const dangerous = findDangerousSkillPatterns(input.instructionsMd);
    if (dangerous.length > 0) {
      return {
        ok: false,
        error: `Rejected unsafe skill playbook content (${dangerous.join(', ')}).`,
      };
    }
    const rawTools = input.allowedTools === undefined ? ['read'] : input.allowedTools;
    const allowedTools = rawTools.map((t) => t.trim()).filter(Boolean);
    if (allowedTools.length === 0) {
      return {
        ok: false,
        error: 'allowed_tools must list at least one explicit tool scope (no bare "*" wildcard).',
      };
    }
    const invalidTool = allowedTools.find(
      (t) => t === '*' || t.length < 2 || !CANONICAL_SKILL_TOOL_NAMES.has(t),
    );
    if (invalidTool !== undefined) {
      return {
        ok: false,
        error: `allowed_tools contains unsupported or unsafe tool scope "${invalidTool}".`,
      };
    }
    const egressDomains = (input.egressDomains ?? []).map((d) => d.trim().toLowerCase());
    if (egressDomains.length > MAX_SKILL_EGRESS_DOMAINS) {
      return {
        ok: false,
        error: `egress_domains may contain at most ${MAX_SKILL_EGRESS_DOMAINS} hostname suffixes.`,
      };
    }
    if (egressDomains.some((d) => d === '*' || d.length > 253 || !isValidEgressDomain(d))) {
      return {
        ok: false,
        error: 'egress_domains must contain explicit hostname suffixes only (no wildcards).',
      };
    }
    const safeName =
      input.name
        .replace(/[\r\n]/g, ' ')
        .trim()
        .slice(0, 80) || slug;
    return { ok: true, slug, safeName, safeDesc, allowedTools, egressDomains };
  }

  /**
   * Validates + stages a conversation-created skill without committing (ADR-0062 §2.8).
   * The caller shows an out-of-band confirmation card; installation happens only after
   * `confirmStagedImport`.
   */
  stageConversationSkill(input: {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly instructionsMd: string;
    readonly allowedTools?: readonly string[] | undefined;
    readonly egressDomains?: readonly string[] | undefined;
  }): PluginStagePreview {
    this.ensureMigrated();
    const valid = this.validateConversationSkill(input);
    if (!valid.ok) throw new AiloraError('ERR_VALIDATION', valid.error);
    const pluginName = this.nextConversationPluginName(valid.slug);
    const files = this.buildConversationSkillFiles({
      pluginName,
      slug: valid.slug,
      name: valid.safeName,
      description: valid.safeDesc,
      instructionsMd: input.instructionsMd,
      allowedTools: valid.allowedTools,
      egressDomains: valid.egressDomains,
      nowIso: new Date().toISOString(),
    });
    return this.stageFiles(files, {
      sourceType: 'conversation',
      sourceRef: valid.slug,
      archiveSha256: undefined,
    });
  }

  /**
   * Worker `save_skill` / conversation draft persistence. Default minimal read-only scopes
   * require no approval; broader scopes create a pending component approval.
   */
  saveConversationSkill(
    input: {
      readonly slug: string;
      readonly name: string;
      readonly description: string;
      readonly instructionsMd: string;
      readonly allowedTools?: readonly string[] | undefined;
      readonly egressDomains?: readonly string[] | undefined;
    },
    actor: string,
    nowIso = new Date().toISOString(),
  ): {
    readonly ok: boolean;
    readonly error?: string | undefined;
    readonly pluginName?: string | undefined;
    readonly slug?: string | undefined;
    readonly manifest?: import('@ailora/protocol').SkillManifest | undefined;
    readonly pendingApproval?: boolean | undefined;
  } {
    this.ensureMigrated(nowIso);
    const valid = this.validateConversationSkill(input);
    if (!valid.ok) return { ok: false, error: valid.error };
    const { slug, safeName, safeDesc, allowedTools, egressDomains } = valid;
    const pluginName = this.nextConversationPluginName(slug);
    const files = this.buildConversationSkillFiles({
      pluginName,
      slug,
      name: safeName,
      description: safeDesc,
      instructionsMd: input.instructionsMd,
      allowedTools,
      egressDomains,
      nowIso,
    });
    let detail: PluginDetail;
    try {
      detail = this.installFiles(
        files,
        { sourceType: 'conversation', sourceRef: slug },
        actor,
        nowIso,
      );
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to save skill playbook.',
      };
    }
    const comp = detail.components.find(
      (c) => c.component_type === 'skill' && c.component_key === slug,
    );
    if (!comp) return { ok: false, error: 'Skill component was not created.' };
    withImmediateTxIfNeeded(this.db, () => {
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'skill.saved',
        targetRef: slug,
        metadata: {
          plugin_name: pluginName,
          allowed_tools: [...allowedTools],
          egress_domains: [...egressDomains],
          pending_approval: comp.status === 'needs_approval',
        },
        timestamp: nowIso,
      });
    });
    const manifest = {
      schema_version: '1.0' as const,
      name: /^[a-z0-9][a-z0-9-]{1,63}$/.test(slug) ? slug : slug.replace(/_/g, '-').slice(0, 64),
      description: safeDesc.length >= 4 ? safeDesc.slice(0, 400) : `${safeName} playbook`,
      version: '1.0.0',
      author: 'user',
      sha256: sha256Hex(Buffer.from(files.get(`skills/${slug}/SKILL.md`)!)),
      allowed_tools: [...allowedTools],
      egress_domains: [...egressDomains],
      vetting_status: 'verified' as const,
    };
    return {
      ok: true,
      pluginName,
      slug,
      manifest,
      pendingApproval: comp.status === 'needs_approval',
    };
  }

  recordSkillOutcome(slugRaw: string, ok: boolean, nowIso = new Date().toISOString()): void {
    const slug = slugRaw.trim().toLowerCase();
    this.recordRuntimeOutcome('skill', slug, ok, undefined, nowIso);
  }

  private recordRuntimeOutcome(
    componentType: 'skill' | 'mcp',
    componentKey: string,
    ok: boolean,
    errorSummary: string | undefined,
    nowIso: string,
    pluginName?: string | undefined,
  ): void {
    const rows = (componentType === 'skill'
      ? this.db
          .prepare(
            `SELECT c.*, p.source_type
               FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
               WHERE c.component_type = 'skill' AND c.component_key = ?
               ORDER BY p.source_type = 'builtin' DESC LIMIT 1`,
          )
          .all(componentKey)
      : this.db
          .prepare(
            `SELECT c.*, p.source_type
               FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
               WHERE c.component_type = 'mcp' AND c.plugin_name = ? AND c.component_key = ?
               LIMIT 1`,
          )
          .all(pluginName ?? '', componentKey)) as unknown as Array<
      ComponentRow & {
        source_type: string;
      }
    >;
    const row = rows[0];
    if (!row) return;
    const usage = row.usage_count + 1;
    const success = row.success_count + (ok ? 1 : 0);
    const failure = row.failure_count + (ok ? 0 : 1);
    const score = success / usage;
    const consecutive = ok ? 0 : Number(row.consecutive_failures ?? 0) + 1;
    let status = row.status;
    let error: Record<string, unknown> | null = null;
    let enabled = row.enabled;
    let quarantineReason = row.quarantine_reason;
    let quarantinedByRuntime = false;
    if (
      !ok &&
      row.source_type !== 'builtin' &&
      row.vetting_status !== 'untrusted_quarantined' &&
      row.status !== 'invalid' &&
      row.status !== 'unsupported' &&
      consecutive >= PLUGIN_CONSECUTIVE_FAILURE_QUARANTINE_THRESHOLD
    ) {
      status = 'quarantined';
      enabled = 0;
      quarantineReason = 'consecutive_failures_3';
      quarantinedByRuntime = true;
      error = {
        reason: 'consecutive_failures_3',
        consecutive_failures: consecutive,
        ...(errorSummary ? { last_error: errorSummary.slice(0, 200) } : {}),
      };
    } else if (
      componentType === 'skill' &&
      row.source_type !== 'builtin' &&
      usage >= 5 &&
      score < 0.4
    ) {
      status = 'disabled';
      enabled = 0;
      error = { lifecycle_status: 'deprecated', reason: 'low_success_rate' };
    }
    withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          `UPDATE plugin_components
           SET usage_count = ?, success_count = ?, failure_count = ?,
               score = ?, last_used_at = ?, status = ?, enabled = ?,
               consecutive_failures = ?, quarantine_reason = ?,
               error_json = COALESCE(?, error_json), updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(
          usage,
          success,
          failure,
          score,
          nowIso,
          status,
          enabled,
          consecutive,
          quarantineReason,
          error ? JSON.stringify(error) : null,
          nowIso,
          row.plugin_name,
          row.component_type,
          row.component_key,
        );
      if (quarantinedByRuntime) {
        this.refreshPluginStatus(row.plugin_name, nowIso);
        appendAuditLog(this.db, {
          actor: 'system:plugin-runtime',
          plane: 'capabilities',
          action: 'plugin.component.quarantined',
          targetRef: `${row.plugin_name}/${row.component_key}`,
          metadata: {
            plugin_name: row.plugin_name,
            component_type: row.component_type,
            component_key: row.component_key,
            failure_count: consecutive,
            reason: 'consecutive_failures_3',
            ...(errorSummary ? { last_error: errorSummary.slice(0, 200) } : {}),
          },
          timestamp: nowIso,
        });
        appendEventLog(this.db, {
          eventType: 'settings.updated',
          entityType: 'plugin_component',
          entityId: `${row.plugin_name}:${row.component_key}`,
          payload: {
            plugin_name: row.plugin_name,
            component_key: row.component_key,
            status: 'quarantined',
            quarantine_reason: 'consecutive_failures_3',
          },
          createdAt: nowIso,
        });
      } else if (status !== row.status && status === 'disabled' && componentType === 'skill') {
        this.refreshPluginStatus(row.plugin_name, nowIso);
        appendEventLog(this.db, {
          eventType: 'skill.updated',
          entityType: 'skill',
          entityId: componentKey,
          payload: { slug: componentKey, status: 'deprecated', reason: 'low_success_rate' },
          createdAt: nowIso,
        });
        appendAuditLog(this.db, {
          actor: 'system:skill_steward',
          plane: 'steward',
          action: 'skill.deprecated',
          targetRef: componentKey,
          metadata: { reason: 'low_success_rate' },
          timestamp: nowIso,
        });
      }
    });
  }

  /** Runs a full component audit: integrity, vetting quarantine, and status projection. */
  audit(
    actor = 'system:plugin_audit',
    nowIso = new Date().toISOString(),
  ): {
    readonly ok: boolean;
    readonly plugins: number;
    readonly components: number;
    readonly quarantined: string[];
    readonly invalid: string[];
    readonly unavailable: string[];
  } {
    this.ensureMigrated(nowIso);
    const plugins = this.db.prepare('SELECT * FROM plugins').all() as unknown as PluginRow[];
    const comps = this.db
      .prepare('SELECT * FROM plugin_components')
      .all() as unknown as ComponentRow[];
    const quarantined: string[] = [];
    const invalid: string[] = [];
    const unavailable: string[] = [];
    const pluginByName = new Map(plugins.map((p) => [p.name, p]));
    for (const row of comps) {
      const plugin = pluginByName.get(row.plugin_name);
      if (!plugin) continue;
      if (row.status === 'quarantined' || row.vetting_status === 'untrusted_quarantined') {
        quarantined.push(`${row.plugin_name}/${row.component_key}`);
        continue;
      }
      if (row.status === 'invalid') {
        invalid.push(`${row.plugin_name}/${row.component_key}`);
        continue;
      }
      if (row.status === 'unavailable') {
        unavailable.push(`${row.plugin_name}/${row.component_key}`);
        continue;
      }
      if (row.component_type === 'skill' && plugin.source_type !== 'builtin') {
        const config = parseJson<Record<string, unknown>>(row.config_json, {});
        const file = this.skillContentForComponent(plugin, row, config);
        if (!file) {
          this.quarantineSkillComponent(plugin.name, row, 'skill_file_missing', nowIso, actor);
          quarantined.push(`${row.plugin_name}/${row.component_key}`);
          continue;
        }
        const expectedSha =
          typeof config['skill_sha256'] === 'string' ? config['skill_sha256'] : null;
        if (expectedSha && expectedSha !== sha256Hex(file.content)) {
          this.quarantineSkillComponent(plugin.name, row, 'digest_mismatch', nowIso, actor);
          quarantined.push(`${row.plugin_name}/${row.component_key}`);
          continue;
        }
        const dangerous = findDangerousSkillPatterns(file.content);
        if (dangerous.length > 0) {
          this.quarantineSkillComponent(plugin.name, row, dangerous.join(','), nowIso, actor);
          quarantined.push(`${row.plugin_name}/${row.component_key}`);
        }
      } else if (row.component_type === 'mcp') {
        const config = parseJson<Record<string, unknown>>(row.config_json, {});
        const serverKey = String(config['server_key'] ?? row.component_key);
        const digest = computeMcpComponentDigest(
          String(config['plugin_version'] ?? plugin.version),
          mcpDigestInputFromConfig(serverKey, config),
        );
        if (digest !== row.digest) {
          // Config drift: force re-approval instead of silently serving a changed endpoint.
          withImmediateTxIfNeeded(this.db, () => {
            this.db
              .prepare(
                `UPDATE plugin_components SET approval_state = 'pending', approved_digest = NULL,
                   approved_at = NULL, status = CASE WHEN enabled = 1 THEN 'needs_approval' ELSE 'disabled' END,
                   updated_at = ? WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = ?`,
              )
              .run(nowIso, plugin.name, row.component_key);
            this.refreshPluginStatus(plugin.name, nowIso);
          });
        }
        if (config['transport'] === 'stdio_sandbox' && plugin.source_type !== 'legacy-mcp') {
          const root = this.pluginRoot(plugin.name);
          if (!existsSync(root)) unavailable.push(`${row.plugin_name}/${row.component_key}`);
        }
      }
    }
    return {
      ok: quarantined.length === 0 && invalid.length === 0 && unavailable.length === 0,
      plugins: plugins.length,
      components: comps.length,
      quarantined,
      invalid,
      unavailable,
    };
  }

  /** Ensures migration rows created outside startup (e.g., direct DB inserts in tests) are visible. */
  lookupMcpComponent(input: {
    readonly serverId?: string | undefined;
    readonly serverName?: string | undefined;
    readonly includeDisabled?: boolean | undefined;
  }): {
    readonly plugin: PluginRow;
    readonly row: ComponentRow;
    readonly config: Record<string, unknown>;
    readonly ref: string;
    readonly entryId: string;
  } | null {
    this.ensureMigrated();
    const candidates = this.db
      .prepare(
        `SELECT c.* FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'mcp' AND p.source_type <> 'builtin'
         ORDER BY p.name ASC`,
      )
      .all() as unknown as ComponentRow[];
    const plugins = new Map<string, PluginRow>();
    for (const row of this.db.prepare('SELECT * FROM plugins').all() as unknown as PluginRow[]) {
      plugins.set(row.name, row);
    }
    const serverId = input.serverId;
    const serverName = input.serverName?.trim();
    const evaluate = (row: ComponentRow, plugin: PluginRow) => {
      const config = parseJson<Record<string, unknown>>(row.config_json, {});
      const ref = `${plugin.name}:${row.component_key}`;
      const entryId = deriveMcpEntryId({
        pluginName: plugin.name,
        componentKey: row.component_key,
        digest: row.digest,
        sourceType: plugin.source_type,
        installedAt: plugin.installed_at,
        config,
      });
      let strong = false;
      let loose = false;
      if (serverId !== undefined) {
        strong =
          ref === serverId ||
          entryId === serverId ||
          (plugin.source_type === 'legacy-mcp' &&
            (row.component_key === serverId ||
              config['id'] === serverId ||
              config['legacy_server_id'] === serverId));
        loose = loose || row.component_key === serverId;
      }
      if (serverName !== undefined) {
        strong =
          strong ||
          row.display_name === serverName ||
          config['name'] === serverName ||
          config['server_key'] === serverName;
        loose = loose || row.component_key === serverName;
      }
      return { plugin, row, config, ref, entryId, strong, loose };
    };
    const visible: Array<ReturnType<typeof evaluate>> = [];
    for (const row of candidates) {
      const plugin = plugins.get(row.plugin_name);
      if (!plugin) continue;
      if (!input.includeDisabled && (plugin.enabled !== 1 || row.enabled !== 1)) continue;
      const evaluated = evaluate(row, plugin);
      if (!evaluated.strong && !evaluated.loose) continue;
      visible.push(evaluated);
    }
    if (visible.length === 0) return null;
    const strongMatches = visible.filter((item) => item.strong);
    const selected = strongMatches.length > 0 ? strongMatches : visible;
    if (selected.length !== 1) {
      // Ambiguous names/keys across plugins must fail closed instead of routing to the wrong plugin.
      return null;
    }
    const hit = selected[0]!;
    return {
      plugin: hit.plugin,
      row: hit.row,
      config: hit.config,
      ref: hit.ref,
      entryId: hit.entryId,
    };
  }

  readMcpComponentByServerId(serverId: string): {
    readonly plugin: PluginRow;
    readonly row: ComponentRow;
    readonly config: Record<string, unknown>;
    readonly ref: string;
    readonly entryId: string;
  } | null {
    return this.lookupMcpComponent({ serverId, includeDisabled: true });
  }

  /** Freezes the MCP components approved/enabled at run start (capability expansion is next-run). */
  ensureRunMcpSnapshot(
    runId: string,
    nowIso = new Date().toISOString(),
  ): ReadonlyArray<{
    readonly ref: string;
    readonly plugin_name: string;
    readonly component_key: string;
    readonly digest: string;
    readonly entry_id: string;
    readonly signature: string;
  }> {
    this.ensureMigrated(nowIso);
    const key = 'worker.mcp_active_set.v1';
    const readExisting = (): ReadonlyArray<{
      readonly ref: string;
      readonly plugin_name: string;
      readonly component_key: string;
      readonly digest: string;
      readonly entry_id: string;
      readonly signature: string;
    }> | null => {
      try {
        const row = this.db
          .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
          .get(runId, key) as { value_json: string } | undefined;
        if (!row) return null;
        const parsed = JSON.parse(row.value_json) as { components?: unknown };
        if (!parsed || !Array.isArray(parsed.components)) return null;
        return parsed.components.filter(
          (
            item,
          ): item is {
            ref: string;
            plugin_name: string;
            component_key: string;
            digest: string;
            entry_id: string;
            signature: string;
          } =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as Record<string, unknown>)['ref'] === 'string' &&
            typeof (item as Record<string, unknown>)['digest'] === 'string',
        );
      } catch {
        return null;
      }
    };
    const existing = readExisting();
    if (existing) return existing;
    const rows = this.db
      .prepare(
        `SELECT c.plugin_name, c.component_key, c.digest, c.config_json,
                c.updated_at AS component_updated_at, p.installed_at AS plugin_installed_at,
                p.updated_at AS plugin_updated_at, p.source_type AS plugin_source_type
         FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'mcp' AND p.source_type <> 'builtin'
           AND p.enabled = 1 AND c.enabled = 1 AND c.status = 'ready'
           AND c.approval_state = 'approved' AND c.approved_digest = c.digest
         ORDER BY c.plugin_name ASC, c.component_key ASC`,
      )
      .all() as Array<{
      plugin_name: string;
      component_key: string;
      digest: string;
      config_json: string;
      component_updated_at: string;
      plugin_installed_at: string;
      plugin_updated_at: string;
      plugin_source_type: string;
    }>;
    const components = rows.map((row) => {
      const config = parseJson<Record<string, unknown>>(row.config_json, {});
      return {
        ref: `${row.plugin_name}:${row.component_key}`,
        plugin_name: row.plugin_name,
        component_key: row.component_key,
        digest: row.digest,
        entry_id: deriveMcpEntryId({
          pluginName: row.plugin_name,
          componentKey: row.component_key,
          digest: row.digest,
          sourceType: row.plugin_source_type,
          installedAt: row.plugin_installed_at,
          config,
        }),
        signature: `${row.component_updated_at}:${row.plugin_updated_at}`,
      };
    });
    try {
      withImmediateTxIfNeeded(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(run_id, key) DO NOTHING`,
          )
          .run(runId, key, JSON.stringify({ version: 1, frozen_at: nowIso, components }), nowIso);
      });
    } catch {
      // Run context is best-effort in minimal test harnesses; callers still check live state.
    }
    return readExisting() ?? components;
  }

  isRunMcpComponentActive(runId: string, ref: string, digest: string, signature: string): boolean {
    try {
      const snapshot = this.ensureRunMcpSnapshot(runId);
      const found = snapshot.find((item) => item.ref === ref);
      return Boolean(found && found.digest === digest && found.signature === signature);
    } catch {
      return false;
    }
  }

  ensurePluginDataDir(name: string): string {
    const dir = this.pluginDataDir(name);
    mkdirSync(dir, { recursive: true });
    secureDir(dir);
    return dir;
  }

  ensurePluginRootDir(name: string): string {
    const dir = this.pluginRoot(name);
    if (!existsSync(dir)) {
      throw new AiloraError('ERR_NOT_FOUND', `Plugin snapshot "${name}" is missing`);
    }
    return dir;
  }
}

export type { PluginDetail };

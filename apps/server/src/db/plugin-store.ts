import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  type PluginComponentType,
  type PluginDetail,
  type PluginPackageFormat,
  type PluginSourceType,
  type SkillMount,
} from '@ailora/protocol';
import type { DiscoveredSkillEntry, SkillAccessScope } from '../config/builtin-skills.js';
import {
  approveComponent,
  patchComponent,
  recordDryRunResult,
  recordMcpOutcome,
  restoreComponent,
  revokeComponent,
  setComponentEnabled,
} from './plugins/components.js';
import {
  pluginDataDir,
  pluginDataRoot,
  pluginRoot,
  pluginsRoot,
  readPluginDetails,
  stagingRoot,
} from './plugins/helpers.js';
import {
  applyRestoredComponentState,
  auditPlugins,
  reconcileRestoredHistory,
  removePlugin,
  setPluginEnabled,
} from './plugins/lifecycle.js';
import {
  ensureBuiltins,
  ensureMigrated,
  getPlugin,
  requirePlugin,
  resetMigrationCacheForTests,
} from './plugins/migration.js';
import {
  confirmStagedImport,
  installArchive,
  installFiles,
  rollbackComponent,
  stageArchive,
  stageDirectory,
  stageFiles,
} from './plugins/packages.js';
import {
  ensureRunMcpSnapshot,
  isRunMcpComponentActive,
  lookupMcpComponent,
  readMcpComponentByServerId,
} from './plugins/runtime-mcp.js';
import {
  buildConversationSkillFiles,
  discoverSkills,
  listEnabledPluginAgents,
  listEnabledSkillMounts,
  nextConversationPluginName,
  readPluginAgent,
  readSkill,
  recordSkillOutcome,
  resolveSkillScope,
  saveConversationSkill,
  stageConversationSkill,
} from './plugins/skills.js';
import {
  ensurePluginDataDir,
  ensurePluginRootDir,
  writeHistorySnapshot,
} from './plugins/snapshots.js';
import {
  BUILTIN_PLUGIN_NAME,
  type ConfirmStagedImportResult,
  type LoadedPluginAgentComponent,
  type McpComponentLookupResult,
  type PluginAuditResult,
  type PluginServiceOptions,
  type PluginStagePreview,
  type PluginStoreContext,
  type ReadSkillResult,
  type RunMcpSnapshotItem,
  type SaveConversationSkillResult,
  type StagedImportMeta,
} from './plugins/types.js';

export { BUILTIN_PLUGIN_NAME };
export type {
  LoadedPluginAgentComponent,
  PluginDetail,
  PluginServiceOptions,
  PluginStagePreview,
  StagedImportMeta,
};

export class PluginService {
  private schemaReadyCache = false;
  private readonly ctx: PluginStoreContext;

  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir: string,
    private readonly options: PluginServiceOptions = {},
  ) {
    this.ctx = {
      db: this.db,
      dataDir: this.dataDir,
      options: this.options,
      ensureSchema: () => this.ensureSchema(),
    };
  }

  pluginsRoot(): string {
    return pluginsRoot(this.dataDir);
  }

  pluginDataRoot(): string {
    return pluginDataRoot(this.dataDir);
  }

  pluginRoot(name: string): string {
    return pluginRoot(this.dataDir, name);
  }

  pluginDataDir(name: string): string {
    return pluginDataDir(this.dataDir, name);
  }

  stagingRoot(): string {
    return stagingRoot(this.dataDir);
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
        'Plugin tables are not migrated (0001_baseline.sql)',
      );
    }
  }

  // Preserved as a private instance method for history-snapshot hardening tests.
  private writeHistorySnapshot(
    name: string,
    digest: string,
    files: ReadonlyMap<string, Buffer>,
  ): boolean {
    return writeHistorySnapshot(this.dataDir, name, digest, files);
  }

  /** Seeds the read-only built-in plugin from bundled docs/skills. */
  ensureBuiltins(nowIso = new Date().toISOString()): void {
    ensureBuiltins(this.ctx, nowIso);
  }

  /**
   * Idempotently seeds built-ins and imports legacy disk `custom-skills/` directories
   * into the unified plugins tables (single source of truth).
   */
  ensureMigrated(nowIso = new Date().toISOString()): void {
    ensureMigrated(this.ctx, nowIso);
  }

  /** Test/admin helper to clear the process-level migration shortcut after wiping legacy data. */
  static resetMigrationCacheForTests(db: DatabaseSync): void {
    resetMigrationCacheForTests(db);
  }

  listPlugins(options?: {
    readonly includeBuiltin?: boolean | undefined;
  }): readonly PluginDetail[] {
    this.ensureMigrated();
    return readPluginDetails(this.db, this.dataDir, options);
  }

  /** Strictly read-only listing for GET routes; never initializes schema or legacy data. */
  listPluginsReadOnly(options?: {
    readonly includeBuiltin?: boolean | undefined;
  }): readonly PluginDetail[] {
    try {
      return readPluginDetails(this.db, this.dataDir, options);
    } catch {
      return [];
    }
  }

  getPlugin(name: string): PluginDetail | null {
    return getPlugin(this.ctx, name);
  }

  requirePlugin(name: string): PluginDetail {
    return requirePlugin(this.ctx, name);
  }

  stageFiles(
    files: ReadonlyMap<string, Buffer>,
    meta: {
      readonly sourceType: PluginSourceType;
      readonly sourceRef: string | null;
      readonly archiveSha256?: string | undefined;
      readonly preferredSkillName?: string | undefined;
      readonly packageFormatHint?: PluginPackageFormat | undefined;
    },
    nowIso = new Date().toISOString(),
  ): PluginStagePreview {
    return stageFiles(this.ctx, files, meta, nowIso);
  }

  stageArchive(
    zipBuffer: Buffer,
    meta: {
      readonly sourceType: PluginSourceType;
      readonly sourceRef: string | null;
      readonly archiveSha256?: string | undefined;
      readonly preferredSkillName?: string | undefined;
      readonly packageFormatHint?: PluginPackageFormat | undefined;
    },
  ): PluginStagePreview {
    return stageArchive(this.ctx, zipBuffer, meta);
  }

  stageDirectory(
    directoryPath: string,
    sourceType: PluginSourceType = 'directory',
    options?: {
      readonly preferredSkillName?: string | undefined;
      readonly packageFormatHint?: PluginPackageFormat | undefined;
      readonly sourceRef?: string | null | undefined;
    },
  ): PluginStagePreview {
    return stageDirectory(this.ctx, directoryPath, sourceType, options);
  }

  confirmStagedImport(
    ticketId: string,
    decision: 'confirm' | 'cancel',
    actor: string,
    nowIso = new Date().toISOString(),
    options?: {
      readonly approveSkillsOnConfirm?: boolean | undefined;
      readonly approveSandboxShell?: boolean | undefined;
      readonly approvedEgressDomains?: readonly string[] | undefined;
      readonly approvalId?: string | undefined;
      readonly expectedManifestSha256?: string | undefined;
    },
  ): ConfirmStagedImportResult {
    return confirmStagedImport(this.ctx, ticketId, decision, actor, nowIso, options);
  }

  installFiles(
    files: ReadonlyMap<string, Buffer>,
    meta: {
      readonly sourceType: PluginSourceType;
      readonly sourceRef: string | null;
      readonly archiveSha256?: string | undefined;
      readonly preferredSkillName?: string | undefined;
      readonly packageFormatHint?: PluginPackageFormat | undefined;
    },
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    return installFiles(this.ctx, files, meta, actor, nowIso);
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
    return installArchive(this.ctx, zipBuffer, meta, actor, nowIso);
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
    return applyRestoredComponentState(this.ctx, pluginName, backupComponents, nowIso);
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
    reconcileRestoredHistory(this.ctx, pluginName, backupComponents, nowIso);
  }

  setPluginEnabled(
    name: string,
    enabled: boolean,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    return setPluginEnabled(this.ctx, name, enabled, actor, nowIso);
  }

  removePlugin(
    name: string,
    actor: string,
    nowIso = new Date().toISOString(),
    preserveCardId?: string,
  ): void {
    removePlugin(this.ctx, name, actor, nowIso, preserveCardId);
  }

  approveComponent(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    actor: string,
    approvalId?: string | undefined,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    return approveComponent(this.ctx, pluginName, componentType, key, actor, approvalId, nowIso);
  }

  revokeComponent(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    return revokeComponent(this.ctx, pluginName, componentType, key, actor, nowIso);
  }

  /**
   * Single-level rollback to the previously approved version of a component.
   */
  rollbackComponent(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    return rollbackComponent(this.ctx, pluginName, componentType, key, actor, nowIso);
  }

  /**
   * Manual recovery for runtime consecutive-failure quarantine only.
   */
  restoreComponent(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    return restoreComponent(this.ctx, pluginName, componentType, key, actor, nowIso);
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
    return recordDryRunResult(
      this.ctx,
      pluginName,
      componentType,
      key,
      trialStatus,
      trialResult,
      actor,
      nowIso,
      expectedDigest,
    );
  }

  /** Records MCP runtime outcomes and auto-quarantines after 3 consecutive failures. */
  recordMcpOutcome(
    pluginName: string,
    componentKey: string,
    ok: boolean,
    errorSummary?: string | undefined,
    nowIso = new Date().toISOString(),
  ): void {
    recordMcpOutcome(this.ctx, pluginName, componentKey, ok, errorSummary, nowIso);
  }

  setComponentEnabled(
    pluginName: string,
    componentType: PluginComponentType,
    key: string,
    enabled: boolean,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    return setComponentEnabled(this.ctx, pluginName, componentType, key, enabled, actor, nowIso);
  }

  patchComponent(
    pluginName: string,
    key: string,
    rawPatch: unknown,
    actor: string,
    nowIso = new Date().toISOString(),
  ): PluginDetail {
    return patchComponent(this.ctx, pluginName, key, rawPatch, actor, nowIso);
  }

  discoverSkills(): readonly DiscoveredSkillEntry[] {
    return discoverSkills(this.ctx);
  }

  listEnabledSkillMounts(): readonly SkillMount[] {
    return listEnabledSkillMounts(this.ctx);
  }

  listEnabledPluginAgents(): readonly LoadedPluginAgentComponent[] {
    return listEnabledPluginAgents(this.ctx);
  }

  readPluginAgent(slug: string): LoadedPluginAgentComponent | null {
    return readPluginAgent(this.ctx, slug);
  }

  readSkill(slugRaw: string): ReadSkillResult {
    return readSkill(this.ctx, slugRaw);
  }

  resolveSkillScope(slug: string): SkillAccessScope | null {
    return resolveSkillScope(this.ctx, slug);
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
    return buildConversationSkillFiles(input);
  }

  nextConversationPluginName(slug: string): string {
    return nextConversationPluginName(this.ctx, slug);
  }

  /**
   * Validates + stages a conversation-created skill without committing (ADR-0062 §2.8).
   */
  stageConversationSkill(input: {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly instructionsMd: string;
    readonly allowedTools?: readonly string[] | undefined;
    readonly egressDomains?: readonly string[] | undefined;
  }): PluginStagePreview {
    return stageConversationSkill(this.ctx, input);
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
  ): SaveConversationSkillResult {
    return saveConversationSkill(this.ctx, input, actor, nowIso);
  }

  recordSkillOutcome(slugRaw: string, ok: boolean, nowIso = new Date().toISOString()): void {
    recordSkillOutcome(this.ctx, slugRaw, ok, nowIso);
  }

  /** Runs a full component audit: integrity, vetting quarantine, and status projection. */
  audit(actor = 'system:plugin_audit', nowIso = new Date().toISOString()): PluginAuditResult {
    return auditPlugins(this.ctx, actor, nowIso);
  }

  /** Ensures migration rows created outside startup (e.g., direct DB inserts in tests) are visible. */
  lookupMcpComponent(input: {
    readonly serverId?: string | undefined;
    readonly serverName?: string | undefined;
    readonly includeDisabled?: boolean | undefined;
  }): McpComponentLookupResult | null {
    return lookupMcpComponent(this.ctx, input);
  }

  readMcpComponentByServerId(serverId: string): McpComponentLookupResult | null {
    return readMcpComponentByServerId(this.ctx, serverId);
  }

  /** Freezes the MCP components approved/enabled at run start (capability expansion is next-run). */
  ensureRunMcpSnapshot(
    runId: string,
    nowIso = new Date().toISOString(),
  ): ReadonlyArray<RunMcpSnapshotItem> {
    return ensureRunMcpSnapshot(this.ctx, runId, nowIso);
  }

  isRunMcpComponentActive(runId: string, ref: string, digest: string, signature: string): boolean {
    return isRunMcpComponentActive(this.ctx, runId, ref, digest, signature);
  }

  ensurePluginDataDir(name: string): string {
    return ensurePluginDataDir(this.dataDir, name);
  }

  ensurePluginRootDir(name: string): string {
    return ensurePluginRootDir(this.dataDir, name);
  }
}

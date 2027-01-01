import type { DatabaseSync } from 'node:sqlite';
import type {
  BuiltinSubagentTemplate,
  CustomSubagentToolConfig,
  PluginComponentType,
  PluginDetail,
  PluginHookIsolationNotice,
  PluginPackageFormat,
  PluginSourceType,
  PluginSuggestedPermissions,
  SkillManifest,
} from '@ailora/protocol';
import type { DiscoveredSkillEntry, SkillAccessScope } from '../../config/builtin-skills.js';

export const BUILTIN_PLUGIN_NAME = 'ailora-builtin';
export const LEGACY_MIGRATION_META_KEY = 'plugins_legacy_migration_v1';
export const STAGED_IMPORT_TTL_MS = 30 * 60 * 1000;
export const MIGRATED_DBS = new WeakSet<DatabaseSync>();

export interface PluginServiceOptions {
  /** Optional best-effort secret cleanup used when a plugin is removed. */
  readonly deleteSecret?: ((handle: string) => void) | undefined;
}

export interface PluginStoreContext {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly options: PluginServiceOptions;
  ensureSchema(): void;
}

export interface PluginRow {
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

export interface ComponentRow {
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
  readonly package_format: PluginPackageFormat;
  readonly source_type: PluginSourceType;
  readonly source_ref: string | null;
  readonly archive_sha256: string;
  readonly manifest_sha256: string;
  readonly file_list: readonly string[];
  readonly script_files: readonly string[];
  readonly hook_isolation_notices: readonly PluginHookIsolationNotice[];
  readonly suggested_permissions?: PluginSuggestedPermissions | undefined;
  readonly warnings: readonly string[];
  readonly components: ReadonlyArray<Record<string, unknown>>;
  readonly requires_confirmation: true;
}

export interface StagedImportMeta {
  readonly ticket_id: string;
  readonly source_type: PluginSourceType;
  readonly source_ref: string | null;
  readonly archive_sha256: string;
  readonly package_format?: PluginPackageFormat | undefined;
  readonly preferred_skill_name?: string | undefined;
  readonly expected_manifest_sha256?: string | undefined;
  readonly created_at: string;
}

export interface StagedSnapshotPaths {
  readonly name: string;
  readonly stagingDir: string;
  readonly targetDir: string;
  readonly backupDir: string;
}

export interface ActivatedSnapshotSwap {
  readonly targetDir: string;
  readonly backupDir: string;
  readonly hadTarget: boolean;
}

export interface PluginSourceMeta {
  readonly sourceType: PluginSourceType;
  readonly sourceRef: string | null;
  readonly archiveSha256?: string | undefined;
  readonly preferredSkillName?: string | undefined;
  readonly packageFormatHint?: PluginPackageFormat | undefined;
}

export interface McpComponentLookupResult {
  readonly plugin: PluginRow;
  readonly row: ComponentRow;
  readonly config: Record<string, unknown>;
  readonly ref: string;
  readonly entryId: string;
}

export interface RunMcpSnapshotItem {
  readonly ref: string;
  readonly plugin_name: string;
  readonly component_key: string;
  readonly digest: string;
  readonly entry_id: string;
  readonly signature: string;
}

export interface ReadSkillResult {
  readonly ok: boolean;
  readonly error?: string | undefined;
  readonly entry?: DiscoveredSkillEntry | undefined;
  readonly content?: string | undefined;
  readonly scope?: SkillAccessScope | undefined;
  readonly manifest?: SkillManifest | undefined;
  readonly pluginName?: string | undefined;
  readonly mountName?: string | undefined;
  readonly packageFormat?: PluginPackageFormat | undefined;
  readonly scriptFiles?: readonly string[] | undefined;
  readonly referenceFiles?: readonly string[] | undefined;
  readonly assetFiles?: readonly string[] | undefined;
}

export interface LoadedPluginAgentComponent {
  readonly pluginName: string;
  readonly componentKey: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly baseTemplate: BuiltinSubagentTemplate;
  readonly toolConfig: CustomSubagentToolConfig;
  readonly resolvedTools: readonly string[];
  readonly bodyMd: string;
  readonly filePath: string;
}

export interface SaveConversationSkillResult {
  readonly ok: boolean;
  readonly error?: string | undefined;
  readonly pluginName?: string | undefined;
  readonly slug?: string | undefined;
  readonly manifest?: SkillManifest | undefined;
  readonly pendingApproval?: boolean | undefined;
}

export interface PluginAuditResult {
  readonly ok: boolean;
  readonly plugins: number;
  readonly components: number;
  readonly quarantined: string[];
  readonly invalid: string[];
  readonly unavailable: string[];
}

export type ConfirmStagedImportResult =
  PluginDetail | { readonly ok: true; readonly cancelled: true; readonly ticket_id: string };

import {
  AiloraError,
  VoiceConfigSchema,
  type AutonomyGrant,
  type AutonomyGrantSpec,
  type EmailProvider,
  type VoiceConfig,
} from '@ailora/protocol';
import { z } from 'zod';
import { validateOwnerId } from '../../db/index.js';
import type { ProvidersConfigV2 } from '../../llm/index.js';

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

export const RestoredUiPrefsSchema = z.object({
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

export const SAFE_BACKUP_BINARY_PREFIXES = [
  'library/',
  'uploads/',
  'media/',
  'bundles/',
  'boards/',
  'goals/',
  'workspace/',
] as const;

/** ADR-0123: User-persistent shared workspace subdirectories packaged in encrypted/ZIP backups. */
export const BACKUP_SHARED_WORKSPACE_EXPORT_SUBDIRS = ['projects', 'files', 'agents'] as const;

/** ADR-0123: Ephemeral/reconstructible directory segments excluded from both export and restore. */
export const BACKUP_EXCLUDED_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  '.venv',
  'venv',
  'node_modules',
  '__pycache__',
  '.git',
]);

export function isBlockedBackupBinaryPath(canonicalRel: string): boolean {
  const lowerRel = canonicalRel.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const segments = lowerRel.split('/').filter(Boolean);
  if (segments.some((seg) => BACKUP_EXCLUDED_DIR_SEGMENTS.has(seg))) {
    return true;
  }
  if (lowerRel === 'tasks' || lowerRel.startsWith('tasks/')) {
    return true;
  }
  return (
    lowerRel === 'workspace/plugins' ||
    lowerRel.startsWith('workspace/plugins/') ||
    lowerRel === 'workspace/plugin-data' ||
    lowerRel.startsWith('workspace/plugin-data/') ||
    lowerRel === 'workspace/runs' ||
    lowerRel.startsWith('workspace/runs/') ||
    lowerRel === 'workspace/.scratch' ||
    lowerRel.startsWith('workspace/.scratch/') ||
    lowerRel === 'workspace/tools' ||
    lowerRel.startsWith('workspace/tools/') ||
    lowerRel === 'workspace/goals' ||
    lowerRel.startsWith('workspace/goals/') ||
    lowerRel === 'workspace/skills' ||
    lowerRel.startsWith('workspace/skills/')
  );
}

export function validateBackupOwnerId(label: string, raw: unknown): string {
  const ownerId = String(raw ?? '');
  try {
    return validateOwnerId(ownerId);
  } catch {
    throw new AiloraError('ERR_VALIDATION', `Backup ${label} id "${ownerId}" is invalid`);
  }
}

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

export interface ParsedRestoreBundle {
  readonly scopes: BackupScope[];
  readonly snapshot: ScopedSnapshotPayload;
  readonly binaryFiles: ReadonlyMap<string, Buffer>;
  readonly pluginFiles: ReadonlyMap<string, ReadonlyMap<string, Buffer>>;
}

export interface RestoreBackupOptions {
  /** Shared schema + outbound validator (from the ModelGateway) for restored settings. */
  readonly validateModelConfig?: ((raw: unknown) => Promise<ProvidersConfigV2>) | undefined;
  /** Deletes one-time elicitation vault handles abandoned when a plugin is replaced. */
  readonly deleteSecret?: ((handle: string) => boolean | void) | undefined;
}

export type RestoreBackupInput =
  | {
      readonly format: 'zip';
      readonly zipBuffer: Buffer;
      readonly scopes?: readonly BackupScope[] | undefined;
    }
  | {
      readonly format: 'legacy_json';
      readonly data: Record<string, unknown>;
      readonly scopes?: readonly BackupScope[] | undefined;
    };

export interface RestoreBackupResult {
  readonly ok: boolean;
  readonly dry_run: boolean;
  readonly scopes: readonly BackupScope[];
  readonly counts: Record<string, number>;
  readonly restored_at?: string | undefined;
}

export interface RestoredAutonomyGrantEntry {
  readonly grant: AutonomyGrant;
  readonly spec: AutonomyGrantSpec;
}

export interface RestoredEmailAccountRow {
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
}

export interface RestoredBundleEntry {
  readonly storagePath: string;
  readonly manifestJson: string;
}

export interface RestorePreflightPlan {
  readonly bundle: ParsedRestoreBundle;
  readonly scopeSet: ReadonlySet<BackupScope>;
  readonly nowIso: string;
  readonly restoredModelConfig: ProvidersConfigV2 | null;
  readonly restoredAutonomyGrants: readonly RestoredAutonomyGrantEntry[];
  readonly restoredEmailAccounts: readonly RestoredEmailAccountRow[];
  readonly threads: readonly Record<string, unknown>[];
  readonly messages: readonly Record<string, unknown>[];
  readonly summaries: readonly Record<string, unknown>[];
  readonly episodes: readonly Record<string, unknown>[];
  readonly pinnedFacts: readonly Record<string, unknown>[];
  readonly goals: readonly Record<string, unknown>[];
  readonly claims: readonly Record<string, unknown>[];
  readonly identityDocs: readonly Record<string, unknown>[];
  readonly libraryItems: readonly Record<string, unknown>[];
  readonly restoredLibraryRevisions: readonly Record<string, unknown>[];
  readonly restoredBundles: ReadonlyMap<string, RestoredBundleEntry>;
  readonly allowedBundleBlobPaths: ReadonlySet<string>;
  readonly allowedRevisionSnapshotPaths: ReadonlySet<string>;
  readonly boards: readonly Record<string, unknown>[];
  readonly routines: readonly Record<string, unknown>[];
  readonly backupPlugins: readonly Record<string, unknown>[];
  readonly backupPluginComponents: readonly Record<string, unknown>[];
  readonly memoriesHasGoalCas: boolean;
  readonly memoriesHasAppKv: boolean;
  readonly boardsHasAppKv: boolean;
  readonly restoredGoalWorkspaces: readonly Record<string, unknown>[];
  readonly restoredGoalRevisions: readonly Record<string, unknown>[];
  readonly restoredGoalFiles: readonly Record<string, unknown>[];
  readonly restoredGoalReadmes: readonly Record<string, unknown>[];
  readonly restoredGoalAppKv: readonly Record<string, unknown>[];
  readonly restoredBoardAppKv: readonly Record<string, unknown>[];
  readonly allowedWorkspaceBlobPaths: ReadonlySet<string>;
  readonly preparedBoardConfigJson: ReadonlyMap<string, string>;
  readonly legacyBoardStateRows: readonly Record<string, unknown>[];
  readonly legacyGeneratedBlobs: ReadonlyMap<string, Buffer>;
  readonly counts: Record<string, number>;
}

export interface ThreadResolver {
  readonly threadExists: (threadId: string) => boolean;
  readonly resolveRestoredThreadId: (raw: unknown) => string;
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

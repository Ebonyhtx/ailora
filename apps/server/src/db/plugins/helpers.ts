import { chmodSync, existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AGENT_PLUGIN_SCHEMA_URL,
  CLAUDE_PLUGIN_MANIFEST_REL_PATH,
  PLUGIN_NAME_PATTERN,
  PluginHookIsolationNoticeSchema,
  PluginHookIsolationStatusSchema,
  PluginNameSchema,
  PluginSuggestedPermissionsSchema,
  type PluginApprovalState,
  type PluginComponentRecord,
  type PluginComponentStatus,
  type PluginComponentType,
  type PluginDetail,
  type PluginHookIsolationNotice,
  type PluginHookIsolationStatus,
  type PluginPackageFormat,
  type PluginSourceType,
  type PluginStatus,
  type PluginSuggestedPermissions,
} from '@ailora/protocol';
import {
  computeAggregatePluginStatus,
  computeMcpComponentDigest,
  mcpDigestInputFromConfig,
  sanitizePluginNameSeed,
  sha256Hex,
  type McpComponentDigestOptions,
  type ParsedPluginComponent,
  type ParsedPluginPackage,
} from '../../config/plugin-format.js';
import type { ComponentRow, PluginRow } from './types.js';

export function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function isPluginStatus(v: unknown): v is PluginStatus {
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

export function isComponentStatus(v: unknown): v is PluginComponentStatus {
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

export function isApprovalState(v: unknown): v is PluginApprovalState {
  return v === 'not_required' || v === 'pending' || v === 'approved' || v === 'revoked';
}

export function secureDir(dir: string): void {
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on Windows / filesystems without POSIX modes.
  }
}

export function pluginsRoot(dataDir: string): string {
  return join(dataDir, 'workspace', 'plugins');
}

export function pluginDataRoot(dataDir: string): string {
  return join(dataDir, 'workspace', 'plugin-data');
}

export function pluginRoot(dataDir: string, name: string): string {
  const clean = PluginNameSchema.parse(name);
  return resolve(pluginsRoot(dataDir), clean);
}

export function pluginDataDir(dataDir: string, name: string): string {
  const clean = PluginNameSchema.parse(name);
  return resolve(pluginDataRoot(dataDir), clean);
}

export function stagingRoot(dataDir: string): string {
  return join(dataDir, 'cache', 'plugin-staging');
}

export function historyRoot(dataDir: string, name: string): string {
  return join(pluginRoot(dataDir, name), '.history');
}

export function historySnapshotDir(dataDir: string, name: string, digest: string): string | null {
  if (!/^[a-f0-9]{64}$/.test(digest)) return null;
  const root = historyRoot(dataDir, name);
  const target = resolve(root, digest);
  if (!target.startsWith(root + sep)) return null;
  return target;
}

export function isHookIsolationBlocked(config: Readonly<Record<string, unknown>>): boolean {
  const status = config['hook_isolation_status'];
  return (
    config['host_command_disabled'] === true ||
    status === 'host_command_disabled' ||
    status === 'unsupported_disabled'
  );
}

export function rowToComponent(row: ComponentRow): PluginComponentRecord {
  const error = parseJson<Record<string, unknown>>(row.error_json, {});
  const config = parseJson<Record<string, unknown>>(row.config_json, {});
  const parsedHookStatus = PluginHookIsolationStatusSchema.safeParse(
    config['hook_isolation_status'],
  );
  const hookIsolationStatus: PluginHookIsolationStatus | null = parsedHookStatus.success
    ? parsedHookStatus.data
    : null;
  const hostCommandDisabled =
    typeof config['host_command_disabled'] === 'boolean'
      ? config['host_command_disabled']
      : hookIsolationStatus === 'host_command_disabled'
        ? true
        : undefined;
  const isolationNotice =
    typeof config['isolation_notice'] === 'string' && config['isolation_notice'].trim().length > 0
      ? config['isolation_notice'].trim().slice(0, 500)
      : null;
  const parsedSuggested = PluginSuggestedPermissionsSchema.safeParse(
    config['suggested_permissions'],
  );
  return {
    plugin_name: row.plugin_name,
    component_type: row.component_type,
    component_key: row.component_key,
    source_path: row.source_path,
    display_name: row.display_name,
    digest: row.digest,
    enabled: row.enabled === 1,
    status: isComponentStatus(row.status) ? row.status : 'invalid',
    config,
    allowed_tools: parseJson<string[]>(row.allowed_tools_json, []),
    egress_domains: parseJson<string[]>(row.egress_domains_json, []),
    ...(hookIsolationStatus !== null ? { hook_isolation_status: hookIsolationStatus } : {}),
    ...(hostCommandDisabled !== undefined ? { host_command_disabled: hostCommandDisabled } : {}),
    ...(isolationNotice !== null ? { isolation_notice: isolationNotice } : {}),
    ...(parsedSuggested.success ? { suggested_permissions: parsedSuggested.data } : {}),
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

export function componentRowFromParsed(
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

export function computePluginStatus(
  enabled: boolean,
  components: readonly ComponentRow[],
): PluginStatus {
  return computeAggregatePluginStatus(
    enabled,
    components.map((c) => c.status),
  );
}

export function baseComponentStatus(
  row: ComponentRow,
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
  if (row.component_type === 'hook') {
    if (isHookIsolationBlocked(config)) return 'disabled';
    return 'ready';
  }
  if (row.component_type === 'agent') {
    return 'ready';
  }
  return 'ready';
}

export function previewFromParsed(
  parsed: ParsedPluginPackage,
): ReadonlyArray<Record<string, unknown>> {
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
    ...(c.hookIsolationStatus ? { hook_isolation_status: c.hookIsolationStatus } : {}),
    ...(c.hostCommandDisabled !== undefined
      ? { host_command_disabled: c.hostCommandDisabled }
      : {}),
    ...(c.isolationNotice ? { isolation_notice: c.isolationNotice } : {}),
    ...(c.suggestedPermissions ? { suggested_permissions: c.suggestedPermissions } : {}),
    vetting_status: c.vettingStatus,
    quarantine_reason: c.quarantineReason,
    error: c.error,
    config: c.config,
  }));
}

export function buildLegacySkillFiles(input: {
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

export function upsertPluginRow(
  db: DatabaseSync,
  input: {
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
  },
): void {
  const existing = db.prepare('SELECT * FROM plugins WHERE name = ?').get(input.name) as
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
  db.prepare(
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
  ).run(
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

export function uniquePluginName(
  db: DatabaseSync,
  seed: string,
  sourceType: PluginSourceType,
  sourceRef: string,
): string {
  const base = sanitizePluginNameSeed(seed, sourceType);
  const existing = db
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

export function mapPluginDetail(
  dataDir: string,
  p: PluginRow,
  comps: readonly ComponentRow[],
): PluginDetail {
  const mappedComponents = comps.map((comp) => {
    const record = rowToComponent(comp);
    const snapshotDir = record.previous_approved_digest
      ? historySnapshotDir(dataDir, p.name, record.previous_approved_digest)
      : null;
    const rollbackAvailable = Boolean(snapshotDir && existsSync(snapshotDir));
    return { ...record, rollback_available: rollbackAvailable };
  });
  const isClaudePlugin =
    mappedComponents.some((c) => c.config['package_format'] === 'claude_plugin_v1') ||
    (p.source_type !== 'builtin' &&
      p.source_type !== 'direct_mcp' &&
      p.source_type !== 'legacy-mcp' &&
      existsSync(join(pluginRoot(dataDir, p.name), CLAUDE_PLUGIN_MANIFEST_REL_PATH)));
  const isAgentSkillsDir =
    !isClaudePlugin &&
    mappedComponents.some(
      (c) =>
        c.component_type === 'skill' &&
        (c.config['package_format'] === 'agentskills_dir_v1' || c.source_path === 'SKILL.md'),
    );
  const packageFormat: PluginPackageFormat = isClaudePlugin
    ? 'claude_plugin_v1'
    : isAgentSkillsDir
      ? 'agentskills_dir_v1'
      : 'agent_plugin_v1';

  const hookIsolationNotices: PluginHookIsolationNotice[] = [];
  let suggestedSandboxShell = false;
  const suggestedDomains: string[] = [];
  const suggestedDomainSet = new Set<string>();
  const suggestedReasons: string[] = [];
  const suggestedReasonSet = new Set<string>();
  let hasSuggested = false;

  for (const comp of mappedComponents) {
    if (
      comp.component_type === 'hook' &&
      comp.hook_isolation_status &&
      comp.hook_isolation_status !== 'declarative_allowed' &&
      comp.isolation_notice
    ) {
      const event = typeof comp.config['event'] === 'string' ? comp.config['event'] : undefined;
      const parsedNotice = PluginHookIsolationNoticeSchema.safeParse({
        hook_key: comp.component_key,
        ...(event ? { event: event.slice(0, 80) } : {}),
        status: comp.hook_isolation_status,
        host_command_disabled: comp.host_command_disabled === true,
        isolation_notice: comp.isolation_notice,
      });
      if (parsedNotice.success && hookIsolationNotices.length < 64) {
        hookIsolationNotices.push(parsedNotice.data);
      }
    }
    if (comp.suggested_permissions) {
      hasSuggested = true;
      if (comp.suggested_permissions.sandbox_shell) suggestedSandboxShell = true;
      for (const d of comp.suggested_permissions.egress_domains) {
        if (!suggestedDomainSet.has(d)) {
          suggestedDomainSet.add(d);
          suggestedDomains.push(d);
        }
      }
      for (const r of comp.suggested_permissions.reasons) {
        if (!suggestedReasonSet.has(r) && suggestedReasons.length < 24) {
          suggestedReasonSet.add(r);
          suggestedReasons.push(r);
        }
      }
    }
  }

  let suggestedPermissions: PluginSuggestedPermissions | undefined;
  if (hasSuggested) {
    const parsed = PluginSuggestedPermissionsSchema.safeParse({
      sandbox_shell: suggestedSandboxShell,
      egress_domains: suggestedDomains,
      reasons: suggestedReasons,
    });
    if (parsed.success) suggestedPermissions = parsed.data;
  }

  return {
    name: p.name,
    display_name: p.display_name,
    description: p.description,
    version: p.version,
    package_format: packageFormat,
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
    ...(hookIsolationNotices.length > 0 ? { hook_isolation_notices: hookIsolationNotices } : {}),
    ...(suggestedPermissions ? { suggested_permissions: suggestedPermissions } : {}),
    components: mappedComponents,
  };
}

export function readPluginDetails(
  db: DatabaseSync,
  dataDir: string,
  options?: { readonly includeBuiltin?: boolean | undefined },
): readonly PluginDetail[] {
  const includeBuiltin = options?.includeBuiltin === true;
  const plugins = (includeBuiltin
    ? db
        .prepare("SELECT * FROM plugins ORDER BY source_type = 'builtin' DESC, display_name ASC")
        .all()
    : db
        .prepare("SELECT * FROM plugins WHERE source_type <> 'builtin' ORDER BY display_name ASC")
        .all()) as unknown as PluginRow[];
  const comps = db
    .prepare('SELECT * FROM plugin_components ORDER BY component_type ASC, component_key ASC')
    .all() as unknown as ComponentRow[];
  const byPlugin = new Map<string, ComponentRow[]>();
  for (const comp of comps) {
    const list = byPlugin.get(comp.plugin_name) ?? [];
    list.push(comp);
    byPlugin.set(comp.plugin_name, list);
  }
  return plugins.map((p) => mapPluginDetail(dataDir, p, byPlugin.get(p.name) ?? []));
}

export function getComponentRow(
  db: DatabaseSync,
  pluginName: string,
  componentType: PluginComponentType,
  key: string,
): ComponentRow {
  const row = db
    .prepare(
      'SELECT * FROM plugin_components WHERE plugin_name = ? AND component_type = ? AND component_key = ?',
    )
    .get(pluginName, componentType, key) as ComponentRow | undefined;
  if (!row) {
    throw new AiloraError('ERR_NOT_FOUND', `Plugin component "${pluginName}/${key}" not found`);
  }
  return row;
}

export function refreshPluginStatus(db: DatabaseSync, pluginName: string, nowIso: string): void {
  const plugin = db.prepare('SELECT enabled FROM plugins WHERE name = ?').get(pluginName) as
    { enabled: number } | undefined;
  if (!plugin) return;
  const comps = db
    .prepare('SELECT * FROM plugin_components WHERE plugin_name = ?')
    .all(pluginName) as unknown as ComponentRow[];
  const status = computePluginStatus(plugin.enabled === 1, comps);
  db.prepare('UPDATE plugins SET status = ?, updated_at = ? WHERE name = ?').run(
    status,
    nowIso,
    pluginName,
  );
}

export function isPackagedPluginSource(sourceType: PluginSourceType): boolean {
  return sourceType !== 'legacy-mcp' && sourceType !== 'direct_mcp' && sourceType !== 'builtin';
}

export function resolvePackagedMcpDigestOptions(
  dataDir: string,
  pluginName: string,
  sourceType: PluginSourceType,
  transport: string,
): McpComponentDigestOptions | undefined {
  if (
    isPackagedPluginSource(sourceType) &&
    (transport === 'stdio_sandbox' || transport === 'stdio')
  ) {
    return { pluginRootDir: pluginRoot(dataDir, pluginName) };
  }
  return undefined;
}

/**
 * Verifies real on-disk script content digests for packaged local stdio MCP components
 * against the recorded installation digest, throwing ERR_SKILL_UNTRUSTED on drift.
 */
export function verifyPackagedMcpOnDiskDigest(
  dataDir: string,
  plugin: Pick<PluginDetail, 'name' | 'version' | 'source_type'>,
  row: Pick<ComponentRow, 'component_key' | 'digest'>,
  config: Record<string, unknown>,
  displayKey: string,
  actionVerb: 'approving' | 'restoring' | 'configuring',
): McpComponentDigestOptions | undefined {
  const transport = String(config['transport'] ?? config['type'] ?? '');
  const digestOptions = resolvePackagedMcpDigestOptions(
    dataDir,
    plugin.name,
    plugin.source_type,
    transport,
  );
  if (!digestOptions) return undefined;
  const serverKey = String(config['server_key'] ?? row.component_key);
  const recomputed = computeMcpComponentDigest(
    String(config['plugin_version'] ?? plugin.version),
    mcpDigestInputFromConfig(serverKey, config),
    digestOptions,
  );
  if (recomputed !== row.digest) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `MCP component "${plugin.name}/${displayKey}" files changed on disk since installation; reinstall before ${actionVerb}`,
    );
  }
  return digestOptions;
}

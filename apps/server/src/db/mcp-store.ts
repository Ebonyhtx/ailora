import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  DirectMcpProposalSchema,
  DirectMcpServerCreateSchema,
  DirectMcpServerPatchSchema,
  PluginNameSchema,
  isSafeMcpEnvValue,
  isSafeMcpHeaderValue,
  isValidEgressDomain,
  type DirectMcpProposal,
  type DirectMcpServerCreate,
  type DirectMcpServerPatch,
  type DirectMcpToolOverride,
  type DirectMcpTransport,
  type RiskTier,
} from '@ailora/protocol';
import { isLoopbackHost } from '../config/env.js';
import {
  computeAggregatePluginStatus,
  computeMcpComponentDigest,
  containsPlaintextSecretValue,
  deriveMcpEntryId,
  mcpDigestInputFromConfig,
  sanitizePluginNameSeed,
  sha256Hex,
  type McpComponentDigestOptions,
} from '../config/plugin-format.js';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from './tx.js';

export interface McpServerRowView {
  readonly id: string;
  readonly name: string;
  readonly transport: DirectMcpTransport;
  readonly endpoint_or_cmd: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly env: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly manifest_sha256: string;
  readonly allowlist_json: string;
  readonly tool_policies_json: string;
  readonly enabled: boolean;
  readonly created_at: string;
  readonly updated_at: string;
  readonly plugin_name: string;
  readonly component_key: string;
  readonly source_type: string;
  readonly approval_state: string;
  readonly status: string;
  readonly allowlist: readonly string[];
  readonly auth_mode: 'none' | 'surrogate_header' | 'oauth2_pkce';
  readonly default_risk_tier: RiskTier;
  readonly elicitation_policy: 'deny' | 'approval_gated';
  readonly stateless: boolean;
  readonly credential_handles: readonly string[];
  readonly tool_overrides: Readonly<Record<string, DirectMcpToolOverride>>;
  readonly policies: Record<string, unknown>;
}

interface JoinedMcpRow {
  readonly plugin_name: string;
  readonly plugin_display_name: string;
  readonly plugin_version: string;
  readonly plugin_source_type: string;
  readonly plugin_enabled: number;
  readonly plugin_installed_at: string;
  readonly component_key: string;
  readonly display_name: string;
  readonly digest: string;
  readonly enabled: number;
  readonly status: string;
  readonly config_json: string;
  readonly egress_domains_json: string;
  readonly approval_state: string;
  readonly created_at: string;
  readonly updated_at: string;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function normalizeTransport(raw: unknown): DirectMcpTransport {
  if (raw === 'stdio') return 'stdio';
  if (raw === 'stdio_sandbox') return 'stdio_sandbox';
  if (raw === 'sse') return 'sse';
  return 'streamable_http';
}

function normalizeStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function normalizeToolOverrides(raw: unknown): Record<string, DirectMcpToolOverride> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, DirectMcpToolOverride> = {};
  for (const [toolName, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const riskTier: RiskTier =
      obj['risk_tier'] === 'low' || obj['risk_tier'] === 'high' ? obj['risk_tier'] : 'medium';
    out[toolName] = {
      risk_tier: riskTier,
      disabled: obj['disabled'] === true,
    };
  }
  return out;
}

function joinedRowToView(row: JoinedMcpRow): McpServerRowView {
  const config = parseJsonObject(row.config_json);
  const transport = normalizeTransport(config['transport']);
  const id = deriveMcpEntryId({
    pluginName: row.plugin_name,
    componentKey: row.component_key,
    digest: row.digest,
    sourceType: row.plugin_source_type,
    installedAt: row.plugin_installed_at,
    config,
  });
  const egress = Array.isArray(config['egress_allowlist'])
    ? config['egress_allowlist'].map((v) => String(v))
    : parseJsonStringArray(row.egress_domains_json);
  const authMode: 'none' | 'surrogate_header' | 'oauth2_pkce' =
    config['auth_mode'] === 'surrogate_header' || config['auth_mode'] === 'oauth2_pkce'
      ? config['auth_mode']
      : 'none';
  const defaultRiskTier: RiskTier =
    config['default_risk_tier'] === 'low' || config['default_risk_tier'] === 'high'
      ? config['default_risk_tier']
      : 'medium';
  const elicitationPolicy: 'deny' | 'approval_gated' =
    transport === 'stdio_sandbox'
      ? 'deny'
      : config['elicitation_policy'] === 'deny'
        ? 'deny'
        : 'approval_gated';
  const stateless =
    typeof config['stateless'] === 'boolean' ? config['stateless'] : transport !== 'stdio';
  const args = Array.isArray(config['args']) ? config['args'].map((v) => String(v)) : [];
  const cwd =
    typeof config['cwd'] === 'string' && config['cwd'] !== '.' ? config['cwd'] : undefined;
  const env = normalizeStringRecord(config['env']);
  const headers = normalizeStringRecord(config['headers']);
  const credentialHandles = Array.isArray(config['credential_handles'])
    ? config['credential_handles'].map((v) => String(v))
    : [];
  const toolOverrides = normalizeToolOverrides(config['tool_overrides']);
  const policies: Record<string, unknown> = {
    auth_mode: authMode,
    default_risk_tier: defaultRiskTier,
    elicitation_policy: elicitationPolicy,
    stateless,
    ...(typeof config['protocol_version'] === 'string'
      ? { protocol_version: config['protocol_version'] }
      : {}),
    ...(args.length > 0 ? { args } : {}),
    ...(cwd ? { cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(config['oauth'] ? { oauth: config['oauth'] } : {}),
    ...(credentialHandles.length > 0 ? { credential_handles: credentialHandles } : {}),
    ...(Object.keys(toolOverrides).length > 0 ? { tool_overrides: toolOverrides } : {}),
  };

  return {
    id,
    name: String(config['name'] ?? row.display_name),
    transport,
    endpoint_or_cmd: String(config['command_or_url'] ?? ''),
    args,
    ...(cwd ? { cwd } : {}),
    env,
    headers,
    manifest_sha256: String(config['manifest_sha256'] ?? ''),
    allowlist_json: JSON.stringify(egress),
    tool_policies_json: JSON.stringify(policies),
    enabled: row.plugin_enabled === 1 && row.enabled === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    plugin_name: row.plugin_name,
    component_key: row.component_key,
    source_type: row.plugin_source_type,
    approval_state: row.approval_state,
    status: row.status,
    allowlist: egress,
    auth_mode: authMode,
    default_risk_tier: defaultRiskTier,
    elicitation_policy: elicitationPolicy,
    stateless,
    credential_handles: credentialHandles,
    tool_overrides: toolOverrides,
    policies,
  };
}

export function validateDirectMcpConfig(input: {
  readonly transport: DirectMcpTransport;
  readonly endpoint_or_cmd: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly allowlist?: readonly string[] | undefined;
  readonly auth_mode: 'none' | 'surrogate_header' | 'oauth2_pkce';
  readonly oauth?: Record<string, unknown> | undefined;
  readonly confirmed?: boolean | undefined;
  readonly requireConfirmationForStdio: boolean;
}): {
  readonly endpointOrCmd: string;
  readonly allowlist: readonly string[];
} {
  const endpointOrCmd = input.endpoint_or_cmd.trim();
  if (!endpointOrCmd || endpointOrCmd.includes('\0')) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid MCP command or URL');
  }
  if (input.cwd !== undefined && (input.cwd.includes('\0') || input.cwd.trim().length === 0)) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid MCP working directory');
  }
  for (const arg of input.args ?? []) {
    if (arg.includes('\0')) {
      throw new AiloraError('ERR_VALIDATION', 'MCP command arguments cannot contain NUL bytes');
    }
  }
  for (const [k, v] of Object.entries(input.env ?? {})) {
    if (v.includes('\0') || !isSafeMcpEnvValue(k, v) || containsPlaintextSecretValue(v)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Plaintext secret or invalid value forbidden in MCP env "${k}"; store secrets in Vault and pass a cred:// handle`,
      );
    }
  }
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (
      v.includes('\0') ||
      /[\r\n]/.test(k) ||
      /[\r\n]/.test(v) ||
      !isSafeMcpHeaderValue(k, v) ||
      containsPlaintextSecretValue(v)
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Plaintext secret or invalid value forbidden in MCP header "${k}"; store secrets in Vault and pass a cred:// handle`,
      );
    }
  }

  const isRemote = input.transport === 'streamable_http' || input.transport === 'sse';
  if (input.auth_mode === 'oauth2_pkce') {
    if (!input.oauth) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'oauth configuration with pkce_s256=true is required for oauth2_pkce mode',
      );
    }
    if (!isRemote) {
      throw new AiloraError('ERR_VALIDATION', 'OAuth 2.1 PKCE is only supported for HTTP/SSE MCP');
    }
  }

  if (isRemote) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(endpointOrCmd);
    } catch {
      throw new AiloraError('ERR_VALIDATION', 'Invalid MCP remote endpoint URL');
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new AiloraError('ERR_VALIDATION', 'MCP remote endpoint must use http or https');
    }
    if (parsedUrl.protocol === 'http:' && !isLoopbackHost(parsedUrl.hostname)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Remote non-loopback MCP endpoints must use https://',
      );
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new AiloraError('ERR_VALIDATION', 'MCP endpoint URL credentials are forbidden');
    }
    let cleanAllowlist: string[];
    if (input.allowlist && input.allowlist.length > 0) {
      const normalized: string[] = [];
      for (const rawHost of input.allowlist) {
        const host = rawHost.trim().toLowerCase();
        if (!host || (!isLoopbackHost(host) && !isValidEgressDomain(host))) {
          throw new AiloraError('ERR_VALIDATION', `Invalid MCP egress allowlist host "${rawHost}"`);
        }
        normalized.push(host);
      }
      cleanAllowlist = [...new Set(normalized)];
    } else {
      cleanAllowlist = [parsedUrl.hostname.toLowerCase()];
    }
    return { endpointOrCmd: parsedUrl.toString(), allowlist: cleanAllowlist };
  }

  if (
    input.transport === 'stdio' &&
    input.requireConfirmationForStdio &&
    input.confirmed !== true
  ) {
    throw new AiloraError(
      'ERR_APPROVAL_REQUIRED',
      'Explicit user confirmation (confirmed: true) is required to run a local stdio MCP process',
    );
  }

  return { endpointOrCmd, allowlist: [] };
}

/**
 * Dedicated persistence store for direct user-configured MCP servers (`source_type = 'direct_mcp'`)
 * and unified projection of all MCP components (ADR-0093). Stored in `plugins`/`plugin_components`
 * so backup/restore, run snapshots, and audit trails stay unified without bloating `plugin-store.ts`.
 */
export class McpServerStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir?: string | undefined,
  ) {}

  private queryJoinedRows(): JoinedMcpRow[] {
    return this.db
      .prepare(
        `SELECT
           p.name AS plugin_name,
           p.display_name AS plugin_display_name,
           p.version AS plugin_version,
           p.source_type AS plugin_source_type,
           p.enabled AS plugin_enabled,
           p.installed_at AS plugin_installed_at,
           c.component_key,
           c.display_name,
           c.digest,
           c.enabled,
           c.status,
           c.config_json,
           c.egress_domains_json,
           c.approval_state,
           c.created_at,
           c.updated_at
         FROM plugin_components c
         JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'mcp' AND p.source_type <> 'builtin'
         ORDER BY c.created_at DESC, p.name ASC`,
      )
      .all() as unknown as JoinedMcpRow[];
  }

  listServers(): readonly McpServerRowView[] {
    return this.queryJoinedRows().map(joinedRowToView);
  }

  findServerRow(
    serverId: string,
  ): { readonly row: JoinedMcpRow; readonly view: McpServerRowView } | null {
    const rows = this.queryJoinedRows();
    const strong: Array<{ row: JoinedMcpRow; view: McpServerRowView }> = [];
    const loose: Array<{ row: JoinedMcpRow; view: McpServerRowView }> = [];
    for (const row of rows) {
      const view = joinedRowToView(row);
      const ref = `${row.plugin_name}:${row.component_key}`;
      const config = parseJsonObject(row.config_json);
      const isStrong =
        view.id === serverId ||
        ref === serverId ||
        ((row.plugin_source_type === 'direct_mcp' || row.plugin_source_type === 'legacy-mcp') &&
          (row.component_key === serverId ||
            config['id'] === serverId ||
            config['legacy_server_id'] === serverId));
      if (isStrong) {
        strong.push({ row, view });
      } else if (row.component_key === serverId) {
        loose.push({ row, view });
      }
    }
    const matches = strong.length > 0 ? strong : loose;
    if (matches.length !== 1) return null;
    return matches[0]!;
  }

  private allocateDirectIds(name: string): {
    readonly pluginName: string;
    readonly serverId: string;
  } {
    const slug =
      sanitizePluginNameSeed(name, 'server')
        .replace(/[^a-z0-9_-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'server';
    const existingPlugins = new Set(
      (this.db.prepare('SELECT name FROM plugins').all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    const existingIds = new Set(this.listServers().map((s) => s.id));
    let serverId = `mcp_${slug}`.slice(0, 48);
    let pluginName = `direct-mcp-${slug}`.slice(0, 64);
    let suffix = 0;
    while (existingPlugins.has(pluginName) || existingIds.has(serverId)) {
      suffix += 1;
      const tag = randomUUID().replace(/-/g, '').slice(0, 6);
      serverId = `mcp_${slug.slice(0, 35)}_${tag}`.slice(0, 48);
      pluginName = `direct-mcp-${slug.slice(0, 44)}-${tag}`.slice(0, 64);
      if (suffix > 16) break;
    }
    return { pluginName, serverId };
  }

  createDirectServer(
    rawInput: DirectMcpServerCreate,
    actor: string,
    nowIso = new Date().toISOString(),
  ): McpServerRowView {
    const body = DirectMcpServerCreateSchema.parse(rawInput);
    const validated = validateDirectMcpConfig({
      transport: body.transport,
      endpoint_or_cmd: body.endpoint_or_cmd,
      args: body.args,
      cwd: body.cwd,
      env: body.env,
      headers: body.headers,
      allowlist: body.allowlist,
      auth_mode: body.auth_mode,
      oauth: body.oauth as Record<string, unknown> | undefined,
      confirmed: body.confirmed,
      requireConfirmationForStdio: true,
    });

    const credentialHandles = body.credential_handles?.length
      ? [...new Set(body.credential_handles)]
      : body.credential_handle
        ? [body.credential_handle]
        : [];
    const stateless = body.stateless ?? body.transport !== 'stdio';
    const elicitationPolicy = body.transport === 'stdio_sandbox' ? 'deny' : body.elicitation_policy;
    const displayName = body.name.trim();
    const manifestSha256 = createHash('sha256')
      .update(`${body.transport}:${validated.endpointOrCmd}`, 'utf8')
      .digest('hex');

    let serverId = '';
    withImmediateTxIfNeeded(this.db, () => {
      const allocated = this.allocateDirectIds(body.name);
      const pluginName = allocated.pluginName;
      serverId = allocated.serverId;

      const config: Record<string, unknown> = {
        id: serverId,
        server_key: serverId,
        name: displayName,
        transport: body.transport,
        command_or_url: validated.endpointOrCmd,
        ...(body.args && body.args.length > 0 ? { args: [...body.args] } : {}),
        ...(body.cwd ? { cwd: body.cwd.trim() } : {}),
        ...(body.env && Object.keys(body.env).length > 0 ? { env: { ...body.env } } : {}),
        ...(body.headers && Object.keys(body.headers).length > 0
          ? { headers: { ...body.headers } }
          : {}),
        egress_allowlist: [...validated.allowlist],
        auth_mode: body.auth_mode,
        ...(body.oauth ? { oauth: body.oauth } : {}),
        ...(credentialHandles.length > 0 ? { credential_handles: credentialHandles } : {}),
        default_risk_tier: body.default_risk_tier,
        elicitation_policy: elicitationPolicy,
        stateless,
        ...(body.protocol_version ? { protocol_version: body.protocol_version } : {}),
        ...(body.tool_overrides && Object.keys(body.tool_overrides).length > 0
          ? { tool_overrides: body.tool_overrides }
          : {}),
        manifest_sha256: manifestSha256,
        plugin_version: '1.0.0',
      };

      const digest = computeMcpComponentDigest('1.0.0', mcpDigestInputFromConfig(serverId, config));
      const pluginManifestSha = sha256Hex(`direct-mcp:${pluginName}:${digest}`);
      const approvalId = `dmcp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

      this.db
        .prepare(
          `INSERT INTO plugins (
             name, display_name, description, version, source_type, source_ref,
             archive_sha256, manifest_sha256, enabled, status, error_json, installed_at, updated_at
           ) VALUES (?, ?, ?, '1.0.0', 'direct_mcp', ?, NULL, ?, 1, 'ready', '{}', ?, ?)`,
        )
        .run(
          pluginName,
          displayName,
          `Direct MCP server (${body.transport})`,
          validated.endpointOrCmd.slice(0, 500),
          pluginManifestSha,
          nowIso,
          nowIso,
        );

      this.db
        .prepare(
          `INSERT INTO plugin_components (
             plugin_name, component_type, component_key, source_path, display_name,
             digest, enabled, status, config_json, allowed_tools_json, egress_domains_json,
             vetting_status, quarantine_reason, approval_state, approved_digest, approval_id,
             approved_at, error_json, created_at, updated_at
           ) VALUES (
             ?, 'mcp', ?, 'direct:mcp', ?, ?, 1, 'ready', ?, '[]', ?,
             'verified', NULL, 'approved', ?, ?, ?, '{}', ?, ?
           )`,
        )
        .run(
          pluginName,
          serverId,
          displayName,
          digest,
          JSON.stringify(config),
          JSON.stringify(validated.allowlist),
          digest,
          approvalId,
          nowIso,
          nowIso,
          nowIso,
        );

      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'mcp.server.added',
        targetRef: serverId,
        metadata: {
          server_id: serverId,
          plugin_name: pluginName,
          name: displayName,
          transport: body.transport,
          source_type: 'direct_mcp',
        },
        timestamp: nowIso,
      });

      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'mcp_server',
        entityId: serverId,
        payload: { server_id: serverId, action: 'added', transport: body.transport },
        createdAt: nowIso,
      });
    });

    const created = this.findServerRow(serverId);
    if (!created) throw new AiloraError('ERR_INTERNAL', 'Direct MCP server was not created');
    return created.view;
  }

  /**
   * Registers a direct MCP server from a validated `DirectMcpProposal` after out-of-band
   * user confirmation (ADR-0122). Strictly rejects raw plaintext secrets and shell metachars.
   */
  registerDirectServerFromProposal(
    rawProposal: DirectMcpProposal,
    actor: string,
    nowIso = new Date().toISOString(),
  ): McpServerRowView {
    const proposal = DirectMcpProposalSchema.parse(rawProposal);
    const credHandles = new Set<string>();

    if (proposal.transport === 'stdio') {
      const mergedEnv: Record<string, string> = { ...(proposal.env ?? {}) };
      for (const [key, handle] of Object.entries(proposal.env_handles ?? {})) {
        mergedEnv[key] = handle;
        credHandles.add(handle);
      }
      for (const value of Object.values(mergedEnv)) {
        if (value.trim().startsWith('cred://')) credHandles.add(value.trim());
      }
      return this.createDirectServer(
        {
          name: proposal.name,
          transport: 'stdio',
          endpoint_or_cmd: proposal.command,
          args: [...proposal.args],
          ...(proposal.cwd ? { cwd: proposal.cwd } : {}),
          ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
          auth_mode: 'none',
          ...(credHandles.size > 0 ? { credential_handles: [...credHandles] } : {}),
          default_risk_tier: proposal.default_risk_tier,
          elicitation_policy: proposal.elicitation_policy,
          confirmed: true,
        },
        actor,
        nowIso,
      );
    }

    const mergedHeaders: Record<string, string> = { ...(proposal.headers ?? {}) };
    for (const [key, handle] of Object.entries(proposal.headers_handles ?? {})) {
      mergedHeaders[key] = handle;
      credHandles.add(handle);
    }
    for (const value of Object.values(mergedHeaders)) {
      if (value.trim().startsWith('cred://')) credHandles.add(value.trim());
    }
    if (proposal.auth?.credential_handle) {
      credHandles.add(proposal.auth.credential_handle);
    }
    const authMode = proposal.auth?.mode ?? (credHandles.size > 0 ? 'surrogate_header' : 'none');

    return this.createDirectServer(
      {
        name: proposal.name,
        transport: proposal.transport,
        endpoint_or_cmd: proposal.url,
        ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
        ...(proposal.allowlist && proposal.allowlist.length > 0
          ? { allowlist: [...proposal.allowlist] }
          : {}),
        auth_mode: authMode,
        ...(proposal.auth?.oauth ? { oauth: proposal.auth.oauth } : {}),
        ...(proposal.auth?.credential_handle
          ? { credential_handle: proposal.auth.credential_handle }
          : {}),
        ...(credHandles.size > 0 ? { credential_handles: [...credHandles] } : {}),
        ...(proposal.protocol_version ? { protocol_version: proposal.protocol_version } : {}),
        ...(proposal.transport === 'streamable_http' && proposal.stateless !== undefined
          ? { stateless: proposal.stateless }
          : {}),
        default_risk_tier: proposal.default_risk_tier,
        elicitation_policy: proposal.elicitation_policy,
        confirmed: true,
      },
      actor,
      nowIso,
    );
  }

  updateServer(
    serverId: string,
    rawPatch: DirectMcpServerPatch,
    actor: string,
    nowIso = new Date().toISOString(),
  ): {
    readonly server: McpServerRowView;
    readonly previousServerId: string;
    readonly connectionResetNeeded: boolean;
    readonly endpointIdentityChanged: boolean;
    readonly grantsRevokeNeeded: boolean;
  } {
    const patch = DirectMcpServerPatchSchema.parse(rawPatch);
    const found = this.findServerRow(serverId);
    if (!found) {
      throw new AiloraError('ERR_NOT_FOUND', `MCP server "${serverId}" not found`);
    }
    const { row, view } = found;
    if (row.status === 'invalid' || row.status === 'unsupported' || row.status === 'quarantined') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `MCP component "${view.id}" is ${row.status} and cannot be updated`,
      );
    }
    const prevConfig = parseJsonObject(row.config_json);
    const isDirectOrLegacy =
      row.plugin_source_type === 'direct_mcp' || row.plugin_source_type === 'legacy-mcp';

    const triesFullEdit =
      patch.transport !== undefined ||
      patch.endpoint_or_cmd !== undefined ||
      patch.args !== undefined ||
      patch.cwd !== undefined ||
      patch.env !== undefined ||
      patch.headers !== undefined ||
      patch.auth_mode !== undefined ||
      patch.oauth !== undefined ||
      patch.credential_handle !== undefined ||
      patch.credential_handles !== undefined ||
      patch.stateless !== undefined ||
      patch.protocol_version !== undefined;
    if (triesFullEdit && !isDirectOrLegacy) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Plugin-packaged MCP servers can only update name, allowlist, enabled, default_risk_tier, elicitation_policy, and tool_overrides',
      );
    }

    const nextTransport = patch.transport ?? view.transport;
    const nextEndpointOrCmd = patch.endpoint_or_cmd ?? view.endpoint_or_cmd;
    const nextArgs = patch.args !== undefined ? [...patch.args] : [...view.args];
    const nextCwd =
      patch.cwd === null ? undefined : patch.cwd !== undefined ? patch.cwd.trim() : view.cwd;
    const nextEnv = patch.env !== undefined ? { ...patch.env } : { ...view.env };
    const nextHeaders = patch.headers !== undefined ? { ...patch.headers } : { ...view.headers };
    const nextAuthMode = patch.auth_mode ?? view.auth_mode;
    const nextOauth =
      patch.oauth === null
        ? undefined
        : patch.oauth !== undefined
          ? patch.oauth
          : (prevConfig['oauth'] as Record<string, unknown> | undefined);
    const nextCredHandles =
      patch.credential_handles !== undefined
        ? [...new Set(patch.credential_handles)]
        : patch.credential_handle === null
          ? []
          : patch.credential_handle !== undefined
            ? [patch.credential_handle]
            : [...view.credential_handles];
    const nextName = patch.name !== undefined ? patch.name.trim() : view.name;
    const nextRiskTier = patch.default_risk_tier ?? view.default_risk_tier;
    const nextElicitation =
      nextTransport === 'stdio_sandbox'
        ? 'deny'
        : (patch.elicitation_policy ?? view.elicitation_policy);
    const nextStateless =
      patch.stateless !== undefined
        ? patch.stateless
        : patch.transport !== undefined
          ? nextTransport !== 'stdio'
          : view.stateless;
    const nextProtocolVersion =
      patch.protocol_version === null
        ? undefined
        : patch.protocol_version !== undefined
          ? patch.protocol_version
          : typeof prevConfig['protocol_version'] === 'string'
            ? prevConfig['protocol_version']
            : undefined;
    const nextToolOverrides =
      patch.tool_overrides !== undefined ? { ...patch.tool_overrides } : { ...view.tool_overrides };
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : row.enabled === 1;
    const wasPending = row.approval_state !== 'approved';
    const isPureDisable =
      patch.enabled === false &&
      !triesFullEdit &&
      patch.allowlist === undefined &&
      patch.name === undefined &&
      patch.default_risk_tier === undefined &&
      patch.elicitation_policy === undefined &&
      patch.stateless === undefined &&
      patch.protocol_version === undefined &&
      patch.tool_overrides === undefined;

    if (!isDirectOrLegacy && wasPending && patch.confirmed === true) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Plugin-packaged MCP servers must be approved through plugin component approval',
      );
    }

    if (isDirectOrLegacy && wasPending && !isPureDisable && patch.confirmed !== true) {
      throw new AiloraError(
        'ERR_APPROVAL_REQUIRED',
        'Explicit user confirmation (confirmed: true) is required to approve a pending MCP server',
      );
    }

    const stdioExecutionChanged =
      nextTransport === 'stdio' &&
      !isPureDisable &&
      (wasPending ||
        patch.transport !== undefined ||
        patch.endpoint_or_cmd !== undefined ||
        patch.args !== undefined ||
        patch.cwd !== undefined ||
        patch.env !== undefined);

    const nextIsRemote = nextTransport === 'streamable_http' || nextTransport === 'sse';
    let effectiveAllowlist: readonly string[] | undefined = patch.allowlist;
    if (effectiveAllowlist === undefined && nextIsRemote) {
      if (patch.endpoint_or_cmd !== undefined || patch.transport !== undefined) {
        try {
          const newHost = new URL(nextEndpointOrCmd.trim()).hostname.toLowerCase();
          let oldHost = '';
          try {
            oldHost = new URL(view.endpoint_or_cmd.trim()).hostname.toLowerCase();
          } catch {
            oldHost = '';
          }
          if (oldHost && newHost !== oldHost) {
            const replaced = view.allowlist.map((h) => (h.toLowerCase() === oldHost ? newHost : h));
            effectiveAllowlist = replaced.length > 0 ? replaced : [newHost];
          } else {
            effectiveAllowlist = view.allowlist.length > 0 ? view.allowlist : [newHost];
          }
        } catch {
          effectiveAllowlist = view.allowlist;
        }
      } else {
        effectiveAllowlist = view.allowlist;
      }
    }

    const validated = validateDirectMcpConfig({
      transport: nextTransport,
      endpoint_or_cmd: nextEndpointOrCmd,
      args: nextArgs,
      cwd: nextCwd,
      env: nextEnv,
      headers: nextHeaders,
      allowlist: effectiveAllowlist,
      auth_mode: nextAuthMode,
      oauth: nextOauth,
      confirmed: patch.confirmed,
      requireConfirmationForStdio: stdioExecutionChanged,
    });

    const endpointIdentityChanged =
      nextTransport !== view.transport ||
      validated.endpointOrCmd !== view.endpoint_or_cmd ||
      JSON.stringify(nextArgs) !== JSON.stringify(view.args) ||
      nextCwd !== view.cwd;
    const executionSurfaceChanged =
      endpointIdentityChanged ||
      JSON.stringify(validated.allowlist) !== JSON.stringify(view.allowlist) ||
      JSON.stringify(nextEnv) !== JSON.stringify(view.env) ||
      JSON.stringify(nextHeaders) !== JSON.stringify(view.headers) ||
      nextAuthMode !== view.auth_mode ||
      JSON.stringify(nextCredHandles) !== JSON.stringify(view.credential_handles) ||
      JSON.stringify(nextOauth ?? null) !== JSON.stringify(prevConfig['oauth'] ?? null);
    const connectionResetNeeded = executionSurfaceChanged || nextEnabled !== view.enabled;

    const manifestSha256 = createHash('sha256')
      .update(`${nextTransport}:${validated.endpointOrCmd}`, 'utf8')
      .digest('hex');
    const serverKey = String(prevConfig['server_key'] ?? row.component_key);
    const nextConfig: Record<string, unknown> = {
      ...prevConfig,
      id: view.id,
      server_key: serverKey,
      name: nextName,
      transport: nextTransport,
      command_or_url: validated.endpointOrCmd,
      egress_allowlist: [...validated.allowlist],
      auth_mode: nextAuthMode,
      default_risk_tier: nextRiskTier,
      elicitation_policy: nextElicitation,
      stateless: nextStateless,
      manifest_sha256: manifestSha256,
    };
    if (nextArgs.length > 0) nextConfig['args'] = nextArgs;
    else delete nextConfig['args'];
    if (nextCwd) nextConfig['cwd'] = nextCwd;
    else delete nextConfig['cwd'];
    if (Object.keys(nextEnv).length > 0) nextConfig['env'] = nextEnv;
    else delete nextConfig['env'];
    if (Object.keys(nextHeaders).length > 0) nextConfig['headers'] = nextHeaders;
    else delete nextConfig['headers'];
    if (nextOauth) nextConfig['oauth'] = nextOauth;
    else delete nextConfig['oauth'];
    if (nextCredHandles.length > 0) nextConfig['credential_handles'] = nextCredHandles;
    else delete nextConfig['credential_handles'];
    if (nextProtocolVersion) nextConfig['protocol_version'] = nextProtocolVersion;
    else delete nextConfig['protocol_version'];
    if (Object.keys(nextToolOverrides).length > 0) nextConfig['tool_overrides'] = nextToolOverrides;
    else delete nextConfig['tool_overrides'];

    const pluginVersion = String(prevConfig['plugin_version'] ?? row.plugin_version ?? '1.0.0');
    let digestOptions: McpComponentDigestOptions | undefined;
    if (!isDirectOrLegacy && (nextTransport === 'stdio_sandbox' || nextTransport === 'stdio')) {
      if (this.dataDir) {
        const parsedName = PluginNameSchema.safeParse(row.plugin_name);
        if (!parsedName.success) {
          throw new AiloraError('ERR_SKILL_UNTRUSTED', `Invalid plugin name "${row.plugin_name}"`);
        }
        digestOptions = {
          pluginRootDir: join(this.dataDir, 'workspace', 'plugins', parsedName.data),
        };
      } else if (
        prevConfig['local_script_digests'] &&
        typeof prevConfig['local_script_digests'] === 'object' &&
        !Array.isArray(prevConfig['local_script_digests'])
      ) {
        const stored: Record<string, string> = {};
        for (const [k, v] of Object.entries(
          prevConfig['local_script_digests'] as Record<string, unknown>,
        )) {
          if (typeof v === 'string') stored[k] = v;
        }
        if (Object.keys(stored).length > 0) {
          digestOptions = { precomputedFileDigests: stored };
        }
      }
    }
    if (digestOptions?.pluginRootDir && !isPureDisable) {
      const currentRecomputed = computeMcpComponentDigest(
        pluginVersion,
        mcpDigestInputFromConfig(serverKey, prevConfig),
        digestOptions,
      );
      if (currentRecomputed !== row.digest) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `MCP component "${row.plugin_name}/${row.component_key}" files changed on disk since installation; reinstall before configuring`,
        );
      }
    }
    const nextDigest =
      !isDirectOrLegacy && isPureDisable
        ? row.digest
        : computeMcpComponentDigest(
            pluginVersion,
            mcpDigestInputFromConfig(serverKey, nextConfig),
            digestOptions,
          );
    const digestChanged = nextDigest !== row.digest;
    const nextApprovalState = isDirectOrLegacy
      ? wasPending
        ? patch.confirmed === true && !isPureDisable
          ? 'approved'
          : 'pending'
        : 'approved'
      : digestChanged
        ? 'pending'
        : row.approval_state;
    const nextApprovedDigest = nextApprovalState === 'approved' ? nextDigest : null;
    const nextStatus = !nextEnabled
      ? 'disabled'
      : nextApprovalState === 'approved'
        ? 'ready'
        : 'needs_approval';

    withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          `UPDATE plugin_components
           SET display_name = ?, digest = ?, enabled = ?, status = ?,
               config_json = ?, egress_domains_json = ?,
               approval_state = ?, approved_digest = ?, updated_at = ?
           WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = ?`,
        )
        .run(
          nextName,
          nextDigest,
          nextEnabled ? 1 : 0,
          nextStatus,
          JSON.stringify(nextConfig),
          JSON.stringify(validated.allowlist),
          nextApprovalState,
          nextApprovedDigest,
          nowIso,
          row.plugin_name,
          row.component_key,
        );

      if (isDirectOrLegacy) {
        this.db
          .prepare(
            `UPDATE plugins
             SET display_name = ?, source_ref = ?, enabled = ?, status = ?, updated_at = ?
             WHERE name = ?`,
          )
          .run(
            nextName,
            validated.endpointOrCmd.slice(0, 500),
            nextEnabled ? 1 : 0,
            nextStatus,
            nowIso,
            row.plugin_name,
          );
      } else {
        // Recompute aggregate plugin status using the shared canonical precedence helper.
        const siblingStatuses = (
          this.db
            .prepare('SELECT status FROM plugin_components WHERE plugin_name = ?')
            .all(row.plugin_name) as Array<{ status: string }>
        ).map((s) => s.status);
        const aggregateStatus = computeAggregatePluginStatus(
          row.plugin_enabled === 1,
          siblingStatuses,
        );
        this.db
          .prepare(`UPDATE plugins SET status = ?, updated_at = ? WHERE name = ?`)
          .run(aggregateStatus, nowIso, row.plugin_name);
        if (digestChanged) {
          appendAuditLog(this.db, {
            actor,
            plane: 'capabilities',
            action: 'plugin.component.updated',
            targetRef: `${row.plugin_name}/${row.component_key}`,
            metadata: {
              plugin_name: row.plugin_name,
              component_key: row.component_key,
              via_route: '/api/mcp-servers',
              approval_reset: true,
            },
            timestamp: nowIso,
          });
        }
      }

      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'mcp.server.updated',
        targetRef: view.id,
        metadata: {
          server_id: view.id,
          plugin_name: row.plugin_name,
          transport: nextTransport,
          enabled: nextEnabled,
          endpoint_identity_changed: endpointIdentityChanged,
          execution_surface_changed: executionSurfaceChanged,
        },
        timestamp: nowIso,
      });

      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'mcp_server',
        entityId: view.id,
        payload: { server_id: view.id, action: 'updated', enabled: nextEnabled },
        createdAt: nowIso,
      });
    });

    const updated =
      this.findServerRow(view.id) ?? this.findServerRow(`${row.plugin_name}:${row.component_key}`);
    if (!updated) throw new AiloraError('ERR_INTERNAL', 'Updated MCP server not found');
    const grantsRevokeNeeded =
      executionSurfaceChanged ||
      (!isDirectOrLegacy && digestChanged) ||
      updated.view.id !== view.id;
    return {
      server: updated.view,
      previousServerId: view.id,
      connectionResetNeeded,
      endpointIdentityChanged,
      grantsRevokeNeeded,
    };
  }

  deleteServer(
    serverId: string,
    actor: string,
    nowIso = new Date().toISOString(),
  ): { readonly deletedId: string; readonly pluginName: string } {
    const found = this.findServerRow(serverId);
    if (!found) {
      throw new AiloraError('ERR_NOT_FOUND', `MCP server "${serverId}" not found`);
    }
    const { row, view } = found;
    withImmediateTxIfNeeded(this.db, () => {
      this.db.prepare('DELETE FROM plugins WHERE name = ?').run(row.plugin_name);
      appendAuditLog(this.db, {
        actor,
        plane: 'capabilities',
        action: 'mcp.server.deleted',
        targetRef: view.id,
        metadata: {
          server_id: view.id,
          plugin_name: row.plugin_name,
          source_type: row.plugin_source_type,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'mcp_server',
        entityId: view.id,
        payload: { server_id: view.id, action: 'deleted' },
        createdAt: nowIso,
      });
    });
    return { deletedId: view.id, pluginName: row.plugin_name };
  }
}

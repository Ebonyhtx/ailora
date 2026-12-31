import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
  McpOAuthStartResponseSchema,
  McpServerEntrySchema,
  McpToolInputSchema,
  PluginNameSchema,
  type BrokerExecInput,
  type BrokerExecResponse,
  type InterruptSpec,
  type McpOAuthStartResponse,
  type McpToolInput,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  type ApprovalGate,
  type AuthorizedActionRequest,
  type AuthorizedActionSource,
  type ConnectorPolicyStore,
  type PreapprovalStore,
} from '../approval/index.js';
import {
  elicitationFingerprint,
  validateElicitationContent,
  type ElicitationProjection,
} from '../config/mcp-elicitation.js';
import type { McpElicitationCallbackInput } from './mcp-elicitation.js';
import {
  computeMcpComponentDigest,
  deriveMcpEntryId,
  expandPluginRuntimeValue,
  mcpDigestInputFromConfig,
  type McpComponentDigestOptions,
} from '../config/plugin-format.js';
import { prepareSandboxWorkspaceDir } from '../config/workspace-fs.js';
import {
  fetchWithSsrfGuard,
  type DnsLookupFn,
  type SealedVault,
  type SecretRedactor,
  type TransportFetchFn,
} from '../vault/index.js';
import {
  buildOAuthPkceChallenge,
  computeEffectiveMcpToolRisk,
  createPinnedMcpHttpClient,
  createPinnedMcpSseClient,
  evaluateMcpElicitation,
  mcpOAuthTokenHandle,
  verifyMcpManifestDigest,
  type McpElicitationDecision,
  type McpServerEntry,
  type McpToolAnnotations,
} from './mcp-client.js';
import {
  McpStdioPool,
  type McpDiscoveredTool,
  type McpStdioServerStatus,
} from './mcp-stdio-pool.js';

interface RawMcpServerRow {
  readonly id: string;
  readonly name: string;
  readonly transport: 'stdio' | 'stdio_sandbox' | 'streamable_http' | 'sse';
  readonly endpoint_or_cmd: string;
  readonly manifest_sha256: string;
  readonly allowlist_json: string;
  readonly tool_policies_json: string;
  readonly enabled: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface McpSandboxRunner {
  execJob(
    input: BrokerExecInput,
    auth: {
      readonly use_case: string;
      readonly approval_id?: string | undefined;
      readonly routine_id?: string | undefined;
      readonly permission_mode?: 'auto' | 'ask' | undefined;
      readonly risk_tier?: 'low' | 'medium' | 'high' | undefined;
      readonly impact_summary?: string | undefined;
      readonly actor?: string | undefined;
    },
  ): Promise<BrokerExecResponse>;
}

export interface McpRuntimeManagerOptions {
  readonly db: DatabaseSync;
  readonly dataDir?: string | undefined;
  readonly vault: SealedVault;
  readonly redactor?: SecretRedactor | undefined;
  readonly approvalGate: ApprovalGate;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly connectorPolicy?: ConnectorPolicyStore | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly sandboxClient?: McpSandboxRunner | undefined;
  /** Live sandbox readiness; stdio_sandbox fails closed until broker/Docker/image are ready. */
  readonly sandboxAvailable?: (() => boolean) | undefined;
  readonly transportFetch?: TransportFetchFn | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly elicitationDecision?:
    | ((
        input: McpElicitationCallbackInput,
      ) => McpElicitationDecision | Promise<McpElicitationDecision>)
    | undefined;
  /** Optional runtime outcome hook (server wires PluginService.recordMcpOutcome for auto-quarantine). */
  readonly recordComponentOutcome?:
    | ((input: {
        readonly pluginName: string;
        readonly componentKey: string;
        readonly ok: boolean;
        readonly errorSummary?: string | undefined;
        readonly nowIso?: string | undefined;
      }) => void)
    | undefined;
  readonly stdioIdleTimeoutMs?: number | undefined;
  readonly stdioPool?: McpStdioPool | undefined;
}

interface OAuthSessionRow {
  id: string;
  server_id: string;
  state: string;
  code_verifier: string;
  code_challenge: string;
  resource_indicator: string;
  redirect_uri: string;
  token_endpoint: string;
  scopes_json: string;
  token_handle: string | null;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonArraySafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function hostnameMatchesAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.toLowerCase();
  return allowlist.some((allowed) => {
    const clean = allowed.toLowerCase().trim();
    return host === clean || host.endsWith(`.${clean}`);
  });
}

function entryDestination(entry: McpServerEntry): string {
  if (entry.transport === 'streamable_http' || entry.transport === 'sse') {
    return new URL(entry.command_or_url).hostname.toLowerCase();
  }
  return entry.id;
}

function manifestBytesForEntry(entry: McpServerEntry): string {
  return `${entry.transport}:${entry.command_or_url}`;
}

export function rowToMcpEntry(row: RawMcpServerRow): McpServerEntry {
  const policies = parseJsonObjectSafe(row.tool_policies_json);
  const authModeRaw = policies['auth_mode'];
  const authMode =
    authModeRaw === 'none' || authModeRaw === 'oauth2_pkce' || authModeRaw === 'surrogate_header'
      ? authModeRaw
      : 'none';
  const defaultRiskRaw = policies['default_risk_tier'];
  const defaultRiskTier =
    defaultRiskRaw === 'low' || defaultRiskRaw === 'medium' || defaultRiskRaw === 'high'
      ? defaultRiskRaw
      : 'medium';
  const credHandles = Array.isArray(policies['credential_handles'])
    ? policies['credential_handles'].map((v) => String(v))
    : undefined;
  const toolOverrides =
    policies['tool_overrides'] && typeof policies['tool_overrides'] === 'object'
      ? (policies['tool_overrides'] as McpServerEntry['tool_overrides'])
      : undefined;
  const args = Array.isArray(policies['args']) ? policies['args'].map((v) => String(v)) : undefined;
  const protocolVersion =
    typeof policies['protocol_version'] === 'string' ? policies['protocol_version'] : undefined;
  const stateless = typeof policies['stateless'] === 'boolean' ? policies['stateless'] : true;
  const elicitationPolicy =
    policies['elicitation_policy'] === 'deny' || policies['elicitation_policy'] === 'approval_gated'
      ? policies['elicitation_policy']
      : 'approval_gated';
  const oauth =
    policies['oauth'] && typeof policies['oauth'] === 'object'
      ? (policies['oauth'] as McpServerEntry['oauth'])
      : undefined;

  return McpServerEntrySchema.parse({
    id: row.id,
    name: row.name,
    transport: row.transport,
    ...(protocolVersion ? { protocol_version: protocolVersion } : {}),
    stateless,
    command_or_url: row.endpoint_or_cmd,
    ...(args && args.length > 0 ? { args } : {}),
    manifest_sha256: row.manifest_sha256,
    egress_allowlist: parseJsonArraySafe(row.allowlist_json),
    auth_mode: authMode,
    ...(oauth ? { oauth } : {}),
    elicitation_policy: elicitationPolicy,
    ...(credHandles && credHandles.length > 0 ? { credential_handles: credHandles } : {}),
    default_risk_tier: defaultRiskTier,
    ...(toolOverrides ? { tool_overrides: toolOverrides } : {}),
    enabled: row.enabled === 1,
  });
}

/**
 * Runtime MCP bridge connecting pinned SQLite `mcp_servers` entries to Worker `mcp_call`.
 * Supports SSRF-guarded StreamableHTTP, sandbox-broker-executed stdio servers, OAuth 2.1
 * PKCE S256 + RFC 8707 resource indicators, pinned manifest digests, and policy-gated
 * elicitation requests.
 */
export class McpRuntimeManager {
  private readonly stdioPool: McpStdioPool;

  constructor(private readonly options: McpRuntimeManagerOptions) {
    this.stdioPool =
      options.stdioPool ??
      new McpStdioPool({
        vault: options.vault,
        ...(options.redactor ? { redactor: options.redactor } : {}),
        ...(options.stdioIdleTimeoutMs !== undefined
          ? { idleTimeoutMs: options.stdioIdleTimeoutMs }
          : {}),
      });
  }

  getSharedStdioPool(): McpStdioPool {
    return this.stdioPool;
  }

  getServerRuntimeStatus(serverId: string): McpStdioServerStatus {
    return this.stdioPool.getStatus(serverId);
  }

  async closeServer(serverId: string): Promise<void> {
    await this.stdioPool.close(serverId);
  }

  async closeAllServers(): Promise<void> {
    await this.stdioPool.closeAllActive();
  }

  async shutdown(): Promise<void> {
    await this.stdioPool.closeAll();
  }

  /** Lists all enabled, approved, non-quarantined MCP components currently active for agents. */
  listEnabledServerRefs(): ReadonlyArray<{
    readonly ref: string;
    readonly entryId: string;
    readonly name: string;
    readonly pluginName: string;
    readonly componentKey: string;
  }> {
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = this.options.db
        .prepare(
          `SELECT c.*, p.enabled AS plugin_enabled, p.status AS plugin_status,
                  p.source_type AS plugin_source_type, p.installed_at AS plugin_installed_at
           FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
           WHERE c.component_type = 'mcp'
             AND p.enabled = 1
             AND c.enabled = 1
             AND c.approval_state = 'approved'
             AND c.approved_digest = c.digest
             AND c.status NOT IN ('quarantined', 'invalid', 'unsupported', 'unavailable', 'needs_approval')
           ORDER BY p.name ASC, c.component_key ASC`,
        )
        .all() as Array<Record<string, unknown>>;
    } catch {
      return [];
    }
    return rows.map((row) => {
      const pluginName = String(row['plugin_name']);
      const componentKey = String(row['component_key']);
      const config = parseJsonObjectSafe(String(row['config_json'] ?? '{}'));
      const entryId = deriveMcpEntryId({
        pluginName,
        componentKey,
        digest: String(row['digest'] ?? ''),
        sourceType: String(row['plugin_source_type'] ?? ''),
        installedAt: String(row['plugin_installed_at'] ?? ''),
        config,
      });
      return {
        ref: `${pluginName}:${componentKey}`,
        entryId,
        name: String(config['name'] ?? row['display_name'] ?? componentKey),
        pluginName,
        componentKey,
      };
    });
  }

  private resolveComponentRefByNameOrId(server: string): string {
    const trimmed = server.trim();
    if (!trimmed) {
      throw new AiloraError('ERR_VALIDATION', 'MCP server name or id is required');
    }
    try {
      const loaded = this.loadComponent({ serverId: trimmed });
      return `${loaded.pluginName}:${loaded.componentKey}`;
    } catch (err) {
      if (!(err instanceof AiloraError) || err.code !== 'ERR_NOT_FOUND') throw err;
    }
    const loaded = this.loadComponent({ serverName: trimmed });
    return `${loaded.pluginName}:${loaded.componentKey}`;
  }

  private loadComponent(selector: {
    readonly serverId?: string | undefined;
    readonly serverName?: string | undefined;
  }): {
    readonly pluginName: string;
    readonly componentKey: string;
    readonly sourceType: string;
    readonly config: Record<string, unknown>;
    readonly entry: McpServerEntry;
  } {
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = this.options.db
        .prepare(
          `SELECT c.*, p.enabled AS plugin_enabled, p.status AS plugin_status,
                  p.version AS plugin_version, p.source_type AS plugin_source_type,
                  p.name AS plugin_name_actual, p.installed_at AS plugin_installed_at
           FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
           WHERE c.component_type = 'mcp'
           ORDER BY p.name ASC`,
        )
        .all() as Array<Record<string, unknown>>;
    } catch {
      throw new AiloraError('ERR_NOT_FOUND', 'Plugin component tables are unavailable');
    }
    const serverName = selector.serverName?.trim();
    const candidates: Array<{
      readonly row: Record<string, unknown>;
      readonly config: Record<string, unknown>;
      readonly strong: boolean;
      readonly loose: boolean;
    }> = [];
    for (const row of rows) {
      const config = parseJsonObjectSafe(String(row['config_json'] ?? '{}'));
      const pluginName = String(row['plugin_name']);
      const componentKey = String(row['component_key']);
      const sourceType = String(row['plugin_source_type'] ?? '');
      const displayName = String(row['display_name'] ?? '');
      const ref = `${pluginName}:${componentKey}`;
      const entryId = deriveMcpEntryId({
        pluginName,
        componentKey,
        digest: String(row['digest'] ?? ''),
        sourceType,
        installedAt: String(row['plugin_installed_at'] ?? ''),
        config,
      });
      let strong = false;
      let loose = false;
      if (selector.serverId !== undefined) {
        strong =
          ref === selector.serverId ||
          entryId === selector.serverId ||
          ((sourceType === 'legacy-mcp' || sourceType === 'direct_mcp') &&
            (componentKey === selector.serverId ||
              config['id'] === selector.serverId ||
              config['legacy_server_id'] === selector.serverId));
        loose = loose || componentKey === selector.serverId;
      }
      if (serverName !== undefined) {
        strong =
          strong ||
          displayName === serverName ||
          config['name'] === serverName ||
          config['server_key'] === serverName;
        loose = loose || componentKey === serverName;
      }
      if (!strong && !loose) continue;
      candidates.push({ row, config, strong, loose });
    }
    const strongMatches = candidates.filter((item) => item.strong);
    const selected = strongMatches.length > 0 ? strongMatches : candidates;
    if (selected.length === 0) {
      throw new AiloraError(
        'ERR_NOT_FOUND',
        `MCP server "${selector.serverId ?? selector.serverName ?? ''}" not found`,
      );
    }
    if (selected.length > 1) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `MCP server "${selector.serverId ?? selector.serverName ?? ''}" is ambiguous across plugins; use plugin:component`,
      );
    }
    const matched = selected[0]!.row;
    const pluginName = String(matched['plugin_name']);
    const componentKey = String(matched['component_key']);
    const config = parseJsonObjectSafe(String(matched['config_json'] ?? '{}'));
    const sourceType = String(matched['plugin_source_type'] ?? '');
    const pluginEnabled = Number(matched['plugin_enabled']) === 1;
    const componentEnabled = Number(matched['enabled']) === 1;
    const componentStatus = String(matched['status'] ?? '');
    const liveEntryId = deriveMcpEntryId({
      pluginName,
      componentKey,
      digest: String(matched['digest'] ?? ''),
      sourceType,
      installedAt: String(matched['plugin_installed_at'] ?? ''),
      config,
    });
    if (!pluginEnabled || !componentEnabled) {
      // Immediately tear down any pooled stdio daemon when live-disabled so Main + all subagents see it at once.
      void this.stdioPool.close(liveEntryId).catch(() => undefined);
      throw new AiloraError(
        'ERR_APPROVAL_DENIED',
        `MCP component "${pluginName}/${componentKey}" is disabled`,
      );
    }
    if (
      componentStatus === 'quarantined' ||
      componentStatus === 'invalid' ||
      componentStatus === 'unsupported'
    ) {
      void this.stdioPool.close(liveEntryId).catch(() => undefined);
      throw new AiloraError(
        'ERR_SKILL_UNTRUSTED',
        `MCP component "${pluginName}/${componentKey}" is ${componentStatus}`,
      );
    }
    if (componentStatus === 'unavailable') {
      void this.stdioPool.close(liveEntryId).catch(() => undefined);
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `MCP component "${pluginName}/${componentKey}" is unavailable`,
      );
    }
    const approvalState = String(matched['approval_state'] ?? 'pending');
    const digest = String(matched['digest'] ?? '');
    const approvedDigest = matched['approved_digest'] ? String(matched['approved_digest']) : null;
    if (
      componentStatus === 'needs_approval' ||
      approvalState !== 'approved' ||
      approvedDigest !== digest
    ) {
      throw new AiloraError(
        'ERR_APPROVAL_DENIED',
        `MCP component "${pluginName}/${componentKey}" requires component approval`,
        {
          details: { plugin_name: pluginName, component_key: componentKey, reason: 'not_approved' },
        },
      );
    }
    const serverKey = String(config['server_key'] ?? componentKey);
    const transportRaw = config['transport'];
    const transport: McpServerEntry['transport'] =
      transportRaw === 'stdio'
        ? 'stdio'
        : transportRaw === 'stdio_sandbox'
          ? 'stdio_sandbox'
          : transportRaw === 'sse'
            ? 'sse'
            : 'streamable_http';
    const isPackagedPlugin =
      sourceType !== 'legacy-mcp' && sourceType !== 'direct_mcp' && sourceType !== 'builtin';
    let digestOptions: McpComponentDigestOptions | undefined;
    if (isPackagedPlugin && (transport === 'stdio_sandbox' || transport === 'stdio')) {
      if (!this.options.dataDir) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `MCP component "${pluginName}/${componentKey}" cannot verify plugin files without dataDir`,
        );
      }
      const parsedPluginName = PluginNameSchema.safeParse(pluginName);
      if (!parsedPluginName.success) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `MCP component "${pluginName}/${componentKey}" has an invalid plugin name`,
        );
      }
      const pluginsRoot = resolve(this.options.dataDir, 'workspace', 'plugins');
      try {
        if (lstatSync(pluginsRoot).isSymbolicLink()) {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `MCP component "${pluginName}/${componentKey}" plugins root cannot be a symbolic link`,
          );
        }
      } catch (err) {
        if (err instanceof AiloraError) throw err;
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `MCP component "${pluginName}/${componentKey}" plugins root is unavailable`,
        );
      }
      const pluginRootDir = resolve(pluginsRoot, parsedPluginName.data);
      if (!pluginRootDir.startsWith(pluginsRoot + sep)) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `MCP component "${pluginName}/${componentKey}" plugin root escapes plugins directory`,
        );
      }
      digestOptions = { pluginRootDir };
    }
    const recomputed = computeMcpComponentDigest(
      String(config['plugin_version'] ?? matched['plugin_version'] ?? '1.0.0'),
      mcpDigestInputFromConfig(serverKey, config),
      digestOptions,
    );
    if (recomputed !== digest) {
      throw new AiloraError(
        'ERR_SKILL_UNTRUSTED',
        `MCP component "${pluginName}/${componentKey}" digest mismatch`,
      );
    }
    if (sourceType === 'legacy-mcp' || sourceType === 'direct_mcp') {
      const expectedManifest = createHash('sha256')
        .update(`${transport}:${String(config['command_or_url'] ?? '')}`, 'utf8')
        .digest('hex');
      if (
        typeof config['manifest_sha256'] !== 'string' ||
        config['manifest_sha256'] !== expectedManifest
      ) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `MCP component "${pluginName}/${componentKey}" manifest digest mismatch`,
        );
      }
    }
    const entryId = deriveMcpEntryId({
      pluginName,
      componentKey,
      digest,
      sourceType,
      installedAt: String(matched['plugin_installed_at'] ?? ''),
      config,
    });
    const manifestSha =
      typeof config['manifest_sha256'] === 'string'
        ? config['manifest_sha256']
        : createHash('sha256')
            .update(`${transport}:${String(config['command_or_url'] ?? '')}`, 'utf8')
            .digest('hex');
    const egressAllowlist = Array.isArray(config['egress_allowlist'])
      ? config['egress_allowlist'].map((v) => String(v))
      : [];
    const authMode =
      config['auth_mode'] === 'none' ||
      config['auth_mode'] === 'oauth2_pkce' ||
      config['auth_mode'] === 'surrogate_header'
        ? config['auth_mode']
        : 'none';
    const risk =
      config['default_risk_tier'] === 'low' ||
      config['default_risk_tier'] === 'medium' ||
      config['default_risk_tier'] === 'high'
        ? config['default_risk_tier']
        : 'medium';
    const elicitationPolicy =
      transport === 'stdio_sandbox'
        ? 'deny'
        : config['elicitation_policy'] === 'deny'
          ? 'deny'
          : 'approval_gated';
    const entryConfig = { ...config };
    delete entryConfig['local_script_digests'];
    const entry = McpServerEntrySchema.parse({
      ...entryConfig,
      id: entryId,
      name: String(config['name'] ?? matched['display_name'] ?? componentKey),
      transport,
      command_or_url: String(config['command_or_url'] ?? ''),
      manifest_sha256: manifestSha,
      egress_allowlist: egressAllowlist,
      auth_mode: authMode,
      default_risk_tier: risk,
      elicitation_policy: elicitationPolicy,
      enabled: true,
      plugin_name: pluginName,
      component_key: componentKey,
      server_key: serverKey,
    });
    return { pluginName, componentKey, sourceType, config, entry };
  }

  private loadEntry(serverId: string): McpServerEntry {
    return this.loadComponent({ serverId }).entry;
  }

  private verifyEntryManifest(entry: McpServerEntry): void {
    verifyMcpManifestDigest(entry, manifestBytesForEntry(entry));
  }

  private async fetchJsonSafe(
    entry: McpServerEntry,
    rawUrl: string,
  ): Promise<Record<string, unknown> | null> {
    try {
      const url = new URL(rawUrl);
      if (!hostnameMatchesAllowlist(url.hostname, entry.egress_allowlist)) return null;
      const { response } = await fetchWithSsrfGuard(rawUrl, {
        allowPrivateHosts: this.options.allowPrivateHosts,
        dnsLookup: this.options.dnsLookup,
        transport: this.options.transportFetch,
        init: { method: 'GET', signal: AbortSignal.timeout(3_000) },
      });
      if (!response.ok) return null;
      const text = await response.text();
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private async discoverOAuthEndpoints(entry: McpServerEntry): Promise<{
    readonly authorizationEndpoint: string;
    readonly tokenEndpoint: string;
    readonly resourceIndicator: string;
    readonly scopes: readonly string[];
  }> {
    if (!entry.oauth) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `MCP server "${entry.id}" auth_mode oauth2_pkce requires oauth configuration`,
      );
    }
    const resource = new URL(entry.oauth.resource_indicator);
    let authorizationServerBase = resource.origin;
    const prmUrl =
      entry.oauth.protected_resource_metadata_url ??
      new URL('/.well-known/oauth-protected-resource', resource.origin).toString();
    const prm = await this.fetchJsonSafe(entry, prmUrl);
    const authServers = prm?.['authorization_servers'];
    if (Array.isArray(authServers) && typeof authServers[0] === 'string') {
      try {
        authorizationServerBase = new URL(authServers[0]).origin;
      } catch {
        // Keep resource origin fallback
      }
    }
    const asMetadataUrl = new URL(
      '/.well-known/oauth-authorization-server',
      authorizationServerBase,
    ).toString();
    const asMeta = await this.fetchJsonSafe(entry, asMetadataUrl);
    const authorizationEndpoint =
      typeof asMeta?.['authorization_endpoint'] === 'string'
        ? asMeta['authorization_endpoint']
        : new URL('/oauth/authorize', authorizationServerBase).toString();
    const tokenEndpoint =
      typeof asMeta?.['token_endpoint'] === 'string'
        ? asMeta['token_endpoint']
        : new URL('/oauth/token', authorizationServerBase).toString();
    return {
      authorizationEndpoint,
      tokenEndpoint,
      resourceIndicator: entry.oauth.resource_indicator,
      scopes: entry.oauth.scopes,
    };
  }

  async startOAuth(
    serverId: string,
    redirectUri: string,
    nowMs = Date.now(),
  ): Promise<McpOAuthStartResponse> {
    const entry = this.loadEntry(serverId);
    this.verifyEntryManifest(entry);
    if (!entry.enabled) {
      throw new AiloraError('ERR_APPROVAL_DENIED', `MCP server "${entry.name}" is disabled`);
    }
    if (
      (entry.transport !== 'streamable_http' && entry.transport !== 'sse') ||
      entry.auth_mode !== 'oauth2_pkce' ||
      !entry.oauth
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `MCP server "${entry.name}" is not configured for OAuth 2.1 PKCE`,
      );
    }
    const redirect = new URL(redirectUri);
    if (redirect.protocol !== 'https:' && redirect.protocol !== 'http:') {
      throw new AiloraError('ERR_VALIDATION', 'OAuth redirect_uri must use http or https');
    }
    const endpoints = await this.discoverOAuthEndpoints(entry);
    const pkce = buildOAuthPkceChallenge(endpoints.resourceIndicator);
    const state = randomBytes(24).toString('base64url');
    const sessionId = `moa_${randomUUID().slice(0, 12)}`;
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
    this.options.db
      .prepare(
        `INSERT INTO mcp_oauth_sessions (
           id, server_id, state, code_verifier, code_challenge, resource_indicator,
           redirect_uri, token_endpoint, scopes_json, token_handle, expires_at, consumed_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
      )
      .run(
        sessionId,
        entry.id,
        state,
        pkce.codeVerifier,
        pkce.codeChallenge,
        pkce.resourceIndicator,
        redirect.toString(),
        endpoints.tokenEndpoint,
        JSON.stringify(endpoints.scopes),
        expiresAt,
        nowIso,
      );

    const authUrl = new URL(endpoints.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', 'ailora-core');
    authUrl.searchParams.set('redirect_uri', redirect.toString());
    authUrl.searchParams.set('scope', endpoints.scopes.join(' '));
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', pkce.codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', pkce.resourceIndicator);

    return McpOAuthStartResponseSchema.parse({
      session_id: sessionId,
      authorization_url: authUrl.toString(),
      state,
      code_challenge: pkce.codeChallenge,
      code_challenge_method: 'S256',
      resource_indicator: pkce.resourceIndicator,
      expires_at: expiresAt,
    });
  }

  async completeOAuth(
    serverId: string,
    input: { readonly state: string; readonly code: string },
    nowMs = Date.now(),
  ): Promise<{
    readonly ok: true;
    readonly server_id: string;
    readonly token_handle: string;
    readonly expires_in: number | null;
  }> {
    const entry = this.loadEntry(serverId);
    this.verifyEntryManifest(entry);
    const row = this.options.db
      .prepare(
        `SELECT * FROM mcp_oauth_sessions
         WHERE server_id = ? AND state = ? AND consumed_at IS NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(entry.id, input.state) as OAuthSessionRow | undefined;
    if (!row) {
      throw new AiloraError('ERR_VALIDATION', 'Unknown or already used OAuth state');
    }
    if (Date.parse(row.expires_at) <= nowMs) {
      throw new AiloraError('ERR_APPROVAL_EXPIRED', 'OAuth authorization session expired');
    }
    const tokenEndpoints = await this.discoverOAuthEndpoints(entry).catch(() => ({
      tokenEndpoint: row.token_endpoint,
    }));
    const tokenEndpoint = row.token_endpoint || tokenEndpoints.tokenEndpoint;
    try {
      const tokenUrl = new URL(tokenEndpoint);
      if (!hostnameMatchesAllowlist(tokenUrl.hostname, entry.egress_allowlist)) {
        throw new AiloraError(
          'ERR_SSRF_BLOCKED',
          `OAuth token endpoint host "${tokenUrl.hostname}" is outside egress_allowlist`,
        );
      }
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: input.code,
        redirect_uri: row.redirect_uri,
        client_id: 'ailora-core',
        code_verifier: row.code_verifier,
        resource: row.resource_indicator,
      });
      const { response } = await fetchWithSsrfGuard(tokenEndpoint, {
        allowPrivateHosts: this.options.allowPrivateHosts,
        dnsLookup: this.options.dnsLookup,
        transport: this.options.transportFetch,
        init: {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: body.toString(),
          signal: AbortSignal.timeout(10_000),
        },
      });
      const text = await response.text();
      if (!response.ok) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `OAuth token exchange failed with HTTP ${response.status}`,
        );
      }
      const parsed = JSON.parse(text) as { access_token?: unknown; expires_in?: unknown };
      if (typeof parsed.access_token !== 'string' || parsed.access_token.length < 8) {
        throw new AiloraError('ERR_VALIDATION', 'OAuth token response missing access_token');
      }
      const tokenHandle = mcpOAuthTokenHandle(entry.id);
      this.options.vault.setSecret(tokenHandle, parsed.access_token, { namespace: 'mcp' });
      const expiresIn = typeof parsed.expires_in === 'number' ? parsed.expires_in : null;
      this.options.db
        .prepare('UPDATE mcp_oauth_sessions SET consumed_at = ?, token_handle = ? WHERE id = ?')
        .run(new Date(nowMs).toISOString(), tokenHandle, row.id);
      return { ok: true, server_id: entry.id, token_handle: tokenHandle, expires_in: expiresIn };
    } catch (err) {
      if (err instanceof AiloraError) throw err;
      throw new AiloraError(
        'ERR_VALIDATION',
        `OAuth token exchange failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }
  }

  /** Live policy evaluation used by the SDK elicitation handler. */
  evaluateElicitationForServer(serverId: string, message: string): InterruptSpec {
    const entry = this.loadEntry(serverId);
    return evaluateMcpElicitation(entry, { message });
  }

  private resolvePluginHeaders(
    entry: McpServerEntry,
    isImportedPlugin = true,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, rawValue] of Object.entries(entry.headers ?? {})) {
      const trimmed = rawValue.trim();
      if (trimmed.startsWith('cred://')) {
        out[key] = isImportedPlugin
          ? this.options.vault.getSecretForNamespace(trimmed, 'mcp')
          : this.options.vault.getSecretForNamespaces(trimmed, ['mcp', 'general']);
      } else {
        out[key] = rawValue;
      }
    }
    return out;
  }

  private createHttpElicitationHandler(input: {
    readonly entry: McpServerEntry;
    readonly pluginName: string;
    readonly componentKey: string;
    readonly runId: string;
    readonly threadId?: string | undefined;
    readonly routineId?: string | undefined;
    readonly toolName: string;
    readonly retrySafe: boolean;
    readonly approvalId?: string | undefined;
  }): {
    readonly handler: (params: {
      readonly serverId: string;
      readonly message: string;
      readonly mode: ElicitationProjection['mode'];
      readonly url?: string | undefined;
      readonly requestedSchema: ElicitationProjection['requestedSchema'];
      readonly elicitationId?: string | undefined;
      readonly projection: ElicitationProjection;
    }) => Promise<McpElicitationDecision>;
    readonly state: { blockedError: AiloraError | null; retrySafe: boolean };
  } {
    const { entry } = input;
    const state: { blockedError: AiloraError | null; retrySafe: boolean } = {
      blockedError: null,
      retrySafe: input.retrySafe,
    };
    const handler = async (params: {
      readonly serverId: string;
      readonly message: string;
      readonly mode: ElicitationProjection['mode'];
      readonly url?: string | undefined;
      readonly requestedSchema: ElicitationProjection['requestedSchema'];
      readonly elicitationId?: string | undefined;
      readonly projection: ElicitationProjection;
    }): Promise<McpElicitationDecision> => {
      const projection: ElicitationProjection = params.projection ?? {
        mode: params.mode,
        message: params.message,
        ...(params.url ? { url: params.url } : {}),
        requestedSchema: params.requestedSchema,
      };
      let interrupt: InterruptSpec;
      try {
        interrupt = evaluateMcpElicitation(entry, { message: projection.message });
      } catch (err) {
        state.blockedError =
          err instanceof AiloraError
            ? err
            : new AiloraError('ERR_APPROVAL_DENIED', 'MCP elicitation blocked by policy');
        return { action: 'decline' };
      }
      if (!this.options.elicitationDecision) {
        state.blockedError = new AiloraError(
          'ERR_APPROVAL_DENIED',
          `MCP server "${entry.id}" elicitation requires an approval handler`,
          { details: { reason: 'elicitation_handler_unavailable' } },
        );
        return { action: 'decline' };
      }
      try {
        const decision = await this.options.elicitationDecision({
          serverId: entry.id,
          serverName: entry.name,
          pluginName: input.pluginName,
          componentKey: input.componentKey,
          toolName: input.toolName,
          message: projection.message,
          mode: projection.mode,
          ...(projection.url ? { url: projection.url } : {}),
          ...(projection.elicitation_id ? { elicitationId: projection.elicitation_id } : {}),
          requestedSchema: projection.requestedSchema,
          projection,
          fingerprint: elicitationFingerprint(projection),
          retrySafe: state.retrySafe,
          elicitationPolicy: entry.elicitation_policy,
          interrupt,
          runId: input.runId,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.routineId ? { routineId: input.routineId } : {}),
          ...(input.approvalId ? { approvalId: input.approvalId } : {}),
        });
        if (decision.action === 'accept') {
          const content = validateElicitationContent(projection, decision.content ?? {});
          return { action: 'accept', content };
        }
        return { action: decision.action };
      } catch (err) {
        state.blockedError =
          err instanceof AiloraError
            ? err
            : new AiloraError(
                'ERR_INTERNAL',
                err instanceof Error ? err.message : 'MCP elicitation handling failed',
              );
        return { action: 'decline' };
      }
    };
    return { handler, state };
  }

  private closePooledStdioIfInactive(pluginName: string, componentKey: string): void {
    try {
      const row = this.options.db
        .prepare(
          `SELECT c.status, c.enabled, c.digest, c.config_json,
                  p.enabled AS plugin_enabled, p.source_type AS plugin_source_type,
                  p.installed_at AS plugin_installed_at
           FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
           WHERE c.plugin_name = ? AND c.component_type = 'mcp' AND c.component_key = ?`,
        )
        .get(pluginName, componentKey) as Record<string, unknown> | undefined;
      if (!row) return;
      const inactive =
        Number(row['plugin_enabled']) !== 1 ||
        Number(row['enabled']) !== 1 ||
        String(row['status'] ?? '') === 'quarantined';
      if (!inactive) return;
      const entryId = deriveMcpEntryId({
        pluginName,
        componentKey,
        digest: String(row['digest'] ?? ''),
        sourceType: String(row['plugin_source_type'] ?? ''),
        installedAt: String(row['plugin_installed_at'] ?? ''),
        config: parseJsonObjectSafe(String(row['config_json'] ?? '{}')),
      });
      void this.stdioPool.close(entryId).catch(() => undefined);
    } catch {
      // Best-effort cleanup on disable/quarantine.
    }
  }

  private recordComponentUsage(
    pluginName: string,
    componentKey: string,
    ok: boolean,
    nowIso = new Date().toISOString(),
    errorSummary?: string | undefined,
  ): void {
    try {
      if (this.options.recordComponentOutcome) {
        this.options.recordComponentOutcome({
          pluginName,
          componentKey,
          ok,
          ...(errorSummary ? { errorSummary } : {}),
          nowIso,
        });
        if (!ok) this.closePooledStdioIfInactive(pluginName, componentKey);
        return;
      }
      this.options.db
        .prepare(
          `UPDATE plugin_components
           SET usage_count = usage_count + 1,
               success_count = success_count + ?,
               failure_count = failure_count + ?,
               score = CAST(success_count + ? AS REAL) / MAX(1, usage_count + 1),
               consecutive_failures = CASE WHEN ? = 1 THEN 0 ELSE consecutive_failures + 1 END,
               status = CASE
                 WHEN ? = 0 AND vetting_status = 'verified' AND status NOT IN ('invalid','unsupported','quarantined')
                      AND consecutive_failures + 1 >= 3 THEN 'quarantined'
                 ELSE status END,
               enabled = CASE
                 WHEN ? = 0 AND vetting_status = 'verified' AND status NOT IN ('invalid','unsupported','quarantined')
                      AND consecutive_failures + 1 >= 3 THEN 0
                 ELSE enabled END,
               quarantine_reason = CASE
                 WHEN ? = 0 AND vetting_status = 'verified' AND status NOT IN ('invalid','unsupported','quarantined')
                      AND consecutive_failures + 1 >= 3 THEN 'consecutive_failures_3'
                 ELSE quarantine_reason END,
               last_used_at = ?, updated_at = ?
           WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = ?`,
        )
        .run(
          ok ? 1 : 0,
          ok ? 0 : 1,
          ok ? 1 : 0,
          ok ? 1 : 0,
          ok ? 1 : 0,
          ok ? 1 : 0,
          ok ? 1 : 0,
          nowIso,
          nowIso,
          pluginName,
          componentKey,
        );
      if (!ok) this.closePooledStdioIfInactive(pluginName, componentKey);
    } catch {
      // Usage accounting is best-effort and never blocks MCP calls.
    }
  }

  private isApprovalOrPolicyError(err: unknown): boolean {
    const code =
      err instanceof AiloraError
        ? err.code
        : err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : undefined;
    if (
      typeof code === 'string' &&
      (code.startsWith('ERR_APPROVAL') || code === 'ERR_POLICY_DENIED')
    ) {
      return true;
    }
    return (
      err instanceof AiloraError && err.details?.['reason'] === 'elicitation_retry_unsupported'
    );
  }

  private recordFailureUnlessApproval(
    pluginName: string,
    componentKey: string,
    err: unknown,
    nowIso: string,
    fallback = 'mcp_call_failed',
  ): void {
    if (this.isApprovalOrPolicyError(err)) return;
    this.recordComponentUsage(
      pluginName,
      componentKey,
      false,
      nowIso,
      err instanceof Error && err.message ? err.message.slice(0, 200) : fallback,
    );
  }

  private isMcpToolErrorResult(result: unknown): boolean {
    return Boolean(
      result &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      (result as Record<string, unknown>)['isError'] === true,
    );
  }

  private async runStdioJsonRpc(
    entry: McpServerEntry,
    runId: string,
    method: string,
    params: Record<string, unknown>,
    authContext?: {
      readonly routineId?: string | undefined;
      readonly permissionMode?: 'auto' | 'ask' | undefined;
      readonly approvalId?: string | undefined;
    },
  ): Promise<unknown> {
    if (!this.options.sandboxClient) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Sandbox broker is required for stdio_sandbox MCP server "${entry.name}"`,
      );
    }
    if (this.options.sandboxAvailable && !this.options.sandboxAvailable()) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Sandbox broker is not ready (Docker or sandbox image unavailable) for stdio_sandbox MCP server "${entry.name}"`,
      );
    }
    if (!entry.stateless) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Stateful stdio_sandbox MCP servers are not yet supported in one-shot sandbox mode',
      );
    }
    const safeRunId = /^[a-zA-Z0-9_-]{3,64}$/.test(runId) ? runId : 'mcp_stdio';
    const dataDir = this.options.dataDir;
    if (dataDir) prepareSandboxWorkspaceDir(dataDir, `tasks/${safeRunId}`);
    const isPluginStdio = Boolean(entry.plugin_name && entry.plugin_stdio && entry.legacy !== true);
    const containerPaths = { pluginRoot: '/plugin-root', pluginData: '/plugin-data' };
    let command = [entry.command_or_url, ...(entry.args ?? [])];
    const envSafe: Record<string, string> = {};
    let pluginMount:
      { readonly name: string; readonly cwd?: string; readonly data_quota_mb: number } | undefined;
    if (isPluginStdio && entry.plugin_name) {
      command = command.map((part) => expandPluginRuntimeValue(part, containerPaths));
      for (const [key, rawValue] of Object.entries(entry.env ?? {})) {
        if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(key)) continue;
        let value = expandPluginRuntimeValue(rawValue, containerPaths);
        if (value.startsWith('cred://')) {
          value = this.options.vault.getSecretForNamespace(value, 'mcp');
        }
        envSafe[key] = value;
      }
      pluginMount = {
        name: entry.plugin_name,
        ...(entry.cwd && entry.cwd !== '.' ? { cwd: entry.cwd } : {}),
        data_quota_mb: 64,
      };
    }
    const requests = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: entry.protocol_version ?? '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'ailora-core', version: '0.2.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method, params },
    ];
    const res = await this.options.sandboxClient.execJob(
      {
        job_id: `mcp_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        run_id: safeRunId,
        image: DEFAULT_SANDBOX_IMAGE,
        command,
        env_safe: envSafe,
        timeout_ms: 30_000,
        memory_mb: 512,
        cpus: 1.0,
        pids_limit: 64,
        workspace_subdir: `tasks/${safeRunId}`,
        ...(pluginMount ? { plugin_mount: pluginMount } : {}),
        stdin_text: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
      },
      {
        use_case: 'worker_mcp_stdio',
        ...(authContext?.approvalId ? { approval_id: authContext.approvalId } : {}),
        ...(authContext?.routineId ? { routine_id: authContext.routineId } : {}),
        ...(authContext?.permissionMode ? { permission_mode: authContext.permissionMode } : {}),
        risk_tier: 'high',
        impact_summary: `在隔离环境中运行 MCP 服务 ${entry.name}（${method}）`,
        actor: 'capabilities:mcp-manager',
      },
    );
    if (res.timed_out) {
      throw new AiloraError('ERR_SANDBOX_TIMEOUT', `stdio MCP server "${entry.name}" timed out`);
    }
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    let matched: Record<string, unknown> | null = null;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed['method'] === 'elicitation/create') {
          throw new AiloraError(
            'ERR_APPROVAL_DENIED',
            'MCP elicitation is not supported for stdio_sandbox transport',
            {
              details: {
                reason: 'elicitation_unsupported_transport',
                transport: 'stdio_sandbox',
                server_id: entry.id,
              },
            },
          );
        }
        if (parsed['id'] === 2) {
          matched = parsed;
          break;
        }
      } catch (err) {
        if (err instanceof AiloraError) throw err;
        // Ignore non-JSON server diagnostics on stdout
      }
    }
    if (!matched) {
      const stderr = res.stderr.trim().slice(0, 300);
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `stdio MCP server "${entry.name}" returned no JSON-RPC response${stderr ? `: ${stderr}` : ''}`,
      );
    }
    if (matched['error'] && typeof matched['error'] === 'object') {
      const errObj = matched['error'] as { message?: unknown };
      throw new AiloraError(
        'ERR_VALIDATION',
        `stdio MCP server "${entry.name}" error: ${typeof errObj.message === 'string' ? errObj.message : 'unknown'}`,
      );
    }
    return matched['result'];
  }

  private async createRemoteClient(
    entry: McpServerEntry,
    isImportedPlugin: boolean,
    elicitationHandler: (input: {
      readonly serverId: string;
      readonly message: string;
      readonly mode: ElicitationProjection['mode'];
      readonly url?: string | undefined;
      readonly requestedSchema: ElicitationProjection['requestedSchema'];
      readonly elicitationId?: string | undefined;
      readonly projection: ElicitationProjection;
    }) => McpElicitationDecision | Promise<McpElicitationDecision>,
  ) {
    const common = {
      vault: this.options.vault,
      allowPrivateHosts: this.options.allowPrivateHosts,
      dnsLookup: this.options.dnsLookup,
      transportFetch: this.options.transportFetch,
      extraHeaders: this.resolvePluginHeaders(entry, isImportedPlugin),
      allowedSurrogateNamespaces: isImportedPlugin
        ? (['mcp'] as const)
        : (['mcp', 'general'] as const),
      elicitationHandler,
    };
    return entry.transport === 'sse'
      ? createPinnedMcpSseClient(entry, common)
      : createPinnedMcpHttpClient(entry, common);
  }

  private async discoverToolsForLoaded(
    loaded: ReturnType<McpRuntimeManager['loadComponent']>,
    options?: { readonly forceRefresh?: boolean | undefined },
  ): Promise<readonly McpDiscoveredTool[]> {
    const { entry } = loaded;
    if (entry.transport === 'stdio') {
      const elicitation = this.createHttpElicitationHandler({
        entry,
        pluginName: loaded.pluginName,
        componentKey: loaded.componentKey,
        runId: 'mcp_list_tools',
        toolName: 'tools/list',
        retrySafe: false,
      });
      const tools = await this.stdioPool.listTools(entry, {
        forceRefresh: options?.forceRefresh,
        elicitationHandler: elicitation.handler,
      });
      if (elicitation.state.blockedError) throw elicitation.state.blockedError;
      return tools;
    }
    if (entry.transport === 'stdio_sandbox') {
      const result = await this.runStdioJsonRpc(entry, 'mcp_stdio', 'tools/list', {});
      const toolsRaw =
        result && typeof result === 'object' && Array.isArray((result as { tools?: unknown }).tools)
          ? ((result as { tools: Array<Record<string, unknown>> }).tools ?? [])
          : [];
      return toolsRaw
        .map((t) => {
          const rawAnnotations =
            t['annotations'] && typeof t['annotations'] === 'object'
              ? (t['annotations'] as Record<string, unknown>)
              : null;
          const annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } = {};
          if (typeof rawAnnotations?.['readOnlyHint'] === 'boolean') {
            annotations.readOnlyHint = rawAnnotations['readOnlyHint'];
          }
          if (typeof rawAnnotations?.['destructiveHint'] === 'boolean') {
            annotations.destructiveHint = rawAnnotations['destructiveHint'];
          }
          const rawInputSchema =
            t['inputSchema'] &&
            typeof t['inputSchema'] === 'object' &&
            !Array.isArray(t['inputSchema'])
              ? (t['inputSchema'] as Record<string, unknown>)
              : undefined;
          return {
            name: String(t['name'] ?? ''),
            ...(typeof t['description'] === 'string' ? { description: t['description'] } : {}),
            ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
            ...(rawInputSchema ? { inputSchema: rawInputSchema } : {}),
          };
        })
        .filter((t) => t.name.length > 0);
    }

    const elicitation = this.createHttpElicitationHandler({
      entry,
      pluginName: loaded.pluginName,
      componentKey: loaded.componentKey,
      runId: 'mcp_list_tools',
      toolName: 'tools/list',
      retrySafe: false,
    });
    const isImportedPlugin =
      loaded.sourceType !== 'direct_mcp' && loaded.sourceType !== 'legacy-mcp';
    const created = await this.createRemoteClient(entry, isImportedPlugin, elicitation.handler);
    try {
      await created.client.connect(created.transport);
      const listed = await created.client.listTools();
      if (elicitation.state.blockedError) throw elicitation.state.blockedError;
      return (listed.tools ?? [])
        .filter((t) => t.name.length > 0)
        .map((t) => {
          const annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } = {};
          if (typeof t.annotations?.readOnlyHint === 'boolean') {
            annotations.readOnlyHint = t.annotations.readOnlyHint;
          }
          if (typeof t.annotations?.destructiveHint === 'boolean') {
            annotations.destructiveHint = t.annotations.destructiveHint;
          }
          const rawInputSchema =
            t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
              ? (t.inputSchema as Record<string, unknown>)
              : undefined;
          return {
            name: t.name,
            ...(t.description ? { description: t.description } : {}),
            ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
            ...(rawInputSchema ? { inputSchema: rawInputSchema } : {}),
          };
        });
    } finally {
      await created.transport.close().catch(() => undefined);
    }
  }

  async listServerTools(
    serverId: string,
    options?: {
      readonly forceRefresh?: boolean | undefined;
      readonly readOnlyOnly?: boolean | undefined;
    },
  ): Promise<{
    readonly server_id: string;
    readonly name: string;
    readonly transport: McpServerEntry['transport'];
    readonly tools: ReadonlyArray<{
      readonly name: string;
      readonly description?: string | undefined;
      readonly risk_tier: string;
      readonly disabled?: boolean | undefined;
      readonly read_only_hint?: boolean | undefined;
      readonly destructive_hint?: boolean | undefined;
      readonly input_schema?: Record<string, unknown> | undefined;
    }>;
  }> {
    const loaded = this.loadComponent({ serverId });
    const { entry } = loaded;
    this.verifyEntryManifest(entry);

    const nowIso = new Date().toISOString();
    let listedTools: readonly McpDiscoveredTool[] = [];
    try {
      listedTools = await this.discoverToolsForLoaded(loaded, options);
    } catch (err) {
      this.recordFailureUnlessApproval(
        loaded.pluginName,
        loaded.componentKey,
        err,
        nowIso,
        'mcp_list_tools_failed',
      );
      throw err;
    }

    const mappedTools = listedTools
      .filter((t) => t.name.length > 0)
      .map((t) => {
        const policy = computeEffectiveMcpToolRisk(entry, t.name, {
          readOnlyHint: t.annotations?.readOnlyHint,
          destructiveHint: t.annotations?.destructiveHint,
        });
        return {
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          risk_tier: policy.disabled ? 'disabled' : policy.riskTier,
          ...(policy.disabled ? { disabled: true } : {}),
          ...(t.annotations?.readOnlyHint !== undefined
            ? { read_only_hint: t.annotations.readOnlyHint }
            : {}),
          ...(t.annotations?.destructiveHint !== undefined
            ? { destructive_hint: t.annotations.destructiveHint }
            : {}),
          ...(t.inputSchema ? { input_schema: t.inputSchema } : {}),
        };
      });
    const tools =
      options?.readOnlyOnly === true
        ? mappedTools.filter(
            (t) => t.disabled !== true && t.read_only_hint === true && t.destructive_hint !== true,
          )
        : mappedTools;
    return {
      server_id: entry.id,
      name: entry.name,
      transport: entry.transport,
      tools,
    };
  }

  /**
   * Honest live MCP connectivity & tool-discovery test (ADR-0093). Replaces dry-run theater
   * by performing a real protocol handshake + `tools/list` and reporting latency and runtime status.
   */
  async testServer(serverId: string): Promise<{
    readonly ok: true;
    readonly server_id: string;
    readonly name: string;
    readonly transport: McpServerEntry['transport'];
    readonly latency_ms: number;
    readonly runtime_status: McpStdioServerStatus;
    readonly tools: Awaited<ReturnType<McpRuntimeManager['listServerTools']>>['tools'];
  }> {
    const started = Date.now();
    const listed = await this.listServerTools(serverId, { forceRefresh: true });
    return {
      ok: true,
      server_id: listed.server_id,
      name: listed.name,
      transport: listed.transport,
      latency_ms: Math.max(0, Date.now() - started),
      runtime_status:
        listed.transport === 'stdio'
          ? this.stdioPool.getStatus(listed.server_id)
          : {
              state: 'connected',
              tool_count: listed.tools.length,
              last_used_at: new Date().toISOString(),
            },
      tools: listed.tools,
    };
  }

  async reconnectServer(serverId: string): Promise<{
    readonly ok: true;
    readonly server_id: string;
    readonly name: string;
    readonly transport: McpServerEntry['transport'];
    readonly latency_ms: number;
    readonly runtime_status: McpStdioServerStatus;
    readonly tools: Awaited<ReturnType<McpRuntimeManager['listServerTools']>>['tools'];
  }> {
    const loaded = this.loadComponent({ serverId });
    await this.stdioPool.close(loaded.entry.id);
    return this.testServer(serverId);
  }

  async callTool(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly runId: string;
    readonly threadId?: string | undefined;
    readonly approvalId?: string | undefined;
    readonly routineId?: string | undefined;
    readonly permissionMode?: 'auto' | 'ask' | undefined;
    readonly originChannel?: string | undefined;
    readonly readOnlyOnly?: boolean | undefined;
  }): Promise<unknown> {
    const loaded = this.loadComponent({ serverId: input.serverId });
    const { entry } = loaded;
    this.verifyEntryManifest(entry);
    if (!entry.enabled) {
      throw new AiloraError('ERR_APPROVAL_DENIED', `MCP server "${entry.name}" is disabled`);
    }
    this.options.connectorPolicy?.assertNotDenied(`mcp:${entry.id}`);
    const nowIso = new Date().toISOString();

    let dbOriginChannel: string | undefined;
    try {
      const metaRow = this.options.approvalGate
        .getDatabase()
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(input.runId) as { value_json?: string } | undefined;
      if (metaRow?.value_json) {
        const parsedMeta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
        if (typeof parsedMeta['origin_channel'] === 'string' && parsedMeta['origin_channel']) {
          dbOriginChannel = parsedMeta['origin_channel'];
        }
      }
    } catch {
      // Missing/malformed task_meta leaves dbOriginChannel undefined.
    }
    const effectiveOriginChannel =
      input.originChannel === 'inbound_email' || dbOriginChannel === 'inbound_email'
        ? 'inbound_email'
        : (input.originChannel ?? dbOriginChannel);
    const isInboundEmailOrigin = effectiveOriginChannel === 'inbound_email';

    const authorizer = new ActionAuthorizer({
      approvalGate: this.options.approvalGate,
      preapprovalStore: this.options.preapprovalStore,
    });

    interface DeferredAuthPlan {
      readonly source: AuthorizedActionSource;
      readonly request: AuthorizedActionRequest;
    }

    const prepareToolAuthorization = (
      annotations?: McpToolAnnotations,
      options?: { readonly preConnect?: boolean },
    ): DeferredAuthPlan | null => {
      const policy = computeEffectiveMcpToolRisk(entry, input.toolName, annotations);
      if (policy.disabled) {
        throw new AiloraError(
          'ERR_APPROVAL_DENIED',
          `MCP tool "${entry.name}.${input.toolName}" is disabled by server policy`,
        );
      }
      if (input.readOnlyOnly === true && options?.preConnect !== true) {
        const strictlyReadOnly =
          annotations?.readOnlyHint === true && annotations?.destructiveHint !== true;
        if (!strictlyReadOnly) {
          throw new AiloraError(
            'ERR_POLICY_DENIED',
            `MCP tool "${entry.name}.${input.toolName}" is blocked in read-only mode (requires readOnlyHint=true and destructiveHint!=true)`,
            {
              details: {
                reason_code: 'mcp_read_only_required',
                server_id: entry.id,
                tool_name: input.toolName,
              },
            },
          );
        }
      }
      const isReadOnlyLowRisk =
        annotations?.readOnlyHint === true &&
        annotations?.destructiveHint !== true &&
        policy.riskTier === 'low';
      // Inbound-email-originated runs never bypass approval even on readOnlyHint low-risk tools.
      if (isReadOnlyLowRisk && !isInboundEmailOrigin && input.permissionMode !== 'ask') {
        return null;
      }

      // Pre-connect inbound_email authorization uses high-risk once-only confirmation so a single
      // user approval safely covers subsequent discovered annotations (including destructiveHint)
      // without double-prompting or risk-tier mismatch.
      const isDestructiveOrHigh =
        options?.preConnect === true ||
        policy.riskTier === 'high' ||
        annotations?.destructiveHint === true;
      const request: AuthorizedActionRequest = {
        connector: `mcp:${entry.id}`,
        destination: entryDestination(entry),
        use_case: input.toolName,
        run_id: input.runId,
        ...(input.threadId ? { thread_id: input.threadId } : {}),
        ...(input.approvalId ? { approval_id: input.approvalId } : {}),
        ...(input.routineId ? { routine_id: input.routineId } : {}),
        ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
        ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
        risk_tier: isDestructiveOrHigh ? 'high' : policy.riskTier,
        ...(!isDestructiveOrHigh ? { capability_hint: 'mcp_tool' as const } : {}),
        detail: {
          mcp_server_id: entry.id,
          mcp_server_name: entry.name,
          mcp_tool_name: input.toolName,
        },
        defer_consumption: true,
        impact_summary: `通过外部工具「${entry.name}」执行 ${input.toolName}`,
        actor: 'capabilities:mcp-manager',
      };
      const source = authorizer.authorize(request);
      return { source, request };
    };

    const finalizeAuthOnSuccess = (plan: DeferredAuthPlan | null): void => {
      if (!plan) return;
      authorizer.finalizeDeferred(plan.source, plan.request, 'capabilities:mcp-manager');
    };

    if (entry.transport === 'stdio') {
      // On inbound_email runs, require explicit in-app high-risk confirmation BEFORE spawning
      // any local stdio MCP process or decrypting cred:// env secrets.
      if (isInboundEmailOrigin) {
        prepareToolAuthorization(undefined, { preConnect: true });
      }
      const elicitation = this.createHttpElicitationHandler({
        entry,
        pluginName: loaded.pluginName,
        componentKey: loaded.componentKey,
        runId: input.runId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.routineId ? { routineId: input.routineId } : {}),
        toolName: input.toolName,
        retrySafe: false,
        ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      });
      let tools: readonly McpDiscoveredTool[];
      try {
        tools = await this.stdioPool.listTools(entry, {
          elicitationHandler: elicitation.handler,
        });
        if (elicitation.state.blockedError) throw elicitation.state.blockedError;
      } catch (err) {
        this.recordFailureUnlessApproval(
          loaded.pluginName,
          loaded.componentKey,
          err,
          nowIso,
          'mcp_list_tools_failed',
        );
        throw err;
      }
      const matched = tools.find((t) => t.name === input.toolName);
      const annotations = matched?.annotations;
      elicitation.state.retrySafe =
        annotations?.readOnlyHint === true && annotations?.destructiveHint !== true;
      const deferredPlan = prepareToolAuthorization(annotations);
      try {
        const result = await this.stdioPool.callTool(entry, input.toolName, input.arguments, {
          elicitationHandler: elicitation.handler,
        });
        if (elicitation.state.blockedError) throw elicitation.state.blockedError;
        if (this.isMcpToolErrorResult(result)) {
          this.recordComponentUsage(
            loaded.pluginName,
            loaded.componentKey,
            false,
            nowIso,
            'mcp_tool_is_error',
          );
          return result;
        }
        finalizeAuthOnSuccess(deferredPlan);
        this.recordComponentUsage(loaded.pluginName, loaded.componentKey, true, nowIso);
        return result;
      } catch (err) {
        if (elicitation.state.blockedError) throw elicitation.state.blockedError;
        this.recordFailureUnlessApproval(
          loaded.pluginName,
          loaded.componentKey,
          err,
          nowIso,
          'mcp_call_failed',
        );
        throw err;
      }
    }

    if (entry.transport === 'stdio_sandbox') {
      // On inbound_email runs, require explicit in-app high-risk confirmation BEFORE running
      // stdio_sandbox tools/list discovery.
      if (isInboundEmailOrigin) {
        prepareToolAuthorization(undefined, { preConnect: true });
      }
      let listedResult: unknown;
      try {
        listedResult = await this.runStdioJsonRpc(
          entry,
          input.runId,
          'tools/list',
          {},
          {
            ...(input.routineId ? { routineId: input.routineId } : {}),
            ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          },
        );
      } catch (err) {
        this.recordFailureUnlessApproval(
          loaded.pluginName,
          loaded.componentKey,
          err,
          nowIso,
          'mcp_list_tools_failed',
        );
        throw err;
      }
      const tools = Array.isArray((listedResult as { tools?: unknown } | null)?.tools)
        ? ((listedResult as { tools: Array<Record<string, unknown>> }).tools ?? [])
        : [];
      const matched = tools.find((t) => t['name'] === input.toolName);
      const annotations = matched?.['annotations'] as McpToolAnnotations | undefined;
      const deferredPlan = prepareToolAuthorization(annotations);
      try {
        const result = await this.runStdioJsonRpc(
          entry,
          input.runId,
          'tools/call',
          {
            name: input.toolName,
            arguments: input.arguments,
          },
          {
            ...(input.routineId ? { routineId: input.routineId } : {}),
            ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          },
        );
        if (this.isMcpToolErrorResult(result)) {
          this.recordComponentUsage(
            loaded.pluginName,
            loaded.componentKey,
            false,
            nowIso,
            'mcp_tool_is_error',
          );
          return result;
        }
        finalizeAuthOnSuccess(deferredPlan);
        this.recordComponentUsage(loaded.pluginName, loaded.componentKey, true, nowIso);
        return result;
      } catch (err) {
        this.recordFailureUnlessApproval(
          loaded.pluginName,
          loaded.componentKey,
          err,
          nowIso,
          'mcp_call_failed',
        );
        throw err;
      }
    }

    const elicitation = this.createHttpElicitationHandler({
      entry,
      pluginName: loaded.pluginName,
      componentKey: loaded.componentKey,
      runId: input.runId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.routineId ? { routineId: input.routineId } : {}),
      toolName: input.toolName,
      retrySafe: false,
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    });
    let created: Awaited<ReturnType<McpRuntimeManager['createRemoteClient']>> | undefined;
    try {
      // On inbound_email runs, require explicit in-app high-risk confirmation BEFORE opening any
      // outbound HTTP/SSE connection to a remote MCP server (prevents pre-auth discovery probes).
      if (isInboundEmailOrigin) {
        prepareToolAuthorization(undefined, { preConnect: true });
      }
      const isImportedPlugin =
        loaded.sourceType !== 'direct_mcp' && loaded.sourceType !== 'legacy-mcp';
      created = await this.createRemoteClient(entry, isImportedPlugin, (params) =>
        elicitation.handler(params),
      );
      await created.client.connect(created.transport);
      // Listing failures are real component failures; never swallow them and continue with
      // unknown tool annotations.
      const listed = await created.client.listTools();
      if (elicitation.state.blockedError) throw elicitation.state.blockedError;
      const matched = (listed.tools ?? []).find((t) => t.name === input.toolName);
      const annotations: McpToolAnnotations | undefined = matched?.annotations
        ? {
            readOnlyHint: matched.annotations.readOnlyHint,
            destructiveHint: matched.annotations.destructiveHint,
          }
        : undefined;
      elicitation.state.retrySafe =
        annotations?.readOnlyHint === true && annotations?.destructiveHint !== true;
      const deferredPlan = prepareToolAuthorization(annotations);
      const result = await created.client.callTool({
        name: input.toolName,
        arguments: input.arguments,
      });
      if (elicitation.state.blockedError) throw elicitation.state.blockedError;
      if (this.isMcpToolErrorResult(result)) {
        this.recordComponentUsage(
          loaded.pluginName,
          loaded.componentKey,
          false,
          nowIso,
          'mcp_tool_is_error',
        );
        return result;
      }
      finalizeAuthOnSuccess(deferredPlan);
      this.recordComponentUsage(loaded.pluginName, loaded.componentKey, true, nowIso);
      return result;
    } catch (err) {
      if (elicitation.state.blockedError) throw elicitation.state.blockedError;
      this.recordFailureUnlessApproval(
        loaded.pluginName,
        loaded.componentKey,
        err,
        nowIso,
        'mcp_call_failed',
      );
      throw err;
    } finally {
      if (created) await created.transport.close().catch(() => undefined);
    }
  }

  /**
   * Unified ADR-0123 `mcp(action: 'list' | 'call')` execution helper backed by the shared
   * `McpStdioPool` across Main + all subagent templates. Enforces `readOnlyOnly`
   * (`readOnlyHint === true && destructiveHint !== true`) for read-only templates (`research`)
   * and propagates live disable / 3-strike quarantine immediately.
   */
  async executeMcpToolAction(input: {
    readonly action: McpToolInput['action'];
    readonly server?: string | undefined;
    readonly tool?: string | undefined;
    readonly args?: Record<string, unknown> | undefined;
    readonly approval_id?: string | undefined;
    readonly idempotency_key?: string | undefined;
    readonly runId: string;
    readonly threadId?: string | undefined;
    readonly routineId?: string | undefined;
    readonly permissionMode?: 'auto' | 'ask' | undefined;
    readonly originChannel?: string | undefined;
    readonly readOnlyOnly?: boolean | undefined;
    readonly forceRefresh?: boolean | undefined;
  }): Promise<McpToolActionResult> {
    const parsed = McpToolInputSchema.parse({
      action: input.action,
      ...(input.server !== undefined ? { server: input.server } : {}),
      ...(input.tool !== undefined ? { tool: input.tool } : {}),
      ...(input.args !== undefined ? { args: input.args } : {}),
      ...(input.approval_id !== undefined ? { approval_id: input.approval_id } : {}),
      ...(input.idempotency_key !== undefined ? { idempotency_key: input.idempotency_key } : {}),
    });

    if (parsed.action === 'list') {
      if (input.originChannel === 'inbound_email') {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Inbound email runs cannot initiate unconfirmed MCP tool discovery probes or spawn MCP processes.',
          { details: { reason_code: 'inbound_email_mcp_list_blocked' } },
        );
      }
      if (parsed.server) {
        const ref = this.resolveComponentRefByNameOrId(parsed.server);
        const listed = await this.listServerTools(ref, {
          forceRefresh: input.forceRefresh,
          readOnlyOnly: input.readOnlyOnly,
        });
        return {
          ok: true,
          action: 'list',
          read_only_only: input.readOnlyOnly === true,
          server_id: listed.server_id,
          name: listed.name,
          transport: listed.transport,
          tools: listed.tools,
          servers: [listed],
        };
      }
      const refs = this.listEnabledServerRefs();
      const servers: Array<Awaited<ReturnType<McpRuntimeManager['listServerTools']>>> = [];
      const errors: Array<{ readonly server: string; readonly error: string }> = [];
      for (const item of refs) {
        try {
          const listed = await this.listServerTools(item.ref, {
            forceRefresh: input.forceRefresh,
            readOnlyOnly: input.readOnlyOnly,
          });
          servers.push(listed);
        } catch (err) {
          errors.push({
            server: item.name,
            error: err instanceof Error ? err.message : 'MCP list failed',
          });
        }
      }
      return {
        ok: true,
        action: 'list',
        read_only_only: input.readOnlyOnly === true,
        servers,
        ...(errors.length > 0 ? { errors } : {}),
      };
    }

    const ref = this.resolveComponentRefByNameOrId(parsed.server!);
    const result = await this.callTool({
      serverId: ref,
      toolName: parsed.tool!,
      arguments: parsed.args ?? {},
      runId: input.runId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(parsed.approval_id ? { approvalId: parsed.approval_id } : {}),
      ...(input.routineId ? { routineId: input.routineId } : {}),
      ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
      ...(input.originChannel ? { originChannel: input.originChannel } : {}),
      ...(input.readOnlyOnly === true ? { readOnlyOnly: true } : {}),
    });
    return {
      ok: true,
      action: 'call',
      server: parsed.server!,
      tool: parsed.tool!,
      result,
    };
  }
}

export type McpToolActionResult =
  | {
      readonly ok: true;
      readonly action: 'list';
      readonly read_only_only: boolean;
      readonly server_id?: string | undefined;
      readonly name?: string | undefined;
      readonly transport?: McpServerEntry['transport'] | undefined;
      readonly tools?:
        Awaited<ReturnType<McpRuntimeManager['listServerTools']>>['tools'] | undefined;
      readonly servers: ReadonlyArray<Awaited<ReturnType<McpRuntimeManager['listServerTools']>>>;
      readonly errors?:
        ReadonlyArray<{ readonly server: string; readonly error: string }> | undefined;
    }
  | {
      readonly ok: true;
      readonly action: 'call';
      readonly server: string;
      readonly tool: string;
      readonly result: unknown;
    };

/**
 * Standalone wrapper for Integrator / Main / Subagent tool adapters invoking the unified
 * ADR-0123 `mcp(action: 'list' | 'call')` contract on a shared `McpRuntimeManager`.
 */
export function executeMcpToolAction(
  manager: Pick<McpRuntimeManager, 'executeMcpToolAction'>,
  input: Parameters<McpRuntimeManager['executeMcpToolAction']>[0],
): Promise<McpToolActionResult> {
  return manager.executeMcpToolAction(input);
}

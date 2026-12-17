import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
  McpOAuthStartResponseSchema,
  McpServerEntrySchema,
  type BrokerExecInput,
  type BrokerExecResponse,
  type InterruptSpec,
  type McpOAuthStartResponse,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  type ApprovalGate,
  type ConnectorPolicyStore,
  type PreapprovalStore,
} from '../approval/index.js';
import { prepareSandboxWorkspaceDir } from '../config/workspace-fs.js';
import {
  fetchWithSsrfGuard,
  type DnsLookupFn,
  type SealedVault,
  type TransportFetchFn,
} from '../vault/index.js';
import {
  buildOAuthPkceChallenge,
  computeEffectiveMcpToolRisk,
  createPinnedMcpHttpClient,
  evaluateMcpElicitation,
  mcpOAuthTokenHandle,
  verifyMcpManifestDigest,
  type McpElicitationDecision,
  type McpServerEntry,
  type McpToolAnnotations,
} from './mcp-client.js';

interface RawMcpServerRow {
  readonly id: string;
  readonly name: string;
  readonly transport: 'stdio_sandbox' | 'streamable_http';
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
  readonly approvalGate: ApprovalGate;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly connectorPolicy?: ConnectorPolicyStore | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly sandboxClient?: McpSandboxRunner | undefined;
  readonly transportFetch?: TransportFetchFn | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly elicitationDecision?:
    | ((input: {
        readonly serverId: string;
        readonly message: string;
        readonly interrupt: InterruptSpec;
      }) => McpElicitationDecision | Promise<McpElicitationDecision>)
    | undefined;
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
  if (entry.transport === 'streamable_http') {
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
  constructor(private readonly options: McpRuntimeManagerOptions) {}

  private loadEntry(serverId: string): McpServerEntry {
    const row = this.options.db
      .prepare('SELECT * FROM mcp_servers WHERE id = ?')
      .get(serverId) as unknown as RawMcpServerRow | undefined;
    if (!row) {
      throw new AiloraError('ERR_NOT_FOUND', `MCP server "${serverId}" not found`);
    }
    return rowToMcpEntry(row);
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
      entry.transport !== 'streamable_http' ||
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
      .get(serverId, input.state) as OAuthSessionRow | undefined;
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
      this.options.vault.setSecret(tokenHandle, parsed.access_token);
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

  private async elicitationHandler(
    serverId: string,
  ): Promise<
    (input: {
      readonly serverId: string;
      readonly message: string;
    }) => Promise<McpElicitationDecision>
  > {
    const entry = this.loadEntry(serverId);
    return async ({ message }) => {
      let interrupt: InterruptSpec;
      try {
        interrupt = evaluateMcpElicitation(entry, { message });
      } catch (err) {
        if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_DENIED') {
          return { action: 'decline' };
        }
        throw err;
      }
      if (!this.options.elicitationDecision) {
        return { action: 'decline' };
      }
      const decision = await this.options.elicitationDecision({
        serverId: entry.id,
        message,
        interrupt,
      });
      if (decision.action === 'accept') {
        return {
          action: 'accept',
          ...(decision.content ? { content: decision.content } : {}),
        };
      }
      return { action: decision.action };
    };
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
    if (!entry.stateless) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Stateful stdio_sandbox MCP servers are not yet supported in one-shot sandbox mode',
      );
    }
    const safeRunId = /^[a-zA-Z0-9_-]{3,64}$/.test(runId) ? runId : 'mcp_stdio';
    const dataDir = this.options.dataDir;
    if (dataDir) prepareSandboxWorkspaceDir(dataDir, `tasks/${safeRunId}`);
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
        command: [entry.command_or_url, ...(entry.args ?? [])],
        env_safe: {},
        timeout_ms: 30_000,
        memory_mb: 512,
        cpus: 1.0,
        pids_limit: 64,
        workspace_subdir: `tasks/${safeRunId}`,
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
        if (parsed['id'] === 2) {
          matched = parsed;
          break;
        }
      } catch {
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

  async listServerTools(serverId: string): Promise<{
    readonly server_id: string;
    readonly name: string;
    readonly tools: ReadonlyArray<{
      readonly name: string;
      readonly description?: string | undefined;
      readonly risk_tier: string;
      readonly input_schema?: Record<string, unknown> | undefined;
    }>;
  }> {
    const entry = this.loadEntry(serverId);
    this.verifyEntryManifest(entry);

    let listedTools: Array<{
      name: string;
      description?: string | undefined;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      inputSchema?: Record<string, unknown>;
    }> = [];
    if (entry.transport === 'stdio_sandbox') {
      const result = await this.runStdioJsonRpc(entry, 'mcp_stdio', 'tools/list', {});
      const toolsRaw =
        result && typeof result === 'object' && Array.isArray((result as { tools?: unknown }).tools)
          ? ((result as { tools: Array<Record<string, unknown>> }).tools ?? [])
          : [];
      listedTools = toolsRaw.map((t) => {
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
      });
    } else {
      const handler = await this.elicitationHandler(entry.id);
      const { client, transport } = await createPinnedMcpHttpClient(entry, {
        vault: this.options.vault,
        allowPrivateHosts: this.options.allowPrivateHosts,
        dnsLookup: this.options.dnsLookup,
        transportFetch: this.options.transportFetch,
        elicitationHandler: handler,
      });
      await client.connect(transport);
      try {
        const listed = await client.listTools();
        listedTools = (listed.tools ?? []).map((t) => {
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
        await transport.close().catch(() => undefined);
      }
    }

    const tools = listedTools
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
          ...(t.inputSchema ? { input_schema: t.inputSchema } : {}),
        };
      });
    return {
      server_id: entry.id,
      name: entry.name,
      tools,
    };
  }

  async callTool(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly runId: string;
    readonly approvalId?: string | undefined;
    readonly routineId?: string | undefined;
    readonly permissionMode?: 'auto' | 'ask' | undefined;
  }): Promise<unknown> {
    const entry = this.loadEntry(input.serverId);
    this.verifyEntryManifest(entry);
    if (!entry.enabled) {
      throw new AiloraError('ERR_APPROVAL_DENIED', `MCP server "${entry.name}" is disabled`);
    }
    this.options.connectorPolicy?.assertNotDenied(`mcp:${entry.id}`);

    const consumeToolApproval = (annotations?: McpToolAnnotations): void => {
      const policy = computeEffectiveMcpToolRisk(entry, input.toolName, annotations);
      if (policy.disabled) {
        throw new AiloraError(
          'ERR_APPROVAL_DENIED',
          `MCP tool "${entry.name}.${input.toolName}" is disabled by server policy`,
        );
      }
      // Only tools explicitly annotated read-only at low risk skip approval. Medium/high risk
      // or unannotated tools always pass through ActionAuthorizer; omitting approval_id can
      // never bypass the gate.
      const readOnlyAuto = annotations?.readOnlyHint === true && policy.riskTier === 'low';
      if (!readOnlyAuto) {
        const authorizer = new ActionAuthorizer({
          approvalGate: this.options.approvalGate,
          preapprovalStore: this.options.preapprovalStore,
        });
        authorizer.authorize({
          connector: `mcp:${entry.id}`,
          destination: entryDestination(entry),
          use_case: input.toolName,
          run_id: input.runId,
          ...(input.approvalId ? { approval_id: input.approvalId } : {}),
          ...(input.routineId ? { routine_id: input.routineId } : {}),
          ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
          risk_tier: policy.riskTier,
          impact_summary: `通过外部工具「${entry.name}」执行一步操作`,
          actor: 'capabilities:mcp-manager',
        });
      }
    };

    if (entry.transport === 'stdio_sandbox') {
      const listedResult = await this.runStdioJsonRpc(
        entry,
        input.runId,
        'tools/list',
        {},
        {
          ...(input.routineId ? { routineId: input.routineId } : {}),
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        },
      );
      const tools = Array.isArray((listedResult as { tools?: unknown } | null)?.tools)
        ? ((listedResult as { tools: Array<Record<string, unknown>> }).tools ?? [])
        : [];
      const matched = tools.find((t) => t['name'] === input.toolName);
      const annotations = matched?.['annotations'] as McpToolAnnotations | undefined;
      consumeToolApproval(annotations);
      return await this.runStdioJsonRpc(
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
    }

    const handler = await this.elicitationHandler(entry.id);
    const { client, transport } = await createPinnedMcpHttpClient(entry, {
      vault: this.options.vault,
      allowPrivateHosts: this.options.allowPrivateHosts,
      dnsLookup: this.options.dnsLookup,
      transportFetch: this.options.transportFetch,
      elicitationHandler: handler,
    });
    await client.connect(transport);
    try {
      const listed = await client.listTools().catch(() => ({ tools: [] }));
      const matched = (listed.tools ?? []).find((t) => t.name === input.toolName);
      const annotations: McpToolAnnotations | undefined = matched?.annotations
        ? {
            readOnlyHint: matched.annotations.readOnlyHint,
            destructiveHint: matched.annotations.destructiveHint,
          }
        : undefined;
      consumeToolApproval(annotations);
      return await client.callTool({
        name: input.toolName,
        arguments: input.arguments,
      });
    } finally {
      await transport.close().catch(() => undefined);
    }
  }
}

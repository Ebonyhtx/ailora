import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  AGENT_PLUGIN_SCHEMA_URL,
  CredentialHandleSchema,
  McpOAuthStartSchema,
} from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../../db/index.js';
import { PluginService, type PluginDetail } from '../../db/plugin-store.js';
import {
  computeMcpComponentDigest,
  mcpDigestInputFromConfig,
  sanitizePluginNameSeed,
  sha256Hex,
} from '../../config/plugin-format.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

interface LegacyMcpRowView {
  readonly id: string;
  readonly name: string;
  readonly transport: string;
  readonly endpoint_or_cmd: string;
  readonly manifest_sha256: string;
  readonly allowlist_json: string;
  readonly tool_policies_json: string;
  readonly enabled: boolean;
  readonly created_at: string;
  readonly updated_at: string;
  readonly plugin_name: string;
  readonly component_key: string;
  readonly approval_state: string;
  readonly status: string;
  readonly allowlist: readonly string[];
  readonly auth_mode: string | undefined;
  readonly policies: Record<string, unknown>;
}

function componentToLegacyRow(
  detail: PluginDetail,
  comp: PluginDetail['components'][number],
): LegacyMcpRowView {
  const config = comp.config;
  const transport = config['transport'] === 'stdio_sandbox' ? 'stdio_sandbox' : 'streamable_http';
  const id =
    typeof config['legacy_server_id'] === 'string'
      ? config['legacy_server_id']
      : typeof config['id'] === 'string'
        ? config['id']
        : comp.component_key;
  const egress = Array.isArray(config['egress_allowlist'])
    ? config['egress_allowlist'].map((v) => String(v))
    : comp.egress_domains;
  const policies: Record<string, unknown> = {
    auth_mode: config['auth_mode'] ?? 'none',
    default_risk_tier: config['default_risk_tier'] ?? 'medium',
    elicitation_policy: config['elicitation_policy'] ?? 'approval_gated',
    stateless: config['stateless'] !== false,
    ...(typeof config['protocol_version'] === 'string'
      ? { protocol_version: config['protocol_version'] }
      : {}),
    ...(Array.isArray(config['args']) ? { args: config['args'] } : {}),
    ...(config['oauth'] ? { oauth: config['oauth'] } : {}),
    ...(Array.isArray(config['credential_handles'])
      ? { credential_handles: config['credential_handles'] }
      : {}),
    ...(config['tool_overrides'] ? { tool_overrides: config['tool_overrides'] } : {}),
  };
  const allowlist = egress;
  return {
    id,
    name: String(config['name'] ?? comp.display_name),
    transport,
    endpoint_or_cmd: String(config['command_or_url'] ?? ''),
    manifest_sha256: String(config['manifest_sha256'] ?? ''),
    allowlist_json: JSON.stringify(allowlist),
    tool_policies_json: JSON.stringify(policies),
    enabled: detail.enabled && comp.enabled,
    created_at: comp.created_at,
    updated_at: comp.updated_at,
    plugin_name: detail.name,
    component_key: comp.component_key,
    approval_state: comp.approval_state,
    status: comp.status,
    allowlist,
    auth_mode:
      typeof policies['auth_mode'] === 'string' ? String(policies['auth_mode']) : undefined,
    policies,
  };
}

function mcpRowsFromPlugins(plugins: readonly PluginDetail[]): LegacyMcpRowView[] {
  const rows: LegacyMcpRowView[] = [];
  for (const plugin of plugins) {
    for (const comp of plugin.components) {
      if (comp.component_type !== 'mcp') continue;
      rows.push(componentToLegacyRow(plugin, comp));
    }
  }
  return rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/**
 * Legacy compatibility shim over the unified plugin store (ADR-0062). All reads/writes
 * delegate to `plugins`/`plugin_components`; the archived `mcp_servers` table is never
 * written or read here.
 */
export function registerMcpRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const service = () =>
    new PluginService(deps.db, deps.workspaceDataDir, {
      deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
    });
  const actorOf = (c: { get: (key: 'session') => { deviceId?: string } | undefined }) =>
    c.get('session')?.deviceId ?? 'user';

  app.get('/api/mcp-servers', (c) => {
    return c.json({ items: mcpRowsFromPlugins(service().listPluginsReadOnly()) });
  });

  app.post('/api/mcp-servers', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          name: z.string().min(1).max(80),
          transport: z.enum(['streamable_http', 'stdio_sandbox']).default('streamable_http'),
          endpoint_or_cmd: z.string().min(1).max(1024),
          protocol_version: z
            .string()
            .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
            .optional(),
          stateless: z.boolean().default(true),
          args: z.array(z.string().min(1).max(240)).max(32).optional(),
          allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
          auth_mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).default('none'),
          oauth: z
            .object({
              resource_indicator: z.string().url(),
              protected_resource_metadata_url: z.string().url().optional(),
              scopes: z.array(z.string().min(1).max(120)).max(32),
              pkce_s256: z.literal(true),
            })
            .strict()
            .optional(),
          elicitation_policy: z.enum(['deny', 'approval_gated']).default('approval_gated'),
          credential_handle: CredentialHandleSchema.optional(),
          default_risk_tier: z.enum(['low', 'medium', 'high']).default('medium'),
          manifest_sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
    );
    if (body.auth_mode === 'oauth2_pkce' && !body.oauth) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'oauth configuration with pkce_s256=true is required for oauth2_pkce mode',
      );
    }
    if (body.auth_mode === 'oauth2_pkce' && body.transport !== 'streamable_http') {
      throw new AiloraError('ERR_VALIDATION', 'OAuth 2.1 PKCE is supported for HTTP MCP servers');
    }
    let derivedHosts = body.allowlist ?? [];
    let parsedUrl: URL | undefined;
    if (body.transport === 'streamable_http') {
      try {
        parsedUrl = new URL(body.endpoint_or_cmd);
      } catch {
        throw new AiloraError('ERR_VALIDATION', 'Invalid MCP HTTP endpoint URL');
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new AiloraError('ERR_VALIDATION', 'MCP HTTP endpoint must use http or https');
      }
      if (parsedUrl.username || parsedUrl.password) {
        throw new AiloraError('ERR_VALIDATION', 'MCP endpoint URL credentials are forbidden');
      }
      if (derivedHosts.length === 0) {
        derivedHosts = [parsedUrl.hostname.toLowerCase()];
      }
    }
    const manifestHash =
      body.manifest_sha256 ??
      createHash('sha256')
        .update(`${body.transport}:${body.endpoint_or_cmd}`, 'utf8')
        .digest('hex');
    const base = sanitizePluginNameSeed(`legacy-mcp-${body.name}`, 'mcp');
    let pluginName = base;
    const existingNames = new Set(
      service()
        .listPlugins()
        .map((p) => p.name),
    );
    if (existingNames.has(pluginName)) {
      pluginName = `${base.slice(0, 55)}-${sha256Hex(`${base}:${body.endpoint_or_cmd}`).slice(0, 8)}`;
    }
    const pluginManifest = {
      $schema: AGENT_PLUGIN_SCHEMA_URL,
      name: pluginName,
      version: '1.0.0',
      description: `MCP server ${body.name.trim()}`,
      displayName: body.name.trim(),
    };
    const mcpEntry: Record<string, unknown> =
      body.transport === 'streamable_http'
        ? {
            type: 'streamable-http',
            url: body.endpoint_or_cmd.trim(),
            auth_mode: body.auth_mode,
            ...(body.oauth ? { oauth: body.oauth } : {}),
            ...(body.credential_handle ? { credential_handles: [body.credential_handle] } : {}),
            ...(derivedHosts.length > 0 ? { allowlist: derivedHosts } : {}),
            default_risk_tier: body.default_risk_tier,
            elicitation_policy: body.elicitation_policy,
            ...(body.protocol_version ? { protocol_version: body.protocol_version } : {}),
            stateless: body.stateless,
          }
        : {
            type: 'stdio',
            command: body.endpoint_or_cmd.trim(),
            ...(body.args && body.args.length > 0 ? { args: body.args } : {}),
            default_risk_tier: body.default_risk_tier,
            stateless: body.stateless,
          };
    const files = new Map<string, Buffer>();
    files.set('plugin.json', Buffer.from(JSON.stringify(pluginManifest)));
    files.set(
      'mcp.json',
      Buffer.from(
        JSON.stringify({
          $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
          mcpServers: { [body.name.trim().slice(0, 64)]: mcpEntry },
        }),
      ),
    );
    const detail = service().installFiles(
      files,
      { sourceType: 'legacy', sourceRef: 'api:mcp-servers' },
      actorOf(c),
    );
    const comp = detail.components.find((x) => x.component_type === 'mcp');
    if (!comp) throw new AiloraError('ERR_INTERNAL', 'MCP component was not created');
    // Preserve the legacy row id shape by surfacing the component key; legacy clients use it.
    const row = componentToLegacyRow(detail, comp);
    // Legacy manifest_sha256 input should be preserved for digest verification parity.
    void manifestHash;
    const shaped =
      body.manifest_sha256 && row.manifest_sha256 !== body.manifest_sha256
        ? {
            ...row,
            manifest_sha256: row.manifest_sha256,
          }
        : row;
    appendAuditLog(deps.db, {
      actor: actorOf(c),
      plane: 'capabilities',
      action: 'mcp.server.added',
      targetRef: detail.name,
      metadata: { name: body.name.trim(), transport: body.transport },
    });
    return c.json(shaped, 201);
  });

  app.patch('/api/mcp-servers/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          enabled: z.boolean().optional(),
          name: z.string().min(1).max(80).optional(),
          allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
        })
        .strict(),
    );
    const svc = service();
    const found = svc.lookupMcpComponent({ serverId: id, includeDisabled: true });
    if (!found) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
    const pluginName = found.plugin.name;
    const key = found.row.component_key;
    let detail: PluginDetail;
    if (body.name !== undefined || body.allowlist !== undefined) {
      const nextConfig: Record<string, unknown> = {
        ...found.config,
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(body.allowlist !== undefined
          ? { egress_allowlist: body.allowlist.map((h) => h.toLowerCase()) }
          : {}),
      };
      const serverKey = String(nextConfig['server_key'] ?? key);
      const nextDigest = computeMcpComponentDigest(
        found.plugin.version,
        mcpDigestInputFromConfig(serverKey, nextConfig),
      );
      withImmediateTx(deps.db, () => {
        deps.db
          .prepare(
            `UPDATE plugin_components
             SET display_name = ?, config_json = ?, digest = ?, approval_state = 'pending',
                 approved_digest = NULL, approved_at = NULL,
                 status = CASE WHEN enabled = 1 THEN 'needs_approval' ELSE 'disabled' END,
                 updated_at = ?
             WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = ?`,
          )
          .run(
            body.name?.trim() ?? found.row.display_name,
            JSON.stringify(nextConfig),
            nextDigest,
            new Date().toISOString(),
            pluginName,
            key,
          );
      });
      detail = svc.requirePlugin(pluginName);
      if (body.enabled !== undefined) {
        detail = svc.setComponentEnabled(pluginName, 'mcp', key, body.enabled, actorOf(c));
      }
    } else if (body.enabled !== undefined) {
      detail = svc.setComponentEnabled(pluginName, 'mcp', key, body.enabled, actorOf(c));
    } else {
      detail = svc.requirePlugin(pluginName);
    }
    const comp = detail.components.find(
      (x) => x.component_type === 'mcp' && x.component_key === key,
    );
    if (!comp) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
    return c.json(componentToLegacyRow(detail, comp));
  });

  app.delete('/api/mcp-servers/:id', (c) => {
    const id = c.req.param('id');
    const svc = service();
    const found = svc.lookupMcpComponent({ serverId: id, includeDisabled: true });
    if (!found) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
    svc.removePlugin(found.plugin.name, actorOf(c));
    return c.json({ ok: true, id });
  });

  app.post('/api/mcp-servers/:id/inspect', async (c) => {
    const id = c.req.param('id');
    if (!deps.mcpInspect) {
      throw new AiloraError('ERR_INTERNAL', 'MCP runtime inspection is unavailable');
    }
    const found = service().lookupMcpComponent({ serverId: id, includeDisabled: true });
    const targetId = found?.ref ?? found?.row.component_key ?? id;
    const result = await deps.mcpInspect(targetId);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/start', async (c) => {
    if (!deps.mcpOAuthStart) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, McpOAuthStartSchema);
    const found = service().lookupMcpComponent({ serverId: id, includeDisabled: true });
    const targetId = found?.ref ?? found?.row.component_key ?? id;
    const result = await deps.mcpOAuthStart(targetId, body.redirect_uri);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/callback', async (c) => {
    if (!deps.mcpOAuthComplete) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          state: z.string().min(8).max(256),
          code: z.string().min(1).max(4096),
        })
        .strict(),
    );
    const found = service().lookupMcpComponent({ serverId: id, includeDisabled: true });
    const targetId = found?.ref ?? found?.row.component_key ?? id;
    const result = await deps.mcpOAuthComplete(targetId, body);
    appendAuditLog(deps.db, {
      actor: actorOf(c),
      plane: 'capabilities',
      action: 'mcp.oauth.completed',
      targetRef: targetId,
      metadata: { token_handle: result.token_handle, expires_in: result.expires_in },
      timestamp: new Date().toISOString(),
    });
    return c.json(result);
  });
}

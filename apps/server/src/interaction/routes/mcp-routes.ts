import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  CredentialHandleSchema,
  McpOAuthStartSchema,
  safeJsonParse,
} from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../../db/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

export function registerMcpRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  type RawMcpRow = {
    id: string;
    name: string;
    transport: string;
    endpoint_or_cmd: string;
    manifest_sha256: string;
    allowlist_json: string;
    tool_policies_json: string;
    enabled: number;
    created_at: string;
    updated_at: string;
  };
  const formatMcpRow = (r: RawMcpRow) => {
    const policies = safeJsonParse<Record<string, unknown>>(r.tool_policies_json);
    return {
      ...r,
      enabled: r.enabled === 1,
      allowlist: safeJsonParse<string[]>(r.allowlist_json),
      auth_mode: typeof policies['auth_mode'] === 'string' ? policies['auth_mode'] : undefined,
      policies,
    };
  };

  app.get('/api/mcp-servers', (c) => {
    const rows = deps.db
      .prepare('SELECT * FROM mcp_servers ORDER BY created_at DESC')
      .all() as RawMcpRow[];
    return c.json({
      items: rows.map(formatMcpRow),
    });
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
    if (body.transport === 'streamable_http') {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(body.endpoint_or_cmd);
      } catch {
        throw new AiloraError('ERR_VALIDATION', 'Invalid MCP HTTP endpoint URL');
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new AiloraError('ERR_VALIDATION', 'MCP HTTP endpoint must use http or https');
      }
      if (derivedHosts.length === 0) {
        derivedHosts = [parsedUrl.hostname.toLowerCase()];
      }
    }

    const id = `mcp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const manifestHash =
      body.manifest_sha256 ??
      createHash('sha256')
        .update(`${body.transport}:${body.endpoint_or_cmd}`, 'utf8')
        .digest('hex');
    const policiesJson = JSON.stringify({
      auth_mode: body.auth_mode,
      default_risk_tier: body.default_risk_tier,
      elicitation_policy: body.elicitation_policy,
      stateless: body.stateless,
      ...(body.protocol_version ? { protocol_version: body.protocol_version } : {}),
      ...(body.args && body.args.length > 0 ? { args: body.args } : {}),
      ...(body.oauth ? { oauth: body.oauth } : {}),
      ...(body.credential_handle ? { credential_handles: [body.credential_handle] } : {}),
    });

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO mcp_servers (
           id, name, transport, endpoint_or_cmd, manifest_sha256,
           allowlist_json, tool_policies_json, enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          body.name.trim(),
          body.transport,
          body.endpoint_or_cmd.trim(),
          manifestHash,
          JSON.stringify(derivedHosts),
          policiesJson,
          nowIso,
          nowIso,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'capabilities',
        action: 'mcp.server.added',
        targetRef: id,
        metadata: { name: body.name.trim(), transport: body.transport },
        timestamp: nowIso,
      });
    });

    const created = deps.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as RawMcpRow;
    return c.json(formatMcpRow(created), 201);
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
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db
        .prepare('SELECT id, name, enabled, allowlist_json FROM mcp_servers WHERE id = ?')
        .get(id) as
        { id: string; name: string; enabled: number; allowlist_json: string } | undefined;
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
      deps.db
        .prepare(
          'UPDATE mcp_servers SET enabled = ?, name = ?, allowlist_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
          body.name?.trim() ?? existing.name,
          body.allowlist ? JSON.stringify(body.allowlist) : existing.allowlist_json,
          nowIso,
          id,
        );
    });
    const updated = deps.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as RawMcpRow;
    return c.json(formatMcpRow(updated));
  });

  app.delete('/api/mcp-servers/:id', (c) => {
    const id = c.req.param('id');
    const res = deps.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    if (res.changes === 0) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
    return c.json({ ok: true, id });
  });

  app.post('/api/mcp-servers/:id/inspect', async (c) => {
    const id = c.req.param('id');
    if (!deps.mcpInspect) {
      throw new AiloraError('ERR_INTERNAL', 'MCP runtime inspection is unavailable');
    }
    const result = await deps.mcpInspect(id);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/start', async (c) => {
    if (!deps.mcpOAuthStart) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const body = await parseJsonRequest(c, McpOAuthStartSchema);
    const result = await deps.mcpOAuthStart(c.req.param('id'), body.redirect_uri);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/callback', async (c) => {
    if (!deps.mcpOAuthComplete) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const body = await parseJsonRequest(
      c,
      z
        .object({
          state: z.string().min(8).max(256),
          code: z.string().min(1).max(4096),
        })
        .strict(),
    );
    const result = await deps.mcpOAuthComplete(c.req.param('id'), body);
    appendAuditLog(deps.db, {
      actor: c.get('session')?.deviceId ?? 'user',
      plane: 'capabilities',
      action: 'mcp.oauth.completed',
      targetRef: c.req.param('id'),
      metadata: { token_handle: result.token_handle, expires_in: result.expires_in },
      timestamp: new Date().toISOString(),
    });
    return c.json(result);
  });
}

import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  DirectMcpServerCreateSchema,
  DirectMcpServerPatchSchema,
  McpOAuthStartSchema,
} from '@ailora/protocol';
import { AutonomyGrantStore } from '../../approval/index.js';
import {
  appendAuditLog,
  McpServerStore,
  PluginService,
  withImmediateTx,
  type McpServerRowView,
} from '../../db/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

function attachRuntimeStatus(
  server: McpServerRowView,
  deps: InteractionRouteDeps,
): McpServerRowView & {
  readonly runtime_status: {
    readonly state: 'connected' | 'idle' | 'disconnected' | 'error';
    readonly last_error?: string | undefined;
    readonly tool_count?: number | undefined;
    readonly last_used_at?: string | undefined;
    readonly connected_at?: string | undefined;
  };
} {
  if (!server.enabled) {
    return { ...server, runtime_status: { state: 'disconnected' } };
  }
  const live = deps.mcpRuntimeStatus?.(server.id);
  return {
    ...server,
    runtime_status: live ?? { state: 'disconnected' },
  };
}

/**
 * Direct MCP server management & live diagnostics routes (ADR-0093).
 * Persists via `McpServerStore` over `plugins`/`plugin_components` (`source_type = 'direct_mcp'`)
 * and delegates runtime transport calls strictly through injected `InteractionRouteDeps` callbacks.
 */
export function registerMcpRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const store = () => new McpServerStore(deps.db, deps.workspaceDataDir);
  const actorOf = (c: { get: (key: 'session') => { deviceId?: string } | undefined }) =>
    c.get('session')?.deviceId ?? 'user';

  app.get('/api/mcp-servers', (c) => {
    const items = store()
      .listServers()
      .map((server) => attachRuntimeStatus(server, deps));
    return c.json({ items });
  });

  app.post('/api/mcp-servers', async (c) => {
    const body = await parseJsonRequest(c, DirectMcpServerCreateSchema);
    const created = store().createDirectServer(body, actorOf(c));
    deps.wsHub.flushPendingEvents();
    return c.json(attachRuntimeStatus(created, deps), 201);
  });

  app.patch('/api/mcp-servers/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, DirectMcpServerPatchSchema);
    const actor = actorOf(c);
    const result = withImmediateTx(deps.db, () => {
      const updated = store().updateServer(id, body, actor);
      if (updated.grantsRevokeNeeded) {
        new AutonomyGrantStore(deps.db).revokeForMcpServer(
          updated.previousServerId,
          actor,
          Date.now(),
          'mcp_server_reconfigured',
        );
        if (updated.server.id !== updated.previousServerId) {
          new AutonomyGrantStore(deps.db).revokeForMcpServer(
            updated.server.id,
            actor,
            Date.now(),
            'mcp_server_reconfigured',
          );
        }
      }
      return updated;
    });
    if (result.connectionResetNeeded) {
      await deps.mcpClose?.(result.previousServerId).catch(() => undefined);
      if (result.server.id !== result.previousServerId) {
        await deps.mcpClose?.(result.server.id).catch(() => undefined);
      }
    }
    deps.wsHub.flushPendingEvents();
    return c.json(attachRuntimeStatus(result.server, deps));
  });

  app.delete('/api/mcp-servers/:id', async (c) => {
    const id = c.req.param('id');
    const actor = actorOf(c);
    const mcpStore = store();
    const found = mcpStore.findServerRow(id);
    if (!found) {
      throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
    }
    const deletedServerId = found.view.id;
    const siblingServers = mcpStore
      .listServers()
      .filter((srv) => srv.plugin_name === found.row.plugin_name);
    const serverIdsToClose = [...new Set([deletedServerId, ...siblingServers.map((s) => s.id)])];
    for (const srvId of serverIdsToClose) {
      await deps.mcpClose?.(srvId).catch(() => undefined);
    }
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const grantStore = new AutonomyGrantStore(deps.db);
      for (const srvId of serverIdsToClose) {
        grantStore.revokeForMcpServer(srvId, actor, Date.now(), 'mcp_server_deleted');
      }
      // Route all MCP deletions (including direct_mcp/legacy-mcp) through PluginService.removePlugin
      // so OAuth sessions, vault OAuth tokens, elicitation contexts, and pending approval cards are
      // uniformly cleaned up inside the same transaction.
      new PluginService(deps.db, deps.workspaceDataDir, {
        deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
      }).removePlugin(found.row.plugin_name, actor, nowIso);
      appendAuditLog(deps.db, {
        actor,
        plane: 'capabilities',
        action: 'mcp.server.deleted',
        targetRef: deletedServerId,
        metadata: {
          server_id: deletedServerId,
          plugin_name: found.row.plugin_name,
          source_type: found.row.plugin_source_type,
        },
        timestamp: nowIso,
      });
    });
    for (const srvId of serverIdsToClose) {
      await deps.mcpClose?.(srvId).catch(() => undefined);
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, id: deletedServerId });
  });

  const runLiveTest = async (id: string) => {
    const found = store().findServerRow(id);
    const targetId = found ? `${found.row.plugin_name}:${found.row.component_key}` : id;
    if (deps.mcpTest) {
      return deps.mcpTest(targetId);
    }
    if (!deps.mcpInspect) {
      throw new AiloraError('ERR_INTERNAL', 'MCP runtime test is unavailable');
    }
    const started = Date.now();
    const inspected = await deps.mcpInspect(targetId);
    return {
      ok: true as const,
      server_id: inspected.server_id,
      name: inspected.name,
      transport: inspected.transport ?? found?.view.transport ?? 'streamable_http',
      latency_ms: Math.max(0, Date.now() - started),
      runtime_status: deps.mcpRuntimeStatus?.(inspected.server_id) ?? {
        state: 'connected' as const,
        tool_count: inspected.tools.length,
        last_used_at: new Date().toISOString(),
      },
      tools: inspected.tools,
    };
  };

  app.post('/api/mcp-servers/:id/test', async (c) => {
    const result = await runLiveTest(c.req.param('id'));
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/inspect', async (c) => {
    const result = await runLiveTest(c.req.param('id'));
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/reconnect', async (c) => {
    const id = c.req.param('id');
    const found = store().findServerRow(id);
    const targetId = found ? `${found.row.plugin_name}:${found.row.component_key}` : id;
    if (deps.mcpReconnect) {
      const result = await deps.mcpReconnect(targetId);
      return c.json(result);
    }
    if (found) {
      await deps.mcpClose?.(found.view.id).catch(() => undefined);
    }
    const result = await runLiveTest(id);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/start', async (c) => {
    if (!deps.mcpOAuthStart) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, McpOAuthStartSchema);
    const found = store().findServerRow(id);
    const targetId = found ? `${found.row.plugin_name}:${found.row.component_key}` : id;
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
    const found = store().findServerRow(id);
    const targetId = found ? `${found.row.plugin_name}:${found.row.component_key}` : id;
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

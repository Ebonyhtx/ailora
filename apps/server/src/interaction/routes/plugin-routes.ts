import { isAbsolute, resolve, sep } from 'node:path';
import { Hono } from 'hono';
import {
  AiloraError,
  PluginCardDecideSchema,
  PluginComponentActionSchema,
  PluginComponentPatchSchema,
  PluginConfirmRequestSchema,
  PluginImportRequestSchema,
} from '@ailora/protocol';
import { AutonomyGrantStore } from '../../approval/index.js';
import { appendAuditLog, McpServerStore, withImmediateTx } from '../../db/index.js';
import { PluginService } from '../../db/plugin-store.js';
import {
  decidePluginSetupCard,
  revokeAndCollectUpgradedPluginMcps,
} from '../approval-lifecycle.js';
import { resolveSafeDataPath } from '../library-fs.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const MAX_UPLOAD_BASE64_CHARS = Math.ceil((50 * 1024 * 1024) / 3) * 4 + 64;

export function registerPluginRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const service = () =>
    new PluginService(deps.db, deps.workspaceDataDir, {
      deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
    });
  const actorOf = (c: { get: (key: 'session') => { deviceId?: string } | undefined }) =>
    c.get('session')?.deviceId ?? 'user';

  app.get('/api/plugins', (c) => {
    return c.json({ items: service().listPluginsReadOnly() });
  });

  app.get('/api/plugins/:name', (c) => {
    const detail = service().getPlugin(c.req.param('name'));
    if (!detail || detail.built_in)
      throw new AiloraError('ERR_NOT_FOUND', `Plugin "${c.req.param('name')}" not found`);
    return c.json(detail);
  });

  app.post('/api/plugins/import', async (c) => {
    const body = await parseJsonRequest(c, PluginImportRequestSchema);
    const actor = actorOf(c);
    if (body.source === 'url') {
      if (!body.url || !body.sha256) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'URL install requires both url and pinned sha256 (bare URLs are rejected)',
        );
      }
      if (!deps.pluginFetchArchive) {
        throw new AiloraError('ERR_INTERNAL', 'Plugin URL download runtime is unavailable');
      }
      const bytes = await deps.pluginFetchArchive({ url: body.url, sha256: body.sha256 });
      const preview = service().stageArchive(bytes, {
        sourceType: 'url',
        sourceRef: body.url,
        archiveSha256: body.sha256,
      });
      appendAuditLog(deps.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.import_staged',
        targetRef: preview.plugin_name,
        metadata: {
          source_type: 'url',
          source_ref: body.url,
          sha256: body.sha256,
          ticket_id: preview.ticket_id,
        },
      });
      return c.json(preview, 201);
    }
    if (body.source === 'upload') {
      if (!body.archive_base64) {
        throw new AiloraError('ERR_VALIDATION', 'Upload requires archive_base64');
      }
      if (body.archive_base64.length > MAX_UPLOAD_BASE64_CHARS) {
        throw new AiloraError('ERR_VALIDATION', 'Uploaded plugin archive exceeds size limit');
      }
      const clean = body.archive_base64.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
        throw new AiloraError('ERR_VALIDATION', 'archive_base64 is not valid base64');
      }
      const bytes = Buffer.from(clean, 'base64');
      const preview = service().stageArchive(bytes, {
        sourceType: 'upload',
        sourceRef: body.filename ?? null,
      });
      appendAuditLog(deps.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.import_staged',
        targetRef: preview.plugin_name,
        metadata: {
          source_type: 'upload',
          filename: body.filename ?? null,
          sha256: preview.archive_sha256,
          ticket_id: preview.ticket_id,
        },
      });
      return c.json(preview, 201);
    }
    if (body.source === 'git') {
      if (!body.git_url) {
        throw new AiloraError('ERR_VALIDATION', 'Git import requires git_url');
      }
      if (!deps.skillFetchSource) {
        throw new AiloraError('ERR_INTERNAL', 'Git skill fetch runtime is unavailable');
      }
      const fetched = await deps.skillFetchSource({
        kind: 'git',
        git_url: body.git_url,
        ...(body.git_ref ? { ref: body.git_ref } : {}),
        ...(body.git_subpath ? { subpath: body.git_subpath } : {}),
        ...(body.commit_sha ? { commit_sha: body.commit_sha } : {}),
      });
      const preview = service().stageFiles(fetched.files, {
        sourceType: 'git',
        sourceRef: fetched.sourceRef,
        packageFormatHint: body.package_format ?? 'agentskills_dir_v1',
      });
      appendAuditLog(deps.db, {
        actor,
        plane: 'capabilities',
        action: 'plugin.import_staged',
        targetRef: preview.plugin_name,
        metadata: {
          source_type: 'git',
          source_ref: fetched.sourceRef,
          ticket_id: preview.ticket_id,
        },
      });
      return c.json(preview, 201);
    }
    if (!body.directory_path) {
      throw new AiloraError('ERR_VALIDATION', 'Directory import requires directory_path');
    }
    if (body.directory_path.includes('\0')) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid directory path');
    }
    const rawDirPath = body.directory_path.trim();
    let relDirPath = rawDirPath;
    if (isAbsolute(rawDirPath)) {
      const rootResolved = resolve(deps.workspaceDataDir);
      const candidateResolved = resolve(rawDirPath);
      const rootCmp = process.platform === 'win32' ? rootResolved.toLowerCase() : rootResolved;
      const candCmp =
        process.platform === 'win32' ? candidateResolved.toLowerCase() : candidateResolved;
      if (candCmp !== rootCmp && !candCmp.startsWith(`${rootCmp}${sep}`)) {
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          'Plugin directory import must stay inside the workspace data directory',
        );
      }
      relDirPath = candCmp === rootCmp ? '' : candidateResolved.slice(rootResolved.length + 1);
    }
    const safeDir = resolveSafeDataPath(deps.workspaceDataDir, relDirPath);
    const preview = service().stageDirectory(safeDir.absPath, 'directory', {
      packageFormatHint: body.package_format,
    });
    appendAuditLog(deps.db, {
      actor,
      plane: 'capabilities',
      action: 'plugin.import_staged',
      targetRef: preview.plugin_name,
      metadata: {
        source_type: 'directory',
        source_ref: body.directory_path,
        ticket_id: preview.ticket_id,
      },
    });
    return c.json(preview, 201);
  });

  app.post('/api/plugins/confirm', async (c) => {
    const body = await parseJsonRequest(c, PluginConfirmRequestSchema);
    const actor = actorOf(c);
    const { result, revokedServerIds } = withImmediateTx(deps.db, () => {
      const beforeMcps = new McpServerStore(deps.db).listServers();
      const confirmed = service().confirmStagedImport(body.ticket_id, body.decision, actor);
      const revoked =
        'cancelled' in confirmed
          ? []
          : revokeAndCollectUpgradedPluginMcps(deps.db, beforeMcps, confirmed.name, actor);
      return { result: confirmed, revokedServerIds: revoked };
    });
    for (const srvId of revokedServerIds) {
      await deps.mcpClose?.(srvId).catch(() => undefined);
    }
    deps.wsHub.flushPendingEvents();
    if ('cancelled' in result) {
      return c.json({ ok: true, cancelled: true, ticket_id: body.ticket_id });
    }
    return c.json({ ok: true, cancelled: false, plugin: result });
  });

  app.post('/api/plugins/audit', (c) => {
    const result = service().audit(actorOf(c));
    return c.json(result);
  });

  app.post('/api/plugins/:name/enable', (c) => {
    const plugin = service().setPluginEnabled(c.req.param('name'), true, actorOf(c));
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, plugin });
  });

  app.post('/api/plugins/:name/disable', async (c) => {
    const name = c.req.param('name');
    const mcpServers = new McpServerStore(deps.db)
      .listServers()
      .filter((srv) => srv.plugin_name === name);
    const plugin = service().setPluginEnabled(name, false, actorOf(c));
    for (const srv of mcpServers) {
      await deps.mcpClose?.(srv.id).catch(() => undefined);
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, plugin });
  });

  app.delete('/api/plugins/:name', async (c) => {
    const name = c.req.param('name');
    const actor = actorOf(c);
    const mcpServers = new McpServerStore(deps.db)
      .listServers()
      .filter((srv) => srv.plugin_name === name);
    for (const srv of mcpServers) {
      await deps.mcpClose?.(srv.id).catch(() => undefined);
    }
    withImmediateTx(deps.db, () => {
      const grantStore = new AutonomyGrantStore(deps.db);
      for (const srv of mcpServers) {
        grantStore.revokeForMcpServer(srv.id, actor, Date.now(), 'plugin_removed');
      }
      service().removePlugin(name, actor);
    });
    for (const srv of mcpServers) {
      await deps.mcpClose?.(srv.id).catch(() => undefined);
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, name });
  });

  app.post('/api/plugins/:name/components/:type/:key/:action', async (c) => {
    const name = c.req.param('name');
    const type = c.req.param('type');
    const key = c.req.param('key');
    const action = PluginComponentActionSchema.parse(c.req.param('action'));
    if (
      type !== 'skill' &&
      type !== 'mcp' &&
      type !== 'agent' &&
      type !== 'hook' &&
      type !== 'unsupported'
    ) {
      throw new AiloraError('ERR_VALIDATION', `Invalid plugin component type "${type}"`);
    }
    const actor = actorOf(c);
    const svc = service();
    const mcpStore = new McpServerStore(deps.db);
    const mcpIdsBefore =
      action === 'rollback'
        ? mcpStore
            .listServers()
            .filter((srv) => srv.plugin_name === name)
            .map((srv) => srv.id)
        : type === 'mcp'
          ? [mcpStore.findServerRow(`${name}:${key}`)?.view.id].filter((v): v is string =>
              Boolean(v),
            )
          : [];
    const plugin = withImmediateTx(deps.db, () => {
      let nextPlugin;
      if (action === 'approve') {
        nextPlugin = svc.approveComponent(name, type, key, actor);
      } else if (action === 'revoke') {
        nextPlugin = svc.revokeComponent(name, type, key, actor);
      } else if (action === 'rollback') {
        nextPlugin = svc.rollbackComponent(name, type, key, actor);
      } else if (action === 'restore') {
        nextPlugin = svc.restoreComponent(name, type, key, actor);
      } else {
        nextPlugin = svc.setComponentEnabled(name, type, key, action === 'enable', actor);
      }
      if (mcpIdsBefore.length > 0 && (action === 'revoke' || action === 'rollback')) {
        const grantStore = new AutonomyGrantStore(deps.db);
        for (const srvId of mcpIdsBefore) {
          grantStore.revokeForMcpServer(srvId, actor, Date.now(), `plugin_component_${action}`);
        }
      }
      return nextPlugin;
    });
    if (
      mcpIdsBefore.length > 0 &&
      (action === 'disable' || action === 'revoke' || action === 'rollback')
    ) {
      for (const srvId of mcpIdsBefore) {
        await deps.mcpClose?.(srvId).catch(() => undefined);
      }
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, plugin });
  });

  app.patch('/api/plugins/:name/components/:key', async (c) => {
    const name = c.req.param('name');
    const key = c.req.param('key');
    const body = await parseJsonRequest(c, PluginComponentPatchSchema);
    const actor = actorOf(c);
    const mcpBefore = new McpServerStore(deps.db).findServerRow(`${name}:${key}`)?.view.id ?? null;
    const plugin = withImmediateTx(deps.db, () => {
      const updated = service().patchComponent(name, key, body, actor);
      const mcpAfterRow = new McpServerStore(deps.db).findServerRow(`${name}:${key}`);
      const mcpAfter = mcpAfterRow?.view.id ?? null;
      const approvalReset = mcpAfterRow?.view.approval_state === 'pending';
      if (mcpBefore && (mcpAfter !== mcpBefore || approvalReset)) {
        new AutonomyGrantStore(deps.db).revokeForMcpServer(
          mcpBefore,
          actor,
          Date.now(),
          'plugin_component_updated',
        );
      }
      return updated;
    });
    if (mcpBefore) {
      await deps.mcpClose?.(mcpBefore).catch(() => undefined);
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, plugin });
  });

  app.post('/api/plugins/setup/:cardId/decide', async (c) => {
    const body = await parseJsonRequest(c, PluginCardDecideSchema);
    const decided = await decidePluginSetupCard(
      {
        db: deps.db,
        workspaceDataDir: deps.workspaceDataDir,
        deleteSecret: (handle) => deps.gateway.deleteEphemeralSecret(handle),
        mcpClose: deps.mcpClose,
        mcpTest: deps.mcpTest,
        flushEvents: () => deps.wsHub.flushPendingEvents(),
      },
      {
        cardId: c.req.param('cardId'),
        decision: body.decision,
        actor: actorOf(c),
        ...(body.approve_sandbox_shell !== undefined
          ? { approveSandboxShell: body.approve_sandbox_shell }
          : {}),
        ...(body.approved_egress_domains !== undefined
          ? { approvedEgressDomains: body.approved_egress_domains }
          : {}),
      },
    );
    return c.json(decided);
  });
}

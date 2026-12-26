import { isAbsolute, resolve, sep } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  PluginCardDecideSchema,
  PluginComponentActionSchema,
  PluginComponentPatchSchema,
  PluginConfirmRequestSchema,
  PluginImportRequestSchema,
} from '@ailora/protocol';
import { AutonomyGrantStore } from '../../approval/index.js';
import { appendAuditLog, appendEventLog, McpServerStore, withImmediateTx } from '../../db/index.js';
import { PluginService } from '../../db/plugin-store.js';
import { resolveSafeDataPath } from '../library-fs.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const MAX_UPLOAD_BASE64_CHARS = Math.ceil((50 * 1024 * 1024) / 3) * 4 + 64;

const PluginSetupParamsSchema = z.object({
  operation: z.enum(['install', 'set_enabled', 'component_set_enabled', 'remove']),
  ticket_id: z.string().optional(),
  plugin_name: z.string().optional(),
  enabled: z.boolean().optional(),
  component_type: z.enum(['skill', 'mcp', 'unsupported']).optional(),
  component_key: z.string().optional(),
});

const PluginComponentApprovalParamsSchema = z.object({
  operation: z.literal('component_approval'),
  approval_action: z.enum(['approve', 'revoke']),
  plugin_name: z.string().min(1),
  component_type: z.enum(['skill', 'mcp', 'unsupported']),
  component_key: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  plugin_version: z.string().min(1).max(64).optional(),
});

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
    if (!detail)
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
    const preview = service().stageDirectory(safeDir.absPath, 'directory');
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

  const revokeAndCollectUpgradedPluginMcps = (
    beforeMcps: readonly ReturnType<McpServerStore['listServers']>[number][],
    pluginName: string,
    actor: string,
  ): string[] => {
    const afterById = new Map(
      new McpServerStore(deps.db)
        .listServers()
        .filter((srv) => srv.plugin_name === pluginName)
        .map((srv) => [srv.id, srv] as const),
    );
    const grantStore = new AutonomyGrantStore(deps.db);
    const toClose: string[] = [];
    for (const prev of beforeMcps) {
      if (prev.plugin_name !== pluginName) continue;
      const after = afterById.get(prev.id);
      const removed = !after;
      const changedSurface =
        !after ||
        after.manifest_sha256 !== prev.manifest_sha256 ||
        after.approval_state !== 'approved';
      if (removed || changedSurface || !after.enabled) {
        toClose.push(prev.id);
      }
      if (removed || changedSurface) {
        grantStore.revokeForMcpServer(prev.id, actor, Date.now(), 'plugin_upgraded');
      }
    }
    return toClose;
  };

  app.post('/api/plugins/confirm', async (c) => {
    const body = await parseJsonRequest(c, PluginConfirmRequestSchema);
    const actor = actorOf(c);
    const { result, revokedServerIds } = withImmediateTx(deps.db, () => {
      const beforeMcps = new McpServerStore(deps.db).listServers();
      const confirmed = service().confirmStagedImport(body.ticket_id, body.decision, actor);
      const revoked =
        'cancelled' in confirmed
          ? []
          : revokeAndCollectUpgradedPluginMcps(beforeMcps, confirmed.name, actor);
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
    if (type !== 'skill' && type !== 'mcp' && type !== 'unsupported') {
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
    const cardId = c.req.param('cardId');
    const actor = actorOf(c);
    const svc = service();
    // Expiring a pending card is a durable state transition; perform it before the decide
    // transaction so the thrown 409 conflict does not roll the expiry back.
    const preCard = deps.db
      .prepare(
        `SELECT id, status, expires_at, message_id FROM interaction_cards
         WHERE id = ? AND card_kind IN ('plugin_setup', 'plugin_component_approval')`,
      )
      .get(cardId) as
      { id: string; status: string; expires_at: string | null; message_id: string } | undefined;
    if (
      preCard &&
      preCard.status === 'pending' &&
      preCard.expires_at &&
      Date.parse(preCard.expires_at) <= Date.now()
    ) {
      const nowIso = new Date().toISOString();
      withImmediateTx(deps.db, () => {
        const update = deps.db
          .prepare(
            `UPDATE interaction_cards SET status = 'expired', resolved_at = ?, updated_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(nowIso, nowIso, preCard.id);
        if (Number(update.changes) === 1) {
          const msg = deps.db
            .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
            .get(preCard.message_id) as { content_json: string } | undefined;
          if (msg) {
            try {
              const parsed = JSON.parse(msg.content_json) as Record<string, unknown>;
              deps.db
                .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
                .run(JSON.stringify({ ...parsed, status: 'expired' }), preCard.message_id);
            } catch {
              // Preserve malformed legacy card payloads.
            }
          }
        }
      });
      throw new AiloraError('ERR_CONFLICT', 'This plugin card has expired');
    }
    let pluginName: string | null = null;
    let appliedDetail: unknown = null;
    const mcpServerIdsToClose = new Set<string>();
    withImmediateTx(deps.db, () => {
      const card = deps.db
        .prepare(
          `SELECT id, thread_id, message_id, card_kind, questions_json, status, expires_at
           FROM interaction_cards
           WHERE id = ? AND card_kind IN ('plugin_setup', 'plugin_component_approval')`,
        )
        .get(cardId) as
        | {
            id: string;
            thread_id: string;
            message_id: string;
            card_kind: string;
            questions_json: string;
            status: string;
            expires_at: string | null;
          }
        | undefined;
      if (!card) {
        throw new AiloraError('ERR_NOT_FOUND', `Plugin card "${cardId}" not found`);
      }
      if (card.status !== 'pending') {
        throw new AiloraError('ERR_CONFLICT', 'This plugin card was already decided');
      }
      if (card.expires_at && Date.parse(card.expires_at) <= Date.now()) {
        throw new AiloraError('ERR_CONFLICT', 'This plugin card has expired');
      }
      let rawParams: unknown;
      try {
        rawParams = JSON.parse(card.questions_json);
      } catch {
        throw new AiloraError('ERR_VALIDATION', 'Malformed plugin card payload');
      }
      const nowIso = new Date().toISOString();
      if (card.card_kind === 'plugin_setup') {
        const parsed = PluginSetupParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          throw new AiloraError('ERR_VALIDATION', 'Invalid plugin setup card payload');
        }
        const params = parsed.data;
        pluginName = params.plugin_name ?? null;
        if (body.decision === 'confirm') {
          if (params.operation === 'install') {
            if (!params.ticket_id) {
              throw new AiloraError('ERR_VALIDATION', 'Plugin install card is missing its ticket');
            }
            const beforeMcps = new McpServerStore(deps.db).listServers();
            const installed = svc.confirmStagedImport(params.ticket_id, 'confirm', actor);
            if ('cancelled' in installed) {
              throw new AiloraError(
                'ERR_INTERNAL',
                'Plugin install confirmation cancelled unexpectedly',
              );
            }
            for (const srvId of revokeAndCollectUpgradedPluginMcps(
              beforeMcps,
              installed.name,
              actor,
            )) {
              mcpServerIdsToClose.add(srvId);
            }
            pluginName = installed.name;
            appliedDetail = installed;
          } else if (params.operation === 'set_enabled') {
            if (!params.plugin_name || typeof params.enabled !== 'boolean') {
              throw new AiloraError('ERR_VALIDATION', 'Plugin enable card is missing parameters');
            }
            if (!params.enabled) {
              for (const srv of new McpServerStore(deps.db)
                .listServers()
                .filter((s) => s.plugin_name === params.plugin_name)) {
                mcpServerIdsToClose.add(srv.id);
              }
            }
            appliedDetail = svc.setPluginEnabled(params.plugin_name, params.enabled, actor);
          } else if (params.operation === 'component_set_enabled') {
            if (
              !params.plugin_name ||
              !params.component_type ||
              !params.component_key ||
              typeof params.enabled !== 'boolean'
            ) {
              throw new AiloraError(
                'ERR_VALIDATION',
                'Component enable card is missing parameters',
              );
            }
            if (!params.enabled && params.component_type === 'mcp') {
              const foundMcp = new McpServerStore(deps.db).findServerRow(
                `${params.plugin_name}:${params.component_key}`,
              );
              if (foundMcp) mcpServerIdsToClose.add(foundMcp.view.id);
            }
            appliedDetail = svc.setComponentEnabled(
              params.plugin_name,
              params.component_type,
              params.component_key,
              params.enabled,
              actor,
            );
          } else if (params.operation === 'remove') {
            if (!params.plugin_name) {
              throw new AiloraError(
                'ERR_VALIDATION',
                'Plugin remove card is missing its plugin name',
              );
            }
            const affectedMcps = new McpServerStore(deps.db)
              .listServers()
              .filter((s) => s.plugin_name === params.plugin_name);
            const grantStore = new AutonomyGrantStore(deps.db);
            for (const srv of affectedMcps) {
              mcpServerIdsToClose.add(srv.id);
              grantStore.revokeForMcpServer(srv.id, actor, Date.now(), 'plugin_removed');
            }
            svc.removePlugin(params.plugin_name, actor, undefined, card.id);
            appliedDetail = { removed: true, plugin_name: params.plugin_name };
          }
        } else if (params.operation === 'install' && params.ticket_id) {
          svc.confirmStagedImport(params.ticket_id, 'cancel', actor);
        }
      } else {
        const parsed = PluginComponentApprovalParamsSchema.safeParse(rawParams);
        if (!parsed.success) {
          throw new AiloraError('ERR_VALIDATION', 'Invalid plugin component approval card payload');
        }
        const params = parsed.data;
        pluginName = params.plugin_name;
        if (body.decision === 'confirm') {
          if (params.approval_action === 'approve') {
            const currentPlugin = svc.getPlugin(params.plugin_name);
            const currentComponent = currentPlugin?.components.find(
              (item) =>
                item.component_type === params.component_type &&
                item.component_key === params.component_key,
            );
            if (
              !currentComponent ||
              currentComponent.digest !== params.digest ||
              (params.plugin_version !== undefined &&
                currentPlugin?.version !== params.plugin_version)
            ) {
              throw new AiloraError(
                'ERR_CONFLICT',
                'Plugin component changed since this approval card was created; request a new approval.',
              );
            }
            appliedDetail = svc.approveComponent(
              params.plugin_name,
              params.component_type,
              params.component_key,
              actor,
              card.id,
            );
          } else {
            if (params.component_type === 'mcp') {
              const foundMcp = new McpServerStore(deps.db).findServerRow(
                `${params.plugin_name}:${params.component_key}`,
              );
              if (foundMcp) {
                mcpServerIdsToClose.add(foundMcp.view.id);
                new AutonomyGrantStore(deps.db).revokeForMcpServer(
                  foundMcp.view.id,
                  actor,
                  Date.now(),
                  'plugin_component_revoked',
                );
              }
            }
            appliedDetail = svc.revokeComponent(
              params.plugin_name,
              params.component_type,
              params.component_key,
              actor,
            );
          }
        }
      }
      const nextStatus = body.decision === 'confirm' ? 'answered' : 'dismissed';
      const cardUpdate = deps.db
        .prepare(
          `UPDATE interaction_cards
           SET status = ?, answers_json = ?, resolved_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(nextStatus, JSON.stringify({ decision: body.decision }), nowIso, nowIso, card.id);
      if (cardUpdate.changes !== 1) {
        throw new AiloraError('ERR_CONFLICT', 'This plugin card was already decided');
      }
      const msgRow = deps.db
        .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
        .get(card.message_id) as { content_json: string } | undefined;
      if (msgRow) {
        try {
          const parsed = JSON.parse(msgRow.content_json) as Record<string, unknown>;
          deps.db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
            JSON.stringify({
              ...parsed,
              status: nextStatus,
              decision: body.decision,
              decided_at: nowIso,
              ...(pluginName ? { plugin_name: pluginName } : {}),
            }),
            card.message_id,
          );
        } catch {
          // Leave malformed legacy card payloads untouched.
        }
      }
      appendEventLog(deps.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: card.id,
        payload: {
          card_id: card.id,
          message_id: card.message_id,
          thread_id: card.thread_id,
          status: nextStatus,
          decision: body.decision,
          ...(pluginName ? { plugin_name: pluginName } : {}),
        },
        createdAt: nowIso,
      });
    });
    for (const srvId of mcpServerIdsToClose) {
      await deps.mcpClose?.(srvId).catch(() => undefined);
    }
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      decision: body.decision,
      card_id: cardId,
      plugin_name: pluginName,
      ...(body.decision === 'confirm'
        ? { applied: true, result: appliedDetail }
        : { cancelled: true }),
    });
  });
}

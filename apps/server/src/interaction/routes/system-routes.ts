import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  MessageReceiptSchema,
  OpsHealthResponseSchema,
  VOICE_DASHSCOPE_CRED_HANDLE,
  VOICE_VOLCENGINE_CRED_HANDLE,
  safeJsonParse,
} from '@ailora/protocol';
import { ensureSharedWorkspaceLayout } from '../../config/shared-workspace.js';
import {
  appendAuditLog,
  appendEventLog,
  PluginService,
  withImmediateTx,
  workspaceDataRootsForReset,
} from '../../db/index.js';
import {
  getDiskHealth,
  getSqliteFileMetrics,
  NOT_CONFIGURED_LITESTREAM,
  restoreDefaultCompanionAvatar,
} from '../../steward/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

function deleteIfTableExists(db: DatabaseSync, tableName: string): number {
  const exists = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName) as { ok?: number } | undefined;
  if (!exists?.ok) return 0;
  return Number(db.prepare(`DELETE FROM ${tableName}`).run().changes);
}

/**
 * ADR-0123 Day-0 shared workspace reset helper (exported for Integrator & tests):
 * 1. Invokes cascade-stop hooks for every active thread (stopping active subagents) and cancels
 *    active sandbox & MCP stdio processes BEFORE touching files on disk.
 * 2. Clears `thread_inbox` and `agent_messages` (table-existence guarded for pre-0010 DBs).
 * 3. Removes `<dataDir>/workspace` and immediately recreates clean `SHARED_WORKSPACE_SUBDIRS`
 *    (`tools`, `projects`, `files`, `goals`, `agents`, `runs`, `.scratch/{tool-outputs,media}`,
 *    with NO duplicate `workspace/skills/`).
 */
export async function resetSharedWorkspaceForDayZero(input: {
  readonly db: DatabaseSync;
  readonly workspaceDataDir: string;
  readonly onCascadeStopThread?: InteractionRouteDeps['onCascadeStopThread'] | undefined;
  readonly inboxCoordinator?: InteractionRouteDeps['inboxCoordinator'] | undefined;
  readonly localExecCancelAll?: (() => Promise<void>) | undefined;
  readonly mcpCloseAll?: (() => Promise<void>) | undefined;
}): Promise<{
  readonly stoppedThreads: readonly string[];
  readonly clearedThreadInboxRows: number;
  readonly clearedAgentMessagesRows: number;
  readonly workspaceRoot: string;
}> {
  const threadIds = new Set<string>();
  try {
    const activeRunThreads = input.db
      .prepare(
        "SELECT DISTINCT thread_id FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused', 'interrupted')",
      )
      .all() as Array<{ thread_id: string }>;
    for (const row of activeRunThreads) {
      if (row.thread_id) threadIds.add(row.thread_id);
    }
    const allThreads = input.db.prepare('SELECT id FROM threads').all() as Array<{ id: string }>;
    for (const row of allThreads) {
      if (row.id) threadIds.add(row.id);
    }
  } catch {
    // Ignore missing tables in minimal test DBs.
  }

  const stoppedThreads: string[] = [];
  for (const threadId of threadIds) {
    try {
      await input.inboxCoordinator?.stopThread(threadId);
    } catch {
      // Best-effort inbox stop.
    }
    try {
      await input.onCascadeStopThread?.(threadId);
    } catch {
      // Best-effort subagent cascade stop.
    }
    stoppedThreads.push(threadId);
  }

  await input.localExecCancelAll?.().catch(() => undefined);
  await input.mcpCloseAll?.().catch(() => undefined);

  let clearedThreadInboxRows = 0;
  let clearedAgentMessagesRows = 0;
  withImmediateTx(input.db, () => {
    clearedAgentMessagesRows = deleteIfTableExists(input.db, 'agent_messages');
    clearedThreadInboxRows = deleteIfTableExists(input.db, 'thread_inbox');
  });

  const wsTarget = join(input.workspaceDataDir, 'workspace');
  if (existsSync(wsTarget)) {
    rmSync(wsTarget, { recursive: true, force: true });
  }
  const layout = ensureSharedWorkspaceLayout(input.workspaceDataDir);

  return {
    stoppedThreads,
    clearedThreadInboxRows,
    clearedAgentMessagesRows,
    workspaceRoot: layout.rootAbs,
  };
}

export function registerSystemRoutes(
  app: Hono<HonoEnv>,
  deps: InteractionRouteDeps,
  drainState: { draining: boolean },
): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.get('/api/system/health', (c) => {
    const activeRuns = deps.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')",
      )
      .get() as { cnt: number };
    const walRow = deps.db.prepare('PRAGMA journal_mode').get() as
      { journal_mode?: string } | undefined;
    const sandbox = deps.sandboxStatus?.();
    const modelConfigError =
      typeof deps.gateway.getModelConfigError === 'function'
        ? deps.gateway.getModelConfigError()
        : null;
    const payload = OpsHealthResponseSchema.parse({
      ok: true,
      brain: 'ok',
      journal_mode: walRow?.journal_mode ?? 'unknown',
      active_runs: activeRuns.cnt,
      disk: deps.diskHealth?.() ?? getDiskHealth(workspaceDataDir),
      litestream: deps.litestreamStatus?.() ?? NOT_CONFIGURED_LITESTREAM,
      sqlite: getSqliteFileMetrics(workspaceDataDir),
      sandbox_ready: sandbox ? sandbox.sandbox_ready : deps.sandboxReady === true,
      model_config: {
        ok: modelConfigError === null,
        error_code: modelConfigError?.code ?? null,
      },
    });
    return c.json(payload);
  });

  app.get('/api/messages/:id/receipt', (c) => {
    const row = deps.db
      .prepare(
        'SELECT id, thread_id, role, content_json, run_id, created_at, cited_claim_ids_json FROM messages WHERE id = ?',
      )
      .get(c.req.param('id')) as
      | {
          id: string;
          thread_id: string;
          role: string;
          content_json: string;
          run_id: string | null;
          created_at: string;
          cited_claim_ids_json: string;
        }
      | undefined;
    if (!row) throw new AiloraError('ERR_NOT_FOUND', `Message "${c.req.param('id')}" not found`);
    const parsedContent = safeJsonParse<{
      text?: string;
      attachments?: Array<Record<string, unknown>>;
      refs?: Array<{ url?: string }>;
    }>(row.content_json);
    let citedIds: string[] = [];
    try {
      const rawIds = JSON.parse(row.cited_claim_ids_json) as unknown;
      if (Array.isArray(rawIds)) citedIds = rawIds.map((v) => String(v));
    } catch {
      citedIds = [];
    }
    let claimRows: Array<Record<string, unknown>> = [];
    if (citedIds.length > 0) {
      const placeholders = citedIds.map(() => '?').join(', ');
      claimRows = deps.db
        .prepare(
          `SELECT id, topic, text, source_quote, source_uri, source_message_id, status, version
         FROM claims WHERE id IN (${placeholders})`,
        )
        .all(...citedIds) as Array<Record<string, unknown>>;
    }
    const runRow = row.run_id
      ? (deps.db.prepare('SELECT id, status FROM runs WHERE id = ?').get(row.run_id) as
          { id: string; status: string } | undefined)
      : undefined;
    const stepsCount = row.run_id
      ? (
          deps.db
            .prepare('SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ?')
            .get(row.run_id) as { cnt: number }
        ).cnt
      : 0;
    const approvalRows = row.run_id
      ? (deps.db
          .prepare('SELECT id FROM approvals WHERE run_id = ? ORDER BY created_at ASC')
          .all(row.run_id) as Array<{ id: string }>)
      : [];
    const sources = new Set<string>();
    for (const claim of claimRows) {
      if (typeof claim['source_uri'] === 'string' && claim['source_uri']) {
        sources.add(claim['source_uri']);
      }
    }
    for (const ref of parsedContent.refs ?? []) {
      if (typeof ref.url === 'string' && ref.url) sources.add(ref.url);
    }
    return c.json(
      MessageReceiptSchema.parse({
        message_id: row.id,
        thread_id: row.thread_id,
        role: row.role,
        created_at: row.created_at,
        text: parsedContent.text ?? '',
        cited_claim_ids: citedIds,
        cited_claims: claimRows.map((claim) => ({
          claim_id: String(claim['id']),
          topic: String(claim['topic'] ?? 'fact'),
          text: String(claim['text'] ?? ''),
          source_quote: String(claim['source_quote'] ?? ''),
          source_uri: (claim['source_uri'] as string | null) ?? null,
          source_message_id: (claim['source_message_id'] as string | null) ?? null,
          status: String(claim['status'] ?? 'active'),
          version: Number(claim['version'] ?? 1),
        })),
        provenance: {
          run_id: row.run_id,
          run_status: runRow?.status ?? null,
          steps_total: stepsCount,
          sources: [...sources].slice(0, 40),
          attachments: parsedContent.attachments ?? [],
          approval_ids: approvalRows.map((a) => a.id),
        },
        note: '逐条回执展示生成这条回复时实际召回的已确认记忆及其来源；外部网页内容始终按不可信数据处理。',
      }),
    );
  });

  app.post('/api/system/drain', (c) => {
    drainState.draining = true;
    let checkpointed = false;
    try {
      deps.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      checkpointed = true;
    } catch {
      checkpointed = false;
    }
    const activeRuns = (
      deps.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')",
        )
        .get() as { cnt: number }
    ).cnt;
    setImmediate(() => deps.onDrain?.());
    return c.json({
      draining: true,
      checkpointed,
      active_runs: activeRuns,
      note: 'No new work is accepted; WAL checkpoint flushed.',
    });
  });

  app.get('/api/system/drain', (c) => {
    const activeRuns = (
      deps.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')",
        )
        .get() as { cnt: number }
    ).cnt;
    return c.json({ draining: drainState.draining, active_runs: activeRuns });
  });

  app.post('/api/system/resume', (c) => {
    drainState.draining = false;
    return c.json({ draining: false, note: 'Ailora resumed accepting new work.' });
  });

  app.get('/api/system/reset/preview', (c) => {
    const count = (sql: string): number =>
      Number((deps.db.prepare(sql).get() as { cnt: number }).cnt);
    const vault = deps.gateway.getVaultStatus();
    const customSkillsRoot = join(workspaceDataDir, 'workspace', 'custom-skills');
    let userPlugins = 0;
    const knownSkillKeys = new Set<string>();
    try {
      userPlugins = count("SELECT COUNT(*) AS cnt FROM plugins WHERE source_type <> 'builtin'");
      const rows = deps.db
        .prepare(
          `SELECT c.component_key FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
           WHERE c.component_type = 'skill' AND p.source_type <> 'builtin'`,
        )
        .all() as Array<{ component_key: string }>;
      for (const row of rows) knownSkillKeys.add(row.component_key);
    } catch {
      userPlugins = 0;
    }
    let legacySkillDirs = 0;
    if (existsSync(customSkillsRoot)) {
      try {
        const entries = readdirSync(customSkillsRoot, { withFileTypes: true }).filter(
          (e) => e.isDirectory() && !knownSkillKeys.has(e.name),
        );
        legacySkillDirs = entries.length;
      } catch {
        legacySkillDirs = 0;
      }
    }
    const customSkills = userPlugins + legacySkillDirs;
    const items = [
      {
        kind: 'messages',
        label: '对话与支线',
        count: count('SELECT COUNT(*) AS cnt FROM messages'),
      },
      {
        kind: 'files',
        label: '收藏与文件',
        count: count('SELECT COUNT(*) AS cnt FROM library_items'),
      },
      { kind: 'apps', label: '应用', count: count('SELECT COUNT(*) AS cnt FROM boards') },
      {
        kind: 'runs',
        label: '任务与计划',
        count: count(
          "SELECT COUNT(*) AS cnt FROM runs WHERE COALESCE(worker_role, '') <> 'main_approval_anchor'",
        ),
      },
      { kind: 'memory', label: '记忆与手稿', count: count('SELECT COUNT(*) AS cnt FROM claims') },
      {
        kind: 'pending',
        label: '未决请示',
        count:
          count("SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'pending'") +
          count("SELECT COUNT(*) AS cnt FROM interaction_cards WHERE status = 'pending'") +
          count("SELECT COUNT(*) AS cnt FROM personality_proposals WHERE status = 'pending'"),
      },
      {
        kind: 'trash',
        label: '回收站',
        count:
          count('SELECT COUNT(*) AS cnt FROM library_items WHERE deleted_at IS NOT NULL') +
          count('SELECT COUNT(*) AS cnt FROM boards WHERE deleted_at IS NOT NULL'),
      },
      {
        kind: 'permissions',
        label: '已记住的授权',
        count:
          count('SELECT COUNT(*) AS cnt FROM autonomy_grants WHERE revoked_at IS NULL') +
          count('SELECT COUNT(*) AS cnt FROM approval_preapprovals WHERE revoked_at IS NULL'),
      },
      {
        kind: 'vault',
        label: '私密凭据',
        count: count('SELECT COUNT(*) AS cnt FROM personal_vault_items'),
      },
      {
        kind: 'email_accounts',
        label: '发件邮箱',
        count: count('SELECT COUNT(*) AS cnt FROM email_accounts'),
      },
      { kind: 'skills', label: '自定义插件与工作手册', count: customSkills },
      {
        kind: 'runner',
        label: '外部 Runner 设备',
        count: count('SELECT COUNT(*) AS cnt FROM runner_devices WHERE revoked_at IS NULL'),
      },
    ];
    return c.json({
      items,
      vault_unlocked: vault.vault_unlocked,
      configured_handles: vault.configured_handles,
      note: '重置会回到初次打开时的状态，且不可撤销。建议先导出一份备份。',
      backup_endpoint: '/api/backup/export',
    });
  });

  app.post('/api/system/reset', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          confirm: z.literal('RESET'),
          keep_models: z.boolean().default(false),
          keep_vault: z.boolean().default(false),
        })
        .strict(),
    );
    const nowIso = new Date().toISOString();
    let userPluginsRemoved = 0;
    try {
      userPluginsRemoved = Number(
        (
          deps.db
            .prepare("SELECT COUNT(*) AS cnt FROM plugins WHERE source_type <> 'builtin'")
            .get() as { cnt: number }
        ).cnt,
      );
    } catch {
      userPluginsRemoved = 0;
    }
    let elicitationHandles: string[] = [];
    try {
      elicitationHandles = (
        deps.db
          .prepare(
            'SELECT content_handle FROM approval_elicitation_context WHERE content_handle IS NOT NULL',
          )
          .all() as Array<{ content_handle: string }>
      ).map((row) => row.content_handle);
    } catch {
      elicitationHandles = [];
    }

    let emailAccountHandles: string[] = [];
    let emailAccountsRemoved = 0;
    try {
      const emailRows = deps.db
        .prepare('SELECT id, vault_handle, webhook_secret_handle FROM email_accounts')
        .all() as Array<{
        id: string;
        vault_handle: string;
        webhook_secret_handle: string | null;
      }>;
      emailAccountHandles = emailRows.flatMap((row) =>
        row.webhook_secret_handle
          ? [row.vault_handle, row.webhook_secret_handle]
          : [row.vault_handle],
      );
      emailAccountsRemoved = emailRows.length;
    } catch {
      emailAccountHandles = [];
      emailAccountsRemoved = 0;
    }
    await deps.browserSessionManager?.resetForDayZero?.().catch(() => undefined);
    // ADR-0123: cascade-stop active threads/subagents and sandbox/MCP child processes BEFORE
    // clearing DB tables and workspace directories (prevents Windows EBUSY and orphan runs).
    try {
      const threadsToStop = deps.db.prepare('SELECT id FROM threads').all() as Array<{
        id: string;
      }>;
      for (const row of threadsToStop) {
        await deps.inboxCoordinator?.stopThread(row.id).catch(() => undefined);
        await deps.onCascadeStopThread?.(row.id);
      }
    } catch {
      // Best-effort cascade stop before reset.
    }
    await deps.localExecCancelAll?.().catch(() => undefined);
    await deps.mcpCloseAll?.().catch(() => undefined);

    if (deps.gateway.getVaultStatus().vault_unlocked) {
      for (const handle of emailAccountHandles) {
        try {
          deps.gateway.deleteCredential(handle);
        } catch {
          // A missing handle is already cleared; reset continues.
        }
      }
      deps.gateway.clearBrowserSiteCredentials();
      deps.webPush?.resetForDayZero?.();
      deps.gateway.clearPushCredentials();
      try {
        for (const row of deps.db
          .prepare('SELECT vault_handle FROM browser_site_states')
          .all() as Array<{ vault_handle: string }>) {
          try {
            deps.gateway.deleteCredential(row.vault_handle, { namespace: 'browser' });
          } catch {
            // Already cleared by clearBrowserSiteCredentials().
          }
        }
      } catch {
        // Ignore if table is unavailable.
      }
    }

    if (!body.keep_vault && deps.gateway.getVaultStatus().vault_unlocked) {
      const vaultItems = deps.db
        .prepare('SELECT credential_handle FROM personal_vault_items')
        .all() as Array<{ credential_handle: string }>;
      for (const item of vaultItems) {
        deps.gateway.deleteCredential(item.credential_handle);
      }
      try {
        deps.clearHostAgentCredentials?.();
      } catch {
        // best effort cleanup of external agent connector handles
      }
      for (const voiceHandle of [VOICE_VOLCENGINE_CRED_HANDLE, VOICE_DASHSCOPE_CRED_HANDLE]) {
        try {
          deps.gateway.deleteCredential(voiceHandle);
        } catch {
          // ignore unbound voice handle
        }
      }
    }
    if (!body.keep_models && deps.gateway.getVaultStatus().vault_unlocked) {
      const keptPersonalHandles = new Set(
        body.keep_vault
          ? (
              deps.db.prepare('SELECT credential_handle FROM personal_vault_items').all() as Array<{
                credential_handle: string;
              }>
            ).map((r) => r.credential_handle)
          : [],
      );
      for (const handle of [...deps.gateway.getVaultStatus().configured_handles]) {
        const keepExtAgent = body.keep_vault && handle.startsWith('cred://ext_agent_');
        if (!keptPersonalHandles.has(handle) && !keepExtAgent) {
          deps.gateway.deleteCredential(handle);
        }
      }
    }

    withImmediateTx(deps.db, () => {
      deps.db.exec(`
      DELETE FROM thread_pinned_facts;
      DELETE FROM messages;
      DELETE FROM active_streams;
      DELETE FROM interaction_cards;
      -- ADR-0071: explicitly unlink runs before clearing runner devices/pairing codes.
      UPDATE runs SET runner_device_id = NULL WHERE runner_device_id IS NOT NULL;
      DELETE FROM runner_pairing_codes;
      DELETE FROM runner_devices;
      DELETE FROM router_signals;
      DELETE FROM watch_findings;
      DELETE FROM memory_dream_runs;
      DELETE FROM run_plan_steps;
      DELETE FROM run_checkpoints;
      DELETE FROM run_context;
      DELETE FROM run_incidents;
      DELETE FROM run_steps;
    `);
      // ADR-0123: clear 0010 inbox & agent message tables before deleting runs/threads
      // (table-existence guarded for compatibility with pre-0010 DBs).
      deleteIfTableExists(deps.db, 'agent_messages');
      deleteIfTableExists(deps.db, 'thread_inbox');
      deps.db.exec(`
      DELETE FROM runs;
      DELETE FROM approvals;
      DELETE FROM autonomy_grants;
      DELETE FROM outbound_emails;
      DELETE FROM inbound_emails;
      DELETE FROM email_accounts;
      DELETE FROM browser_session_events;
      DELETE FROM browser_sessions;
      DELETE FROM browser_tab_grants;
      DELETE FROM browser_bridge_tokens;
      DELETE FROM browser_site_states;
      DELETE FROM approval_preapprovals;
      DELETE FROM approval_elicitation_context;
      DELETE FROM connector_policies;
      DELETE FROM attention_queue;
      DELETE FROM push_subscriptions;
      DELETE FROM app_kv;
      DELETE FROM goal_workspace_readme;
      DELETE FROM goal_workspaces;
      DELETE FROM goal_workspace_revisions;
      DELETE FROM goal_files;
      DELETE FROM goals;
      DELETE FROM boards;
      DELETE FROM library_items;
      DELETE FROM model_usage;
      DELETE FROM routines;
      DELETE FROM claim_versions;
      DELETE FROM claims;
      DELETE FROM personality_proposals;
      DELETE FROM config_snapshots;
      DELETE FROM plugin_components;
      DELETE FROM plugins;
      DELETE FROM mcp_oauth_sessions;
      DELETE FROM steward_jobs;
      -- thread_episodes is immutable and its delete guard forbids direct DELETE while the
      -- thread exists; deleting threads last cascades and clears thread_episodes.
      DELETE FROM threads;
      -- ADR-0077: clear derived search projections and any pending rows enqueued by the
      -- deletes/cascades above as the final reset step.
      DELETE FROM claims_search_fts;
      DELETE FROM messages_search_fts;
      DELETE FROM library_search_fts;
      DELETE FROM workspace_search_fts;
      DELETE FROM library_item_revisions;
      DELETE FROM search_index_pending;
    `);

      if (!body.keep_vault) {
        deps.db.prepare('DELETE FROM personal_vault_items').run();
      }

      deps.db
        .prepare(
          `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
         VALUES ('thread_main', 'main', '主线', 1, ?, ?)`,
        )
        .run(nowIso, nowIso);

      deps.db
        .prepare(
          `UPDATE user_state
         SET memory_paused = 0, updated_at = ?
         WHERE id = 1`,
        )
        .run(nowIso);

      deps.db
        .prepare(
          "DELETE FROM system_meta WHERE key IN ('character_config_v1', 'character_style_note_v1', 'ui_prefs_v1', 'theme_id', 'trash_reminder_muted', 'last_rem_dream_date', 'approval_policy_v1', 'decision_port_v1', 'voice_config_v1', 'web_push_vapid_public_key')",
        )
        .run();
      deps.db.prepare("DELETE FROM system_meta WHERE key IN ('plugins_legacy_migration_v1')").run();
      deps.db
        .prepare(
          "DELETE FROM system_meta WHERE key LIKE 'goal_ws_idem:%' OR key LIKE 'workspace.notice.%'",
        )
        .run();
      deps.db.prepare("DELETE FROM system_meta WHERE key LIKE 'turn_prompt_snapshot_v%'").run();
      if (!body.keep_models) {
        const emptyConfig = JSON.stringify({
          version: 2,
          providers: [],
          assignments: { primaryModelRef: null, media: null },
          mediaGeneration: null,
        });
        deps.db
          .prepare("DELETE FROM system_meta WHERE key IN ('llm_profiles_v1', 'llm_catalog_v1')")
          .run();
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('llm_providers_v2', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(emptyConfig, nowIso);
      }

      deps.db.prepare('DELETE FROM identity_docs').run();
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'system.reset',
        targetRef: 'workspace',
        metadata: {
          keep_models: body.keep_models,
          keep_vault: body.keep_vault,
          email_accounts_removed: emailAccountsRemoved,
        },
        timestamp: nowIso,
      });
    });

    for (const handle of elicitationHandles) {
      try {
        deps.gateway.deleteEphemeralSecret(handle);
      } catch {
        // If deletion fails, vault maintenance sweeps orphaned elicitation handles later.
      }
    }

    deps.runnerRegistry?.revokeAllOnlineDevices();
    // Stop active child processes BEFORE removing workspace/cache dirs (prevents Windows EBUSY).
    await deps.hostAgentLogin?.shutdown().catch(() => undefined);
    await deps.hostAgentInstaller?.shutdown().catch(() => undefined);
    await deps.sameHostRunner?.disable({ skipRevoke: true }).catch(() => undefined);
    deps.invalidateHostAgents?.();
    await deps.localExecCancelAll?.().catch(() => undefined);
    await deps.mcpCloseAll?.().catch(() => undefined);
    await deps.voiceService?.unload().catch(() => undefined);

    for (const subdir of [
      'library',
      'library-revisions',
      'bundles',
      'tasks',
      'memory',
      'workspace',
      'cache',
      'logs',
      'local-exec-home',
      'local-exec-cache',
      'local-runner',
      'external-workspaces',
      ...workspaceDataRootsForReset(),
    ]) {
      const target = join(workspaceDataDir, subdir);
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }

    // ADR-0123: recreate clean canonical SHARED_WORKSPACE_SUBDIRS (NO duplicate workspace/skills/).
    ensureSharedWorkspaceLayout(workspaceDataDir);

    restoreDefaultCompanionAvatar(deps.db, nowIso);
    PluginService.resetMigrationCacheForTests(deps.db);
    withImmediateTx(deps.db, () => {
      new PluginService(deps.db, workspaceDataDir).ensureMigrated(nowIso);
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'capabilities',
        action: 'plugin.reset',
        targetRef: 'plugins',
        metadata: {
          user_plugins_removed: userPluginsRemoved,
          restored_builtin: true,
          builtin_plugin: 'ailora-builtin',
        },
        timestamp: nowIso,
      });
    });

    if (!body.keep_models) {
      deps.gateway.reloadModelConfig();
    }

    deps.projector.syncIdentityDocs({ displayName: 'Ailora' }, nowIso);
    withImmediateTx(deps.db, () => {
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { reset_at: nowIso, keep_models: body.keep_models, keep_vault: body.keep_vault },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      reset_at: nowIso,
      keep_models: body.keep_models,
      keep_vault: body.keep_vault,
    });
  });
}

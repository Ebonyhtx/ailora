import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  AiloraError,
  type PluginApprovalState,
  type PluginComponentStatus,
  type PluginDetail,
} from '@ailora/protocol';
import { SKILL_SLUG_RE } from '../../config/builtin-skills.js';
import {
  assertSafeRelativePluginPath,
  computeDirectoryTreeSha256FromDisk,
  computeMcpComponentDigest,
  deriveMcpEntryId,
  mcpDigestInputFromConfig,
  mergeRestoredMcpConfig,
  parsePluginFiles,
  resolveMcpLocalFileDigests,
  sha256Hex,
  type McpComponentDigestOptions,
} from '../../config/plugin-format.js';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  withImmediateTxIfNeeded,
} from '../tx.js';
import {
  isHookIsolationBlocked,
  isPackagedPluginSource,
  parseJson,
  pluginDataDir,
  pluginRoot,
  refreshPluginStatus,
  resolvePackagedMcpDigestOptions,
} from './helpers.js';
import { ensureMigrated, requirePlugin } from './migration.js';
import { quarantineSkillComponent, skillContentForComponent } from './skills.js';
import { readHistorySnapshot } from './snapshots.js';
import type { ComponentRow, PluginAuditResult, PluginRow, PluginStoreContext } from './types.js';

/**
 * Re-applies backup-stored non-secret MCP auth/policy config and enabled flags after a
 * package restore, while resetting runtime approvals (MCP always needs re-approval; skills
 * re-vet from restored files).
 */
export function applyRestoredComponentState(
  ctx: PluginStoreContext,
  pluginName: string,
  backupComponents: readonly Record<string, unknown>[],
  nowIso = new Date().toISOString(),
): PluginDetail {
  ctx.ensureSchema();
  const plugin = requirePlugin(ctx, pluginName);
  withImmediateTxIfNeeded(ctx.db, () => {
    const seenSkills = new Set<string>();
    for (const backup of backupComponents) {
      if (String(backup['plugin_name'] ?? '') !== pluginName) continue;
      const type = String(backup['component_type'] ?? '');
      const key = String(backup['component_key'] ?? '');
      if (!key) continue;
      const current = ctx.db
        .prepare(
          'SELECT * FROM plugin_components WHERE plugin_name = ? AND component_type = ? AND component_key = ?',
        )
        .get(pluginName, type, key) as ComponentRow | undefined;
      if (!current) continue;
      const parsedBackupConfig = parseJson<Record<string, unknown>>(
        String(backup['config_json'] ?? '{}'),
        {},
      );
      const currentConfig = parseJson<Record<string, unknown>>(current.config_json, {});
      const desiredEnabled = Number(backup['enabled']) === 1 ? 1 : 0;
      let nextConfig = currentConfig;
      let nextDigest = current.digest;
      let nextEnabled = desiredEnabled;
      let nextStatus: PluginComponentStatus = current.status as PluginComponentStatus;
      let nextApprovalState: PluginApprovalState = 'not_required';
      let nextVettingStatus: 'verified' | 'untrusted_quarantined' | null =
        current.vetting_status === 'verified' || current.vetting_status === 'untrusted_quarantined'
          ? current.vetting_status
          : null;
      let nextQuarantineReason: string | null = current.quarantine_reason;
      if (type === 'mcp') {
        if (current.status === 'invalid' || current.status === 'unsupported') continue;
        const rawKey = String(currentConfig['server_key'] ?? key);
        nextConfig = mergeRestoredMcpConfig(currentConfig, parsedBackupConfig, rawKey);
        nextConfig['plugin_version'] = plugin.version;
        const digestOptions = resolvePackagedMcpDigestOptions(
          ctx.dataDir,
          pluginName,
          plugin.source_type,
          String(nextConfig['transport'] ?? ''),
        );
        const digestInput = mcpDigestInputFromConfig(rawKey, nextConfig);
        if (digestOptions) {
          const localDigests = resolveMcpLocalFileDigests(digestInput, digestOptions);
          if (Object.keys(localDigests).length > 0) {
            nextConfig['local_script_digests'] = localDigests;
          } else {
            delete nextConfig['local_script_digests'];
          }
        }
        nextDigest = computeMcpComponentDigest(plugin.version, digestInput, digestOptions);
        nextApprovalState = 'pending';
        nextStatus = desiredEnabled === 1 ? 'needs_approval' : 'disabled';
      } else if (type === 'skill') {
        seenSkills.add(key);
        if (current.status === 'invalid' || current.status === 'unsupported') continue;
        const broader = Boolean(currentConfig['broader_scope']);
        const backupDigest = typeof backup['digest'] === 'string' ? backup['digest'].trim() : '';
        const validBackupDigest = /^[a-f0-9]{64}$/i.test(backupDigest);
        const backupSkillSha =
          typeof parsedBackupConfig['skill_sha256'] === 'string'
            ? parsedBackupConfig['skill_sha256'].trim()
            : null;
        const currentSkillSha =
          typeof currentConfig['skill_sha256'] === 'string'
            ? currentConfig['skill_sha256'].trim()
            : null;
        const digestTampered =
          !validBackupDigest ||
          backupDigest.toLowerCase() !== current.digest.toLowerCase() ||
          (backupSkillSha !== null &&
            currentSkillSha !== null &&
            backupSkillSha.toLowerCase() !== currentSkillSha.toLowerCase());
        if (digestTampered) {
          nextEnabled = 0;
          nextStatus = 'quarantined';
          nextApprovalState = 'not_required';
          nextVettingStatus = 'untrusted_quarantined';
          nextQuarantineReason = 'digest_mismatch';
        } else if (
          current.status === 'quarantined' ||
          current.vetting_status === 'untrusted_quarantined'
        ) {
          nextEnabled = 0;
          nextStatus = 'quarantined';
          nextApprovalState = 'not_required';
        } else if (!desiredEnabled) {
          nextEnabled = 0;
          nextStatus = 'disabled';
          nextApprovalState = broader ? 'pending' : 'not_required';
        } else {
          nextApprovalState = broader ? 'pending' : 'not_required';
          nextStatus = broader ? 'needs_approval' : 'ready';
        }
      } else if (type === 'agent') {
        if (current.status === 'invalid' || current.status === 'unsupported') continue;
        const backupDigest = typeof backup['digest'] === 'string' ? backup['digest'].trim() : '';
        const validBackupDigest = /^[a-f0-9]{64}$/i.test(backupDigest);
        if (!validBackupDigest || backupDigest.toLowerCase() !== current.digest.toLowerCase()) {
          nextEnabled = 0;
          nextStatus = 'quarantined';
          nextApprovalState = 'not_required';
          nextVettingStatus = 'untrusted_quarantined';
          nextQuarantineReason = 'digest_mismatch';
        } else {
          nextEnabled = desiredEnabled;
          nextStatus = desiredEnabled === 1 ? 'ready' : 'disabled';
          nextApprovalState = 'not_required';
        }
      } else if (type === 'hook') {
        if (current.status === 'invalid' || current.status === 'unsupported') continue;
        // Host-command hooks ALWAYS remain fail-closed disabled even if a backup marked enabled=1.
        if (isHookIsolationBlocked(currentConfig)) {
          nextEnabled = 0;
          nextStatus = 'disabled';
          nextApprovalState = 'not_required';
        } else {
          nextEnabled = desiredEnabled;
          nextStatus = desiredEnabled === 1 ? 'ready' : 'disabled';
          nextApprovalState = 'not_required';
        }
      } else {
        continue;
      }
      ctx.db
        .prepare(
          `UPDATE plugin_components
           SET enabled = ?, status = ?, config_json = ?, digest = ?,
               vetting_status = ?, quarantine_reason = ?,
               approval_state = ?, approved_digest = NULL, approval_id = NULL, approved_at = NULL,
               updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(
          nextEnabled,
          nextStatus,
          JSON.stringify(nextConfig),
          nextDigest,
          nextVettingStatus,
          nextQuarantineReason,
          nextApprovalState,
          nowIso,
          pluginName,
          type,
          key,
        );
    }
    // Fail closed if a skill exists in the restored archive without a matching snapshot row.
    const installedSkills = ctx.db
      .prepare(
        `SELECT component_key, status FROM plugin_components
         WHERE plugin_name = ? AND component_type = 'skill'`,
      )
      .all(pluginName) as Array<{ component_key: string; status: string }>;
    for (const skill of installedSkills) {
      if (seenSkills.has(skill.component_key)) continue;
      if (skill.status === 'invalid' || skill.status === 'unsupported') continue;
      ctx.db
        .prepare(
          `UPDATE plugin_components
           SET enabled = 0, status = 'quarantined',
               vetting_status = 'untrusted_quarantined', quarantine_reason = 'digest_mismatch',
               approval_state = 'not_required', approved_digest = NULL,
               approval_id = NULL, approved_at = NULL, updated_at = ?
           WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
        )
        .run(nowIso, pluginName, skill.component_key);
    }
    refreshPluginStatus(ctx.db, pluginName, nowIso);
  });
  return requirePlugin(ctx, pluginName);
}

/**
 * After backup restore, runtime trial/quarantine counters are reset (never trusted from a
 * backup); previous_approved_* pointers are retained only when the restored `.history/<digest>`
 * snapshot exists and its parsed component digest matches the recorded digest. Otherwise the
 * pointers are cleared so rollback fails closed.
 */
export function reconcileRestoredHistory(
  ctx: PluginStoreContext,
  pluginName: string,
  backupComponents: readonly Record<string, unknown>[] = [],
  nowIso = new Date().toISOString(),
): void {
  ctx.ensureSchema();
  const plugin = requirePlugin(ctx, pluginName);
  if (plugin.built_in) return;
  const currentRows = ctx.db
    .prepare('SELECT * FROM plugin_components WHERE plugin_name = ?')
    .all(pluginName) as unknown as ComponentRow[];
  let changed = false;
  withImmediateTxIfNeeded(ctx.db, () => {
    for (const row of currentRows) {
      const backup = backupComponents.find(
        (item) =>
          String(item['plugin_name'] ?? '') === pluginName &&
          String(item['component_type'] ?? '') === row.component_type &&
          String(item['component_key'] ?? '') === row.component_key,
      );
      let prevDigest: string | null = null;
      let prevAt: string | null = null;
      const candidate =
        backup && typeof backup['previous_approved_digest'] === 'string'
          ? backup['previous_approved_digest']
          : null;
      if (candidate && /^[a-f0-9]{64}$/.test(candidate)) {
        const historyFiles = readHistorySnapshot(ctx.dataDir, pluginName, candidate);
        if (historyFiles && historyFiles.size > 0) {
          try {
            const parsed = parsePluginFiles(historyFiles);
            const matched = parsed.components.find(
              (comp) =>
                comp.componentType === row.component_type &&
                comp.componentKey === row.component_key &&
                comp.digest === candidate,
            );
            if (parsed.manifest.name === pluginName && matched) {
              prevDigest = candidate;
              prevAt =
                typeof backup?.['previous_approved_at'] === 'string'
                  ? backup['previous_approved_at']
                  : null;
            }
          } catch {
            prevDigest = null;
            prevAt = null;
          }
        }
      }
      ctx.db
        .prepare(
          `UPDATE plugin_components
           SET previous_approved_digest = ?, previous_approved_at = ?,
               consecutive_failures = 0, trial_status = NULL,
               trial_result_json = '{}', updated_at = ?
           WHERE plugin_name = ? AND component_type = ? AND component_key = ?`,
        )
        .run(prevDigest, prevAt, nowIso, pluginName, row.component_type, row.component_key);
      if (
        prevDigest !== row.previous_approved_digest ||
        prevAt !== row.previous_approved_at ||
        row.consecutive_failures !== 0 ||
        row.trial_status !== null
      ) {
        changed = true;
      }
    }
    if (changed) refreshPluginStatus(ctx.db, pluginName, nowIso);
  });
}

export function setPluginEnabled(
  ctx: PluginStoreContext,
  name: string,
  enabled: boolean,
  actor: string,
  nowIso = new Date().toISOString(),
): PluginDetail {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, name);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugins cannot be disabled or enabled');
  }
  withImmediateTxIfNeeded(ctx.db, () => {
    ctx.db
      .prepare('UPDATE plugins SET enabled = ?, updated_at = ? WHERE name = ?')
      .run(enabled ? 1 : 0, nowIso, name);
    refreshPluginStatus(ctx.db, name, nowIso);
    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: enabled ? 'plugin.enabled' : 'plugin.disabled',
      targetRef: name,
      metadata: { enabled },
      timestamp: nowIso,
    });
    appendEventLog(ctx.db, {
      eventType: 'settings.updated',
      entityType: 'plugin',
      entityId: name,
      payload: { plugin_name: name, enabled },
      createdAt: nowIso,
    });
  });
  return requirePlugin(ctx, name);
}

export function removePlugin(
  ctx: PluginStoreContext,
  name: string,
  actor: string,
  nowIso = new Date().toISOString(),
  preserveCardId?: string,
): void {
  ensureMigrated(ctx, nowIso);
  const plugin = requirePlugin(ctx, name);
  if (plugin.built_in) {
    throw new AiloraError('ERR_VALIDATION', 'Built-in plugins cannot be removed');
  }
  const secretHandles = new Set<string>();
  withImmediateTxIfNeeded(ctx.db, () => {
    // 1. Resolve one-time elicitation approvals and pending artifact secrets before removing.
    const contexts = ctx.db
      .prepare(
        'SELECT approval_id, content_handle FROM approval_elicitation_context WHERE plugin_name = ?',
      )
      .all(name) as Array<{ approval_id: string; content_handle: string | null }>;
    for (const item of contexts) {
      if (item.content_handle) secretHandles.add(item.content_handle);
      const approval = ctx.db
        .prepare('SELECT id, card_message_id, status FROM approvals WHERE id = ?')
        .get(item.approval_id) as
        { id: string; card_message_id: string; status: string } | undefined;
      if (!approval) continue;
      if (approval.status === 'pending') {
        ctx.db
          .prepare(
            `UPDATE approvals SET status = 'denied', decided_at = ?,
               dismissed_at = COALESCE(dismissed_at, ?) WHERE id = ? AND status = 'pending'`,
          )
          .run(nowIso, nowIso, approval.id);
        ctx.db
          .prepare(
            `UPDATE interaction_cards SET status = 'dismissed', resolved_at = ?, updated_at = ?
             WHERE approval_id = ? AND status = 'pending'`,
          )
          .run(nowIso, nowIso, approval.id);
        const cardMsg = ctx.db
          .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
          .get(approval.card_message_id) as { content_json: string } | undefined;
        if (cardMsg) {
          try {
            const parsed = JSON.parse(cardMsg.content_json) as Record<string, unknown>;
            ctx.db
              .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
              .run(
                JSON.stringify({ ...parsed, status: 'denied', dismissed_at: nowIso }),
                approval.card_message_id,
              );
          } catch {
            // Preserve malformed historical card payloads.
          }
        }
      }
    }
    // Keep rows with a vault handle as consumed tombstones until the secret deletion succeeds,
    // so transient vault failures remain retryable by maintenance instead of becoming orphans.
    ctx.db
      .prepare(
        `UPDATE approval_elicitation_context
         SET consumed_at = COALESCE(consumed_at, ?), updated_at = ?
         WHERE plugin_name = ? AND content_handle IS NOT NULL`,
      )
      .run(nowIso, nowIso, name);
    ctx.db
      .prepare(
        'DELETE FROM approval_elicitation_context WHERE plugin_name = ? AND content_handle IS NULL',
      )
      .run(name);

    // 2. Dismiss stale plugin setup/component cards targeting this plugin.
    const pluginCards = ctx.db
      .prepare(
        `SELECT id, message_id, questions_json FROM interaction_cards
         WHERE card_kind IN ('plugin_setup', 'plugin_component_approval') AND status = 'pending'`,
      )
      .all() as Array<{ id: string; message_id: string; questions_json: string }>;
    for (const card of pluginCards) {
      if (preserveCardId && card.id === preserveCardId) continue;
      const params = parseJson<Record<string, unknown>>(card.questions_json, {});
      if (params['plugin_name'] !== name) continue;
      ctx.db
        .prepare(
          `UPDATE interaction_cards SET status = 'dismissed', resolved_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(nowIso, nowIso, card.id);
      const cardMsg = ctx.db
        .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
        .get(card.message_id) as { content_json: string } | undefined;
      if (cardMsg) {
        try {
          const parsed = JSON.parse(cardMsg.content_json) as Record<string, unknown>;
          ctx.db
            .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
            .run(
              JSON.stringify({ ...parsed, status: 'dismissed', dismissed_at: nowIso }),
              card.message_id,
            );
        } catch {
          // Preserve malformed historical card payloads.
        }
      }
    }

    // 3. Clear OAuth sessions/tokens bound to this plugin's MCP components.
    const mcpServerIds = new Set<string>();
    for (const comp of plugin.components) {
      if (comp.component_type !== 'mcp') continue;
      const config = comp.config;
      mcpServerIds.add(comp.component_key);
      if (typeof config['id'] === 'string') mcpServerIds.add(config['id']);
      mcpServerIds.add(
        deriveMcpEntryId({
          pluginName: name,
          componentKey: comp.component_key,
          digest: comp.digest,
          sourceType: plugin.source_type,
          installedAt: plugin.installed_at,
          config,
        }),
      );
    }
    if (plugin.source_ref && plugin.source_type === 'legacy-mcp') {
      mcpServerIds.add(plugin.source_ref);
    }
    for (const serverId of mcpServerIds) {
      const sessions = ctx.db
        .prepare('SELECT token_handle FROM mcp_oauth_sessions WHERE server_id = ?')
        .all(serverId) as Array<{ token_handle: string | null }>;
      for (const session of sessions) {
        if (session.token_handle) secretHandles.add(session.token_handle);
      }
      ctx.db.prepare('DELETE FROM mcp_oauth_sessions WHERE server_id = ?').run(serverId);
    }

    ctx.db.prepare('DELETE FROM plugins WHERE name = ?').run(name);

    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: 'plugin.removed',
      targetRef: name,
      metadata: {
        source_type: plugin.source_type,
        components: plugin.components.map((c) => ({
          type: c.component_type,
          key: c.component_key,
        })),
      },
      timestamp: nowIso,
    });
    appendEventLog(ctx.db, {
      eventType: 'settings.updated',
      entityType: 'plugin',
      entityId: name,
      payload: { plugin_name: name, removed: true },
      createdAt: nowIso,
    });
    // Schedule destructive vault/filesystem cleanup post-commit so a rollback in an outer
    // transaction never leaves missing files or deleted vault secrets behind.
    onImmediateTxCommit(ctx.db, () => {
      for (const handle of secretHandles) {
        if (!ctx.options.deleteSecret) continue;
        try {
          ctx.options.deleteSecret(handle);
          ctx.db
            .prepare('DELETE FROM approval_elicitation_context WHERE content_handle = ?')
            .run(handle);
        } catch {
          // Keep the consumed row + pointer so maintenance can retry the vault deletion.
        }
      }
      const root = pluginRoot(ctx.dataDir, name);
      if (existsSync(root)) rmSync(root, { recursive: true, force: true });
      const dataRoot = pluginDataDir(ctx.dataDir, name);
      if (existsSync(dataRoot)) rmSync(dataRoot, { recursive: true, force: true });
      if (
        plugin.source_type === 'legacy-skill' &&
        plugin.source_ref &&
        SKILL_SLUG_RE.test(plugin.source_ref)
      ) {
        const legacyDir = resolve(ctx.dataDir, 'workspace', 'custom-skills', plugin.source_ref);
        const legacyRoot = resolve(ctx.dataDir, 'workspace', 'custom-skills');
        if (
          legacyDir.startsWith(legacyRoot + sep) &&
          existsSync(legacyDir) &&
          lstatSync(legacyDir).isDirectory() &&
          !lstatSync(legacyDir).isSymbolicLink()
        ) {
          rmSync(legacyDir, { recursive: true, force: true });
        }
      }
    });
  });
}

/** Runs a full component audit: integrity, vetting quarantine, and status projection. */
export function auditPlugins(
  ctx: PluginStoreContext,
  actor = 'system:plugin_audit',
  nowIso = new Date().toISOString(),
): PluginAuditResult {
  ensureMigrated(ctx, nowIso);
  const allPlugins = ctx.db.prepare('SELECT * FROM plugins').all() as unknown as PluginRow[];
  const allPluginByName = new Map(allPlugins.map((p) => [p.name, p]));
  const builtinPluginNames = new Set(
    allPlugins.filter((p) => p.source_type === 'builtin').map((p) => p.name),
  );
  const plugins = allPlugins.filter((p) => p.source_type !== 'builtin');
  const pluginByName = new Map(plugins.map((p) => [p.name, p]));
  const allComps = ctx.db
    .prepare('SELECT * FROM plugin_components')
    .all() as unknown as ComponentRow[];
  const comps = allComps.filter((c) => !builtinPluginNames.has(c.plugin_name));
  const quarantined: string[] = [];
  const invalid: string[] = [];
  const unavailable: string[] = [];
  for (const row of comps) {
    const plugin = pluginByName.get(row.plugin_name);
    if (!plugin) {
      if (!allPluginByName.has(row.plugin_name)) {
        invalid.push(`${row.plugin_name}/${row.component_key}`);
      }
      continue;
    }
    if (row.status === 'quarantined' || row.vetting_status === 'untrusted_quarantined') {
      quarantined.push(`${row.plugin_name}/${row.component_key}`);
      continue;
    }
    if (row.status === 'invalid') {
      invalid.push(`${row.plugin_name}/${row.component_key}`);
      continue;
    }
    if (row.status === 'unavailable') {
      unavailable.push(`${row.plugin_name}/${row.component_key}`);
      continue;
    }
    if (row.component_type === 'skill') {
      const config = parseJson<Record<string, unknown>>(row.config_json, {});
      const file = skillContentForComponent(ctx.dataDir, plugin, row, config);
      if (!file) {
        quarantineSkillComponent(ctx, plugin.name, row, 'skill_file_missing', nowIso, actor);
        quarantined.push(`${row.plugin_name}/${row.component_key}`);
        continue;
      }
      const expectedSha =
        typeof config['skill_sha256'] === 'string' ? config['skill_sha256'].trim() : '';
      if (!expectedSha || expectedSha !== sha256Hex(file.content)) {
        quarantineSkillComponent(ctx, plugin.name, row, 'digest_mismatch', nowIso, actor);
        quarantined.push(`${row.plugin_name}/${row.component_key}`);
        continue;
      }
      const expectedTreeSha =
        typeof config['tree_sha256'] === 'string' ? config['tree_sha256'].trim() : '';
      if (/^[a-f0-9]{64}$/.test(expectedTreeSha) && file.skillDir) {
        try {
          const diskTree = computeDirectoryTreeSha256FromDisk(file.skillDir);
          if (diskTree.sha256 !== expectedTreeSha) {
            quarantineSkillComponent(ctx, plugin.name, row, 'digest_mismatch', nowIso, actor);
            quarantined.push(`${row.plugin_name}/${row.component_key}`);
            continue;
          }
        } catch {
          quarantineSkillComponent(ctx, plugin.name, row, 'digest_mismatch', nowIso, actor);
          quarantined.push(`${row.plugin_name}/${row.component_key}`);
          continue;
        }
      }
    } else if (row.component_type === 'mcp') {
      const config = parseJson<Record<string, unknown>>(row.config_json, {});
      const serverKey = String(config['server_key'] ?? row.component_key);
      const isPackagedPlugin = isPackagedPluginSource(plugin.source_type);
      const isLocalStdio =
        config['transport'] === 'stdio_sandbox' || config['transport'] === 'stdio';
      let digestOptions: McpComponentDigestOptions | undefined;
      let rootMissing = false;
      let integrityFailed = false;
      if (isPackagedPlugin && isLocalStdio) {
        const root = pluginRoot(ctx.dataDir, plugin.name);
        let rootStat;
        try {
          rootStat = lstatSync(root);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            rootMissing = true;
          } else {
            integrityFailed = true;
          }
        }
        if (rootStat) {
          if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
            integrityFailed = true;
          } else {
            digestOptions = { pluginRootDir: root };
          }
        }
      }
      if (rootMissing) {
        unavailable.push(`${row.plugin_name}/${row.component_key}`);
        continue;
      }
      let digest: string | null = null;
      if (!integrityFailed) {
        try {
          digest = computeMcpComponentDigest(
            String(config['plugin_version'] ?? plugin.version),
            mcpDigestInputFromConfig(serverKey, config),
            digestOptions,
          );
        } catch {
          integrityFailed = true;
        }
      }
      if (integrityFailed) {
        withImmediateTxIfNeeded(ctx.db, () => {
          ctx.db
            .prepare(
              `UPDATE plugin_components
               SET enabled = 0, status = 'quarantined', vetting_status = 'untrusted_quarantined',
                   quarantine_reason = 'digest_mismatch', approval_state = 'pending',
                   approved_digest = NULL, approved_at = NULL, updated_at = ?
               WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = ?`,
            )
            .run(nowIso, plugin.name, row.component_key);
          refreshPluginStatus(ctx.db, plugin.name, nowIso);
        });
        quarantined.push(`${row.plugin_name}/${row.component_key}`);
      } else if (digest !== row.digest) {
        // Config or local script drift: force re-approval instead of silently serving a changed endpoint/script.
        withImmediateTxIfNeeded(ctx.db, () => {
          ctx.db
            .prepare(
              `UPDATE plugin_components SET approval_state = 'pending', approved_digest = NULL,
                 approved_at = NULL, status = CASE WHEN enabled = 1 THEN 'needs_approval' ELSE 'disabled' END,
                 updated_at = ? WHERE plugin_name = ? AND component_type = 'mcp' AND component_key = ?`,
            )
            .run(nowIso, plugin.name, row.component_key);
          refreshPluginStatus(ctx.db, plugin.name, nowIso);
        });
      }
    } else if (row.component_type === 'agent') {
      const config = parseJson<Record<string, unknown>>(row.config_json, {});
      const expectedBodySha =
        typeof config['body_sha256'] === 'string' ? config['body_sha256'].trim() : '';
      let agentTampered = false;
      try {
        const root = pluginRoot(ctx.dataDir, plugin.name);
        if (!existsSync(root) || lstatSync(root).isSymbolicLink()) {
          agentTampered = true;
        } else {
          const rootReal = realpathSync(root);
          const cleanRel = assertSafeRelativePluginPath(row.source_path);
          const targetAbs = resolve(rootReal, cleanRel);
          if (
            !targetAbs.startsWith(rootReal + sep) ||
            !existsSync(targetAbs) ||
            lstatSync(targetAbs).isSymbolicLink()
          ) {
            agentTampered = true;
          } else {
            const targetReal = realpathSync(targetAbs);
            if (!targetReal.startsWith(rootReal + sep)) {
              agentTampered = true;
            } else {
              const actualSha = sha256Hex(readFileSync(targetReal));
              if (!expectedBodySha || actualSha !== expectedBodySha) {
                agentTampered = true;
              }
            }
          }
        }
      } catch {
        agentTampered = true;
      }
      if (agentTampered) {
        withImmediateTxIfNeeded(ctx.db, () => {
          ctx.db
            .prepare(
              `UPDATE plugin_components
               SET enabled = 0, status = 'quarantined', vetting_status = 'untrusted_quarantined',
                   quarantine_reason = 'digest_mismatch', updated_at = ?
               WHERE plugin_name = ? AND component_type = 'agent' AND component_key = ?`,
            )
            .run(nowIso, plugin.name, row.component_key);
          refreshPluginStatus(ctx.db, plugin.name, nowIso);
        });
        quarantined.push(`${row.plugin_name}/${row.component_key}`);
      }
    } else if (row.component_type === 'hook') {
      const config = parseJson<Record<string, unknown>>(row.config_json, {});
      if (isHookIsolationBlocked(config) && (row.enabled !== 0 || row.status !== 'disabled')) {
        withImmediateTxIfNeeded(ctx.db, () => {
          ctx.db
            .prepare(
              `UPDATE plugin_components SET enabled = 0, status = 'disabled', updated_at = ?
               WHERE plugin_name = ? AND component_type = 'hook' AND component_key = ?`,
            )
            .run(nowIso, plugin.name, row.component_key);
          refreshPluginStatus(ctx.db, plugin.name, nowIso);
        });
      }
    }
  }
  return {
    ok: quarantined.length === 0 && invalid.length === 0 && unavailable.length === 0,
    plugins: plugins.length,
    components: comps.length,
    quarantined,
    invalid,
    unavailable,
  };
}

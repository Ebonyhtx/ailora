import type { DatabaseSync } from 'node:sqlite';
import { DirectMcpServerCreateSchema, PluginNameSchema, safeJsonParse } from '@ailora/protocol';
import { PluginService, onImmediateTxCommit, validateDirectMcpConfig } from '../../db/index.js';
import {
  computeMcpComponentDigest,
  deriveMcpEntryId,
  mcpDigestInputFromConfig,
  parsePluginFiles,
  sha256Hex,
} from '../../config/plugin-format.js';
import type { RestoreBackupOptions, RestorePreflightPlan } from './types.js';

export function restorePluginsTx(
  db: DatabaseSync,
  workspaceDataDir: string,
  plan: RestorePreflightPlan,
  options: RestoreBackupOptions,
): void {
  const { scopeSet, bundle, backupPlugins, backupPluginComponents, nowIso } = plan;
  if (!scopeSet.has('plugins')) return;

  const pluginService = new PluginService(db, workspaceDataDir);
  const allowedSources = new Set([
    'url',
    'upload',
    'directory',
    'git',
    'conversation',
    'direct_mcp',
    'legacy-mcp',
    'legacy-skill',
    'legacy',
  ]);
  for (const row of backupPlugins) {
    const nameParsed = PluginNameSchema.safeParse(row['name']);
    if (!nameParsed.success || nameParsed.data === 'ailora-builtin') continue;
    const pluginName = nameParsed.data;
    const sourceRaw = typeof row['source_type'] === 'string' ? row['source_type'] : 'legacy';
    if (sourceRaw === 'direct_mcp') {
      // Direct MCP servers are stored purely in DB (no workspace archive dir). Restore
      // them strictly unapproved (`needs_approval` / `disabled`) so backup restore never
      // auto-executes a local command or remote endpoint without fresh user confirmation.
      const comps = backupPluginComponents.filter(
        (c) => c['plugin_name'] === pluginName && c['component_type'] === 'mcp',
      );
      if (comps.length === 0) continue;
      const validComps: Array<{
        readonly key: string;
        readonly displayName: string;
        readonly config: Record<string, unknown>;
        readonly digest: string;
        readonly egress: readonly string[];
        readonly enabled: number;
      }> = [];
      for (const comp of comps) {
        const key = typeof comp['component_key'] === 'string' ? comp['component_key'] : '';
        if (!key || !/^[a-z0-9_-]{2,64}$/.test(key)) continue;
        let rawCfg: Record<string, unknown>;
        try {
          const parsedCfg = JSON.parse(String(comp['config_json'] ?? '{}')) as unknown;
          if (!parsedCfg || typeof parsedCfg !== 'object' || Array.isArray(parsedCfg)) {
            continue;
          }
          rawCfg = parsedCfg as Record<string, unknown>;
        } catch {
          continue;
        }
        const displayName = String(comp['display_name'] ?? rawCfg['name'] ?? key)
          .trim()
          .slice(0, 120);
        if (!displayName) continue;
        const schemaInput: Record<string, unknown> = {
          name: displayName,
          transport: rawCfg['transport'],
          endpoint_or_cmd: rawCfg['command_or_url'],
          ...(rawCfg['args'] !== undefined ? { args: rawCfg['args'] } : {}),
          ...(typeof rawCfg['cwd'] === 'string' && rawCfg['cwd'] !== '.'
            ? { cwd: rawCfg['cwd'] }
            : {}),
          ...(rawCfg['env'] !== undefined ? { env: rawCfg['env'] } : {}),
          ...(rawCfg['headers'] !== undefined ? { headers: rawCfg['headers'] } : {}),
          ...(rawCfg['egress_allowlist'] !== undefined
            ? { allowlist: rawCfg['egress_allowlist'] }
            : {}),
          ...(rawCfg['auth_mode'] !== undefined ? { auth_mode: rawCfg['auth_mode'] } : {}),
          ...(rawCfg['oauth'] !== undefined ? { oauth: rawCfg['oauth'] } : {}),
          ...(rawCfg['credential_handles'] !== undefined
            ? { credential_handles: rawCfg['credential_handles'] }
            : {}),
          ...(rawCfg['default_risk_tier'] !== undefined
            ? { default_risk_tier: rawCfg['default_risk_tier'] }
            : {}),
          ...(rawCfg['elicitation_policy'] !== undefined
            ? { elicitation_policy: rawCfg['elicitation_policy'] }
            : {}),
          ...(rawCfg['stateless'] !== undefined ? { stateless: rawCfg['stateless'] } : {}),
          ...(rawCfg['protocol_version'] !== undefined
            ? { protocol_version: rawCfg['protocol_version'] }
            : {}),
          ...(rawCfg['tool_overrides'] !== undefined
            ? { tool_overrides: rawCfg['tool_overrides'] }
            : {}),
        };
        const parsedDirect = DirectMcpServerCreateSchema.safeParse(schemaInput);
        if (!parsedDirect.success) continue;
        const directData = parsedDirect.data;
        let validatedDirect: {
          readonly endpointOrCmd: string;
          readonly allowlist: readonly string[];
        };
        try {
          validatedDirect = validateDirectMcpConfig({
            transport: directData.transport,
            endpoint_or_cmd: directData.endpoint_or_cmd,
            args: directData.args,
            cwd: directData.cwd,
            env: directData.env,
            headers: directData.headers,
            allowlist: directData.allowlist,
            auth_mode: directData.auth_mode,
            oauth: directData.oauth as Record<string, unknown> | undefined,
            confirmed: false,
            requireConfirmationForStdio: false,
          });
        } catch {
          continue;
        }
        const serverKey =
          typeof rawCfg['server_key'] === 'string' &&
          /^[a-z0-9_-]{2,64}$/.test(rawCfg['server_key'])
            ? rawCfg['server_key']
            : key;
        const stableId =
          typeof rawCfg['id'] === 'string' && /^[a-z0-9_-]{2,64}$/.test(rawCfg['id'])
            ? rawCfg['id']
            : key;
        const cfg: Record<string, unknown> = {
          id: stableId,
          server_key: serverKey,
          name: displayName,
          transport: directData.transport,
          command_or_url: validatedDirect.endpointOrCmd,
          ...(directData.args && directData.args.length > 0 ? { args: [...directData.args] } : {}),
          ...(directData.cwd ? { cwd: directData.cwd.trim() } : {}),
          ...(directData.env && Object.keys(directData.env).length > 0
            ? { env: { ...directData.env } }
            : {}),
          ...(directData.headers && Object.keys(directData.headers).length > 0
            ? { headers: { ...directData.headers } }
            : {}),
          egress_allowlist: [...validatedDirect.allowlist],
          auth_mode: directData.auth_mode,
          ...(directData.oauth ? { oauth: directData.oauth } : {}),
          ...(directData.credential_handles && directData.credential_handles.length > 0
            ? { credential_handles: [...directData.credential_handles] }
            : {}),
          default_risk_tier: directData.default_risk_tier,
          elicitation_policy:
            directData.transport === 'stdio_sandbox' ? 'deny' : directData.elicitation_policy,
          stateless: directData.stateless ?? directData.transport !== 'stdio',
          ...(directData.protocol_version ? { protocol_version: directData.protocol_version } : {}),
          ...(directData.tool_overrides && Object.keys(directData.tool_overrides).length > 0
            ? { tool_overrides: directData.tool_overrides }
            : {}),
          manifest_sha256: sha256Hex(`${directData.transport}:${validatedDirect.endpointOrCmd}`),
          plugin_version: '1.0.0',
        };
        const digest = computeMcpComponentDigest('1.0.0', mcpDigestInputFromConfig(serverKey, cfg));
        validComps.push({
          key,
          displayName,
          config: cfg,
          digest,
          egress: validatedDirect.allowlist,
          enabled: Number(comp['enabled']) === 1 ? 1 : 0,
        });
      }
      if (validComps.length === 0) continue;
      // Clean up any pre-existing OAuth tokens and elicitation secret handles before replacing.
      const abandonedDirectHandles = new Set<string>();
      const existingElic = db
        .prepare(
          'SELECT content_handle FROM approval_elicitation_context WHERE plugin_name = ? AND content_handle IS NOT NULL',
        )
        .all(pluginName) as Array<{ content_handle: string }>;
      for (const ctx of existingElic) abandonedDirectHandles.add(ctx.content_handle);
      const existingPluginRow = db
        .prepare('SELECT source_type, installed_at FROM plugins WHERE name = ?')
        .get(pluginName) as { source_type: string; installed_at: string } | undefined;
      const existingDirectComps = db
        .prepare(
          `SELECT component_key, digest, config_json FROM plugin_components
           WHERE plugin_name = ? AND component_type = 'mcp'`,
        )
        .all(pluginName) as Array<{
        component_key: string;
        digest: string;
        config_json: string;
      }>;
      const oauthServerIds = new Set<string>();
      for (const oldComp of existingDirectComps) {
        oauthServerIds.add(oldComp.component_key);
        const parsedOld = safeJsonParse<Record<string, unknown>>(oldComp.config_json) ?? {};
        if (typeof parsedOld['id'] === 'string') oauthServerIds.add(parsedOld['id']);
        if (existingPluginRow) {
          oauthServerIds.add(
            deriveMcpEntryId({
              pluginName,
              componentKey: oldComp.component_key,
              digest: oldComp.digest,
              sourceType: existingPluginRow.source_type,
              installedAt: existingPluginRow.installed_at,
              config: parsedOld,
            }),
          );
        }
      }
      for (const comp of validComps) {
        oauthServerIds.add(comp.key);
        if (typeof comp.config['id'] === 'string') oauthServerIds.add(comp.config['id']);
      }
      for (const srvId of oauthServerIds) {
        const sessions = db
          .prepare('SELECT token_handle FROM mcp_oauth_sessions WHERE server_id = ?')
          .all(srvId) as Array<{ token_handle: string | null }>;
        for (const s of sessions) {
          if (s.token_handle) abandonedDirectHandles.add(s.token_handle);
        }
        db.prepare('DELETE FROM mcp_oauth_sessions WHERE server_id = ?').run(srvId);
      }
      if (abandonedDirectHandles.size > 0 && options.deleteSecret) {
        const removeSecret = options.deleteSecret;
        const handles = [...abandonedDirectHandles];
        onImmediateTxCommit(db, () => {
          for (const handle of handles) {
            try {
              removeSecret(handle);
            } catch {
              // Best-effort vault cleanup after restore.
            }
          }
        });
      }
      db.prepare('DELETE FROM approval_elicitation_context WHERE plugin_name = ?').run(pluginName);
      db.prepare("DELETE FROM plugins WHERE name = ? AND source_type <> 'builtin'").run(pluginName);
      const pluginEnabled = Number(row['enabled']) === 1 ? 1 : 0;
      const pluginStatus = pluginEnabled === 1 ? 'needs_approval' : 'disabled';
      db.prepare(
        `INSERT INTO plugins (
           name, display_name, description, version, source_type, source_ref,
           archive_sha256, manifest_sha256, enabled, status, error_json, installed_at, updated_at
         ) VALUES (?, ?, ?, '1.0.0', 'direct_mcp', ?, NULL, ?, ?, ?, '{}', ?, ?)`,
      ).run(
        pluginName,
        String(row['display_name'] ?? pluginName).slice(0, 160),
        String(row['description'] ?? '').slice(0, 1000),
        typeof row['source_ref'] === 'string' ? row['source_ref'].slice(0, 500) : null,
        sha256Hex(`direct-mcp:${pluginName}:${validComps[0]!.digest}`),
        pluginEnabled,
        pluginStatus,
        nowIso,
        nowIso,
      );
      for (const comp of validComps) {
        const compStatus =
          pluginEnabled === 1 && comp.enabled === 1 ? 'needs_approval' : 'disabled';
        db.prepare(
          `INSERT INTO plugin_components (
             plugin_name, component_type, component_key, source_path, display_name,
             digest, enabled, status, config_json, allowed_tools_json, egress_domains_json,
             vetting_status, quarantine_reason, approval_state, approved_digest, approval_id,
             approved_at, error_json, created_at, updated_at
           ) VALUES (
             ?, 'mcp', ?, 'direct:mcp', ?, ?, ?, ?, ?, '[]', ?,
             'verified', NULL, 'pending', NULL, NULL, NULL, '{}', ?, ?
           )`,
        ).run(
          pluginName,
          comp.key,
          comp.displayName,
          comp.digest,
          comp.enabled,
          compStatus,
          JSON.stringify(comp.config),
          JSON.stringify(comp.egress),
          nowIso,
          nowIso,
        );
      }
      continue;
    }

    const files = bundle.pluginFiles.get(pluginName);
    if (!files || files.size === 0) continue;
    const sourceType = allowedSources.has(sourceRaw)
      ? (sourceRaw as
          | 'url'
          | 'upload'
          | 'directory'
          | 'git'
          | 'conversation'
          | 'legacy-mcp'
          | 'legacy-skill'
          | 'legacy')
      : 'legacy';
    const sourceRef = typeof row['source_ref'] === 'string' ? row['source_ref'] : null;
    // Validate the restored package before replacing an existing plugin so an invalid or
    // tampered backup cannot delete the currently installed copy or overwrite another plugin
    // by putting a mismatched manifest name inside the directory entry.
    let parsedRestore;
    try {
      parsedRestore = parsePluginFiles(files);
    } catch {
      continue;
    }
    if (parsedRestore.manifest.name !== pluginName) continue;
    // Never restore runtime approvals: remove any prior row for this plugin first so the
    // package installs with MCP components pending approval and skills freshly re-vetted.
    // Any failure after this point aborts the restore transaction (filesystem swap rolls back).
    const abandonedHandles = (
      db
        .prepare(
          'SELECT content_handle FROM approval_elicitation_context WHERE plugin_name = ? AND content_handle IS NOT NULL',
        )
        .all(pluginName) as Array<{ content_handle: string }>
    ).map((ctx) => ctx.content_handle);
    if (abandonedHandles.length > 0 && options.deleteSecret) {
      const removeSecret = options.deleteSecret;
      onImmediateTxCommit(db, () => {
        for (const handle of abandonedHandles) {
          try {
            removeSecret(handle);
          } catch {
            // Retained context does not exist after restore; maintenance sweeps vault handles.
          }
        }
      });
    }
    db.prepare('DELETE FROM approval_elicitation_context WHERE plugin_name = ?').run(pluginName);
    db.prepare("DELETE FROM plugins WHERE name = ? AND source_type <> 'builtin'").run(pluginName);
    const restored = pluginService.installFiles(
      files,
      { sourceType, sourceRef },
      'backup_restore',
      nowIso,
    );
    pluginService.applyRestoredComponentState(restored.name, backupPluginComponents, nowIso);
    pluginService.reconcileRestoredHistory(restored.name, backupPluginComponents, nowIso);
    if (Number(row['enabled']) !== 1) {
      pluginService.setPluginEnabled(restored.name, false, 'backup_restore', nowIso);
    }
  }
  pluginService.ensureBuiltins(nowIso);
}

import { deriveMcpEntryId } from '../../config/plugin-format.js';
import { withImmediateTxIfNeeded } from '../tx.js';
import { parseJson } from './helpers.js';
import { ensureMigrated } from './migration.js';
import type {
  ComponentRow,
  McpComponentLookupResult,
  PluginRow,
  PluginStoreContext,
  RunMcpSnapshotItem,
} from './types.js';

/** Ensures migration rows created outside startup (e.g., direct DB inserts in tests) are visible. */
export function lookupMcpComponent(
  ctx: PluginStoreContext,
  input: {
    readonly serverId?: string | undefined;
    readonly serverName?: string | undefined;
    readonly includeDisabled?: boolean | undefined;
  },
): McpComponentLookupResult | null {
  ensureMigrated(ctx);
  const candidates = ctx.db
    .prepare(
      `SELECT c.* FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
       WHERE c.component_type = 'mcp' AND p.source_type <> 'builtin'
       ORDER BY p.name ASC`,
    )
    .all() as unknown as ComponentRow[];
  const plugins = new Map<string, PluginRow>();
  for (const row of ctx.db.prepare('SELECT * FROM plugins').all() as unknown as PluginRow[]) {
    plugins.set(row.name, row);
  }
  const serverId = input.serverId;
  const serverName = input.serverName?.trim();
  const evaluate = (row: ComponentRow, plugin: PluginRow) => {
    const config = parseJson<Record<string, unknown>>(row.config_json, {});
    const ref = `${plugin.name}:${row.component_key}`;
    const entryId = deriveMcpEntryId({
      pluginName: plugin.name,
      componentKey: row.component_key,
      digest: row.digest,
      sourceType: plugin.source_type,
      installedAt: plugin.installed_at,
      config,
    });
    let strong = false;
    let loose = false;
    if (serverId !== undefined) {
      strong =
        ref === serverId ||
        entryId === serverId ||
        ((plugin.source_type === 'legacy-mcp' || plugin.source_type === 'direct_mcp') &&
          (row.component_key === serverId ||
            config['id'] === serverId ||
            config['legacy_server_id'] === serverId));
      loose = loose || row.component_key === serverId;
    }
    if (serverName !== undefined) {
      strong =
        strong ||
        row.display_name === serverName ||
        config['name'] === serverName ||
        config['server_key'] === serverName;
      loose = loose || row.component_key === serverName;
    }
    return { plugin, row, config, ref, entryId, strong, loose };
  };
  const visible: Array<ReturnType<typeof evaluate>> = [];
  for (const row of candidates) {
    const plugin = plugins.get(row.plugin_name);
    if (!plugin) continue;
    if (!input.includeDisabled && (plugin.enabled !== 1 || row.enabled !== 1)) continue;
    const evaluated = evaluate(row, plugin);
    if (!evaluated.strong && !evaluated.loose) continue;
    visible.push(evaluated);
  }
  if (visible.length === 0) return null;
  const strongMatches = visible.filter((item) => item.strong);
  const selected = strongMatches.length > 0 ? strongMatches : visible;
  if (selected.length !== 1) {
    // Ambiguous names/keys across plugins must fail closed instead of routing to the wrong plugin.
    return null;
  }
  const hit = selected[0]!;
  return {
    plugin: hit.plugin,
    row: hit.row,
    config: hit.config,
    ref: hit.ref,
    entryId: hit.entryId,
  };
}

export function readMcpComponentByServerId(
  ctx: PluginStoreContext,
  serverId: string,
): McpComponentLookupResult | null {
  return lookupMcpComponent(ctx, { serverId, includeDisabled: true });
}

/** Freezes the MCP components approved/enabled at run start (capability expansion is next-run). */
export function ensureRunMcpSnapshot(
  ctx: PluginStoreContext,
  runId: string,
  nowIso = new Date().toISOString(),
): ReadonlyArray<RunMcpSnapshotItem> {
  ensureMigrated(ctx, nowIso);
  const key = 'worker.mcp_active_set.v1';
  const readExisting = (): ReadonlyArray<RunMcpSnapshotItem> | null => {
    try {
      const row = ctx.db
        .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
        .get(runId, key) as { value_json: string } | undefined;
      if (!row) return null;
      const parsed = JSON.parse(row.value_json) as { components?: unknown };
      if (!parsed || !Array.isArray(parsed.components)) return null;
      return parsed.components.filter(
        (item): item is RunMcpSnapshotItem =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>)['ref'] === 'string' &&
          typeof (item as Record<string, unknown>)['digest'] === 'string',
      );
    } catch {
      return null;
    }
  };
  const existing = readExisting();
  if (existing) return existing;
  const rows = ctx.db
    .prepare(
      `SELECT c.plugin_name, c.component_key, c.digest, c.config_json,
              c.updated_at AS component_updated_at, p.installed_at AS plugin_installed_at,
              p.updated_at AS plugin_updated_at, p.source_type AS plugin_source_type
       FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
       WHERE c.component_type = 'mcp' AND p.source_type <> 'builtin'
         AND p.enabled = 1 AND c.enabled = 1 AND c.status = 'ready'
         AND c.approval_state = 'approved' AND c.approved_digest = c.digest
       ORDER BY c.plugin_name ASC, c.component_key ASC`,
    )
    .all() as Array<{
    plugin_name: string;
    component_key: string;
    digest: string;
    config_json: string;
    component_updated_at: string;
    plugin_installed_at: string;
    plugin_updated_at: string;
    plugin_source_type: string;
  }>;
  const components: RunMcpSnapshotItem[] = rows.map((row) => {
    const config = parseJson<Record<string, unknown>>(row.config_json, {});
    return {
      ref: `${row.plugin_name}:${row.component_key}`,
      plugin_name: row.plugin_name,
      component_key: row.component_key,
      digest: row.digest,
      entry_id: deriveMcpEntryId({
        pluginName: row.plugin_name,
        componentKey: row.component_key,
        digest: row.digest,
        sourceType: row.plugin_source_type,
        installedAt: row.plugin_installed_at,
        config,
      }),
      signature: `${row.component_updated_at}:${row.plugin_updated_at}`,
    };
  });
  try {
    withImmediateTxIfNeeded(ctx.db, () => {
      ctx.db
        .prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(run_id, key) DO NOTHING`,
        )
        .run(runId, key, JSON.stringify({ version: 1, frozen_at: nowIso, components }), nowIso);
    });
  } catch {
    // Run context is best-effort in minimal test harnesses; callers still check live state.
  }
  return readExisting() ?? components;
}

export function isRunMcpComponentActive(
  ctx: PluginStoreContext,
  runId: string,
  ref: string,
  digest: string,
  signature: string,
): boolean {
  try {
    const snapshot = ensureRunMcpSnapshot(ctx, runId);
    const found = snapshot.find((item) => item.ref === ref);
    return Boolean(found && found.digest === digest && found.signature === signature);
  } catch {
    return false;
  }
}

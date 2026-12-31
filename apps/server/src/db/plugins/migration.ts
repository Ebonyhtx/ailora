import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS,
  type PluginApprovalState,
  type PluginComponentStatus,
  type PluginDetail,
} from '@ailora/protocol';
import {
  SKILL_SLUG_RE,
  getSystemSkillAccessScope,
  parseSkillFrontmatter,
  readSystemSkillFile,
  scanSystemSkillSlugs,
  systemSkillDigest,
} from '../../config/builtin-skills.js';
import {
  canonicalJson,
  parsePluginFiles,
  sha256Hex,
  type ParsedPluginPackage,
} from '../../config/plugin-format.js';
import { appendAuditLog, withImmediateTxIfNeeded } from '../tx.js';
import {
  buildLegacySkillFiles,
  mapPluginDetail,
  stagingRoot,
  uniquePluginName,
  upsertPluginRow,
} from './helpers.js';
import { writeSnapshotFiles } from './snapshots.js';
import {
  BUILTIN_PLUGIN_NAME,
  LEGACY_MIGRATION_META_KEY,
  MIGRATED_DBS,
  STAGED_IMPORT_TTL_MS,
  type ComponentRow,
  type PluginRow,
  type PluginStoreContext,
} from './types.js';

/** Seeds the read-only built-in plugin from bundled docs/skills. */
export function ensureBuiltins(ctx: PluginStoreContext, nowIso = new Date().toISOString()): void {
  ctx.ensureSchema();
  const slugs = scanSystemSkillSlugs();
  const builtinComponents: Array<Record<string, unknown>> = [];
  for (const slug of slugs) {
    const file = readSystemSkillFile(slug);
    if (!file) continue;
    const meta = parseSkillFrontmatter(file.content, slug);
    const scope = getSystemSkillAccessScope(slug);
    const digest = systemSkillDigest(slug, file.content);
    builtinComponents.push({
      plugin_name: BUILTIN_PLUGIN_NAME,
      component_type: 'skill',
      component_key: slug,
      source_path: `docs/skills/${slug}/SKILL.md`,
      display_name: meta.name || slug,
      digest,
      enabled: 1,
      status: 'ready',
      config_json: JSON.stringify({
        skill_slug: slug,
        skill_dir: slug,
        skill_name: meta.name,
        skill_description: meta.description,
        skill_sha256: sha256Hex(file.content),
        builtin: true,
        plugin_version: '1.0.0',
      }),
      allowed_tools_json: JSON.stringify(scope.allowed_tools),
      egress_domains_json: JSON.stringify(scope.egress_domains),
      vetting_status: 'verified',
      quarantine_reason: null,
      approval_state: 'not_required',
      approved_digest: null,
      approval_id: null,
      approved_at: null,
      error_json: '{}',
      usage_count: 0,
      success_count: 0,
      failure_count: 0,
      score: 1.0,
      last_used_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    });
  }
  const manifestSha = sha256Hex(
    canonicalJson(builtinComponents.map((c) => ({ key: c['component_key'], digest: c['digest'] }))),
  );
  withImmediateTxIfNeeded(ctx.db, () => {
    const existingPlugin = ctx.db
      .prepare('SELECT name FROM plugins WHERE name = ?')
      .get(BUILTIN_PLUGIN_NAME) as { name: string } | undefined;
    const existingCompRows = existingPlugin
      ? (ctx.db
          .prepare(
            "SELECT * FROM plugin_components WHERE plugin_name = ? AND component_type = 'skill'",
          )
          .all(BUILTIN_PLUGIN_NAME) as unknown as ComponentRow[])
      : [];
    const existingByKey = new Map(existingCompRows.map((r) => [r.component_key, r]));
    upsertPluginRow(ctx.db, {
      name: BUILTIN_PLUGIN_NAME,
      displayName: 'Ailora 内置技能',
      description: '随应用提供的只读技能（内置插件）',
      version: '1.0.0',
      sourceType: 'builtin',
      sourceRef: null,
      archiveSha256: null,
      manifestSha256: manifestSha,
      enabled: true,
      status: 'ready',
      nowIso,
    });
    const seen = new Set<string>();
    for (const comp of builtinComponents) {
      const key = String(comp['component_key']);
      seen.add(key);
      const existing = existingByKey.get(key);
      if (!existing) {
        ctx.db
          .prepare(
            `INSERT INTO plugin_components (
               plugin_name, component_type, component_key, source_path, display_name, digest,
               enabled, status, config_json, allowed_tools_json, egress_domains_json,
               vetting_status, quarantine_reason, approval_state, approved_digest,
               approval_id, approved_at, error_json, usage_count, success_count,
               failure_count, score, last_used_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1.0, NULL, ?, ?)`,
          )
          .run(
            comp['plugin_name'] as string,
            comp['component_type'] as string,
            key,
            comp['source_path'] as string,
            comp['display_name'] as string,
            comp['digest'] as string,
            comp['enabled'] as number,
            comp['status'] as string,
            comp['config_json'] as string,
            comp['allowed_tools_json'] as string,
            comp['egress_domains_json'] as string,
            comp['vetting_status'] as string,
            null,
            comp['approval_state'] as string,
            null,
            null,
            null,
            '{}',
            nowIso,
            nowIso,
          );
      } else {
        const unchanged =
          existing.source_path === comp['source_path'] &&
          existing.display_name === comp['display_name'] &&
          existing.digest === comp['digest'] &&
          existing.config_json === comp['config_json'] &&
          existing.allowed_tools_json === comp['allowed_tools_json'] &&
          existing.egress_domains_json === comp['egress_domains_json'] &&
          existing.status === 'ready' &&
          existing.enabled === 1 &&
          existing.vetting_status === 'verified' &&
          existing.quarantine_reason === null &&
          existing.approval_state === 'not_required' &&
          existing.error_json === '{}';
        if (!unchanged) {
          ctx.db
            .prepare(
              `UPDATE plugin_components
               SET source_path = ?, display_name = ?, digest = ?, config_json = ?,
                   allowed_tools_json = ?, egress_domains_json = ?, status = 'ready',
                   enabled = 1, vetting_status = 'verified', quarantine_reason = NULL,
                   approval_state = 'not_required', error_json = '{}', updated_at = ?
               WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
            )
            .run(
              comp['source_path'] as string,
              comp['display_name'] as string,
              comp['digest'] as string,
              comp['config_json'] as string,
              comp['allowed_tools_json'] as string,
              comp['egress_domains_json'] as string,
              nowIso,
              BUILTIN_PLUGIN_NAME,
              key,
            );
        }
      }
    }
    for (const key of existingByKey.keys()) {
      if (!seen.has(key)) {
        ctx.db
          .prepare(
            "DELETE FROM plugin_components WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?",
          )
          .run(BUILTIN_PLUGIN_NAME, key);
      }
    }
  });
}

function migrateLegacySkills(ctx: PluginStoreContext, nowIso: string): void {
  const customRoot = join(ctx.dataDir, 'workspace', 'custom-skills');
  if (!existsSync(customRoot)) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(customRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return;
  }
  for (const slug of entries) {
    if (!SKILL_SLUG_RE.test(slug)) continue;
    const skillPath = join(customRoot, slug, 'SKILL.md');
    if (!existsSync(skillPath)) continue;
    const already = ctx.db
      .prepare(
        `SELECT p.name FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'skill' AND c.component_key = ? AND p.source_type <> 'builtin'
         LIMIT 1`,
      )
      .get(slug) as { name: string } | undefined;
    if (already) continue;
    let content = '';
    try {
      const st = lstatSync(skillPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 128 * 1024) continue;
      content = readFileSync(skillPath, 'utf8');
    } catch {
      continue;
    }
    const front = parseSkillFrontmatter(content, slug);
    let manifest: Record<string, unknown> | null = null;
    try {
      const manifestPath = join(customRoot, slug, 'manifest.json');
      if (existsSync(manifestPath)) {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      }
    } catch {
      manifest = null;
    }
    const manifestTools = Array.isArray(manifest?.['allowed_tools'])
      ? (manifest!['allowed_tools'] as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];
    const allowedTools = manifestTools.length > 0 ? manifestTools : ['read'];
    const manifestDomains = Array.isArray(manifest?.['egress_domains'])
      ? (manifest!['egress_domains'] as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];
    const egressDomains = manifestDomains;
    const computedSha = sha256Hex(content);
    let quarantineReason: string | null = null;
    if (!manifest) {
      quarantineReason = 'manifest_missing';
    } else if (manifest['sha256'] !== computedSha) {
      quarantineReason = 'sha256_mismatch';
    } else if (manifest['vetting_status'] !== 'verified') {
      quarantineReason = 'manifest_not_verified';
    }
    if (
      !Array.isArray(allowedTools) ||
      allowedTools.length === 0 ||
      allowedTools.some((t) => typeof t !== 'string' || t.trim() === '*' || t.trim().length < 2)
    ) {
      quarantineReason = quarantineReason ?? 'invalid_allowed_tools';
    }
    if (egressDomains.some((d) => d.trim() === '*')) {
      quarantineReason = quarantineReason ?? 'wildcard_egress_domain';
    }
    const pluginName = uniquePluginName(ctx.db, `legacy-skill-${slug}`, 'legacy-skill', slug);
    const displayName = String(manifest?.['name'] ?? front.name ?? slug);
    const description = String(manifest?.['description'] ?? front.description ?? '').slice(0, 1000);
    const files = buildLegacySkillFiles({
      pluginName,
      slug,
      content,
      allowedTools,
      egressDomains,
      displayName,
      description,
    });
    let parsed: ParsedPluginPackage;
    try {
      parsed = parsePluginFiles(files);
    } catch {
      continue;
    }
    const comp = parsed.components.find((c) => c.componentType === 'skill');
    if (!comp) continue;
    const broaderScope =
      allowedTools.some((t) => !DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS.includes(t)) ||
      egressDomains.length > 0;
    let status: PluginComponentStatus;
    let approvalState: PluginApprovalState;
    let vettingStatus: 'verified' | 'untrusted_quarantined' | null = 'verified';
    if (quarantineReason || comp.status === 'quarantined') {
      status = 'quarantined';
      approvalState = 'not_required';
      vettingStatus = 'untrusted_quarantined';
      quarantineReason = quarantineReason ?? comp.quarantineReason ?? 'legacy_quarantined';
    } else {
      status = 'ready';
      approvalState = broaderScope ? 'approved' : 'not_required';
    }
    const config = {
      ...comp.config,
      skill_dir: slug,
      skill_slug: slug,
      skill_name: displayName,
      skill_description: description,
      skill_sha256: computedSha,
      legacy: true,
      plugin_version: '1.0.0',
    };
    const normalizedLegacyTools = [...comp.allowedTools];
    const normalizedLegacyDomains = [...comp.egressDomains];
    writeSnapshotFiles(ctx.dataDir, pluginName, files);
    withImmediateTxIfNeeded(ctx.db, () => {
      upsertPluginRow(ctx.db, {
        name: pluginName,
        displayName,
        description,
        version: '1.0.0',
        sourceType: 'legacy-skill',
        sourceRef: slug,
        archiveSha256: null,
        manifestSha256: parsed.manifestSha256,
        enabled: true,
        status: status === 'quarantined' ? 'quarantined' : 'ready',
        nowIso,
      });
      ctx.db
        .prepare(
          `INSERT OR REPLACE INTO plugin_components (
             plugin_name, component_type, component_key, source_path, display_name, digest,
             enabled, status, config_json, allowed_tools_json, egress_domains_json,
             vetting_status, quarantine_reason, approval_state, approved_digest,
             approval_id, approved_at, error_json, usage_count, success_count,
             failure_count, score, last_used_at, created_at, updated_at
           ) VALUES (?, 'skill', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          pluginName,
          slug,
          `skills/${slug}/SKILL.md`,
          displayName,
          comp.digest,
          1,
          status,
          JSON.stringify(config),
          JSON.stringify(normalizedLegacyTools),
          JSON.stringify(normalizedLegacyDomains),
          vettingStatus,
          quarantineReason,
          approvalState,
          approvalState === 'approved' ? comp.digest : null,
          approvalState === 'approved' ? 'legacy-migration' : null,
          approvalState === 'approved' ? nowIso : null,
          quarantineReason ? JSON.stringify({ reason: quarantineReason }) : '{}',
          0,
          0,
          0,
          1.0,
          null,
          nowIso,
          nowIso,
        );
      appendAuditLog(ctx.db, {
        actor: 'system:plugin-migration',
        plane: 'db',
        action: 'plugin.migrated_skill',
        targetRef: pluginName,
        metadata: { legacy_slug: slug, status },
        timestamp: nowIso,
      });
    });
  }
}

function cleanupStaleStaging(dataDir: string, nowMs: number): void {
  try {
    const root = stagingRoot(dataDir);
    if (!existsSync(root)) return;
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const abs = join(root, ent.name);
      try {
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) continue;
        if (nowMs - st.mtimeMs > STAGED_IMPORT_TTL_MS) {
          rmSync(abs, { recursive: true, force: true });
        }
      } catch {
        // Ignore races with concurrent confirm/cancel.
      }
    }
  } catch {
    // Staging cleanup is best-effort.
  }
}

function expireStalePluginCards(db: DatabaseSync, nowIso: string): void {
  try {
    const stale = db
      .prepare(
        `SELECT id, message_id FROM interaction_cards
         WHERE card_kind IN ('plugin_setup', 'plugin_component_approval')
           AND status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(nowIso) as Array<{ id: string; message_id: string }>;
    if (stale.length === 0) return;
    withImmediateTxIfNeeded(db, () => {
      for (const card of stale) {
        db.prepare(
          `UPDATE interaction_cards SET status = 'expired', resolved_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        ).run(nowIso, nowIso, card.id);
        const msg = db
          .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
          .get(card.message_id) as { content_json: string } | undefined;
        if (msg) {
          try {
            const parsed = JSON.parse(msg.content_json) as Record<string, unknown>;
            db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
              JSON.stringify({ ...parsed, status: 'expired' }),
              card.message_id,
            );
          } catch {
            // Preserve malformed legacy card payloads.
          }
        }
      }
    });
  } catch {
    // Card expiry cleanup is best-effort.
  }
}

/**
 * Idempotently seeds built-ins and imports legacy disk `custom-skills/` directories
 * into the unified plugins tables (single source of truth).
 */
export function ensureMigrated(ctx: PluginStoreContext, nowIso = new Date().toISOString()): void {
  if (MIGRATED_DBS.has(ctx.db)) return;
  ctx.ensureSchema();
  ensureBuiltins(ctx, nowIso);
  let legacyDone = false;
  try {
    const marker = ctx.db
      .prepare('SELECT value FROM system_meta WHERE key = ?')
      .get(LEGACY_MIGRATION_META_KEY) as { value: string } | undefined;
    legacyDone = Boolean(marker?.value);
  } catch {
    legacyDone = false;
  }
  if (!legacyDone) {
    migrateLegacySkills(ctx, nowIso);
    withImmediateTxIfNeeded(ctx.db, () => {
      ctx.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(LEGACY_MIGRATION_META_KEY, nowIso, nowIso);
    });
  }
  cleanupStaleStaging(ctx.dataDir, Date.parse(nowIso));
  expireStalePluginCards(ctx.db, nowIso);
  MIGRATED_DBS.add(ctx.db);
}

/** Test/admin helper to clear the process-level migration shortcut after wiping legacy data. */
export function resetMigrationCacheForTests(db: DatabaseSync): void {
  MIGRATED_DBS.delete(db);
}

export function getPlugin(ctx: PluginStoreContext, name: string): PluginDetail | null {
  ensureMigrated(ctx);
  const row = ctx.db.prepare('SELECT * FROM plugins WHERE name = ?').get(name) as
    PluginRow | undefined;
  if (!row) return null;
  const comps = ctx.db
    .prepare(
      'SELECT * FROM plugin_components WHERE plugin_name = ? ORDER BY component_type ASC, component_key ASC',
    )
    .all(name) as unknown as ComponentRow[];
  return mapPluginDetail(ctx.dataDir, row, comps);
}

export function requirePlugin(ctx: PluginStoreContext, name: string): PluginDetail {
  const plugin = getPlugin(ctx, name);
  if (!plugin) throw new AiloraError('ERR_NOT_FOUND', `Plugin "${name}" not found`);
  return plugin;
}

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  AiloraError,
  CANONICAL_SKILL_TOOL_NAMES,
  MAX_SKILL_EGRESS_DOMAINS,
  isValidEgressDomain,
  type PluginDetail,
} from '@ailora/protocol';
import {
  SKILL_SLUG_RE,
  getSystemSkillAccessScope,
  isReservedSystemSkillSlug,
  parseSkillFrontmatter,
  readSystemSkillFile,
  type DiscoveredSkillEntry,
  type SkillAccessScope,
} from '../../config/builtin-skills.js';
import { assertSafeRelativePluginPath, sha256Hex } from '../../config/plugin-format.js';
import { appendAuditLog, withImmediateTxIfNeeded } from '../tx.js';
import { recordRuntimeOutcome } from './components.js';
import {
  buildLegacySkillFiles,
  parseJson,
  pluginRoot,
  refreshPluginStatus,
  uniquePluginName,
} from './helpers.js';
import { ensureMigrated } from './migration.js';
import { installFiles, stageFiles } from './packages.js';
import type {
  ComponentRow,
  PluginRow,
  PluginStagePreview,
  PluginStoreContext,
  ReadSkillResult,
  SaveConversationSkillResult,
} from './types.js';

export function skillContentForComponent(
  dataDir: string,
  plugin: PluginRow,
  row: ComponentRow,
  config: Record<string, unknown>,
): { readonly content: string; readonly filePath: string } | null {
  if (plugin.source_type === 'builtin') {
    const builtin = readSystemSkillFile(row.component_key);
    if (!builtin) return null;
    return { content: builtin.content, filePath: builtin.filePath };
  }
  const root = pluginRoot(dataDir, plugin.name);
  const skillDir = String(config['skill_dir'] ?? row.component_key);
  const rel = `skills/${skillDir}/SKILL.md`;
  try {
    const clean = assertSafeRelativePluginPath(rel);
    const abs = resolve(root, clean);
    if (!abs.startsWith(resolve(root) + sep)) return null;
    if (!existsSync(abs)) return null;
    if (lstatSync(abs).isSymbolicLink()) return null;
    return { content: readFileSync(abs, 'utf8'), filePath: abs };
  } catch {
    return null;
  }
}

export function quarantineSkillComponent(
  ctx: PluginStoreContext,
  pluginName: string,
  row: ComponentRow,
  reason: string,
  nowIso: string,
  auditActor: string,
): void {
  try {
    withImmediateTxIfNeeded(ctx.db, () => {
      ctx.db
        .prepare(
          `UPDATE plugin_components
           SET status = 'quarantined', vetting_status = 'untrusted_quarantined',
               quarantine_reason = ?, error_json = ?, updated_at = ?
           WHERE plugin_name = ? AND component_type = 'skill' AND component_key = ?`,
        )
        .run(
          reason.slice(0, 400),
          JSON.stringify({ reason: reason.slice(0, 400) }),
          nowIso,
          pluginName,
          row.component_key,
        );
      const pluginRow = ctx.db
        .prepare('SELECT enabled FROM plugins WHERE name = ?')
        .get(pluginName) as { enabled: number } | undefined;
      if (pluginRow) refreshPluginStatus(ctx.db, pluginName, nowIso);
      appendAuditLog(ctx.db, {
        actor: auditActor,
        plane: 'capabilities',
        action: 'skill.quarantined_on_load',
        targetRef: row.component_key,
        metadata: { plugin_name: pluginName, reason: reason.slice(0, 240) },
        timestamp: nowIso,
      });
    });
  } catch {
    // best-effort quarantine; caller already hides the skill
  }
}

function resolveUsableSkillRows(
  ctx: PluginStoreContext,
  slugRaw: string,
): Array<{
  readonly plugin: PluginRow;
  readonly row: ComponentRow;
  readonly config: Record<string, unknown>;
}> {
  const slug = slugRaw.trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(slug)) return [];
  const rows = ctx.db
    .prepare(
      `SELECT c.* FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
       WHERE c.component_type = 'skill' AND c.component_key = ?
         AND p.enabled = 1 AND c.enabled = 1
       ORDER BY CASE WHEN p.source_type = 'builtin' THEN 0 ELSE 1 END, p.name ASC`,
    )
    .all(slug) as unknown as ComponentRow[];
  const out: Array<{ plugin: PluginRow; row: ComponentRow; config: Record<string, unknown> }> = [];
  const nowIso = new Date().toISOString();
  for (const row of rows) {
    const plugin = ctx.db.prepare('SELECT * FROM plugins WHERE name = ?').get(row.plugin_name) as
      PluginRow | undefined;
    if (!plugin) continue;
    const config = parseJson<Record<string, unknown>>(row.config_json, {});
    if (row.status === 'quarantined' || row.vetting_status === 'untrusted_quarantined') continue;
    if (row.status !== 'ready') continue;
    if (
      row.approval_state !== 'not_required' &&
      !(row.approval_state === 'approved' && row.approved_digest === row.digest)
    ) {
      continue;
    }
    const file = skillContentForComponent(ctx.dataDir, plugin, row, config);
    if (!file) {
      quarantineSkillComponent(
        ctx,
        plugin.name,
        row,
        'skill_file_missing',
        nowIso,
        'system:skill-load',
      );
      continue;
    }
    if (plugin.source_type !== 'builtin') {
      const expectedSha =
        typeof config['skill_sha256'] === 'string' ? config['skill_sha256'].trim() : '';
      const actualSha = sha256Hex(file.content);
      if (!expectedSha || expectedSha !== actualSha) {
        quarantineSkillComponent(
          ctx,
          plugin.name,
          row,
          'digest_mismatch',
          nowIso,
          'system:skill-load',
        );
        continue;
      }
    }
    out.push({ plugin, row, config });
  }
  return out;
}

export function discoverSkills(ctx: PluginStoreContext): readonly DiscoveredSkillEntry[] {
  ensureMigrated(ctx);
  const all = ctx.db
    .prepare(
      `SELECT c.component_key FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
       WHERE c.component_type = 'skill' AND p.enabled = 1 AND c.enabled = 1 AND c.status = 'ready'
       ORDER BY c.component_key ASC`,
    )
    .all() as Array<{ component_key: string }>;
  const seen = new Set<string>();
  const out: DiscoveredSkillEntry[] = [];
  for (const item of all) {
    if (seen.has(item.component_key)) continue;
    const resolved = resolveUsableSkillRows(ctx, item.component_key);
    const found = resolved[0];
    if (!found) continue;
    const file = skillContentForComponent(ctx.dataDir, found.plugin, found.row, found.config);
    if (!file) continue;
    seen.add(item.component_key);
    const meta = parseSkillFrontmatter(
      file.content,
      String(found.config['skill_name'] ?? found.row.display_name ?? item.component_key),
    );
    const isBuiltin = found.plugin.source_type === 'builtin';
    out.push({
      slug: item.component_key,
      name: String(found.config['skill_name'] ?? meta.name ?? found.row.display_name),
      description: String(
        found.config['skill_description'] ?? meta.description ?? found.row.display_name,
      ).slice(0, 300),
      source: isBuiltin ? 'system' : 'custom',
      learned: !isBuiltin,
      filePath: file.filePath,
    });
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

export function readSkill(ctx: PluginStoreContext, slugRaw: string): ReadSkillResult {
  ensureMigrated(ctx);
  const slug = slugRaw.trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid skill slug "${slugRaw}".` };
  }
  const resolved = resolveUsableSkillRows(ctx, slug);
  const found = resolved[0];
  if (!found) {
    const any = ctx.db
      .prepare(
        `SELECT c.status, c.vetting_status, p.source_type FROM plugin_components c
         JOIN plugins p ON p.name = c.plugin_name
         WHERE c.component_type = 'skill' AND c.component_key = ? LIMIT 1`,
      )
      .get(slug) as
      { status: string; vetting_status: string | null; source_type: string } | undefined;
    if (any && (any.status === 'quarantined' || any.vetting_status === 'untrusted_quarantined')) {
      return { ok: false, error: `Skill "${slug}" is isolated (quarantined).` };
    }
    if (any && any.status === 'needs_approval') {
      return { ok: false, error: `Skill "${slug}" is awaiting component approval.` };
    }
    if (any && any.status === 'disabled') {
      return { ok: false, error: `Skill "${slug}" is isolated (disabled).` };
    }
    return { ok: false, error: `Skill "${slug}" not found.` };
  }
  const file = skillContentForComponent(ctx.dataDir, found.plugin, found.row, found.config);
  if (!file) return { ok: false, error: `Skill "${slug}" could not be read.` };
  const isBuiltin = found.plugin.source_type === 'builtin';
  const meta = parseSkillFrontmatter(file.content, slug);
  const entry: DiscoveredSkillEntry = {
    slug,
    name: String(found.config['skill_name'] ?? meta.name ?? found.row.display_name),
    description: String(
      found.config['skill_description'] ?? meta.description ?? found.row.display_name,
    ).slice(0, 300),
    source: isBuiltin ? 'system' : 'custom',
    learned: !isBuiltin,
    filePath: file.filePath,
  };
  const scope: SkillAccessScope = isBuiltin
    ? getSystemSkillAccessScope(slug)
    : {
        slug,
        name: entry.name,
        allowed_tools: parseJson<string[]>(found.row.allowed_tools_json, []),
        egress_domains: parseJson<string[]>(found.row.egress_domains_json, []),
        verified: found.row.vetting_status === 'verified',
        custom: true,
      };
  return {
    ok: true,
    entry,
    content: file.content,
    scope,
    ...(found.row.component_type === 'skill' && !isBuiltin
      ? {
          manifest: {
            schema_version: '1.0' as const,
            name: /^[a-z0-9][a-z0-9-]{1,63}$/.test(slug)
              ? slug
              : slug.replace(/_/g, '-').slice(0, 64),
            description:
              entry.description.length >= 4
                ? entry.description.slice(0, 400)
                : `${entry.name} playbook`,
            version: '1.0.0',
            sha256: sha256Hex(file.content),
            allowed_tools: scope.allowed_tools as string[],
            egress_domains: scope.egress_domains as string[],
            vetting_status: 'verified' as const,
          },
        }
      : {}),
  };
}

export function resolveSkillScope(ctx: PluginStoreContext, slug: string): SkillAccessScope | null {
  const res = readSkill(ctx, slug);
  return res.ok && res.scope ? res.scope : null;
}

export function buildConversationSkillFiles(input: {
  readonly pluginName: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly instructionsMd: string;
  readonly allowedTools: readonly string[];
  readonly egressDomains: readonly string[];
  readonly nowIso: string;
}): Map<string, Buffer> {
  const fullMd = [
    '---',
    `name: ${JSON.stringify(input.name)}`,
    `description: ${JSON.stringify(input.description)}`,
    'learned: true',
    `updated_at: ${JSON.stringify(input.nowIso)}`,
    '---',
    '',
    input.instructionsMd.trim(),
    '',
  ].join('\n');
  return buildLegacySkillFiles({
    pluginName: input.pluginName,
    slug: input.slug,
    content: fullMd,
    allowedTools: input.allowedTools,
    egressDomains: input.egressDomains,
    displayName: input.name,
    description: input.description,
  });
}

export function nextConversationPluginName(ctx: PluginStoreContext, slug: string): string {
  const cleanSlug = slug.trim().toLowerCase();
  const existing = ctx.db
    .prepare(
      `SELECT p.name FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
       WHERE c.component_type = 'skill' AND c.component_key = ? AND p.source_type = 'conversation'
       LIMIT 1`,
    )
    .get(cleanSlug) as { name: string } | undefined;
  if (existing) return existing.name;
  return uniquePluginName(
    ctx.db,
    `conversation-${cleanSlug.replace(/_/g, '-')}`,
    'conversation',
    cleanSlug,
  );
}

function validateConversationSkill(input: {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly instructionsMd: string;
  readonly allowedTools?: readonly string[] | undefined;
  readonly egressDomains?: readonly string[] | undefined;
}):
  | {
      readonly ok: true;
      readonly slug: string;
      readonly safeName: string;
      readonly safeDesc: string;
      readonly allowedTools: string[];
      readonly egressDomains: string[];
    }
  | { readonly ok: false; readonly error: string } {
  const slug = input.slug.trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(slug)) {
    return {
      ok: false,
      error: 'Skill slug must be 2..48 lowercase alphanumeric characters, hyphens, or underscores.',
    };
  }
  if (isReservedSystemSkillSlug(slug)) {
    return { ok: false, error: `Skill slug "${slug}" is reserved for a system playbook.` };
  }
  if (!input.instructionsMd || input.instructionsMd.trim().length === 0) {
    return { ok: false, error: 'Skill instructions_md must not be empty.' };
  }
  if (input.instructionsMd.length > 100_000) {
    return { ok: false, error: 'Skill instructions_md must be at most 100000 characters.' };
  }
  const safeDesc = input.description
    .replace(/[\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!safeDesc) return { ok: false, error: 'Skill description must not be empty.' };
  if (safeDesc.length > 300) {
    return { ok: false, error: 'Skill description must be at most 300 characters.' };
  }
  const rawTools = input.allowedTools === undefined ? ['read'] : input.allowedTools;
  const allowedTools = rawTools.map((t) => t.trim()).filter(Boolean);
  if (allowedTools.length === 0) {
    return {
      ok: false,
      error: 'allowed_tools must list at least one explicit tool scope (no bare "*" wildcard).',
    };
  }
  const invalidTool = allowedTools.find(
    (t) => t === '*' || t.length < 2 || !CANONICAL_SKILL_TOOL_NAMES.has(t),
  );
  if (invalidTool !== undefined) {
    return {
      ok: false,
      error: `allowed_tools contains unsupported or unsafe tool scope "${invalidTool}".`,
    };
  }
  const egressDomains = (input.egressDomains ?? []).map((d) => d.trim().toLowerCase());
  if (egressDomains.length > MAX_SKILL_EGRESS_DOMAINS) {
    return {
      ok: false,
      error: `egress_domains may contain at most ${MAX_SKILL_EGRESS_DOMAINS} hostname suffixes.`,
    };
  }
  if (egressDomains.some((d) => d === '*' || d.length > 253 || !isValidEgressDomain(d))) {
    return {
      ok: false,
      error: 'egress_domains must contain explicit hostname suffixes only (no wildcards).',
    };
  }
  const safeName =
    input.name
      .replace(/[\r\n]/g, ' ')
      .trim()
      .slice(0, 80) || slug;
  return { ok: true, slug, safeName, safeDesc, allowedTools, egressDomains };
}

/**
 * Validates + stages a conversation-created skill without committing (ADR-0062 §2.8).
 * The caller shows an out-of-band confirmation card; installation happens only after
 * `confirmStagedImport`.
 */
export function stageConversationSkill(
  ctx: PluginStoreContext,
  input: {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly instructionsMd: string;
    readonly allowedTools?: readonly string[] | undefined;
    readonly egressDomains?: readonly string[] | undefined;
  },
): PluginStagePreview {
  ensureMigrated(ctx);
  const valid = validateConversationSkill(input);
  if (!valid.ok) throw new AiloraError('ERR_VALIDATION', valid.error);
  const pluginName = nextConversationPluginName(ctx, valid.slug);
  const files = buildConversationSkillFiles({
    pluginName,
    slug: valid.slug,
    name: valid.safeName,
    description: valid.safeDesc,
    instructionsMd: input.instructionsMd,
    allowedTools: valid.allowedTools,
    egressDomains: valid.egressDomains,
    nowIso: new Date().toISOString(),
  });
  return stageFiles(ctx, files, {
    sourceType: 'conversation',
    sourceRef: valid.slug,
    archiveSha256: undefined,
  });
}

/**
 * Worker `save_skill` / conversation draft persistence. Default minimal read-only scopes
 * require no approval; broader scopes create a pending component approval.
 */
export function saveConversationSkill(
  ctx: PluginStoreContext,
  input: {
    readonly slug: string;
    readonly name: string;
    readonly description: string;
    readonly instructionsMd: string;
    readonly allowedTools?: readonly string[] | undefined;
    readonly egressDomains?: readonly string[] | undefined;
  },
  actor: string,
  nowIso = new Date().toISOString(),
): SaveConversationSkillResult {
  ensureMigrated(ctx, nowIso);
  const valid = validateConversationSkill(input);
  if (!valid.ok) return { ok: false, error: valid.error };
  const { slug, safeName, safeDesc, allowedTools, egressDomains } = valid;
  const pluginName = nextConversationPluginName(ctx, slug);
  const files = buildConversationSkillFiles({
    pluginName,
    slug,
    name: safeName,
    description: safeDesc,
    instructionsMd: input.instructionsMd,
    allowedTools,
    egressDomains,
    nowIso,
  });
  let detail: PluginDetail;
  try {
    detail = installFiles(
      ctx,
      files,
      { sourceType: 'conversation', sourceRef: slug },
      actor,
      nowIso,
    );
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to save skill playbook.',
    };
  }
  const comp = detail.components.find(
    (c) => c.component_type === 'skill' && c.component_key === slug,
  );
  if (!comp) return { ok: false, error: 'Skill component was not created.' };
  withImmediateTxIfNeeded(ctx.db, () => {
    appendAuditLog(ctx.db, {
      actor,
      plane: 'capabilities',
      action: 'skill.saved',
      targetRef: slug,
      metadata: {
        plugin_name: pluginName,
        allowed_tools: [...allowedTools],
        egress_domains: [...egressDomains],
        pending_approval: comp.status === 'needs_approval',
      },
      timestamp: nowIso,
    });
  });
  const manifest = {
    schema_version: '1.0' as const,
    name: /^[a-z0-9][a-z0-9-]{1,63}$/.test(slug) ? slug : slug.replace(/_/g, '-').slice(0, 64),
    description: safeDesc.length >= 4 ? safeDesc.slice(0, 400) : `${safeName} playbook`,
    version: '1.0.0',
    author: 'user',
    sha256: sha256Hex(Buffer.from(files.get(`skills/${slug}/SKILL.md`)!)),
    allowed_tools: [...allowedTools],
    egress_domains: [...egressDomains],
    vetting_status: 'verified' as const,
  };
  return {
    ok: true,
    pluginName,
    slug,
    manifest,
    pendingApproval: comp.status === 'needs_approval',
  };
}

export function recordSkillOutcome(
  ctx: PluginStoreContext,
  slugRaw: string,
  ok: boolean,
  nowIso = new Date().toISOString(),
): void {
  const slug = slugRaw.trim().toLowerCase();
  recordRuntimeOutcome(ctx, 'skill', slug, ok, undefined, nowIso);
}

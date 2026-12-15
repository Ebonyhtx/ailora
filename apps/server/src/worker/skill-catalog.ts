import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { SkillManifest } from '@ailora/protocol';
import { assertSkillScopeAuthorized, vetSkillBundle } from '../capabilities/skills.js';
import { appendAuditLog, withImmediateTx } from '../db/index.js';

export interface DiscoveredSkillEntry {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly source: 'system' | 'custom';
  readonly learned: boolean;
  readonly filePath: string;
  /**
   * Optional manifest attached by callers that have already loaded/vetted a custom bundle.
   * Directory discovery stays lightweight and leaves this undefined.
   */
  readonly manifest?: SkillManifest | undefined;
}

export interface SkillAccessScope {
  readonly slug: string;
  readonly name: string;
  readonly allowed_tools: readonly string[];
  readonly egress_domains: readonly string[];
  readonly verified: boolean;
  readonly custom: boolean;
}

export interface ReadSkillForWorkerInput {
  readonly dataDir: string;
  readonly slug: string;
  readonly db?: DatabaseSync | undefined;
}

export interface SkillReadResult {
  readonly ok: boolean;
  readonly error?: string | undefined;
  readonly entry?: DiscoveredSkillEntry | undefined;
  readonly content?: string | undefined;
  readonly manifest?: SkillManifest | undefined;
  readonly scope?: SkillAccessScope | undefined;
}

export interface SaveSkillForWorkerInput {
  readonly dataDir: string;
  readonly db?: DatabaseSync | undefined;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly instructionsMd: string;
  readonly allowedTools?: readonly string[] | undefined;
  readonly egressDomains?: readonly string[] | undefined;
}

export interface SkillSaveResult {
  readonly ok: boolean;
  readonly error?: string | undefined;
  readonly entry?: DiscoveredSkillEntry | undefined;
  readonly manifest?: SkillManifest | undefined;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
const MANIFEST_NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;

const FORBIDDEN_SKILL_PATTERNS: ReadonlyArray<{ readonly label: string; readonly re: RegExp }> = [
  { label: 'docker_socket_access', re: /\/var\/run\/docker\.sock/i },
  { label: 'vault_file_access', re: /vault\.enc\b/i },
  { label: 'master_key_reference', re: /\bAILORA_MASTER_KEY\b/ },
  { label: 'prototype_pollution_token', re: /\b__proto__\b/ },
  { label: 'pipe_remote_shell_exec', re: /(?:curl|wget)[^\n|]{1,120}\|\s*(?:sh|bash|zsh)\b/i },
  {
    label: 'child_process_import',
    re: /\bnode:child_process\b|\brequire\(['"]child_process['"]\)/,
  },
];

const CANONICAL_SKILL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'git_status',
  'git_diff',
  'git',
  'shell',
  'shell_job_start',
  'shell_job_poll',
  'shell_job_write',
  'shell_job_kill',
  'shell_job_list',
  'web_fetch',
  'web_search',
  'browser',
  'mcp_call',
  'mcp_list_tools',
  'spawn_subagent',
  'list_children',
  'wait_subagent',
  'collect_subagent',
  'steer_subagent',
  'cancel_subagent',
  'update_plan',
  'ask_user',
  'present_media',
  'read_library',
  'publish_to_collection',
  'workspace_checkpoint',
  'workspace_restore',
  'workspace_diff',
  'run_tests',
  'run_build',
  'package_install',
  'github',
  'read_skill',
  'save_skill',
  'finish',
]);

const MAX_SKILL_INSTRUCTIONS_CHARS = 100_000;
const MAX_SKILL_DESCRIPTION_CHARS = 300;

const DEFAULT_SYSTEM_SKILL_ALLOWED_TOOLS: readonly string[] = [
  'read',
  'glob',
  'grep',
  'write',
  'edit',
  'apply_patch',
  'finish',
];

interface SystemSkillScopeOverride {
  readonly name?: string | undefined;
  readonly allowed_tools: readonly string[];
  readonly egress_domains: readonly string[];
}

const SYSTEM_SKILL_SCOPE_OVERRIDES: Readonly<Record<string, SystemSkillScopeOverride>> = {
  'companion-avatar': {
    allowed_tools: [
      'read',
      'write',
      'edit',
      'apply_patch',
      'glob',
      'grep',
      'read_library',
      'present_media',
      'finish',
    ],
    egress_domains: [],
  },
  'interactive-app': {
    allowed_tools: [
      'read',
      'write',
      'edit',
      'apply_patch',
      'glob',
      'grep',
      'read_library',
      'browser',
      'shell',
      'run_tests',
      'run_build',
      'update_plan',
      'finish',
    ],
    egress_domains: [],
  },
};

function parseSkillFrontmatter(
  markdown: string,
  fallbackSlug: string,
): {
  readonly name: string;
  readonly description: string;
  readonly learned: boolean;
} {
  let name = fallbackSlug;
  let description = '';
  let learned = false;

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (fmMatch?.[1]) {
    const lines = fmMatch[1].split(/\r?\n/);
    for (const line of lines) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const val = m[2]!.trim().replace(/^["']|["']$/g, '');
      if (key === 'name' && val) name = val;
      if (key === 'description' && val) description = val;
      if (key === 'learned') learned = val === 'true';
    }
  }

  if (!description) {
    const body = fmMatch ? markdown.slice(fmMatch[0].length) : markdown;
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find((l) => l.length > 0);
    description = (firstLine ?? name).slice(0, 140);
  }

  return { name, description, learned };
}

function resolveSystemSkillsRoots(): string[] {
  const candidates: string[] = [];
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  for (const rel of [
    resolve(process.cwd(), 'docs', 'skills'),
    resolve(moduleDir, '..', '..', '..', '..', 'docs', 'skills'),
    resolve(moduleDir, '..', '..', 'docs', 'skills'),
  ]) {
    if (existsSync(rel) && !candidates.includes(rel)) {
      candidates.push(rel);
    }
  }
  return candidates;
}

function makeSystemSkillScope(
  slug: string,
  override?: SystemSkillScopeOverride | undefined,
): SkillAccessScope {
  return {
    slug,
    name: override?.name ?? slug,
    allowed_tools: override?.allowed_tools ?? DEFAULT_SYSTEM_SKILL_ALLOWED_TOOLS,
    egress_domains: override?.egress_domains ?? [],
    verified: true,
    custom: false,
  };
}

function scanSystemSkillSlugs(): string[] {
  const slugs = new Set<string>();
  for (const root of resolveSystemSkillsRoots()) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const slug = ent.name.trim();
      if (!SLUG_RE.test(slug)) continue;
      if (existsSync(join(root, slug, 'SKILL.md'))) slugs.add(slug);
    }
  }
  return [...slugs].sort((a, b) => a.localeCompare(b));
}

/**
 * Declared runtime scopes for bundled system playbooks. Explicit least-privilege overrides are
 * combined with `docs/skills/<slug>/SKILL.md` discovery at module load; `interactive-app` is
 * declared ahead of its bundled playbook so tooling can resolve it deterministically.
 */
export const SYSTEM_SKILL_ACCESS_SCOPES: ReadonlyMap<string, SkillAccessScope> = (() => {
  const scopes = new Map<string, SkillAccessScope>();
  for (const [slug, override] of Object.entries(SYSTEM_SKILL_SCOPE_OVERRIDES)) {
    scopes.set(slug, makeSystemSkillScope(slug, override));
  }
  for (const slug of scanSystemSkillSlugs()) {
    if (!scopes.has(slug)) {
      scopes.set(slug, makeSystemSkillScope(slug, SYSTEM_SKILL_SCOPE_OVERRIDES[slug]));
    }
  }
  return scopes;
})();

function getSystemSkillAccessScope(slug: string): SkillAccessScope {
  return (
    SYSTEM_SKILL_ACCESS_SCOPES.get(slug) ??
    makeSystemSkillScope(slug, SYSTEM_SKILL_SCOPE_OVERRIDES[slug])
  );
}

function isReservedSystemSkillSlug(slug: string): boolean {
  if (SYSTEM_SKILL_ACCESS_SCOPES.has(slug)) return true;
  return scanSystemSkillSlugs().includes(slug);
}

function scanSkillDir(
  rootDir: string,
  source: 'system' | 'custom',
  seen: Map<string, DiscoveredSkillEntry>,
): void {
  if (!existsSync(rootDir)) return;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const slug = ent.name.trim();
    if (!SLUG_RE.test(slug)) continue;
    const skillMd = join(rootDir, slug, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    try {
      const st = statSync(skillMd);
      if (!st.isFile() || st.size > 128 * 1024) continue;
      const raw = readFileSync(skillMd, 'utf8');
      const meta = parseSkillFrontmatter(raw, slug);
      seen.set(slug, {
        slug,
        name: meta.name,
        description: meta.description,
        source,
        learned: source === 'custom' ? true : meta.learned,
        filePath: skillMd,
      });
    } catch {
      // Ignore unreadable custom skill files cleanly
    }
  }
}

function readSkillStatusMap(db: DatabaseSync | undefined): Map<string, string> {
  if (!db) return new Map();
  try {
    const rows = db.prepare('SELECT slug, status FROM skill_registry').all() as Array<{
      slug: string;
      status: string;
    }>;
    return new Map(rows.map((r) => [r.slug, r.status]));
  } catch {
    return new Map();
  }
}

interface CustomSkillBundleCheck {
  readonly ok: boolean;
  readonly reason?: string | undefined;
  readonly manifest?: SkillManifest | undefined;
  readonly content?: string | undefined;
}

function verifyCustomSkillBundle(entry: DiscoveredSkillEntry): CustomSkillBundleCheck {
  if (entry.source !== 'custom') return { ok: true };
  const manifestPath = join(dirname(entry.filePath), 'manifest.json');
  if (!existsSync(manifestPath)) {
    return { ok: false, reason: 'manifest_missing' };
  }
  try {
    const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    const rawText = readFileSync(entry.filePath, 'utf8');
    const report = vetSkillBundle(rawManifest, rawText);
    if (report.vettingStatus !== 'verified' || report.findings.length > 0) {
      return {
        ok: false,
        reason: report.findings.join('; ') || 'vetting_failed',
        manifest: report.manifest,
        content: rawText,
      };
    }
    return { ok: true, manifest: report.manifest, content: rawText };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? `manifest_invalid: ${err.message}` : 'manifest_invalid',
    };
  }
}

function verifyCustomSkillOnLoad(entry: DiscoveredSkillEntry): {
  readonly ok: boolean;
  readonly reason?: string | undefined;
} {
  if (entry.source !== 'custom') return { ok: true };
  const verified = verifyCustomSkillBundle(entry);
  if (verified.ok) return { ok: true };
  return { ok: false, reason: verified.reason ?? 'vetting_failed' };
}

function quarantineSkillOnLoadFailure(
  slug: string,
  reason: string,
  db?: DatabaseSync | undefined,
): void {
  if (!db) return;
  try {
    const nowIso = new Date().toISOString();
    const res = db
      .prepare(
        `UPDATE skill_registry SET status = 'quarantined', quarantine_reason = ?, updated_at = ?
         WHERE slug = ? AND status != 'quarantined'`,
      )
      .run(`load_vetting_failed:${reason}`.slice(0, 300), nowIso, slug);
    if (res.changes > 0) {
      appendAuditLog(db, {
        actor: 'system:skill-load',
        plane: 'capabilities',
        action: 'skill.quarantined_on_load',
        targetRef: slug,
        metadata: { reason: reason.slice(0, 240) },
        timestamp: nowIso,
      });
    }
  } catch {
    // Load vetting failure must still hide the skill even if registry update is unavailable.
  }
}

function scopeFromCustomManifest(slug: string, manifest: SkillManifest): SkillAccessScope {
  return {
    slug,
    name: manifest.name,
    allowed_tools: manifest.allowed_tools,
    egress_domains: manifest.egress_domains,
    verified: manifest.vetting_status === 'verified',
    custom: true,
  };
}

/**
 * Discovers system playbooks and user-persisted workspace `custom-skills/<slug>/SKILL.md`
 * for lightweight directory indexing (`目录常驻、全文按需`). Custom bundles are re-vetted
 * against pinned `manifest.json` (sha256, explicit tools, dangerous patterns) on every load;
 * tampered bundles are quarantined and excluded. When a database handle is supplied,
 * skill_registry status also filters out quarantined/deprecated/candidate skills.
 */
export function discoverSkillCatalog(
  dataDir: string,
  db?: DatabaseSync | undefined,
): readonly DiscoveredSkillEntry[] {
  const bySlug = new Map<string, DiscoveredSkillEntry>();
  for (const sysRoot of resolveSystemSkillsRoots()) {
    scanSkillDir(sysRoot, 'system', bySlug);
  }
  const customRoot = join(dataDir, 'workspace', 'custom-skills');
  scanSkillDir(customRoot, 'custom', bySlug);
  const statuses = readSkillStatusMap(db);
  return [...bySlug.values()]
    .filter((entry) => {
      const status = statuses.get(entry.slug);
      if (status !== undefined && status !== 'active') return false;
      if (entry.source === 'custom') {
        const verified = verifyCustomSkillOnLoad(entry);
        if (!verified.ok) {
          quarantineSkillOnLoadFailure(entry.slug, verified.reason ?? 'vetting_failed', db);
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

export function formatSkillCatalogPrompt(skills: readonly DiscoveredSkillEntry[]): string {
  if (skills.length === 0) return '';
  return [
    'Available playbooks (call `read_skill({ slug })` on demand before executing matching work; persist reusable workflows with `save_skill({ slug, name, description, instructions_md, allowed_tools?, egress_domains? })`):',
    ...skills.map(
      (s) => `- \`${s.slug}\` (${s.source === 'custom' ? 'learned' : 'system'}): ${s.description}`,
    ),
  ].join('\n');
}

export function readSkillFullText(
  dataDir: string,
  slugRaw: string,
  db?: DatabaseSync | undefined,
): {
  readonly ok: boolean;
  readonly entry?: DiscoveredSkillEntry | undefined;
  readonly content?: string | undefined;
  readonly error?: string | undefined;
} {
  const slug = slugRaw.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid skill slug "${slugRaw}".` };
  }
  const status = readSkillStatusMap(db).get(slug);
  if (status === 'quarantined' || status === 'deprecated' || status === 'candidate') {
    return { ok: false, error: `Skill "${slug}" is isolated (${status}).` };
  }
  const entry = discoverSkillCatalog(dataDir, db).find((s) => s.slug === slug);
  if (!entry || !existsSync(entry.filePath)) {
    const manifestPath = join(dataDir, 'workspace', 'custom-skills', slug, 'manifest.json');
    if (existsSync(manifestPath) && db) {
      const statusAfter = readSkillStatusMap(db).get(slug);
      if (statusAfter === 'quarantined') {
        return { ok: false, error: `Skill "${slug}" is isolated (quarantined).` };
      }
    }
    return { ok: false, error: `Skill "${slug}" not found.` };
  }
  if (entry.source === 'custom') {
    const verified = verifyCustomSkillOnLoad(entry);
    if (!verified.ok) {
      quarantineSkillOnLoadFailure(slug, verified.reason ?? 'vetting_failed', db);
      return {
        ok: false,
        error: `Skill "${slug}" failed load vetting (${verified.reason ?? 'vetting_failed'}).`,
      };
    }
  }
  return {
    ok: true,
    entry,
    content: readFileSync(entry.filePath, 'utf8'),
  };
}

/**
 * Worker-facing `read_skill` runtime: validates the slug, re-vets custom bundles on load, and
 * returns the playbook content plus its declared runtime authorization scope.
 */
export function readSkillForWorker(input: ReadSkillForWorkerInput): SkillReadResult {
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid skill slug "${input.slug}".` };
  }
  const status = readSkillStatusMap(input.db).get(slug);
  if (status === 'quarantined' || status === 'deprecated' || status === 'candidate') {
    return { ok: false, error: `Skill "${slug}" is isolated (${status}).` };
  }
  const entry = discoverSkillCatalog(input.dataDir, input.db).find((s) => s.slug === slug);
  if (!entry || !existsSync(entry.filePath)) {
    const manifestPath = join(input.dataDir, 'workspace', 'custom-skills', slug, 'manifest.json');
    if (existsSync(manifestPath) && input.db) {
      const statusAfter = readSkillStatusMap(input.db).get(slug);
      if (statusAfter === 'quarantined') {
        return { ok: false, error: `Skill "${slug}" is isolated (quarantined).` };
      }
    }
    return { ok: false, error: `Skill "${slug}" not found.` };
  }
  if (entry.source === 'custom') {
    const verified = verifyCustomSkillBundle(entry);
    if (!verified.ok || !verified.manifest || verified.content === undefined) {
      const reason = verified.reason ?? 'vetting_failed';
      quarantineSkillOnLoadFailure(slug, reason, input.db);
      return { ok: false, error: `Skill "${slug}" failed load vetting (${reason}).` };
    }
    return {
      ok: true,
      entry,
      content: verified.content,
      manifest: verified.manifest,
      scope: scopeFromCustomManifest(slug, verified.manifest),
    };
  }
  let content: string;
  try {
    content = readFileSync(entry.filePath, 'utf8');
  } catch {
    return { ok: false, error: `Skill "${slug}" could not be read.` };
  }
  return {
    ok: true,
    entry,
    content,
    scope: getSystemSkillAccessScope(slug),
  };
}

/**
 * Resolves the declared authorization scope for a skill slug. Custom bundles are re-vetted on
 * load; system playbooks resolve from the declared static/scanned scope map.
 */
export function resolveSkillAccessScope(input: {
  readonly dataDir: string;
  readonly db?: DatabaseSync | undefined;
  readonly slug: string;
}): SkillAccessScope | null {
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) return null;
  const status = readSkillStatusMap(input.db).get(slug);
  if (status !== undefined && status !== 'active') return null;
  const declaredSystemScope =
    SYSTEM_SKILL_ACCESS_SCOPES.get(slug) ??
    (SYSTEM_SKILL_SCOPE_OVERRIDES[slug] ? getSystemSkillAccessScope(slug) : undefined);
  if (declaredSystemScope) return declaredSystemScope;

  const entry = discoverSkillCatalog(input.dataDir, input.db).find((s) => s.slug === slug);
  if (!entry) return null;
  if (entry.source === 'system') return getSystemSkillAccessScope(slug);

  const verified = verifyCustomSkillBundle(entry);
  if (!verified.ok || !verified.manifest) {
    quarantineSkillOnLoadFailure(slug, verified.reason ?? 'vetting_failed', input.db);
    return null;
  }
  return scopeFromCustomManifest(slug, verified.manifest);
}

/**
 * Worker-facing `save_skill` runtime: validates declared scopes, statically vets the generated
 * `SKILL.md` + manifest, persists both atomically, and upserts the active `skill_registry` row.
 */
export function saveSkillForWorker(input: SaveSkillForWorkerInput): SkillSaveResult {
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    return {
      ok: false,
      error: 'Skill slug must be 2..48 lowercase alphanumeric characters, hyphens, or underscores.',
    };
  }
  if (isReservedSystemSkillSlug(slug)) {
    return { ok: false, error: `Skill slug "${slug}" is reserved for a system playbook.` };
  }
  if (typeof input.instructionsMd !== 'string' || input.instructionsMd.trim().length === 0) {
    return { ok: false, error: 'Skill instructions_md must not be empty.' };
  }
  if (input.instructionsMd.length > MAX_SKILL_INSTRUCTIONS_CHARS) {
    return {
      ok: false,
      error: `Skill instructions_md must be at most ${MAX_SKILL_INSTRUCTIONS_CHARS} characters.`,
    };
  }
  const safeDesc = input.description
    .replace(/[\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (safeDesc.length === 0) {
    return { ok: false, error: 'Skill description must not be empty.' };
  }
  if (safeDesc.length > MAX_SKILL_DESCRIPTION_CHARS) {
    return {
      ok: false,
      error: `Skill description must be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters.`,
    };
  }

  for (const rule of FORBIDDEN_SKILL_PATTERNS) {
    if (rule.re.test(input.instructionsMd)) {
      return {
        ok: false,
        error: `Rejected unsafe skill playbook content (${rule.label}).`,
      };
    }
  }

  const rawAllowedTools = input.allowedTools === undefined ? ['read'] : input.allowedTools;
  const allowedTools = rawAllowedTools.map((t) => t.trim()).filter(Boolean);
  if (allowedTools.length === 0) {
    return {
      ok: false,
      error: 'allowed_tools must list at least one explicit tool scope (no bare "*" wildcard).',
    };
  }
  const invalidTool = allowedTools.find((t) => t === '*' || !CANONICAL_SKILL_TOOL_NAMES.has(t));
  if (invalidTool !== undefined) {
    return {
      ok: false,
      error: `allowed_tools contains unsupported or unsafe tool scope "${invalidTool}".`,
    };
  }

  const egressDomains = (input.egressDomains ?? []).map((d) => d.trim().toLowerCase());
  if (
    egressDomains.some(
      (d) =>
        d === '' || d === '*' || d.length > 253 || !/^(?!\*$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(d),
    )
  ) {
    return {
      ok: false,
      error: 'egress_domains must contain explicit hostname suffixes only (no wildcards).',
    };
  }

  const customRoot = resolve(input.dataDir, 'workspace', 'custom-skills');
  const targetDir = resolve(customRoot, slug);
  if (!targetDir.startsWith(customRoot + sep)) {
    return { ok: false, error: 'Skill path escapes workspace/custom-skills boundary.' };
  }

  const nowIso = new Date().toISOString();
  const safeName =
    input.name
      .replace(/[\r\n]/g, ' ')
      .trim()
      .slice(0, 80) || slug;
  const fullMd = [
    '---',
    `name: ${JSON.stringify(safeName)}`,
    `description: ${JSON.stringify(safeDesc)}`,
    'learned: true',
    `updated_at: ${JSON.stringify(nowIso)}`,
    '---',
    '',
    input.instructionsMd.trim(),
    '',
  ].join('\n');
  const sha256 = createHash('sha256').update(fullMd, 'utf8').digest('hex');
  const manifestName = MANIFEST_NAME_RE.test(slug) ? slug : slug.replace(/_/g, '-');
  const manifestDescription = (safeDesc.length >= 4 ? safeDesc : `${safeName} playbook`).slice(
    0,
    400,
  );
  const rawManifest = {
    schema_version: '1.0',
    name: manifestName,
    description: manifestDescription,
    version: '1.0.0',
    author: 'user',
    sha256,
    allowed_tools: allowedTools,
    egress_domains: egressDomains,
    vetting_status: 'verified',
    vetted_at: nowIso,
  };
  let report: ReturnType<typeof vetSkillBundle>;
  try {
    report = vetSkillBundle(rawManifest, fullMd);
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Skill manifest failed validation: ${err.message}`
          : 'Skill manifest failed validation.',
    };
  }
  if (report.vettingStatus !== 'verified' || report.findings.length > 0) {
    return {
      ok: false,
      error: `Skill bundle failed static vetting (${report.findings.join('; ') || 'vetting_failed'}).`,
    };
  }
  const manifest = report.manifest;

  mkdirSync(targetDir, { recursive: true });
  const targetFile = join(targetDir, 'SKILL.md');
  const manifestPath = join(targetDir, 'manifest.json');
  const suffix = randomUUID().slice(0, 8);
  const skillTmp = `${targetFile}.${suffix}.tmp`;
  const manifestTmp = `${manifestPath}.${suffix}.tmp`;
  writeFileSync(skillTmp, fullMd, 'utf8');
  writeFileSync(manifestTmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  renameSync(skillTmp, targetFile);
  renameSync(manifestTmp, manifestPath);

  const db = input.db;
  if (db) {
    withImmediateTx(db, () => {
      const existing = db.prepare('SELECT source FROM skill_registry WHERE slug = ?').get(slug) as
        { source: string } | undefined;
      if (existing?.source === 'system') return;
      db.prepare(
        `INSERT INTO skill_registry (
           slug, name, description, source, status, manifest_sha256,
           allowed_tools_json, egress_domains_json, version, score, created_at, updated_at
         ) VALUES (?, ?, ?, 'user', 'active', ?, ?, ?, ?, 1.0, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           name = excluded.name, description = excluded.description,
           status = 'active', manifest_sha256 = excluded.manifest_sha256,
           allowed_tools_json = excluded.allowed_tools_json,
           egress_domains_json = excluded.egress_domains_json,
           version = excluded.version,
           quarantine_reason = NULL, updated_at = excluded.updated_at`,
      ).run(
        slug,
        safeName,
        manifest.description,
        sha256,
        JSON.stringify(manifest.allowed_tools),
        JSON.stringify(manifest.egress_domains),
        manifest.version,
        nowIso,
        nowIso,
      );
      appendAuditLog(db, {
        actor: 'user',
        plane: 'capabilities',
        action: 'skill.saved',
        targetRef: slug,
        metadata: { manifest_sha256: sha256 },
        timestamp: nowIso,
      });
    });
  }

  const entry = discoverSkillCatalog(input.dataDir, input.db).find((s) => s.slug === slug);
  return { ok: true, entry, manifest };
}

/**
 * Runtime authorization gate for an active skill scope (system or custom).
 */
export function assertWorkerSkillAuthorized(
  scope: SkillAccessScope,
  toolScope: string,
  egressDomain?: string,
): void {
  assertSkillScopeAuthorized(scope, toolScope, egressDomain);
}

export function saveCustomSkillPlaybook(input: {
  readonly dataDir: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly instructionsMd: string;
  readonly db?: DatabaseSync | undefined;
  readonly allowedTools?: readonly string[] | undefined;
  readonly egressDomains?: readonly string[] | undefined;
}): {
  readonly ok: boolean;
  readonly slug?: string | undefined;
  readonly error?: string | undefined;
} {
  const saved = saveSkillForWorker({
    dataDir: input.dataDir,
    slug: input.slug,
    name: input.name,
    description: input.description,
    instructionsMd: input.instructionsMd,
    db: input.db,
    allowedTools: input.allowedTools,
    egressDomains: input.egressDomains,
  });
  if (!saved.ok) return { ok: false, error: saved.error };
  const slug = saved.entry?.slug ?? input.slug.trim().toLowerCase();
  return { ok: true, slug };
}

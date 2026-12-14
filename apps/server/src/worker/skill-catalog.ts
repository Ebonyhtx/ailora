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
import { vetSkillBundle } from '../capabilities/skills.js';
import { appendAuditLog, withImmediateTx } from '../db/index.js';

export interface DiscoveredSkillEntry {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly source: 'system' | 'custom';
  readonly learned: boolean;
  readonly filePath: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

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

function verifyCustomSkillOnLoad(entry: DiscoveredSkillEntry): {
  readonly ok: boolean;
  readonly reason?: string | undefined;
} {
  if (entry.source !== 'custom') return { ok: true };
  const manifestPath = join(dirname(entry.filePath), 'manifest.json');
  if (!existsSync(manifestPath)) {
    return { ok: false, reason: 'manifest_missing' };
  }
  try {
    const rawManifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    const rawText = readFileSync(entry.filePath, 'utf8');
    const report = vetSkillBundle(rawManifest, rawText);
    if (report.vettingStatus !== 'verified') {
      return { ok: false, reason: report.findings.join('; ') || 'vetting_failed' };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? `manifest_invalid: ${err.message}` : 'manifest_invalid',
    };
  }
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
    'Available playbooks (call `read({ path: "skill:<slug>" })` on demand before executing matching work; persist reusable workflows with `write({ path: "skill:<slug>", content })`):',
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
  const slug = input.slug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    return {
      ok: false,
      error: 'Skill slug must be 2..48 lowercase alphanumeric characters, hyphens, or underscores.',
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
  const safeDesc = input.description
    .replace(/[\r\n]/g, ' ')
    .trim()
    .slice(0, 200);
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

  const allowedTools = (input.allowedTools ?? ['read']).map((t) => t.trim()).filter(Boolean);
  if (
    allowedTools.length === 0 ||
    allowedTools.some((t) => t === '*' || t.length < 2 || !/^[a-zA-Z0-9._:/()-]+$/.test(t))
  ) {
    return {
      ok: false,
      error: 'allowed_tools must list explicit tool scopes (no bare "*" wildcard).',
    };
  }
  const egressDomains = (input.egressDomains ?? [])
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  if (egressDomains.some((d) => d === '*' || !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(d))) {
    return { ok: false, error: 'egress_domains must contain explicit hostname suffixes only.' };
  }

  mkdirSync(targetDir, { recursive: true });
  const targetFile = join(targetDir, 'SKILL.md');
  const tmpFile = `${targetFile}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpFile, fullMd, 'utf8');
  renameSync(tmpFile, targetFile);

  const sha256 = createHash('sha256').update(fullMd, 'utf8').digest('hex');
  const manifest = {
    schema_version: '1.0',
    name: slug,
    description: (safeDesc.length >= 4 ? safeDesc : `${safeName} playbook`).slice(0, 400),
    version: '1.0',
    author: 'user',
    sha256,
    allowed_tools: allowedTools,
    egress_domains: egressDomains,
    vetting_status: 'verified',
    vetted_at: nowIso,
  };
  const manifestPath = join(targetDir, 'manifest.json');
  const manifestTmp = `${manifestPath}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(manifestTmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  renameSync(manifestTmp, manifestPath);

  if (input.db) {
    withImmediateTx(input.db, () => {
      const existing = input
        .db!.prepare('SELECT source FROM skill_registry WHERE slug = ?')
        .get(slug) as { source: string } | undefined;
      if (existing?.source === 'system') return;
      input
        .db!.prepare(
          `INSERT INTO skill_registry (
             slug, name, description, source, status, manifest_sha256,
             allowed_tools_json, egress_domains_json, version, score, created_at, updated_at
           ) VALUES (?, ?, ?, 'user', 'active', ?, ?, ?, '1.0', 1.0, ?, ?)
           ON CONFLICT(slug) DO UPDATE SET
             name = excluded.name, description = excluded.description,
             status = 'active', manifest_sha256 = excluded.manifest_sha256,
             allowed_tools_json = excluded.allowed_tools_json,
             egress_domains_json = excluded.egress_domains_json,
             quarantine_reason = NULL, updated_at = excluded.updated_at`,
        )
        .run(
          slug,
          safeName,
          manifest.description,
          sha256,
          JSON.stringify(allowedTools),
          JSON.stringify(egressDomains),
          nowIso,
          nowIso,
        );
      appendAuditLog(input.db!, {
        actor: 'user',
        plane: 'capabilities',
        action: 'skill.saved',
        targetRef: slug,
        metadata: { manifest_sha256: sha256 },
        timestamp: nowIso,
      });
    });
  }
  return { ok: true, slug };
}

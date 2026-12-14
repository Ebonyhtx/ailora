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
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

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

/**
 * Discovers system playbooks and user-persisted workspace `custom-skills/<slug>/SKILL.md`
 * for lightweight directory indexing (`目录常驻、全文按需`).
 */
export function discoverSkillCatalog(dataDir: string): readonly DiscoveredSkillEntry[] {
  const bySlug = new Map<string, DiscoveredSkillEntry>();
  for (const sysRoot of resolveSystemSkillsRoots()) {
    scanSkillDir(sysRoot, 'system', bySlug);
  }
  const customRoot = join(dataDir, 'workspace', 'custom-skills');
  scanSkillDir(customRoot, 'custom', bySlug);
  return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

export function formatSkillCatalogPrompt(skills: readonly DiscoveredSkillEntry[]): string {
  if (skills.length === 0) return '';
  return [
    'Available playbooks (call `read_skill(slug)` on demand before executing matching work; persist reusable workflows with `save_skill`):',
    ...skills.map(
      (s) => `- \`${s.slug}\` (${s.source === 'custom' ? 'learned' : 'system'}): ${s.description}`,
    ),
  ].join('\n');
}

export function readSkillFullText(
  dataDir: string,
  slugRaw: string,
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
  const entry = discoverSkillCatalog(dataDir).find((s) => s.slug === slug);
  if (!entry || !existsSync(entry.filePath)) {
    return { ok: false, error: `Skill "${slug}" not found.` };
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

  mkdirSync(targetDir, { recursive: true });
  const targetFile = join(targetDir, 'SKILL.md');
  const tmpFile = `${targetFile}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpFile, fullMd, 'utf8');
  renameSync(tmpFile, targetFile);
  return { ok: true, slug };
}

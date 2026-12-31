import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

export type SkillSource = 'system' | 'custom';

export interface DiscoveredSkillEntry {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly source: SkillSource;
  readonly learned: boolean;
  readonly filePath: string;
  readonly manifest?: import('@ailora/protocol').SkillManifest | undefined;
}

export interface SkillAccessScope {
  readonly slug: string;
  readonly name: string;
  readonly allowed_tools: readonly string[];
  readonly egress_domains: readonly string[];
  readonly verified: boolean;
  readonly custom: boolean;
}

export interface SystemSkillScopeOverride {
  readonly name?: string | undefined;
  readonly allowed_tools: readonly string[];
  readonly egress_domains: readonly string[];
}

export const DEFAULT_SYSTEM_SKILL_ALLOWED_TOOLS: readonly string[] = [
  'read',
  'glob',
  'grep',
  'write',
  'edit',
  'apply_patch',
  'finish',
];

export const SYSTEM_SKILL_SCOPE_OVERRIDES: Readonly<Record<string, SystemSkillScopeOverride>> = {
  'companion-avatar': {
    allowed_tools: [
      'read',
      'write',
      'edit',
      'apply_patch',
      'glob',
      'grep',
      'read_library',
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
      'git',
      'workspace_checkpoint',
      'workspace_restore',
      'workspace_diff',
      'browser',
      'shell',
      'shell_job_start',
      'shell_job_poll',
      'shell_job_write',
      'shell_job_kill',
      'shell_job_list',
      'run_tests',
      'run_build',
      'update_plan',
      'finish',
    ],
    egress_domains: [],
  },
  'media-understanding': {
    allowed_tools: [
      'read',
      'write',
      'edit',
      'apply_patch',
      'glob',
      'grep',
      'read_library',
      'shell',
      'shell_job_start',
      'shell_job_poll',
      'shell_job_write',
      'shell_job_kill',
      'shell_job_list',
      'inspect_image',
      'transcribe_audio',
      'update_plan',
      'finish',
    ],
    egress_domains: [],
  },
};

export function resolveSystemSkillsRoots(): string[] {
  const candidates: string[] = [];
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  for (const rel of [
    resolve(process.cwd(), 'docs', 'skills'),
    resolve(moduleDir, '..', '..', '..', '..', 'docs', 'skills'),
    resolve(moduleDir, '..', 'docs', 'skills'),
    resolve(moduleDir, '..', '..', 'docs', 'skills'),
  ]) {
    if (existsSync(rel) && !candidates.includes(rel)) {
      candidates.push(rel);
    }
  }
  return candidates;
}

export function parseSkillFrontmatter(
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
    for (const line of fmMatch[1].split(/\r?\n/)) {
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

export function makeSystemSkillScope(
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

export function scanSystemSkillSlugs(): string[] {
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
      if (!SKILL_SLUG_RE.test(slug)) continue;
      if (existsSync(join(root, slug, 'SKILL.md'))) slugs.add(slug);
    }
  }
  return [...slugs].sort((a, b) => a.localeCompare(b));
}

export function readSystemSkillFile(
  slug: string,
): { readonly filePath: string; readonly content: string } | null {
  if (!SKILL_SLUG_RE.test(slug)) return null;
  for (const root of resolveSystemSkillsRoots()) {
    const filePath = join(root, slug, 'SKILL.md');
    if (!existsSync(filePath)) continue;
    try {
      return { filePath, content: readFileSync(filePath, 'utf8') };
    } catch {
      // try next root
    }
  }
  return null;
}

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

export function getSystemSkillAccessScope(slug: string): SkillAccessScope {
  return (
    SYSTEM_SKILL_ACCESS_SCOPES.get(slug) ??
    makeSystemSkillScope(slug, SYSTEM_SKILL_SCOPE_OVERRIDES[slug])
  );
}

export function isReservedSystemSkillSlug(slug: string): boolean {
  if (SYSTEM_SKILL_ACCESS_SCOPES.has(slug)) return true;
  return scanSystemSkillSlugs().includes(slug);
}

export function systemSkillDigest(slug: string, content: string): string {
  return createHash('sha256').update(`builtin-skill:v1:${slug}\0${content}`).digest('hex');
}

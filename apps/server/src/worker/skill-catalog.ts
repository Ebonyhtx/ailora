import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  wrapUntrustedExternalContent,
  type PluginPackageFormat,
  type SkillManifest,
  type SkillMount,
} from '@ailora/protocol';
import {
  DEFAULT_SYSTEM_SKILL_ALLOWED_TOOLS,
  SKILL_SLUG_RE,
  SYSTEM_SKILL_ACCESS_SCOPES,
  SYSTEM_SKILL_SCOPE_OVERRIDES,
  getSystemSkillAccessScope,
  isReservedSystemSkillSlug,
  makeSystemSkillScope,
  parseSkillFrontmatter,
  readSystemSkillFile,
  resolveSystemSkillsRoots,
  scanSystemSkillSlugs,
  type DiscoveredSkillEntry,
  type SkillAccessScope,
  type SkillSource,
  type SystemSkillScopeOverride,
} from '../config/builtin-skills.js';
import { assertSkillScopeAuthorized } from '../capabilities/skills.js';
import { PluginService } from '../db/plugin-store.js';

export type { DiscoveredSkillEntry, SkillAccessScope, SkillSource, SystemSkillScopeOverride };
export {
  SYSTEM_SKILL_ACCESS_SCOPES,
  SYSTEM_SKILL_SCOPE_OVERRIDES,
  DEFAULT_SYSTEM_SKILL_ALLOWED_TOOLS,
  getSystemSkillAccessScope,
  isReservedSystemSkillSlug,
  makeSystemSkillScope,
  parseSkillFrontmatter,
  resolveSystemSkillsRoots,
  scanSystemSkillSlugs,
};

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
  readonly pluginName?: string | undefined;
  readonly mountName?: string | undefined;
  readonly packageFormat?: PluginPackageFormat | undefined;
  readonly scriptFiles?: readonly string[] | undefined;
  readonly referenceFiles?: readonly string[] | undefined;
  readonly assetFiles?: readonly string[] | undefined;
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
  readonly pluginName?: string | undefined;
  readonly pendingApproval?: boolean | undefined;
}

function discoverSystemFallback(): DiscoveredSkillEntry[] {
  const out: DiscoveredSkillEntry[] = [];
  for (const slug of scanSystemSkillSlugs()) {
    const file = readSystemSkillFile(slug);
    if (!file) continue;
    const meta = parseSkillFrontmatter(file.content, slug);
    out.push({
      slug,
      name: meta.name,
      description: meta.description,
      source: 'system',
      learned: meta.learned,
      filePath: file.filePath,
    });
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Discovers usable skill components from the unified plugin store (built-in system skills
 * plus vetted/approved user plugin skills). With no database handle only bundled system
 * playbooks are visible.
 */
export function discoverSkillCatalog(
  dataDir: string,
  db?: DatabaseSync | undefined,
): readonly DiscoveredSkillEntry[] {
  if (!db) return discoverSystemFallback();
  try {
    return new PluginService(db, dataDir).discoverSkills();
  } catch {
    return discoverSystemFallback();
  }
}

/** Resolves enabled verified skill mounts for sandbox execution across runs (ADR-0122). */
export function resolveEnabledSkillMountsForWorker(
  dataDir: string,
  db?: DatabaseSync | undefined,
): readonly SkillMount[] {
  if (!db) return [];
  try {
    return new PluginService(db, dataDir).listEnabledSkillMounts();
  } catch {
    return [];
  }
}

export function formatSkillCatalogPrompt(skills: readonly DiscoveredSkillEntry[]): string {
  if (skills.length === 0) return '';
  return [
    'Available playbooks (call `read_skill({ slug })` ONLY when its description directly matches the requested deliverable; skip playbooks for CLI tools, scripts, documents, tables or data tasks that do not ask for an interactive HTML app or companion avatar; persist reusable workflows with `save_skill({ slug, name, description, instructions_md, allowed_tools?, egress_domains? })`):',
    ...skills.map((s) => {
      const description =
        s.source === 'custom'
          ? wrapUntrustedExternalContent(`plugin-skill://${s.slug}#description`, s.description, {
              maxContentChars: 300,
            })
          : s.description;
      return `- \`${s.slug}\` (${s.source === 'custom' ? 'learned' : 'system'}): ${description}`;
    }),
  ].join('\n');
}

function systemReadResult(slugRaw: string): SkillReadResult {
  const slug = slugRaw.trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid skill slug "${slugRaw}".` };
  }
  const file = readSystemSkillFile(slug);
  if (!file) return { ok: false, error: `Skill "${slug}" not found.` };
  const meta = parseSkillFrontmatter(file.content, slug);
  return {
    ok: true,
    entry: {
      slug,
      name: meta.name,
      description: meta.description,
      source: 'system',
      learned: meta.learned,
      filePath: file.filePath,
    },
    content: file.content,
    scope: getSystemSkillAccessScope(slug),
  };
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
  if (!db) return systemReadResult(slugRaw);
  try {
    const res = new PluginService(db, dataDir).readSkill(slugRaw);
    return {
      ok: res.ok,
      ...(res.entry ? { entry: res.entry } : {}),
      ...(res.content !== undefined ? { content: res.content } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  } catch {
    return systemReadResult(slugRaw);
  }
}

/**
 * Worker-facing `read_skill` runtime: resolves usable plugin skill components, re-vetting
 * snapshot integrity and dangerous patterns on every load.
 */
export function readSkillForWorker(input: ReadSkillForWorkerInput): SkillReadResult {
  if (!input.db) return systemReadResult(input.slug);
  try {
    return new PluginService(input.db, input.dataDir).readSkill(input.slug);
  } catch {
    return systemReadResult(input.slug);
  }
}

export function resolveSkillAccessScope(input: {
  readonly dataDir: string;
  readonly db?: DatabaseSync | undefined;
  readonly slug: string;
}): SkillAccessScope | null {
  const slug = input.slug.trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(slug)) return null;
  if (!input.db) {
    return readSystemSkillFile(slug) ? getSystemSkillAccessScope(slug) : null;
  }
  try {
    return new PluginService(input.db, input.dataDir).resolveSkillScope(slug);
  } catch {
    return null;
  }
}

/**
 * Worker-facing `save_skill` runtime: validates explicit scopes, vets content, and persists a
 * conversation-source plugin component. Broader-than-default scopes remain pending until an
 * out-of-band component approval is recorded.
 */
export function saveSkillForWorker(input: SaveSkillForWorkerInput): SkillSaveResult {
  if (!input.db) {
    return { ok: false, error: 'Database is required to persist skill playbooks.' };
  }
  const service = new PluginService(input.db, input.dataDir);
  const saved = service.saveConversationSkill(
    {
      slug: input.slug,
      name: input.name,
      description: input.description,
      instructionsMd: input.instructionsMd,
      ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
      ...(input.egressDomains !== undefined ? { egressDomains: input.egressDomains } : {}),
    },
    'user',
  );
  if (!saved.ok) return { ok: false, error: saved.error ?? 'Failed to save skill playbook.' };
  const slug = saved.slug ?? input.slug.trim().toLowerCase();
  const discovered = service.discoverSkills().find((s) => s.slug === slug);
  const pluginName = saved.pluginName;
  const entry: DiscoveredSkillEntry = discovered ?? {
    slug,
    name: saved.manifest?.name ?? input.name,
    description: input.description,
    source: 'custom',
    learned: true,
    filePath: pluginName
      ? join(input.dataDir, 'workspace', 'plugins', pluginName, 'skills', slug, 'SKILL.md')
      : join(input.dataDir, 'workspace', 'plugins', 'unknown', 'skills', slug, 'SKILL.md'),
  };
  return {
    ok: true,
    entry,
    ...(saved.manifest ? { manifest: saved.manifest } : {}),
    ...(pluginName ? { pluginName } : {}),
    ...(saved.pendingApproval !== undefined ? { pendingApproval: saved.pendingApproval } : {}),
  };
}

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
    ...(input.db ? { db: input.db } : {}),
    ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
    ...(input.egressDomains !== undefined ? { egressDomains: input.egressDomains } : {}),
  });
  if (!saved.ok) return { ok: false, error: saved.error };
  return { ok: true, slug: input.slug.trim().toLowerCase() };
}

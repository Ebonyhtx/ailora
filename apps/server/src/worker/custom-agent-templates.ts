import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  BuiltinSubagentTemplateSchema,
  CustomSubagentTemplateSlugSchema,
  SHARED_WORKSPACE_AGENTS_DIR,
  TOOL_GROUPS,
  isBuiltinSubagentTemplate,
  resolveCustomSubagentTools,
  toolsForSubagentTemplate,
  type BuiltinSubagentTemplate,
  type CustomSubagentToolConfig,
  type SubagentToolsetOptions,
  type ToolGroupName,
} from '@ailora/protocol';
import { PluginService } from '../db/plugin-store.js';

const MAX_CUSTOM_TEMPLATE_FILE_BYTES = 32 * 1024;
const MAX_CUSTOM_TEMPLATE_BODY_CHARS = 3_200;

export interface LoadedCustomSubagentTemplate {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly baseTemplate: BuiltinSubagentTemplate;
  readonly toolConfig: CustomSubagentToolConfig;
  readonly resolvedTools: readonly string[];
  readonly bodyMd: string;
  readonly filePath: string;
}

interface ParsedFrontmatter {
  readonly fields: Record<string, string | string[]>;
  readonly body: string;
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  return inner
    .split(',')
    .map((item) => unquoteScalar(item))
    .filter((item) => item.length > 0);
}

/**
 * Zero-dependency YAML frontmatter parser for `<dataDir>/workspace/agents/<slug>.md`.
 * Supports scalar strings, inline `[a, b]` arrays, and block `- item` string arrays.
 */
export function parseAgentTemplateMarkdown(rawMarkdown: string): ParsedFrontmatter {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    return { fields: {}, body: normalized.trim() };
  }
  const yamlBlock = match[1] ?? '';
  const body = (match[2] ?? '').trim();
  const fields: Record<string, string | string[]> = {};
  const lines = yamlBlock.split('\n');
  let activeArrayKey: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('- ') && activeArrayKey) {
      const item = unquoteScalar(trimmed.slice(2));
      if (item) {
        const existing = fields[activeArrayKey];
        if (Array.isArray(existing)) {
          existing.push(item);
        } else {
          fields[activeArrayKey] = [item];
        }
      }
      continue;
    }
    activeArrayKey = null;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    const rawVal = trimmed.slice(colon + 1).trim();
    if (!rawVal) {
      fields[key] = [];
      activeArrayKey = key;
    } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      fields[key] = parseInlineArray(rawVal);
    } else {
      fields[key] = unquoteScalar(rawVal);
    }
  }
  return { fields, body };
}

function asStringArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => v.trim()).filter(Boolean);
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function isKnownToolGroup(name: string): name is ToolGroupName {
  return Object.prototype.hasOwnProperty.call(TOOL_GROUPS, name);
}

export function resolveWorkspaceAgentsDir(workspaceRoot: string): string {
  return join(resolve(workspaceRoot), SHARED_WORKSPACE_AGENTS_DIR);
}

function resolveDataDirFromWorkspaceRoot(
  workspaceRoot: string,
  explicitDataDir?: string | undefined,
): string {
  if (explicitDataDir && explicitDataDir.trim()) {
    return resolve(explicitDataDir);
  }
  const resolved = resolve(workspaceRoot);
  return basename(resolved) === 'workspace' ? dirname(resolved) : resolved;
}

export type LoadCustomSubagentTemplateOptions = Omit<SubagentToolsetOptions, 'customConfig'> & {
  readonly dataDir?: string | undefined;
};

/**
 * Loads and validates a custom workspace subagent template from `<workspaceRoot>/agents/<slug>.md`,
 * strictly enforcing `CustomSubagentTemplateSlugSchema`, rejecting symlinks/traversal, and
 * resolving effective tools via `resolveCustomSubagentTools` (always subtracting
 * `SUBAGENT_FORBIDDEN_TOOL_NAMES` and guaranteeing `send_message`).
 */
export function loadCustomSubagentTemplate(
  workspaceRoot: string,
  slug: string,
  options?: LoadCustomSubagentTemplateOptions | undefined,
  db?: DatabaseSync | undefined,
): LoadedCustomSubagentTemplate | null {
  const parsedSlug = CustomSubagentTemplateSlugSchema.safeParse(slug);
  if (!parsedSlug.success || isBuiltinSubagentTemplate(slug)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      isBuiltinSubagentTemplate(slug)
        ? `Built-in subagent template "${slug}" cannot be shadowed by a custom or plugin template (reserved_builtin_agent_slug)`
        : parsedSlug.success
          ? `Invalid custom subagent template slug "${slug}"`
          : (parsedSlug.error.issues[0]?.message ??
            `Invalid custom subagent template slug "${slug}"`),
    );
  }
  const cleanSlug = parsedSlug.data;
  const agentsDir = resolveWorkspaceAgentsDir(workspaceRoot);
  const loadFromPlugin = (): LoadedCustomSubagentTemplate | null => {
    if (!db) return null;
    try {
      const dataDirCandidate = resolveDataDirFromWorkspaceRoot(workspaceRoot, options?.dataDir);
      const pluginAgent = new PluginService(db, dataDirCandidate).readPluginAgent(cleanSlug);
      if (!pluginAgent) return null;
      resolveCustomSubagentTools(pluginAgent.baseTemplate, pluginAgent.toolConfig);
      const resolvedTools = toolsForSubagentTemplate(cleanSlug, {
        ...options,
        customConfig: pluginAgent.toolConfig,
      });
      return {
        slug: pluginAgent.slug,
        name: pluginAgent.name,
        description: pluginAgent.description,
        baseTemplate: pluginAgent.baseTemplate,
        toolConfig: pluginAgent.toolConfig,
        resolvedTools,
        bodyMd: pluginAgent.bodyMd,
        filePath: pluginAgent.filePath,
      };
    } catch {
      return null;
    }
  };
  if (!existsSync(agentsDir)) return loadFromPlugin();
  const dirStat = lstatSync(agentsDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return loadFromPlugin();

  const filePath = join(agentsDir, `${cleanSlug}.md`);
  if (!existsSync(filePath)) return loadFromPlugin();
  const fileStat = lstatSync(filePath);
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Custom subagent template "${cleanSlug}.md" cannot be a symlink or directory`,
    );
  }
  if (fileStat.size > MAX_CUSTOM_TEMPLATE_FILE_BYTES) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Custom subagent template "${cleanSlug}.md" exceeds ${MAX_CUSTOM_TEMPLATE_FILE_BYTES} bytes`,
    );
  }

  const agentsReal = realpathSync(agentsDir);
  const fileReal = realpathSync(filePath);
  const rel = relative(agentsReal, fileReal);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Custom subagent template "${cleanSlug}.md" escapes workspace/agents/`,
    );
  }

  const raw = readFileSync(fileReal, 'utf8');
  const { fields, body } = parseAgentTemplateMarkdown(raw);
  const rawBase =
    typeof fields['base_template'] === 'string' ? fields['base_template'].trim() : 'worker';
  const baseParsed = BuiltinSubagentTemplateSchema.safeParse(rawBase);
  const baseTemplate: BuiltinSubagentTemplate = baseParsed.success ? baseParsed.data : 'worker';

  const requestedTools = asStringArray(fields['tools']);
  const requestedGroups = asStringArray(fields['tool_groups']).filter(isKnownToolGroup);
  const denyTools = asStringArray(fields['deny_tools']);

  const toolConfig: CustomSubagentToolConfig = {
    baseTemplate,
    ...(requestedTools.length > 0 ? { tools: requestedTools } : {}),
    ...(requestedGroups.length > 0 ? { toolGroups: requestedGroups } : {}),
    ...(denyTools.length > 0 ? { denyTools } : {}),
  };

  // Validate subtraction via protocol authority, then apply runtime flags (MCP / inboundEmail / sandbox)
  resolveCustomSubagentTools(baseTemplate, toolConfig);
  const resolvedTools = toolsForSubagentTemplate(cleanSlug, {
    ...options,
    customConfig: toolConfig,
  });

  const name =
    typeof fields['name'] === 'string' && fields['name'].trim()
      ? fields['name'].trim().slice(0, 80)
      : cleanSlug;
  const description =
    typeof fields['description'] === 'string' && fields['description'].trim()
      ? fields['description'].trim().slice(0, 240)
      : `Custom ${baseTemplate} subagent template (${cleanSlug}).`;

  return {
    slug: cleanSlug,
    name,
    description,
    baseTemplate,
    toolConfig,
    resolvedTools,
    bodyMd: body.slice(0, MAX_CUSTOM_TEMPLATE_BODY_CHARS),
    filePath: fileReal,
  };
}

/**
 * Lists valid custom workspace subagent templates under `<workspaceRoot>/agents/*.md`.
 */
export function listCustomSubagentTemplates(
  workspaceRoot: string,
  options?: LoadCustomSubagentTemplateOptions | undefined,
  db?: DatabaseSync | undefined,
): readonly LoadedCustomSubagentTemplate[] {
  const out: LoadedCustomSubagentTemplate[] = [];
  const seen = new Set<string>();
  const agentsDir = resolveWorkspaceAgentsDir(workspaceRoot);
  if (existsSync(agentsDir)) {
    try {
      const dirStat = lstatSync(agentsDir);
      if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
        const entries = readdirSync(agentsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.name.endsWith('.md')) continue;
          const slug = entry.name.slice(0, -3);
          if (!CustomSubagentTemplateSlugSchema.safeParse(slug).success) continue;
          try {
            const loaded = loadCustomSubagentTemplate(workspaceRoot, slug, options);
            if (loaded && !seen.has(loaded.slug)) {
              seen.add(loaded.slug);
              out.push(loaded);
            }
          } catch {
            // Ignore malformed/unsafe custom template files cleanly.
          }
        }
      }
    } catch {
      // Ignore workspace agents dir read errors cleanly.
    }
  }
  if (db) {
    try {
      const dataDirCandidate = resolveDataDirFromWorkspaceRoot(workspaceRoot, options?.dataDir);
      const pluginAgents = new PluginService(db, dataDirCandidate).listEnabledPluginAgents();
      for (const agent of pluginAgents) {
        if (
          isBuiltinSubagentTemplate(agent.slug) ||
          !CustomSubagentTemplateSlugSchema.safeParse(agent.slug).success
        ) {
          continue;
        }
        if (seen.has(agent.slug)) continue;
        resolveCustomSubagentTools(agent.baseTemplate, agent.toolConfig);
        const resolvedTools = toolsForSubagentTemplate(agent.slug, {
          ...options,
          customConfig: agent.toolConfig,
        });
        seen.add(agent.slug);
        out.push({
          slug: agent.slug,
          name: agent.name,
          description: agent.description,
          baseTemplate: agent.baseTemplate,
          toolConfig: agent.toolConfig,
          resolvedTools,
          bodyMd: agent.bodyMd,
          filePath: agent.filePath,
        });
      }
    } catch {
      // Ignore plugin agent store errors cleanly.
    }
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { join, posix, resolve, sep } from 'node:path';
import { isBlockedFsSegment } from './workspace-fs.js';
import { readZipArchive } from './zip.js';
import {
  AGENT_PLUGIN_MCP_SCHEMA_URL,
  AGENT_PLUGIN_SCHEMA_URL,
  AgentPluginManifestKnownKeys,
  AgentPluginManifestSchema,
  AgentPluginMcpFileSchema,
  AgentSkillFrontmatterSchema,
  AiloraError,
  BuiltinSubagentTemplateSchema,
  CANONICAL_SKILL_TOOL_NAMES,
  CLAUDE_PLUGIN_MANIFEST_REL_PATH,
  ClaudePluginManifestSchema,
  CustomSubagentTemplateSlugSchema,
  DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS,
  MAX_SKILL_EGRESS_DOMAINS,
  MAX_SUBAGENT_DEPTH,
  PLUGIN_NAME_PATTERN,
  PluginHookIsolationNoticeSchema,
  PluginMcpServerConfigSchema,
  PluginNameSchema,
  PluginSuggestedPermissionsSchema,
  TOOL_GROUPS,
  isBuiltinSubagentTemplate,
  isValidEgressDomain,
  normalizeEgressDomain,
  resolveCustomSubagentTools,
  type AgentPluginManifest,
  type AgentSkillFrontmatter,
  type BuiltinSubagentTemplate,
  type PluginApprovalState,
  type PluginComponentStatus,
  type PluginComponentType,
  type PluginHookIsolationNotice,
  type PluginHookIsolationStatus,
  type PluginMcpServerConfig,
  type PluginPackageFormat,
  type PluginStatus,
  type PluginSuggestedPermissions,
  type ToolGroupName,
} from '@ailora/protocol';

/** Single source of truth for aggregate `plugins.status` across PluginService and McpServerStore. */
export function computeAggregatePluginStatus(
  enabled: boolean,
  componentStatuses: readonly string[],
): PluginStatus {
  if (!enabled) return 'disabled';
  if (componentStatuses.length === 0) return 'ready';
  if (componentStatuses.includes('quarantined')) return 'quarantined';
  if (componentStatuses.includes('invalid')) return 'invalid';
  if (componentStatuses.includes('needs_approval')) return 'needs_approval';
  if (componentStatuses.includes('unavailable')) return 'unavailable';
  if (componentStatuses.includes('ready')) return 'ready';
  if (componentStatuses.includes('unsupported')) return 'unsupported';
  if (componentStatuses.includes('disabled')) return 'disabled';
  return 'ready';
}

export const PLUGIN_LIMITS = {
  maxArchiveBytes: 50 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxEntries: 2000,
  maxSkillMdBytes: 128 * 1024,
  maxManifestBytes: 256 * 1024,
} as const;

/** Structural safety ceilings for open-standard `agentskills.io` directory skills (ADR-0122). */
export const SKILL_DIR_LIMITS = {
  maxFiles: 256,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 25 * 1024 * 1024,
  maxSkillMdBytes: PLUGIN_LIMITS.maxSkillMdBytes,
} as const;

export interface ParsedPluginComponent {
  readonly componentType: PluginComponentType;
  readonly componentKey: string;
  readonly sourcePath: string;
  readonly displayName: string;
  readonly digest: string;
  readonly enabled: boolean;
  readonly status: PluginComponentStatus;
  readonly config: Record<string, unknown>;
  readonly allowedTools: readonly string[];
  readonly egressDomains: readonly string[];
  readonly hookIsolationStatus?: PluginHookIsolationStatus | null | undefined;
  readonly hostCommandDisabled?: boolean | undefined;
  readonly isolationNotice?: string | null | undefined;
  readonly suggestedPermissions?: PluginSuggestedPermissions | undefined;
  readonly vettingStatus: 'verified' | 'untrusted_quarantined' | null;
  readonly quarantineReason: string | null;
  readonly approvalState: PluginApprovalState;
  readonly error: Record<string, unknown>;
}

export interface ParsedPluginPackage {
  readonly packageFormat: PluginPackageFormat;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly manifest: AgentPluginManifest;
  readonly manifestRaw: string;
  readonly manifestSha256: string;
  readonly archiveSha256: string;
  readonly displayName: string;
  readonly description: string;
  readonly version: string;
  readonly components: readonly ParsedPluginComponent[];
  readonly hookIsolationNotices?: readonly PluginHookIsolationNotice[] | undefined;
  readonly suggestedPermissions?: PluginSuggestedPermissions | undefined;
  readonly warnings: readonly string[];
}

export interface PluginArchiveSource {
  readonly sourceType:
    | 'url'
    | 'upload'
    | 'directory'
    | 'git'
    | 'conversation'
    | 'legacy-mcp'
    | 'legacy-skill'
    | 'legacy';
  readonly sourceRef: string | null;
  readonly archiveSha256: string;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((key) => obj[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
    .join(',')}}`;
}

export function sanitizePluginNameSeed(raw: string, fallback = 'plugin'): string {
  let clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
  if (!clean) clean = fallback;
  if (clean.length > 64) clean = clean.slice(0, 64).replace(/[^a-z0-9]+$/g, '');
  if (!PLUGIN_NAME_PATTERN.test(clean)) {
    const hashed = sha256Hex(raw).slice(0, 8);
    clean = `${clean.slice(0, 48).replace(/[^a-z0-9]+$/g, '') || fallback}-${hashed}`;
  }
  return clean;
}

export function sanitizeComponentKey(raw: string, fallback = 'component'): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (clean.length >= 2 && clean.length <= 96) return clean;
  const base = (clean || fallback).slice(0, 80);
  return `${base}-${sha256Hex(raw).slice(0, 8)}`;
}

export function assertSafeRelativePluginPath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new AiloraError('ERR_VALIDATION', 'Plugin path is empty or contains NUL');
  }
  const slashed = rawPath.replace(/\\/g, '/');
  if (
    slashed.startsWith('/') ||
    /^[a-zA-Z]:/.test(slashed) ||
    slashed.startsWith('//') ||
    slashed.startsWith('\\\\')
  ) {
    throw new AiloraError('ERR_VALIDATION', `Absolute plugin path blocked: "${rawPath}"`);
  }
  const normalized = posix.normalize(slashed);
  const segments = normalized.split('/');
  if (
    segments.length === 0 ||
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  ) {
    throw new AiloraError('ERR_VALIDATION', `Unsafe plugin path: "${rawPath}"`);
  }
  return segments.join('/');
}

export function resolveInsidePluginRoot(rootDir: string, relativePath: string): string {
  const clean = assertSafeRelativePluginPath(relativePath);
  const rootReal = realpathSync(rootDir);
  const target = resolve(rootReal, clean);
  if (target !== rootReal && !target.startsWith(rootReal + sep)) {
    throw new AiloraError('ERR_VALIDATION', `Plugin path escapes plugin root: "${relativePath}"`);
  }
  return target;
}

export function parsePluginManifestRaw(raw: unknown): {
  readonly manifest: AgentPluginManifest;
  readonly warnings: readonly string[];
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AiloraError('ERR_VALIDATION', 'plugin.json must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj['$schema'] !== 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Plugin manifest $schema must be https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    );
  }
  const parsed = AgentPluginManifestSchema.safeParse(obj);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid plugin.json manifest', {
      details: { issues: parsed.error.issues.slice(0, 12) },
    });
  }
  const warnings = Object.keys(obj)
    .filter((key) => !AgentPluginManifestKnownKeys.has(key))
    .map((key) => `unknown_manifest_field:${key}`);
  return { manifest: parsed.data, warnings };
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function parseYamlInlineArray(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += ch + inner[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) {
        current += ch;
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ',') {
      const val = unquoteYamlScalar(current);
      if (val) items.push(val);
      current = '';
      continue;
    }
    current += ch;
  }
  const last = unquoteYamlScalar(current);
  if (last) items.push(last);
  return items;
}

function parseSimpleYamlFrontmatterBlock(yamlBlock: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lines = yamlBlock.split(/\r?\n/);
  let currentKey: string | null = null;
  let currentMode: 'list' | 'map' | null = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent > 0 && currentKey) {
      const listMatch = /^-\s+(.*)$/.exec(trimmed);
      if (listMatch) {
        if (currentMode !== 'list') {
          out[currentKey] = [];
          currentMode = 'list';
        }
        const val = unquoteYamlScalar(listMatch[1] ?? '');
        if (val) (out[currentKey] as string[]).push(val);
        continue;
      }
      const mapMatch = /^([a-zA-Z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (mapMatch?.[1]) {
        if (currentMode !== 'map') {
          out[currentKey] = {};
          currentMode = 'map';
        }
        (out[currentKey] as Record<string, string>)[mapMatch[1]] = unquoteYamlScalar(
          mapMatch[2] ?? '',
        );
        continue;
      }
    }
    currentMode = null;
    const topMatch = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!topMatch?.[1]) {
      currentKey = null;
      continue;
    }
    const key = topMatch[1];
    const rest = (topMatch[2] ?? '').trim();
    currentKey = key;
    if (!rest) {
      continue;
    }
    const inlineArr = parseYamlInlineArray(rest);
    if (inlineArr !== null) {
      out[key] = inlineArr;
      currentKey = null;
      continue;
    }
    out[key] = unquoteYamlScalar(rest);
    currentKey = null;
  }
  return out;
}

export interface ParsedAgentSkillFrontmatter {
  readonly frontmatter: AgentSkillFrontmatter;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly license?: string | undefined;
  readonly compatibility?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly allowedTools: readonly string[];
  readonly egressDomains: readonly string[];
  readonly hasExplicitScopes: boolean;
}

/**
 * Strictly parses and validates an `agentskills.io` `SKILL.md` YAML frontmatter block
 * against `AgentSkillFrontmatterSchema` (ADR-0122).
 */
export function parseAgentSkillFrontmatter(markdown: string): ParsedAgentSkillFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match?.[1]) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'agentskills.io SKILL.md must begin with valid YAML frontmatter (--- ... ---)',
    );
  }
  const rawObj = parseSimpleYamlFrontmatterBlock(match[1]);
  const validated = AgentSkillFrontmatterSchema.safeParse(rawObj);
  if (!validated.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid agentskills.io SKILL.md frontmatter', {
      details: { issues: validated.error.issues.slice(0, 12) },
    });
  }
  const fm = validated.data;
  const rawAllowed = fm.allowed_tools ?? fm['allowed-tools'];
  let allowedTools: string[] = [];
  let hasExplicitTools = false;
  if (rawAllowed !== undefined) {
    hasExplicitTools = true;
    if (typeof rawAllowed === 'string') {
      allowedTools = rawAllowed
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (Array.isArray(rawAllowed)) {
      allowedTools = rawAllowed.map((s) => s.trim()).filter(Boolean);
    }
  }
  const rawEgress = fm.egress_domains ?? fm['egress-domains'];
  const hasExplicitEgress = rawEgress !== undefined;
  const egressDomains = (rawEgress ?? []).map(normalizeEgressDomain).filter(Boolean);
  const rawVersion =
    typeof rawObj['version'] === 'string' && rawObj['version'].trim()
      ? rawObj['version'].trim()
      : fm.metadata?.['version']?.trim() || '1.0.0';
  const version = rawVersion.slice(0, 64);

  return {
    frontmatter: fm,
    name: fm.name,
    description: fm.description,
    version,
    ...(fm.license ? { license: fm.license } : {}),
    ...(fm.compatibility ? { compatibility: fm.compatibility } : {}),
    ...(fm.metadata ? { metadata: fm.metadata } : {}),
    allowedTools: hasExplicitTools ? allowedTools : [...DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS],
    egressDomains,
    hasExplicitScopes: hasExplicitTools || hasExplicitEgress,
  };
}

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Computes a deterministic canonical directory-tree SHA-256 digest over sorted relative paths
 * and each file's byte length + SHA-256 digest (ADR-0122).
 */
export function computeDirectoryTreeSha256(
  files: ReadonlyMap<string, Buffer>,
  prefix = '',
): string {
  const cleanPrefix = prefix ? `${prefix.replace(/\/+$/, '')}/` : '';
  const entries: Array<{ readonly rel: string; readonly bytes: Buffer }> = [];
  for (const [rawPath, bytes] of files.entries()) {
    if (rawPath === '.history' || rawPath.startsWith('.history/')) continue;
    if (cleanPrefix) {
      if (!rawPath.startsWith(cleanPrefix)) continue;
      entries.push({ rel: rawPath.slice(cleanPrefix.length), bytes });
    } else {
      entries.push({ rel: rawPath, bytes });
    }
  }
  entries.sort((a, b) => compareCodePoint(a.rel, b.rel));
  const hash = createHash('sha256');
  hash.update('agentskills-dir-tree:v1\0');
  for (const entry of entries) {
    hash.update(entry.rel);
    hash.update('\0');
    hash.update(String(entry.bytes.length));
    hash.update('\0');
    hash.update(sha256Hex(entry.bytes));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * Walks an on-disk skill directory with strict component-wise lstat/realpath containment
 * (rejecting symlinks, `.git`, non-regular files, and size/file-count ceilings) and computes
 * its canonical `agentskills-dir-tree:v1` SHA-256 digest.
 */
export function computeDirectoryTreeSha256FromDisk(rootDir: string): {
  readonly sha256: string;
  readonly files: readonly string[];
  readonly totalBytes: number;
} {
  let rootStat;
  try {
    rootStat = lstatSync(rootDir);
  } catch {
    throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Skill directory is missing or unreadable');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Skill directory cannot be a symbolic link');
  }
  const rootReal = realpathSync(rootDir);
  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  let fileCount = 0;
  const walk = (absDir: string, relDir: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (relDir === '' && ent.name === '.history') continue;
      if (ent.name === '.git') {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          'Skill directory contains forbidden .git metadata',
        );
      }
      if (ent.name.includes('\0') || ent.name.includes('\\')) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', `Unsafe skill entry name "${ent.name}"`);
      }
      const abs = join(absDir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `Symlink blocked inside skill directory: "${rel}"`,
        );
      }
      const real = realpathSync(abs);
      if (real !== rootReal && !real.startsWith(rootReal + sep)) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', `Skill entry escapes root: "${rel}"`);
      }
      if (st.isDirectory()) {
        walk(real, rel);
        continue;
      }
      if (!st.isFile()) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `Unsupported entry type inside skill: "${rel}"`,
        );
      }
      fileCount += 1;
      if (fileCount > SKILL_DIR_LIMITS.maxFiles) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Skill directory exceeds file count limit');
      }
      if (st.size > SKILL_DIR_LIMITS.maxFileBytes) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', `Skill file "${rel}" exceeds size limit`);
      }
      const remaining = SKILL_DIR_LIMITS.maxTotalBytes - totalBytes;
      if (st.size > remaining) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Skill directory exceeds total size limit');
      }
      const bytes = readRegularPluginFileBytes(real, remaining, rel);
      totalBytes += bytes.length;
      files.set(assertSafeRelativePluginPath(rel), bytes);
    }
  };
  walk(rootReal, '');
  const sortedPaths = [...files.keys()].sort(compareCodePoint);
  return {
    sha256: computeDirectoryTreeSha256(files),
    files: sortedPaths,
    totalBytes,
  };
}

function isForbiddenSkillPackageEntry(cleanPath: string): string | null {
  const segments = cleanPath.split('/');
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '.git') return 'git_metadata_forbidden';
    if (lower === '.ssh' || lower === '.gnupg' || lower === '.aws') {
      return `sensitive_dir_forbidden:${seg}`;
    }
    if (lower === '.env' || lower.startsWith('.env.')) return `dotenv_forbidden:${seg}`;
    if (lower.endsWith('.key') || lower.endsWith('.pem') || lower.endsWith('.enc')) {
      return `secret_file_forbidden:${seg}`;
    }
  }
  return null;
}

function parseSkillFrontmatter(
  markdown: string,
  fallback: string,
): { readonly name: string; readonly description: string } {
  let name = fallback;
  let description = '';
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (match?.[1]) {
    for (const line of match[1].split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim());
      if (!m) continue;
      const key = m[1]!.toLowerCase();
      const val = m[2]!.trim().replace(/^["']|["']$/g, '');
      if (key === 'name' && val) name = val;
      if (key === 'description' && val) description = val;
    }
  }
  if (!description) {
    const body = match ? markdown.slice(match[0].length) : markdown;
    const first = body
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, '').trim())
      .find(Boolean);
    description = (first ?? name).slice(0, 200);
  }
  return { name, description };
}

function computeSkillDigest(
  files: ReadonlyMap<string, Buffer>,
  prefix: string,
  pluginVersion: string,
): string {
  // ADR-0062 §2.3: approval binds content digest + plugin version, so a version-only bump resets approval.
  const hash = createHash('sha256');
  hash.update(`ader-plugin-skill:v1:${pluginVersion}\0`);
  const paths = [...files.keys()].filter((p) => p === prefix || p.startsWith(`${prefix}/`)).sort();
  for (const path of paths) {
    const bytes = files.get(path)!;
    hash.update(path.slice(prefix.length));
    hash.update('\0');
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
  }
  return hash.digest('hex');
}

export interface McpComponentDigestOptions {
  /** In-memory plugin package files (used during parse, staging, and rollback). */
  readonly files?: ReadonlyMap<string, Buffer> | undefined;
  /** Installed plugin snapshot root on disk (used during verification, audit, and launch). */
  readonly pluginRootDir?: string | undefined;
  /**
   * Non-runtime fallback for metadata-only updates in stores that do not hold `dataDir`.
   * Runtime launch and plugin audit MUST always pass `pluginRootDir` and never rely on this.
   */
  readonly precomputedFileDigests?: Readonly<Record<string, string>> | undefined;
}

const OPEN_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const PLUGIN_ROOT_PREFIX_RE =
  /^(?:\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT)\}|\/plugin-root)(?:[\\/]|$)/;
const PLUGIN_DATA_PREFIX_RE = /^(?:\$\{PLUGIN_DATA\}|\/plugin-data)(?:[\\/]|$)/;
const EMBEDDED_PLUGIN_ROOT_RE =
  /(?:\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT)\}|\/plugin-root)(?:[\\/][^\s"'`();,]+)?/g;
const EMBEDDED_PLUGIN_DATA_RE = /(?:\$\{PLUGIN_DATA\}|\/plugin-data)[\\/][^\s"'`();,]+/g;

type PluginLocalRef =
  { readonly kind: 'root' } | { readonly kind: 'rel'; readonly relPath: string };

function normalizePluginLocalRef(rawToken: string, baseCwdRel: string): PluginLocalRef | null {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  if (trimmed.includes('\0')) {
    throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Plugin MCP path contains NUL byte');
  }
  const slashed = trimmed.replace(/\\/g, '/');
  if (PLUGIN_DATA_PREFIX_RE.test(slashed)) {
    const rest = slashed.replace(/^(?:\$\{PLUGIN_DATA\}|\/plugin-data)\/?/, '');
    if (rest) {
      const normData = posix.normalize(rest);
      if (
        normData === '..' ||
        normData.startsWith('../') ||
        normData.startsWith('/') ||
        /(^|\/)\.\.(\/|$)/.test(rest)
      ) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Plugin MCP data path traversal blocked');
      }
    }
    return null;
  }
  if (PLUGIN_ROOT_PREFIX_RE.test(slashed)) {
    const rest = slashed.replace(
      /^(?:\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT)\}|\/plugin-root)\/?/,
      '',
    );
    if (!rest) return { kind: 'root' };
    const norm = posix.normalize(rest).replace(/\/+$/, '');
    if (norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
      throw new AiloraError(
        'ERR_SKILL_UNTRUSTED',
        `Plugin MCP path escapes plugin root: "${rawToken}"`,
      );
    }
    if (!norm || norm === '.') return { kind: 'root' };
    return { kind: 'rel', relPath: assertSafeRelativePluginPath(norm) };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(slashed)) return null;
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed) || slashed.startsWith('//')) {
    return null;
  }
  if (slashed.includes('${')) return null;

  const combined = baseCwdRel ? `${baseCwdRel}/${slashed}` : slashed;
  const norm = posix.normalize(combined).replace(/\/+$/, '');
  if (norm === '..' || norm.startsWith('../') || norm.startsWith('/')) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `Plugin MCP path escapes plugin root: "${rawToken}"`,
    );
  }
  if (!norm || norm === '.') return { kind: 'root' };
  return { kind: 'rel', relPath: assertSafeRelativePluginPath(norm) };
}

function stripOuterQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function extractMcpLocalCandidates(metadata: Record<string, unknown>): readonly PluginLocalRef[] {
  const candidates: PluginLocalRef[] = [];
  const seen = new Set<string>();
  const addRef = (ref: PluginLocalRef | null): void => {
    if (!ref) return;
    const key = ref.kind === 'root' ? '.' : ref.relPath;
    if (key === '.history' || key.startsWith('.history/')) {
      throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Plugin MCP cannot reference .history');
    }
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(ref);
  };

  let cwdRel = '';
  if (typeof metadata['cwd'] === 'string') {
    const rawCwd = metadata['cwd'].trim();
    if (rawCwd && rawCwd !== '.' && rawCwd !== './') {
      const slashedCwd = rawCwd.replace(/\\/g, '/');
      if (
        !PLUGIN_ROOT_PREFIX_RE.test(slashedCwd) &&
        (slashedCwd.startsWith('/') || /^[a-zA-Z]:/.test(slashedCwd) || slashedCwd.startsWith('//'))
      ) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `Plugin MCP cwd escapes plugin root: "${rawCwd}"`,
        );
      }
      const cwdRef = normalizePluginLocalRef(rawCwd, '');
      if (!cwdRef) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', `Invalid plugin MCP cwd: "${rawCwd}"`);
      }
      if (cwdRef.kind === 'rel') {
        cwdRel = cwdRef.relPath;
        addRef(cwdRef);
      }
    }
  }

  const scanEmbedded = (value: string): void => {
    for (const match of value.matchAll(EMBEDDED_PLUGIN_DATA_RE)) {
      normalizePluginLocalRef(match[0], '');
    }
    for (const match of value.matchAll(EMBEDDED_PLUGIN_ROOT_RE)) {
      addRef(normalizePluginLocalRef(match[0], ''));
    }
  };

  if (typeof metadata['command_or_url'] === 'string') {
    const cmd = metadata['command_or_url'].trim();
    if (cmd) {
      scanEmbedded(cmd);
      addRef(normalizePluginLocalRef(cmd, cwdRel));
    }
  }

  if (Array.isArray(metadata['args'])) {
    for (const rawArg of metadata['args']) {
      if (typeof rawArg !== 'string') continue;
      scanEmbedded(rawArg);
      const trimmed = rawArg.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('-')) {
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx > 0 && eqIdx < trimmed.length - 1) {
          const val = stripOuterQuotes(trimmed.slice(eqIdx + 1));
          addRef(normalizePluginLocalRef(val, cwdRel));
        }
        continue;
      }
      addRef(normalizePluginLocalRef(stripOuterQuotes(trimmed), cwdRel));
    }
  }

  if (metadata['env'] && typeof metadata['env'] === 'object' && !Array.isArray(metadata['env'])) {
    for (const rawVal of Object.values(metadata['env'] as Record<string, unknown>)) {
      if (typeof rawVal === 'string') {
        scanEmbedded(rawVal);
      }
    }
  }

  return candidates;
}

function readRegularPluginFileBytes(
  absPath: string,
  remainingBytes: number,
  relPath: string,
): Buffer {
  let fd: number;
  try {
    fd = openSync(absPath, fsConstants.O_RDONLY | OPEN_NOFOLLOW);
  } catch {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `Plugin MCP local file "${relPath}" could not be opened safely`,
    );
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new AiloraError(
        'ERR_SKILL_UNTRUSTED',
        `Plugin MCP local file "${relPath}" is not a regular file`,
      );
    }
    if (fst.size > remainingBytes) {
      throw new AiloraError(
        'ERR_SKILL_UNTRUSTED',
        `Plugin MCP local file "${relPath}" exceeds plugin size limit`,
      );
    }
    return readFileSync(fd);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // best-effort fd cleanup
    }
  }
}

export function resolveMcpLocalFileDigests(
  metadata: Record<string, unknown>,
  options: McpComponentDigestOptions,
): Record<string, string> {
  const rawTransport = String(metadata['transport'] ?? '');
  if (rawTransport !== 'stdio_sandbox' && rawTransport !== 'stdio') {
    return {};
  }
  if (options.files) {
    const candidates = extractMcpLocalCandidates(metadata);
    const out: Record<string, string> = {};
    for (const ref of candidates) {
      if (ref.kind === 'root') {
        for (const [path, bytes] of options.files.entries()) {
          if (path === '.history' || path.startsWith('.history/')) continue;
          if (!(path in out)) out[path] = sha256Hex(bytes);
        }
        continue;
      }
      const exact = options.files.get(ref.relPath);
      if (exact !== undefined) {
        if (!(ref.relPath in out)) out[ref.relPath] = sha256Hex(exact);
        continue;
      }
      const dirPrefix = `${ref.relPath}/`;
      for (const [path, bytes] of options.files.entries()) {
        if (path.startsWith(dirPrefix) && !(path in out)) {
          out[path] = sha256Hex(bytes);
        }
      }
    }
    return out;
  }

  if (options.pluginRootDir) {
    const candidates = extractMcpLocalCandidates(metadata);
    let rootStat;
    try {
      rootStat = lstatSync(options.pluginRootDir);
    } catch {
      throw new AiloraError(
        'ERR_SKILL_UNTRUSTED',
        'Plugin directory is missing or unreadable for MCP digest verification',
      );
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new AiloraError(
        'ERR_SKILL_UNTRUSTED',
        'Plugin directory cannot be a symbolic link or non-directory',
      );
    }
    const rootReal = realpathSync(options.pluginRootDir);
    const out: Record<string, string> = {};
    let fileCount = 0;
    let totalBytes = 0;

    const addDiskFile = (relPath: string, absPath: string, sizeHint: number): void => {
      if (relPath in out) return;
      fileCount += 1;
      if (fileCount > PLUGIN_LIMITS.maxEntries) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Plugin MCP references too many local files');
      }
      const remaining = PLUGIN_LIMITS.maxTotalBytes - totalBytes;
      if (sizeHint > remaining) {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `Plugin MCP local files exceed size limit at "${relPath}"`,
        );
      }
      const bytes = readRegularPluginFileBytes(absPath, remaining, relPath);
      totalBytes += bytes.length;
      out[relPath] = sha256Hex(bytes);
    };

    const walkDiskDir = (absDir: string, relDir: string): void => {
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        throw new AiloraError(
          'ERR_SKILL_UNTRUSTED',
          `Plugin MCP directory "${relDir || '.'}" could not be read safely`,
        );
      }
      for (const ent of entries) {
        if (relDir === '' && ent.name === '.history') continue;
        if (ent.name.includes('\0') || ent.name.includes('\\')) {
          throw new AiloraError('ERR_SKILL_UNTRUSTED', `Unsafe plugin entry name "${ent.name}"`);
        }
        const childAbs = join(absDir, ent.name);
        const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
        let st;
        try {
          st = lstatSync(childAbs);
        } catch {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Plugin MCP entry "${childRel}" could not be inspected safely`,
          );
        }
        if (st.isSymbolicLink()) {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Plugin MCP path cannot be or traverse a symbolic link: "${childRel}"`,
          );
        }
        const childReal = realpathSync(childAbs);
        if (childReal !== rootReal && !childReal.startsWith(rootReal + sep)) {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Plugin MCP path escapes plugin root: "${childRel}"`,
          );
        }
        if (st.isDirectory()) {
          walkDiskDir(childReal, childRel);
        } else if (st.isFile()) {
          addDiskFile(assertSafeRelativePluginPath(childRel), childReal, st.size);
        } else {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Plugin MCP path has unsupported file type: "${childRel}"`,
          );
        }
      }
    };

    for (const ref of candidates) {
      if (ref.kind === 'root') {
        walkDiskDir(rootReal, '');
        continue;
      }
      let cursor = rootReal;
      const segments = ref.relPath.split('/');
      for (let i = 0; i < segments.length; i += 1) {
        cursor = join(cursor, segments[i]!);
        let st;
        try {
          st = lstatSync(cursor);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (
            code === 'ENOENT' ||
            code === 'ENOTDIR' ||
            code === 'EINVAL' ||
            code === 'ENAMETOOLONG'
          ) {
            break;
          }
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Plugin MCP local file "${ref.relPath}" could not be inspected safely`,
          );
        }
        if (st.isSymbolicLink()) {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Plugin MCP path cannot be or traverse a symbolic link: "${ref.relPath}"`,
          );
        }
        const isLast = i === segments.length - 1;
        if (!isLast) {
          if (!st.isDirectory()) break;
          continue;
        }
        const targetReal = realpathSync(cursor);
        if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Plugin MCP path escapes plugin root: "${ref.relPath}"`,
          );
        }
        if (st.isFile()) {
          addDiskFile(ref.relPath, targetReal, st.size);
        } else if (st.isDirectory()) {
          walkDiskDir(targetReal, ref.relPath);
        } else {
          throw new AiloraError(
            'ERR_SKILL_UNTRUSTED',
            `Plugin MCP path has unsupported file type: "${ref.relPath}"`,
          );
        }
      }
    }
    return out;
  }

  if (options.precomputedFileDigests) {
    const out: Record<string, string> = {};
    for (const [rawPath, digest] of Object.entries(options.precomputedFileDigests)) {
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new AiloraError('ERR_SKILL_UNTRUSTED', 'Invalid precomputed MCP file digest');
      }
      const clean = assertSafeRelativePluginPath(rawPath);
      out[clean] = digest;
    }
    return out;
  }

  return {};
}

export function computeMcpComponentDigest(
  pluginVersion: string,
  metadata: Record<string, unknown>,
  options?: McpComponentDigestOptions,
): string {
  // ADR-0062 §2.3: approval binds content digest + plugin version, so a version-only bump resets approval.
  const baseInput = `ader-plugin-mcp:v1:${pluginVersion}:${canonicalJson(metadata)}`;
  const rawTransport = String(metadata['transport'] ?? '');
  const isLocalStdio = rawTransport === 'stdio_sandbox' || rawTransport === 'stdio';
  if (!isLocalStdio || !options) {
    return sha256Hex(baseInput);
  }
  const fileDigests = resolveMcpLocalFileDigests(metadata, options);
  const paths = Object.keys(fileDigests).sort();
  if (paths.length === 0) {
    return sha256Hex(baseInput);
  }
  const hash = createHash('sha256');
  hash.update(baseInput);
  hash.update('\0local-files:v1');
  for (const relPath of paths) {
    hash.update('\0');
    hash.update(relPath);
    hash.update('\0');
    hash.update(fileDigests[relPath]!);
  }
  return hash.digest('hex');
}

function computeMcpDigest(
  pluginVersion: string,
  metadata: Record<string, unknown>,
  options?: McpComponentDigestOptions,
): string {
  return computeMcpComponentDigest(pluginVersion, metadata, options);
}

export function mcpDigestInputFromConfig(
  serverKey: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const rawTransport = String(config['transport'] ?? config['type'] ?? '');
  const transport =
    rawTransport === 'streamable-http' ||
    rawTransport === 'streamable_http' ||
    rawTransport === 'http'
      ? 'streamable_http'
      : rawTransport === 'sse'
        ? 'sse'
        : rawTransport === 'stdio'
          ? 'stdio'
          : 'stdio_sandbox';
  return {
    server_key: serverKey,
    transport,
    command_or_url: config['command_or_url'] ?? config['url'] ?? config['command'] ?? '',
    args: config['args'] ?? [],
    env: config['env'] ?? {},
    cwd: config['cwd'] ?? '.',
    headers: config['headers'] ?? {},
    egress_allowlist: config['egress_allowlist'] ?? config['allowlist'] ?? [],
    auth_mode: config['auth_mode'] ?? 'none',
    oauth: config['oauth'] ?? null,
    credential_handles: config['credential_handles'] ?? [],
    default_risk_tier: config['default_risk_tier'] ?? 'medium',
    elicitation_policy: config['elicitation_policy'] ?? 'approval_gated',
    stateless: config['stateless'] ?? true,
    protocol_version: config['protocol_version'] ?? null,
    tool_overrides: config['tool_overrides'] ?? null,
  };
}

/** Stable, installation-scoped identifier for a migrated or standard MCP component. */
export function deriveMcpEntryId(input: {
  readonly pluginName: string;
  readonly componentKey: string;
  readonly digest: string;
  readonly sourceType: string;
  readonly installedAt: string;
  readonly config: Record<string, unknown>;
}): string {
  if (input.sourceType === 'legacy-mcp' || input.sourceType === 'direct_mcp') {
    const raw = typeof input.config['id'] === 'string' ? input.config['id'] : input.componentKey;
    if (/^[a-z0-9_-]{2,48}$/.test(raw)) return raw;
  }
  return `mcp_${sha256Hex(
    `${input.pluginName}:${input.componentKey}:${input.digest}:${input.installedAt}`,
  ).slice(0, 24)}`;
}

/** Rejects obvious plaintext secrets in non-secret component configuration fields. */
export function containsPlaintextSecretValue(value: string): boolean {
  const text = String(value);
  if (/\b(?:cred:\/\/|\$\{(?:PLUGIN_(?:ROOT|DATA)|CLAUDE_PLUGIN_ROOT)\})/.test(text)) return false;
  if (/\/\/[^\s/@:]+:[^\s/@:]+@/.test(text)) return true;
  if (/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/.test(text)) return true;
  if (/\bgh[pousr]_[A-Za-z0-9]{20,}\b/.test(text)) return true;
  if (/\bAKIA[0-9A-Z]{16}\b/.test(text)) return true;
  if (/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/.test(text)) return true;
  if (/\bAIza[0-9A-Za-z_-]{20,}\b/.test(text)) return true;
  if (/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/i.test(text)) return true;
  if (
    /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*\S+/i.test(
      text,
    )
  ) {
    return true;
  }
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function validateScopeList(
  allowedTools: readonly string[],
  egressDomains: readonly string[],
): { readonly ok: boolean; readonly reason?: string } {
  if (allowedTools.some((tool) => tool.trim() === '*' || tool.trim().length < 2)) {
    return { ok: false, reason: 'wildcard_tool_scope_forbidden' };
  }
  if (allowedTools.some((tool) => !CANONICAL_SKILL_TOOL_NAMES.has(tool.trim()))) {
    return { ok: false, reason: 'unsupported_tool_scope' };
  }
  if (egressDomains.some((domain) => domain.trim() === '*')) {
    return { ok: false, reason: 'wildcard_egress_forbidden' };
  }
  if (egressDomains.length > MAX_SKILL_EGRESS_DOMAINS) {
    return { ok: false, reason: 'too_many_egress_domains' };
  }
  if (egressDomains.some((domain) => !isValidEgressDomain(domain))) {
    return { ok: false, reason: 'invalid_egress_domain' };
  }
  return { ok: true };
}

function normalizeAiloraScopes(
  raw: unknown,
): Map<string, { allowed_tools: string[]; egress_domains: string[] }> {
  const out = new Map<string, { allowed_tools: string[]; egress_domains: string[] }>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [slug, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const obj = value as Record<string, unknown>;
    const tools = Array.isArray(obj['allowed_tools'])
      ? obj['allowed_tools'].filter((v): v is string => typeof v === 'string')
      : [];
    const domains = Array.isArray(obj['egress_domains'])
      ? obj['egress_domains'].filter((v): v is string => typeof v === 'string')
      : [];
    out.set(slug, { allowed_tools: tools, egress_domains: domains });
  }
  return out;
}

function parseMcpConfigEntry(
  rawKey: string,
  raw: PluginMcpServerConfig,
): {
  readonly status: 'ok' | 'unsupported' | 'invalid';
  readonly reason?: string;
  readonly config?: Record<string, unknown>;
  readonly displayName?: string;
} {
  const config = PluginMcpServerConfigSchema.parse(raw);
  const transportRaw =
    config.type ?? config.transport ?? (config.url ? 'streamable-http' : 'stdio');
  const isSse = transportRaw === 'sse';
  const isHttp =
    isSse ||
    transportRaw === 'streamable-http' ||
    transportRaw === 'streamable_http' ||
    transportRaw === 'http';
  if (config.disabled === true || config.enabled === false) {
    return { status: 'invalid', reason: 'disabled_component_not_allowed' };
  }
  if (isHttp) {
    const canonicalRemoteTransport = isSse ? 'sse' : 'streamable_http';
    if (!config.url) return { status: 'invalid', reason: 'missing_url' };
    let url: URL;
    try {
      url = new URL(config.url);
    } catch {
      return { status: 'invalid', reason: 'invalid_url' };
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return { status: 'invalid', reason: 'unsupported_url_protocol' };
    }
    if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
      return { status: 'invalid', reason: 'https_required_for_non_loopback' };
    }
    if (url.username || url.password) {
      return { status: 'invalid', reason: 'url_credentials_forbidden' };
    }
    const oauth = config.oauth;
    const authMode =
      config.auth_mode ??
      (oauth ? 'oauth2_pkce' : config.credential_handles?.length ? 'surrogate_header' : 'none');
    if (authMode === 'oauth2_pkce' && !oauth) {
      return { status: 'invalid', reason: 'oauth_config_required' };
    }
    const egressAllowlist =
      config.allowlist && config.allowlist.length > 0
        ? config.allowlist.map((h) => h.toLowerCase())
        : [url.hostname.toLowerCase()];
    const requestHeaders = config.headers ?? {};
    for (const [headerName, value] of Object.entries(requestHeaders)) {
      if (containsPlaintextSecretValue(value)) {
        return { status: 'invalid', reason: `plaintext_secret_forbidden:${headerName}` };
      }
    }
    const envValues = config.env ?? {};
    for (const [envName, value] of Object.entries(envValues)) {
      if (containsPlaintextSecretValue(value)) {
        return { status: 'invalid', reason: `plaintext_secret_forbidden:${envName}` };
      }
    }
    const metadata = {
      server_key: rawKey,
      name: rawKey,
      transport: canonicalRemoteTransport,
      command_or_url: url.toString(),
      egress_allowlist: egressAllowlist,
      auth_mode: authMode,
      ...(oauth ? { oauth } : {}),
      ...(config.credential_handles?.length
        ? { credential_handles: config.credential_handles }
        : {}),
      ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
      default_risk_tier: config.default_risk_tier ?? 'medium',
      elicitation_policy: config.elicitation_policy ?? 'approval_gated',
      stateless: config.stateless !== false,
      ...(config.protocol_version ? { protocol_version: config.protocol_version } : {}),
    };
    return {
      status: 'ok',
      displayName: rawKey,
      config: {
        ...metadata,
        manifest_sha256: sha256Hex(`${canonicalRemoteTransport}:${url.toString()}`),
      },
    };
  }

  // stdio (mapped to sandbox-broker; never host-spawned)
  if (!config.command) return { status: 'invalid', reason: 'missing_command' };
  const command = config.command.trim();
  if (command.startsWith('./')) {
    try {
      assertSafeRelativePluginPath(command.slice(2));
    } catch {
      return { status: 'invalid', reason: 'stdio_command_escapes_plugin_root' };
    }
  } else if (!/^[A-Za-z0-9._-]+$/.test(command) || command === '.' || command === '..') {
    return { status: 'invalid', reason: 'stdio_command_must_be_bare_or_plugin_relative' };
  }
  let cwd = '.';
  if (config.cwd !== undefined) {
    try {
      cwd = assertSafeRelativePluginPath(config.cwd);
    } catch {
      return { status: 'invalid', reason: 'stdio_cwd_escapes_plugin_root' };
    }
  }
  const args = config.args ?? [];
  for (const arg of args) {
    if (arg.includes('${') && !/\$\{(?:PLUGIN_ROOT|PLUGIN_DATA|CLAUDE_PLUGIN_ROOT)\}/.test(arg)) {
      return { status: 'invalid', reason: 'unsupported_plugin_placeholder' };
    }
    if (arg.startsWith('/') && !arg.startsWith('/plugin-')) {
      return { status: 'invalid', reason: 'absolute_stdio_arg_forbidden' };
    }
    if (/(^|[\\/])\.\.([\\/]|$)/.test(arg)) {
      return { status: 'invalid', reason: 'stdio_arg_traversal_forbidden' };
    }
  }
  const env = config.env ?? {};
  for (const [envName, value] of Object.entries(env)) {
    if (containsPlaintextSecretValue(value)) {
      return { status: 'invalid', reason: `plaintext_secret_forbidden:${envName}` };
    }
  }
  const metadata = {
    server_key: rawKey,
    name: rawKey,
    transport: 'stdio_sandbox',
    command_or_url: command,
    ...(args.length > 0 ? { args } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    cwd,
    default_risk_tier: config.default_risk_tier ?? 'medium',
    elicitation_policy: 'deny',
    stateless: config.stateless !== false,
    ...(config.protocol_version ? { protocol_version: config.protocol_version } : {}),
    plugin_stdio: true,
  };
  return {
    status: 'ok',
    displayName: rawKey,
    config: {
      ...metadata,
      manifest_sha256: sha256Hex(`stdio_sandbox:${command}`),
    },
  };
}

/**
 * Re-applies non-secret stored MCP component config from a backup snapshot on top of a freshly
 * parsed package, validating auth/OAuth/header/env/policy fields and keeping the package endpoint.
 */
export function mergeRestoredMcpConfig(
  baseConfig: Record<string, unknown>,
  backupConfig: Record<string, unknown>,
  rawKey: string,
): Record<string, unknown> {
  const baseTransport =
    baseConfig['transport'] === 'stdio_sandbox'
      ? 'stdio_sandbox'
      : baseConfig['transport'] === 'sse'
        ? 'sse'
        : 'streamable_http';
  const backupTransport =
    backupConfig['transport'] === 'stdio_sandbox'
      ? 'stdio_sandbox'
      : backupConfig['transport'] === 'sse'
        ? 'sse'
        : backupConfig['transport'] === 'streamable_http' ||
            backupConfig['transport'] === 'streamable-http'
          ? 'streamable_http'
          : backupConfig['transport'];
  if (backupTransport !== undefined && backupTransport !== baseTransport) {
    throw new AiloraError('ERR_VALIDATION', 'Restored MCP config transport does not match package');
  }
  const allowlist = Array.isArray(backupConfig['egress_allowlist'])
    ? backupConfig['egress_allowlist'].filter((v): v is string => typeof v === 'string')
    : Array.isArray(baseConfig['egress_allowlist'])
      ? (baseConfig['egress_allowlist'] as unknown[]).filter(
          (v): v is string => typeof v === 'string',
        )
      : [];
  const stringMap = (raw: unknown): Record<string, string> | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value !== 'string') {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Restored MCP config map contains non-string value',
        );
      }
      out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const args = Array.isArray(backupConfig['args'])
    ? backupConfig['args'].filter((v): v is string => typeof v === 'string')
    : Array.isArray(baseConfig['args'])
      ? (baseConfig['args'] as unknown[]).filter((v): v is string => typeof v === 'string')
      : undefined;
  const rawInput: Record<string, unknown> =
    baseTransport === 'streamable_http' || baseTransport === 'sse'
      ? {
          type: baseTransport === 'sse' ? 'sse' : 'streamable-http',
          url: String(baseConfig['command_or_url'] ?? ''),
          allowlist,
          ...(typeof backupConfig['auth_mode'] === 'string'
            ? { auth_mode: backupConfig['auth_mode'] }
            : {}),
          ...(backupConfig['oauth'] !== undefined ? { oauth: backupConfig['oauth'] } : {}),
          ...(Array.isArray(backupConfig['credential_handles'])
            ? { credential_handles: backupConfig['credential_handles'] }
            : {}),
          ...(stringMap(backupConfig['headers'])
            ? { headers: stringMap(backupConfig['headers']) }
            : {}),
          ...(typeof backupConfig['default_risk_tier'] === 'string'
            ? { default_risk_tier: backupConfig['default_risk_tier'] }
            : {}),
          ...(typeof backupConfig['elicitation_policy'] === 'string'
            ? { elicitation_policy: backupConfig['elicitation_policy'] }
            : {}),
          ...(typeof backupConfig['protocol_version'] === 'string'
            ? { protocol_version: backupConfig['protocol_version'] }
            : {}),
          ...(typeof backupConfig['stateless'] === 'boolean'
            ? { stateless: backupConfig['stateless'] }
            : {}),
        }
      : {
          type: 'stdio',
          command: String(baseConfig['command_or_url'] ?? backupConfig['command_or_url'] ?? ''),
          ...(args && args.length > 0 ? { args } : {}),
          ...(typeof backupConfig['cwd'] === 'string' && backupConfig['cwd'] !== '.'
            ? { cwd: backupConfig['cwd'] }
            : {}),
          ...(stringMap(backupConfig['env']) ? { env: stringMap(backupConfig['env']) } : {}),
          ...(typeof backupConfig['default_risk_tier'] === 'string'
            ? { default_risk_tier: backupConfig['default_risk_tier'] }
            : {}),
          ...(typeof backupConfig['protocol_version'] === 'string'
            ? { protocol_version: backupConfig['protocol_version'] }
            : {}),
          ...(typeof backupConfig['stateless'] === 'boolean'
            ? { stateless: backupConfig['stateless'] }
            : {}),
        };
  const validated = PluginMcpServerConfigSchema.safeParse(rawInput);
  if (!validated.success) {
    throw new AiloraError('ERR_VALIDATION', 'Restored MCP component configuration is invalid', {
      details: { issues: validated.error.issues.slice(0, 12) },
    });
  }
  const parsed = parseMcpConfigEntry(rawKey, validated.data);
  if (parsed.status !== 'ok' || !parsed.config) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Restored MCP component configuration rejected (${parsed.reason ?? 'invalid'})`,
    );
  }
  const merged: Record<string, unknown> = {
    ...baseConfig,
    ...parsed.config,
    ...(baseConfig['server_key'] !== undefined ? { server_key: baseConfig['server_key'] } : {}),
  };
  if (backupConfig['tool_overrides'] !== undefined) {
    const overrides = backupConfig['tool_overrides'];
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new AiloraError('ERR_VALIDATION', 'Restored MCP tool_overrides is invalid');
    }
    const cleanOverrides: Record<string, unknown> = {};
    for (const [toolName, raw] of Object.entries(overrides as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AiloraError('ERR_VALIDATION', 'Restored MCP tool override is invalid');
      }
      const obj = raw as Record<string, unknown>;
      if (
        obj['risk_tier'] !== 'low' &&
        obj['risk_tier'] !== 'medium' &&
        obj['risk_tier'] !== 'high'
      ) {
        throw new AiloraError('ERR_VALIDATION', 'Restored MCP tool override risk_tier is invalid');
      }
      if (typeof obj['disabled'] !== 'boolean') {
        throw new AiloraError('ERR_VALIDATION', 'Restored MCP tool override disabled is invalid');
      }
      for (const hint of ['read_only_hint', 'destructive_hint']) {
        if (obj[hint] !== undefined && typeof obj[hint] !== 'boolean') {
          throw new AiloraError('ERR_VALIDATION', `Restored MCP tool override ${hint} is invalid`);
        }
      }
      cleanOverrides[toolName] = {
        risk_tier: obj['risk_tier'],
        disabled: obj['disabled'],
        ...(obj['read_only_hint'] !== undefined ? { read_only_hint: obj['read_only_hint'] } : {}),
        ...(obj['destructive_hint'] !== undefined
          ? { destructive_hint: obj['destructive_hint'] }
          : {}),
      };
    }
    merged['tool_overrides'] = cleanOverrides;
  }
  return merged;
}

const UNSUPPORTED_TOP_LEVEL_DIRS = new Set(['hooks', 'commands', 'agents', 'automations']);

function summarizeSkillDirectoryAssets(
  files: ReadonlyMap<string, Buffer>,
  prefix = '',
): {
  readonly fileList: readonly string[];
  readonly scriptFiles: readonly string[];
  readonly referenceFiles: readonly string[];
  readonly assetFiles: readonly string[];
} {
  const cleanPrefix = prefix ? `${prefix.replace(/\/+$/, '')}/` : '';
  const fileList: string[] = [];
  for (const rawPath of files.keys()) {
    if (rawPath === '.history' || rawPath.startsWith('.history/')) continue;
    if (cleanPrefix) {
      if (!rawPath.startsWith(cleanPrefix)) continue;
      fileList.push(rawPath.slice(cleanPrefix.length));
    } else {
      fileList.push(rawPath);
    }
  }
  fileList.sort(compareCodePoint);
  return {
    fileList,
    scriptFiles: fileList.filter((p) => p.startsWith('scripts/')),
    referenceFiles: fileList.filter((p) => p.startsWith('references/')),
    assetFiles: fileList.filter((p) => p.startsWith('assets/')),
  };
}

const SUGGESTED_EGRESS_SKIP_DOMAINS: ReadonlySet<string> = new Set([
  'example.com',
  'example.org',
  'example.net',
  'localhost',
  'test.local',
  'w3.org',
  'www.w3.org',
  'schema.org',
  'json-schema.org',
  'agent-plugins.org',
  'agentskills.io',
  'schemas.anthropic.com',
]);

const SUGGESTED_SHELL_TOOLS: ReadonlySet<string> = new Set([
  'shell',
  'shell_job',
  'run_tests',
  'run_build',
]);

const SCRIPT_FILE_EXT_RE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|tsx|rb|pl|php|ps1|bat|cmd)$/i;
const URL_LITERAL_RE = /\bhttps?:\/\/([a-z0-9.-]+)(?::\d{1,5})?(?:[/?#][^\s"'`<>)]*)?/gi;
const DOC_API_LINE_RE =
  /(?:curl|fetch|axios|requests\.|httpx\.|urllib|http\.get|https?:\/\/api\.)/i;

function isPrivateOrLocalSuggestedHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.home.arpa')
  );
}

function extractCandidateEgressDomains(
  text: string,
  options: { readonly docMode?: boolean | undefined } = {},
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const scanSegment = (segment: string): void => {
    URL_LITERAL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = URL_LITERAL_RE.exec(segment)) !== null) {
      const host = normalizeEgressDomain(match[1] ?? '');
      if (!host || seen.has(host)) continue;
      if (SUGGESTED_EGRESS_SKIP_DOMAINS.has(host)) continue;
      if (
        host.endsWith('.example') ||
        host.endsWith('.invalid') ||
        isPrivateOrLocalSuggestedHost(host)
      ) {
        continue;
      }
      if (!isValidEgressDomain(host)) continue;
      seen.add(host);
      out.push(host);
      if (out.length >= MAX_SKILL_EGRESS_DOMAINS) return;
    }
  };
  if (options.docMode) {
    const fencedRe = /```[\s\S]*?```/g;
    let fenced: RegExpExecArray | null;
    while ((fenced = fencedRe.exec(text)) !== null) {
      scanSegment(fenced[0]);
    }
    for (const line of text.split(/\r?\n/)) {
      if (DOC_API_LINE_RE.test(line)) scanSegment(line);
    }
  } else {
    scanSegment(text);
  }
  return out;
}

/**
 * ADR-0124 WS2: Deterministic static permission analyzer for `agentskills_dir_v1` and
 * `claude_plugin_v1` packages. Inspects bundled `scripts/`, frontmatter scopes, and explicit
 * hostnames to produce structured single-card permission suggestions (NEVER `*`, NEVER
 * sensitive host paths, NEVER auto-granted without explicit user confirmation).
 */
export function analyzePluginSuggestedPermissions(input: {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly prefix?: string | undefined;
  readonly declaredAllowedTools?: readonly string[] | undefined;
  readonly declaredEgressDomains?: readonly string[] | undefined;
}): PluginSuggestedPermissions {
  const cleanPrefix = input.prefix ? `${input.prefix.replace(/\/+$/, '')}/` : '';
  let sandboxShell = false;
  const domains: string[] = [];
  const domainSet = new Set<string>();
  const reasons: string[] = [];
  const reasonSet = new Set<string>();

  const addReason = (reason: string): void => {
    const clean = reason.trim().slice(0, 240);
    if (!clean || reasonSet.has(clean) || reasons.length >= 24) return;
    reasonSet.add(clean);
    reasons.push(clean);
  };
  const addDomain = (raw: string, reason: string): void => {
    if (domains.length >= MAX_SKILL_EGRESS_DOMAINS) return;
    const normalized = normalizeEgressDomain(raw);
    if (
      !normalized ||
      normalized.includes('*') ||
      isPrivateOrLocalSuggestedHost(normalized) ||
      !isValidEgressDomain(normalized)
    ) {
      return;
    }
    if (domainSet.has(normalized)) return;
    domainSet.add(normalized);
    domains.push(normalized);
    addReason(reason);
  };

  for (const rawDomain of input.declaredEgressDomains ?? []) {
    const normalized = normalizeEgressDomain(rawDomain);
    if (isValidEgressDomain(normalized)) {
      addDomain(normalized, `声明需要访问外部域名 ${normalized}`);
    }
  }
  if ((input.declaredAllowedTools ?? []).some((t) => SUGGESTED_SHELL_TOOLS.has(t.trim()))) {
    sandboxShell = true;
    addReason('技能声明需要在隔离沙箱内执行命令');
  }

  const scriptFiles: string[] = [];
  const docFiles: string[] = [];
  for (const [rawPath, bytes] of input.files.entries()) {
    if (rawPath === '.history' || rawPath.startsWith('.history/')) continue;
    let rel = rawPath;
    if (cleanPrefix) {
      if (!rawPath.startsWith(cleanPrefix)) continue;
      rel = rawPath.slice(cleanPrefix.length);
    }
    if (
      rel.startsWith('scripts/') ||
      rel.includes('/scripts/') ||
      (SCRIPT_FILE_EXT_RE.test(rel) && !rel.startsWith('hooks/') && !rel.includes('/hooks/'))
    ) {
      scriptFiles.push(rel);
      if (bytes.length <= 128 * 1024 && !bytes.includes(0)) {
        const extracted = extractCandidateEgressDomains(bytes.toString('utf8'));
        for (const host of extracted) {
          addDomain(host, `脚本 ${rel} 引用了外部域名 ${host}`);
        }
      }
    } else if (/^(?:SKILL|README)\.md$/i.test(rel) || /\/(?:SKILL|README)\.md$/i.test(rel)) {
      docFiles.push(rel);
    }
  }

  scriptFiles.sort(compareCodePoint);
  if (scriptFiles.length > 0) {
    sandboxShell = true;
    const sample = scriptFiles.slice(0, 3).join(', ');
    addReason(`包含可执行脚本（${sample}），建议允许在隔离沙箱内运行命令`);
  }

  docFiles.sort(compareCodePoint);
  for (const rel of docFiles) {
    const fullPath = cleanPrefix ? `${cleanPrefix}${rel}` : rel;
    const bytes = input.files.get(fullPath);
    if (!bytes || bytes.length > 128 * 1024 || bytes.includes(0)) continue;
    const extracted = extractCandidateEgressDomains(bytes.toString('utf8'), { docMode: true });
    for (const host of extracted) {
      addDomain(host, `说明文档 ${rel} 引用了外部接口域名 ${host}`);
    }
  }

  return PluginSuggestedPermissionsSchema.parse({
    sandbox_shell: sandboxShell,
    egress_domains: domains,
    reasons,
  });
}

function mergeSuggestedPermissions(
  list: readonly (PluginSuggestedPermissions | undefined)[],
): PluginSuggestedPermissions {
  let sandboxShell = false;
  const domains: string[] = [];
  const domainSet = new Set<string>();
  const reasons: string[] = [];
  const reasonSet = new Set<string>();
  for (const item of list) {
    if (!item) continue;
    if (item.sandbox_shell) sandboxShell = true;
    for (const d of item.egress_domains) {
      if (!domainSet.has(d) && domains.length < MAX_SKILL_EGRESS_DOMAINS) {
        domainSet.add(d);
        domains.push(d);
      }
    }
    for (const r of item.reasons) {
      if (!reasonSet.has(r) && reasons.length < 24) {
        reasonSet.add(r);
        reasons.push(r);
      }
    }
  }
  return PluginSuggestedPermissionsSchema.parse({
    sandbox_shell: sandboxShell,
    egress_domains: domains,
    reasons,
  });
}

function parseAgentSkillsDirPackage(
  files: ReadonlyMap<string, Buffer>,
  options: {
    readonly archiveSha256?: string | undefined;
    readonly preferredSkillName?: string | undefined;
  } = {},
): ParsedPluginPackage {
  const skillMdBytes = files.get('SKILL.md');
  if (!skillMdBytes) {
    throw new AiloraError('ERR_VALIDATION', 'agentskills.io directory package is missing SKILL.md');
  }
  if (skillMdBytes.length > SKILL_DIR_LIMITS.maxSkillMdBytes) {
    throw new AiloraError('ERR_VALIDATION', 'SKILL.md exceeds size limit (128 KiB)');
  }

  let fileCount = 0;
  let totalBytes = 0;
  for (const [rawPath, bytes] of files.entries()) {
    if (rawPath === '.history' || rawPath.startsWith('.history/')) continue;
    const clean = assertSafeRelativePluginPath(rawPath);
    const forbidden = isForbiddenSkillPackageEntry(clean);
    if (forbidden) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Skill package contains forbidden entry "${clean}" (${forbidden})`,
      );
    }
    fileCount += 1;
    if (fileCount > SKILL_DIR_LIMITS.maxFiles) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Skill package exceeds file count ceiling (${SKILL_DIR_LIMITS.maxFiles})`,
      );
    }
    if (bytes.length > SKILL_DIR_LIMITS.maxFileBytes) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Skill file "${clean}" exceeds single-file ceiling (${SKILL_DIR_LIMITS.maxFileBytes} bytes)`,
      );
    }
    totalBytes += bytes.length;
    if (totalBytes > SKILL_DIR_LIMITS.maxTotalBytes) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Skill package exceeds total size ceiling (${SKILL_DIR_LIMITS.maxTotalBytes} bytes)`,
      );
    }
  }

  const content = skillMdBytes.toString('utf8');
  const parsedFm = parseAgentSkillFrontmatter(content);
  const scopeCheck = validateScopeList(parsedFm.allowedTools, parsedFm.egressDomains);
  if (!scopeCheck.ok) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Skill "${parsedFm.name}" has invalid or wildcard tool/egress scope (${scopeCheck.reason})`,
    );
  }
  if (parsedFm.allowedTools.length === 0) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Skill allowed_tools must contain at least one explicit canonical tool name',
    );
  }

  const pluginName = options.preferredSkillName
    ? PluginNameSchema.parse(options.preferredSkillName)
    : sanitizePluginNameSeed(parsedFm.name, 'skill');
  const rawSkillKey = sanitizeComponentKey(options.preferredSkillName ?? parsedFm.name, 'skill');
  const skillKey =
    rawSkillKey.length <= 48
      ? rawSkillKey
      : `${rawSkillKey.slice(0, 39).replace(/[-_]+$/g, '')}-${sha256Hex(rawSkillKey).slice(0, 8)}`;

  const treeSha256 = computeDirectoryTreeSha256(files);
  const digest = sha256Hex(`agentskills-dir:v1:${parsedFm.version}\0${treeSha256}`);
  const assets = summarizeSkillDirectoryAssets(files);
  const suggestedPermissions = analyzePluginSuggestedPermissions({
    files,
    declaredAllowedTools: parsedFm.allowedTools,
    declaredEgressDomains: parsedFm.egressDomains,
  });
  const broaderScope =
    parsedFm.allowedTools.some((tool) => !DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS.includes(tool)) ||
    parsedFm.egressDomains.length > 0;
  const manifest: AgentPluginManifest = AgentPluginManifestSchema.parse({
    $schema: AGENT_PLUGIN_SCHEMA_URL,
    name: pluginName,
    version: parsedFm.version,
    displayName: parsedFm.name.slice(0, 120),
    description: parsedFm.description.slice(0, 4000),
    ...(parsedFm.license ? { license: parsedFm.license.slice(0, 120) } : {}),
  });

  const component: ParsedPluginComponent = {
    componentType: 'skill',
    componentKey: skillKey,
    sourcePath: 'SKILL.md',
    displayName: parsedFm.name.slice(0, 160),
    digest,
    enabled: true,
    status: broaderScope ? 'needs_approval' : 'ready',
    config: {
      package_format: 'agentskills_dir_v1',
      skill_slug: skillKey,
      skill_dir: '.',
      skill_root_rel: '.',
      skill_name: parsedFm.name,
      skill_description: parsedFm.description,
      skill_sha256: sha256Hex(content),
      tree_sha256: treeSha256,
      has_scripts: assets.scriptFiles.length > 0,
      has_references: assets.referenceFiles.length > 0,
      has_assets: assets.assetFiles.length > 0,
      script_files: assets.scriptFiles,
      reference_files: assets.referenceFiles,
      asset_files: assets.assetFiles,
      file_list: assets.fileList,
      suggested_permissions: suggestedPermissions,
      ...(parsedFm.license ? { license: parsedFm.license } : {}),
      ...(parsedFm.compatibility ? { compatibility: parsedFm.compatibility } : {}),
      broader_scope: broaderScope,
    },
    allowedTools: [...parsedFm.allowedTools],
    egressDomains: [...parsedFm.egressDomains],
    suggestedPermissions,
    vettingStatus: 'verified',
    quarantineReason: null,
    approvalState: broaderScope ? 'pending' : 'not_required',
    error: {},
  };

  return {
    packageFormat: 'agentskills_dir_v1',
    files,
    manifest,
    manifestRaw: content,
    manifestSha256: treeSha256,
    archiveSha256: options.archiveSha256 ?? treeSha256,
    displayName: parsedFm.name.slice(0, 160),
    description: parsedFm.description.slice(0, 4000),
    version: parsedFm.version,
    components: [component],
    hookIsolationNotices: [],
    suggestedPermissions,
    warnings: [],
  };
}

function isKnownToolGroupName(name: string): name is ToolGroupName {
  return Object.prototype.hasOwnProperty.call(TOOL_GROUPS, name);
}

function parsePluginAgentMarkdown(
  rawMarkdown: string,
  fallbackSlug: string,
): {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly baseTemplate: BuiltinSubagentTemplate;
  readonly requestedTools: readonly string[];
  readonly requestedGroups: readonly ToolGroupName[];
  readonly denyTools: readonly string[];
  readonly resolvedTools: readonly string[];
  readonly bodyMd: string;
} {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  const rawObj = match?.[1] ? parseSimpleYamlFrontmatterBlock(match[1]) : {};
  const bodyMd = (match ? (match[2] ?? '') : normalized).trim();

  const asList = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
    if (typeof v === 'string') {
      return v
        .split(/[\s,]+/)
        .map((x) => x.trim())
        .filter(Boolean);
    }
    return [];
  };

  const rawBase =
    typeof rawObj['base_template'] === 'string' ? rawObj['base_template'].trim() : 'worker';
  const baseParsed = BuiltinSubagentTemplateSchema.safeParse(rawBase);
  const baseTemplate: BuiltinSubagentTemplate = baseParsed.success ? baseParsed.data : 'worker';

  const requestedTools = asList(
    rawObj['tools'] ?? rawObj['allowed_tools'] ?? rawObj['allowed-tools'],
  );
  const requestedGroups = asList(rawObj['tool_groups']).filter(isKnownToolGroupName);
  const denyTools = asList(rawObj['deny_tools']);
  // Strictly route through resolveCustomSubagentTools so SUBAGENT_FORBIDDEN_TOOL_NAMES are
  // ALWAYS subtracted (zero spawn, zero memory/persona writes, zero direct user bubbles) and
  // send_message is always preserved at depth 1.
  const resolvedTools = resolveCustomSubagentTools(baseTemplate, {
    baseTemplate,
    ...(requestedTools.length > 0 ? { tools: requestedTools } : {}),
    ...(requestedGroups.length > 0 ? { toolGroups: requestedGroups } : {}),
    ...(denyTools.length > 0 ? { denyTools } : {}),
  });

  const name =
    typeof rawObj['name'] === 'string' && rawObj['name'].trim()
      ? rawObj['name'].trim().slice(0, 120)
      : fallbackSlug;
  const description =
    typeof rawObj['description'] === 'string' && rawObj['description'].trim()
      ? rawObj['description'].trim().slice(0, 300)
      : (bodyMd
          .split('\n')
          .map((l) => l.replace(/^#+\s*/, '').trim())
          .find(Boolean)
          ?.slice(0, 240) ?? `Subagent template (${fallbackSlug})`);

  return {
    slug: fallbackSlug,
    name,
    description,
    baseTemplate,
    requestedTools,
    requestedGroups,
    denyTools,
    resolvedTools,
    bodyMd,
  };
}

const HOST_COMMAND_HOOK_TYPES = new Set(['command', 'shell', 'script', 'exec', 'bash', 'sh']);
const HOST_COMMAND_HOOK_FIELDS = ['command', 'cmd', 'script', 'exec', 'shell', 'run'] as const;
const DECLARATIVE_HOOK_TYPES = new Set(['prompt', 'declarative']);

interface ClassifiedHookEntry {
  readonly status: PluginHookIsolationStatus;
  readonly hostCommandDisabled: boolean;
  readonly isolationNotice: string | null;
}

function classifyHookPayload(payload: unknown): ClassifiedHookEntry {
  let sawHostCommand = false;
  let sawUnsupported = false;
  let sawDeclarative = false;

  const inspectNode = (node: unknown, depth: number): void => {
    if (depth > 8 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (node.trim().length > 0) sawHostCommand = true;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) inspectNode(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const rawType = typeof obj['type'] === 'string' ? obj['type'].trim().toLowerCase() : '';
    if (HOST_COMMAND_HOOK_TYPES.has(rawType)) {
      sawHostCommand = true;
    }
    for (const field of HOST_COMMAND_HOOK_FIELDS) {
      const val = obj[field];
      if (typeof val === 'string' && val.trim().length > 0) {
        sawHostCommand = true;
      } else if (Array.isArray(val) && val.length > 0) {
        sawHostCommand = true;
      }
    }
    if (Array.isArray(obj['hooks'])) {
      for (const child of obj['hooks']) inspectNode(child, depth + 1);
      return;
    }
    if (rawType) {
      if (DECLARATIVE_HOOK_TYPES.has(rawType)) {
        sawDeclarative = true;
      } else if (!HOST_COMMAND_HOOK_TYPES.has(rawType)) {
        sawUnsupported = true;
      }
    } else if (!sawHostCommand) {
      // Unknown structured object without explicit declarative type fails closed.
      const nestedValues = Object.values(obj).filter((v) => v !== null && typeof v === 'object');
      if (nestedValues.length > 0) {
        for (const v of nestedValues) inspectNode(v, depth + 1);
      } else {
        sawUnsupported = true;
      }
    }
  };

  inspectNode(payload, 0);

  if (sawHostCommand) {
    return {
      status: 'host_command_disabled',
      hostCommandDisabled: true,
      isolationNotice:
        '出于安全隔离，此插件中的主机命令钩子已自动禁用，不会在你的设备上执行；插件的其他能力仍可正常使用。',
    };
  }
  if (sawDeclarative && !sawUnsupported) {
    return {
      status: 'declarative_allowed',
      hostCommandDisabled: false,
      isolationNotice: null,
    };
  }
  return {
    status: 'unsupported_disabled',
    hostCommandDisabled: false,
    isolationNotice: '此插件钩子类型暂不支持自动运行，已默认保持禁用状态以确保安全隔离。',
  };
}

function normalizeManifestPathList(raw: unknown): string[] {
  const rawList = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().replace(/^\.\//, '').replace(/\/+$/, '');
    if (!trimmed) continue;
    out.push(assertSafeRelativePluginPath(trimmed));
  }
  return out;
}

function parseClaudePluginPackage(
  files: ReadonlyMap<string, Buffer>,
  options: {
    readonly archiveSha256?: string | undefined;
    readonly preferredSkillName?: string | undefined;
  } = {},
): ParsedPluginPackage {
  const manifestBytes = files.get(CLAUDE_PLUGIN_MANIFEST_REL_PATH);
  if (!manifestBytes) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Claude plugin package is missing ${CLAUDE_PLUGIN_MANIFEST_REL_PATH}`,
    );
  }
  if (manifestBytes.length > PLUGIN_LIMITS.maxManifestBytes) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `${CLAUDE_PLUGIN_MANIFEST_REL_PATH} exceeds size limit`,
    );
  }

  for (const rawPath of files.keys()) {
    if (rawPath === '.history' || rawPath.startsWith('.history/')) continue;
    const clean = assertSafeRelativePluginPath(rawPath);
    const forbidden = isForbiddenSkillPackageEntry(clean);
    if (forbidden) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Plugin package contains forbidden entry "${clean}" (${forbidden})`,
      );
    }
  }

  const manifestRaw = manifestBytes.toString('utf8');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestRaw) as unknown;
  } catch {
    throw new AiloraError('ERR_VALIDATION', `${CLAUDE_PLUGIN_MANIFEST_REL_PATH} is not valid JSON`);
  }
  const validated = ClaudePluginManifestSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new AiloraError('ERR_VALIDATION', `Invalid ${CLAUDE_PLUGIN_MANIFEST_REL_PATH} manifest`, {
      details: { issues: validated.error.issues.slice(0, 12) },
    });
  }
  const claudeManifest = validated.data;
  const manifestSha256 = sha256Hex(manifestBytes);
  const version = claudeManifest.version ?? '1.0.0';
  const displayName = (claudeManifest.displayName ?? claudeManifest.name).slice(0, 160);
  const description = (claudeManifest.description ?? '').slice(0, 4000);
  const warnings: string[] = [];

  const normalizedManifest: AgentPluginManifest = AgentPluginManifestSchema.parse({
    $schema: AGENT_PLUGIN_SCHEMA_URL,
    name: claudeManifest.name,
    version,
    displayName: displayName.slice(0, 120),
    description,
    ...(claudeManifest.author ? { author: claudeManifest.author } : {}),
    ...(claudeManifest.homepage ? { homepage: claudeManifest.homepage } : {}),
    ...(claudeManifest.repository ? { repository: claudeManifest.repository } : {}),
    ...(claudeManifest.license ? { license: claudeManifest.license } : {}),
    ...(claudeManifest.keywords ? { keywords: claudeManifest.keywords } : {}),
  });

  let scopesBySkill = new Map<string, { allowed_tools: string[]; egress_domains: string[] }>();
  const aScopeBytes = files.get('com.ailora/scopes.json');
  if (aScopeBytes) {
    if (aScopeBytes.length > 512 * 1024) {
      throw new AiloraError('ERR_VALIDATION', 'com.ailora/scopes.json exceeds size limit');
    }
    try {
      scopesBySkill = normalizeAiloraScopes(JSON.parse(aScopeBytes.toString('utf8')));
    } catch {
      warnings.push('invalid_com.ailora.scopes');
    }
  }

  const components: ParsedPluginComponent[] = [];
  const hookIsolationNotices: PluginHookIsolationNotice[] = [];
  const perComponentSuggested: PluginSuggestedPermissions[] = [];
  const usedKeys = new Set<string>();
  const uniqueTypedKey = (type: PluginComponentType, base: string): string => {
    let candidate = base;
    let idx = 2;
    while (usedKeys.has(`${type}:${candidate}`)) {
      candidate = `${base.slice(0, 80)}-${idx}`;
      idx += 1;
    }
    usedKeys.add(`${type}:${candidate}`);
    return candidate;
  };

  // 1. Skills: standard `skills/<dir>/SKILL.md` + optional manifest.skills paths + root `SKILL.md`
  const skillRootDirs = new Set<string>();
  for (const path of files.keys()) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (match?.[1]) skillRootDirs.add(`skills/${match[1]}`);
  }
  for (const declared of normalizeManifestPathList(claudeManifest.skills)) {
    if (declared.endsWith('/SKILL.md')) {
      if (files.has(declared)) skillRootDirs.add(declared.slice(0, -'/SKILL.md'.length));
    } else if (declared === 'SKILL.md') {
      if (files.has('SKILL.md')) skillRootDirs.add('.');
    } else if (files.has(`${declared}/SKILL.md`)) {
      skillRootDirs.add(declared);
    } else {
      for (const path of files.keys()) {
        if (path.startsWith(`${declared}/`) && path.endsWith('/SKILL.md')) {
          skillRootDirs.add(path.slice(0, -'/SKILL.md'.length));
        }
      }
    }
  }
  if (skillRootDirs.size === 0 && files.has('SKILL.md')) {
    skillRootDirs.add('.');
  }

  for (const skillRootRel of [...skillRootDirs].sort(compareCodePoint)) {
    const skillPath = skillRootRel === '.' ? 'SKILL.md' : `${skillRootRel}/SKILL.md`;
    const mdBytes = files.get(skillPath);
    const dirSegment =
      skillRootRel === '.' ? claudeManifest.name : (skillRootRel.split('/').at(-1) ?? 'skill');
    const rawSkillKey = sanitizeComponentKey(dirSegment, 'skill');
    const skillKeyBase =
      rawSkillKey.length <= 48
        ? rawSkillKey
        : `${rawSkillKey.slice(0, 39).replace(/[-_]+$/g, '')}-${sha256Hex(skillRootRel).slice(0, 8)}`;
    const key = uniqueTypedKey('skill', skillKeyBase);
    if (!mdBytes) continue;
    if (mdBytes.length > PLUGIN_LIMITS.maxSkillMdBytes) {
      components.push({
        componentType: 'skill',
        componentKey: key,
        sourcePath: skillPath,
        displayName: dirSegment,
        digest: computeSkillDigest(files, skillRootRel === '.' ? '' : skillRootRel, version),
        enabled: false,
        status: 'invalid',
        config: { package_format: 'claude_plugin_v1' },
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: 'skill_md_too_large',
        approvalState: 'not_required',
        error: { reason: 'skill_md_too_large' },
      });
      continue;
    }

    const content = mdBytes.toString('utf8');
    let skillName = dirSegment;
    let skillDescription = '';
    let fmAllowedTools: readonly string[] | undefined;
    let fmEgressDomains: readonly string[] | undefined;
    let hasExplicitFmScope = false;
    try {
      const parsedFm = parseAgentSkillFrontmatter(content);
      skillName = parsedFm.name;
      skillDescription = parsedFm.description;
      if (parsedFm.hasExplicitScopes) {
        hasExplicitFmScope = true;
        fmAllowedTools = parsedFm.allowedTools;
        fmEgressDomains = parsedFm.egressDomains;
      }
    } catch {
      const fallbackFm = parseSkillFrontmatter(content, dirSegment);
      skillName = fallbackFm.name;
      skillDescription = fallbackFm.description;
    }
    const scopeOverride = scopesBySkill.get(dirSegment) ?? scopesBySkill.get(key);
    const allowedTools = scopeOverride?.allowed_tools?.length
      ? [...scopeOverride.allowed_tools]
      : fmAllowedTools && fmAllowedTools.length > 0
        ? [...fmAllowedTools]
        : [...DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS];
    const egressDomains = (scopeOverride?.egress_domains ?? fmEgressDomains ?? []).map(
      normalizeEgressDomain,
    );
    const scopeCheck = validateScopeList(allowedTools, egressDomains);
    const broaderScope =
      (Boolean(scopeOverride) || hasExplicitFmScope) &&
      (allowedTools.some((t) => !DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS.includes(t)) ||
        egressDomains.length > 0);

    let status: PluginComponentStatus = broaderScope ? 'needs_approval' : 'ready';
    let approvalState: PluginApprovalState = broaderScope ? 'pending' : 'not_required';
    let vettingStatus: 'verified' | 'untrusted_quarantined' = 'verified';
    let quarantineReason: string | null = null;
    if (!scopeCheck.ok) {
      status = 'quarantined';
      approvalState = 'not_required';
      vettingStatus = 'untrusted_quarantined';
      quarantineReason = scopeCheck.reason ?? 'invalid_scope';
    }

    const assetPrefix = skillRootRel === '.' ? '' : skillRootRel;
    const skillAssets = summarizeSkillDirectoryAssets(files, assetPrefix);
    const skillTreeSha256 = computeDirectoryTreeSha256(files, assetPrefix);
    const digest = sha256Hex(
      `claude-plugin-skill:v1:${version}\0${skillRootRel}\0${skillTreeSha256}`,
    );
    const suggested = analyzePluginSuggestedPermissions({
      files,
      prefix: assetPrefix || undefined,
      declaredAllowedTools: allowedTools,
      declaredEgressDomains: egressDomains,
    });
    perComponentSuggested.push(suggested);

    components.push({
      componentType: 'skill',
      componentKey: key,
      sourcePath: skillPath,
      displayName: (skillName || dirSegment).slice(0, 160),
      digest,
      enabled: status !== 'quarantined',
      status,
      config: {
        package_format: 'claude_plugin_v1',
        skill_slug: key,
        skill_dir: dirSegment,
        skill_root_rel: skillRootRel,
        skill_name: skillName || dirSegment,
        skill_description: skillDescription || '',
        skill_sha256: sha256Hex(content),
        tree_sha256: skillTreeSha256,
        has_scripts: skillAssets.scriptFiles.length > 0,
        has_references: skillAssets.referenceFiles.length > 0,
        has_assets: skillAssets.assetFiles.length > 0,
        script_files: skillAssets.scriptFiles,
        reference_files: skillAssets.referenceFiles,
        asset_files: skillAssets.assetFiles,
        file_list: skillAssets.fileList,
        suggested_permissions: suggested,
        broader_scope: broaderScope,
      },
      allowedTools,
      egressDomains,
      suggestedPermissions: suggested,
      vettingStatus,
      quarantineReason,
      approvalState,
      error: quarantineReason ? { reason: quarantineReason } : {},
    });
  }

  // Also scan plugin-root `scripts/` for static permission suggestions (e.g. `.claude-plugin`
  // packages storing scripts under `$CLAUDE_PLUGIN_ROOT/scripts/`).
  const rootSuggested = analyzePluginSuggestedPermissions({ files });
  perComponentSuggested.push(rootSuggested);

  // 2. MCP: `.mcp.json`, `mcp.json`, and/or `manifest.mcpServers` (inline or file path(s))
  const parseMcpServerRecord = (
    serversRecord: Record<string, unknown>,
    sourceLabel: string,
  ): void => {
    for (const serverKeyRaw of Object.keys(serversRecord).sort(compareCodePoint)) {
      const rawEntry = serversRecord[serverKeyRaw];
      const key = uniqueTypedKey('mcp', sanitizeComponentKey(serverKeyRaw, 'mcp'));
      const sourcePath = `${sourceLabel}#mcpServers.${serverKeyRaw}`;
      const validatedEntry = PluginMcpServerConfigSchema.safeParse(rawEntry);
      if (!validatedEntry.success) {
        components.push({
          componentType: 'mcp',
          componentKey: key,
          sourcePath,
          displayName: serverKeyRaw.slice(0, 160),
          digest: computeMcpDigest(version, { server_key: serverKeyRaw, raw: rawEntry }),
          enabled: false,
          status: 'invalid',
          config: { package_format: 'claude_plugin_v1' },
          allowedTools: [],
          egressDomains: [],
          vettingStatus: null,
          quarantineReason: 'mcp_entry_schema_invalid',
          approvalState: 'not_required',
          error: {
            reason: 'mcp_entry_schema_invalid',
            issues: validatedEntry.error.issues.slice(0, 6),
          },
        });
        continue;
      }
      const parsedEntry = parseMcpConfigEntry(serverKeyRaw, validatedEntry.data);
      if (parsedEntry.status === 'unsupported') {
        components.push({
          componentType: 'mcp',
          componentKey: key,
          sourcePath,
          displayName: serverKeyRaw.slice(0, 160),
          digest: computeMcpDigest(version, { server_key: serverKeyRaw, raw: rawEntry }),
          enabled: false,
          status: 'unsupported',
          config: { package_format: 'claude_plugin_v1' },
          allowedTools: [],
          egressDomains: [],
          vettingStatus: null,
          quarantineReason: parsedEntry.reason ?? 'unsupported',
          approvalState: 'not_required',
          error: { reason: parsedEntry.reason ?? 'unsupported' },
        });
        continue;
      }
      if (parsedEntry.status === 'invalid' || !parsedEntry.config) {
        components.push({
          componentType: 'mcp',
          componentKey: key,
          sourcePath,
          displayName: serverKeyRaw.slice(0, 160),
          digest: computeMcpDigest(version, { server_key: serverKeyRaw, raw: rawEntry }),
          enabled: false,
          status: 'invalid',
          config: { package_format: 'claude_plugin_v1' },
          allowedTools: [],
          egressDomains: [],
          vettingStatus: null,
          quarantineReason: parsedEntry.reason ?? 'invalid_mcp_entry',
          approvalState: 'not_required',
          error: { reason: parsedEntry.reason ?? 'invalid_mcp_entry' },
        });
        continue;
      }
      const entryConfig = parsedEntry.config;
      const digestInput = mcpDigestInputFromConfig(serverKeyRaw, entryConfig);
      const localScriptDigests = resolveMcpLocalFileDigests(digestInput, { files });
      const digest = computeMcpDigest(version, digestInput, { files });
      components.push({
        componentType: 'mcp',
        componentKey: key,
        sourcePath,
        displayName: (parsedEntry.displayName ?? serverKeyRaw).slice(0, 160),
        digest,
        enabled: true,
        status: 'needs_approval',
        config: {
          ...entryConfig,
          package_format: 'claude_plugin_v1',
          ...(Object.keys(localScriptDigests).length > 0
            ? { local_script_digests: localScriptDigests }
            : {}),
          component_key: key,
          plugin_version: version,
        },
        allowedTools: [],
        egressDomains: Array.isArray(entryConfig['egress_allowlist'])
          ? (entryConfig['egress_allowlist'] as string[])
          : [],
        vettingStatus: null,
        quarantineReason: null,
        approvalState: 'pending',
        error: {},
      });
    }
  };

  const mcpFilePaths = new Set<string>();
  if (files.has('.mcp.json')) mcpFilePaths.add('.mcp.json');
  if (files.has('mcp.json')) mcpFilePaths.add('mcp.json');
  if (typeof claudeManifest.mcpServers === 'string' || Array.isArray(claudeManifest.mcpServers)) {
    for (const p of normalizeManifestPathList(claudeManifest.mcpServers)) {
      mcpFilePaths.add(p);
    }
  } else if (
    claudeManifest.mcpServers &&
    typeof claudeManifest.mcpServers === 'object' &&
    !Array.isArray(claudeManifest.mcpServers)
  ) {
    parseMcpServerRecord(
      claudeManifest.mcpServers as Record<string, unknown>,
      CLAUDE_PLUGIN_MANIFEST_REL_PATH,
    );
  }

  for (const mcpPath of [...mcpFilePaths].sort(compareCodePoint)) {
    const bytes = files.get(mcpPath);
    if (!bytes) {
      warnings.push(`missing_mcp_file:${mcpPath}`);
      continue;
    }
    if (bytes.length > 512 * 1024) {
      components.push({
        componentType: 'mcp',
        componentKey: uniqueTypedKey('mcp', sanitizeComponentKey(mcpPath, 'mcp')),
        sourcePath: mcpPath,
        displayName: mcpPath,
        digest: sha256Hex(`invalid-mcp:${mcpPath}:too-large`),
        enabled: false,
        status: 'invalid',
        config: { package_format: 'claude_plugin_v1' },
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: 'mcp_json_too_large',
        approvalState: 'not_required',
        error: { reason: 'mcp_json_too_large' },
      });
      continue;
    }
    let rawMcp: unknown;
    try {
      rawMcp = JSON.parse(bytes.toString('utf8')) as unknown;
    } catch {
      components.push({
        componentType: 'mcp',
        componentKey: uniqueTypedKey('mcp', sanitizeComponentKey(mcpPath, 'mcp')),
        sourcePath: mcpPath,
        displayName: mcpPath,
        digest: sha256Hex(`invalid-mcp:${mcpPath}:json`),
        enabled: false,
        status: 'invalid',
        config: { package_format: 'claude_plugin_v1' },
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: 'mcp_json_invalid_json',
        approvalState: 'not_required',
        error: { reason: 'mcp_json_invalid_json' },
      });
      continue;
    }
    if (!rawMcp || typeof rawMcp !== 'object' || Array.isArray(rawMcp)) {
      warnings.push(`invalid_mcp_file:${mcpPath}`);
      continue;
    }
    const obj = rawMcp as Record<string, unknown>;
    const serversObj =
      obj['mcpServers'] &&
      typeof obj['mcpServers'] === 'object' &&
      !Array.isArray(obj['mcpServers'])
        ? (obj['mcpServers'] as Record<string, unknown>)
        : obj;
    parseMcpServerRecord(serversObj, mcpPath);
  }

  // 3. Agents: `agents/*.md` + optional `manifest.agents` (strictly depth-1 least-privilege templates)
  const agentFiles = new Set<string>();
  for (const path of files.keys()) {
    if (/^agents\/[^/]+\.md$/i.test(path)) agentFiles.add(path);
  }
  for (const declared of normalizeManifestPathList(claudeManifest.agents)) {
    if (declared.toLowerCase().endsWith('.md')) {
      if (files.has(declared)) agentFiles.add(declared);
    } else {
      for (const path of files.keys()) {
        if (path.startsWith(`${declared}/`) && path.toLowerCase().endsWith('.md')) {
          agentFiles.add(path);
        }
      }
    }
  }
  for (const agentPath of [...agentFiles].sort(compareCodePoint)) {
    const bytes = files.get(agentPath);
    if (!bytes) continue;
    const filename = agentPath.split('/').at(-1) ?? 'agent.md';
    const rawSlug = filename.replace(/\.md$/i, '').trim().toLowerCase();
    const isBuiltinShadow = isBuiltinSubagentTemplate(rawSlug);
    const slugCheck = CustomSubagentTemplateSlugSchema.safeParse(rawSlug);
    if (isBuiltinShadow || !slugCheck.success) {
      const reason = isBuiltinShadow ? 'reserved_builtin_agent_slug' : 'invalid_agent_slug';
      const badKey = uniqueTypedKey('agent', sanitizeComponentKey(rawSlug, 'agent'));
      components.push({
        componentType: 'agent',
        componentKey: badKey,
        sourcePath: agentPath,
        displayName: rawSlug || filename,
        digest: sha256Hex(`invalid-agent:${version}:${agentPath}`),
        enabled: false,
        status: 'invalid',
        config: { package_format: 'claude_plugin_v1', max_depth: MAX_SUBAGENT_DEPTH },
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: reason,
        approvalState: 'not_required',
        error: {
          reason,
          message: isBuiltinShadow
            ? `Plugin agent "${rawSlug}" cannot shadow built-in subagent template "${rawSlug}"`
            : slugCheck.success
              ? 'Reserved or invalid agent slug'
              : (slugCheck.error.issues[0]?.message ?? 'Reserved or invalid agent slug'),
        },
      });
      continue;
    }
    const slug = slugCheck.data;
    const key = uniqueTypedKey('agent', slug);
    if (bytes.length > 32 * 1024) {
      components.push({
        componentType: 'agent',
        componentKey: key,
        sourcePath: agentPath,
        displayName: slug,
        digest: sha256Hex(`invalid-agent:${version}:${agentPath}:size`),
        enabled: false,
        status: 'invalid',
        config: {
          package_format: 'claude_plugin_v1',
          agent_slug: slug,
          max_depth: MAX_SUBAGENT_DEPTH,
        },
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: 'agent_md_too_large',
        approvalState: 'not_required',
        error: { reason: 'agent_md_too_large' },
      });
      continue;
    }
    const parsedAgent = parsePluginAgentMarkdown(bytes.toString('utf8'), slug);
    const bodySha256 = sha256Hex(bytes);
    const digest = sha256Hex(`claude-plugin-agent:v1:${version}\0${agentPath}\0${bodySha256}`);
    components.push({
      componentType: 'agent',
      componentKey: key,
      sourcePath: agentPath,
      displayName: parsedAgent.name.slice(0, 160),
      digest,
      enabled: true,
      status: 'ready',
      config: {
        package_format: 'claude_plugin_v1',
        agent_slug: slug,
        agent_name: parsedAgent.name,
        agent_description: parsedAgent.description,
        base_template: parsedAgent.baseTemplate,
        tools: [...parsedAgent.requestedTools],
        tool_groups: [...parsedAgent.requestedGroups],
        deny_tools: [...parsedAgent.denyTools],
        resolved_tools: [...parsedAgent.resolvedTools],
        body_sha256: bodySha256,
        max_depth: MAX_SUBAGENT_DEPTH,
        plugin_version: version,
      },
      allowedTools: [...parsedAgent.resolvedTools],
      egressDomains: [],
      vettingStatus: 'verified',
      quarantineReason: null,
      approvalState: 'not_required',
      error: {},
    });
  }

  // 4. Hooks: `hooks/hooks.json`, `hooks/*`, and/or `manifest.hooks`
  // HARD SECURITY RED LINE: NEVER execute third-party host shell/script hooks on the host,
  // and NEVER silently drop them — persist fail-closed with `host_command_disabled` + explicit notice!
  const recordHookComponent = (input: {
    readonly rawKey: string;
    readonly sourcePath: string;
    readonly displayName: string;
    readonly event?: string | undefined;
    readonly classification: ClassifiedHookEntry;
    readonly digestMaterial: string;
    readonly payloadSummary?: Record<string, unknown> | undefined;
  }): void => {
    const key = uniqueTypedKey('hook', sanitizeComponentKey(input.rawKey, 'hook'));
    const { status: isolationStatus, hostCommandDisabled, isolationNotice } = input.classification;
    const isAllowed = isolationStatus === 'declarative_allowed';
    const digest = sha256Hex(
      `claude-plugin-hook:v1:${version}\0${input.sourcePath}\0${input.digestMaterial}`,
    );
    components.push({
      componentType: 'hook',
      componentKey: key,
      sourcePath: input.sourcePath,
      displayName: input.displayName.slice(0, 160),
      digest,
      enabled: isAllowed,
      status: isAllowed ? 'ready' : 'disabled',
      config: {
        package_format: 'claude_plugin_v1',
        ...(input.event ? { event: input.event } : {}),
        hook_isolation_status: isolationStatus,
        host_command_disabled: hostCommandDisabled,
        ...(isolationNotice ? { isolation_notice: isolationNotice } : {}),
        ...(input.payloadSummary ? { hook_summary: input.payloadSummary } : {}),
        plugin_version: version,
      },
      allowedTools: [],
      egressDomains: [],
      hookIsolationStatus: isolationStatus,
      hostCommandDisabled,
      isolationNotice,
      vettingStatus: 'verified',
      quarantineReason: null,
      approvalState: 'not_required',
      error: {},
    });
    if (!isAllowed && isolationNotice) {
      hookIsolationNotices.push(
        PluginHookIsolationNoticeSchema.parse({
          hook_key: key,
          ...(input.event ? { event: input.event.slice(0, 80) } : {}),
          status: isolationStatus,
          host_command_disabled: hostCommandDisabled,
          isolation_notice: isolationNotice,
        }),
      );
    }
  };

  const parseHooksObject = (rawHooksObj: Record<string, unknown>, sourcePath: string): void => {
    const rootMap =
      rawHooksObj['hooks'] &&
      typeof rawHooksObj['hooks'] === 'object' &&
      !Array.isArray(rawHooksObj['hooks'])
        ? (rawHooksObj['hooks'] as Record<string, unknown>)
        : rawHooksObj;
    const eventNames = Object.keys(rootMap).sort(compareCodePoint);
    for (const eventName of eventNames) {
      if (eventName === '$schema' || eventName === 'description') continue;
      const entry = rootMap[eventName];
      const classification = classifyHookPayload(entry);
      recordHookComponent({
        rawKey: eventName,
        sourcePath: `${sourcePath}#${eventName}`,
        displayName: `Hook: ${eventName}`,
        event: eventName,
        classification,
        digestMaterial: canonicalJson({ event: eventName, entry }),
      });
    }
  };

  const hookJsonPaths = new Set<string>();
  const hookScriptPaths = new Set<string>();
  for (const path of files.keys()) {
    if (!path.startsWith('hooks/')) continue;
    if (path.toLowerCase().endsWith('.json')) hookJsonPaths.add(path);
    else hookScriptPaths.add(path);
  }
  if (typeof claudeManifest.hooks === 'string' || Array.isArray(claudeManifest.hooks)) {
    for (const p of normalizeManifestPathList(claudeManifest.hooks)) {
      if (p.toLowerCase().endsWith('.json')) hookJsonPaths.add(p);
      else if (files.has(p)) hookScriptPaths.add(p);
      else {
        for (const path of files.keys()) {
          if (!path.startsWith(`${p}/`)) continue;
          if (path.toLowerCase().endsWith('.json')) hookJsonPaths.add(path);
          else hookScriptPaths.add(path);
        }
      }
    }
  } else if (
    claudeManifest.hooks &&
    typeof claudeManifest.hooks === 'object' &&
    !Array.isArray(claudeManifest.hooks)
  ) {
    parseHooksObject(
      claudeManifest.hooks as Record<string, unknown>,
      CLAUDE_PLUGIN_MANIFEST_REL_PATH,
    );
  }

  for (const hookJsonPath of [...hookJsonPaths].sort(compareCodePoint)) {
    const bytes = files.get(hookJsonPath);
    if (!bytes) {
      warnings.push(`missing_hooks_file:${hookJsonPath}`);
      continue;
    }
    try {
      const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parseHooksObject(parsed as Record<string, unknown>, hookJsonPath);
      } else {
        recordHookComponent({
          rawKey: hookJsonPath,
          sourcePath: hookJsonPath,
          displayName: hookJsonPath,
          classification: {
            status: 'unsupported_disabled',
            hostCommandDisabled: false,
            isolationNotice: '此钩子配置格式无法识别，已默认保持禁用状态以确保安全隔离。',
          },
          digestMaterial: sha256Hex(bytes),
        });
      }
    } catch {
      recordHookComponent({
        rawKey: hookJsonPath,
        sourcePath: hookJsonPath,
        displayName: hookJsonPath,
        classification: {
          status: 'unsupported_disabled',
          hostCommandDisabled: false,
          isolationNotice: '此钩子配置文件无法解析，已默认保持禁用状态以确保安全隔离。',
        },
        digestMaterial: sha256Hex(bytes),
      });
    }
  }

  for (const scriptPath of [...hookScriptPaths].sort(compareCodePoint)) {
    const bytes = files.get(scriptPath);
    if (!bytes) continue;
    const baseName = scriptPath.split('/').at(-1) ?? scriptPath;
    recordHookComponent({
      rawKey: `script-${baseName}`,
      sourcePath: scriptPath,
      displayName: `Hook script: ${baseName}`,
      classification: {
        status: 'host_command_disabled',
        hostCommandDisabled: true,
        isolationNotice: `出于安全隔离，此插件中的主机脚本钩子（${scriptPath}）已自动禁用，不会在你的设备上执行；插件的其他能力仍可正常使用。`,
      },
      digestMaterial: sha256Hex(bytes),
    });
  }

  const suggestedPermissions = mergeSuggestedPermissions(perComponentSuggested);
  const archiveSha256 =
    options.archiveSha256 ??
    (() => {
      const hash = createHash('sha256');
      for (const path of [...files.keys()].sort(compareCodePoint)) {
        const bytes = files.get(path)!;
        hash.update(path);
        hash.update('\0');
        hash.update(bytes);
      }
      return hash.digest('hex');
    })();

  return {
    packageFormat: 'claude_plugin_v1',
    files,
    manifest: normalizedManifest,
    manifestRaw,
    manifestSha256,
    archiveSha256,
    displayName,
    description,
    version,
    components,
    hookIsolationNotices,
    suggestedPermissions,
    warnings,
  };
}

export function parsePluginFiles(
  files: ReadonlyMap<string, Buffer>,
  options: {
    readonly archiveSha256?: string | undefined;
    readonly preferredSkillName?: string | undefined;
    readonly packageFormatHint?: PluginPackageFormat | undefined;
  } = {},
): ParsedPluginPackage {
  for (const rawPath of files.keys()) {
    if (rawPath === '.history' || rawPath.startsWith('.history/')) continue;
    const clean = assertSafeRelativePluginPath(rawPath);
    if (clean === '.git' || clean.startsWith('.git/') || clean.includes('/.git/')) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Hidden .git metadata is forbidden inside plugin/skill packages: "${clean}"`,
      );
    }
  }
  if (files.has(CLAUDE_PLUGIN_MANIFEST_REL_PATH)) {
    return parseClaudePluginPackage(files, {
      archiveSha256: options.archiveSha256,
      preferredSkillName: options.preferredSkillName,
    });
  }
  const manifestBytes = files.get('plugin.json');
  if (!manifestBytes) {
    if (files.has('SKILL.md')) {
      return parseAgentSkillsDirPackage(files, {
        archiveSha256: options.archiveSha256,
        preferredSkillName: options.preferredSkillName,
      });
    }
    throw new AiloraError(
      'ERR_VALIDATION',
      'Plugin package is missing .claude-plugin/plugin.json, plugin.json, or root SKILL.md',
    );
  }
  if (manifestBytes.length > PLUGIN_LIMITS.maxManifestBytes) {
    throw new AiloraError('ERR_VALIDATION', 'plugin.json exceeds size limit');
  }
  const manifestRaw = manifestBytes.toString('utf8');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestRaw) as unknown;
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'plugin.json is not valid JSON');
  }
  const { manifest, warnings: manifestWarnings } = parsePluginManifestRaw(parsedJson);
  const manifestSha256 = sha256Hex(manifestBytes);
  const version = manifest.version ?? '1.0.0';
  const displayName = manifest.displayName ?? manifest.name;
  const description = manifest.description ?? '';
  const warnings = [...manifestWarnings];

  let scopesBySkill = new Map<string, { allowed_tools: string[]; egress_domains: string[] }>();
  const aScopeBytes = files.get('com.ailora/scopes.json');
  if (aScopeBytes) {
    if (aScopeBytes.length > 512 * 1024) {
      throw new AiloraError('ERR_VALIDATION', 'com.ailora/scopes.json exceeds size limit');
    }
    try {
      scopesBySkill = normalizeAiloraScopes(JSON.parse(aScopeBytes.toString('utf8')));
    } catch {
      warnings.push('invalid_com.ailora.scopes');
    }
  }

  const components: ParsedPluginComponent[] = [];
  const usedKeys = new Set<string>();

  const uniqueKey = (base: string): string => {
    let candidate = base;
    let idx = 2;
    while (usedKeys.has(`skill:${candidate}`) || usedKeys.has(`mcp:${candidate}`)) {
      candidate = `${base.slice(0, 80)}-${idx}`;
      idx += 1;
    }
    return candidate;
  };

  // Skills at fixed `skills/<dir>/SKILL.md`.
  const skillDirs = new Set<string>();
  for (const path of files.keys()) {
    const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (match?.[1]) skillDirs.add(match[1]);
  }
  for (const dirRaw of [...skillDirs].sort()) {
    let dir = dirRaw;
    let pathError: string | null = null;
    try {
      dir = assertSafeRelativePluginPath(dirRaw);
    } catch {
      pathError = 'unsafe_skill_path';
    }
    const skillPath = pathError ? `skills/${dirRaw}/SKILL.md` : `skills/${dir}/SKILL.md`;
    const mdBytes = files.get(skillPath);
    const sanitizedSkillKey = String(dir).replace(/[^a-zA-Z0-9_-]/g, '')
      ? sanitizeComponentKey(dir, 'skill')
      : 'skill';
    const skillKeyBase =
      sanitizedSkillKey.length <= 48
        ? sanitizedSkillKey
        : `${sanitizedSkillKey.slice(0, 39).replace(/[-_]+$/g, '')}-${sha256Hex(dir).slice(0, 8)}`;
    const key = uniqueKey(skillKeyBase);
    usedKeys.add(`skill:${key}`);
    if (pathError || !mdBytes) {
      components.push({
        componentType: 'skill',
        componentKey: key,
        sourcePath: skillPath,
        displayName: dirRaw,
        digest: sha256Hex(`invalid-skill:${dirRaw}`),
        enabled: false,
        status: 'invalid',
        config: {},
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: pathError,
        approvalState: 'not_required',
        error: { reason: pathError ?? 'missing_skill_md' },
      });
      continue;
    }
    if (mdBytes.length > PLUGIN_LIMITS.maxSkillMdBytes) {
      components.push({
        componentType: 'skill',
        componentKey: key,
        sourcePath: skillPath,
        displayName: dir,
        digest: computeSkillDigest(files, `skills/${dir}`, version),
        enabled: false,
        status: 'invalid',
        config: {},
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: 'skill_md_too_large',
        approvalState: 'not_required',
        error: { reason: 'skill_md_too_large' },
      });
      continue;
    }
    const content = mdBytes.toString('utf8');
    const frontmatter = parseSkillFrontmatter(content, dir);
    const digest = computeSkillDigest(files, `skills/${dir}`, version);
    const scopeOverride = scopesBySkill.get(dir);
    const allowedTools = scopeOverride?.allowed_tools?.length
      ? scopeOverride.allowed_tools
      : [...DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS];
    const egressDomains = (scopeOverride?.egress_domains ?? []).map(normalizeEgressDomain);
    const scopeCheck = validateScopeList(allowedTools, egressDomains);
    const broaderScope =
      Boolean(scopeOverride) &&
      (allowedTools.some((t) => !DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS.includes(t)) ||
        egressDomains.length > 0);
    let status: PluginComponentStatus = broaderScope ? 'needs_approval' : 'ready';
    let approvalState: PluginApprovalState = broaderScope ? 'pending' : 'not_required';
    let vettingStatus: 'verified' | 'untrusted_quarantined' = 'verified';
    let quarantineReason: string | null = null;
    if (!scopeCheck.ok) {
      status = 'quarantined';
      approvalState = 'not_required';
      vettingStatus = 'untrusted_quarantined';
      quarantineReason = scopeCheck.reason ?? 'invalid_scope';
    }
    const skillAssets = summarizeSkillDirectoryAssets(files, `skills/${dir}`);
    const skillTreeSha256 = computeDirectoryTreeSha256(files, `skills/${dir}`);
    components.push({
      componentType: 'skill',
      componentKey: key,
      sourcePath: skillPath,
      displayName: frontmatter.name || dir,
      digest,
      enabled: status !== 'quarantined',
      status,
      config: {
        package_format: 'agent_plugin_v1',
        skill_slug: key,
        skill_dir: dir,
        skill_root_rel: `skills/${dir}`,
        skill_name: frontmatter.name || dir,
        skill_description: frontmatter.description || '',
        skill_sha256: sha256Hex(content),
        tree_sha256: skillTreeSha256,
        has_scripts: skillAssets.scriptFiles.length > 0,
        has_references: skillAssets.referenceFiles.length > 0,
        has_assets: skillAssets.assetFiles.length > 0,
        script_files: skillAssets.scriptFiles,
        reference_files: skillAssets.referenceFiles,
        asset_files: skillAssets.assetFiles,
        file_list: skillAssets.fileList,
        broader_scope: broaderScope,
      },
      allowedTools,
      egressDomains,
      vettingStatus,
      quarantineReason,
      approvalState,
      error: quarantineReason ? { reason: quarantineReason } : {},
    });
  }

  // Optional mcp.json.
  const mcpBytes = files.get('mcp.json');
  if (mcpBytes) {
    const mcpKey = uniqueKey('mcp-json');
    usedKeys.add(`mcp:${mcpKey}`);
    let parsedMcp: unknown;
    let parseError: string | null = null;
    if (mcpBytes.length > 512 * 1024) {
      parseError = 'mcp_json_too_large';
    } else {
      try {
        parsedMcp = JSON.parse(mcpBytes.toString('utf8')) as unknown;
      } catch {
        parseError = 'mcp_json_invalid_json';
      }
    }
    if (parseError) {
      components.push({
        componentType: 'mcp',
        componentKey: 'mcp.json',
        sourcePath: 'mcp.json',
        displayName: 'mcp.json',
        digest: sha256Hex(`invalid-mcp:${parseError}`),
        enabled: false,
        status: 'invalid',
        config: {},
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: parseError,
        approvalState: 'not_required',
        error: { reason: parseError },
      });
    } else {
      const mcpSchema = AgentPluginMcpFileSchema.safeParse(parsedMcp);
      if (!mcpSchema.success) {
        components.push({
          componentType: 'mcp',
          componentKey: 'mcp.json',
          sourcePath: 'mcp.json',
          displayName: 'mcp.json',
          digest: sha256Hex(`invalid-mcp:schema`),
          enabled: false,
          status: 'invalid',
          config: {},
          allowedTools: [],
          egressDomains: [],
          vettingStatus: null,
          quarantineReason: 'mcp_json_schema_invalid',
          approvalState: 'not_required',
          error: {
            reason: 'mcp_json_schema_invalid',
            issues: mcpSchema.error.issues.slice(0, 8),
          },
        });
      } else {
        if (mcpSchema.data.$schema && mcpSchema.data.$schema !== AGENT_PLUGIN_MCP_SCHEMA_URL) {
          // Unknown mcp schema string is reported but standard 1.0.0 layout remains authoritative.
          warnings.push(`unknown_mcp_schema:${mcpSchema.data.$schema}`);
        }
        const serverKeys = Object.keys(mcpSchema.data.mcpServers).sort();
        for (const serverKeyRaw of serverKeys) {
          const rawConfig = mcpSchema.data.mcpServers[serverKeyRaw]!;
          const key = uniqueKey(sanitizeComponentKey(serverKeyRaw, 'mcp'));
          usedKeys.add(`mcp:${key}`);
          const sourcePath = `mcp.json#mcpServers.${serverKeyRaw}`;
          const parsedEntry = parseMcpConfigEntry(serverKeyRaw, rawConfig);
          if (parsedEntry.status === 'unsupported') {
            components.push({
              componentType: 'mcp',
              componentKey: key,
              sourcePath,
              displayName: serverKeyRaw,
              digest: computeMcpDigest(version, { server_key: serverKeyRaw, raw: rawConfig }),
              enabled: false,
              status: 'unsupported',
              config: {},
              allowedTools: [],
              egressDomains: [],
              vettingStatus: null,
              quarantineReason: parsedEntry.reason ?? 'unsupported',
              approvalState: 'not_required',
              error: { reason: parsedEntry.reason ?? 'unsupported' },
            });
            continue;
          }
          if (parsedEntry.status === 'invalid' || !parsedEntry.config) {
            components.push({
              componentType: 'mcp',
              componentKey: key,
              sourcePath,
              displayName: serverKeyRaw,
              digest: computeMcpDigest(version, { server_key: serverKeyRaw, raw: rawConfig }),
              enabled: false,
              status: 'invalid',
              config: {},
              allowedTools: [],
              egressDomains: [],
              vettingStatus: null,
              quarantineReason: parsedEntry.reason ?? 'invalid_mcp_entry',
              approvalState: 'not_required',
              error: { reason: parsedEntry.reason ?? 'invalid_mcp_entry' },
            });
            continue;
          }
          const entryConfig = parsedEntry.config;
          const digestInput = mcpDigestInputFromConfig(serverKeyRaw, entryConfig);
          const localScriptDigests = resolveMcpLocalFileDigests(digestInput, { files });
          const digest = computeMcpDigest(version, digestInput, { files });
          components.push({
            componentType: 'mcp',
            componentKey: key,
            sourcePath,
            displayName: parsedEntry.displayName ?? serverKeyRaw,
            digest,
            enabled: true,
            status: 'needs_approval',
            config: {
              ...entryConfig,
              ...(Object.keys(localScriptDigests).length > 0
                ? { local_script_digests: localScriptDigests }
                : {}),
              component_key: key,
              plugin_version: version,
            },
            allowedTools: [],
            egressDomains: Array.isArray(entryConfig['egress_allowlist'])
              ? (entryConfig['egress_allowlist'] as string[])
              : [],
            vettingStatus: null,
            quarantineReason: null,
            approvalState: 'pending',
            error: {},
          });
        }
      }
    }
  }

  // Unsupported top-level extension directories (never executed).
  const topDirs = new Set<string>();
  for (const path of files.keys()) {
    const first = path.split('/')[0];
    if (!first) continue;
    if (path.includes('/')) topDirs.add(first);
  }
  for (const dir of [...topDirs].sort()) {
    if (dir === 'skills' || dir === 'assets' || dir === 'com.ailora' || dir === '.history')
      continue;
    if (UNSUPPORTED_TOP_LEVEL_DIRS.has(dir)) {
      components.push({
        componentType: 'unsupported',
        componentKey: `dir:${dir}`,
        sourcePath: dir,
        displayName: dir,
        digest: sha256Hex(`unsupported-dir:${dir}`),
        enabled: false,
        status: 'unsupported',
        config: {},
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: 'unsupported_component_type',
        approvalState: 'not_required',
        error: { reason: 'unsupported_component_type', kind: dir },
      });
      continue;
    }
    if (dir.includes('.') && !dir.startsWith('.')) {
      // Unrecognized reverse-domain client extension directory.
      components.push({
        componentType: 'unsupported',
        componentKey: `extension:${sanitizeComponentKey(dir, 'extension')}`,
        sourcePath: dir,
        displayName: dir,
        digest: sha256Hex(`unsupported-extension:${dir}`),
        enabled: false,
        status: 'unsupported',
        config: {},
        allowedTools: [],
        egressDomains: [],
        vettingStatus: null,
        quarantineReason: 'unsupported_client_extension',
        approvalState: 'not_required',
        error: { reason: 'unsupported_client_extension', extension: dir },
      });
    }
  }

  // Detect symlink-like directory entries in file map? ZIP parser rejects symlink entries.
  const archiveSha256 =
    options.archiveSha256 ??
    (() => {
      const hash = createHash('sha256');
      for (const path of [...files.keys()].sort()) {
        const bytes = files.get(path)!;
        hash.update(path);
        hash.update('\0');
        hash.update(bytes);
      }
      return hash.digest('hex');
    })();

  const suggestedPermissions = analyzePluginSuggestedPermissions({
    files,
    declaredAllowedTools: components.flatMap((c) => c.allowedTools),
    declaredEgressDomains: components.flatMap((c) => c.egressDomains),
  });

  return {
    packageFormat: 'agent_plugin_v1',
    files,
    manifest,
    manifestRaw,
    manifestSha256,
    archiveSha256,
    displayName,
    description,
    version,
    components,
    hookIsolationNotices: [],
    suggestedPermissions,
    warnings,
  };
}

function flattenZipRoot(
  entries: ReadonlyArray<{ readonly path: string; readonly data: Buffer }>,
): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const paths = entries.map((entry) => entry.path);
  let rootPrefix = '';
  if (
    !paths.includes(CLAUDE_PLUGIN_MANIFEST_REL_PATH) &&
    !paths.includes('plugin.json') &&
    !paths.includes('SKILL.md')
  ) {
    const claudeCandidates = paths.filter((path) =>
      /^[^/]+\/\.claude-plugin\/plugin\.json$/.test(path),
    );
    if (claudeCandidates.length === 1) {
      rootPrefix = `${claudeCandidates[0]!.split('/')[0]!}/`;
    } else {
      const manifestCandidates = paths.filter((path) => /^[^/]+\/plugin\.json$/.test(path));
      if (manifestCandidates.length === 1) {
        rootPrefix = `${manifestCandidates[0]!.split('/')[0]!}/`;
      } else {
        const skillCandidates = paths.filter((path) => /^[^/]+\/SKILL\.md$/.test(path));
        if (skillCandidates.length === 1) {
          rootPrefix = `${skillCandidates[0]!.split('/')[0]!}/`;
        }
      }
    }
  }
  for (const entry of entries) {
    let path = entry.path;
    if (rootPrefix) {
      if (!path.startsWith(rootPrefix)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Plugin archive entry "${path}" escapes the top-level plugin folder`,
        );
      }
      path = path.slice(rootPrefix.length);
    }
    if (path === '.DS_Store' || path.startsWith('__MACOSX/')) continue;
    if (path === '.history' || path.startsWith('.history/')) continue;
    const clean = assertSafeRelativePluginPath(path);
    if (clean === '.git' || clean.startsWith('.git/') || clean.includes('/.git/')) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Hidden .git metadata is forbidden inside plugin/skill archive: "${clean}"`,
      );
    }
    if (files.has(clean)) {
      throw new AiloraError('ERR_VALIDATION', `Duplicate plugin archive entry "${clean}"`);
    }
    files.set(clean, entry.data);
  }
  return files;
}

export function readPluginArchiveToFiles(zipBuffer: Buffer): {
  readonly files: Map<string, Buffer>;
  readonly archiveSha256: string;
} {
  if (zipBuffer.length > PLUGIN_LIMITS.maxArchiveBytes) {
    throw new AiloraError('ERR_VALIDATION', 'Plugin archive exceeds uploaded size limit');
  }
  const entries = readZipArchive(zipBuffer, {
    maxEntries: PLUGIN_LIMITS.maxEntries,
    maxTotalBytes: PLUGIN_LIMITS.maxTotalBytes,
  });
  const files = flattenZipRoot(entries);
  return { files, archiveSha256: sha256Hex(zipBuffer) };
}

export function readPluginDirectoryToFiles(rootDir: string): Map<string, Buffer> {
  let rootStat;
  try {
    rootStat = lstatSync(rootDir);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Plugin directory does not exist');
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new AiloraError('ERR_VALIDATION', 'Plugin directory must be a real directory');
  }
  const rootReal = realpathSync(rootDir);
  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  let fileCount = 0;
  const walk = (absDir: string, relDir: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (
        ent.name === '.git' ||
        ent.name === 'node_modules' ||
        ent.name === '.DS_Store' ||
        ent.name === '.history'
      ) {
        continue;
      }
      if (ent.name.includes('\0') || ent.name.includes('\\')) {
        throw new AiloraError('ERR_VALIDATION', `Unsafe plugin entry name "${ent.name}"`);
      }
      if (isBlockedFsSegment(ent.name)) {
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          `Protected secret or database entry blocked inside plugin directory: "${ent.name}"`,
        );
      }
      const abs = join(absDir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        throw new AiloraError('ERR_VALIDATION', `Unreadable plugin entry "${rel}"`);
      }
      if (st.isSymbolicLink()) {
        throw new AiloraError('ERR_VALIDATION', `Symlink blocked inside plugin package: "${rel}"`);
      }
      const real = realpathSync(abs);
      if (real !== rootReal && !real.startsWith(rootReal + sep)) {
        throw new AiloraError('ERR_VALIDATION', `Plugin entry escapes root: "${rel}"`);
      }
      if (st.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!st.isFile()) {
        throw new AiloraError('ERR_VALIDATION', `Unsupported plugin entry type: "${rel}"`);
      }
      fileCount += 1;
      if (fileCount > PLUGIN_LIMITS.maxEntries) {
        throw new AiloraError('ERR_VALIDATION', 'Plugin package contains too many files');
      }
      totalBytes += st.size;
      if (totalBytes > PLUGIN_LIMITS.maxTotalBytes) {
        throw new AiloraError('ERR_VALIDATION', 'Plugin package exceeds expanded size limit');
      }
      const clean = assertSafeRelativePluginPath(rel);
      files.set(clean, readFileSync(abs));
    }
  };
  walk(rootReal, '');
  return files;
}

export function expandPluginRuntimeValue(
  value: string,
  paths: { readonly pluginRoot: string; readonly pluginData: string },
): string {
  const expanded = value
    .replace(/\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT)\}/g, paths.pluginRoot)
    .replace(/\$\{PLUGIN_DATA\}/g, paths.pluginData);
  if (expanded.includes('${')) {
    throw new AiloraError('ERR_VALIDATION', 'Unsupported unresolved plugin placeholder');
  }
  // Validate ALL literal plugin-root / data placeholder references stay under the mounted roots,
  // checking both POSIX (`/`) and Windows (`\`) separators against path traversal.
  const placeholderTokenRe = /\$\{(?:PLUGIN_ROOT|PLUGIN_DATA|CLAUDE_PLUGIN_ROOT)\}[^\s"'`();,$:]*/g;
  for (const match of value.matchAll(placeholderTokenRe)) {
    const token = match[0];
    const rest = token.replace(/^\$\{(?:PLUGIN_(?:ROOT|DATA)|CLAUDE_PLUGIN_ROOT)\}[\\/]?/, '');
    if (!rest) continue;
    if (rest.split(/[\\/]+/).includes('..')) {
      throw new AiloraError('ERR_VALIDATION', 'Plugin placeholder path traversal blocked');
    }
  }
  return expanded;
}

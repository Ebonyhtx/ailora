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
import { readZipArchive } from './zip.js';
import {
  AGENT_PLUGIN_MCP_SCHEMA_URL,
  AGENT_PLUGIN_SCHEMA_URL,
  AgentPluginManifestKnownKeys,
  AgentPluginManifestSchema,
  AgentPluginMcpFileSchema,
  AgentSkillFrontmatterSchema,
  AiloraError,
  DEFAULT_PLUGIN_SKILL_ALLOWED_TOOLS,
  CANONICAL_SKILL_TOOL_NAMES,
  MAX_SKILL_EGRESS_DOMAINS,
  PLUGIN_NAME_PATTERN,
  PluginMcpServerConfigSchema,
  PluginNameSchema,
  isValidEgressDomain,
  normalizeEgressDomain,
  type AgentPluginManifest,
  type AgentSkillFrontmatter,
  type PluginApprovalState,
  type PluginComponentStatus,
  type PluginComponentType,
  type PluginMcpServerConfig,
  type PluginPackageFormat,
  type PluginStatus,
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
  if (/\b(?:cred:\/\/|\$\{PLUGIN_(?:ROOT|DATA)\})/.test(text)) return false;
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
    if (arg.includes('${') && !/\$\{(?:PLUGIN_ROOT|PLUGIN_DATA)\}/.test(arg)) {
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
      ...(parsedFm.license ? { license: parsedFm.license } : {}),
      ...(parsedFm.compatibility ? { compatibility: parsedFm.compatibility } : {}),
      broader_scope: broaderScope,
    },
    allowedTools: [...parsedFm.allowedTools],
    egressDomains: [...parsedFm.egressDomains],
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
    warnings: [],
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
      'Plugin package is missing plugin.json (or root SKILL.md for agentskills.io skills)',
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
    warnings,
  };
}

function flattenZipRoot(
  entries: ReadonlyArray<{ readonly path: string; readonly data: Buffer }>,
): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const paths = entries.map((entry) => entry.path);
  let rootPrefix = '';
  if (!paths.includes('plugin.json') && !paths.includes('SKILL.md')) {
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
    .replace(/\$\{PLUGIN_ROOT\}/g, paths.pluginRoot)
    .replace(/\$\{PLUGIN_DATA\}/g, paths.pluginData);
  if (expanded.includes('${')) {
    throw new AiloraError('ERR_VALIDATION', 'Unsupported unresolved plugin placeholder');
  }
  // Validate literal plugin-root / data references stay under the mounted roots.
  for (const token of [
    value.match(/\$\{PLUGIN_ROOT\}\/[^\s"']*/)?.[0],
    value.match(/\$\{PLUGIN_DATA\}\/[^\s"']*/)?.[0],
  ]) {
    if (!token) continue;
    const rest = token.replace(/\$\{PLUGIN_(?:ROOT|DATA)\}\/?/, '');
    if (rest.split('/').includes('..')) {
      throw new AiloraError('ERR_VALIDATION', 'Plugin placeholder path traversal blocked');
    }
  }
  return expanded;
}

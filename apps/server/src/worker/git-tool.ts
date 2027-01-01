import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { AiloraError } from '@ailora/protocol';
import {
  SUBAGENT_WORKTREE_MARKER_FILE,
  allocateSubagentRunCwd,
  assertNoSymlinkPathWithinRoot,
  ensureSharedWorkspaceLayout,
} from '../config/shared-workspace.js';
import { buildWorkerChildEnv } from './child-env.js';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_GIT_CONFIG_BYTES = 512 * 1024;
const MAX_GITDIR_POINTER_BYTES = 16 * 1024;
const MAX_PARENT_SEARCH_DEPTH = 32;
const MAX_INCLUDE_DEPTH = 5;
const MAX_CONFIG_FILES = 16;
const MAX_DYNAMIC_SECTIONS = 256;
const MAX_SUBSECTION_NAME_LENGTH = 512;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const DANGEROUS_ARG_KEYS = new Set([
  'config',
  'c',
  'raw_args',
  'rawArgs',
  'extra_args',
  'extraArgs',
  'git_args',
  'gitArgs',
  'exec',
  'upload_pack',
  'upload-pack',
]);

const GIT_ACTIONS = new Set<GitAction>([
  'status',
  'diff',
  'init',
  'add',
  'commit',
  'branch',
  'checkout',
  'merge',
  'log',
  'show',
  'worktree',
]);

export type GitAction =
  | 'status'
  | 'diff'
  | 'init'
  | 'add'
  | 'commit'
  | 'branch'
  | 'checkout'
  | 'merge'
  | 'log'
  | 'show'
  | 'worktree';

export interface UnifiedGitActionParams {
  readonly workspaceDir: string;
  readonly action: GitAction;
  readonly args?: Record<string, unknown> | undefined;
}

export interface UnifiedGitActionResult {
  readonly ok: boolean;
  readonly action: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly data?: Record<string, unknown>;
  readonly error?: string;
}

export interface GitPathResolution {
  readonly ok: boolean;
  readonly absPath?: string;
  readonly relPosix?: string;
  readonly error?: string;
}

export interface GitMessageValidation {
  readonly ok: boolean;
  readonly value?: string;
  readonly error?: string;
}

interface RawGitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

export interface GitConfigHardeningScan {
  readonly filters: readonly string[];
  readonly merges: readonly string[];
  readonly diffs: readonly string[];
  readonly hasGlobalDiffExternal: boolean;
  readonly includePaths: readonly string[];
}

export interface RepoGitHardeningOverrides {
  readonly cliArgs: readonly string[];
  readonly envOverrides: readonly { readonly key: string; readonly value: string }[];
}

export const GIT_HARDENED_CONFIG_ARGS: readonly string[] = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.pager=cat',
  '-c',
  'core.editor=false',
  '-c',
  'core.sshCommand=false',
  '-c',
  'core.askPass=',
  '-c',
  `core.attributesFile=${NULL_DEVICE}`,
  '-c',
  'credential.helper=',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'tag.gpgSign=false',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.process=',
  '-c',
  'filter.lfs.required=false',
];

function buildScrubbedEnv(): Record<string, string> {
  const env = buildWorkerChildEnv();
  env['CI'] = '1';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_ASKPASS'] = '';
  env['GIT_SSH_COMMAND'] = 'false';
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  env['GIT_CONFIG_GLOBAL'] = NULL_DEVICE;
  env['GIT_ATTR_NOSYSTEM'] = '1';
  env['HTTP_PROXY'] = 'http://127.0.0.1:1';
  env['HTTPS_PROXY'] = 'http://127.0.0.1:1';
  env['ALL_PROXY'] = 'http://127.0.0.1:1';
  env['NO_PROXY'] = '';
  env['http_proxy'] = 'http://127.0.0.1:1';
  env['https_proxy'] = 'http://127.0.0.1:1';
  env['all_proxy'] = 'http://127.0.0.1:1';
  env['no_proxy'] = '';
  env['GIT_AUTHOR_NAME'] = env['GIT_AUTHOR_NAME'] ?? 'Ailora Worker';
  env['GIT_AUTHOR_EMAIL'] = env['GIT_AUTHOR_EMAIL'] ?? 'worker@ailora.local';
  env['GIT_COMMITTER_NAME'] = env['GIT_COMMITTER_NAME'] ?? 'Ailora Worker';
  env['GIT_COMMITTER_EMAIL'] = env['GIT_COMMITTER_EMAIL'] ?? 'worker@ailora.local';
  return env;
}

function hasForbiddenGitChars(value: string, extra: readonly string[]): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
    const char = value[index] ?? '';
    if (char === String.fromCharCode(92)) return true;
    if (extra.includes(char)) return true;
    if (/\s/.test(char)) return true;
  }
  return false;
}

function isInsideRoot(rootAbs: string, targetAbs: string): boolean {
  const rel = relative(rootAbs, targetAbs);
  if (rel === '') return true;
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  return true;
}

/**
 * Validates a git branch name without invoking git or allowing option-like names.
 */
export function isSafeGitBranchName(name: string): boolean {
  if (typeof name !== 'string') return false;
  if (!name || name.length > 200) return false;
  if (name.startsWith('-') || name.startsWith('.') || name.endsWith('.')) return false;
  if (name.endsWith('/') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  if (hasForbiddenGitChars(name, ['~', '^', ':', '?', '*', '[', ']'])) return false;
  const segments = name.split('/');
  if (
    segments.some((segment) => !segment || segment.startsWith('.') || segment.endsWith('.lock'))
  ) {
    return false;
  }
  return /^[A-Za-z0-9._/-]+$/.test(name);
}

/**
 * Validates a git revision expression for `checkout`, `merge`, `show` and `diff` base refs.
 * Allows refs like `HEAD~1`, tags and branch names while rejecting option-like or rev-path syntax.
 */
export function isSafeGitRef(ref: string): boolean {
  if (typeof ref !== 'string') return false;
  if (!ref || ref.length > 200) return false;
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/')) return false;
  if (ref.includes('..') || ref.includes('@{')) return false;
  if (hasForbiddenGitChars(ref, [':', '?', '*', '[', ']'])) return false;
  return /^[A-Za-z0-9._/@~^{}-]+$/.test(ref);
}

export function validateGitMessage(message: string): GitMessageValidation {
  if (typeof message !== 'string') {
    return { ok: false, error: 'Commit message must be a string' };
  }
  if (message.includes('\0')) {
    return { ok: false, error: 'Commit message contains a forbidden null byte' };
  }
  const trimmed = message.trim();
  if (!trimmed) {
    return { ok: false, error: 'Commit message must not be empty' };
  }
  if (trimmed.length > 2000) {
    return { ok: false, error: 'Commit message must not exceed 2000 characters' };
  }
  return { ok: true, value: trimmed };
}

/**
 * Resolves a caller-supplied path strictly inside the task workspace without following symlinks
 * out of it. Option-like and absolute paths are rejected; `.git` internals are forbidden.
 */
export function resolveGitWorkspacePath(workspaceDir: string, rawPath: string): GitPathResolution {
  if (typeof rawPath !== 'string') {
    return { ok: false, error: 'Path must be a string' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: false, error: 'Path must not be empty' };
  if (trimmed.includes('\0')) return { ok: false, error: 'Null byte forbidden in path' };
  const normalizedRaw = trimmed.replace(/\\/g, '/');
  if (normalizedRaw.startsWith('-')) {
    return { ok: false, error: 'Path must not start with "-"' };
  }
  if (normalizedRaw.startsWith('/') || /^[A-Za-z]:/.test(normalizedRaw)) {
    return { ok: false, error: 'Absolute paths are not allowed' };
  }
  if (normalizedRaw.split('/').includes('..')) {
    return { ok: false, error: 'Path must not contain ".."' };
  }
  const root = resolve(workspaceDir);
  const absPath = resolve(root, normalizedRaw);
  if (!isInsideRoot(root, absPath)) {
    return { ok: false, error: 'Path escapes the task workspace' };
  }
  const rel = relative(root, absPath).replace(/\\/g, '/');
  if (rel === '.git' || rel.startsWith('.git/')) {
    return { ok: false, error: 'Paths inside .git are not permitted' };
  }
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // Workspace may not exist yet (init); lexical containment above is still enforced.
  }
  let probe = absPath;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    try {
      const realProbe = realpathSync(probe);
      if (!isInsideRoot(realRoot, realProbe)) {
        return { ok: false, error: 'Path traverses a symlink outside the task workspace' };
      }
    } catch {
      return { ok: false, error: 'Path could not be resolved safely' };
    }
  }
  return { ok: true, absPath, relPosix: rel === '' ? '.' : rel };
}

function readString(args: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function readBoolean(
  args: Record<string, unknown>,
  ...keys: readonly string[]
): boolean | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function readNumber(args: Record<string, unknown>, ...keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function readStringArray(
  args: Record<string, unknown>,
  ...keys: readonly string[]
): string[] | undefined {
  for (const key of keys) {
    const value = args[key];
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return value as string[];
    }
  }
  return undefined;
}

function findDangerousArgKey(args: Record<string, unknown>): string | null {
  for (const key of Object.keys(args)) {
    if (DANGEROUS_ARG_KEYS.has(key)) return key;
  }
  return null;
}

function fail(
  action: string,
  error: string,
  raw?: { readonly stdout?: string; readonly stderr?: string },
): UnifiedGitActionResult {
  return {
    ok: false,
    action,
    error,
    ...(raw && typeof raw.stdout === 'string' ? { stdout: raw.stdout } : {}),
    ...(raw && typeof raw.stderr === 'string' ? { stderr: raw.stderr } : {}),
  };
}

function succeed(
  action: string,
  raw: RawGitResult,
  data?: Record<string, unknown>,
): UnifiedGitActionResult {
  return {
    ok: true,
    action,
    stdout: raw.stdout,
    stderr: raw.stderr,
    ...(data ? { data } : {}),
  };
}

function isAsciiAlphaNumOrDash(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2d
  );
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isSafeGitSubsectionName(name: string): boolean {
  if (name.length > MAX_SUBSECTION_NAME_LENGTH) return false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code === 0x00 || code === 0x0a || code === 0x0d) return false;
  }
  return true;
}

function skipToNextLine(content: string, startIndex: number): number {
  let i = startIndex;
  while (i < content.length && content[i] !== '\n') {
    i += 1;
  }
  if (i < content.length && content[i] === '\n') {
    i += 1;
  }
  return i;
}

function parseGitConfigValue(
  content: string,
  startIndex: number,
): { readonly value: string; readonly nextIndex: number } {
  const len = content.length;
  let i = startIndex;
  while (i < len && (content[i] === ' ' || content[i] === '\t')) {
    i += 1;
  }
  let inQuotes = false;
  let out = '';
  let trailingSpace = '';
  while (i < len) {
    const ch = content[i];
    if (ch === undefined) break;
    if (ch === '\n') {
      i += 1;
      break;
    }
    if (ch === '\r') {
      i += 1;
      if (i < len && content[i] === '\n') i += 1;
      break;
    }
    if (!inQuotes && (ch === '#' || ch === ';')) {
      i = skipToNextLine(content, i);
      break;
    }
    if (ch === '"') {
      if (trailingSpace) {
        out += trailingSpace;
        trailingSpace = '';
      }
      inQuotes = !inQuotes;
      i += 1;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      if (i >= len) break;
      const esc = content[i];
      if (esc === '\n') {
        i += 1;
        continue;
      }
      if (esc === '\r') {
        i += 1;
        if (i < len && content[i] === '\n') i += 1;
        continue;
      }
      if (trailingSpace) {
        out += trailingSpace;
        trailingSpace = '';
      }
      if (esc === 'n') out += '\n';
      else if (esc === 't') out += '\t';
      else if (esc === 'b') out += '\b';
      else if (esc !== undefined) out += esc;
      i += 1;
      continue;
    }
    if (!inQuotes && (ch === ' ' || ch === '\t')) {
      trailingSpace += ch;
      i += 1;
      continue;
    }
    if (trailingSpace) {
      out += trailingSpace;
      trailingSpace = '';
    }
    out += ch;
    i += 1;
  }
  return { value: out, nextIndex: i };
}

/**
 * Parses Git INI config text for custom `[filter "<name>"]`, `[merge "<name>"]`, and
 * `[diff "<name>"]` sections (including case-insensitive section types, case-sensitive quoted
 * subsections, legacy `[section.subsection]` syntax, escaped characters, chained headers,
 * top-level `[diff] external`, and `[include]` / `[includeIf]` paths). Invalid, NUL, or
 * newline-containing subsection names are skipped safely.
 */
export function parseGitConfigHardeningSections(rawContent: string): GitConfigHardeningScan {
  const content = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const len = content.length;
  const filters = new Set<string>();
  const merges = new Set<string>();
  const diffs = new Set<string>();
  const includePaths: string[] = [];
  let hasGlobalDiffExternal = false;
  let totalDynamic = 0;

  const recordSubsection = (sectionLower: string, subsection: string): void => {
    if (!isSafeGitSubsectionName(subsection)) return;
    if (sectionLower === 'filter') {
      if (!filters.has(subsection) && totalDynamic < MAX_DYNAMIC_SECTIONS) {
        filters.add(subsection);
        totalDynamic += 1;
      }
    } else if (sectionLower === 'merge') {
      if (!merges.has(subsection) && totalDynamic < MAX_DYNAMIC_SECTIONS) {
        merges.add(subsection);
        totalDynamic += 1;
      }
    } else if (sectionLower === 'diff') {
      if (!diffs.has(subsection) && totalDynamic < MAX_DYNAMIC_SECTIONS) {
        diffs.add(subsection);
        totalDynamic += 1;
      }
    }
  };

  let currentSection: string | null = null;
  let currentHasSubsection = false;
  let i = 0;

  while (i < len) {
    while (i < len) {
      const ws = content[i];
      if (ws === ' ' || ws === '\t' || ws === '\r' || ws === '\n') {
        i += 1;
      } else {
        break;
      }
    }
    if (i >= len) break;

    const ch = content[i];
    if (ch === '#' || ch === ';') {
      i = skipToNextLine(content, i);
      continue;
    }

    if (ch === '[') {
      i += 1;
      const sectionStart = i;
      while (i < len && isAsciiAlphaNumOrDash(content.charCodeAt(i))) {
        i += 1;
      }
      if (i === sectionStart || i >= len) {
        currentSection = null;
        currentHasSubsection = false;
        i = skipToNextLine(content, i);
        continue;
      }
      const sectionLower = content.slice(sectionStart, i).toLowerCase();
      const delim = content[i];

      if (delim === ']') {
        i += 1;
        currentSection = sectionLower;
        currentHasSubsection = false;
        continue;
      }

      if (delim === '.') {
        // Legacy Git [section.subsection] syntax: subsection is lowercased by Git.
        i += 1;
        const subStart = i;
        let validLegacy = true;
        while (i < len && content[i] !== ']') {
          const c = content[i];
          if (c === '\n' || c === '\r' || c === '\0') {
            validLegacy = false;
            break;
          }
          i += 1;
        }
        if (validLegacy && i < len && content[i] === ']' && i > subStart) {
          const legacySub = content.slice(subStart, i).toLowerCase();
          i += 1;
          currentSection = sectionLower;
          currentHasSubsection = true;
          recordSubsection(sectionLower, legacySub);
        } else {
          currentSection = null;
          currentHasSubsection = false;
          i = skipToNextLine(content, i);
        }
        continue;
      }

      if (delim === ' ' || delim === '\t') {
        while (i < len && (content[i] === ' ' || content[i] === '\t')) {
          i += 1;
        }
        if (i >= len || content[i] !== '"') {
          currentSection = null;
          currentHasSubsection = false;
          i = skipToNextLine(content, i);
          continue;
        }
        i += 1; // opening quote
        const chars: string[] = [];
        let closedQuote = false;
        let validSub = true;
        while (i < len) {
          const c = content[i];
          if (c === '"') {
            i += 1;
            closedQuote = true;
            break;
          }
          if (c === '\n' || c === '\r' || c === '\0') {
            validSub = false;
            break;
          }
          if (c === '\\') {
            i += 1;
            if (i >= len) {
              validSub = false;
              break;
            }
            const esc = content[i];
            if (esc === undefined || esc === '\n' || esc === '\r' || esc === '\0') {
              validSub = false;
              break;
            }
            // Git's config.c unescapes \c inside subsection quotes literally to c.
            chars.push(esc);
            i += 1;
            continue;
          }
          if (c !== undefined) chars.push(c);
          i += 1;
        }
        if (closedQuote && validSub && i < len && content[i] === ']') {
          i += 1;
          const subsection = chars.join('');
          currentSection = sectionLower;
          currentHasSubsection = true;
          recordSubsection(sectionLower, subsection);
        } else {
          currentSection = null;
          currentHasSubsection = false;
          i = skipToNextLine(content, i);
        }
        continue;
      }

      currentSection = null;
      currentHasSubsection = false;
      i = skipToNextLine(content, i);
      continue;
    }

    // Variable entry: key [= value]
    if (!isAsciiAlpha(content.charCodeAt(i))) {
      i = skipToNextLine(content, i);
      continue;
    }
    const keyStart = i;
    i += 1;
    while (i < len && isAsciiAlphaNumOrDash(content.charCodeAt(i))) {
      i += 1;
    }
    const keyLower = content.slice(keyStart, i).toLowerCase();
    while (i < len && (content[i] === ' ' || content[i] === '\t')) {
      i += 1;
    }
    if (i < len && content[i] === '=') {
      i += 1;
      const parsed = parseGitConfigValue(content, i);
      i = parsed.nextIndex;
      if (
        currentSection === 'diff' &&
        !currentHasSubsection &&
        keyLower === 'external' &&
        parsed.value.length > 0
      ) {
        hasGlobalDiffExternal = true;
      } else if (
        (currentSection === 'include' || currentSection === 'includeif') &&
        keyLower === 'path' &&
        parsed.value.length > 0
      ) {
        includePaths.push(parsed.value);
      }
    } else {
      i = skipToNextLine(content, i);
    }
  }

  return {
    filters: [...filters],
    merges: [...merges],
    diffs: [...diffs],
    hasGlobalDiffExternal,
    includePaths,
  };
}

function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  allowedRoots?: readonly string[],
): { readonly text: string; readonly canonicalPath: string } | null {
  let canonicalPath: string;
  try {
    const lst = lstatSync(filePath);
    if (!lst.isFile() && !lst.isSymbolicLink()) return null;
    canonicalPath = realpathSync(filePath);
    if (allowedRoots && !allowedRoots.some((root) => isInsideRoot(root, canonicalPath))) {
      return null;
    }
    const st = statSync(canonicalPath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }

  let fd: number | null = null;
  try {
    fd = openSync(canonicalPath, 'r');
    const fst = fstatSync(fd);
    if (!fst.isFile()) return null;
    const toRead = Math.min(fst.size, maxBytes);
    if (toRead <= 0) return { text: '', canonicalPath };
    const buffer = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buffer, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { text: buffer.subarray(0, offset).toString('utf8'), canonicalPath };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only descriptors.
      }
    }
  }
}

function parseGitDirPointer(content: string): string | null {
  const normalized = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const firstLine = normalized.split(/\r?\n/, 1)[0] ?? '';
  const match = /^gitdir:[ \t]*(.+)$/.exec(firstLine);
  if (!match || !match[1]) return null;
  const target = match[1].trim();
  if (!target || target.includes('\0')) return null;
  return target;
}

function tryRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isRegularFileOrInRootSymlink(filePath: string, allowedRoots: readonly string[]): boolean {
  try {
    const lst = lstatSync(filePath);
    if (!lst.isFile() && !lst.isSymbolicLink()) return false;
    const real = realpathSync(filePath);
    if (!allowedRoots.some((root) => isInsideRoot(root, real))) return false;
    return statSync(real).isFile();
  } catch {
    return false;
  }
}

function locateRepoGitConfigTargets(cwd: string): {
  readonly configPaths: readonly string[];
  readonly allowedRoots: readonly string[];
} | null {
  let current = resolve(cwd);
  let repoRoot: string | null = null;
  let gitDir: string | null = null;

  for (let depth = 0; depth < MAX_PARENT_SEARCH_DEPTH; depth += 1) {
    const dotGit = join(current, '.git');
    try {
      const lst = lstatSync(dotGit);
      const realCurrent = tryRealpath(current) ?? current;
      if (lst.isDirectory()) {
        repoRoot = current;
        gitDir = dotGit;
        break;
      }
      if (lst.isFile()) {
        const ptr = readBoundedRegularFile(dotGit, MAX_GITDIR_POINTER_BYTES, [realCurrent]);
        if (ptr) {
          const rawTarget = parseGitDirPointer(ptr.text);
          if (rawTarget) {
            const resolvedTarget = resolve(current, rawTarget);
            const targetReal = tryRealpath(resolvedTarget);
            if (targetReal) {
              try {
                if (statSync(targetReal).isDirectory()) {
                  const targetRoots = [realCurrent, targetReal];
                  if (
                    isRegularFileOrInRootSymlink(join(targetReal, 'HEAD'), targetRoots) ||
                    isRegularFileOrInRootSymlink(join(targetReal, 'config'), targetRoots) ||
                    isRegularFileOrInRootSymlink(join(targetReal, 'commondir'), targetRoots)
                  ) {
                    repoRoot = current;
                    gitDir = targetReal;
                  }
                }
              } catch {
                // Ignore inaccessible gitdir targets.
              }
            }
          }
        }
        break;
      }
      if (lst.isSymbolicLink()) {
        const realDotGit = tryRealpath(dotGit);
        if (realDotGit && isInsideRoot(realCurrent, realDotGit)) {
          try {
            const st = statSync(realDotGit);
            if (st.isDirectory()) {
              repoRoot = current;
              gitDir = realDotGit;
            } else if (st.isFile()) {
              const ptr = readBoundedRegularFile(realDotGit, MAX_GITDIR_POINTER_BYTES, [
                realCurrent,
              ]);
              const rawTarget = ptr ? parseGitDirPointer(ptr.text) : null;
              if (rawTarget) {
                const resolvedTarget = resolve(current, rawTarget);
                const targetReal = tryRealpath(resolvedTarget);
                if (targetReal && statSync(targetReal).isDirectory()) {
                  repoRoot = current;
                  gitDir = targetReal;
                }
              }
            }
          } catch {
            // Ignore broken or inaccessible symlinked .git.
          }
        }
        break;
      }
    } catch {
      // .git does not exist at this level; walk up.
    }

    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  // Fallback for bare repositories directly at cwd.
  if (!gitDir) {
    const bareRoot = resolve(cwd);
    const realBareRoot = tryRealpath(bareRoot);
    if (
      realBareRoot &&
      isRegularFileOrInRootSymlink(join(realBareRoot, 'HEAD'), [realBareRoot]) &&
      isRegularFileOrInRootSymlink(join(realBareRoot, 'config'), [realBareRoot])
    ) {
      repoRoot = realBareRoot;
      gitDir = realBareRoot;
    }
  }

  if (!gitDir || !repoRoot) return null;

  const allowedRootSet = new Set<string>();
  const realRepoRoot = tryRealpath(repoRoot);
  const realGitDir = tryRealpath(gitDir);
  if (realRepoRoot) allowedRootSet.add(realRepoRoot);
  if (realGitDir) allowedRootSet.add(realGitDir);

  const configPaths: string[] = [];
  if (realGitDir) {
    // Check worktree commondir pointer (e.g. .git/worktrees/<wt>/commondir -> ../..)
    const commonDirFile = readBoundedRegularFile(
      join(realGitDir, 'commondir'),
      MAX_GITDIR_POINTER_BYTES,
      [...allowedRootSet],
    );
    if (commonDirFile) {
      const commonRel = (commonDirFile.text.split(/\r?\n/, 1)[0] ?? '').trim();
      if (commonRel && !commonRel.includes('\0')) {
        const resolvedCommon = tryRealpath(resolve(realGitDir, commonRel));
        if (resolvedCommon) {
          try {
            if (statSync(resolvedCommon).isDirectory()) {
              allowedRootSet.add(resolvedCommon);
              if (basename(resolvedCommon).toLowerCase() === '.git') {
                const mainWorktree = tryRealpath(dirname(resolvedCommon));
                if (mainWorktree) allowedRootSet.add(mainWorktree);
              }
              configPaths.push(join(resolvedCommon, 'config'));
            }
          } catch {
            // Ignore unreadable commondir targets.
          }
        }
      }
    }
    configPaths.push(join(realGitDir, 'config'));
    configPaths.push(join(realGitDir, 'config.worktree'));
  }

  if (configPaths.length === 0 || allowedRootSet.size === 0) return null;
  return { configPaths, allowedRoots: [...allowedRootSet] };
}

/**
 * Scans the target repository's `.git/config` (supporting `.git` directories, `.git` files with
 * `gitdir:`, worktree `commondir`/`config.worktree`, and contained `[include]`/`[includeIf]`
 * targets) and produces Git CLI `-c` overrides (plus `GIT_CONFIG_KEY_*` env overrides for
 * subsection names containing `=`) that neutralize custom `filter`, `merge`, and `diff` drivers.
 */
export function collectRepoGitHardeningOverrides(cwd: string): RepoGitHardeningOverrides {
  const located = locateRepoGitConfigTargets(cwd);
  if (!located) return { cliArgs: [], envOverrides: [] };

  const { configPaths, allowedRoots } = located;
  const visited = new Set<string>();
  const queue: Array<{ readonly filePath: string; readonly depth: number }> = configPaths.map(
    (filePath) => ({ filePath, depth: 0 }),
  );
  const filters = new Set<string>();
  const merges = new Set<string>();
  const diffs = new Set<string>();
  let hasGlobalDiffExternal = false;
  let filesRead = 0;
  let totalDynamic = 0;

  while (queue.length > 0 && filesRead < MAX_CONFIG_FILES) {
    const item = queue.shift();
    if (!item) break;
    const read = readBoundedRegularFile(item.filePath, MAX_GIT_CONFIG_BYTES, allowedRoots);
    if (!read || visited.has(read.canonicalPath)) continue;
    visited.add(read.canonicalPath);
    filesRead += 1;

    const scan = parseGitConfigHardeningSections(read.text);
    for (const name of scan.filters) {
      if (!filters.has(name) && totalDynamic < MAX_DYNAMIC_SECTIONS) {
        filters.add(name);
        totalDynamic += 1;
      }
    }
    for (const name of scan.merges) {
      if (!merges.has(name) && totalDynamic < MAX_DYNAMIC_SECTIONS) {
        merges.add(name);
        totalDynamic += 1;
      }
    }
    for (const name of scan.diffs) {
      if (!diffs.has(name) && totalDynamic < MAX_DYNAMIC_SECTIONS) {
        diffs.add(name);
        totalDynamic += 1;
      }
    }
    if (scan.hasGlobalDiffExternal) {
      hasGlobalDiffExternal = true;
    }

    if (item.depth < MAX_INCLUDE_DEPTH) {
      const logicalDir = dirname(item.filePath);
      const canonicalDir = dirname(read.canonicalPath);
      for (const rawInc of scan.includePaths) {
        if (!rawInc || rawInc.includes('\0') || rawInc.startsWith('~')) continue;
        if (isAbsolute(rawInc)) {
          queue.push({ filePath: resolve(rawInc), depth: item.depth + 1 });
        } else {
          queue.push({ filePath: resolve(logicalDir, rawInc), depth: item.depth + 1 });
          if (canonicalDir !== logicalDir) {
            queue.push({ filePath: resolve(canonicalDir, rawInc), depth: item.depth + 1 });
          }
        }
      }
    }
  }

  const cliArgs: string[] = [];
  const envOverrides: Array<{ readonly key: string; readonly value: string }> = [];
  let cliArgChars = 0;
  const MAX_CLI_OVERRIDE_CHARS = 16_384;

  const pushOverride = (key: string, value: string): void => {
    // Git's `-c key=value` splits on the first `=`; subsection names containing `=` (or excess
    // overrides beyond the Windows CreateProcess argv safety budget) use `GIT_CONFIG_KEY_*`.
    const entry = `${key}=${value}`;
    if (key.includes('=') || cliArgChars + entry.length + 4 > MAX_CLI_OVERRIDE_CHARS) {
      envOverrides.push({ key, value });
    } else {
      cliArgs.push('-c', entry);
      cliArgChars += entry.length + 4;
    }
  };

  for (const name of filters) {
    if (name === 'lfs') continue; // Already covered statically in GIT_HARDENED_CONFIG_ARGS.
    pushOverride(`filter.${name}.clean`, '');
    pushOverride(`filter.${name}.smudge`, '');
    pushOverride(`filter.${name}.process`, '');
    pushOverride(`filter.${name}.required`, 'false');
  }
  for (const name of merges) {
    pushOverride(`merge.${name}.driver`, '');
  }
  for (const name of diffs) {
    pushOverride(`diff.${name}.textconv`, '');
    pushOverride(`diff.${name}.external`, '');
    pushOverride(`diff.${name}.command`, '');
  }
  if (hasGlobalDiffExternal) {
    pushOverride('diff.external', '');
  }

  return { cliArgs, envOverrides };
}

async function execGit(cwd: string, args: readonly string[]): Promise<RawGitResult> {
  const repoOverrides = collectRepoGitHardeningOverrides(cwd);
  const env = buildScrubbedEnv();
  if (repoOverrides.envOverrides.length > 0) {
    env['GIT_CONFIG_COUNT'] = String(repoOverrides.envOverrides.length);
    for (let i = 0; i < repoOverrides.envOverrides.length; i += 1) {
      const entry = repoOverrides.envOverrides[i];
      if (!entry) continue;
      env[`GIT_CONFIG_KEY_${i}`] = entry.key;
      env[`GIT_CONFIG_VALUE_${i}`] = entry.value;
    }
  }
  try {
    const res = await execFileAsync(
      'git',
      [...GIT_HARDENED_CONFIG_ARGS, ...repoOverrides.cliArgs, ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        env,
      },
    );
    const stdout = typeof res.stdout === 'string' ? res.stdout : '';
    const stderr = typeof res.stderr === 'string' ? res.stderr : '';
    return { ok: true, stdout, stderr };
  } catch (error) {
    const errObj = error as {
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
      code?: unknown;
    };
    const stdout = typeof errObj.stdout === 'string' ? errObj.stdout : '';
    const stderr = typeof errObj.stderr === 'string' ? errObj.stderr : '';
    const message =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : 'git command failed';
    const detail = stderr.trim() || message;
    return { ok: false, stdout, stderr, error: detail };
  }
}

function resolveWorkspaceDir(
  workspaceDir: string,
  options: { readonly create?: boolean } = {},
): { readonly ok: true; readonly dir: string } | { readonly ok: false; readonly error: string } {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
    return { ok: false, error: 'Workspace directory is required' };
  }
  const dir = resolve(workspaceDir);
  if (!existsSync(dir)) {
    if (!options.create) {
      return { ok: false, error: 'Workspace directory does not exist' };
    }
    try {
      mkdirSync(dir, { recursive: true });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to create workspace directory',
      };
    }
  }
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) {
      return { ok: false, error: 'Workspace path is not a directory' };
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Unable to inspect workspace directory',
    };
  }
  return { ok: true, dir };
}

function unquotePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseStatusChanges(stdout: string): {
  readonly branch: string | null;
  readonly changes: Array<{ status: string; path: string; original_path?: string }>;
} {
  let branch: string | null = null;
  const changes: Array<{ status: string; path: string; original_path?: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith('## ')) {
      branch = line.slice(3).trim();
      continue;
    }
    if (line.length < 3) continue;
    const status = line.slice(0, 2);
    const pathPart = line.slice(3);
    const arrow = pathPart.indexOf(' -> ');
    if (arrow >= 0) {
      const original = unquotePath(pathPart.slice(0, arrow));
      const next = unquotePath(pathPart.slice(arrow + 4));
      changes.push({ status, path: next, original_path: original });
    } else {
      changes.push({ status, path: unquotePath(pathPart) });
    }
  }
  return { branch, changes };
}

function parseWorktreePorcelain(stdout: string): Array<Record<string, unknown>> {
  const worktrees: Array<Record<string, unknown>> = [];
  for (const block of stdout.split(/\r?\n\r?\n/)) {
    const trimmedBlock = block.trim();
    if (!trimmedBlock) continue;
    const entry: Record<string, unknown> = {};
    for (const line of trimmedBlock.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        entry.path = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        entry.head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        entry.branch = line.slice('branch '.length).trim();
      } else if (line === 'bare') {
        entry.bare = true;
      } else if (line === 'detached') {
        entry.detached = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        entry.prunable = true;
      }
    }
    if (typeof entry.path === 'string') worktrees.push(entry);
  }
  return worktrees;
}

/**
 * Unified git action runner confined to the task workspace. Every action builds a fixed argv
 * array and executes `git` directly (never through a shell).
 */
export async function runUnifiedGitAction(
  params: UnifiedGitActionParams,
): Promise<UnifiedGitActionResult> {
  const action = params.action;
  if (!GIT_ACTIONS.has(action)) {
    return fail(String(action), `Unsupported git action "${String(action)}"`);
  }
  let rawArgs: Record<string, unknown> = {};
  if (params.args !== undefined) {
    if (!params.args || typeof params.args !== 'object' || Array.isArray(params.args)) {
      return fail(action, 'Git action args must be an object');
    }
    rawArgs = params.args;
  }
  const dangerousKey = findDangerousArgKey(rawArgs);
  if (dangerousKey) {
    return fail(action, `Unsupported git argument "${dangerousKey}"`);
  }

  const workspace = resolveWorkspaceDir(params.workspaceDir, { create: action === 'init' });
  if (!workspace.ok) return fail(action, workspace.error);
  const cwd = workspace.dir;

  const failFromRaw = (raw: RawGitResult): UnifiedGitActionResult =>
    fail(action, raw.error ?? 'git command failed', { stdout: raw.stdout, stderr: raw.stderr });

  switch (action) {
    case 'status': {
      const raw = await execGit(cwd, ['status', '--porcelain=v1', '-b']);
      if (!raw.ok) return failFromRaw(raw);
      const parsed = parseStatusChanges(raw.stdout);
      return succeed(action, raw, {
        branch: parsed.branch,
        clean: parsed.changes.length === 0,
        changes: parsed.changes,
      });
    }

    case 'diff': {
      const pathArg = readString(rawArgs, 'path');
      const staged = readBoolean(rawArgs, 'staged') ?? false;
      const contextRaw = readNumber(rawArgs, 'context_lines', 'contextLines') ?? 3;
      const contextLines = Math.max(0, Math.min(12, Math.floor(contextRaw)));
      const ref = readString(rawArgs, 'ref', 'base');
      let relPath: string | undefined;
      if (pathArg !== undefined) {
        const resolved = resolveGitWorkspacePath(cwd, pathArg);
        if (!resolved.ok || !resolved.absPath) {
          return fail(action, resolved.error ?? 'Invalid diff path');
        }
        relPath = resolved.relPosix ?? '.';
      }
      if (ref !== undefined && !isSafeGitRef(ref)) {
        return fail(action, 'Invalid git ref');
      }
      const gitArgs = [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        `--unified=${contextLines}`,
      ];
      if (staged) gitArgs.push('--cached');
      if (ref !== undefined) gitArgs.push(ref);
      if (relPath !== undefined) gitArgs.push('--', relPath);
      const raw = await execGit(cwd, gitArgs);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, {
        staged,
        context_lines: contextLines,
        path: relPath ?? null,
        empty: raw.stdout.trim().length === 0,
      });
    }

    case 'init': {
      const branch = readString(rawArgs, 'initial_branch', 'branch');
      if (branch !== undefined && !isSafeGitBranchName(branch)) {
        return fail(action, 'Invalid initial branch name');
      }
      const gitArgs = ['init'];
      if (branch !== undefined) gitArgs.push('-b', branch);
      const raw = await execGit(cwd, gitArgs);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, { initialized: true, branch: branch ?? null });
    }

    case 'add': {
      const single = readString(rawArgs, 'path');
      const fromArray = readStringArray(rawArgs, 'paths');
      const requested =
        fromArray !== undefined && fromArray.length > 0
          ? fromArray
          : single !== undefined
            ? [single]
            : ['.'];
      if (requested.length > 200) {
        return fail(action, 'Too many paths for git add (max 200)');
      }
      const relPaths: string[] = [];
      for (const item of requested) {
        const resolved = resolveGitWorkspacePath(cwd, item);
        if (!resolved.ok || !resolved.absPath) {
          return fail(action, resolved.error ?? 'Invalid add path');
        }
        relPaths.push(resolved.relPosix ?? '.');
      }
      const raw = await execGit(cwd, ['add', '--', ...relPaths]);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, { paths: relPaths });
    }

    case 'commit': {
      const message = readString(rawArgs, 'message', 'msg') ?? '';
      const validated = validateGitMessage(message);
      if (!validated.ok || validated.value === undefined) {
        return fail(action, validated.error ?? 'Invalid commit message');
      }
      const all = readBoolean(rawArgs, 'all') ?? false;
      const requestedPaths = readStringArray(rawArgs, 'paths');
      const relPaths: string[] = [];
      if (requestedPaths && requestedPaths.length > 0) {
        if (requestedPaths.length > 200) {
          return fail(action, 'Too many paths for git commit (max 200)');
        }
        for (const item of requestedPaths) {
          const resolved = resolveGitWorkspacePath(cwd, item);
          if (!resolved.ok || !resolved.absPath) {
            return fail(action, resolved.error ?? 'Invalid commit path');
          }
          relPaths.push(resolved.relPosix ?? '.');
        }
      }
      const gitArgs = ['commit'];
      if (all) gitArgs.push('-a');
      gitArgs.push('-m', validated.value);
      if (relPaths.length > 0) gitArgs.push('--', ...relPaths);
      const raw = await execGit(cwd, gitArgs);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, { message: validated.value, all, paths: relPaths });
    }

    case 'branch': {
      const name = readString(rawArgs, 'name', 'branch');
      const list = readBoolean(rawArgs, 'list') ?? false;
      const remove = readBoolean(rawArgs, 'delete') ?? false;
      const force = readBoolean(rawArgs, 'force') ?? false;
      const all = readBoolean(rawArgs, 'all') ?? false;
      if (list || (!name && !remove)) {
        const gitArgs = ['branch', '--list'];
        if (all) gitArgs.push('--all');
        const raw = await execGit(cwd, gitArgs);
        if (!raw.ok) return failFromRaw(raw);
        const branches = raw.stdout
          .split(/\r?\n/)
          .map((line) => line.replace(/^[*+]\s*/, '').trim())
          .filter((line) => line.length > 0);
        return succeed(action, raw, { branches });
      }
      if (name === undefined || !isSafeGitBranchName(name)) {
        return fail(action, 'Invalid branch name');
      }
      if (remove) {
        const raw = await execGit(cwd, ['branch', force ? '-D' : '-d', name]);
        if (!raw.ok) return failFromRaw(raw);
        return succeed(action, raw, { deleted: name, force });
      }
      const raw = await execGit(cwd, ['branch', name]);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, { created: name });
    }

    case 'checkout': {
      const name = readString(rawArgs, 'name', 'branch');
      const create = readBoolean(rawArgs, 'create', 'create_branch') ?? false;
      if (!name) return fail(action, 'checkout requires a branch or ref name');
      if (create) {
        if (!isSafeGitBranchName(name)) return fail(action, 'Invalid branch name');
      } else if (!isSafeGitRef(name)) {
        return fail(action, 'Invalid git ref');
      }
      const gitArgs = ['checkout'];
      if (create) gitArgs.push('-b');
      gitArgs.push(name);
      const raw = await execGit(cwd, gitArgs);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, { branch: name, created: create });
    }

    case 'merge': {
      const name = readString(rawArgs, 'name', 'branch');
      if (!name || !isSafeGitRef(name)) {
        return fail(action, 'merge requires a valid branch or ref name');
      }
      const noFf = readBoolean(rawArgs, 'no_ff', 'no-ff') ?? false;
      const messageRaw = readString(rawArgs, 'message');
      let message: string | undefined;
      if (messageRaw !== undefined) {
        const validated = validateGitMessage(messageRaw);
        if (!validated.ok || validated.value === undefined) {
          return fail(action, validated.error ?? 'Invalid merge message');
        }
        message = validated.value;
      }
      const gitArgs = ['merge'];
      if (noFf) gitArgs.push('--no-ff');
      if (message !== undefined) gitArgs.push('-m', message);
      gitArgs.push(name);
      const raw = await execGit(cwd, gitArgs);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, { merged: name, no_ff: noFf });
    }

    case 'log': {
      const limitRaw = readNumber(rawArgs, 'limit', 'max_count', 'maxCount') ?? 20;
      const limit = Math.max(1, Math.min(200, Math.floor(limitRaw)));
      const pathArg = readString(rawArgs, 'path');
      let relPath: string | undefined;
      if (pathArg !== undefined) {
        const resolved = resolveGitWorkspacePath(cwd, pathArg);
        if (!resolved.ok || !resolved.absPath) {
          return fail(action, resolved.error ?? 'Invalid log path');
        }
        relPath = resolved.relPosix ?? '.';
      }
      const gitArgs = [
        'log',
        `-n${limit}`,
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--pretty=format:%H%x1f%an%x1f%ae%x1f%aI%x1f%s',
      ];
      if (relPath !== undefined) gitArgs.push('--', relPath);
      const raw = await execGit(cwd, gitArgs);
      if (!raw.ok) return failFromRaw(raw);
      const commits: Array<Record<string, unknown>> = [];
      for (const line of raw.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split('\x1f');
        if (parts.length < 5) continue;
        commits.push({
          hash: parts[0] ?? '',
          author: parts[1] ?? '',
          email: parts[2] ?? '',
          date: parts[3] ?? '',
          subject: parts.slice(4).join('\x1f'),
        });
      }
      return succeed(action, raw, { commits, limit });
    }

    case 'show': {
      const ref = readString(rawArgs, 'ref') ?? 'HEAD';
      if (!isSafeGitRef(ref)) return fail(action, 'Invalid git ref');
      const stat = readBoolean(rawArgs, 'stat') ?? false;
      const gitArgs = ['show', '--no-color', '--no-ext-diff', '--no-textconv'];
      if (stat) gitArgs.push('--stat');
      gitArgs.push(ref);
      const raw = await execGit(cwd, gitArgs);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, { ref, stat });
    }

    case 'worktree': {
      const operationRaw = readString(rawArgs, 'operation', 'subaction', 'op');
      const listFlag = readBoolean(rawArgs, 'list') ?? false;
      const removeFlag = readBoolean(rawArgs, 'remove') ?? false;
      const addFlag = readBoolean(rawArgs, 'add') ?? false;
      const pathArg = readString(rawArgs, 'path');
      let operation: 'add' | 'list' | 'remove';
      if (operationRaw !== undefined) {
        if (operationRaw !== 'add' && operationRaw !== 'list' && operationRaw !== 'remove') {
          return fail(action, 'worktree operation must be add, list or remove');
        }
        operation = operationRaw;
      } else if (listFlag || (!removeFlag && !addFlag && pathArg === undefined)) {
        operation = 'list';
      } else if (removeFlag) {
        operation = 'remove';
      } else {
        operation = 'add';
      }

      if (operation === 'list') {
        const raw = await execGit(cwd, ['worktree', 'list', '--porcelain']);
        if (!raw.ok) return failFromRaw(raw);
        return succeed(action, raw, { worktrees: parseWorktreePorcelain(raw.stdout) });
      }

      if (pathArg === undefined) {
        return fail(action, `worktree ${operation} requires a path`);
      }
      const resolvedPath = resolveGitWorkspacePath(cwd, pathArg);
      if (!resolvedPath.ok || !resolvedPath.absPath) {
        return fail(action, resolvedPath.error ?? 'Invalid worktree path');
      }
      const relPath = resolvedPath.relPosix ?? '.';
      if (relPath === '.') {
        return fail(action, 'Worktree path must be a subdirectory of the workspace');
      }

      if (operation === 'remove') {
        const force = readBoolean(rawArgs, 'force') ?? false;
        const gitArgs = ['worktree', 'remove'];
        if (force) gitArgs.push('--force');
        gitArgs.push(relPath);
        const raw = await execGit(cwd, gitArgs);
        if (!raw.ok) return failFromRaw(raw);
        return succeed(action, raw, { removed: relPath, force });
      }

      const branch = readString(rawArgs, 'branch', 'name');
      const create = readBoolean(rawArgs, 'create', 'create_branch') ?? false;
      if (branch !== undefined) {
        if (create) {
          if (!isSafeGitBranchName(branch)) return fail(action, 'Invalid worktree branch name');
        } else if (!isSafeGitRef(branch)) {
          return fail(action, 'Invalid worktree branch/ref');
        }
      } else if (create) {
        return fail(action, 'Creating a worktree branch requires a branch name');
      }
      // Ensure the target does not appear as an existing git-internal or symlink path.
      try {
        if (existsSync(resolvedPath.absPath)) {
          const st = lstatSync(resolvedPath.absPath);
          if (st.isSymbolicLink()) {
            return fail(action, 'Worktree path must not be a symbolic link');
          }
        }
      } catch {
        return fail(action, 'Unable to inspect worktree path');
      }
      const gitArgs = ['worktree', 'add'];
      if (branch !== undefined && create) gitArgs.push('-b', branch);
      gitArgs.push(relPath);
      if (branch !== undefined && !create) gitArgs.push(branch);
      const raw = await execGit(cwd, gitArgs);
      if (!raw.ok) return failFromRaw(raw);
      return succeed(action, raw, {
        added: relPath,
        branch: branch ?? null,
        created_branch: create,
      });
    }

    default:
      return fail(String(action), `Unsupported git action "${String(action)}"`);
  }
}

export interface SubagentGitWorktreeMarker {
  readonly version: 1;
  readonly run_id: string;
  readonly slug: string;
  readonly repo_dir: string;
  readonly worktree_path: string;
  readonly worktree_rel: string;
  readonly branch: string;
  readonly created_at: string;
}

export interface SubagentGitWorktreeHandle {
  readonly repoDir: string;
  readonly runDirAbs: string;
  readonly runDirRel: string;
  readonly worktreeAbs: string;
  readonly worktreeRel: string;
  readonly markerPath: string;
  readonly branch: string;
  readonly createdBranch: boolean;
  readonly baseRef: string | null;
}

/**
 * Allocates an isolated Git worktree for a subagent at `<dataDir>/workspace/runs/<slug>-<shortId>/wt/`
 * over an existing Git repository inside `<dataDir>/workspace/`, using hardened `execGit` (hooks,
 * fsmonitor, custom filter/merge/diff drivers all neutralized). Writes `.ailora-worktree.json` in
 * the parent run directory (outside `wt/`) so `git status` stays clean and Steward housekeeping
 * never prunes an active worktree.
 */
export async function prepareSubagentGitWorktree(input: {
  readonly dataDir: string;
  readonly repoDir: string;
  readonly nameOrSlug: string;
  readonly runId: string;
  readonly branch?: string | undefined;
  readonly baseRef?: string | undefined;
}): Promise<SubagentGitWorktreeHandle> {
  const layout = ensureSharedWorkspaceLayout(input.dataDir);
  const resolvedRepo = resolve(input.repoDir);
  assertNoSymlinkPathWithinRoot(layout.rootAbs, resolvedRepo);
  if (!existsSync(resolvedRepo) || !statSync(resolvedRepo).isDirectory()) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Git worktree source repository directory does not exist',
    );
  }
  const topLevel = await execGit(resolvedRepo, ['rev-parse', '--show-toplevel']);
  if (!topLevel.ok || !topLevel.stdout.trim()) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Target directory is not a Git repository: ${topLevel.error ?? topLevel.stderr}`,
    );
  }
  const repoReal = realpathSync(topLevel.stdout.trim());
  assertNoSymlinkPathWithinRoot(layout.rootAbs, repoReal);

  const allocated = allocateSubagentRunCwd(input.dataDir, input.nameOrSlug, input.runId);
  const worktreeAbs = join(allocated.absPath, 'wt');
  const worktreeRel = `${allocated.dataRelPath}/wt`;
  if (existsSync(worktreeAbs)) {
    throw new AiloraError('ERR_CONFLICT', `Subagent worktree already exists at "${worktreeRel}"`);
  }

  const branchName = input.branch?.trim() || `subagent/${allocated.dirName}`;
  if (!branchName.startsWith('subagent/') || !isSafeGitBranchName(branchName)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Invalid subagent worktree branch "${branchName}" (must start with "subagent/")`,
    );
  }
  const baseRef = input.baseRef?.trim() || null;
  if (baseRef !== null && !isSafeGitRef(baseRef)) {
    throw new AiloraError('ERR_VALIDATION', `Invalid subagent worktree base ref "${baseRef}"`);
  }

  const gitArgs = ['worktree', 'add', '-b', branchName, worktreeAbs];
  if (baseRef) gitArgs.push(baseRef);
  const added = await execGit(repoReal, gitArgs);
  if (!added.ok) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `Failed to create subagent git worktree: ${added.error ?? added.stderr}`,
    );
  }

  const markerPath = join(allocated.absPath, SUBAGENT_WORKTREE_MARKER_FILE);
  const marker: SubagentGitWorktreeMarker = {
    version: 1,
    run_id: input.runId,
    slug: allocated.dirName,
    repo_dir: repoReal,
    worktree_path: worktreeAbs,
    worktree_rel: worktreeRel,
    branch: branchName,
    created_at: new Date().toISOString(),
  };
  writeFileSync(markerPath, JSON.stringify(marker, null, 2), 'utf8');

  return {
    repoDir: repoReal,
    runDirAbs: allocated.absPath,
    runDirRel: allocated.dataRelPath,
    worktreeAbs,
    worktreeRel,
    markerPath,
    branch: branchName,
    createdBranch: true,
    baseRef,
  };
}

/**
 * Cleanly removes a subagent Git worktree created by `prepareSubagentGitWorktree`, prunes stale
 * worktree admin metadata, optionally deletes the `subagent/`-prefixed branch, and removes the
 * active marker so Steward housekeeping can later reclaim the run directory.
 *
 * Security (BLOCK-3): Host-trusted `repoDir`/`worktreeAbs`/`branch` persisted in SQLite
 * `run_context` are authoritative; sandbox-writable `.ailora-worktree.json` is NEVER trusted
 * for worktree path, external repo paths, symlink targets, or non-`subagent/` branches.
 */
export async function cleanupSubagentGitWorktree(input: {
  readonly dataDir?: string | undefined;
  readonly repoDir?: string | undefined;
  readonly worktreeAbs?: string | undefined;
  readonly runDirAbs?: string | undefined;
  readonly branch?: string | undefined;
  readonly deleteBranch?: boolean | undefined;
  readonly force?: boolean | undefined;
}): Promise<{
  readonly ok: boolean;
  readonly removedWorktree: boolean;
  readonly deletedBranch: boolean;
  readonly removedMarker: boolean;
  readonly error?: string | undefined;
}> {
  const failCleanup = (error: string) => ({
    ok: false,
    removedWorktree: false,
    deletedBranch: false,
    removedMarker: false,
    error,
  });

  const runDirAbs = input.runDirAbs
    ? resolve(input.runDirAbs)
    : input.worktreeAbs
      ? dirname(resolve(input.worktreeAbs))
      : undefined;

  let workspaceRootAbs: string;
  let runsRootAbs: string;
  if (input.dataDir) {
    workspaceRootAbs = resolve(input.dataDir, 'workspace');
    runsRootAbs = join(workspaceRootAbs, 'runs');
  } else if (runDirAbs) {
    const candidateRunsRoot = dirname(runDirAbs);
    const candidateWorkspaceRoot = dirname(candidateRunsRoot);
    if (
      basename(candidateRunsRoot) !== 'runs' ||
      basename(candidateWorkspaceRoot) !== 'workspace'
    ) {
      return failCleanup(
        'Refusing worktree cleanup outside "<dataDir>/workspace/runs/" (supply dataDir or a valid workspace/runs path)',
      );
    }
    runsRootAbs = candidateRunsRoot;
    workspaceRootAbs = candidateWorkspaceRoot;
  } else {
    return failCleanup('dataDir or runDirAbs/worktreeAbs inside workspace/runs is required');
  }

  // Validate workspace root & runs root themselves via lstatSync + realpathSync
  try {
    const wsStat = lstatSync(workspaceRootAbs);
    if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
      return failCleanup('Workspace root is not a real directory');
    }
    const runsStat = lstatSync(runsRootAbs);
    if (runsStat.isSymbolicLink() || !runsStat.isDirectory()) {
      return failCleanup('Workspace runs root is not a real directory');
    }
    assertNoSymlinkPathWithinRoot(workspaceRootAbs, runsRootAbs, 'ERR_AUTH_FORBIDDEN');
  } catch (err) {
    return failCleanup(
      err instanceof Error ? err.message : 'Unable to verify workspace roots for worktree cleanup',
    );
  }

  // NEVER trust `marker.worktree_path`: worktree path must come solely from caller or `<runDirAbs>/wt`.
  const effectiveWorktreeAbs = input.worktreeAbs
    ? resolve(input.worktreeAbs)
    : runDirAbs
      ? join(runDirAbs, 'wt')
      : undefined;
  if (!effectiveWorktreeAbs) {
    return failCleanup('worktreeAbs or runDirAbs is required');
  }

  // Enforce strict containment of `effectiveWorktreeAbs` strictly inside `<dataDir>/workspace/runs/`.
  try {
    assertNoSymlinkPathWithinRoot(workspaceRootAbs, effectiveWorktreeAbs, 'ERR_AUTH_FORBIDDEN');
    assertNoSymlinkPathWithinRoot(runsRootAbs, effectiveWorktreeAbs, 'ERR_AUTH_FORBIDDEN');
  } catch (err) {
    return failCleanup(
      err instanceof Error ? err.message : 'Worktree path escapes workspace/runs boundary',
    );
  }
  const relWorktreeFromRuns = relative(runsRootAbs, effectiveWorktreeAbs);
  if (
    !relWorktreeFromRuns ||
    relWorktreeFromRuns === '.' ||
    relWorktreeFromRuns === '..' ||
    relWorktreeFromRuns.startsWith('../') ||
    relWorktreeFromRuns.startsWith('..\\') ||
    isAbsolute(relWorktreeFromRuns)
  ) {
    return failCleanup('Worktree path must be strictly inside workspace/runs/');
  }

  const markerPath = runDirAbs ? join(runDirAbs, SUBAGENT_WORKTREE_MARKER_FILE) : undefined;
  const hasTrustedRepoInput = typeof input.repoDir === 'string' && input.repoDir.trim().length > 0;

  let untrustedMarker: SubagentGitWorktreeMarker | null = null;
  if (!hasTrustedRepoInput && markerPath && existsSync(markerPath)) {
    try {
      assertNoSymlinkPathWithinRoot(runsRootAbs, markerPath, 'ERR_AUTH_FORBIDDEN');
      const st = lstatSync(markerPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        untrustedMarker = JSON.parse(readFileSync(markerPath, 'utf8')) as SubagentGitWorktreeMarker;
      }
    } catch {
      untrustedMarker = null;
    }
  }

  const effectiveRepoDir = hasTrustedRepoInput
    ? resolve(input.repoDir!)
    : untrustedMarker?.repo_dir
      ? resolve(untrustedMarker.repo_dir)
      : undefined;
  let effectiveBranch = hasTrustedRepoInput
    ? input.branch?.trim() || undefined
    : input.branch?.trim() || untrustedMarker?.branch?.trim() || undefined;

  if (!effectiveRepoDir) {
    return failCleanup('repoDir (from trusted run metadata) is required for worktree cleanup');
  }

  // Enforce strict containment of `effectiveRepoDir` inside `<dataDir>/workspace/` (no symlinks,
  // no external host repos, and verified `git rev-parse --show-toplevel` realpath inside workspace).
  let repoReal: string;
  try {
    assertNoSymlinkPathWithinRoot(workspaceRootAbs, effectiveRepoDir, 'ERR_AUTH_FORBIDDEN');
    const repoStat = lstatSync(effectiveRepoDir);
    if (repoStat.isSymbolicLink() || !repoStat.isDirectory()) {
      return failCleanup('Worktree repository directory is not a real directory');
    }
    const workspaceReal = realpathSync(workspaceRootAbs);
    const resolvedRepoReal = realpathSync(effectiveRepoDir);
    assertNoSymlinkPathWithinRoot(workspaceReal, resolvedRepoReal, 'ERR_AUTH_FORBIDDEN');
    const topLevel = await execGit(resolvedRepoReal, ['rev-parse', '--show-toplevel']);
    if (!topLevel.ok || !topLevel.stdout.trim()) {
      return failCleanup(
        `Worktree repository path is not a valid Git repository: ${topLevel.error ?? topLevel.stderr}`,
      );
    }
    repoReal = realpathSync(topLevel.stdout.trim());
    assertNoSymlinkPathWithinRoot(workspaceReal, repoReal, 'ERR_AUTH_FORBIDDEN');
  } catch (err) {
    return failCleanup(
      err instanceof Error ? err.message : 'Repository path escapes workspace boundary',
    );
  }

  // When falling back to untrusted marker metadata (caller did not pass SQLite-trusted repoDir),
  // cross-check against `git -C <repoReal> worktree list --porcelain` so a forged marker inside
  // the sandbox can never target an unrelated repository or branch even inside workspace/.
  if (!hasTrustedRepoInput) {
    const wtList = await execGit(repoReal, ['worktree', 'list', '--porcelain']);
    if (!wtList.ok) {
      return failCleanup('Unable to verify worktree ownership against target repository');
    }
    const entries = parseWorktreePorcelain(wtList.stdout);
    const targetWtReal = existsSync(effectiveWorktreeAbs)
      ? realpathSync(effectiveWorktreeAbs)
      : effectiveWorktreeAbs;
    const matchedEntry = entries.find((entry) => {
      const rawEntryPath = entry['path'];
      if (typeof rawEntryPath !== 'string' || !rawEntryPath) return false;
      try {
        const entryPath = existsSync(rawEntryPath)
          ? realpathSync(rawEntryPath)
          : resolve(rawEntryPath);
        return entryPath.toLowerCase() === targetWtReal.toLowerCase();
      } catch {
        return false;
      }
    });
    if (!matchedEntry) {
      return failCleanup(
        'Refusing worktree cleanup: target worktree is not registered in the claimed repository',
      );
    }
    const rawMatchedBranch = matchedEntry['branch'];
    if (typeof rawMatchedBranch === 'string' && rawMatchedBranch) {
      const registeredBranch = rawMatchedBranch.replace(/^refs\/heads\//, '');
      if (effectiveBranch && effectiveBranch !== registeredBranch) {
        return failCleanup(
          'Refusing worktree cleanup: marker branch does not match registered git worktree branch',
        );
      }
      effectiveBranch = registeredBranch;
    }
  }

  let removedWorktree = false;
  let error: string | undefined;
  if (existsSync(effectiveWorktreeAbs)) {
    const wtStat = lstatSync(effectiveWorktreeAbs);
    if (wtStat.isSymbolicLink()) {
      return failCleanup('Refusing to remove worktree path that is a symbolic link');
    }
    const removeArgs = ['worktree', 'remove'];
    if (input.force) removeArgs.push('--force');
    removeArgs.push(effectiveWorktreeAbs);
    const removed = await execGit(repoReal, removeArgs);
    if (removed.ok) {
      removedWorktree = true;
    } else if (input.force) {
      // Re-verify strict workspace/runs containment & non-symlink immediately before rmSync
      assertNoSymlinkPathWithinRoot(runsRootAbs, effectiveWorktreeAbs, 'ERR_AUTH_FORBIDDEN');
      if (!lstatSync(effectiveWorktreeAbs).isSymbolicLink()) {
        rmSync(effectiveWorktreeAbs, { recursive: true, force: true });
        removedWorktree = true;
      }
    } else {
      error = removed.error ?? removed.stderr;
    }
  } else {
    removedWorktree = true;
  }

  await execGit(repoReal, ['worktree', 'prune']);

  // Strictly restrict branch deletion to `subagent/`-prefixed safe branches (NEVER main/master).
  let deletedBranch = false;
  if (
    removedWorktree &&
    input.deleteBranch === true &&
    effectiveBranch &&
    effectiveBranch.startsWith('subagent/') &&
    isSafeGitBranchName(effectiveBranch)
  ) {
    const br = await execGit(repoReal, ['branch', input.force ? '-D' : '-d', effectiveBranch]);
    deletedBranch = br.ok;
  }

  let removedMarker = false;
  if (removedWorktree && markerPath && existsSync(markerPath)) {
    try {
      assertNoSymlinkPathWithinRoot(runsRootAbs, markerPath, 'ERR_AUTH_FORBIDDEN');
      const mStat = lstatSync(markerPath);
      if (!mStat.isSymbolicLink() && mStat.isFile()) {
        rmSync(markerPath, { force: true });
        removedMarker = true;
      }
    } catch {
      removedMarker = false;
    }
  }

  return {
    ok: removedWorktree && !error,
    removedWorktree,
    deletedBranch,
    removedMarker,
    ...(error ? { error } : {}),
  };
}

/** Lists active subagent Git worktrees recorded under `<dataDir>/workspace/runs/`. */
export function listActiveSubagentGitWorktrees(dataDir: string): SubagentGitWorktreeMarker[] {
  const runsDir = join(resolve(dataDir), 'workspace', 'runs');
  if (!existsSync(runsDir)) return [];
  const results: SubagentGitWorktreeMarker[] = [];
  let entries;
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const markerPath = join(runsDir, entry.name, SUBAGENT_WORKTREE_MARKER_FILE);
    try {
      const st = lstatSync(markerPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const parsed = JSON.parse(
        readFileSync(markerPath, 'utf8'),
      ) as Partial<SubagentGitWorktreeMarker>;
      if (
        parsed.version === 1 &&
        typeof parsed.run_id === 'string' &&
        typeof parsed.repo_dir === 'string' &&
        typeof parsed.worktree_path === 'string' &&
        typeof parsed.branch === 'string'
      ) {
        results.push(parsed as SubagentGitWorktreeMarker);
      }
    } catch {
      // Ignore malformed markers
    }
  }
  return results;
}

import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { buildWorkerChildEnv } from './child-env.js';

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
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

const GIT_HARDENED_CONFIG_ARGS: readonly string[] = [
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
  'credential.helper=',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'tag.gpgSign=false',
  '-c',
  'protocol.ext.allow=never',
];

function buildScrubbedEnv(): Record<string, string> {
  const env = buildWorkerChildEnv();
  env['CI'] = '1';
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_ASKPASS'] = '';
  env['GIT_SSH_COMMAND'] = 'false';
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  env['GIT_CONFIG_GLOBAL'] = process.platform === 'win32' ? 'NUL' : '/dev/null';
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

async function execGit(cwd: string, args: readonly string[]): Promise<RawGitResult> {
  try {
    const res = await execFileAsync('git', [...GIT_HARDENED_CONFIG_ARGS, ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
      env: buildScrubbedEnv(),
    });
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

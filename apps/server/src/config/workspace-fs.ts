import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { AiloraError } from '@ailora/protocol';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xhtml': 'application/xhtml+xml; charset=utf-8',
  '.xht': 'application/xhtml+xml; charset=utf-8',
  '.xml': 'text/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.sql': 'text/sql; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.toml': 'text/toml; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.rb': 'text/x-ruby; charset=utf-8',
  '.php': 'text/x-php; charset=utf-8',
  '.go': 'text/x-go; charset=utf-8',
  '.rs': 'text/x-rust; charset=utf-8',
  '.java': 'text/x-java; charset=utf-8',
  '.c': 'text/x-c; charset=utf-8',
  '.h': 'text/x-c; charset=utf-8',
  '.cpp': 'text/x-c++; charset=utf-8',
  '.hpp': 'text/x-c++; charset=utf-8',
  '.cs': 'text/x-csharp; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.bash': 'text/x-shellscript; charset=utf-8',
  '.zsh': 'text/x-shellscript; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.vue': 'text/plain; charset=utf-8',
  '.svelte': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'text/markdown': '.md',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'text/tab-separated-values': '.tsv',
  'application/json': '.json',
  'text/html': '.html',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};

export function guessMimeType(filePathOrName: string): string {
  const ext = extname(filePathOrName).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export function resolveUploadExt(filename: string, mimeType: string): string {
  const ext = extname(filename)
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, '');
  if (ext && ext.length <= 10) return ext;
  const cleanMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return EXT_BY_MIME[cleanMime] ?? '.bin';
}

const SENSITIVE_SEGMENT_RE =
  /(?:^|[._-])(?:secret|secrets|credential|credentials|token|tokens|password|passwords|passwd|private[-_]?key|api[-_]?key|access[-_]?key|auth[-_]?key|id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:$|[._-])/i;
const SENSITIVE_EXACT_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.netrc',
  'keys',
  'secrets',
  'credentials',
  'passwords',
]);

/** Credential-like path segments skipped by README and search indexing; never global file I/O. */
export function isSensitiveFsPath(relPosix: string): boolean {
  const segments = relPosix
    .split(/[\\/]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.some((seg) => {
    const lower = seg.toLowerCase();
    if (SENSITIVE_EXACT_SEGMENTS.has(lower)) return true;
    return SENSITIVE_SEGMENT_RE.test(seg);
  });
}

const BLOCKED_FS_ROOT_SEGMENTS = new Set([
  'local-runner',
  'host-agent-tools',
  'voice',
  'plugins',
  'external-workspaces',
  'home',
  'local-exec-home',
  'local-exec-cache',
  'logs',
  'cache',
]);

const BLOCKED_WORKSPACE_CHILD_SEGMENTS = new Set(['plugins', 'plugin-data']);

/**
 * Checks whether a single path segment is unconditionally blocked at any depth
 * (vault, dotenv files, private keys, encrypted envelopes, SQLite database files).
 */
export function isBlockedFsSegment(segment: string): boolean {
  const lower = segment.trim().toLowerCase();
  if (!lower) return false;
  if (lower === 'vault' || lower === '.env' || lower.startsWith('.env.')) {
    return true;
  }
  return (
    lower.endsWith('.enc') ||
    lower.endsWith('.key') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.p12') ||
    lower.endsWith('.pfx') ||
    lower.endsWith('.db') ||
    lower.endsWith('.db-wal') ||
    lower.endsWith('.db-shm') ||
    lower.endsWith('.sqlite') ||
    lower.endsWith('.sqlite3') ||
    lower.endsWith('.sqlite-wal') ||
    lower.endsWith('.sqlite-shm')
  );
}

/**
 * Checks whether any segment of a workspace-relative path is unconditionally blocked
 * (vault, dotenv files, keys, SQLite DBs) without blocking user top-level dirs like `plugins/` or `home/`.
 */
export function hasBlockedFsSegment(relPosix: string): boolean {
  const segments = relPosix
    .split(/[\\/]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.');
  return segments.some((seg) => isBlockedFsSegment(seg));
}

/**
 * Evaluates a `<dataDir>`-relative path against root-level internal runtime directories
 * (`local-runner`, `host-agent-tools`, `voice`, `plugins`, `external-workspaces`, `home`,
 * `local-exec-home`, `local-exec-cache`, `logs`, `cache` at segment index 0 only so nested user
 * folders like `workspace/app/src/home/` remain accessible), protected plugin subtrees
 * (`workspace/plugins` and `workspace/plugin-data` only at `segments[0] === 'workspace'`), and
 * unconditionally blocked secret/database segments at any depth (ADR-0111).
 */
export function isBlockedFsPath(relPosix: string): boolean {
  const segments = relPosix
    .split(/[\\/]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.');
  const firstLower = segments[0]?.toLowerCase();
  const secondLower = segments[1]?.toLowerCase();
  if (firstLower && BLOCKED_FS_ROOT_SEGMENTS.has(firstLower)) {
    return true;
  }
  if (
    firstLower === 'workspace' &&
    secondLower &&
    BLOCKED_WORKSPACE_CHILD_SEGMENTS.has(secondLower)
  ) {
    return true;
  }
  for (const seg of segments) {
    if (isBlockedFsSegment(seg)) {
      return true;
    }
  }
  return false;
}

function normalizePosixRel(requestedPath: string): string {
  return requestedPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Resolves a caller-supplied path strictly within `rootDir` while enforcing the Vault denylist.
 */
export function resolveSafeDataPath(
  rootDir: string,
  requestedPath: string,
  options?: { readonly symlinkErrorCode?: ConstructorParameters<typeof AiloraError>[0] },
): { readonly absPath: string; readonly relPosix: string } {
  if (requestedPath.includes('\0')) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Null byte forbidden in path', {
      details: { reason_code: 'workspace_path_outside' },
    });
  }
  const normalized = normalizePosixRel(requestedPath);
  if (isBlockedFsPath(normalized)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Protected credential path cannot be accessed', {
      details: { reason_code: 'protected_path_forbidden' },
    });
  }

  const rootResolved = resolve(rootDir);
  const absResolved = resolve(rootResolved, normalized);
  if (absResolved !== rootResolved && !absResolved.startsWith(rootResolved + sep)) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Path traversal outside device workspace is forbidden',
      { details: { reason_code: 'workspace_path_outside' } },
    );
  }

  const rel =
    absResolved === rootResolved
      ? ''
      : absResolved.slice(rootResolved.length + 1).replace(/\\/g, '/');
  if (isBlockedFsPath(rel)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Protected credential path cannot be accessed', {
      details: { reason_code: 'protected_path_forbidden' },
    });
  }

  // Structural symlink containment: walk every existing segment below rootResolved so a
  // sandbox-created symlink inside tasks/<run-id>/ can never escape to vault.enc, ailora.db,
  // or host files such as /proc/self/environ.
  if (rel) {
    let cursor = rootResolved;
    for (const seg of rel.split('/').filter(Boolean)) {
      cursor = join(cursor, seg);
      let segStat;
      try {
        segStat = lstatSync(cursor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw new AiloraError(
          'ERR_AUTH_FORBIDDEN',
          'Workspace path could not be inspected safely',
          {
            details: { reason_code: 'workspace_path_outside' },
          },
        );
      }
      if (segStat.isSymbolicLink()) {
        throw new AiloraError(
          options?.symlinkErrorCode ?? 'ERR_AUTH_FORBIDDEN',
          'Workspace path cannot be or traverse a symbolic link',
          { details: { reason_code: 'workspace_symlink_forbidden' } },
        );
      }
    }
  }

  if (existsSync(rootResolved) && existsSync(absResolved)) {
    const rootReal = realpathSync(rootResolved);
    const absReal = realpathSync(absResolved);
    if (absReal !== rootReal && !absReal.startsWith(rootReal + sep)) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Resolved path escapes workspace root', {
        details: { reason_code: 'workspace_path_outside' },
      });
    }
    const realRel =
      absReal === rootReal ? '' : absReal.slice(rootReal.length + 1).replace(/\\/g, '/');
    if (isBlockedFsPath(realRel)) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Protected credential path cannot be accessed', {
        details: { reason_code: 'protected_path_forbidden' },
      });
    }
  }

  return { absPath: absResolved, relPosix: rel ? `/${rel}` : '/' };
}

const SANDBOX_SHARED_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.venv',
  'venv',
  'vendor',
  '.pnpm-store',
]);

/**
 * Makes a per-run sandbox workspace traversable and writable by the isolated sandbox process
 * (uid 10001 plus the broker/core primary gid via `--group-add`) without world-writable modes.
 * Docker bind mounts preserve host ownership; without this a hardened container cannot write
 * `/workspace`.
 */
function assertNoSymlinkDirectoryPath(rootDir: string, relPosix: string): void {
  let current = resolve(rootDir);
  for (const segment of relPosix.split('/').filter(Boolean)) {
    current = join(current, segment);
    let st;
    try {
      st = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Sandbox workspace path could not be inspected safely',
      );
    }
    if (st.isSymbolicLink()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Sandbox workspace path cannot be or traverse a symbolic link',
      );
    }
    if (!st.isDirectory()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        'Sandbox workspace path must be a directory',
      );
    }
  }
}

function prepareSiblingSandboxDir(rootDir: string, siblingRel: string, label: string): string {
  const siblingTarget = resolveSafeDataPath(rootDir, siblingRel, {
    symlinkErrorCode: 'ERR_SANDBOX_PATH_VIOLATION',
  });
  assertNoSymlinkDirectoryPath(rootDir, siblingRel);
  const siblingPath = siblingTarget.absPath;
  let siblingExists = true;
  try {
    const siblingStat = lstatSync(siblingPath);
    if (siblingStat.isSymbolicLink() || !siblingStat.isDirectory()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Sandbox ${label} directory cannot be a symbolic link`,
      );
    }
  } catch (error) {
    if (error instanceof AiloraError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      siblingExists = false;
    } else {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Sandbox ${label} directory could not be inspected safely`,
      );
    }
  }
  if (!siblingExists) {
    try {
      mkdirSync(siblingPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new AiloraError(
          'ERR_SANDBOX_PATH_VIOLATION',
          `Sandbox ${label} directory could not be prepared safely`,
        );
      }
    }
    const createdStat = lstatSync(siblingPath);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Sandbox ${label} directory cannot be a symbolic link`,
      );
    }
  }
  try {
    chmodSync(siblingPath, 0o770);
  } catch {
    // Best-effort; Windows bind mounts do not expose POSIX modes.
  }
  return siblingPath;
}

export function prepareSandboxWorkspaceDir(rootDir: string, requestedPath: string): string {
  const target = resolveSafeDataPath(rootDir, requestedPath, {
    symlinkErrorCode: 'ERR_SANDBOX_PATH_VIOLATION',
  });
  assertNoSymlinkDirectoryPath(rootDir, target.relPosix);
  mkdirSync(target.absPath, { recursive: true });
  const targetStat = lstatSync(target.absPath);
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      'Sandbox workspace directory cannot be a symbolic link',
    );
  }
  // Core pre-creates the standard /evidence and /sandbox-home bind sources as siblings
  // outside the sandbox-writable workspace tree for legacy `tasks/<run-id>` workspaces.
  // ADR-0123 shared workspaces (`workspace` or `workspace/...`) must NOT create `-evidence` /
  // `-home` sibling directories inside `<dataDir>/workspace/`; per-run home lives in `local-exec-home`.
  const workspaceRel = target.relPosix.replace(/^\/+/u, '');
  const isSharedWorkspace = workspaceRel === 'workspace' || workspaceRel.startsWith('workspace/');
  if (!isSharedWorkspace) {
    const evidenceRel = workspaceRel.length > 0 ? `${workspaceRel}-evidence` : 'evidence';
    const homeRel = workspaceRel.length > 0 ? `${workspaceRel}-home` : 'home';
    prepareSiblingSandboxDir(rootDir, evidenceRel, 'evidence');
    prepareSiblingSandboxDir(rootDir, homeRel, 'home');
  }
  let visited = 0;
  const visit = (absDir: string) => {
    if (visited > 500) return;
    visited += 1;
    try {
      const st = lstatSync(absDir);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      chmodSync(absDir, 0o770);
    } catch {
      return;
    }
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SANDBOX_SHARED_SKIP_DIRS.has(ent.name)) continue;
      const child = join(absDir, ent.name);
      try {
        const st = lstatSync(child);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          visit(child);
        } else if (st.isFile()) {
          chmodSync(child, (st.mode & 0o111) !== 0 ? 0o770 : 0o660);
        }
      } catch {
        // Best-effort: ignore entries created by another uid we cannot chmod.
      }
    }
  };
  visit(target.absPath);
  return target.absPath;
}

/**
 * Ensures newly created subdirectories and files inside a sandbox workspace remain shared with
 * the sandbox uid without weakening permissions outside the task workspace.
 */
export function relaxSandboxWorkspacePath(absPath: string, workspaceRoot: string): void {
  if (!existsSync(workspaceRoot)) return;
  const normalizedRoot = resolve(workspaceRoot);
  let current = resolve(absPath);
  if (current !== normalizedRoot && !current.startsWith(normalizedRoot + sep)) return;
  try {
    const st = lstatSync(current);
    if (st.isFile() && !st.isSymbolicLink()) chmodSync(current, 0o660);
  } catch {
    // ignore
  }
  while (current === normalizedRoot || current.startsWith(normalizedRoot + sep)) {
    try {
      const st = lstatSync(current);
      if (st.isDirectory() && !st.isSymbolicLink()) chmodSync(current, 0o770);
    } catch {
      // ignore
    }
    if (current === normalizedRoot) break;
    const parent = resolve(current, '..');
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Shell wrapper giving files/directories created inside the sandbox shared group permissions
 * (`0660`/`0770`) so the core process can revise them after the container exits without
 * world-writable modes.
 */
export function sandboxShellCommand(command: string): string[] {
  return ['/bin/sh', '-lc', `umask 007\n${command}`];
}

const RUN_ID_SEED_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SEED_SKIP_TOP_DIRS = new Set(['tool-outputs', '.snapshots', 'quarantine', 'incoming']);
const SEED_DEPENDENCY_TOP_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  'vendor',
  '.pnpm-store',
]);
const DEFAULT_SEED_MAX_ENTRIES = 40_000;
const DEFAULT_SEED_MAX_BYTES = 512 * 1024 * 1024;

export interface SeedWorkspaceOptions {
  readonly dataDir: string | undefined;
  readonly sourceRunId: string;
  readonly targetRunId: string;
  /**
   * `'full'` copies all safe task files + dependency trees (for retrying a failed/interrupted run).
   * `'dependencies_only'` copies only installed dependency directories (`node_modules`, `.venv`, etc.)
   * and `-home` caches so completed-app iterations keep clean read-before-modify semantics on source files.
   */
  readonly mode?: 'full' | 'dependencies_only' | undefined;
  readonly overwriteExisting?: boolean | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxBytes?: number | undefined;
  /**
   * Callers pass `true` when the source run still has active persistent sandbox jobs or a
   * sandbox process that may be writing the source tree; seeding then fails closed instead of
   * racing a live writer.
   */
  readonly sourceHasActiveJobs?: boolean | undefined;
}

export interface SeedWorkspaceResult {
  readonly seeded: boolean;
  readonly mode: 'full' | 'dependencies_only';
  readonly copiedFiles: number;
  readonly copiedSymlinks: number;
  readonly copiedBytes: number;
  readonly skippedUnsafeSymlinks: number;
  readonly truncatedByCap: boolean;
  readonly skippedActiveJobs?: boolean | undefined;
}

function isRelativeLinkTargetContained(
  rawLinkTarget: string,
  dstLinkPath: string,
  treeDstRoot: string,
): boolean {
  if (!rawLinkTarget || rawLinkTarget.includes('\0')) return false;
  if (
    isAbsolute(rawLinkTarget) ||
    rawLinkTarget.startsWith('/') ||
    rawLinkTarget.startsWith('\\') ||
    /^[A-Za-z]:/.test(rawLinkTarget)
  ) {
    return false;
  }
  const resolvedTarget = resolve(dirname(dstLinkPath), rawLinkTarget);
  return resolvedTarget === treeDstRoot || resolvedTarget.startsWith(treeDstRoot + sep);
}

function isAllowedSeedRelTarget(
  targetRelPosix: string,
  isWorkspaceTree: boolean,
  mode: 'full' | 'dependencies_only',
): boolean {
  if (!targetRelPosix || hasBlockedFsSegment(targetRelPosix)) return false;
  if (isWorkspaceTree) {
    const topSeg = targetRelPosix.split('/')[0] ?? '';
    if (SEED_SKIP_TOP_DIRS.has(topSeg)) return false;
    if (mode === 'dependencies_only' && !SEED_DEPENDENCY_TOP_DIRS.has(topSeg)) return false;
  }
  return true;
}

function removeSymlinkEntry(linkPath: string): boolean {
  try {
    unlinkSync(linkPath);
    return true;
  } catch {
    try {
      rmdirSync(linkPath);
      return true;
    } catch {
      return false;
    }
  }
}

const OPEN_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const OPEN_DIRECTORY = fsConstants.O_DIRECTORY ?? 0;
const PROC_FD_ROOT =
  process.platform === 'linux' && existsSync('/proc/self/fd') ? '/proc/self/fd' : null;

function isAbsoluteLinkTarget(rawLinkTarget: string): boolean {
  return (
    isAbsolute(rawLinkTarget) ||
    rawLinkTarget.startsWith('/') ||
    rawLinkTarget.startsWith('\\') ||
    /^[A-Za-z]:/.test(rawLinkTarget)
  );
}

function allowsAbsoluteSeedSymlink(relPosix: string, isWorkspaceTree: boolean): boolean {
  if (!isWorkspaceTree) return true;
  const topSeg = relPosix.split('/')[0] ?? '';
  return SEED_DEPENDENCY_TOP_DIRS.has(topSeg);
}

function isAllowedDependencySymlinkChain(input: {
  readonly realSrcRoot: string;
  readonly relPosix: string;
  readonly lexicalTarget: string | undefined;
  readonly isWorkspaceTree: boolean;
  readonly mode: 'full' | 'dependencies_only';
}): boolean {
  const { lexicalTarget } = input;
  if (!lexicalTarget || !allowsAbsoluteSeedSymlink(input.relPosix, input.isWorkspaceTree)) {
    return false;
  }
  if (lexicalTarget === input.realSrcRoot || !lexicalTarget.startsWith(input.realSrcRoot + sep)) {
    return false;
  }
  const targetRelPosix = lexicalTarget.slice(input.realSrcRoot.length + 1).replace(/\\/g, '/');
  if (!isAllowedSeedRelTarget(targetRelPosix, input.isWorkspaceTree, input.mode)) return false;
  try {
    return lstatSync(lexicalTarget).isSymbolicLink();
  } catch {
    return false;
  }
}

interface OpenedSourceDir {
  readonly browsePath: string;
  close(): void;
}

/**
 * Opens a source directory for traversal. On Linux, traversal happens relative to the pinned
 * directory fd (`/proc/self/fd/<fd>` with `O_NOFOLLOW`), so a concurrent symlink swap in the
 * source workspace cannot redirect host-side copying outside the source tree.
 */
function openSourceDirForRead(dirPath: string): OpenedSourceDir | null {
  if (PROC_FD_ROOT) {
    try {
      const fd = openSync(dirPath, fsConstants.O_RDONLY | OPEN_DIRECTORY | OPEN_NOFOLLOW);
      const st = fstatSync(fd);
      if (!st.isDirectory()) {
        closeSync(fd);
        return null;
      }
      let closed = false;
      return {
        browsePath: `${PROC_FD_ROOT}/${fd}`,
        close: () => {
          if (closed) return;
          closed = true;
          try {
            closeSync(fd);
          } catch {
            // best-effort fd cleanup
          }
        },
      };
    } catch {
      return null;
    }
  }
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return { browsePath: dirPath, close: () => undefined };
  } catch {
    return null;
  }
}

function copyRegularFileSafe(input: {
  readonly srcPath: string;
  readonly dstPath: string;
  readonly expected: {
    readonly dev: number;
    readonly ino: number;
    readonly size: number;
    readonly mode: number;
  };
  readonly remainingBytes: number;
  readonly overwriteExisting: boolean;
}):
  { readonly kind: 'copied'; readonly bytes: number } | { readonly kind: 'truncated' | 'skipped' } {
  if (input.expected.size > input.remainingBytes) return { kind: 'truncated' };
  let srcFd: number;
  try {
    srcFd = openSync(input.srcPath, fsConstants.O_RDONLY | OPEN_NOFOLLOW);
  } catch {
    return { kind: 'skipped' };
  }
  let dstFd: number | null = null;
  let destCreated = false;
  let completed = false;
  try {
    const fst = fstatSync(srcFd);
    if (
      !fst.isFile() ||
      fst.dev !== input.expected.dev ||
      fst.ino !== input.expected.ino ||
      fst.size !== input.expected.size
    ) {
      return { kind: 'skipped' };
    }
    const flags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      OPEN_NOFOLLOW |
      (input.overwriteExisting ? fsConstants.O_TRUNC : fsConstants.O_EXCL);
    try {
      dstFd = openSync(input.dstPath, flags, 0o660);
      destCreated = true;
    } catch {
      return { kind: 'skipped' };
    }
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const read = readSync(srcFd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      if (total + read > input.remainingBytes) {
        return { kind: 'truncated' };
      }
      let written = 0;
      while (written < read) {
        written += writeSync(dstFd, chunk, written, read - written);
      }
      total += read;
    }
    if (total !== fst.size) return { kind: 'skipped' };
    completed = true;
    return { kind: 'copied', bytes: total };
  } catch {
    return { kind: 'skipped' };
  } finally {
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // ignore close failure
      }
    }
    try {
      closeSync(srcFd);
    } catch {
      // ignore close failure
    }
    if (destCreated && !completed) {
      try {
        unlinkSync(input.dstPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

/**
 * Seeds `tasks/<targetRunId>` and `tasks/<targetRunId>-home` from a prior terminal run so
 * retries and app iterations reuse installed dependency trees (`node_modules`, `.venv`,
 * `/sandbox-home` user-space tools) without mutating historical run state or traversing
 * escaping symlinks (ADR-0088).
 */
export function seedWorkspaceFromPriorRun(options: SeedWorkspaceOptions): SeedWorkspaceResult {
  const mode = options.mode ?? 'full';
  const emptyResult: SeedWorkspaceResult = {
    seeded: false,
    mode,
    copiedFiles: 0,
    copiedSymlinks: 0,
    copiedBytes: 0,
    skippedUnsafeSymlinks: 0,
    truncatedByCap: false,
  };
  const dataDir = options.dataDir?.trim();
  const sourceRunId = options.sourceRunId.trim();
  const targetRunId = options.targetRunId.trim();
  if (
    !dataDir ||
    !RUN_ID_SEED_PATTERN.test(sourceRunId) ||
    !RUN_ID_SEED_PATTERN.test(targetRunId) ||
    sourceRunId === targetRunId
  ) {
    return emptyResult;
  }
  if (options.sourceHasActiveJobs === true) {
    return { ...emptyResult, skippedActiveJobs: true };
  }

  let sourceWsAbs: string;
  try {
    sourceWsAbs = resolveSafeDataPath(dataDir, `tasks/${sourceRunId}`).absPath;
    if (!existsSync(sourceWsAbs)) return emptyResult;
    const srcStat = lstatSync(sourceWsAbs);
    if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) return emptyResult;
  } catch {
    return emptyResult;
  }

  const targetWsAbs = prepareSandboxWorkspaceDir(dataDir, `tasks/${targetRunId}`);
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_SEED_MAX_ENTRIES);
  const maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_SEED_MAX_BYTES);
  const overwriteExisting = options.overwriteExisting === true;

  let entriesVisited = 0;
  let copiedFiles = 0;
  let copiedSymlinks = 0;
  let copiedBytes = 0;
  let skippedUnsafeSymlinks = 0;
  let truncatedByCap = false;

  const copyTree = (
    srcDir: string,
    dstDir: string,
    treeDstRoot: string,
    realSrcRoot: string,
    relPrefix: string,
    isWorkspaceTree: boolean,
    copiedDstLinks: string[],
  ): void => {
    if (truncatedByCap) return;
    const sourceDir = openSourceDirForRead(srcDir);
    if (!sourceDir) return;
    let entries;
    let closed = false;
    const closeSource = (): void => {
      if (closed) return;
      closed = true;
      sourceDir.close();
    };
    try {
      entries = readdirSync(sourceDir.browsePath, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    } catch {
      closeSource();
      return;
    }
    try {
      for (const ent of entries) {
        if (entriesVisited >= maxEntries) {
          truncatedByCap = true;
          return;
        }
        const relPosix = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (isWorkspaceTree && !relPrefix) {
          if (SEED_SKIP_TOP_DIRS.has(ent.name)) continue;
          if (mode === 'dependencies_only' && !SEED_DEPENDENCY_TOP_DIRS.has(ent.name)) continue;
        }
        if (hasBlockedFsSegment(relPosix)) continue;

        const srcChild = join(sourceDir.browsePath, ent.name);
        const dstChild = join(dstDir, ent.name);
        let st;
        try {
          st = lstatSync(srcChild);
        } catch {
          continue;
        }
        entriesVisited += 1;

        if (st.isSymbolicLink()) {
          let rawLinkTarget: string;
          try {
            rawLinkTarget = readlinkSync(srcChild);
          } catch {
            skippedUnsafeSymlinks += 1;
            continue;
          }
          const relativeContained = isRelativeLinkTargetContained(
            rawLinkTarget,
            dstChild,
            treeDstRoot,
          );
          const absoluteAllowed =
            !relativeContained &&
            isAbsoluteLinkTarget(rawLinkTarget) &&
            allowsAbsoluteSeedSymlink(relPosix, isWorkspaceTree);
          if (!relativeContained && !absoluteAllowed) {
            skippedUnsafeSymlinks += 1;
            continue;
          }
          let realSrcTarget: string | undefined;
          let skipPostCopyLinkCheck = false;
          if (!absoluteAllowed) {
            // Resolve relative links against the real source root + rel path: `srcChild` may be a
            // `/proc/self/fd/<fd>/...` path whose `..` must not be lexically normalized away.
            const realSrcChild = resolve(realSrcRoot, ...relPosix.split('/'));
            const lexicalTarget = resolve(dirname(realSrcChild), rawLinkTarget);
            try {
              realSrcTarget = realpathSync(lexicalTarget);
            } catch {
              realSrcTarget = undefined;
            }
            if (
              realSrcTarget === undefined ||
              (realSrcTarget !== realSrcRoot && !realSrcTarget.startsWith(realSrcRoot + sep))
            ) {
              // Dependency trees (for example `.venv/bin/python -> python3` where `python3` is an
              // absolute container interpreter link) may chain through an allowed absolute link
              // (even one whose host-side target does not exist). Only allow a one-hop lexical
              // link to a symlink that itself stays inside the allowed dependency tree.
              const chainAllowed = isAllowedDependencySymlinkChain({
                realSrcRoot,
                relPosix,
                lexicalTarget,
                isWorkspaceTree,
                mode,
              });
              if (!chainAllowed) {
                skippedUnsafeSymlinks += 1;
                continue;
              }
              skipPostCopyLinkCheck = true;
              realSrcTarget = undefined;
            } else if (realSrcTarget !== realSrcRoot) {
              const targetRelPosix = realSrcTarget
                .slice(realSrcRoot.length + 1)
                .replace(/\\/g, '/');
              if (!isAllowedSeedRelTarget(targetRelPosix, isWorkspaceTree, mode)) {
                skippedUnsafeSymlinks += 1;
                continue;
              }
            }
          }
          try {
            const existingDst = existsSync(dstChild) ? lstatSync(dstChild) : null;
            if (existingDst) continue;
          } catch {
            // dstChild does not exist
          }
          try {
            let symlinkType: 'file' | 'dir' | undefined;
            if (process.platform === 'win32' && realSrcTarget) {
              try {
                if (lstatSync(realSrcTarget).isDirectory()) {
                  symlinkType = 'dir';
                }
              } catch {
                symlinkType = undefined;
              }
            }
            symlinkSync(rawLinkTarget, dstChild, symlinkType);
            copiedSymlinks += 1;
            // Absolute links in dependency trees/home are container-root paths (for example
            // `.venv/bin/python3 -> /usr/local/bin/python3`) and must not be resolved on the host.
            if (!absoluteAllowed && !skipPostCopyLinkCheck) copiedDstLinks.push(dstChild);
          } catch {
            // Best-effort on Windows hosts without symlink privilege.
          }
          continue;
        }

        if (st.isDirectory()) {
          try {
            if (existsSync(dstChild)) {
              const dstStat = lstatSync(dstChild);
              if (dstStat.isSymbolicLink() || !dstStat.isDirectory()) continue;
            } else {
              mkdirSync(dstChild, { recursive: true });
            }
            try {
              chmodSync(dstChild, 0o770);
            } catch {
              // Best-effort on Windows.
            }
          } catch {
            continue;
          }
          copyTree(
            srcChild,
            dstChild,
            treeDstRoot,
            realSrcRoot,
            relPosix,
            isWorkspaceTree,
            copiedDstLinks,
          );
          if (truncatedByCap) return;
          continue;
        }

        if (st.isFile()) {
          if (copiedBytes + st.size > maxBytes) {
            truncatedByCap = true;
            return;
          }
          const copied = copyRegularFileSafe({
            srcPath: srcChild,
            dstPath: dstChild,
            expected: {
              dev: st.dev,
              ino: st.ino,
              size: st.size,
              mode: st.mode,
            },
            remainingBytes: maxBytes - copiedBytes,
            overwriteExisting,
          });
          if (copied.kind === 'truncated') {
            truncatedByCap = true;
            return;
          }
          if (copied.kind === 'copied') {
            const fileMode = (st.mode & 0o111) !== 0 ? 0o770 : 0o660;
            try {
              chmodSync(dstChild, fileMode);
            } catch {
              // Best-effort on Windows.
            }
            copiedFiles += 1;
            copiedBytes += copied.bytes;
          }
        }
      }
    } finally {
      closeSource();
    }
  };

  const seedRootTree = (
    treeSrcRoot: string,
    treeDstRoot: string,
    isWorkspaceTree: boolean,
  ): void => {
    let realSrcRoot: string;
    try {
      realSrcRoot = realpathSync(treeSrcRoot);
    } catch {
      return;
    }
    const copiedDstLinks: string[] = [];
    copyTree(
      treeSrcRoot,
      treeDstRoot,
      resolve(treeDstRoot),
      realSrcRoot,
      '',
      isWorkspaceTree,
      copiedDstLinks,
    );
    if (copiedDstLinks.length === 0) return;

    let realDstRoot: string;
    try {
      realDstRoot = realpathSync(treeDstRoot);
    } catch {
      for (const linkPath of copiedDstLinks) {
        if (removeSymlinkEntry(linkPath)) {
          copiedSymlinks = Math.max(0, copiedSymlinks - 1);
          skippedUnsafeSymlinks += 1;
        }
      }
      return;
    }

    let remainingLinks = copiedDstLinks;
    let removedAny = true;
    while (removedAny && remainingLinks.length > 0) {
      removedAny = false;
      const survivors: string[] = [];
      for (const linkPath of remainingLinks) {
        let valid = false;
        try {
          const realDstTarget = realpathSync(linkPath);
          if (realDstTarget === realDstRoot) {
            valid = true;
          } else if (realDstTarget.startsWith(realDstRoot + sep)) {
            const dstRelPosix = realDstTarget.slice(realDstRoot.length + 1).replace(/\\/g, '/');
            valid = isAllowedSeedRelTarget(dstRelPosix, isWorkspaceTree, mode);
          }
        } catch {
          valid = false;
        }
        if (valid) {
          survivors.push(linkPath);
        } else {
          removeSymlinkEntry(linkPath);
          copiedSymlinks = Math.max(0, copiedSymlinks - 1);
          skippedUnsafeSymlinks += 1;
          removedAny = true;
        }
      }
      remainingLinks = survivors;
    }
  };

  seedRootTree(sourceWsAbs, targetWsAbs, true);

  try {
    const sourceHomeAbs = resolveSafeDataPath(dataDir, `tasks/${sourceRunId}-home`).absPath;
    const targetHomeAbs = resolveSafeDataPath(dataDir, `tasks/${targetRunId}-home`).absPath;
    if (
      existsSync(sourceHomeAbs) &&
      !lstatSync(sourceHomeAbs).isSymbolicLink() &&
      lstatSync(sourceHomeAbs).isDirectory() &&
      existsSync(targetHomeAbs) &&
      !lstatSync(targetHomeAbs).isSymbolicLink() &&
      lstatSync(targetHomeAbs).isDirectory()
    ) {
      seedRootTree(sourceHomeAbs, targetHomeAbs, false);
    }
  } catch {
    // Home seeding is best-effort.
  }

  return {
    seeded: copiedFiles > 0 || copiedSymlinks > 0,
    mode,
    copiedFiles,
    copiedSymlinks,
    copiedBytes,
    skippedUnsafeSymlinks,
    truncatedByCap,
  };
}

/**
 * ADR-0123 Pillar D: Bounded text/filename search across `<dataDir>/workspace/{projects,files,goals}`
 * (and optional non-internal device roots) for `/api/search` (翻找).
 * Explicitly excludes `.venv`, `venv`, `node_modules`, `__pycache__`, `runs/`, `.scratch/`,
 * `.git`, `plugins/`, `plugin-data/`, `tools/`, `agents/`, symlinks, binary/oversized files,
 * and blocked/sensitive secret paths.
 */
export const SHARED_WORKSPACE_SEARCH_SKIP_DIRS: ReadonlySet<string> = new Set([
  '.venv',
  'venv',
  'node_modules',
  '__pycache__',
  'runs',
  '.scratch',
  '.git',
  '.snapshots',
  'dist',
  'quarantine',
  'plugins',
  'plugin-data',
  'tools',
  'agents',
]);

const SHARED_SEARCH_TEXT_EXT_RE =
  /\.(?:md|markdown|txt|text|json|jsonc|ts|tsx|mts|cts|js|jsx|mjs|cjs|css|html?|xhtml|xml|svg|sql|yml|yaml|toml|ini|csv|tsv|log|py|rb|php|go|rs|java|c|h|cpp|hpp|cs|sh|bash|zsh|ps1)$/i;

export interface SharedWorkspaceSearchHit {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly modified_at: string;
  readonly mime_type: string;
  readonly source: 'device';
  readonly match_kind: 'name' | 'content';
  readonly snippet: string;
}

function makeBoundedSearchSnippet(text: string, query: string, maxChars = 160): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  const lower = compact.toLowerCase();
  const candidates = [query.toLowerCase(), ...query.toLowerCase().split(/\s+/)]
    .map((token) => token.trim())
    .filter(Boolean);
  let hitIndex = -1;
  let hitLength = 0;
  for (const candidate of candidates) {
    const idx = lower.indexOf(candidate);
    if (idx >= 0 && (hitIndex < 0 || idx < hitIndex)) {
      hitIndex = idx;
      hitLength = candidate.length;
    }
  }
  if (maxChars <= 1) return compact.slice(0, Math.max(0, maxChars));
  if (hitIndex < 0) {
    return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
  }
  const start = Math.max(0, hitIndex - 48);
  const end = Math.min(compact.length, hitIndex + hitLength + 72);
  const leading = start > 0 ? 1 : 0;
  let needsSuffix = end < compact.length;
  let budget = Math.max(1, maxChars - leading - (needsSuffix ? 1 : 0));
  let boundedEnd = Math.min(end, start + budget);
  if (boundedEnd < end) {
    needsSuffix = true;
    budget = Math.max(1, maxChars - leading - 1);
    boundedEnd = Math.min(end, start + budget);
  }
  const bounded = compact.slice(start, boundedEnd);
  const result = `${leading ? '…' : ''}${bounded}${needsSuffix ? '…' : ''}`;
  return result.length > maxChars ? result.slice(0, maxChars) : result;
}

function isSearchTextCandidate(relPath: string, mime: string): boolean {
  const base = relPath.split('/').at(-1) ?? '';
  if (base && !base.startsWith('.') && !base.includes('.')) return true;
  const lowerMime = mime.toLowerCase();
  if (
    lowerMime.startsWith('image/') ||
    lowerMime.startsWith('video/') ||
    lowerMime.startsWith('audio/') ||
    lowerMime === 'application/pdf'
  ) {
    return false;
  }
  return (
    lowerMime.startsWith('text/') ||
    lowerMime.includes('json') ||
    SHARED_SEARCH_TEXT_EXT_RE.test(relPath)
  );
}

function readSmallUtf8IfLikelyText(
  absPath: string,
  maxBytes: number,
): {
  readonly size: number;
  readonly mtimeIso: string;
  readonly text: string;
} | null {
  try {
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const fd = openSync(absPath, fsConstants.O_RDONLY | OPEN_NOFOLLOW);
    try {
      const buf = Buffer.allocUnsafe(st.size);
      let readTotal = 0;
      while (readTotal < st.size) {
        const n = readSync(fd, buf, readTotal, st.size - readTotal, readTotal);
        if (n <= 0) break;
        readTotal += n;
      }
      const slice = buf.subarray(0, readTotal);
      const sampleLen = Math.min(slice.byteLength, 4096);
      for (let i = 0; i < sampleLen; i += 1) {
        if (slice[i] === 0) return null;
      }
      const text = slice.toString('utf8');
      const replacementCount = (text.match(/\uFFFD/g) ?? []).length;
      if (text.length === 0 || replacementCount / text.length > 0.05) return null;
      return { size: st.size, mtimeIso: st.mtime.toISOString(), text };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function searchSharedWorkspaceFiles(
  dataDir: string,
  query: string,
  options: {
    readonly maxResults?: number | undefined;
    readonly maxEntries?: number | undefined;
    readonly maxContentReads?: number | undefined;
    readonly maxFileBytes?: number | undefined;
    readonly maxDepth?: number | undefined;
    readonly includeLegacyDeviceRoots?: boolean | undefined;
  } = {},
): SharedWorkspaceSearchHit[] {
  const q = query.trim();
  if (!q) return [];
  const qLower = q.toLowerCase();
  const maxResults = options.maxResults ?? 20;
  const maxEntries = options.maxEntries ?? 500;
  const maxContentReads = options.maxContentReads ?? 80;
  const maxFileBytes = options.maxFileBytes ?? 256 * 1024;
  const maxDepth = options.maxDepth ?? 6;
  const contentTokens = qLower
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && /[\p{L}\p{N}]/u.test(token));

  const rootResolved = resolve(dataDir);
  if (!existsSync(rootResolved)) return [];
  const rootReal = realpathSync(rootResolved);
  const hits: SharedWorkspaceSearchHit[] = [];
  const seenPaths = new Set<string>();
  let visitedEntries = 0;
  let contentReads = 0;

  const isSafeWithinRoot = (absPath: string): boolean => {
    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) return false;
      const real = realpathSync(absPath);
      return real === rootReal || real.startsWith(`${rootReal}${sep}`);
    } catch {
      return false;
    }
  };

  const walk = (
    absDir: string,
    relDir: string,
    depth: number,
    skipNames: ReadonlySet<string>,
  ): void => {
    if (depth > maxDepth || visitedEntries > maxEntries || hits.length >= maxResults) return;
    if (!existsSync(absDir) || !isSafeWithinRoot(absDir)) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (hits.length >= maxResults || visitedEntries > maxEntries) return;
      visitedEntries += 1;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.name.startsWith('.') || isBlockedFsPath(rel) || isSensitiveFsPath(rel)) continue;
      const abs = join(absDir, ent.name);
      if (ent.isSymbolicLink() || !isSafeWithinRoot(abs)) continue;
      if (ent.isDirectory()) {
        if (skipNames.has(ent.name.toLowerCase())) continue;
        walk(abs, rel, depth + 1, SHARED_WORKSPACE_SEARCH_SKIP_DIRS);
        continue;
      }
      if (!ent.isFile()) continue;
      const displayPath = `/${rel}`;
      if (seenPaths.has(displayPath)) continue;
      const nameMatches = ent.name.toLowerCase().includes(qLower);
      if (nameMatches) {
        try {
          const st = lstatSync(abs);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          seenPaths.add(displayPath);
          hits.push({
            path: displayPath,
            name: ent.name,
            size: st.size,
            modified_at: st.mtime.toISOString(),
            mime_type: guessMimeType(ent.name),
            source: 'device',
            match_kind: 'name',
            snippet: makeBoundedSearchSnippet(displayPath, q),
          });
        } catch {
          // ignore transient file
        }
        continue;
      }
      if (contentReads >= maxContentReads || contentTokens.length === 0) continue;
      const mime = guessMimeType(ent.name);
      if (!isSearchTextCandidate(rel, mime)) continue;
      contentReads += 1;
      const loaded = readSmallUtf8IfLikelyText(abs, maxFileBytes);
      if (!loaded) continue;
      const lower = loaded.text.toLowerCase();
      if (!contentTokens.some((token) => lower.includes(token))) continue;
      seenPaths.add(displayPath);
      hits.push({
        path: displayPath,
        name: ent.name,
        size: loaded.size,
        modified_at: loaded.mtimeIso,
        mime_type: mime,
        source: 'device',
        match_kind: 'content',
        snippet: makeBoundedSearchSnippet(loaded.text, q),
      });
    }
  };

  // 1. Search canonical shared workspace persistent user directories: projects, files, goals.
  for (const sub of ['projects', 'files', 'goals'] as const) {
    walk(
      join(rootResolved, 'workspace', sub),
      `workspace/${sub}`,
      0,
      SHARED_WORKSPACE_SEARCH_SKIP_DIRS,
    );
  }

  // 2. Optionally scan non-internal top-level device folders (excluding workspace/ and internal dirs).
  if (options.includeLegacyDeviceRoots !== false && hits.length < maxResults) {
    const topLevelSkip = new Set([
      ...SHARED_WORKSPACE_SEARCH_SKIP_DIRS,
      'workspace',
      'tasks',
      'vault',
      'data',
      'cache',
      'logs',
      'library',
      'library-revisions',
      'memory',
      'bundles',
    ]);
    walk(rootResolved, '', 0, topLevelSkip);
  }

  return hits;
}

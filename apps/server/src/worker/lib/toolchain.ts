import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { basename, join } from 'node:path';

/**
 * Convenience helper for optional zero-config `package.json` script lookup (`test`, `build`).
 * Non-Node projects omit `package.json` and run arbitrary commands via `shell`,
 * `run_tests({ command })`, and `run_build({ command })` (ADR-0088).
 */
export type WorkspacePackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface WorkspaceToolchain {
  /** Null means no package.json manifest/toolchain was recognized at all. */
  readonly package_manager: WorkspacePackageManager | null;
  readonly package_manager_declared: boolean;
  readonly language: 'node' | 'unknown';
  readonly has_test_script: boolean;
  readonly has_build_script: boolean;
  readonly lockfile: string | null;
}

const NODE_MANAGERS: readonly WorkspacePackageManager[] = ['npm', 'pnpm', 'yarn', 'bun'];

function isSafeNonSymlinkDir(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

function closeSafeFd(fd: number | null): void {
  if (fd === null) return;
  try {
    closeSync(fd);
  } catch {
    // best-effort close of a safe probe descriptor
  }
}

/**
 * Opens a direct regular file inside `workspaceAbs` with `O_NOFOLLOW`, using a stable directory
 * descriptor (`/proc/self/fd/<rootFd>/<filename>`) on Linux and then verifying that the opened
 * descriptor's identity still matches the workspace root and candidate path entries. Closes
 * symlink traversal and lstat/realpath-then-read TOCTOU races; fails closed on any mismatch.
 */
export function openSafeWorkspaceRegularFile(
  workspaceAbs: string,
  filename: string,
): number | null {
  let rootFd: number | null = null;
  let fd: number | null = null;
  try {
    if (!filename || filename !== basename(filename)) return null;
    const rootFlags =
      fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
    rootFd = openSync(workspaceAbs, rootFlags);
    const rootFdStat = fstatSync(rootFd);
    if (!rootFdStat.isDirectory()) return null;
    const candidate = join(workspaceAbs, filename);
    const openPath =
      process.platform === 'linux' ? `/proc/self/fd/${rootFd}/${filename}` : candidate;
    fd = openSync(openPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) return null;
    const rootPathStat = lstatSync(workspaceAbs);
    if (
      rootPathStat.isSymbolicLink() ||
      !rootPathStat.isDirectory() ||
      rootPathStat.ino !== rootFdStat.ino ||
      rootPathStat.dev !== rootFdStat.dev
    ) {
      return null;
    }
    const candidatePathStat = lstatSync(candidate);
    if (
      candidatePathStat.isSymbolicLink() ||
      !candidatePathStat.isFile() ||
      candidatePathStat.ino !== fdStat.ino ||
      candidatePathStat.dev !== fdStat.dev
    ) {
      return null;
    }
    const expectedReal = join(realpathSync(workspaceAbs), filename);
    const openedReal =
      process.platform === 'linux' ? realpathSync(`/proc/self/fd/${fd}`) : realpathSync(candidate);
    if (openedReal !== expectedReal) return null;
    const openedFd = fd;
    fd = null;
    return openedFd;
  } catch {
    return null;
  } finally {
    closeSafeFd(fd);
    closeSafeFd(rootFd);
  }
}

export interface SafeWorkspaceFileRead {
  /** Null when the regular file exists safely but could not be read (fail-closed). */
  readonly content: string | null;
}

export function readSafeWorkspaceRegularFile(
  workspaceAbs: string,
  filename: string,
): SafeWorkspaceFileRead | null {
  const fd = openSafeWorkspaceRegularFile(workspaceAbs, filename);
  if (fd === null) return null;
  try {
    return { content: readFileSync(fd, 'utf8') };
  } catch {
    return { content: null };
  } finally {
    closeSafeFd(fd);
  }
}

function hasSafeRegularFile(workspaceAbs: string, filename: string): boolean {
  const fd = openSafeWorkspaceRegularFile(workspaceAbs, filename);
  if (fd === null) return false;
  closeSafeFd(fd);
  return true;
}

const NPM_INIT_PLACEHOLDER_TEST_RE =
  /^echo\s+["']?Error:\s*no test specified["']?\s*&&\s*exit\s+1$/i;

function isPlaceholderTestScript(script: string): boolean {
  return NPM_INIT_PLACEHOLDER_TEST_RE.test(script.trim());
}

/** Detects the Node project package manager from package.json declarations and lockfiles. */
export function detectWorkspaceToolchain(workspaceAbs: string): WorkspaceToolchain {
  if (!isSafeNonSymlinkDir(workspaceAbs)) {
    return {
      package_manager: null,
      package_manager_declared: false,
      language: 'unknown',
      has_test_script: false,
      has_build_script: false,
      lockfile: null,
    };
  }
  const pkgFile = readSafeWorkspaceRegularFile(workspaceAbs, 'package.json');
  if (!pkgFile) {
    return {
      package_manager: null,
      package_manager_declared: false,
      language: 'unknown',
      has_test_script: false,
      has_build_script: false,
      lockfile: null,
    };
  }
  let packageManagerField: string | undefined;
  let scripts: Record<string, unknown> = {};
  let validManifest = false;
  if (pkgFile.content !== null) {
    try {
      const parsed = JSON.parse(pkgFile.content) as {
        packageManager?: unknown;
        scripts?: unknown;
      };
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) validManifest = true;
      if (typeof parsed.packageManager === 'string') packageManagerField = parsed.packageManager;
      if (parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)) {
        scripts = parsed.scripts as Record<string, unknown>;
      }
    } catch {
      validManifest = false;
    }
  }
  if (!validManifest) {
    return {
      package_manager: null,
      package_manager_declared: false,
      language: 'node',
      has_test_script: false,
      has_build_script: false,
      lockfile: null,
    };
  }
  const lockCandidates: Array<{ readonly file: string; readonly pm: WorkspacePackageManager }> = [
    { file: 'pnpm-lock.yaml', pm: 'pnpm' },
    { file: 'yarn.lock', pm: 'yarn' },
    { file: 'bun.lockb', pm: 'bun' },
    { file: 'bun.lock', pm: 'bun' },
    { file: 'package-lock.json', pm: 'npm' },
  ];
  const lock = lockCandidates.find((candidate) => hasSafeRegularFile(workspaceAbs, candidate.file));
  const fieldName = packageManagerField?.split('@')[0];
  let pm: WorkspacePackageManager | null;
  let declared = false;
  if (fieldName !== undefined) {
    if (NODE_MANAGERS.includes(fieldName as WorkspacePackageManager)) {
      pm = fieldName as WorkspacePackageManager;
      declared = true;
    } else {
      pm = null;
    }
  } else if (lock) {
    pm = lock.pm;
    declared = true;
  } else {
    pm = 'npm';
  }
  return {
    package_manager: pm,
    package_manager_declared: declared,
    language: 'node',
    has_test_script:
      typeof scripts['test'] === 'string' &&
      Boolean(String(scripts['test']).trim()) &&
      !isPlaceholderTestScript(String(scripts['test'])),
    has_build_script:
      typeof scripts['build'] === 'string' && Boolean(String(scripts['build']).trim()),
    lockfile: lock?.file ?? null,
  };
}

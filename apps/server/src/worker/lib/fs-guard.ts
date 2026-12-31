import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const HAS_PROC_FD = process.platform === 'linux' && existsSync('/proc/self/fd');
const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const DIR_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

function codedFsError(code: string, message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function pathViolation(message: string): NodeJS.ErrnoException {
  return codedFsError('ERR_PATH_VIOLATION', message);
}

function procFdChild(dirFd: number, name: string): string {
  return `/proc/self/fd/${dirFd}/${name}`;
}

export function normalizeRelPath(
  raw: string,
  rootPrefixes: readonly string[],
):
  | {
      readonly ok: true;
      readonly rel: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  let value = raw.replace(/\\/g, '/').trim();
  if (!value) return { ok: false, error: 'path is empty' };
  if (value.includes('\0')) return { ok: false, error: 'path contains NUL' };
  for (const prefix of rootPrefixes) {
    if (value === prefix || value === prefix.replace(/\/$/, '')) {
      return { ok: true, rel: '.' };
    }
    if (value.startsWith(`${prefix}/`)) {
      value = value.slice(prefix.length + 1);
      break;
    }
  }
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)) {
    return { ok: false, error: 'absolute paths are not allowed' };
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '..' || segment === '.') {
      return { ok: false, error: 'path traversal is not allowed' };
    }
    if (segment.length === 0) continue;
  }
  const rel = segments.filter((segment) => segment.length > 0).join('/');
  if (!rel) return { ok: false, error: 'path is empty' };
  return { ok: true, rel };
}

export function resolveSafeFile(
  rootAbs: string,
  rawPath: string,
  rootPrefixes: readonly string[] = [],
):
  | { readonly ok: true; readonly rel: string; readonly absPath: string }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  const normalized = normalizeRelPath(rawPath, rootPrefixes);
  if (!normalized.ok) return normalized;
  const resolved = resolve(rootAbs, normalized.rel);
  if (resolved !== rootAbs && !resolved.startsWith(rootAbs + sep)) {
    return { ok: false, error: 'path escapes workspace root' };
  }
  let cursor = rootAbs;
  for (const segment of normalized.rel.split('/').filter(Boolean)) {
    cursor = join(cursor, segment);
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        return { ok: false, error: 'symbolic links are not allowed' };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { ok: false, error: 'path could not be inspected safely' };
      }
      break;
    }
  }
  return { ok: true, rel: normalized.rel, absPath: resolved };
}

/** Legacy lstat-walk fallback for platforms without /proc/self/fd directory descriptors. */
function assertSafeDirectoryChainLegacy(rootAbs: string, relDir: string, create: boolean): string {
  const root = resolve(rootAbs);
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    throw pathViolation('Trusted root directory is unavailable');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw pathViolation('Trusted root is not a safe directory');
  }
  const segments = relDir.split(/[\\/]+/).filter((segment) => segment.length > 0);
  let cursor = root;
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.includes('\0')) {
      throw pathViolation('Workspace path is invalid');
    }
    cursor = join(cursor, segment);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw pathViolation('Workspace path could not be inspected safely');
      }
      if (!create) {
        throw error;
      }
      try {
        mkdirSync(cursor, { mode: 0o770 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
      }
      try {
        st = lstatSync(cursor);
      } catch {
        throw pathViolation('Workspace directory could not be verified');
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw pathViolation(
        'Workspace path cannot be or traverse a symbolic link or non-directory',
      );
    }
  }
  return cursor;
}

/**
 * Anchors a directory chain to open directory descriptors (Linux `/proc/self/fd`), closing
 * parent-symlink TOCTOU races against concurrent sandbox processes. Falls back to lstat
 * walk + post-open inode verification on platforms without procfs.
 */
function openSafeDirFd(
  rootAbs: string,
  relDir: string,
  create: boolean,
): { readonly fd: number; readonly absDir: string } {
  if (!HAS_PROC_FD) {
    return { fd: -1, absDir: assertSafeDirectoryChainLegacy(rootAbs, relDir, create) };
  }
  const root = resolve(rootAbs);
  let fd: number;
  try {
    fd = openSync(root, DIR_OPEN_FLAGS);
  } catch {
    throw pathViolation('Trusted root directory is unavailable');
  }
  try {
    const rootStat = fstatSync(fd);
    if (!rootStat.isDirectory()) {
      throw pathViolation('Trusted root is not a safe directory');
    }
    let absDir = root;
    const segments = relDir.split(/[\\/]+/).filter((segment) => segment.length > 0);
    for (const segment of segments) {
      if (segment === '.' || segment === '..' || segment.includes('\0')) {
        throw pathViolation('Workspace path is invalid');
      }
      const childPath = procFdChild(fd, segment);
      let childFd: number;
      try {
        childFd = openSync(childPath, DIR_OPEN_FLAGS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' && create) {
          try {
            mkdirSync(childPath, { mode: 0o770 });
          } catch (mkdirError) {
            if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') {
              throw pathViolation('Workspace directory could not be created safely');
            }
          }
          try {
            childFd = openSync(childPath, DIR_OPEN_FLAGS);
          } catch (retryError) {
            if ((retryError as NodeJS.ErrnoException).code === 'ENOENT') throw retryError;
            throw pathViolation('Workspace directory could not be verified');
          }
        } else if (code === 'ENOENT') {
          throw error;
        } else {
          throw pathViolation(
            'Workspace path cannot be or traverse a symbolic link or non-directory',
          );
        }
      }
      const childStat = fstatSync(childFd);
      if (!childStat.isDirectory()) {
        closeSync(childFd);
        throw pathViolation(
          'Workspace path cannot be or traverse a symbolic link or non-directory',
        );
      }
      closeSync(fd);
      fd = childFd;
      absDir = join(absDir, segment);
    }
    return { fd, absDir };
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // ignore close failure while unwinding
    }
    throw error;
  }
}

export function assertSafeDirectoryChain(rootAbs: string, relDir: string, create: boolean): string {
  if (!HAS_PROC_FD) {
    return assertSafeDirectoryChainLegacy(rootAbs, relDir, create);
  }
  const opened = openSafeDirFd(rootAbs, relDir, create);
  closeSync(opened.fd);
  return opened.absDir;
}

function assertOpenedFileSafe(
  rootAbs: string,
  absPath: string,
  fdStat: ReturnType<typeof fstatSync>,
): void {
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = realpathSync(resolve(rootAbs));
    realFile = realpathSync(absPath);
  } catch {
    throw pathViolation('Workspace file path changed during validation');
  }
  if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) {
    throw pathViolation('Workspace file path escaped its trusted root during validation');
  }
  let pathStat;
  try {
    pathStat = lstatSync(absPath);
  } catch {
    throw pathViolation('Workspace file path changed during validation');
  }
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
    throw pathViolation('Workspace file path cannot be a symbolic link or non-regular file');
  }
  if (pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
    throw pathViolation('Workspace file identity changed during validation');
  }
}

function resolveUnderTrustedRoot(
  rootAbs: string,
  pathOrRel: string,
): {
  readonly root: string;
  readonly absPath: string;
  readonly relPath: string;
} {
  const root = resolve(rootAbs);
  const absPath = isAbsolute(pathOrRel) ? resolve(pathOrRel) : resolve(root, pathOrRel);
  if (absPath !== root && !absPath.startsWith(root + sep)) {
    throw pathViolation('Workspace path escapes its trusted root');
  }
  const relPath = relative(root, absPath);
  if (
    relPath.length === 0 ||
    isAbsolute(relPath) ||
    relPath.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.')
  ) {
    throw pathViolation('Workspace path is invalid');
  }
  return { root, absPath, relPath };
}

function readBoundedFd(fd: number, maxBytes: number): Buffer {
  const fdStat = fstatSync(fd);
  if (!fdStat.isFile()) {
    throw pathViolation('Workspace file is not a regular file');
  }
  if (fdStat.size > maxBytes) {
    throw codedFsError('ERR_FILE_TOO_LARGE', 'Workspace file exceeds its read cap');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const chunk = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const remaining = maxBytes + 1 - total;
    const readLength = Math.min(chunk.length, remaining);
    const read = readSync(fd, chunk, 0, readLength, null);
    if (read <= 0) break;
    total += read;
    if (total > maxBytes) {
      throw codedFsError('ERR_FILE_TOO_LARGE', 'Workspace file exceeds its read cap');
    }
    chunks.push(Buffer.from(chunk.subarray(0, read)));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Safe bounded regular-file read anchored to an open parent directory descriptor on Linux
 * (`O_NOFOLLOW`), with post-open inode/realpath identity verification as the portable fallback.
 */
export function safeReadUnderRoot(rootAbs: string, pathOrRel: string, maxBytes: number): Buffer {
  const { root, absPath, relPath } = resolveUnderTrustedRoot(rootAbs, pathOrRel);
  const segments = relPath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw pathViolation('Workspace file path is invalid');
  }
  const parentRel = segments.slice(0, -1).join(sep);
  const fileName = segments[segments.length - 1]!;
  if (HAS_PROC_FD) {
    const opened = openSafeDirFd(root, parentRel, false);
    try {
      const targetPath = procFdChild(opened.fd, fileName);
      let fd: number;
      try {
        fd = openSync(targetPath, constants.O_RDONLY | NOFOLLOW_FLAG);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') throw error;
        throw pathViolation('Workspace file path cannot be a symbolic link or non-regular file');
      }
      try {
        return readBoundedFd(fd, maxBytes);
      } finally {
        closeSync(fd);
      }
    } finally {
      closeSync(opened.fd);
    }
  }
  assertSafeDirectoryChainLegacy(root, parentRel, false);
  let st;
  try {
    st = lstatSync(absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    throw pathViolation('Workspace file could not be inspected safely');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw pathViolation('Workspace file path cannot be a symbolic link or non-regular file');
  }
  if (st.size > maxBytes) {
    throw codedFsError('ERR_FILE_TOO_LARGE', 'Workspace file exceeds its read cap');
  }
  const fd = openSync(absPath, constants.O_RDONLY | NOFOLLOW_FLAG);
  try {
    const fdStat = fstatSync(fd);
    assertOpenedFileSafe(root, absPath, fdStat);
    return readBoundedFd(fd, maxBytes);
  } finally {
    closeSync(fd);
  }
}

export function safeReadUnderRootIfExists(
  rootAbs: string,
  pathOrRel: string,
  maxBytes: number,
): Buffer | null {
  try {
    return safeReadUnderRoot(rootAbs, pathOrRel, maxBytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Atomically writes a regular file under a trusted root anchored to its validated parent dir. */
export function safeWriteUnderRoot(
  rootAbs: string,
  relPath: string,
  data: string | Buffer,
  mode = 0o660,
): void {
  const { root, absPath, relPath: normalizedRel } = resolveUnderTrustedRoot(rootAbs, relPath);
  const segments = normalizedRel.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw pathViolation('Workspace output path is invalid');
  }
  const dirRel = segments.slice(0, -1).join(sep);
  const fileName = segments[segments.length - 1]!;
  const tempName = `.tmp-${process.pid}-${randomUUID()}`;
  const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  if (HAS_PROC_FD) {
    const opened = openSafeDirFd(root, dirRel, true);
    const tempPath = procFdChild(opened.fd, tempName);
    const targetPath = procFdChild(opened.fd, fileName);
    let fd = -1;
    let closed = false;
    try {
      fd = openSync(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
        0o600,
      );
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) {
        throw pathViolation('Workspace write target is not a regular file');
      }
      let written = 0;
      while (written < buffer.length) {
        const count = writeSync(fd, buffer, written, buffer.length - written);
        if (count <= 0) throw new Error('Workspace atomic write made no progress');
        written += count;
      }
      try {
        fchmodSync(fd, mode);
      } catch {
        // Best-effort on non-POSIX mounts.
      }
      closeSync(fd);
      closed = true;
      try {
        const existing = lstatSync(targetPath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw pathViolation(
            'Workspace write target cannot be a symbolic link or non-regular file',
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      renameSync(tempPath, targetPath);
    } catch (error) {
      if (!closed && fd >= 0) {
        try {
          closeSync(fd);
        } catch {
          // ignore close failure during cleanup
        }
      }
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw error;
    } finally {
      closeSync(opened.fd);
    }
    return;
  }
  const dirAbs = assertSafeDirectoryChainLegacy(root, dirRel, true);
  const tempAbs = join(dirAbs, tempName);
  const fd = openSync(
    tempAbs,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
    0o600,
  );
  let closed = false;
  let tempIdentity: { readonly dev: number; readonly ino: number } | null = null;
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw pathViolation('Workspace write target is not a regular file');
    }
    assertOpenedFileSafe(root, tempAbs, fdStat);
    tempIdentity = { dev: fdStat.dev, ino: fdStat.ino };
    let written = 0;
    while (written < buffer.length) {
      const count = writeSync(fd, buffer, written, buffer.length - written);
      if (count <= 0) throw new Error('Workspace atomic write made no progress');
      written += count;
    }
    try {
      fchmodSync(fd, mode);
    } catch {
      // Best-effort on non-POSIX mounts.
    }
    closeSync(fd);
    closed = true;
    assertSafeDirectoryChainLegacy(root, dirRel, true);
    try {
      const existing = lstatSync(absPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw pathViolation('Workspace write target cannot be a symbolic link or non-regular file');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    renameSync(tempAbs, absPath);
    if (tempIdentity) {
      const renamed = lstatSync(absPath);
      if (
        renamed.isSymbolicLink() ||
        !renamed.isFile() ||
        renamed.dev !== tempIdentity.dev ||
        renamed.ino !== tempIdentity.ino
      ) {
        throw pathViolation('Workspace write target changed during validation');
      }
      const realRoot = realpathSync(root);
      const realTarget = realpathSync(absPath);
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
        throw pathViolation('Workspace write target escaped its trusted root');
      }
    }
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure during cleanup
      }
    }
    try {
      rmSync(tempAbs, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function walkWorkspaceRegularFiles(rootAbs: string, limit = 5_000): string[] {
  const out: string[] = [];
  const visit = (dirAbs: string, relDir: string): void => {
    if (out.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (out.length >= limit) return;
      const abs = join(dirAbs, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) visit(abs, rel);
      else if (st.isFile()) out.push(rel);
    }
  };
  if (existsSync(rootAbs)) visit(rootAbs, '');
  return out;
}

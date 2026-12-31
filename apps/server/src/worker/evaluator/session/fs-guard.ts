import { randomUUID } from 'node:crypto';
import {
  chmodSync,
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
import { resolveSafeDataPath } from '../../../config/workspace-fs.js';
import { codedFsError, evidencePathViolation, MAX_EVIDENCE_LOG_READ_BYTES } from './types.js';

const HAS_PROC_FD = process.platform === 'linux' && existsSync('/proc/self/fd');
const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const DIR_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);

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
  rootPrefixes: readonly string[],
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
    return { ok: false, error: 'path escapes evaluator root' };
  }
  // Reject any symlink in the path chain, even if the final target stays inside the root.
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
    throw evidencePathViolation('Evaluator root directory is unavailable');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw evidencePathViolation('Evaluator root is not a safe directory');
  }
  const segments = relDir.split(/[\\/]+/).filter((segment) => segment.length > 0);
  let cursor = root;
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || segment.includes('\0')) {
      throw evidencePathViolation('Evaluator evidence path is invalid');
    }
    cursor = join(cursor, segment);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw evidencePathViolation('Evaluator evidence path could not be inspected safely');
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
        throw evidencePathViolation('Evaluator evidence directory could not be verified');
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw evidencePathViolation(
        'Evaluator evidence path cannot be or traverse a symbolic link or non-directory',
      );
    }
  }
  return cursor;
}

/**
 * Anchors a directory chain to open directory descriptors (Linux /proc/self/fd), so an
 * untrusted sandbox process cannot swap a parent directory for a symlink between validation
 * and file open/rename. On platforms without procfs it falls back to the lstat walk plus
 * post-open identity verification.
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
    throw evidencePathViolation('Evaluator root directory is unavailable');
  }
  try {
    const rootStat = fstatSync(fd);
    if (!rootStat.isDirectory()) {
      throw evidencePathViolation('Evaluator root is not a safe directory');
    }
    let absDir = root;
    const segments = relDir.split(/[\\/]+/).filter((segment) => segment.length > 0);
    for (const segment of segments) {
      if (segment === '.' || segment === '..' || segment.includes('\0')) {
        throw evidencePathViolation('Evaluator evidence path is invalid');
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
              throw evidencePathViolation(
                'Evaluator evidence directory could not be created safely',
              );
            }
          }
          try {
            childFd = openSync(childPath, DIR_OPEN_FLAGS);
          } catch (retryError) {
            if ((retryError as NodeJS.ErrnoException).code === 'ENOENT') throw retryError;
            throw evidencePathViolation('Evaluator evidence directory could not be verified');
          }
        } else if (code === 'ENOENT') {
          throw error;
        } else {
          throw evidencePathViolation(
            'Evaluator evidence path cannot be or traverse a symbolic link or non-directory',
          );
        }
      }
      const childStat = fstatSync(childFd);
      if (!childStat.isDirectory()) {
        closeSync(childFd);
        throw evidencePathViolation(
          'Evaluator evidence path cannot be or traverse a symbolic link or non-directory',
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

/**
 * Walks an existing directory chain under a trusted root without following symlinks, creating
 * missing components only when requested. Sandbox-writable mounts can contain planted links;
 * host-side reads/writes must never traverse them.
 */
export function assertSafeDirectoryChain(rootAbs: string, relDir: string, create: boolean): string {
  if (!HAS_PROC_FD) {
    return assertSafeDirectoryChainLegacy(rootAbs, relDir, create);
  }
  const opened = openSafeDirFd(rootAbs, relDir, create);
  closeSync(opened.fd);
  return opened.absDir;
}

export function prepareEvidenceDirectories(dataDir: string, evidenceSubdir: string): string {
  const safe = resolveSafeDataPath(dataDir, evidenceSubdir);
  const abs = safe.absPath;
  assertSafeDirectoryChain(dataDir, evidenceSubdir, true);
  for (const sub of ['logs', 'jobs', 'scripts', 'screenshots']) {
    assertSafeDirectoryChain(abs, sub, true);
  }
  for (const dir of [
    abs,
    join(abs, 'logs'),
    join(abs, 'jobs'),
    join(abs, 'scripts'),
    join(abs, 'screenshots'),
  ]) {
    try {
      chmodSync(dir, 0o770);
    } catch {
      // Best-effort on Windows/non-POSIX mounts.
    }
  }
  return abs;
}

/**
 * Post-open verification for platforms without dirfd anchoring: the opened descriptor must
 * still resolve inside the trusted root and match the on-disk path's inode identity.
 */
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
    throw evidencePathViolation('Evaluator file path changed during validation');
  }
  if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) {
    throw evidencePathViolation('Evaluator file path escaped its trusted root during validation');
  }
  let pathStat;
  try {
    pathStat = lstatSync(absPath);
  } catch {
    throw evidencePathViolation('Evaluator file path changed during validation');
  }
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
    throw evidencePathViolation(
      'Evaluator file path cannot be a symbolic link or non-regular file',
    );
  }
  if (pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
    throw evidencePathViolation('Evaluator file identity changed during validation');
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
    throw evidencePathViolation('Evaluator path escapes its trusted root');
  }
  const relPath = relative(root, absPath);
  if (
    relPath.length === 0 ||
    isAbsolute(relPath) ||
    relPath.split(/[\\/]+/).some((segment) => segment === '..' || segment === '.')
  ) {
    throw evidencePathViolation('Evaluator path is invalid');
  }
  return { root, absPath, relPath };
}

/** Reads a bounded regular file from an already-open descriptor. */
function readBoundedFd(fd: number, maxBytes: number): Buffer {
  const fdStat = fstatSync(fd);
  if (!fdStat.isFile()) {
    throw evidencePathViolation('Evaluator file is not a regular file');
  }
  if (fdStat.size > maxBytes) {
    throw codedFsError('ERR_FILE_TOO_LARGE', 'Evaluator file exceeds its read cap');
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
      throw codedFsError('ERR_FILE_TOO_LARGE', 'Evaluator file exceeds its read cap');
    }
    chunks.push(Buffer.from(chunk.subarray(0, read)));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Host-side evidence/snapshot read anchored to an open parent directory descriptor on Linux
 * (closing the parent-symlink TOCTOU), with post-open identity verification as the portable
 * fallback. O_NOFOLLOW rejects a symlink final component; the read is size-capped.
 */
export function safeReadUnderRoot(rootAbs: string, pathOrRel: string, maxBytes: number): Buffer {
  const { root, absPath, relPath } = resolveUnderTrustedRoot(rootAbs, pathOrRel);
  const segments = relPath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw evidencePathViolation('Evaluator file path is invalid');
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
        throw evidencePathViolation(
          'Evaluator file path cannot be a symbolic link or non-regular file',
        );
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
    throw evidencePathViolation('Evaluator file could not be inspected safely');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw evidencePathViolation(
      'Evaluator file path cannot be a symbolic link or non-regular file',
    );
  }
  if (st.size > maxBytes) {
    throw codedFsError('ERR_FILE_TOO_LARGE', 'Evaluator file exceeds its read cap');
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

/** Atomically writes a host-generated evidence file anchored to its validated parent dir. */
export function safeWriteUnderRoot(
  rootAbs: string,
  relPath: string,
  data: string | Buffer,
  mode = 0o660,
): void {
  const { root, absPath, relPath: normalizedRel } = resolveUnderTrustedRoot(rootAbs, relPath);
  const segments = normalizedRel.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw evidencePathViolation('Evaluator output path is invalid');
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
        throw evidencePathViolation('Evaluator write target is not a regular file');
      }
      let written = 0;
      while (written < buffer.length) {
        const count = writeSync(fd, buffer, written, buffer.length - written);
        if (count <= 0) throw new Error('Evaluator evidence write made no progress');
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
          throw evidencePathViolation(
            'Evaluator write target cannot be a symbolic link or non-regular file',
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
      throw evidencePathViolation('Evaluator write target is not a regular file');
    }
    assertOpenedFileSafe(root, tempAbs, fdStat);
    tempIdentity = { dev: fdStat.dev, ino: fdStat.ino };
    let written = 0;
    while (written < buffer.length) {
      const count = writeSync(fd, buffer, written, buffer.length - written);
      if (count <= 0) throw new Error('Evaluator evidence write made no progress');
      written += count;
    }
    try {
      fchmodSync(fd, mode);
    } catch {
      // Best-effort on non-POSIX mounts.
    }
    closeSync(fd);
    closed = true;
    // Revalidate the parent chain immediately before rename; the temp file itself is already
    // pinned inside the trusted root by the post-open identity check above.
    assertSafeDirectoryChainLegacy(root, dirRel, true);
    try {
      const existing = lstatSync(absPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw evidencePathViolation(
          'Evaluator write target cannot be a symbolic link or non-regular file',
        );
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
        throw evidencePathViolation('Evaluator write target changed during validation');
      }
      const realRoot = realpathSync(root);
      const realTarget = realpathSync(absPath);
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
        throw evidencePathViolation('Evaluator write target escaped its trusted root');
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

export function safeWriteEvidence(
  evidenceDirAbs: string,
  relPath: string,
  data: string | Buffer,
  mode = 0o660,
): void {
  safeWriteUnderRoot(evidenceDirAbs, relPath, data, mode);
}

export function safeReadEvidenceIfExists(
  evidenceDirAbs: string,
  relPath: string,
  maxBytes = MAX_EVIDENCE_LOG_READ_BYTES,
): Buffer | null {
  return safeReadUnderRootIfExists(evidenceDirAbs, relPath, maxBytes);
}

export function rootFor(
  artifactDirAbs: string,
  evidenceDirAbs: string,
  input: 'artifact' | 'evidence' | 'scratch_logs',
): {
  readonly rootAbs: string;
  readonly prefixes: readonly string[];
} {
  if (input === 'artifact') {
    return { rootAbs: artifactDirAbs, prefixes: ['/artifact'] };
  }
  if (input === 'evidence') {
    return { rootAbs: evidenceDirAbs, prefixes: ['/evidence'] };
  }
  return {
    rootAbs: join(evidenceDirAbs, 'logs'),
    prefixes: ['/scratch/logs', '/evidence/logs'],
  };
}

export function dataRelativeFor(
  artifactSubdir: string,
  evidenceSubdir: string,
  root: 'artifact' | 'evidence' | 'scratch_logs',
  rel: string,
): string {
  if (root === 'artifact') return `${artifactSubdir}/${rel}`;
  if (root === 'evidence') return `${evidenceSubdir}/${rel}`;
  return `${evidenceSubdir}/logs/${rel}`;
}

export function walkArtifactFiles(rootAbs: string, limit = 5_000): string[] {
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

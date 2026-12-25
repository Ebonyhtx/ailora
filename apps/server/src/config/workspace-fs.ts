import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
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

export function isBlockedFsPath(relPosix: string): boolean {
  const segments = relPosix
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === 'vault' || lower === '.env' || lower.startsWith('.env.')) {
      return true;
    }
    if (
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
    ) {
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

  return { absPath: absResolved, relPosix: rel ? `/${rel}` : '/' };
}

const SANDBOX_SHARED_SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);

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
  const siblingTarget = resolveSafeDataPath(rootDir, siblingRel);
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
  const target = resolveSafeDataPath(rootDir, requestedPath);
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
  // outside the sandbox-writable workspace tree, with shared group modes. The broker's data
  // mount is read-only in compose and Docker would otherwise create a root-owned 0755 dir.
  const workspaceRel = target.relPosix.replace(/^\/+/u, '');
  const evidenceRel = workspaceRel.length > 0 ? `${workspaceRel}-evidence` : 'evidence';
  const homeRel = workspaceRel.length > 0 ? `${workspaceRel}-home` : 'home';
  prepareSiblingSandboxDir(rootDir, evidenceRel, 'evidence');
  prepareSiblingSandboxDir(rootDir, homeRel, 'home');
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
          chmodSync(child, 0o660);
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

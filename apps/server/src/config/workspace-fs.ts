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
  '.xml': 'text/xml; charset=utf-8',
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
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Null byte forbidden in path');
  }
  const normalized = normalizePosixRel(requestedPath);
  if (isBlockedFsPath(normalized)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Protected credential path cannot be accessed');
  }

  const rootResolved = resolve(rootDir);
  const absResolved = resolve(rootResolved, normalized);
  if (absResolved !== rootResolved && !absResolved.startsWith(rootResolved + sep)) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Path traversal outside device workspace is forbidden',
    );
  }

  const rel =
    absResolved === rootResolved
      ? ''
      : absResolved.slice(rootResolved.length + 1).replace(/\\/g, '/');
  if (isBlockedFsPath(rel)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Protected credential path cannot be accessed');
  }

  return { absPath: absResolved, relPosix: rel ? `/${rel}` : '/' };
}

const SANDBOX_SHARED_SKIP_DIRS = new Set(['node_modules', '.git', 'dist']);

/**
 * Makes a per-run sandbox workspace traversable and writable by the isolated sandbox uid
 * (`10001:10001`) while staying usable by the host/core process. Docker bind mounts preserve
 * host ownership; without this a hardened container cannot write `/workspace`.
 */
export function prepareSandboxWorkspaceDir(rootDir: string, requestedPath: string): string {
  const target = resolveSafeDataPath(rootDir, requestedPath);
  mkdirSync(target.absPath, { recursive: true });
  let visited = 0;
  const visit = (absDir: string) => {
    if (visited > 500) return;
    visited += 1;
    try {
      const st = lstatSync(absDir);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      chmodSync(absDir, 0o777);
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
          chmodSync(child, 0o666);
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
  try {
    const st = lstatSync(current);
    if (st.isFile() && !st.isSymbolicLink()) chmodSync(current, 0o666);
  } catch {
    // ignore
  }
  while (current === normalizedRoot || current.startsWith(normalizedRoot + sep)) {
    try {
      const st = lstatSync(current);
      if (st.isDirectory() && !st.isSymbolicLink()) chmodSync(current, 0o777);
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
 * Shell wrapper giving files/directories created inside the sandbox shared permissions
 * (`0666`/`0777`) so the core process can revise them after the container exits.
 */
export function sandboxShellCommand(command: string): string[] {
  return ['/bin/sh', '-lc', `umask 000\n${command}`];
}

import { extname, resolve, sep } from 'node:path';
import { AiloraError } from '@ailora/protocol';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.sql': 'text/sql; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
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

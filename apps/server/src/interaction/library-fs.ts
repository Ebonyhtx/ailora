import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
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
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'text/markdown': '.md',
  'text/plain': '.txt',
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
};

export interface FsEntrySummary {
  readonly name: string;
  readonly path: string;
  readonly kind: 'dir' | 'file';
  readonly size: number;
  readonly modified_at: string;
  readonly mime_type: string;
}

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
  const trimmed = requestedPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed;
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

export function listSafeDirectory(
  rootDir: string,
  requestedPath: string,
): {
  readonly path: string;
  readonly entries: readonly FsEntrySummary[];
} {
  mkdirSync(rootDir, { recursive: true });
  const { absPath, relPosix } = resolveSafeDataPath(rootDir, requestedPath);
  if (!existsSync(absPath)) {
    throw new AiloraError('ERR_NOT_FOUND', `Directory "${relPosix}" not found`);
  }
  const st = statSync(absPath);
  if (!st.isDirectory()) {
    throw new AiloraError('ERR_VALIDATION', `Path "${relPosix}" is not a directory`);
  }

  const prefix = relPosix === '/' ? '' : relPosix;
  const rawEntries = readdirSync(absPath, { withFileTypes: true });
  const items: FsEntrySummary[] = [];

  for (const ent of rawEntries) {
    if (isBlockedFsPath(ent.name)) continue;
    const childRel = `${prefix}/${ent.name}`;
    try {
      const childAbs = join(absPath, ent.name);
      const cst = statSync(childAbs);
      const kind = ent.isDirectory() ? 'dir' : 'file';
      items.push({
        name: ent.name,
        path: childRel,
        kind,
        size: kind === 'dir' ? 0 : cst.size,
        modified_at: cst.mtime.toISOString(),
        mime_type: kind === 'dir' ? 'inode/directory' : guessMimeType(ent.name),
      });
    } catch {
      // Skip transient entries safely
    }
  }

  items.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { path: relPosix, entries: items };
}

export function readSafeFilePreview(
  rootDir: string,
  requestedPath: string,
): {
  readonly path: string;
  readonly name: string;
  readonly kind: 'text' | 'media' | 'binary';
  readonly mime_type: string;
  readonly size: number;
  readonly content?: string | undefined;
  readonly truncated?: boolean | undefined;
  readonly raw_url?: string | undefined;
} {
  const { absPath, relPosix } = resolveSafeDataPath(rootDir, requestedPath);
  if (!existsSync(absPath)) {
    throw new AiloraError('ERR_NOT_FOUND', `File "${relPosix}" not found`);
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new AiloraError('ERR_VALIDATION', `Path "${relPosix}" is not a file`);
  }

  const mime = guessMimeType(absPath);
  const name = relPosix.split('/').at(-1) ?? relPosix;

  if (
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/') ||
    mime === 'application/pdf'
  ) {
    return {
      path: relPosix,
      name,
      kind: 'media',
      mime_type: mime,
      size: st.size,
      raw_url: `/api/fs/raw?path=${encodeURIComponent(relPosix)}`,
    };
  }

  const isText =
    mime.startsWith('text/') ||
    mime.startsWith('application/json') ||
    /\.(?:md|txt|json|ts|tsx|js|jsx|css|html|sql|yml|yaml|log|mjs|cjs)$/i.test(name);

  if (!isText) {
    return {
      path: relPosix,
      name,
      kind: 'binary',
      mime_type: mime,
      size: st.size,
      raw_url: `/api/fs/raw?path=${encodeURIComponent(relPosix)}`,
    };
  }

  const maxPreviewBytes = 512 * 1024;
  const buf = readFileSync(absPath);
  const truncated = buf.byteLength > maxPreviewBytes;
  const slice = truncated ? buf.subarray(0, maxPreviewBytes) : buf;
  return {
    path: relPosix,
    name,
    kind: 'text',
    mime_type: mime,
    size: st.size,
    content: slice.toString('utf8'),
    truncated,
    raw_url: `/api/fs/raw?path=${encodeURIComponent(relPosix)}`,
  };
}

export function writeLibraryFile(rootDir: string, storageRelPath: string, bytes: Buffer): string {
  const { absPath } = resolveSafeDataPath(rootDir, storageRelPath);
  mkdirSync(resolve(absPath, '..'), { recursive: true });
  writeFileSync(absPath, bytes);
  return absPath;
}

export function buildRangedFileResponse(
  absPath: string,
  mimeType: string,
  rangeHeader?: string | undefined,
): Response {
  const bytes = readFileSync(absPath);
  const total = bytes.byteLength;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const requestedEnd = match[2] ? Number.parseInt(match[2], 10) : total - 1;
      const end = Math.min(total - 1, Math.max(start, requestedEnd));
      if (Number.isFinite(start) && start >= 0 && start < total && end >= start) {
        const chunk = bytes.subarray(start, end + 1);
        return new Response(chunk, {
          status: 206,
          headers: {
            'content-type': mimeType,
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${total}`,
            'content-length': String(chunk.byteLength),
            'cache-control': 'no-cache',
          },
        });
      }
    }
  }

  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': mimeType,
      'accept-ranges': 'bytes',
      'content-length': String(total),
      'cache-control': 'no-cache',
    },
  });
}

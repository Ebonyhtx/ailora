import {
  closeSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { AiloraError } from '@ailora/protocol';
import { resolveSafePluginDirectoryPath } from '../config/shared-workspace.js';
import {
  guessMimeType,
  isBlockedFsPath,
  isSensitiveFsPath,
  resolveSafeDataPath,
  resolveUploadExt,
} from '../config/workspace-fs.js';

export {
  guessMimeType,
  isBlockedFsPath,
  isSensitiveFsPath,
  resolveSafeDataPath,
  resolveSafePluginDirectoryPath,
  resolveUploadExt,
};

export interface FsEntrySummary {
  readonly name: string;
  readonly path: string;
  readonly kind: 'dir' | 'file';
  readonly size: number;
  readonly modified_at: string;
  readonly mime_type: string;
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
    if (ent.isSymbolicLink()) continue;
    const childRel = `${prefix}/${ent.name}`;
    if (isBlockedFsPath(childRel)) continue;
    try {
      const childAbs = join(absPath, ent.name);
      const cst = lstatSync(childAbs);
      if (cst.isSymbolicLink()) continue;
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
  const readCap = maxPreviewBytes + 1;
  const targetBuf = Buffer.allocUnsafe(Math.min(readCap, Math.max(0, st.size)));
  let bytesRead = 0;
  if (targetBuf.byteLength > 0) {
    const fd = openSync(absPath, 'r');
    try {
      while (bytesRead < targetBuf.byteLength) {
        const n = readSync(fd, targetBuf, bytesRead, targetBuf.byteLength - bytesRead, bytesRead);
        if (n <= 0) break;
        bytesRead += n;
      }
    } finally {
      closeSync(fd);
    }
  }
  const truncated = bytesRead > maxPreviewBytes || st.size > maxPreviewBytes;
  const slice = targetBuf.subarray(0, Math.min(bytesRead, maxPreviewBytes));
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

export const RAW_FILE_ISOLATION_CSP =
  "sandbox; default-src 'none'; form-action 'none'; frame-ancestors 'none'";

export const PDF_INLINE_ISOLATION_CSP =
  "default-src 'none'; script-src 'none'; object-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

function safeAttachmentFilename(rawName?: string | undefined): string {
  const cleaned = (rawName ?? 'download')
    .replace(/[\r\n"\\]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_')
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 120) : 'download';
}

/**
 * Structural main-origin isolation headers for raw workspace/library downloads.
 * Every non-PDF response is unconditionally sandboxed with `default-src 'none'` and forced
 * to `Content-Disposition: attachment` so active document types (HTML, SVG, XML, MathML, JS)
 * can never execute in the main Ailora origin. `<img>`, `<audio>`, `<video>`, and `fetch()`
 * ignore Content-Disposition and response CSP, keeping media previews intact without relying
 * on a MIME blacklist.
 */
export function buildRawFileSecurityHeaders(
  mimeType: string,
  options?: {
    readonly filename?: string | undefined;
    readonly forceDownload?: boolean | undefined;
  },
): Record<string, string> {
  const isPdf = /^application\/pdf(?:\s*;.*)?$/i.test((mimeType ?? '').trim());
  if (isPdf && !options?.forceDownload) {
    return {
      'content-security-policy': PDF_INLINE_ISOLATION_CSP,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
    };
  }
  const safeName = safeAttachmentFilename(options?.filename);
  const utf8Name = encodeURIComponent(options?.filename?.trim() || safeName);
  return {
    'content-security-policy': RAW_FILE_ISOLATION_CSP,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-disposition': `attachment; filename="${safeName}"; filename*=UTF-8''${utf8Name}`,
  };
}

export function buildRangedFileResponse(
  absPath: string,
  mimeType: string,
  rangeHeader?: string | undefined,
  extraHeaders?: Readonly<Record<string, string>> | undefined,
): Response {
  const st = statSync(absPath);
  const total = st.size;

  if (rangeHeader && total > 0) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const requestedEnd = match[2] ? Number.parseInt(match[2], 10) : total - 1;
      const end = Math.min(total - 1, Math.max(start, requestedEnd));
      if (Number.isFinite(start) && start >= 0 && start < total && end >= start) {
        const chunkLen = end - start + 1;
        const stream = Readable.toWeb(
          createReadStream(absPath, { start, end }),
        ) as ReadableStream<Uint8Array>;
        return new Response(stream, {
          status: 206,
          headers: {
            'content-type': mimeType,
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${total}`,
            'content-length': String(chunkLen),
            'cache-control': 'no-cache',
            ...extraHeaders,
          },
        });
      }
    }
  }

  const body =
    total === 0
      ? new Uint8Array(0)
      : (Readable.toWeb(createReadStream(absPath)) as ReadableStream<Uint8Array>);
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': mimeType,
      'accept-ranges': 'bytes',
      'content-length': String(total),
      'cache-control': 'no-cache',
      ...extraHeaders,
    },
  });
}

/**
 * Purges permanently deleted Collection files after the DB transaction commits. Bundle
 * directories are content-addressed and may be referenced by multiple `library_items` rows
 * (for example a restored/duplicated item); physical deletion happens only when no row still
 * references the same `storage_path`.
 */
export function purgeUnreferencedLibraryPaths(
  db: import('node:sqlite').DatabaseSync,
  dataDir: string,
  relPaths: Iterable<string>,
): void {
  const unique = new Set<string>();
  for (const raw of relPaths) {
    const normalized = raw.trim().replaceAll(String.fromCharCode(92), '/').replace(/^\/+/, '');
    if (normalized) unique.add(normalized);
  }
  for (const relPath of unique) {
    try {
      if (relPath.startsWith('bundles/')) {
        const refs = db
          .prepare('SELECT COUNT(*) AS cnt FROM library_items WHERE storage_path = ?')
          .get(relPath) as { cnt: number };
        if (refs.cnt > 0) continue;
        const safe = resolveSafeDataPath(dataDir, relPath);
        const bundlesRoot = resolve(dataDir, 'bundles');
        if (
          !safe.absPath.startsWith(bundlesRoot + '/') &&
          !safe.absPath.startsWith(bundlesRoot + String.fromCharCode(92))
        ) {
          continue;
        }
        if (!existsSync(safe.absPath)) continue;
        const st = lstatSync(safe.absPath);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          rmSync(safe.absPath, { recursive: true, force: true });
        } else if (st.isFile()) {
          rmSync(safe.absPath, { force: true });
        }
        continue;
      }
      const safe = resolveSafeDataPath(dataDir, relPath);
      if (existsSync(safe.absPath)) {
        const st = lstatSync(safe.absPath);
        if (st.isFile() && !st.isSymbolicLink()) {
          rmSync(safe.absPath, { force: true });
        }
      }
    } catch {
      // Ignore transient cleanup failure; the DB row is already gone.
    }
  }
}

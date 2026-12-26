import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const MIN_COMPRESS_BYTES = 1024;
export const MAX_COMPRESS_BYTES = 16 * 1024 * 1024;

const QVALUE_RE = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/;

export type NegotiatedEncoding = 'br' | 'gzip';

/**
 * RFC 9110 §12.5.3 `Accept-Encoding` negotiation supporting `br`, `gzip`/`x-gzip`,
 * `identity`, wildcard `*`, explicit `q=0` exclusions, and strict q-value parsing.
 */
export function negotiateHttpEncoding(
  acceptEncoding: string | undefined,
): NegotiatedEncoding | null {
  if (!acceptEncoding) return null;
  let brQ: number | undefined;
  let gzipQ: number | undefined;
  let identityQ: number | undefined;
  let wildcardQ: number | undefined;

  for (const rawPart of acceptEncoding.split(',')) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(';').map((seg) => seg.trim());
    const rawCoding = segments[0]?.toLowerCase() ?? '';
    if (!rawCoding) continue;
    const coding = rawCoding === 'x-gzip' ? 'gzip' : rawCoding;
    let q = 1;
    let seenQ = false;
    let invalid = false;
    for (const param of segments.slice(1)) {
      const eq = param.indexOf('=');
      if (eq === -1) {
        invalid = true;
        break;
      }
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key !== 'q' || seenQ) {
        invalid = true;
        break;
      }
      seenQ = true;
      const val = param.slice(eq + 1).trim();
      if (!QVALUE_RE.test(val)) {
        invalid = true;
        break;
      }
      q = Number(val);
    }
    if (invalid) continue;
    if (coding === 'br') {
      brQ = brQ === undefined ? q : Math.max(brQ, q);
    } else if (coding === 'gzip') {
      gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
    } else if (coding === 'identity') {
      identityQ = identityQ === undefined ? q : Math.max(identityQ, q);
    } else if (coding === '*') {
      wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
    }
  }

  const effectiveBr = brQ ?? wildcardQ ?? 0;
  const effectiveGzip = gzipQ ?? wildcardQ ?? 0;
  const effectiveIdentity = identityQ ?? wildcardQ;
  const bestCompressed = Math.max(effectiveBr, effectiveGzip);
  if (bestCompressed <= 0) return null;
  if (effectiveIdentity !== undefined && effectiveIdentity > bestCompressed) {
    return null;
  }
  return effectiveBr >= effectiveGzip ? 'br' : 'gzip';
}

export async function compressTextBuffer(
  raw: Buffer,
  encoding: NegotiatedEncoding,
  options?: {
    readonly brotliQuality?: number | undefined;
    readonly gzipLevel?: number | undefined;
  },
): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliCompressAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: options?.brotliQuality ?? 5,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
      },
    });
  }
  return gzipAsync(raw, { level: options?.gzipLevel ?? 6 });
}

export function bufferToBodyView(body: Buffer): Uint8Array<ArrayBuffer> {
  if (body.buffer instanceof ArrayBuffer) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return new Uint8Array(body);
}

export function appendVaryHeader(existing: string | null, token: string): string {
  if (!existing || !existing.trim()) return token;
  const lower = token.toLowerCase();
  const parts = existing
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === lower || p === '*')) {
    return existing;
  }
  return [...parts, token].join(', ');
}

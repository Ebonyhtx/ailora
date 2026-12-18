import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { AiloraError } from '@ailora/protocol';

export interface ZipInputEntry {
  readonly path: string;
  readonly data: Buffer | string;
  readonly mtime?: Date | undefined;
}

export interface ZipOutputEntry {
  readonly path: string;
  readonly data: Buffer;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function normalizeZipPath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid ZIP entry path');
  }
  if (/^[a-zA-Z]:/.test(rawPath) || rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    throw new AiloraError('ERR_VALIDATION', `Absolute ZIP entry path blocked: "${rawPath}"`);
  }
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  const segments = normalized.split('/');
  const cleanSegments: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') {
      throw new AiloraError('ERR_VALIDATION', `Invalid ZIP path segment in "${rawPath}"`);
    }
    if (seg === '..') {
      throw new AiloraError('ERR_VALIDATION', `Zip-slip traversal blocked: "${rawPath}"`);
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new AiloraError('ERR_VALIDATION', 'Empty ZIP entry path');
  }
  return cleanSegments.join('/');
}

function toDosTimeDate(date: Date): { readonly dosTime: number; readonly dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Pure Node (`node:zlib`) ZIP archive encoder supporting UTF-8 filenames and Store/Deflate.
 */
export function createZipArchive(entries: readonly ZipInputEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const cleanPath = normalizeZipPath(entry.path);
    const nameBuf = Buffer.from(cleanPath, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const checksum = crc32(rawBuf);
    const deflated = rawBuf.length >= 64 ? deflateRawSync(rawBuf, { level: 6 }) : rawBuf;
    const useDeflate = rawBuf.length >= 64 && deflated.length < rawBuf.length;
    const payload = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime ?? new Date());

    const lfh = Buffer.allocUnsafe(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    const cdh = Buffer.allocUnsafe(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(localOffset >>> 0, 42);
    nameBuf.copy(cdh, 46);

    localParts.push(lfh, payload);
    centralParts.push(cdh);
    localOffset += lfh.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralParts.length, 8);
  eocd.writeUInt16LE(centralParts.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length >>> 0, 12);
  eocd.writeUInt32LE(localOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * Safe ZIP archive reader with zip-slip path rejection, entry cap, and decompression-bomb guard.
 */
export function readZipArchive(
  zipBuffer: Buffer,
  options: {
    readonly maxEntries?: number | undefined;
    readonly maxTotalBytes?: number | undefined;
  } = {},
): ZipOutputEntry[] {
  const maxEntries = options.maxEntries ?? 1000;
  const maxTotalBytes = options.maxTotalBytes ?? 128 * 1024 * 1024;

  if (zipBuffer.length < 22) {
    throw new AiloraError('ERR_VALIDATION', 'ZIP buffer too small');
  }

  const minScan = Math.max(0, zipBuffer.length - 65_557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minScan; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid ZIP archive (missing EOCD)');
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  if (entryCount > maxEntries) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `ZIP contains too many entries (${entryCount} > ${maxEntries})`,
    );
  }
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) {
    throw new AiloraError('ERR_VALIDATION', 'Corrupt ZIP central directory bounds');
  }

  const entries: ZipOutputEntry[] = [];
  let cursor = cdOffset;
  let runningBytes = 0;

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > eocdOffset || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new AiloraError('ERR_VALIDATION', 'Corrupt ZIP central directory header');
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuffer.readUInt32LE(cursor + 16);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const declaredSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const externalAttrs = zipBuffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);
    const unixMode = (externalAttrs >>> 16) & 0xffff;

    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    if (unixMode !== 0) {
      const fileType = unixMode & 0xf000;
      if (fileType === 0xa000) {
        throw new AiloraError('ERR_VALIDATION', `Symlink ZIP entry blocked: "${rawName}"`);
      }
      if (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
        throw new AiloraError('ERR_VALIDATION', `Special file ZIP entry blocked: "${rawName}"`);
      }
    }
    cursor += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith('/')) {
      normalizeZipPath(rawName.slice(0, -1));
      continue;
    }

    const safePath = normalizeZipPath(rawName);
    if (declaredSize > maxTotalBytes || runningBytes + declaredSize > maxTotalBytes) {
      throw new AiloraError('ERR_VALIDATION', 'ZIP expanded payload exceeds size limit');
    }

    if (
      localHeaderOffset + 30 > zipBuffer.length ||
      zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Corrupt ZIP local file header');
    }

    const lhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuffer.length) {
      throw new AiloraError('ERR_VALIDATION', 'Truncated ZIP entry payload');
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressedSlice);
    } else if (method === 8) {
      data = inflateRawSync(compressedSlice, {
        maxOutputLength: maxTotalBytes - runningBytes,
      });
    } else {
      throw new AiloraError('ERR_VALIDATION', `Unsupported ZIP compression method: ${method}`);
    }

    runningBytes += data.length;
    if (runningBytes > maxTotalBytes) {
      throw new AiloraError('ERR_VALIDATION', 'ZIP decompressed payload exceeds limit');
    }

    if (crc32(data) !== expectedCrc) {
      throw new AiloraError('ERR_VALIDATION', `ZIP CRC-32 mismatch for "${safePath}"`);
    }

    entries.push({ path: safePath, data });
  }

  return entries;
}

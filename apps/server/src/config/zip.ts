import { inflateRawSync } from 'node:zlib';
import { zipSync, type Zippable } from 'fflate';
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

/**
 * ZIP archive encoder powered by `fflate` supporting UTF-8 filenames and Store/Deflate.
 */
export function createZipArchive(entries: readonly ZipInputEntry[]): Buffer {
  const zippable = Object.create(null) as Zippable;
  const seenPaths = new Set<string>();

  for (const entry of entries) {
    const cleanPath = normalizeZipPath(entry.path);
    if (seenPaths.has(cleanPath)) {
      throw new AiloraError('ERR_VALIDATION', `Duplicate ZIP entry path: "${cleanPath}"`);
    }
    seenPaths.add(cleanPath);
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const bytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
    zippable[cleanPath] = [
      bytes,
      {
        level: rawBuf.length >= 64 ? 6 : 0,
        ...(entry.mtime ? { mtime: entry.mtime } : {}),
      },
    ];
  }

  return Buffer.from(zipSync(zippable));
}

interface ScannedCentralEntry {
  readonly safePath: string;
  readonly method: number;
  readonly expectedCrc: number;
  readonly declaredSize: number;
  readonly dataStart: number;
  readonly dataEnd: number;
}

/**
 * Single-parser Central Directory security validation: rejects multi-disk archives, disk/total
 * entry count mismatches, ZIP64 structures, encrypted entries, Unix symlinks (`0xa000`), special
 * devices, zip-slip paths, duplicate raw/normalized paths, unsupported compression methods,
 * truncated local headers/payloads, and declared decompression bombs.
 */
function scanCentralDirectorySecurity(
  zipBuffer: Buffer,
  maxEntries: number,
  maxTotalBytes: number,
): readonly ScannedCentralEntry[] {
  if (zipBuffer.length < 22) {
    throw new AiloraError('ERR_VALIDATION', 'ZIP buffer too small');
  }

  const minScan = Math.max(0, zipBuffer.length - 65_557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minScan; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid ZIP archive (missing EOCD)');
  }

  const diskNumber = zipBuffer.readUInt16LE(eocdOffset + 4);
  const cdDisk = zipBuffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = zipBuffer.readUInt16LE(eocdOffset + 8);
  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new AiloraError('ERR_VALIDATION', 'Multi-disk ZIP archives are not supported');
  }
  if (entriesOnDisk !== entryCount) {
    throw new AiloraError('ERR_VALIDATION', 'ZIP central directory entry count mismatch');
  }
  const hasZip64Locator =
    eocdOffset >= 20 && zipBuffer.readUInt32LE(eocdOffset - 20) === 0x07064b50;
  if (
    hasZip64Locator ||
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new AiloraError('ERR_VALIDATION', 'ZIP64 archives are not supported');
  }
  if (entryCount > maxEntries) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `ZIP contains too many entries (${entryCount} > ${maxEntries})`,
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new AiloraError('ERR_VALIDATION', 'Corrupt ZIP central directory bounds');
  }

  const scanned: ScannedCentralEntry[] = [];
  const seenRawNames = new Set<string>();
  const seenSafePaths = new Set<string>();
  let cursor = cdOffset;
  let runningDeclaredBytes = 0;

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > eocdOffset || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new AiloraError('ERR_VALIDATION', 'Corrupt ZIP central directory header');
    }
    const generalFlag = zipBuffer.readUInt16LE(cursor + 8);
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

    const entryRecordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryRecordEnd > cdOffset + cdSize || entryRecordEnd > eocdOffset) {
      throw new AiloraError('ERR_VALIDATION', 'Corrupt ZIP central directory entry length');
    }
    if ((generalFlag & 0x0041) !== 0) {
      throw new AiloraError('ERR_VALIDATION', 'Encrypted ZIP entries are not supported');
    }
    if (
      compressedSize === 0xffffffff ||
      declaredSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new AiloraError('ERR_VALIDATION', 'ZIP64 entry fields are not supported');
    }

    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    if (seenRawNames.has(rawName)) {
      throw new AiloraError('ERR_VALIDATION', `Duplicate ZIP entry blocked: "${rawName}"`);
    }
    seenRawNames.add(rawName);

    if (unixMode !== 0) {
      const fileType = unixMode & 0xf000;
      if (fileType === 0xa000) {
        throw new AiloraError('ERR_VALIDATION', `Symlink ZIP entry blocked: "${rawName}"`);
      }
      if (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
        throw new AiloraError('ERR_VALIDATION', `Special file ZIP entry blocked: "${rawName}"`);
      }
    }
    cursor = entryRecordEnd;

    if (rawName.endsWith('/')) {
      normalizeZipPath(rawName.slice(0, -1));
      continue;
    }

    const safePath = normalizeZipPath(rawName);
    if (seenSafePaths.has(safePath)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Duplicate normalized ZIP path blocked: "${safePath}"`,
      );
    }
    seenSafePaths.add(safePath);

    if (method !== 0 && method !== 8) {
      throw new AiloraError('ERR_VALIDATION', `Unsupported ZIP compression method: ${method}`);
    }
    if (declaredSize > maxTotalBytes || runningDeclaredBytes + declaredSize > maxTotalBytes) {
      throw new AiloraError('ERR_VALIDATION', 'ZIP expanded payload exceeds size limit');
    }
    runningDeclaredBytes += declaredSize;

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
    if (dataEnd > zipBuffer.length || dataStart > dataEnd) {
      throw new AiloraError('ERR_VALIDATION', 'Truncated ZIP entry payload');
    }

    scanned.push({ safePath, method, expectedCrc, declaredSize, dataStart, dataEnd });
  }

  if (cursor !== cdOffset + cdSize) {
    throw new AiloraError('ERR_VALIDATION', 'Trailing bytes in ZIP central directory');
  }

  return scanned;
}

/**
 * Native bounded raw-deflate inflate via `node:zlib` `maxOutputLength`: halts inside C++ zlib
 * at `cap` bytes with zero allocation overshoot (preventing multi-gigabyte decompression-bomb OOM)
 * and fails closed if actual size differs from `declaredSize`.
 */
function inflateBoundedRaw(
  compressed: Buffer,
  declaredSize: number,
  maxAllowedBytes: number,
  safePath: string,
): Buffer {
  const cap = Math.min(declaredSize, maxAllowedBytes);
  // node:zlib requires maxOutputLength >= 1; when cap is 0 (empty deflated file or 0-declared
  // bomb), cap C++ zlib at 1 byte and reject any non-empty output as exceeding the limit.
  const zlibMaxOutputLength = Math.max(1, cap);
  let data: Buffer;
  try {
    data = inflateRawSync(compressed, { maxOutputLength: zlibMaxOutputLength });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `ZIP decompressed payload exceeds limit for "${safePath}"`,
      );
    }
    throw new AiloraError(
      'ERR_VALIDATION',
      `Failed to decompress ZIP entry "${safePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (data.byteLength > cap) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `ZIP decompressed payload exceeds limit for "${safePath}"`,
    );
  }
  if (data.byteLength !== declaredSize) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `ZIP declared/actual size mismatch for "${safePath}" (${declaredSize} != ${data.byteLength})`,
    );
  }

  return data;
}

/**
 * Safe ZIP archive reader with single-parser security validation, symlink/special-file/duplicate/
 * ZIP64/encryption rejection, zip-slip normalization, CRC-32 verification, and zero-overshoot
 * native `maxOutputLength` decompression-bomb enforcement.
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
  const scanned = scanCentralDirectorySecurity(zipBuffer, maxEntries, maxTotalBytes);
  if (scanned.length === 0) return [];

  const entries: ZipOutputEntry[] = [];
  let actualBytes = 0;
  for (const item of scanned) {
    const remainingBudget = maxTotalBytes - actualBytes;
    if (item.declaredSize > remainingBudget) {
      throw new AiloraError('ERR_VALIDATION', 'ZIP expanded payload exceeds size limit');
    }

    const compressedSlice = zipBuffer.subarray(item.dataStart, item.dataEnd);
    let data: Buffer;
    if (item.method === 0) {
      if (compressedSlice.byteLength !== item.declaredSize) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `ZIP stored entry size mismatch for "${item.safePath}"`,
        );
      }
      data = Buffer.from(compressedSlice);
    } else {
      data = inflateBoundedRaw(compressedSlice, item.declaredSize, remainingBudget, item.safePath);
    }

    actualBytes += data.byteLength;
    if (actualBytes > maxTotalBytes) {
      throw new AiloraError('ERR_VALIDATION', 'ZIP decompressed payload exceeds limit');
    }
    if (crc32(data) !== item.expectedCrc) {
      throw new AiloraError('ERR_VALIDATION', `ZIP CRC-32 mismatch for "${item.safePath}"`);
    }
    entries.push({ path: item.safePath, data });
  }

  return entries;
}

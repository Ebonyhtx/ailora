import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { resolveSafeDataPath } from './workspace-fs.js';

export const POSTER_CACHE_SUBDIR = 'cache/library-posters';
export const MAX_POSTER_CACHE_FILES = 256;
export const MAX_POSTER_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_SINGLE_POSTER_BYTES = 512 * 1024;
export const POSTER_FFMPEG_TIMEOUT_MS = 10_000;
export const MAX_CONCURRENT_POSTER_EXTRACTIONS = 2;
export const MAX_POSTER_QUEUE_WAITERS = 32;
export const POSTER_HEADER_PROBE_BYTES = 4096;
const FFMPEG_MISSING_RETRY_COOLDOWN_MS = 5 * 60 * 1000;

export type LocalVideoDemuxer = 'mov' | 'matroska,webm' | 'avi' | 'ogg' | 'flv' | 'mpeg' | 'mpegts';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi', '.ogv']);
const ISO_BMFF_BOX_TYPES = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip']);
const ISO_BMFF_PADDING_BOX_TYPES = new Set(['wide', 'free', 'skip']);
const ISO_BMFF_FOLLOWUP_BOX_TYPES = new Set([
  'ftyp',
  'moov',
  'mdat',
  'wide',
  'free',
  'skip',
  'meta',
  'uuid',
  'pdin',
  'styp',
  'sidx',
  'moof',
]);
const DANGEROUS_HEADER_TOKENS = [
  '#extm3u',
  '#ext-x-',
  'ffconcat',
  'concat:',
  'applehttp',
  'rtsp://',
  'rtmp://',
  'file://',
  'subfile:',
  'crypto:',
  '<mpd',
  '<?xml',
  '<!--',
  '<smil',
  '[playlist]',
] as const;
const DANGEROUS_LEADING_PREFIXES = [
  '#extm3u',
  '#ext-x-',
  'ffconcat',
  'concat',
  'http://',
  'https://',
  'rtsp://',
  'rtmp://',
  'rtp://',
  'udp://',
  'tcp://',
  'ftp://',
  'sftp://',
  'file://',
  'applehttp',
  'data:',
  '[playlist]',
  '<?xml',
  '<!--',
  '<mpd',
  '<smil',
  '#!',
] as const;

export interface FfmpegPosterExecResult {
  readonly ok: boolean;
  readonly enoent?: boolean | undefined;
  readonly timedOut?: boolean | undefined;
  readonly killed?: boolean | undefined;
  readonly signal?: NodeJS.Signals | string | null | undefined;
}

export type FfmpegPosterExecFn = (
  ffmpegBin: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly env: NodeJS.ProcessEnv;
  },
) => Promise<FfmpegPosterExecResult>;

export type LibraryPosterResult =
  | {
      readonly kind: 'ok';
      readonly bytes: Buffer;
      readonly mimeType: 'image/jpeg';
      readonly etag: string;
      readonly cached: boolean;
    }
  | {
      readonly kind: 'unavailable';
      readonly reason:
        'not_video' | 'missing_source' | 'invalid_container' | 'ffmpeg_missing' | 'extract_failed';
    };

export interface ExtractLibraryPosterInput {
  readonly dataDir: string;
  readonly itemId: string;
  readonly contentHash: string;
  readonly storagePath: string;
  readonly mimeType: string;
  readonly ffmpegBin?: string | undefined;
  readonly maxCacheFiles?: number | undefined;
  readonly maxCacheBytes?: number | undefined;
  readonly execFn?: FfmpegPosterExecFn | undefined;
}

let testExecOverride: FfmpegPosterExecFn | null = null;
let ffmpegMissingUntilMs = 0;
const inFlightExtractions = new Map<string, Promise<LibraryPosterResult>>();
let activePosterExtractions = 0;
const posterWaitQueue: Array<() => void> = [];

/**
 * Test-only hook to inject a deterministic `ffmpeg` runner without touching host binaries.
 */
export function setLibraryPosterExecOverrideForTests(fn: FfmpegPosterExecFn | null): void {
  testExecOverride = fn;
  ffmpegMissingUntilMs = 0;
  inFlightExtractions.clear();
}

export function isVideoLibraryItem(mimeType: string, storagePath: string): boolean {
  const cleanMime = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (cleanMime.startsWith('video/')) return true;
  const ext = extname(storagePath).toLowerCase();
  return VIDEO_EXTENSIONS.has(ext);
}

function isPrintableAsciiFourCC(buf: Buffer, offset: number): boolean {
  if (buf.byteLength < offset + 4) return false;
  for (let i = 0; i < 4; i += 1) {
    const b = buf[offset + i]!;
    if (b < 0x20 || b > 0x7e) return false;
  }
  return true;
}

/**
 * Pre-flight binary video container detection before spawning `ffmpeg` (BLOCK-1 SSRF / local file
 * read defense): rejects text/playlist/DASH/XML/concat payloads disguised as video files and maps
 * recognized local single-file binary video headers to a strict FFmpeg input demuxer name passed
 * via `-f <demuxer>` alongside `-protocol_whitelist file` before `-i`.
 *
 * Mid-binary `http://` / `https://` strings are intentionally NOT banned once demuxer + protocol
 * locking is enforced, so standard `libx264` MP4s (SEI banner `http://www.videolan.org/x264.html`)
 * and Premiere/GoPro/faststart MP4s with XMP `http://ns.adobe.com/xap/1.0/` extract cleanly.
 */
export function detectLocalVideoContainerDemuxer(header: Buffer): LocalVideoDemuxer | null {
  if (header.byteLength < 4) return null;

  const probeSlice =
    header.byteLength > POSTER_HEADER_PROBE_BYTES
      ? header.subarray(0, POSTER_HEADER_PROBE_BYTES)
      : header;
  const latin1Lower = probeSlice.toString('latin1').toLowerCase();
  const withoutBom =
    probeSlice.byteLength >= 3 &&
    probeSlice[0] === 0xef &&
    probeSlice[1] === 0xbb &&
    probeSlice[2] === 0xbf
      ? latin1Lower.slice(3)
      : latin1Lower;
  const leadingTrimmed = withoutBom.trimStart();

  for (const prefix of DANGEROUS_LEADING_PREFIXES) {
    if (leadingTrimmed.startsWith(prefix)) return null;
  }
  for (const token of DANGEROUS_HEADER_TOKENS) {
    if (latin1Lower.includes(token)) return null;
  }

  // 1. ISO BMFF (MP4 / MOV / M4V / 3GP): 32-bit BE size + 4-byte box type (`ftyp`, `moov`, `mdat`, ...)
  if (probeSlice.byteLength >= 8) {
    const boxSize = probeSlice.readUInt32BE(0);
    const boxType = probeSlice.subarray(4, 8).toString('ascii');
    if (ISO_BMFF_BOX_TYPES.has(boxType)) {
      if (boxType === 'ftyp') {
        if (
          probeSlice.byteLength >= 12 &&
          boxSize >= 12 &&
          boxSize <= 65_536 &&
          isPrintableAsciiFourCC(probeSlice, 8)
        ) {
          return 'mov';
        }
      } else if (boxSize === 0 || boxSize === 1 || (boxSize >= 8 && probeSlice[0]! < 0x20)) {
        if (ISO_BMFF_PADDING_BOX_TYPES.has(boxType) && boxSize >= 8) {
          if (boxSize + 8 <= probeSlice.byteLength) {
            const nextBoxType = probeSlice.subarray(boxSize + 4, boxSize + 8).toString('ascii');
            if (!ISO_BMFF_FOLLOWUP_BOX_TYPES.has(nextBoxType)) {
              return null;
            }
          }
        }
        return 'mov';
      }
    }
  }

  // 2. EBML (WebM / Matroska MKV): 0x1A 0x45 0xDF 0xA3
  if (
    probeSlice[0] === 0x1a &&
    probeSlice[1] === 0x45 &&
    probeSlice[2] === 0xdf &&
    probeSlice[3] === 0xa3
  ) {
    return 'matroska,webm';
  }

  // 3. AVI: "RIFF" <size> "AVI "
  if (
    probeSlice.byteLength >= 12 &&
    probeSlice.subarray(0, 4).toString('ascii') === 'RIFF' &&
    probeSlice.subarray(8, 12).toString('ascii') === 'AVI '
  ) {
    return 'avi';
  }

  // 4. Ogg (OGV / OGG): "OggS"
  if (probeSlice.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'ogg';
  }

  // 5. FLV: "FLV" + version 0x01
  if (probeSlice.subarray(0, 3).toString('ascii') === 'FLV' && probeSlice[3] === 0x01) {
    return 'flv';
  }

  // 6. MPEG-PS: pack start code 0x000001BA or sequence header 0x000001B3
  if (
    probeSlice[0] === 0x00 &&
    probeSlice[1] === 0x00 &&
    probeSlice[2] === 0x01 &&
    (probeSlice[3] === 0xba || probeSlice[3] === 0xb3)
  ) {
    return 'mpeg';
  }

  // 7. MPEG-TS: require >= 3 consecutive 0x47 sync bytes at 188-byte packet stride (0, 188, 376)
  //    or 192-byte BDAV M2TS stride (4, 196, 388) so 2-byte ASCII 'G' polyglots cannot match.
  if (
    probeSlice.byteLength >= 377 &&
    probeSlice[0] === 0x47 &&
    probeSlice[188] === 0x47 &&
    probeSlice[376] === 0x47
  ) {
    return 'mpegts';
  }
  if (
    probeSlice.byteLength >= 389 &&
    probeSlice[4] === 0x47 &&
    probeSlice[196] === 0x47 &&
    probeSlice[388] === 0x47
  ) {
    return 'mpegts';
  }

  return null;
}

export function validateLocalVideoContainerHeader(header: Buffer): boolean {
  return detectLocalVideoContainerDemuxer(header) !== null;
}

function readFileHeaderBytes(absPath: string, maxBytes = POSTER_HEADER_PROBE_BYTES): Buffer | null {
  let fd: number | null = null;
  try {
    fd = openSync(absPath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return null;
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

async function acquirePosterExtractionSlot(): Promise<boolean> {
  if (activePosterExtractions < MAX_CONCURRENT_POSTER_EXTRACTIONS) {
    activePosterExtractions += 1;
    return true;
  }
  if (posterWaitQueue.length >= MAX_POSTER_QUEUE_WAITERS) {
    return false;
  }
  await new Promise<void>((resolveWait) => {
    posterWaitQueue.push(resolveWait);
  });
  return true;
}

function releasePosterExtractionSlot(): void {
  const next = posterWaitQueue.shift();
  if (next) {
    next();
    return;
  }
  activePosterExtractions = Math.max(0, activePosterExtractions - 1);
}

function buildSanitizedFfmpegEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME']) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

const defaultFfmpegExec: FfmpegPosterExecFn = (ffmpegBin, args, options) =>
  new Promise((resolveExec) => {
    execFile(
      ffmpegBin,
      [...args],
      {
        shell: false,
        timeout: options.timeoutMs,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        env: options.env,
      },
      (error) => {
        if (!error) {
          resolveExec({ ok: true });
          return;
        }
        const execErr = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals | null;
        };
        const errCode = execErr.code;
        const signal = execErr.signal ?? null;
        const killed = execErr.killed === true;
        const timedOut = errCode === 'ETIMEDOUT' || (killed && signal !== null);
        resolveExec({
          ok: false,
          enoent: errCode === 'ENOENT',
          killed,
          timedOut,
          signal,
        });
      },
    );
  });

function safeUnlink(absPath: string): void {
  try {
    if (existsSync(absPath)) unlinkSync(absPath);
  } catch {
    // Best-effort temp/cache cleanup.
  }
}

function readRegularPosterFile(absPath: string): Buffer | null {
  try {
    const st = lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (st.size <= 0 || st.size > MAX_SINGLE_POSTER_BYTES) return null;
    return readFileSync(absPath);
  } catch {
    return null;
  }
}

function resolveExistingSafePosterCacheDir(dataDir: string): string | null {
  const rootAbs = resolve(dataDir);
  const cacheParent = resolve(rootAbs, 'cache');
  const posterDir = resolve(rootAbs, POSTER_CACHE_SUBDIR);
  if (!posterDir.startsWith(rootAbs + sep)) return null;

  for (const dir of [cacheParent, posterDir]) {
    if (!existsSync(dir)) return null;
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return posterDir;
}

function ensureSafePosterCacheDir(dataDir: string): string | null {
  const rootAbs = resolve(dataDir);
  const cacheParent = resolve(rootAbs, 'cache');
  const posterDir = resolve(rootAbs, POSTER_CACHE_SUBDIR);
  if (!posterDir.startsWith(rootAbs + sep)) return null;

  for (const dir of [cacheParent, posterDir]) {
    if (existsSync(dir)) {
      try {
        const st = lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) return null;
      } catch {
        return null;
      }
    } else {
      mkdirSync(dir, { recursive: true });
    }
  }
  return posterDir;
}

function hashPosterItemTag(itemId: string): string {
  return createHash('sha256').update(itemId).digest('hex').slice(0, 16);
}

function hashPosterContentTag(contentHash: string): string {
  return createHash('sha256').update(contentHash).digest('hex').slice(0, 12);
}

const POSTER_CACHE_FILENAME_RE = /^p-([a-f0-9]{16})-([a-f0-9]{12})-[a-f0-9]{16}\.jpg$/;

/**
 * Deletes cached poster JPEGs associated with permanently deleted or overwritten Collection items
 * from `<dataDir>/cache/library-posters/`. Safe against missing dirs/files, symlinks, and path traversal.
 */
export function purgeLibraryPosterCache(
  dataDir: string,
  targets: {
    readonly itemIds?: readonly string[] | undefined;
    readonly contentHashes?: readonly string[] | undefined;
  },
): number {
  const itemTags = new Set(
    (targets.itemIds ?? [])
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
      .map(hashPosterItemTag),
  );
  const contentTags = new Set(
    (targets.contentHashes ?? [])
      .map((hash) => hash.trim())
      .filter((hash) => hash.length > 0)
      .map(hashPosterContentTag),
  );
  if (itemTags.size === 0 && contentTags.size === 0) return 0;

  const cacheDir = resolveExistingSafePosterCacheDir(dataDir);
  if (!cacheDir) return 0;

  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(cacheDir);
  } catch {
    return 0;
  }

  for (const name of names) {
    const match = POSTER_CACHE_FILENAME_RE.exec(name);
    if (!match) continue;
    const fileItemTag = match[1]!;
    const fileContentTag = match[2]!;
    if (!itemTags.has(fileItemTag) && !contentTags.has(fileContentTag)) continue;

    const abs = resolve(cacheDir, name);
    if (!abs.startsWith(cacheDir + sep)) continue;
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      unlinkSync(abs);
      removed += 1;
    } catch {
      // Best-effort cache cleanup; ignore disappearing files.
    }
  }
  return removed;
}

function prunePosterCache(cacheDir: string, maxFiles: number, maxBytes: number): void {
  let entries: Array<{ readonly abs: string; readonly size: number; readonly mtimeMs: number }>;
  try {
    entries = [];
    for (const name of readdirSync(cacheDir)) {
      if (!name.endsWith('.jpg') || name.startsWith('.tmp-')) continue;
      const abs = join(cacheDir, name);
      try {
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        entries.push({ abs, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Skip disappearing files.
      }
    }
  } catch {
    return;
  }

  let totalBytes = entries.reduce((sum, item) => sum + item.size, 0);
  if (entries.length <= maxFiles && totalBytes <= maxBytes) return;

  // Evict oldest posters first until both count and total byte budgets hold.
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let remainingCount = entries.length;
  for (const item of entries) {
    if (remainingCount <= maxFiles && totalBytes <= maxBytes) break;
    safeUnlink(item.abs);
    remainingCount -= 1;
    totalBytes = Math.max(0, totalBytes - item.size);
  }
}

export function buildFfmpegPosterArgs(
  sourceAbsPath: string,
  outputAbsPath: string,
  seekSeconds: string,
  demuxer: LocalVideoDemuxer,
): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    '-protocol_whitelist',
    'file',
    '-f',
    demuxer,
    '-ss',
    seekSeconds,
    '-i',
    sourceAbsPath,
    '-frames:v',
    '1',
    '-vf',
    'scale=w=480:h=-2:force_original_aspect_ratio=decrease',
    '-q:v',
    '6',
    '-f',
    'image2',
    outputAbsPath,
  ];
}

export async function extractOrLoadLibraryPoster(
  input: ExtractLibraryPosterInput,
): Promise<LibraryPosterResult> {
  if (!isVideoLibraryItem(input.mimeType, input.storagePath)) {
    return { kind: 'unavailable', reason: 'not_video' };
  }

  let sourceAbsPath: string;
  try {
    sourceAbsPath = resolveSafeDataPath(input.dataDir, input.storagePath).absPath;
  } catch {
    return { kind: 'unavailable', reason: 'missing_source' };
  }

  let sourceStat;
  try {
    sourceStat = lstatSync(sourceAbsPath);
  } catch {
    return { kind: 'unavailable', reason: 'missing_source' };
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile() || sourceStat.size <= 0) {
    return { kind: 'unavailable', reason: 'missing_source' };
  }

  // Pre-flight container magic-byte & demuxer lock BEFORE touching disk cache or spawning ffmpeg.
  const sourceHeader = readFileHeaderBytes(sourceAbsPath, POSTER_HEADER_PROBE_BYTES);
  const demuxer = sourceHeader ? detectLocalVideoContainerDemuxer(sourceHeader) : null;
  if (!demuxer) {
    return { kind: 'unavailable', reason: 'invalid_container' };
  }

  const cacheKey = createHash('sha256')
    .update(
      `${input.itemId}:${input.contentHash}:${sourceStat.size}:${Math.trunc(sourceStat.mtimeMs)}`,
    )
    .digest('hex')
    .slice(0, 24);
  const etag = `"poster-${cacheKey}"`;
  const cacheFilename = `p-${hashPosterItemTag(input.itemId)}-${hashPosterContentTag(input.contentHash)}-${cacheKey.slice(0, 16)}.jpg`;

  const cacheDir = ensureSafePosterCacheDir(input.dataDir);
  if (!cacheDir) {
    return { kind: 'unavailable', reason: 'extract_failed' };
  }

  const cacheAbsPath = join(cacheDir, cacheFilename);
  const cachedBytes = readRegularPosterFile(cacheAbsPath);
  if (cachedBytes) {
    return {
      kind: 'ok',
      bytes: cachedBytes,
      mimeType: 'image/jpeg',
      etag,
      cached: true,
    };
  }

  const execFn = input.execFn ?? testExecOverride ?? defaultFfmpegExec;
  const usingHostDefault = !input.execFn && !testExecOverride;
  if (usingHostDefault && ffmpegMissingUntilMs > Date.now()) {
    return { kind: 'unavailable', reason: 'ffmpeg_missing' };
  }

  const flightKey = `${cacheDir}:${cacheFilename}`;
  const existingFlight = inFlightExtractions.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const extraction = (async (): Promise<LibraryPosterResult> => {
    const acquired = await acquirePosterExtractionSlot();
    if (!acquired) {
      inFlightExtractions.delete(flightKey);
      return { kind: 'unavailable', reason: 'extract_failed' };
    }
    const ffmpegBin = input.ffmpegBin?.trim() || 'ffmpeg';
    const env = buildSanitizedFfmpegEnv();
    const tmpAbsPath = join(cacheDir, `.tmp-${cacheKey}-${randomUUID().slice(0, 8)}.jpg`);
    try {
      let attempt = await execFn(
        ffmpegBin,
        buildFfmpegPosterArgs(sourceAbsPath, tmpAbsPath, '00:00:01', demuxer),
        { timeoutMs: POSTER_FFMPEG_TIMEOUT_MS, env },
      );
      if (attempt.enoent) {
        if (usingHostDefault) {
          ffmpegMissingUntilMs = Date.now() + FFMPEG_MISSING_RETRY_COOLDOWN_MS;
        }
        return { kind: 'unavailable', reason: 'ffmpeg_missing' };
      }
      if (attempt.timedOut || attempt.killed || Boolean(attempt.signal)) {
        return { kind: 'unavailable', reason: 'extract_failed' };
      }

      let bytes = attempt.ok ? readRegularPosterFile(tmpAbsPath) : null;
      if (!bytes) {
        safeUnlink(tmpAbsPath);
        attempt = await execFn(
          ffmpegBin,
          buildFfmpegPosterArgs(sourceAbsPath, tmpAbsPath, '00:00:00', demuxer),
          { timeoutMs: POSTER_FFMPEG_TIMEOUT_MS, env },
        );
        if (attempt.enoent) {
          if (usingHostDefault) {
            ffmpegMissingUntilMs = Date.now() + FFMPEG_MISSING_RETRY_COOLDOWN_MS;
          }
          return { kind: 'unavailable', reason: 'ffmpeg_missing' };
        }
        bytes = attempt.ok ? readRegularPosterFile(tmpAbsPath) : null;
      }

      if (!bytes) {
        return { kind: 'unavailable', reason: 'extract_failed' };
      }

      renameSync(tmpAbsPath, cacheAbsPath);
      prunePosterCache(
        cacheDir,
        input.maxCacheFiles ?? MAX_POSTER_CACHE_FILES,
        input.maxCacheBytes ?? MAX_POSTER_CACHE_BYTES,
      );
      return {
        kind: 'ok',
        bytes,
        mimeType: 'image/jpeg',
        etag,
        cached: false,
      };
    } catch {
      return { kind: 'unavailable', reason: 'extract_failed' };
    } finally {
      safeUnlink(tmpAbsPath);
      releasePosterExtractionSlot();
      inFlightExtractions.delete(flightKey);
    }
  })();

  inFlightExtractions.set(flightKey, extraction);
  return extraction;
}

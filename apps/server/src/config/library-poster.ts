import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
const FFMPEG_MISSING_RETRY_COOLDOWN_MS = 5 * 60 * 1000;

const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi', '.ogv']);

export interface FfmpegPosterExecResult {
  readonly ok: boolean;
  readonly enoent?: boolean | undefined;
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
      readonly reason: 'not_video' | 'missing_source' | 'ffmpeg_missing' | 'extract_failed';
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
        const errCode = (error as NodeJS.ErrnoException).code;
        resolveExec({ ok: false, enoent: errCode === 'ENOENT' });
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

function buildFfmpegPosterArgs(
  sourceAbsPath: string,
  outputAbsPath: string,
  seekSeconds: string,
): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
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

  const cacheKey = createHash('sha256')
    .update(
      `${input.itemId}:${input.contentHash}:${sourceStat.size}:${Math.trunc(sourceStat.mtimeMs)}`,
    )
    .digest('hex')
    .slice(0, 24);
  const etag = `"poster-${cacheKey}"`;

  const cacheDir = ensureSafePosterCacheDir(input.dataDir);
  if (!cacheDir) {
    return { kind: 'unavailable', reason: 'extract_failed' };
  }

  const cacheAbsPath = join(cacheDir, `${cacheKey}.jpg`);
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

  const flightKey = `${cacheDir}:${cacheKey}`;
  const existingFlight = inFlightExtractions.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const extraction = (async (): Promise<LibraryPosterResult> => {
    const ffmpegBin = input.ffmpegBin?.trim() || 'ffmpeg';
    const env = buildSanitizedFfmpegEnv();
    const tmpAbsPath = join(cacheDir, `.tmp-${cacheKey}-${randomUUID().slice(0, 8)}.jpg`);
    try {
      let attempt = await execFn(
        ffmpegBin,
        buildFfmpegPosterArgs(sourceAbsPath, tmpAbsPath, '00:00:01'),
        { timeoutMs: POSTER_FFMPEG_TIMEOUT_MS, env },
      );
      if (attempt.enoent) {
        if (usingHostDefault) {
          ffmpegMissingUntilMs = Date.now() + FFMPEG_MISSING_RETRY_COOLDOWN_MS;
        }
        return { kind: 'unavailable', reason: 'ffmpeg_missing' };
      }

      let bytes = attempt.ok ? readRegularPosterFile(tmpAbsPath) : null;
      if (!bytes) {
        safeUnlink(tmpAbsPath);
        attempt = await execFn(
          ffmpegBin,
          buildFfmpegPosterArgs(sourceAbsPath, tmpAbsPath, '00:00:00'),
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
      inFlightExtractions.delete(flightKey);
    }
  })();

  inFlightExtractions.set(flightKey, extraction);
  return extraction;
}

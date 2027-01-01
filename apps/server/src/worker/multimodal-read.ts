import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
import { tool, type ToolSet } from 'ai';
import {
  AiloraError,
  DEFAULT_VOICE_CONFIG,
  READ_IMAGE_MAX_LONG_EDGE_PX,
  READ_LIBRARY_URI_PREFIX,
  READ_NATIVE_PDF_MAX_BYTES,
  ReadInputSchema,
  SHARED_WORKSPACE_MEDIA_SCRATCH_REL,
  SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
  TOOL_OUTPUT_SPILL_DEFAULT_BYTES,
  TOOL_REGISTRY,
  TRANSCRIBE_AUDIO_DEFAULT_MAX_DURATION_SECONDS,
  TRANSCRIBE_AUDIO_DEFAULT_SEGMENT_SECONDS,
  VoiceConfigSchema,
  wrapUntrustedExternalContent,
  wrapUntrustedWorkspaceFile,
  type ModelModalCapabilities,
  type ReadInput,
  type ReadModality,
  type TranscribeAudioSegment,
} from '@ailora/protocol';
import { LocalAudioTranscriber, type AudioTranscriberLike } from '../capabilities/index.js';
import { loadStoredBundleManifest, readStoredBundleFile } from '../config/bundle-static.js';
import {
  spillOversizedToolOutput,
  type TemporaryVisualObservationInput,
} from '../config/context-masking.js';
import {
  extractReadableDocumentText,
  isExtractableOfficeDocument,
} from '../config/office-preview.js';
import { SYSTEM_META_KEYS, readSystemMeta } from '../config/system-meta.js';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import type { ApiProtocol, ModelCapabilities } from '../llm/index.js';
import { computeWorkspaceTextStats, type WorkspaceTextStats } from './builtin-tool-utils.js';
import { decodePngPixels } from './lib/image.js';
import { getRegisteredWorkerAudioTranscriber } from './tools/media-tools.js';

const execFileAsync = promisify(execFile);

export const READ_MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;
export const READ_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const READ_NATIVE_AUDIO_MAX_BYTES = 15 * 1024 * 1024;
export const READ_NATIVE_AUDIO_MAX_SEC = 600;
export const READ_NATIVE_VIDEO_MAX_BYTES = 20 * 1024 * 1024;
export const READ_NATIVE_VIDEO_MAX_SEC = 120;
export const READ_DEFAULT_TEXT_PAGE_LINES = 250;

const AUDIO_EXT_MIME: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
};

const VIDEO_EXT_MIME: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

const IMAGE_MIME_BY_FORMAT: Readonly<Record<'png' | 'jpeg' | 'webp' | 'gif', string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export interface LibraryItemReadData {
  readonly id: string;
  readonly title: string;
  readonly mimeType: string;
  readonly artifactKind: string;
  readonly bytes: Buffer;
  readonly sourceUri: string;
  /** Optional validated read-only local file path for CLI media inspection (`ffprobe`/ffmpeg/ASR). */
  readonly absPath?: string | undefined;
}

export type LibraryItemReaderPort = (
  itemId: string,
) => Promise<LibraryItemReadData | null> | LibraryItemReadData | null;

export interface PdfTextExtractResult {
  readonly ok: boolean;
  readonly text: string;
  readonly totalPages?: number | undefined;
  readonly extractedPages?: string | undefined;
  readonly error?: string | undefined;
}

export type PdfTextExtractorPort = (input: {
  readonly buffer: Buffer;
  readonly pages?: string | undefined;
  readonly path: string;
}) => Promise<PdfTextExtractResult> | PdfTextExtractResult;

export interface FfprobeInfo {
  readonly ok: boolean;
  readonly durationSec?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly hasAudio?: boolean | undefined;
  readonly hasVideo?: boolean | undefined;
  readonly formatName?: string | undefined;
  readonly error?: string | undefined;
  readonly unavailable?: boolean | undefined;
}

export type FfprobeRunnerPort = (input: {
  readonly absPath: string;
  readonly abortSignal?: AbortSignal | undefined;
}) => Promise<FfprobeInfo>;

export interface LocalAsrRunResult {
  readonly ok: boolean;
  readonly unavailable?: boolean | undefined;
  readonly unavailable_reason?: string | undefined;
  readonly durationSec?: number | undefined;
  readonly language?: string | undefined;
  readonly segments?: readonly TranscribeAudioSegment[] | undefined;
  readonly error?: string | undefined;
}

export type LocalAsrRunnerPort = (input: {
  readonly workspaceRootAbs: string;
  readonly relativePath: string;
  readonly absPath: string;
  readonly startSec?: number | undefined;
  readonly endSec?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}) => Promise<LocalAsrRunResult>;

export interface FfmpegKeyframesResult {
  readonly ok: boolean;
  readonly contactSheetAbsPath?: string | undefined;
  readonly contactSheetRelPath?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly bytes?: Buffer | undefined;
  readonly frameCount?: number | undefined;
  readonly width?: number | null | undefined;
  readonly height?: number | null | undefined;
  readonly error?: string | undefined;
  readonly unavailable?: boolean | undefined;
}

export type FfmpegKeyframesRunnerPort = (input: {
  readonly absPath: string;
  readonly mediaScratchDir: string;
  readonly mediaScratchRelDir: string;
  readonly startSec?: number | undefined;
  readonly endSec?: number | undefined;
  readonly durationSec?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}) => Promise<FfmpegKeyframesResult>;

export interface FfmpegVideoClipResult {
  readonly ok: boolean;
  readonly clipAbsPath?: string | undefined;
  readonly clipRelPath?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly bytes?: Buffer | undefined;
  readonly error?: string | undefined;
  readonly unavailable?: boolean | undefined;
}

export type FfmpegVideoClipRunnerPort = (input: {
  readonly absPath: string;
  readonly mediaScratchDir: string;
  readonly mediaScratchRelDir: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly mimeType: string;
  readonly maxBytes: number;
  readonly abortSignal?: AbortSignal | undefined;
}) => Promise<FfmpegVideoClipResult>;

export interface VisionFallbackResult {
  readonly ok: boolean;
  readonly analysis?: string | undefined;
  readonly model?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly error?: string | undefined;
}

export type VisionFallbackModelPort = (input: {
  readonly bytes: Buffer;
  readonly mimeType: string;
  readonly path: string;
  readonly question?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}) => Promise<VisionFallbackResult>;

export interface NativeModelOutputAttachment {
  readonly kind: 'file';
  readonly mediaType: string;
  readonly base64: string;
  readonly filename?: string | undefined;
}

export interface UnifiedReadResult {
  readonly ok: boolean;
  readonly modality?: ReadModality | undefined;
  readonly path: string;
  readonly source_uri?: string | undefined;
  readonly error_code?: string | undefined;
  readonly error?: string | undefined;
  readonly bytes?: number | undefined;
  readonly mime_type?: string | undefined;
  readonly sha256?: string | undefined;
  readonly content_hash?: string | undefined;
  // Text / code / Office fields
  readonly total_lines?: number | undefined;
  readonly start_line?: number | undefined;
  readonly end_line?: number | undefined;
  readonly stats?: WorkspaceTextStats | undefined;
  readonly content?: string | undefined;
  readonly spilled?: boolean | undefined;
  readonly spill_path?: string | undefined;
  // PDF fields
  readonly native_pdf?: boolean | undefined;
  readonly pages?: string | undefined;
  readonly total_pages?: number | undefined;
  // Image / visual fields
  readonly format?: string | undefined;
  readonly width?: number | null | undefined;
  readonly height?: number | null | undefined;
  readonly encoded_width?: number | null | undefined;
  readonly encoded_height?: number | null | undefined;
  readonly encoded_bytes?: number | undefined;
  readonly encoded_mime_type?: string | undefined;
  readonly resized_for_model?: boolean | undefined;
  readonly vision_available?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly analysis?: string | undefined;
  readonly model?: string | undefined;
  readonly visual_observation_queued?: boolean | undefined;
  // Audio / Video fields
  readonly native_audio?: boolean | undefined;
  readonly native_video?: boolean | undefined;
  readonly audio_available?: boolean | undefined;
  readonly unavailable_reason?: string | undefined;
  readonly duration_sec?: number | undefined;
  readonly start_sec?: number | undefined;
  readonly end_sec?: number | undefined;
  readonly transcript?: string | undefined;
  readonly contact_sheet_path?: string | undefined;
  readonly frame_count?: number | undefined;
  readonly visual_frames_skipped?: string | undefined;
  readonly prompt_segmented_read?: boolean | undefined;
  readonly note?: string | undefined;
  /**
   * Internal multimodal attachment consumed strictly by AI SDK v7 `toModelOutput` on native
   * multimodal protocols (`anthropic_messages`, `google_genai`, `openai_responses`). Never
   * serialized into plain `openai_chat` JSON tool outputs.
   */
  readonly _nativeAttachment?: NativeModelOutputAttachment | undefined;
}

export interface ImageIngestResizeResult {
  readonly bytes: Buffer;
  readonly format: 'png' | 'jpeg' | 'webp' | 'gif';
  readonly mimeType: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly resized: boolean;
}

export type ImageIngestResizerPort = (input: {
  readonly buffer: Buffer;
  readonly format: 'png' | 'jpeg' | 'webp' | 'gif';
  readonly mimeType: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly maxLongEdgePx: number;
  readonly absPath?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}) => Promise<ImageIngestResizeResult>;

export interface UnifiedReadDeps {
  readonly workspaceRoot: string;
  readonly dataDir?: string | undefined;
  readonly db?: DatabaseSync | undefined;
  readonly spillDir?: string | undefined;
  readonly mediaScratchDir?: string | undefined;
  readonly modelCapabilities: ModelModalCapabilities;
  readonly apiProtocol: ApiProtocol;
  readonly libraryReader?: LibraryItemReaderPort | undefined;
  readonly pdfTextExtractor?: PdfTextExtractorPort | undefined;
  readonly localAsrRunner?: LocalAsrRunnerPort | undefined;
  readonly audioTranscriber?: AudioTranscriberLike | undefined;
  readonly ffprobeRunner?: FfprobeRunnerPort | undefined;
  readonly ffmpegKeyframesRunner?: FfmpegKeyframesRunnerPort | undefined;
  readonly ffmpegVideoClipRunner?: FfmpegVideoClipRunnerPort | undefined;
  readonly imageResizer?: ImageIngestResizerPort | undefined;
  readonly imageMaxLongEdgePx?: number | undefined;
  readonly visionFallbackModel?: VisionFallbackModelPort | undefined;
  readonly onPendingVisualObservation?:
    ((obs: TemporaryVisualObservationInput) => void) | undefined;
  readonly onFileReadHash?: ((relPath: string, sha256: string) => void) | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  readonly spillMaxBytes?: number | undefined;
}

export function projectModelModalCapabilities(
  caps: ModelCapabilities | undefined,
): ModelModalCapabilities {
  return {
    vision: caps?.vision === true,
    pdf: caps?.pdf === true,
    audio: caps?.audio === true,
    video: caps?.video === true,
  };
}

export function protocolSupportsNativeToolMultimodal(protocol: ApiProtocol): boolean {
  return (
    protocol === 'anthropic_messages' ||
    protocol === 'google_genai' ||
    protocol === 'openai_responses'
  );
}

// ---------------------------------------------------------------------------
// Self-contained image magic-byte & dimension parser (zero conflict with evaluator excision)
// ---------------------------------------------------------------------------

function bytesStartWith(buffer: Buffer, signature: readonly number[]): boolean {
  if (buffer.length < signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (buffer[i] !== signature[i]) return false;
  }
  return true;
}

export function detectImageMagicFormat(buffer: Buffer): 'png' | 'jpeg' | 'webp' | 'gif' | null {
  if (bytesStartWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (bytesStartWith(buffer, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (
    buffer.length >= 12 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  if (buffer.length >= 6) {
    const header = buffer.toString('latin1', 0, 6);
    if (header === 'GIF87a' || header === 'GIF89a') return 'gif';
  }
  return null;
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function parseImageHeaderDimensions(
  buffer: Buffer,
  format: 'png' | 'jpeg' | 'webp' | 'gif',
): { readonly width: number | null; readonly height: number | null } {
  if (format === 'png') {
    if (buffer.length >= 24 && buffer.toString('latin1', 12, 16) === 'IHDR') {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return { width: null, height: null };
  }
  if (format === 'gif') {
    if (buffer.length >= 10) {
      const width = buffer.readUInt16LE(6);
      const height = buffer.readUInt16LE(8);
      if (width > 0 && height > 0) return { width, height };
    }
    return { width: null, height: null };
  }
  if (format === 'jpeg') {
    let offset = 2;
    let segments = 0;
    while (offset < buffer.length && segments < 2048) {
      segments += 1;
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
      if (offset >= buffer.length) break;
      const marker = buffer[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > buffer.length) break;
      const len = buffer.readUInt16BE(offset);
      if (len < 2 || offset + len > buffer.length) break;
      if (JPEG_SOF_MARKERS.has(marker) && len >= 7) {
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
        break;
      }
      offset += len;
    }
    return { width: null, height: null };
  }
  // WebP
  if (buffer.length >= 30) {
    const chunkType = buffer.toString('latin1', 12, 16);
    if (chunkType === 'VP8 ' && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
    if (chunkType === 'VP8L' && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunkType === 'VP8X') {
      return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
    }
  }
  return { width: null, height: null };
}

const PNG_CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = PNG_CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function downsampleRgbaArea(
  rgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  const out = new Uint8Array(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let dy = 0; dy < dstH; dy += 1) {
    const sy0 = Math.floor(dy * scaleY);
    const sy1 = Math.max(sy0 + 1, Math.min(srcH, Math.ceil((dy + 1) * scaleY)));
    for (let dx = 0; dx < dstW; dx += 1) {
      const sx0 = Math.floor(dx * scaleX);
      const sx1 = Math.max(sx0 + 1, Math.min(srcW, Math.ceil((dx + 1) * scaleX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        const rowOffset = sy * srcW;
        for (let sx = sx0; sx < sx1; sx += 1) {
          const idx = (rowOffset + sx) * 4;
          r += rgba[idx]!;
          g += rgba[idx + 1]!;
          b += rgba[idx + 2]!;
          a += rgba[idx + 3]!;
          count += 1;
        }
      }
      const outIdx = (dy * dstW + dx) * 4;
      out[outIdx] = Math.round(r / count);
      out[outIdx + 1] = Math.round(g / count);
      out[outIdx + 2] = Math.round(b / count);
      out[outIdx + 3] = Math.round(a / count);
    }
  }
  return out;
}

function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * ADR-0124 WS1: One-time deterministic ingest downscaling & lightweight re-encode for images
 * and video contact sheets exceeding `READ_IMAGE_MAX_LONG_EDGE_PX` (`1568px`).
 * - Leaves original files on disk and in Collection 100% untouched.
 * - Uses host `ffmpeg` (lightweight JPEG `-q:v 4`) when available, with a zero-dependency
 *   pure-Node deterministic PNG downscaler fallback when `ffmpeg` is absent.
 * - No-op when image dimensions are already within `maxLongEdgePx`.
 */
export async function resizeImageForModelIngest(input: {
  readonly buffer: Buffer;
  readonly format: 'png' | 'jpeg' | 'webp' | 'gif';
  readonly mimeType: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly maxLongEdgePx?: number | undefined;
  readonly absPath?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  readonly disableFfmpeg?: boolean | undefined;
}): Promise<ImageIngestResizeResult> {
  const maxLongEdge = Math.max(64, Math.floor(input.maxLongEdgePx ?? READ_IMAGE_MAX_LONG_EDGE_PX));
  const { width, height } = input;
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    width <= 0 ||
    height <= 0 ||
    Math.max(width, height) <= maxLongEdge
  ) {
    return {
      bytes: input.buffer,
      format: input.format,
      mimeType: input.mimeType,
      width,
      height,
      resized: false,
    };
  }

  const scale = maxLongEdge / Math.max(width, height);
  const targetW = Math.max(1, Math.round(width * scale));
  const targetH = Math.max(1, Math.round(height * scale));

  // Primary path: host `ffmpeg` deterministic scale + lightweight JPEG re-encode (temp files in os.tmpdir only)
  if (!input.disableFfmpeg) {
    const token = randomUUID().slice(0, 12);
    const tempInExt = input.format === 'jpeg' ? 'jpg' : input.format;
    const tempInPath = input.absPath
      ? null
      : join(tmpdir(), `ailora-ingest-in-${token}.${tempInExt}`);
    const tempOutPath = join(tmpdir(), `ailora-ingest-out-${token}.jpg`);
    try {
      const effectiveInPath = input.absPath ?? tempInPath!;
      if (tempInPath) {
        writeFileSync(tempInPath, input.buffer);
      }
      await execFileAsync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-y',
          '-i',
          effectiveInPath,
          '-vf',
          `scale='min(${maxLongEdge},iw)':'min(${maxLongEdge},ih)':force_original_aspect_ratio=decrease`,
          '-frames:v',
          '1',
          '-q:v',
          '4',
          tempOutPath,
        ],
        {
          shell: false,
          timeout: 20_000,
          maxBuffer: 2 * 1024 * 1024,
          signal: input.abortSignal,
        },
      );
      if (existsSync(tempOutPath)) {
        const outBytes = readFileSync(tempOutPath);
        const outFmt = detectImageMagicFormat(outBytes);
        if (outFmt && outBytes.byteLength > 0) {
          const outDims = parseImageHeaderDimensions(outBytes, outFmt);
          if (
            outDims.width !== null &&
            outDims.height !== null &&
            Math.max(outDims.width, outDims.height) <= maxLongEdge
          ) {
            return {
              bytes: outBytes,
              format: outFmt,
              mimeType: IMAGE_MIME_BY_FORMAT[outFmt],
              width: outDims.width,
              height: outDims.height,
              resized: true,
            };
          }
        }
      }
    } catch {
      // Fall through cleanly to pure-Node fallback or original bytes.
    } finally {
      if (tempInPath) {
        try {
          rmSync(tempInPath, { force: true });
        } catch {
          // Best-effort temp cleanup.
        }
      }
      try {
        rmSync(tempOutPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }

  // Fallback path: zero-dependency deterministic pure-Node PNG area-box downscaler
  if (input.format === 'png') {
    const decoded = decodePngPixels(input.buffer);
    if (decoded && decoded.width > 0 && decoded.height > 0) {
      const resizedRgba = downsampleRgbaArea(
        decoded.rgba,
        decoded.width,
        decoded.height,
        targetW,
        targetH,
      );
      const outPng = encodeRgbaToPng(targetW, targetH, resizedRgba);
      return {
        bytes: outPng,
        format: 'png',
        mimeType: 'image/png',
        width: targetW,
        height: targetH,
        resized: true,
      };
    }
  }

  return {
    bytes: input.buffer,
    format: input.format,
    mimeType: input.mimeType,
    width,
    height,
    resized: false,
  };
}

// ---------------------------------------------------------------------------
// Workspace path & symlink containment guard
// ---------------------------------------------------------------------------

function resolveContainedWorkspaceFile(
  workspaceRoot: string,
  requestedPath: string,
): { readonly absPath: string; readonly relPosix: string } {
  const trimmed = requestedPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      'Empty or null-byte workspace path is forbidden',
    );
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    isAbsolute(trimmed) ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split('/').some((seg) => seg === '..' || seg === '')
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Path "${requestedPath}" escapes the workspace boundary`,
    );
  }

  const rootAbs = resolve(workspaceRoot);
  if (!existsSync(rootAbs)) {
    throw new AiloraError('ERR_NOT_FOUND', 'Workspace root does not exist');
  }
  const rootReal = realpathSync(rootAbs);
  const segments = normalized.split('/');
  let cursor = rootAbs;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) {
      throw new AiloraError('ERR_NOT_FOUND', `File "${normalized}" not found in workspace`);
    }
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new AiloraError(
        'ERR_SANDBOX_PATH_VIOLATION',
        `Symbolic link "${normalized}" is forbidden in workspace read`,
      );
    }
  }
  const finalStat = lstatSync(cursor);
  if (!finalStat.isFile()) {
    throw new AiloraError('ERR_VALIDATION', `Path "${normalized}" is not a regular file`);
  }
  const targetReal = realpathSync(cursor);
  const relFromReal = relative(rootReal, targetReal);
  if (relFromReal.startsWith('..') || isAbsolute(relFromReal)) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Resolved path "${normalized}" escapes workspace root`,
    );
  }
  return { absPath: targetReal, relPosix: relFromReal.split(sep).join('/') };
}

function defaultReadLibraryItem(
  db: DatabaseSync | undefined,
  dataDir: string | undefined,
  itemId: string,
): LibraryItemReadData | null {
  if (!db || !dataDir) {
    throw new AiloraError(
      'ERR_NOT_FOUND',
      'Library storage is not configured in this execution context',
    );
  }
  if (
    !itemId ||
    itemId.includes('/') ||
    itemId.includes('\\') ||
    itemId.includes('..') ||
    itemId.includes('\0') ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(itemId)
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Invalid library item identifier "${itemId}"`,
    );
  }
  const row = db
    .prepare(
      `SELECT id, title, artifact_kind, mime_type, storage_path, bytes, deleted_at,
              presentation_surface, bundle_manifest_json
       FROM library_items
       WHERE id = ?`,
    )
    .get(itemId) as
    | {
        id: string;
        title: string;
        artifact_kind: string;
        mime_type: string;
        storage_path: string;
        bytes: number;
        deleted_at: string | null;
        presentation_surface?: string | null;
        bundle_manifest_json?: string | null;
      }
    | undefined;
  if (!row || row.deleted_at !== null) {
    return null;
  }
  if (row.presentation_surface === 'app_bundle') {
    const loaded = loadStoredBundleManifest(row.storage_path, row.bundle_manifest_json ?? '{}');
    if (!loaded.ok || !loaded.manifest) {
      throw new AiloraError(
        'ERR_VALIDATION',
        loaded.errors.join('; ') || `Library app bundle "${itemId}" manifest is invalid`,
      );
    }
    const entry = readStoredBundleFile(
      dataDir,
      row.storage_path,
      loaded.manifest,
      loaded.manifest.entry,
    );
    return {
      id: row.id,
      title: row.title,
      mimeType: row.mime_type || 'text/html',
      artifactKind: row.artifact_kind,
      bytes: entry.bytes,
      sourceUri: `${READ_LIBRARY_URI_PREFIX}${row.id}`,
    };
  }
  const safe = resolveSafeDataPath(dataDir, row.storage_path, {
    symlinkErrorCode: 'ERR_SANDBOX_PATH_VIOLATION',
  });
  if (!existsSync(safe.absPath)) {
    return null;
  }
  const st = lstatSync(safe.absPath);
  if (st.isSymbolicLink()) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Library item "${itemId}" resolves to a symbolic link`,
    );
  }
  if (!st.isFile()) {
    throw new AiloraError('ERR_VALIDATION', `Library item "${itemId}" is not a regular file`);
  }
  const dataRootReal = realpathSync(resolve(dataDir));
  const targetReal = realpathSync(safe.absPath);
  const rel = relative(dataRootReal, targetReal);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new AiloraError(
      'ERR_SANDBOX_PATH_VIOLATION',
      `Library item "${itemId}" escapes data directory boundary`,
    );
  }
  const maxInMemoryBytes = Math.max(
    READ_MAX_TEXT_FILE_BYTES,
    READ_MAX_IMAGE_BYTES,
    READ_NATIVE_VIDEO_MAX_BYTES,
  );
  const probeExt = extname(targetReal).toLowerCase();
  const normalizedMime = (row.mime_type || '').toLowerCase();
  const isStreamableMedia =
    Boolean(VIDEO_EXT_MIME[probeExt] || AUDIO_EXT_MIME[probeExt]) ||
    normalizedMime.startsWith('video/') ||
    normalizedMime.startsWith('audio/');
  const bytes =
    st.size > maxInMemoryBytes && isStreamableMedia ? Buffer.alloc(0) : readFileSync(targetReal);
  return {
    id: row.id,
    title: row.title,
    mimeType: row.mime_type,
    artifactKind: row.artifact_kind,
    bytes,
    sourceUri: `${READ_LIBRARY_URI_PREFIX}${row.id}`,
    absPath: targetReal,
  };
}

// ---------------------------------------------------------------------------
// Modality detection & deterministic local PDF text extraction
// ---------------------------------------------------------------------------

export function detectReadModality(input: {
  readonly buffer: Buffer;
  readonly filename: string;
  readonly mimeType?: string | undefined;
}): { readonly modality: ReadModality; readonly mimeType: string } {
  const magicImg = detectImageMagicFormat(input.buffer);
  if (magicImg) {
    return { modality: 'image', mimeType: IMAGE_MIME_BY_FORMAT[magicImg] };
  }
  if (input.buffer.length >= 5 && input.buffer.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { modality: 'pdf', mimeType: 'application/pdf' };
  }
  const ext = extname(input.filename).toLowerCase();
  const normalizedMime = (input.mimeType ?? '').toLowerCase().split(';')[0]?.trim() ?? '';

  if (ext === '.pdf' || normalizedMime === 'application/pdf') {
    return { modality: 'pdf', mimeType: 'application/pdf' };
  }
  if (AUDIO_EXT_MIME[ext] || normalizedMime.startsWith('audio/')) {
    return {
      modality: 'audio',
      mimeType: AUDIO_EXT_MIME[ext] ?? (normalizedMime || 'audio/mpeg'),
    };
  }
  if (VIDEO_EXT_MIME[ext] || normalizedMime.startsWith('video/')) {
    return {
      modality: 'video',
      mimeType: VIDEO_EXT_MIME[ext] ?? (normalizedMime || 'video/mp4'),
    };
  }
  if (normalizedMime.startsWith('image/') && !normalizedMime.includes('svg')) {
    return { modality: 'image', mimeType: normalizedMime };
  }
  const rasterImageMimeByExt: Readonly<Record<string, string>> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.avif': 'image/avif',
  };
  if (rasterImageMimeByExt[ext]) {
    return { modality: 'image', mimeType: rasterImageMimeByExt[ext]! };
  }
  return {
    modality: 'text',
    mimeType: normalizedMime || 'text/plain',
  };
}

function parsePageSelection(pagesSpec: string | undefined, totalPages: number): number[] {
  if (!pagesSpec || totalPages <= 0) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const selected = new Set<number>();
  for (const part of pagesSpec.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const dash = trimmed.indexOf('-');
    if (dash > 0) {
      const a = Number.parseInt(trimmed.slice(0, dash), 10);
      const b = Number.parseInt(trimmed.slice(dash + 1), 10);
      if (Number.isFinite(a) && Number.isFinite(b) && a <= b) {
        for (let p = Math.max(1, a); p <= Math.min(totalPages, b); p += 1) {
          selected.add(p);
        }
      }
    } else {
      const single = Number.parseInt(trimmed, 10);
      if (Number.isFinite(single) && single >= 1 && single <= totalPages) {
        selected.add(single);
      }
    }
  }
  return [...selected].sort((a, b) => a - b);
}

/**
 * Deterministic lightweight local PDF text extraction fallback when the active model does not
 * declare `capabilities.pdf` or when the file exceeds `READ_NATIVE_PDF_MAX_BYTES` (10 MiB).
 */
export function extractLocalPdfTextFallback(input: {
  readonly buffer: Buffer;
  readonly pages?: string | undefined;
}): PdfTextExtractResult {
  const raw = input.buffer.toString('latin1');
  const pageMatches = raw.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = Math.max(1, pageMatches ? pageMatches.length : 1);

  // Extract literal PDF text strings inside BT ... ET blocks or parenthesized Tj/TJ operands.
  const segments: string[] = [];
  const textRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g;
  let match: RegExpExecArray | null;
  while ((match = textRegex.exec(raw)) !== null) {
    const decoded = (match[1] ?? '')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\')
      .trim();
    if (decoded.length > 0) segments.push(decoded);
    if (segments.length >= 4_000) break;
  }

  const selectedPages = parsePageSelection(input.pages, pageCount);
  const extracted = segments.join('\n').trim();
  const body =
    extracted ||
    '[PDF contains no uncompressed literal text streams (may be scanned or FlateDecode-encoded). Provide a PDF-capable or vision model, or extract pages locally via pdftotext/pypdf in sandbox.]';

  return {
    ok: true,
    text: body,
    totalPages: pageCount,
    extractedPages:
      selectedPages.length > 0
        ? selectedPages.length === pageCount
          ? `1-${pageCount}`
          : selectedPages.join(',')
        : `1-${pageCount}`,
  };
}

// ---------------------------------------------------------------------------
// Default local ffprobe, ASR, and ffmpeg contact-sheet runners
// ---------------------------------------------------------------------------

async function defaultFfprobeRunner(input: {
  readonly absPath: string;
  readonly abortSignal?: AbortSignal | undefined;
}): Promise<FfprobeInfo> {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input.absPath],
      {
        shell: false,
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        signal: input.abortSignal,
      },
    );
    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string; format_name?: string };
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    };
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const durationNum = Number.parseFloat(parsed.format?.duration ?? '');
    return {
      ok: true,
      ...(Number.isFinite(durationNum) ? { durationSec: Math.round(durationNum * 100) / 100 } : {}),
      ...(typeof videoStream?.width === 'number' ? { width: videoStream.width } : {}),
      ...(typeof videoStream?.height === 'number' ? { height: videoStream.height } : {}),
      hasAudio: Boolean(audioStream),
      hasVideo: Boolean(videoStream),
      ...(parsed.format?.format_name ? { formatName: parsed.format.format_name } : {}),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      unavailable: code === 'ENOENT',
      error: err instanceof Error ? err.message : 'ffprobe failed',
    };
  }
}

async function defaultFfmpegKeyframesRunner(input: {
  readonly absPath: string;
  readonly mediaScratchDir: string;
  readonly mediaScratchRelDir: string;
  readonly startSec?: number | undefined;
  readonly endSec?: number | undefined;
  readonly durationSec?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}): Promise<FfmpegKeyframesResult> {
  try {
    mkdirSync(input.mediaScratchDir, { recursive: true });
    const startSec = Math.max(0, input.startSec ?? 0);
    const rawDuration = input.durationSec ?? 60;
    const endSec =
      input.endSec !== undefined
        ? Math.max(startSec + 1, input.endSec)
        : Math.max(startSec + 1, rawDuration);
    const spanSec = Math.max(1, endSec - startSec);
    const targetFrames = 6;
    const fps = Math.max(0.05, Math.min(2, targetFrames / spanSec));
    const slug = createHash('sha256')
      .update(`${input.absPath}:${startSec}:${endSec}:${randomUUID()}`)
      .digest('hex')
      .slice(0, 10);
    const filename = `contact-sheet-${Math.floor(startSec)}s-${Math.floor(endSec)}s-${slug}.jpg`;
    const outAbs = join(input.mediaScratchDir, filename);
    const outRel = `${input.mediaScratchRelDir.replace(/\\/g, '/').replace(/\/+$/, '')}/${filename}`;

    const args: string[] = [
      '-y',
      '-ss',
      String(startSec),
      '-t',
      String(spanSec),
      '-i',
      input.absPath,
      '-vf',
      `fps=${fps.toFixed(4)},scale=320:-1,tile=3x2,scale='min(${READ_IMAGE_MAX_LONG_EDGE_PX},iw)':'min(${READ_IMAGE_MAX_LONG_EDGE_PX},ih)':force_original_aspect_ratio=decrease`,
      '-frames:v',
      '1',
      '-q:v',
      '4',
      outAbs,
    ];
    await execFileAsync('ffmpeg', args, {
      shell: false,
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      signal: input.abortSignal,
    });
    if (!existsSync(outAbs)) {
      return { ok: false, error: 'ffmpeg did not produce a keyframe contact sheet' };
    }
    const bytes = readFileSync(outAbs);
    const fmt = detectImageMagicFormat(bytes);
    const dims = fmt ? parseImageHeaderDimensions(bytes, fmt) : { width: null, height: null };
    return {
      ok: true,
      contactSheetAbsPath: outAbs,
      contactSheetRelPath: outRel,
      mimeType: fmt ? IMAGE_MIME_BY_FORMAT[fmt] : 'image/jpeg',
      bytes,
      frameCount: targetFrames,
      width: dims.width,
      height: dims.height,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      unavailable: code === 'ENOENT',
      error: err instanceof Error ? err.message : 'ffmpeg keyframe extraction failed',
    };
  }
}

async function defaultFfmpegVideoClipRunner(input: {
  readonly absPath: string;
  readonly mediaScratchDir: string;
  readonly mediaScratchRelDir: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly mimeType: string;
  readonly maxBytes: number;
  readonly abortSignal?: AbortSignal | undefined;
}): Promise<FfmpegVideoClipResult> {
  try {
    mkdirSync(input.mediaScratchDir, { recursive: true });
    const startSec = Math.max(0, input.startSec);
    const spanSec = Math.max(0.1, input.endSec - startSec);
    const normalizedRelDir = input.mediaScratchRelDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const slug = createHash('sha256')
      .update(`${input.absPath}:${startSec}:${input.endSec}:${randomUUID()}`)
      .digest('hex')
      .slice(0, 10);
    const isWebm = input.mimeType.toLowerCase().includes('webm');
    const copyExt = isWebm ? '.webm' : '.mp4';
    const copyFilename = `clip-${Math.floor(startSec)}s-${Math.floor(input.endSec)}s-${slug}${copyExt}`;
    const copyAbs = join(input.mediaScratchDir, copyFilename);
    const copyRel = `${normalizedRelDir}/${copyFilename}`;

    // 1. Fast stream-copy clip first (preserves quality and finishes quickly)
    const copyArgs = [
      '-y',
      '-ss',
      String(startSec),
      '-t',
      String(spanSec),
      '-i',
      input.absPath,
      '-c',
      'copy',
      ...(isWebm ? [] : ['-movflags', '+faststart']),
      copyAbs,
    ];
    let copySucceeded = false;
    try {
      await execFileAsync('ffmpeg', copyArgs, {
        shell: false,
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024,
        signal: input.abortSignal,
      });
      copySucceeded = existsSync(copyAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return {
          ok: false,
          unavailable: true,
          error: err instanceof Error ? err.message : 'ffmpeg binary is unavailable',
        };
      }
      copySucceeded = false;
    }

    if (copySucceeded) {
      const copySize = statSync(copyAbs).size;
      if (copySize > 0 && copySize <= input.maxBytes) {
        return {
          ok: true,
          clipAbsPath: copyAbs,
          clipRelPath: copyRel,
          mimeType: isWebm ? 'video/webm' : 'video/mp4',
          bytes: readFileSync(copyAbs),
        };
      }
    }

    // 2. Light transcode fallback when stream-copy failed or exceeded native byte budget
    const transcodeFilename = `clip-${Math.floor(startSec)}s-${Math.floor(input.endSec)}s-${slug}-lite.mp4`;
    const transcodeAbs = join(input.mediaScratchDir, transcodeFilename);
    const transcodeRel = `${normalizedRelDir}/${transcodeFilename}`;
    const targetTotalKbps = Math.max(
      200,
      Math.min(2_400, Math.floor((input.maxBytes * 0.85 * 8) / spanSec / 1000)),
    );
    const audioKbps = Math.min(96, Math.max(48, Math.floor(targetTotalKbps * 0.15)));
    const videoKbps = Math.max(150, targetTotalKbps - audioKbps);
    const transcodeArgs = [
      '-y',
      '-ss',
      String(startSec),
      '-t',
      String(spanSec),
      '-i',
      input.absPath,
      '-vf',
      "scale='min(1280,iw)':-2",
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-b:v',
      `${videoKbps}k`,
      '-maxrate',
      `${videoKbps}k`,
      '-bufsize',
      `${videoKbps * 2}k`,
      '-c:a',
      'aac',
      '-b:a',
      `${audioKbps}k`,
      '-movflags',
      '+faststart',
      transcodeAbs,
    ];
    await execFileAsync('ffmpeg', transcodeArgs, {
      shell: false,
      timeout: 45_000,
      maxBuffer: 2 * 1024 * 1024,
      signal: input.abortSignal,
    });
    if (!existsSync(transcodeAbs)) {
      return { ok: false, error: 'ffmpeg did not produce a clipped video segment' };
    }
    const transcodeSize = statSync(transcodeAbs).size;
    if (transcodeSize <= 0) {
      return { ok: false, error: 'ffmpeg produced an empty video clip' };
    }
    if (transcodeSize > input.maxBytes) {
      return {
        ok: false,
        clipAbsPath: transcodeAbs,
        clipRelPath: transcodeRel,
        error: `Clipped video segment (${transcodeSize} bytes) exceeds native budget (${input.maxBytes} bytes).`,
      };
    }
    return {
      ok: true,
      clipAbsPath: transcodeAbs,
      clipRelPath: transcodeRel,
      mimeType: 'video/mp4',
      bytes: readFileSync(transcodeAbs),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      ok: false,
      unavailable: code === 'ENOENT',
      error: err instanceof Error ? err.message : 'ffmpeg video clip failed',
    };
  }
}

function isLocalVoiceEnabled(db: DatabaseSync | undefined): boolean {
  if (!db) return DEFAULT_VOICE_CONFIG.enabled;
  try {
    const raw = readSystemMeta(db, SYSTEM_META_KEYS.voiceConfig);
    if (!raw) return DEFAULT_VOICE_CONFIG.enabled;
    return VoiceConfigSchema.parse(JSON.parse(raw)).enabled;
  } catch {
    return DEFAULT_VOICE_CONFIG.enabled;
  }
}

function formatSecTimestamp(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${String(hrs).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatTranscriptSegments(
  segments: readonly TranscribeAudioSegment[],
  startSec?: number,
  endSec?: number,
): string {
  const filtered = segments.filter((seg) => {
    if (startSec !== undefined && seg.end_sec < startSec) return false;
    if (endSec !== undefined && seg.start_sec > endSec) return false;
    return true;
  });
  return filtered
    .map(
      (seg) =>
        `[${formatSecTimestamp(seg.start_sec)} - ${formatSecTimestamp(seg.end_sec)}] ${seg.text}`,
    )
    .join('\n');
}

async function runDefaultLocalAsr(
  deps: UnifiedReadDeps,
  input: {
    readonly workspaceRootAbs: string;
    readonly relativePath: string;
    readonly absPath: string;
    readonly startSec?: number | undefined;
    readonly endSec?: number | undefined;
    readonly abortSignal?: AbortSignal | undefined;
  },
): Promise<LocalAsrRunResult> {
  if (deps.localAsrRunner) {
    return deps.localAsrRunner(input);
  }
  const transcriber =
    deps.audioTranscriber ??
    (deps.dataDir ? getRegisteredWorkerAudioTranscriber(deps.dataDir) : undefined) ??
    (deps.dataDir
      ? new LocalAudioTranscriber({
          dataDir: deps.dataDir,
          pythonBin: process.env['AILORA_VOICE_PYTHON_BIN']?.trim() || undefined,
          isVoiceEnabled: () => isLocalVoiceEnabled(deps.db),
        })
      : null);
  if (!transcriber) {
    return {
      ok: false,
      unavailable: true,
      unavailable_reason: 'asr_runtime_missing',
      error: 'Local ASR runtime is unavailable (no voice data directory configured).',
    };
  }
  const res = await transcriber.transcribe({
    workspaceRootAbs: input.workspaceRootAbs,
    relativePath: input.relativePath,
    segmentSeconds: TRANSCRIBE_AUDIO_DEFAULT_SEGMENT_SECONDS,
    maxDurationSeconds: TRANSCRIBE_AUDIO_DEFAULT_MAX_DURATION_SECONDS,
    abortSignal: input.abortSignal,
  });
  return {
    ok: res.ok,
    unavailable: res.unavailable,
    unavailable_reason: res.unavailable_reason,
    durationSec: res.duration_sec,
    language: res.language,
    segments: res.segments,
    error: res.error,
  };
}

// ---------------------------------------------------------------------------
// 5-Modality Adaptive Unified `read` Executor
// ---------------------------------------------------------------------------

export async function executeUnifiedRead(
  rawInput: ReadInput,
  deps: UnifiedReadDeps,
): Promise<UnifiedReadResult> {
  const parsed = ReadInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      path: String(rawInput?.path ?? ''),
      error_code: 'ERR_VALIDATION',
      error: parsed.error.issues[0]?.message ?? 'Invalid read parameters',
    };
  }
  const input = parsed.data;
  const spillDir =
    deps.spillDir ?? join(resolve(deps.workspaceRoot), SHARED_WORKSPACE_TOOL_OUTPUTS_REL);
  const mediaScratchDir =
    deps.mediaScratchDir ?? join(resolve(deps.workspaceRoot), SHARED_WORKSPACE_MEDIA_SCRATCH_REL);
  const spillMaxBytes = deps.spillMaxBytes ?? TOOL_OUTPUT_SPILL_DEFAULT_BYTES;

  // 1. Resolve file source (`library://<id>` OR workspace-relative path)
  let buffer: Buffer;
  let displayPath: string;
  let sourceUri: string;
  let filename: string;
  let hintedMime: string | undefined;
  let absPathForCli: string | undefined;
  let relPathForWorkspace: string | undefined;

  if (input.path.startsWith(READ_LIBRARY_URI_PREFIX)) {
    const itemId = input.path.slice(READ_LIBRARY_URI_PREFIX.length);
    try {
      const libData = deps.libraryReader
        ? await deps.libraryReader(itemId)
        : defaultReadLibraryItem(deps.db, deps.dataDir, itemId);
      if (!libData) {
        return {
          ok: false,
          path: input.path,
          error_code: 'ERR_NOT_FOUND',
          error: `Library item "${itemId}" was not found or has been deleted.`,
        };
      }
      buffer = libData.bytes;
      displayPath = `${READ_LIBRARY_URI_PREFIX}${libData.id}`;
      sourceUri = libData.sourceUri;
      filename = libData.title || `${libData.id}`;
      hintedMime = libData.mimeType;
      if (libData.absPath && existsSync(libData.absPath)) {
        const libStat = lstatSync(libData.absPath);
        if (!libStat.isSymbolicLink() && libStat.isFile()) {
          absPathForCli = realpathSync(libData.absPath);
        }
      }
    } catch (err) {
      const code = err instanceof AiloraError ? err.code : 'ERR_SANDBOX_PATH_VIOLATION';
      return {
        ok: false,
        path: input.path,
        error_code: code,
        error: err instanceof Error ? err.message : 'Library read denied',
      };
    }
  } else {
    try {
      const resolved = resolveContainedWorkspaceFile(deps.workspaceRoot, input.path);
      const st = statSync(resolved.absPath);
      if (
        st.size >
        Math.max(READ_MAX_TEXT_FILE_BYTES, READ_MAX_IMAGE_BYTES, READ_NATIVE_VIDEO_MAX_BYTES)
      ) {
        // Still allow ffprobe/ffmpeg inspection on large video/audio files without loading full bytes into RAM
        const probeExt = extname(resolved.absPath).toLowerCase();
        if (!VIDEO_EXT_MIME[probeExt] && !AUDIO_EXT_MIME[probeExt]) {
          return {
            ok: false,
            path: resolved.relPosix,
            error_code: 'ERR_FILE_TOO_LARGE',
            error: `File "${resolved.relPosix}" (${st.size} bytes) exceeds maximum read size.`,
          };
        }
        buffer = Buffer.alloc(0);
      } else {
        buffer = readFileSync(resolved.absPath);
      }
      displayPath = resolved.relPosix;
      sourceUri = `workspace://${resolved.relPosix}`;
      filename = basename(resolved.absPath);
      absPathForCli = resolved.absPath;
      relPathForWorkspace = resolved.relPosix;
    } catch (err) {
      const code = err instanceof AiloraError ? err.code : 'ERR_SANDBOX_PATH_VIOLATION';
      return {
        ok: false,
        path: input.path,
        error_code: code,
        error: err instanceof Error ? err.message : 'Workspace read failed',
      };
    }
  }

  const fileBytes =
    absPathForCli && buffer.byteLength === 0 ? statSync(absPathForCli).size : buffer.byteLength;
  const sha256 =
    buffer.byteLength === fileBytes ? createHash('sha256').update(buffer).digest('hex') : undefined;
  if (relPathForWorkspace && sha256) {
    deps.onFileReadHash?.(relPathForWorkspace, sha256);
  }

  const { modality, mimeType } = detectReadModality({
    buffer,
    filename,
    mimeType: hintedMime,
  });
  const nativeToolMultimodal = protocolSupportsNativeToolMultimodal(deps.apiProtocol);

  // -------------------------------------------------------------------------
  // Modality 1: Text / Code / Office (`docx`/`xlsx`/`pptx`)
  // -------------------------------------------------------------------------
  if (modality === 'text') {
    let rawText: string;
    if (isExtractableOfficeDocument(mimeType, filename)) {
      const extracted = extractReadableDocumentText({
        title: filename,
        mimeType,
        bytes: buffer,
        maxChars: 500_000,
      });
      if (extracted.text === null) {
        return {
          ok: false,
          modality: 'text',
          path: displayPath,
          source_uri: sourceUri,
          mime_type: mimeType,
          bytes: fileBytes,
          error_code: 'ERR_UNSUPPORTED_FORMAT',
          error: `Could not extract readable text from Office document "${displayPath}".`,
        };
      }
      rawText = extracted.text;
    } else {
      rawText = buffer.toString('utf8');
    }

    const lines = rawText.length === 0 ? [] : rawText.split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.max(1, input.start_line ?? 1);
    const defaultEnd = Math.min(totalLines, startLine + READ_DEFAULT_TEXT_PAGE_LINES - 1);
    const endLine =
      input.end_line !== undefined
        ? Math.min(totalLines, Math.max(startLine, input.end_line))
        : totalLines === 0
          ? 0
          : defaultEnd;
    const slicedLines =
      totalLines === 0
        ? []
        : lines.slice(startLine - 1, endLine).map((line, i) => `${startLine + i}: ${line}`);
    const numbered = slicedLines.join('\n');

    const spill = spillOversizedToolOutput({
      toolName: 'read',
      rawText: numbered,
      spillDir,
      displayDirRel: SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
      maxBytes: spillMaxBytes,
    });
    const wrapped = input.path.startsWith(READ_LIBRARY_URI_PREFIX)
      ? wrapUntrustedExternalContent(sourceUri, spill.text)
      : wrapUntrustedWorkspaceFile(displayPath, spill.text);

    return {
      ok: true,
      modality: 'text',
      path: displayPath,
      source_uri: sourceUri,
      mime_type: mimeType,
      bytes: fileBytes,
      ...(sha256 ? { sha256, content_hash: sha256 } : {}),
      total_lines: totalLines,
      start_line: totalLines === 0 ? 0 : startLine,
      end_line: endLine,
      stats: computeWorkspaceTextStats(rawText),
      content: wrapped,
      ...(spill.spilled ? { spilled: true, spill_path: spill.spillRelPath } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Modality 2: PDF
  // -------------------------------------------------------------------------
  if (modality === 'pdf') {
    if (
      deps.modelCapabilities.pdf &&
      fileBytes <= READ_NATIVE_PDF_MAX_BYTES &&
      nativeToolMultimodal
    ) {
      return {
        ok: true,
        modality: 'pdf',
        path: displayPath,
        source_uri: sourceUri,
        mime_type: 'application/pdf',
        bytes: fileBytes,
        ...(sha256 ? { sha256 } : {}),
        native_pdf: true,
        ...(input.pages ? { pages: input.pages } : {}),
        note: input.pages
          ? `Native PDF attached (focus pages: ${input.pages}).`
          : 'Native PDF attached directly to the model.',
        _nativeAttachment: {
          kind: 'file',
          mediaType: 'application/pdf',
          base64: buffer.toString('base64'),
          filename,
        },
      };
    }

    const extracted = deps.pdfTextExtractor
      ? await deps.pdfTextExtractor({ buffer, pages: input.pages, path: displayPath })
      : extractLocalPdfTextFallback({ buffer, pages: input.pages });
    const spill = spillOversizedToolOutput({
      toolName: 'read_pdf',
      rawText: extracted.text,
      spillDir,
      displayDirRel: SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
      maxBytes: spillMaxBytes,
    });
    const fallbackReason = !deps.modelCapabilities.pdf
      ? 'model_pdf_unsupported'
      : fileBytes > READ_NATIVE_PDF_MAX_BYTES
        ? 'exceeds_native_pdf_max_bytes'
        : 'protocol_text_fallback';

    return {
      ok: extracted.ok,
      modality: 'pdf',
      path: displayPath,
      source_uri: sourceUri,
      mime_type: 'application/pdf',
      bytes: fileBytes,
      ...(sha256 ? { sha256 } : {}),
      native_pdf: false,
      reason: fallbackReason,
      ...(extracted.totalPages !== undefined ? { total_pages: extracted.totalPages } : {}),
      ...(extracted.extractedPages ? { pages: extracted.extractedPages } : {}),
      content: wrapUntrustedExternalContent(sourceUri, spill.text),
      ...(spill.spilled ? { spilled: true, spill_path: spill.spillRelPath } : {}),
      ...(extracted.error ? { error: extracted.error } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Modality 3: Image (`png/jpg/webp/gif`)
  // -------------------------------------------------------------------------
  if (modality === 'image') {
    if (fileBytes > READ_MAX_IMAGE_BYTES) {
      return {
        ok: false,
        modality: 'image',
        path: displayPath,
        source_uri: sourceUri,
        mime_type: mimeType,
        bytes: fileBytes,
        error_code: 'ERR_FILE_TOO_LARGE',
        error: `Image "${displayPath}" exceeds 20 MiB limit.`,
      };
    }
    const format = detectImageMagicFormat(buffer);
    if (!format) {
      return {
        ok: false,
        modality: 'image',
        path: displayPath,
        source_uri: sourceUri,
        error_code: 'ERR_VALIDATION',
        error: `File "${displayPath}" failed PNG/JPEG/WebP/GIF magic-byte validation.`,
      };
    }
    const exactMime = IMAGE_MIME_BY_FORMAT[format];
    const dims = parseImageHeaderDimensions(buffer, format);
    const maxLongEdgePx = Math.max(
      64,
      Math.floor(deps.imageMaxLongEdgePx ?? READ_IMAGE_MAX_LONG_EDGE_PX),
    );
    const prepareEncodedImage = async (): Promise<ImageIngestResizeResult> => {
      const resizer = deps.imageResizer ?? resizeImageForModelIngest;
      return resizer({
        buffer,
        format,
        mimeType: exactMime,
        width: dims.width,
        height: dims.height,
        maxLongEdgePx,
        absPath: absPathForCli,
        abortSignal: deps.abortSignal,
      });
    };

    if (deps.modelCapabilities.vision) {
      const encoded = await prepareEncodedImage();
      const encodedExt = encoded.format === 'jpeg' ? '.jpg' : `.${encoded.format}`;
      const attachmentFilename = encoded.resized
        ? `${filename.replace(/\.[^.]+$/, '')}${encodedExt}`
        : filename;
      const resizeMeta = encoded.resized
        ? {
            encoded_width: encoded.width,
            encoded_height: encoded.height,
            encoded_bytes: encoded.bytes.byteLength,
            encoded_mime_type: encoded.mimeType,
            resized_for_model: true,
          }
        : {};
      if (nativeToolMultimodal) {
        return {
          ok: true,
          modality: 'image',
          path: displayPath,
          source_uri: sourceUri,
          format,
          mime_type: exactMime,
          width: dims.width,
          height: dims.height,
          bytes: fileBytes,
          ...resizeMeta,
          ...(sha256 ? { sha256 } : {}),
          vision_available: true,
          note: encoded.resized
            ? `Image deterministically downscaled for model ingest to ${encoded.width ?? '?'}x${encoded.height ?? '?'} (${encoded.mimeType}); original file on disk is untouched.`
            : 'Raw image pixels attached directly via native multimodal tool output.',
          _nativeAttachment: {
            kind: 'file',
            mediaType: encoded.mimeType,
            base64: encoded.bytes.toString('base64'),
            filename: attachmentFilename,
          },
        };
      }
      // Cross-Protocol Anti-400 Guardrail (`openai_chat` / `openai_compatible`):
      // Return clean text/JSON summary on `role: 'tool'` AND enqueue temporary same-turn
      // `role: 'user'` visual observation block (downscaled pixels, untouched on disk).
      const summary = `Image "${displayPath}" (${exactMime}, ${dims.width ?? '?'}x${dims.height ?? '?'}, ${fileBytes} bytes${
        encoded.resized
          ? `; ingest-resized to ${encoded.width ?? '?'}x${encoded.height ?? '?'} ${encoded.mimeType}`
          : ''
      }).${input.question ? ` Focus: ${input.question}` : ''}`;
      deps.onPendingVisualObservation?.({
        path: displayPath,
        mimeType: encoded.mimeType,
        imageBytes: encoded.bytes,
        summary,
        width: encoded.width,
        height: encoded.height,
        modality: 'image',
      });
      return {
        ok: true,
        modality: 'image',
        path: displayPath,
        source_uri: sourceUri,
        format,
        mime_type: exactMime,
        width: dims.width,
        height: dims.height,
        bytes: fileBytes,
        ...resizeMeta,
        ...(sha256 ? { sha256 } : {}),
        vision_available: true,
        visual_observation_queued: true,
        note: 'Image pixels queued as a temporary user-turn visual observation block (to avoid openai_chat tool-result HTTP 400).',
      };
    }

    // Active model is text-only: transparently use user-configured vision model if provided
    if (deps.visionFallbackModel) {
      const encoded = await prepareEncodedImage();
      const caption = await deps.visionFallbackModel({
        bytes: encoded.bytes,
        mimeType: encoded.mimeType,
        path: displayPath,
        question: input.question,
        abortSignal: deps.abortSignal,
      });
      if (caption.ok && caption.analysis) {
        return {
          ok: true,
          modality: 'image',
          path: displayPath,
          source_uri: sourceUri,
          format,
          mime_type: exactMime,
          width: dims.width,
          height: dims.height,
          bytes: fileBytes,
          ...(sha256 ? { sha256 } : {}),
          vision_available: true,
          reason: 'configured_vision_fallback',
          ...(caption.model ? { model: caption.model } : {}),
          analysis: wrapUntrustedExternalContent(sourceUri, caption.analysis),
        };
      }
      if (
        !caption.ok &&
        caption.errorCode &&
        (caption.errorCode === 'ERR_CONFLICT' ||
          caption.errorCode === 'ERR_BUDGET_EXCEEDED' ||
          caption.errorCode === 'ERR_LLM_QUOTA' ||
          caption.errorCode === 'ERR_LLM_BILLING')
      ) {
        return {
          ok: false,
          modality: 'image',
          path: displayPath,
          source_uri: sourceUri,
          format,
          mime_type: exactMime,
          width: dims.width,
          height: dims.height,
          bytes: fileBytes,
          ...(sha256 ? { sha256 } : {}),
          error_code: caption.errorCode,
          error: caption.error ?? 'Vision model invocation failed.',
        };
      }
    }

    return {
      ok: true,
      modality: 'image',
      path: displayPath,
      source_uri: sourceUri,
      format,
      mime_type: exactMime,
      width: dims.width,
      height: dims.height,
      bytes: fileBytes,
      ...(sha256 ? { sha256 } : {}),
      vision_available: false,
      reason: 'active_model_text_only',
      note: 'Active model does not support vision and no fallback vision model is configured; returning verified format and dimensions honestly.',
    };
  }

  // -------------------------------------------------------------------------
  // Modality 4: Audio (`mp3/wav/m4a/ogg/flac`)
  // -------------------------------------------------------------------------
  if (modality === 'audio') {
    const ffprobe = absPathForCli
      ? await (deps.ffprobeRunner ?? defaultFfprobeRunner)({
          absPath: absPathForCli,
          abortSignal: deps.abortSignal,
        })
      : { ok: false as const };
    const durationSec = ffprobe.ok ? ffprobe.durationSec : undefined;
    const withinNativeBudget =
      fileBytes > 0 &&
      fileBytes <= READ_NATIVE_AUDIO_MAX_BYTES &&
      (durationSec === undefined || durationSec <= READ_NATIVE_AUDIO_MAX_SEC);

    if (deps.modelCapabilities.audio && withinNativeBudget && nativeToolMultimodal) {
      return {
        ok: true,
        modality: 'audio',
        path: displayPath,
        source_uri: sourceUri,
        mime_type: mimeType,
        bytes: fileBytes,
        ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
        ...(input.start_sec !== undefined ? { start_sec: input.start_sec } : {}),
        ...(input.end_sec !== undefined ? { end_sec: input.end_sec } : {}),
        native_audio: true,
        audio_available: true,
        note: 'Native audio attached directly to active audio-capable model.',
        _nativeAttachment: {
          kind: 'file',
          mediaType: mimeType,
          base64: buffer.toString('base64'),
          filename,
        },
      };
    }

    if (!absPathForCli) {
      return {
        ok: false,
        modality: 'audio',
        path: displayPath,
        source_uri: sourceUri,
        mime_type: mimeType,
        bytes: fileBytes,
        audio_available: false,
        reason: 'unavailable',
        unavailable_reason: 'asr_runtime_missing',
        error: 'Local ASR transcription requires a workspace audio path or audio-capable model.',
      };
    }

    const asr = await runDefaultLocalAsr(deps, {
      workspaceRootAbs: relPathForWorkspace ? resolve(deps.workspaceRoot) : dirname(absPathForCli),
      relativePath: relPathForWorkspace ?? basename(absPathForCli),
      absPath: absPathForCli,
      startSec: input.start_sec,
      endSec: input.end_sec,
      abortSignal: deps.abortSignal,
    });
    if (!asr.ok) {
      return {
        ok: false,
        modality: 'audio',
        path: displayPath,
        source_uri: sourceUri,
        mime_type: mimeType,
        bytes: fileBytes,
        ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
        audio_available: false,
        reason: 'unavailable',
        ...(asr.unavailable_reason ? { unavailable_reason: asr.unavailable_reason } : {}),
        error: asr.error ?? 'Local host ffmpeg/sherpa-onnx ASR is unavailable.',
      };
    }

    const rawTranscript = formatTranscriptSegments(
      asr.segments ?? [],
      input.start_sec,
      input.end_sec,
    );
    const spill = spillOversizedToolOutput({
      toolName: 'read_audio',
      rawText: rawTranscript,
      spillDir,
      displayDirRel: SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
      maxBytes: spillMaxBytes,
    });

    return {
      ok: true,
      modality: 'audio',
      path: displayPath,
      source_uri: sourceUri,
      mime_type: mimeType,
      bytes: fileBytes,
      native_audio: false,
      audio_available: true,
      ...((asr.durationSec ?? durationSec !== undefined)
        ? { duration_sec: asr.durationSec ?? durationSec }
        : {}),
      ...(input.start_sec !== undefined ? { start_sec: input.start_sec } : {}),
      ...(input.end_sec !== undefined ? { end_sec: input.end_sec } : {}),
      transcript: wrapUntrustedExternalContent(`${sourceUri}#transcript`, spill.text),
      ...(spill.spilled ? { spilled: true, spill_path: spill.spillRelPath } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Modality 5: Video (`mp4/webm/mov`)
  // -------------------------------------------------------------------------
  const ffprobe = absPathForCli
    ? await (deps.ffprobeRunner ?? defaultFfprobeRunner)({
        absPath: absPathForCli,
        abortSignal: deps.abortSignal,
      })
    : { ok: false as const };
  const durationSec = ffprobe.ok ? ffprobe.durationSec : undefined;
  const hasExplicitWindow = input.start_sec !== undefined || input.end_sec !== undefined;
  let nativeClipFallbackReason: string | undefined;

  if (deps.modelCapabilities.video && nativeToolMultimodal) {
    const fullWithinBudget =
      fileBytes > 0 &&
      fileBytes <= READ_NATIVE_VIDEO_MAX_BYTES &&
      buffer.byteLength === fileBytes &&
      (durationSec === undefined || durationSec <= READ_NATIVE_VIDEO_MAX_SEC);

    if (!hasExplicitWindow) {
      if (fullWithinBudget) {
        return {
          ok: true,
          modality: 'video',
          path: displayPath,
          source_uri: sourceUri,
          mime_type: mimeType,
          bytes: fileBytes,
          ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
          ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
          native_video: true,
          note: 'Native video segment attached directly to active video-capable model.',
          _nativeAttachment: {
            kind: 'file',
            mediaType: mimeType,
            base64: buffer.toString('base64'),
            filename,
          },
        };
      }
      return {
        ok: true,
        modality: 'video',
        path: displayPath,
        source_uri: sourceUri,
        mime_type: mimeType,
        bytes: fileBytes,
        ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
        ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
        native_video: false,
        prompt_segmented_read: true,
        reason: 'video_over_native_budget',
        note: `Video exceeds single-call native budget (${READ_NATIVE_VIDEO_MAX_SEC}s / ${Math.round(READ_NATIVE_VIDEO_MAX_BYTES / (1024 * 1024))} MiB). Call read({ path: "${displayPath}", start_sec, end_sec }) in segmented windows.`,
      };
    }

    // Explicit [start_sec, end_sec] window requested: clip and send natively when needed and
    // within budget, or fall through gracefully to local ASR + keyframe contact sheet (never
    // loop on `prompt_segmented_read: true`).
    const windowStartSec = Math.max(0, input.start_sec ?? 0);
    const windowEndSec =
      input.end_sec ??
      (durationSec !== undefined
        ? Math.min(durationSec, windowStartSec + READ_NATIVE_VIDEO_MAX_SEC)
        : windowStartSec + READ_NATIVE_VIDEO_MAX_SEC);
    const windowSpanSec = windowEndSec - windowStartSec;
    const windowCoversWholeClip =
      windowStartSec === 0 && (durationSec === undefined || windowEndSec >= durationSec);

    if (fullWithinBudget && windowCoversWholeClip && !deps.ffmpegVideoClipRunner) {
      return {
        ok: true,
        modality: 'video',
        path: displayPath,
        source_uri: sourceUri,
        mime_type: mimeType,
        bytes: fileBytes,
        ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
        ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
        start_sec: windowStartSec,
        end_sec: windowEndSec,
        native_video: true,
        note: 'Native video segment attached directly to active video-capable model.',
        _nativeAttachment: {
          kind: 'file',
          mediaType: mimeType,
          base64: buffer.toString('base64'),
          filename,
        },
      };
    }

    if (windowSpanSec > 0 && windowSpanSec <= READ_NATIVE_VIDEO_MAX_SEC) {
      if (absPathForCli) {
        const clip = await (deps.ffmpegVideoClipRunner ?? defaultFfmpegVideoClipRunner)({
          absPath: absPathForCli,
          mediaScratchDir,
          mediaScratchRelDir: SHARED_WORKSPACE_MEDIA_SCRATCH_REL,
          startSec: windowStartSec,
          endSec: windowEndSec,
          mimeType,
          maxBytes: READ_NATIVE_VIDEO_MAX_BYTES,
          abortSignal: deps.abortSignal,
        });
        if (
          clip.ok &&
          clip.bytes &&
          clip.bytes.byteLength > 0 &&
          clip.bytes.byteLength <= READ_NATIVE_VIDEO_MAX_BYTES
        ) {
          const clipMime = clip.mimeType ?? mimeType;
          return {
            ok: true,
            modality: 'video',
            path: displayPath,
            source_uri: sourceUri,
            mime_type: clipMime,
            bytes: clip.bytes.byteLength,
            ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
            ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
            start_sec: windowStartSec,
            end_sec: windowEndSec,
            native_video: true,
            note: 'Clipped native video segment attached directly to active video-capable model.',
            _nativeAttachment: {
              kind: 'file',
              mediaType: clipMime,
              base64: clip.bytes.toString('base64'),
              filename: basename(clip.clipRelPath ?? filename),
            },
          };
        }
        if (fullWithinBudget) {
          return {
            ok: true,
            modality: 'video',
            path: displayPath,
            source_uri: sourceUri,
            mime_type: mimeType,
            bytes: fileBytes,
            ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
            ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
            start_sec: windowStartSec,
            end_sec: windowEndSec,
            native_video: true,
            note: `Full video already fits native budget; attached directly (focus window ${windowStartSec}s..${windowEndSec}s).`,
            _nativeAttachment: {
              kind: 'file',
              mediaType: mimeType,
              base64: buffer.toString('base64'),
              filename,
            },
          };
        }
        nativeClipFallbackReason = clip.unavailable
          ? 'ffmpeg_unavailable'
          : clip.bytes && clip.bytes.byteLength > READ_NATIVE_VIDEO_MAX_BYTES
            ? 'video_clip_exceeds_budget'
            : 'video_clip_failed';
      } else if (fullWithinBudget) {
        return {
          ok: true,
          modality: 'video',
          path: displayPath,
          source_uri: sourceUri,
          mime_type: mimeType,
          bytes: fileBytes,
          ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
          ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
          start_sec: windowStartSec,
          end_sec: windowEndSec,
          native_video: true,
          note: 'Native video segment attached directly to active video-capable model.',
          _nativeAttachment: {
            kind: 'file',
            mediaType: mimeType,
            base64: buffer.toString('base64'),
            filename,
          },
        };
      } else {
        nativeClipFallbackReason = input.path.startsWith(READ_LIBRARY_URI_PREFIX)
          ? 'library_uri_requires_workspace_path'
          : 'video_clip_unavailable';
      }
    } else {
      nativeClipFallbackReason = 'requested_window_over_native_budget';
    }
  }

  // Non-video-native path (and graceful fallback when segmented native video clipping cannot run):
  // run local audio transcript (graceful if no audio track or ASR unavailable)
  let transcriptWrapped: string | undefined;
  let transcriptSpilled = false;
  let transcriptSpillPath: string | undefined;
  let audioAvailable: boolean | undefined;
  let audioUnavailableReason: string | undefined;

  if (absPathForCli && (!ffprobe.ok || ffprobe.hasAudio !== false)) {
    const asr = await runDefaultLocalAsr(deps, {
      workspaceRootAbs: relPathForWorkspace ? resolve(deps.workspaceRoot) : dirname(absPathForCli),
      relativePath: relPathForWorkspace ?? basename(absPathForCli),
      absPath: absPathForCli,
      startSec: input.start_sec,
      endSec: input.end_sec,
      abortSignal: deps.abortSignal,
    });
    if (asr.ok) {
      audioAvailable = true;
      const rawTranscript = formatTranscriptSegments(
        asr.segments ?? [],
        input.start_sec,
        input.end_sec,
      );
      const spill = spillOversizedToolOutput({
        toolName: 'read_video_audio',
        rawText: rawTranscript,
        spillDir,
        displayDirRel: SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
        maxBytes: spillMaxBytes,
      });
      transcriptWrapped = wrapUntrustedExternalContent(`${sourceUri}#transcript`, spill.text);
      transcriptSpilled = spill.spilled;
      transcriptSpillPath = spill.spillRelPath;
    } else {
      audioAvailable = false;
      audioUnavailableReason = asr.unavailable_reason ?? 'unavailable';
    }
  }

  // Vision-capable active model (`capabilities.vision`):
  // Extract uniform keyframe contact sheet into `<workspace>/.scratch/media/` & feed directly
  let keyframesFailureReason: string | undefined;
  if (deps.modelCapabilities.vision && absPathForCli) {
    const sheet = await (deps.ffmpegKeyframesRunner ?? defaultFfmpegKeyframesRunner)({
      absPath: absPathForCli,
      mediaScratchDir,
      mediaScratchRelDir: SHARED_WORKSPACE_MEDIA_SCRATCH_REL,
      startSec: input.start_sec,
      endSec: input.end_sec,
      durationSec,
      abortSignal: deps.abortSignal,
    });
    if (sheet.ok && sheet.bytes && sheet.mimeType) {
      const sheetFmt = detectImageMagicFormat(sheet.bytes);
      const sheetDims = sheetFmt
        ? parseImageHeaderDimensions(sheet.bytes, sheetFmt)
        : { width: sheet.width ?? null, height: sheet.height ?? null };
      const maxLongEdgePx = Math.max(
        64,
        Math.floor(deps.imageMaxLongEdgePx ?? READ_IMAGE_MAX_LONG_EDGE_PX),
      );
      const encodedSheet: ImageIngestResizeResult = sheetFmt
        ? await (deps.imageResizer ?? resizeImageForModelIngest)({
            buffer: sheet.bytes,
            format: sheetFmt,
            mimeType: IMAGE_MIME_BY_FORMAT[sheetFmt],
            width: sheetDims.width ?? sheet.width ?? null,
            height: sheetDims.height ?? sheet.height ?? null,
            maxLongEdgePx,
            absPath: sheet.contactSheetAbsPath,
            abortSignal: deps.abortSignal,
          })
        : {
            bytes: sheet.bytes,
            format: 'jpeg',
            mimeType: sheet.mimeType,
            width: sheet.width ?? null,
            height: sheet.height ?? null,
            resized: false,
          };
      const sheetResizeMeta = encodedSheet.resized
        ? {
            encoded_width: encodedSheet.width,
            encoded_height: encodedSheet.height,
            encoded_bytes: encodedSheet.bytes.byteLength,
            encoded_mime_type: encodedSheet.mimeType,
            resized_for_model: true,
          }
        : {};
      if (nativeToolMultimodal) {
        return {
          ok: true,
          modality: 'video',
          path: displayPath,
          source_uri: sourceUri,
          mime_type: mimeType,
          bytes: fileBytes,
          native_video: false,
          vision_available: true,
          ...sheetResizeMeta,
          ...(nativeClipFallbackReason ? { reason: nativeClipFallbackReason } : {}),
          ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
          ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
          ...(input.start_sec !== undefined ? { start_sec: input.start_sec } : {}),
          ...(input.end_sec !== undefined ? { end_sec: input.end_sec } : {}),
          ...(audioAvailable !== undefined ? { audio_available: audioAvailable } : {}),
          ...(audioUnavailableReason ? { unavailable_reason: audioUnavailableReason } : {}),
          ...(transcriptWrapped ? { transcript: transcriptWrapped } : {}),
          ...(transcriptSpilled ? { spilled: true, spill_path: transcriptSpillPath } : {}),
          contact_sheet_path: sheet.contactSheetRelPath,
          frame_count: sheet.frameCount,
          note: 'Video keyframe contact sheet attached directly to active vision model. Use start_sec/end_sec to zoom into specific intervals.',
          _nativeAttachment: {
            kind: 'file',
            mediaType: encodedSheet.mimeType,
            base64: encodedSheet.bytes.toString('base64'),
            filename: basename(sheet.contactSheetRelPath ?? 'contact-sheet.jpg'),
          },
        };
      }
      // `openai_chat` temporary `role: 'user'` visual observation for contact sheet
      const summary = `Video keyframe contact sheet for "${displayPath}" (${sheet.frameCount ?? '?'} frames, window ${input.start_sec ?? 0}s..${input.end_sec ?? durationSec ?? '?'}s, saved at ${sheet.contactSheetRelPath ?? '.scratch/media'}).`;
      deps.onPendingVisualObservation?.({
        path: sheet.contactSheetRelPath ?? displayPath,
        mimeType: encodedSheet.mimeType,
        imageBytes: encodedSheet.bytes,
        summary,
        width: encodedSheet.width,
        height: encodedSheet.height,
        modality: 'video',
      });
      return {
        ok: true,
        modality: 'video',
        path: displayPath,
        source_uri: sourceUri,
        mime_type: mimeType,
        bytes: fileBytes,
        native_video: false,
        vision_available: true,
        ...sheetResizeMeta,
        visual_observation_queued: true,
        ...(nativeClipFallbackReason ? { reason: nativeClipFallbackReason } : {}),
        ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
        ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
        ...(input.start_sec !== undefined ? { start_sec: input.start_sec } : {}),
        ...(input.end_sec !== undefined ? { end_sec: input.end_sec } : {}),
        ...(audioAvailable !== undefined ? { audio_available: audioAvailable } : {}),
        ...(audioUnavailableReason ? { unavailable_reason: audioUnavailableReason } : {}),
        ...(transcriptWrapped ? { transcript: transcriptWrapped } : {}),
        ...(transcriptSpilled ? { spilled: true, spill_path: transcriptSpillPath } : {}),
        contact_sheet_path: sheet.contactSheetRelPath,
        frame_count: sheet.frameCount,
        note: 'Video keyframe contact sheet queued as temporary user-turn visual observation.',
      };
    }
    keyframesFailureReason = sheet.unavailable
      ? 'ffmpeg_unavailable'
      : 'keyframe_extraction_failed';
  }

  // Text-only active model (`!vision && !video`): optional user-configured vision fallback captioning
  let fallbackCaption: string | undefined;
  let fallbackModel: string | undefined;
  let contactSheetRelPath: string | undefined;
  if (!deps.modelCapabilities.vision && deps.visionFallbackModel && absPathForCli) {
    const sheet = await (deps.ffmpegKeyframesRunner ?? defaultFfmpegKeyframesRunner)({
      absPath: absPathForCli,
      mediaScratchDir,
      mediaScratchRelDir: SHARED_WORKSPACE_MEDIA_SCRATCH_REL,
      startSec: input.start_sec,
      endSec: input.end_sec,
      durationSec,
      abortSignal: deps.abortSignal,
    });
    if (sheet.ok && sheet.bytes && sheet.mimeType) {
      contactSheetRelPath = sheet.contactSheetRelPath;
      const caption = await deps.visionFallbackModel({
        bytes: sheet.bytes,
        mimeType: sheet.mimeType,
        path: sheet.contactSheetRelPath ?? displayPath,
        question: input.question,
        abortSignal: deps.abortSignal,
      });
      if (caption.ok && caption.analysis) {
        fallbackCaption = wrapUntrustedExternalContent(`${sourceUri}#keyframes`, caption.analysis);
        fallbackModel = caption.model;
      }
    }
  }

  const visualFramesSkippedReason: string =
    !deps.modelCapabilities.vision && !deps.modelCapabilities.video
      ? 'model_text_only'
      : !absPathForCli && input.path.startsWith(READ_LIBRARY_URI_PREFIX)
        ? 'library_uri_requires_workspace_path'
        : (keyframesFailureReason ?? nativeClipFallbackReason ?? 'keyframe_extraction_unavailable');

  return {
    ok: true,
    modality: 'video',
    path: displayPath,
    source_uri: sourceUri,
    mime_type: mimeType,
    bytes: fileBytes,
    native_video: false,
    vision_available: Boolean(fallbackCaption),
    ...(nativeClipFallbackReason ? { reason: nativeClipFallbackReason } : {}),
    ...(durationSec !== undefined ? { duration_sec: durationSec } : {}),
    ...(ffprobe.ok ? { width: ffprobe.width ?? null, height: ffprobe.height ?? null } : {}),
    ...(input.start_sec !== undefined ? { start_sec: input.start_sec } : {}),
    ...(input.end_sec !== undefined ? { end_sec: input.end_sec } : {}),
    ...(audioAvailable !== undefined ? { audio_available: audioAvailable } : {}),
    ...(audioUnavailableReason ? { unavailable_reason: audioUnavailableReason } : {}),
    ...(transcriptWrapped ? { transcript: transcriptWrapped } : {}),
    ...(transcriptSpilled ? { spilled: true, spill_path: transcriptSpillPath } : {}),
    ...(contactSheetRelPath ? { contact_sheet_path: contactSheetRelPath } : {}),
    ...(fallbackCaption
      ? { analysis: fallbackCaption, ...(fallbackModel ? { model: fallbackModel } : {}) }
      : { visual_frames_skipped: visualFramesSkippedReason }),
  };
}

/**
 * Strips the internal `_nativeAttachment` field before exposing JSON to non-native models or
 * telemetry logs.
 */
export function stripInternalAttachment(
  result: UnifiedReadResult,
): Omit<UnifiedReadResult, '_nativeAttachment'> {
  const copy = { ...result };
  delete (copy as { _nativeAttachment?: unknown })._nativeAttachment;
  return copy;
}

/**
 * Constructs the AI SDK v7 (`ai@7.1.5`) unified adaptive `read` tool with `toModelOutput`
 * supporting native PDF/image/audio/video content blocks on `anthropic_messages`,
 * `google_genai`, and `openai_responses`, while remaining strictly HTTP-400-safe on
 * `openai_chat` / `openai_compatible`.
 */
export function createUnifiedReadTool(deps: UnifiedReadDeps): ToolSet[string] {
  return tool({
    description:
      TOOL_REGISTRY['read']?.description ??
      'Read workspace file or library://<id> (adaptive text/Office/PDF/image/audio/video).',
    inputSchema: ReadInputSchema,
    execute: async (input) => executeUnifiedRead(input, deps),
    toModelOutput: ({ output }) => {
      const publicSummary = stripInternalAttachment(output);
      if (output._nativeAttachment && protocolSupportsNativeToolMultimodal(deps.apiProtocol)) {
        const attachment = output._nativeAttachment;
        return {
          type: 'content' as const,
          value: [
            { type: 'text' as const, text: JSON.stringify(publicSummary) },
            {
              type: 'file' as const,
              mediaType: attachment.mediaType,
              data: { type: 'data' as const, data: attachment.base64 },
              ...(attachment.filename ? { filename: attachment.filename } : {}),
            },
          ],
        };
      }
      return {
        type: 'text' as const,
        value: JSON.stringify(publicSummary),
      };
    },
  });
}

import { inflateSync } from 'node:zlib';
import {
  InspectImageFindingSchema,
  type InspectImageCheck,
  type InspectImageFinding,
} from '@ailora/protocol';

export const ALL_INSPECT_IMAGE_CHECKS: readonly InspectImageCheck[] = [
  'blank',
  'black',
  'solid_color',
  'error_text',
  'broken_image',
  'missing_region',
  'layout_overflow',
];

export const DETERMINISTIC_IMAGE_CHECKS: ReadonlySet<InspectImageCheck> = new Set([
  'blank',
  'black',
  'solid_color',
]);

export const VISION_IMAGE_CHECKS: ReadonlySet<InspectImageCheck> = new Set([
  'error_text',
  'broken_image',
  'missing_region',
  'layout_overflow',
]);

export interface ImageVisionAnalyzer {
  analyze(input: {
    readonly mimeType: string;
    readonly base64: string;
    readonly checks: readonly InspectImageCheck[];
  }): Promise<
    | { readonly ok: true; readonly findings: readonly unknown[] }
    | { readonly ok: false; readonly reason: string }
  >;
}

export interface AnalyzeImageResult {
  readonly width: number | null;
  readonly height: number | null;
  readonly findings: readonly InspectImageFinding[];
  readonly unavailable_reason?: string | undefined;
  readonly deterministic_checked: boolean;
  readonly vision_checked: boolean;
}

function bytesStartWith(buffer: Buffer, bytes: readonly number[]): boolean {
  if (buffer.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[i] !== bytes[i]) return false;
  }
  return true;
}

export function detectImageFormat(buffer: Buffer): 'png' | 'jpeg' | 'webp' | 'gif' | null {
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

function parsePngDimensions(buffer: Buffer): [number, number] | null {
  if (buffer.length < 24 || buffer.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width > 0 && height > 0 ? [width, height] : null;
}

function parseGifDimensions(buffer: Buffer): [number, number] | null {
  if (buffer.length < 10) return null;
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  return width > 0 && height > 0 ? [width, height] : null;
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function parseJpegDimensions(buffer: Buffer): [number, number] | null {
  if (buffer.length < 4) return null;
  let offset = 2;
  let segments = 0;
  while (offset < buffer.length && segments < 2048) {
    segments += 1;
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) return null;
    const marker = buffer[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 2 > buffer.length) return null;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) return null;
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) return null;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? [width, height] : null;
    }
    offset += segmentLength;
  }
  return null;
}

function parseWebpDimensions(buffer: Buffer): [number, number] | null {
  if (buffer.length < 30) return null;
  const chunkType = buffer.toString('latin1', 12, 16);
  if (chunkType === 'VP8 ') {
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? [width, height] : null;
  }
  if (chunkType === 'VP8L') {
    if (buffer[20] !== 0x2f) return null;
    const bits = buffer.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  if (chunkType === 'VP8X') {
    return [buffer.readUIntLE(24, 3) + 1, buffer.readUIntLE(27, 3) + 1];
  }
  return null;
}

function parseImageDimensions(
  buffer: Buffer,
  format: 'png' | 'jpeg' | 'webp' | 'gif',
): [number, number] | null {
  if (format === 'png') return parsePngDimensions(buffer);
  if (format === 'jpeg') return parseJpegDimensions(buffer);
  if (format === 'gif') return parseGifDimensions(buffer);
  return parseWebpDimensions(buffer);
}

interface DecodedRgba {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const MAX_DECODED_PIXELS = 16_000_000;

/**
 * Pure Node PNG decoder (8-bit, non-interlaced, color types 0/2/3/4/6) used only for deterministic
 * pixel facts (blank/black/solid_color). No heuristic inference is performed here.
 */
export function decodePngPixels(buffer: Buffer): DecodedRgba | null {
  if (!bytesStartWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  const idatChunks: Buffer[] = [];
  let sawIhdr = false;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (length > buffer.length || dataEnd + 4 > buffer.length) return null;
    const data = buffer.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (length < 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
      const compression = data[10] ?? 0;
      const filter = data[11] ?? 0;
      interlace = data[12] ?? 0;
      if (compression !== 0 || filter !== 0) return null;
      sawIhdr = true;
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'IDAT') {
      idatChunks.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr || width <= 0 || height <= 0) return null;
  if (bitDepth !== 8 || interlace !== 0) return null;
  const channelsByType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) return null;
  if (width * height > MAX_DECODED_PIXELS) return null;
  if (colorType === 3 && !palette) return null;
  const stride = width * channels;
  const expected = height * (stride + 1);
  let inflated: Buffer;
  try {
    // Bound decompression by the declared image dimensions so a small-dimension PNG with a huge
    // compressed IDAT cannot allocate unbounded memory in the server process.
    inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expected });
  } catch {
    return null;
  }
  if (inflated.length < expected) return null;
  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[y * (stride + 1)]!;
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = inflated[srcStart + x]!;
      const left = x >= channels ? raw[dstStart + x - channels]! : 0;
      const up = y > 0 ? raw[prevStart + x]! : 0;
      const upLeft = y > 0 && x >= channels ? raw[prevStart + x - channels]! : 0;
      let reconstructed: number;
      if (filterType === 0) reconstructed = value;
      else if (filterType === 1) reconstructed = (value + left) & 0xff;
      else if (filterType === 2) reconstructed = (value + up) & 0xff;
      else if (filterType === 3) reconstructed = (value + Math.floor((left + up) / 2)) & 0xff;
      else if (filterType === 4) reconstructed = (value + paethPredictor(left, up, upLeft)) & 0xff;
      else return null;
      raw[dstStart + x] = reconstructed;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const src = i * channels;
    const dst = i * 4;
    if (colorType === 6) {
      rgba[dst] = raw[src]!;
      rgba[dst + 1] = raw[src + 1]!;
      rgba[dst + 2] = raw[src + 2]!;
      rgba[dst + 3] = raw[src + 3]!;
    } else if (colorType === 2) {
      rgba[dst] = raw[src]!;
      rgba[dst + 1] = raw[src + 1]!;
      rgba[dst + 2] = raw[src + 2]!;
      rgba[dst + 3] = 255;
    } else if (colorType === 0) {
      const g = raw[src]!;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      const g = raw[src]!;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = raw[src + 1]!;
    } else {
      const index = raw[src]!;
      const p = index * 3;
      rgba[dst] = palette?.[p] ?? 0;
      rgba[dst + 1] = palette?.[p + 1] ?? 0;
      rgba[dst + 2] = palette?.[p + 2] ?? 0;
      rgba[dst + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function detectDeterministicFindings(
  decoded: DecodedRgba,
  requested: ReadonlySet<InspectImageCheck>,
): InspectImageFinding[] {
  const { width, height, rgba } = decoded;
  const totalPixels = width * height;
  // Deterministic sampling grid for very large images (>1M pixels); small images scan all pixels.
  const step = totalPixels > 1_000_000 ? Math.ceil(Math.sqrt(totalPixels / 1_000_000)) : 1;
  let firstR = -1;
  let firstG = -1;
  let firstB = -1;
  let firstA = -1;
  let uniform = true;
  let allTransparent = true;
  let allNearWhite = true;
  let allBlack = true;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx]!;
      const g = rgba[idx + 1]!;
      const b = rgba[idx + 2]!;
      const a = rgba[idx + 3]!;
      if (firstA < 0) {
        firstR = r;
        firstG = g;
        firstB = b;
        firstA = a;
      } else if (r !== firstR || g !== firstG || b !== firstB || a !== firstA) {
        uniform = false;
      }
      if (a > 8) allTransparent = false;
      if (!(r >= 248 && g >= 248 && b >= 248 && a >= 240)) allNearWhite = false;
      if (!(r <= 8 && g <= 8 && b <= 8 && a >= 240)) allBlack = false;
      if (!uniform && !allTransparent && !allNearWhite && !allBlack) {
        // Early exit: every deterministic condition is already false.
        return [];
      }
    }
  }
  const findings: InspectImageFinding[] = [];
  const isBlank = allTransparent || allNearWhite;
  const isBlack = allBlack;
  if (requested.has('blank') && isBlank) {
    findings.push({
      kind: 'blank',
      severity: 'defect',
      description: allTransparent
        ? `Image is fully transparent (${width}x${height})`
        : `Image is blank white (${width}x${height})`,
    });
  }
  if (requested.has('black') && isBlack) {
    findings.push({
      kind: 'black',
      severity: 'defect',
      description: `Image is entirely black (${width}x${height})`,
    });
  }
  if (requested.has('solid_color') && uniform && !isBlank && !isBlack) {
    findings.push({
      kind: 'solid_color',
      severity: 'defect',
      description: `Image is a single solid color rgba(${firstR},${firstG},${firstB},${firstA}) (${width}x${height})`,
    });
  }
  return findings;
}

export async function analyzeImage(input: {
  readonly buffer: Buffer;
  readonly mimeType: string;
  readonly requestedChecks: readonly InspectImageCheck[];
  readonly visionAnalyzer?: ImageVisionAnalyzer | undefined;
}): Promise<AnalyzeImageResult> {
  const requested = new Set<InspectImageCheck>(input.requestedChecks);
  const format = detectImageFormat(input.buffer);
  const dimensions = format ? parseImageDimensions(input.buffer, format) : null;
  const width = dimensions ? dimensions[0] : null;
  const height = dimensions ? dimensions[1] : null;
  const findings: InspectImageFinding[] = [];
  let unavailableReason: string | undefined;
  let deterministicChecked = false;
  let visionChecked = false;

  const deterministicRequested = [...requested].some((check) =>
    DETERMINISTIC_IMAGE_CHECKS.has(check),
  );
  if (deterministicRequested) {
    if (format === 'png') {
      const decoded = decodePngPixels(input.buffer);
      if (decoded) {
        deterministicChecked = true;
        findings.push(...detectDeterministicFindings(decoded, requested));
      } else {
        unavailableReason = 'image_decode_unavailable';
      }
    } else {
      unavailableReason = 'image_decode_unavailable';
    }
  }

  const visionRequested = [...requested].filter((check) => VISION_IMAGE_CHECKS.has(check));
  if (visionRequested.length > 0) {
    if (!input.visionAnalyzer) {
      unavailableReason = unavailableReason ?? 'model_unavailable';
    } else {
      try {
        const result = await input.visionAnalyzer.analyze({
          mimeType: input.mimeType,
          base64: input.buffer.toString('base64'),
          checks: visionRequested,
        });
        if (!result.ok) {
          unavailableReason = unavailableReason ?? 'model_unavailable';
        } else {
          const allowed = new Set(visionRequested);
          const visionFindings: InspectImageFinding[] = [];
          let malformed = false;
          // Any finding that fails schema validation or lies outside the requested checks makes
          // the whole vision response unusable: never silently drop malformed output and leave a
          // clean pass behind.
          for (const raw of result.findings) {
            const parsed = InspectImageFindingSchema.safeParse(raw);
            if (!parsed.success || !allowed.has(parsed.data.kind)) {
              malformed = true;
              break;
            }
            if (visionFindings.length >= 24) {
              malformed = true;
              break;
            }
            // Any objective visual finding is a defect for verification purposes; models sometimes
            // under-label real defects as warning/info, so normalize the stored severity.
            visionFindings.push({ ...parsed.data, severity: 'defect' });
          }
          if (malformed) {
            unavailableReason = unavailableReason ?? 'model_unavailable';
          } else {
            visionChecked = true;
            findings.push(...visionFindings);
          }
        }
      } catch {
        unavailableReason = unavailableReason ?? 'model_unavailable';
      }
    }
  }

  return {
    width,
    height,
    findings,
    ...(unavailableReason ? { unavailable_reason: unavailableReason } : {}),
    deterministic_checked: deterministicChecked,
    vision_checked: visionChecked,
  };
}

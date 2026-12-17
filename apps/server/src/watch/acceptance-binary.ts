import {
  DEFAULT_AUDIO_MAX_BYTES,
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_PDF_MAX_BYTES,
  DEFAULT_VIDEO_MAX_BYTES,
  type CheckStatus,
} from '@ailora/protocol';

/**
 * ADR-0042/ADR-0051 binary deterministic checks for image, PDF, and audio/video artifacts.
 * All checks are pure Node built-in byte inspections over the raw buffer (never UTF-8 text),
 * read-only, bounded, and fail closed: malformed artifacts are `deliverable_defect`, while
 * facts that cannot be reliably judged are `unavailable` (never silently passed).
 */

export interface BinaryCheckContext {
  readonly buffer: Buffer;
  readonly rawBytes: number;
  readonly truncated: boolean;
  readonly kind: string;
  readonly mimeType?: string | undefined;
  readonly title?: string | undefined;
  readonly path?: string | undefined;
  readonly params?: Record<string, unknown> | undefined;
}

export interface BinaryCheckOutcome {
  readonly status: CheckStatus;
  readonly summary_ref: string;
  readonly failure_class?: 'deliverable_defect' | undefined;
}

function passed(summary: string): BinaryCheckOutcome {
  return { status: 'passed', summary_ref: summary.slice(0, 400) };
}

function failed(summary: string): BinaryCheckOutcome {
  return {
    status: 'failed',
    summary_ref: summary.slice(0, 400),
    failure_class: 'deliverable_defect',
  };
}

function unavailable(summary: string): BinaryCheckOutcome {
  return { status: 'unavailable', summary_ref: summary.slice(0, 400) };
}

function notApplicable(summary: string): BinaryCheckOutcome {
  return { status: 'not_applicable', summary_ref: summary.slice(0, 400) };
}

function ascii(buffer: Buffer, offset: number, length: number): string | null {
  if (offset < 0 || length <= 0 || offset + length > buffer.length) return null;
  return buffer.toString('latin1', offset, offset + length);
}

function bytesStartWith(buffer: Buffer, bytes: readonly number[]): boolean {
  if (buffer.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[i] !== bytes[i]) return false;
  }
  return true;
}

function checkByteSize(
  ctx: BinaryCheckContext,
  defaultMaxBytes: number,
  defaultMinBytes = 1,
): BinaryCheckOutcome {
  const minRaw = ctx.params?.['min_bytes'];
  const maxRaw = ctx.params?.['max_bytes'];
  const minBytes = typeof minRaw === 'number' ? minRaw : defaultMinBytes;
  const maxBytes = typeof maxRaw === 'number' ? maxRaw : defaultMaxBytes;
  if (ctx.rawBytes >= minBytes && ctx.rawBytes <= maxBytes) {
    return passed(`size_ok:${ctx.rawBytes}/${maxBytes}`);
  }
  return failed(`size_exceeded:${ctx.rawBytes}/${maxBytes}`);
}

/* ---------------------------------- Image --------------------------------- */

type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif';

function expectedImageFormatForKind(kind: string): ImageFormat | null {
  switch (kind) {
    case 'image_png':
      return 'png';
    case 'image_jpeg':
      return 'jpeg';
    case 'image_webp':
      return 'webp';
    case 'image_gif':
      return 'gif';
    default:
      return null;
  }
}

function detectImageFormat(buffer: Buffer): ImageFormat | null {
  if (bytesStartWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (bytesStartWith(buffer, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 4) === 'WEBP') {
    return 'webp';
  }
  if (buffer.length >= 6) {
    const header = ascii(buffer, 0, 6);
    if (header === 'GIF87a' || header === 'GIF89a') return 'gif';
  }
  return null;
}

interface ParsedDimensions {
  readonly ok: true;
  readonly width: number;
  readonly height: number;
}

interface DimensionFailure {
  readonly ok: false;
  readonly reason: string;
  readonly incomplete?: boolean | undefined;
}

function parsePngDimensions(buffer: Buffer): ParsedDimensions | DimensionFailure {
  if (buffer.length < 24) {
    return { ok: false, reason: 'png_truncated_header', incomplete: true };
  }
  if (ascii(buffer, 12, 4) !== 'IHDR') {
    return { ok: false, reason: 'png_missing_ihdr' };
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) return { ok: false, reason: 'png_invalid_dimensions' };
  return { ok: true, width, height };
}

function parseGifDimensions(buffer: Buffer): ParsedDimensions | DimensionFailure {
  if (buffer.length < 10) {
    return { ok: false, reason: 'gif_truncated_header', incomplete: true };
  }
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  if (width <= 0 || height <= 0) return { ok: false, reason: 'gif_invalid_dimensions' };
  return { ok: true, width, height };
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function parseJpegDimensions(buffer: Buffer): ParsedDimensions | DimensionFailure {
  if (buffer.length < 4) {
    return { ok: false, reason: 'jpeg_truncated_header', incomplete: true };
  }
  let offset = 2;
  let segments = 0;
  while (offset < buffer.length && segments < 2048) {
    segments += 1;
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) {
      return { ok: false, reason: 'jpeg_truncated_segment', incomplete: true };
    }
    const marker = buffer[offset]!;
    offset += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) {
      return { ok: false, reason: 'jpeg_missing_sof' };
    }
    if (offset + 2 > buffer.length) {
      return { ok: false, reason: 'jpeg_truncated_length', incomplete: true };
    }
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2) return { ok: false, reason: 'jpeg_invalid_segment_length' };
    if (offset + segmentLength > buffer.length) {
      return { ok: false, reason: 'jpeg_truncated_segment', incomplete: true };
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) return { ok: false, reason: 'jpeg_invalid_sof' };
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return { ok: false, reason: 'jpeg_invalid_dimensions' };
      return { ok: true, width, height };
    }
    offset += segmentLength;
  }
  return { ok: false, reason: 'jpeg_missing_sof' };
}

function parseWebpDimensions(buffer: Buffer): ParsedDimensions | DimensionFailure {
  if (buffer.length < 30) {
    return { ok: false, reason: 'webp_truncated_header', incomplete: true };
  }
  const chunkType = ascii(buffer, 12, 4);
  if (chunkType === 'VP8 ') {
    if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) {
      return { ok: false, reason: 'webp_vp8_bad_start_code' };
    }
    const width = buffer.readUInt16LE(26) & 0x3fff;
    const height = buffer.readUInt16LE(28) & 0x3fff;
    if (width <= 0 || height <= 0) return { ok: false, reason: 'webp_invalid_dimensions' };
    return { ok: true, width, height };
  }
  if (chunkType === 'VP8L') {
    if (buffer[20] !== 0x2f) return { ok: false, reason: 'webp_vp8l_bad_signature' };
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { ok: true, width, height };
  }
  if (chunkType === 'VP8X') {
    const width = buffer.readUIntLE(24, 3) + 1;
    const height = buffer.readUIntLE(27, 3) + 1;
    return { ok: true, width, height };
  }
  return { ok: false, reason: 'webp_unknown_chunk_type' };
}

function parseImageDimensions(
  buffer: Buffer,
  format: ImageFormat,
): ParsedDimensions | DimensionFailure {
  switch (format) {
    case 'png':
      return parsePngDimensions(buffer);
    case 'jpeg':
      return parseJpegDimensions(buffer);
    case 'gif':
      return parseGifDimensions(buffer);
    case 'webp':
      return parseWebpDimensions(buffer);
  }
}

export function runImageBinaryCheck(checkId: string, ctx: BinaryCheckContext): BinaryCheckOutcome {
  if (checkId === 'image.file_exists_readable') {
    return passed(`readable:${ctx.rawBytes}bytes`);
  }
  if (checkId === 'image.size_within_limit') {
    return checkByteSize(ctx, DEFAULT_IMAGE_MAX_BYTES);
  }
  if (checkId === 'image.signature_valid') {
    const detected = detectImageFormat(ctx.buffer);
    if (!detected) return failed('signature_missing');
    const expected = expectedImageFormatForKind(ctx.kind);
    if (expected && detected !== expected) {
      return failed(`signature_mismatch:expected_${expected}_got_${detected}`);
    }
    return passed(`signature:${detected}`);
  }
  if (checkId === 'image.dimensions_parseable') {
    const detected = detectImageFormat(ctx.buffer);
    if (!detected) return failed('image_dimensions_unrecognized_format');
    const parsed = parseImageDimensions(ctx.buffer, detected);
    if (!parsed.ok) {
      if (parsed.incomplete && ctx.truncated) return unavailable('image_scan_limit_exceeded');
      return failed(`dimensions_unparseable:${parsed.reason}`);
    }
    const minWidth = ctx.params?.['min_width'];
    const maxWidth = ctx.params?.['max_width'];
    const minHeight = ctx.params?.['min_height'];
    const maxHeight = ctx.params?.['max_height'];
    const outOfBounds =
      (typeof minWidth === 'number' && parsed.width < minWidth) ||
      (typeof maxWidth === 'number' && parsed.width > maxWidth) ||
      (typeof minHeight === 'number' && parsed.height < minHeight) ||
      (typeof maxHeight === 'number' && parsed.height > maxHeight);
    if (outOfBounds) {
      return failed(`dimensions_out_of_bounds:${parsed.width}x${parsed.height}`);
    }
    return passed(`dimensions:${parsed.width}x${parsed.height}`);
  }
  return failed('unknown_check_id');
}

/* ----------------------------------- PDF ---------------------------------- */

function pdfScanText(buffer: Buffer): string {
  return buffer.toString('latin1');
}

export function runPdfBinaryCheck(checkId: string, ctx: BinaryCheckContext): BinaryCheckOutcome {
  if (checkId === 'pdf.file_exists_readable') {
    return passed(`readable:${ctx.rawBytes}bytes`);
  }
  if (checkId === 'pdf.size_within_limit') {
    return checkByteSize(ctx, DEFAULT_PDF_MAX_BYTES);
  }
  if (checkId === 'pdf.header_valid') {
    if (ctx.buffer.length < 8) return failed('pdf_header_missing');
    const head = ctx.buffer.toString('latin1', 0, 8);
    if (!/^%PDF-[12]\.\d/.test(head)) {
      return failed(`pdf_header_invalid:${JSON.stringify(head.slice(0, 8))}`);
    }
    return passed(`pdf_header:${head.slice(0, 8)}`);
  }
  if (checkId === 'pdf.basic_structure') {
    if (ctx.truncated) return unavailable('pdf_scan_limit_exceeded');
    const text = pdfScanText(ctx.buffer);
    if (/\/Encrypt\b/.test(text)) return unavailable('pdf_encrypted');
    if (/\/Type\s*\/ObjStm\b/.test(text)) return unavailable('pdf_object_stream_compressed');
    const tail = text.slice(-65_536);
    if (!/%%EOF[\s\0]*$/.test(tail)) return failed('pdf_missing_eof');
    const startxrefMatches = [...tail.matchAll(/startxref\s+(\d+)/g)];
    const lastMatch = startxrefMatches[startxrefMatches.length - 1];
    if (!lastMatch || !lastMatch[1]) return failed('pdf_missing_startxref');
    const xrefOffset = Number(lastMatch[1]);
    if (
      !Number.isSafeInteger(xrefOffset) ||
      xrefOffset < 0 ||
      xrefOffset >= ctx.rawBytes ||
      xrefOffset >= text.length
    ) {
      return failed('pdf_startxref_out_of_range');
    }
    const at = text.slice(xrefOffset, xrefOffset + 120).trimStart();
    const tableXref = at.startsWith('xref');
    const streamXref = /\/Type\s*\/XRef\b/.test(at);
    if (!tableXref && !streamXref) return failed('pdf_startxref_not_xref');
    const objCount = (text.match(/(?:^|[\s\r\n])obj(?=[\s\r\n<[/(]|$)/g) ?? []).length;
    const endobjCount = (text.match(/\bendobj\b/g) ?? []).length;
    if (objCount === 0) return failed('pdf_no_objects');
    if (endobjCount < objCount) return failed('pdf_unbalanced_objects');
    return passed(`pdf_structure_ok:objs=${objCount},xref=${tableXref ? 'table' : 'stream'}`);
  }
  return failed('unknown_check_id');
}

/* ---------------------------------- Media --------------------------------- */

type MediaFormat = 'wav' | 'mp3' | 'ogg' | 'flac' | 'aac' | 'mp4' | 'webm' | 'mov';

const AUDIO_FORMATS: readonly MediaFormat[] = ['wav', 'mp3', 'ogg', 'flac', 'aac', 'mp4', 'mov'];
const VIDEO_FORMATS: readonly MediaFormat[] = ['mp4', 'webm', 'mov', 'ogg'];

function detectMediaFormat(buffer: Buffer): MediaFormat | null {
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 4) === 'WAVE') {
    return 'wav';
  }
  if (bytesStartWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) return 'webm';
  if (ascii(buffer, 0, 4) === 'OggS') return 'ogg';
  if (ascii(buffer, 0, 4) === 'fLaC') return 'flac';
  if (buffer.length >= 12 && ascii(buffer, 4, 4) === 'ftyp') {
    const brand = (ascii(buffer, 8, 4) ?? '').trim();
    return brand === 'qt' ? 'mov' : 'mp4';
  }
  if (ascii(buffer, 0, 3) === 'ID3') return 'mp3';
  if (buffer.length >= 3) {
    const b0 = buffer[0]!;
    const b1 = buffer[1]!;
    const b2 = buffer[2]!;
    if (b0 === 0xff && (b1 & 0xe0) === 0xe0) {
      const versionBits = (b1 >> 3) & 0x03;
      const layerBits = (b1 >> 1) & 0x03;
      if (versionBits !== 1 && layerBits !== 0) {
        if ((b2 & 0xf0) !== 0xf0 && ((b2 >> 2) & 0x03) !== 3) return 'mp3';
      }
      if ((b1 & 0xf6) === 0xf0) return 'aac';
    }
  }
  return null;
}

function expectedFormatsForMime(mimeType: string | undefined): readonly MediaFormat[] | null {
  const mime = (mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime) return null;
  switch (mime) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return ['mp3'];
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return ['wav'];
    case 'audio/ogg':
    case 'application/ogg':
    case 'video/ogg':
      return ['ogg'];
    case 'audio/flac':
    case 'audio/x-flac':
      return ['flac'];
    case 'audio/mp4':
    case 'audio/x-m4a':
    case 'audio/m4a':
      return ['mp4', 'mov'];
    case 'audio/aac':
    case 'audio/x-aac':
      return ['aac'];
    case 'video/mp4':
      return ['mp4'];
    case 'video/webm':
      return ['webm'];
    case 'video/quicktime':
      return ['mov'];
    default:
      return null;
  }
}

interface ParsedDuration {
  readonly status: 'ok';
  readonly durationMs: number;
}

interface DurationError {
  readonly status: 'failed' | 'unavailable' | 'not_applicable';
  readonly reason: string;
}

function parseWavDuration(buffer: Buffer, truncated: boolean): ParsedDuration | DurationError {
  if (buffer.length < 12 || ascii(buffer, 0, 4) !== 'RIFF' || ascii(buffer, 8, 4) !== 'WAVE') {
    return { status: 'failed', reason: 'wav_header_invalid' };
  }
  let offset = 12;
  let byteRate = 0;
  let dataSize: number | null = null;
  let chunks = 0;
  while (offset + 8 <= buffer.length && chunks < 1024) {
    chunks += 1;
    const id = ascii(buffer, offset, 4) ?? '';
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (id === 'fmt ') {
      if (size < 16) return { status: 'failed', reason: 'wav_fmt_invalid' };
      if (dataStart + 16 > buffer.length) {
        return truncated
          ? { status: 'unavailable', reason: 'wav_scan_limit_exceeded' }
          : { status: 'failed', reason: 'wav_fmt_truncated' };
      }
      byteRate = buffer.readUInt32LE(dataStart + 8);
    } else if (id === 'data') {
      if (size === 0xffffffff || (size === 0 && truncated)) {
        return { status: 'unavailable', reason: 'wav_streaming_size_unknown' };
      }
      if (size === 0) return { status: 'failed', reason: 'wav_data_empty' };
      if (dataStart + size > buffer.length) {
        return truncated
          ? { status: 'unavailable', reason: 'wav_scan_limit_exceeded' }
          : { status: 'failed', reason: 'wav_data_truncated' };
      }
      dataSize = size;
    }
    const nextOffset = dataStart + size + (size % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
    if (byteRate > 0 && dataSize !== null) break;
  }
  if (byteRate <= 0) return { status: 'failed', reason: 'wav_missing_fmt' };
  if (dataSize === null) {
    return truncated
      ? { status: 'unavailable', reason: 'wav_scan_limit_exceeded' }
      : { status: 'failed', reason: 'wav_missing_data' };
  }
  return { status: 'ok', durationMs: Math.round((dataSize / byteRate) * 1000) };
}

interface Mp4Box {
  readonly type: string;
  readonly contentStart: number;
  readonly end: number;
}

function parseMp4BoxAt(
  buffer: Buffer,
  offset: number,
  limit: number,
):
  | { readonly ok: true; readonly box: Mp4Box }
  | { readonly ok: false; readonly incomplete: boolean } {
  if (offset + 8 > limit) return { ok: false, incomplete: true };
  const size32 = buffer.readUInt32BE(offset);
  const type = ascii(buffer, offset + 4, 4) ?? '';
  let headerSize = 8;
  let size = size32;
  if (size32 === 1) {
    if (offset + 16 > limit) return { ok: false, incomplete: true };
    const big = buffer.readBigUInt64BE(offset + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, incomplete: false };
    size = Number(big);
    headerSize = 16;
  } else if (size32 === 0) {
    size = limit - offset;
  }
  if (!Number.isSafeInteger(size) || size < headerSize) return { ok: false, incomplete: false };
  if (offset + size > limit) return { ok: false, incomplete: true };
  return {
    ok: true,
    box: { type, contentStart: offset + headerSize, end: offset + size },
  };
}

function parseMp4Duration(buffer: Buffer, truncated: boolean): ParsedDuration | DurationError {
  let offset = 0;
  let boxes = 0;
  let foundMoov = false;
  let mvhdBox: Mp4Box | null = null;
  while (offset < buffer.length && boxes < 4096) {
    boxes += 1;
    const parsed = parseMp4BoxAt(buffer, offset, buffer.length);
    if (!parsed.ok) {
      if (parsed.incomplete && truncated) {
        return { status: 'unavailable', reason: 'media_scan_limit_exceeded' };
      }
      return { status: 'failed', reason: 'mp4_invalid_box' };
    }
    const box = parsed.box;
    if (box.type === 'moov') {
      foundMoov = true;
      let childOffset = box.contentStart;
      let children = 0;
      while (childOffset < box.end && children < 4096) {
        children += 1;
        const child = parseMp4BoxAt(buffer, childOffset, box.end);
        if (!child.ok) return { status: 'failed', reason: 'mp4_invalid_moov_child' };
        if (child.box.type === 'mvhd') {
          mvhdBox = child.box;
          break;
        }
        childOffset = child.box.end;
      }
      if (mvhdBox) break;
    }
    if (box.end <= offset) return { status: 'failed', reason: 'mp4_invalid_box' };
    offset = box.end;
  }
  if (!mvhdBox) {
    if (foundMoov) return { status: 'failed', reason: 'mp4_mvhd_missing' };
    if (truncated) return { status: 'unavailable', reason: 'media_scan_limit_exceeded' };
    return { status: 'unavailable', reason: 'mp4_moov_missing' };
  }
  const payloadStart = mvhdBox.contentStart;
  const payloadLength = mvhdBox.end - payloadStart;
  if (payloadLength < 4) return { status: 'failed', reason: 'mp4_mvhd_invalid' };
  const version = buffer[payloadStart];
  let timescale: number;
  let duration: number;
  let durationUnknown = false;
  if (version === 0) {
    if (payloadLength < 20) return { status: 'failed', reason: 'mp4_mvhd_truncated' };
    timescale = buffer.readUInt32BE(payloadStart + 12);
    const rawDuration = buffer.readUInt32BE(payloadStart + 16);
    durationUnknown = rawDuration === 0xffffffff;
    duration = rawDuration;
  } else if (version === 1) {
    if (payloadLength < 32) return { status: 'failed', reason: 'mp4_mvhd_truncated' };
    timescale = buffer.readUInt32BE(payloadStart + 20);
    const rawDuration = buffer.readBigUInt64BE(payloadStart + 24);
    durationUnknown = rawDuration === 0xffffffffffffffffn;
    if (rawDuration > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { status: 'failed', reason: 'mp4_duration_overflow' };
    }
    duration = Number(rawDuration);
  } else {
    return { status: 'failed', reason: 'mp4_mvhd_version_unsupported' };
  }
  if (timescale <= 0) return { status: 'failed', reason: 'mp4_timescale_zero' };
  if (durationUnknown) return { status: 'unavailable', reason: 'mp4_duration_unknown' };
  return { status: 'ok', durationMs: Math.round((duration / timescale) * 1000) };
}

interface EbmlVint {
  readonly value: number;
  readonly length: number;
  readonly unknown: boolean;
}

function readEbmlVint(buffer: Buffer, offset: number, keepMarker: boolean): EbmlVint | null {
  if (offset >= buffer.length) return null;
  const first = buffer[offset]!;
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || offset + length > buffer.length) return null;
  if (keepMarker) {
    let value = 0;
    for (let i = 0; i < length; i += 1) {
      value = value * 256 + buffer[offset + i]!;
    }
    return { value, length, unknown: false };
  }
  let value = first & (mask - 1);
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + buffer[offset + i]!;
  }
  const maxValue = 2 ** (7 * length) - 1;
  return { value, length, unknown: value === maxValue };
}

interface EbmlElement {
  readonly id: number;
  readonly size: number | null;
  readonly contentStart: number;
  readonly end: number;
}

function readEbmlElement(
  buffer: Buffer,
  offset: number,
  limit: number,
): { readonly ok: true; readonly element: EbmlElement } | { readonly ok: false } {
  const id = readEbmlVint(buffer, offset, true);
  if (!id || id.value <= 0) return { ok: false };
  const size = readEbmlVint(buffer, offset + id.length, false);
  if (!size) return { ok: false };
  const contentStart = offset + id.length + size.length;
  if (contentStart > limit) return { ok: false };
  if (size.unknown) {
    return { ok: true, element: { id: id.value, size: null, contentStart, end: limit } };
  }
  const end = contentStart + size.value;
  if (end > limit) return { ok: false };
  return { ok: true, element: { id: id.value, size: size.value, contentStart, end } };
}

function parseWebmDuration(buffer: Buffer, truncated: boolean): ParsedDuration | DurationError {
  let offset = 0;
  let topCount = 0;
  let segment: EbmlElement | null = null;
  while (offset < buffer.length && topCount < 64) {
    topCount += 1;
    const el = readEbmlElement(buffer, offset, buffer.length);
    if (!el.ok) {
      return truncated
        ? { status: 'unavailable', reason: 'media_scan_limit_exceeded' }
        : { status: 'failed', reason: 'webm_ebml_invalid' };
    }
    if (el.element.id === 0x18538067) {
      segment = el.element;
      break;
    }
    if (el.element.end <= offset) break;
    offset = el.element.end;
  }
  if (!segment) {
    return truncated
      ? { status: 'unavailable', reason: 'media_scan_limit_exceeded' }
      : { status: 'failed', reason: 'webm_segment_missing' };
  }
  let childOffset = segment.contentStart;
  let children = 0;
  while (childOffset < segment.end && children < 4096) {
    children += 1;
    const el = readEbmlElement(buffer, childOffset, segment.end);
    if (!el.ok) {
      return truncated
        ? { status: 'unavailable', reason: 'media_scan_limit_exceeded' }
        : { status: 'failed', reason: 'webm_segment_invalid' };
    }
    if (el.element.id === 0x1549a966) {
      let infoOffset = el.element.contentStart;
      let infoCount = 0;
      let timecodeScale = 1_000_000;
      let duration: number | null = null;
      while (infoOffset < el.element.end && infoCount < 1024) {
        infoCount += 1;
        const field = readEbmlElement(buffer, infoOffset, el.element.end);
        if (!field.ok) {
          return truncated
            ? { status: 'unavailable', reason: 'media_scan_limit_exceeded' }
            : { status: 'failed', reason: 'webm_info_invalid' };
        }
        const fieldSize = field.element.end - field.element.contentStart;
        if (field.element.id === 0x2ad7b1) {
          if (fieldSize < 1 || fieldSize > 8) {
            return { status: 'failed', reason: 'webm_timecode_scale_invalid' };
          }
          let scale = 0;
          for (let i = 0; i < fieldSize; i += 1) {
            scale = scale * 256 + buffer[field.element.contentStart + i]!;
          }
          if (scale <= 0) return { status: 'failed', reason: 'webm_timecode_scale_invalid' };
          timecodeScale = scale;
        } else if (field.element.id === 0x4489) {
          if (fieldSize === 4) {
            duration = buffer.readFloatBE(field.element.contentStart);
          } else if (fieldSize === 8) {
            duration = buffer.readDoubleBE(field.element.contentStart);
          } else {
            return { status: 'failed', reason: 'webm_duration_invalid' };
          }
        }
        if (field.element.end <= infoOffset) break;
        infoOffset = field.element.end;
      }
      if (duration === null) {
        return truncated
          ? { status: 'unavailable', reason: 'media_scan_limit_exceeded' }
          : { status: 'failed', reason: 'webm_duration_missing' };
      }
      if (!Number.isFinite(duration) || duration < 0) {
        return { status: 'failed', reason: 'webm_duration_invalid' };
      }
      return { status: 'ok', durationMs: Math.round((duration * timecodeScale) / 1_000_000) };
    }
    if (el.element.end <= childOffset) break;
    childOffset = el.element.end;
  }
  return truncated
    ? { status: 'unavailable', reason: 'media_scan_limit_exceeded' }
    : { status: 'failed', reason: 'webm_info_missing' };
}

export function runMediaBinaryCheck(checkId: string, ctx: BinaryCheckContext): BinaryCheckOutcome {
  if (checkId === 'media.file_exists_readable') {
    return passed(`readable:${ctx.rawBytes}bytes`);
  }
  if (checkId === 'media.size_within_limit') {
    const defaultMax =
      ctx.kind === 'video_file' ? DEFAULT_VIDEO_MAX_BYTES : DEFAULT_AUDIO_MAX_BYTES;
    return checkByteSize(ctx, defaultMax);
  }
  const format = detectMediaFormat(ctx.buffer);
  if (checkId === 'media.magic_matches') {
    if (!format) return failed('magic_missing');
    const mimeFormats = expectedFormatsForMime(ctx.mimeType);
    const allowedFormats =
      mimeFormats ??
      (ctx.kind === 'video_file'
        ? VIDEO_FORMATS
        : ctx.kind === 'audio_file'
          ? AUDIO_FORMATS
          : null);
    if (allowedFormats && !allowedFormats.includes(format)) {
      return failed(`magic_mismatch:expected_${allowedFormats.join('|')}_got_${format}`);
    }
    return passed(`magic:${format}`);
  }
  if (checkId === 'media.container_duration_parseable') {
    if (!format) return failed('magic_missing');
    let parsed: ParsedDuration | DurationError;
    if (format === 'wav') parsed = parseWavDuration(ctx.buffer, ctx.truncated);
    else if (format === 'mp4' || format === 'mov')
      parsed = parseMp4Duration(ctx.buffer, ctx.truncated);
    else if (format === 'webm') parsed = parseWebmDuration(ctx.buffer, ctx.truncated);
    else {
      const minDuration = ctx.params?.['min_duration_ms'];
      const maxDuration = ctx.params?.['max_duration_ms'];
      if (minDuration !== undefined || maxDuration !== undefined) {
        return unavailable(`duration_bounds_unverifiable:${format}`);
      }
      return notApplicable(`duration_not_applicable:${format}`);
    }
    if (parsed.status !== 'ok') {
      if (parsed.status === 'unavailable') return unavailable(parsed.reason);
      if (parsed.status === 'not_applicable') return notApplicable(parsed.reason);
      return failed(parsed.reason);
    }
    const minDuration = ctx.params?.['min_duration_ms'];
    const maxDuration = ctx.params?.['max_duration_ms'];
    if (
      (typeof minDuration === 'number' && parsed.durationMs < minDuration) ||
      (typeof maxDuration === 'number' && parsed.durationMs > maxDuration)
    ) {
      return failed(`duration_out_of_bounds:${parsed.durationMs}ms`);
    }
    return passed(`duration_ms:${parsed.durationMs}`);
  }
  return failed('unknown_check_id');
}

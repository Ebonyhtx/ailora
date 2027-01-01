import { inflateRawSync } from 'node:zlib';

export interface SpreadsheetSheetPreview {
  readonly name: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
}

export interface SlidePreview {
  readonly index: number;
  readonly title: string;
  readonly bullets: readonly string[];
}

export type OfficePreviewPayload =
  | {
      readonly kind: 'table';
      readonly sheets: readonly SpreadsheetSheetPreview[];
    }
  | {
      readonly kind: 'slides';
      readonly slides: readonly SlidePreview[];
    }
  | {
      readonly kind: 'document';
      readonly paragraphs: readonly string[];
    }
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly truncated: boolean;
    }
  | {
      readonly kind: 'binary';
      readonly mime_type: string;
    };

export interface ExtractedDocumentText {
  readonly kind: 'document' | 'table' | 'slides' | 'text' | 'binary';
  readonly text: string | null;
  readonly truncated: boolean;
}

export const MAX_OFFICE_INPUT_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_EXTRACTED_BYTES = 16 * 1024 * 1024;
const MAX_DECOMPRESSION_RATIO = 100;
const DECOMPRESSION_RATIO_FLOOR_BYTES = 16 * 1024;
const MAX_TABLE_SHEETS = 6;
const MAX_TABLE_ROWS = 120;
const MAX_TABLE_COLS = 24;
const MAX_CELL_CHARS = 320;
const MAX_SLIDES = 60;
const MAX_SLIDE_PARAS = 20;
const MAX_DOCX_PARAGRAPHS_PREVIEW = 300;
const MAX_DOCX_PARAGRAPHS_EXTRACT = 2_000;
const TEXT_EXTENSION_RE =
  /\.(?:md|markdown|txt|log|json|jsonl|ya?ml|toml|ini|cfg|conf|env|csv|tsv|xml|svg|html|htm|css|scss|less|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|graphql|gql|proto|dockerfile)$/i;

/**
 * Single authoritative plain-text MIME check across chat attachments, unified `read`
 * (`library://<id>`), workspace reads, search indexing, and context token budgeting.
 * Explicitly excludes OOXML ZIP containers (`application/vnd.openxmlformats-officedocument.*`),
 * whose MIME strings contain `"xml"` even though their bytes are compressed binary ZIP archives.
 */
export function isPlainTextMime(mimeType: string): boolean {
  const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  if (!mime) return false;
  if (mime.includes('openxmlformats')) return false;
  if (mime === 'application/pdf') return false;
  if (mime.startsWith('image/') && !mime.includes('svg')) return false;
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return false;
  return (
    mime.startsWith('text/') ||
    mime.includes('json') ||
    mime.includes('markdown') ||
    mime.includes('javascript') ||
    mime.includes('typescript') ||
    mime.includes('yaml') ||
    mime.includes('toml') ||
    mime.includes('svg') ||
    mime.includes('xml')
  );
}

/**
 * Identifies ZIP-based OOXML office documents (`.docx`, `.xlsx`, `.pptx`) that require bounded
 * ZIP inflation + XML text extraction rather than raw UTF-8 decoding.
 */
export function isExtractableOfficeDocument(mimeType: string, title = ''): boolean {
  const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  const lowerTitle = title.toLowerCase();
  return (
    lowerTitle.endsWith('.docx') ||
    lowerTitle.endsWith('.xlsx') ||
    lowerTitle.endsWith('.pptx') ||
    mime.includes('wordprocessingml') ||
    mime.includes('spreadsheetml') ||
    mime.includes('presentationml')
  );
}

function normalizeSafeZipEntryName(rawName: string): string | null {
  if (!rawName || rawName.includes('\0')) return null;
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return null;
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') return null;
  }
  return normalized;
}

function exceedsDecompressionRatio(compressedSize: number, uncompressedSize: number): boolean {
  if (uncompressedSize <= DECOMPRESSION_RATIO_FLOOR_BYTES) return false;
  if (compressedSize <= 0) return true;
  return uncompressedSize / compressedSize > MAX_DECOMPRESSION_RATIO;
}

interface ExtractedZipResult {
  readonly entries: Map<string, Buffer>;
  readonly rejectedUnsafeEntry: boolean;
}

function extractZipEntries(
  buf: Buffer,
  entryFilter?: (entryName: string) => boolean,
): ExtractedZipResult {
  const out = new Map<string, Buffer>();
  if (buf.length < 22 || buf.length > MAX_OFFICE_INPUT_BYTES) {
    return { entries: out, rejectedUnsafeEntry: buf.length > MAX_OFFICE_INPUT_BYTES };
  }

  // Locate End of Central Directory (PK\x05\x06) near tail
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return { entries: out, rejectedUnsafeEntry: false };

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buf.length) return { entries: out, rejectedUnsafeEntry: false };

  let ptr = cdOffset;
  let totalExtracted = 0;
  let rejectedUnsafeEntry = totalEntries > MAX_ZIP_ENTRIES;
  const seenNames = new Set<string>();

  for (let idx = 0; idx < totalEntries && idx < MAX_ZIP_ENTRIES; idx += 1) {
    if (ptr + 46 > buf.length) break;
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;

    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const uncompressedSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);

    const nameStart = ptr + 46;
    if (nameStart + nameLen > buf.length) break;
    const rawName = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    ptr = nameStart + nameLen + extraLen + commentLen;

    const entryName = normalizeSafeZipEntryName(rawName);
    if (!entryName || seenNames.has(entryName)) {
      rejectedUnsafeEntry = true;
      continue;
    }
    seenNames.add(entryName);
    if (entryFilter && !entryFilter(entryName)) {
      continue;
    }

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== 0x04034b50 ||
      compressedSize > MAX_ENTRY_BYTES ||
      uncompressedSize > MAX_ENTRY_BYTES
    ) {
      rejectedUnsafeEntry = true;
      continue;
    }

    const remainingBudget = MAX_TOTAL_EXTRACTED_BYTES - totalExtracted;
    if (remainingBudget <= 0) {
      rejectedUnsafeEntry = true;
      break;
    }

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compressedSize > buf.length) {
      rejectedUnsafeEntry = true;
      continue;
    }

    const slice = buf.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) {
      if (compressedSize > remainingBudget || uncompressedSize !== compressedSize) {
        rejectedUnsafeEntry = true;
        continue;
      }
      const stored = Buffer.from(slice);
      totalExtracted += stored.length;
      out.set(entryName, stored);
    } else if (method === 8) {
      if (
        uncompressedSize > remainingBudget ||
        exceedsDecompressionRatio(compressedSize, uncompressedSize)
      ) {
        rejectedUnsafeEntry = true;
        continue;
      }
      // Clamp maxOutputLength by the decompression ratio ceiling so spoofed Central Directory
      // uncompressedSize values can never trigger multi-MiB inflation, and charge totalExtracted
      // even when an inflation is rejected or throws ERR_BUFFER_TOO_LARGE.
      const ratioCap = Math.max(
        DECOMPRESSION_RATIO_FLOOR_BYTES,
        compressedSize * MAX_DECOMPRESSION_RATIO,
      );
      const maxOut = Math.min(MAX_ENTRY_BYTES, remainingBudget, ratioCap);
      try {
        const inflated = inflateRawSync(slice, { maxOutputLength: maxOut });
        totalExtracted += inflated.length;
        if (exceedsDecompressionRatio(compressedSize, inflated.length)) {
          rejectedUnsafeEntry = true;
          break;
        }
        out.set(entryName, inflated);
      } catch (err) {
        totalExtracted += maxOut;
        rejectedUnsafeEntry = true;
        const code = (err as { code?: unknown } | null)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          break;
        }
      }
    }
  }
  return { entries: out, rejectedUnsafeEntry };
}

function decodeXmlEntities(input: string): string {
  return input.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|quot|apos|amp));/g,
    (_m, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (named) {
        if (named === 'lt') return '<';
        if (named === 'gt') return '>';
        if (named === 'quot') return '"';
        if (named === 'apos') return "'";
        return '&';
      }
      const code = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex ?? '', 16);
      if (
        !Number.isInteger(code) ||
        code < 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      ) {
        return '';
      }
      return String.fromCodePoint(code);
    },
  );
}

/**
 * Linear O(N) non-backtracking XML element scanner. Avoids O(N^2) regex backtracking on
 * malformed or adversarial OOXML inputs with repeated unclosed opening tags.
 */
function forEachXmlElement(
  xml: string,
  tagName: string,
  onElement: (attrs: string, inner: string) => boolean | void,
): void {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf(openToken, cursor);
    if (start === -1) break;
    const afterNameIdx = start + openToken.length;
    const afterNameChar = xml[afterNameIdx];
    if (
      afterNameChar !== undefined &&
      afterNameChar !== '>' &&
      afterNameChar !== '/' &&
      afterNameChar !== ' ' &&
      afterNameChar !== '\t' &&
      afterNameChar !== '\n' &&
      afterNameChar !== '\r'
    ) {
      cursor = afterNameIdx;
      continue;
    }
    const openEnd = xml.indexOf('>', afterNameIdx);
    if (openEnd === -1) break;
    if (xml[openEnd - 1] === '/') {
      cursor = openEnd + 1;
      continue;
    }
    const closeStart = xml.indexOf(closeToken, openEnd + 1);
    if (closeStart === -1) break;
    const attrs = xml.slice(afterNameIdx, openEnd);
    const inner = xml.slice(openEnd + 1, closeStart);
    cursor = closeStart + closeToken.length;
    if (onElement(attrs, inner) === false) break;
  }
}

function stripTagsAndDecode(xml: string): string {
  // Linear O(N) tag stripper; avoids quadratic regex backtracking on unclosed `<` runs.
  let out = '';
  let cursor = 0;
  while (cursor < xml.length) {
    const lt = xml.indexOf('<', cursor);
    if (lt === -1) {
      out += xml.slice(cursor);
      break;
    }
    out += xml.slice(cursor, lt);
    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) {
      out += xml.slice(lt);
      break;
    }
    cursor = gt + 1;
  }
  return decodeXmlEntities(out).trim();
}

function colRefToIndex(ref: string): number {
  const letters = /^([A-Za-z]+)/.exec(ref)?.[1]?.toUpperCase() ?? '';
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const res: string[] = [];
  forEachXmlElement(xml, 'si', (_attrs, inner) => {
    const texts: string[] = [];
    forEachXmlElement(inner, 't', (_tAttrs, tInner) => {
      texts.push(decodeXmlEntities(tInner));
    });
    res.push(texts.join(''));
  });
  return res;
}

function parseWorksheetXml(
  xml: string,
  sheetName: string,
  sharedStrings: readonly string[],
): { readonly sheet: SpreadsheetSheetPreview; readonly truncated: boolean } {
  const rawRows: string[][] = [];
  let totalRows = 0;
  let truncated = false;

  forEachXmlElement(xml, 'row', (_rowAttrs, rowBody) => {
    totalRows += 1;
    if (rawRows.length >= MAX_TABLE_ROWS + 1) {
      truncated = true;
      return;
    }
    const cells: string[] = [];
    forEachXmlElement(rowBody, 'c', (attrs, body) => {
      const refMatch = /\br="([^"]+)"/.exec(attrs);
      const colIdx = refMatch?.[1] ? colRefToIndex(refMatch[1]) : cells.length;
      if (colIdx >= MAX_TABLE_COLS) {
        truncated = true;
        return;
      }

      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch?.[1] ?? '';
      let value = '';
      if (cellType === 'inlineStr') {
        const inlineParts: string[] = [];
        forEachXmlElement(body, 't', (_tAttrs, tInner) => {
          inlineParts.push(decodeXmlEntities(tInner));
        });
        value = inlineParts.length > 0 ? inlineParts.join('') : stripTagsAndDecode(body);
      } else {
        let rawVal = '';
        forEachXmlElement(body, 'v', (_vAttrs, vInner) => {
          rawVal = decodeXmlEntities(vInner);
          return false;
        });
        if (cellType === 's') {
          const sIdx = Number.parseInt(rawVal, 10);
          value = Number.isFinite(sIdx) ? (sharedStrings[sIdx] ?? rawVal) : rawVal;
        } else if (cellType === 'b') {
          value = rawVal === '1' ? 'TRUE' : 'FALSE';
        } else {
          value = rawVal;
        }
      }
      if (value.length > MAX_CELL_CHARS) {
        truncated = true;
      }
      while (cells.length <= colIdx) cells.push('');
      cells[colIdx] = value.slice(0, MAX_CELL_CHARS);
    });
    if (cells.some((c) => c.length > 0)) {
      rawRows.push(cells);
    }
  });

  const maxCols = Math.max(
    1,
    Math.min(
      MAX_TABLE_COLS,
      rawRows.reduce((acc, r) => Math.max(acc, r.length), 0),
    ),
  );
  const pad = (r: readonly string[]) => Array.from({ length: maxCols }, (_x, i) => r[i] ?? '');

  if (rawRows.length === 0) {
    return {
      sheet: { name: sheetName, headers: ['(Empty)'], rows: [], totalRows: 0 },
      truncated,
    };
  }

  const first = rawRows[0] ?? [];
  const headers = pad(first).map((h, i) => h || `Col ${i + 1}`);
  const rows = rawRows.slice(1, MAX_TABLE_ROWS + 1).map(pad);
  const dataRowCount = Math.max(0, totalRows - 1);
  if (dataRowCount > rows.length) truncated = true;
  return {
    sheet: { name: sheetName, headers, rows, totalRows: dataRowCount },
    truncated,
  };
}

export function parseCsvOrTsvPreview(
  text: string,
  title: string,
  delimiter = ',',
): SpreadsheetSheetPreview {
  const lines: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      if (cur.length > 0) lines.push(cur);
      cur = '';
      if (lines.length >= MAX_TABLE_ROWS + 1) break;
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0 && lines.length < MAX_TABLE_ROWS + 1) lines.push(cur);

  const splitRow = (line: string): string[] => {
    const cols: string[] = [];
    let val = '';
    let q = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        q = !q;
      } else if (ch === delimiter && !q) {
        cols.push(val.trim().slice(0, MAX_CELL_CHARS));
        val = '';
        if (cols.length >= MAX_TABLE_COLS) break;
      } else {
        val += ch;
      }
    }
    if (cols.length < MAX_TABLE_COLS) cols.push(val.trim().slice(0, MAX_CELL_CHARS));
    return cols;
  };

  const parsed = lines.map(splitRow);
  const maxCols = Math.max(
    1,
    parsed.reduce((acc, r) => Math.max(acc, r.length), 0),
  );
  const pad = (r: readonly string[]) => Array.from({ length: maxCols }, (_x, i) => r[i] ?? '');
  if (parsed.length === 0) {
    return { name: title, headers: ['Col 1'], rows: [], totalRows: 0 };
  }
  return {
    name: title,
    headers: pad(parsed[0]!).map((h, i) => h || `Col ${i + 1}`),
    rows: parsed.slice(1).map(pad),
    totalRows: Math.max(0, parsed.length - 1),
  };
}

function extractDocxParagraphs(
  bytes: Buffer,
  maxParagraphs: number,
): { readonly paragraphs: string[]; readonly truncated: boolean } {
  const { entries, rejectedUnsafeEntry } = extractZipEntries(
    bytes,
    (name) => name === 'word/document.xml',
  );
  const docXml = entries.get('word/document.xml')?.toString('utf8');
  if (!docXml) return { paragraphs: [], truncated: rejectedUnsafeEntry };
  const paragraphs: string[] = [];
  let truncated = rejectedUnsafeEntry;
  forEachXmlElement(docXml, 'w:p', (_pAttrs, pInner) => {
    const runs: string[] = [];
    forEachXmlElement(pInner, 'w:t', (_tAttrs, tInner) => {
      runs.push(decodeXmlEntities(tInner));
    });
    const line = runs.join('').trim();
    if (!line) return;
    if (paragraphs.length >= maxParagraphs) {
      truncated = true;
      return false;
    }
    paragraphs.push(line);
  });
  return { paragraphs, truncated };
}

function extractXlsxSheets(bytes: Buffer): {
  readonly sheets: SpreadsheetSheetPreview[];
  readonly truncated: boolean;
} {
  const { entries, rejectedUnsafeEntry } = extractZipEntries(
    bytes,
    (name) =>
      name === 'xl/sharedStrings.xml' ||
      name === 'xl/workbook.xml' ||
      /^xl\/worksheets\/sheet\d+\.xml$/i.test(name),
  );
  const shared = parseSharedStrings(entries.get('xl/sharedStrings.xml')?.toString('utf8'));
  const workbookXml = entries.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const sheetNames: string[] = [];
  let sheetCursor = 0;
  while (sheetCursor < workbookXml.length) {
    const start = workbookXml.indexOf('<sheet', sheetCursor);
    if (start === -1) break;
    const afterNameIdx = start + '<sheet'.length;
    const nextCh = workbookXml[afterNameIdx];
    if (
      nextCh !== undefined &&
      nextCh !== ' ' &&
      nextCh !== '\t' &&
      nextCh !== '\n' &&
      nextCh !== '\r' &&
      nextCh !== '/' &&
      nextCh !== '>'
    ) {
      sheetCursor = afterNameIdx;
      continue;
    }
    const end = workbookXml.indexOf('>', afterNameIdx);
    if (end === -1) break;
    const tagBody = workbookXml.slice(afterNameIdx, end);
    const nameMatch = /\bname="([^"]+)"/.exec(tagBody);
    if (nameMatch?.[1] !== undefined) {
      sheetNames.push(decodeXmlEntities(nameMatch[1]));
    }
    sheetCursor = end + 1;
  }

  const allSheetPaths = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(/(\d+)\.xml$/.exec(a)?.[1] ?? '0', 10);
      const nb = Number.parseInt(/(\d+)\.xml$/.exec(b)?.[1] ?? '0', 10);
      return na - nb;
    });

  let truncated = rejectedUnsafeEntry || allSheetPaths.length > MAX_TABLE_SHEETS;
  const sheetPaths = allSheetPaths.slice(0, MAX_TABLE_SHEETS);
  const sheets: SpreadsheetSheetPreview[] = sheetPaths.map((p, i) => {
    const parsed = parseWorksheetXml(
      entries.get(p)!.toString('utf8'),
      sheetNames[i] ?? `Sheet ${i + 1}`,
      shared,
    );
    if (parsed.truncated) truncated = true;
    return parsed.sheet;
  });
  return { sheets, truncated };
}

function extractPptxSlides(bytes: Buffer): {
  readonly slides: SlidePreview[];
  readonly truncated: boolean;
} {
  const { entries, rejectedUnsafeEntry } = extractZipEntries(bytes, (name) =>
    /^ppt\/slides\/slide\d+\.xml$/i.test(name),
  );
  const allSlidePaths = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number.parseInt(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? '0', 10);
      const nb = Number.parseInt(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? '0', 10);
      return na - nb;
    });

  let truncated = rejectedUnsafeEntry || allSlidePaths.length > MAX_SLIDES;
  const slidePaths = allSlidePaths.slice(0, MAX_SLIDES);
  const slides: SlidePreview[] = slidePaths.map((p, idx) => {
    const xml = entries.get(p)!.toString('utf8');
    const paras: string[] = [];
    forEachXmlElement(xml, 'a:p', (_pAttrs, pInner) => {
      const runs: string[] = [];
      forEachXmlElement(pInner, 'a:t', (_tAttrs, tInner) => {
        runs.push(decodeXmlEntities(tInner));
      });
      const joined = runs.join('').trim();
      if (!joined) return;
      if (paras.length >= MAX_SLIDE_PARAS) {
        truncated = true;
        return false;
      }
      paras.push(joined);
    });
    return {
      index: idx + 1,
      title: paras[0] ?? `第 ${idx + 1} 页`,
      bullets: paras.slice(1, MAX_SLIDE_PARAS),
    };
  });
  return { slides, truncated };
}

export function buildOfficeOrTextPreview(input: {
  readonly title: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
}): OfficePreviewPayload {
  const lowerTitle = input.title.toLowerCase();
  const mime = input.mimeType.toLowerCase();

  if (lowerTitle.endsWith('.csv') || mime.includes('csv')) {
    const sheet = parseCsvOrTsvPreview(input.bytes.toString('utf8'), input.title, ',');
    return { kind: 'table', sheets: [sheet] };
  }
  if (lowerTitle.endsWith('.tsv') || mime.includes('tab-separated-values')) {
    const sheet = parseCsvOrTsvPreview(input.bytes.toString('utf8'), input.title, '\t');
    return { kind: 'table', sheets: [sheet] };
  }

  if (lowerTitle.endsWith('.xlsx') || mime.includes('spreadsheetml') || mime.includes('ms-excel')) {
    const { sheets } = extractXlsxSheets(input.bytes);
    if (sheets.length > 0) {
      return { kind: 'table', sheets };
    }
    return { kind: 'binary', mime_type: input.mimeType };
  }

  if (
    lowerTitle.endsWith('.pptx') ||
    mime.includes('presentationml') ||
    mime.includes('powerpoint')
  ) {
    const { slides } = extractPptxSlides(input.bytes);
    if (slides.length > 0) {
      return { kind: 'slides', slides };
    }
    return { kind: 'binary', mime_type: input.mimeType };
  }

  if (
    lowerTitle.endsWith('.docx') ||
    mime.includes('wordprocessingml') ||
    mime.includes('msword')
  ) {
    const { paragraphs } = extractDocxParagraphs(input.bytes, MAX_DOCX_PARAGRAPHS_PREVIEW);
    if (paragraphs.length > 0) {
      return { kind: 'document', paragraphs };
    }
    return { kind: 'binary', mime_type: input.mimeType };
  }

  if (
    isPlainTextMime(input.mimeType) ||
    (!mime.includes('openxmlformats') && TEXT_EXTENSION_RE.test(lowerTitle))
  ) {
    if (!input.bytes.includes(0)) {
      const full = input.bytes.toString('utf8');
      const maxChars = 16_000;
      return {
        kind: 'text',
        text: full.slice(0, maxChars),
        truncated: full.length > maxChars,
      };
    }
  }

  return { kind: 'binary', mime_type: input.mimeType };
}

/**
 * Extracts bounded, human-readable UTF-8 text from plain-text files and OOXML documents
 * (`.docx`, `.xlsx`, `.pptx`) for LLM prompt attachments, unified `read`, subagent workspace
 * reads, and full-text search indexing. Returns `{ kind: 'binary', text: null }` for opaque binaries so
 * raw ZIP headers (`PK\x03\x04`) never leak into prompts or indexes, and reports structural
 * truncation honestly whenever paragraphs/sheets/rows/columns/slides are capped.
 */
export function extractReadableDocumentText(input: {
  readonly title: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
  readonly maxChars?: number | undefined;
}): ExtractedDocumentText {
  const maxChars = input.maxChars && input.maxChars > 0 ? input.maxChars : 120_000;
  const lowerTitle = input.title.toLowerCase();
  const mime = input.mimeType.toLowerCase();

  if (lowerTitle.endsWith('.docx') || mime.includes('wordprocessingml')) {
    const { paragraphs, truncated: structuralTruncated } = extractDocxParagraphs(
      input.bytes,
      MAX_DOCX_PARAGRAPHS_EXTRACT,
    );
    if (paragraphs.length === 0) return { kind: 'binary', text: null, truncated: false };
    const full = paragraphs.join('\n\n');
    return {
      kind: 'document',
      text: full.slice(0, maxChars),
      truncated: structuralTruncated || full.length > maxChars,
    };
  }

  if (lowerTitle.endsWith('.xlsx') || mime.includes('spreadsheetml')) {
    const { sheets, truncated: structuralTruncated } = extractXlsxSheets(input.bytes);
    if (sheets.length === 0) return { kind: 'binary', text: null, truncated: false };
    const sections = sheets.map((sheet) => {
      const lines = [
        `## ${sheet.name}`,
        sheet.headers.join('\t'),
        ...sheet.rows.map((row) => row.join('\t')),
      ];
      return lines.join('\n');
    });
    const full = sections.join('\n\n');
    return {
      kind: 'table',
      text: full.slice(0, maxChars),
      truncated: structuralTruncated || full.length > maxChars,
    };
  }

  if (lowerTitle.endsWith('.pptx') || mime.includes('presentationml')) {
    const { slides, truncated: structuralTruncated } = extractPptxSlides(input.bytes);
    if (slides.length === 0) return { kind: 'binary', text: null, truncated: false };
    const sections = slides.map((slide) => {
      const lines = [`## Slide ${slide.index}: ${slide.title}`];
      for (const bullet of slide.bullets) lines.push(`- ${bullet}`);
      return lines.join('\n');
    });
    const full = sections.join('\n\n');
    return {
      kind: 'slides',
      text: full.slice(0, maxChars),
      truncated: structuralTruncated || full.length > maxChars,
    };
  }

  if (
    isPlainTextMime(input.mimeType) ||
    (!mime.includes('openxmlformats') && TEXT_EXTENSION_RE.test(lowerTitle))
  ) {
    if (input.bytes.includes(0)) return { kind: 'binary', text: null, truncated: false };
    const full = input.bytes.toString('utf8');
    return {
      kind: 'text',
      text: full.slice(0, maxChars),
      truncated: full.length > maxChars,
    };
  }

  return { kind: 'binary', text: null, truncated: false };
}

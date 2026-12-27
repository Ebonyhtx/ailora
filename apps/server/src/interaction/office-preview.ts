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

const MAX_ZIP_ENTRIES = 512;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_TABLE_ROWS = 120;
const MAX_TABLE_COLS = 24;

function extractZipEntries(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  if (buf.length < 22) return out;

  // Locate End of Central Directory (PK\x05\x06) near tail
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return out;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buf.length) return out;

  let ptr = cdOffset;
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
    const entryName = buf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    ptr = nameStart + nameLen + extraLen + commentLen;

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== 0x04034b50 ||
      uncompressedSize > MAX_ENTRY_BYTES
    ) {
      continue;
    }

    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compressedSize > buf.length) continue;

    const slice = buf.subarray(dataStart, dataStart + compressedSize);
    try {
      if (method === 0) {
        out.set(entryName, Buffer.from(slice));
      } else if (method === 8) {
        out.set(entryName, inflateRawSync(slice, { maxOutputLength: MAX_ENTRY_BYTES }));
      }
    } catch {
      // Skip corrupt zip member cleanly
    }
  }
  return out;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number.parseInt(String(n), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = Number.parseInt(String(hex), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function stripTagsAndDecode(xml: string): string {
  return decodeXmlEntities(xml.replace(/<[^>]+>/g, '')).trim();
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
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1] ?? '';
    const texts: string[] = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(inner)) !== null) {
      texts.push(decodeXmlEntities(tm[1] ?? ''));
    }
    res.push(texts.join(''));
  }
  return res;
}

function parseWorksheetXml(
  xml: string,
  sheetName: string,
  sharedStrings: readonly string[],
): SpreadsheetSheetPreview {
  const rawRows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rm: RegExpExecArray | null;
  let totalRows = 0;

  while ((rm = rowRe.exec(xml)) !== null) {
    totalRows += 1;
    if (rawRows.length >= MAX_TABLE_ROWS + 1) continue;
    const rowBody = rm[1] ?? '';
    const cells: string[] = [];
    const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(rowBody)) !== null) {
      const attrs = cm[1] ?? '';
      const body = cm[2] ?? '';
      const refMatch = /\br="([^"]+)"/.exec(attrs);
      const colIdx = refMatch?.[1] ? colRefToIndex(refMatch[1]) : cells.length;
      if (colIdx >= MAX_TABLE_COLS) continue;

      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch?.[1] ?? '';
      let value = '';
      if (cellType === 'inlineStr') {
        const isMatch = /<t\b[^>]*>([\s\S]*?)<\/t>/.exec(body);
        value = isMatch ? decodeXmlEntities(isMatch[1] ?? '') : stripTagsAndDecode(body);
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1] ?? '') : '';
        if (cellType === 's') {
          const sIdx = Number.parseInt(rawVal, 10);
          value = Number.isFinite(sIdx) ? (sharedStrings[sIdx] ?? rawVal) : rawVal;
        } else if (cellType === 'b') {
          value = rawVal === '1' ? 'TRUE' : 'FALSE';
        } else {
          value = rawVal;
        }
      }
      while (cells.length <= colIdx) cells.push('');
      cells[colIdx] = value.slice(0, 320);
    }
    if (cells.some((c) => c.length > 0)) {
      rawRows.push(cells);
    }
  }

  const maxCols = Math.max(
    1,
    Math.min(
      MAX_TABLE_COLS,
      rawRows.reduce((acc, r) => Math.max(acc, r.length), 0),
    ),
  );
  const pad = (r: readonly string[]) => Array.from({ length: maxCols }, (_x, i) => r[i] ?? '');

  if (rawRows.length === 0) {
    return { name: sheetName, headers: ['(Empty)'], rows: [], totalRows: 0 };
  }

  const first = rawRows[0] ?? [];
  const headers = pad(first).map((h, i) => h || `Col ${i + 1}`);
  const rows = rawRows.slice(1, MAX_TABLE_ROWS + 1).map(pad);
  return { name: sheetName, headers, rows, totalRows: Math.max(0, totalRows - 1) };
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
        cols.push(val.trim().slice(0, 320));
        val = '';
        if (cols.length >= MAX_TABLE_COLS) break;
      } else {
        val += ch;
      }
    }
    if (cols.length < MAX_TABLE_COLS) cols.push(val.trim().slice(0, 320));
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
    const entries = extractZipEntries(input.bytes);
    const shared = parseSharedStrings(entries.get('xl/sharedStrings.xml')?.toString('utf8'));
    const workbookXml = entries.get('xl/workbook.xml')?.toString('utf8') ?? '';
    const sheetNames: string[] = [];
    const sheetNameRe = /<sheet\b[^>]*\bname="([^"]+)"/g;
    let sn: RegExpExecArray | null;
    while ((sn = sheetNameRe.exec(workbookXml)) !== null) {
      sheetNames.push(decodeXmlEntities(sn[1] ?? `Sheet ${sheetNames.length + 1}`));
    }

    const sheetPaths = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number.parseInt(/(\d+)\.xml$/.exec(a)?.[1] ?? '0', 10);
        const nb = Number.parseInt(/(\d+)\.xml$/.exec(b)?.[1] ?? '0', 10);
        return na - nb;
      })
      .slice(0, 6);

    const sheets: SpreadsheetSheetPreview[] = sheetPaths.map((p, i) =>
      parseWorksheetXml(
        entries.get(p)!.toString('utf8'),
        sheetNames[i] ?? `Sheet ${i + 1}`,
        shared,
      ),
    );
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
    const entries = extractZipEntries(input.bytes);
    const slidePaths = [...entries.keys()]
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number.parseInt(/slide(\d+)\.xml$/i.exec(a)?.[1] ?? '0', 10);
        const nb = Number.parseInt(/slide(\d+)\.xml$/i.exec(b)?.[1] ?? '0', 10);
        return na - nb;
      })
      .slice(0, 60);

    const slides: SlidePreview[] = slidePaths.map((p, idx) => {
      const xml = entries.get(p)!.toString('utf8');
      const paras: string[] = [];
      const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(xml)) !== null) {
        const runs: string[] = [];
        const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(pm[1] ?? '')) !== null) {
          runs.push(decodeXmlEntities(tm[1] ?? ''));
        }
        const joined = runs.join('').trim();
        if (joined) paras.push(joined);
      }
      return {
        index: idx + 1,
        title: paras[0] ?? `第 ${idx + 1} 页`,
        bullets: paras.slice(1, 20),
      };
    });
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
    const entries = extractZipEntries(input.bytes);
    const docXml = entries.get('word/document.xml')?.toString('utf8');
    if (docXml) {
      const paragraphs: string[] = [];
      const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(docXml)) !== null && paragraphs.length < 300) {
        const runs: string[] = [];
        const tRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(pm[1] ?? '')) !== null) {
          runs.push(decodeXmlEntities(tm[1] ?? ''));
        }
        const line = runs.join('').trim();
        if (line) paragraphs.push(line);
      }
      if (paragraphs.length > 0) {
        return { kind: 'document', paragraphs };
      }
    }
    return { kind: 'binary', mime_type: input.mimeType };
  }

  if (
    !mime.includes('openxmlformats') &&
    !input.bytes.includes(0) &&
    (mime.startsWith('text/') ||
      mime.includes('json') ||
      mime.includes('xml') ||
      /\.(?:md|txt|log|json|ya?ml|ts|tsx|js|jsx|py|go|rs|sql)$/i.test(lowerTitle))
  ) {
    const full = input.bytes.toString('utf8');
    const maxChars = 16_000;
    return {
      kind: 'text',
      text: full.slice(0, maxChars),
      truncated: full.length > maxChars,
    };
  }

  return { kind: 'binary', mime_type: input.mimeType };
}

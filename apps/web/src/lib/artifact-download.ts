import { getThemeColors } from '@ailora/design-tokens';
import { ailoraApi } from './api.js';
import type { LocaleCode, OfficePreviewPayload } from './types.js';

const EXPORT_COLORS = getThemeColors('cotton-paper');

export interface DownloadableItem {
  readonly library_item_id: string;
  readonly title: string;
  readonly kind?: string | undefined;
  readonly mime_type?: string | undefined;
  readonly bytes?: number | undefined;
}

export type ArtifactExportFormat = 'original' | 'markdown' | 'html' | 'pdf' | 'csv';

export interface DownloadFormatOption {
  readonly format: ArtifactExportFormat;
  readonly label: string;
}

type ItemKind =
  | 'markdown'
  | 'text'
  | 'code'
  | 'html'
  | 'docx'
  | 'pptx'
  | 'xlsx'
  | 'csv'
  | 'pdf'
  | 'image'
  | 'video'
  | 'audio'
  | 'other';

interface DocBlock {
  readonly kind: 'heading' | 'paragraph' | 'bullet' | 'quote' | 'code' | 'table';
  readonly text?: string | undefined;
  readonly level?: number | undefined;
  readonly headers?: readonly string[] | undefined;
  readonly rows?: readonly (readonly string[])[] | undefined;
}

interface DocModel {
  readonly title: string;
  readonly blocks: readonly DocBlock[];
}

interface ExportFile {
  readonly name: string;
  readonly blob: Blob;
}

const FORMAT_ORDER: readonly ArtifactExportFormat[] = [
  'original',
  'markdown',
  'html',
  'pdf',
  'csv',
];

function extensionOf(title: string): string {
  const match = /\.([a-z0-9]{1,8})$/i.exec(title.trim());
  return match?.[1]?.toLowerCase() ?? '';
}

function kindOf(item: DownloadableItem): ItemKind {
  const mime = (item.mime_type ?? '').toLowerCase();
  const ext = extensionOf(item.title);
  const artifactKind = (item.kind ?? '').toLowerCase();
  if (
    mime.includes('text/markdown') ||
    artifactKind === 'markdown' ||
    ext === 'md' ||
    ext === 'markdown' ||
    ext === 'mdx'
  ) {
    return 'markdown';
  }
  if (
    mime.startsWith('image/') ||
    ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)
  ) {
    return 'image';
  }
  if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'mkv'].includes(ext)) {
    return 'video';
  }
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) {
    return 'audio';
  }
  if (
    mime.includes('text/html') ||
    ext === 'html' ||
    ext === 'htm' ||
    artifactKind === 'html_preview'
  ) {
    return 'html';
  }
  if (mime.includes('pdf') || ext === 'pdf') return 'pdf';
  if (
    mime.includes('spreadsheetml') ||
    mime.includes('ms-excel') ||
    ['xlsx', 'xls'].includes(ext)
  ) {
    return 'xlsx';
  }
  if (mime.includes('csv') || ext === 'csv') return 'csv';
  if (
    mime.includes('wordprocessingml') ||
    mime.includes('msword') ||
    ['docx', 'doc'].includes(ext)
  ) {
    return 'docx';
  }
  if (
    mime.includes('presentationml') ||
    mime.includes('ms-powerpoint') ||
    ['pptx', 'ppt'].includes(ext)
  ) {
    return 'pptx';
  }
  if (
    mime.includes('javascript') ||
    mime.includes('typescript') ||
    mime.includes('x-python') ||
    mime.includes('x-shellscript') ||
    mime.includes('x-rust') ||
    mime.includes('x-go') ||
    mime.includes('x-java') ||
    mime.includes('x-c') ||
    [
      'js',
      'mjs',
      'cjs',
      'jsx',
      'ts',
      'tsx',
      'py',
      'rb',
      'php',
      'go',
      'rs',
      'java',
      'kt',
      'c',
      'h',
      'cc',
      'cpp',
      'cxx',
      'hpp',
      'cs',
      'sh',
      'bash',
      'zsh',
      'ps1',
      'sql',
      'toml',
      'yaml',
      'yml',
      'xml',
      'vue',
      'svelte',
      'graphql',
      'proto',
    ].includes(ext)
  ) {
    return 'code';
  }
  if (mime.startsWith('text/') || ['txt', 'text', 'log', 'json'].includes(ext)) return 'text';
  return 'other';
}

function formatsForItem(item: DownloadableItem): readonly ArtifactExportFormat[] {
  switch (kindOf(item)) {
    case 'markdown':
      return ['original', 'html', 'pdf'];
    case 'text':
      return ['original', 'html', 'pdf'];
    case 'code':
      return ['original'];
    case 'docx':
    case 'pptx':
      return ['original', 'markdown', 'html', 'pdf'];
    case 'xlsx':
      return ['original', 'csv', 'html', 'pdf'];
    case 'csv':
      return ['original', 'html', 'pdf'];
    default:
      return ['original'];
  }
}

function originalLabel(item: DownloadableItem, isEn: boolean): string {
  const kind = kindOf(item);
  if (isEn) {
    switch (kind) {
      case 'markdown':
        return 'Download Markdown';
      case 'text':
        return 'Download text file';
      case 'code':
        return 'Download source file';
      case 'html':
        return 'Download HTML';
      case 'pdf':
        return 'Download PDF';
      case 'docx':
        return 'Download Word document';
      case 'pptx':
        return 'Download PPT';
      case 'xlsx':
        return 'Download Excel';
      case 'csv':
        return 'Download CSV';
      case 'image':
        return 'Download image';
      case 'video':
        return 'Download video';
      case 'audio':
        return 'Download audio';
      default:
        return 'Download original file';
    }
  }
  switch (kind) {
    case 'markdown':
      return '下载 Markdown 文件';
    case 'text':
      return '下载文本文件';
    case 'code':
      return '下载源码文件';
    case 'html':
      return '下载 HTML 文件';
    case 'pdf':
      return '下载 PDF 文件';
    case 'docx':
      return '下载 Word 文档';
    case 'pptx':
      return '下载 PPT 文件';
    case 'xlsx':
      return '下载 Excel 文件';
    case 'csv':
      return '下载 CSV 文件';
    case 'image':
      return '下载图片文件';
    case 'video':
      return '下载视频文件';
    case 'audio':
      return '下载音频文件';
    default:
      return '下载原文件';
  }
}

function formatLabel(format: ArtifactExportFormat, isEn: boolean): string {
  switch (format) {
    case 'markdown':
      return isEn ? 'Download Markdown' : '下载 Markdown 文件';
    case 'html':
      return isEn ? 'Download HTML' : '下载 HTML 文件';
    case 'pdf':
      return isEn ? 'Download PDF' : '下载 PDF 文件';
    case 'csv':
      return isEn ? 'Download CSV' : '下载 CSV 文件';
    default:
      return isEn ? 'Download original file' : '下载原文件';
  }
}

export function resolveDownloadOptions(
  items: readonly DownloadableItem[],
  locale: LocaleCode,
): readonly DownloadFormatOption[] {
  if (items.length === 0) return [];
  const isEn = locale === 'en-US';
  if (items.length === 1) {
    const item = items[0]!;
    return formatsForItem(item).map((format) => ({
      format,
      label: format === 'original' ? originalLabel(item, isEn) : formatLabel(format, isEn),
    }));
  }
  const sets = items.map((item) => new Set(formatsForItem(item)));
  const common = FORMAT_ORDER.filter((format) => sets.every((set) => set.has(format)));
  return common.map((format) => {
    const name =
      format === 'original'
        ? isEn
          ? 'original files'
          : '原文件'
        : format === 'markdown'
          ? 'Markdown'
          : format.toUpperCase();
    return {
      format,
      label: isEn
        ? `Download all as ${name} (ZIP)`
        : `打包下载${format === 'original' ? '' : '为 '}${name}（ZIP）`,
    };
  });
}

function sanitizeFilename(raw: string, fallback = 'ailora-file'): string {
  const cleaned = Array.from(raw.replace(/[\\/:*?"<>|]/g, '_'), (ch) =>
    ch.charCodeAt(0) < 32 ? '_' : ch,
  )
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 160);
}

function withExtension(title: string, ext: string): string {
  const safe = sanitizeFilename(title);
  const current = extensionOf(safe);
  if (current === ext) return safe;
  if (current) return `${safe.slice(0, -(current.length + 1))}.${ext}`;
  return `${safe}.${ext}`;
}

function blobToBytes(blob: Blob): Promise<Uint8Array> {
  return blob.arrayBuffer().then((buf) => new Uint8Array(buf));
}

async function fetchRawBlob(item: DownloadableItem): Promise<Blob> {
  const res = await fetch(`/api/library/${encodeURIComponent(item.library_item_id)}/raw`, {
    credentials: 'include',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.blob();
}

async function fetchRawText(item: DownloadableItem): Promise<string> {
  const res = await fetch(`/api/library/${encodeURIComponent(item.library_item_id)}/raw`, {
    credentials: 'include',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

function plainInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1');
}

function parseMarkdownBlocks(markdown: string): DocBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: DocBlock[] = [];
  let paragraph: string[] = [];
  let inCode = false;
  let codeLines: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const text = paragraph.join('\n').trim();
    if (text) blocks.push({ kind: 'paragraph', text: plainInlineMarkdown(text) });
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^```/.test(line.trim())) {
      flushParagraph();
      if (inCode) {
        blocks.push({ kind: 'code', text: codeLines.join('\n') });
        codeLines = [];
        inCode = false;
      } else {
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      const text = plainInlineMarkdown((heading[2] ?? '').trim());
      if (text) blocks.push({ kind: 'heading', level: heading[1]?.length ?? 1, text });
      continue;
    }
    if (/^\s*(?:[-*_])\s*(?:[-*_]\s*){2,}$/.test(line)) {
      flushParagraph();
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      const text = plainInlineMarkdown((bullet[1] ?? '').trim());
      if (text) blocks.push({ kind: 'bullet', text });
      continue;
    }
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      flushParagraph();
      const text = plainInlineMarkdown((ordered[1] ?? '').trim());
      if (text) blocks.push({ kind: 'bullet', text });
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushParagraph();
      const text = plainInlineMarkdown((quote[1] ?? '').trim());
      if (text) blocks.push({ kind: 'quote', text });
      continue;
    }
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')
    ) {
      flushParagraph();
      const splitRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => plainInlineMarkdown(cell.trim()));
      const headers = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? '').includes('|')) {
        const rowText = (lines[i] ?? '').trim();
        if (!rowText) break;
        rows.push(splitRow(rowText));
        i += 1;
      }
      i -= 1;
      if (headers.length > 0) blocks.push({ kind: 'table', headers, rows });
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  if (inCode && codeLines.length > 0) blocks.push({ kind: 'code', text: codeLines.join('\n') });
  return blocks;
}

function plainTextBlocks(text: string): DocBlock[] {
  const chunks = text
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n+/)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  return chunks.map((text) => ({ kind: 'paragraph' as const, text }));
}

async function getPreviewOrNull(item: DownloadableItem): Promise<OfficePreviewPayload | null> {
  try {
    return await ailoraApi.getLibraryPreview(item.library_item_id);
  } catch {
    return null;
  }
}

function blocksFromPreview(preview: OfficePreviewPayload): DocBlock[] {
  if (preview.kind === 'document') {
    return preview.paragraphs
      .map((paragraph) => paragraph.trim())
      .filter(Boolean)
      .map((text) => ({ kind: 'paragraph' as const, text }));
  }
  if (preview.kind === 'slides') {
    const blocks: DocBlock[] = [];
    for (const slide of preview.slides) {
      if (slide.title.trim()) {
        blocks.push({ kind: 'heading', level: 2, text: slide.title.trim() });
      }
      for (const bullet of slide.bullets) {
        if (bullet.trim()) blocks.push({ kind: 'bullet', text: bullet.trim() });
      }
    }
    return blocks;
  }
  if (preview.kind === 'table') {
    const blocks: DocBlock[] = [];
    for (const sheet of preview.sheets) {
      if (preview.sheets.length > 1 || sheet.name) {
        blocks.push({ kind: 'heading', level: 2, text: sheet.name });
      }
      blocks.push({ kind: 'table', headers: sheet.headers, rows: sheet.rows });
    }
    return blocks;
  }
  if (preview.kind === 'text') {
    return parseMarkdownBlocks(preview.text);
  }
  return [];
}

async function buildDocModel(item: DownloadableItem): Promise<DocModel> {
  const kind = kindOf(item);
  const title = sanitizeFilename(
    item.title.replace(/\.(?:md|markdown|txt|html?|docx?|pptx?|xlsx?|csv|pdf)$/i, ''),
    'Ailora',
  );
  if (kind === 'markdown') {
    const raw = await fetchRawText(item);
    return { title, blocks: parseMarkdownBlocks(raw) };
  }
  if (kind === 'text') {
    const raw = await fetchRawText(item);
    return { title, blocks: plainTextBlocks(raw) };
  }
  const preview = await getPreviewOrNull(item);
  if (preview) {
    const blocks = blocksFromPreview(preview);
    if (blocks.length > 0) return { title, blocks };
  }
  try {
    const raw = await fetchRawText(item);
    if (raw && raw.length < 2_000_000) {
      return { title, blocks: plainTextBlocks(raw) };
    }
  } catch {
    // ignore binary/unavailable files
  }
  return { title, blocks: [] };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderDocHtml(model: DocModel, locale: LocaleCode): string {
  const firstHeading = model.blocks.find((block) => block.kind === 'heading');
  const skipTitle = firstHeading?.text?.trim() === model.title.trim();
  const body: string[] = [];
  if (!skipTitle) body.push(`<h1>${escapeHtml(model.title)}</h1>`);
  for (const block of model.blocks) {
    if (block.kind === 'heading') {
      const level = Math.min(4, Math.max(1, block.level ?? 1));
      // Keep page heading hierarchy below the document title.
      const tagLevel = skipTitle ? level : Math.min(4, level + 1);
      body.push(`<h${tagLevel}>${escapeHtml(block.text ?? '')}</h${tagLevel}>`);
    } else if (block.kind === 'bullet') {
      body.push(`<li>${escapeHtml(block.text ?? '')}</li>`);
    } else if (block.kind === 'quote') {
      body.push(`<blockquote>${escapeHtml(block.text ?? '')}</blockquote>`);
    } else if (block.kind === 'code') {
      body.push(`<pre><code>${escapeHtml(block.text ?? '')}</code></pre>`);
    } else if (block.kind === 'table') {
      const headers = block.headers ?? [];
      const rows = block.rows ?? [];
      body.push(
        '<table><thead><tr>' +
          headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('') +
          '</tr></thead><tbody>' +
          rows
            .map(
              (row) =>
                '<tr>' + row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('') + '</tr>',
            )
            .join('') +
          '</tbody></table>',
      );
    } else {
      body.push(`<p>${escapeHtml(block.text ?? '')}</p>`);
    }
  }
  const lang = locale === 'en-US' ? 'en' : 'zh-CN';
  return [
    '<!doctype html>',
    `<html lang="${lang}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(model.title)}</title>`,
    '<style>',
    ':root{color-scheme:light}',
    `body{margin:0;background:${EXPORT_COLORS.bg};color:${EXPORT_COLORS.ink};font-family:"Noto Serif SC Variable","Noto Serif SC","Songti SC",serif;line-height:1.85}`,
    'main{max-width:760px;margin:0 auto;padding:56px 28px 80px}',
    'h1,h2,h3,h4{font-weight:600;line-height:1.4;margin:1.4em 0 .5em}',
    'h1{font-size:2rem;margin-top:0}p{margin:.8em 0}',
    `blockquote{margin:1em 0;padding:.4em 1em;border-left:3px solid ${EXPORT_COLORS.accentSeal};color:${EXPORT_COLORS.textSecondary}}`,
    `pre{background:${EXPORT_COLORS.surfaceSubtle};padding:14px 16px;border-radius:10px;overflow:auto;font-size:.85em}`,
    'table{border-collapse:collapse;width:100%;margin:1em 0;font-size:.9em}',
    `th,td{border:1px solid ${EXPORT_COLORS.borderStrong};padding:7px 9px;text-align:left;vertical-align:top}`,
    `th{background:${EXPORT_COLORS.surfaceSubtle}}li{margin:.3em 0}`,
    '@media print{body{background:#fff}main{max-width:none;padding:0}}',
    '</style>',
    '</head>',
    '<body><main>',
    ...body,
    '</main></body></html>',
  ].join('\n');
}

function renderDocMarkdown(model: DocModel): string {
  const lines: string[] = [];
  const firstHeading = model.blocks.find((block) => block.kind === 'heading');
  if (firstHeading?.text?.trim() !== model.title.trim()) {
    lines.push(`# ${model.title}`, '');
  }
  for (const block of model.blocks) {
    if (block.kind === 'heading') {
      const level = Math.min(6, Math.max(1, block.level ?? 1));
      lines.push(`${'#'.repeat(level)} ${block.text ?? ''}`, '');
    } else if (block.kind === 'bullet') {
      lines.push(`- ${block.text ?? ''}`);
    } else if (block.kind === 'quote') {
      lines.push(`> ${block.text ?? ''}`, '');
    } else if (block.kind === 'code') {
      lines.push('```', block.text ?? '', '```', '');
    } else if (block.kind === 'table') {
      const headers = block.headers ?? [];
      const rows = block.rows ?? [];
      lines.push(`| ${headers.join(' | ')} |`);
      lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
      for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
      lines.push('');
    } else {
      lines.push(block.text ?? '', '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function tableToCsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const escapeCell = (value: string): string => {
    if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
    return value;
  };
  const lines = [headers.map(escapeCell).join(',')];
  for (const row of rows) lines.push(row.map(escapeCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

// ---------- Client-side PDF writer (canvas pages → raster PDF) ----------

function canvasToJpeg(canvas: HTMLCanvasElement): {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
} {
  const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return { bytes, width: canvas.width, height: canvas.height };
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function toBlobPart(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function buildPdfFromImages(
  images: readonly {
    readonly bytes: Uint8Array;
    readonly width: number;
    readonly height: number;
  }[],
): Blob {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let byteOffset = 0;
  const push = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part;
    chunks.push(bytes);
    byteOffset += bytes.length;
  };
  const offsets: number[] = [0];
  push('%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n');

  const pageCount = images.length;
  const kids = images.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  const objects: Array<() => Uint8Array | string> = [];
  objects[1] = () => '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = () => `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`;
  images.forEach((image, index) => {
    const pageObj = 3 + index * 3;
    const contentObj = pageObj + 1;
    const imageObj = pageObj + 2;
    objects[pageObj] = () =>
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /XObject << /Im0 ${imageObj} 0 R >> >> /Contents ${contentObj} 0 R >>`;
    const content = 'q 595.28 0 0 841.89 0 0 cm /Im0 Do Q';
    objects[contentObj] = () => `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
    objects[imageObj] = () => {
      const header = `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.bytes.length} >>\nstream\n`;
      const footer = '\nendstream';
      return concatBytes([encoder.encode(header), image.bytes, encoder.encode(footer)]);
    };
  });

  const totalObjects = 2 + pageCount * 3;
  for (let objNum = 1; objNum <= totalObjects; objNum += 1) {
    const content = objects[objNum]?.();
    if (content === undefined) continue;
    offsets[objNum] = byteOffset;
    push(`${objNum} 0 obj\n`);
    push(content);
    push('\nendobj\n');
  }
  const xrefOffset = byteOffset;
  let xref = `xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`;
  for (let objNum = 1; objNum <= totalObjects; objNum += 1) {
    const offset = offsets[objNum] ?? 0;
    xref += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  push(xref);
  push(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return new Blob([toBlobPart(concatBytes(chunks))], { type: 'application/pdf' });
}

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!paragraph) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const char of Array.from(paragraph)) {
      const candidate = current + char;
      if (ctx.measureText(candidate).width > maxWidth && current.length > 0) {
        lines.push(current.trimEnd());
        current = char.trimStart();
      } else {
        current = candidate;
      }
    }
    lines.push(current.trimEnd());
  }
  return lines.length > 0 ? lines : [''];
}

async function renderDocToPdf(model: DocModel, locale: LocaleCode): Promise<Blob> {
  if (typeof document === 'undefined') throw new Error('PDF export requires a browser');
  try {
    await document.fonts?.ready;
  } catch {
    // ignore font load wait failure
  }
  const pageWidth = 1240;
  const pageHeight = 1754;
  const marginX = 120;
  const marginTop = 120;
  const marginBottom = 130;
  const contentWidth = pageWidth - marginX * 2;
  const fonts = {
    body: '28px "Noto Serif SC Variable", "Noto Serif SC", "Songti SC", "SimSun", serif',
    small: '23px "Noto Serif SC Variable", "Noto Serif SC", "Songti SC", "SimSun", serif',
    mono: '22px "JetBrains Mono Variable", "JetBrains Mono", "Noto Sans Mono", monospace',
    title: '46px "Noto Serif SC Variable", "Noto Serif SC", "Songti SC", "SimSun", serif',
    h1: '38px "Noto Serif SC Variable", "Noto Serif SC", "Songti SC", "SimSun", serif',
    h2: '33px "Noto Serif SC Variable", "Noto Serif SC", "Songti SC", "SimSun", serif',
    h3: '30px "Noto Serif SC Variable", "Noto Serif SC", "Songti SC", "SimSun", serif',
  };
  const language = locale === 'en-US' ? 'en' : 'zh-CN';
  const pages: Array<{
    readonly bytes: Uint8Array;
    readonly width: number;
    readonly height: number;
  }> = [];

  const createPage = (): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } => {
    const nextCanvas = document.createElement('canvas');
    nextCanvas.width = pageWidth;
    nextCanvas.height = pageHeight;
    const nextCtx = nextCanvas.getContext('2d');
    if (!nextCtx) throw new Error('Canvas 2D is unavailable');
    nextCtx.fillStyle = EXPORT_COLORS.panel;
    nextCtx.fillRect(0, 0, pageWidth, pageHeight);
    nextCtx.fillStyle = EXPORT_COLORS.ink;
    nextCtx.textBaseline = 'top';
    nextCtx.fillStyle = EXPORT_COLORS.textMuted;
    nextCtx.font = fonts.small;
    nextCtx.fillText(
      language === 'zh-CN' ? 'Ailora · 案头文档' : 'Ailora · Desk document',
      marginX,
      54,
    );
    nextCtx.fillStyle = EXPORT_COLORS.ink;
    return { canvas: nextCanvas, ctx: nextCtx };
  };

  let page = createPage();
  let ctx: CanvasRenderingContext2D = page.ctx;
  let y = marginTop;
  let pageOpen = true;

  const finishPage = () => {
    if (!pageOpen) return;
    pages.push(canvasToJpeg(page.canvas));
    pageOpen = false;
  };
  const startPage = () => {
    page = createPage();
    ctx = page.ctx;
    y = marginTop;
    pageOpen = true;
  };
  const ensureSpace = (height: number) => {
    if (!pageOpen) startPage();
    if (y + height > pageHeight - marginBottom) {
      finishPage();
      startPage();
    }
  };

  startPage();
  const firstHeading = model.blocks.find((block) => block.kind === 'heading');
  const skipTitle = firstHeading?.text?.trim() === model.title.trim();
  if (!skipTitle) {
    ctx.font = fonts.title;
    for (const line of wrapCanvasText(ctx, model.title, contentWidth)) {
      ensureSpace(58);
      ctx.font = fonts.title;
      ctx.fillText(line, marginX, y);
      y += 58;
    }
    y += 28;
  }

  for (const block of model.blocks) {
    if (!pageOpen) startPage();
    if (block.kind === 'heading') {
      const level = Math.min(5, Math.max(1, (block.level ?? 1) + (skipTitle ? 0 : 1)));
      const size = level <= 1 ? fonts.h1 : level === 2 ? fonts.h2 : fonts.h3;
      y += 16;
      ctx.font = size;
      for (const line of wrapCanvasText(ctx, block.text ?? '', contentWidth)) {
        ensureSpace(48);
        ctx.font = size;
        ctx.fillStyle = EXPORT_COLORS.ink;
        ctx.fillText(line, marginX, y);
        y += level <= 1 ? 54 : 46;
      }
      y += 12;
    } else if (block.kind === 'bullet' || block.kind === 'quote') {
      const prefix = block.kind === 'bullet' ? '• ' : '“ ';
      const indent = block.kind === 'bullet' ? 30 : 34;
      ctx.font = fonts.body;
      const lines = wrapCanvasText(ctx, `${prefix}${block.text ?? ''}`, contentWidth - indent);
      for (const line of lines) {
        ensureSpace(47);
        ctx.font = fonts.body;
        ctx.fillStyle = block.kind === 'quote' ? EXPORT_COLORS.textSecondary : EXPORT_COLORS.ink;
        ctx.fillText(line, marginX + indent, y);
        y += 47;
      }
      y += 8;
    } else if (block.kind === 'code') {
      const codeLines = (block.text ?? '').split('\n');
      for (const codeLine of codeLines) {
        ctx.font = fonts.mono;
        const wrapped = wrapCanvasText(ctx, codeLine || ' ', contentWidth - 32);
        for (const line of wrapped) {
          ensureSpace(37);
          ctx.fillStyle = EXPORT_COLORS.surfaceSubtle;
          ctx.fillRect(marginX, y - 4, contentWidth, 34);
          ctx.fillStyle = EXPORT_COLORS.textSecondary;
          ctx.fillText(line, marginX + 16, y);
          y += 37;
        }
      }
      y += 10;
    } else if (block.kind === 'table') {
      const headers = block.headers ?? [];
      const rows = block.rows ?? [];
      const colCount = Math.max(1, headers.length, ...rows.map((r) => r.length));
      const colWidth = contentWidth / colCount;
      const drawRow = (cells: readonly string[], bold: boolean) => {
        ctx.font = fonts.small;
        const wrapped = Array.from({ length: colCount }, (_, col) =>
          wrapCanvasText(ctx, cells[col] ?? '', colWidth - 20),
        );
        const lineCount = Math.max(1, ...wrapped.map((w) => w.length));
        const rowHeight = lineCount * 32 + 20;
        ensureSpace(rowHeight);
        ctx.fillStyle = bold ? EXPORT_COLORS.surfaceSubtle : EXPORT_COLORS.panel;
        ctx.fillRect(marginX, y, contentWidth, rowHeight);
        ctx.strokeStyle = EXPORT_COLORS.borderStrong;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(marginX, y, contentWidth, rowHeight);
        for (let col = 1; col < colCount; col += 1) {
          ctx.beginPath();
          ctx.moveTo(marginX + col * colWidth, y);
          ctx.lineTo(marginX + col * colWidth, y + rowHeight);
          ctx.stroke();
        }
        ctx.fillStyle = EXPORT_COLORS.ink;
        ctx.font = fonts.small;
        for (let col = 0; col < colCount; col += 1) {
          const lines = wrapped[col] ?? [];
          for (let row = 0; row < lines.length; row += 1) {
            ctx.fillText(lines[row] ?? '', marginX + col * colWidth + 10, y + 10 + row * 32);
          }
        }
        y += rowHeight;
      };
      y += 8;
      if (headers.length > 0) drawRow(headers, true);
      for (const row of rows) drawRow(row, false);
      y += 12;
    } else {
      ctx.font = fonts.body;
      for (const line of wrapCanvasText(ctx, block.text ?? '', contentWidth)) {
        ensureSpace(47);
        ctx.font = fonts.body;
        ctx.fillStyle = EXPORT_COLORS.ink;
        ctx.fillText(line, marginX, y);
        y += 47;
      }
      y += 14;
    }
  }
  finishPage();
  if (pages.length === 0) {
    startPage();
    finishPage();
  }
  return buildPdfFromImages(pages);
}

// ---------- Client-side ZIP writer (store method, UTF-8 names) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBlob(
  entries: readonly { readonly name: string; readonly bytes: Uint8Array }[],
): Blob {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    (Math.floor(now.getSeconds() / 2) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const checksum = crc32(entry.bytes);
    const size = entry.bytes.length;
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, entry.bytes);
    centralParts.push(cdh);
    offset += lfh.length + size;
  }
  const central = concatBytes(centralParts);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, offset, true);
  return new Blob([toBlobPart(concatBytes([concatBytes(localParts), central, eocd]))], {
    type: 'application/zip',
  });
}

async function buildExportFile(
  item: DownloadableItem,
  format: ArtifactExportFormat,
  locale: LocaleCode,
): Promise<ExportFile> {
  const kind = kindOf(item);
  if (format === 'original') {
    const blob = await fetchRawBlob(item);
    return { name: sanitizeFilename(item.title, 'ailora-file'), blob };
  }
  if (format === 'csv') {
    const preview = await getPreviewOrNull(item);
    if (!preview || preview.kind !== 'table' || preview.sheets.length === 0) {
      throw new Error('CSV export is unavailable for this file');
    }
    const sheet = preview.sheets[0]!;
    const csv = tableToCsv(sheet.headers, sheet.rows);
    return {
      name: withExtension(item.title, 'csv'),
      blob: new Blob([csv], { type: 'text/csv;charset=utf-8' }),
    };
  }
  if (format === 'markdown') {
    if (kind === 'markdown' || kind === 'text') {
      const raw = await fetchRawText(item);
      return {
        name: withExtension(item.title, 'md'),
        blob: new Blob([raw], { type: 'text/markdown;charset=utf-8' }),
      };
    }
    const model = await buildDocModel(item);
    return {
      name: withExtension(item.title, 'md'),
      blob: new Blob([renderDocMarkdown(model)], { type: 'text/markdown;charset=utf-8' }),
    };
  }
  if (format === 'html') {
    if (kind === 'html') {
      const raw = await fetchRawText(item);
      return {
        name: withExtension(item.title, 'html'),
        blob: new Blob([raw], { type: 'text/html;charset=utf-8' }),
      };
    }
    const model = await buildDocModel(item);
    return {
      name: withExtension(item.title, 'html'),
      blob: new Blob([renderDocHtml(model, locale)], { type: 'text/html;charset=utf-8' }),
    };
  }
  if (format === 'pdf') {
    const model = await buildDocModel(item);
    const pdf = await renderDocToPdf(model, locale);
    return { name: withExtension(item.title, 'pdf'), blob: pdf };
  }
  throw new Error(`Unsupported export format: ${format}`);
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

function uniqueNames(names: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((name) => {
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    if (count === 0) return name;
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return `${name} (${count + 1})`;
    return `${name.slice(0, dot)} (${count + 1})${name.slice(dot)}`;
  });
}

export async function performDeliveryDownload(
  items: readonly DownloadableItem[],
  format: ArtifactExportFormat,
  locale: LocaleCode,
): Promise<void> {
  if (items.length === 0) return;
  const files: ExportFile[] = [];
  for (const item of items) {
    files.push(await buildExportFile(item, format, locale));
  }
  if (files.length === 1) {
    const file = files[0]!;
    triggerDownload(file.blob, file.name);
    return;
  }
  const names = uniqueNames(files.map((file) => file.name));
  const entries = await Promise.all(
    files.map(async (file, index) => ({
      name: names[index]!,
      bytes: await blobToBytes(file.blob),
    })),
  );
  const zip = createZipBlob(entries);
  triggerDownload(zip, locale === 'en-US' ? 'ailora-deliverables.zip' : 'Ailora 交付成果.zip');
}

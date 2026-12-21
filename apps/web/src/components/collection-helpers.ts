import {
  BookOpen,
  Calculator,
  CalendarBlank as CalendarDays,
  CheckSquare,
  SquaresFour as LayoutGrid,
  PresentationChart as Presentation,
  DeviceMobile as Smartphone,
  Sparkle as Sparkles,
} from '@phosphor-icons/react';
import { AppDeclaredActionsSchema, type AppDeclaredAction } from '@ailora/protocol';
import type { CopyBundle } from '../lib/i18n.js';
import type { BoardConfig, LibraryItemRecord } from '../lib/types.js';

export type CategoryFilter = 'all' | 'apps' | 'docs' | 'images' | 'videos' | 'files';
export type CollectionSourceFilter = 'all' | 'chat' | 'watch' | 'apps';

export function parseDeclaredActions(config: BoardConfig): AppDeclaredAction[] {
  if (!config.actions) return [];
  const parsed = AppDeclaredActionsSchema.safeParse(config.actions);
  return parsed.success ? parsed.data : [];
}

export function classifyLibrarySource(
  item: LibraryItemRecord,
  goalRunIds: ReadonlySet<string>,
): Exclude<CollectionSourceFilter, 'all'> {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(item.tags_json ?? '[]') as unknown;
    if (Array.isArray(parsed)) {
      tags = parsed.filter((tag): tag is string => typeof tag === 'string');
    }
  } catch {
    tags = [];
  }
  if (
    tags.some(
      (tag) =>
        tag === 'goal_workspace' ||
        tag === 'goal' ||
        tag.startsWith('goal:') ||
        tag.startsWith('source:goal:'),
    )
  ) {
    return 'watch';
  }
  if (tags.some((tag) => tag === 'board' || tag === 'app' || tag.startsWith('board:'))) {
    return 'apps';
  }
  if (item.source_run_id && goalRunIds.has(item.source_run_id)) return 'watch';
  return 'chat';
}
export type LibraryItemKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'spreadsheet'
  | 'slides'
  | 'document'
  | 'html'
  | 'code'
  | 'markdown'
  | 'binary';

export function parseBoardConfig(raw: string): BoardConfig {
  try {
    return JSON.parse(raw) as BoardConfig;
  } catch {
    return {};
  }
}

export function formatSeconds(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(safe / 60)).padStart(2, '0');
  const s = String(safe % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function classifyLibraryItem(item: LibraryItemRecord): LibraryItemKind {
  const mime = item.mime_type.toLowerCase();
  const name = item.title.toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    mime.includes('csv') ||
    mime.includes('tab-separated') ||
    /\.(?:xlsx|xls|csv|tsv)$/i.test(name)
  ) {
    return 'spreadsheet';
  }
  if (
    mime.includes('presentation') ||
    mime.includes('powerpoint') ||
    /\.(?:pptx|ppt)$/i.test(name)
  ) {
    return 'slides';
  }
  if (mime.includes('wordprocessing') || mime.includes('msword') || /\.(?:docx|doc)$/i.test(name)) {
    return 'document';
  }
  if (item.artifact_kind === 'html_preview' || mime.includes('html') || /\.html?$/i.test(name)) {
    return 'html';
  }
  if (
    mime.includes('json') ||
    mime.includes('javascript') ||
    mime.includes('typescript') ||
    mime.includes('xml') ||
    mime.includes('yaml') ||
    mime.includes('css') ||
    /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|css|scss|json|yaml|yml|toml|sh|bash|sql|xml)$/i.test(
      name,
    )
  ) {
    return 'code';
  }
  if (
    item.artifact_kind === 'markdown' ||
    mime.includes('markdown') ||
    mime.startsWith('text/') ||
    /\.(?:md|markdown|txt|log)$/i.test(name)
  ) {
    return 'markdown';
  }
  return 'binary';
}

export function resolveCodeBadge(title: string, mimeType: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(title.trim())?.[1]?.toUpperCase();
  if (ext) return ext;
  if (mimeType.includes('json')) return 'JSON';
  if (mimeType.includes('html')) return 'HTML';
  return 'CODE';
}

export function resolveCollectionBoardIcon(title: string) {
  const t = title.toLowerCase();
  if (/计算|math|calc|算/.test(t)) return Calculator;
  if (/清单|待办|打卡|todo|check|任务/.test(t)) return CheckSquare;
  if (/ppt|幻灯片|简报|slide|演示/.test(t)) return Presentation;
  if (/手机|phone|mobile|屏幕|机型/.test(t)) return Smartphone;
  if (/日记|手记|笔记|书|阅读|散文|doc|note/.test(t)) return BookOpen;
  if (/日程|日历|排期|calendar|schedule|计划/.test(t)) return CalendarDays;
  if (/灵感|想法|画板|spark|idea/.test(t)) return Sparkles;
  return LayoutGrid;
}

export function formatDisplayTitle(rawTitle: string, copy: CopyBundle, mimeType?: string): string {
  const clean = rawTitle.trim();
  if (/^(?:media-generation|generated|upload|tmp)[-_]/i.test(clean) || clean.length > 42) {
    if (mimeType?.startsWith('video/')) {
      return copy.collection.generatedVideoClipTitle;
    }
    if (mimeType?.startsWith('image/')) {
      return copy.collection.savedArtworkTitle;
    }
  }
  return clean;
}

export type BoardAccentTone = 'seal' | 'indigo' | 'sage' | 'amber';

export interface BoardCardPreview {
  readonly heading: string;
  readonly body: string;
}

function decodePreviewEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

/** Extracts a compact, plain-text cover preview from an existing board config (no fetch). */
export function extractBoardCardPreview(config: BoardConfig): BoardCardPreview {
  const summary = typeof config.summary === 'string' ? config.summary.trim() : '';
  const html = typeof config.html === 'string' ? config.html : '';
  const cleanedHtml = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ');
  const headingMatch =
    /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(cleanedHtml) ??
    /<h[2-3][^>]*>([\s\S]*?)<\/h[2-3]>/i.exec(cleanedHtml);
  const headingRaw = headingMatch?.[1]
    ? decodePreviewEntities(headingMatch[1].replace(/<[^>]+>/g, ' '))
    : '';
  const paragraphMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(cleanedHtml);
  const bodyRaw = decodePreviewEntities(
    (paragraphMatch?.[1] ?? cleanedHtml).replace(/<[^>]+>/g, ' '),
  );
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const heading = normalize(headingRaw).slice(0, 32);
  let bodySource = summary || normalize(bodyRaw);
  if (heading && bodySource.startsWith(heading)) {
    bodySource = bodySource.slice(heading.length).trim();
  }
  const body = bodySource.length > 92 ? `${bodySource.slice(0, 92).trimEnd()}…` : bodySource;
  return { heading, body };
}

export function resolveBoardAccentTone(title: string): BoardAccentTone {
  const t = title.toLowerCase();
  if (/计算|math|calc|算|代码|数据|表|chart|统计/.test(t)) return 'indigo';
  if (/清单|待办|打卡|todo|check|任务|计划|日程|schedule/.test(t)) return 'sage';
  if (/灵感|想法|画|设计|ppt|演示|幻灯|slide|spark/.test(t)) return 'amber';
  if (/书|篇|阅读|笔记|手记|日记|诗|文|doc|note|book/.test(t)) return 'seal';
  let hash = 0;
  for (const ch of title) hash = (hash + (ch.codePointAt(0) ?? 0)) % 4;
  return (['seal', 'indigo', 'sage', 'amber'] as const)[hash] ?? 'seal';
}

const KNOWN_EXTENSION_BADGES: Readonly<Record<string, string>> = {
  md: 'MD',
  markdown: 'MD',
  txt: 'TXT',
  text: 'TXT',
  json: 'JSON',
  csv: 'CSV',
  tsv: 'TSV',
  html: 'HTML',
  htm: 'HTML',
  pdf: 'PDF',
  doc: 'DOC',
  docx: 'DOC',
  xls: 'SHEET',
  xlsx: 'SHEET',
  ppt: 'SLIDES',
  pptx: 'SLIDES',
  ts: 'TS',
  tsx: 'TSX',
  js: 'JS',
  jsx: 'JSX',
  mjs: 'JS',
  cjs: 'JS',
  py: 'PY',
  rs: 'RS',
  go: 'GO',
  sql: 'SQL',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  xml: 'XML',
  css: 'CSS',
  scss: 'SCSS',
  sh: 'SH',
  zip: 'ZIP',
  png: 'PNG',
  jpg: 'JPG',
  jpeg: 'JPG',
  webp: 'WEBP',
  gif: 'GIF',
  svg: 'SVG',
  mp4: 'MP4',
  webm: 'WEBM',
  mov: 'MOV',
  mp3: 'MP3',
  wav: 'WAV',
  m4a: 'M4A',
};

export function resolveItemFormatBadge(item: LibraryItemRecord): string {
  const ext = /\.([a-z0-9]{1,6})$/i.exec(item.title.trim())?.[1]?.toLowerCase();
  const knownExt = ext ? KNOWN_EXTENSION_BADGES[ext] : undefined;
  if (knownExt) return knownExt;
  const mime = item.mime_type.toLowerCase();
  if (mime.includes('markdown')) return 'MD';
  if (mime.includes('json')) return 'JSON';
  if (mime.includes('html')) return 'HTML';
  if (mime.includes('spreadsheet') || mime.includes('csv')) return 'SHEET';
  if (mime.includes('presentation') || mime.includes('powerpoint')) return 'SLIDES';
  if (mime.includes('word') || mime.includes('document')) return 'DOC';
  if (mime.includes('pdf')) return 'PDF';
  if (mime.startsWith('image/')) return 'IMG';
  if (mime.startsWith('video/')) return 'VIDEO';
  if (mime.startsWith('audio/')) return 'AUDIO';
  if (mime.startsWith('text/')) return 'TXT';
  return 'FILE';
}

export function formatLibraryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatCollectionDate(iso: string, locale: string, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'numeric',
      day: 'numeric',
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    try {
      return new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric' }).format(date);
    } catch {
      return '';
    }
  }
}

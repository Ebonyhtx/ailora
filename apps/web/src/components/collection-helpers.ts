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

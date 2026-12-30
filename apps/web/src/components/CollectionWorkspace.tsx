import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from './ui/ConfirmDialog.js';
import { CollectionHistoryDialog } from './CollectionHistoryDialog.js';
import {
  Bold,
  Code as Code2,
  Columns2,
  CornerUpRight,
  Ellipsis,
  FileSpreadsheet,
  Film,
  Filter as FunnelSimple,
  Heading1,
  Heading2,
  History,
  Image as ImageIcon,
  Italic,
  Music,
  PanelRight,
  Pin,
  PinOff,
  Presentation,
  Quote,
  RotateCw,
  Square,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Button } from './ui/button.js';
import { StatefulButton } from './aceternity/stateful-button.js';
import { CodeBlock } from './ui/code-block.js';
import { BentoGrid } from './aceternity/bento-grid.js';
import { BlurFade } from './magicui/blur-fade.js';
import { FlipCard } from './reactbits/FlipCard.js';
import { RefineFrame, type RefineFrameStatus } from './reactbits/RefineFrame.js';
import { SwipeToast } from './reactbits/SwipeToast.js';
import { useViewportPreviewGate } from '../lib/viewport-preview-queue.js';
import { useAiloraMotion } from '../lib/motion-runtime.js';
import { InteractiveHoverButton } from './magicui/interactive-hover-button.js';
import { Tooltip } from './ui/Tooltip.js';
import { DeskSkeleton } from './ui/DeskSkeleton.js';
import {
  AnimatedAlignLeft,
  AnimatedCheck,
  AnimatedEye,
  AnimatedFileCog,
  AnimatedFileText,
  AnimatedFolderOpen,
  AnimatedLayoutGrid,
  AnimatedSparkle,
  AnimatedTrash,
  AnimatedUpload,
  AnimatedArrowDown as ArrowDown,
  AnimatedArrowLeft as ArrowLeft,
  AnimatedArrowUp as ArrowUp,
  AnimatedChevronDown as CaretDown,
  AnimatedCheck as Check,
  AnimatedDownload as Download,
  AnimatedFileCog as FileCode2,
  AnimatedFileText as FileText,
  AnimatedLayoutGrid as LayoutGrid,
  AnimatedAlignLeft as List,
  AnimatedMaximize2 as Maximize2,
  AnimatedPause as Pause,
  AnimatedPencil as Pencil,
  AnimatedPlay as Play,
  AnimatedRotateCcw as RotateCcw,
} from './motion/icons/index.js';
import type { ThemeId } from '@ailora/design-tokens';
import {
  MICRO_CARD_SANDBOX,
  type AppDeclaredAction,
  type BoardBridgeEnvelope,
} from '@ailora/protocol';
import { ailoraApi } from '../lib/api.js';
import { buildSandboxedBoardDocument, verifyBoardBridgeMessage } from '../lib/board-bridge.js';
import { type CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { runCalmViewTransition } from '../lib/motion.js';
import { useScrollProgress } from '../lib/use-scroll-progress.js';
import type {
  AppIconSpec,
  BoardRecord,
  ComposerContextRef,
  LibraryItemRecord,
  LocaleCode,
  OfficePreviewPayload,
  TrashListPayload,
} from '../lib/types.js';
import { DeviceFileTree } from './DeviceFileTree.js';
import { CollectionTrashGrid } from './CollectionTrashGrid.js';
import { CollectionOfficePreview } from './CollectionOfficePreview.js';
import { BundlePreviewFrame } from './BundlePreviewFrame.js';
import { SandboxedHtmlFrame } from './SandboxedHtmlFrame.js';
import {
  classifyLibraryItem,
  classifyLibrarySource,
  extractBoardCardPreview,
  formatCollectionDate,
  formatDisplayTitle,
  formatLibraryBytes,
  formatSeconds,
  parseBoardConfig,
  parseDeclaredActions,
  resolveBoardAccentTone,
  resolveCodeBadge,
  resolveItemFormatBadge,
  type CategoryFilter,
  type CollectionSourceFilter,
  type LibraryItemKind,
} from './collection-helpers.js';

const REVISION_HISTORY_MAX_BYTES = 16 * 1024 * 1024;

export function isRevisionHistoryEligibleItem(item: LibraryItemRecord): boolean {
  if (item.presentation_surface === 'app_bundle') return false;
  if (item.bytes > REVISION_HISTORY_MAX_BYTES) return false;
  const kind = classifyLibraryItem(item);
  if (
    kind === 'image' ||
    kind === 'video' ||
    kind === 'audio' ||
    kind === 'pdf' ||
    kind === 'slides' ||
    kind === 'document' ||
    kind === 'binary'
  ) {
    return false;
  }
  if (kind === 'spreadsheet') {
    const mime = item.mime_type.toLowerCase();
    return mime.includes('csv') || mime.includes('tab-separated');
  }
  return true;
}

export interface CollectionWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly resolvedTheme: ThemeId;
  readonly docked: boolean;
  readonly allowDockSplit?: boolean | undefined;
  readonly boards: readonly BoardRecord[];
  readonly libraryItems: readonly LibraryItemRecord[];
  readonly loading?: boolean | undefined;
  readonly selectedBoardId: string | null;
  readonly selectedItemId?: string | null | undefined;
  readonly onSelectBoard: (boardId: string | null) => void;
  readonly onSelectItem?: ((itemId: string | null) => void) | undefined;
  readonly onImmersiveStageChange?: ((immersive: boolean) => void) | undefined;
  readonly onToggleDock: () => void;
  readonly onCiteToChat: (seed: string | ComposerContextRef) => void;
  readonly onEditAppInChat?: ((boardTitle: string) => void) | undefined;
  readonly onUploadFile: (file: File) => Promise<void>;
  readonly onUpdateLibraryItem: (
    id: string,
    input: { title?: string | undefined; content_text?: string | undefined },
  ) => Promise<void>;
  readonly onLibraryItemSynced?: ((item: LibraryItemRecord) => void) | undefined;
  readonly onDeleteLibraryItem: (id: string) => Promise<void>;
  readonly onPatchBoard: (
    id: string,
    input: {
      title?: string | undefined;
      icon?: string | undefined;
      app_icon?: AppIconSpec | null | undefined;
      pinned_to_rail?: boolean | undefined;
      archived_to_home_at?: string | null | undefined;
      state?: Record<string, unknown> | undefined;
      state_replace?: boolean | undefined;
      delete_keys?: readonly string[] | undefined;
    },
  ) => Promise<void>;
  readonly onReorderBoards: (orderedIds: readonly string[]) => Promise<void>;
  readonly onDeleteBoard: (id: string) => Promise<void>;
  readonly onPromoteLibraryToBoard?: ((itemId: string) => Promise<void>) | undefined;
  readonly trash?: TrashListPayload | null | undefined;
  readonly onLoadTrash?: (() => Promise<void>) | undefined;
  readonly onRestoreLibraryItem?: ((id: string) => Promise<void>) | undefined;
  readonly onRestoreBoard?: ((id: string) => Promise<void>) | undefined;
  readonly onPermanentDeleteLibraryItem?: ((id: string) => Promise<void>) | undefined;
  readonly onPermanentDeleteBoard?: ((id: string) => Promise<void>) | undefined;
  readonly onEmptyTrash?: (() => Promise<void>) | undefined;
  readonly filesTreeRequest?:
    | {
        readonly path?: string | undefined;
        readonly nonce: number;
      }
    | null
    | undefined;
  readonly onBulkTrash?:
    | ((input: {
        readonly boardIds: readonly string[];
        readonly libraryItemIds: readonly string[];
      }) => Promise<void>)
    | undefined;
  readonly onBulkRestore?:
    | ((input: {
        readonly boardIds: readonly string[];
        readonly libraryItemIds: readonly string[];
      }) => Promise<void>)
    | undefined;
  readonly onBulkPermanentDelete?:
    | ((input: {
        readonly boardIds: readonly string[];
        readonly libraryItemIds: readonly string[];
      }) => Promise<void>)
    | undefined;
  readonly goalRunIds?: readonly string[] | undefined;
}

interface VersionedPreviewEntry {
  readonly version: string;
  readonly promise: Promise<string>;
}

const MAX_PREVIEW_CACHE_ENTRIES = 64;
const collectionHtmlPreviewCache = new Map<string, VersionedPreviewEntry>();
const collectionOfficePreviewCache = new Map<string, VersionedPreviewEntry>();

export function resetCollectionPreviewCaches(): void {
  collectionHtmlPreviewCache.clear();
  collectionOfficePreviewCache.clear();
}

const EDITORIAL_COVERS = [
  '/assets/editorial/cover-ink-mountain.webp',
  '/assets/editorial/cover-moon-branch.webp',
  '/assets/editorial/cover-tea-book.webp',
  '/assets/editorial/cover-window.webp',
] as const;

function pickEditorialCover(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return EDITORIAL_COVERS[hash % EDITORIAL_COVERS.length]!;
}

function invalidateCollectionPreviewCache(libraryItemId: string): void {
  collectionHtmlPreviewCache.delete(libraryItemId);
  collectionOfficePreviewCache.delete(libraryItemId);
}

function extractOfficePreviewCardText(payload: OfficePreviewPayload): string {
  if (payload.kind === 'document') {
    return payload.paragraphs.slice(0, 12).join('\n');
  }
  if (payload.kind === 'text') {
    return payload.text.includes('\u0000') ? '' : payload.text;
  }
  if (payload.kind === 'slides') {
    return payload.slides
      .slice(0, 3)
      .map((slide) => [slide.title, ...slide.bullets.slice(0, 3)].filter(Boolean).join(' · '))
      .filter(Boolean)
      .join('\n');
  }
  if (payload.kind === 'table') {
    const sheet = payload.sheets[0];
    if (!sheet) return '';
    const headerLine = sheet.headers.filter(Boolean).join(' · ');
    const rowLines = sheet.rows
      .slice(0, 4)
      .map((row) => row.filter(Boolean).join(' · '))
      .filter(Boolean);
    return [headerLine, ...rowLines].filter(Boolean).join('\n');
  }
  return '';
}

function loadCollectionOfficePreviewText(libraryItemId: string, version: string): Promise<string> {
  const existing = collectionOfficePreviewCache.get(libraryItemId);
  if (existing && existing.version === version) {
    collectionOfficePreviewCache.delete(libraryItemId);
    collectionOfficePreviewCache.set(libraryItemId, existing);
    return existing.promise;
  }
  const entry: VersionedPreviewEntry = {
    version,
    promise: ailoraApi
      .getLibraryPreview(libraryItemId)
      .then((payload) => extractOfficePreviewCardText(payload))
      .catch(() => {
        if (collectionOfficePreviewCache.get(libraryItemId) === entry) {
          collectionOfficePreviewCache.delete(libraryItemId);
        }
        return '';
      }),
  };
  collectionOfficePreviewCache.delete(libraryItemId);
  if (collectionOfficePreviewCache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
    const oldestKey = collectionOfficePreviewCache.keys().next().value;
    if (oldestKey !== undefined) collectionOfficePreviewCache.delete(oldestKey);
  }
  collectionOfficePreviewCache.set(libraryItemId, entry);
  return entry.promise;
}

function loadCollectionPreviewHtml(libraryItemId: string, version = ''): Promise<string> {
  const existing = collectionHtmlPreviewCache.get(libraryItemId);
  if (existing && existing.version === version) {
    collectionHtmlPreviewCache.delete(libraryItemId);
    collectionHtmlPreviewCache.set(libraryItemId, existing);
    return existing.promise;
  }
  const entry: VersionedPreviewEntry = {
    version,
    promise: ailoraApi
      .getLibraryRawText(libraryItemId)
      .then((raw) => (!raw || raw.includes('\u0000') ? '' : raw))
      .catch(() => {
        if (collectionHtmlPreviewCache.get(libraryItemId) === entry) {
          collectionHtmlPreviewCache.delete(libraryItemId);
        }
        return '';
      }),
  };
  collectionHtmlPreviewCache.delete(libraryItemId);
  if (collectionHtmlPreviewCache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
    const oldestKey = collectionHtmlPreviewCache.keys().next().value;
    if (oldestKey !== undefined) collectionHtmlPreviewCache.delete(oldestKey);
  }
  collectionHtmlPreviewCache.set(libraryItemId, entry);
  return entry.promise;
}

function CollectionBoardLiveCover({
  board,
  isBundle,
  initialHtml,
  boardAccentTone,
  boardPreview,
  resolvedTheme,
  copy,
  priorityIndex,
}: {
  readonly board: BoardRecord;
  readonly isBundle: boolean;
  readonly initialHtml: string;
  readonly boardAccentTone: string;
  readonly boardPreview: { readonly heading?: string | null; readonly body?: string | null };
  readonly resolvedTheme: ThemeId;
  readonly copy: CopyBundle;
  readonly priorityIndex: number;
  readonly locale?: LocaleCode;
}) {
  const { ref, allowed } = useViewportPreviewGate(priorityIndex);
  const [fetchedHtml, setFetchedHtml] = useState<string>('');
  const [fetchDone, setFetchDone] = useState(false);
  const entryId = board.entry_library_item_id ?? null;

  useEffect(() => {
    if (!allowed || isBundle || initialHtml.trim() || !entryId) return;
    let active = true;
    void loadCollectionPreviewHtml(entryId, board.updated_at).then((raw) => {
      if (!active) return;
      setFetchedHtml(raw.trim() ? raw : '');
      setFetchDone(true);
    });
    return () => {
      active = false;
    };
  }, [allowed, board.updated_at, entryId, initialHtml, isBundle]);

  const html = initialHtml.trim() ? initialHtml : fetchedHtml;
  const srcDoc = useMemo(() => {
    if (!allowed || !html.trim()) return '';
    return buildSandboxedBoardDocument(board.id, board.title, html, resolvedTheme, {}, [], {
      preview: true,
    });
  }, [allowed, board.id, board.title, html, resolvedTheme]);

  const needsFetch = !isBundle && !initialHtml.trim() && Boolean(entryId) && !fetchDone;
  const status: RefineFrameStatus = !allowed ? 'queued' : needsFetch ? 'loading' : 'ready';

  return (
    <div ref={ref} className="collection-app-cover-live" aria-hidden="true">
      <RefineFrame status={status} label={copy.collection.loadingPreview}>
        {allowed && isBundle && entryId ? (
          <BundlePreviewFrame
            libraryItemId={entryId}
            title={board.title}
            copy={copy}
            frameClassName="collection-app-cover-live-frame"
            tabIndex={-1}
            showNotice={false}
          />
        ) : allowed && srcDoc ? (
          <SandboxedHtmlFrame
            title=""
            html={srcDoc}
            sandbox={MICRO_CARD_SANDBOX}
            tabIndex={-1}
            loading="lazy"
            scrolling="no"
            className="collection-app-cover-live-frame"
          />
        ) : allowed ? (
          <span
            className="collection-app-cover relative overflow-hidden"
            data-tone={boardAccentTone}
          >
            <img
              src={pickEditorialCover(board.id)}
              alt=""
              loading="lazy"
              decoding="async"
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-0 h-full w-full ailora-ink-art ailora-cover-bleed"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-[1]"
              style={{
                background:
                  'linear-gradient(to top, color-mix(in srgb, var(--ailora-surface-paper) 88%, transparent) 0%, color-mix(in srgb, var(--ailora-surface-paper) 22%, transparent) 44%, transparent 100%)',
              }}
            />
            <span
              className="collection-app-cover-sheet relative z-[2]"
              style={{ background: 'transparent' }}
            >
              <span className="collection-app-cover-rule" />
              {boardPreview.heading && boardPreview.heading !== board.title ? (
                <span className="collection-app-cover-heading">{boardPreview.heading}</span>
              ) : null}
              {boardPreview.body ? (
                <span className="collection-app-cover-excerpt">{boardPreview.body}</span>
              ) : null}
            </span>
            {!boardPreview.heading || boardPreview.heading === board.title ? (
              <span
                className="collection-app-cover-fallback"
                data-has-excerpt={boardPreview.body ? 'true' : 'false'}
                style={{ background: 'transparent', zIndex: 2 }}
              >
                <span className="collection-app-cover-wordmark" data-wordmark={board.title} />
              </span>
            ) : null}
          </span>
        ) : null}
      </RefineFrame>
    </div>
  );
}

function CollectionItemLiveCover({
  item,
  kind,
  cardDisplayTitle,
  formatBadge,
  bytesLabel,
  dateLabel,
  resolvedTheme,
  loadingLabel,
  priorityIndex,
  onSnippetLoaded,
}: {
  readonly item: LibraryItemRecord;
  readonly kind: ReturnType<typeof classifyLibraryItem>;
  readonly cardDisplayTitle: string;
  readonly formatBadge: string;
  readonly bytesLabel: string;
  readonly dateLabel: string;
  readonly resolvedTheme: ThemeId;
  readonly locale?: LocaleCode;
  readonly loadingLabel: string;
  readonly priorityIndex: number;
  readonly onSnippetLoaded?: (snippet: string) => void;
}) {
  const { ref, allowed } = useViewportPreviewGate(priorityIndex);
  const [textContent, setTextContent] = useState<string>('');
  const [mediaReady, setMediaReady] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const [textDone, setTextDone] = useState(false);
  const onSnippetLoadedRef = useRef(onSnippetLoaded);
  onSnippetLoadedRef.current = onSnippetLoaded;
  const isTextLike =
    kind === 'markdown' || kind === 'document' || kind === 'code' || kind === 'html';
  const usesOfficePreview = kind === 'document';
  const previewVersion = `${item.content_hash ?? ''}:${item.bytes}:${item.title}`;
  const rawUrl = `/api/library/${encodeURIComponent(item.id)}/raw`;

  useEffect(() => {
    if (!allowed || !isTextLike) return;
    let active = true;
    const loader = usesOfficePreview
      ? loadCollectionOfficePreviewText(item.id, previewVersion)
      : loadCollectionPreviewHtml(item.id, previewVersion);
    void loader.then((raw) => {
      if (!active) return;
      const trimmed = raw.trim();
      if (trimmed) {
        const lines = trimmed.split(/\r?\n/);
        const firstHeading = (lines[0] ?? '').replace(/^#+\s*/, '').trim();
        const titleNorm = cardDisplayTitle.replace(/\.(?:md|markdown|txt|docx|doc)$/i, '').trim();
        const strippedBody =
          (kind === 'markdown' || kind === 'document') &&
          (lines[0]?.trim().startsWith('#') || kind === 'document') &&
          firstHeading &&
          (firstHeading === cardDisplayTitle.trim() || firstHeading === titleNorm)
            ? lines.slice(1).join('\n').trim()
            : trimmed;
        setTextContent((strippedBody || trimmed).slice(0, 1200));
        const cb = onSnippetLoadedRef.current;
        if (cb) {
          const clean = (strippedBody || trimmed)
            .replace(/<[^>]+>/g, ' ')
            .replace(/^#+\s*/gm, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 140);
          cb(clean);
        }
      } else {
        setTextContent('');
        onSnippetLoadedRef.current?.('');
      }
      setTextDone(true);
    });
    return () => {
      active = false;
    };
  }, [
    allowed,
    cardDisplayTitle,
    isTextLike,
    item.bytes,
    item.content_hash,
    item.created_at,
    item.id,
    item.title,
    kind,
    previewVersion,
    usesOfficePreview,
  ]);

  const htmlSrcDoc = useMemo(() => {
    if (!allowed || kind !== 'html' || !textContent.trim()) return '';
    return buildSandboxedBoardDocument(item.id, item.title, textContent, resolvedTheme, {}, [], {
      preview: true,
    });
  }, [allowed, item.id, item.title, kind, resolvedTheme, textContent]);

  const isLoading =
    allowed &&
    ((isTextLike && !textDone) ||
      ((kind === 'image' || kind === 'video') && !mediaReady && !mediaError));
  const status: RefineFrameStatus = !allowed ? 'queued' : isLoading ? 'loading' : 'ready';

  return (
    <div ref={ref} className="collection-app-cover-live" aria-hidden="true">
      <RefineFrame status={status} label={loadingLabel}>
        {allowed && kind === 'image' && !mediaError ? (
          <img
            src={rawUrl}
            alt={item.title}
            loading="lazy"
            decoding="async"
            onLoad={() => setMediaReady(true)}
            onError={() => setMediaError(true)}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        ) : allowed && kind === 'video' && !mediaError ? (
          <div className="relative h-full w-full bg-[var(--ailora-surface-subtle)] flex items-center justify-center">
            <video
              src={rawUrl}
              preload="metadata"
              muted
              playsInline
              onLoadedData={() => setMediaReady(true)}
              onError={() => setMediaError(true)}
              className="h-full w-full object-cover"
            />
            <span
              className="absolute inline-flex h-10 w-10 items-center justify-center rounded-full backdrop-blur-md shadow-lifted"
              style={{ background: 'rgba(38, 34, 29, 0.56)', color: '#faf7f0' }}
            >
              <Play size={16} aria-hidden="true" />
            </span>
          </div>
        ) : allowed && kind === 'html' && htmlSrcDoc ? (
          <SandboxedHtmlFrame
            title=""
            html={htmlSrcDoc}
            sandbox={MICRO_CARD_SANDBOX}
            tabIndex={-1}
            loading="lazy"
            scrolling="no"
            className="collection-app-cover-live-frame"
          />
        ) : allowed && kind === 'code' && textContent ? (
          <div className="collection-doc-preview-sheet collection-code-preview-sheet">
            <div className="shrink-0 flex items-center gap-2 pr-10 text-xs font-medium text-[color:var(--ailora-text-muted)]">
              <span className="shrink-0 rounded-md px-1.5 py-0.5 bg-[var(--ailora-surface-paper)] text-xs">
                {formatBadge}
              </span>
              <span className="truncate ailora-mono">{cardDisplayTitle}</span>
            </div>
            <pre className="m-0 min-h-0 flex-1 overflow-hidden whitespace-pre-wrap break-words ailora-mono text-xs leading-[1.55] text-[color:var(--ailora-text-secondary)] [mask-image:linear-gradient(to_bottom,var(--ailora-mask-ink)_76%,transparent_100%)]">
              {textContent.split(/\r?\n/).slice(0, 14).join('\n')}
            </pre>
          </div>
        ) : allowed && (kind === 'markdown' || kind === 'document') && textContent ? (
          <div className="collection-doc-preview-sheet">
            <div className="shrink-0 flex items-center gap-2 pr-10">
              <span className="text-xs font-medium tracking-wider uppercase text-[color:var(--ailora-text-muted)]">
                {formatBadge}
              </span>
              {bytesLabel ? (
                <span className="text-xs tabular-nums text-[color:var(--ailora-text-muted)]">
                  · {bytesLabel}
                </span>
              ) : null}
            </div>
            <div className="shrink-0 ailora-serif text-base font-semibold leading-snug text-[color:var(--ailora-text-primary)] line-clamp-2">
              {cardDisplayTitle}
            </div>
            <p className="m-0 min-h-0 flex-1 overflow-hidden ailora-serif text-xs leading-[1.7] text-[color:var(--ailora-text-secondary)] whitespace-pre-line [mask-image:linear-gradient(to_bottom,var(--ailora-mask-ink)_76%,transparent_100%)]">
              {textContent.replace(/^#+\s*/gm, '').slice(0, 320)}
            </p>
          </div>
        ) : allowed ? (
          <div className="collection-doc-preview-sheet relative overflow-hidden justify-between">
            <img
              src={pickEditorialCover(item.id)}
              alt=""
              loading="lazy"
              decoding="async"
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-0 h-full w-full ailora-ink-art ailora-cover-bleed"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-[1]"
              style={{
                background:
                  'linear-gradient(to top, var(--ailora-surface-paper) 0%, var(--ailora-surface-paper) 48%, color-mix(in srgb, var(--ailora-surface-paper) 82%, transparent) 66%, transparent 94%)',
              }}
            />
            <div className="relative z-[2] flex items-center gap-2 pr-10">
              <span className="rounded-md px-2 py-0.5 text-xs font-medium bg-[var(--ailora-surface-subtle)] text-[color:var(--ailora-text-secondary)]">
                {formatBadge}
              </span>
              {bytesLabel ? (
                <span className="text-xs tabular-nums text-[color:var(--ailora-text-muted)]">
                  · {bytesLabel}
                </span>
              ) : null}
            </div>
            <div className="relative z-[2] space-y-1.5 mt-auto pt-3">
              <div className="h-0.5 w-7 rounded-full bg-[color:var(--ailora-border-strong)]" />
              <div className="ailora-serif text-md font-semibold leading-snug text-[color:var(--ailora-text-primary)] line-clamp-3">
                {cardDisplayTitle}
              </div>
            </div>
            <div className="relative z-[2] text-xs tabular-nums text-[color:var(--ailora-text-muted)]">
              {dateLabel || formatBadge}
            </div>
          </div>
        ) : null}
      </RefineFrame>
    </div>
  );
}

export function CollectionWorkspace({
  copy,
  locale,
  timezone,
  resolvedTheme,
  docked,
  allowDockSplit = true,
  boards,
  libraryItems,
  loading = false,
  selectedBoardId,
  selectedItemId: externalSelectedItemId,
  onSelectBoard,
  onSelectItem,
  onImmersiveStageChange,
  onToggleDock,
  onCiteToChat,
  onEditAppInChat,
  onUploadFile,
  onUpdateLibraryItem,
  onLibraryItemSynced,
  onDeleteLibraryItem,
  onPatchBoard,
  onReorderBoards,
  onDeleteBoard,
  onPromoteLibraryToBoard,
  trash = null,
  onLoadTrash,
  onRestoreLibraryItem,
  onRestoreBoard,
  onPermanentDeleteLibraryItem,
  onPermanentDeleteBoard,
  onEmptyTrash,
  filesTreeRequest,
  onBulkTrash,
  onBulkRestore,
  onBulkPermanentDelete,
  goalRunIds,
}: CollectionWorkspaceProps) {
  const [filter, setFilter] = useState<CategoryFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<CollectionSourceFilter>('all');
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false);
  const [ambientVideoError, setAmbientVideoError] = useState(false);
  const [manageMenuOpen, setManageMenuOpen] = useState(false);
  const [immersiveMenuOpen, setImmersiveMenuOpen] = useState(false);
  const [flippedBoardIds, setFlippedBoardIds] = useState<Record<string, boolean>>({});
  const [flippedItemIds, setFlippedItemIds] = useState<Record<string, boolean>>({});
  const [itemSnippets, setItemSnippets] = useState<Record<string, string>>({});
  const sourceMenuRef = useRef<HTMLDivElement | null>(null);
  const manageMenuRef = useRef<HTMLDivElement | null>(null);
  const immersiveMenuRef = useRef<HTMLDivElement | null>(null);
  const immersiveOverflowBtnRef = useRef<HTMLButtonElement | null>(null);
  const immersiveRenameRef = useRef<HTMLDivElement | null>(null);
  const [pendingBoardActionId, setPendingBoardActionId] = useState<string | null>(null);
  const [busyBoardActionId, setBusyBoardActionId] = useState<string | null>(null);
  const pendingActionAckRef = useRef<((ok: boolean) => void) | null>(null);
  const [boardActionNotice, setBoardActionNotice] = useState<string | null>(null);
  const { reduced } = useAiloraMotion();
  const isDarkTheme = resolvedTheme === 'midnight-study' || resolvedTheme === 'ink-slate';
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [viewingFilesTree, setViewingFilesTree] = useState(false);
  const [viewingTrash, setViewingTrash] = useState(false);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedBoardIds, setSelectedBoardIds] = useState<string[]>([]);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{
    readonly kind: 'board' | 'item';
    readonly id: string;
    readonly mode: 'trash' | 'permanent';
  } | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingPermanentDelete, setPendingPermanentDelete] = useState<{
    readonly kind: 'board' | 'item';
    readonly id: string;
    readonly title: string;
    readonly nonce: number;
  } | null>(null);
  const pendingPermanentRef = useRef<{
    readonly kind: 'board' | 'item';
    readonly id: string;
    readonly nonce: number;
    readonly execute: () => Promise<void>;
  } | null>(null);
  const permanentDeleteNonceRef = useRef(0);
  const [filesFocusTarget, setFilesFocusTarget] = useState<{
    readonly path?: string | undefined;
    readonly nonce: number;
  } | null>(null);
  const [internalSelectedItemId, setInternalSelectedItemId] = useState<string | null>(null);
  const selectedItemId =
    externalSelectedItemId !== undefined ? externalSelectedItemId : internalSelectedItemId;
  const setSelectedItemId = (nextId: string | null) => {
    setInternalSelectedItemId(nextId);
    onSelectItem?.(nextId);
  };

  // Document & Code editor state
  const [rawText, setRawText] = useState('');
  const [savedRawText, setSavedRawText] = useState('');
  const [rawTextLoadedItemId, setRawTextLoadedItemId] = useState<string | null>(null);
  const [htmlFrameVersion, setHtmlFrameVersion] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [editingDoc, setEditingDoc] = useState(false);
  const [splitPreview, setSplitPreview] = useState(false);
  const [htmlViewMode, setHtmlViewMode] = useState<'preview' | 'source'>('preview');
  const [savingDoc, setSavingDoc] = useState(false);
  const [savedDocNotice, setSavedDocNotice] = useState(false);
  const [copiedDoc, setCopiedDoc] = useState(false);
  const [promotingBoard, setPromotingBoard] = useState(false);
  const [officePreview, setOfficePreview] = useState<OfficePreviewPayload | null>(null);
  const [officePreviewLoading, setOfficePreviewLoading] = useState(false);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const docTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const splitPreviewRef = useRef<HTMLDivElement | null>(null);
  const codeReaderRef = useRef<HTMLDivElement | null>(null);

  // Inline renaming state (cards + detail header)
  const [renamingBoardId, setRenamingBoardId] = useState<string | null>(null);
  const [renameBoardTitle, setRenameBoardTitle] = useState('');
  const [renamingDetail, setRenamingDetail] = useState(false);
  const [detailTitleDraft, setDetailTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const savingTitleRef = useRef(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  // Image annotation & zoom state
  const imgContainerRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const [imageZoom, setImageZoom] = useState<number>(1);
  const [regionBox, setRegionBox] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  // Video segment mark & playback loop state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoStartSec, setVideoStartSec] = useState<number>(0);
  const [videoEndSec, setVideoEndSec] = useState<number>(15);
  const [playingClipRange, setPlayingClipRange] = useState(false);

  // Drag & drop upload veil state
  const [dragOverUpload, setDragOverUpload] = useState(false);
  const dragDepthRef = useRef(0);

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const surfaceRef = useRef<HTMLElement | null>(null);
  const { trackRef, barRef } = useScrollProgress(surfaceRef);

  const activeBoard =
    (selectedBoardId ? boards.find((b) => b.id === selectedBoardId) : null) ??
    (selectedItemId ? boards.find((b) => b.entry_library_item_id === selectedItemId) : null) ??
    null;
  const activeBoardCfg = useMemo(
    () => (activeBoard ? parseBoardConfig(activeBoard.config_json) : null),
    [activeBoard],
  );
  const activeBoardIsBundle = activeBoardCfg?.presentation_surface === 'app_bundle';
  const activeBoardHtml =
    activeBoardCfg?.html ?? (activeBoard ? `<p>${activeBoard.title}</p>` : '');
  const activeBoardActions = useMemo(
    () => (activeBoardCfg ? parseDeclaredActions(activeBoardCfg) : []),
    [activeBoardCfg],
  );
  const boardActionsKey = useMemo(() => JSON.stringify(activeBoardActions), [activeBoardActions]);
  const initialBoardStateRef = useRef<{
    readonly key: string;
    readonly state: Record<string, unknown>;
  }>({ key: '', state: {} });
  const boardRenderKey = activeBoard
    ? `${activeBoard.id}:${activeBoard.title}:${resolvedTheme}:${activeBoardHtml}:${boardActionsKey}`
    : '';
  if (!activeBoard) {
    if (initialBoardStateRef.current.key !== '') {
      initialBoardStateRef.current = { key: '', state: {} };
    }
  } else if (initialBoardStateRef.current.key !== boardRenderKey) {
    initialBoardStateRef.current = {
      key: boardRenderKey,
      state: activeBoardCfg?.state ?? {},
    };
  }
  const stableBoardSrcDoc = useMemo(() => {
    if (!activeBoard) return '';
    return buildSandboxedBoardDocument(
      activeBoard.id,
      activeBoard.title,
      activeBoardHtml,
      resolvedTheme,
      initialBoardStateRef.current.state,
      activeBoardActions,
    );
  }, [activeBoard?.id, activeBoard?.title, activeBoardHtml, resolvedTheme, activeBoardActions]);

  const activeItem =
    selectedItemId && !activeBoard
      ? (libraryItems.find((i) => i.id === selectedItemId) ?? null)
      : null;
  const activeItemKind: LibraryItemKind | null = activeItem
    ? classifyLibraryItem(activeItem)
    : null;

  const htmlItemReady = Boolean(
    activeItem && activeItemKind === 'html' && rawTextLoadedItemId === activeItem.id,
  );

  const htmlItemSrcDoc = useMemo(() => {
    if (!activeItem || activeItemKind !== 'html' || !htmlItemReady) return '';
    return buildSandboxedBoardDocument(
      activeItem.id,
      activeItem.title,
      rawText || '<p style="opacity:0.6">…</p>',
      resolvedTheme,
      {},
      [],
    );
  }, [activeItem?.id, activeItem?.title, activeItemKind, htmlItemReady, rawText, resolvedTheme]);

  const resolvePendingActionAck = useCallback((ok: boolean) => {
    const ack = pendingActionAckRef.current;
    pendingActionAckRef.current = null;
    ack?.(ok);
  }, []);

  useEffect(
    () => () => {
      resolvePendingActionAck(false);
    },
    [resolvePendingActionAck],
  );

  const requestBoardAction = useCallback(
    async (action: AppDeclaredAction, skipConfirm = false): Promise<boolean> => {
      if (!activeBoard) return false;
      const needsConfirm = action.kind === 'external' || action.required_approval_class !== 'none';
      if (needsConfirm && !skipConfirm) {
        resolvePendingActionAck(false);
        setPendingBoardActionId(action.id);
        setBoardActionNotice(null);
        setActionError(null);
        return false;
      }
      // A direct/non-confirm action supersedes any older confirmation request; its bridge ack
      // must settle as rejected instead of hanging forever. `skipConfirm` on a needsConfirm
      // action is the active confirmation path, whose ack is resolved after the POST settles.
      if (!needsConfirm) resolvePendingActionAck(false);
      setPendingBoardActionId(null);
      setActionError(null);
      setBoardActionNotice(null);
      setBusyBoardActionId(action.id);
      try {
        await ailoraApi.triggerBoardAction(activeBoard.id, action.id);
        setBoardActionNotice(copy.collection.appActionStarted(action.label));
        return true;
      } catch {
        setActionError(copy.collectionActionFailed);
        return false;
      } finally {
        setBusyBoardActionId(null);
      }
    },
    [activeBoard, copy, resolvePendingActionAck],
  );

  const activeBoardId = activeBoard?.id ?? null;

  useEffect(() => {
    if (activeBoardId) {
      resolvePendingActionAck(false);
      setViewingFilesTree(false);
      setViewingTrash(false);
      if (selectedBoardId) setSelectedItemId(null);
      setRenamingDetail(false);
      setRenameError(null);
      setPendingBoardActionId(null);
      setBusyBoardActionId(null);
      setBoardActionNotice(null);
    }
  }, [activeBoardId, selectedBoardId, resolvePendingActionAck]);

  useEffect(() => {
    if (activeItem) {
      setViewingTrash(false);
      setViewingFilesTree(false);
    }
    setRenamingDetail(false);
    setRenameError(null);
  }, [activeItem?.id]);

  useEffect(() => {
    if (!filesTreeRequest) return;
    onSelectBoard(null);
    setSelectedItemId(null);
    setViewingTrash(false);
    setConfirmEmptyTrash(false);
    setSelectMode(false);
    setSelectedBoardIds([]);
    setSelectedItemIds([]);
    setConfirmBulkDelete(false);
    setBulkError(null);
    setViewingFilesTree(true);
    setFilesFocusTarget({
      ...(filesTreeRequest.path ? { path: filesTreeRequest.path } : {}),
      nonce: filesTreeRequest.nonce,
    });
  }, [filesTreeRequest?.nonce]);

  useEffect(() => {
    setSelectedBoardIds([]);
    setSelectedItemIds([]);
    setSelectMode(false);
    setConfirmBulkDelete(false);
    setBulkError(null);
  }, [viewingTrash]);

  useEffect(() => {
    setSelectedBoardIds([]);
    setSelectedItemIds([]);
    setConfirmBulkDelete(false);
    setBulkError(null);
  }, [filter]);

  useEffect(() => {
    setSelectedBoardIds([]);
    setSelectedItemIds([]);
    setSelectMode(false);
    setConfirmBulkDelete(false);
    setBulkError(null);
  }, [sourceFilter]);

  useEffect(() => {
    if (activeBoardId || activeItem || viewingFilesTree) {
      setSelectMode(false);
      setSelectedBoardIds([]);
      setSelectedItemIds([]);
      setConfirmBulkDelete(false);
      setBulkError(null);
    }
  }, [activeBoardId, activeItem?.id, viewingFilesTree]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow ?? null;
      const envelope: BoardBridgeEnvelope | null = verifyBoardBridgeMessage(event, iframeWindow);
      if (!envelope) return;
      const ack = (ok: boolean) => {
        try {
          iframeWindow?.postMessage(
            { channel: 'ailora-board-v1-ack', request_id: envelope.request_id, ok },
            '*',
          );
        } catch {
          // Ignore postMessage ack errors if iframe navigated
        }
      };

      if (envelope.action === 'quote_to_chat') {
        const text = typeof envelope.payload?.text === 'string' ? envelope.payload.text : '';
        if (text) onCiteToChat(text);
        ack(true);
        return;
      }
      if (!activeBoard) return;
      if (envelope.action === 'app_action') {
        const actionId =
          typeof envelope.payload?.action_id === 'string' ? envelope.payload.action_id : '';
        const declared = activeBoardActions.find((action) => action.id === actionId);
        if (!declared) {
          ack(false);
          return;
        }
        const needsConfirm =
          declared.kind === 'external' || declared.required_approval_class !== 'none';
        if (needsConfirm) {
          // Keep the bridge request pending until the user confirms or cancels.
          resolvePendingActionAck(false);
          pendingActionAckRef.current = ack;
          setPendingBoardActionId(declared.id);
          setBoardActionNotice(null);
          setActionError(null);
          return;
        }
        void requestBoardAction(declared, true).then((accepted) => ack(accepted));
        return;
      }
      if (envelope.action === 'update_board_state') {
        void onPatchBoard(activeBoard.id, { state: envelope.payload ?? {} })
          .then(() => ack(true))
          .catch(() => ack(false));
        return;
      }
      if (envelope.action === 'kv_set') {
        const key = typeof envelope.payload?.key === 'string' ? envelope.payload.key.trim() : '';
        if (key) {
          void onPatchBoard(activeBoard.id, {
            state: { [key]: envelope.payload?.value ?? null },
          })
            .then(() => ack(true))
            .catch(() => ack(false));
        }
        return;
      }
      if (envelope.action === 'kv_delete') {
        const key = typeof envelope.payload?.key === 'string' ? envelope.payload.key.trim() : '';
        if (key) {
          void onPatchBoard(activeBoard.id, { delete_keys: [key] })
            .then(() => ack(true))
            .catch(() => ack(false));
        }
        return;
      }
      if (envelope.action === 'kv_clear') {
        void onPatchBoard(activeBoard.id, { state_replace: true, state: {} })
          .then(() => ack(true))
          .catch(() => ack(false));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [
    activeBoard,
    activeBoardActions,
    activeItemKind,
    htmlViewMode,
    onCiteToChat,
    onPatchBoard,
    requestBoardAction,
    resolvePendingActionAck,
  ]);

  useEffect(() => {
    setHistoryOpen(false);
    if (!activeItem) {
      setRawTextLoadedItemId(null);
      return;
    }
    let cancelled = false;
    setRegionBox(null);
    setImageZoom(1);
    setEditingDoc(false);
    setSplitPreview(false);
    setHtmlViewMode('preview');
    setSavedDocNotice(false);
    setCopiedDoc(false);
    setVideoStartSec(0);
    setVideoEndSec(15);
    setPlayingClipRange(false);

    setOfficePreview(null);
    setActiveSheetIdx(0);
    const kind = classifyLibraryItem(activeItem);
    if (activeItem.presentation_surface === 'app_bundle') {
      setRawText('');
      setSavedRawText('');
      setRawTextLoadedItemId(null);
      return;
    }
    if (kind === 'markdown' || kind === 'code' || kind === 'html') {
      const targetId = activeItem.id;
      setRawText('');
      setSavedRawText('');
      setRawTextLoadedItemId(null);
      void ailoraApi
        .getLibraryRawText(targetId)
        .then((txt) => {
          if (cancelled) return;
          setRawText(txt);
          setSavedRawText(txt);
          setRawTextLoadedItemId(targetId);
        })
        .catch(() => {
          if (cancelled) return;
          setRawText('');
          setSavedRawText('');
          setRawTextLoadedItemId(targetId);
        });
    } else if (kind === 'spreadsheet' || kind === 'slides' || kind === 'document') {
      setRawTextLoadedItemId(null);
      setOfficePreviewLoading(true);
      void ailoraApi
        .getLibraryPreview(activeItem.id)
        .then((data) => {
          if (!cancelled) setOfficePreview(data);
        })
        .catch(() => {
          if (!cancelled) setOfficePreview(null);
        })
        .finally(() => {
          if (!cancelled) setOfficePreviewLoading(false);
        });
    } else {
      setRawTextLoadedItemId(null);
    }
    return () => {
      cancelled = true;
    };
  }, [activeItem?.id]);

  const handleMoveBoard = async (boardId: string, delta: -1 | 1) => {
    const idx = boards.findIndex((b) => b.id === boardId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= boards.length) return;
    const copyIds = boards.map((b) => b.id);
    const [moved] = copyIds.splice(idx, 1);
    if (!moved) return;
    copyIds.splice(targetIdx, 0, moved);
    setActionError(null);
    try {
      await onReorderBoards(copyIds);
    } catch {
      setActionError(copy.collectionActionFailed);
    }
  };

  const applyDocFormat = (before: string, after = '', linePrefix = false) => {
    setEditingDoc(true);
    window.setTimeout(() => {
      const ta = docTextareaRef.current;
      if (!ta) return;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const val = ta.value;
      if (linePrefix) {
        const lineStart = val.lastIndexOf('\n', start - 1) + 1;
        const nextVal = `${val.slice(0, lineStart)}${before}${val.slice(lineStart)}`;
        setRawText(nextVal);
        ta.focus();
        ta.setSelectionRange(start + before.length, end + before.length);
      } else {
        const selected = val.slice(start, end) || copy.collection.formatPlaceholder;
        const nextVal = `${val.slice(0, start)}${before}${selected}${after}${val.slice(end)}`;
        setRawText(nextVal);
        ta.focus();
        ta.setSelectionRange(start + before.length, start + before.length + selected.length);
      }
    }, 10);
  };

  const handleSaveDoc = async () => {
    if (!activeItem || savingDoc) return;
    setActionError(null);
    setSavingDoc(true);
    try {
      await onUpdateLibraryItem(activeItem.id, { content_text: rawText });
      invalidateCollectionPreviewCache(activeItem.id);
      setSavedRawText(rawText);
      setEditingDoc(false);
      setSavedDocNotice(true);
      window.setTimeout(() => setSavedDocNotice(false), 1800);
    } catch {
      setActionError(copy.collectionActionFailed);
    } finally {
      setSavingDoc(false);
    }
  };

  const handleCopyDocText = async () => {
    if (!rawText) return;
    try {
      await navigator.clipboard.writeText(rawText);
      setCopiedDoc(true);
      window.setTimeout(() => setCopiedDoc(false), 1600);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleSaveDetailTitle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingTitle || savingTitleRef.current) return;
    const next = detailTitleDraft.trim();
    if (!next) return;
    savingTitleRef.current = true;
    setSavingTitle(true);
    setRenameError(null);
    if (!isImmersiveAppStage) {
      setActionError(null);
    }
    try {
      if (activeBoard && next !== activeBoard.title) {
        await onPatchBoard(activeBoard.id, { title: next });
      } else if (activeItem && next !== activeItem.title) {
        await onUpdateLibraryItem(activeItem.id, { title: next });
        invalidateCollectionPreviewCache(activeItem.id);
      }
      setRenamingDetail(false);
      setRenameError(null);
      if (isImmersiveAppStage) {
        immersiveOverflowBtnRef.current?.focus();
      }
    } catch {
      if (isImmersiveAppStage) {
        setRenameError(copy.collectionActionFailed);
      } else {
        setActionError(copy.collectionActionFailed);
      }
    } finally {
      savingTitleRef.current = false;
      setSavingTitle(false);
    }
  };

  // Deduplicate HTML items already bound to a Board (by entry_library_item_id OR matching title)
  const boardEntryLibIdSet = useMemo(
    () =>
      new Set(boards.map((b) => b.entry_library_item_id).filter((id): id is string => Boolean(id))),
    [boards],
  );
  const boardTitleSet = useMemo(() => new Set(boards.map((b) => b.title)), [boards]);

  const unlinkedLibraryItems = useMemo(
    () =>
      libraryItems.filter((item) => {
        if (boardEntryLibIdSet.has(item.id)) return false;
        if (item.artifact_kind === 'html_preview' && boardTitleSet.has(item.title)) return false;
        return true;
      }),
    [boardEntryLibIdSet, boardTitleSet, libraryItems],
  );

  const goalRunIdSet = useMemo(() => new Set(goalRunIds ?? []), [goalRunIds]);
  const sourceChoicesAvailable = useMemo(
    () =>
      boards.length > 0 ||
      unlinkedLibraryItems.some((item) => classifyLibrarySource(item, goalRunIdSet) !== 'chat'),
    [boards.length, goalRunIdSet, unlinkedLibraryItems],
  );
  const sourceOptions: ReadonlyArray<{
    readonly key: CollectionSourceFilter;
    readonly label: string;
  }> = [
    { key: 'all', label: copy.collection.sourceAll },
    { key: 'chat', label: copy.collection.sourceChat },
    { key: 'watch', label: copy.collection.sourceWatch },
    { key: 'apps', label: copy.collection.sourceApps },
  ];
  const activeSourceLabel =
    sourceOptions.find((option) => option.key === sourceFilter)?.label ?? copy.collection.sourceAll;

  useEffect(() => {
    if (!sourceChoicesAvailable && sourceFilter !== 'all') {
      setSourceFilter('all');
    }
  }, [sourceChoicesAvailable, sourceFilter]);

  useEffect(() => {
    if (!sourceMenuOpen) return;
    const trigger = sourceMenuRef.current?.querySelector<HTMLButtonElement>(
      '[aria-haspopup="dialog"]',
    );
    const activeItem =
      sourceMenuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      ) ?? sourceMenuRef.current?.querySelectorAll<HTMLButtonElement>('button')[1];
    activeItem?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (
        sourceMenuRef.current &&
        event.target instanceof Node &&
        !sourceMenuRef.current.contains(event.target)
      ) {
        setSourceMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSourceMenuOpen(false);
        trigger?.focus();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [sourceMenuOpen]);

  useEffect(() => {
    if (!manageMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        manageMenuRef.current &&
        event.target instanceof Node &&
        !manageMenuRef.current.contains(event.target)
      ) {
        setManageMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setManageMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [manageMenuOpen]);

  const sourcedItems = useMemo(
    () =>
      sourceFilter === 'all'
        ? unlinkedLibraryItems
        : unlinkedLibraryItems.filter(
            (item) => classifyLibrarySource(item, goalRunIdSet) === sourceFilter,
          ),
    [goalRunIdSet, sourceFilter, unlinkedLibraryItems],
  );
  const sourcedBoards = useMemo(
    () => (sourceFilter === 'all' || sourceFilter === 'apps' ? boards : []),
    [boards, sourceFilter],
  );

  const counts = useMemo(() => {
    let docs = 0;
    let images = 0;
    let videos = 0;
    let files = 0;
    let htmlItems = 0;
    for (const item of sourcedItems) {
      const k = classifyLibraryItem(item);
      if (k === 'image') images++;
      else if (k === 'video') videos++;
      else if (k === 'html') htmlItems++;
      else if (k === 'markdown' || k === 'document') docs++;
      else files++;
    }
    const apps = sourcedBoards.length + htmlItems;
    return {
      all: sourcedItems.length + sourcedBoards.length,
      apps,
      docs,
      images,
      videos,
      files,
    };
  }, [sourcedBoards.length, sourcedItems]);

  const filteredItems = sourcedItems.filter((item) => {
    const kind = classifyLibraryItem(item);
    if (filter === 'apps') return kind === 'html';
    if (filter === 'images') return kind === 'image';
    if (filter === 'videos') return kind === 'video';
    if (filter === 'docs') return kind === 'markdown' || kind === 'document';
    if (filter === 'files')
      return (
        kind === 'spreadsheet' ||
        kind === 'slides' ||
        kind === 'code' ||
        kind === 'audio' ||
        kind === 'pdf' ||
        kind === 'binary'
      );
    return true;
  });
  const filteredBoards = filter === 'all' || filter === 'apps' ? sourcedBoards : [];

  const toggleBoardSelected = (id: string) => {
    setSelectedBoardIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };
  const toggleItemSelected = (id: string) => {
    setSelectedItemIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };
  const selectableBoardIds = viewingTrash
    ? (trash?.boards ?? []).map((b) => b.id)
    : filteredBoards.map((b) => b.id);
  const selectableItemIds = viewingTrash
    ? (trash?.library_items ?? []).map((i) => i.id)
    : filteredItems.map((i) => i.id);
  const selectedCount = selectedBoardIds.length + selectedItemIds.length;
  const allVisibleSelected =
    selectableBoardIds.length + selectableItemIds.length > 0 &&
    selectableBoardIds.every((id) => selectedBoardIds.includes(id)) &&
    selectableItemIds.every((id) => selectedItemIds.includes(id));
  const toggleSelectAll = () => {
    if (allVisibleSelected) {
      setSelectedBoardIds([]);
      setSelectedItemIds([]);
      return;
    }
    setSelectedBoardIds(selectableBoardIds);
    setSelectedItemIds(selectableItemIds);
  };
  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedBoardIds([]);
    setSelectedItemIds([]);
    setConfirmBulkDelete(false);
    setBulkError(null);
  };
  const runBulkAction = async (action: 'trash' | 'restore' | 'permanent_delete') => {
    if (selectedCount === 0 || bulkBusy) return;
    const callback =
      action === 'trash'
        ? onBulkTrash
        : action === 'restore'
          ? onBulkRestore
          : onBulkPermanentDelete;
    if (!callback) return;
    setBulkError(null);
    setBulkBusy(true);
    try {
      await callback({ boardIds: selectedBoardIds, libraryItemIds: selectedItemIds });
      exitSelectMode();
    } catch {
      setBulkError(copy.collectionBulkFailed);
    } finally {
      setBulkBusy(false);
    }
  };

  const runTrashAction = async (id: string, action: (id: string) => Promise<void>) => {
    setActionError(null);
    setTrashBusyId(id);
    try {
      await action(id);
    } catch {
      setActionError(copy.collectionActionFailed);
    } finally {
      setTrashBusyId(null);
    }
  };

  const flushPendingPermanentDelete = useCallback((expectedNonce?: number) => {
    const pending = pendingPermanentRef.current;
    if (!pending) return;
    if (expectedNonce !== undefined && pending.nonce !== expectedNonce) return;
    pendingPermanentRef.current = null;
    setPendingPermanentDelete(null);
    void pending.execute();
  }, []);

  useEffect(() => {
    if (!viewingTrash && pendingPermanentRef.current) {
      flushPendingPermanentDelete();
    }
  }, [flushPendingPermanentDelete, viewingTrash]);

  useEffect(() => {
    return () => {
      flushPendingPermanentDelete();
    };
  }, [flushPendingPermanentDelete]);

  const runSoftDelete = async (target: { kind: 'board' | 'item'; id: string }) => {
    setActionError(null);
    try {
      if (target.kind === 'board') {
        const entryId = boards.find((b) => b.id === target.id)?.entry_library_item_id;
        if (entryId) invalidateCollectionPreviewCache(entryId);
        await onDeleteBoard(target.id);
      } else {
        setSelectedItemId(null);
        invalidateCollectionPreviewCache(target.id);
        await onDeleteLibraryItem(target.id);
      }
    } catch {
      setActionError(copy.collectionActionFailed);
    }
  };

  const trashCount = (trash?.boards?.length ?? 0) + (trash?.library_items?.length ?? 0);
  const isViewingDetail = Boolean(activeBoard || activeItem || viewingFilesTree || viewingTrash);
  const hasEntityDetailHeader = Boolean(activeBoard || activeItem);
  const isImmersiveAppStage = Boolean(
    !viewingTrash &&
    !viewingFilesTree &&
    ((activeBoard && activeBoardCfg) ||
      (activeItem &&
        activeItemKind === 'html' &&
        (activeItem.presentation_surface === 'app_bundle' || htmlViewMode === 'preview'))),
  );
  const onImmersiveStageChangeRef = useRef(onImmersiveStageChange);
  onImmersiveStageChangeRef.current = onImmersiveStageChange;

  useEffect(() => {
    onImmersiveStageChangeRef.current?.(isImmersiveAppStage);
  }, [isImmersiveAppStage]);

  useEffect(() => {
    return () => {
      onImmersiveStageChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    setImmersiveMenuOpen(false);
    setRenamingDetail(false);
    setRenameError(null);
  }, [activeBoardId, activeItem?.id, isImmersiveAppStage]);

  useEffect(() => {
    if (!isImmersiveAppStage || !renamingDetail) return;
    const onPointerDown = (event: PointerEvent) => {
      if (savingTitleRef.current) return;
      if (
        immersiveRenameRef.current &&
        event.target instanceof Node &&
        !immersiveRenameRef.current.contains(event.target)
      ) {
        setRenamingDetail(false);
        setRenameError(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!savingTitleRef.current) {
        setRenamingDetail(false);
        setRenameError(null);
        immersiveOverflowBtnRef.current?.focus();
      }
    };
    const onWindowBlur = () => {
      if (savingTitleRef.current) return;
      setRenamingDetail(false);
      setRenameError(null);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [isImmersiveAppStage, renamingDetail]);

  useEffect(() => {
    if (!immersiveMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (
        immersiveMenuRef.current &&
        event.target instanceof Node &&
        !immersiveMenuRef.current.contains(event.target)
      ) {
        setImmersiveMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setImmersiveMenuOpen(false);
      }
    };
    const onWindowBlur = () => {
      setImmersiveMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [immersiveMenuOpen]);
  const docDirty = rawText !== savedRawText;
  const docCharCount = useMemo(() => rawText.replace(/\s/g, '').length, [rawText]);
  const docLineCount = useMemo(() => (rawText ? rawText.split(/\r\n|\r|\n/).length : 1), [rawText]);

  useEffect(() => {
    const el = codeReaderRef.current;
    if (!el) return;
    const update = () => {
      el.dataset['overflow'] = el.scrollWidth > el.clientWidth + 1 ? 'true' : 'false';
    };
    update();
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    resizeObserver?.observe(el);
    for (const child of Array.from(el.children)) resizeObserver?.observe(child);
    window.addEventListener('resize', update);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [activeItem?.id, activeItemKind, editingDoc, rawText]);

  const pendingBoardAction = pendingBoardActionId
    ? (activeBoardActions.find((action) => action.id === pendingBoardActionId) ?? null)
    : null;

  const activeHeaderTitle = activeBoard
    ? activeBoard.title
    : activeItem
      ? formatDisplayTitle(activeItem.title, copy, activeItem.mime_type)
      : viewingTrash
        ? copy.collectionTrashTitle
        : viewingFilesTree
          ? copy.collectionDeviceFiles
          : copy.collectionTitle;

  const activeHeaderSubtitle = activeBoard
    ? (() => {
        const modeLabel =
          activeBoardCfg?.app_mode === 'static'
            ? copy.collection.staticPage
            : copy.collection.interactiveApp;
        const isPinned = activeBoard.pinned_to_rail === 1 && !activeBoard.archived_to_home_at;
        return `${modeLabel} · ${isPinned ? copy.collection.subtitlePinned : copy.collection.subtitleArchived}`;
      })()
    : activeItem
      ? activeItem.tags_json?.includes('chat_attachment')
        ? copy.collection.fromChat
        : null
      : viewingTrash
        ? copy.collectionTrashHint
        : null;

  useEffect(() => {
    if (!editingDoc || !splitPreview) return;
    const surface = surfaceRef.current;
    const preview = splitPreviewRef.current;
    if (!surface || !preview) return;
    const sync = () => {
      const max = surface.scrollHeight - surface.clientHeight;
      const ratio = max > 0 ? Math.min(1, Math.max(0, surface.scrollTop / max)) : 0;
      const previewMax = preview.scrollHeight - preview.clientHeight;
      if (previewMax > 0) preview.scrollTop = Math.round(ratio * previewMax);
    };
    sync();
    surface.addEventListener('scroll', sync, { passive: true });
    return () => surface.removeEventListener('scroll', sync);
  }, [editingDoc, splitPreview, rawText]);

  if (
    loading &&
    boards.length === 0 &&
    libraryItems.length === 0 &&
    !activeBoard &&
    !activeItem &&
    !viewingTrash &&
    !viewingFilesTree
  ) {
    return (
      <div className="workspace-shell" data-docked={docked ? 'true' : 'false'}>
        <section
          aria-label={copy.collectionTitle}
          aria-busy="true"
          className="workspace-surface ailora-scroll"
          data-docked={docked ? 'true' : 'false'}
          data-view="browse"
        >
          <div className="mx-auto max-w-[960px] space-y-5">
            <DeskSkeleton variant="collection" rows={4} label={copy.surfaceLoadingLabel} />
          </div>
        </section>
      </div>
    );
  }

  const surfaceDragHandlers = {
    onDragEnter: (e: React.DragEvent<HTMLElement>) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragOverUpload(true);
    },
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
    },
    onDragLeave: () => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragOverUpload(false);
    },
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragOverUpload(false);
      const dropped = Array.from(e.dataTransfer?.files ?? []);
      for (const f of dropped) {
        void onUploadFile(f);
      }
    },
  };

  const dragOverOverlay = dragOverUpload ? (
    <div
      className="fixed inset-4 z-50 rounded-3xl flex items-center justify-center pointer-events-none backdrop-blur-sm"
      style={{
        background: 'color-mix(in srgb, var(--ailora-surface-paper) 84%, transparent)',
        border: '2px dashed var(--ailora-accent-seal)',
      }}
    >
      <div
        className="ailora-serif text-base font-medium"
        style={{ color: 'var(--ailora-accent-seal)' }}
      >
        {copy.collection.dropFilesHint}
      </div>
    </div>
  ) : null;

  const sharedDialogs = (
    <>
      <ConfirmDialog
        open={deleteTarget !== null}
        title={
          deleteTarget?.mode === 'permanent' ? copy.confirmDeleteTitle : copy.confirmTrashTitle
        }
        body={deleteTarget?.mode === 'permanent' ? copy.confirmDeleteBody : copy.confirmTrashBody}
        confirmLabel={
          deleteTarget?.mode === 'permanent'
            ? copy.confirmDeleteConfirm
            : copy.collectionBulkTrashBtn
        }
        cancelLabel={copy.cancelAction}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const target = deleteTarget;
          setDeleteTarget(null);
          if (!target) return;
          if (target.mode === 'permanent') {
            const permanentDelete =
              target.kind === 'board' ? onPermanentDeleteBoard : onPermanentDeleteLibraryItem;
            if (!permanentDelete) return;
            // Flush any prior pending permanent delete without resetting its countdown.
            flushPendingPermanentDelete();
            const label =
              target.kind === 'board'
                ? (trash?.boards.find((b) => b.id === target.id)?.title ?? copy.collection.appBadge)
                : (trash?.library_items.find((i) => i.id === target.id)?.title ??
                  copy.collection.filterDocs);
            const nonce = permanentDeleteNonceRef.current + 1;
            permanentDeleteNonceRef.current = nonce;
            pendingPermanentRef.current = {
              kind: target.kind,
              id: target.id,
              nonce,
              execute: () => runTrashAction(target.id, () => permanentDelete(target.id)),
            };
            setPendingPermanentDelete({ kind: target.kind, id: target.id, title: label, nonce });
            return;
          }
          void runSoftDelete(target);
        }}
      />
      <CollectionHistoryDialog
        open={historyOpen}
        itemId={activeItem && isRevisionHistoryEligibleItem(activeItem) ? activeItem.id : null}
        itemTitle={activeItem ? activeItem.title : ''}
        itemContentHash={activeItem?.content_hash ?? null}
        copy={copy}
        locale={locale}
        timezone={timezone}
        onClose={() => setHistoryOpen(false)}
        onRestored={(restored) => {
          invalidateCollectionPreviewCache(restored.id);
          onLibraryItemSynced?.(restored);
          if (activeItem?.id === restored.id) {
            setEditingDoc(false);
            void ailoraApi
              .getLibraryRawText(restored.id)
              .then((txt) => {
                setRawText(txt);
                setSavedRawText(txt);
                setRawTextLoadedItemId(restored.id);
                setHtmlFrameVersion((v) => v + 1);
              })
              .catch(() => undefined);
          }
        }}
      />
    </>
  );

  if (isImmersiveAppStage) {
    return (
      <div className="workspace-shell" data-docked={docked ? 'true' : 'false'}>
        <section
          ref={surfaceRef}
          aria-label={copy.collectionTitle}
          className="workspace-surface"
          data-stage="immersive-app"
          data-docked={docked ? 'true' : 'false'}
          data-view="detail"
          {...surfaceDragHandlers}
        >
          {dragOverOverlay}

          <div className="immersive-app-stage-bar">
            {/* Top-Left Floating Micro-Capsule: Pure Circular Back Button */}
            <div className="immersive-app-capsule immersive-app-capsule-left">
              <button
                type="button"
                onClick={() => {
                  const exitImmersive = () => {
                    onSelectBoard(null);
                    setSelectedItemId(null);
                    setViewingFilesTree(false);
                    setViewingTrash(false);
                    setConfirmEmptyTrash(false);
                  };
                  if (docked) {
                    // onToggleDock wraps setSplitDocked in runCalmViewTransition; avoid nesting
                    // startViewTransition calls that abort the outer transition.
                    exitImmersive();
                    onToggleDock();
                    return;
                  }
                  runCalmViewTransition(exitImmersive);
                }}
                aria-label={copy.backLabel}
                title={activeHeaderTitle}
                className="immersive-capsule-icon-btn"
              >
                <ArrowLeft size={18} aria-hidden="true" />
              </button>
            </div>

            {/* Top-Right Floating Micro-Capsule: Split Toggle (onToggleDock) + Overflow Actions */}
            <div
              className="immersive-app-capsule immersive-app-capsule-right"
              data-menu-open={immersiveMenuOpen || renamingDetail ? 'true' : undefined}
            >
              {allowDockSplit ? (
                <Tooltip label={docked ? copy.navExpandFull : copy.navDockSplit}>
                  <button
                    type="button"
                    className="immersive-capsule-icon-btn"
                    aria-label={docked ? copy.navExpandFull : copy.navDockSplit}
                    onClick={onToggleDock}
                  >
                    {docked ? (
                      <Maximize2 size={17} aria-hidden="true" />
                    ) : (
                      <PanelRight size={17} aria-hidden="true" />
                    )}
                  </button>
                </Tooltip>
              ) : null}

              <div ref={immersiveMenuRef} className="relative">
                <button
                  ref={immersiveOverflowBtnRef}
                  type="button"
                  className="immersive-capsule-icon-btn"
                  data-open={immersiveMenuOpen ? 'true' : undefined}
                  aria-label={copy.collection.manageCollectionAria}
                  aria-haspopup="menu"
                  aria-expanded={immersiveMenuOpen}
                  onClick={() => {
                    if (savingTitleRef.current) return;
                    setRenamingDetail(false);
                    setRenameError(null);
                    setImmersiveMenuOpen((open) => !open);
                  }}
                >
                  <Ellipsis size={18} aria-hidden="true" />
                </button>
                {immersiveMenuOpen ? (
                  <div
                    role="menu"
                    data-immersive-menu="open"
                    aria-label={copy.collection.manageCollectionAria}
                    className="source-filter-menu immersive-overflow-menu"
                  >
                    {activeBoard && activeBoardCfg ? (
                      <>
                        {onEditAppInChat ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setImmersiveMenuOpen(false);
                              onEditAppInChat(activeBoard.title);
                            }}
                            className="source-filter-item"
                          >
                            <span className="inline-flex items-center gap-2">
                              <AnimatedSparkle size={15} weight="regular" />
                              <span>{copy.editAppBtn}</span>
                            </span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setImmersiveMenuOpen(false);
                            setDetailTitleDraft(activeBoard.title);
                            setRenameError(null);
                            setRenamingDetail(true);
                          }}
                          className="source-filter-item"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Pencil size={15} weight="regular" aria-hidden="true" />
                            <span>{copy.branchRename}</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setImmersiveMenuOpen(false);
                            onCiteToChat({
                              id: `board:${activeBoard.id}`,
                              kind: 'board',
                              title: activeBoard.title,
                              subtitle: copy.collection.appBadge,
                              board_id: activeBoard.id,
                              ...(activeBoard.entry_library_item_id
                                ? { library_item_id: activeBoard.entry_library_item_id }
                                : {}),
                            });
                          }}
                          className="source-filter-item"
                        >
                          <span className="inline-flex items-center gap-2">
                            <CornerUpRight size={15} aria-hidden="true" />
                            <span>{copy.citeToChat}</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setImmersiveMenuOpen(false);
                            void onPatchBoard(activeBoard.id, {
                              pinned_to_rail: activeBoard.pinned_to_rail !== 1,
                              archived_to_home_at:
                                activeBoard.pinned_to_rail === 1 ? new Date().toISOString() : null,
                            }).catch(() => setActionError(copy.collectionActionFailed));
                          }}
                          className="source-filter-item"
                        >
                          <span className="inline-flex items-center gap-2">
                            {activeBoard.pinned_to_rail === 1 ? (
                              <PinOff size={15} aria-hidden="true" />
                            ) : (
                              <Pin size={15} aria-hidden="true" />
                            )}
                            <span>
                              {activeBoard.pinned_to_rail === 1
                                ? copy.moveToCollection
                                : copy.pinToRibbon}
                            </span>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setImmersiveMenuOpen(false);
                            setDeleteTarget({ kind: 'board', id: activeBoard.id, mode: 'trash' });
                          }}
                          className="source-filter-item immersive-overflow-item-danger"
                        >
                          <span className="inline-flex items-center gap-2">
                            <AnimatedTrash size={15} weight="regular" />
                            <span>{copy.branchDelete}</span>
                          </span>
                        </button>
                      </>
                    ) : activeItem ? (
                      <>
                        {onEditAppInChat ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setImmersiveMenuOpen(false);
                              onEditAppInChat(activeItem.title);
                            }}
                            className="source-filter-item"
                          >
                            <span className="inline-flex items-center gap-2">
                              <AnimatedSparkle size={15} weight="regular" />
                              <span>{copy.editAppBtn}</span>
                            </span>
                          </button>
                        ) : null}
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setImmersiveMenuOpen(false);
                            setDetailTitleDraft(activeItem.title);
                            setRenameError(null);
                            setRenamingDetail(true);
                          }}
                          className="source-filter-item"
                        >
                          <span className="inline-flex items-center gap-2">
                            <Pencil size={15} weight="regular" aria-hidden="true" />
                            <span>{copy.branchRename}</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setImmersiveMenuOpen(false);
                            onCiteToChat({
                              id: `lib:${activeItem.id}`,
                              kind: 'library',
                              title: formatDisplayTitle(
                                activeItem.title,
                                copy,
                                activeItem.mime_type,
                              ),
                              library_item_id: activeItem.id,
                              ...(rawText ? { content: rawText.slice(0, 8000) } : {}),
                            });
                          }}
                          className="source-filter-item"
                        >
                          <span className="inline-flex items-center gap-2">
                            <CornerUpRight size={15} aria-hidden="true" />
                            <span>{copy.citeToChat}</span>
                          </span>
                        </button>
                        {onPromoteLibraryToBoard &&
                        activeItem.presentation_surface !== 'app_bundle' ? (
                          <button
                            type="button"
                            role="menuitem"
                            disabled={promotingBoard}
                            onClick={() => {
                              setImmersiveMenuOpen(false);
                              setActionError(null);
                              setPromotingBoard(true);
                              void onPromoteLibraryToBoard(activeItem.id)
                                .catch(() => setActionError(copy.collectionActionFailed))
                                .finally(() => setPromotingBoard(false));
                            }}
                            className="source-filter-item"
                          >
                            <span className="inline-flex items-center gap-2">
                              <Pin size={15} aria-hidden="true" />
                              <span>{copy.pinToRibbon}</span>
                            </span>
                          </button>
                        ) : null}
                        {isRevisionHistoryEligibleItem(activeItem) ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setImmersiveMenuOpen(false);
                              setHistoryOpen(true);
                            }}
                            className="source-filter-item"
                          >
                            <span className="inline-flex items-center gap-2">
                              <History size={15} aria-hidden="true" />
                              <span>{copy.collection.revisionHistoryBtn}</span>
                            </span>
                          </button>
                        ) : null}
                        {activeItem.presentation_surface !== 'app_bundle' ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setImmersiveMenuOpen(false);
                              setHtmlViewMode('source');
                            }}
                            className="source-filter-item"
                          >
                            <span className="inline-flex items-center gap-2">
                              <Code2 size={15} aria-hidden="true" />
                              <span>{copy.collection.sourceTab}</span>
                            </span>
                          </button>
                        ) : null}
                        {activeItem.presentation_surface !== 'app_bundle' ? (
                          <a
                            role="menuitem"
                            href={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                            download={activeItem.title}
                            onClick={() => setImmersiveMenuOpen(false)}
                            className="source-filter-item no-underline"
                          >
                            <span className="inline-flex items-center gap-2">
                              <Download size={15} weight="regular" aria-hidden="true" />
                              <span>{copy.collection.downloadLabel}</span>
                            </span>
                          </a>
                        ) : null}
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setImmersiveMenuOpen(false);
                            setDeleteTarget({ kind: 'item', id: activeItem.id, mode: 'trash' });
                          }}
                          className="source-filter-item immersive-overflow-item-danger"
                        >
                          <span className="inline-flex items-center gap-2">
                            <AnimatedTrash size={15} weight="regular" />
                            <span>{copy.branchDelete}</span>
                          </span>
                        </button>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {renamingDetail && (activeBoard || activeItem) ? (
            <div
              ref={immersiveRenameRef}
              data-testid="immersive-rename-popover"
              role="region"
              aria-label={copy.branchRename}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!savingTitle && !savingTitleRef.current) {
                    setRenamingDetail(false);
                    setRenameError(null);
                    immersiveOverflowBtnRef.current?.focus();
                  }
                }
              }}
              className="immersive-rename-popover"
            >
              <form
                onSubmit={(e) => void handleSaveDetailTitle(e)}
                className="immersive-rename-form"
              >
                <input
                  type="text"
                  value={detailTitleDraft}
                  disabled={savingTitle}
                  aria-label={copy.fieldTitleLabel}
                  placeholder={copy.fieldTitleLabel}
                  onChange={(e) => {
                    setDetailTitleDraft(e.target.value);
                    if (renameError) setRenameError(null);
                  }}
                  autoFocus
                  className="immersive-rename-input ailora-serif"
                />
                {renameError ? (
                  <p role="alert" className="immersive-rename-error">
                    {renameError}
                  </p>
                ) : null}
                <div className="immersive-rename-actions">
                  <button
                    type="button"
                    disabled={savingTitle}
                    onClick={() => {
                      if (savingTitleRef.current) return;
                      setRenamingDetail(false);
                      setRenameError(null);
                      immersiveOverflowBtnRef.current?.focus();
                    }}
                    aria-label={copy.cancelAction}
                    className="immersive-rename-btn immersive-rename-btn-cancel"
                  >
                    {copy.cancelAction}
                  </button>
                  <button
                    type="submit"
                    disabled={savingTitle || !detailTitleDraft.trim()}
                    aria-label={copy.docSaveBtn}
                    className="immersive-rename-btn immersive-rename-btn-save"
                  >
                    {copy.docSaveBtn}
                  </button>
                </div>
              </form>
            </div>
          ) : null}

          {actionError ? (
            <div role="alert" className="immersive-app-error-banner">
              {actionError}
            </div>
          ) : null}

          {/* Edge-to-Edge App Preview Canvas */}
          {activeBoard && activeBoardCfg ? (
            activeBoardIsBundle && activeBoard.entry_library_item_id ? (
              <BundlePreviewFrame
                libraryItemId={activeBoard.entry_library_item_id}
                title={activeBoard.title}
                copy={copy}
                frameClassName="collection-preview-frame"
              />
            ) : (
              <SandboxedHtmlFrame
                ref={iframeRef}
                title={activeBoard.title}
                sandbox={MICRO_CARD_SANDBOX}
                html={stableBoardSrcDoc}
                className="collection-preview-frame"
              />
            )
          ) : activeItem ? (
            activeItem.presentation_surface === 'app_bundle' ? (
              <BundlePreviewFrame
                libraryItemId={activeItem.id}
                title={activeItem.title}
                copy={copy}
                frameClassName="collection-preview-frame"
              />
            ) : htmlItemReady ? (
              <SandboxedHtmlFrame
                key={`${activeItem.id}:${htmlFrameVersion}`}
                ref={iframeRef}
                title={activeItem.title}
                sandbox={MICRO_CARD_SANDBOX}
                html={htmlItemSrcDoc}
                className="collection-preview-frame"
              />
            ) : (
              <div
                className="bundle-preview-loading text-xs p-4 rounded-2xl"
                role="status"
                aria-busy="true"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-muted)',
                }}
              >
                {copy.surfaceLoadingLabel}
              </div>
            )
          ) : null}

          {/* Quiet Bottom-Center Floating Action Bar (only when board declares actions) */}
          {activeBoard && activeBoardCfg && activeBoardActions.length > 0 ? (
            <section
              aria-label={copy.collection.appActionsHeading}
              className="immersive-app-action-bar"
              data-active={pendingBoardAction || boardActionNotice ? 'true' : undefined}
            >
              <div className="flex flex-wrap items-center justify-center gap-2">
                <span
                  className="text-xs font-medium shrink-0"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {copy.collection.appActionsHeading}
                </span>
                {activeBoardActions.map((action) => {
                  const needsConfirm =
                    action.kind === 'external' || action.required_approval_class !== 'none';
                  return (
                    <button
                      key={action.id}
                      type="button"
                      disabled={busyBoardActionId === action.id}
                      onClick={() => void requestBoardAction(action)}
                      className="rounded-full px-3 min-h-[44px] text-xs inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                      title={needsConfirm ? copy.collection.appActionsHint : undefined}
                    >
                      <AnimatedSparkle size={16} weight="regular" />
                      <span>{action.label}</span>
                    </button>
                  );
                })}
              </div>
              {pendingBoardAction ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <span className="text-xs" style={{ color: 'var(--ailora-text-primary)' }}>
                    {copy.collection.appActionConfirmPrompt(pendingBoardAction.label)}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        resolvePendingActionAck(false);
                        setPendingBoardActionId(null);
                      }}
                      className="rounded-full px-3 min-h-[44px] text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {copy.cancelAction}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        // Detach the bridge acknowledgement before the POST starts. A second
                        // confirmation arriving while this request is in flight owns its own
                        // ref entry and must not be settled by this older request's result.
                        const pendingAck = pendingActionAckRef.current;
                        pendingActionAckRef.current = null;
                        void requestBoardAction(pendingBoardAction, true).then((accepted) =>
                          pendingAck?.(accepted),
                        );
                      }}
                      className="rounded-full px-3 min-h-[44px] text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal-ink)',
                      }}
                    >
                      {copy.collection.appActionConfirmBtn}
                    </button>
                  </div>
                </div>
              ) : null}
              {boardActionNotice ? (
                <p
                  role="status"
                  className="text-xs m-0 text-center"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  {boardActionNotice}
                </p>
              ) : null}
            </section>
          ) : null}
          {sharedDialogs}
        </section>
      </div>
    );
  }

  return (
    <div className="workspace-shell" data-docked={docked ? 'true' : 'false'}>
      <div ref={trackRef} className="reading-progress" aria-hidden="true">
        <span ref={barRef} className="reading-progress-bar" />
      </div>
      <section
        ref={surfaceRef}
        aria-label={copy.collectionTitle}
        className="workspace-surface ailora-scroll"
        data-docked={docked ? 'true' : 'false'}
        data-view={isViewingDetail ? 'detail' : 'browse'}
        {...surfaceDragHandlers}
      >
        {dragOverOverlay}

        <div className={docked ? 'space-y-4' : 'mx-auto max-w-[960px] space-y-5'}>
          {actionError ? (
            <div
              role="alert"
              className="rounded-xl px-3 py-2 text-xs"
              style={{
                background: 'var(--ailora-surface-paper)',
                border: '1px solid var(--ailora-accent-danger)',
                color: 'var(--ailora-accent-danger)',
              }}
            >
              {actionError}
            </div>
          ) : null}
          {/* Minimal Immersive Header: pure cards on landing; full entity bar on detail/trash/files */}
          <header
            className={
              hasEntityDetailHeader
                ? 'collection-detail-header flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5'
                : 'collection-browse-header flex items-center justify-end gap-2'
            }
          >
            {isViewingDetail ? (
              <div className="flex items-center gap-2.5 min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => {
                    const exitDetail = () => {
                      onSelectBoard(null);
                      setSelectedItemId(null);
                      setViewingFilesTree(false);
                      setViewingTrash(false);
                      setConfirmEmptyTrash(false);
                    };
                    if (docked) {
                      exitDetail();
                      onToggleDock();
                      return;
                    }
                    runCalmViewTransition(exitDetail);
                  }}
                  aria-label={copy.backLabel}
                  className="icon-btn shrink-0"
                >
                  <ArrowLeft size={18} aria-hidden="true" />
                </button>

                <div className="min-w-0 flex-1">
                  {renamingDetail && (activeBoard || activeItem) ? (
                    <form
                      onSubmit={(e) => void handleSaveDetailTitle(e)}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        type="text"
                        value={detailTitleDraft}
                        disabled={savingTitle}
                        aria-label={copy.fieldTitleLabel}
                        onChange={(e) => {
                          setDetailTitleDraft(e.target.value);
                          if (renameError) setRenameError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape' && !savingTitle) {
                            setRenamingDetail(false);
                            setRenameError(null);
                          }
                        }}
                        autoFocus
                        className="ailora-field ailora-serif text-lg font-medium px-3 py-1 w-full max-w-[360px]"
                      />
                      <button
                        type="submit"
                        disabled={savingTitle || !detailTitleDraft.trim()}
                        aria-label={copy.docSaveBtn}
                        className="icon-btn"
                      >
                        <AnimatedCheck size={16} weight="fill" />
                      </button>
                    </form>
                  ) : activeBoard || activeItem ? (
                    <button
                      type="button"
                      onClick={() => {
                        setDetailTitleDraft(activeBoard?.title ?? activeItem?.title ?? '');
                        setRenameError(null);
                        setRenamingDetail(true);
                      }}
                      title={activeBoard?.title ?? activeItem?.title}
                      className="group/title inline-flex items-center gap-2 border-0 bg-transparent p-0 text-left cursor-pointer max-w-full"
                      style={{ color: 'var(--ailora-text-primary)' }}
                    >
                      <h1 className="ailora-serif text-xl font-medium m-0 truncate">
                        {activeHeaderTitle}
                      </h1>
                      <Pencil
                        size={16}
                        weight="regular"
                        aria-hidden="true"
                        className="shrink-0 opacity-0 group-hover/title:opacity-65 transition-opacity"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      />
                    </button>
                  ) : (
                    <h1 className="ailora-serif collection-browse-title font-semibold m-0 truncate">
                      {activeHeaderTitle}
                    </h1>
                  )}

                  {activeHeaderSubtitle ? (
                    <div
                      className="text-xs truncate mt-0.5"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {activeHeaderSubtitle}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5 justify-end shrink-0">
              {!isViewingDetail ? (
                <>
                  <input
                    ref={uploadInputRef}
                    type="file"
                    multiple
                    aria-label={copy.collectionUpload}
                    className="hidden"
                    onChange={(e) => {
                      const files = Array.from(e.target.files ?? []);
                      for (const f of files) {
                        void onUploadFile(f);
                      }
                      e.currentTarget.value = '';
                    }}
                  />
                  {selectMode ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      aria-pressed={true}
                      onClick={exitSelectMode}
                      className="h-[44px] min-h-[44px] rounded-full px-3.5 text-xs font-medium shrink-0 whitespace-nowrap"
                    >
                      <Check size={14} weight="regular" aria-hidden="true" />
                      <span>{copy.collectionSelectDoneBtn}</span>
                    </Button>
                  ) : null}
                  <div ref={sourceMenuRef} className="relative">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={copy.collection.sourceFilterTriggerAria(activeSourceLabel)}
                      aria-haspopup="dialog"
                      aria-expanded={sourceMenuOpen}
                      data-active={filter !== 'all' || sourceFilter !== 'all' ? 'true' : undefined}
                      onClick={() => {
                        setManageMenuOpen(false);
                        setSourceMenuOpen((open) => !open);
                      }}
                      className="h-[44px] min-h-[44px] rounded-full px-3.5 text-xs shrink-0 whitespace-nowrap"
                    >
                      <FunnelSimple size={14} aria-hidden="true" />
                      <span>
                        {filter === 'all'
                          ? copy.collection.filterAll
                          : filter === 'apps'
                            ? copy.collection.filterApps
                            : filter === 'docs'
                              ? copy.collection.filterDocs
                              : filter === 'images'
                                ? copy.collection.filterImages
                                : filter === 'videos'
                                  ? copy.collection.filterVideos
                                  : copy.collection.filterFiles}
                      </span>
                      <CaretDown size={12} aria-hidden="true" />
                    </Button>
                    {sourceMenuOpen ? (
                      <div
                        role="dialog"
                        aria-label={copy.collection.sourceFilterLabel}
                        className="source-filter-menu min-w-[232px] p-2 space-y-2"
                        style={{ right: 0 }}
                      >
                        <div className="flex flex-wrap gap-1">
                          {(
                            [
                              ['all', copy.collection.filterAll, counts.all],
                              ['apps', copy.collection.filterApps, counts.apps],
                              ['docs', copy.collection.filterDocs, counts.docs],
                              ['images', copy.collection.filterImages, counts.images],
                              ['videos', copy.collection.filterVideos, counts.videos],
                              ['files', copy.collection.filterFiles, counts.files],
                            ] as const
                          ).map(([key, label, cnt]) => {
                            const active = filter === key;
                            return (
                              <button
                                key={key}
                                type="button"
                                aria-label={label}
                                aria-pressed={active}
                                onClick={() => setFilter(key)}
                                className="collection-filter-pill shrink-0 rounded-full px-2.5 py-1 text-xs font-medium cursor-pointer inline-flex items-center gap-1 border-0"
                                data-active={active ? 'true' : 'false'}
                              >
                                <span>{label}</span>
                                {cnt > 0 && key !== 'all' ? (
                                  <span
                                    aria-hidden="true"
                                    className="text-xs opacity-65 tabular-nums"
                                  >
                                    {cnt}
                                  </span>
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                        {sourceChoicesAvailable ? (
                          <div
                            role="menu"
                            aria-label={copy.collection.sourceFilterLabel}
                            className="pt-1.5 border-t border-[color:var(--ailora-border-subtle)] space-y-0.5"
                          >
                            <div className="px-2 py-0.5 text-xs text-[color:var(--ailora-text-muted)]">
                              {copy.collection.sourceFilterLabel}
                            </div>
                            {sourceOptions.map((option) => {
                              const active = sourceFilter === option.key;
                              return (
                                <button
                                  key={option.key}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={active}
                                  aria-label={copy.collection.sourceFilterOptionAria(option.label)}
                                  onClick={() => {
                                    setSourceFilter(option.key);
                                    setSourceMenuOpen(false);
                                  }}
                                  className="source-filter-item"
                                  data-active={active ? 'true' : undefined}
                                >
                                  <span>{option.label}</span>
                                  {active ? <Check size={14} aria-hidden="true" /> : null}
                                </button>
                              );
                            })}
                          </div>
                        ) : null}
                        <div className="pt-1.5 border-t border-[color:var(--ailora-border-subtle)] flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => setViewMode('grid')}
                            aria-label={copy.collection.gridViewLabel}
                            aria-pressed={viewMode === 'grid'}
                            className="icon-btn"
                            style={{
                              background:
                                viewMode === 'grid'
                                  ? 'var(--ailora-surface-subtle)'
                                  : 'transparent',
                            }}
                          >
                            <AnimatedLayoutGrid
                              size={16}
                              weight={viewMode === 'grid' ? 'fill' : 'regular'}
                            />
                          </button>
                          <button
                            type="button"
                            onClick={() => setViewMode('list')}
                            aria-label={copy.collection.listViewLabel}
                            aria-pressed={viewMode === 'list'}
                            className="icon-btn"
                            style={{
                              background:
                                viewMode === 'list'
                                  ? 'var(--ailora-surface-subtle)'
                                  : 'transparent',
                            }}
                          >
                            <AnimatedAlignLeft
                              size={16}
                              weight={viewMode === 'list' ? 'fill' : 'regular'}
                            />
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <div ref={manageMenuRef} className="relative">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={copy.collection.manageCollectionAria}
                      aria-haspopup="menu"
                      aria-expanded={manageMenuOpen}
                      onClick={() => {
                        setSourceMenuOpen(false);
                        setManageMenuOpen((open) => !open);
                      }}
                      className="h-[44px] min-h-[44px] w-[44px] rounded-full p-0 shrink-0"
                    >
                      <Ellipsis size={16} aria-hidden="true" />
                    </Button>
                    {manageMenuOpen ? (
                      <div
                        role="menu"
                        className="source-filter-menu min-w-[168px] p-1.5 space-y-0.5"
                        style={{ right: 0 }}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setManageMenuOpen(false);
                            uploadInputRef.current?.click();
                          }}
                          className="source-filter-item"
                        >
                          <span className="inline-flex items-center gap-2">
                            <AnimatedUpload size={15} weight="regular" />
                            <span>{copy.collectionUpload}</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setManageMenuOpen(false);
                            onSelectBoard(null);
                            setSelectedItemId(null);
                            setViewingTrash(false);
                            setFilesFocusTarget((prev) => ({ nonce: (prev?.nonce ?? 0) + 1 }));
                            setViewingFilesTree(true);
                          }}
                          className="source-filter-item"
                        >
                          <span className="inline-flex items-center gap-2">
                            <AnimatedFolderOpen size={15} weight="regular" />
                            <span>{copy.collectionDeviceFiles}</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setManageMenuOpen(false);
                            onSelectBoard(null);
                            setSelectedItemId(null);
                            setViewingFilesTree(false);
                            setConfirmEmptyTrash(false);
                            setViewingTrash(true);
                            setActionError(null);
                            if (onLoadTrash) {
                              void onLoadTrash().catch(() =>
                                setActionError(copy.collectionActionFailed),
                              );
                            }
                          }}
                          className="source-filter-item"
                        >
                          <span className="inline-flex items-center gap-2">
                            <AnimatedTrash size={15} weight="regular" />
                            <span>{copy.collectionTrashBtn}</span>
                          </span>
                          {trashCount > 0 ? (
                            <span className="text-xs tabular-nums opacity-70">{trashCount}</span>
                          ) : null}
                        </button>
                        {filteredBoards.length > 0 || filteredItems.length > 0 ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setManageMenuOpen(false);
                              if (selectMode) exitSelectMode();
                              else setSelectMode(true);
                            }}
                            className="source-filter-item"
                          >
                            <span className="inline-flex items-center gap-2">
                              {selectMode ? (
                                <Check size={15} weight="regular" aria-hidden="true" />
                              ) : (
                                <Square size={15} aria-hidden="true" />
                              )}
                              <span>
                                {selectMode
                                  ? copy.collectionSelectDoneBtn
                                  : copy.collectionSelectBtn}
                              </span>
                            </span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </>
              ) : viewingTrash ? (
                <>
                  {trashCount > 0 ? (
                    <button
                      type="button"
                      aria-pressed={selectMode}
                      onClick={() => {
                        if (selectMode) {
                          exitSelectMode();
                        } else {
                          setSelectMode(true);
                        }
                      }}
                      className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer "
                      style={{
                        background: selectMode
                          ? 'var(--ailora-accent-seal)'
                          : 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: selectMode
                          ? 'var(--ailora-accent-seal-ink)'
                          : 'var(--ailora-text-primary)',
                      }}
                    >
                      {selectMode ? (
                        <Check size={18} weight="regular" aria-hidden="true" />
                      ) : (
                        <Square size={18} aria-hidden="true" />
                      )}
                      <span>
                        {selectMode ? copy.collectionSelectDoneBtn : copy.collectionSelectBtn}
                      </span>
                    </button>
                  ) : null}
                  {trashCount > 0 && onEmptyTrash ? (
                    confirmEmptyTrash ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setConfirmEmptyTrash(false)}
                          className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                          style={{
                            background: 'var(--ailora-surface-subtle)',
                            color: 'var(--ailora-text-secondary)',
                          }}
                        >
                          {copy.cancelAction}
                        </button>
                        <button
                          type="button"
                          disabled={trashBusyId === 'empty'}
                          onClick={() => {
                            setActionError(null);
                            setTrashBusyId('empty');
                            void onEmptyTrash()
                              .then(() => setConfirmEmptyTrash(false))
                              .catch(() => setActionError(copy.collectionActionFailed))
                              .finally(() => setTrashBusyId(null));
                          }}
                          className="rounded-full px-3.5 py-1.5 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                          style={{
                            background: 'var(--ailora-accent-danger)',
                            color: '#ffffff',
                          }}
                        >
                          {copy.collection.confirmEmptyTrashBtn}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmEmptyTrash(true)}
                        className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-accent-danger)',
                        }}
                      >
                        <AnimatedTrash size={18} weight="regular" />
                        <span>{copy.collectionEmptyTrashBtn}</span>
                      </button>
                    )
                  ) : null}
                </>
              ) : activeBoard && activeBoardCfg ? (
                <>
                  {onEditAppInChat ? (
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      onClick={() => onEditAppInChat(activeBoard.title)}
                      className="h-[34px] min-h-[34px] rounded-full px-3.5 text-xs"
                    >
                      <AnimatedSparkle size={15} weight="regular" />
                      <span>{copy.editAppBtn}</span>
                    </Button>
                  ) : null}
                  <InteractiveHoverButton
                    icon={<CornerUpRight size={14} aria-hidden="true" />}
                    onClick={() =>
                      onCiteToChat({
                        id: `board:${activeBoard.id}`,
                        kind: 'board',
                        title: activeBoard.title,
                        subtitle: copy.collection.appBadge,
                        board_id: activeBoard.id,
                        ...(activeBoard.entry_library_item_id
                          ? { library_item_id: activeBoard.entry_library_item_id }
                          : {}),
                      })
                    }
                  >
                    {copy.citeToChat}
                  </InteractiveHoverButton>
                  <button
                    type="button"
                    onClick={() =>
                      void onPatchBoard(activeBoard.id, {
                        pinned_to_rail: activeBoard.pinned_to_rail !== 1,
                        archived_to_home_at:
                          activeBoard.pinned_to_rail === 1 ? new Date().toISOString() : null,
                      }).catch(() => setActionError(copy.collectionActionFailed))
                    }
                    className="collection-ghost-btn rounded-full px-3 min-h-[44px] text-xs inline-flex items-center gap-1.5 cursor-pointer border-0"
                  >
                    {activeBoard.pinned_to_rail === 1 ? (
                      <PinOff size={16} aria-hidden="true" />
                    ) : (
                      <Pin size={16} aria-hidden="true" />
                    )}
                    <span>
                      {activeBoard.pinned_to_rail === 1 ? copy.moveToCollection : copy.pinToRibbon}
                    </span>
                  </button>
                  <Tooltip label={copy.branchDelete}>
                    <button
                      type="button"
                      aria-label={copy.branchDelete}

                      onClick={() =>
                        setDeleteTarget({ kind: 'board', id: activeBoard.id, mode: 'trash' })
                      }
                      className="icon-btn"
                    >
                      <AnimatedTrash size={18} weight="regular" />
                    </button>
                  </Tooltip>
                </>
              ) : activeItem ? (
                <>
                  {activeItemKind === 'html' ? (
                    <>
                      {activeItem.presentation_surface === 'app_bundle' ? null : (
                        <div
                          className="inline-flex rounded-full p-0.5"
                          style={{
                            background: 'var(--ailora-surface-subtle)',
                            border: '1px solid var(--ailora-border-subtle)',
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setHtmlViewMode('preview');
                              setEditingDoc(false);
                            }}
                            className="rounded-full px-2.5 py-1 text-xs inline-flex items-center gap-1 border-0 cursor-pointer "
                            style={{
                              background:
                                htmlViewMode === 'preview'
                                  ? 'var(--ailora-surface-elevated)'
                                  : 'transparent',
                              color:
                                htmlViewMode === 'preview'
                                  ? 'var(--ailora-text-primary)'
                                  : 'var(--ailora-text-secondary)',
                            }}
                          >
                            <AnimatedEye size={16} weight="regular" />
                            <span>{copy.collection.previewTab}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setHtmlViewMode('source')}
                            className="rounded-full px-2.5 py-1 text-xs inline-flex items-center gap-1 border-0 cursor-pointer "
                            style={{
                              background:
                                htmlViewMode === 'source'
                                  ? 'var(--ailora-surface-elevated)'
                                  : 'transparent',
                              color:
                                htmlViewMode === 'source'
                                  ? 'var(--ailora-text-primary)'
                                  : 'var(--ailora-text-secondary)',
                            }}
                          >
                            <Code2 size={16} aria-hidden="true" />
                            <span>{copy.collection.sourceTab}</span>
                          </button>
                        </div>
                      )}

                      {onPromoteLibraryToBoard &&
                      activeItem.presentation_surface !== 'app_bundle' ? (
                        <button
                          type="button"
                          disabled={promotingBoard}
                          onClick={() => {
                            setActionError(null);
                            setPromotingBoard(true);
                            void onPromoteLibraryToBoard(activeItem.id)
                              .catch(() => setActionError(copy.collectionActionFailed))
                              .finally(() => setPromotingBoard(false));
                          }}
                          className="ailora-btn ailora-btn-paper ailora-btn-sm rounded-full"
                        >
                          <Pin size={16} aria-hidden="true" />
                          <span>{copy.pinToRibbon}</span>
                        </button>
                      ) : null}

                      {activeItem.presentation_surface !== 'app_bundle' &&
                      htmlViewMode === 'source' ? (
                        editingDoc ? (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setRawText(savedRawText);
                                setEditingDoc(false);
                              }}
                              className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                              style={{
                                background: 'var(--ailora-surface-subtle)',
                                color: 'var(--ailora-text-secondary)',
                              }}
                            >
                              {copy.cancelAction}
                            </button>
                            <StatefulButton
                              type="button"
                              size="sm"
                              state={savingDoc ? 'loading' : savedDocNotice ? 'success' : 'idle'}
                              loadingLabel={copy.docSaving}
                              successLabel={copy.docSaved}
                              onClick={() => void handleSaveDoc()}
                              className="rounded-full"
                            >
                              {copy.docSaveBtn}
                            </StatefulButton>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setEditingDoc(true)}
                            className="rounded-full px-3 py-1.5 text-xs cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-elevated)',
                              border: '1px solid var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {copy.collection.editSourceBtn}
                          </button>
                        )
                      ) : null}
                    </>
                  ) : activeItemKind === 'markdown' || activeItemKind === 'code' ? (
                    <>
                      {activeItemKind === 'markdown' ? (
                        <div
                          className="inline-flex rounded-full p-0.5"
                          style={{
                            background: 'var(--ailora-surface-subtle)',
                            border: '1px solid var(--ailora-border-subtle)',
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (editingDoc && docDirty) return;
                              setEditingDoc(false);
                            }}
                            className="rounded-full px-2.5 py-1 text-xs border-0 cursor-pointer "
                            style={{
                              background: !editingDoc
                                ? 'var(--ailora-surface-elevated)'
                                : 'transparent',
                              color: !editingDoc
                                ? 'var(--ailora-text-primary)'
                                : 'var(--ailora-text-secondary)',
                            }}
                          >
                            {copy.collection.readTab}
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingDoc(true)}
                            className="rounded-full px-2.5 py-1 text-xs border-0 cursor-pointer "
                            style={{
                              background: editingDoc
                                ? 'var(--ailora-surface-elevated)'
                                : 'transparent',
                              color: editingDoc
                                ? 'var(--ailora-text-primary)'
                                : 'var(--ailora-text-secondary)',
                            }}
                          >
                            {copy.collection.editTab}
                          </button>
                        </div>
                      ) : !editingDoc ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setEditingDoc(true)}
                          className="h-[34px] min-h-[34px] rounded-full px-3.5 text-xs"
                        >
                          {copy.collection.editContentBtn}
                        </Button>
                      ) : null}

                      {editingDoc && activeItemKind === 'markdown' ? (
                        <Tooltip label={copy.collection.splitPreviewLabel}>
                          <button
                            type="button"
                            aria-label={copy.collection.splitPreviewLabel}

                            aria-pressed={splitPreview}
                            onClick={() => setSplitPreview((s) => !s)}
                            className="hidden lg:inline-flex icon-btn"
                          >
                            <Columns2 size={16} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      ) : null}

                      {editingDoc || docDirty ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setRawText(savedRawText);
                              setEditingDoc(false);
                            }}
                            className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-text-secondary)',
                            }}
                          >
                            {copy.cancelAction}
                          </button>
                          <button
                            type="button"
                            disabled={savingDoc}
                            onClick={() => void handleSaveDoc()}
                            className="ailora-btn ailora-btn-pine ailora-btn-sm rounded-full"
                          >
                            {savingDoc ? copy.docSaving : copy.docSaveBtn}
                          </button>
                        </>
                      ) : savedDocNotice ? (
                        <span
                          className="inline-flex items-center gap-1 text-xs px-2"
                          style={{ color: 'var(--ailora-accent-sage)' }}
                        >
                          <Check size={16} weight="fill" aria-hidden="true" />
                          {copy.docSaved}
                        </span>
                      ) : null}

                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleCopyDocText()}
                        className="h-[34px] min-h-[34px] rounded-full px-3.5 text-xs"
                      >
                        {copiedDoc ? <Check size={14} aria-hidden="true" /> : null}
                        <span>{copiedDoc ? copy.collection.copied : copy.collection.copyBtn}</span>
                      </Button>
                    </>
                  ) : null}

                  <div className="collection-detail-trailing-actions inline-flex items-center gap-1.5">
                    {isRevisionHistoryEligibleItem(activeItem) ? (
                      <button
                        type="button"
                        onClick={() => setHistoryOpen(true)}
                        className="inline-flex items-center gap-1.5 rounded-full px-3 min-h-[44px] text-xs border cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          borderColor: 'var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <History size={15} aria-hidden="true" />
                        <span>{copy.collection.revisionHistoryBtn}</span>
                      </button>
                    ) : null}
                    <InteractiveHoverButton
                      icon={<CornerUpRight size={14} aria-hidden="true" />}
                      onClick={() =>
                        onCiteToChat({
                          id: `lib:${activeItem.id}`,
                          kind: 'library',
                          title: formatDisplayTitle(activeItem.title, copy, activeItem.mime_type),
                          library_item_id: activeItem.id,
                          ...(rawText ? { content: rawText.slice(0, 8000) } : {}),
                        })
                      }
                    >
                      {copy.citeToChat}
                    </InteractiveHoverButton>

                    <div className="collection-detail-icon-actions flex items-center gap-0.5 shrink-0">
                      {activeItem.presentation_surface === 'app_bundle' ? null : (
                        <Tooltip label={copy.collection.downloadLabel}>
                          <a
                            href={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                            download={activeItem.title}
                            aria-label={copy.collection.downloadLabel}
                            className="icon-btn"
                          >
                            <Download size={16} weight="regular" aria-hidden="true" />
                          </a>
                        </Tooltip>
                      )}

                      <Tooltip label={copy.branchDelete}>
                        <button
                          type="button"
                          aria-label={copy.branchDelete}

                          onClick={() =>
                            setDeleteTarget({ kind: 'item', id: activeItem.id, mode: 'trash' })
                          }
                          className="icon-btn"
                        >
                          <AnimatedTrash size={18} weight="regular" />
                        </button>
                      </Tooltip>
                    </div>
                  </div>
                </>
              ) : null}

              {allowDockSplit ? (
                <Tooltip label={docked ? copy.navExpandFull : copy.navDockSplit}>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={docked ? copy.navExpandFull : copy.navDockSplit}

                    onClick={onToggleDock}
                  >
                    {docked ? (
                      <Maximize2 size={18} aria-hidden="true" />
                    ) : (
                      <PanelRight size={18} aria-hidden="true" />
                    )}
                  </button>
                </Tooltip>
              ) : null}
            </div>
          </header>

          {selectMode && (viewingTrash || !isViewingDetail) ? (
            <div
              className="rounded-2xl px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
              style={{
                background: 'var(--ailora-surface-paper)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-bulk-action="select_all"
                  onClick={toggleSelectAll}
                  className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {allVisibleSelected
                    ? copy.collectionClearSelectionBtn
                    : copy.collectionSelectAllBtn}
                </button>
                <span
                  className="text-xs tabular-nums"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {copy.collectionSelectedPrefix} {selectedCount}
                </span>
                {bulkError ? (
                  <span
                    role="alert"
                    className="text-xs"
                    style={{ color: 'var(--ailora-accent-danger)' }}
                  >
                    {bulkError}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {confirmBulkDelete ? (
                  <>
                    <span className="text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                      {copy.collectionBulkConfirmDeleteHint}
                    </span>
                    <button
                      type="button"
                      disabled={bulkBusy}
                      onClick={() => setConfirmBulkDelete(false)}
                      className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer disabled:opacity-50"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {copy.collectionBulkCancelBtn}
                    </button>
                    <button
                      type="button"
                      data-bulk-action="confirm_delete"
                      disabled={bulkBusy || selectedCount === 0}
                      onClick={() => void runBulkAction('permanent_delete')}
                      className="rounded-full px-3.5 py-1.5 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                      style={{
                        background: 'var(--ailora-accent-danger)',
                        color: '#ffffff',
                      }}
                    >
                      {copy.collectionBulkConfirmDeleteBtn}
                    </button>
                  </>
                ) : viewingTrash ? (
                  <>
                    <button
                      type="button"
                      data-bulk-action="restore"
                      disabled={bulkBusy || selectedCount === 0 || !onBulkRestore}
                      onClick={() => void runBulkAction('restore')}
                      className="rounded-full px-3.5 py-1.5 text-xs font-medium inline-flex items-center gap-1 border-0 cursor-pointer disabled:opacity-50"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <RotateCcw size={16} aria-hidden="true" className="ailora-sig sig-refresh" />
                      <span>{copy.collectionBulkRestoreBtn}</span>
                    </button>
                    <button
                      type="button"
                      data-bulk-action="permanent_delete"
                      disabled={bulkBusy || selectedCount === 0 || !onBulkPermanentDelete}
                      onClick={() => setConfirmBulkDelete(true)}
                      className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer disabled:opacity-50"
                      style={{
                        background: 'transparent',
                        color: 'var(--ailora-accent-danger)',
                      }}
                    >
                      {copy.collectionBulkDeleteForeverBtn}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    data-bulk-action="trash"
                    disabled={bulkBusy || selectedCount === 0 || !onBulkTrash}
                    onClick={() => void runBulkAction('trash')}
                    className="rounded-full px-3.5 py-1.5 text-xs font-medium inline-flex items-center gap-1 border-0 cursor-pointer disabled:opacity-50"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <AnimatedTrash size={18} weight="regular" />
                    <span>{copy.collectionBulkTrashBtn}</span>
                  </button>
                )}
                {!confirmBulkDelete ? (
                  <button
                    type="button"
                    onClick={exitSelectMode}
                    className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                    style={{
                      background: 'transparent',
                      color: 'var(--ailora-text-muted)',
                    }}
                  >
                    {copy.collectionBulkCancelBtn}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Recycle Bin (30-day retention) */}
          {viewingTrash ? (
            <CollectionTrashGrid
              copy={copy}
              trash={trash}
              trashCount={trashCount}
              hiddenBoardId={
                pendingPermanentDelete?.kind === 'board' ? pendingPermanentDelete.id : null
              }
              hiddenItemId={
                pendingPermanentDelete?.kind === 'item' ? pendingPermanentDelete.id : null
              }
              selectMode={selectMode}
              selectedBoardIds={selectedBoardIds}
              selectedItemIds={selectedItemIds}
              trashBusyId={trashBusyId}
              onToggleBoardSelected={toggleBoardSelected}
              onToggleItemSelected={toggleItemSelected}
              onTrashAction={runTrashAction}
              onRestoreBoard={onRestoreBoard}
              onRestoreLibraryItem={onRestoreLibraryItem}
              canRestoreBoard={Boolean(onRestoreBoard)}
              canRestoreLibraryItem={Boolean(onRestoreLibraryItem)}
              canPermanentDeleteBoard={Boolean(onPermanentDeleteBoard)}
              canPermanentDeleteLibraryItem={Boolean(onPermanentDeleteLibraryItem)}
              onRequestPermanentDelete={(target) =>
                setDeleteTarget({ ...target, mode: 'permanent' })
              }
            />
          ) : viewingFilesTree ? (
            <DeviceFileTree
              copy={copy}
              locale={locale}
              onCiteFile={onCiteToChat}
              focusTarget={filesFocusTarget}
            />
          ) : activeItem ? (
            activeItemKind === 'html' ? (
              /* Single-file HTML Source Viewer & Editor (Preview renders in full-bleed Immersive App Stage above) */
              editingDoc ? (
                <div className="collection-doc-sheet rounded-card overflow-hidden">
                  <textarea
                    ref={docTextareaRef}
                    aria-label={copy.fieldEditorLabel}
                    value={rawText}
                    spellCheck={false}
                    onChange={(e) => setRawText(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                        e.preventDefault();
                        void handleSaveDoc();
                      }
                    }}
                    rows={14}
                    className="collection-editor-textarea w-full p-5 border-0 bg-transparent ailora-mono text-xs leading-[1.65] resize-none outline-none"
                    style={{
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </div>
              ) : (
                <CodeBlock
                  code={rawText || ' '}
                  language={
                    activeItem.title.split('.').pop()?.toUpperCase() ||
                    activeItem.mime_type.split('/').pop()?.toUpperCase() ||
                    'TXT'
                  }
                  lineCountLabel={`${(rawText || '').split('\n').length} ${copy.collection.linesUnit}`}
                  copyLabel={copy.collection.copyCodeAria}
                  copiedLabel={copy.collection.copiedCodeAria}
                />
              )
            ) : activeItemKind === 'image' ? (
              /* Museum Gallery Image Stage + Zoom + Region Box Selection */
              <div className="space-y-3">
                <div className="collection-stage relative overflow-auto p-2 sm:p-3 min-h-0 max-h-[calc(100dvh-168px)] flex items-center justify-center">
                  <div
                    ref={imgContainerRef}
                    className="relative inline-block select-none overflow-hidden rounded-2xl cursor-crosshair transition-transform duration-[var(--ailora-motion-fast)]"
                    style={{
                      transform: `scale(${imageZoom})`,
                      transformOrigin: 'center center',
                    }}
                    onPointerDown={(e) => {
                      const rect = imgContainerRef.current?.getBoundingClientRect();
                      if (!rect || rect.width === 0 || rect.height === 0) return;
                      const x = Math.min(
                        100,
                        Math.max(0, ((e.clientX - rect.left) / rect.width) * 100),
                      );
                      const y = Math.min(
                        100,
                        Math.max(0, ((e.clientY - rect.top) / rect.height) * 100),
                      );
                      dragStartRef.current = { x, y };
                      setRegionBox({ x, y, w: 0, h: 0 });
                    }}
                    onPointerMove={(e) => {
                      if (!dragStartRef.current) return;
                      const rect = imgContainerRef.current?.getBoundingClientRect();
                      if (!rect || rect.width === 0 || rect.height === 0) return;
                      const cx = Math.min(
                        100,
                        Math.max(0, ((e.clientX - rect.left) / rect.width) * 100),
                      );
                      const cy = Math.min(
                        100,
                        Math.max(0, ((e.clientY - rect.top) / rect.height) * 100),
                      );
                      const sx = dragStartRef.current.x;
                      const sy = dragStartRef.current.y;
                      setRegionBox({
                        x: Math.min(sx, cx),
                        y: Math.min(sy, cy),
                        w: Math.abs(cx - sx),
                        h: Math.abs(cy - sy),
                      });
                    }}
                    onPointerUp={() => {
                      dragStartRef.current = null;
                    }}
                  >
                    <img
                      src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                      alt={activeItem.title}
                      width={1200}
                      height={900}
                      draggable={false}
                      loading="lazy"
                      decoding="async"
                      className="block max-w-full max-h-[calc(100dvh-186px)] w-auto h-auto rounded-2xl"
                    />
                    {regionBox && regionBox.w > 1 && regionBox.h > 1 ? (
                      <div
                        className="absolute pointer-events-none rounded-lg"
                        style={{
                          left: `${regionBox.x}%`,
                          top: `${regionBox.y}%`,
                          width: `${regionBox.w}%`,
                          height: `${regionBox.h}%`,
                          border: '2px dashed var(--ailora-accent-seal)',
                          background: 'rgba(196, 90, 59, 0.12)',
                        }}
                      />
                    ) : null}
                  </div>
                </div>

                <div
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 text-xs"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      aria-label={copy.collection.zoomOut}
                      onClick={() =>
                        setImageZoom((z) => Math.max(0.75, Number((z - 0.25).toFixed(2))))
                      }
                      className="icon-btn"
                    >
                      <ZoomOut size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setImageZoom(1)}
                      className="rounded-full px-2.5 py-1 border-0 bg-transparent cursor-pointer tabular-nums text-xs"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      {imageZoom === 1
                        ? copy.collection.zoomFit
                        : `${Math.round(imageZoom * 100)}%`}
                    </button>
                    <button
                      type="button"
                      aria-label={copy.collection.zoomIn}
                      onClick={() =>
                        setImageZoom((z) => Math.min(2, Number((z + 0.25).toFixed(2))))
                      }
                      className="icon-btn"
                    >
                      <ZoomIn size={16} aria-hidden="true" />
                    </button>
                  </div>

                  {regionBox && regionBox.w > 1 ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setRegionBox(null)}
                        className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-secondary)',
                        }}
                      >
                        {copy.collection.clearBoxBtn}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onCiteToChat({
                            id: `lib-crop:${activeItem.id}:${Math.round(regionBox.x)}-${Math.round(regionBox.y)}`,
                            kind: 'library',
                            title: formatDisplayTitle(activeItem.title, copy, activeItem.mime_type),
                            subtitle: `${Math.round(regionBox.x)}%,${Math.round(regionBox.y)}% – ${Math.round(regionBox.x + regionBox.w)}%,${Math.round(regionBox.y + regionBox.h)}%`,
                            library_item_id: activeItem.id,
                            content: copy.collection.citeImageRegionContent(
                              activeItem.title,
                              Math.round(regionBox.x),
                              Math.round(regionBox.y),
                              Math.round(regionBox.x + regionBox.w),
                              Math.round(regionBox.y + regionBox.h),
                            ),
                          })
                        }
                        className="ailora-btn ailora-btn-seal ailora-btn-sm rounded-full"
                      >
                        {copy.collection.citeImageRegionBtn}
                      </button>
                    </div>
                  ) : (
                    <span style={{ color: 'var(--ailora-text-muted)' }}>
                      {copy.collection.imageRegionHint}
                    </span>
                  )}
                </div>
              </div>
            ) : activeItemKind === 'video' ? (
              /* Editorial Gallery Video Stage + Unified Clip Segment Dock */
              <div className="space-y-3">
                <div className="collection-stage p-2 sm:p-3 overflow-hidden">
                  <video
                    ref={videoRef}
                    src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                    preload="metadata"
                    controls
                    onLoadedMetadata={(e) => {
                      const dur = Math.ceil(e.currentTarget.duration || 0);
                      if (dur > 0 && videoEndSec > dur) {
                        setVideoEndSec(Math.max(1, dur));
                      }
                    }}
                    onTimeUpdate={(e) => {
                      if (playingClipRange && e.currentTarget.currentTime >= videoEndSec) {
                        e.currentTarget.pause();
                        setPlayingClipRange(false);
                      }
                    }}
                    onPause={() => setPlayingClipRange(false)}
                    className="block mx-auto max-w-full max-h-[58dvh] rounded-2xl"
                    style={{ background: 'var(--ailora-surface-paper)' }}
                  />
                </div>

                <div
                  className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl px-3.5 py-2.5 text-xs"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="inline-flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        const t = videoRef.current?.currentTime ?? 0;
                        setVideoStartSec(Math.floor(t));
                        if (videoEndSec <= t) setVideoEndSec(Math.ceil(t + 4));
                      }}
                      className="rounded-full px-3 py-1.5 cursor-pointer tabular-nums "
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {copy.collection.clipStartLabel} · {formatSeconds(videoStartSec)}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const t = videoRef.current?.currentTime ?? 0;
                        setVideoEndSec(Math.max(videoStartSec + 1, Math.ceil(t)));
                      }}
                      className="rounded-full px-3 py-1.5 cursor-pointer tabular-nums "
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {copy.collection.clipEndLabel} · {formatSeconds(videoEndSec)}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const v = videoRef.current;
                        if (!v) return;
                        if (playingClipRange) {
                          v.pause();
                          setPlayingClipRange(false);
                          return;
                        }
                        try {
                          v.currentTime = videoStartSec;
                        } catch {
                          // ignore seek error before metadata
                        }
                        setPlayingClipRange(true);
                        void v.play().catch(() => setPlayingClipRange(false));
                      }}
                      className="rounded-full px-3 py-1.5 inline-flex items-center gap-1 cursor-pointer "
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {playingClipRange ? (
                        <Pause size={16} aria-hidden="true" />
                      ) : (
                        <Play size={16} aria-hidden="true" />
                      )}
                      <span>
                        {playingClipRange ? copy.collection.pauseBtn : copy.collection.playRangeBtn}
                      </span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() =>
                      onCiteToChat({
                        id: `lib-clip:${activeItem.id}:${Math.round(videoStartSec)}-${Math.round(videoEndSec)}`,
                        kind: 'library',
                        title: formatDisplayTitle(activeItem.title, copy, activeItem.mime_type),
                        subtitle: `${formatSeconds(videoStartSec)} – ${formatSeconds(videoEndSec)}`,
                        library_item_id: activeItem.id,
                        content: copy.collection.citeClipContent(
                          activeItem.title,
                          formatSeconds(videoStartSec),
                          formatSeconds(videoEndSec),
                        ),
                      })
                    }
                    className="ailora-btn ailora-btn-seal rounded-full shrink-0"
                  >
                    {copy.collection.citeClipBtn}
                  </button>
                </div>
              </div>
            ) : activeItemKind === 'audio' ? (
              /* Audio Paper Card */
              <div className="collection-doc-sheet rounded-card p-8 flex flex-col items-center justify-center gap-5 min-h-[240px]">
                <div
                  className="w-14 h-14 rounded-2xl flex items-center justify-center"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-accent-seal)',
                  }}
                >
                  <Music size={24} aria-hidden="true" />
                </div>
                <audio
                  src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                  controls
                  className="w-full max-w-[460px]"
                />
              </div>
            ) : activeItemKind === 'pdf' ? (
              /* PDF Document Embed Frame */
              <iframe
                title={activeItem.title}
                src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                className="collection-pdf-frame w-full rounded-card border-0 shadow-card"
                style={{
                  background: 'var(--ailora-surface-paper)',
                }}
              />
            ) : activeItemKind === 'code' ? (
              /* Structured Code / JSON Viewer & Inline Editor */
              editingDoc ? (
                <div className="collection-doc-sheet rounded-card overflow-hidden">
                  <div
                    className="flex items-center justify-between px-4 py-2 text-xs ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      borderBottom: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    <span>{resolveCodeBadge(activeItem.title, activeItem.mime_type)}</span>
                    <span className="tabular-nums">
                      {docLineCount} {copy.collection.linesSuffix}
                    </span>
                  </div>
                  <textarea
                    ref={docTextareaRef}
                    aria-label={copy.fieldEditorLabel}
                    value={rawText}
                    spellCheck={false}
                    onChange={(e) => setRawText(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                        e.preventDefault();
                        void handleSaveDoc();
                      }
                    }}
                    rows={14}
                    className="collection-editor-textarea w-full p-5 border-0 bg-transparent ailora-mono text-xs leading-[1.65] resize-none outline-none"
                    style={{
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </div>
              ) : (
                <div ref={codeReaderRef} className="w-full min-w-0">
                  <CodeBlock
                    code={rawText || ' '}
                    language={
                      activeItem.title.split('.').pop()?.toUpperCase() ||
                      activeItem.mime_type.split('/').pop()?.toUpperCase() ||
                      'TXT'
                    }
                    lineCountLabel={`${(rawText || '').split('\n').length} ${copy.collection.linesUnit}`}
                    copyLabel={copy.collection.copyCodeAria}
                    copiedLabel={copy.collection.copiedCodeAria}
                  />
                </div>
              )
            ) : activeItemKind === 'markdown' ? (
              /* Editorial Markdown Manuscript Reader + Quiet Formatting Editor */
              editingDoc ? (
                <div
                  className={`collection-doc-sheet rounded-card ${
                    splitPreview ? 'collection-doc-sheet-split' : 'overflow-hidden'
                  }`}
                >
                  <div className="collection-format-toolbar">
                    <button
                      type="button"
                      aria-label={copy.formatHeading1}
                      onClick={() => applyDocFormat('# ', '', true)}
                      className="icon-btn"
                    >
                      <Heading1 size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={copy.formatHeading2}
                      onClick={() => applyDocFormat('## ', '', true)}
                      className="icon-btn"
                    >
                      <Heading2 size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={copy.formatBold}
                      onClick={() => applyDocFormat('**', '**')}
                      className="icon-btn"
                    >
                      <Bold size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={copy.formatItalic}
                      onClick={() => applyDocFormat('_', '_')}
                      className="icon-btn"
                    >
                      <Italic size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={copy.formatQuote}
                      onClick={() => applyDocFormat('> ', '', true)}
                      className="icon-btn"
                    >
                      <Quote size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={copy.formatBulletList}
                      onClick={() => applyDocFormat('- ', '', true)}
                      className="icon-btn"
                    >
                      <List size={16} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-label={copy.formatCode}
                      onClick={() => applyDocFormat('`', '`')}
                      className="icon-btn"
                    >
                      <Code2 size={16} aria-hidden="true" />
                    </button>
                  </div>

                  <div
                    className={
                      splitPreview ? 'collection-editor-split grid grid-cols-1 lg:grid-cols-2' : ''
                    }
                  >
                    <textarea
                      ref={docTextareaRef}
                      value={rawText}
                      aria-label={copy.fieldEditorLabel}
                      onChange={(e) => setRawText(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                          e.preventDefault();
                          void handleSaveDoc();
                        }
                      }}
                      rows={12}
                      className="collection-editor-textarea w-full p-5 sm:p-6 border-0 bg-transparent ailora-serif text-md leading-[1.82] resize-none outline-none"
                      style={{
                        color: 'var(--ailora-text-primary)',
                      }}
                    />
                    {splitPreview ? (
                      <div
                        ref={splitPreviewRef}
                        className="collection-split-preview p-5 sm:p-6 ailora-serif text-md leading-[1.82]"
                      >
                        {renderLiteraryMarkdown(rawText || ' ')}
                      </div>
                    ) : null}
                  </div>

                  <div
                    className="flex items-center justify-between px-5 py-2 text-xs"
                    style={{
                      borderTop: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-muted)',
                    }}
                  >
                    <span className="tabular-nums">
                      {docCharCount} {copy.collection.charsSuffix} · {docLineCount}{' '}
                      {copy.collection.linesSuffix}
                    </span>
                    <span>{copy.collection.saveShortcutHint}</span>
                  </div>
                </div>
              ) : (
                <article
                  onDoubleClick={() => setEditingDoc(true)}
                  className="collection-doc-sheet mx-auto max-w-[760px] rounded-card px-6 py-7 sm:px-10 sm:py-9 mb-6 ailora-serif text-md leading-[1.84]"
                >
                  {renderLiteraryMarkdown(rawText || ' ')}
                </article>
              )
            ) : activeItemKind === 'spreadsheet' ||
              activeItemKind === 'slides' ||
              activeItemKind === 'document' ||
              activeItemKind === 'binary' ? (
              <CollectionOfficePreview
                activeItem={activeItem}
                activeItemKind={activeItemKind}
                copy={copy}
                officePreview={officePreview}
                officePreviewLoading={officePreviewLoading}
                activeSheetIdx={activeSheetIdx}
                onActiveSheetIdxChange={setActiveSheetIdx}
              />
            ) : null
          ) : (
            /* Immersive Gallery Landing: pure cards inside Aceternity BentoGrid + BlurFade + FlipCard */
            <div className="space-y-4">
              {filteredBoards.length === 0 && filteredItems.length === 0 ? (
                <div
                  className="ailora-ambient-empty text-center text-xs ailora-serif"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <div className="ailora-ambient-banner" aria-hidden="true">
                    {reduced || ambientVideoError ? (
                      <img
                        src={
                          isDarkTheme
                            ? '/assets/editorial/ambient-moon-branch-poster.webp'
                            : '/assets/editorial/ambient-ink-mountain-poster.webp'
                        }
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="ailora-ambient-media"
                      />
                    ) : (
                      <video
                        src={
                          isDarkTheme
                            ? '/assets/editorial/ailora-ambient-moon-branch.mp4'
                            : '/assets/editorial/ailora-ambient-ink-mountain.mp4'
                        }
                        poster={
                          isDarkTheme
                            ? '/assets/editorial/ambient-moon-branch-poster.webp'
                            : '/assets/editorial/ambient-ink-mountain-poster.webp'
                        }
                        muted
                        loop
                        autoPlay
                        playsInline
                        preload="metadata"
                        onError={() => setAmbientVideoError(true)}
                        className="ailora-ambient-media"
                      />
                    )}
                  </div>
                  <div className="pt-1 px-4">{copy.collection.emptyCollectionHint}</div>
                </div>
              ) : (
                <BentoGrid
                  className={
                    viewMode === 'list'
                      ? 'flex flex-col gap-2'
                      : 'grid-cols-1 md:grid-cols-2 lg:grid-cols-2 xl:grid-cols-3 gap-5'
                  }
                >
                  {filteredBoards.map((board, bIdx) => {
                    const cfg = parseBoardConfig(board.config_json);
                    const isPinned = board.pinned_to_rail === 1 && !board.archived_to_home_at;
                    const isRenaming = renamingBoardId === board.id;
                    const selected = selectedBoardIds.includes(board.id);
                    const boardPreview = extractBoardCardPreview(cfg);
                    const boardAccentTone = resolveBoardAccentTone(board.title);
                    const boardDate = formatCollectionDate(board.updated_at, locale, timezone);
                    const boardModeLabel =
                      cfg.app_mode === 'static'
                        ? copy.collection.staticPage
                        : copy.collection.interactiveApp;
                    const isFlipped = Boolean(flippedBoardIds[board.id]);
                    const entryItem = board.entry_library_item_id
                      ? (libraryItems.find((i) => i.id === board.entry_library_item_id) ?? null)
                      : null;
                    const isBundleBoard =
                      cfg.presentation_surface === 'app_bundle' ||
                      entryItem?.presentation_surface === 'app_bundle';

                    const cardFront = (
                      <div
                        className={
                          viewMode === 'grid'
                            ? 'collection-card collection-card-grid collection-app-card collection-app-card-bleed group relative h-full min-h-[196px]'
                            : 'collection-card collection-card-list collection-app-card group'
                        }
                        onClick={() => {
                          if (selectMode) toggleBoardSelected(board.id);
                        }}
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: selected
                            ? '1px solid transparent'
                            : '1px solid var(--ailora-border-subtle)',
                          ...(selected
                            ? { boxShadow: 'inset 0 0 0 1.5px var(--ailora-text-primary)' }
                            : {}),
                          cursor: selectMode ? 'pointer' : undefined,
                        }}
                      >
                        {isRenaming ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              const next = renameBoardTitle.trim();
                              setRenamingBoardId(null);
                              if (next) {
                                void onPatchBoard(board.id, { title: next }).catch(() =>
                                  setActionError(copy.collectionActionFailed),
                                );
                              }
                            }}
                            className="flex gap-1.5 flex-1 min-w-0 p-3.5"
                          >
                            <input
                              type="text"
                              value={renameBoardTitle}
                              aria-label={copy.fieldTitleLabel}
                              onChange={(e) => setRenameBoardTitle(e.target.value)}
                              autoFocus
                              className="ailora-field flex-1 min-w-0 px-2.5 py-1 text-xs"
                            />
                            <button type="submit" className="icon-btn" aria-label={copy.saveAction}>
                              <Check size={16} weight="fill" aria-hidden="true" />
                            </button>
                          </form>
                        ) : viewMode === 'grid' ? (
                          <button
                            type="button"
                            aria-label={board.title}
                            onClick={(e) => {
                              if (selectMode) {
                                e.stopPropagation();
                                toggleBoardSelected(board.id);
                              } else {
                                runCalmViewTransition(() => onSelectBoard(board.id));
                              }
                            }}
                            className="collection-app-main collection-board-main block text-left border-0 bg-transparent p-0 cursor-pointer min-w-0 w-full h-full flex-1"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            <CollectionBoardLiveCover
                              board={board}
                              isBundle={isBundleBoard}
                              initialHtml={cfg.html ?? ''}
                              boardAccentTone={boardAccentTone}
                              boardPreview={boardPreview}
                              resolvedTheme={resolvedTheme}
                              copy={copy}
                              priorityIndex={bIdx}
                              locale={locale}
                            />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              if (selectMode) {
                                e.stopPropagation();
                                toggleBoardSelected(board.id);
                              } else {
                                runCalmViewTransition(() => onSelectBoard(board.id));
                              }
                            }}
                            className="collection-app-main text-left border-0 bg-transparent p-0 cursor-pointer flex items-center gap-3 min-w-0 flex-1"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5 min-w-0">
                                <span className="ailora-serif text-base font-medium truncate">
                                  {board.title}
                                </span>
                                {isPinned ? (
                                  <span
                                    className="collection-pin-badge"
                                    title={copy.collection.pinnedToRibbonTitle}
                                    aria-label={copy.collection.pinnedToRibbonTitle}
                                  >
                                    <Pin size={11} aria-hidden="true" />
                                    <span>{copy.collection.pinnedBadge}</span>
                                  </span>
                                ) : null}
                              </span>
                              <span
                                className="collection-card-meta text-xs mt-0.5 block truncate tabular-nums"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {[boardModeLabel, boardDate].filter(Boolean).join(' · ')}
                              </span>
                            </span>
                          </button>
                        )}

                        {selected && viewMode === 'grid' ? (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 rounded-card"
                            style={{
                              zIndex: 15,
                              boxShadow: 'inset 0 0 0 1.5px var(--ailora-text-primary)',
                            }}
                          />
                        ) : null}

                        {viewMode === 'grid' && !selectMode && !isRenaming ? (
                          <button
                            type="button"
                            aria-label={copy.collection.flipForDetails}
                            onClick={(e) => {
                              e.stopPropagation();
                              setFlippedBoardIds((prev) => ({ ...prev, [board.id]: true }));
                            }}
                            className="collection-flip-btn icon-btn opacity-0 group-hover:opacity-95 focus-visible:opacity-100 transition-opacity"
                            style={{
                              position: 'absolute',
                              top: 10,
                              right: 10,
                              zIndex: 20,
                              width: 30,
                              height: 30,
                              minWidth: 30,
                              minHeight: 30,
                              background:
                                'color-mix(in srgb, var(--ailora-surface-elevated) 92%, transparent)',
                              border: '1px solid var(--ailora-border-subtle)',
                              boxShadow: 'var(--ailora-shadow-soft)',
                              backdropFilter: 'blur(8px)',
                            }}
                          >
                            <RotateCw size={14} aria-hidden="true" />
                          </button>
                        ) : null}

                        {selectMode ? (
                          <div
                            className={
                              viewMode === 'grid'
                                ? 'collection-app-select-chip'
                                : 'flex items-center justify-between gap-2 pt-0.5 shrink-0'
                            }
                            onClick={(e) => e.stopPropagation()}
                          >
                            <span
                              className="text-xs"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              {selected
                                ? copy.collection.selectedStateLabel
                                : copy.collection.tapToSelectLabel}
                            </span>
                            <button
                              type="button"
                              aria-label={copy.collectionSelectedPrefix}
                              aria-pressed={selected}
                              onClick={() => toggleBoardSelected(board.id)}
                              className="collection-select-toggle relative w-5 h-5 rounded-md flex items-center justify-center cursor-pointer after:content-[''] after:absolute after:-inset-3"
                              style={{
                                background: selected
                                  ? 'color-mix(in srgb, var(--ailora-text-primary) 14%, var(--ailora-surface-paper))'
                                  : 'var(--ailora-surface-elevated)',
                                border: selected
                                  ? '1px solid var(--ailora-text-primary)'
                                  : '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            >
                              {selected ? (
                                <Check size={14} weight="fill" aria-hidden="true" />
                              ) : null}
                            </button>
                          </div>
                        ) : viewMode === 'list' ? (
                          <div className="collection-card-actions flex items-center pt-0.5 shrink-0 gap-0.5">
                            <Tooltip label={isPinned ? copy.moveToCollection : copy.pinToRibbon}>
                              <button
                                type="button"
                                aria-label={isPinned ? copy.moveToCollection : copy.pinToRibbon}
                                onClick={() =>
                                  void onPatchBoard(board.id, {
                                    pinned_to_rail: !isPinned,
                                    archived_to_home_at: isPinned ? new Date().toISOString() : null,
                                  }).catch(() => setActionError(copy.collectionActionFailed))
                                }
                                className="icon-btn"
                              >
                                {isPinned ? (
                                  <PinOff size={16} aria-hidden="true" />
                                ) : (
                                  <Pin size={16} aria-hidden="true" />
                                )}
                              </button>
                            </Tooltip>
                            <Tooltip label={copy.branchDelete}>
                              <button
                                type="button"
                                aria-label={copy.branchDelete}
                                onClick={() =>
                                  setDeleteTarget({ kind: 'board', id: board.id, mode: 'trash' })
                                }
                                className="icon-btn"
                              >
                                <AnimatedTrash size={18} weight="regular" />
                              </button>
                            </Tooltip>
                          </div>
                        ) : null}
                      </div>
                    );

                    const cardBack = (
                      <div
                        className="flex h-full min-h-[252px] flex-col justify-between rounded-card p-4"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-strong)',
                        }}
                      >
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <div className="ailora-serif text-base font-medium truncate">
                              {board.title}
                            </div>
                            <button
                              type="button"
                              aria-label={copy.collection.flipBack}
                              onClick={() =>
                                setFlippedBoardIds((prev) => ({ ...prev, [board.id]: false }))
                              }
                              className="icon-btn shrink-0"
                              style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                            >
                              <RotateCw size={14} aria-hidden="true" />
                            </button>
                          </div>
                          <p className="m-0 text-xs leading-relaxed line-clamp-2 text-[color:var(--ailora-text-secondary)]">
                            {boardPreview.body || boardModeLabel}
                          </p>
                          <div className="text-xs tabular-nums text-[color:var(--ailora-text-muted)]">
                            {[boardModeLabel, boardDate].filter(Boolean).join(' · ')}
                          </div>
                        </div>
                        <div className="flex flex-nowrap items-center justify-between gap-1.5 pt-2 border-t border-[color:var(--ailora-border-subtle)] min-w-0">
                          <div className="flex items-center gap-1 shrink-0">
                            <Tooltip label={isPinned ? copy.moveToCollection : copy.pinToRibbon}>
                              <button
                                type="button"
                                aria-label={isPinned ? copy.moveToCollection : copy.pinToRibbon}
                                onClick={() =>
                                  void onPatchBoard(board.id, {
                                    pinned_to_rail: !isPinned,
                                    archived_to_home_at: isPinned ? new Date().toISOString() : null,
                                  }).catch(() => setActionError(copy.collectionActionFailed))
                                }
                                className="collection-card-back-btn icon-btn"
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                              >
                                {isPinned ? (
                                  <PinOff size={14} aria-hidden="true" />
                                ) : (
                                  <Pin size={14} aria-hidden="true" />
                                )}
                              </button>
                            </Tooltip>
                            <Tooltip label={copy.branchRename}>
                              <button
                                type="button"
                                aria-label={copy.branchRename}
                                onClick={() => {
                                  setFlippedBoardIds((prev) => ({ ...prev, [board.id]: false }));
                                  setRenamingBoardId(board.id);
                                  setRenameBoardTitle(board.title);
                                }}
                                className="collection-card-back-btn icon-btn"
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                              >
                                <Pencil size={14} weight="regular" aria-hidden="true" />
                              </button>
                            </Tooltip>
                            <Tooltip label={copy.collection.moveEarlier}>
                              <button
                                type="button"
                                disabled={bIdx === 0}
                                aria-label={copy.collection.moveEarlier}
                                onClick={() => void handleMoveBoard(board.id, -1)}
                                className="collection-card-back-btn icon-btn disabled:opacity-35"
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                              >
                                <ArrowUp size={14} weight="regular" aria-hidden="true" />
                              </button>
                            </Tooltip>
                            <Tooltip label={copy.collection.moveLater}>
                              <button
                                type="button"
                                disabled={bIdx === filteredBoards.length - 1}
                                aria-label={copy.collection.moveLater}
                                onClick={() => void handleMoveBoard(board.id, 1)}
                                className="collection-card-back-btn icon-btn disabled:opacity-35"
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                              >
                                <ArrowDown size={14} weight="regular" aria-hidden="true" />
                              </button>
                            </Tooltip>
                            <Tooltip label={copy.branchDelete}>
                              <button
                                type="button"
                                aria-label={copy.branchDelete}
                                onClick={() =>
                                  setDeleteTarget({ kind: 'board', id: board.id, mode: 'trash' })
                                }
                                className="collection-card-back-btn icon-btn"
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                              >
                                <AnimatedTrash size={15} weight="regular" />
                              </button>
                            </Tooltip>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => runCalmViewTransition(() => onSelectBoard(board.id))}
                            className="h-[30px] min-h-[30px] rounded-full px-3 text-xs shrink-0 whitespace-nowrap"
                          >
                            {copy.collection.openBtn}
                          </Button>
                        </div>
                      </div>
                    );

                    return (
                      <BlurFade
                        key={board.id}
                        delay={Math.min(bIdx * 0.04, 0.24)}
                        className={viewMode === 'grid' ? 'h-[252px] w-full' : 'w-full'}
                      >
                        {viewMode === 'grid' ? (
                          <FlipCard
                            flipped={isFlipped}
                            radius={20}
                            front={cardFront}
                            back={cardBack}
                          />
                        ) : (
                          cardFront
                        )}
                      </BlurFade>
                    );
                  })}

                  {filteredItems.map((item, iIdx) => {
                    const kind = classifyLibraryItem(item);
                    const fromChat = Boolean(item.tags_json?.includes('chat_attachment'));
                    const cardDisplayTitle = formatDisplayTitle(item.title, copy, item.mime_type);
                    const ItemIcon =
                      kind === 'image'
                        ? ImageIcon
                        : kind === 'video'
                          ? Film
                          : kind === 'audio'
                            ? Music
                            : kind === 'html'
                              ? LayoutGrid
                              : kind === 'code'
                                ? FileCode2
                                : kind === 'spreadsheet'
                                  ? FileSpreadsheet
                                  : kind === 'slides'
                                    ? Presentation
                                    : FileText;

                    const selected = selectedItemIds.includes(item.id);
                    const formatBadge = resolveItemFormatBadge(item);
                    const bytesLabel = formatLibraryBytes(item.bytes);
                    const dateLabel = formatCollectionDate(item.created_at, locale, timezone);
                    const isItemFlipped = Boolean(flippedItemIds[item.id]);
                    const itemExcerpt = itemSnippets[item.id] ?? '';
                    const itemMetaText = [formatBadge, bytesLabel, dateLabel]
                      .filter(Boolean)
                      .join(' · ');
                    const rawItemUrl = `/api/library/${encodeURIComponent(item.id)}/raw`;

                    const itemCardFront = (
                      <div
                        data-library-kind={kind}
                        className={
                          viewMode === 'grid'
                            ? 'collection-card collection-card-grid collection-app-card collection-app-card-bleed group relative h-full min-h-[252px]'
                            : 'collection-card collection-card-list group'
                        }
                        onClick={() => {
                          if (selectMode) toggleItemSelected(item.id);
                        }}
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: selected
                            ? '1px solid transparent'
                            : '1px solid var(--ailora-border-subtle)',
                          ...(selected
                            ? { boxShadow: 'inset 0 0 0 1.5px var(--ailora-text-primary)' }
                            : {}),
                          cursor: selectMode ? 'pointer' : undefined,
                        }}
                      >
                        {viewMode === 'grid' ? (
                          <button
                            type="button"
                            aria-label={cardDisplayTitle}
                            onClick={(e) => {
                              if (selectMode) {
                                e.stopPropagation();
                                toggleItemSelected(item.id);
                              } else {
                                runCalmViewTransition(() => setSelectedItemId(item.id));
                              }
                            }}
                            title={item.title}
                            className="collection-item-main block text-left border-0 bg-transparent p-0 cursor-pointer min-w-0 w-full h-full flex-1"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            <CollectionItemLiveCover
                              item={item}
                              kind={kind}
                              cardDisplayTitle={cardDisplayTitle}
                              formatBadge={formatBadge}
                              bytesLabel={bytesLabel}
                              dateLabel={dateLabel}
                              resolvedTheme={resolvedTheme}
                              locale={locale}
                              loadingLabel={copy.collection.loadingPreview}
                              priorityIndex={filteredBoards.length + iIdx}
                              onSnippetLoaded={(snippet) => {
                                setItemSnippets((prev) => {
                                  if (!snippet) {
                                    if (!(item.id in prev)) return prev;
                                    const next = { ...prev };
                                    delete next[item.id];
                                    return next;
                                  }
                                  return prev[item.id] === snippet
                                    ? prev
                                    : { ...prev, [item.id]: snippet };
                                });
                              }}
                            />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              if (selectMode) {
                                e.stopPropagation();
                                toggleItemSelected(item.id);
                              } else {
                                runCalmViewTransition(() => setSelectedItemId(item.id));
                              }
                            }}
                            title={item.title}
                            className="text-left border-0 bg-transparent p-0 cursor-pointer flex items-center gap-3 min-w-0 flex-1"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span className="collection-type-icon" data-kind={kind}>
                                {kind === 'code' ? (
                                  <AnimatedFileCog size={20} weight="regular" />
                                ) : kind === 'document' || kind === 'markdown' ? (
                                  <AnimatedFileText size={20} weight="regular" />
                                ) : (
                                  <ItemIcon size={20} weight="regular" aria-hidden="true" />
                                )}
                              </span>
                              <div className="min-w-0 flex-1">
                                <div className="ailora-serif text-sm font-medium truncate">
                                  {cardDisplayTitle}
                                </div>
                                <div
                                  className="collection-item-meta mt-1 flex items-center gap-1.5 text-xs tabular-nums"
                                  style={{ color: 'var(--ailora-text-muted)' }}
                                >
                                  <span className="collection-format-badge">{formatBadge}</span>
                                  {fromChat ? (
                                    <span className="collection-item-tag">
                                      {copy.collection.fromChat}
                                    </span>
                                  ) : kind === 'html' ? (
                                    <span className="collection-item-tag collection-item-tag-app">
                                      {copy.collection.webAppBadge}
                                    </span>
                                  ) : null}
                                  {bytesLabel ? <span>{bytesLabel}</span> : null}
                                  {dateLabel ? <span>{dateLabel}</span> : null}
                                </div>
                              </div>
                            </div>
                          </button>
                        )}

                        {selected && viewMode === 'grid' ? (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 rounded-card"
                            style={{
                              zIndex: 15,
                              boxShadow: 'inset 0 0 0 1.5px var(--ailora-text-primary)',
                            }}
                          />
                        ) : null}

                        {viewMode === 'grid' && !selectMode ? (
                          <button
                            type="button"
                            aria-label={copy.collection.flipForDetails}
                            onClick={(e) => {
                              e.stopPropagation();
                              setFlippedItemIds((prev) => ({ ...prev, [item.id]: true }));
                            }}
                            className="collection-flip-btn icon-btn opacity-0 group-hover:opacity-95 focus-visible:opacity-100 transition-opacity"
                            style={{
                              position: 'absolute',
                              top: 10,
                              right: 10,
                              zIndex: 20,
                              width: 30,
                              height: 30,
                              minWidth: 30,
                              minHeight: 30,
                              background:
                                'color-mix(in srgb, var(--ailora-surface-elevated) 92%, transparent)',
                              border: '1px solid var(--ailora-border-subtle)',
                              boxShadow: 'var(--ailora-shadow-soft)',
                              backdropFilter: 'blur(8px)',
                            }}
                          >
                            <RotateCw size={14} aria-hidden="true" />
                          </button>
                        ) : null}

                        {selectMode ? (
                          <div
                            className={
                              viewMode === 'grid'
                                ? 'collection-app-select-chip'
                                : 'flex items-center justify-between gap-2 shrink-0'
                            }
                            onClick={(e) => e.stopPropagation()}
                          >
                            <span
                              className="text-xs"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              {selected
                                ? copy.collection.selectedStateLabel
                                : copy.collection.tapToSelectLabel}
                            </span>
                            <button
                              type="button"
                              aria-label={copy.collectionSelectedPrefix}
                              aria-pressed={selected}
                              onClick={() => toggleItemSelected(item.id)}
                              className="collection-select-toggle relative w-5 h-5 rounded-md flex items-center justify-center cursor-pointer after:content-[''] after:absolute after:-inset-3"
                              style={{
                                background: selected
                                  ? 'color-mix(in srgb, var(--ailora-text-primary) 14%, var(--ailora-surface-paper))'
                                  : 'var(--ailora-surface-elevated)',
                                border: selected
                                  ? '1px solid var(--ailora-text-primary)'
                                  : '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            >
                              {selected ? (
                                <Check size={14} weight="fill" aria-hidden="true" />
                              ) : null}
                            </button>
                          </div>
                        ) : viewMode === 'list' ? (
                          <div className="collection-card-footer text-xs shrink-0">
                            <div className="collection-card-actions flex items-center gap-0.5">
                              {kind === 'html' && onPromoteLibraryToBoard ? (
                                <Tooltip label={copy.pinToRibbon}>
                                  <button
                                    type="button"
                                    aria-label={copy.pinToRibbon}
                                    onClick={() =>
                                      void onPromoteLibraryToBoard(item.id).catch(() =>
                                        setActionError(copy.collectionActionFailed),
                                      )
                                    }
                                    className="icon-btn"
                                  >
                                    <Pin size={16} aria-hidden="true" />
                                  </button>
                                </Tooltip>
                              ) : null}
                              <Tooltip label={copy.branchDelete}>
                                <button
                                  type="button"
                                  aria-label={copy.branchDelete}
                                  onClick={() =>
                                    setDeleteTarget({ kind: 'item', id: item.id, mode: 'trash' })
                                  }
                                  className="icon-btn"
                                >
                                  <AnimatedTrash size={18} weight="regular" />
                                </button>
                              </Tooltip>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );

                    const itemCardBack = (
                      <div
                        className="flex h-full min-h-[252px] flex-col justify-between rounded-card p-4"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-strong)',
                        }}
                      >
                        <div className="space-y-2 min-w-0">
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <div className="ailora-serif text-base font-medium truncate">
                              {cardDisplayTitle}
                            </div>
                            <button
                              type="button"
                              aria-label={copy.collection.flipBack}
                              onClick={() =>
                                setFlippedItemIds((prev) => ({ ...prev, [item.id]: false }))
                              }
                              className="icon-btn shrink-0"
                              style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                            >
                              <RotateCw size={14} aria-hidden="true" />
                            </button>
                          </div>
                          {itemExcerpt || fromChat ? (
                            <p className="m-0 text-xs leading-relaxed line-clamp-4 text-[color:var(--ailora-text-secondary)]">
                              {itemExcerpt || copy.collection.fromChat}
                            </p>
                          ) : null}
                          <div className="text-xs tabular-nums text-[color:var(--ailora-text-muted)]">
                            {itemMetaText}
                          </div>
                        </div>
                        <div className="flex flex-nowrap items-center justify-between gap-1.5 pt-2 border-t border-[color:var(--ailora-border-subtle)] min-w-0">
                          <div className="flex items-center gap-1 shrink-0">
                            {kind === 'html' && onPromoteLibraryToBoard ? (
                              <Tooltip label={copy.pinToRibbon}>
                                <button
                                  type="button"
                                  aria-label={copy.pinToRibbon}
                                  onClick={() =>
                                    void onPromoteLibraryToBoard(item.id).catch(() =>
                                      setActionError(copy.collectionActionFailed),
                                    )
                                  }
                                  className="collection-card-back-btn icon-btn"
                                  style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                                >
                                  <Pin size={14} aria-hidden="true" />
                                </button>
                              </Tooltip>
                            ) : null}
                            <Tooltip label={copy.collection.sendToChatBtn}>
                              <button
                                type="button"
                                aria-label={copy.collection.sendToChatBtn}
                                onClick={() =>
                                  onCiteToChat({
                                    id: `lib:${item.id}`,
                                    kind: 'library',
                                    title: cardDisplayTitle,
                                    library_item_id: item.id,
                                    ...(itemExcerpt ? { content: itemExcerpt } : {}),
                                  })
                                }
                                className="collection-card-back-btn icon-btn"
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                              >
                                <CornerUpRight size={14} aria-hidden="true" />
                              </button>
                            </Tooltip>
                            <Tooltip label={copy.collection.downloadLabel}>
                              <a
                                href={rawItemUrl}
                                download={item.title}
                                aria-label={copy.collection.downloadLabel}
                                className="collection-card-back-btn icon-btn"
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                              >
                                <Download size={14} weight="regular" aria-hidden="true" />
                              </a>
                            </Tooltip>
                            <Tooltip label={copy.branchDelete}>
                              <button
                                type="button"
                                aria-label={copy.branchDelete}
                                onClick={() =>
                                  setDeleteTarget({ kind: 'item', id: item.id, mode: 'trash' })
                                }
                                className="collection-card-back-btn icon-btn"
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30 }}
                              >
                                <AnimatedTrash size={15} weight="regular" />
                              </button>
                            </Tooltip>
                          </div>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => runCalmViewTransition(() => setSelectedItemId(item.id))}
                            className="h-[30px] min-h-[30px] rounded-full px-3 text-xs shrink-0 whitespace-nowrap"
                          >
                            {copy.collection.openBtn}
                          </Button>
                        </div>
                      </div>
                    );

                    return (
                      <BlurFade
                        key={item.id}
                        delay={Math.min((filteredBoards.length + iIdx) * 0.03, 0.32)}
                        className={viewMode === 'grid' ? 'h-[252px] w-full' : 'w-full'}
                      >
                        {viewMode === 'grid' ? (
                          <FlipCard
                            flipped={isItemFlipped}
                            radius={20}
                            front={itemCardFront}
                            back={itemCardBack}
                          />
                        ) : (
                          itemCardFront
                        )}
                      </BlurFade>
                    );
                  })}
                </BentoGrid>
              )}
            </div>
          )}
        </div>
        {sharedDialogs}
      </section>
      <div className="workspace-top-scrim" aria-hidden="true" />
      <SwipeToast
        key={pendingPermanentDelete?.nonce ?? 'none'}
        open={pendingPermanentDelete !== null}
        duration={5000}
        title={
          pendingPermanentDelete
            ? `${copy.collection.permanentDeletePrefix}${pendingPermanentDelete.title}`
            : ''
        }
        actionLabel={pendingPermanentDelete ? copy.collection.undoBtn : undefined}
        closeLabel={copy.common.closeAriaLabel}
        onAction={() => {
          const cur = pendingPermanentDelete;
          if (!cur) return;
          if (pendingPermanentRef.current?.nonce === cur.nonce) {
            pendingPermanentRef.current = null;
          }
          setPendingPermanentDelete(null);
        }}
        onClose={() => {
          const cur = pendingPermanentDelete;
          if (!cur) return;
          flushPendingPermanentDelete(cur.nonce);
        }}
      />
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ThemeId } from '@ailora/design-tokens';
import { MICRO_CARD_SANDBOX } from '@ailora/protocol';
import { buildSandboxedBoardDocument } from '../../lib/board-bridge.js';
import type { CopyBundle } from '../../lib/i18n.js';
import type { BoardRecord, LibraryItemRecord, LocaleCode } from '../../lib/types.js';
import { useViewportPreviewGate } from '../../lib/viewport-preview-queue.js';
import { BundlePreviewFrame } from '../BundlePreviewFrame.js';
import { SandboxedHtmlFrame } from '../SandboxedHtmlFrame.js';
import type { classifyLibraryItem } from '../collection-helpers.js';
import { AnimatedPlay as Play } from '../motion/icons/index.js';
import { RefineFrame, type RefineFrameStatus } from '../reactbits/RefineFrame.js';
import {
  loadCollectionOfficePreviewText,
  loadCollectionPreviewHtml,
  pickEditorialCover,
} from './collection-preview-cache.js';

export function CollectionBoardLiveCover({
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
  const { ref, allowed, markSettled } = useViewportPreviewGate(priorityIndex);
  const [fetchedHtml, setFetchedHtml] = useState<string>('');
  const [fetchDone, setFetchDone] = useState(false);
  const entryId = board.entry_library_item_id ?? null;

  useEffect(() => {
    if (!allowed) return;
    if (isBundle || initialHtml.trim() || !entryId) {
      markSettled();
      return;
    }
    let active = true;
    void loadCollectionPreviewHtml(entryId, board.updated_at).then((raw) => {
      if (!active) return;
      setFetchedHtml(raw.trim() ? raw : '');
      setFetchDone(true);
      markSettled();
    });
    return () => {
      active = false;
    };
  }, [allowed, board.updated_at, entryId, initialHtml, isBundle, markSettled]);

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

export function CollectionItemLiveCover({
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
  const { ref, allowed, markSettled } = useViewportPreviewGate(priorityIndex);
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
  const posterVersion = item.content_hash?.trim();
  const posterUrl = `/api/library/${encodeURIComponent(item.id)}/poster${
    posterVersion ? `?v=${encodeURIComponent(posterVersion)}` : ''
  }`;

  useEffect(() => {
    setMediaReady(false);
    setMediaError(false);
  }, [item.content_hash, item.id, kind]);

  useEffect(() => {
    if (!allowed) return;
    if (!isTextLike) {
      if (kind !== 'image' && kind !== 'video') {
        markSettled();
      }
      return;
    }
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
      markSettled();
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
    markSettled,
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
            onLoad={() => {
              setMediaReady(true);
              markSettled();
            }}
            onError={() => {
              setMediaError(true);
              markSettled();
            }}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        ) : allowed && kind === 'video' ? (
          <div className="relative h-full w-full bg-[var(--ailora-surface-subtle)] flex items-center justify-center overflow-hidden">
            {!mediaError ? (
              <img
                src={posterUrl}
                alt={item.title}
                loading="lazy"
                decoding="async"
                onLoad={() => {
                  setMediaReady(true);
                  markSettled();
                }}
                onError={() => {
                  setMediaError(true);
                  markSettled();
                }}
                className="pointer-events-none absolute inset-0 h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
              />
            ) : (
              <img
                src={pickEditorialCover(item.id)}
                alt=""
                loading="lazy"
                decoding="async"
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 h-full w-full ailora-ink-art ailora-cover-bleed"
              />
            )}
            <span
              className="relative z-[2] inline-flex h-10 w-10 items-center justify-center rounded-full backdrop-blur-md shadow-lifted"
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

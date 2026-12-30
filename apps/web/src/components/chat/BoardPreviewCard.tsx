import { Suspense, lazy, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClientContext, useQuery, type QueryClient } from '@tanstack/react-query';
import type { ThemeId } from '@ailora/design-tokens';
import { MICRO_CARD_SANDBOX } from '@ailora/protocol';
import { CardBody, CardContainer, CardItem } from '../aceternity/3d-card.js';
import {
  AnimatedBadgeAlert as AlertCircle,
  AnimatedExternalLink as ExternalLink,
} from '../motion/icons/index.js';
import { SandboxedHtmlFrame } from '../SandboxedHtmlFrame.js';
import { ailoraApi } from '../../lib/api.js';
import { buildSandboxedBoardDocument } from '../../lib/board-bridge.js';
import { getCopy } from '../../lib/i18n.js';
import { createAiloraQueryClient } from '../../lib/query-client.js';
import type { ContentBlock, LocaleCode } from '../../lib/types.js';
import { boardsListQueryOptions } from '../../queries/index.js';

const BundlePreviewFrame = lazy(() =>
  import('../BundlePreviewFrame.js').then((module) => ({ default: module.BundlePreviewFrame })),
);

let fallbackPreviewQueryClient: QueryClient | null = null;

function getFallbackPreviewQueryClient(): QueryClient {
  if (!fallbackPreviewQueryClient) {
    fallbackPreviewQueryClient = createAiloraQueryClient();
  }
  return fallbackPreviewQueryClient;
}

/** Test/account-switch reset for standalone fallback board-preview cache. */
export function resetBoardPreviewCache(): void {
  fallbackPreviewQueryClient?.clear();
  fallbackPreviewQueryClient = null;
}

export interface BoardPreviewCardProps {
  readonly block: Extract<ContentBlock, { type: 'board_preview' }>;
  readonly locale: LocaleCode;
  readonly onOpenBoard?: ((boardId: string) => void) | undefined;
}

export function BoardPreviewCard({ block, locale, onOpenBoard }: BoardPreviewCardProps) {
  const copy = getCopy(locale);
  const isBundle = block.presentation_surface === 'app_bundle';
  const contextQueryClient = useContext(QueryClientContext);
  const queryClient = contextQueryClient ?? getFallbackPreviewQueryClient();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState<boolean>(() => typeof IntersectionObserver !== 'function');
  const [fetchedPreview, setFetchedPreview] = useState<{
    readonly libId: string;
    readonly html: string;
  } | null>(null);

  useEffect(() => {
    if (inView) return;
    if (typeof IntersectionObserver !== 'function') {
      setInView(true);
      return;
    }
    const el = cardRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '240px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [inView]);

  const needsBoardsLookup = !isBundle || !block.library_item_id;
  const boardsQuery = useQuery(
    {
      ...boardsListQueryOptions(),
      enabled: inView && needsBoardsLookup,
    },
    queryClient,
  );

  const matchedBoard = useMemo(
    () => boardsQuery.data?.items.find((item) => item.id === block.board_id),
    [boardsQuery.data, block.board_id],
  );

  const inlineConfigHtml = useMemo(() => {
    if (isBundle || !matchedBoard?.config_json) return '';
    try {
      const parsed = JSON.parse(matchedBoard.config_json) as { html?: unknown };
      return typeof parsed.html === 'string' && parsed.html.trim() ? parsed.html : '';
    } catch {
      return '';
    }
  }, [isBundle, matchedBoard]);

  const resolvedLibId = block.library_item_id ?? matchedBoard?.entry_library_item_id ?? null;
  const boardsLookupSettled = !needsBoardsLookup || boardsQuery.isSuccess || boardsQuery.isError;

  useEffect(() => {
    if (!inView || isBundle || inlineConfigHtml || !boardsLookupSettled || !resolvedLibId) {
      return;
    }
    let active = true;
    void ailoraApi
      .getLibraryRawText(resolvedLibId)
      .then((raw) => {
        if (active && raw.trim()) {
          setFetchedPreview({ libId: resolvedLibId, html: raw });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [boardsLookupSettled, inView, inlineConfigHtml, isBundle, resolvedLibId]);

  const fetchedPreviewHtml =
    fetchedPreview && fetchedPreview.libId === resolvedLibId ? fetchedPreview.html : null;
  const previewHtml = !isBundle ? inlineConfigHtml || fetchedPreviewHtml : null;

  const pendingCheck = block.acceptance_status === 'env_unavailable';
  const previewSrcDoc =
    inView && previewHtml
      ? buildSandboxedBoardDocument(
          block.board_id,
          block.title,
          previewHtml,
          ((typeof document !== 'undefined' && document.documentElement.dataset['theme']) as
            ThemeId | undefined) ?? 'cotton-paper',
          {},
          [],
          { preview: true },
        )
      : '';

  return (
    <CardContainer containerClassName="board-preview-3d-shell">
      <CardBody className="relative">
        <div
          ref={cardRef}
          className="deliverable-doc-card board-preview-card"
          role="button"
          tabIndex={0}
          aria-label={`${copy.chat.openApp} ${block.title}${pendingCheck ? ` · ${copy.chat.pendingCheckBadge}` : ''}`}
          onClick={() => onOpenBoard?.(block.board_id)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onOpenBoard?.(block.board_id);
            }
          }}
        >
          <span className="board-preview-thumb" aria-hidden="true">
            {inView && isBundle && resolvedLibId ? (
              <Suspense
                fallback={<span className="board-preview-placeholder" aria-hidden="true" />}
              >
                <BundlePreviewFrame
                  libraryItemId={resolvedLibId}
                  title={block.title}
                  copy={copy}
                  frameClassName="board-preview-frame"
                  tabIndex={-1}
                  showNotice={false}
                />
              </Suspense>
            ) : inView && previewHtml ? (
              <SandboxedHtmlFrame
                title=""
                html={previewSrcDoc}
                sandbox={MICRO_CARD_SANDBOX}
                tabIndex={-1}
                loading="lazy"
                scrolling="no"
                className="board-preview-frame"
              />
            ) : (
              <span className="board-preview-placeholder">
                <span className="ailora-serif text-sm opacity-75">{block.title}</span>
              </span>
            )}
          </span>
        </div>
        {pendingCheck ? (
          <CardItem
            translateZ={36}
            className="pointer-events-none"
            style={{ position: 'absolute', left: 10, top: 10, zIndex: 10 }}
          >
            <span
              className="board-preview-pending"
              style={{
                margin: 0,
                borderRadius: 999,
                background: 'color-mix(in srgb, var(--ailora-surface-elevated) 92%, transparent)',
                backdropFilter: 'blur(8px)',
              }}
            >
              <AlertCircle size={13} aria-hidden="true" />
              <span>{copy.chat.pendingCheckBadge}</span>
            </span>
          </CardItem>
        ) : null}
        <CardItem translateZ={48} className="board-preview-open-pill" aria-hidden="true">
          <span>{copy.chat.openApp}</span>
          <ExternalLink size={13} className="shrink-0" />
        </CardItem>
      </CardBody>
    </CardContainer>
  );
}

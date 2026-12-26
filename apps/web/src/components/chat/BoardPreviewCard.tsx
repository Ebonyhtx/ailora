import { Suspense, lazy, useEffect, useState } from 'react';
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
import type { ContentBlock, LocaleCode } from '../../lib/types.js';

const BundlePreviewFrame = lazy(() =>
  import('../BundlePreviewFrame.js').then((module) => ({ default: module.BundlePreviewFrame })),
);

type BoardListResult = Awaited<ReturnType<typeof ailoraApi.listBoards>>;
let previewBoardsCache: { readonly at: number; readonly promise: Promise<BoardListResult> } | null =
  null;

/** Test/account-switch reset for the short-lived shared board-identity lookup. */
export function resetBoardPreviewCache(): void {
  previewBoardsCache = null;
}

function loadBoardsForPreview(): Promise<BoardListResult> {
  const now = Date.now();
  if (!previewBoardsCache || now - previewBoardsCache.at > 2000) {
    const promise = ailoraApi.listBoards();
    previewBoardsCache = { at: now, promise };
    promise.catch(() => {
      if (previewBoardsCache?.promise === promise) previewBoardsCache = null;
    });
  }
  return previewBoardsCache.promise;
}

export interface BoardPreviewCardProps {
  readonly block: Extract<ContentBlock, { type: 'board_preview' }>;
  readonly locale: LocaleCode;
  readonly onOpenBoard?: ((boardId: string) => void) | undefined;
}

export function BoardPreviewCard({ block, locale, onOpenBoard }: BoardPreviewCardProps) {
  const copy = getCopy(locale);
  const isBundle = block.presentation_surface === 'app_bundle';
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [resolvedLibId, setResolvedLibId] = useState<string | null>(block.library_item_id ?? null);

  useEffect(() => {
    let active = true;
    const loadPreview = async () => {
      let libId = block.library_item_id;
      let inlineConfigHtml = '';
      try {
        const boards = await loadBoardsForPreview();
        const board = boards.items.find((item) => item.id === block.board_id);
        if (board) {
          libId = libId ?? board.entry_library_item_id ?? undefined;
          try {
            const parsed = JSON.parse(board.config_json) as { html?: unknown };
            if (typeof parsed.html === 'string' && parsed.html.trim()) {
              inlineConfigHtml = parsed.html;
            }
          } catch {
            // ignore invalid config_json
          }
        }
      } catch {
        libId = libId ?? undefined;
      }
      if (!isBundle && inlineConfigHtml) {
        if (active) setPreviewHtml(inlineConfigHtml);
        if (libId && active) setResolvedLibId(libId);
        return;
      }
      if (!libId) return;
      if (active) setResolvedLibId(libId);
      if (isBundle) return;
      const raw = await ailoraApi.getLibraryRawText(libId);
      if (active && raw.trim()) setPreviewHtml(raw);
    };
    void loadPreview().catch(() => undefined);
    return () => {
      active = false;
    };
  }, [block.board_id, block.library_item_id, isBundle]);

  const pendingCheck = block.acceptance_status === 'env_unavailable';
  const previewSrcDoc = previewHtml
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
            {isBundle && resolvedLibId ? (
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
            ) : previewHtml ? (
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

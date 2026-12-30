import { useEffect, useRef, useState } from 'react';
import {
  Code as Code2,
  CornerUpRight,
  Ellipsis,
  History,
  PanelRight,
  Pin,
  PinOff,
} from 'lucide-react';
import { MICRO_CARD_SANDBOX, type AppDeclaredAction } from '@ailora/protocol';
import type { CopyBundle } from '../../lib/i18n.js';
import type {
  BoardConfig,
  BoardRecord,
  ComposerContextRef,
  LibraryItemRecord,
} from '../../lib/types.js';
import { BundlePreviewFrame } from '../BundlePreviewFrame.js';
import { SandboxedHtmlFrame } from '../SandboxedHtmlFrame.js';
import { formatDisplayTitle } from '../collection-helpers.js';
import {
  AnimatedSparkle,
  AnimatedTrash,
  AnimatedArrowLeft as ArrowLeft,
  AnimatedDownload as Download,
  AnimatedMaximize2 as Maximize2,
  AnimatedPencil as Pencil,
} from '../motion/icons/index.js';
import { Tooltip } from '../ui/Tooltip.js';
import {
  isRevisionHistoryEligibleItem,
  type CollectionDeleteTarget,
} from './collection-preview-cache.js';

export interface ImmersiveAppStageProps {
  readonly copy: CopyBundle;
  readonly docked: boolean;
  readonly allowDockSplit: boolean;
  readonly surfaceRef: React.RefObject<HTMLElement | null>;
  readonly iframeRef: React.RefObject<HTMLIFrameElement | null>;
  readonly surfaceDragHandlers: {
    readonly onDragEnter: (e: React.DragEvent<HTMLElement>) => void;
    readonly onDragOver: (e: React.DragEvent<HTMLElement>) => void;
    readonly onDragLeave: () => void;
    readonly onDrop: (e: React.DragEvent<HTMLElement>) => void;
  };
  readonly dragOverOverlay: React.ReactNode;
  readonly sharedDialogs: React.ReactNode;
  readonly activeHeaderTitle: string;
  readonly activeBoard: BoardRecord | null;
  readonly activeBoardCfg: BoardConfig | null;
  readonly activeBoardIsBundle: boolean;
  readonly stableBoardSrcDoc: string;
  readonly activeBoardActions: readonly AppDeclaredAction[];
  readonly pendingBoardAction: AppDeclaredAction | null;
  readonly busyBoardActionId: string | null;
  readonly boardActionNotice: string | null;
  readonly activeItem: LibraryItemRecord | null;
  readonly htmlItemReady: boolean;
  readonly htmlFrameVersion: number;
  readonly htmlItemSrcDoc: string;
  readonly rawText: string;
  readonly promotingBoard: boolean;
  readonly actionError: string | null;
  readonly renamingDetail: boolean;
  readonly detailTitleDraft: string;
  readonly savingTitle: boolean;
  readonly savingTitleRef: React.RefObject<boolean>;
  readonly renameError: string | null;
  readonly onExitImmersive: () => void;
  readonly onToggleDock: () => void;
  readonly onEditAppInChat?: ((title: string) => void) | undefined;
  readonly onCiteToChat: (seed: string | ComposerContextRef) => void;
  readonly onToggleBoardPin: (board: BoardRecord) => void;
  readonly onPromoteLibraryItem?: ((itemId: string) => void) | undefined;
  readonly onOpenHistory: () => void;
  readonly onSwitchHtmlToSource: () => void;
  readonly onRequestDelete: (target: CollectionDeleteTarget) => void;
  readonly onStartRename: (initialTitle: string) => void;
  readonly onChangeDetailTitleDraft: (next: string) => void;
  readonly onClearRenameError: () => void;
  readonly onCancelRename: () => void;
  readonly onSubmitRename: (e: React.FormEvent, onSuccess?: () => void) => Promise<void>;
  readonly onRequestBoardAction: (
    action: AppDeclaredAction,
    skipConfirm?: boolean,
  ) => Promise<boolean>;
  readonly onCancelPendingBoardAction: () => void;
  readonly onConfirmPendingBoardAction: (action: AppDeclaredAction) => void;
}

export function ImmersiveAppStage({
  copy,
  docked,
  allowDockSplit,
  surfaceRef,
  iframeRef,
  surfaceDragHandlers,
  dragOverOverlay,
  sharedDialogs,
  activeHeaderTitle,
  activeBoard,
  activeBoardCfg,
  activeBoardIsBundle,
  stableBoardSrcDoc,
  activeBoardActions,
  pendingBoardAction,
  busyBoardActionId,
  boardActionNotice,
  activeItem,
  htmlItemReady,
  htmlFrameVersion,
  htmlItemSrcDoc,
  rawText,
  promotingBoard,
  actionError,
  renamingDetail,
  detailTitleDraft,
  savingTitle,
  savingTitleRef,
  renameError,
  onExitImmersive,
  onToggleDock,
  onEditAppInChat,
  onCiteToChat,
  onToggleBoardPin,
  onPromoteLibraryItem,
  onOpenHistory,
  onSwitchHtmlToSource,
  onRequestDelete,
  onStartRename,
  onChangeDetailTitleDraft,
  onClearRenameError,
  onCancelRename,
  onSubmitRename,
  onRequestBoardAction,
  onCancelPendingBoardAction,
  onConfirmPendingBoardAction,
}: ImmersiveAppStageProps) {
  const [immersiveMenuOpen, setImmersiveMenuOpen] = useState(false);
  const immersiveMenuRef = useRef<HTMLDivElement | null>(null);
  const immersiveOverflowBtnRef = useRef<HTMLButtonElement | null>(null);
  const immersiveRenameRef = useRef<HTMLDivElement | null>(null);

  const activeBoardId = activeBoard?.id ?? null;
  const activeItemId = activeItem?.id ?? null;

  useEffect(() => {
    setImmersiveMenuOpen(false);
  }, [activeBoardId, activeItemId]);

  useEffect(() => {
    if (!renamingDetail) return;
    const onPointerDown = (event: PointerEvent) => {
      if (savingTitleRef.current) return;
      if (
        immersiveRenameRef.current &&
        event.target instanceof Node &&
        !immersiveRenameRef.current.contains(event.target)
      ) {
        onCancelRename();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      if (!savingTitleRef.current) {
        onCancelRename();
        immersiveOverflowBtnRef.current?.focus();
      }
    };
    const onWindowBlur = () => {
      if (savingTitleRef.current) return;
      onCancelRename();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [onCancelRename, renamingDetail, savingTitleRef]);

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
              onClick={onExitImmersive}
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
                  onCancelRename();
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
                          onStartRename(activeBoard.title);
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
                          onToggleBoardPin(activeBoard);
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
                          onRequestDelete({ kind: 'board', id: activeBoard.id, mode: 'trash' });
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
                          onStartRename(activeItem.title);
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
                            title: formatDisplayTitle(activeItem.title, copy, activeItem.mime_type),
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
                      {onPromoteLibraryItem && activeItem.presentation_surface !== 'app_bundle' ? (
                        <button
                          type="button"
                          role="menuitem"
                          disabled={promotingBoard}
                          onClick={() => {
                            setImmersiveMenuOpen(false);
                            onPromoteLibraryItem(activeItem.id);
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
                            onOpenHistory();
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
                            onSwitchHtmlToSource();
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
                          onRequestDelete({ kind: 'item', id: activeItem.id, mode: 'trash' });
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
                  onCancelRename();
                  immersiveOverflowBtnRef.current?.focus();
                }
              }
            }}
            className="immersive-rename-popover"
          >
            <form
              onSubmit={(e) =>
                void onSubmitRename(e, () => immersiveOverflowBtnRef.current?.focus())
              }
              className="immersive-rename-form"
            >
              <input
                type="text"
                value={detailTitleDraft}
                disabled={savingTitle}
                aria-label={copy.fieldTitleLabel}
                placeholder={copy.fieldTitleLabel}
                onChange={(e) => {
                  onChangeDetailTitleDraft(e.target.value);
                  if (renameError) onClearRenameError();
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
                    onCancelRename();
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
                    onClick={() => void onRequestBoardAction(action)}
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
                    onClick={onCancelPendingBoardAction}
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
                    onClick={() => onConfirmPendingBoardAction(pendingBoardAction)}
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

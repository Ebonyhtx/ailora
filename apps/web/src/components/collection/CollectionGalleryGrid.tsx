import { useState } from 'react';
import {
  CornerUpRight,
  FileSpreadsheet,
  Film,
  Image as ImageIcon,
  Music,
  Pin,
  PinOff,
  Presentation,
  RotateCw,
} from 'lucide-react';
import type { ThemeId } from '@ailora/design-tokens';
import type { CopyBundle } from '../../lib/i18n.js';
import { useAiloraMotion } from '../../lib/motion-runtime.js';
import type {
  BoardRecord,
  ComposerContextRef,
  LibraryItemRecord,
  LocaleCode,
  TrashListPayload,
} from '../../lib/types.js';
import { CollectionTrashGrid } from '../CollectionTrashGrid.js';
import { DeviceFileTree } from '../DeviceFileTree.js';
import { BentoGrid } from '../aceternity/bento-grid.js';
import {
  classifyLibraryItem,
  extractBoardCardPreview,
  formatCollectionDate,
  formatDisplayTitle,
  formatLibraryBytes,
  parseBoardConfig,
  resolveBoardAccentTone,
  resolveItemFormatBadge,
} from '../collection-helpers.js';
import { BlurFade } from '../magicui/blur-fade.js';
import {
  AnimatedFileCog,
  AnimatedFileText,
  AnimatedTrash,
  AnimatedArrowDown as ArrowDown,
  AnimatedArrowUp as ArrowUp,
  AnimatedCheck as Check,
  AnimatedDownload as Download,
  AnimatedFileCog as FileCode2,
  AnimatedFileText as FileText,
  AnimatedLayoutGrid as LayoutGrid,
  AnimatedPencil as Pencil,
  AnimatedRotateCcw as RotateCcw,
} from '../motion/icons/index.js';
import { FlipCard } from '../reactbits/FlipCard.js';
import { Button } from '../ui/button.js';
import { Tooltip } from '../ui/Tooltip.js';
import { CollectionBoardLiveCover, CollectionItemLiveCover } from './CollectionLiveCovers.js';
import type { CollectionDeleteTarget } from './collection-preview-cache.js';

export interface CollectionBulkSelectionBarProps {
  readonly copy: CopyBundle;
  readonly viewingTrash: boolean;
  readonly allVisibleSelected: boolean;
  readonly selectedCount: number;
  readonly bulkBusy: boolean;
  readonly confirmBulkDelete: boolean;
  readonly bulkError: string | null;
  readonly canBulkTrash: boolean;
  readonly canBulkRestore: boolean;
  readonly canBulkPermanentDelete: boolean;
  readonly onToggleSelectAll: () => void;
  readonly onSetConfirmBulkDelete: (open: boolean) => void;
  readonly onRunBulkAction: (action: 'trash' | 'restore' | 'permanent_delete') => Promise<void>;
  readonly onExitSelectMode: () => void;
}

export function CollectionBulkSelectionBar({
  copy,
  viewingTrash,
  allVisibleSelected,
  selectedCount,
  bulkBusy,
  confirmBulkDelete,
  bulkError,
  canBulkTrash,
  canBulkRestore,
  canBulkPermanentDelete,
  onToggleSelectAll,
  onSetConfirmBulkDelete,
  onRunBulkAction,
  onExitSelectMode,
}: CollectionBulkSelectionBarProps) {
  return (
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
          onClick={onToggleSelectAll}
          className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
          style={{
            background: 'var(--ailora-surface-elevated)',
            color: 'var(--ailora-text-primary)',
          }}
        >
          {allVisibleSelected ? copy.collectionClearSelectionBtn : copy.collectionSelectAllBtn}
        </button>
        <span className="text-xs tabular-nums" style={{ color: 'var(--ailora-text-muted)' }}>
          {copy.collectionSelectedPrefix} {selectedCount}
        </span>
        {bulkError ? (
          <span role="alert" className="text-xs" style={{ color: 'var(--ailora-accent-danger)' }}>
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
              onClick={() => onSetConfirmBulkDelete(false)}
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
              onClick={() => void onRunBulkAction('permanent_delete')}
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
              disabled={bulkBusy || selectedCount === 0 || !canBulkRestore}
              onClick={() => void onRunBulkAction('restore')}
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
              disabled={bulkBusy || selectedCount === 0 || !canBulkPermanentDelete}
              onClick={() => onSetConfirmBulkDelete(true)}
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
            disabled={bulkBusy || selectedCount === 0 || !canBulkTrash}
            onClick={() => void onRunBulkAction('trash')}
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
            onClick={onExitSelectMode}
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
  );
}

export interface CollectionGalleryGridProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly resolvedTheme: ThemeId;
  readonly viewMode: 'grid' | 'list';
  readonly selectMode: boolean;
  readonly viewingTrash: boolean;
  readonly viewingFilesTree: boolean;
  readonly trash: TrashListPayload | null;
  readonly trashCount: number;
  readonly pendingPermanentDelete: {
    readonly kind: 'board' | 'item';
    readonly id: string;
  } | null;
  readonly selectedBoardIds: readonly string[];
  readonly selectedItemIds: readonly string[];
  readonly trashBusyId: string | null;
  readonly allBoards: readonly BoardRecord[];
  readonly filteredBoards: readonly BoardRecord[];
  readonly filteredItems: readonly LibraryItemRecord[];
  readonly libraryItems: readonly LibraryItemRecord[];
  readonly filesFocusTarget: {
    readonly path?: string | undefined;
    readonly nonce: number;
  } | null;
  readonly onOpenBoard: (boardId: string) => void;
  readonly onOpenItem: (item: LibraryItemRecord) => void;
  readonly onToggleBoardSelected: (id: string) => void;
  readonly onToggleItemSelected: (id: string) => void;
  readonly onTrashAction: (id: string, action: (id: string) => Promise<void>) => Promise<void>;
  readonly onRestoreBoard?: ((id: string) => Promise<void>) | undefined;
  readonly onRestoreLibraryItem?: ((id: string) => Promise<void>) | undefined;
  readonly canPermanentDeleteBoard: boolean;
  readonly canPermanentDeleteLibraryItem: boolean;
  readonly onPatchBoardTitle: (boardId: string, title: string) => void;
  readonly onToggleBoardPin: (board: BoardRecord) => void;
  readonly onReorderBoards: (orderedIds: readonly string[]) => Promise<void>;
  readonly onPromoteLibraryToBoard?: ((itemId: string) => void) | undefined;
  readonly onCiteToChat: (seed: string | ComposerContextRef) => void;
  readonly onRequestDelete: (target: CollectionDeleteTarget) => void;
  readonly onSetActionError: (msg: string | null) => void;
}

export function CollectionGalleryGrid({
  copy,
  locale,
  timezone,
  resolvedTheme,
  viewMode,
  selectMode,
  viewingTrash,
  viewingFilesTree,
  trash,
  trashCount,
  pendingPermanentDelete,
  selectedBoardIds,
  selectedItemIds,
  trashBusyId,
  allBoards,
  filteredBoards,
  filteredItems,
  libraryItems,
  filesFocusTarget,
  onOpenBoard,
  onOpenItem,
  onToggleBoardSelected,
  onToggleItemSelected,
  onTrashAction,
  onRestoreBoard,
  onRestoreLibraryItem,
  canPermanentDeleteBoard,
  canPermanentDeleteLibraryItem,
  onPatchBoardTitle,
  onToggleBoardPin,
  onReorderBoards,
  onPromoteLibraryToBoard,
  onCiteToChat,
  onRequestDelete,
  onSetActionError,
}: CollectionGalleryGridProps) {
  const { reduced } = useAiloraMotion();
  const isDarkTheme = resolvedTheme === 'midnight-study' || resolvedTheme === 'ink-slate';
  const [ambientVideoError, setAmbientVideoError] = useState(false);
  const [flippedBoardIds, setFlippedBoardIds] = useState<Record<string, boolean>>({});
  const [flippedItemIds, setFlippedItemIds] = useState<Record<string, boolean>>({});
  const [itemSnippets, setItemSnippets] = useState<Record<string, string>>({});
  const [renamingBoardId, setRenamingBoardId] = useState<string | null>(null);
  const [renameBoardTitle, setRenameBoardTitle] = useState('');

  const handleMoveBoard = async (boardId: string, delta: -1 | 1) => {
    const idx = allBoards.findIndex((b) => b.id === boardId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= allBoards.length) return;
    const copyIds = allBoards.map((b) => b.id);
    const [moved] = copyIds.splice(idx, 1);
    if (!moved) return;
    copyIds.splice(targetIdx, 0, moved);
    onSetActionError(null);
    try {
      await onReorderBoards(copyIds);
    } catch {
      onSetActionError(copy.collectionActionFailed);
    }
  };

  if (viewingTrash) {
    return (
      <CollectionTrashGrid
        copy={copy}
        trash={trash}
        trashCount={trashCount}
        hiddenBoardId={pendingPermanentDelete?.kind === 'board' ? pendingPermanentDelete.id : null}
        hiddenItemId={pendingPermanentDelete?.kind === 'item' ? pendingPermanentDelete.id : null}
        selectMode={selectMode}
        selectedBoardIds={selectedBoardIds}
        selectedItemIds={selectedItemIds}
        trashBusyId={trashBusyId}
        onToggleBoardSelected={onToggleBoardSelected}
        onToggleItemSelected={onToggleItemSelected}
        onTrashAction={onTrashAction}
        onRestoreBoard={onRestoreBoard}
        onRestoreLibraryItem={onRestoreLibraryItem}
        canRestoreBoard={Boolean(onRestoreBoard)}
        canRestoreLibraryItem={Boolean(onRestoreLibraryItem)}
        canPermanentDeleteBoard={canPermanentDeleteBoard}
        canPermanentDeleteLibraryItem={canPermanentDeleteLibraryItem}
        onRequestPermanentDelete={(target) => onRequestDelete({ ...target, mode: 'permanent' })}
      />
    );
  }

  if (viewingFilesTree) {
    return (
      <DeviceFileTree
        copy={copy}
        locale={locale}
        onCiteFile={onCiteToChat}
        focusTarget={filesFocusTarget}
      />
    );
  }

  return (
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
                  if (selectMode) onToggleBoardSelected(board.id);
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
                        onPatchBoardTitle(board.id, next);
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
                        onToggleBoardSelected(board.id);
                      } else {
                        onOpenBoard(board.id);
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
                        onToggleBoardSelected(board.id);
                      } else {
                        onOpenBoard(board.id);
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
                    <span className="text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                      {selected
                        ? copy.collection.selectedStateLabel
                        : copy.collection.tapToSelectLabel}
                    </span>
                    <button
                      type="button"
                      aria-label={copy.collectionSelectedPrefix}
                      aria-pressed={selected}
                      onClick={() => onToggleBoardSelected(board.id)}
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
                      {selected ? <Check size={14} weight="fill" aria-hidden="true" /> : null}
                    </button>
                  </div>
                ) : viewMode === 'list' ? (
                  <div className="collection-card-actions flex items-center pt-0.5 shrink-0 gap-0.5">
                    <Tooltip label={isPinned ? copy.moveToCollection : copy.pinToRibbon}>
                      <button
                        type="button"
                        aria-label={isPinned ? copy.moveToCollection : copy.pinToRibbon}
                        onClick={() => onToggleBoardPin(board)}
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
                          onRequestDelete({ kind: 'board', id: board.id, mode: 'trash' })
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
                    <div className="ailora-serif text-base font-medium truncate">{board.title}</div>
                    <button
                      type="button"
                      aria-label={copy.collection.flipBack}
                      onClick={() => setFlippedBoardIds((prev) => ({ ...prev, [board.id]: false }))}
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
                        onClick={() => onToggleBoardPin(board)}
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
                          onRequestDelete({ kind: 'board', id: board.id, mode: 'trash' })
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
                    onClick={() => onOpenBoard(board.id)}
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
                  <FlipCard flipped={isFlipped} radius={20} front={cardFront} back={cardBack} />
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
            const itemMetaText = [formatBadge, bytesLabel, dateLabel].filter(Boolean).join(' · ');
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
                  if (selectMode) onToggleItemSelected(item.id);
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
                        onToggleItemSelected(item.id);
                      } else {
                        onOpenItem(item);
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
                          return prev[item.id] === snippet ? prev : { ...prev, [item.id]: snippet };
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
                        onToggleItemSelected(item.id);
                      } else {
                        onOpenItem(item);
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
                            <span className="collection-item-tag">{copy.collection.fromChat}</span>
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
                    <span className="text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                      {selected
                        ? copy.collection.selectedStateLabel
                        : copy.collection.tapToSelectLabel}
                    </span>
                    <button
                      type="button"
                      aria-label={copy.collectionSelectedPrefix}
                      aria-pressed={selected}
                      onClick={() => onToggleItemSelected(item.id)}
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
                      {selected ? <Check size={14} weight="fill" aria-hidden="true" /> : null}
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
                            onClick={() => onPromoteLibraryToBoard(item.id)}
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
                            onRequestDelete({ kind: 'item', id: item.id, mode: 'trash' })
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
                      onClick={() => setFlippedItemIds((prev) => ({ ...prev, [item.id]: false }))}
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
                          onClick={() => onPromoteLibraryToBoard(item.id)}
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
                          onRequestDelete({ kind: 'item', id: item.id, mode: 'trash' })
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
                    onClick={() => onOpenItem(item)}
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
  );
}

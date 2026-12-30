import { useCallback, useEffect, useRef, useState } from 'react';
import { PanelRight } from 'lucide-react';
import { runCalmViewTransition } from '../lib/motion.js';
import type { BoardRecord } from '../lib/types.js';
import { useScrollProgress } from '../lib/use-scroll-progress.js';
import { CollectionHistoryDialog } from './CollectionHistoryDialog.js';
import { classifyLibraryItem, formatDisplayTitle } from './collection-helpers.js';
import {
  CollectionBrowseToolbar,
  CollectionDragUploadVeil,
  useCollectionDragUpload,
} from './collection/CollectionBrowseToolbar.js';
import {
  CollectionDetailHeaderActions,
  CollectionDetailTitleSlot,
} from './collection/CollectionDetailHeader.js';
import { CollectionDocumentReader } from './collection/CollectionDocumentReader.js';
import {
  CollectionBulkSelectionBar,
  CollectionGalleryGrid,
} from './collection/CollectionGalleryGrid.js';
import { ImmersiveAppStage } from './collection/ImmersiveAppStage.js';
import {
  isRevisionHistoryEligibleItem,
  resetCollectionPreviewCaches,
} from './collection/collection-preview-cache.js';
import type { CollectionWorkspaceProps } from './collection/collection-types.js';
import { useCollectionBoardBridge } from './collection/useCollectionBoardBridge.js';
import { useCollectionDocumentState } from './collection/useCollectionDocumentState.js';
import { useCollectionFiltersAndBulk } from './collection/useCollectionFiltersAndBulk.js';
import { useImmersiveStageTransition } from './collection/useImmersiveStageTransition.js';
import {
  AnimatedArrowLeft as ArrowLeft,
  AnimatedMaximize2 as Maximize2,
} from './motion/icons/index.js';
import { SwipeToast } from './reactbits/SwipeToast.js';
import { ConfirmDialog } from './ui/ConfirmDialog.js';
import { DeskSkeleton } from './ui/DeskSkeleton.js';
import { Tooltip } from './ui/Tooltip.js';

export { isRevisionHistoryEligibleItem, resetCollectionPreviewCaches };
export type { CollectionWorkspaceProps };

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
  const [viewingFilesTree, setViewingFilesTree] = useState(false);
  const [viewingTrash, setViewingTrash] = useState(false);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [filesFocusTarget, setFilesFocusTarget] = useState<{
    readonly path?: string | undefined;
    readonly nonce: number;
  } | null>(null);
  const [internalSelectedItemId, setInternalSelectedItemId] = useState<string | null>(null);
  const selectedItemId =
    externalSelectedItemId !== undefined ? externalSelectedItemId : internalSelectedItemId;
  const setSelectedItemId = useCallback(
    (nextId: string | null) => {
      setInternalSelectedItemId(nextId);
      onSelectItem?.(nextId);
    },
    [onSelectItem],
  );

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const surfaceRef = useRef<HTMLElement | null>(null);
  const splitPreviewRef = useRef<HTMLDivElement | null>(null);
  const { trackRef, barRef } = useScrollProgress(surfaceRef);
  const { dragOverUpload, surfaceDragHandlers } = useCollectionDragUpload(onUploadFile);

  const boardBridge = useCollectionBoardBridge({
    copy,
    resolvedTheme,
    boards,
    selectedBoardId,
    selectedItemId,
    iframeRef,
    onCiteToChat,
    onPatchBoard,
    onSetActionError: setActionError,
  });
  const { activeBoard, activeBoardId, activeBoardCfg } = boardBridge;

  const activeItem =
    selectedItemId && !activeBoard
      ? (libraryItems.find((i) => i.id === selectedItemId) ?? null)
      : null;

  const docState = useCollectionDocumentState({
    copy,
    resolvedTheme,
    activeBoard,
    hasActiveBoardCfg: Boolean(activeBoard && activeBoardCfg),
    activeItem,
    viewingTrash,
    viewingFilesTree,
    onUpdateLibraryItem,
    onLibraryItemSynced,
    onPatchBoardTitle: (boardId, title) => onPatchBoard(boardId, { title }),
    onPromoteLibraryToBoard,
    onSetActionError: setActionError,
  });
  const { isImmersiveAppStage, editingDoc, splitPreview, rawText } = docState;

  const { runScopedImmersiveTransition, handleImmersiveToggleDock } = useImmersiveStageTransition({
    isImmersiveAppStage,
    docked,
    onImmersiveStageChange,
    onToggleDock,
  });

  const filtersBulk = useCollectionFiltersAndBulk({
    copy,
    boards,
    libraryItems,
    goalRunIds,
    trash,
    viewingTrash,
    viewingFilesTree,
    activeBoardId,
    activeItemId: activeItem?.id ?? null,
    onClearSelectedItem: () => setSelectedItemId(null),
    onDeleteBoard,
    onDeleteLibraryItem,
    onPermanentDeleteBoard,
    onPermanentDeleteLibraryItem,
    onBulkTrash,
    onBulkRestore,
    onBulkPermanentDelete,
    onSetActionError: setActionError,
  });

  useEffect(() => {
    if (activeBoardId) {
      setViewingFilesTree(false);
      setViewingTrash(false);
      if (selectedBoardId) setSelectedItemId(null);
    }
  }, [activeBoardId, selectedBoardId, setSelectedItemId]);

  useEffect(() => {
    if (activeItem) {
      setViewingTrash(false);
      setViewingFilesTree(false);
    }
  }, [activeItem?.id]);

  useEffect(() => {
    if (!filesTreeRequest) return;
    onSelectBoard(null);
    setSelectedItemId(null);
    setViewingTrash(false);
    setConfirmEmptyTrash(false);
    filtersBulk.exitSelectMode();
    setViewingFilesTree(true);
    setFilesFocusTarget({
      ...(filesTreeRequest.path ? { path: filesTreeRequest.path } : {}),
      nonce: filesTreeRequest.nonce,
    });
  }, [filesTreeRequest?.nonce]);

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

  const handleToggleBoardPin = useCallback(
    (board: BoardRecord) => {
      const isPinned = board.pinned_to_rail === 1 && !board.archived_to_home_at;
      void onPatchBoard(board.id, {
        pinned_to_rail: !isPinned,
        archived_to_home_at: isPinned ? new Date().toISOString() : null,
      }).catch(() => setActionError(copy.collectionActionFailed));
    },
    [copy.collectionActionFailed, onPatchBoard],
  );

  const trashCount = (trash?.boards?.length ?? 0) + (trash?.library_items?.length ?? 0);
  const isViewingDetail = Boolean(activeBoard || activeItem || viewingFilesTree || viewingTrash);
  const hasEntityDetailHeader = Boolean(activeBoard || activeItem);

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
    ? `${activeBoardCfg?.app_mode === 'static' ? copy.collection.staticPage : copy.collection.interactiveApp} · ${
        activeBoard.pinned_to_rail === 1 && !activeBoard.archived_to_home_at
          ? copy.collection.subtitlePinned
          : copy.collection.subtitleArchived
      }`
    : activeItem
      ? activeItem.tags_json?.includes('chat_attachment')
        ? copy.collection.fromChat
        : null
      : viewingTrash
        ? copy.collectionTrashHint
        : null;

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

  const dragOverOverlay = (
    <CollectionDragUploadVeil active={dragOverUpload} hint={copy.collection.dropFilesHint} />
  );

  const sharedDialogs = (
    <>
      <ConfirmDialog
        open={filtersBulk.deleteTarget !== null}
        title={
          filtersBulk.deleteTarget?.mode === 'permanent'
            ? copy.confirmDeleteTitle
            : copy.confirmTrashTitle
        }
        body={
          filtersBulk.deleteTarget?.mode === 'permanent'
            ? copy.confirmDeleteBody
            : copy.confirmTrashBody
        }
        confirmLabel={
          filtersBulk.deleteTarget?.mode === 'permanent'
            ? copy.confirmDeleteConfirm
            : copy.collectionBulkTrashBtn
        }
        cancelLabel={copy.cancelAction}
        onCancel={() => filtersBulk.setDeleteTarget(null)}
        onConfirm={filtersBulk.confirmDeleteTarget}
      />
      <CollectionHistoryDialog
        open={docState.historyOpen}
        itemId={activeItem && isRevisionHistoryEligibleItem(activeItem) ? activeItem.id : null}
        itemTitle={activeItem ? activeItem.title : ''}
        itemContentHash={activeItem?.content_hash ?? null}
        copy={copy}
        locale={locale}
        timezone={timezone}
        onClose={() => docState.setHistoryOpen(false)}
        onRestored={docState.handleRestoredRevision}
      />
    </>
  );

  const exitDetailView = () => {
    onSelectBoard(null);
    setSelectedItemId(null);
    setViewingFilesTree(false);
    setViewingTrash(false);
    setConfirmEmptyTrash(false);
  };

  if (isImmersiveAppStage) {
    return (
      <ImmersiveAppStage
        copy={copy}
        docked={docked}
        allowDockSplit={allowDockSplit}
        surfaceRef={surfaceRef}
        iframeRef={iframeRef}
        surfaceDragHandlers={surfaceDragHandlers}
        dragOverOverlay={dragOverOverlay}
        sharedDialogs={sharedDialogs}
        activeHeaderTitle={activeHeaderTitle}
        activeBoard={activeBoard}
        activeBoardCfg={activeBoardCfg}
        activeBoardIsBundle={boardBridge.activeBoardIsBundle}
        stableBoardSrcDoc={boardBridge.stableBoardSrcDoc}
        activeBoardActions={boardBridge.activeBoardActions}
        pendingBoardAction={boardBridge.pendingBoardAction}
        busyBoardActionId={boardBridge.busyBoardActionId}
        boardActionNotice={boardBridge.boardActionNotice}
        activeItem={activeItem}
        htmlItemReady={docState.htmlItemReady}
        htmlFrameVersion={docState.htmlFrameVersion}
        htmlItemSrcDoc={docState.htmlItemSrcDoc}
        rawText={rawText}
        promotingBoard={docState.promotingBoard}
        actionError={actionError}
        renamingDetail={docState.renamingDetail}
        detailTitleDraft={docState.detailTitleDraft}
        savingTitle={docState.savingTitle}
        savingTitleRef={docState.savingTitleRef}
        renameError={docState.renameError}
        onExitImmersive={() => {
          if (docked) {
            exitDetailView();
            onToggleDock();
            return;
          }
          runScopedImmersiveTransition(exitDetailView);
        }}
        onToggleDock={handleImmersiveToggleDock}
        onEditAppInChat={onEditAppInChat}
        onCiteToChat={onCiteToChat}
        onToggleBoardPin={handleToggleBoardPin}
        onPromoteLibraryItem={docState.handlePromoteLibraryItem}
        onOpenHistory={() => docState.setHistoryOpen(true)}
        onSwitchHtmlToSource={() => docState.setHtmlViewMode('source')}
        onRequestDelete={filtersBulk.setDeleteTarget}
        onStartRename={docState.handleStartRename}
        onChangeDetailTitleDraft={docState.setDetailTitleDraft}
        onClearRenameError={() => docState.setRenameError(null)}
        onCancelRename={docState.handleCancelRename}
        onSubmitRename={docState.handleSaveDetailTitle}
        onRequestBoardAction={boardBridge.requestBoardAction}
        onCancelPendingBoardAction={boardBridge.cancelPendingBoardAction}
        onConfirmPendingBoardAction={boardBridge.confirmPendingBoardAction}
      />
    );
  }

  const categoryPills = (
    <div className="flex flex-wrap gap-1">
      {(
        [
          ['all', copy.collection.filterAll, filtersBulk.counts.all],
          ['apps', copy.collection.filterApps, filtersBulk.counts.apps],
          ['docs', copy.collection.filterDocs, filtersBulk.counts.docs],
          ['images', copy.collection.filterImages, filtersBulk.counts.images],
          ['videos', copy.collection.filterVideos, filtersBulk.counts.videos],
          ['files', copy.collection.filterFiles, filtersBulk.counts.files],
        ] as const
      ).map(([key, label, cnt]) => {
        const active = filtersBulk.filter === key;
        return (
          <button
            key={key}
            type="button"
            aria-label={label}
            aria-pressed={active}
            onClick={() => filtersBulk.setFilter(key)}
            className="collection-filter-pill shrink-0 rounded-full px-2.5 py-1 text-xs font-medium cursor-pointer inline-flex items-center gap-1 border-0"
            data-active={active ? 'true' : 'false'}
          >
            <span>{label}</span>
            {cnt > 0 && key !== 'all' ? (
              <span aria-hidden="true" className="text-xs opacity-65 tabular-nums">
                {cnt}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );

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
                    if (docked) {
                      exitDetailView();
                      onToggleDock();
                      return;
                    }
                    runCalmViewTransition(exitDetailView);
                  }}
                  aria-label={copy.backLabel}
                  className="icon-btn shrink-0"
                >
                  <ArrowLeft size={18} aria-hidden="true" />
                </button>
                <CollectionDetailTitleSlot
                  copy={copy}
                  activeBoard={activeBoard}
                  activeItem={activeItem}
                  activeHeaderTitle={activeHeaderTitle}
                  activeHeaderSubtitle={activeHeaderSubtitle}
                  renamingDetail={docState.renamingDetail}
                  detailTitleDraft={docState.detailTitleDraft}
                  savingTitle={docState.savingTitle}
                  renameError={docState.renameError}
                  onChangeDetailTitleDraft={docState.setDetailTitleDraft}
                  onClearRenameError={() => docState.setRenameError(null)}
                  onStartRename={docState.handleStartRename}
                  onCancelRename={docState.handleCancelRename}
                  onSubmitRename={(e) => docState.handleSaveDetailTitle(e)}
                />
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5 justify-end shrink-0">
              {!isViewingDetail ? (
                <CollectionBrowseToolbar
                  copy={copy}
                  filter={filtersBulk.filter}
                  sourceFilter={filtersBulk.sourceFilter}
                  activeSourceLabel={filtersBulk.activeSourceLabel}
                  sourceChoicesAvailable={filtersBulk.sourceChoicesAvailable}
                  sourceOptions={filtersBulk.sourceOptions}
                  viewMode={filtersBulk.viewMode}
                  selectMode={filtersBulk.selectMode}
                  hasSelectableItems={
                    filtersBulk.filteredBoards.length > 0 || filtersBulk.filteredItems.length > 0
                  }
                  trashCount={trashCount}
                  categoryPills={categoryPills}
                  onSelectSourceFilter={filtersBulk.setSourceFilter}
                  onSelectViewMode={filtersBulk.setViewMode}
                  onExitSelectMode={filtersBulk.exitSelectMode}
                  onToggleSelectMode={() => {
                    if (filtersBulk.selectMode) filtersBulk.exitSelectMode();
                    else filtersBulk.setSelectMode(true);
                  }}
                  onUploadFile={onUploadFile}
                  onOpenDeviceFiles={() => {
                    onSelectBoard(null);
                    setSelectedItemId(null);
                    setViewingTrash(false);
                    setFilesFocusTarget((prev) => ({ nonce: (prev?.nonce ?? 0) + 1 }));
                    setViewingFilesTree(true);
                  }}
                  onOpenTrash={() => {
                    onSelectBoard(null);
                    setSelectedItemId(null);
                    setViewingFilesTree(false);
                    setConfirmEmptyTrash(false);
                    setViewingTrash(true);
                    setActionError(null);
                    if (onLoadTrash) {
                      void onLoadTrash().catch(() => setActionError(copy.collectionActionFailed));
                    }
                  }}
                />
              ) : (
                <CollectionDetailHeaderActions
                  copy={copy}
                  viewingTrash={viewingTrash}
                  trashCount={trashCount}
                  selectMode={filtersBulk.selectMode}
                  confirmEmptyTrash={confirmEmptyTrash}
                  trashBusyId={filtersBulk.trashBusyId}
                  canEmptyTrash={Boolean(onEmptyTrash)}
                  activeBoard={activeBoard}
                  activeBoardCfg={activeBoardCfg}
                  activeItem={activeItem}
                  activeItemKind={docState.activeItemKind}
                  htmlViewMode={docState.htmlViewMode}
                  editingDoc={editingDoc}
                  docDirty={docState.docDirty}
                  splitPreview={splitPreview}
                  savingDoc={docState.savingDoc}
                  savedDocNotice={docState.savedDocNotice}
                  copiedDoc={docState.copiedDoc}
                  promotingBoard={docState.promotingBoard}
                  rawText={rawText}
                  onToggleTrashSelectMode={() => {
                    if (filtersBulk.selectMode) filtersBulk.exitSelectMode();
                    else filtersBulk.setSelectMode(true);
                  }}
                  onSetConfirmEmptyTrash={setConfirmEmptyTrash}
                  onConfirmEmptyTrash={() => {
                    if (!onEmptyTrash) return;
                    setActionError(null);
                    filtersBulk.setTrashBusyId('empty');
                    void onEmptyTrash()
                      .then(() => setConfirmEmptyTrash(false))
                      .catch(() => setActionError(copy.collectionActionFailed))
                      .finally(() => filtersBulk.setTrashBusyId(null));
                  }}
                  onEditAppInChat={onEditAppInChat}
                  onCiteToChat={onCiteToChat}
                  onToggleBoardPin={handleToggleBoardPin}
                  onRequestDelete={filtersBulk.setDeleteTarget}
                  onSetHtmlViewMode={docState.setHtmlViewMode}
                  onSetEditingDoc={docState.setEditingDoc}
                  onDiscardDocEdits={() => {
                    docState.setRawText(docState.savedRawText);
                    docState.setEditingDoc(false);
                  }}
                  onSaveDoc={() => void docState.handleSaveDoc()}
                  onToggleSplitPreview={() => docState.setSplitPreview((s) => !s)}
                  onCopyDocText={() => void docState.handleCopyDocText()}
                  onPromoteLibraryItem={docState.handlePromoteLibraryItem}
                  onOpenHistory={() => docState.setHistoryOpen(true)}
                />
              )}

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

          {filtersBulk.selectMode && (viewingTrash || !isViewingDetail) ? (
            <CollectionBulkSelectionBar
              copy={copy}
              viewingTrash={viewingTrash}
              allVisibleSelected={filtersBulk.allVisibleSelected}
              selectedCount={filtersBulk.selectedCount}
              bulkBusy={filtersBulk.bulkBusy}
              confirmBulkDelete={filtersBulk.confirmBulkDelete}
              bulkError={filtersBulk.bulkError}
              canBulkTrash={Boolean(onBulkTrash)}
              canBulkRestore={Boolean(onBulkRestore)}
              canBulkPermanentDelete={Boolean(onBulkPermanentDelete)}
              onToggleSelectAll={filtersBulk.toggleSelectAll}
              onSetConfirmBulkDelete={filtersBulk.setConfirmBulkDelete}
              onRunBulkAction={filtersBulk.runBulkAction}
              onExitSelectMode={filtersBulk.exitSelectMode}
            />
          ) : null}

          {activeItem && !viewingTrash && !viewingFilesTree ? (
            <CollectionDocumentReader
              activeItem={activeItem}
              activeItemKind={docState.activeItemKind}
              copy={copy}
              rawText={rawText}
              editingDoc={editingDoc}
              splitPreview={splitPreview}
              splitPreviewRef={splitPreviewRef}
              officePreview={docState.officePreview}
              officePreviewLoading={docState.officePreviewLoading}
              activeSheetIdx={docState.activeSheetIdx}
              onActiveSheetIdxChange={docState.setActiveSheetIdx}
              onChangeRawText={docState.setRawText}
              onSetEditingDoc={docState.setEditingDoc}
              onSaveDoc={() => void docState.handleSaveDoc()}
              onCiteToChat={onCiteToChat}
            />
          ) : (
            <CollectionGalleryGrid
              copy={copy}
              locale={locale}
              timezone={timezone}
              resolvedTheme={resolvedTheme}
              viewMode={filtersBulk.viewMode}
              selectMode={filtersBulk.selectMode}
              viewingTrash={viewingTrash}
              viewingFilesTree={viewingFilesTree}
              trash={trash}
              trashCount={trashCount}
              pendingPermanentDelete={filtersBulk.pendingPermanentDelete}
              selectedBoardIds={filtersBulk.selectedBoardIds}
              selectedItemIds={filtersBulk.selectedItemIds}
              trashBusyId={filtersBulk.trashBusyId}
              allBoards={boards}
              filteredBoards={filtersBulk.filteredBoards}
              filteredItems={filtersBulk.filteredItems}
              libraryItems={libraryItems}
              filesFocusTarget={filesFocusTarget}
              onOpenBoard={(boardId) => runScopedImmersiveTransition(() => onSelectBoard(boardId))}
              onOpenItem={(item) => {
                if (classifyLibraryItem(item) === 'html') {
                  runScopedImmersiveTransition(() => setSelectedItemId(item.id));
                } else {
                  runCalmViewTransition(() => setSelectedItemId(item.id));
                }
              }}
              onToggleBoardSelected={filtersBulk.toggleBoardSelected}
              onToggleItemSelected={filtersBulk.toggleItemSelected}
              onTrashAction={filtersBulk.runTrashAction}
              onRestoreBoard={onRestoreBoard}
              onRestoreLibraryItem={onRestoreLibraryItem}
              canPermanentDeleteBoard={Boolean(onPermanentDeleteBoard)}
              canPermanentDeleteLibraryItem={Boolean(onPermanentDeleteLibraryItem)}
              onPatchBoardTitle={(boardId, title) =>
                void onPatchBoard(boardId, { title }).catch(() =>
                  setActionError(copy.collectionActionFailed),
                )
              }
              onToggleBoardPin={handleToggleBoardPin}
              onReorderBoards={onReorderBoards}
              onPromoteLibraryToBoard={docState.handlePromoteLibraryItem}
              onCiteToChat={onCiteToChat}
              onRequestDelete={filtersBulk.setDeleteTarget}
              onSetActionError={setActionError}
            />
          )}
        </div>
        {sharedDialogs}
      </section>
      <div className="workspace-top-scrim" aria-hidden="true" />
      <SwipeToast
        key={filtersBulk.pendingPermanentDelete?.nonce ?? 'none'}
        open={filtersBulk.pendingPermanentDelete !== null}
        duration={5000}
        title={
          filtersBulk.pendingPermanentDelete
            ? `${copy.collection.permanentDeletePrefix}${filtersBulk.pendingPermanentDelete.title}`
            : ''
        }
        actionLabel={filtersBulk.pendingPermanentDelete ? copy.collection.undoBtn : undefined}
        closeLabel={copy.common.closeAriaLabel}
        onAction={filtersBulk.undoPendingPermanentDelete}
        onClose={() => {
          const cur = filtersBulk.pendingPermanentDelete;
          if (!cur) return;
          filtersBulk.flushPendingPermanentDelete(cur.nonce);
        }}
      />
    </div>
  );
}

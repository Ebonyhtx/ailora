import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CopyBundle } from '../../lib/i18n.js';
import type { BoardRecord, LibraryItemRecord, TrashListPayload } from '../../lib/types.js';
import {
  classifyLibraryItem,
  classifyLibrarySource,
  type CategoryFilter,
  type CollectionSourceFilter,
} from '../collection-helpers.js';
import {
  invalidateCollectionPreviewCache,
  type CollectionDeleteTarget,
} from './collection-preview-cache.js';

export interface UseCollectionFiltersAndBulkOptions {
  readonly copy: CopyBundle;
  readonly boards: readonly BoardRecord[];
  readonly libraryItems: readonly LibraryItemRecord[];
  readonly goalRunIds?: readonly string[] | undefined;
  readonly trash: TrashListPayload | null;
  readonly viewingTrash: boolean;
  readonly viewingFilesTree: boolean;
  readonly activeBoardId: string | null;
  readonly activeItemId: string | null;
  readonly onClearSelectedItem: () => void;
  readonly onDeleteBoard: (id: string) => Promise<void>;
  readonly onDeleteLibraryItem: (id: string) => Promise<void>;
  readonly onPermanentDeleteBoard?: ((id: string) => Promise<void>) | undefined;
  readonly onPermanentDeleteLibraryItem?: ((id: string) => Promise<void>) | undefined;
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
  readonly onSetActionError: (msg: string | null) => void;
}

export function useCollectionFiltersAndBulk({
  copy,
  boards,
  libraryItems,
  goalRunIds,
  trash,
  viewingTrash,
  viewingFilesTree,
  activeBoardId,
  activeItemId,
  onClearSelectedItem,
  onDeleteBoard,
  onDeleteLibraryItem,
  onPermanentDeleteBoard,
  onPermanentDeleteLibraryItem,
  onBulkTrash,
  onBulkRestore,
  onBulkPermanentDelete,
  onSetActionError,
}: UseCollectionFiltersAndBulkOptions) {
  const [filter, setFilter] = useState<CategoryFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<CollectionSourceFilter>('all');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedBoardIds, setSelectedBoardIds] = useState<string[]>([]);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<CollectionDeleteTarget | null>(null);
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
    if (!sourceChoicesAvailable && sourceFilter !== 'all') setSourceFilter('all');
  }, [sourceChoicesAvailable, sourceFilter]);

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
    return {
      all: sourcedItems.length + sourcedBoards.length,
      apps: sourcedBoards.length + htmlItems,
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
    if (filter === 'files') {
      return (
        kind === 'spreadsheet' ||
        kind === 'slides' ||
        kind === 'code' ||
        kind === 'audio' ||
        kind === 'pdf' ||
        kind === 'binary'
      );
    }
    return true;
  });
  const filteredBoards = filter === 'all' || filter === 'apps' ? sourcedBoards : [];

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedBoardIds([]);
    setSelectedItemIds([]);
    setConfirmBulkDelete(false);
    setBulkError(null);
  }, []);

  useEffect(() => {
    exitSelectMode();
  }, [exitSelectMode, viewingTrash, sourceFilter]);

  useEffect(() => {
    setSelectedBoardIds([]);
    setSelectedItemIds([]);
    setConfirmBulkDelete(false);
    setBulkError(null);
  }, [filter]);

  useEffect(() => {
    if (activeBoardId || activeItemId || viewingFilesTree) {
      exitSelectMode();
    }
  }, [activeBoardId, activeItemId, exitSelectMode, viewingFilesTree]);

  const toggleBoardSelected = (id: string) =>
    setSelectedBoardIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  const toggleItemSelected = (id: string) =>
    setSelectedItemIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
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
    onSetActionError(null);
    setTrashBusyId(id);
    try {
      await action(id);
    } catch {
      onSetActionError(copy.collectionActionFailed);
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
    if (!viewingTrash && pendingPermanentRef.current) flushPendingPermanentDelete();
  }, [flushPendingPermanentDelete, viewingTrash]);

  useEffect(() => () => flushPendingPermanentDelete(), [flushPendingPermanentDelete]);

  const confirmDeleteTarget = () => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target) return;
    if (target.mode === 'permanent') {
      const permanentDelete =
        target.kind === 'board' ? onPermanentDeleteBoard : onPermanentDeleteLibraryItem;
      if (!permanentDelete) return;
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
    onSetActionError(null);
    void (async () => {
      try {
        if (target.kind === 'board') {
          const entryId = boards.find((b) => b.id === target.id)?.entry_library_item_id;
          if (entryId) invalidateCollectionPreviewCache(entryId);
          await onDeleteBoard(target.id);
        } else {
          onClearSelectedItem();
          invalidateCollectionPreviewCache(target.id);
          await onDeleteLibraryItem(target.id);
        }
      } catch {
        onSetActionError(copy.collectionActionFailed);
      }
    })();
  };

  const undoPendingPermanentDelete = () => {
    const cur = pendingPermanentDelete;
    if (!cur) return;
    if (pendingPermanentRef.current?.nonce === cur.nonce) {
      pendingPermanentRef.current = null;
    }
    setPendingPermanentDelete(null);
  };

  return {
    filter,
    setFilter,
    sourceFilter,
    setSourceFilter,
    sourceChoicesAvailable,
    sourceOptions,
    activeSourceLabel,
    viewMode,
    setViewMode,
    counts,
    filteredBoards,
    filteredItems,
    selectMode,
    setSelectMode,
    selectedBoardIds,
    selectedItemIds,
    selectedCount,
    allVisibleSelected,
    bulkBusy,
    confirmBulkDelete,
    setConfirmBulkDelete,
    bulkError,
    trashBusyId,
    setTrashBusyId,
    deleteTarget,
    setDeleteTarget,
    pendingPermanentDelete,
    toggleBoardSelected,
    toggleItemSelected,
    toggleSelectAll,
    exitSelectMode,
    runBulkAction,
    runTrashAction,
    confirmDeleteTarget,
    undoPendingPermanentDelete,
    flushPendingPermanentDelete,
  };
}

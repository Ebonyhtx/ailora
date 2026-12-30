import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ThemeId } from '@ailora/design-tokens';
import { ailoraApi } from '../../lib/api.js';
import { buildSandboxedBoardDocument } from '../../lib/board-bridge.js';
import type { CopyBundle } from '../../lib/i18n.js';
import type { BoardRecord, LibraryItemRecord, OfficePreviewPayload } from '../../lib/types.js';
import { classifyLibraryItem, type LibraryItemKind } from '../collection-helpers.js';
import { invalidateCollectionPreviewCache } from './collection-preview-cache.js';

export interface UseCollectionDocumentStateOptions {
  readonly copy: CopyBundle;
  readonly resolvedTheme: ThemeId;
  readonly activeBoard: BoardRecord | null;
  readonly hasActiveBoardCfg: boolean;
  readonly activeItem: LibraryItemRecord | null;
  readonly viewingTrash: boolean;
  readonly viewingFilesTree: boolean;
  readonly onUpdateLibraryItem: (
    id: string,
    input: { title?: string | undefined; content_text?: string | undefined },
  ) => Promise<void>;
  readonly onLibraryItemSynced?: ((item: LibraryItemRecord) => void) | undefined;
  readonly onPatchBoardTitle: (boardId: string, title: string) => Promise<void>;
  readonly onPromoteLibraryToBoard?: ((itemId: string) => Promise<void>) | undefined;
  readonly onSetActionError: (msg: string | null) => void;
}

export function useCollectionDocumentState({
  copy,
  resolvedTheme,
  activeBoard,
  hasActiveBoardCfg,
  activeItem,
  viewingTrash,
  viewingFilesTree,
  onUpdateLibraryItem,
  onLibraryItemSynced,
  onPatchBoardTitle,
  onPromoteLibraryToBoard,
  onSetActionError,
}: UseCollectionDocumentStateOptions) {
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

  const [renamingDetail, setRenamingDetail] = useState(false);
  const [detailTitleDraft, setDetailTitleDraft] = useState('');
  const [savingTitle, setSavingTitle] = useState(false);
  const savingTitleRef = useRef(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const activeItemKind: LibraryItemKind | null = activeItem
    ? classifyLibraryItem(activeItem)
    : null;
  const isImmersiveAppStage = Boolean(
    !viewingTrash &&
    !viewingFilesTree &&
    (hasActiveBoardCfg ||
      (activeItem &&
        activeItemKind === 'html' &&
        (activeItem.presentation_surface === 'app_bundle' || htmlViewMode === 'preview'))),
  );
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

  useEffect(() => {
    setHistoryOpen(false);
    if (!activeItem) {
      setRawTextLoadedItemId(null);
      return;
    }
    let cancelled = false;
    setEditingDoc(false);
    setSplitPreview(false);
    setHtmlViewMode('preview');
    setSavedDocNotice(false);
    setCopiedDoc(false);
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

  const activeBoardId = activeBoard?.id ?? null;
  useEffect(() => {
    setRenamingDetail(false);
    setRenameError(null);
  }, [activeBoardId, activeItem?.id, isImmersiveAppStage]);

  const handleSaveDoc = async () => {
    if (!activeItem || savingDoc) return;
    onSetActionError(null);
    setSavingDoc(true);
    try {
      await onUpdateLibraryItem(activeItem.id, { content_text: rawText });
      invalidateCollectionPreviewCache(activeItem.id);
      setSavedRawText(rawText);
      setEditingDoc(false);
      setSavedDocNotice(true);
      window.setTimeout(() => setSavedDocNotice(false), 1800);
    } catch {
      onSetActionError(copy.collectionActionFailed);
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

  const handleSaveDetailTitle = async (e: React.FormEvent, onSuccess?: () => void) => {
    e.preventDefault();
    if (savingTitle || savingTitleRef.current) return;
    const next = detailTitleDraft.trim();
    if (!next) return;
    savingTitleRef.current = true;
    setSavingTitle(true);
    setRenameError(null);
    if (!isImmersiveAppStage) onSetActionError(null);
    try {
      if (activeBoard && next !== activeBoard.title) {
        await onPatchBoardTitle(activeBoard.id, next);
      } else if (activeItem && next !== activeItem.title) {
        await onUpdateLibraryItem(activeItem.id, { title: next });
        invalidateCollectionPreviewCache(activeItem.id);
      }
      setRenamingDetail(false);
      setRenameError(null);
      onSuccess?.();
    } catch {
      if (isImmersiveAppStage) setRenameError(copy.collectionActionFailed);
      else onSetActionError(copy.collectionActionFailed);
    } finally {
      savingTitleRef.current = false;
      setSavingTitle(false);
    }
  };

  const handleCancelRename = useCallback(() => {
    setRenamingDetail(false);
    setRenameError(null);
  }, []);

  const handleStartRename = useCallback((initialTitle: string) => {
    setDetailTitleDraft(initialTitle);
    setRenameError(null);
    setRenamingDetail(true);
  }, []);

  const handlePromoteLibraryItem = useMemo(
    () =>
      onPromoteLibraryToBoard
        ? (itemId: string) => {
            onSetActionError(null);
            setPromotingBoard(true);
            void onPromoteLibraryToBoard(itemId)
              .catch(() => onSetActionError(copy.collectionActionFailed))
              .finally(() => setPromotingBoard(false));
          }
        : undefined,
    [copy.collectionActionFailed, onPromoteLibraryToBoard, onSetActionError],
  );

  const handleRestoredRevision = useCallback(
    (restored: LibraryItemRecord) => {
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
    },
    [activeItem?.id, onLibraryItemSynced],
  );

  return {
    activeItemKind,
    isImmersiveAppStage,
    rawText,
    savedRawText,
    setRawText,
    docDirty: rawText !== savedRawText,
    htmlItemReady,
    htmlFrameVersion,
    htmlItemSrcDoc,
    historyOpen,
    setHistoryOpen,
    editingDoc,
    setEditingDoc,
    splitPreview,
    setSplitPreview,
    htmlViewMode,
    setHtmlViewMode,
    savingDoc,
    savedDocNotice,
    copiedDoc,
    promotingBoard,
    officePreview,
    officePreviewLoading,
    activeSheetIdx,
    setActiveSheetIdx,
    renamingDetail,
    detailTitleDraft,
    setDetailTitleDraft,
    savingTitle,
    savingTitleRef,
    renameError,
    setRenameError,
    handleSaveDoc,
    handleCopyDocText,
    handleSaveDetailTitle,
    handleCancelRename,
    handleStartRename,
    handlePromoteLibraryItem,
    handleRestoredRevision,
  };
}

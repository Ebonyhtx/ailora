import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from './ui/ConfirmDialog.js';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  TextB as Bold,
  CaretDown,
  Check,
  Code as Code2,
  Columns as Columns2,
  DownloadSimple as Download,
  FileCode as FileCode2,
  FileXls as FileSpreadsheet,
  FileText,
  FilmStrip as Film,
  FunnelSimple,
  TreeStructure as FolderTree,
  TextHOne as Heading1,
  TextHTwo as Heading2,
  Image as ImageIcon,
  TextItalic as Italic,
  SquaresFour as LayoutGrid,
  List,
  CornersOut as Maximize2,
  MusicNotes as Music,
  SidebarSimple as PanelRight,
  Pause,
  PencilSimple as Pencil,
  PushPin as Pin,
  PushPinSlash as PinOff,
  Play,
  PresentationChart as Presentation,
  Quotes as Quote,
  ArrowCounterClockwise as RotateCcw,
  UploadSimple as Upload,
  MagnifyingGlassPlus as ZoomIn,
  MagnifyingGlassMinus as ZoomOut,
} from '@phosphor-icons/react';
import { Tooltip } from './ui/Tooltip.js';
import { AppIconPicker } from './AppIconPicker.js';
import { AppSquircleIcon, resolveAppIconSpec } from './AppSquircleIcon.js';
import { DeskSkeleton } from './ui/DeskSkeleton.js';
import { TiltCard } from './motion/TiltCard.js';
import {
  AnimatedCheck,
  AnimatedEye,
  AnimatedSparkle,
  AnimatedTrash,
} from './motion/icons/index.js';
import type { ThemeId } from '@ailora/design-tokens';
import {
  BOARD_BRIDGE_MAX_REPORTED_HEIGHT,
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
  readonly onToggleDock: () => void;
  readonly onCiteToChat: (seed: string | ComposerContextRef) => void;
  readonly onEditAppInChat?: ((boardTitle: string) => void) | undefined;
  readonly onUploadFile: (file: File) => Promise<void>;
  readonly onUpdateLibraryItem: (
    id: string,
    input: { title?: string | undefined; content_text?: string | undefined },
  ) => Promise<void>;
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
  onToggleDock,
  onCiteToChat,
  onEditAppInChat,
  onUploadFile,
  onUpdateLibraryItem,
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
  const sourceMenuRef = useRef<HTMLDivElement | null>(null);
  const [pendingBoardActionId, setPendingBoardActionId] = useState<string | null>(null);
  const [busyBoardActionId, setBusyBoardActionId] = useState<string | null>(null);
  const pendingActionAckRef = useRef<((ok: boolean) => void) | null>(null);
  const [boardActionNotice, setBoardActionNotice] = useState<string | null>(null);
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
  const [editingDoc, setEditingDoc] = useState(false);
  const [splitPreview, setSplitPreview] = useState(false);
  const [htmlViewMode, setHtmlViewMode] = useState<'preview' | 'source'>('preview');
  const [previewFrameHeight, setPreviewFrameHeight] = useState<number | null>(null);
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

  const activeBoard = selectedBoardId
    ? (boards.find((b) => b.id === selectedBoardId) ?? null)
    : null;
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

  const activeItem = selectedItemId
    ? (libraryItems.find((i) => i.id === selectedItemId) ?? null)
    : null;
  const activeItemKind: LibraryItemKind | null = activeItem
    ? classifyLibraryItem(activeItem)
    : null;

  const htmlItemSrcDoc = useMemo(() => {
    if (!activeItem || activeItemKind !== 'html') return '';
    return buildSandboxedBoardDocument(
      activeItem.id,
      activeItem.title,
      rawText || '<p style="opacity:0.6">…</p>',
      resolvedTheme,
      {},
    );
  }, [activeItem?.id, activeItem?.title, activeItemKind, rawText, resolvedTheme]);

  useEffect(() => {
    setPreviewFrameHeight(null);
  }, [activeBoard?.id, activeItem?.id, htmlViewMode]);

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

  useEffect(() => {
    if (selectedBoardId) {
      resolvePendingActionAck(false);
      setViewingFilesTree(false);
      setViewingTrash(false);
      setSelectedItemId(null);
      setRenamingDetail(false);
      setPendingBoardActionId(null);
      setBusyBoardActionId(null);
      setBoardActionNotice(null);
    }
  }, [selectedBoardId, resolvePendingActionAck]);

  useEffect(() => {
    if (activeItem) {
      setViewingTrash(false);
      setViewingFilesTree(false);
    }
    setRenamingDetail(false);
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
    if (selectedBoardId || activeItem || viewingFilesTree) {
      setSelectMode(false);
      setSelectedBoardIds([]);
      setSelectedItemIds([]);
      setConfirmBulkDelete(false);
      setBulkError(null);
    }
  }, [selectedBoardId, activeItem?.id, viewingFilesTree]);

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
      if (envelope.action === 'report_height') {
        const supported =
          Boolean(activeBoard) || (activeItemKind === 'html' && htmlViewMode === 'preview');
        if (!supported) return;
        const reported = envelope.payload?.height;
        if (typeof reported !== 'number' || !Number.isFinite(reported)) return;
        const bounded = Math.min(
          BOARD_BRIDGE_MAX_REPORTED_HEIGHT,
          Math.max(160, Math.round(reported)),
        );
        setPreviewFrameHeight(bounded);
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
    if (!activeItem) return;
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
      return;
    }
    if (kind === 'markdown' || kind === 'code' || kind === 'html') {
      void ailoraApi
        .getLibraryRawText(activeItem.id)
        .then((txt) => {
          setRawText(txt);
          setSavedRawText(txt);
        })
        .catch(() => {
          setRawText('');
          setSavedRawText('');
        });
    } else if (kind === 'spreadsheet' || kind === 'slides' || kind === 'document') {
      setOfficePreviewLoading(true);
      void ailoraApi
        .getLibraryPreview(activeItem.id)
        .then((data) => setOfficePreview(data))
        .catch(() => setOfficePreview(null))
        .finally(() => setOfficePreviewLoading(false));
    }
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
    const next = detailTitleDraft.trim();
    if (!next) {
      setRenamingDetail(false);
      return;
    }
    setActionError(null);
    try {
      if (activeBoard && next !== activeBoard.title) {
        await onPatchBoard(activeBoard.id, { title: next });
      } else if (activeItem && next !== activeItem.title) {
        await onUpdateLibraryItem(activeItem.id, { title: next });
      }
      setRenamingDetail(false);
    } catch {
      setActionError(copy.collectionActionFailed);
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
    const trigger =
      sourceMenuRef.current?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]');
    const activeItem = sourceMenuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitemradio"][aria-checked="true"]',
    );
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

  const runSoftDelete = async (target: { kind: 'board' | 'item'; id: string }) => {
    setActionError(null);
    try {
      if (target.kind === 'board') {
        await onDeleteBoard(target.id);
      } else {
        setSelectedItemId(null);
        await onDeleteLibraryItem(target.id);
      }
    } catch {
      setActionError(copy.collectionActionFailed);
    }
  };

  const trashCount = (trash?.boards?.length ?? 0) + (trash?.library_items?.length ?? 0);
  const isViewingDetail = Boolean(activeBoard || activeItem || viewingFilesTree || viewingTrash);
  const hasEntityDetailHeader = Boolean(activeBoard || activeItem);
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

  const activeBoardIconSpec = activeBoard ? resolveAppIconSpec(activeBoard) : null;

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
        onDragEnter={(e) => {
          if (!e.dataTransfer?.types?.includes('Files')) return;
          e.preventDefault();
          dragDepthRef.current += 1;
          setDragOverUpload(true);
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer?.types?.includes('Files')) return;
          e.preventDefault();
        }}
        onDragLeave={() => {
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDragOverUpload(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          dragDepthRef.current = 0;
          setDragOverUpload(false);
          const dropped = Array.from(e.dataTransfer?.files ?? []);
          for (const f of dropped) {
            void onUploadFile(f);
          }
        }}
      >
        {dragOverUpload ? (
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
        ) : null}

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
          {/* Single Unified Studio Header */}
          <header
            className={
              hasEntityDetailHeader
                ? 'collection-detail-header flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5'
                : 'collection-browse-header flex flex-wrap items-center justify-between gap-3'
            }
          >
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              {isViewingDetail ? (
                <button
                  type="button"
                  onClick={() => {
                    runCalmViewTransition(() => {
                      onSelectBoard(null);
                      setSelectedItemId(null);
                      setViewingFilesTree(false);
                      setViewingTrash(false);
                      setConfirmEmptyTrash(false);
                      if (docked) onToggleDock();
                    });
                  }}
                  aria-label={copy.backLabel}
                  className="icon-btn shrink-0"
                >
                  <ArrowLeft size={18} aria-hidden="true" />
                </button>
              ) : null}

              <div className="min-w-0 flex-1">
                {renamingDetail && (activeBoard || activeItem) ? (
                  <form
                    onSubmit={(e) => void handleSaveDetailTitle(e)}
                    className="flex items-center gap-1.5"
                  >
                    <input
                      type="text"
                      value={detailTitleDraft}
                      aria-label={copy.fieldTitleLabel}
                      onChange={(e) => setDetailTitleDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setRenamingDetail(false);
                      }}
                      autoFocus
                      className="ailora-field ailora-serif text-lg font-medium px-3 py-1 w-full max-w-[360px]"
                    />
                    <button type="submit" aria-label={copy.docSaveBtn} className="icon-btn">
                      <AnimatedCheck size={16} weight="fill" />
                    </button>
                  </form>
                ) : activeBoard || activeItem ? (
                  <button
                    type="button"
                    onClick={() => {
                      setDetailTitleDraft(activeBoard?.title ?? activeItem?.title ?? '');
                      setRenamingDetail(true);
                    }}
                    title={activeBoard?.title ?? activeItem?.title}
                    className="group/title inline-flex items-center gap-2 border-0 bg-transparent p-0 text-left cursor-pointer max-w-full"
                    style={{ color: 'var(--ailora-text-primary)' }}
                  >
                    {activeBoard && activeBoardIconSpec ? (
                      <AppSquircleIcon
                        spec={activeBoardIconSpec}
                        size={32}
                        className="collection-detail-app-icon"
                      />
                    ) : null}
                    <h1 className="ailora-serif text-xl font-medium m-0 truncate">
                      {activeHeaderTitle}
                    </h1>
                    <Pencil
                      size={16}
                      weight="duotone"
                      aria-hidden="true"
                      className="shrink-0 opacity-0 group-hover/title:opacity-65 transition-opacity"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    />
                  </button>
                ) : (
                  <h1 className="ailora-serif text-xl font-medium m-0 truncate">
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

            <div className="flex flex-wrap items-center gap-1.5 sm:justify-end sm:shrink-0">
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
                  <button
                    type="button"
                    onClick={() => uploadInputRef.current?.click()}
                    className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer "
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <Upload size={16} weight="duotone" aria-hidden="true" />
                    <span>{copy.collectionUpload}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onSelectBoard(null);
                      setSelectedItemId(null);
                      setViewingTrash(false);
                      setFilesFocusTarget((prev) => ({ nonce: (prev?.nonce ?? 0) + 1 }));
                      setViewingFilesTree(true);
                    }}
                    className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer "
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <FolderTree size={16} aria-hidden="true" />
                    <span>{copy.collectionDeviceFiles}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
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
                    className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer "
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <AnimatedTrash size={16} weight="duotone" />
                    <span>{copy.collectionTrashBtn}</span>
                    {trashCount > 0 ? (
                      <span
                        className="rounded-full px-1.5 py-0.5 text-xs tabular-nums"
                        style={{
                          background: 'var(--ailora-surface-subtle)',
                          color: 'var(--ailora-text-secondary)',
                        }}
                      >
                        {trashCount}
                      </span>
                    ) : null}
                  </button>
                  {filteredBoards.length > 0 || filteredItems.length > 0 ? (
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
                      <Check size={16} weight="fill" aria-hidden="true" />
                      <span>
                        {selectMode ? copy.collectionSelectDoneBtn : copy.collectionSelectBtn}
                      </span>
                    </button>
                  ) : null}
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
                      <Check size={16} weight="fill" aria-hidden="true" />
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
                        <AnimatedTrash size={16} weight="duotone" />
                        <span>{copy.collectionEmptyTrashBtn}</span>
                      </button>
                    )
                  ) : null}
                </>
              ) : activeBoard && activeBoardCfg ? (
                <>
                  {onEditAppInChat ? (
                    <button
                      type="button"
                      onClick={() => onEditAppInChat(activeBoard.title)}
                      className="rounded-full px-3 min-h-[44px] text-xs inline-flex items-center gap-1.5 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <AnimatedSparkle size={16} weight="duotone" />
                      <span>{copy.editAppBtn}</span>
                    </button>
                  ) : null}
                  {activeBoardIconSpec ? (
                    <AppIconPicker
                      boardId={activeBoard.id}
                      spec={activeBoardIconSpec}
                      copy={copy.collection}
                      errorLabel={copy.collectionActionFailed}
                      showLabel
                      onSave={(boardId, spec) => onPatchBoard(boardId, { app_icon: spec })}
                    />
                  ) : null}
                  <button
                    type="button"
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
                    className="rounded-full px-3 min-h-[44px] text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <Quote size={16} weight="duotone" aria-hidden="true" />
                    <span>{copy.citeToChat}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void onPatchBoard(activeBoard.id, {
                        pinned_to_rail: activeBoard.pinned_to_rail !== 1,
                        archived_to_home_at:
                          activeBoard.pinned_to_rail === 1 ? new Date().toISOString() : null,
                      }).catch(() => setActionError(copy.collectionActionFailed))
                    }
                    className="rounded-full px-3 min-h-[44px] text-xs inline-flex items-center gap-1.5 cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    {activeBoard.pinned_to_rail === 1 ? (
                      <PinOff size={16} weight="duotone" aria-hidden="true" />
                    ) : (
                      <Pin size={16} weight="duotone" aria-hidden="true" />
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
                      <AnimatedTrash size={16} weight="duotone" />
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
                            <AnimatedEye size={16} weight="duotone" />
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
                            <button
                              type="button"
                              disabled={savingDoc}
                              onClick={() => void handleSaveDoc()}
                              className="ailora-btn ailora-btn-pine ailora-btn-sm rounded-full"
                            >
                              {savingDoc ? copy.docSaving : copy.docSaveBtn}
                            </button>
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
                          {copy.collection.editContentBtn}
                        </button>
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

                      <button
                        type="button"
                        onClick={() => void handleCopyDocText()}
                        className="rounded-full px-3 py-1.5 text-xs inline-flex items-center gap-1 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {copiedDoc ? (
                          <Check
                            size={16}
                            aria-hidden="true"
                            style={{ color: 'var(--ailora-accent-sage)' }}
                          />
                        ) : null}
                        <span>{copiedDoc ? copy.collection.copied : copy.collection.copyBtn}</span>
                      </button>
                    </>
                  ) : null}

                  <div className="collection-detail-trailing-actions inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        onCiteToChat({
                          id: `lib:${activeItem.id}`,
                          kind: 'library',
                          title: formatDisplayTitle(activeItem.title, copy, activeItem.mime_type),
                          library_item_id: activeItem.id,
                          ...(rawText ? { content: rawText.slice(0, 8000) } : {}),
                        })
                      }
                      className="rounded-full px-3 min-h-[44px] text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <Quote size={16} weight="duotone" aria-hidden="true" />
                      <span>{copy.citeToChat}</span>
                    </button>

                    <div className="collection-detail-icon-actions flex items-center gap-0.5 shrink-0">
                      {activeItem.presentation_surface === 'app_bundle' ? null : (
                        <Tooltip label={copy.collection.downloadLabel}>
                          <a
                            href={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                            download={activeItem.title}
                            aria-label={copy.collection.downloadLabel}
                            className="icon-btn"
                          >
                            <Download size={16} weight="duotone" aria-hidden="true" />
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
                          <AnimatedTrash size={16} weight="duotone" />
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
                    <AnimatedTrash size={16} weight="duotone" />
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
          ) : activeBoard && activeBoardCfg ? (
            /* Sandboxed App Fullscreen / Split-Docked Viewer */
            <div className="space-y-3">
              {activeBoardActions.length > 0 ? (
                <section
                  aria-label={copy.collection.appActionsHeading}
                  className="rounded-2xl px-3.5 py-2.5 space-y-2"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="text-[11px] font-medium shrink-0"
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
                          <AnimatedSparkle size={14} weight="duotone" />
                          <span>{action.label}</span>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {copy.collection.appActionsHint}
                  </p>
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
                      className="text-xs m-0"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      {boardActionNotice}
                    </p>
                  ) : null}
                </section>
              ) : null}
              {activeBoardIsBundle && activeBoard.entry_library_item_id ? (
                <BundlePreviewFrame
                  libraryItemId={activeBoard.entry_library_item_id}
                  title={activeBoard.title}
                  copy={copy}
                  frameClassName="collection-preview-frame w-full rounded-[22px] border-0 shadow-[0_8px_30px_rgba(38,34,29,0.06)]"
                  frameStyle={{
                    background: 'var(--ailora-surface-paper)',
                  }}
                />
              ) : (
                <iframe
                  ref={iframeRef}
                  title={activeBoard.title}
                  sandbox={MICRO_CARD_SANDBOX}
                  srcDoc={stableBoardSrcDoc}
                  data-auto-height={previewFrameHeight !== null ? 'true' : 'false'}
                  className="collection-preview-frame w-full rounded-[22px] border-0 shadow-[0_8px_30px_rgba(38,34,29,0.06)]"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    ...(previewFrameHeight !== null ? { height: `${previewFrameHeight}px` } : {}),
                  }}
                />
              )}
            </div>
          ) : activeItem ? (
            activeItemKind === 'html' ? (
              /* Standalone or Archived HTML Item: Live Sandboxed Preview + Source Editor + Promote to Ribbon */
              activeItem.presentation_surface === 'app_bundle' ? (
                <BundlePreviewFrame
                  libraryItemId={activeItem.id}
                  title={activeItem.title}
                  copy={copy}
                  frameClassName="collection-preview-frame w-full rounded-[22px] border-0 shadow-[0_8px_30px_rgba(38,34,29,0.06)]"
                  frameStyle={{
                    background: 'var(--ailora-surface-paper)',
                  }}
                />
              ) : htmlViewMode === 'preview' ? (
                <iframe
                  ref={iframeRef}
                  title={activeItem.title}
                  sandbox={MICRO_CARD_SANDBOX}
                  srcDoc={htmlItemSrcDoc}
                  data-auto-height={previewFrameHeight !== null ? 'true' : 'false'}
                  className="collection-preview-frame w-full rounded-[22px] border-0 shadow-[0_8px_30px_rgba(38,34,29,0.06)]"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    ...(previewFrameHeight !== null ? { height: `${previewFrameHeight}px` } : {}),
                  }}
                />
              ) : editingDoc ? (
                <div className="collection-doc-sheet rounded-[22px] overflow-hidden">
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
                    className="collection-editor-textarea w-full p-5 border-0 bg-transparent ailora-mono text-[13px] leading-[1.65] resize-none outline-none"
                    style={{
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </div>
              ) : (
                <div className="collection-doc-sheet rounded-[22px] p-5 overflow-x-auto">
                  <pre className="ailora-md-pre m-0 border-0 bg-transparent p-0">
                    <code>{rawText || ' '}</code>
                  </pre>
                </div>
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
              <div className="collection-doc-sheet rounded-[22px] p-8 flex flex-col items-center justify-center gap-5 min-h-[240px]">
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
                className="collection-preview-frame w-full rounded-[22px] border-0 shadow-[0_8px_30px_rgba(38,34,29,0.06)]"
                style={{
                  background: 'var(--ailora-surface-paper)',
                }}
              />
            ) : activeItemKind === 'code' ? (
              /* Structured Code / JSON Viewer & Inline Editor */
              <div className="collection-doc-sheet rounded-[22px] overflow-hidden">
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
                {editingDoc ? (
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
                    className="collection-editor-textarea w-full p-5 border-0 bg-transparent ailora-mono text-[13px] leading-[1.65] resize-none outline-none"
                    style={{
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                ) : (
                  <div ref={codeReaderRef} className="collection-code-reader p-5 overflow-x-auto">
                    <pre className="ailora-md-pre m-0 border-0 bg-transparent p-0">
                      <code>{rawText || ' '}</code>
                    </pre>
                  </div>
                )}
              </div>
            ) : activeItemKind === 'markdown' ? (
              /* Editorial Markdown Manuscript Reader + Quiet Formatting Editor */
              editingDoc ? (
                <div
                  className={`collection-doc-sheet rounded-[22px] ${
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
                      <Quote size={16} weight="duotone" aria-hidden="true" />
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
                      className="collection-editor-textarea w-full p-5 sm:p-6 border-0 bg-transparent ailora-serif text-[15.5px] leading-[1.82] resize-none outline-none"
                      style={{
                        color: 'var(--ailora-text-primary)',
                      }}
                    />
                    {splitPreview ? (
                      <div
                        ref={splitPreviewRef}
                        className="collection-split-preview p-5 sm:p-6 ailora-serif text-[15.5px] leading-[1.82]"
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
                  className="collection-doc-sheet mx-auto max-w-[760px] rounded-[22px] px-6 py-7 sm:px-10 sm:py-9 mb-6 ailora-serif text-[15.5px] leading-[1.84]"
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
            /* Collection Gallery Landing: Filter Bar with Counts + Apps + Deliverables */
            <div className="space-y-5">
              <div className="flex items-center justify-between gap-2">
                <div className="collection-filter-bar flex items-center gap-1.5 overflow-x-auto pb-0.5 flex-1 min-w-0">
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
                        onClick={() => setFilter(key)}
                        className="shrink-0 rounded-full px-3 py-1 sm:px-3.5 sm:py-1.5 text-xs font-medium cursor-pointer inline-flex items-center gap-1.5"
                        style={{
                          background: active
                            ? 'var(--ailora-surface-subtle)'
                            : 'var(--ailora-surface-paper)',
                          color: active
                            ? 'var(--ailora-text-primary)'
                            : 'var(--ailora-text-secondary)',
                          border: active
                            ? '1.5px solid var(--ailora-accent-seal)'
                            : '1px solid var(--ailora-border-subtle)',
                        }}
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

                <div className="flex items-center gap-1.5 shrink-0">
                  {sourceChoicesAvailable ? (
                    <div ref={sourceMenuRef} className="relative">
                      <button
                        type="button"
                        aria-label={copy.collection.sourceFilterTriggerAria(activeSourceLabel)}
                        aria-haspopup="menu"
                        aria-expanded={sourceMenuOpen}
                        data-active={sourceFilter !== 'all' ? 'true' : undefined}
                        onClick={() => setSourceMenuOpen((open) => !open)}
                        onKeyDown={(event) => {
                          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                            event.preventDefault();
                            setSourceMenuOpen(true);
                          }
                        }}
                        className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-full px-2.5 text-[11px] font-medium cursor-pointer"
                        style={{
                          background:
                            sourceFilter !== 'all'
                              ? 'var(--ailora-surface-subtle)'
                              : 'var(--ailora-surface-paper)',
                          color:
                            sourceFilter !== 'all'
                              ? 'var(--ailora-text-primary)'
                              : 'var(--ailora-text-secondary)',
                          border:
                            sourceFilter !== 'all'
                              ? '1.5px solid var(--ailora-accent-seal)'
                              : '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <FunnelSimple size={16} weight="duotone" aria-hidden="true" />
                        <span>
                          {sourceFilter !== 'all'
                            ? activeSourceLabel
                            : copy.collection.sourceFilterLabel}
                        </span>
                        <CaretDown size={12} aria-hidden="true" />
                      </button>
                      {sourceMenuOpen ? (
                        <div
                          role="menu"
                          aria-label={copy.collection.sourceFilterLabel}
                          className="source-filter-menu"
                          onKeyDown={(event) => {
                            const items = Array.from(
                              event.currentTarget.querySelectorAll<HTMLButtonElement>(
                                '[role="menuitemradio"]',
                              ),
                            );
                            if (items.length === 0) return;
                            const current = items.findIndex(
                              (item) => item === document.activeElement,
                            );
                            let next = current;
                            if (event.key === 'ArrowDown') {
                              next = current < 0 ? 0 : (current + 1) % items.length;
                            } else if (event.key === 'ArrowUp') {
                              next =
                                current < 0
                                  ? items.length - 1
                                  : (current - 1 + items.length) % items.length;
                            } else if (event.key === 'Home') {
                              next = 0;
                            } else if (event.key === 'End') {
                              next = items.length - 1;
                            } else if (event.key === 'Tab') {
                              setSourceMenuOpen(false);
                              return;
                            } else {
                              return;
                            }
                            event.preventDefault();
                            items[next]?.focus();
                          }}
                        >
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
                                  sourceMenuRef.current
                                    ?.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')
                                    ?.focus();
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
                    </div>
                  ) : null}

                  <div
                    className="flex items-center gap-0.5 shrink-0 rounded-full p-0.5"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setViewMode('grid')}
                      aria-label={copy.collection.gridViewLabel}
                      aria-pressed={viewMode === 'grid'}
                      className="icon-btn"
                      style={{
                        background:
                          viewMode === 'grid' ? 'var(--ailora-surface-subtle)' : 'transparent',
                      }}
                    >
                      <LayoutGrid
                        size={16}
                        weight={viewMode === 'grid' ? 'fill' : 'duotone'}
                        aria-hidden="true"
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
                          viewMode === 'list' ? 'var(--ailora-surface-subtle)' : 'transparent',
                      }}
                    >
                      <List
                        size={16}
                        weight={viewMode === 'list' ? 'fill' : 'duotone'}
                        aria-hidden="true"
                      />
                    </button>
                  </div>
                </div>
              </div>

              {/* Apps Section */}
              {filteredBoards.length > 0 ? (
                <section className="space-y-2.5">
                  <div
                    className={
                      viewMode === 'grid'
                        ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-start'
                        : 'space-y-2'
                    }
                  >
                    {filteredBoards.map((board, bIdx) => {
                      const cfg = parseBoardConfig(board.config_json);
                      const isPinned = board.pinned_to_rail === 1 && !board.archived_to_home_at;
                      const isRenaming = renamingBoardId === board.id;
                      const boardIconSpec = resolveAppIconSpec(board);
                      const selected = selectedBoardIds.includes(board.id);
                      const boardPreview = extractBoardCardPreview(cfg);
                      const boardAccentTone = resolveBoardAccentTone(board.title);
                      const boardDate = formatCollectionDate(board.updated_at, locale, timezone);
                      const boardModeLabel =
                        cfg.app_mode === 'static'
                          ? copy.collection.staticPage
                          : copy.collection.interactiveApp;

                      return (
                        <TiltCard
                          key={board.id}
                          className={
                            viewMode === 'grid'
                              ? 'collection-card collection-card-grid collection-app-card group'
                              : 'collection-card collection-card-list collection-app-card group'
                          }
                          onClick={() => {
                            if (selectMode) toggleBoardSelected(board.id);
                          }}
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            border: selected
                              ? '1px solid var(--ailora-accent-seal)'
                              : '1px solid var(--ailora-border-subtle)',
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
                              className="flex gap-1.5 flex-1 min-w-0"
                            >
                              <input
                                type="text"
                                value={renameBoardTitle}
                                aria-label={copy.fieldTitleLabel}
                                onChange={(e) => setRenameBoardTitle(e.target.value)}
                                autoFocus
                                className="ailora-field flex-1 min-w-0 px-2.5 py-1 text-xs"
                              />
                              <button
                                type="submit"
                                className="icon-btn"
                                aria-label={copy.saveAction}
                              >
                                <Check size={16} weight="fill" aria-hidden="true" />
                              </button>
                            </form>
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
                              className={
                                viewMode === 'grid'
                                  ? 'collection-app-main collection-board-main text-left border-0 bg-transparent p-0 cursor-pointer min-w-0 w-full'
                                  : 'collection-app-main text-left border-0 bg-transparent p-0 cursor-pointer flex items-center gap-3 min-w-0 flex-1'
                              }
                              style={{ color: 'var(--ailora-text-primary)' }}
                            >
                              {viewMode === 'grid' ? (
                                <span
                                  className="collection-app-cover"
                                  data-tone={boardAccentTone}
                                  aria-hidden="true"
                                >
                                  <span className="collection-app-cover-sheet">
                                    <span className="collection-app-cover-rule" />
                                    {boardPreview.heading &&
                                    boardPreview.heading !== board.title ? (
                                      <span className="collection-app-cover-heading">
                                        {boardPreview.heading}
                                      </span>
                                    ) : null}
                                    {boardPreview.body ? (
                                      <span className="collection-app-cover-excerpt">
                                        {boardPreview.body}
                                      </span>
                                    ) : null}
                                  </span>
                                  {!boardPreview.heading || boardPreview.heading === board.title ? (
                                    <span
                                      className="collection-app-cover-fallback"
                                      data-has-excerpt={boardPreview.body ? 'true' : 'false'}
                                    >
                                      <span
                                        className="collection-app-cover-wordmark"
                                        data-wordmark={board.title}
                                      />
                                    </span>
                                  ) : null}
                                </span>
                              ) : null}
                              <span
                                className={
                                  viewMode === 'grid'
                                    ? 'flex items-center gap-2.5 min-w-0'
                                    : 'flex items-center gap-3 min-w-0 flex-1'
                                }
                              >
                                <AppSquircleIcon
                                  spec={boardIconSpec}
                                  size={viewMode === 'grid' ? 48 : 36}
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="flex items-center gap-1.5 min-w-0">
                                    <span className="ailora-serif text-[15px] font-medium truncate">
                                      {board.title}
                                    </span>
                                    {isPinned ? (
                                      <span
                                        className="collection-pin-badge"
                                        title={copy.collection.pinnedToRibbonTitle}
                                        aria-label={copy.collection.pinnedToRibbonTitle}
                                      >
                                        <Pin size={11} weight="fill" aria-hidden="true" />
                                        <span>{copy.collection.pinnedBadge}</span>
                                      </span>
                                    ) : null}
                                  </span>
                                  <span
                                    className="collection-card-meta text-xs mt-0.5 block truncate tabular-nums"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    {viewMode === 'grid'
                                      ? [boardModeLabel, boardDate].filter(Boolean).join(' · ')
                                      : boardModeLabel}
                                  </span>
                                </span>
                              </span>
                            </button>
                          )}

                          {selectMode ? (
                            <div
                              className="flex items-center justify-between gap-2 pt-0.5 shrink-0"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <span
                                className="text-xs"
                                style={{
                                  color: selected
                                    ? 'var(--ailora-accent-seal)'
                                    : 'var(--ailora-text-muted)',
                                }}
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
                                className="collection-select-toggle w-5 h-5 rounded-md flex items-center justify-center cursor-pointer"
                                style={{
                                  background: selected
                                    ? 'var(--ailora-accent-seal)'
                                    : 'var(--ailora-surface-elevated)',
                                  border: selected
                                    ? '1px solid var(--ailora-accent-seal)'
                                    : '1px solid var(--ailora-border-strong)',
                                  color: 'var(--ailora-accent-seal-ink)',
                                }}
                              >
                                {selected ? (
                                  <Check size={16} weight="fill" aria-hidden="true" />
                                ) : null}
                              </button>
                            </div>
                          ) : (
                            <div className="collection-card-actions flex items-center pt-0.5 shrink-0 gap-0.5">
                              <div className="flex items-center gap-0.5">
                                <AppIconPicker
                                  boardId={board.id}
                                  spec={boardIconSpec}
                                  copy={copy.collection}
                                  errorLabel={copy.collectionActionFailed}
                                  onSave={(boardId, spec) =>
                                    onPatchBoard(boardId, { app_icon: spec })
                                  }
                                />
                                <Tooltip
                                  label={isPinned ? copy.moveToCollection : copy.pinToRibbon}
                                >
                                  <button
                                    type="button"
                                    aria-label={isPinned ? copy.moveToCollection : copy.pinToRibbon}

                                    onClick={() =>
                                      void onPatchBoard(board.id, {
                                        pinned_to_rail: !isPinned,
                                        archived_to_home_at: isPinned
                                          ? new Date().toISOString()
                                          : null,
                                      }).catch(() => setActionError(copy.collectionActionFailed))
                                    }
                                    className="icon-btn"
                                  >
                                    {isPinned ? (
                                      <PinOff size={16} weight="duotone" aria-hidden="true" />
                                    ) : (
                                      <Pin size={16} weight="duotone" aria-hidden="true" />
                                    )}
                                  </button>
                                </Tooltip>
                                <Tooltip label={copy.branchRename}>
                                  <button
                                    type="button"
                                    aria-label={copy.branchRename}

                                    onClick={() => {
                                      setRenamingBoardId(board.id);
                                      setRenameBoardTitle(board.title);
                                    }}
                                    className="icon-btn"
                                  >
                                    <Pencil size={16} weight="duotone" aria-hidden="true" />
                                  </button>
                                </Tooltip>
                                <Tooltip label={copy.collection.moveEarlier}>
                                  <button
                                    type="button"
                                    disabled={bIdx === 0}
                                    aria-label={copy.collection.moveEarlier}

                                    onClick={() => void handleMoveBoard(board.id, -1)}
                                    className="icon-btn disabled:opacity-35"
                                  >
                                    <ArrowUp
                                      size={16}
                                      weight="duotone"
                                      aria-hidden="true"
                                      className="ailora-sig sig-lift"
                                    />
                                  </button>
                                </Tooltip>
                                <Tooltip label={copy.collection.moveLater}>
                                  <button
                                    type="button"
                                    disabled={bIdx === filteredBoards.length - 1}
                                    aria-label={copy.collection.moveLater}

                                    onClick={() => void handleMoveBoard(board.id, 1)}
                                    className="icon-btn disabled:opacity-35"
                                  >
                                    <ArrowDown size={16} weight="duotone" aria-hidden="true" />
                                  </button>
                                </Tooltip>
                                <Tooltip label={copy.branchDelete}>
                                  <button
                                    type="button"
                                    aria-label={copy.branchDelete}

                                    onClick={() =>
                                      setDeleteTarget({
                                        kind: 'board',
                                        id: board.id,
                                        mode: 'trash',
                                      })
                                    }
                                    className="icon-btn"
                                  >
                                    <AnimatedTrash size={16} weight="duotone" />
                                  </button>
                                </Tooltip>
                              </div>
                            </div>
                          )}
                        </TiltCard>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              {/* Deliverables & Media Files */}
              {filteredItems.length === 0 && filteredBoards.length === 0 ? (
                <div
                  className="py-14 text-center text-xs ailora-serif rounded-3xl"
                  style={{
                    color: 'var(--ailora-text-muted)',
                    background: 'var(--ailora-surface-paper)',
                    border: '1px dashed var(--ailora-border-subtle)',
                  }}
                >
                  {copy.collection.emptyCollectionHint}
                </div>
              ) : filteredItems.length > 0 ? (
                <div
                  className={
                    viewMode === 'grid'
                      ? 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3'
                      : 'space-y-2'
                  }
                >
                  {filteredItems.map((item) => {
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
                    return (
                      <div
                        key={item.id}
                        data-library-kind={kind}
                        className={
                          viewMode === 'grid'
                            ? 'collection-card collection-card-grid collection-item-card group'
                            : 'collection-card collection-card-list group'
                        }
                        onClick={() => {
                          if (selectMode) toggleItemSelected(item.id);
                        }}
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: selected
                            ? '1px solid var(--ailora-accent-seal)'
                            : '1px solid var(--ailora-border-subtle)',
                          cursor: selectMode ? 'pointer' : undefined,
                        }}
                      >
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
                          className={
                            viewMode === 'grid'
                              ? 'collection-item-main text-left border-0 bg-transparent p-0 cursor-pointer min-w-0 w-full'
                              : 'text-left border-0 bg-transparent p-0 cursor-pointer flex items-center gap-3 min-w-0 flex-1'
                          }
                          style={{ color: 'var(--ailora-text-primary)' }}
                        >
                          {kind === 'image' ? (
                            <div className="overflow-hidden rounded-xl">
                              <img
                                src={`/api/library/${encodeURIComponent(item.id)}/raw`}
                                alt={item.title}
                                width={viewMode === 'grid' ? 400 : 44}
                                height={viewMode === 'grid' ? 144 : 44}
                                loading="lazy"
                                decoding="async"
                                className={
                                  viewMode === 'grid'
                                    ? 'w-full h-36 object-cover transition-transform duration-[var(--ailora-motion-base)] group-hover:scale-[1.03]'
                                    : 'w-11 h-11 object-cover rounded-lg shrink-0'
                                }
                              />
                            </div>
                          ) : kind === 'video' && viewMode === 'grid' ? (
                            <div
                              className="relative overflow-hidden rounded-xl h-36 flex items-center justify-center"
                              style={{ background: 'var(--ailora-surface-subtle)' }}
                            >
                              <video
                                src={`/api/library/${encodeURIComponent(item.id)}/raw`}
                                preload="metadata"
                                muted
                                playsInline
                                className="w-full h-full object-cover"
                              />
                              <span
                                className="absolute inline-flex items-center justify-center w-9 h-9 rounded-full backdrop-blur-md shadow-[0_3px_12px_rgba(0,0,0,0.22)]"
                                style={{
                                  background: 'rgba(38, 34, 29, 0.56)',
                                  color: '#faf7f0',
                                }}
                              >
                                <Play size={16} aria-hidden="true" />
                              </span>
                            </div>
                          ) : null}

                          <div className="flex items-center gap-2.5 min-w-0">
                            {kind !== 'image' ? (
                              <span
                                className="collection-type-icon w-8 h-8 rounded-lg shrink-0 flex items-center justify-center"
                                style={{
                                  background: 'var(--ailora-surface-subtle)',
                                  color:
                                    kind === 'html'
                                      ? 'var(--ailora-accent-seal)'
                                      : kind === 'code'
                                        ? 'var(--ailora-accent-indigo)'
                                        : 'var(--ailora-text-secondary)',
                                }}
                              >
                                <ItemIcon size={16} aria-hidden="true" />
                              </span>
                            ) : null}
                            <div className="min-w-0 flex-1">
                              <div className="ailora-serif text-sm font-medium truncate">
                                {cardDisplayTitle}
                              </div>
                              <div
                                className="collection-item-meta mt-1 flex items-center gap-1.5 text-[11px] tabular-nums"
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

                        {selectMode ? (
                          <div
                            className="flex items-center justify-between gap-2 shrink-0"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <span
                              className="text-xs"
                              style={{
                                color: selected
                                  ? 'var(--ailora-accent-seal)'
                                  : 'var(--ailora-text-muted)',
                              }}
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
                              className="collection-select-toggle w-5 h-5 rounded-md flex items-center justify-center cursor-pointer"
                              style={{
                                background: selected
                                  ? 'var(--ailora-accent-seal)'
                                  : 'var(--ailora-surface-elevated)',
                                border: selected
                                  ? '1px solid var(--ailora-accent-seal)'
                                  : '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-accent-seal-ink)',
                              }}
                            >
                              {selected ? (
                                <Check size={16} weight="fill" aria-hidden="true" />
                              ) : null}
                            </button>
                          </div>
                        ) : (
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
                                    <Pin size={16} weight="duotone" aria-hidden="true" />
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
                                  <AnimatedTrash size={16} weight="duotone" />
                                </button>
                              </Tooltip>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          )}
        </div>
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
              void runTrashAction(target.id, () => permanentDelete(target.id));
              return;
            }
            void runSoftDelete(target);
          }}
        />
      </section>
      <div className="workspace-top-scrim" aria-hidden="true" />
    </div>
  );
}

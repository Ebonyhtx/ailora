import { useEffect, useMemo, useRef, useState } from 'react';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { ConfirmDialog } from './ui/ConfirmDialog.js';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  TextB as Bold,
  BookOpen,
  Calculator,
  CalendarBlank as CalendarDays,
  Check,
  CheckSquare,
  Code as Code2,
  Columns as Columns2,
  DownloadSimple as Download,
  Eye,
  FileCode as FileCode2,
  FileXls as FileSpreadsheet,
  FileText,
  FilmStrip as Film,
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
  DeviceMobile as Smartphone,
  Sparkle as Sparkles,
  Trash as Trash2,
  UploadSimple as Upload,
  MagnifyingGlassPlus as ZoomIn,
  MagnifyingGlassMinus as ZoomOut,
} from '@phosphor-icons/react';
import { Tooltip } from './ui/Tooltip.js';
import type { ThemeId } from '@ailora/design-tokens';
import type { BoardBridgeEnvelope } from '@ailora/protocol';
import { ailoraApi } from '../lib/api.js';
import { buildSandboxedBoardDocument, verifyBoardBridgeMessage } from '../lib/board-bridge.js';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import type {
  BoardConfig,
  BoardRecord,
  ComposerContextRef,
  LibraryItemRecord,
  LocaleCode,
  OfficePreviewPayload,
  TrashListPayload,
} from '../lib/types.js';
import { DeviceFileTree } from './DeviceFileTree.js';

export interface CollectionWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly resolvedTheme: ThemeId;
  readonly docked: boolean;
  readonly allowDockSplit?: boolean | undefined;
  readonly boards: readonly BoardRecord[];
  readonly libraryItems: readonly LibraryItemRecord[];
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
}

type CategoryFilter = 'all' | 'apps' | 'docs' | 'images' | 'videos' | 'files';
type LibraryItemKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'spreadsheet'
  | 'slides'
  | 'document'
  | 'html'
  | 'code'
  | 'markdown'
  | 'binary';

function parseBoardConfig(raw: string): BoardConfig {
  try {
    return JSON.parse(raw) as BoardConfig;
  } catch {
    return {};
  }
}

function formatSeconds(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(safe / 60)).padStart(2, '0');
  const s = String(safe % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function classifyLibraryItem(item: LibraryItemRecord): LibraryItemKind {
  const mime = item.mime_type.toLowerCase();
  const name = item.title.toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    mime.includes('csv') ||
    mime.includes('tab-separated') ||
    /\.(?:xlsx|xls|csv|tsv)$/i.test(name)
  ) {
    return 'spreadsheet';
  }
  if (
    mime.includes('presentation') ||
    mime.includes('powerpoint') ||
    /\.(?:pptx|ppt)$/i.test(name)
  ) {
    return 'slides';
  }
  if (mime.includes('wordprocessing') || mime.includes('msword') || /\.(?:docx|doc)$/i.test(name)) {
    return 'document';
  }
  if (item.artifact_kind === 'html_preview' || mime.includes('html') || /\.html?$/i.test(name)) {
    return 'html';
  }
  if (
    mime.includes('json') ||
    mime.includes('javascript') ||
    mime.includes('typescript') ||
    mime.includes('xml') ||
    mime.includes('yaml') ||
    mime.includes('css') ||
    /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|css|scss|json|yaml|yml|toml|sh|bash|sql|xml)$/i.test(
      name,
    )
  ) {
    return 'code';
  }
  if (
    item.artifact_kind === 'markdown' ||
    mime.includes('markdown') ||
    mime.startsWith('text/') ||
    /\.(?:md|markdown|txt|log)$/i.test(name)
  ) {
    return 'markdown';
  }
  return 'binary';
}

function resolveCodeBadge(title: string, mimeType: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(title.trim())?.[1]?.toUpperCase();
  if (ext) return ext;
  if (mimeType.includes('json')) return 'JSON';
  if (mimeType.includes('html')) return 'HTML';
  return 'CODE';
}

function resolveCollectionBoardIcon(title: string) {
  const t = title.toLowerCase();
  if (/计算|math|calc|算/.test(t)) return Calculator;
  if (/清单|待办|打卡|todo|check|任务/.test(t)) return CheckSquare;
  if (/ppt|幻灯片|简报|slide|演示/.test(t)) return Presentation;
  if (/手机|phone|mobile|屏幕|机型/.test(t)) return Smartphone;
  if (/日记|手记|笔记|书|阅读|散文|doc|note/.test(t)) return BookOpen;
  if (/日程|日历|排期|calendar|schedule|计划/.test(t)) return CalendarDays;
  if (/灵感|想法|画板|spark|idea/.test(t)) return Sparkles;
  return LayoutGrid;
}

function formatDisplayTitle(rawTitle: string, isEn: boolean, mimeType?: string): string {
  const clean = rawTitle.trim();
  if (/^(?:media-generation|generated|upload|tmp)[-_]/i.test(clean) || clean.length > 42) {
    if (mimeType?.startsWith('video/')) {
      return isEn ? 'Generated Video Clip' : '收藏的视频片段';
    }
    if (mimeType?.startsWith('image/')) {
      return isEn ? 'Saved Artwork' : '收藏的画作图片';
    }
  }
  return clean;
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
}: CollectionWorkspaceProps) {
  const isEn = locale === 'en-US';
  const [filter, setFilter] = useState<CategoryFilter>('all');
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
  const [savingDoc, setSavingDoc] = useState(false);
  const [savedDocNotice, setSavedDocNotice] = useState(false);
  const [copiedDoc, setCopiedDoc] = useState(false);
  const [promotingBoard, setPromotingBoard] = useState(false);
  const [officePreview, setOfficePreview] = useState<OfficePreviewPayload | null>(null);
  const [officePreviewLoading, setOfficePreviewLoading] = useState(false);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const docTextareaRef = useRef<HTMLTextAreaElement | null>(null);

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

  const activeBoard = selectedBoardId
    ? (boards.find((b) => b.id === selectedBoardId) ?? null)
    : null;
  const activeBoardCfg = useMemo(
    () => (activeBoard ? parseBoardConfig(activeBoard.config_json) : null),
    [activeBoard],
  );
  const activeBoardHtml =
    activeBoardCfg?.html ?? (activeBoard ? `<p>${activeBoard.title}</p>` : '');
  const initialBoardStateRef = useRef<{
    readonly key: string;
    readonly state: Record<string, unknown>;
  }>({ key: '', state: {} });
  const boardRenderKey = activeBoard
    ? `${activeBoard.id}:${activeBoard.title}:${resolvedTheme}:${activeBoardHtml}`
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
    );
  }, [activeBoard?.id, activeBoard?.title, activeBoardHtml, resolvedTheme]);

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
    if (selectedBoardId) {
      setViewingFilesTree(false);
      setViewingTrash(false);
      setSelectedItemId(null);
      setRenamingDetail(false);
    }
  }, [selectedBoardId]);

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
      if (!activeBoard) return;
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
  }, [activeBoard, onCiteToChat, onPatchBoard]);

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
        const selected = val.slice(start, end) || (isEn ? 'text' : '文字');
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

  const counts = useMemo(() => {
    let docs = 0;
    let images = 0;
    let videos = 0;
    let files = 0;
    let htmlItems = 0;
    for (const item of unlinkedLibraryItems) {
      const k = classifyLibraryItem(item);
      if (k === 'image') images++;
      else if (k === 'video') videos++;
      else if (k === 'html') htmlItems++;
      else if (k === 'markdown' || k === 'document') docs++;
      else files++;
    }
    const apps = boards.length + htmlItems;
    return {
      all: unlinkedLibraryItems.length + boards.length,
      apps,
      docs,
      images,
      videos,
      files,
    };
  }, [boards.length, unlinkedLibraryItems]);

  const filteredItems = unlinkedLibraryItems.filter((item) => {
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
  const filteredBoards = filter === 'all' || filter === 'apps' ? boards : [];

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
  const docDirty = rawText !== savedRawText;
  const docCharCount = useMemo(() => rawText.replace(/\s/g, '').length, [rawText]);
  const docLineCount = useMemo(() => (rawText ? rawText.split(/\r\n|\r|\n/).length : 1), [rawText]);

  const activeHeaderTitle = activeBoard
    ? activeBoard.title
    : activeItem
      ? formatDisplayTitle(activeItem.title, isEn, activeItem.mime_type)
      : viewingTrash
        ? copy.collectionTrashTitle
        : viewingFilesTree
          ? copy.collectionDeviceFiles
          : copy.collectionTitle;

  const activeHeaderSubtitle = activeBoard
    ? (() => {
        const modeLabel =
          activeBoardCfg?.app_mode === 'static'
            ? isEn
              ? 'Static Page'
              : '静态页面'
            : isEn
              ? 'Interactive App'
              : '交互应用';
        const isPinned = activeBoard.pinned_to_rail === 1 && !activeBoard.archived_to_home_at;
        return `${modeLabel} · ${isPinned ? (isEn ? 'Pinned' : '已置顶') : isEn ? 'Archived' : '收在收藏'}`;
      })()
    : activeItem
      ? `${formatDeskDate(activeItem.created_at, locale, timezone)} · ${formatBytesHuman(activeItem.bytes)}${
          activeItem.tags_json?.includes('chat_attachment')
            ? isEn
              ? ' · From chat'
              : ' · 来自对话'
            : ''
        }`
      : viewingTrash
        ? copy.collectionTrashHint
        : null;

  return (
    <section
      aria-label={copy.collectionTitle}
      className="workspace-surface ailora-scroll relative"
      data-docked={docked ? 'true' : 'false'}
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
            {isEn ? 'Drop files to add to Library' : '松手即可收入收藏'}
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
            isViewingDetail
              ? 'flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5'
              : 'flex flex-wrap items-center justify-between gap-3'
          }
        >
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            {isViewingDetail ? (
              <button
                type="button"
                onClick={() => {
                  onSelectBoard(null);
                  setSelectedItemId(null);
                  setViewingFilesTree(false);
                  setViewingTrash(false);
                  setConfirmEmptyTrash(false);
                  if (docked) onToggleDock();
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
                    <Check size={16} aria-hidden="true" />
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
                  className="group/title inline-flex items-center gap-1.5 border-0 bg-transparent p-0 text-left cursor-pointer max-w-full"
                  style={{ color: 'var(--ailora-text-primary)' }}
                >
                  <h1 className="ailora-serif text-xl font-medium m-0 truncate">
                    {activeHeaderTitle}
                  </h1>
                  <Pencil
                    size={16}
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
                  <Upload size={16} aria-hidden="true" />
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
                  <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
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
                    <Check size={16} aria-hidden="true" />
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
                    <Check size={16} aria-hidden="true" />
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
                        {isEn ? 'Cancel' : '取消'}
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
                        {isEn ? 'Confirm Empty' : '确认清空'}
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
                      <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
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
                    className="rounded-full px-3 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <Sparkles size={16} aria-hidden="true" className="ailora-sig sig-sparkle" />
                    <span>{copy.editAppBtn}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() =>
                    onCiteToChat({
                      id: `board:${activeBoard.id}`,
                      kind: 'board',
                      title: activeBoard.title,
                      subtitle: isEn ? 'App' : '应用',
                      board_id: activeBoard.id,
                      ...(activeBoard.entry_library_item_id
                        ? { library_item_id: activeBoard.entry_library_item_id }
                        : {}),
                    })
                  }
                  className="rounded-full px-3 py-1.5 text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Quote size={16} aria-hidden="true" />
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
                  className="rounded-full px-3 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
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
                    <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                  </button>
                </Tooltip>
              </>
            ) : activeItem ? (
              <>
                {activeItemKind === 'html' ? (
                  <>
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
                        <Eye size={16} aria-hidden="true" className="ailora-sig sig-eye" />
                        <span>{isEn ? 'Preview' : '预览'}</span>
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
                        <span>{isEn ? 'Source' : '源码'}</span>
                      </button>
                    </div>

                    {onPromoteLibraryToBoard ? (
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

                    {htmlViewMode === 'source' ? (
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
                            {isEn ? 'Cancel' : '取消'}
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
                          {isEn ? 'Edit' : '编辑源码'}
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
                          {isEn ? 'Read' : '阅读'}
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
                          {isEn ? 'Edit' : '编辑'}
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
                        {isEn ? 'Edit' : '编辑内容'}
                      </button>
                    ) : null}

                    {editingDoc && activeItemKind === 'markdown' ? (
                      <Tooltip label={isEn ? 'Split preview' : '分栏对照'}>
                        <button
                          type="button"
                          aria-label={isEn ? 'Split preview' : '分栏对照'}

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
                          {isEn ? 'Cancel' : '取消'}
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
                        <Check size={16} aria-hidden="true" />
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
                      <span>
                        {copiedDoc ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}
                      </span>
                    </button>
                  </>
                ) : null}

                <button
                  type="button"
                  onClick={() =>
                    onCiteToChat({
                      id: `lib:${activeItem.id}`,
                      kind: 'library',
                      title: formatDisplayTitle(activeItem.title, isEn, activeItem.mime_type),
                      subtitle: formatBytesHuman(activeItem.bytes),
                      library_item_id: activeItem.id,
                      ...(rawText ? { content: rawText.slice(0, 8000) } : {}),
                    })
                  }
                  className="rounded-full px-3 py-1.5 text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Quote size={16} aria-hidden="true" />
                  <span>{copy.citeToChat}</span>
                </button>

                <Tooltip label={isEn ? 'Download' : '下载'}>
                  <a
                    href={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                    download={activeItem.title}
                    aria-label={isEn ? 'Download' : '下载'}

                    className="icon-btn"
                  >
                    <Download size={16} aria-hidden="true" />
                  </a>
                </Tooltip>

                <Tooltip label={copy.branchDelete}>
                  <button
                    type="button"
                    aria-label={copy.branchDelete}

                    onClick={() =>
                      setDeleteTarget({ kind: 'item', id: activeItem.id, mode: 'trash' })
                    }
                    className="icon-btn"
                  >
                    <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                  </button>
                </Tooltip>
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
              <span className="text-xs tabular-nums" style={{ color: 'var(--ailora-text-muted)' }}>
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
                  <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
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
          trashCount === 0 ? (
            <div
              className="py-14 text-center text-xs ailora-serif rounded-3xl"
              style={{
                color: 'var(--ailora-text-muted)',
                background: 'var(--ailora-surface-paper)',
                border: '1px dashed var(--ailora-border-subtle)',
              }}
            >
              {copy.collectionTrashEmpty}
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-start">
              {(trash?.boards ?? []).map((tb) => {
                const daysText = isEn
                  ? `${tb.days_remaining}d left`
                  : `保留 ${tb.days_remaining} 天`;
                const busy = trashBusyId === tb.id;
                const selected = selectedBoardIds.includes(tb.id);
                return (
                  <div
                    key={tb.id}
                    className="rounded-2xl p-4 space-y-3"
                    onClick={() => {
                      if (selectMode) toggleBoardSelected(tb.id);
                    }}
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: selected
                        ? '1px solid var(--ailora-accent-seal)'
                        : '1px solid var(--ailora-border-subtle)',
                      cursor: selectMode ? 'pointer' : undefined,
                    }}
                  >
                    <div className="flex items-start gap-2.5">
                      {selectMode ? (
                        <button
                          type="button"
                          aria-label={copy.collectionSelectedPrefix}
                          aria-pressed={selected}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleBoardSelected(tb.id);
                          }}
                          className="mt-0.5 w-5 h-5 rounded-md shrink-0 flex items-center justify-center cursor-pointer"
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
                          {selected ? <Check size={16} aria-hidden="true" /> : null}
                        </button>
                      ) : null}
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="ailora-serif text-sm font-medium truncate">
                            {tb.title}
                          </span>
                          <span
                            className="rounded-full px-2 py-0.5 text-xs shrink-0"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-accent-seal)',
                            }}
                          >
                            {isEn ? 'App' : '应用'}
                          </span>
                        </div>
                        <div
                          className="text-xs tabular-nums"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {daysText} · {formatDeskDate(tb.deleted_at, locale, timezone)}
                        </div>
                      </div>
                    </div>
                    <div
                      className="flex items-center justify-between gap-2 pt-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        disabled={busy || !onRestoreBoard}
                        onClick={() => {
                          const restore = onRestoreBoard;
                          if (!restore) return;
                          void runTrashAction(tb.id, () => restore(tb.id));
                        }}
                        className="rounded-full px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1 border-0 cursor-pointer disabled:opacity-50"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <RotateCcw
                          size={16}
                          aria-hidden="true"
                          className="ailora-sig sig-refresh"
                        />
                        <span>{copy.collectionRestoreBtn}</span>
                      </button>
                      <button
                        type="button"
                        disabled={busy || !onPermanentDeleteBoard}
                        onClick={() =>
                          setDeleteTarget({ kind: 'board', id: tb.id, mode: 'permanent' })
                        }
                        className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer disabled:opacity-50"
                        style={{
                          background: 'transparent',
                          color: 'var(--ailora-accent-danger)',
                        }}
                      >
                        {copy.collectionDeleteForeverBtn}
                      </button>
                    </div>
                  </div>
                );
              })}

              {(trash?.library_items ?? []).map((ti) => {
                const daysText = isEn
                  ? `${ti.days_remaining}d left`
                  : `保留 ${ti.days_remaining} 天`;
                const busy = trashBusyId === ti.id;
                const selected = selectedItemIds.includes(ti.id);
                return (
                  <div
                    key={ti.id}
                    className="rounded-2xl p-4 space-y-3"
                    onClick={() => {
                      if (selectMode) toggleItemSelected(ti.id);
                    }}
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: selected
                        ? '1px solid var(--ailora-accent-seal)'
                        : '1px solid var(--ailora-border-subtle)',
                      cursor: selectMode ? 'pointer' : undefined,
                    }}
                  >
                    <div className="flex items-start gap-2.5">
                      {selectMode ? (
                        <button
                          type="button"
                          aria-label={copy.collectionSelectedPrefix}
                          aria-pressed={selected}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleItemSelected(ti.id);
                          }}
                          className="mt-0.5 w-5 h-5 rounded-md shrink-0 flex items-center justify-center cursor-pointer"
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
                          {selected ? <Check size={16} aria-hidden="true" /> : null}
                        </button>
                      ) : null}
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="ailora-serif text-sm font-medium truncate">
                            {formatDisplayTitle(ti.title, isEn, ti.mime_type)}
                          </span>
                          <span
                            className="rounded-full px-2 py-0.5 text-xs shrink-0"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-text-secondary)',
                            }}
                          >
                            {formatBytesHuman(ti.bytes)}
                          </span>
                        </div>
                        <div
                          className="text-xs tabular-nums"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {daysText} · {formatDeskDate(ti.deleted_at, locale, timezone)}
                        </div>
                      </div>
                    </div>
                    <div
                      className="flex items-center justify-between gap-2 pt-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        disabled={busy || !onRestoreLibraryItem}
                        onClick={() => {
                          const restore = onRestoreLibraryItem;
                          if (!restore) return;
                          void runTrashAction(ti.id, () => restore(ti.id));
                        }}
                        className="rounded-full px-3 py-1.5 text-xs font-medium inline-flex items-center gap-1 border-0 cursor-pointer disabled:opacity-50"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <RotateCcw
                          size={16}
                          aria-hidden="true"
                          className="ailora-sig sig-refresh"
                        />
                        <span>{copy.collectionRestoreBtn}</span>
                      </button>
                      <button
                        type="button"
                        disabled={busy || !onPermanentDeleteLibraryItem}
                        onClick={() =>
                          setDeleteTarget({ kind: 'item', id: ti.id, mode: 'permanent' })
                        }
                        className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer disabled:opacity-50"
                        style={{
                          background: 'transparent',
                          color: 'var(--ailora-accent-danger)',
                        }}
                      >
                        {copy.collectionDeleteForeverBtn}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : viewingFilesTree ? (
          <DeviceFileTree
            copy={copy}
            locale={locale}
            onCiteFile={onCiteToChat}
            focusTarget={filesFocusTarget}
          />
        ) : activeBoard && activeBoardCfg ? (
          /* Sandboxed App Fullscreen / Split-Docked Viewer */
          <iframe
            ref={iframeRef}
            title={activeBoard.title}
            sandbox="allow-scripts"
            srcDoc={stableBoardSrcDoc}
            className="w-full rounded-[22px] border-0 shadow-[0_8px_30px_rgba(38,34,29,0.06)]"
            style={{
              height: docked ? 'calc(100dvh - 156px)' : 'max(580px, calc(100dvh - 160px))',
              minHeight: docked ? '440px' : '580px',
              background: 'var(--ailora-surface-paper)',
            }}
          />
        ) : activeItem ? (
          activeItemKind === 'html' ? (
            /* Standalone or Archived HTML Item: Live Sandboxed Preview + Source Editor + Promote to Ribbon */
            htmlViewMode === 'preview' ? (
              <iframe
                ref={iframeRef}
                title={activeItem.title}
                sandbox="allow-scripts"
                srcDoc={htmlItemSrcDoc}
                className="w-full rounded-[22px] border-0 shadow-[0_8px_30px_rgba(38,34,29,0.06)]"
                style={{
                  height: docked ? 'calc(100dvh - 156px)' : 'max(580px, calc(100dvh - 160px))',
                  minHeight: docked ? '440px' : '580px',
                  background: 'var(--ailora-surface-paper)',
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
                  className="w-full p-5 border-0 bg-transparent ailora-mono text-[13px] leading-[1.65] resize-y outline-none"
                  style={{
                    color: 'var(--ailora-text-primary)',
                    height: 'clamp(280px, calc(100dvh - 285px), 560px)',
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
                    aria-label={isEn ? 'Zoom out' : '缩小'}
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
                    {imageZoom === 1 ? (isEn ? 'Fit' : '适应') : `${Math.round(imageZoom * 100)}%`}
                  </button>
                  <button
                    type="button"
                    aria-label={isEn ? 'Zoom in' : '放大'}
                    onClick={() => setImageZoom((z) => Math.min(2, Number((z + 0.25).toFixed(2))))}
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
                      {isEn ? 'Clear Box' : '清除框选'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onCiteToChat({
                          id: `lib-crop:${activeItem.id}:${Math.round(regionBox.x)}-${Math.round(regionBox.y)}`,
                          kind: 'library',
                          title: formatDisplayTitle(activeItem.title, isEn, activeItem.mime_type),
                          subtitle: `${Math.round(regionBox.x)}%,${Math.round(regionBox.y)}% – ${Math.round(regionBox.x + regionBox.w)}%,${Math.round(regionBox.y + regionBox.h)}%`,
                          library_item_id: activeItem.id,
                          content: `Selected image region on "${activeItem.title}": x=${Math.round(regionBox.x)}%..${Math.round(regionBox.x + regionBox.w)}%, y=${Math.round(regionBox.y)}%..${Math.round(regionBox.y + regionBox.h)}%`,
                        })
                      }
                      className="ailora-btn ailora-btn-seal ailora-btn-sm rounded-full"
                    >
                      {isEn ? 'Discuss Selected Area' : '把框选区域带去对话'}
                    </button>
                  </div>
                ) : (
                  <span style={{ color: 'var(--ailora-text-muted)' }}>
                    {isEn
                      ? 'Drag across the image to mark a detail for chat'
                      : '在画面上拖曳框选一处细节，可直接带去对话'}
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
                    {isEn ? 'Start' : '起点'} · {formatSeconds(videoStartSec)}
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
                    {isEn ? 'End' : '终点'} · {formatSeconds(videoEndSec)}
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
                      {playingClipRange
                        ? isEn
                          ? 'Pause'
                          : '暂停'
                        : isEn
                          ? 'Play range'
                          : '播放此段'}
                    </span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() =>
                    onCiteToChat({
                      id: `lib-clip:${activeItem.id}:${Math.round(videoStartSec)}-${Math.round(videoEndSec)}`,
                      kind: 'library',
                      title: formatDisplayTitle(activeItem.title, isEn, activeItem.mime_type),
                      subtitle: `${formatSeconds(videoStartSec)} – ${formatSeconds(videoEndSec)}`,
                      library_item_id: activeItem.id,
                      content: `Referenced video clip of "${activeItem.title}": ${formatSeconds(videoStartSec)} to ${formatSeconds(videoEndSec)}`,
                    })
                  }
                  className="ailora-btn ailora-btn-seal rounded-full shrink-0"
                >
                  {isEn ? 'Cite Clip' : '带这段画面去对话'}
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
              className="w-full rounded-[22px] border-0 shadow-[0_8px_30px_rgba(38,34,29,0.06)]"
              style={{
                height: docked ? 'calc(100dvh - 156px)' : 'max(580px, calc(100dvh - 160px))',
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
                  {docLineCount} {isEn ? 'lines' : '行'} · {formatBytesHuman(activeItem.bytes)}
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
                  className="w-full p-5 border-0 bg-transparent ailora-mono text-[13px] leading-[1.65] resize-y outline-none"
                  style={{
                    color: 'var(--ailora-text-primary)',
                    height: 'clamp(280px, calc(100dvh - 295px), 560px)',
                  }}
                />
              ) : (
                <div className="p-5 overflow-x-auto max-h-[66dvh] ailora-scroll">
                  <pre className="ailora-md-pre m-0 border-0 bg-transparent p-0">
                    <code>{rawText || ' '}</code>
                  </pre>
                </div>
              )}
            </div>
          ) : activeItemKind === 'markdown' ? (
            /* Editorial Markdown Manuscript Reader + Quiet Formatting Editor */
            editingDoc ? (
              <div className="collection-doc-sheet rounded-[22px] overflow-hidden">
                <div
                  className="flex flex-wrap items-center gap-1 px-4 py-2"
                  style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
                >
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
                    splitPreview
                      ? 'grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-[var(--ailora-border-subtle)]'
                      : ''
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
                    className="w-full p-5 sm:p-6 border-0 bg-transparent ailora-serif text-[15.5px] leading-[1.82] resize-y outline-none"
                    style={{
                      color: 'var(--ailora-text-primary)',
                      height: 'clamp(260px, calc(100dvh - 300px), 520px)',
                    }}
                  />
                  {splitPreview ? (
                    <div
                      className="p-5 sm:p-6 ailora-serif text-[15.5px] leading-[1.82] overflow-y-auto ailora-scroll"
                      style={{ height: 'clamp(260px, calc(100dvh - 300px), 520px)' }}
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
                    {docCharCount} {isEn ? 'chars' : '字'} · {docLineCount} {isEn ? 'lines' : '行'}
                  </span>
                  <span>{isEn ? 'Ctrl/Cmd+S to save' : '按 Ctrl/Cmd + S 快速保存'}</span>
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
          ) : activeItemKind === 'spreadsheet' ? (
            /* Rich Spreadsheet / CSV Semantic Data Table Viewer */
            <div className="collection-doc-sheet rounded-[22px] p-5 sm:p-6 space-y-4">
              {officePreviewLoading ? (
                <div
                  className="py-12 text-center text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {isEn ? 'Reading spreadsheet…' : '正在解析表格内容…'}
                </div>
              ) : officePreview?.kind === 'table' && officePreview.sheets.length > 0 ? (
                <>
                  {officePreview.sheets.length > 1 ? (
                    <BaseTabs.Root
                      value={String(activeSheetIdx)}
                      onValueChange={(value) => {
                        const next = Number(value);
                        if (Number.isInteger(next)) setActiveSheetIdx(next);
                      }}
                    >
                      <BaseTabs.List
                        aria-label={copy.sheetsTablistLabel}
                        className="flex flex-wrap gap-1.5"
                      >
                        {officePreview.sheets.map((s, sIdx) => (
                          <BaseTabs.Tab
                            key={`${s.name}-${sIdx}`}
                            value={String(sIdx)}
                            id={`sheet-tab-${sIdx}`}
                            aria-controls={`sheet-panel-${sIdx}`}
                            className="rounded-full px-3 py-1 text-xs cursor-pointer"
                            style={{
                              background:
                                activeSheetIdx === sIdx
                                  ? 'var(--ailora-accent-seal)'
                                  : 'var(--ailora-surface-subtle)',
                              color:
                                activeSheetIdx === sIdx
                                  ? 'var(--ailora-accent-seal-ink)'
                                  : 'var(--ailora-text-secondary)',
                              border: '0',
                            }}
                          >
                            {s.name}
                          </BaseTabs.Tab>
                        ))}
                      </BaseTabs.List>
                    </BaseTabs.Root>
                  ) : null}
                  {officePreview.sheets.length > 1
                    ? officePreview.sheets.map((s, idx) =>
                        idx === activeSheetIdx ? null : (
                          <div
                            key={`${s.name}-sheet-panel-${idx}`}
                            id={`sheet-panel-${idx}`}
                            role="tabpanel"
                            aria-labelledby={`sheet-tab-${idx}`}
                            hidden
                          />
                        ),
                      )
                    : null}
                  {(() => {
                    const sheet = officePreview.sheets[activeSheetIdx] ?? officePreview.sheets[0]!;
                    const multiSheets = officePreview.sheets.length > 1;
                    return (
                      <div
                        role={multiSheets ? 'tabpanel' : undefined}
                        id={multiSheets ? `sheet-panel-${activeSheetIdx}` : undefined}
                        aria-labelledby={multiSheets ? `sheet-tab-${activeSheetIdx}` : undefined}
                        className="space-y-4"
                      >
                        <div
                          className="ailora-table-wrapper"
                          role="region"
                          tabIndex={0}
                          aria-label={`${activeItem.title} - ${sheet.name}`}
                        >
                          <table className="ailora-data-table">
                            <thead>
                              <tr>
                                {sheet.headers.map((h, i) => (
                                  <th key={i} scope="col">
                                    {h}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {sheet.rows.map((row, rIdx) => (
                                <tr key={rIdx}>
                                  {row.map((cell, cIdx) => (
                                    <td key={cIdx}>{cell}</td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <div
                          className="text-xs flex items-center justify-between"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          <span className="tabular-nums">
                            {isEn
                              ? `${sheet.rows.length} shown of ${sheet.totalRows} rows`
                              : `显示 ${sheet.rows.length} / 共 ${sheet.totalRows} 行`}
                          </span>
                          <span>{sheet.name}</span>
                        </div>
                      </div>
                    );
                  })()}
                </>
              ) : (
                <div
                  className="py-10 text-center text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {isEn
                    ? 'Unable to parse spreadsheet preview. Use Download above.'
                    : '暂无法预览此表格，请通过右上角下载查看原文件。'}
                </div>
              )}
            </div>
          ) : activeItemKind === 'slides' ? (
            /* Rich Presentation Slide Deck Outline Stage */
            <div className="space-y-3">
              {officePreviewLoading ? (
                <div
                  className="collection-doc-sheet rounded-[22px] p-10 text-center text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {isEn ? 'Reading slides…' : '正在整理幻灯片页面…'}
                </div>
              ) : officePreview?.kind === 'slides' && officePreview.slides.length > 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {officePreview.slides.map((slide) => (
                    <div
                      key={slide.index}
                      className="collection-doc-sheet rounded-[20px] p-5 space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="rounded-full px-2 py-0.5 text-xs tabular-nums"
                          style={{
                            background: 'var(--ailora-surface-subtle)',
                            color: 'var(--ailora-accent-seal)',
                          }}
                        >
                          {isEn ? `Slide ${slide.index}` : `第 ${slide.index} 页`}
                        </span>
                      </div>
                      <h3 className="ailora-serif text-base font-medium m-0">{slide.title}</h3>
                      {slide.bullets.length > 0 ? (
                        <ul
                          className="m-0 pl-4 space-y-1 text-xs leading-relaxed"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {slide.bullets.map((b, i) => (
                            <li key={i}>{b}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <div
                  className="collection-doc-sheet rounded-[22px] p-10 text-center text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {isEn
                    ? 'Unable to preview slides. Use Download above.'
                    : '暂无法预览此演示文稿，请下载原文件查看。'}
                </div>
              )}
            </div>
          ) : activeItemKind === 'document' ? (
            /* Word Document Editorial Reader */
            <article className="collection-doc-sheet mx-auto max-w-[760px] rounded-[22px] px-6 py-7 sm:px-10 sm:py-9 ailora-serif text-[15.5px] leading-[1.84] space-y-4">
              {officePreviewLoading ? (
                <div
                  className="py-8 text-center text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {isEn ? 'Reading document…' : '正在加载文档正文…'}
                </div>
              ) : officePreview?.kind === 'document' && officePreview.paragraphs.length > 0 ? (
                officePreview.paragraphs.map((para, pIdx) => (
                  <p key={pIdx} className="m-0">
                    {para}
                  </p>
                ))
              ) : (
                <div
                  className="py-8 text-center text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {isEn
                    ? 'Use Download above to view this document.'
                    : '请点击右上角下载查看原文档。'}
                </div>
              )}
            </article>
          ) : (
            /* Binary / Downloadable Attachment Card */
            <div className="collection-doc-sheet rounded-[22px] p-10 flex flex-col items-center justify-center gap-4 text-center">
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-accent-indigo)',
                }}
              >
                <FileText size={24} aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <div className="ailora-serif text-base font-medium">{activeItem.title}</div>
                <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {activeItem.mime_type} · {formatBytesHuman(activeItem.bytes)}
                </div>
              </div>
              <a
                href={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                download={activeItem.title}
                className="ailora-btn ailora-btn-paper ailora-btn-sm rounded-full no-underline"
              >
                <Download size={16} aria-hidden="true" />
                <span>{isEn ? 'Download File' : '下载文件'}</span>
              </a>
            </div>
          )
        ) : (
          /* Collection Gallery Landing: Filter Bar with Counts + Apps + Deliverables */
          <div className="space-y-5">
            <div className="flex items-center justify-between gap-2">
              <div className="collection-filter-bar flex items-center gap-1.5 overflow-x-auto pb-0.5 flex-1 min-w-0">
                {(
                  [
                    ['all', isEn ? 'All' : '全部', counts.all],
                    ['apps', isEn ? 'Apps' : '应用', counts.apps],
                    ['docs', isEn ? 'Docs' : '文档', counts.docs],
                    ['images', isEn ? 'Images' : '图片', counts.images],
                    ['videos', isEn ? 'Videos' : '视频', counts.videos],
                    ['files', isEn ? 'Files' : '文件', counts.files],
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
                  aria-label={isEn ? 'Grid view' : '网格视图'}
                  aria-pressed={viewMode === 'grid'}
                  className="icon-btn"
                  style={{
                    background:
                      viewMode === 'grid' ? 'var(--ailora-surface-subtle)' : 'transparent',
                  }}
                >
                  <LayoutGrid size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('list')}
                  aria-label={isEn ? 'List view' : '列表视图'}
                  aria-pressed={viewMode === 'list'}
                  className="icon-btn"
                  style={{
                    background:
                      viewMode === 'list' ? 'var(--ailora-surface-subtle)' : 'transparent',
                  }}
                >
                  <List size={16} aria-hidden="true" />
                </button>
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
                    const CardBoardIcon = resolveCollectionBoardIcon(board.title);
                    const selected = selectedBoardIds.includes(board.id);

                    return (
                      <div
                        key={board.id}
                        className={
                          viewMode === 'grid'
                            ? 'group rounded-2xl p-4 flex flex-col justify-between gap-3 transition-[transform,opacity] duration-[var(--ailora-motion-fast)] hover:-translate-y-0.5 hover:shadow-[0_8px_24px_rgba(38,34,29,0.06)]'
                            : 'group rounded-2xl px-4 py-3 flex items-center justify-between gap-3 '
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
                            <button type="submit" className="icon-btn" aria-label={copy.saveAction}>
                              <Check size={16} aria-hidden="true" />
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
                                onSelectBoard(board.id);
                              }
                            }}
                            className={
                              viewMode === 'grid'
                                ? 'text-left border-0 bg-transparent p-0 cursor-pointer flex items-start gap-3 min-w-0'
                                : 'text-left border-0 bg-transparent p-0 cursor-pointer flex items-center gap-3 min-w-0 flex-1'
                            }
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            <span
                              className="w-9 h-9 rounded-xl shrink-0 flex items-center justify-center"
                              style={{
                                background: 'var(--ailora-surface-subtle)',
                                color: 'var(--ailora-accent-seal)',
                              }}
                            >
                              <CardBoardIcon size={18} aria-hidden="true" />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="ailora-serif text-[15px] font-medium block truncate">
                                {board.title}
                              </span>
                              <span
                                className="text-xs flex items-center gap-1.5 mt-0.5"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                <span>
                                  {cfg.app_mode === 'static'
                                    ? isEn
                                      ? 'Static Page'
                                      : '静态页面'
                                    : isEn
                                      ? 'Interactive App'
                                      : '交互应用'}
                                </span>
                                {isPinned ? (
                                  <span
                                    className="inline-block w-1.5 h-1.5 rounded-full"
                                    style={{ background: 'var(--ailora-accent-seal)' }}
                                    title={isEn ? 'Pinned to ribbon' : '已置顶在书签栏'}
                                  />
                                ) : null}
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
                                ? isEn
                                  ? 'Selected'
                                  : '已选中'
                                : isEn
                                  ? 'Tap to select'
                                  : '点击选择'}
                            </span>
                            <button
                              type="button"
                              aria-label={copy.collectionSelectedPrefix}
                              aria-pressed={selected}
                              onClick={() => toggleBoardSelected(board.id)}
                              className="w-5 h-5 rounded-md flex items-center justify-center cursor-pointer"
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
                              {selected ? <Check size={16} aria-hidden="true" /> : null}
                            </button>
                          </div>
                        ) : (
                          <div className="collection-card-actions flex items-center justify-between pt-0.5 shrink-0 gap-1">
                            <div className="flex items-center gap-0.5">
                              <Tooltip label={isPinned ? copy.moveToCollection : copy.pinToRibbon}>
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
                                    <PinOff size={16} aria-hidden="true" />
                                  ) : (
                                    <Pin size={16} aria-hidden="true" />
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
                                  <Pencil size={16} aria-hidden="true" />
                                </button>
                              </Tooltip>
                              <Tooltip label={isEn ? 'Move earlier' : '前移'}>
                                <button
                                  type="button"
                                  disabled={bIdx === 0}
                                  aria-label={isEn ? 'Move earlier' : '前移'}

                                  onClick={() => void handleMoveBoard(board.id, -1)}
                                  className="icon-btn disabled:opacity-35"
                                >
                                  <ArrowUp
                                    size={16}
                                    aria-hidden="true"
                                    className="ailora-sig sig-lift"
                                  />
                                </button>
                              </Tooltip>
                              <Tooltip label={isEn ? 'Move later' : '后移'}>
                                <button
                                  type="button"
                                  disabled={bIdx === filteredBoards.length - 1}
                                  aria-label={isEn ? 'Move later' : '后移'}

                                  onClick={() => void handleMoveBoard(board.id, 1)}
                                  className="icon-btn disabled:opacity-35"
                                >
                                  <ArrowDown size={16} aria-hidden="true" />
                                </button>
                              </Tooltip>
                            </div>
                            <Tooltip label={copy.branchDelete}>
                              <button
                                type="button"
                                aria-label={copy.branchDelete}

                                onClick={() =>
                                  setDeleteTarget({ kind: 'board', id: board.id, mode: 'trash' })
                                }
                                className="icon-btn"
                              >
                                <Trash2
                                  size={16}
                                  aria-hidden="true"
                                  className="ailora-sig sig-trash"
                                />
                              </button>
                            </Tooltip>
                          </div>
                        )}
                      </div>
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
                {isEn
                  ? 'Nothing collected yet — drop files here, upload, or ask to build an app.'
                  : '这里还静悄悄的，拖入或上传文件，或让人帮你搭个小应用就会收在这里'}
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
                  const cardDisplayTitle = formatDisplayTitle(item.title, isEn, item.mime_type);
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
                  return (
                    <div
                      key={item.id}
                      data-library-kind={kind}
                      className={
                        viewMode === 'grid'
                          ? 'collection-card group rounded-2xl p-3.5 flex flex-col justify-between gap-2.5 transition-[transform,opacity] duration-[var(--ailora-motion-fast)] hover:-translate-y-0.5 hover:shadow-[0_8px_24px_rgba(38,34,29,0.06)]'
                          : 'collection-card group rounded-2xl px-4 py-2.5 flex items-center justify-between gap-3 '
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
                            setSelectedItemId(item.id);
                          }
                        }}
                        title={item.title}
                        className={
                          viewMode === 'grid'
                            ? 'text-left border-0 bg-transparent p-0 cursor-pointer space-y-2.5 min-w-0'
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
                            {viewMode === 'list' ? (
                              <div
                                className="text-xs truncate"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {formatBytesHuman(item.bytes)} ·{' '}
                                {formatDeskDate(item.created_at, locale, timezone)}
                              </div>
                            ) : null}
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
                              ? isEn
                                ? 'Selected'
                                : '已选中'
                              : isEn
                                ? 'Tap to select'
                                : '点击选择'}
                          </span>
                          <button
                            type="button"
                            aria-label={copy.collectionSelectedPrefix}
                            aria-pressed={selected}
                            onClick={() => toggleItemSelected(item.id)}
                            className="w-5 h-5 rounded-md flex items-center justify-center cursor-pointer"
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
                            {selected ? <Check size={16} aria-hidden="true" /> : null}
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2 text-xs shrink-0">
                          {viewMode === 'grid' ? (
                            <span
                              className="flex items-center gap-1.5 truncate"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {fromChat ? (
                                <span
                                  className="rounded-full px-1.5 py-0.5 text-xs"
                                  style={{
                                    background: 'var(--ailora-surface-subtle)',
                                    color: 'var(--ailora-text-secondary)',
                                  }}
                                >
                                  {isEn ? 'From chat' : '来自对话'}
                                </span>
                              ) : kind === 'html' ? (
                                <span
                                  className="rounded-full px-1.5 py-0.5 text-xs"
                                  style={{
                                    background: 'var(--ailora-surface-subtle)',
                                    color: 'var(--ailora-accent-seal)',
                                  }}
                                >
                                  {isEn ? 'Web App' : '网页应用'}
                                </span>
                              ) : null}
                              <span>{formatBytesHuman(item.bytes)}</span>
                              <span>·</span>
                              <span>{formatDeskDate(item.created_at, locale, timezone)}</span>
                            </span>
                          ) : null}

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
                                <Trash2
                                  size={16}
                                  aria-hidden="true"
                                  className="ailora-sig sig-trash"
                                />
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
  );
}

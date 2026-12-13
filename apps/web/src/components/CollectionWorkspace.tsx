import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  FileText,
  Film,
  FolderTree,
  Image as ImageIcon,
  LayoutGrid,
  List,
  Maximize2,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Quote,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import type { ThemeId } from '@ailora/design-tokens';
import type { BoardBridgeEnvelope } from '@ailora/protocol';
import { ailoraApi } from '../lib/api.js';
import { buildSandboxedBoardDocument, verifyBoardBridgeMessage } from '../lib/board-bridge.js';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import type { BoardConfig, BoardRecord, LibraryItemRecord, LocaleCode } from '../lib/types.js';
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
  readonly onCiteToChat: (text: string) => void;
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
}

type CategoryFilter = 'all' | 'docs' | 'images' | 'videos' | 'files' | 'apps';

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
}: CollectionWorkspaceProps) {
  const [filter, setFilter] = useState<CategoryFilter>('all');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [viewingFilesTree, setViewingFilesTree] = useState(false);
  const [internalSelectedItemId, setInternalSelectedItemId] = useState<string | null>(null);
  const selectedItemId =
    externalSelectedItemId !== undefined ? externalSelectedItemId : internalSelectedItemId;
  const setSelectedItemId = (nextId: string | null) => {
    setInternalSelectedItemId(nextId);
    onSelectItem?.(nextId);
  };
  const [rawText, setRawText] = useState('');
  const [editingDoc, setEditingDoc] = useState(false);

  const [renamingBoardId, setRenamingBoardId] = useState<string | null>(null);
  const [renameBoardTitle, setRenameBoardTitle] = useState('');

  // Image region selection (%) state
  const imgContainerRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const [regionBox, setRegionBox] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);

  // Video segment mark state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoStartSec, setVideoStartSec] = useState<number>(0);
  const [videoEndSec, setVideoEndSec] = useState<number>(15);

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

  useEffect(() => {
    if (selectedBoardId) {
      setViewingFilesTree(false);
      setSelectedItemId(null);
    }
  }, [selectedBoardId]);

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
    setEditingDoc(false);
    setVideoStartSec(0);
    setVideoEndSec(15);

    const isMedia =
      activeItem.mime_type.startsWith('image/') || activeItem.mime_type.startsWith('video/');
    if (!isMedia) {
      void ailoraApi
        .getLibraryRawText(activeItem.id)
        .then((txt) => setRawText(txt))
        .catch(() => setRawText(''));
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
    await onReorderBoards(copyIds);
  };

  const boardTitleSet = new Set(boards.map((b) => b.title));
  const filteredItems = libraryItems.filter((item) => {
    if (item.artifact_kind === 'html_preview' && boardTitleSet.has(item.title)) {
      return false;
    }
    const isImg = item.mime_type.startsWith('image/');
    const isVid = item.mime_type.startsWith('video/');
    const isDoc =
      item.artifact_kind === 'markdown' ||
      item.mime_type.includes('markdown') ||
      item.mime_type.startsWith('text/');
    if (filter === 'apps') return false;
    if (filter === 'images') return isImg;
    if (filter === 'videos') return isVid;
    if (filter === 'docs') return !isImg && !isVid && isDoc;
    if (filter === 'files') return !isImg && !isVid && !isDoc;
    return true;
  });
  const filteredBoards = filter === 'all' || filter === 'apps' ? boards : [];

  const isViewingDetail = Boolean(activeBoard || activeItem || viewingFilesTree);

  return (
    <section
      aria-label={copy.collectionTitle}
      className="workspace-surface ailora-scroll"
      data-docked={docked ? 'true' : 'false'}
    >
      <div className={docked ? 'space-y-4' : 'mx-auto max-w-[920px] space-y-5'}>
        {/* Header */}
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {isViewingDetail ? (
              <button
                type="button"
                onClick={() => {
                  onSelectBoard(null);
                  setSelectedItemId(null);
                  setViewingFilesTree(false);
                  if (docked) onToggleDock();
                }}
                aria-label={copy.backLabel}
                className="icon-btn min-w-[36px] min-h-[36px]"
              >
                <ArrowLeft size={17} aria-hidden="true" />
              </button>
            ) : null}
            <h1 className="ailora-serif text-xl font-medium m-0 truncate">
              {activeBoard
                ? activeBoard.title
                : activeItem
                  ? activeItem.title
                  : viewingFilesTree
                    ? copy.collectionDeviceFiles
                    : copy.collectionTitle}
            </h1>
          </div>

          <div className="flex items-center gap-1.5">
            {!isViewingDetail ? (
              <>
                <input
                  ref={uploadInputRef}
                  type="file"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void onUploadFile(f);
                    e.currentTarget.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => uploadInputRef.current?.click()}
                  className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Upload size={13} aria-hidden="true" />
                  <span>{copy.collectionUpload}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onSelectBoard(null);
                    setSelectedItemId(null);
                    setViewingFilesTree(true);
                  }}
                  className="rounded-full px-3.5 py-1.5 text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <FolderTree size={13} aria-hidden="true" />
                  <span>{copy.collectionDeviceFiles}</span>
                </button>
                {allowDockSplit ? (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={docked ? copy.navExpandFull : copy.navDockSplit}
                    data-tooltip={docked ? copy.navExpandFull : copy.navDockSplit}
                    onClick={onToggleDock}
                  >
                    {docked ? (
                      <Maximize2 size={17} aria-hidden="true" />
                    ) : (
                      <PanelRight size={17} aria-hidden="true" />
                    )}
                  </button>
                ) : null}
              </>
            ) : allowDockSplit ? (
              <button
                type="button"
                className="icon-btn"
                aria-label={docked ? copy.navExpandFull : copy.navDockSplit}
                data-tooltip={docked ? copy.navExpandFull : copy.navDockSplit}
                onClick={onToggleDock}
              >
                {docked ? (
                  <Maximize2 size={17} aria-hidden="true" />
                ) : (
                  <PanelRight size={17} aria-hidden="true" />
                )}
              </button>
            ) : null}
          </div>
        </header>

        {/* Device Linux-style File Tree View */}
        {viewingFilesTree ? (
          <DeviceFileTree copy={copy} onCiteFile={onCiteToChat} />
        ) : activeBoard && activeBoardCfg ? (
          /* Sandboxed App Fullscreen / Split-Docked Viewer */
          (() => {
            const appModeLabel =
              activeBoardCfg.app_mode === 'static'
                ? locale === 'en-US'
                  ? 'Static Page'
                  : '静态页面'
                : locale === 'en-US'
                  ? 'Interactive App'
                  : '交互应用';
            return (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span
                    className="rounded-full px-2.5 py-0.5 text-xs"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    {appModeLabel}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {onEditAppInChat ? (
                      <button
                        type="button"
                        onClick={() => onEditAppInChat(activeBoard.title)}
                        className="rounded-full px-3 py-1.5 text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <Sparkles size={12} aria-hidden="true" />
                        <span>{copy.editAppBtn}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => onCiteToChat(`> 关于应用「${activeBoard.title}」：\n`)}
                      className="rounded-full px-3 py-1.5 text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <Quote size={12} aria-hidden="true" />
                      <span>{copy.citeToChat}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void onPatchBoard(activeBoard.id, {
                          pinned_to_rail: activeBoard.pinned_to_rail !== 1,
                          archived_to_home_at:
                            activeBoard.pinned_to_rail === 1 ? new Date().toISOString() : null,
                        })
                      }
                      className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {activeBoard.pinned_to_rail === 1 ? copy.moveToCollection : copy.pinToRibbon}
                    </button>
                  </div>
                </div>

                <iframe
                  ref={iframeRef}
                  title={activeBoard.title}
                  sandbox="allow-scripts"
                  srcDoc={stableBoardSrcDoc}
                  className="w-full rounded-2xl border-0"
                  style={{
                    height: docked ? 'calc(100dvh - 176px)' : 'max(580px, calc(100dvh - 180px))',
                    minHeight: docked ? '440px' : '580px',
                    background: 'var(--ailora-surface-paper)',
                  }}
                />
              </div>
            );
          })()
        ) : activeItem ? (
          /* Media / Document Viewer with Annotation & Inline Editing */
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                {formatDeskDate(activeItem.created_at, locale, timezone)}
              </span>
              <div className="flex items-center gap-2">
                {!activeItem.mime_type.startsWith('image/') &&
                !activeItem.mime_type.startsWith('video/') ? (
                  editingDoc ? (
                    <button
                      type="button"
                      onClick={async () => {
                        await onUpdateLibraryItem(activeItem.id, { content_text: rawText });
                        setEditingDoc(false);
                      }}
                      className="rounded-full px-3.5 py-1.5 text-xs font-medium border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal-ink)',
                      }}
                    >
                      {copy.docSaveBtn}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setEditingDoc(true)}
                      className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {copy.branchRename === 'Rename' ? 'Edit' : '编辑内容'}
                    </button>
                  )
                ) : null}

                <button
                  type="button"
                  onClick={() => onCiteToChat(`> 参照「${activeItem.title}」：\n`)}
                  className="rounded-full px-3 py-1.5 text-xs inline-flex items-center gap-1.5 border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Quote size={12} aria-hidden="true" />
                  <span>{copy.citeToChat}</span>
                </button>
              </div>
            </div>

            {activeItem.mime_type.startsWith('image/') ? (
              <div className="space-y-3">
                <div
                  ref={imgContainerRef}
                  className="relative inline-block max-w-full select-none overflow-hidden rounded-2xl cursor-crosshair"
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
                    draggable={false}
                    className="block max-w-full max-h-[64dvh] rounded-2xl"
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
                {regionBox && regionBox.w > 1 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        onCiteToChat(
                          `> 图片区域「${activeItem.title}」(${Math.round(regionBox.x)}%,${Math.round(regionBox.y)}% – ${Math.round(regionBox.x + regionBox.w)}%,${Math.round(regionBox.y + regionBox.h)}%)：\n`,
                        )
                      }
                      className="rounded-full px-3.5 py-1.5 text-xs font-medium border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal-ink)',
                      }}
                    >
                      {locale === 'en-US' ? 'Discuss Selected Area' : '把框选区域带去对话'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRegionBox(null)}
                      className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {locale === 'en-US' ? 'Clear Box' : '清除框选'}
                    </button>
                  </div>
                ) : (
                  <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                    {locale === 'en-US'
                      ? 'Drag across the image to highlight an area to discuss.'
                      : '在图片上拖曳框选区域，可直接带去对话。'}
                  </div>
                )}
              </div>
            ) : activeItem.mime_type.startsWith('video/') ? (
              <div className="space-y-3">
                <video
                  ref={videoRef}
                  src={`/api/library/${encodeURIComponent(activeItem.id)}/raw`}
                  preload="auto"
                  controls
                  onLoadedMetadata={(e) => {
                    const dur = Math.ceil(e.currentTarget.duration || 0);
                    if (dur > 0 && videoEndSec > dur) {
                      setVideoEndSec(Math.max(1, dur));
                    }
                  }}
                  className="w-full max-h-[60dvh] rounded-2xl"
                  style={{ background: 'var(--ailora-surface-subtle)' }}
                />
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      const t = videoRef.current?.currentTime ?? 0;
                      setVideoStartSec(Math.floor(t));
                      if (videoEndSec < t) setVideoEndSec(Math.ceil(t + 5));
                    }}
                    className="rounded-full px-3 py-1.5 border-0 cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    {locale === 'en-US' ? 'Mark Start' : '设当前为起点'} (
                    {formatSeconds(videoStartSec)})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const t = videoRef.current?.currentTime ?? 0;
                      setVideoEndSec(Math.max(videoStartSec + 1, Math.ceil(t)));
                    }}
                    className="rounded-full px-3 py-1.5 border-0 cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    {locale === 'en-US' ? 'Mark End' : '设当前为终点'} ({formatSeconds(videoEndSec)}
                    )
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onCiteToChat(
                        `> 视频片段「${activeItem.title}」(${formatSeconds(videoStartSec)} – ${formatSeconds(videoEndSec)})：\n`,
                      )
                    }
                    className="rounded-full px-3.5 py-1.5 font-medium border-0 cursor-pointer"
                    style={{
                      background: 'var(--ailora-accent-seal)',
                      color: 'var(--ailora-accent-seal-ink)',
                    }}
                  >
                    {locale === 'en-US' ? 'Cite Clip' : '带这段画面去对话'}
                  </button>
                </div>
              </div>
            ) : editingDoc ? (
              <textarea
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                rows={16}
                className="w-full rounded-2xl p-4 ailora-serif text-sm leading-relaxed resize-y"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  border: '1px solid var(--ailora-border-strong)',
                  color: 'var(--ailora-text-primary)',
                }}
              />
            ) : (
              <div
                className="rounded-2xl p-5 ailora-serif text-[15.5px] leading-relaxed"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                {renderLiteraryMarkdown(rawText || ' ')}
              </div>
            )}
          </div>
        ) : (
          /* Collection Grid + Apps Shelf */
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['all', locale === 'en-US' ? 'All' : '全部'],
                    ['apps', locale === 'en-US' ? 'Apps' : '应用'],
                    ['docs', locale === 'en-US' ? 'Docs' : '文档'],
                    ['images', locale === 'en-US' ? 'Images' : '图片'],
                    ['videos', locale === 'en-US' ? 'Videos' : '视频'],
                    ['files', locale === 'en-US' ? 'Files' : '文件'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setFilter(key)}
                    className="rounded-full px-3.5 py-1.5 text-xs font-medium cursor-pointer transition-colors"
                    style={{
                      background:
                        filter === key
                          ? 'var(--ailora-surface-subtle)'
                          : 'var(--ailora-surface-paper)',
                      color:
                        filter === key
                          ? 'var(--ailora-text-primary)'
                          : 'var(--ailora-text-secondary)',
                      border:
                        filter === key
                          ? '1.5px solid var(--ailora-accent-seal)'
                          : '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setViewMode('grid')}
                  aria-label={locale === 'en-US' ? 'Grid view' : '网格视图'}
                  aria-pressed={viewMode === 'grid'}
                  className="icon-btn min-w-[34px] min-h-[34px]"
                >
                  <LayoutGrid size={15} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('list')}
                  aria-label={locale === 'en-US' ? 'List view' : '列表视图'}
                  aria-pressed={viewMode === 'list'}
                  className="icon-btn min-w-[34px] min-h-[34px]"
                >
                  <List size={15} aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Apps Section */}
            {filteredBoards.length > 0 ? (
              <section className="space-y-2.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                  {filteredBoards.map((board, bIdx) => {
                    const cfg = parseBoardConfig(board.config_json);
                    const isPinned = board.pinned_to_rail === 1 && !board.archived_to_home_at;
                    const isRenaming = renamingBoardId === board.id;

                    return (
                      <div
                        key={board.id}
                        className="rounded-2xl p-3.5 flex flex-col justify-between gap-3"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        {isRenaming ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              const next = renameBoardTitle.trim();
                              setRenamingBoardId(null);
                              if (next) void onPatchBoard(board.id, { title: next });
                            }}
                            className="flex gap-1.5"
                          >
                            <input
                              type="text"
                              value={renameBoardTitle}
                              onChange={(e) => setRenameBoardTitle(e.target.value)}
                              autoFocus
                              className="flex-1 min-w-0 rounded-xl px-2.5 py-1 text-xs"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                border: '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            />
                            <button type="submit" className="icon-btn min-w-[30px] min-h-[30px]">
                              <Check size={13} aria-hidden="true" />
                            </button>
                          </form>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onSelectBoard(board.id)}
                            className="text-left border-0 bg-transparent p-0 cursor-pointer space-y-1"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            <div className="flex items-center gap-2">
                              <LayoutGrid
                                size={15}
                                aria-hidden="true"
                                style={{ color: 'var(--ailora-accent-seal)' }}
                              />
                              <span className="ailora-serif text-base font-medium truncate">
                                {board.title}
                              </span>
                            </div>
                            <div
                              className="text-[11px]"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {cfg.app_mode === 'static'
                                ? locale === 'en-US'
                                  ? 'Static Page'
                                  : '静态页面'
                                : locale === 'en-US'
                                  ? 'Interactive App'
                                  : '交互应用'}
                            </div>
                          </button>
                        )}

                        <div className="flex items-center justify-between pt-1">
                          <div className="flex items-center gap-0.5">
                            <button
                              type="button"
                              aria-label={isPinned ? copy.moveToCollection : copy.pinToRibbon}
                              data-tooltip={isPinned ? copy.moveToCollection : copy.pinToRibbon}
                              onClick={() =>
                                void onPatchBoard(board.id, {
                                  pinned_to_rail: !isPinned,
                                  archived_to_home_at: isPinned ? new Date().toISOString() : null,
                                })
                              }
                              className="icon-btn min-w-[30px] min-h-[30px]"
                            >
                              {isPinned ? (
                                <PinOff size={13} aria-hidden="true" />
                              ) : (
                                <Pin size={13} aria-hidden="true" />
                              )}
                            </button>
                            <button
                              type="button"
                              aria-label={copy.branchRename}
                              data-tooltip={copy.branchRename}
                              onClick={() => {
                                setRenamingBoardId(board.id);
                                setRenameBoardTitle(board.title);
                              }}
                              className="icon-btn min-w-[30px] min-h-[30px]"
                            >
                              <Pencil size={13} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={bIdx === 0}
                              aria-label={locale === 'en-US' ? 'Move earlier' : '前移'}
                              data-tooltip={locale === 'en-US' ? 'Move earlier' : '前移'}
                              onClick={() => void handleMoveBoard(board.id, -1)}
                              className="icon-btn min-w-[30px] min-h-[30px] disabled:opacity-35"
                            >
                              <ArrowUp size={13} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={bIdx === filteredBoards.length - 1}
                              aria-label={locale === 'en-US' ? 'Move later' : '后移'}
                              data-tooltip={locale === 'en-US' ? 'Move later' : '后移'}
                              onClick={() => void handleMoveBoard(board.id, 1)}
                              className="icon-btn min-w-[30px] min-h-[30px] disabled:opacity-35"
                            >
                              <ArrowDown size={13} aria-hidden="true" />
                            </button>
                          </div>
                          <button
                            type="button"
                            aria-label={copy.branchDelete}
                            data-tooltip={copy.branchDelete}
                            onClick={() => void onDeleteBoard(board.id)}
                            className="icon-btn min-w-[30px] min-h-[30px]"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : null}

            {/* Deliverables & Media Files */}
            {filteredItems.length === 0 && filteredBoards.length === 0 ? (
              <div
                className="py-12 text-center text-xs ailora-serif"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {locale === 'en-US'
                  ? 'Nothing collected yet — upload files or ask to build an app.'
                  : '这里还空着，上传文件或新建应用后会安静收在这里'}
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
                  const isImg = item.mime_type.startsWith('image/');
                  const isVid = item.mime_type.startsWith('video/');
                  const fromChat = Boolean(item.tags_json?.includes('chat_attachment'));
                  return (
                    <div
                      key={item.id}
                      className={
                        viewMode === 'grid'
                          ? 'rounded-2xl p-3.5 flex flex-col justify-between gap-2.5'
                          : 'rounded-2xl px-4 py-2.5 flex items-center justify-between gap-3'
                      }
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedItemId(item.id)}
                        className={
                          viewMode === 'grid'
                            ? 'text-left border-0 bg-transparent p-0 cursor-pointer space-y-2'
                            : 'text-left border-0 bg-transparent p-0 cursor-pointer flex items-center gap-3 min-w-0 flex-1'
                        }
                        style={{ color: 'var(--ailora-text-primary)' }}
                      >
                        {isImg ? (
                          <img
                            src={`/api/library/${encodeURIComponent(item.id)}/raw`}
                            alt={item.title}
                            className={
                              viewMode === 'grid'
                                ? 'w-full h-32 object-cover rounded-xl'
                                : 'w-11 h-11 object-cover rounded-lg shrink-0'
                            }
                          />
                        ) : null}
                        <div className="flex items-center gap-2 min-w-0">
                          {isImg ? (
                            <ImageIcon size={14} aria-hidden="true" className="shrink-0" />
                          ) : isVid ? (
                            <Film size={14} aria-hidden="true" className="shrink-0" />
                          ) : (
                            <FileText size={14} aria-hidden="true" className="shrink-0" />
                          )}
                          <span className="ailora-serif text-sm font-medium truncate">
                            {item.title}
                          </span>
                        </div>
                      </button>

                      <div className="flex items-center justify-between gap-2 text-[11px] shrink-0">
                        <span
                          className="flex items-center gap-1.5"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {fromChat ? (
                            <span
                              className="rounded-full px-1.5 py-0.5 text-[10px]"
                              style={{
                                background: 'var(--ailora-surface-subtle)',
                                color: 'var(--ailora-text-secondary)',
                              }}
                            >
                              {locale === 'en-US' ? 'From chat' : '来自对话'}
                            </span>
                          ) : null}
                          <span>{formatDeskDate(item.created_at, locale, timezone)}</span>
                        </span>
                        <button
                          type="button"
                          aria-label={copy.branchDelete}
                          onClick={() => void onDeleteLibraryItem(item.id)}
                          className="icon-btn min-w-[28px] min-h-[28px]"
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}

import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArrowUUpLeft as ArchiveRestore,
  BookmarkSimple as Bookmark,
  BookOpen,
  Calculator,
  CalendarBlank as CalendarDays,
  Check,
  CheckSquare,
  CaretUp as ChevronUp,
  Compass,
  SquaresFour as LayoutGrid,
  ChatCircle as MessageCircle,
  PencilSimple as Pencil,
  PushPin as Pin,
  PushPinSlash as PinOff,
  Plus,
  PresentationChart as Presentation,
  MagnifyingGlass as Search,
  GearSix as Settings,
  DeviceMobile as Smartphone,
  Sparkle as Sparkles,
  Trash as Trash2,
} from '@phosphor-icons/react';
import type { PresenceState, ProgressState } from '@ailora/protocol';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  BoardRecord,
  CharacterAvatarConfig,
  PresetAvatarId,
  ThreadRecord,
  WorkspaceView,
} from '../lib/types.js';
import { CompanionVisual } from './PortraitFrame.js';

function resolveBoardIcon(title: string) {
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

export interface TopCompanionBarProps {
  readonly copy: CopyBundle;
  readonly displayName: string;
  readonly presence: PresenceState;
  readonly progress: ProgressState;
  readonly liveVideoEnabled: boolean;
  readonly presetId?: PresetAvatarId | undefined;
  readonly avatarConfig?: CharacterAvatarConfig | undefined;
  readonly ribbonOpen: boolean;
  readonly companionPanelOpen: boolean;
  readonly workspaceView: WorkspaceView;
  readonly activeBoardId: string | null;
  readonly threads: readonly ThreadRecord[];
  readonly activeThreadId: string;
  readonly pinnedBoards: readonly BoardRecord[];
  readonly onClickCompanion: () => void;
  readonly onFoldRibbon: () => void;
  readonly onClickDialogueIcon: () => void;
  readonly onOpenWatch: () => void;
  readonly onOpenCollection: () => void;
  readonly onOpenBoard: (boardId: string) => void;
  readonly onWhisperCreateApp: () => void;
  readonly onOpenSearch: () => void;
  readonly onOpenSettings: () => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onCreateBranch: () => Promise<void>;
  readonly onRenameBranch: (threadId: string, title: string) => Promise<void>;
  readonly onTogglePinBranch: (threadId: string, pinned: boolean) => Promise<void>;
  readonly onToggleArchiveBranch: (threadId: string, archived: boolean) => Promise<void>;
  readonly onDeleteBranch: (threadId: string) => Promise<void>;
}

export function TopCompanionBar({
  copy,
  displayName,
  presence,
  progress,
  liveVideoEnabled,
  presetId = 'companion',
  avatarConfig,
  ribbonOpen,
  companionPanelOpen,
  workspaceView,
  activeBoardId,
  threads,
  activeThreadId,
  pinnedBoards,
  onClickCompanion,
  onFoldRibbon,
  onClickDialogueIcon,
  onOpenWatch,
  onOpenCollection,
  onOpenBoard,
  onWhisperCreateApp,
  onOpenSearch,
  onOpenSettings,
  onSelectThread,
  onCreateBranch,
  onRenameBranch,
  onTogglePinBranch,
  onToggleArchiveBranch,
  onDeleteBranch,
}: TopCompanionBarProps) {
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [creatingBranch, setCreatingBranch] = useState(false);
  const [editingBranchId, setEditingBranchId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const anchorContainerRef = useRef<HTMLDivElement | null>(null);

  const progressActive = progress !== 'idle';
  const captionText = progressActive
    ? copy.progressLabels[progress]
    : presence === 'idle'
      ? displayName || 'Ailora'
      : copy.presenceLabels[presence];
  const isLiveState =
    progressActive ||
    presence === 'listening' ||
    presence === 'thinking' ||
    presence === 'working' ||
    presence === 'wait';

  const mainThread = threads.find((t) => t.kind === 'main');
  const activeBranches = threads.filter((t) => t.kind === 'branch' && !t.archived_at);
  const archivedBranches = threads.filter((t) => t.kind === 'branch' && Boolean(t.archived_at));

  useEffect(() => {
    const canFoldRibbon = ribbonOpen && workspaceView === 'dialogue' && !companionPanelOpen;
    if (!branchMenuOpen && !canFoldRibbon) return;
    const onPointerDown = (evt: MouseEvent) => {
      if (anchorContainerRef.current && !anchorContainerRef.current.contains(evt.target as Node)) {
        setBranchMenuOpen(false);
        setConfirmDeleteId(null);
        if (canFoldRibbon) {
          onFoldRibbon();
        }
      }
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') {
        if (branchMenuOpen) {
          setBranchMenuOpen(false);
          setConfirmDeleteId(null);
        } else if (canFoldRibbon) {
          onFoldRibbon();
        }
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [branchMenuOpen, companionPanelOpen, onFoldRibbon, ribbonOpen, workspaceView]);

  const handleDialogueButtonClick = () => {
    if (workspaceView !== 'dialogue') {
      setBranchMenuOpen(false);
      onClickDialogueIcon();
      return;
    }
    setBranchMenuOpen((open) => !open);
  };

  const handleCreateBranch = async () => {
    if (creatingBranch) return;
    setCreatingBranch(true);
    try {
      await onCreateBranch();
      setBranchMenuOpen(false);
    } finally {
      setCreatingBranch(false);
    }
  };

  const commitRename = async (id: string) => {
    const trimmed = editingTitle.trim();
    setEditingBranchId(null);
    if (!trimmed) return;
    await onRenameBranch(id, trimmed);
  };

  const compactMode = companionPanelOpen || workspaceView !== 'dialogue';
  const effectiveRibbonOpen = ribbonOpen || companionPanelOpen || workspaceView !== 'dialogue';
  const companionAriaLabel =
    !progressActive && presence === 'idle'
      ? displayName || 'Ailora'
      : `${displayName || 'Ailora'} · ${captionText}`;

  useEffect(() => {
    if (!effectiveRibbonOpen && branchMenuOpen) {
      setBranchMenuOpen(false);
      setConfirmDeleteId(null);
    }
  }, [branchMenuOpen, effectiveRibbonOpen]);

  return (
    <>
      <div
        ref={anchorContainerRef}
        className="top-companion-anchor"
        data-compact={compactMode ? 'true' : 'false'}
        data-progress={progress}
      >
        {/* Centered floating living companion (hides cleanly in workspaces or when Left Panel opens) */}
        <div className="top-portrait-cluster" data-hidden={compactMode ? 'true' : 'false'}>
          <button
            id="topCompanionTrigger"
            type="button"
            className="top-companion-trigger"
            data-live={isLiveState ? 'true' : 'false'}
            data-progress={progress}
            aria-label={companionAriaLabel}
            onClick={onClickCompanion}
          >
            <span className="companion-halo" aria-hidden="true" />
            <span className="top-companion-media-wrap">
              <CompanionVisual
                presence={presence}
                liveVideoEnabled={liveVideoEnabled}
                presetId={presetId}
                avatarConfig={avatarConfig}
                sizePx={116}
                alt={displayName}
              />
            </span>
          </button>
          <div className="top-companion-caption">{captionText}</div>
        </div>

        {/* Pure-Icon Bookmark Ribbon + Unclipped Popover Shell */}
        <div className="bookmark-ribbon-shell">
          <nav
            aria-label="Workspace bookmark ribbon"
            className="bookmark-ribbon relative"
            data-open={effectiveRibbonOpen ? 'true' : 'false'}
            aria-hidden={!effectiveRibbonOpen}
            inert={!effectiveRibbonOpen}
          >
            {workspaceView !== 'dialogue' && !companionPanelOpen ? (
              <button
                type="button"
                onClick={onClickCompanion}
                aria-label={companionAriaLabel}
                data-tooltip={displayName || 'Ailora'}
                className="icon-btn ribbon-mini-portrait p-0 overflow-hidden shrink-0"
                style={{
                  width: 36,
                  height: 36,
                  minWidth: 36,
                  minHeight: 36,
                  background: 'var(--ailora-surface-paper)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                <CompanionVisual
                  presence={presence}
                  liveVideoEnabled={liveVideoEnabled}
                  presetId={presetId}
                  avatarConfig={avatarConfig}
                  sizePx={36}
                  alt={displayName}
                />
              </button>
            ) : null}

            <button
              type="button"
              className="icon-btn"
              aria-label={copy.ribbonDialogue}
              data-tooltip={copy.ribbonDialogue}
              aria-pressed={workspaceView === 'dialogue'}
              aria-expanded={workspaceView === 'dialogue' ? branchMenuOpen : undefined}
              onClick={handleDialogueButtonClick}
            >
              <MessageCircle size={17} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="icon-btn"
              aria-label={copy.ribbonWatch}
              data-tooltip={copy.ribbonWatch}
              aria-pressed={workspaceView === 'watch'}
              onClick={() => {
                setBranchMenuOpen(false);
                onOpenWatch();
              }}
            >
              <Compass size={17} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="icon-btn"
              aria-label={copy.ribbonCollection}
              data-tooltip={copy.ribbonCollection}
              aria-pressed={workspaceView === 'collection' && !activeBoardId}
              onClick={() => {
                setBranchMenuOpen(false);
                onOpenCollection();
              }}
            >
              <Bookmark size={17} aria-hidden="true" />
            </button>

            {pinnedBoards.length > 0 ? (
              <span className="ribbon-divider" aria-hidden="true" />
            ) : null}

            {pinnedBoards.map((board) => {
              const BoardIcon = resolveBoardIcon(board.title);
              return (
                <button
                  key={board.id}
                  type="button"
                  className="icon-btn"
                  aria-label={board.title}
                  data-tooltip={board.title}
                  aria-pressed={workspaceView === 'collection' && activeBoardId === board.id}
                  onClick={() => {
                    setBranchMenuOpen(false);
                    onOpenBoard(board.id);
                  }}
                >
                  <BoardIcon size={17} aria-hidden="true" />
                </button>
              );
            })}

            <span className="ribbon-divider" aria-hidden="true" />

            <button
              type="button"
              className="icon-btn"
              aria-label={copy.ribbonAddApp}
              data-tooltip={copy.ribbonAddApp}
              onClick={() => {
                setBranchMenuOpen(false);
                onWhisperCreateApp();
              }}
            >
              <Plus size={18} aria-hidden="true" />
            </button>

            {workspaceView === 'dialogue' && !companionPanelOpen ? (
              <>
                <span className="ribbon-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={copy.closeLabel}
                  data-tooltip={copy.closeLabel}
                  onClick={() => {
                    setBranchMenuOpen(false);
                    onFoldRibbon();
                  }}
                >
                  <ChevronUp size={16} aria-hidden="true" />
                </button>
              </>
            ) : null}
          </nav>

          {branchMenuOpen && effectiveRibbonOpen && workspaceView === 'dialogue' ? (
            <div
              className="anchored-popover space-y-2"
              role="region"
              aria-label={copy.branchHeading}
            >
              <div
                className="px-2 py-1 text-xs font-medium"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.branchHeading}
              </div>

              {/* Main Thread pinned at top (shown always or as anchor above branches) */}
              {mainThread ? (
                <button
                  type="button"
                  onClick={() => {
                    onSelectThread(mainThread.id);
                    setBranchMenuOpen(false);
                  }}
                  className="w-full flex items-center justify-between rounded-xl px-3 py-2 text-sm text-left cursor-pointer border-0"
                  style={{
                    background:
                      activeThreadId === mainThread.id
                        ? 'var(--ailora-surface-subtle)'
                        : 'transparent',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <span className="ailora-serif font-medium">{copy.branchMain}</span>
                  {activeThreadId === mainThread.id ? (
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ background: 'var(--ailora-accent-seal)' }}
                    />
                  ) : null}
                </button>
              ) : null}

              {/* Branches list (shown only once branches exist) */}
              {activeBranches.length > 0 ? (
                <ul className="branch-list-quiet space-y-1 list-none p-0 m-0 max-h-60 overflow-y-auto">
                  {activeBranches.map((br) => {
                    const isEditing = editingBranchId === br.id;
                    const isConfirmingDel = confirmDeleteId === br.id;
                    return (
                      <li
                        key={br.id}
                        className="group rounded-xl px-2 py-1.5"
                        style={{
                          background:
                            activeThreadId === br.id
                              ? 'var(--ailora-surface-subtle)'
                              : 'transparent',
                        }}
                      >
                        {isEditing ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void commitRename(br.id);
                            }}
                            className="flex items-center gap-1"
                          >
                            <input
                              type="text"
                              value={editingTitle}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              autoFocus
                              className="flex-1 min-w-0 rounded-lg px-2 py-1 text-xs"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                border: '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            />
                            <button
                              type="submit"
                              className="icon-btn min-w-[32px] min-h-[32px]"
                              aria-label={copy.docSaveBtn}
                            >
                              <Check size={14} aria-hidden="true" />
                            </button>
                          </form>
                        ) : isConfirmingDel ? (
                          <div className="space-y-1.5 px-1 py-1 text-xs">
                            <div style={{ color: 'var(--ailora-text-secondary)' }}>
                              {copy.memoryHonesty}
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  void onDeleteBranch(br.id);
                                }}
                                className="rounded-lg px-2.5 py-1 text-xs border-0 cursor-pointer"
                                style={{
                                  background: 'var(--ailora-accent-seal)',
                                  color: 'var(--ailora-accent-seal-ink)',
                                }}
                              >
                                {copy.branchDelete}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded-lg px-2 py-1 text-xs border-0 bg-transparent cursor-pointer"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {copy.closeLabel}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                onSelectThread(br.id);
                                setBranchMenuOpen(false);
                              }}
                              className="flex-1 min-w-0 text-left text-sm px-1.5 py-1 border-0 bg-transparent cursor-pointer truncate flex items-center gap-1.5"
                              style={{ color: 'var(--ailora-text-primary)' }}
                            >
                              {br.pinned === 1 ? (
                                <Pin
                                  size={11}
                                  aria-hidden="true"
                                  style={{ color: 'var(--ailora-accent-seal)' }}
                                />
                              ) : null}
                              <span className="truncate">{br.title}</span>
                            </button>
                            <div className="flex items-center gap-0.5 shrink-0 opacity-45 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                              <button
                                type="button"
                                aria-label={br.pinned === 1 ? copy.branchUnpin : copy.branchPin}
                                data-tooltip={br.pinned === 1 ? copy.branchUnpin : copy.branchPin}
                                onClick={() => void onTogglePinBranch(br.id, br.pinned !== 1)}
                                className="icon-btn min-w-[30px] min-h-[30px]"
                              >
                                {br.pinned === 1 ? (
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
                                  setEditingBranchId(br.id);
                                  setEditingTitle(br.title);
                                }}
                                className="icon-btn min-w-[30px] min-h-[30px]"
                              >
                                <Pencil size={13} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                aria-label={copy.branchArchive}
                                data-tooltip={copy.branchArchive}
                                onClick={() => void onToggleArchiveBranch(br.id, true)}
                                className="icon-btn min-w-[30px] min-h-[30px]"
                              >
                                <Archive size={13} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                aria-label={copy.branchDelete}
                                data-tooltip={copy.branchDelete}
                                onClick={() => setConfirmDeleteId(br.id)}
                                className="icon-btn min-w-[30px] min-h-[30px]"
                              >
                                <Trash2 size={13} aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {/* 1-Click Create New Branch (zero manual naming friction; auto-titles on first message) */}
              <button
                type="button"
                disabled={creatingBranch}
                onClick={() => void handleCreateBranch()}
                className="w-full flex items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium border-0 cursor-pointer transition-opacity disabled:opacity-50"
                style={{
                  background: 'var(--ailora-accent-ink)',
                  color: 'var(--ailora-user-bubble-ink)',
                }}
              >
                <Plus size={14} aria-hidden="true" />
                <span>{copy.branchCreateBtn}</span>
              </button>

              {/* Archived branches collapsible disclosure */}
              {archivedBranches.length > 0 ? (
                <div
                  className="pt-1"
                  style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                >
                  <button
                    type="button"
                    onClick={() => setShowArchived((s) => !s)}
                    className="w-full text-left text-xs px-2 py-1 border-0 bg-transparent cursor-pointer"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {copy.branchArchivedSection} ({archivedBranches.length})
                  </button>
                  {showArchived ? (
                    <ul className="space-y-1 list-none p-0 m-0 mt-1">
                      {archivedBranches.map((ab) => (
                        <li
                          key={ab.id}
                          className="flex items-center justify-between gap-1 px-2 py-1 text-xs"
                        >
                          <span
                            className="truncate"
                            style={{ color: 'var(--ailora-text-secondary)' }}
                          >
                            {ab.title}
                          </span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              aria-label={copy.branchRestore}
                              data-tooltip={copy.branchRestore}
                              onClick={() => void onToggleArchiveBranch(ab.id, false)}
                              className="icon-btn min-w-[28px] min-h-[28px]"
                            >
                              <ArchiveRestore size={13} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              aria-label={copy.branchDelete}
                              data-tooltip={copy.branchDelete}
                              onClick={() => void onDeleteBranch(ab.id)}
                              className="icon-btn min-w-[28px] min-h-[28px]"
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {/* Top-Right Pure-Icon Controls (Search + Settings only) */}
      <div className="top-right-corner">
        <button
          type="button"
          className="icon-btn"
          aria-label={copy.navSearch}
          data-tooltip={copy.navSearch}
          onClick={onOpenSearch}
        >
          <Search size={17} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={copy.navSettings}
          data-tooltip={copy.navSettings}
          onClick={onOpenSettings}
        >
          <Settings size={17} aria-hidden="true" />
        </button>
      </div>
    </>
  );
}

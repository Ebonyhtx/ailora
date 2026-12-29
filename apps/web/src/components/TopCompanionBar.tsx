import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, m } from 'motion/react';
import { Globe, Mail, Pin, PinOff } from 'lucide-react';
import { Tooltip } from './ui/Tooltip.js';
import { Button } from './ui/button.js';
import { ConfirmDialog } from './ui/ConfirmDialog.js';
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
import { useIsCompactViewport } from '../lib/use-compact-viewport.js';
import { SoundRibbon, resolveRibbonState } from './motion/SoundRibbon.js';
import { TextMorph } from './motion/TextMorph.js';
import { AnimatedShinyText } from './magicui/animated-shiny-text.js';
import {
  AnimatedBookmark,
  AnimatedChatCircle,
  AnimatedCheck,
  AnimatedChevronUp,
  AnimatedCompass,
  AnimatedGearSix,
  AnimatedMagnifyingGlass,
  AnimatedPlus,
  AnimatedTrash,
  AnimatedArchive as Archive,
  AnimatedUndo as ArchiveRestore,
  AnimatedPencil as Pencil,
} from './motion/icons/index.js';
import { AppSquircleIcon, resolveAppIconSpec } from './AppSquircleIcon.js';
import { MOTION_EASE_TUPLES } from '../lib/motion.js';
import { useAiloraMotion } from '../lib/motion-runtime.js';
import { useMagnetic } from '../lib/use-magnetic.js';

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
  readonly onOpenMailbox?: (() => void) | undefined;
  readonly mailboxUnreadCount?: number | undefined;
  readonly onOpenBrowser?: (() => void) | undefined;
  readonly browserActiveCount?: number | undefined;
  readonly browserNeedsTakeover?: boolean | undefined;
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
  onOpenMailbox,
  mailboxUnreadCount = 0,
  onOpenBrowser,
  browserActiveCount = 0,
  browserNeedsTakeover = false,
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
  const [archivedDeleteId, setArchivedDeleteId] = useState<string | null>(null);
  const [branchActionError, setBranchActionError] = useState<string | null>(null);
  const [ribbonOverflows, setRibbonOverflows] = useState(false);
  const [ribbonOverflowLeft, setRibbonOverflowLeft] = useState(false);
  const [ribbonOverflowRight, setRibbonOverflowRight] = useState(false);
  const anchorContainerRef = useRef<HTMLDivElement | null>(null);
  const ribbonTrackRef = useRef<HTMLDivElement | null>(null);
  const motion = useAiloraMotion();
  const companionMagnet = useMagnetic<HTMLButtonElement>();
  const ribbonState = resolveRibbonState({ presence, progress });
  const captionTransition = motion.reduced
    ? { duration: 0 }
    : motion.soft
      ? { duration: motion.fast, ease: MOTION_EASE_TUPLES.calm }
      : motion.spring;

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
      const target = evt.target as Node;
      if (target instanceof Element && target.closest('dialog')) return;
      if (anchorContainerRef.current && !anchorContainerRef.current.contains(target)) {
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

  const isCompactViewport = useIsCompactViewport();
  const compactMode = companionPanelOpen || workspaceView !== 'dialogue';
  const effectiveRibbonOpen =
    ribbonOpen || companionPanelOpen || (!isCompactViewport && workspaceView !== 'dialogue');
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

  const hasMailboxBtn = Boolean(onOpenMailbox);
  const hasBrowserBtn = Boolean(onOpenBrowser);

  useEffect(() => {
    if (!effectiveRibbonOpen) return;
    const track = ribbonTrackRef.current;
    if (!track) return;
    const updateScrollEdges = () => {
      const rawMax = track.parentElement
        ? getComputedStyle(track.parentElement).maxWidth.trim()
        : '';
      const parentMax = rawMax.endsWith('px') ? Number.parseFloat(rawMax) : Number.NaN;
      const availableW =
        Number.isFinite(parentMax) && parentMax > 0
          ? Math.max(track.clientWidth, parentMax - 2)
          : track.clientWidth;
      const overflows = track.scrollWidth > availableW + 1;
      setRibbonOverflows(overflows);
      setRibbonOverflowLeft(overflows && track.scrollLeft > 2);
      setRibbonOverflowRight(
        overflows && track.scrollLeft + track.clientWidth < track.scrollWidth - 2,
      );
    };
    const centerActiveAndMeasure = () => {
      const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
      const activeBtn = track.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (maxScroll > 0 && activeBtn) {
        const btnRect = activeBtn.getBoundingClientRect();
        const trackRect = track.getBoundingClientRect();
        const btnLeftInTrack = btnRect.left - trackRect.left + track.scrollLeft;
        const desiredLeft = Math.max(
          0,
          Math.min(maxScroll, btnLeftInTrack - (track.clientWidth - btnRect.width) / 2),
        );
        // Snap scrollLeft to a button boundary so compact mobile ribbons never slice an icon in half.
        const children = Array.from(track.children).filter(
          (node): node is HTMLElement => node instanceof HTMLElement && node.offsetWidth > 0,
        );
        const trackPadLeft = Number.parseFloat(getComputedStyle(track).paddingLeft) || 0;
        const snapPoints = [0, maxScroll];
        for (const child of children) {
          const snap = Math.max(
            0,
            Math.min(maxScroll, Math.round(child.offsetLeft - trackPadLeft)),
          );
          snapPoints.push(snap);
        }
        let best = desiredLeft;
        let bestDist = Number.POSITIVE_INFINITY;
        for (const pt of snapPoints) {
          if (btnLeftInTrack < pt || btnLeftInTrack + btnRect.width > pt + track.clientWidth + 1) {
            continue;
          }
          const dist = Math.abs(pt - desiredLeft);
          if (dist < bestDist) {
            bestDist = dist;
            best = pt;
          }
        }
        track.scrollLeft = best;
      } else if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
        activeBtn.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      }
      updateScrollEdges();
    };
    centerActiveAndMeasure();
    track.addEventListener('scroll', updateScrollEdges, { passive: true });
    // Always listen to window resize even when ResizeObserver exists: a capped compact ribbon
    // track keeps the same box width while its parent max-width widens on viewport resize.
    window.addEventListener('resize', centerActiveAndMeasure);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(centerActiveAndMeasure);
      ro.observe(track);
    }
    return () => {
      track.removeEventListener('scroll', updateScrollEdges);
      window.removeEventListener('resize', centerActiveAndMeasure);
      ro?.disconnect();
    };
  }, [
    activeBoardId,
    companionPanelOpen,
    effectiveRibbonOpen,
    hasBrowserBtn,
    hasMailboxBtn,
    pinnedBoards.length,
    workspaceView,
  ]);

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
            onPointerMove={companionMagnet.onPointerMove}
            onPointerLeave={companionMagnet.onPointerLeave}
          >
            <span className="companion-halo" aria-hidden="true" />
            <span className="top-companion-media-wrap">
              <CompanionVisual
                presence={presence}
                progress={progress}
                liveVideoEnabled={liveVideoEnabled}
                playGreetingOnce={true}
                presetId={presetId}
                avatarConfig={avatarConfig}
                sizePx={132}
                alt={displayName}
              />
            </span>
          </button>
          <div className="top-companion-caption" data-live={isLiveState ? 'true' : 'false'}>
            <span className="top-companion-caption-tick" aria-hidden="true" />
            {isLiveState ? (
              <AnimatedShinyText className="top-companion-caption-text">
                {captionText}
              </AnimatedShinyText>
            ) : (
              <TextMorph text={captionText} className="top-companion-caption-text" />
            )}
            <AnimatePresence initial={false}>
              {ribbonState !== 'idle' ? (
                <m.span
                  key="caption-ribbon"
                  className="top-companion-caption-ribbon"
                  initial={{ opacity: 0, scaleX: 0.72 }}
                  animate={{ opacity: 1, scaleX: 1 }}
                  exit={{ opacity: 0, scaleX: 0.72 }}
                  transition={captionTransition}
                >
                  <SoundRibbon state={ribbonState} variant="caption" />
                </m.span>
              ) : null}
            </AnimatePresence>
          </div>
        </div>

        {/* Pure-Icon Bookmark Ribbon + Unclipped Popover Shell */}
        <div className="bookmark-ribbon-shell">
          <nav
            aria-label={copy.ribbonAriaLabel}
            className="bookmark-ribbon relative"
            data-open={effectiveRibbonOpen ? 'true' : 'false'}
            aria-hidden={!effectiveRibbonOpen}
            inert={!effectiveRibbonOpen}
          >
            <div
              ref={ribbonTrackRef}
              className="bookmark-ribbon-track"
              data-overflows={ribbonOverflows ? 'true' : 'false'}
              data-overflow-left={ribbonOverflowLeft ? 'true' : 'false'}
              data-overflow-right={ribbonOverflowRight ? 'true' : 'false'}
            >
              {workspaceView !== 'dialogue' && !companionPanelOpen ? (
                <Tooltip label={displayName || 'Ailora'}>
                  <button
                    type="button"
                    onClick={onClickCompanion}
                    aria-label={companionAriaLabel}
                    className="icon-btn ribbon-mini-portrait p-0 overflow-hidden shrink-0"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <CompanionVisual
                      presence={presence}
                      progress={progress}
                      liveVideoEnabled={liveVideoEnabled}
                      presetId={presetId}
                      avatarConfig={avatarConfig}
                      sizePx={44}
                      alt={displayName}
                    />
                  </button>
                </Tooltip>
              ) : null}

              <Tooltip label={copy.ribbonDialogue}>
                <button
                  type="button"
                  className="icon-btn ribbon-nav-btn"
                  aria-label={copy.ribbonDialogue}

                  aria-pressed={workspaceView === 'dialogue'}
                  aria-expanded={workspaceView === 'dialogue' ? branchMenuOpen : undefined}
                  onClick={handleDialogueButtonClick}
                >
                  {workspaceView === 'dialogue' ? (
                    <m.span
                      layoutId="ribbon-nav-indicator"
                      className="ribbon-nav-indicator"
                      aria-hidden="true"
                      transition={motion.spring}
                    />
                  ) : null}
                  <AnimatedChatCircle
                    size={22}
                    weight={workspaceView === 'dialogue' ? 'fill' : 'regular'}
                    active={workspaceView === 'dialogue'}
                  />
                </button>
              </Tooltip>

              <Tooltip label={copy.ribbonWatch}>
                <button
                  type="button"
                  className="icon-btn ribbon-nav-btn"
                  aria-label={copy.ribbonWatch}

                  aria-pressed={workspaceView === 'watch'}
                  onClick={() => {
                    setBranchMenuOpen(false);
                    onOpenWatch();
                  }}
                >
                  {workspaceView === 'watch' ? (
                    <m.span
                      layoutId="ribbon-nav-indicator"
                      className="ribbon-nav-indicator"
                      aria-hidden="true"
                      transition={motion.spring}
                    />
                  ) : null}
                  <AnimatedCompass
                    size={22}
                    weight={workspaceView === 'watch' ? 'fill' : 'regular'}
                    active={workspaceView === 'watch'}
                  />
                </button>
              </Tooltip>

              <Tooltip label={copy.ribbonCollection}>
                <button
                  type="button"
                  className="icon-btn ribbon-nav-btn"
                  aria-label={copy.ribbonCollection}

                  aria-pressed={workspaceView === 'collection' && !activeBoardId}
                  onClick={() => {
                    setBranchMenuOpen(false);
                    onOpenCollection();
                  }}
                >
                  {workspaceView === 'collection' && !activeBoardId ? (
                    <m.span
                      layoutId="ribbon-nav-indicator"
                      className="ribbon-nav-indicator"
                      aria-hidden="true"
                      transition={motion.spring}
                    />
                  ) : null}
                  <AnimatedBookmark
                    size={22}
                    weight={workspaceView === 'collection' && !activeBoardId ? 'fill' : 'regular'}
                    active={workspaceView === 'collection' && !activeBoardId}
                  />
                </button>
              </Tooltip>

              {onOpenMailbox ? (
                <Tooltip label={copy.ribbonMailbox}>
                  <button
                    type="button"
                    className="icon-btn ribbon-nav-btn relative"
                    aria-label={copy.ribbonMailbox}
                    aria-pressed={workspaceView === 'mailbox'}
                    onClick={() => {
                      setBranchMenuOpen(false);
                      onOpenMailbox();
                    }}
                  >
                    {workspaceView === 'mailbox' ? (
                      <m.span
                        layoutId="ribbon-nav-indicator"
                        className="ribbon-nav-indicator"
                        aria-hidden="true"
                        transition={motion.spring}
                      />
                    ) : null}
                    <Mail size={21} strokeWidth={1.9} aria-hidden="true" />
                    {mailboxUnreadCount > 0 && workspaceView !== 'mailbox' ? (
                      <span
                        aria-hidden="true"
                        className="absolute top-2 right-2 h-1.5 w-1.5 rounded-full"
                        style={{ background: 'var(--ailora-accent-seal)' }}
                      />
                    ) : null}
                  </button>
                </Tooltip>
              ) : null}

              {onOpenBrowser ? (
                <Tooltip label={copy.ribbonBrowser}>
                  <button
                    type="button"
                    className="icon-btn ribbon-nav-btn relative"
                    aria-label={
                      browserNeedsTakeover
                        ? `${copy.ribbonBrowser}${copy.browserWorkspace.ribbonNeedsTakeoverSuffix}`
                        : browserActiveCount > 0
                          ? `${copy.ribbonBrowser}${copy.browserWorkspace.ribbonActiveSuffix(browserActiveCount)}`
                          : copy.ribbonBrowser
                    }
                    aria-pressed={workspaceView === 'browser'}
                    onClick={() => {
                      setBranchMenuOpen(false);
                      onOpenBrowser();
                    }}
                  >
                    {workspaceView === 'browser' ? (
                      <m.span
                        layoutId="ribbon-nav-indicator"
                        className="ribbon-nav-indicator"
                        aria-hidden="true"
                        transition={motion.spring}
                      />
                    ) : null}
                    <Globe size={21} strokeWidth={1.9} aria-hidden="true" />
                    {(browserNeedsTakeover || browserActiveCount > 0) &&
                    workspaceView !== 'browser' ? (
                      <span
                        aria-hidden="true"
                        className="absolute top-2 right-2 h-1.5 w-1.5 rounded-full"
                        style={{
                          background: browserNeedsTakeover
                            ? 'var(--ailora-accent-seal)'
                            : 'var(--ailora-accent-sage)',
                        }}
                      />
                    ) : null}
                  </button>
                </Tooltip>
              ) : null}

              {pinnedBoards.length > 0 ? (
                <span className="ribbon-divider" aria-hidden="true" />
              ) : null}

              {pinnedBoards.map((board) => {
                const boardIconSpec = resolveAppIconSpec(board);
                return (
                  <Tooltip key={board.id} label={board.title}>
                    <button
                      type="button"
                      className="icon-btn ribbon-nav-btn ribbon-app-btn"
                      aria-label={board.title}
                      aria-pressed={workspaceView === 'collection' && activeBoardId === board.id}
                      onClick={() => {
                        setBranchMenuOpen(false);
                        onOpenBoard(board.id);
                      }}
                    >
                      {workspaceView === 'collection' && activeBoardId === board.id ? (
                        <m.span
                          layoutId="ribbon-app-active-dot"
                          className="ribbon-app-active-dot"
                          aria-hidden="true"
                          transition={motion.spring}
                        />
                      ) : null}
                      <AppSquircleIcon spec={boardIconSpec} size={30} className="ribbon-app-sq" />
                    </button>
                  </Tooltip>
                );
              })}

              <span className="ribbon-divider" aria-hidden="true" />

              <Tooltip label={copy.ribbonAddApp}>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={copy.ribbonAddApp}
                  onClick={() => {
                    setBranchMenuOpen(false);
                    onWhisperCreateApp();
                  }}
                >
                  <AnimatedPlus size={22} weight="regular" />
                </button>
              </Tooltip>

              {workspaceView === 'dialogue' && !companionPanelOpen ? (
                <>
                  <span className="ribbon-divider" aria-hidden="true" />
                  <Tooltip label={copy.closeLabel}>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={copy.closeLabel}

                      onClick={() => {
                        setBranchMenuOpen(false);
                        onFoldRibbon();
                      }}
                    >
                      <AnimatedChevronUp size={18} weight="regular" />
                    </button>
                  </Tooltip>
                </>
              ) : null}
            </div>
          </nav>

          <AnimatePresence>
            {branchMenuOpen && effectiveRibbonOpen && workspaceView === 'dialogue' ? (
              <m.div
                key="branch-menu"
                className="anchored-popover space-y-2"
                role="region"
                aria-label={copy.branchHeading}
                initial={motion.reduced ? false : { opacity: 0, y: -8, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={motion.reduced ? { opacity: 1 } : { opacity: 0, y: -6, scale: 0.97 }}
                transition={motion.spring}
              >
                <div
                  className="px-2 py-1 text-xs font-medium"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {copy.branchHeading}
                </div>
                {branchActionError ? (
                  <div
                    role="alert"
                    className="rounded-xl px-2.5 py-1.5 text-xs"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-accent-danger)',
                      color: 'var(--ailora-accent-danger)',
                    }}
                  >
                    {branchActionError}
                  </div>
                ) : null}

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
                      <AnimatedCheck size={15} weight="regular" />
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
                                aria-label={copy.branchRename}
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
                                className="icon-btn"
                                aria-label={copy.docSaveBtn}
                              >
                                <AnimatedCheck size={16} weight="fill" />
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
                                    setBranchActionError(null);
                                    void onDeleteBranch(br.id).catch(() =>
                                      setBranchActionError(copy.collectionActionFailed),
                                    );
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
                                  {copy.cancelAction}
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
                                    size={16}
                                    aria-hidden="true"
                                    style={{ color: 'var(--ailora-accent-seal)' }}
                                  />
                                ) : null}
                                <span className="truncate">{br.title}</span>
                              </button>
                              <div className="branch-row-actions flex items-center gap-0.5 shrink-0">
                                <Tooltip
                                  label={br.pinned === 1 ? copy.branchUnpin : copy.branchPin}
                                >
                                  <button
                                    type="button"
                                    aria-label={br.pinned === 1 ? copy.branchUnpin : copy.branchPin}

                                    onClick={() => void onTogglePinBranch(br.id, br.pinned !== 1)}
                                    className="icon-btn"
                                  >
                                    {br.pinned === 1 ? (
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
                                      setEditingBranchId(br.id);
                                      setEditingTitle(br.title);
                                    }}
                                    className="icon-btn"
                                  >
                                    <Pencil size={16} weight="regular" aria-hidden="true" />
                                  </button>
                                </Tooltip>
                                <Tooltip label={copy.branchArchive}>
                                  <button
                                    type="button"
                                    aria-label={copy.branchArchive}

                                    onClick={() => void onToggleArchiveBranch(br.id, true)}
                                    className="icon-btn"
                                  >
                                    <Archive size={16} weight="regular" aria-hidden="true" />
                                  </button>
                                </Tooltip>
                                <Tooltip label={copy.branchDelete}>
                                  <button
                                    type="button"
                                    aria-label={copy.branchDelete}

                                    onClick={() => setConfirmDeleteId(br.id)}
                                    className="icon-btn"
                                  >
                                    <AnimatedTrash size={16} weight="regular" />
                                  </button>
                                </Tooltip>
                              </div>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}

                {/* 1-Click Create New Branch (Magic UI RippleButton) */}
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={creatingBranch}
                  onClick={() => void handleCreateBranch()}
                  className="w-full rounded-small h-[36px] min-h-[36px]"
                >
                  <AnimatedPlus size={15} weight="regular" />
                  <span>{copy.branchCreateBtn}</span>
                </Button>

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
                              <Tooltip label={copy.branchRestore}>
                                <button
                                  type="button"
                                  aria-label={copy.branchRestore}

                                  onClick={() => void onToggleArchiveBranch(ab.id, false)}
                                  className="icon-btn"
                                >
                                  <ArchiveRestore size={16} weight="regular" aria-hidden="true" />
                                </button>
                              </Tooltip>
                              <Tooltip label={copy.branchDelete}>
                                <button
                                  type="button"
                                  aria-label={copy.branchDelete}

                                  onClick={() => setArchivedDeleteId(ab.id)}
                                  className="icon-btn"
                                >
                                  <AnimatedTrash size={16} weight="regular" />
                                </button>
                              </Tooltip>
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </m.div>
            ) : null}
          </AnimatePresence>
        </div>
      </div>

      {/* Top-Right Pure-Icon Controls (Search + Settings only) */}
      <div className="top-right-corner">
        <Tooltip label={copy.navSearch}>
          <button
            type="button"
            className="icon-btn"
            aria-label={copy.navSearch}

            onClick={onOpenSearch}
          >
            <AnimatedMagnifyingGlass size={22} weight="regular" />
          </button>
        </Tooltip>
        <Tooltip label={copy.navSettings}>
          <button
            type="button"
            className="icon-btn"
            aria-label={copy.navSettings}

            onClick={onOpenSettings}
          >
            <AnimatedGearSix size={22} weight="regular" />
          </button>
        </Tooltip>
      </div>
      <ConfirmDialog
        open={archivedDeleteId !== null}
        title={copy.confirmDeleteTitle}
        body={`${copy.memoryHonesty} ${copy.confirmDeleteBody}`}
        confirmLabel={copy.confirmDeleteConfirm}
        cancelLabel={copy.cancelAction}
        onCancel={() => setArchivedDeleteId(null)}
        onConfirm={() => {
          const id = archivedDeleteId;
          setArchivedDeleteId(null);
          if (!id) return;
          setBranchActionError(null);
          void onDeleteBranch(id).catch(() => setBranchActionError(copy.collectionActionFailed));
        }}
      />
    </>
  );
}

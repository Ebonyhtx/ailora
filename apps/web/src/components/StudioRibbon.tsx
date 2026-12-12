import { useState } from 'react';
import {
  BookOpen,
  GitBranch,
  Home,
  LayoutGrid,
  Menu,
  MessageSquare,
  Plus,
  Search,
  Settings,
  Sparkles,
} from 'lucide-react';
import type { PresenceState } from '@ailora/protocol';
import type { CopyBundle } from '../lib/i18n.js';
import type {
  BoardRecord,
  PresetAvatarId,
  SpreadTab,
  ThreadRecord,
  WingMode,
} from '../lib/types.js';
import { PortraitFrame } from './PortraitFrame.js';

export interface StudioRibbonProps {
  readonly copy: CopyBundle;
  readonly presence: PresenceState;
  readonly presenceLabel: string;
  readonly liveVideoEnabled: boolean;
  readonly presetId?: PresetAvatarId | undefined;
  readonly displayName?: string | undefined;
  readonly wingMode: WingMode;
  readonly spreadTab: SpreadTab;
  readonly activeBoardId: string | null;
  readonly threads: readonly ThreadRecord[];
  readonly activeThreadId: string;
  readonly pinnedBoards: readonly BoardRecord[];
  readonly onSelectThread: (threadId: string) => void;
  readonly onCreateBranch: (title: string) => Promise<void>;
  readonly onOpenFolio: () => void;
  readonly onSelectSpread: (tab: SpreadTab, boardId?: string) => void;
  readonly onToggleSpread: () => void;
  readonly onWhisperAddBoard: () => void;
  readonly onWhisperEditPortrait: () => void;
  readonly onOpenSearch: () => void;
  readonly onOpenSettings: () => void;
  readonly onOpenMobileDrawer: () => void;
}

export function StudioRibbon({
  copy,
  presence,
  presenceLabel,
  liveVideoEnabled,
  presetId = 'companion',
  displayName = 'Ailora',
  wingMode,
  spreadTab,
  activeBoardId,
  threads,
  activeThreadId,
  pinnedBoards,
  onSelectThread,
  onCreateBranch,
  onOpenFolio,
  onSelectSpread,
  onToggleSpread,
  onWhisperAddBoard,
  onWhisperEditPortrait,
  onOpenSearch,
  onOpenSettings,
  onOpenMobileDrawer,
}: StudioRibbonProps) {
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branchTitle, setBranchTitle] = useState('');

  const activeThread = threads.find((t) => t.id === activeThreadId);

  const handleBranchSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = branchTitle.trim();
    if (!trimmed) return;
    setBranchTitle('');
    setBranchMenuOpen(false);
    await onCreateBranch(trimmed);
  };

  return (
    <header className="desk-topbar">
      {/* Compact / Mobile left anchor (hidden Portrait thumbnail on wide Web where #deskPortrait lives in left margin) */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="md:hidden lg:hidden min-[980px]:hidden flex items-center gap-2">
          <PortraitFrame
            compact
            presence={presence}
            statusLabel={presenceLabel}
            editWhisperTooltip={copy.portraitEditWhisper}
            liveVideoEnabled={liveVideoEnabled}
            presetId={presetId}
            displayName={displayName}
            onOpenFolio={onOpenFolio}
            onWhisperEdit={onWhisperEditPortrait}
          />
        </div>
        <span
          className="ailora-serif text-base font-medium tracking-wide truncate"
          style={{ color: 'var(--ailora-text-primary)' }}
        >
          {displayName}
        </span>
        {activeThread && activeThread.kind === 'branch' ? (
          <span
            className="text-xs px-2 py-0.5 rounded-full truncate max-w-[140px]"
            style={{
              background: 'var(--ailora-surface-user-bubble)',
              color: 'var(--ailora-text-secondary)',
            }}
          >
            {activeThread.title}
          </span>
        ) : null}
      </div>

      {/* Desktop / Tablet Top Floating Studio Ribbon */}
      <nav aria-label={copy.appTitle} className="relative">
        <div className="studio-ribbon">
          <button
            type="button"
            className="ribbon-pill"
            aria-pressed={wingMode === 'none'}
            onClick={() => onSelectThread('thread_main')}
          >
            <MessageSquare size={15} aria-hidden="true" />
            <span>{copy.navDialogue}</span>
          </button>

          <button
            type="button"
            className="ribbon-pill"
            aria-expanded={branchMenuOpen}
            aria-label={copy.navBranchPopover}
            onClick={() => setBranchMenuOpen((o) => !o)}
          >
            <GitBranch size={15} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="ribbon-pill"
            aria-pressed={wingMode === 'spread' && spreadTab === 'notes'}
            onClick={() => onSelectSpread('notes')}
          >
            <Sparkles size={15} aria-hidden="true" />
            <span>{copy.navNotes}</span>
          </button>

          <button
            type="button"
            className="ribbon-pill"
            aria-pressed={wingMode === 'spread' && spreadTab === 'library'}
            onClick={() => onSelectSpread('library')}
          >
            <Home size={15} aria-hidden="true" />
            <span>{copy.navHome}</span>
          </button>

          {pinnedBoards.map((board) => (
            <button
              key={board.id}
              type="button"
              className="ribbon-pill"
              aria-pressed={
                wingMode === 'spread' && spreadTab === 'board' && activeBoardId === board.id
              }
              onClick={() => onSelectSpread('board', board.id)}
            >
              <LayoutGrid size={15} aria-hidden="true" />
              <span>{board.title}</span>
            </button>
          ))}

          <button
            type="button"
            className="ribbon-pill"
            aria-label={copy.navAddBoardWhisper}
            title={copy.navAddBoardWhisper}
            onClick={onWhisperAddBoard}
          >
            <Plus size={16} aria-hidden="true" />
          </button>
        </div>

        {branchMenuOpen ? (
          <div
            className="absolute left-0 top-full mt-2 w-72 rounded-2xl p-3 shadow-lg z-40"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-strong)',
            }}
          >
            <div
              className="text-xs font-medium mb-2 px-1"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {copy.navBranchPopover}
            </div>
            <div className="space-y-1 max-h-48 overflow-y-auto mb-2">
              {threads.map((thr) => (
                <button
                  key={thr.id}
                  type="button"
                  className="ailora-hit w-full text-left rounded-xl px-3 py-2 text-sm cursor-pointer border-0"
                  style={{
                    background:
                      thr.id === activeThreadId
                        ? 'var(--ailora-surface-user-bubble)'
                        : 'transparent',
                    color: 'var(--ailora-text-primary)',
                  }}
                  onClick={() => {
                    onSelectThread(thr.id);
                    setBranchMenuOpen(false);
                  }}
                >
                  {thr.kind === 'main' ? copy.navDialogue : thr.title}
                </button>
              ))}
            </div>
            <form onSubmit={handleBranchSubmit} className="flex gap-1.5">
              <input
                type="text"
                value={branchTitle}
                onChange={(e) => setBranchTitle(e.target.value)}
                placeholder={copy.navNewBranchPlaceholder}
                className="flex-1 min-w-0 rounded-xl px-2.5 py-2 text-sm"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  border: '1px solid var(--ailora-border-strong)',
                }}
              />
              <button
                type="submit"
                className="ailora-hit rounded-xl px-3 text-xs font-medium cursor-pointer border-0"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                {copy.navCreateBranch}
              </button>
            </form>
          </div>
        ) : null}
      </nav>

      {/* Top-right studio tools */}
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="ribbon-pill hidden md:inline-flex"
          aria-pressed={wingMode === 'spread'}
          onClick={onToggleSpread}
          title={copy.navSpreadToggle}
          aria-label={copy.navSpreadToggle}
        >
          <BookOpen size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="ribbon-pill"
          onClick={onOpenSearch}
          title={copy.navSearch}
          aria-label={copy.navSearch}
        >
          <Search size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="ribbon-pill hidden md:inline-flex"
          onClick={onOpenSettings}
          title={copy.navSettings}
          aria-label={copy.navSettings}
        >
          <Settings size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="ribbon-pill md:hidden"
          onClick={onOpenMobileDrawer}
          aria-label={copy.navDrawerOpen}
          title={copy.navDrawerOpen}
        >
          <Menu size={18} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}

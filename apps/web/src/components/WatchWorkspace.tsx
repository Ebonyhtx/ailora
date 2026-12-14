import { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Briefcase,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  HeartPulse,
  ListPlus,
  Maximize2,
  MessageCircle,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { ailoraApi } from '../lib/api.js';
import { formatCommitmentCadence, formatCommitmentNextRun, type CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import type {
  ComposerContextRef,
  GoalDetailPayload,
  GoalRecord,
  LocaleCode,
} from '../lib/types.js';

export interface WatchWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly docked: boolean;
  readonly allowDockSplit?: boolean | undefined;
  readonly goals: readonly GoalRecord[];
  readonly onToggleDock: () => void;
  readonly onDiscussInChat: (seedText: string | ComposerContextRef) => void;
  readonly onSelectStarterCategory: (categoryId: string, categoryLabel: string) => void;
  readonly onCreateGoal: (input: {
    title: string;
    subtitle?: string | null | undefined;
    parent_id?: string | null | undefined;
  }) => Promise<void>;
  readonly onPatchGoal: (
    id: string,
    input: {
      title?: string | undefined;
      subtitle?: string | null | undefined;
      status?: 'active' | 'done' | 'archived' | undefined;
    },
  ) => Promise<void>;
  readonly onDeleteGoal: (id: string) => Promise<void>;
  readonly onCreateRoutine: (input: { title: string; cron_expr: string }) => Promise<void>;
}

const WATCH_CATEGORY_ICONS: Readonly<Record<string, typeof Sparkles>> = {
  health: HeartPulse,
  reading: BookOpen,
  work: Briefcase,
  schedule: CalendarClock,
  life: Users,
  finance: Wallet,
  other: Sparkles,
};

const WATCH_CATEGORY_HINTS: Readonly<Record<string, { zh: string; en: string }>> = {
  health: { zh: '睡眠、饮水与散步节奏', en: 'Sleep, hydration, daily rhythm' },
  reading: { zh: '书籍摘录、学习进度与笔记', en: 'Reading notes & study milestones' },
  work: { zh: '重点项目、代码仓与里程碑', en: 'Key projects, repos & milestones' },
  schedule: { zh: '重要日期、早晚报与周期巡检', en: 'Important dates & recurring checks' },
  life: { zh: '家人朋友纪念日与生活琐事', en: 'People you care about & life notes' },
  finance: { zh: '账单续费、订阅与清单', en: 'Bills, renewals & checklists' },
  other: { zh: '任何你想长久挂在心上的事', en: 'Anything else worth keeping in mind' },
};

export function WatchWorkspace({
  copy,
  locale,
  timezone,
  docked,
  allowDockSplit = true,
  goals,
  onToggleDock,
  onDiscussInChat,
  onSelectStarterCategory,
  onCreateGoal,
  onPatchGoal,
  onDeleteGoal,
  onCreateRoutine,
}: WatchWorkspaceProps) {
  const isEn = locale === 'en-US';
  const [showCompleted, setShowCompleted] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [quickSubgoalParentId, setQuickSubgoalParentId] = useState<string | null>(null);
  const [quickSubgoalTitle, setQuickSubgoalTitle] = useState('');
  const [newGoalTitle, setNewGoalTitle] = useState('');
  const [creatingGoal, setCreatingGoal] = useState(false);

  const [detailGoalId, setDetailGoalId] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<GoalDetailPayload | null>(null);
  const [detailSubTitle, setDetailSubTitle] = useState('');
  const [detailRoutineTitle, setDetailRoutineTitle] = useState('');
  const [detailRoutineTime, setDetailRoutineTime] = useState('09:00');
  const detailDialogRef = useRef<HTMLDialogElement | null>(null);

  const topGoals = goals.filter((g) => !g.parent_id);
  const activeGoals = topGoals.filter((g) => g.status === 'active');
  const completedGoals = topGoals.filter((g) => g.status === 'done');

  const subgoalsCountByParent = goals.reduce<Record<string, number>>((acc, g) => {
    if (g.parent_id) {
      acc[g.parent_id] = (acc[g.parent_id] ?? 0) + 1;
    }
    return acc;
  }, {});

  useEffect(() => {
    if (!detailGoalId) {
      setDetailData(null);
      return;
    }
    let cancelled = false;
    void ailoraApi
      .getGoalDetail(detailGoalId)
      .then((res) => {
        if (!cancelled) setDetailData(res);
      })
      .catch(() => {
        if (!cancelled) setDetailData(null);
      });
    return () => {
      cancelled = true;
    };
  }, [detailGoalId, goals]);

  useEffect(() => {
    const el = detailDialogRef.current;
    if (!el) return;
    if (detailGoalId && !el.open && typeof el.showModal === 'function') {
      el.showModal();
    } else if (!detailGoalId && el.open) {
      el.close();
    }
  }, [detailGoalId]);

  useEffect(() => {
    if (!openMenuId) return;
    const closeMenu = (evt: MouseEvent) => {
      const target = evt.target as HTMLElement | null;
      if (target?.closest('[data-watch-menu]')) return;
      setOpenMenuId(null);
    };
    const onKey = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') setOpenMenuId(null);
    };
    window.addEventListener('mousedown', closeMenu);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', closeMenu);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenuId]);

  const handleCreateTopGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newGoalTitle.trim();
    if (!title || creatingGoal) return;
    setCreatingGoal(true);
    try {
      await onCreateGoal({ title });
      setNewGoalTitle('');
    } finally {
      setCreatingGoal(false);
    }
  };

  const handleAddSubgoal = async (parentId: string, titleRaw: string) => {
    const title = titleRaw.trim();
    if (!title) return;
    await onCreateGoal({ title, parent_id: parentId });
    if (detailGoalId === parentId) {
      const refreshed = await ailoraApi.getGoalDetail(parentId).catch(() => null);
      if (refreshed) setDetailData(refreshed);
    }
  };

  const handleAddDetailRoutine = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailData || !detailRoutineTitle.trim()) return;
    const [hhRaw = '09', mmRaw = '00'] = detailRoutineTime.split(':');
    const hh = String(Math.min(23, Math.max(0, Number.parseInt(hhRaw, 10) || 9)));
    const mm = String(Math.min(59, Math.max(0, Number.parseInt(mmRaw, 10) || 0)));
    await onCreateRoutine({
      title: `${detailData.goal.title} · ${detailRoutineTitle.trim()}`,
      cron_expr: `${mm} ${hh} * * *`,
    });
    setDetailRoutineTitle('');
    const refreshed = await ailoraApi.getGoalDetail(detailData.goal.id).catch(() => null);
    if (refreshed) setDetailData(refreshed);
  };

  const visibleList = showCompleted ? completedGoals : activeGoals;
  const dialogProps: Record<string, unknown> = { closedby: 'any' };
  const containerClass = docked ? 'space-y-6' : 'mx-auto max-w-[700px] space-y-6';

  return (
    <section
      aria-label={copy.watchTitle}
      className="workspace-surface ailora-scroll"
      data-docked={docked ? 'true' : 'false'}
    >
      <div className={containerClass}>
        {/* Quiet Header */}
        <header className="flex items-center justify-between gap-3 pb-1">
          <h1 className="ailora-serif text-[26px] font-medium m-0 tracking-[-0.01em]">
            {showCompleted ? copy.watchCompletedTitle : copy.watchTitle}
          </h1>

          <div className="flex items-center gap-1.5">
            {completedGoals.length > 0 || showCompleted ? (
              <button
                type="button"
                onClick={() => setShowCompleted((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border cursor-pointer transition-colors"
                style={{
                  background: showCompleted
                    ? 'var(--ailora-surface-elevated)'
                    : 'var(--ailora-surface-paper)',
                  borderColor: 'var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                <CheckCircle2 size={13} aria-hidden="true" />
                <span>
                  {showCompleted
                    ? copy.backLabel
                    : `${copy.watchCompletedTitle} (${completedGoals.length})`}
                </span>
              </button>
            ) : null}

            {allowDockSplit ? (
              <button
                type="button"
                aria-label={docked ? copy.navExpandFull : copy.navDockSplit}
                data-tooltip={docked ? copy.navExpandFull : copy.navDockSplit}
                onClick={onToggleDock}
                className="icon-btn min-w-[38px] min-h-[38px]"
                aria-pressed={docked}
              >
                {docked ? (
                  <Maximize2 size={16} aria-hidden="true" />
                ) : (
                  <PanelRight size={16} aria-hidden="true" />
                )}
              </button>
            ) : null}
          </div>
        </header>

        {/* Active or Completed Tracking Rows */}
        <div className="space-y-2">
          <div className="flex items-center gap-2 px-1">
            <span
              className="inline-block rounded-full shrink-0"
              style={{
                width: 6,
                height: 6,
                background: showCompleted
                  ? 'var(--ailora-text-muted)'
                  : 'var(--ailora-accent-sage)',
              }}
              aria-hidden="true"
            />
            <span
              className="text-xs font-medium tracking-[0.02em]"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {showCompleted ? copy.watchCompletedTitle : isEn ? 'Tracking' : '追踪'}
            </span>
          </div>

          {visibleList.length === 0 ? (
            <p className="text-sm px-1 py-4 m-0" style={{ color: 'var(--ailora-text-muted)' }}>
              {showCompleted
                ? isEn
                  ? 'No completed items yet.'
                  : '还没有已完成的关注事项。'
                : copy.watchEmptyHint}
            </p>
          ) : (
            <ul className="space-y-1 list-none p-0 m-0">
              {visibleList.map((goal) => {
                const subCount = subgoalsCountByParent[goal.id] ?? 0;
                const isRenaming = renamingId === goal.id;
                const isAddingSub = quickSubgoalParentId === goal.id;
                const isMenuOpen = openMenuId === goal.id;
                const isDone = goal.status === 'done';

                return (
                  <li key={goal.id} className="space-y-1">
                    {isRenaming ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const trimmed = renameText.trim();
                          if (trimmed) {
                            void onPatchGoal(goal.id, { title: trimmed });
                          }
                          setRenamingId(null);
                        }}
                        className="flex items-center gap-2 rounded-2xl px-3.5 py-2.5"
                        style={{ background: 'var(--ailora-surface-elevated)' }}
                      >
                        <input
                          type="text"
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          autoFocus
                          className="flex-1 min-w-0 rounded-lg px-2.5 py-1.5 text-sm"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            border: '1px solid var(--ailora-border-strong)',
                            color: 'var(--ailora-text-primary)',
                          }}
                        />
                        <button
                          type="submit"
                          aria-label={copy.saveAction}
                          className="icon-btn min-w-[36px] min-h-[36px]"
                        >
                          <Check size={14} aria-hidden="true" />
                        </button>
                      </form>
                    ) : (
                      <div
                        className="group relative flex items-start gap-2.5 rounded-2xl px-3 py-2.5 transition-colors"
                        style={{
                          background: isMenuOpen
                            ? 'var(--ailora-surface-elevated)'
                            : 'var(--ailora-surface-paper)',
                        }}
                      >
                        {/* Tactile Square Check Toggle */}
                        <button
                          type="button"
                          aria-label={
                            isDone
                              ? isEn
                                ? `Reopen ${goal.title}`
                                : `恢复关注 ${goal.title}`
                              : isEn
                                ? `Mark ${goal.title} done`
                                : `完成 ${goal.title}`
                          }
                          onClick={() =>
                            void onPatchGoal(goal.id, {
                              status: isDone ? 'active' : 'done',
                            })
                          }
                          className="mt-0.5 flex items-center justify-center rounded-md shrink-0 cursor-pointer border transition-colors"
                          style={{
                            width: 20,
                            height: 20,
                            borderColor: isDone
                              ? 'var(--ailora-accent-indigo)'
                              : 'var(--ailora-border-strong)',
                            background: isDone ? 'var(--ailora-accent-indigo)' : 'transparent',
                            color: '#ffffff',
                          }}
                        >
                          {isDone ? <Check size={12} strokeWidth={2.5} aria-hidden="true" /> : null}
                        </button>

                        {/* Clean Borderless Clickable Title + One-Line Summary */}
                        <button
                          type="button"
                          onClick={() => setDetailGoalId(goal.id)}
                          className="flex-1 min-w-0 text-left border-0 bg-transparent p-0 cursor-pointer space-y-0.5"
                          style={{ color: 'var(--ailora-text-primary)' }}
                        >
                          <div
                            className="text-[14.5px] font-medium leading-snug"
                            style={{
                              textDecoration: isDone ? 'line-through' : 'none',
                              color: isDone
                                ? 'var(--ailora-text-muted)'
                                : 'var(--ailora-text-primary)',
                            }}
                          >
                            {goal.title}
                          </div>
                          {goal.subtitle || subCount > 0 ? (
                            <div
                              className="text-xs leading-relaxed line-clamp-2"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              {goal.subtitle}
                              {goal.subtitle && subCount > 0 ? ' · ' : ''}
                              {subCount > 0
                                ? isEn
                                  ? `${subCount} sub-goals`
                                  : `${subCount} 项子目标`
                                : ''}
                            </div>
                          ) : null}
                        </button>

                        {/* Subtle Contextual Overflow Popover (no cramped 5-icon strip) */}
                        <div className="relative shrink-0" data-watch-menu>
                          <button
                            type="button"
                            aria-label={isEn ? 'More options' : '更多操作'}
                            aria-expanded={isMenuOpen}
                            onClick={(e) => {
                              e.stopPropagation();
                              setOpenMenuId((cur) => (cur === goal.id ? null : goal.id));
                            }}
                            className="icon-btn min-w-[34px] min-h-[34px] opacity-70 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity"
                            style={{ opacity: isMenuOpen ? 1 : undefined }}
                          >
                            <MoreHorizontal size={16} aria-hidden="true" />
                          </button>

                          {isMenuOpen ? (
                            <div
                              role="menu"
                              aria-label={goal.title}
                              className="absolute right-0 top-9 z-30 min-w-[164px] rounded-2xl p-1.5 shadow-lg space-y-0.5"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                border: '1px solid var(--ailora-border-subtle)',
                              }}
                            >
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  onDiscussInChat({
                                    id: `goal:${goal.id}`,
                                    kind: 'goal',
                                    title: goal.title,
                                    ...(goal.subtitle ? { subtitle: goal.subtitle } : {}),
                                    ...(goal.notes_md
                                      ? { content: goal.notes_md.slice(0, 4000) }
                                      : {}),
                                  });
                                }}
                                className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                style={{ color: 'var(--ailora-text-primary)' }}
                              >
                                <MessageCircle size={13} aria-hidden="true" />
                                <span>{copy.citeToChat}</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setRenamingId(goal.id);
                                  setRenameText(goal.title);
                                }}
                                className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                style={{ color: 'var(--ailora-text-primary)' }}
                              >
                                <Pencil size={13} aria-hidden="true" />
                                <span>{copy.branchRename}</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setQuickSubgoalParentId(goal.id);
                                  setQuickSubgoalTitle('');
                                }}
                                className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                style={{ color: 'var(--ailora-text-primary)' }}
                              >
                                <ListPlus size={13} aria-hidden="true" />
                                <span>{isEn ? 'Add sub-goal' : '新增子目标'}</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  void onPatchGoal(goal.id, {
                                    status: isDone ? 'active' : 'done',
                                  });
                                }}
                                className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                style={{ color: 'var(--ailora-text-primary)' }}
                              >
                                {isDone ? (
                                  <RotateCcw size={13} aria-hidden="true" />
                                ) : (
                                  <Check size={13} aria-hidden="true" />
                                )}
                                <span>
                                  {isDone
                                    ? isEn
                                      ? 'Resume watching'
                                      : '恢复追踪'
                                    : isEn
                                      ? 'Mark done'
                                      : '标为已完成'}
                                </span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  void onDeleteGoal(goal.id);
                                }}
                                className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                style={{ color: 'var(--ailora-accent-danger)' }}
                              >
                                <Trash2 size={13} aria-hidden="true" />
                                <span>{copy.branchDelete}</span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    )}

                    {isAddingSub ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleAddSubgoal(goal.id, quickSubgoalTitle).then(() => {
                            setQuickSubgoalParentId(null);
                            setQuickSubgoalTitle('');
                          });
                        }}
                        className="flex items-center gap-2 pl-8 pr-2 py-1"
                      >
                        <input
                          type="text"
                          value={quickSubgoalTitle}
                          onChange={(e) => setQuickSubgoalTitle(e.target.value)}
                          placeholder={isEn ? 'Sub-goal title…' : '写一句子目标…'}
                          autoFocus
                          className="flex-1 min-w-0 rounded-xl px-3 py-1.5 text-xs"
                          style={{
                            background: 'var(--ailora-surface-elevated)',
                            border: '1px solid var(--ailora-border-subtle)',
                            color: 'var(--ailora-text-primary)',
                          }}
                        />
                        <button
                          type="submit"
                          aria-label={copy.saveAction}
                          className="icon-btn min-w-[34px] min-h-[34px]"
                        >
                          <Plus size={14} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setQuickSubgoalParentId(null)}
                          aria-label={copy.closeLabel}
                          className="icon-btn min-w-[34px] min-h-[34px]"
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      </form>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Conversational Starter Rows (clean stacked vertical list with trailing chevron) */}
        {!showCompleted ? (
          <div className="pt-2 space-y-2">
            <form onSubmit={(e) => void handleCreateTopGoal(e)} className="px-1">
              <div className="flex items-center gap-2">
                <input
                  value={newGoalTitle}
                  onChange={(e) => setNewGoalTitle(e.target.value)}
                  placeholder={copy.watchNewGoalPlaceholder}
                  aria-label={copy.watchNewGoalCta}
                  className="ailora-field flex-1 min-w-0 px-3 py-2 text-sm"
                />
                <button
                  type="submit"
                  disabled={!newGoalTitle.trim() || creatingGoal}
                  className="min-h-[40px] shrink-0 rounded-full px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-45"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  {creatingGoal ? '…' : copy.watchNewGoalCta}
                </button>
              </div>
            </form>
            <h2
              className="text-xs font-medium m-0 px-1 tracking-[0.02em]"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {copy.watchStarterHeading}
            </h2>

            <div
              className="rounded-2xl overflow-hidden divide-y"
              style={{
                background: 'var(--ailora-surface-paper)',
                border: '1px solid var(--ailora-border-subtle)',
                borderColor: 'var(--ailora-border-subtle)',
              }}
            >
              {copy.watchCategories.map((cat) => {
                const Icon = WATCH_CATEGORY_ICONS[cat.id] ?? Sparkles;
                const hint = WATCH_CATEGORY_HINTS[cat.id];
                const hintText = hint ? (isEn ? hint.en : hint.zh) : '';
                return (
                  <button
                    key={cat.id}
                    type="button"
                    aria-label={cat.label}
                    onClick={() => onSelectStarterCategory(cat.id, cat.label)}
                    className="w-full flex items-center gap-3 px-4 py-3 text-left border-0 bg-transparent cursor-pointer transition-colors hover:bg-black/[0.025]"
                    style={{
                      color: 'var(--ailora-text-primary)',
                      borderColor: 'var(--ailora-border-subtle)',
                    }}
                  >
                    <Icon
                      size={17}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-text-secondary)', flexShrink: 0 }}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-[14px] font-medium leading-snug">
                        {cat.label}
                      </span>
                      {hintText ? (
                        <span
                          className="block text-xs mt-0.5 truncate"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {hintText}
                        </span>
                      ) : null}
                    </span>
                    <ChevronRight
                      size={15}
                      aria-hidden="true"
                      style={{ color: 'var(--ailora-text-muted)', flexShrink: 0 }}
                    />
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      {/* Floating Watch Item Detail Modal */}
      <dialog
        ref={detailDialogRef}
        aria-label={detailData?.goal.title ?? copy.watchTitle}
        className="ailora-dialog"
        onCancel={(e) => {
          e.preventDefault();
          setDetailGoalId(null);
        }}
        onClick={(e) =>
          handleDialogBackdropDismiss(detailDialogRef.current, e, () => setDetailGoalId(null))
        }
        {...dialogProps}
      >
        {detailData ? (
          <div className="flex flex-col max-h-[84dvh]">
            <header
              className="flex items-center justify-between gap-2 px-5 py-4"
              style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
            >
              <div className="min-w-0">
                <h2 className="ailora-serif text-lg font-medium m-0 truncate">
                  {detailData.goal.title}
                </h2>
                {detailData.goal.subtitle ? (
                  <p className="text-xs m-0 mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
                    {detailData.goal.subtitle}
                  </p>
                ) : null}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    const g = detailData.goal;
                    setDetailGoalId(null);
                    onDiscussInChat({
                      id: `goal:${g.id}`,
                      kind: 'goal',
                      title: g.title,
                      ...(g.subtitle ? { subtitle: g.subtitle } : {}),
                      ...(g.notes_md ? { content: g.notes_md.slice(0, 4000) } : {}),
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs font-medium border cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    borderColor: 'var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <MessageCircle size={12} aria-hidden="true" />
                  <span>{copy.citeToChat}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDetailGoalId(null)}
                  aria-label={copy.closeLabel}
                  className="icon-btn min-w-[36px] min-h-[36px]"
                >
                  <X size={17} aria-hidden="true" />
                </button>
              </div>
            </header>

            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 ailora-scroll space-y-5">
              {detailData.goal.notes_md && detailData.goal.notes_md.trim() ? (
                <section
                  className="rounded-2xl p-4 text-[13.5px] leading-relaxed"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div
                    className="text-[11px] font-medium mb-2"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {isEn ? 'Ongoing Notes' : '关注札记'}
                  </div>
                  <div className="ailora-md">
                    {renderLiteraryMarkdown(detailData.goal.notes_md)}
                  </div>
                </section>
              ) : null}

              {/* Subgoals */}
              <section className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {isEn ? 'Sub-goals' : '拆分关注项'}
                </div>
                {detailData.subgoals.length > 0 ? (
                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {detailData.subgoals.map((sub) => (
                      <li
                        key={sub.id}
                        className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                        style={{ background: 'var(--ailora-surface-elevated)' }}
                      >
                        <button
                          type="button"
                          onClick={() =>
                            void onPatchGoal(sub.id, {
                              status: sub.status === 'done' ? 'active' : 'done',
                            })
                          }
                          className="inline-flex items-center gap-2 border-0 bg-transparent p-0 text-left cursor-pointer"
                          style={{
                            color:
                              sub.status === 'done'
                                ? 'var(--ailora-text-muted)'
                                : 'var(--ailora-text-primary)',
                            textDecoration: sub.status === 'done' ? 'line-through' : 'none',
                          }}
                        >
                          <CheckCircle2 size={14} aria-hidden="true" />
                          <span>{sub.title}</span>
                        </button>
                        <button
                          type="button"
                          aria-label={copy.branchDelete}
                          onClick={() => void onDeleteGoal(sub.id)}
                          className="icon-btn min-w-[28px] min-h-[28px]"
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleAddSubgoal(detailData.goal.id, detailSubTitle).then(() =>
                      setDetailSubTitle(''),
                    );
                  }}
                  className="flex gap-2"
                >
                  <input
                    type="text"
                    value={detailSubTitle}
                    onChange={(e) => setDetailSubTitle(e.target.value)}
                    placeholder={isEn ? 'Add a sub-goal…' : '添一项子目标…'}
                    className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                  <button
                    type="submit"
                    aria-label={isEn ? 'Add sub-goal' : '新增子目标'}
                    className="icon-btn min-w-[36px] min-h-[36px]"
                  >
                    <Plus size={14} aria-hidden="true" />
                  </button>
                </form>
              </section>

              {/* Related Commitments / Routines */}
              <section className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.companionCommitments}
                </div>
                {detailData.routines.length > 0 ? (
                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {detailData.routines.map((rt) => (
                      <li
                        key={rt.id}
                        className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                        style={{ background: 'var(--ailora-surface-elevated)' }}
                      >
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          <Clock size={12} aria-hidden="true" className="shrink-0" />
                          <span className="truncate">{rt.title}</span>
                        </span>
                        <span className="shrink-0" style={{ color: 'var(--ailora-text-muted)' }}>
                          {formatCommitmentNextRun(
                            rt.next_run_at,
                            rt.enabled === 1,
                            locale,
                            timezone,
                          )}{' '}
                          · {formatCommitmentCadence(rt.cron_expr, locale)}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}

                <form onSubmit={(e) => void handleAddDetailRoutine(e)} className="flex gap-2">
                  <input
                    type="text"
                    value={detailRoutineTitle}
                    onChange={(e) => setDetailRoutineTitle(e.target.value)}
                    placeholder={isEn ? 'Daily check reminder…' : '添一个每日提醒约定…'}
                    className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                  <input
                    type="time"
                    value={detailRoutineTime}
                    onChange={(e) => setDetailRoutineTime(e.target.value)}
                    aria-label={isEn ? 'Reminder time' : '提醒时间'}
                    className="rounded-xl px-2 py-1.5 text-xs"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                  <button
                    type="submit"
                    aria-label={isEn ? 'Add daily reminder' : '添加提醒约定'}
                    className="icon-btn min-w-[36px] min-h-[36px]"
                  >
                    <Plus size={14} aria-hidden="true" />
                  </button>
                </form>
              </section>
            </div>
          </div>
        ) : null}
      </dialog>
    </section>
  );
}

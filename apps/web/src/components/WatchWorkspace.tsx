import { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Briefcase,
  CalendarDot as CalendarClock,
  Check,
  CheckCircle as CheckCircle2,
  CaretRight as ChevronRight,
  Clock,
  Heartbeat as HeartPulse,
  ListPlus,
  CornersOut as Maximize2,
  ChatCircle as MessageCircle,
  DotsThree as MoreHorizontal,
  SidebarSimple as PanelRight,
  PencilSimple as Pencil,
  Plus,
  ArrowCounterClockwise as RotateCcw,
  Sparkle as Sparkles,
  Trash as Trash2,
  Users,
  Wallet,
  X,
} from '@phosphor-icons/react';
import { ailoraApi } from '../lib/api.js';
import {
  formatCommitmentCadence,
  formatCommitmentNextRun,
  formatDeskDate,
  type CopyBundle,
} from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import type {
  ComposerContextRef,
  GoalDerivedStatus,
  GoalDetailPayload,
  GoalRecord,
  LocaleCode,
  RoutineRecord,
  RunRecord,
} from '../lib/types.js';

export interface WatchWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly docked: boolean;
  readonly allowDockSplit?: boolean | undefined;
  readonly goals: readonly GoalRecord[];
  readonly routines?: readonly RoutineRecord[] | undefined;
  readonly runs?: readonly RunRecord[] | undefined;
  readonly focusGoal?: { readonly goalId: string; readonly nonce: number } | null | undefined;
  readonly onFocusConsumed?: (() => void) | undefined;
  readonly onToggleDock: () => void;
  readonly onDiscussInChat: (seedText: string | ComposerContextRef) => void;
  readonly onSelectStarterCategory: (categoryId: string, categoryLabel: string) => void;
  readonly onCreateGoal: (input: {
    title: string;
    subtitle?: string | null | undefined;
    parent_id?: string | null | undefined;
    thread_id?: string | undefined;
  }) => Promise<void>;
  readonly onPatchGoal: (
    id: string,
    input: {
      title?: string | undefined;
      subtitle?: string | null | undefined;
      kind?: 'tracker' | 'goal' | undefined;
      status?: 'active' | 'done' | 'archived' | undefined;
    },
  ) => Promise<void>;
  readonly onDeleteGoal: (id: string) => Promise<void>;
  readonly onCreateRoutine: (input: {
    title: string;
    cron_expr: string;
    goal_id?: string | undefined;
    thread_id?: string | undefined;
  }) => Promise<void>;
  readonly onInspectRoutine?: ((routineId: string) => void) | undefined;
  readonly onInspectRun?: ((runId: string) => void) | undefined;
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
  routines,
  runs,
  focusGoal,
  onFocusConsumed,
  onToggleDock,
  onDiscussInChat,
  onSelectStarterCategory,
  onCreateGoal,
  onPatchGoal,
  onDeleteGoal,
  onCreateRoutine,
  onInspectRoutine,
  onInspectRun,
}: WatchWorkspaceProps) {
  const isEn = locale === 'en-US';
  const [showCompleted, setShowCompleted] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [quickSubgoalParentId, setQuickSubgoalParentId] = useState<string | null>(null);
  const [quickSubgoalTitle, setQuickSubgoalTitle] = useState('');

  const [detailGoalId, setDetailGoalId] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<GoalDetailPayload | null>(null);
  const [detailSubTitle, setDetailSubTitle] = useState('');
  const [detailRoutineTitle, setDetailRoutineTitle] = useState('');
  const [detailRoutineTime, setDetailRoutineTime] = useState('09:00');
  const detailDialogRef = useRef<HTMLDialogElement | null>(null);

  const topGoals = goals.filter((g) => !g.parent_id);
  const activeGoals = topGoals.filter((g) => g.status === 'active');
  const completedGoals = topGoals.filter((g) => g.status === 'done');
  const archivedGoals = topGoals.filter((g) => g.status === 'archived');
  const historyGoals = [...completedGoals, ...archivedGoals];

  const subgoalsCountByParent = goals.reduce<Record<string, number>>((acc, g) => {
    if (g.parent_id) {
      acc[g.parent_id] = (acc[g.parent_id] ?? 0) + 1;
    }
    return acc;
  }, {});

  useEffect(() => {
    if (!focusGoal) return;
    setDetailGoalId(focusGoal.goalId);
    onFocusConsumed?.();
  }, [focusGoal?.nonce]);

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
  }, [detailGoalId, goals, routines, runs]);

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

  const handleAddSubgoal = async (parentId: string, titleRaw: string) => {
    const title = titleRaw.trim();
    if (!title) return;
    const parentGoal =
      goals.find((g) => g.id === parentId) ??
      (detailData?.goal.id === parentId ? detailData.goal : undefined);
    await onCreateGoal({
      title,
      parent_id: parentId,
      ...(parentGoal?.thread_id ? { thread_id: parentGoal.thread_id } : {}),
    });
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
      title: detailRoutineTitle.trim(),
      cron_expr: `${mm} ${hh} * * *`,
      goal_id: detailData.goal.id,
      ...(detailData.goal.thread_id ? { thread_id: detailData.goal.thread_id } : {}),
    });
    setDetailRoutineTitle('');
    const refreshed = await ailoraApi.getGoalDetail(detailData.goal.id).catch(() => null);
    if (refreshed) setDetailData(refreshed);
  };

  const lifecycleLabel = (status: GoalRecord['status']): string => {
    if (status === 'done') return isEn ? 'Done' : '已完成';
    if (status === 'archived') return isEn ? 'Archived' : '已归档';
    return isEn ? 'Tracking' : '追踪中';
  };

  const derivedStatusLabel = (status: GoalDerivedStatus): string => {
    if (status === 'running') return isEn ? 'Running' : '执行中';
    if (status === 'awaiting_approval') return isEn ? 'Waiting' : '等你点头';
    if (status === 'scheduled') return isEn ? 'Scheduled' : '已排期';
    if (status === 'paused') return isEn ? 'Paused' : '已暂停';
    if (status === 'done') return isEn ? 'Done' : '已完成';
    if (status === 'archived') return isEn ? 'Archived' : '已归档';
    return isEn ? 'Tracking' : '追踪中';
  };

  const routineBadgeLabel = (rt: RoutineRecord): string => {
    if (rt.enabled === 1) return isEn ? 'Enabled' : '已启用';
    if (rt.cron_expr.trim() === '@once') return isEn ? 'Completed' : '已完成';
    return isEn ? 'Paused' : '已暂停';
  };

  const routineLastStatusLabel = (status: string): string => {
    if (status === 'completed') return isEn ? 'Last completed' : '上次已完成';
    if (status === 'dispatched' || status === 'running')
      return isEn ? 'Last running' : '上次执行中';
    if (status === 'manual') return isEn ? 'Last manual' : '上次手动运行';
    if (status === 'skipped_misfire') return isEn ? 'Last skipped' : '上次已略过';
    if (status === 'failed') return isEn ? 'Last interrupted' : '上次未完成';
    return status;
  };

  const activityStatusMeta = (status: string): { readonly dot: string; readonly label: string } => {
    if (status === 'completed') {
      return { dot: 'var(--ailora-accent-sage)', label: isEn ? 'Completed' : '已完成' };
    }
    if (status === 'running' || status === 'queued') {
      return { dot: 'var(--ailora-accent-indigo)', label: isEn ? 'Running' : '执行中' };
    }
    if (status === 'awaiting_approval') {
      return { dot: 'var(--ailora-accent-amber)', label: isEn ? 'Waiting' : '等你点头' };
    }
    if (status === 'interrupted') {
      return { dot: 'var(--ailora-accent-amber)', label: isEn ? 'Interrupted' : '上次中断' };
    }
    if (status === 'cancelled') {
      return { dot: 'var(--ailora-text-muted)', label: isEn ? 'Stopped' : '已停止' };
    }
    return { dot: 'var(--ailora-accent-danger)', label: isEn ? 'Interrupted' : '未完成' };
  };

  const resolveDerivedStatus = (data: GoalDetailPayload): GoalDerivedStatus => {
    if (data.derived_status) return data.derived_status;
    if (data.goal.status === 'done') return 'done';
    if (data.goal.status === 'archived') return 'archived';
    if (data.activity.some((a) => a.status === 'running' || a.status === 'queued')) {
      return 'running';
    }
    if (data.activity.some((a) => a.status === 'awaiting_approval')) return 'awaiting_approval';
    if (data.routines.some((r) => r.enabled === 1)) return 'scheduled';
    if (data.routines.some((r) => r.cron_expr.trim() !== '@once')) return 'paused';
    return 'active';
  };

  const resolveNextRunAt = (data: GoalDetailPayload): string | null => {
    if (data.next_run_at) return data.next_run_at;
    const times = data.routines
      .filter((r) => r.enabled === 1)
      .map((r) => r.next_run_at)
      .filter((value) => Boolean(value))
      .sort();
    return times[0] ?? null;
  };

  const detailDerivedStatus = detailData ? resolveDerivedStatus(detailData) : null;
  const detailNextRunAt = detailData ? resolveNextRunAt(detailData) : null;
  const timelineItems = detailData
    ? [...(detailData.events ?? []), ...detailData.activity]
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, 40)
    : [];
  const stateSourceLabel = (
    source: GoalDetailPayload['current_state'] extends infer T
      ? T extends { readonly provenance: { readonly source: infer S } }
        ? S
        : never
      : never,
  ): string => {
    if (source === 'run') return isEn ? 'run' : '运行';
    if (source === 'routine') return isEn ? 'routine' : '约定';
    if (source === 'output') return isEn ? 'output' : '产出';
    if (source === 'attention') return isEn ? 'reminder' : '提醒';
    if (source === 'handoff') return isEn ? 'result' : '结果';
    return isEn ? 'goal' : '目标';
  };

  const visibleList = showCompleted ? historyGoals : activeGoals;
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
            {historyGoals.length > 0 || showCompleted ? (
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
                    : `${copy.watchCompletedTitle} (${historyGoals.length})`}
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
                  ? 'No completed or archived items yet.'
                  : '还没有已完成或归档的关注事项。'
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
                const isArchived = goal.status === 'archived';
                const isClosed = isDone || isArchived;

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
                            isClosed
                              ? isEn
                                ? `Reopen ${goal.title}`
                                : `恢复关注 ${goal.title}`
                              : isEn
                                ? `Mark ${goal.title} done`
                                : `完成 ${goal.title}`
                          }
                          onClick={() =>
                            void onPatchGoal(goal.id, {
                              status: isClosed ? 'active' : 'done',
                            })
                          }
                          className="mt-0.5 flex items-center justify-center rounded-md shrink-0 cursor-pointer border transition-colors"
                          style={{
                            width: 20,
                            height: 20,
                            borderColor: isClosed
                              ? 'var(--ailora-accent-indigo)'
                              : 'var(--ailora-border-strong)',
                            background: isClosed ? 'var(--ailora-accent-indigo)' : 'transparent',
                            color: '#ffffff',
                          }}
                        >
                          {isClosed ? <Check size={12} weight="bold" aria-hidden="true" /> : null}
                        </button>

                        {/* Clean Borderless Clickable Title + One-Line Summary */}
                        <button
                          type="button"
                          onClick={() => setDetailGoalId(goal.id)}
                          className="flex-1 min-w-0 text-left border-0 bg-transparent p-0 cursor-pointer space-y-0.5"
                          style={{ color: 'var(--ailora-text-primary)' }}
                        >
                          <div
                            className="text-[14.5px] font-medium leading-snug flex items-center gap-1.5 flex-wrap"
                            style={{
                              textDecoration: isDone ? 'line-through' : 'none',
                              color: isClosed
                                ? 'var(--ailora-text-muted)'
                                : 'var(--ailora-text-primary)',
                            }}
                          >
                            <span>{goal.title}</span>
                            {goal.kind === 'tracker' ? (
                              <span
                                className="rounded-full px-1.5 py-0.5 text-[10px] font-normal"
                                style={{
                                  background: 'var(--ailora-surface-paper)',
                                  color: 'var(--ailora-text-muted)',
                                }}
                              >
                                {isEn ? 'Tracker' : '追踪项'}
                              </span>
                            ) : null}
                            {isArchived ? (
                              <span
                                className="rounded-full px-1.5 py-0.5 text-[10px] font-normal"
                                style={{
                                  background: 'var(--ailora-surface-subtle)',
                                  color: 'var(--ailora-text-muted)',
                                }}
                              >
                                {isEn ? 'Archived' : '已归档'}
                              </span>
                            ) : null}
                            {goal.current_state &&
                            goal.current_state.attention !== 'none' &&
                            !isClosed ? (
                              <span
                                className="rounded-full px-1.5 py-0.5 text-[10px] font-normal"
                                style={{
                                  background: 'var(--ailora-surface-elevated)',
                                  border: '1px solid var(--ailora-border-subtle)',
                                  color:
                                    goal.current_state.attention === 'needs_action'
                                      ? 'var(--ailora-accent-amber)'
                                      : 'var(--ailora-accent-sage)',
                                }}
                              >
                                {isEn
                                  ? goal.current_state.attention === 'needs_action'
                                    ? 'Needs you'
                                    : 'New update'
                                  : goal.current_state.attention === 'needs_action'
                                    ? '需要你行动'
                                    : '有新信息'}
                              </span>
                            ) : null}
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
                          {goal.current_state && !isClosed ? (
                            <div
                              className="text-[11px] leading-relaxed line-clamp-2"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              <span style={{ color: 'var(--ailora-text-primary)' }}>
                                {isEn ? goal.current_state.label_en : goal.current_state.label_zh}
                              </span>
                              {' · '}
                              {isEn ? goal.current_state.reason_en : goal.current_state.reason_zh}
                              <span style={{ color: 'var(--ailora-text-muted)' }}>
                                {goal.current_state.provenance?.at
                                  ? ` · ${stateSourceLabel(goal.current_state.provenance.source)} · ${formatDeskDate(goal.current_state.provenance.at, locale, timezone)}`
                                  : ''}
                              </span>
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

                              {!isClosed ? (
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
                              ) : null}

                              {!isArchived ? (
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
                              ) : null}

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  void onPatchGoal(goal.id, {
                                    status: isArchived ? 'active' : 'archived',
                                  });
                                }}
                                className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                style={{ color: 'var(--ailora-text-primary)' }}
                              >
                                <ListPlus size={13} aria-hidden="true" />
                                <span>
                                  {isArchived
                                    ? isEn
                                      ? 'Unarchive'
                                      : '取消归档'
                                    : isEn
                                      ? 'Archive'
                                      : '归档'}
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
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span
                    className="inline-flex items-center rounded-full px-2 py-0.5 font-medium"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    {lifecycleLabel(detailData.goal.status)}
                  </span>
                  {detailDerivedStatus &&
                  detailDerivedStatus !== 'active' &&
                  detailDerivedStatus !== detailData.goal.status ? (
                    <span
                      className="inline-flex items-center rounded-full px-2 py-0.5 font-medium"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {derivedStatusLabel(detailDerivedStatus)}
                    </span>
                  ) : null}
                  {detailNextRunAt ? (
                    <span style={{ color: 'var(--ailora-text-muted)' }}>
                      {isEn
                        ? `Next ${formatCommitmentNextRun(detailNextRunAt, true, locale, timezone)}`
                        : `下次 ${formatCommitmentNextRun(detailNextRunAt, true, locale, timezone)}`}
                    </span>
                  ) : null}
                </div>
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

              {detailData.current_state ? (
                <section
                  aria-label={isEn ? 'Current state' : '当前状态'}
                  className="rounded-2xl p-4 space-y-2"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="flex items-center flex-wrap gap-1.5 text-xs">
                    <span className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
                      {isEn ? 'Now: ' : '当前：'}
                      {isEn ? detailData.current_state.label_en : detailData.current_state.label_zh}
                    </span>
                    <span
                      className="rounded-full px-2 py-0.5 text-[10px]"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        color:
                          detailData.current_state.attention === 'needs_action'
                            ? 'var(--ailora-accent-amber)'
                            : detailData.current_state.attention === 'new_information'
                              ? 'var(--ailora-accent-sage)'
                              : 'var(--ailora-text-muted)',
                      }}
                    >
                      {detailData.current_state.attention === 'needs_action'
                        ? isEn
                          ? 'Needs your action'
                          : '需要你行动'
                        : detailData.current_state.attention === 'new_information'
                          ? isEn
                            ? 'New information'
                            : '有新信息'
                          : isEn
                            ? 'Nothing needed'
                            : '无需关注'}
                    </span>
                    {detailData.goal.kind === 'tracker' ? (
                      <span className="text-[10px]" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn ? 'Tracker' : '追踪项'}
                      </span>
                    ) : null}
                  </div>
                  <p
                    className="text-xs m-0 leading-relaxed"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    {isEn ? detailData.current_state.reason_en : detailData.current_state.reason_zh}
                  </p>
                  {detailData.current_state.provenance ? (
                    <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                      {isEn ? 'Source: ' : '来源：'}
                      {stateSourceLabel(detailData.current_state.provenance.source)}
                      {detailData.current_state.provenance.at
                        ? ` · ${formatDeskDate(detailData.current_state.provenance.at, locale, timezone)}`
                        : ''}
                    </p>
                  ) : null}
                  <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {isEn
                      ? 'Summarized when this panel is opened — not real-time polling. It refreshes on the next scheduled run.'
                      : '状态在打开这一页时汇总，不是实时刷新；下一次约定到点后会自动更新。'}
                  </p>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {detailData.goal.parent_id ? null : (
                      <button
                        type="button"
                        onClick={() => {
                          const g = detailData.goal;
                          setDetailGoalId(null);
                          onDiscussInChat(
                            isEn
                              ? `Help me break "${g.title}" into a few concrete sub-goals: `
                              : `帮我给「${g.title}」拆几个可以逐项推进的子目标：`,
                          );
                        }}
                        className="rounded-full px-2.5 py-1 text-[11px] border cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          borderColor: 'var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {isEn ? 'Plan sub-goals in chat' : '一起拆子目标'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        const g = detailData.goal;
                        setDetailGoalId(null);
                        onDiscussInChat(
                          isEn
                            ? `Help me add a scheduled routine to "${g.title}": `
                            : `帮我给「${g.title}」加一个定时约定：`,
                        );
                      }}
                      className="rounded-full px-2.5 py-1 text-[11px] border cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        borderColor: 'var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {isEn ? 'Add routine in chat' : '一起定约定'}
                    </button>
                    {detailData.goal.status !== 'done' ? (
                      <button
                        type="button"
                        onClick={() => void onPatchGoal(detailData.goal.id, { status: 'done' })}
                        className="rounded-full px-2.5 py-1 text-[11px] border cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          borderColor: 'var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {isEn ? 'Mark done' : '标为已完成'}
                      </button>
                    ) : null}
                    {detailData.goal.status === 'active' ? (
                      <button
                        type="button"
                        onClick={() => void onPatchGoal(detailData.goal.id, { status: 'archived' })}
                        className="rounded-full px-2.5 py-1 text-[11px] border cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          borderColor: 'var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {isEn ? 'Archive' : '归档'}
                      </button>
                    ) : null}
                    {detailData.goal.status !== 'active' ? (
                      <button
                        type="button"
                        onClick={() => void onPatchGoal(detailData.goal.id, { status: 'active' })}
                        className="rounded-full px-2.5 py-1 text-[11px] border cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          borderColor: 'var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {isEn ? 'Reopen' : '恢复追踪'}
                      </button>
                    ) : null}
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

                {detailData.goal.parent_id ? (
                  <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {isEn
                      ? 'Sub-goals support one level; add new items under the top-level goal.'
                      : '子目标只有一层，需要新增时请挂到上一级目标下。'}
                  </p>
                ) : (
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
                )}
              </section>

              {/* Related Commitments / Routines */}
              <section className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.companionCommitments}
                </div>
                {detailData.routines.length > 0 ? (
                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {detailData.routines.map((rt) => {
                      const isEnabled = rt.enabled === 1;
                      const nextRunLabel = formatCommitmentNextRun(
                        rt.next_run_at,
                        isEnabled,
                        locale,
                        timezone,
                      );
                      const cadenceLabel = formatCommitmentCadence(rt.cron_expr, locale);
                      const lastStatusLabel = rt.last_status
                        ? routineLastStatusLabel(rt.last_status)
                        : null;
                      return (
                        <li key={rt.id}>
                          <button
                            type="button"
                            onClick={() => onInspectRoutine?.(rt.id)}
                            aria-label={isEn ? `Open routine ${rt.title}` : `查看约定 ${rt.title}`}
                            className="w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs border-0 cursor-pointer transition-colors"
                            style={{ background: 'var(--ailora-surface-elevated)' }}
                          >
                            <span className="min-w-0 flex-1 space-y-0.5">
                              <span className="flex items-center gap-1.5 min-w-0">
                                <Clock
                                  size={12}
                                  aria-hidden="true"
                                  className="shrink-0"
                                  style={{ color: 'var(--ailora-text-muted)' }}
                                />
                                <span
                                  className="truncate font-medium"
                                  style={{ color: 'var(--ailora-text-primary)' }}
                                >
                                  {rt.title}
                                </span>
                                <span
                                  className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                  style={{
                                    background: isEnabled
                                      ? 'var(--ailora-surface-paper)'
                                      : 'var(--ailora-surface-subtle)',
                                    color: isEnabled
                                      ? 'var(--ailora-text-secondary)'
                                      : 'var(--ailora-text-muted)',
                                  }}
                                >
                                  {routineBadgeLabel(rt)}
                                </span>
                              </span>
                              <span
                                className="block pl-[18px] text-[11px]"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {cadenceLabel}
                                {isEnabled
                                  ? ` · ${isEn ? `Next ${nextRunLabel}` : `下次 ${nextRunLabel}`}`
                                  : ''}
                                {lastStatusLabel ? ` · ${lastStatusLabel}` : ''}
                              </span>
                            </span>
                            {onInspectRoutine ? (
                              <ChevronRight
                                size={14}
                                aria-hidden="true"
                                className="shrink-0"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              />
                            ) : null}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-xs px-1 m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {isEn ? 'No routines attached yet.' : '还没有挂上的约定。'}
                  </p>
                )}

                <form onSubmit={(e) => void handleAddDetailRoutine(e)} className="flex gap-2">
                  <input
                    type="text"
                    value={detailRoutineTitle}
                    onChange={(e) => setDetailRoutineTitle(e.target.value)}
                    placeholder={isEn ? 'Daily check routine…' : '添一个每日约定…'}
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
                    aria-label={isEn ? 'Add daily routine' : '添加定时约定'}
                    className="icon-btn min-w-[36px] min-h-[36px]"
                  >
                    <Plus size={14} aria-hidden="true" />
                  </button>
                </form>
              </section>

              {/* Activity timeline: runs + deliverables + apps */}
              <section className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {isEn ? 'Recent activity' : '最近动态'}
                </div>
                {timelineItems.length === 0 ? (
                  <p className="text-xs px-1 m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {isEn
                      ? 'No runs yet — the first scheduled run will appear here.'
                      : '还没有运行记录，第一次约定到点后会记在这里。'}
                  </p>
                ) : (
                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {timelineItems.map((item) => {
                      const isOutput = item.kind === 'deliverable' || item.kind === 'board';
                      const isEvent = item.kind === 'event';
                      const meta = isEvent
                        ? {
                            dot: 'var(--ailora-text-muted)',
                            label: isEn ? 'Update' : '动态',
                          }
                        : isOutput
                          ? {
                              dot: 'var(--ailora-accent-sage)',
                              label:
                                item.kind === 'board'
                                  ? isEn
                                    ? 'App'
                                    : '应用'
                                  : isEn
                                    ? 'Deliverable'
                                    : '成果',
                            }
                          : activityStatusMeta(item.status);
                      const runId = item.run_id ?? item.id;
                      const heading = isEvent
                        ? item.title || item.summary
                        : item.routine_title || item.title || item.summary;
                      const sourceLabel = isEvent
                        ? item.summary
                        : isOutput
                          ? item.summary
                          : item.trigger_source === 'manual'
                            ? isEn
                              ? 'manual'
                              : '手动触发'
                            : isEn
                              ? 'scheduled'
                              : '按时触发';
                      const interactive = Boolean(item.run_id && onInspectRun);
                      const rowInner = (
                        <>
                          <span className="inline-flex items-center gap-2 min-w-0">
                            <span
                              className="inline-block rounded-full shrink-0"
                              style={{ width: 6, height: 6, background: meta.dot }}
                              aria-hidden="true"
                            />
                            <span className="min-w-0">
                              <span
                                className="block truncate font-medium"
                                style={{ color: 'var(--ailora-text-primary)' }}
                              >
                                {heading}
                              </span>
                              <span
                                className="block text-[11px]"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {meta.label} · {sourceLabel} ·{' '}
                                {formatDeskDate(item.created_at, locale, timezone)}
                              </span>
                            </span>
                          </span>
                          {interactive ? (
                            <ChevronRight
                              size={14}
                              aria-hidden="true"
                              className="shrink-0"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            />
                          ) : null}
                        </>
                      );
                      return (
                        <li key={item.id}>
                          {interactive ? (
                            <button
                              type="button"
                              onClick={() => {
                                if (item.run_id) onInspectRun?.(runId);
                              }}
                              aria-label={isEn ? `Open run ${heading}` : `查看运行 ${heading}`}
                              className="w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs border-0 cursor-pointer transition-colors"
                              style={{ background: 'var(--ailora-surface-elevated)' }}
                            >
                              {rowInner}
                            </button>
                          ) : (
                            <div
                              className="w-full flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                              style={{ background: 'var(--ailora-surface-elevated)' }}
                            >
                              {rowInner}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>
          </div>
        ) : null}
      </dialog>
    </section>
  );
}

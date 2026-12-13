import { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Briefcase,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  HeartPulse,
  ListPlus,
  Maximize2,
  MessageCircle,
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
import { formatCronHuman, formatDeskDate, formatShortTime, type CopyBundle } from '../lib/i18n.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import type { GoalDetailPayload, GoalRecord, LocaleCode } from '../lib/types.js';

export interface WatchWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly docked: boolean;
  readonly allowDockSplit?: boolean | undefined;
  readonly goals: readonly GoalRecord[];
  readonly onToggleDock: () => void;
  readonly onDiscussInChat: (seedText: string) => void;
  readonly onStartWatchConversation: (categoryLabel: string) => Promise<void>;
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

export function WatchWorkspace({
  copy,
  locale,
  timezone,
  docked,
  allowDockSplit = true,
  goals,
  onToggleDock,
  onDiscussInChat,
  onStartWatchConversation,
  onCreateGoal,
  onPatchGoal,
  onDeleteGoal,
  onCreateRoutine,
}: WatchWorkspaceProps) {
  const [starterCategory, setStarterCategory] = useState<{
    readonly id: string;
    readonly label: string;
  } | null>(null);
  const [startingChat, setStartingChat] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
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
  const starterDialogRef = useRef<HTMLDialogElement | null>(null);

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
    let active = true;
    void ailoraApi
      .getGoalDetail(detailGoalId)
      .then((res) => {
        if (active) setDetailData(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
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
    const el = starterDialogRef.current;
    if (!el) return;
    if (starterCategory && !el.open && typeof el.showModal === 'function') {
      el.showModal();
    } else if (!starterCategory && el.open) {
      el.close();
    }
  }, [starterCategory]);

  const handleConfirmStarter = async () => {
    if (!starterCategory || startingChat) return;
    const cat = starterCategory;
    setStartingChat(true);
    try {
      setStarterCategory(null);
      await onStartWatchConversation(cat.label);
    } finally {
      setStartingChat(false);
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

  return (
    <section
      aria-label={copy.watchTitle}
      className="workspace-surface ailora-scroll"
      data-docked={docked ? 'true' : 'false'}
    >
      <div className={docked ? 'space-y-4' : 'mx-auto max-w-[780px] space-y-5'}>
        <header className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <h1 className="ailora-serif text-xl font-medium m-0">
              {showCompleted ? copy.watchCompletedTitle : copy.watchTitle}
            </h1>
            <button
              type="button"
              onClick={() => setShowCompleted((s) => !s)}
              className="rounded-full px-3 py-1 text-xs border-0 cursor-pointer transition-colors"
              style={{
                background: showCompleted
                  ? 'var(--ailora-surface-subtle)'
                  : 'var(--ailora-surface-elevated)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              {showCompleted
                ? copy.watchTitle
                : `${copy.watchCompletedTitle}${completedGoals.length > 0 ? ` (${completedGoals.length})` : ''}`}
            </button>
          </div>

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
        </header>

        {visibleList.length === 0 ? (
          <div
            className="py-10 text-center text-xs ailora-serif"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {showCompleted
              ? locale === 'en-US'
                ? 'No completed items yet.'
                : '还没有已完成的关注事项'
              : copy.watchEmptyHint}
          </div>
        ) : (
          <ul className="space-y-2 list-none p-0 m-0">
            {visibleList.map((goal) => {
              const isRenaming = renamingId === goal.id;
              const isAddingSub = quickSubgoalParentId === goal.id;
              const subCount = subgoalsCountByParent[goal.id] ?? 0;

              return (
                <li
                  key={goal.id}
                  className="group rounded-2xl px-4 py-3.5 space-y-2 transition-all duration-150 hover:-translate-y-0.5 hover:shadow-[0_6px_18px_rgba(38,34,29,0.06)]"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  {isRenaming ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const next = renameText.trim();
                        setRenamingId(null);
                        if (next) void onPatchGoal(goal.id, { title: next });
                      }}
                      className="flex items-center gap-2"
                    >
                      <input
                        type="text"
                        value={renameText}
                        onChange={(e) => setRenameText(e.target.value)}
                        autoFocus
                        className="flex-1 min-w-0 rounded-xl px-3 py-1.5 text-sm"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                      <button type="submit" className="icon-btn" aria-label={copy.docSaveBtn}>
                        <Check size={15} aria-hidden="true" />
                      </button>
                    </form>
                  ) : (
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setDetailGoalId(goal.id)}
                        className="flex-1 min-w-0 text-left border-0 bg-transparent p-0 cursor-pointer"
                        style={{ color: 'var(--ailora-text-primary)' }}
                      >
                        <div className="flex items-baseline gap-2.5 min-w-0">
                          <span className="ailora-serif text-[15.5px] font-medium truncate">
                            {goal.title}
                          </span>
                          {subCount > 0 ? (
                            <span
                              className="text-[11px] shrink-0 rounded-full px-2 py-0.5"
                              style={{
                                background: 'var(--ailora-surface-subtle)',
                                color: 'var(--ailora-text-secondary)',
                              }}
                            >
                              {subCount}
                            </span>
                          ) : null}
                        </div>
                        {goal.subtitle ? (
                          <div
                            className="text-xs truncate mt-0.5"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {goal.subtitle}
                          </div>
                        ) : null}
                      </button>

                      <div className="collection-card-actions flex items-center justify-end gap-0.5 shrink-0">
                        {!showCompleted ? (
                          <>
                            <button
                              type="button"
                              aria-label={copy.citeToChat}
                              data-tooltip={copy.citeToChat}
                              onClick={() =>
                                onDiscussInChat(
                                  `> 关于关注项「${goal.title}」${goal.subtitle ? `（${goal.subtitle}）` : ''}：\n`,
                                )
                              }
                              className="icon-btn min-w-[34px] min-h-[34px]"
                            >
                              <MessageCircle size={14} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              aria-label={locale === 'en-US' ? 'Add sub-goal' : '添子目标'}
                              data-tooltip={locale === 'en-US' ? 'Add sub-goal' : '添子目标'}
                              onClick={() => {
                                setQuickSubgoalParentId((p) => (p === goal.id ? null : goal.id));
                                setQuickSubgoalTitle('');
                              }}
                              className="icon-btn min-w-[34px] min-h-[34px]"
                            >
                              <ListPlus size={14} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              aria-label={copy.branchRename}
                              data-tooltip={copy.branchRename}
                              onClick={() => {
                                setRenamingId(goal.id);
                                setRenameText(goal.title);
                              }}
                              className="icon-btn min-w-[34px] min-h-[34px]"
                            >
                              <Pencil size={14} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              aria-label={copy.watchCompletedTitle}
                              data-tooltip={copy.watchCompletedTitle}
                              onClick={() => void onPatchGoal(goal.id, { status: 'done' })}
                              className="icon-btn min-w-[34px] min-h-[34px]"
                            >
                              <CheckCircle2 size={15} aria-hidden="true" />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            aria-label={copy.branchRestore}
                            data-tooltip={copy.branchRestore}
                            onClick={() => void onPatchGoal(goal.id, { status: 'active' })}
                            className="icon-btn min-w-[34px] min-h-[34px]"
                          >
                            <RotateCcw size={14} aria-hidden="true" />
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={copy.branchDelete}
                          data-tooltip={copy.branchDelete}
                          onClick={() => void onDeleteGoal(goal.id)}
                          className="icon-btn min-w-[34px] min-h-[34px]"
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}

                  {isAddingSub ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const val = quickSubgoalTitle;
                        setQuickSubgoalTitle('');
                        setQuickSubgoalParentId(null);
                        void handleAddSubgoal(goal.id, val);
                      }}
                      className="flex gap-2 pt-1"
                    >
                      <input
                        type="text"
                        value={quickSubgoalTitle}
                        onChange={(e) => setQuickSubgoalTitle(e.target.value)}
                        autoFocus
                        placeholder={locale === 'en-US' ? 'Sub-goal title…' : '写下一条子目标…'}
                        className="flex-1 min-w-0 rounded-xl px-3 py-1.5 text-xs"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                      <button
                        type="submit"
                        aria-label={locale === 'en-US' ? 'Add sub-goal' : '添子目标'}
                        className="icon-btn min-w-[34px] min-h-[34px]"
                      >
                        <Plus size={14} aria-hidden="true" />
                      </button>
                    </form>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Conversational Watch Starters */}
      {!showCompleted ? (
        <div className={docked ? 'pt-3 space-y-2.5' : 'mx-auto max-w-[780px] pt-3 space-y-2.5'}>
          <h2
            className="ailora-serif text-sm font-medium m-0 px-1"
            style={{ color: 'var(--ailora-text-secondary)' }}
          >
            {copy.watchStarterHeading}
          </h2>
          <div
            className={docked ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-2 sm:grid-cols-4 gap-2'}
          >
            {copy.watchCategories.map((cat) => {
              const Icon = WATCH_CATEGORY_ICONS[cat.id] ?? Sparkles;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setStarterCategory(cat)}
                  className="flex items-center gap-2.5 rounded-2xl px-3.5 py-3 text-left text-xs font-medium cursor-pointer transition-transform hover:-translate-y-0.5 active:scale-[0.98]"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Icon
                    size={15}
                    aria-hidden="true"
                    style={{ color: 'var(--ailora-accent-seal)', flexShrink: 0 }}
                  />
                  <span className="truncate">{cat.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Centered Calm Confirmation Modal before Starting Conversation */}
      <dialog
        ref={starterDialogRef}
        className="ailora-dialog"
        onClose={() => setStarterCategory(null)}
        onClick={(e) =>
          handleDialogBackdropDismiss(starterDialogRef.current, e, () => setStarterCategory(null))
        }
        {...dialogProps}
      >
        {starterCategory ? (
          <div className="p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className="rounded-full px-2.5 py-1 text-xs font-medium"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-accent-seal)',
                  }}
                >
                  {starterCategory.label}
                </span>
                <h2 className="ailora-serif text-base font-medium m-0">
                  {copy.watchStarterModalTitle}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setStarterCategory(null)}
                aria-label={copy.closeLabel}
                className="icon-btn min-w-[34px] min-h-[34px]"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <p
              className="text-sm leading-relaxed m-0"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              {copy.watchStarterModalDesc}
            </p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setStarterCategory(null)}
                className="rounded-xl px-4 py-2 text-xs cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                {copy.closeLabel}
              </button>
              <button
                type="button"
                disabled={startingChat}
                onClick={() => void handleConfirmStarter()}
                className="rounded-xl px-4 py-2 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                {copy.watchStarterBegin}
              </button>
            </div>
          </div>
        ) : null}
      </dialog>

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
                  <p className="text-xs m-0 mt-1" style={{ color: 'var(--ailora-text-muted)' }}>
                    {detailData.goal.subtitle}
                  </p>
                ) : null}
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    onDiscussInChat(`> 关于「${detailData.goal.title}」：\n`);
                    setDetailGoalId(null);
                  }}
                  className="rounded-full px-3 py-1.5 text-xs border-0 cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {copy.citeToChat}
                </button>
                <button
                  type="button"
                  aria-label={copy.closeLabel}
                  onClick={() => setDetailGoalId(null)}
                  className="icon-btn min-w-[36px] min-h-[36px]"
                >
                  <X size={17} aria-hidden="true" />
                </button>
              </div>
            </header>

            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 ailora-scroll space-y-5 text-sm">
              {/* Subgoals */}
              <section className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {locale === 'en-US' ? 'Sub-goals' : '子目标'}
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
                          className="flex items-center gap-2 border-0 bg-transparent p-0 cursor-pointer text-left"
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
                    const v = detailSubTitle;
                    setDetailSubTitle('');
                    void handleAddSubgoal(detailData.goal.id, v);
                  }}
                  className="flex gap-2"
                >
                  <input
                    type="text"
                    value={detailSubTitle}
                    onChange={(e) => setDetailSubTitle(e.target.value)}
                    placeholder={locale === 'en-US' ? 'Add a sub-goal…' : '新增一条子目标…'}
                    className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                  <button
                    type="submit"
                    aria-label={locale === 'en-US' ? 'Add sub-goal' : '新增子目标'}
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
                        className="flex items-center justify-between rounded-xl px-3 py-2 text-xs"
                        style={{ background: 'var(--ailora-surface-elevated)' }}
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <Clock size={12} aria-hidden="true" />
                          {rt.title}
                        </span>
                        <span style={{ color: 'var(--ailora-text-muted)' }}>
                          {formatCronHuman(rt.cron_expr, locale)} ·{' '}
                          {formatShortTime(rt.next_run_at, locale, timezone)}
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
                    placeholder={
                      locale === 'en-US' ? 'Daily check reminder…' : '添一个每日提醒约定…'
                    }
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
                    aria-label={locale === 'en-US' ? 'Reminder time' : '提醒时间'}
                    className="rounded-xl px-2 py-1.5 text-xs"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                  <button
                    type="submit"
                    aria-label={locale === 'en-US' ? 'Add daily reminder' : '添加提醒约定'}
                    className="icon-btn min-w-[36px] min-h-[36px]"
                  >
                    <Plus size={14} aria-hidden="true" />
                  </button>
                </form>
              </section>

              {/* Dynamic Activity Log */}
              <section className="space-y-2">
                <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {locale === 'en-US' ? 'Recent updates' : '跟踪动态'}
                </div>
                {detailData.activity.length === 0 ? (
                  <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {locale === 'en-US' ? 'No updates recorded yet.' : '暂时还没有跟踪动态'}
                  </p>
                ) : (
                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {detailData.activity.map((act) => (
                      <li
                        key={act.id}
                        className="flex items-center justify-between rounded-xl px-3 py-2 text-xs"
                        style={{ background: 'var(--ailora-surface-elevated)' }}
                      >
                        <span className="truncate">{act.summary}</span>
                        <span style={{ color: 'var(--ailora-text-muted)' }}>
                          {formatDeskDate(act.created_at, locale, timezone)}
                        </span>
                      </li>
                    ))}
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

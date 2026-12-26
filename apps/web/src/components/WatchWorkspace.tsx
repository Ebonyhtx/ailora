import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Briefcase, ListPlus, Ellipsis as MoreHorizontal, PanelRight } from 'lucide-react';
import { Button } from './ui/button.js';
import { InteractiveHoverButton } from './magicui/interactive-hover-button.js';
import { FuseButton } from './reactbits/FuseButton.js';
import { SpringCheck } from './reactbits/SpringCheck.js';
import { Separator } from './ui/separator.js';
import { TextureCardStyled } from './cult-ui/texture-card.js';
import { AnimatedBackground } from './motion-primitives/animated-background.js';
import { Tooltip } from './ui/Tooltip.js';
import { Spinner } from './ui/Spinner.js';
import { DeskSkeleton } from './ui/DeskSkeleton.js';
import {
  AnimatedArchive as ArchiveIcon,
  AnimatedCalendarDays as CalendarClock,
  AnimatedChatCircle as MessageCircle,
  AnimatedCheck,
  AnimatedCheck as Check,
  AnimatedChevronDown as ChevronDown,
  AnimatedChevronRight as ChevronRight,
  AnimatedClock as Clock,
  AnimatedDownload as Download,
  AnimatedMaximize2 as Maximize2,
  AnimatedPencil as Pencil,
  AnimatedPlus as Plus,
  AnimatedRotateCcw as RotateCcw,
  AnimatedSparkle as Sparkles,
  AnimatedTrash,
  AnimatedX,
  AnimatedX as X,
  AnimatedBookText as BookOpen,
  AnimatedCircleCheck as CheckCircle2,
  AnimatedFileText as FileText,
  AnimatedBadgeAlert as AlertCircle,
  AnimatedHeartPulse as HeartPulse,
  AnimatedUsers as Users,
  AnimatedWallet as Wallet,
} from './motion/icons/index.js';
import { ailoraApi } from '../lib/api.js';
import {
  formatCommitmentCadence,
  formatCommitmentNextRun,
  formatDeskDate,
  type CopyBundle,
} from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { useScrollProgress } from '../lib/use-scroll-progress.js';
import { isFinishedOneShot } from '../lib/routine-status.js';
import { TimeField } from './ui/TimeField.js';
import { ConfirmDialog } from './ui/ConfirmDialog.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import { KNOWN_EXTERNAL_AGENT_CLIS } from '@ailora/protocol';
import type {
  ComposerContextRef,
  GoalDeleteImpact,
  GoalDerivedStatus,
  GoalDetailPayload,
  GoalRecord,
  GoalWorkspaceDiff,
  GoalWorkspaceFileContent,
  GoalWorkspaceSnapshot,
  LocaleCode,
  RoutineRecord,
  RunnerProfileCardRecord,
  RunRecord,
} from '../lib/types.js';

const MANAGED_README_PATH = 'AILORA_README.md';

function stripTerminalPeriod(value: string): string {
  return value.replace(/[。.\s]+$/u, '');
}

function joinWatchMeta(...parts: ReadonlyArray<string | null | undefined>): string {
  return parts
    .map((part) => (part ? stripTerminalPeriod(part.trim()) : ''))
    .filter((part) => part.length > 0)
    .join(' · ');
}

export interface WatchWorkspaceProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly docked: boolean;
  readonly allowDockSplit?: boolean | undefined;
  readonly goals: readonly GoalRecord[];
  readonly loading?: boolean | undefined;
  readonly routines?: readonly RoutineRecord[] | undefined;
  readonly externalProfiles?: readonly RunnerProfileCardRecord[] | undefined;
  readonly runs?: readonly RunRecord[] | undefined;
  readonly focusGoal?:
    | {
        readonly goalId: string;
        readonly nonce: number;
        readonly filePath?: string | undefined;
        readonly rev?: number | undefined;
      }
    | null
    | undefined;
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
  readonly onLibraryChanged?: (() => void | Promise<void>) | undefined;
}

const WATCH_CATEGORY_ICONS: Readonly<
  Record<
    string,
    ComponentType<{
      readonly size?: number;
      readonly className?: string | undefined;
      readonly 'aria-hidden'?: boolean | 'true' | 'false' | undefined;
    }>
  >
> = {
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
  loading = false,
  routines = [],
  externalProfiles = [],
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
  onLibraryChanged,
}: WatchWorkspaceProps) {
  const surfaceRef = useRef<HTMLElement | null>(null);
  const { trackRef, barRef } = useScrollProgress(surfaceRef);
  const [showCompleted, setShowCompleted] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [quickSubgoalParentId, setQuickSubgoalParentId] = useState<string | null>(null);
  const [quickSubgoalTitle, setQuickSubgoalTitle] = useState('');

  const [detailGoalId, setDetailGoalId] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<GoalDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const [detailReloadKey, setDetailReloadKey] = useState(0);
  const [detailSubTitle, setDetailSubTitle] = useState('');
  const [detailRoutineTitle, setDetailRoutineTitle] = useState('');
  const [detailRoutineTime, setDetailRoutineTime] = useState('09:00');
  const [detailTab, setDetailTab] = useState<'overview' | 'files'>('overview');
  const [workspaceData, setWorkspaceData] = useState<GoalWorkspaceSnapshot | null>(null);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const [workspaceError, setWorkspaceError] = useState(false);
  const [workspaceReloadKey, setWorkspaceReloadKey] = useState(0);
  const [selectedRev, setSelectedRev] = useState<number | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [pendingFileFocus, setPendingFileFocus] = useState<{
    readonly path: string;
    readonly rev?: number | undefined;
  } | null>(null);
  const [filePreview, setFilePreview] = useState<{
    readonly path: string;
    readonly rev: number;
    readonly state: 'loading' | 'ready' | 'error';
    readonly content?: GoalWorkspaceFileContent | undefined;
  } | null>(null);
  const [savingFilePath, setSavingFilePath] = useState<string | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [conflictDiff, setConflictDiff] = useState<GoalWorkspaceDiff | null>(null);
  const [conflictLoading, setConflictLoading] = useState(false);
  const [conflictError, setConflictError] = useState(false);
  const previewSeqRef = useRef(0);
  const [pendingDelete, setPendingDelete] = useState<{
    readonly goalId: string;
    readonly loading: boolean;
    readonly error: boolean;
    readonly routines: GoalDeleteImpact['routines'];
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const beginDeleteGoal = (goalId: string) => {
    setOpenMenuId(null);
    setPendingDelete({ goalId, loading: true, error: false, routines: [] });
    void ailoraApi
      .getGoalDeleteImpact(goalId)
      .then((impact) => {
        setPendingDelete((current) =>
          current && current.goalId === goalId
            ? { goalId, loading: false, error: false, routines: impact.routines }
            : current,
        );
      })
      .catch(() => {
        setPendingDelete((current) =>
          current && current.goalId === goalId
            ? { goalId, loading: false, error: true, routines: [] }
            : current,
        );
      });
  };
  const resetWorkspaceDetail = () => {
    setDetailTab('overview');
    setPendingFileFocus(null);
    setWorkspaceData(null);
    setWorkspaceLoading(false);
    setWorkspaceError(false);
    setSelectedRev(null);
    setSelectedFilePath(null);
    setFilePreview(null);
    setSavingFilePath(null);
    setRollingBack(false);
    setWorkspaceNotice(null);
    setConflictOpen(false);
    setConflictDiff(null);
    setConflictLoading(false);
    setConflictError(false);
  };
  const closeDetail = () => {
    setDetailGoalId(null);
    setDetailData(null);
    setDetailLoading(false);
    setDetailError(false);
    resetWorkspaceDetail();
  };
  const openDetail = (goalId: string) => {
    setDetailData(null);
    setDetailError(false);
    setDetailGoalId(goalId);
    resetWorkspaceDetail();
  };
  const {
    ref: detailDialogRef,
    onCancel: onDetailCancel,
    onClickBackdrop: onDetailBackdrop,
    dialogProps,
  } = useAiloraDialog(detailGoalId !== null, closeDetail);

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
    setDetailData(null);
    setDetailError(false);
    setDetailGoalId(focusGoal.goalId);
    resetWorkspaceDetail();
    if (focusGoal.filePath) {
      setDetailTab('files');
      setPendingFileFocus(
        focusGoal.rev === undefined
          ? { path: focusGoal.filePath }
          : { path: focusGoal.filePath, rev: focusGoal.rev },
      );
    } else {
      setPendingFileFocus(null);
    }
    onFocusConsumed?.();
  }, [focusGoal?.nonce]);

  useEffect(() => {
    if (!detailGoalId) {
      setDetailData(null);
      setDetailLoading(false);
      setDetailError(false);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(false);
    void ailoraApi
      .getGoalDetail(detailGoalId)
      .then((res) => {
        if (!cancelled) {
          setDetailData(res);
          setDetailError(false);
        }
      })
      .catch(() => {
        if (!cancelled) setDetailError(true);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailGoalId, goals, routines, runs, detailReloadKey]);

  useEffect(() => {
    if (!detailGoalId) {
      setWorkspaceData(null);
      setWorkspaceLoading(false);
      setWorkspaceError(false);
      return;
    }
    let cancelled = false;
    setWorkspaceLoading(true);
    setWorkspaceError(false);
    void ailoraApi
      .getGoalWorkspace(detailGoalId)
      .then((raw) => {
        if (cancelled) return;
        const revisions = Array.isArray(raw.revisions) ? raw.revisions : [];
        const res: GoalWorkspaceSnapshot = {
          ...raw,
          head_rev: typeof raw.head_rev === 'number' ? raw.head_rev : 0,
          workspace_thread_id:
            typeof raw.workspace_thread_id === 'string' ? raw.workspace_thread_id : null,
          updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : null,
          files: Array.isArray(raw.files) ? raw.files : [],
          revisions,
          latest_conflict: raw.latest_conflict ?? null,
        };
        setWorkspaceData(res);
        setSelectedRev((prev) => {
          if (prev === null) return res.head_rev;
          if (prev === 0) return 0;
          if (prev === res.head_rev) return prev;
          return revisions.some((revision) => revision.rev === prev) ? prev : res.head_rev;
        });
      })
      .catch(() => {
        if (!cancelled) setWorkspaceError(true);
      })
      .finally(() => {
        if (!cancelled) setWorkspaceLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailGoalId, workspaceReloadKey, detailReloadKey, goals, routines, runs]);

  useEffect(() => {
    setConflictOpen(false);
    setConflictDiff(null);
    setConflictError(false);
  }, [
    workspaceData?.latest_conflict?.created_at,
    workspaceData?.latest_conflict?.base_rev,
    workspaceData?.latest_conflict?.head_rev,
  ]);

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
    if (!detailData || detailData.goal.status !== 'active' || !detailRoutineTitle.trim()) return;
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
    if (status === 'done') return copy.watch.statusDone;
    if (status === 'archived') return copy.watch.statusArchived;
    return copy.watch.statusTracking;
  };

  const derivedStatusLabel = (status: GoalDerivedStatus): string => {
    if (status === 'running') return copy.watch.statusRunning;
    if (status === 'awaiting_approval') return copy.watch.statusWaitingApproval;
    if (status === 'awaiting_user') return copy.watch.statusWaitingUser;
    if (status === 'scheduled') return copy.watch.statusScheduled;
    if (status === 'paused') return copy.watch.statusPaused;
    if (status === 'done') return copy.watch.statusDone;
    if (status === 'archived') return copy.watch.statusArchived;
    return copy.watch.statusTracking;
  };

  const routineBadgeLabel = (rt: RoutineRecord): string => {
    if (rt.closed_by_goal) return copy.goalRoutineClosedBadge;
    if (rt.enabled === 1) return copy.watch.statusEnabled;
    if (isFinishedOneShot(rt)) return copy.watch.statusCompleted;
    return copy.watch.statusPaused;
  };

  const routineLastStatusLabel = (status: string): string => {
    if (status === 'completed') return copy.watch.routineLastCompleted;
    if (status === 'dispatched' || status === 'running') return copy.watch.routineLastRunning;
    if (status === 'manual') return copy.watch.routineLastManual;
    if (status === 'skipped_misfire') return copy.watch.routineLastSkipped;
    if (status === 'failed') return copy.watch.routineLastInterrupted;
    return status;
  };

  const activityStatusMeta = (status: string): { readonly dot: string; readonly label: string } => {
    if (status === 'completed') {
      return { dot: 'var(--ailora-accent-sage)', label: copy.watch.statusCompleted };
    }
    if (status === 'running' || status === 'queued') {
      return { dot: 'var(--ailora-accent-indigo)', label: copy.watch.statusRunning };
    }
    if (status === 'awaiting_approval') {
      return { dot: 'var(--ailora-accent-amber)', label: copy.watch.statusWaitingApproval };
    }
    if (status === 'awaiting_user') {
      return { dot: 'var(--ailora-accent-amber)', label: copy.watch.statusWaitingUser };
    }
    if (status === 'interrupted') {
      return { dot: 'var(--ailora-accent-amber)', label: copy.watch.statusInterruptedLast };
    }
    if (status === 'cancelled') {
      return { dot: 'var(--ailora-text-muted)', label: copy.watch.statusStopped };
    }
    return { dot: 'var(--ailora-accent-danger)', label: copy.watch.statusIncomplete };
  };

  const detailDerivedStatus: GoalDerivedStatus | null = detailData?.derived_status ?? null;
  const detailNextRunAt: string | null = detailData?.next_run_at ?? null;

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
    if (source === 'run') return copy.watch.stateSourceRun;
    if (source === 'routine') return copy.watch.stateSourceRoutine;
    if (source === 'output') return copy.watch.stateSourceOutput;
    if (source === 'attention') return copy.watch.stateSourceAttention;
    if (source === 'handoff') return copy.watch.stateSourceHandoff;
    return copy.watch.stateSourceGoal;
  };

  const workspaceHeadRev = workspaceData?.head_rev ?? null;
  const workspaceRevisions = workspaceData?.revisions ?? [];
  const selectedRevision =
    workspaceRevisions.find((revision) => revision.rev === selectedRev) ?? null;
  const displayedFiles =
    selectedRev === null || selectedRev === workspaceHeadRev
      ? (workspaceData?.files ?? [])
      : selectedRev === 0
        ? []
        : (selectedRevision?.files ?? []);
  const workspaceConflict = workspaceData?.latest_conflict ?? null;
  const formatBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const handleSelectRevision = (rev: number) => {
    setSelectedRev(rev);
    setSelectedFilePath(null);
    setFilePreview(null);
    setWorkspaceNotice(null);
  };

  const handlePreviewFile = async (filePath: string, rev: number) => {
    if (!detailData) return;
    const seq = ++previewSeqRef.current;
    setSelectedFilePath(filePath);
    setWorkspaceNotice(null);
    setFilePreview({ path: filePath, rev, state: 'loading' });
    try {
      const content = await ailoraApi.getGoalWorkspaceFileContent(
        detailData.goal.id,
        filePath,
        rev,
      );
      if (previewSeqRef.current !== seq) return;
      setFilePreview({ path: filePath, rev, state: 'ready', content });
    } catch {
      if (previewSeqRef.current !== seq) return;
      setFilePreview({ path: filePath, rev, state: 'error' });
    }
  };

  useEffect(() => {
    if (
      !pendingFileFocus ||
      !detailGoalId ||
      !workspaceData ||
      workspaceData.goal_id !== detailGoalId ||
      detailData?.goal.id !== detailGoalId
    ) {
      return;
    }
    // The managed README is a virtual view of the current head only (never committed into
    // historical snapshots), so a stale search hit resolves against the live head revision.
    const targetRev =
      pendingFileFocus.path === MANAGED_README_PATH
        ? workspaceData.head_rev
        : (pendingFileFocus.rev ?? workspaceData.head_rev);
    const revExists =
      targetRev === 0 ||
      targetRev === workspaceData.head_rev ||
      workspaceData.revisions.some((revision) => revision.rev === targetRev);
    const focus = pendingFileFocus;
    setPendingFileFocus(null);
    if (!revExists) return;
    setSelectedRev(targetRev);
    void handlePreviewFile(focus.path, targetRev);
  }, [pendingFileFocus, detailGoalId, workspaceData, detailData]);

  const handleSaveToCollection = async (filePath: string, rev: number) => {
    if (!detailData || savingFilePath) return;
    setActionError(null);
    setWorkspaceNotice(null);
    setSavingFilePath(filePath);
    try {
      await ailoraApi.saveGoalWorkspaceFileToCollection(detailData.goal.id, {
        path: filePath,
        rev,
      });
      setWorkspaceNotice(copy.watch.savedToCollection);
      await onLibraryChanged?.();
    } catch {
      setActionError(copy.collectionActionFailed);
    } finally {
      setSavingFilePath(null);
    }
  };

  const handleRollback = async (rev: number) => {
    if (!detailData || rollingBack) return;
    setActionError(null);
    setWorkspaceNotice(null);
    setRollingBack(true);
    try {
      await ailoraApi.rollbackGoalWorkspace(detailData.goal.id, rev);
      setSelectedRev(rev);
      setSelectedFilePath(null);
      setFilePreview(null);
      setWorkspaceNotice(copy.watch.rollbackDone);
      setWorkspaceReloadKey((value) => value + 1);
      const refreshed = await ailoraApi.getGoalDetail(detailData.goal.id).catch(() => null);
      if (refreshed) setDetailData(refreshed);
    } catch {
      setActionError(copy.collectionActionFailed);
    } finally {
      setRollingBack(false);
    }
  };

  const loadConflictDiff = async () => {
    if (!detailData || !workspaceConflict) return;
    if (conflictOpen) {
      setConflictOpen(false);
      return;
    }
    setConflictOpen(true);
    if (conflictDiff || conflictLoading) return;
    setConflictLoading(true);
    setConflictError(false);
    try {
      const diff = await ailoraApi.getGoalWorkspaceDiff(
        detailData.goal.id,
        workspaceConflict.base_rev,
        workspaceConflict.head_rev,
      );
      setConflictDiff(diff);
    } catch {
      setConflictError(true);
    } finally {
      setConflictLoading(false);
    }
  };

  const visibleList = showCompleted ? historyGoals : activeGoals;
  const goalGroups = showCompleted
    ? [
        { key: 'done', label: copy.watch.statusDone, items: completedGoals },
        { key: 'archived', label: copy.watch.statusArchived, items: archivedGoals },
      ].filter((group) => group.items.length > 0)
    : [{ key: 'active', label: copy.watch.trackingHeading, items: activeGoals }];
  const containerClass = docked ? 'space-y-6' : 'mx-auto max-w-[700px] space-y-6';

  return (
    <div className="workspace-shell" data-docked={docked ? 'true' : 'false'}>
      <div ref={trackRef} className="reading-progress" aria-hidden="true">
        <span ref={barRef} className="reading-progress-bar" />
      </div>
      <section
        ref={surfaceRef}
        aria-label={copy.watchTitle}
        className="workspace-surface ailora-scroll"
        data-docked={docked ? 'true' : 'false'}
      >
        <div className={containerClass}>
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
          {/* Quiet Header */}
          <header className="flex items-center justify-between gap-3 pb-1">
            <h1 className="ailora-serif text-xl font-medium m-0 tracking-[-0.01em]">
              {showCompleted ? copy.watchCompletedTitle : copy.watchTitle}
            </h1>

            <div className="flex items-center gap-1.5">
              {historyGoals.length > 0 || showCompleted ? (
                <button
                  type="button"
                  onClick={() => setShowCompleted((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border cursor-pointer "
                  style={{
                    background: showCompleted
                      ? 'var(--ailora-surface-elevated)'
                      : 'var(--ailora-surface-paper)',
                    borderColor: 'var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <span>
                    {showCompleted
                      ? copy.backLabel
                      : `${copy.watchCompletedTitle} (${historyGoals.length})`}
                  </span>
                </button>
              ) : null}

              {allowDockSplit ? (
                <Tooltip label={docked ? copy.navExpandFull : copy.navDockSplit}>
                  <button
                    type="button"
                    aria-label={docked ? copy.navExpandFull : copy.navDockSplit}

                    onClick={onToggleDock}
                    className="icon-btn"
                    aria-pressed={docked}
                  >
                    {docked ? (
                      <Maximize2 size={16} aria-hidden="true" />
                    ) : (
                      <PanelRight size={16} aria-hidden="true" />
                    )}
                  </button>
                </Tooltip>
              ) : null}
            </div>
          </header>

          {/* Active or Completed/Archived Tracking Rows */}
          <div className="space-y-4">
            {loading && goals.length === 0 ? (
              <DeskSkeleton variant="watch" rows={3} label={copy.surfaceLoadingLabel} />
            ) : visibleList.length === 0 ? (
              <div
                className="py-10 flex flex-col items-center justify-center gap-3 text-center text-sm"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <img
                  src="/assets/editorial/empty-watch.webp"
                  alt=""
                  width={232}
                  height={232}
                  loading="lazy"
                  decoding="async"
                  aria-hidden="true"
                  className="ailora-ink-cutout w-[204px] sm:w-[232px] h-auto"
                />
                <p className="m-0">
                  {showCompleted ? copy.watch.emptyCompleted : copy.watchEmptyHint}
                </p>
              </div>
            ) : (
              goalGroups.map((group) => (
                <section key={group.key} className="space-y-2">
                  <div className="flex items-center gap-2 px-1">
                    <span
                      className="inline-block rounded-full shrink-0"
                      style={{
                        width: 6,
                        height: 6,
                        background:
                          group.key === 'active'
                            ? 'color-mix(in srgb, var(--ailora-text-primary) 55%, transparent)'
                            : 'var(--ailora-text-muted)',
                      }}
                      aria-hidden="true"
                    />
                    <span
                      className="text-xs font-medium tracking-[0.02em]"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {showCompleted ? `${group.label} · ${group.items.length}` : group.label}
                    </span>
                  </div>
                  <ul className="space-y-1 list-none p-0 m-0">
                    {group.items.map((goal) => {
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
                                aria-label={copy.fieldTitleLabel}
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
                                className="icon-btn"
                              >
                                <AnimatedCheck size={16} weight="fill" />
                              </button>
                            </form>
                          ) : (
                            <div
                              className="group relative flex items-start gap-2.5 rounded-2xl px-3 py-2.5 "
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
                                    ? copy.watch.reopenGoalAria(goal.title)
                                    : copy.watch.markGoalDoneAria(goal.title)
                                }
                                onClick={() =>
                                  void onPatchGoal(goal.id, {
                                    status: isClosed ? 'active' : 'done',
                                  })
                                }
                                className="mt-0.5 flex items-center justify-center rounded-md shrink-0 cursor-pointer border "
                                style={{
                                  width: 20,
                                  height: 20,
                                  borderColor: isClosed
                                    ? 'var(--ailora-accent-indigo)'
                                    : 'var(--ailora-border-strong)',
                                  background: isClosed
                                    ? 'var(--ailora-accent-indigo)'
                                    : 'transparent',
                                  color: '#ffffff',
                                }}
                              >
                                {isArchived ? (
                                  <ArchiveIcon size={14} weight="regular" aria-hidden="true" />
                                ) : isClosed ? (
                                  <Check size={16} weight="regular" aria-hidden="true" />
                                ) : null}
                              </button>

                              {/* Clean Borderless Clickable Title + One-Line Summary */}
                              <button
                                type="button"
                                onClick={() => openDetail(goal.id)}
                                className="flex-1 min-w-0 text-left border-0 bg-transparent p-0 cursor-pointer space-y-0.5"
                                style={{ color: 'var(--ailora-text-primary)' }}
                              >
                                <div
                                  className="text-base font-medium leading-snug flex items-center gap-1.5 flex-wrap"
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
                                      className="rounded-full px-1.5 py-0.5 text-xs font-normal"
                                      style={{
                                        background: 'var(--ailora-surface-paper)',
                                        color: 'var(--ailora-text-muted)',
                                      }}
                                    >
                                      {copy.watch.trackerBadge}
                                    </span>
                                  ) : null}
                                  {isArchived ? (
                                    <span
                                      className="rounded-full px-1.5 py-0.5 text-xs font-normal"
                                      style={{
                                        background: 'var(--ailora-surface-subtle)',
                                        color: 'var(--ailora-text-muted)',
                                      }}
                                    >
                                      {copy.watch.statusArchived}
                                    </span>
                                  ) : null}
                                  {goal.current_state &&
                                  goal.current_state.attention !== 'none' &&
                                  !isClosed ? (
                                    <span
                                      className="rounded-full px-1.5 py-0.5 text-xs font-normal"
                                      style={{
                                        background: 'var(--ailora-surface-elevated)',
                                        border: '1px solid var(--ailora-border-subtle)',
                                        color:
                                          goal.current_state.attention === 'needs_action'
                                            ? 'var(--ailora-accent-amber)'
                                            : 'var(--ailora-accent-sage)',
                                      }}
                                    >
                                      {goal.current_state.attention === 'needs_action'
                                        ? copy.watch.attentionNeedsActionShort
                                        : copy.watch.attentionNewInfoShort}
                                    </span>
                                  ) : null}
                                </div>
                                {goal.subtitle || subCount > 0 ? (
                                  <div
                                    className="text-xs leading-relaxed line-clamp-2"
                                    style={{ color: 'var(--ailora-text-secondary)' }}
                                  >
                                    {joinWatchMeta(
                                      goal.subtitle,
                                      subCount > 0 ? copy.watch.subgoalsCount(subCount) : '',
                                    )}
                                  </div>
                                ) : null}
                                {goal.current_state && !isClosed ? (
                                  <div
                                    className="text-xs leading-relaxed line-clamp-2"
                                    style={{ color: 'var(--ailora-text-secondary)' }}
                                  >
                                    <span style={{ color: 'var(--ailora-text-primary)' }}>
                                      {goal.current_state[copy.watch.stateLabelField]}
                                    </span>
                                    {' · '}
                                    {stripTerminalPeriod(
                                      goal.current_state[copy.watch.stateReasonField],
                                    )}
                                    <span style={{ color: 'var(--ailora-text-muted)' }}>
                                      {goal.current_state.provenance?.at
                                        ? ` · ${joinWatchMeta(stateSourceLabel(goal.current_state.provenance.source), formatDeskDate(goal.current_state.provenance.at, locale, timezone))}`
                                        : ''}
                                    </span>
                                  </div>
                                ) : null}
                              </button>

                              {/* Subtle Contextual Overflow Popover (no cramped 5-icon strip) */}
                              <div className="relative shrink-0" data-watch-menu>
                                <button
                                  type="button"
                                  aria-label={copy.watch.moreOptionsAria}
                                  aria-expanded={isMenuOpen}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setOpenMenuId((cur) => (cur === goal.id ? null : goal.id));
                                  }}
                                  className="icon-btn opacity-70 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity"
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
                                      <MessageCircle size={16} aria-hidden="true" />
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
                                      <Pencil size={16} aria-hidden="true" />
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
                                        <ListPlus size={16} aria-hidden="true" />
                                        <span>{copy.watch.addSubgoal}</span>
                                      </button>
                                    ) : null}

                                    {!isClosed ? (
                                      <>
                                        <button
                                          type="button"
                                          role="menuitem"
                                          onClick={() => {
                                            setOpenMenuId(null);
                                            void onPatchGoal(goal.id, { status: 'done' });
                                          }}
                                          className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                          style={{ color: 'var(--ailora-text-primary)' }}
                                        >
                                          <Check size={16} aria-hidden="true" />
                                          <span>{copy.watch.markDone}</span>
                                        </button>
                                        <button
                                          type="button"
                                          role="menuitem"
                                          onClick={() => {
                                            setOpenMenuId(null);
                                            void onPatchGoal(goal.id, { status: 'archived' });
                                          }}
                                          className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                          style={{ color: 'var(--ailora-text-primary)' }}
                                        >
                                          <ArchiveIcon size={16} aria-hidden="true" />
                                          <span>{copy.watch.archiveGoal}</span>
                                        </button>
                                      </>
                                    ) : (
                                      <button
                                        type="button"
                                        role="menuitem"
                                        onClick={() => {
                                          setOpenMenuId(null);
                                          void onPatchGoal(goal.id, { status: 'active' });
                                        }}
                                        className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                        style={{ color: 'var(--ailora-text-primary)' }}
                                      >
                                        <RotateCcw
                                          size={16}
                                          aria-hidden="true"
                                          className="ailora-sig sig-refresh"
                                        />
                                        <span>
                                          {isArchived
                                            ? copy.watch.unarchiveGoal
                                            : copy.watch.resumeWatching}
                                        </span>
                                      </button>
                                    )}

                                    <button
                                      type="button"
                                      role="menuitem"
                                      onClick={() => {
                                        beginDeleteGoal(goal.id);
                                      }}
                                      className="w-full flex items-center gap-2 rounded-xl px-2.5 py-2 text-xs text-left border-0 bg-transparent cursor-pointer hover:bg-black/5"
                                      style={{ color: 'var(--ailora-accent-danger)' }}
                                    >
                                      <AnimatedTrash size={16} weight="regular" />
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
                                aria-label={copy.fieldSubgoalTitleLabel}
                                onChange={(e) => setQuickSubgoalTitle(e.target.value)}
                                placeholder={copy.watch.subgoalPlaceholder}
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
                                className="icon-btn"
                              >
                                <Plus
                                  size={16}
                                  aria-hidden="true"
                                  className="ailora-sig sig-plus"
                                />
                              </button>
                              <button
                                type="button"
                                onClick={() => setQuickSubgoalParentId(null)}
                                aria-label={copy.closeLabel}
                                className="icon-btn"
                              >
                                <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
                              </button>
                            </form>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))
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

              <TextureCardStyled>
                {copy.watchCategories.map((cat, idx) => {
                  const Icon = WATCH_CATEGORY_ICONS[cat.id] ?? Sparkles;
                  const hintText = copy.watch.categoryHints[cat.id] ?? '';
                  return (
                    <div key={cat.id}>
                      {idx > 0 ? <Separator /> : null}
                      <button
                        type="button"
                        aria-label={cat.label}
                        onClick={() => onSelectStarterCategory(cat.id, cat.label)}
                        className="w-full flex items-center gap-3 px-4 py-3 text-left border-0 bg-transparent cursor-pointer transition-colors hover:bg-secondary/60"
                        style={{
                          minHeight: 54,
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <Icon
                          size={18}
                          aria-hidden="true"
                          style={{ color: 'var(--ailora-text-secondary)', flexShrink: 0 }}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium leading-snug">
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
                          size={16}
                          aria-hidden="true"
                          style={{ color: 'var(--ailora-text-muted)', flexShrink: 0 }}
                        />
                      </button>
                    </div>
                  );
                })}
              </TextureCardStyled>
            </div>
          ) : null}
        </div>

        {/* Floating Watch Item Detail Modal */}
        <dialog
          ref={detailDialogRef}
          aria-label={detailData?.goal.title ?? copy.watchTitle}
          className="ailora-dialog ailora-dialog-spring"
          onCancel={onDetailCancel}
          onClick={onDetailBackdrop}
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
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                    <span
                      className="inline-flex items-center rounded-full px-2 py-0.5 font-medium"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {lifecycleLabel(detailData.goal.status)}
                    </span>
                    {workspaceHeadRev !== null && workspaceHeadRev > 0 ? (
                      <span
                        className="inline-flex items-center rounded-full px-2 py-0.5 font-medium tabular-nums"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-secondary)',
                        }}
                      >
                        {copy.watch.currentRevLabel(workspaceHeadRev)}
                      </span>
                    ) : null}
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
                        {copy.watch.nextRunPrefix(
                          formatCommitmentNextRun(detailNextRunAt, true, locale, timezone),
                        )}
                      </span>
                    ) : null}
                    {detailData.goal.kind === 'tracker' ? (
                      <span
                        className="inline-flex items-center rounded-full px-2 py-0.5 font-medium"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-muted)',
                        }}
                      >
                        {copy.watch.trackerBadge}
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <InteractiveHoverButton
                    icon={<MessageCircle size={14} aria-hidden="true" />}
                    onClick={() => {
                      const g = detailData.goal;
                      closeDetail();
                      onDiscussInChat({
                        id: `goal:${g.id}`,
                        kind: 'goal',
                        title: g.title,
                        ...(g.subtitle ? { subtitle: g.subtitle } : {}),
                        ...(g.notes_md ? { content: g.notes_md.slice(0, 4000) } : {}),
                      });
                    }}
                  >
                    {copy.citeToChat}
                  </InteractiveHoverButton>
                  <button
                    type="button"
                    onClick={closeDetail}
                    aria-label={copy.closeLabel}
                    className="icon-btn"
                  >
                    <AnimatedX size={18} weight="regular" />
                  </button>
                </div>
              </header>

              <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 ailora-scroll space-y-5">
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
                {detailError ? (
                  <div
                    role="alert"
                    className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-accent-danger)',
                      color: 'var(--ailora-accent-danger)',
                    }}
                  >
                    <span>{copy.detailLoadError}</span>
                    <button
                      type="button"
                      onClick={() => setDetailReloadKey((v) => v + 1)}
                      className="ailora-btn ailora-btn-paper min-h-[44px] px-3 text-xs shrink-0"
                    >
                      {copy.retryAction}
                    </button>
                  </div>
                ) : null}
                <div
                  role="tablist"
                  aria-label={copy.watch.goalTabsAria}
                  className="settings-segmented inline-flex w-fit -mt-1"
                >
                  <AnimatedBackground
                    value={detailTab}
                    layoutIdPrefix="watch-detail-tabs"
                    className="rounded-xs bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
                  >
                    <button
                      data-id="overview"
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'overview'}
                      onClick={() => setDetailTab('overview')}
                      className="settings-seg min-h-[44px] px-4 whitespace-nowrap"
                      data-active={detailTab === 'overview' ? 'true' : 'false'}
                    >
                      {copy.watch.overviewTab}
                    </button>
                    <button
                      data-id="files"
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'files'}
                      onClick={() => setDetailTab('files')}
                      className="settings-seg min-h-[44px] px-4 whitespace-nowrap"
                      data-active={detailTab === 'files' ? 'true' : 'false'}
                    >
                      {copy.watch.filesTab}
                    </button>
                  </AnimatedBackground>
                </div>
                {detailTab === 'overview' ? (
                  <>
                    {detailData.goal.notes_md && detailData.goal.notes_md.trim() ? (
                      <section
                        className="rounded-2xl p-4 text-sm leading-relaxed"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <div
                          className="text-xs font-medium mb-2"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.watch.ongoingNotes}
                        </div>
                        <div className="ailora-md">
                          {renderLiteraryMarkdown(detailData.goal.notes_md)}
                        </div>
                      </section>
                    ) : null}

                    {detailData.current_state && detailData.current_state.attention !== 'none' ? (
                      <section
                        aria-label={copy.watch.currentStateHeading}
                        className="rounded-2xl p-4 space-y-2"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <div className="flex items-center flex-wrap gap-1.5 text-xs">
                          <span
                            className="font-medium"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            {detailData.current_state[copy.watch.stateLabelField]}
                          </span>
                          <span
                            className="rounded-full px-2 py-0.5 text-xs"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              color:
                                detailData.current_state.attention === 'needs_action'
                                  ? 'var(--ailora-accent-amber)'
                                  : 'var(--ailora-accent-sage)',
                            }}
                          >
                            {detailData.current_state.attention === 'needs_action'
                              ? copy.watch.attentionNeedsAction
                              : copy.watch.attentionNewInfo}
                          </span>
                          {detailData.current_state.provenance ? (
                            <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                              {copy.watch.stateSourcePrefix}
                              {stateSourceLabel(detailData.current_state.provenance.source)}
                              {detailData.current_state.provenance.at
                                ? ` · ${formatDeskDate(detailData.current_state.provenance.at, locale, timezone)}`
                                : ''}
                            </span>
                          ) : null}
                        </div>
                        <p
                          className="text-xs m-0 leading-relaxed"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {detailData.current_state[copy.watch.stateReasonField]}
                        </p>
                      </section>
                    ) : null}

                    {workspaceConflict ? (
                      <section
                        className="rounded-2xl overflow-hidden"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                        }}
                      >
                        <button
                          type="button"
                          aria-expanded={conflictOpen}
                          onClick={() => void loadConflictDiff()}
                          className="w-full min-h-[44px] flex items-center gap-2 px-3.5 py-2.5 text-left border-0 bg-transparent cursor-pointer"
                          style={{ color: 'var(--ailora-text-primary)' }}
                        >
                          <AlertCircle
                            size={16}
                            aria-hidden="true"
                            className="shrink-0"
                            style={{ color: 'var(--ailora-accent-amber)' }}
                          />
                          <span className="flex-1 min-w-0 text-xs font-medium">
                            {copy.watch.conflictHeading(
                              workspaceConflict.base_rev,
                              workspaceConflict.head_rev,
                              workspaceConflict.diff_entries,
                            )}
                          </span>
                          {conflictOpen ? (
                            <ChevronDown
                              size={16}
                              aria-hidden="true"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            />
                          ) : (
                            <ChevronRight
                              size={16}
                              aria-hidden="true"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            />
                          )}
                        </button>
                        {conflictOpen ? (
                          <div
                            className="px-3.5 pb-3 pt-2 space-y-2 text-xs"
                            style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                          >
                            {workspaceConflict.attempted_paths.length > 0 ? (
                              <p
                                className="m-0 text-xs leading-relaxed break-words"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {copy.watch.conflictAttemptedLabel}
                                {workspaceConflict.attempted_paths.join(' · ')}
                              </p>
                            ) : null}
                            {conflictLoading ? (
                              <p className="m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                                {copy.watch.conflictLoading}
                              </p>
                            ) : conflictError ? (
                              <p
                                role="alert"
                                className="m-0"
                                style={{ color: 'var(--ailora-accent-danger)' }}
                              >
                                {copy.watch.conflictLoadFailed}
                              </p>
                            ) : conflictDiff ? (
                              conflictDiff.entries.length === 0 ? (
                                <p className="m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                                  {copy.watch.conflictDiffEmpty}
                                </p>
                              ) : (
                                <ul className="space-y-1 list-none p-0 m-0">
                                  {conflictDiff.entries.map((entry) => (
                                    <li
                                      key={entry.path}
                                      className="rounded-lg px-2.5 py-1.5 flex items-start justify-between gap-2"
                                      style={{ background: 'var(--ailora-surface-paper)' }}
                                    >
                                      <span className="min-w-0 break-all">
                                        <span
                                          className="font-medium mr-1.5"
                                          style={{ color: 'var(--ailora-text-secondary)' }}
                                        >
                                          {entry.change === 'added'
                                            ? copy.watch.diffChangeAdded
                                            : entry.change === 'removed'
                                              ? copy.watch.diffChangeRemoved
                                              : copy.watch.diffChangeModified}
                                        </span>
                                        <span style={{ color: 'var(--ailora-text-primary)' }}>
                                          {entry.path}
                                        </span>
                                      </span>
                                      <span
                                        className="shrink-0 tabular-nums text-xs"
                                        style={{ color: 'var(--ailora-text-muted)' }}
                                      >
                                        {entry.change === 'modified'
                                          ? `${formatBytes(entry.base_bytes ?? 0)} -> ${formatBytes(entry.head_bytes ?? 0)}`
                                          : formatBytes(entry.head_bytes ?? entry.base_bytes ?? 0)}
                                      </span>
                                    </li>
                                  ))}
                                </ul>
                              )
                            ) : null}
                          </div>
                        ) : null}
                      </section>
                    ) : null}

                    {/* Subgoals */}
                    <section className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div
                          className="text-xs font-medium"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.watch.subgoalsHeading}
                        </div>
                        {detailData.goal.parent_id ? null : (
                          <button
                            type="button"
                            onClick={() => {
                              const g = detailData.goal;
                              closeDetail();
                              onDiscussInChat(copy.watch.planSubgoalsSeed(g.title));
                            }}
                            className="text-xs border-0 bg-transparent p-0 cursor-pointer"
                            style={{ color: 'var(--ailora-text-secondary)' }}
                          >
                            {copy.watch.planSubgoalsBtn}
                          </button>
                        )}
                      </div>
                      {detailData.subgoals.length > 0 ? (
                        <ul className="watch-detail-list">
                          {detailData.subgoals.map((sub) => (
                            <li key={sub.id} className="watch-detail-row text-xs">
                              <SpringCheck
                                checked={sub.status === 'done'}
                                label={<span className="text-xs">{sub.title}</span>}
                                ariaLabel={sub.title}
                                boxSize={18}
                                onChange={(checked) =>
                                  void onPatchGoal(sub.id, {
                                    status: checked ? 'done' : 'active',
                                  })
                                }
                              />
                              <button
                                type="button"
                                aria-label={copy.branchDelete}
                                onClick={() => beginDeleteGoal(sub.id)}
                                className="icon-btn"
                              >
                                <AnimatedTrash size={16} weight="regular" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}

                      {detailData.goal.parent_id ? (
                        <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                          {copy.watch.subgoalsOneLevelNote}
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
                            aria-label={copy.fieldSubgoalTitleLabel}
                            onChange={(e) => setDetailSubTitle(e.target.value)}
                            placeholder={copy.watch.addSubgoalPlaceholder}
                            className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs"
                            style={{
                              background: 'var(--ailora-surface-elevated)',
                              border: '1px solid var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          />
                          <button
                            type="submit"
                            aria-label={copy.watch.addSubgoal}
                            className="icon-btn"
                          >
                            <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                          </button>
                        </form>
                      )}
                    </section>

                    {/* Related Commitments / Routines */}
                    <section className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div
                          className="text-xs font-medium"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.companionCommitments}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            const g = detailData.goal;
                            closeDetail();
                            onDiscussInChat(copy.watch.addRoutineSeed(g.title));
                          }}
                          className="text-xs border-0 bg-transparent p-0 cursor-pointer"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {copy.watch.addRoutineBtn}
                        </button>
                      </div>
                      {detailData.routines.length > 0 ? (
                        <ul className="watch-detail-list">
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
                                  aria-label={copy.watch.openRoutineAria(rt.title)}
                                  className="watch-detail-row watch-detail-row-button text-left text-xs"
                                >
                                  <span className="min-w-0 flex-1 space-y-0.5">
                                    <span className="flex items-center gap-1.5 min-w-0">
                                      <Clock
                                        size={16}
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
                                        className="shrink-0 rounded-full px-1.5 py-0.5 text-xs font-medium border"
                                        style={{
                                          background: isEnabled
                                            ? 'var(--ailora-surface-subtle)'
                                            : 'var(--ailora-surface-paper)',
                                          borderColor: 'var(--ailora-border-subtle)',
                                          color: isEnabled
                                            ? 'var(--ailora-text-secondary)'
                                            : 'var(--ailora-text-muted)',
                                        }}
                                      >
                                        {routineBadgeLabel(rt)}
                                      </span>
                                      {rt.worker_adapter === 'acp' || rt.worker_adapter === 'a2a'
                                        ? (() => {
                                            const matchedProfile = externalProfiles.find(
                                              (p) =>
                                                p.runtime_kind === rt.worker_adapter &&
                                                p.id === rt.target_agent &&
                                                (!rt.runner_device_id ||
                                                  p.runner_device_id === rt.runner_device_id),
                                            );
                                            const matchedCli = rt.target_agent
                                              ? KNOWN_EXTERNAL_AGENT_CLIS.find(
                                                  (c) => c.id === rt.target_agent,
                                                )
                                              : undefined;
                                            const agentName =
                                              matchedProfile?.display_name ??
                                              matchedCli?.display_name ??
                                              rt.target_agent ??
                                              rt.worker_adapter.toUpperCase();
                                            const badgeText =
                                              agentName === rt.worker_adapter.toUpperCase()
                                                ? agentName
                                                : `${rt.worker_adapter.toUpperCase()} · ${agentName}`;
                                            return (
                                              <span
                                                className="max-w-[10rem] truncate rounded-full px-1.5 py-0.5 text-xs font-medium border"
                                                title={badgeText}
                                                style={{
                                                  background: 'var(--ailora-surface-subtle)',
                                                  borderColor: 'var(--ailora-border-subtle)',
                                                  color: 'var(--ailora-accent-sage)',
                                                }}
                                              >
                                                {badgeText}
                                              </span>
                                            );
                                          })()
                                        : null}
                                    </span>
                                    <span
                                      className="block pl-[18px] text-xs"
                                      style={{ color: 'var(--ailora-text-muted)' }}
                                    >
                                      {cadenceLabel}
                                      {isEnabled
                                        ? ` · ${copy.watch.nextRunPrefix(nextRunLabel)}`
                                        : ''}
                                      {lastStatusLabel ? ` · ${lastStatusLabel}` : ''}
                                    </span>
                                  </span>
                                  {onInspectRoutine ? (
                                    <ChevronRight
                                      size={16}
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
                        <p
                          className="text-xs px-1 m-0"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.watch.noRoutinesHint}
                        </p>
                      )}

                      {detailData.routines.some((rt) => rt.closed_by_goal === true) ? (
                        <p
                          className="text-xs px-1 m-0"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.goalRoutinesClosedNote}
                        </p>
                      ) : null}

                      {detailData.goal.status === 'active' ? (
                        <form
                          onSubmit={(e) => void handleAddDetailRoutine(e)}
                          className="flex gap-2"
                        >
                          <input
                            type="text"
                            value={detailRoutineTitle}
                            aria-label={copy.fieldRoutineTitleLabel}
                            onChange={(e) => setDetailRoutineTitle(e.target.value)}
                            placeholder={copy.watch.routineTitlePlaceholder}
                            className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs"
                            style={{
                              background: 'var(--ailora-surface-elevated)',
                              border: '1px solid var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          />
                          <TimeField
                            value={detailRoutineTime}
                            onChange={setDetailRoutineTime}
                            ariaLabel={copy.watch.reminderTimeAria}
                            hourLabel={copy.timeHour}
                            minuteLabel={copy.timeMinute}
                            nowLabel={copy.timeNow}
                          />
                          <button
                            type="submit"
                            aria-label={copy.watch.addDailyRoutineAria}
                            className="icon-btn"
                          >
                            <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                          </button>
                        </form>
                      ) : null}
                    </section>

                    {/* Activity timeline: runs + deliverables + apps */}
                    <section className="space-y-2">
                      <div
                        className="text-xs font-medium"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {copy.watch.recentActivityHeading}
                      </div>
                      {timelineItems.length === 0 ? (
                        <p
                          className="text-xs px-1 m-0"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.watch.recentActivityEmpty}
                        </p>
                      ) : (
                        <ul className="watch-detail-list">
                          {timelineItems.map((item) => {
                            const isOutput = item.kind === 'deliverable' || item.kind === 'board';
                            const isEvent = item.kind === 'event';
                            const meta = isEvent
                              ? {
                                  dot: 'var(--ailora-text-muted)',
                                  label: copy.watch.timelineEventLabel,
                                }
                              : isOutput
                                ? {
                                    dot: 'var(--ailora-accent-sage)',
                                    label:
                                      item.kind === 'board'
                                        ? copy.watch.timelineBoardLabel
                                        : copy.watch.timelineDeliverableLabel,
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
                                  ? copy.watch.triggerManual
                                  : copy.watch.triggerScheduled;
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
                                      className="block text-xs"
                                      style={{ color: 'var(--ailora-text-muted)' }}
                                    >
                                      {joinWatchMeta(
                                        meta.label,
                                        sourceLabel,
                                        formatDeskDate(item.created_at, locale, timezone),
                                      )}
                                    </span>
                                  </span>
                                </span>
                                {interactive ? (
                                  <ChevronRight
                                    size={16}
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
                                    aria-label={copy.watch.openRunAria(heading)}
                                    className="watch-detail-row watch-detail-row-button text-left text-xs"
                                  >
                                    {rowInner}
                                  </button>
                                ) : (
                                  <div className="watch-detail-row text-xs">{rowInner}</div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </section>
                    {detailData.goal.status === 'active' &&
                    detailData.routines.some((rt) => rt.cron_expr.trim() !== '@once') ? (
                      <p
                        className="text-xs leading-relaxed m-0 px-1"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {copy.watch.stateRefreshNote}
                      </p>
                    ) : null}
                  </>
                ) : (
                  <div role="tabpanel" aria-label={copy.watch.filesTab} className="space-y-4">
                    {workspaceNotice ? (
                      <p
                        role="status"
                        className="rounded-xl px-3 py-2 text-xs m-0"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border: '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-secondary)',
                        }}
                      >
                        {workspaceNotice}
                      </p>
                    ) : null}
                    {workspaceLoading && !workspaceData ? (
                      <div
                        role="status"
                        aria-busy="true"
                        className="py-6 flex items-center justify-center"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        <Spinner size={16} />
                      </div>
                    ) : workspaceError && !workspaceData ? (
                      <div
                        role="alert"
                        className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-accent-danger)',
                          color: 'var(--ailora-accent-danger)',
                        }}
                      >
                        <span>{copy.detailLoadError}</span>
                        <button
                          type="button"
                          onClick={() => setWorkspaceReloadKey((value) => value + 1)}
                          className="ailora-btn ailora-btn-paper min-h-[44px] px-3 text-xs shrink-0"
                        >
                          {copy.retryAction}
                        </button>
                      </div>
                    ) : workspaceData ? (
                      <>
                        <section className="space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <div
                              className="text-xs font-medium"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {copy.watch.revisionsHeading}
                            </div>
                            <div
                              className="text-xs tabular-nums"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {copy.watch.currentRevLabel(workspaceData.head_rev)}
                              {workspaceData.updated_at
                                ? ` · ${formatDeskDate(workspaceData.updated_at, locale, timezone)}`
                                : ''}
                            </div>
                          </div>
                          {workspaceRevisions.length === 0 ? (
                            <p
                              className="text-xs px-1 m-0"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {copy.watch.emptyRevisions}
                            </p>
                          ) : (
                            <ul className="space-y-1.5 list-none p-0 m-0">
                              {workspaceRevisions.map((revision) => {
                                const isHead = revision.rev === workspaceData.head_rev;
                                const isSelected = revision.rev === selectedRev;
                                return (
                                  <li
                                    key={revision.rev}
                                    className="rounded-xl px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                                    style={{
                                      background: isSelected
                                        ? 'var(--ailora-surface-paper)'
                                        : 'var(--ailora-surface-elevated)',
                                      border: isSelected
                                        ? '1px solid var(--ailora-accent-seal)'
                                        : '1px solid var(--ailora-border-subtle)',
                                    }}
                                  >
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1.5 flex-wrap">
                                        <span
                                          className="text-xs font-medium tabular-nums"
                                          style={{ color: 'var(--ailora-text-primary)' }}
                                        >
                                          {copy.watch.revLabel(revision.rev)}
                                        </span>
                                        {isHead ? (
                                          <span
                                            className="rounded-full px-1.5 py-0.5 text-xs font-medium"
                                            style={{
                                              background: 'var(--ailora-surface-subtle)',
                                              color: 'var(--ailora-text-secondary)',
                                            }}
                                          >
                                            {copy.watch.currentBadge}
                                          </span>
                                        ) : null}
                                      </div>
                                      <div
                                        className="text-xs mt-0.5 break-words"
                                        style={{ color: 'var(--ailora-text-muted)' }}
                                      >
                                        {revision.message_md
                                          ? `${revision.message_md.slice(0, 140)} · `
                                          : ''}
                                        {formatDeskDate(revision.created_at, locale, timezone)}
                                      </div>
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      <button
                                        type="button"
                                        aria-pressed={isSelected}
                                        onClick={() => handleSelectRevision(revision.rev)}
                                        className="rounded-full px-2.5 min-h-[44px] text-xs border cursor-pointer"
                                        style={{
                                          background: 'transparent',
                                          borderColor: 'var(--ailora-border-subtle)',
                                          color: 'var(--ailora-text-secondary)',
                                        }}
                                      >
                                        {copy.watch.viewRevBtn}
                                      </button>
                                      {detailData.goal.status === 'active' && !isHead ? (
                                        <button
                                          type="button"
                                          disabled={rollingBack}
                                          onClick={() => void handleRollback(revision.rev)}
                                          className="inline-flex items-center gap-1 rounded-full px-2.5 min-h-[44px] text-xs border cursor-pointer disabled:opacity-50"
                                          style={{
                                            background: 'var(--ailora-surface-paper)',
                                            borderColor: 'var(--ailora-border-subtle)',
                                            color: 'var(--ailora-text-primary)',
                                          }}
                                        >
                                          <RotateCcw size={14} aria-hidden="true" />
                                          <span>{copy.watch.rollbackToRevBtn}</span>
                                        </button>
                                      ) : null}
                                    </div>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </section>

                        <section className="space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <div
                              className="text-xs font-medium"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {copy.watch.filesHeading}
                            </div>
                            <span
                              className="text-xs tabular-nums"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {displayedFiles.length}
                            </span>
                          </div>
                          {displayedFiles.length === 0 ? (
                            <p
                              className="text-xs px-1 m-0"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {copy.watch.emptyFiles}
                            </p>
                          ) : (
                            <ul className="space-y-1.5 list-none p-0 m-0">
                              {displayedFiles.map((file) => {
                                const revForFile = selectedRev ?? workspaceData.head_rev;
                                const isSelected = selectedFilePath === file.path;
                                return (
                                  <li
                                    key={file.path}
                                    className="rounded-xl px-3 py-2 space-y-2"
                                    style={{
                                      background: isSelected
                                        ? 'var(--ailora-surface-paper)'
                                        : 'var(--ailora-surface-elevated)',
                                      border: isSelected
                                        ? '1px solid var(--ailora-accent-seal)'
                                        : '1px solid var(--ailora-border-subtle)',
                                    }}
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <button
                                        type="button"
                                        aria-pressed={isSelected}
                                        onClick={() =>
                                          void handlePreviewFile(file.path, revForFile)
                                        }
                                        className="inline-flex items-center gap-1.5 min-w-0 border-0 bg-transparent p-0 cursor-pointer text-left"
                                        style={{ color: 'var(--ailora-text-primary)' }}
                                      >
                                        <FileText
                                          size={15}
                                          aria-hidden="true"
                                          className="shrink-0"
                                          style={{ color: 'var(--ailora-text-muted)' }}
                                        />
                                        <span className="text-xs break-all">{file.path}</span>
                                        {file.managed ? (
                                          <span
                                            className="rounded-full px-2 py-0.5 text-xs shrink-0"
                                            style={{
                                              background: 'var(--ailora-surface-paper)',
                                              color: 'var(--ailora-text-muted)',
                                              border: '1px solid var(--ailora-border-subtle)',
                                            }}
                                          >
                                            {copy.watch.managedReadmeBadge}
                                          </span>
                                        ) : null}
                                        <span
                                          className="text-xs shrink-0 tabular-nums"
                                          style={{ color: 'var(--ailora-text-muted)' }}
                                        >
                                          {formatBytes(file.bytes)}
                                        </span>
                                      </button>
                                      <div className="flex items-center gap-1.5 shrink-0">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void handlePreviewFile(file.path, revForFile)
                                          }
                                          className="rounded-full px-2.5 min-h-[44px] text-xs border cursor-pointer"
                                          style={{
                                            background: 'transparent',
                                            borderColor: 'var(--ailora-border-subtle)',
                                            color: 'var(--ailora-text-secondary)',
                                          }}
                                        >
                                          {copy.watch.viewFileBtn}
                                        </button>
                                        <a
                                          href={ailoraApi.goalWorkspaceFileUrl(
                                            detailData.goal.id,
                                            file.path,
                                            revForFile,
                                            true,
                                          )}
                                          download
                                          aria-label={copy.watch.downloadFileAria(file.path)}
                                          className="icon-btn"
                                          style={{ textDecoration: 'none' }}
                                        >
                                          <Download size={16} aria-hidden="true" />
                                        </a>
                                        <button
                                          type="button"
                                          disabled={savingFilePath === file.path}
                                          onClick={() =>
                                            void handleSaveToCollection(file.path, revForFile)
                                          }
                                          className="rounded-full px-2.5 min-h-[44px] text-xs border cursor-pointer disabled:opacity-50"
                                          style={{
                                            background: 'var(--ailora-surface-paper)',
                                            borderColor: 'var(--ailora-border-subtle)',
                                            color: 'var(--ailora-text-primary)',
                                          }}
                                        >
                                          {savingFilePath === file.path
                                            ? copy.watch.savingToCollection
                                            : copy.watch.saveToCollectionBtn}
                                        </button>
                                      </div>
                                    </div>
                                    {isSelected && filePreview ? (
                                      <div
                                        className="rounded-lg p-3"
                                        style={{
                                          background: 'var(--ailora-surface-paper)',
                                          border: '1px solid var(--ailora-border-subtle)',
                                        }}
                                      >
                                        {filePreview.state === 'loading' ? (
                                          <p
                                            className="text-xs m-0"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {copy.watch.previewLoading}
                                          </p>
                                        ) : filePreview.state === 'error' ? (
                                          <p
                                            role="alert"
                                            className="text-xs m-0"
                                            style={{ color: 'var(--ailora-accent-danger)' }}
                                          >
                                            {copy.collectionActionFailed}
                                          </p>
                                        ) : filePreview.content?.kind === 'binary' ? (
                                          <p
                                            className="text-xs m-0"
                                            style={{ color: 'var(--ailora-text-muted)' }}
                                          >
                                            {copy.watch.previewBinary}
                                          </p>
                                        ) : filePreview.content?.kind === 'text' ? (
                                          <>
                                            {filePreview.content.truncated ? (
                                              <p
                                                className="text-xs m-0 mb-1.5"
                                                style={{ color: 'var(--ailora-text-muted)' }}
                                              >
                                                {copy.watch.previewTruncated}
                                              </p>
                                            ) : null}
                                            <pre className="ailora-mono text-xs leading-relaxed m-0 whitespace-pre-wrap break-words max-h-64 overflow-auto ailora-scroll">
                                              {filePreview.content.text}
                                            </pre>
                                          </>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                          {!selectedFilePath && displayedFiles.length > 0 ? (
                            <p
                              className="text-xs m-0 px-1"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {copy.watch.previewChooseHint}
                            </p>
                          ) : null}
                        </section>
                      </>
                    ) : null}
                  </div>
                )}
              </div>
              <footer
                className="flex items-center justify-end gap-2 px-5 py-3 shrink-0"
                style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
              >
                {detailData.goal.status === 'active' ? (
                  <>
                    <FuseButton
                      label={copy.watch.archiveGoal}
                      doneLabel={copy.watch.statusArchived}
                      icon={<ArchiveIcon size={14} aria-hidden="true" />}
                      undoWindow={3500}
                      commitOn="fuseEnd"
                      onCommit={() => void onPatchGoal(detailData.goal.id, { status: 'archived' })}
                    />
                    <Button
                      type="button"
                      variant="default"
                      onClick={() => void onPatchGoal(detailData.goal.id, { status: 'done' })}
                    >
                      <Check size={16} aria-hidden="true" />
                      <span>{copy.watch.markDone}</span>
                    </Button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => void onPatchGoal(detailData.goal.id, { status: 'active' })}
                    className="inline-flex items-center gap-1.5 rounded-full px-4 min-h-[44px] text-xs font-medium border cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      borderColor: 'var(--ailora-border-subtle)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <RotateCcw size={16} aria-hidden="true" className="ailora-sig sig-refresh" />
                    <span>
                      {detailData.goal.status === 'archived'
                        ? copy.watch.unarchiveGoal
                        : copy.watch.reopenTracking}
                    </span>
                  </button>
                )}
              </footer>
            </div>
          ) : (
            <div className="flex flex-col max-h-[84dvh]">
              <header
                className="flex items-center justify-between gap-2 px-5 py-4"
                style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
              >
                <h2 className="ailora-serif text-lg font-medium m-0 truncate">
                  {detailLoading ? copy.detailLoadingLabel : copy.watchTitle}
                </h2>
                <button
                  type="button"
                  onClick={closeDetail}
                  aria-label={copy.closeLabel}
                  className="icon-btn shrink-0"
                >
                  <AnimatedX size={18} weight="regular" />
                </button>
              </header>
              <div className="px-5 py-8">
                {detailLoading ? (
                  <div
                    role="status"
                    aria-busy="true"
                    className="py-6 flex flex-col items-center gap-2 text-xs"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    <Spinner size={16} />
                    <span>{copy.detailLoadingLabel}</span>
                  </div>
                ) : detailError ? (
                  <div
                    role="alert"
                    className="py-6 flex flex-col items-center gap-3 text-xs text-center"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    <AlertCircle
                      size={20}
                      style={{ color: 'var(--ailora-accent-danger)' }}
                      aria-hidden="true"
                    />
                    <span>{copy.detailLoadError}</span>
                    <button
                      type="button"
                      onClick={() => setDetailReloadKey((v) => v + 1)}
                      className="ailora-btn ailora-btn-paper min-h-[44px] px-4 text-xs"
                    >
                      {copy.retryAction}
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </dialog>
        <ConfirmDialog
          open={pendingDelete !== null}
          title={copy.confirmDeleteGoalTitle}
          body={
            pendingDelete === null
              ? ''
              : pendingDelete.loading
                ? copy.confirmDeleteGoalLoading
                : pendingDelete.error
                  ? copy.confirmDeleteGoalLoadError
                  : pendingDelete.routines.length === 0
                    ? copy.confirmDeleteGoalNoRoutines
                    : `${copy.confirmDeleteGoalWithRoutines}${pendingDelete.routines
                        .map((rt) => copy.watch.routineNameQuoted(rt.title))
                        .join(copy.watch.routineListSeparator)}`
          }
          confirmLabel={copy.confirmDeleteConfirm}
          cancelLabel={copy.cancelAction}
          confirmDisabled={pendingDelete === null || pendingDelete.loading || pendingDelete.error}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            if (!pendingDelete || pendingDelete.loading || pendingDelete.error) return;
            const id = pendingDelete.goalId;
            setPendingDelete(null);
            setActionError(null);
            void onDeleteGoal(id).catch(() => setActionError(copy.collectionActionFailed));
          }}
        />
      </section>
      <div className="workspace-top-scrim" aria-hidden="true" />
    </div>
  );
}

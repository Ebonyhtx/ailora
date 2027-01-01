import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { stripInlineMarkdownForPlainTitle } from '@ailora/protocol';
import { LoaderCircle as Loader2, Minus, Square } from 'lucide-react';
import {
  AnimatedBadgeAlert as AlertCircle,
  AnimatedCheck as Check,
  AnimatedChevronDown as ChevronDown,
  AnimatedChevronRight as ChevronRight,
  AnimatedFileText as FileText,
  AnimatedLayoutGrid as LayoutGrid,
  AnimatedMessageSquare as MessageSquare,
  AnimatedPause as Pause,
  AnimatedPlay as Play,
  AnimatedRedo as Redo,
  AnimatedX as X,
} from './motion/icons/index.js';
import { formatDeskDate, pickLocaleText, type CopyBundle } from '../lib/i18n.js';
import { formatRunLiveActivity } from '../lib/copy/footprint.js';
import { formatLocalizedError } from '../lib/errors.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { ailoraApi } from '../lib/api.js';
import { Badge } from './ui/badge.js';
import { StatusMark } from './reactbits/StatusMark.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import { CheckpointDetailSection, type CheckpointDecision } from './CheckpointCard.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from './motion-primitives/disclosure.js';
import { formatLongPendingHint } from '../lib/request-queue.js';
import type {
  LocaleCode,
  ProjectedEvidence,
  ProjectedPlanStep,
  RunDeliverableLink,
  RunDetailPayload,
  RunFootprintProjection,
  RunLiveActivity,
  RunStepRecord,
  ThreadContextStatus,
} from '../lib/types.js';

export interface FootprintDetailDialogProps {
  readonly open: boolean;
  readonly detail: RunDetailPayload | null;
  readonly liveActivity?: RunLiveActivity | null | undefined;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onRetry?: (() => void) | undefined;
  readonly displayName: string;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly onClose: () => void;
  readonly onStopRun: (runId: string) => void;
  readonly onPauseRun?: ((runId: string) => Promise<void>) | undefined;
  readonly onResumeRun?:
    | ((
        runId: string,
        input?: {
          readonly mode?: 'resume' | 'redo' | undefined;
          readonly instruction?: string | undefined;
        },
      ) => Promise<void>)
    | undefined;
  readonly onSteerRun?: ((runId: string, instruction: string) => Promise<void>) | undefined;
  readonly onOpenLibraryItem?: ((libraryItemId: string) => void) | undefined;
  readonly onOpenBoard?: ((boardId: string) => void) | undefined;
  readonly onDecideCheckpoint?:
    | ((checkpointId: string, decision: CheckpointDecision, comment?: string) => Promise<void>)
    | undefined;
  readonly onReissueApproval?: ((approvalId: string) => Promise<void>) | undefined;
  readonly onDismissApproval?: ((approvalId: string) => Promise<void>) | undefined;
  readonly nowMs?: number | undefined;
}

type PlanStepVisualStatus = ProjectedPlanStep['status'];

function formatTemplateLabel(template: string, copy: CopyBundle): string {
  switch (template) {
    case 'research':
      return copy.footprint.templateLabels.research;
    case 'worker':
      return copy.footprint.templateLabels.worker;
    case 'browser':
      return copy.footprint.templateLabels.browser;
    case 'email':
      return copy.footprint.templateLabels.email;
    default:
      return copy.footprint.templateCustomLabel(template);
  }
}

function cleanEvidenceDetail(detail: string): string {
  return detail.replace(/\/tasks\/run_[^/\s`)]+\//g, '');
}

function cleanEvidenceName(name: string): string {
  return name.replace(/[（(]需请示[）)]/g, '').trim();
}

function PlanStepIcon({
  status,
  staticRunning = false,
}: {
  readonly status: PlanStepVisualStatus;
  readonly staticRunning?: boolean;
}) {
  if (status === 'running') {
    if (staticRunning) {
      return (
        <span
          className="inline-block size-2 rounded-full shrink-0"
          style={{ background: 'var(--ailora-text-primary)', opacity: 0.68 }}
          aria-hidden="true"
        />
      );
    }
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{
          background: 'var(--ailora-surface-paper)',
          border: '1px solid var(--ailora-border-strong)',
          color: 'var(--ailora-text-primary)',
        }}
      >
        <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{ background: 'rgba(179, 69, 59, 0.14)', color: 'var(--ailora-accent-danger)' }}
      >
        <AlertCircle size={16} aria-hidden="true" />
      </span>
    );
  }
  if (status === 'blocked') {
    return <StatusMark status="failed" size={20} />;
  }
  if (status === 'skipped') {
    return <StatusMark status="cancelled" size={20} />;
  }
  if (status === 'pending') {
    return <StatusMark status="pending" size={20} />;
  }
  return <StatusMark status="done" size={20} />;
}

function StepTimelineIcon({
  status,
  capability,
}: {
  readonly status: RunStepRecord['status'];
  readonly capability: string;
}) {
  if (status === 'running') {
    return <StatusMark status="running" size={20} />;
  }
  if (status === 'failed' || status === 'interrupted') {
    return <StatusMark status="failed" size={20} />;
  }
  if (status === 'pending') {
    return <StatusMark status="pending" size={20} />;
  }
  void capability;
  return <StatusMark status="done" size={20} />;
}

function EvidenceRow({
  evidence,
  copy,
  displayName,
}: {
  readonly evidence: ProjectedEvidence;
  readonly copy: CopyBundle;
  readonly displayName: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const owner = evidence.worker_label || displayName;
  const detail = cleanEvidenceDetail((evidence.detail_md ?? '').trim());
  const displayNameText = cleanEvidenceName(evidence.name);
  const needsApproval =
    evidence.approval_state === 'pending' || /需要确认授权后才可运行/.test(detail);
  const ok = evidence.status === 'succeeded';
  const running = evidence.status === 'running';
  const statusLabel = needsApproval
    ? copy.footprint.evidenceStatusWaiting
    : running
      ? copy.footprint.evidenceStatusWorking
      : evidence.status === 'failed' || evidence.status === 'interrupted'
        ? copy.footprint.evidenceStatusNotDone
        : copy.footprint.evidenceStatusDone;

  return (
    <div
      className="rounded-xl overflow-hidden"
      style={{
        background: 'var(--ailora-surface-elevated)',
        border: '1px solid var(--ailora-border-subtle)',
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="w-full flex items-start gap-2.5 px-3 py-2.5 text-left text-xs border-0 bg-transparent cursor-pointer"
        style={{ color: 'var(--ailora-text-primary)' }}
      >
        <span className="mt-0.5 shrink-0">
          {running ? (
            <Loader2
              size={16}
              className="animate-spin motion-reduce:animate-none"
              style={{ color: 'var(--ailora-accent-indigo)' }}
              aria-hidden="true"
            />
          ) : ok ? (
            <Check
              size={16}
              weight="regular"
              style={{ color: 'var(--ailora-accent-sage)' }}
              aria-hidden="true"
            />
          ) : (
            <AlertCircle
              size={16}
              style={{
                color: needsApproval ? 'var(--ailora-accent-amber)' : 'var(--ailora-accent-danger)',
              }}
              aria-hidden="true"
            />
          )}
        </span>
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="block leading-snug font-medium break-words">{displayNameText}</span>
          <span
            className="block text-xs leading-snug"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {owner} · {statusLabel}
            {evidence.approval_state === 'approved' ? copy.footprint.evidenceApprovedInline : ''}
            {evidence.output_ref ? ` · ${evidence.output_ref}` : ''}
          </span>
        </span>
        <span
          className="shrink-0 mt-0.5"
          style={{ color: 'var(--ailora-text-muted)' }}
          aria-hidden="true"
        >
          {expanded ? (
            <ChevronDown size={16} aria-hidden="true" />
          ) : (
            <ChevronRight size={16} aria-hidden="true" />
          )}
        </span>
      </button>
      {expanded ? (
        <div
          className="px-3 pb-3 pt-0.5 text-xs leading-relaxed ailora-serif"
          style={{ color: 'var(--ailora-text-primary)' }}
        >
          {detail ? (
            renderLiteraryMarkdown(detail)
          ) : (
            <span style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.footprint.evidenceEmptyDetail}
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}

type SelectedEntry =
  | {
      readonly kind: 'plan';
      readonly key: string;
      readonly step: ProjectedPlanStep;
      readonly workerLabel: string;
    }
  | {
      readonly kind: 'raw';
      readonly key: string;
      readonly step: RunStepRecord;
      readonly workerLabel: string;
    }
  | {
      readonly kind: 'evidence';
      readonly key: string;
      readonly evidence: ProjectedEvidence;
      readonly workerLabel: string;
    };

export function FootprintDetailDialog({
  open,
  detail,
  liveActivity,
  loading = false,
  error = null,
  onRetry,
  displayName,
  copy,
  locale,
  timezone,
  onClose,
  onStopRun,
  onPauseRun,
  onResumeRun,
  onSteerRun,
  onOpenLibraryItem,
  onOpenBoard,
  onDecideCheckpoint,
  onReissueApproval,
  onDismissApproval,
  nowMs,
}: FootprintDetailDialogProps) {
  const {
    ref,
    onCancel: onDialogCancel,
    onClickBackdrop,
    dialogProps,
  } = useAiloraDialog(open, onClose);
  const [selectedKey, setSelectedKey] = useState<string>('summary');
  const [checkpointBusy, setCheckpointBusy] = useState(false);
  const [checkpointError, setCheckpointError] = useState<string | null>(null);
  const [episodesOpen, setEpisodesOpen] = useState(false);
  const [contextStatus, setContextStatus] = useState<ThreadContextStatus | null>(null);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextError, setContextError] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerDraft, setSteerDraft] = useState('');
  const [resumeInstruction, setResumeInstruction] = useState('');
  const steerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const steerInputId = useId();
  const resumeInstructionId = useId();
  const effectiveNowMs = nowMs ?? Date.now();
  const runCheckpointDecision = async (
    checkpointId: string,
    decision: CheckpointDecision,
    comment?: string,
  ) => {
    if (!onDecideCheckpoint || checkpointBusy) return;
    setCheckpointBusy(true);
    setCheckpointError(null);
    try {
      await onDecideCheckpoint(checkpointId, decision, comment);
    } catch (err) {
      setCheckpointError(formatLocalizedError(err, locale));
    } finally {
      setCheckpointBusy(false);
    }
  };
  const runApprovalAction = async (action: (() => Promise<void>) | undefined) => {
    if (!action || checkpointBusy) return;
    setCheckpointBusy(true);
    setCheckpointError(null);
    try {
      await action();
    } catch (err) {
      setCheckpointError(formatLocalizedError(err, locale));
    } finally {
      setCheckpointBusy(false);
    }
  };
  const checkpointsForRun = detail?.checkpoints ?? [];
  const pendingCheckpointForRun =
    detail?.pending_checkpoint ?? checkpointsForRun.find((cp) => cp.status === 'pending') ?? null;
  const expiredApprovalsForRun = (detail?.approvals ?? []).filter(
    (approval) => approval.status === 'expired' || Boolean(approval.dismissed_at),
  );

  const run = detail?.run ?? null;
  const steps = detail?.steps ?? [];
  const threadIdForContext = run?.thread_id ?? null;
  const contextRequestSeqRef = useRef(0);
  useEffect(() => {
    contextRequestSeqRef.current += 1;
    setEpisodesOpen(false);
    setContextStatus(null);
    setContextLoading(false);
    setContextError(false);
    setControlBusy(false);
    setControlError(null);
    setSteerOpen(false);
    setSteerDraft('');
    setResumeInstruction('');
  }, [run?.id]);
  const toggleContextEpisodes = () => {
    if (episodesOpen) {
      setEpisodesOpen(false);
      return;
    }
    setEpisodesOpen(true);
    if (!threadIdForContext || contextStatus || contextLoading) return;
    const requestSeq = ++contextRequestSeqRef.current;
    setContextLoading(true);
    setContextError(false);
    void ailoraApi
      .getThreadContextStatus(threadIdForContext)
      .then((res) => {
        if (contextRequestSeqRef.current !== requestSeq) return;
        setContextStatus(res);
      })
      .catch(() => {
        if (contextRequestSeqRef.current !== requestSeq) return;
        setContextError(true);
      })
      .finally(() => {
        if (contextRequestSeqRef.current !== requestSeq) return;
        setContextLoading(false);
      });
  };
  const childRuns = detail?.child_runs ?? [];
  const deliverables = detail?.deliverables ?? [];
  const footprint: RunFootprintProjection | null =
    detail?.footprint ?? detail?.plan_projection ?? null;
  const hasPlan = Boolean(footprint?.has_plan && footprint.steps.length > 0);
  const briefVersion = detail?.brief?.version ?? run?.brief_version ?? 1;
  const briefPending = Boolean(detail?.brief?.pending_ack ?? run?.brief_pending_ack);
  const hideBriefPending = run?.status === 'interrupted';
  const permissionSummary = detail?.permission_summary ?? null;
  const permissionSummaryParts = permissionSummary
    ? [
        permissionSummary.auto > 0
          ? copy.footprint.permissionSummaryAuto(permissionSummary.auto)
          : null,
        permissionSummary.asked > 0
          ? copy.footprint.permissionSummaryAsked(permissionSummary.asked)
          : null,
        permissionSummary.granted > 0
          ? copy.footprint.permissionSummaryGranted(permissionSummary.granted)
          : null,
      ].filter((part): part is string => Boolean(part))
    : [];

  const entries = useMemo(() => {
    const list: SelectedEntry[] = [];
    const rootLabel = footprint?.worker.label || run?.worker?.label || displayName;
    if (hasPlan && footprint) {
      for (const step of footprint.steps) {
        list.push({
          kind: 'plan',
          key: `plan:${step.id}`,
          step,
          workerLabel: rootLabel,
        });
      }
      for (const child of footprint.child_runs) {
        const childLabel = child.worker.label || child.title || displayName;
        if (child.has_plan) {
          for (const step of child.steps) {
            list.push({
              kind: 'plan',
              key: `cplan:${child.run_id}:${step.id}`,
              step,
              workerLabel: childLabel,
            });
          }
        } else {
          for (const ev of child.evidence) {
            list.push({
              kind: 'evidence',
              key: `cev:${child.run_id}:${ev.id}`,
              evidence: ev,
              workerLabel: childLabel,
            });
          }
        }
      }
    } else {
      for (const st of steps) {
        list.push({
          kind: 'raw',
          key: `raw:${st.id}`,
          step: st,
          workerLabel: rootLabel,
        });
      }
      for (const child of childRuns) {
        for (const cs of child.steps) {
          list.push({
            kind: 'raw',
            key: `craw:${child.run.id}:${cs.id}`,
            step: cs,
            workerLabel: child.label,
          });
        }
      }
    }
    return list;
  }, [childRuns, displayName, footprint, hasPlan, run?.worker?.label, steps]);

  const entryByKey = useMemo(() => {
    const map = new Map<string, SelectedEntry>();
    for (const entry of entries) map.set(entry.key, entry);
    return map;
  }, [entries]);

  useEffect(() => {
    if (!run) {
      setSelectedKey('summary');
      return;
    }
    if (hasPlan) {
      const current =
        entries.find((e) => e.kind === 'plan' && e.step.status === 'running') ??
        entries.find((e) => e.kind === 'plan' && e.step.status === 'blocked') ??
        entries.find((e) => e.kind === 'plan');
      if (current) {
        setSelectedKey(current.key);
        return;
      }
      setSelectedKey('summary');
      return;
    }
    const runningEntry = entries.find((e) => e.kind === 'raw' && e.step.status === 'running');
    if (runningEntry) {
      setSelectedKey(runningEntry.key);
      return;
    }
    setSelectedKey('summary');
  }, [run?.id]);

  const isActive = run
    ? run.status === 'running' ||
      run.status === 'queued' ||
      run.status === 'awaiting_approval' ||
      run.status === 'awaiting_user'
    : false;
  const canPauseRun = Boolean(
    run && (run.status === 'running' || run.status === 'queued') && onPauseRun,
  );
  const canSteerRun = Boolean(
    run && (run.status === 'running' || run.status === 'queued') && onSteerRun,
  );
  const canResumeRun = Boolean(
    run &&
    onResumeRun &&
    (run.status === 'paused' || (run.status === 'interrupted' && !pendingCheckpointForRun)),
  );
  const canRedoRun = Boolean(
    run &&
    onResumeRun &&
    !pendingCheckpointForRun &&
    (run.status === 'interrupted' || run.status === 'failed'),
  );
  const canStopRun = Boolean(isActive || run?.status === 'paused');
  const templateLabel = run?.template ? formatTemplateLabel(run.template, copy) : null;
  const laneLabel = run?.lane ? copy.footprint.laneLabels[run.lane] : null;
  const errorSummary = (run?.error_summary ?? '').trim();
  const agentMessages = detail?.agent_messages ?? [];

  const executeRunControl = async (action: () => Promise<void>) => {
    if (controlBusy) return;
    setControlBusy(true);
    setControlError(null);
    try {
      await action();
    } catch (err) {
      setControlError(formatLocalizedError(err, locale));
    } finally {
      setControlBusy(false);
    }
  };

  const handleSteerSubmit = async () => {
    if (!run || !onSteerRun) return;
    const trimmed = steerDraft.trim();
    if (!trimmed) {
      steerInputRef.current?.focus();
      return;
    }
    await executeRunControl(async () => {
      await onSteerRun(run.id, trimmed);
      setSteerDraft('');
      setSteerOpen(false);
    });
  };

  const statusBadge = useMemo(() => {
    if (!run)
      return { label: '', bg: 'var(--ailora-surface-subtle)', fg: 'var(--ailora-text-secondary)' };
    switch (run.status) {
      case 'completed':
        return {
          label: copy.footprint.runStatus.completed,
          bg: 'rgba(61, 116, 87, 0.13)',
          fg: 'var(--ailora-accent-sage)',
        };
      case 'running':
        return {
          label: copy.footprint.runStatus.running,
          bg: 'rgba(62, 92, 118, 0.13)',
          fg: 'var(--ailora-accent-indigo)',
        };
      case 'queued':
        return {
          label: copy.footprint.runStatus.queued,
          bg: 'var(--ailora-surface-subtle)',
          fg: 'var(--ailora-text-secondary)',
        };
      case 'awaiting_approval':
      case 'awaiting_user':
        return {
          label: copy.footprint.runStatus.waiting,
          bg: 'rgba(176, 116, 40, 0.14)',
          fg: 'var(--ailora-accent-amber)',
        };
      case 'paused':
        return {
          label: copy.footprint.runStatus.paused,
          bg: 'var(--ailora-surface-subtle)',
          fg: 'var(--ailora-text-muted)',
        };
      case 'interrupted':
        return {
          label: copy.footprint.runStatus.interrupted,
          bg: 'rgba(176, 116, 40, 0.14)',
          fg: 'var(--ailora-accent-amber)',
        };
      case 'cancelled':
        return {
          label: copy.footprint.runStatus.stopped,
          bg: 'var(--ailora-surface-subtle)',
          fg: 'var(--ailora-text-muted)',
        };
      case 'failed':
      case 'escalated':
      default:
        return {
          label: copy.footprint.runStatus.needsAttention,
          bg: 'rgba(179, 69, 59, 0.13)',
          fg: 'var(--ailora-accent-danger)',
        };
    }
  }, [copy, run]);

  let fallbackSummary = '';
  if (detail?.latest_checkpoint?.state_json) {
    try {
      const parsed = JSON.parse(detail.latest_checkpoint.state_json) as { intent?: string };
      if (parsed.intent) fallbackSummary = parsed.intent;
    } catch {
      // Ignore invalid checkpoint JSON
    }
  }
  const statusFallbackSummary = isActive
    ? copy.footprint.activeSummary(displayName)
    : run?.status === 'paused'
      ? copy.footprint.pausedSummary
      : run?.status === 'interrupted'
        ? copy.footprint.interruptedSummary
        : run?.status === 'cancelled'
          ? copy.footprint.stoppedSummary
          : run?.status === 'failed' || run?.status === 'escalated'
            ? copy.footprint.failedSummary
            : copy.footprint.finishedSummary;
  const summaryBody =
    (run?.summary_md && run.summary_md.trim()) || fallbackSummary || statusFallbackSummary;

  const selectedEntry = selectedKey === 'summary' ? undefined : entryByKey.get(selectedKey);

  const selectedPlanStep = selectedEntry?.kind === 'plan' ? selectedEntry.step : undefined;
  const selectedRawStep = selectedEntry?.kind === 'raw' ? selectedEntry.step : undefined;
  const selectedEvidence = selectedEntry?.kind === 'evidence' ? selectedEntry.evidence : undefined;

  const effectiveLiveActivity =
    run?.status === 'running' ? (liveActivity ?? detail?.live_activity ?? null) : null;
  const liveActivityText = effectiveLiveActivity
    ? formatRunLiveActivity(effectiveLiveActivity, copy.footprint)
    : null;

  const rightTitle = selectedPlanStep
    ? selectedPlanStep.title
    : selectedRawStep && selectedRawStep.capability !== 'worker.complete'
      ? selectedRawStep.name
      : selectedEvidence
        ? selectedEvidence.name
        : copy.footprint.summaryTitle;

  const selectedPlanEvidence = selectedPlanStep ? selectedPlanStep.evidence : [];
  const rightMarkdown = selectedPlanStep
    ? (selectedPlanStep.summary ?? '').trim() ||
      copy.footprint.planStepFallback[selectedPlanStep.status]
    : selectedRawStep && selectedRawStep.capability !== 'worker.complete'
      ? (selectedRawStep.detail_md && cleanEvidenceDetail(selectedRawStep.detail_md.trim())) ||
        cleanEvidenceName(selectedRawStep.name)
      : selectedEvidence
        ? cleanEvidenceDetail((selectedEvidence.detail_md ?? '').trim()) ||
          cleanEvidenceName(selectedEvidence.name)
        : summaryBody;

  const workerGroups = useMemo(() => {
    if (!hasPlan || !footprint) return [];
    const groups: Array<{
      readonly id: string;
      readonly label: string;
      readonly active: boolean;
      readonly entries: readonly SelectedEntry[];
    }> = [
      {
        id: footprint.worker.id,
        label: footprint.worker.label || displayName,
        active:
          footprint.status === 'running' ||
          footprint.status === 'queued' ||
          footprint.status === 'awaiting_approval',
        entries: entries.filter((e) => e.kind === 'plan' && !e.key.startsWith('cplan:')),
      },
    ];
    for (const child of footprint.child_runs) {
      const childLabel = child.worker.label || child.title || displayName;
      const childEntries = entries.filter(
        (e) =>
          (e.kind === 'plan' && e.key.startsWith(`cplan:${child.run_id}:`)) ||
          (e.kind === 'evidence' && e.key.startsWith(`cev:${child.run_id}:`)),
      );
      if (childEntries.length === 0) continue;
      groups.push({
        id: child.run_id,
        label: childLabel,
        active: child.status === 'running' || child.status === 'queued',
        entries: childEntries,
      });
    }
    return groups;
  }, [displayName, entries, footprint, hasPlan]);

  const handleOpenDeliverable = (d: RunDeliverableLink) => {
    if (d.board_id && onOpenBoard) {
      onOpenBoard(d.board_id);
      return;
    }
    onOpenLibraryItem?.(d.id);
  };

  const renderPlanEntryButton = (entry: SelectedEntry & { readonly kind: 'plan' }) => {
    const step = entry.step;
    const isSelected = selectedKey === entry.key;
    const evidenceCount = step.evidence.length;
    return (
      <li key={entry.key} className="footprint-plan-item" data-status={step.status}>
        <button
          type="button"
          onClick={() => setSelectedKey(entry.key)}
          aria-current={isSelected ? 'step' : undefined}
          data-selected={isSelected ? 'true' : 'false'}
          data-status={step.status}
          className="footprint-plan-btn w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer "
          style={{
            color: 'var(--ailora-text-primary)',
          }}
        >
          <PlanStepIcon status={step.status} />
          <span className="min-w-0 flex-1 leading-snug pt-0.5">
            <span className={`block break-words ${isSelected ? 'font-medium' : ''}`}>
              {stripInlineMarkdownForPlainTitle(step.title)}
            </span>
            <span
              className="mt-0.5 flex items-center gap-1.5 text-xs"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <span>{copy.footprint.planStatus[step.status]}</span>
              {evidenceCount > 0 ? (
                <span>· {copy.footprint.evidenceCount(evidenceCount)}</span>
              ) : null}
            </span>
          </span>
        </button>
      </li>
    );
  };

  const renderEvidenceEntryButton = (entry: SelectedEntry & { readonly kind: 'evidence' }) => {
    const ev = entry.evidence;
    const isSelected = selectedKey === entry.key;
    const running = ev.status === 'running';
    const ok = ev.status === 'succeeded';
    return (
      <li key={entry.key}>
        <button
          type="button"
          onClick={() => setSelectedKey(entry.key)}
          className="w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer "
          style={{
            background: isSelected ? 'var(--ailora-surface-paper)' : 'transparent',
            color: 'var(--ailora-text-primary)',
            boxShadow: isSelected ? '0 1px 3px rgba(0, 0, 0, 0.06)' : 'none',
          }}
        >
          <span className="mt-1 shrink-0">
            {running ? (
              <Loader2
                size={16}
                className="animate-spin motion-reduce:animate-none"
                style={{ color: 'var(--ailora-accent-indigo)' }}
                aria-hidden="true"
              />
            ) : ok ? (
              <Check
                size={16}
                weight="regular"
                style={{ color: 'var(--ailora-accent-sage)' }}
                aria-hidden="true"
              />
            ) : (
              <AlertCircle
                size={16}
                style={{ color: 'var(--ailora-accent-danger)' }}
                aria-hidden="true"
              />
            )}
          </span>
          <span className={`min-w-0 leading-snug pt-0.5 ${isSelected ? 'font-medium' : ''}`}>
            {ev.name}
          </span>
        </button>
      </li>
    );
  };

  return (
    <dialog
      ref={ref}
      aria-label={run?.title ?? copy.companionTabTracks}
      className="ailora-dialog ailora-dialog-footprint"
      onCancel={onDialogCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      {run ? (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          {/* Header — calm editorial two-tier layout (no pill collision with title) */}
          <div
            className="px-4 md:px-6 py-4 space-y-2.5 shrink-0"
            style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 flex-wrap min-w-0">
                <Badge
                  variant={
                    run.status === 'failed' || run.status === 'interrupted'
                      ? 'destructive'
                      : run.status === 'awaiting_approval' || run.status === 'awaiting_user'
                        ? 'warning'
                        : 'default'
                  }
                >
                  {isActive ? (
                    <span
                      className="inline-block size-1.5 rounded-full bg-current opacity-70"
                      aria-hidden="true"
                    />
                  ) : null}
                  {statusBadge.label}
                </Badge>
                {hasPlan && footprint ? (
                  <Badge variant="secondary">
                    {copy.footprint.planProgress(footprint.plan.done, footprint.plan.total)}
                  </Badge>
                ) : null}
                {templateLabel ? (
                  <Badge
                    variant="secondary"
                    data-testid="footprint-template-badge"
                    data-template={run.template ?? undefined}
                  >
                    {templateLabel}
                  </Badge>
                ) : null}
                {laneLabel ? (
                  <Badge variant="outline" data-testid="footprint-lane-badge" data-lane={run.lane}>
                    {laneLabel}
                  </Badge>
                ) : null}
                {run.subagent_name ? (
                  <span
                    className="text-xs ailora-mono truncate max-w-[180px]"
                    data-testid="footprint-subagent-name"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    @{run.subagent_name}
                  </span>
                ) : null}
                {briefVersion > 1 || briefPending ? (
                  <Badge
                    variant="outline"
                    data-testid="footprint-brief-version"
                    data-brief-pending={briefPending && !hideBriefPending ? 'true' : 'false'}
                  >
                    {copy.footprint.briefVersion(briefVersion)}
                    {briefPending
                      ? hideBriefPending
                        ? ''
                        : copy.footprint.briefPendingSuffix
                      : copy.footprint.briefConfirmedSuffix}
                  </Badge>
                ) : null}
                <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {formatDeskDate(run.updated_at, locale, timezone)}
                </span>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label={copy.closeLabel}
                className="icon-btn shrink-0"
              >
                <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
              </button>
            </div>

            <h2
              className="ailora-serif text-lg font-medium m-0 leading-snug line-clamp-2"
              style={{ color: 'var(--ailora-text-primary)' }}
            >
              {stripInlineMarkdownForPlainTitle(run.title)}
            </h2>

            {canPauseRun || canSteerRun || canResumeRun || canRedoRun || canStopRun ? (
              <div className="flex items-center gap-2 flex-wrap pt-0.5">
                {canResumeRun ? (
                  <button
                    type="button"
                    disabled={controlBusy}
                    data-testid="footprint-resume-btn"
                    onClick={() =>
                      void executeRunControl(() =>
                        onResumeRun!(run.id, {
                          mode: 'resume',
                          ...(resumeInstruction.trim()
                            ? { instruction: resumeInstruction.trim() }
                            : {}),
                        }).then(() => setResumeInstruction('')),
                      )
                    }
                    className="ailora-hit inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                    style={{
                      background: 'var(--ailora-action-bg)',
                      color: 'var(--ailora-action-ink)',
                    }}
                  >
                    <Play size={16} aria-hidden="true" />
                    {copy.footprint.resumeBtn}
                  </button>
                ) : null}
                {canSteerRun ? (
                  <button
                    type="button"
                    disabled={controlBusy}
                    aria-expanded={steerOpen}
                    data-testid="footprint-steer-toggle"
                    onClick={() => {
                      setSteerOpen((v) => !v);
                      if (!steerOpen) {
                        window.requestAnimationFrame(() => steerInputRef.current?.focus());
                      }
                    }}
                    className="ailora-hit inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium border cursor-pointer disabled:opacity-50"
                    style={{
                      borderColor: steerOpen
                        ? 'var(--ailora-border-strong)'
                        : 'var(--ailora-border-subtle)',
                      background: steerOpen
                        ? 'var(--ailora-surface-subtle)'
                        : 'var(--ailora-surface-paper)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <MessageSquare size={16} aria-hidden="true" />
                    {copy.footprint.steerToggleBtn}
                  </button>
                ) : null}
                {canPauseRun ? (
                  <button
                    type="button"
                    disabled={controlBusy}
                    data-testid="footprint-pause-btn"
                    onClick={() => void executeRunControl(() => onPauseRun!(run.id))}
                    className="ailora-hit inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    <Pause size={16} aria-hidden="true" />
                    {copy.footprint.pauseBtn}
                  </button>
                ) : null}
                {canRedoRun ? (
                  <button
                    type="button"
                    disabled={controlBusy}
                    data-testid="footprint-redo-btn"
                    onClick={() =>
                      void executeRunControl(() =>
                        onResumeRun!(run.id, {
                          mode: 'redo',
                          ...(resumeInstruction.trim()
                            ? { instruction: resumeInstruction.trim() }
                            : {}),
                        }).then(() => setResumeInstruction('')),
                      )
                    }
                    className="ailora-hit inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    <Redo size={16} aria-hidden="true" />
                    {copy.footprint.redoBtn}
                  </button>
                ) : null}
                {canStopRun ? (
                  <button
                    type="button"
                    disabled={controlBusy}
                    data-testid="footprint-stop-btn"
                    onClick={() => onStopRun(run.id)}
                    className="ailora-hit inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                    style={{
                      background: 'transparent',
                      color: 'var(--ailora-text-muted)',
                    }}
                  >
                    <Square size={16} aria-hidden="true" />
                    {copy.composerStop}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Two-column body */}
          <div className="flex-1 min-h-0 overflow-hidden flex flex-col md:flex-row">
            {/* Left: plan checklist (new) or raw execution timeline (legacy fallback) */}
            <aside
              className="w-full md:w-[292px] max-h-[220px] md:max-h-none shrink-0 overflow-y-auto overscroll-contain px-4 py-3.5 ailora-scroll border-b md:border-b-0 md:border-r"
              style={{
                borderColor: 'var(--ailora-border-subtle)',
                background: 'var(--ailora-surface-subtle)',
              }}
            >
              <div className="space-y-1">
                {hasPlan ? (
                  <>
                    {workerGroups.map((group) => (
                      <div key={group.id} className="space-y-1">
                        <div
                          className="px-2.5 pt-1.5 text-xs font-medium flex items-center justify-between gap-2"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          <span className="truncate">{group.label}</span>
                          {group.active ? (
                            <span
                              className="inline-block size-1.5 rounded-full shrink-0"
                              style={{ background: 'var(--ailora-text-muted)' }}
                              aria-hidden="true"
                            />
                          ) : null}
                        </div>
                        <ul className="space-y-1 list-none p-0 m-0">
                          {group.entries.map((entry) =>
                            entry.kind === 'plan'
                              ? renderPlanEntryButton(entry)
                              : entry.kind === 'evidence'
                                ? renderEvidenceEntryButton(entry)
                                : null,
                          )}
                        </ul>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() => setSelectedKey('summary')}
                      className="w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer mt-2"
                      style={{
                        background:
                          selectedKey === 'summary' ? 'var(--ailora-surface-paper)' : 'transparent',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      <span
                        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
                        style={{ background: 'var(--ailora-surface-paper)' }}
                      >
                        <Minus size={16} aria-hidden="true" />
                      </span>
                      <span>{copy.footprint.summaryEntryLabel}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <div
                      className="px-2.5 pb-1 text-xs font-medium"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {copy.footprint.executionRecordHeading}
                    </div>
                    {steps.length === 0 ? (
                      <button
                        type="button"
                        onClick={() => setSelectedKey('summary')}
                        className="w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer"
                        style={{
                          background:
                            selectedKey === 'summary'
                              ? 'var(--ailora-surface-paper)'
                              : 'transparent',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <StepTimelineIcon
                          status={isActive ? 'running' : 'succeeded'}
                          capability="worker.start"
                        />
                        <span className="min-w-0 flex-1 truncate font-medium tabular-nums">
                          {liveActivityText ?? copy.footprint.startedLabel}
                        </span>
                      </button>
                    ) : (
                      <div className="relative">
                        {steps.length > 1 ? (
                          <div
                            aria-hidden="true"
                            className="absolute left-[19px] top-4 bottom-4 w-px"
                            style={{ background: 'var(--ailora-border-strong)' }}
                          />
                        ) : null}
                        <ul className="relative space-y-1 list-none p-0 m-0">
                          {steps.map((st) => {
                            const isCompleteNode = st.capability === 'worker.complete';
                            const isSelected =
                              selectedKey === `raw:${st.id}` ||
                              (selectedKey === 'summary' && isCompleteNode);
                            return (
                              <li key={st.id}>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSelectedKey(isCompleteNode ? 'summary' : `raw:${st.id}`)
                                  }
                                  className="w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer "
                                  style={{
                                    background: isSelected
                                      ? 'var(--ailora-surface-paper)'
                                      : 'transparent',
                                    color: 'var(--ailora-text-primary)',
                                    boxShadow: isSelected
                                      ? '0 1px 3px rgba(0, 0, 0, 0.06)'
                                      : 'none',
                                  }}
                                >
                                  <StepTimelineIcon status={st.status} capability={st.capability} />
                                  <span
                                    className={`min-w-0 leading-snug pt-0.5 ${
                                      isSelected ? 'font-medium' : ''
                                    }`}
                                  >
                                    {st.name}
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {childRuns.map((child) => (
                      <div
                        key={child.run.id}
                        className="pt-3 mt-3 space-y-1.5"
                        style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                      >
                        <div
                          className="px-2.5 text-xs font-medium flex items-center justify-between gap-2"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          <span>{child.label}</span>
                          {child.run.status === 'running' || child.run.status === 'queued' ? (
                            <span
                              className="inline-block size-1.5 rounded-full shrink-0"
                              style={{ background: 'var(--ailora-text-muted)' }}
                              aria-hidden="true"
                            />
                          ) : null}
                        </div>
                        <div className="relative">
                          {child.steps.length > 1 ? (
                            <div
                              aria-hidden="true"
                              className="absolute left-[19px] top-4 bottom-4 w-px"
                              style={{ background: 'var(--ailora-border-strong)' }}
                            />
                          ) : null}
                          <ul className="relative space-y-1 list-none p-0 m-0">
                            {child.steps.map((cs) => {
                              const key = `craw:${child.run.id}:${cs.id}`;
                              const isSelected = selectedKey === key;
                              return (
                                <li key={cs.id}>
                                  <button
                                    type="button"
                                    onClick={() => setSelectedKey(key)}
                                    className="w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer "
                                    style={{
                                      background: isSelected
                                        ? 'var(--ailora-surface-paper)'
                                        : 'transparent',
                                      color: 'var(--ailora-text-primary)',
                                      boxShadow: isSelected
                                        ? '0 1px 3px rgba(0, 0, 0, 0.06)'
                                        : 'none',
                                    }}
                                  >
                                    <StepTimelineIcon
                                      status={cs.status}
                                      capability={cs.capability}
                                    />
                                    <span
                                      className={`min-w-0 leading-snug pt-0.5 ${
                                        isSelected ? 'font-medium' : ''
                                      }`}
                                    >
                                      {cs.name}
                                    </span>
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      </div>
                    ))}
                  </>
                )}
              </div>
            </aside>

            {/* Right reading detail canvas */}
            <section
              className="footprint-detail-pane flex-1 min-w-0 min-h-0 overflow-y-auto overflow-x-hidden ailora-scroll space-y-3.5"
              style={{ background: 'var(--ailora-surface-paper)' }}
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <h3 className="ailora-serif text-base font-medium m-0 truncate min-w-0">
                  {rightTitle}
                </h3>
                <span className="text-xs shrink-0" style={{ color: 'var(--ailora-text-muted)' }}>
                  {selectedEntry ? selectedEntry.workerLabel : displayName}
                </span>
              </div>

              {run.status === 'running' && liveActivityText ? (
                <div
                  data-testid="footprint-live-activity"
                  role="status"
                  aria-live="polite"
                  aria-label={copy.footprint.liveActivityLabel}
                  className="flex items-center gap-2 rounded-xl px-3 py-2 text-xs min-w-0 overflow-hidden"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-secondary)',
                    border: '1px solid var(--ailora-border-subtle)',
                    minHeight: '34px',
                  }}
                >
                  <Loader2
                    size={14}
                    aria-hidden="true"
                    className="animate-spin motion-reduce:animate-none shrink-0"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  />
                  <span className="min-w-0 flex-1 truncate tabular-nums">{liveActivityText}</span>
                </div>
              ) : null}

              {checkpointsForRun.length > 0 || expiredApprovalsForRun.length > 0 ? (
                <section
                  aria-label={copy.footprint.checkpointsAria}
                  className="rounded-2xl p-3.5 space-y-3"
                  data-testid="footprint-checkpoints"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    {copy.footprint.checkpointsHeading}
                  </div>
                  {pendingCheckpointForRun ? (
                    <div className="space-y-2" data-testid="footprint-pending-checkpoint">
                      <div className="ailora-serif text-sm font-medium">
                        {pendingCheckpointForRun.title}
                      </div>
                      {(() => {
                        const waitHint = formatLongPendingHint(
                          pendingCheckpointForRun.created_at,
                          effectiveNowMs,
                          locale,
                        );
                        return waitHint ? <div className="cp-wait-hint">{waitHint}</div> : null;
                      })()}
                      <CheckpointDetailSection
                        checkpoint={pendingCheckpointForRun}
                        locale={locale}
                        timezone={timezone}
                        nowMs={effectiveNowMs}
                        busy={checkpointBusy}
                        error={checkpointError}
                        onDecide={
                          onDecideCheckpoint
                            ? (decision, comment) =>
                                void runCheckpointDecision(
                                  pendingCheckpointForRun.id,
                                  decision,
                                  comment,
                                )
                            : undefined
                        }
                        onOpenAttachment={onOpenLibraryItem}
                      />
                    </div>
                  ) : null}
                  {checkpointsForRun.filter((cp) => cp.status !== 'pending').length > 0 ? (
                    <ul className="space-y-1 list-none p-0 m-0">
                      {checkpointsForRun
                        .filter((cp) => cp.status !== 'pending')
                        .map((cp) => (
                          <li
                            key={cp.id}
                            className="flex items-start justify-between gap-2 rounded-xl px-2.5 py-1.5 text-xs"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              color: 'var(--ailora-text-secondary)',
                            }}
                          >
                            <span className="min-w-0">
                              <span className="block truncate font-medium">{cp.title}</span>
                              {cp.decision_comment ? (
                                <span className="block text-xs opacity-80">
                                  {cp.decision_comment}
                                </span>
                              ) : null}
                            </span>
                            <span
                              className="shrink-0 text-xs"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {cp.status === 'approved'
                                ? copy.footprint.checkpointStatus.approved
                                : cp.status === 'changes_requested'
                                  ? copy.footprint.checkpointStatus.changesRequested
                                  : cp.status === 'rejected'
                                    ? copy.footprint.checkpointStatus.rejected
                                    : copy.footprint.checkpointStatus.cancelled}
                            </span>
                          </li>
                        ))}
                    </ul>
                  ) : null}
                  {expiredApprovalsForRun.length > 0 ? (
                    <div className="space-y-1.5" data-testid="footprint-expired-approvals">
                      <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                        {copy.footprint.expiredApprovalsHeading}
                      </div>
                      {expiredApprovalsForRun.map((approval) => (
                        <div
                          key={approval.id}
                          className="flex items-start justify-between gap-2 rounded-xl px-2.5 py-1.5 text-xs"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            color: 'var(--ailora-text-secondary)',
                          }}
                        >
                          <span className="min-w-0">
                            <span className="block truncate">
                              {approval.action_summary || approval.impact_summary}
                            </span>
                            <span
                              className="block text-xs"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {approval.dismissed_at
                                ? copy.footprint.approvalStatusDismissed
                                : copy.footprint.approvalStatusExpired}
                            </span>
                          </span>
                          <span className="flex items-center gap-1.5 shrink-0">
                            {onReissueApproval && approval.status === 'expired' ? (
                              <button
                                type="button"
                                className="slip-btn slip-btn-secondary !min-h-0 !px-2 !py-1 text-xs"
                                disabled={checkpointBusy}
                                onClick={() =>
                                  void runApprovalAction(() => onReissueApproval(approval.id))
                                }
                              >
                                {copy.footprint.reissueApprovalBtn}
                              </button>
                            ) : null}
                            {onDismissApproval && !approval.dismissed_at ? (
                              <button
                                type="button"
                                className="slip-btn slip-btn-quiet !min-h-0 !px-2 !py-1 text-xs"
                                disabled={checkpointBusy}
                                onClick={() =>
                                  void runApprovalAction(() => onDismissApproval(approval.id))
                                }
                              >
                                {copy.footprint.ignoreApprovalBtn}
                              </button>
                            ) : null}
                          </span>
                        </div>
                      ))}
                      {checkpointError ? (
                        <div className="cp-decision-error" role="alert">
                          {checkpointError}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </section>
              ) : null}

              {selectedPlanStep ? (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    <PlanStepIcon status={selectedPlanStep.status} staticRunning />
                    {copy.footprint.planStatus[selectedPlanStep.status]}
                  </span>
                  {selectedPlanStep.acceptance_criterion ? (
                    <span
                      className="rounded-full px-2 py-0.5"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {copy.footprint.acceptanceCriterionPrefix}
                      {selectedPlanStep.acceptance_criterion}
                    </span>
                  ) : null}
                </div>
              ) : null}

              {controlError ? (
                <div className="cp-decision-error" role="alert">
                  {controlError}
                </div>
              ) : null}

              {canSteerRun && steerOpen ? (
                <form
                  data-testid="footprint-steer-panel"
                  className="rounded-2xl p-3.5 space-y-2.5 text-xs"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSteerSubmit();
                  }}
                >
                  <label htmlFor={steerInputId} className="block font-medium">
                    {copy.footprint.steerLabel}
                  </label>
                  <textarea
                    ref={steerInputRef}
                    id={steerInputId}
                    rows={2}
                    maxLength={2000}
                    value={steerDraft}
                    placeholder={copy.footprint.steerPlaceholder}
                    onChange={(e) => setSteerDraft(e.target.value)}
                    className="ailora-field w-full px-3 py-2 text-xs resize-none"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={controlBusy || !steerDraft.trim()}
                      className="ailora-btn ailora-btn-pine disabled:opacity-50"
                    >
                      {copy.footprint.steerSendBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSteerOpen(false)}
                      className="ailora-hit rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {copy.chat.hideComment}
                    </button>
                  </div>
                </form>
              ) : null}

              {errorSummary ? (
                <div
                  data-testid="footprint-error-summary"
                  role="alert"
                  className="rounded-2xl p-3.5 space-y-1 text-xs"
                  style={{
                    background:
                      'color-mix(in srgb, var(--ailora-accent-danger) 8%, var(--ailora-surface-elevated))',
                    border:
                      '1px solid color-mix(in srgb, var(--ailora-accent-danger) 28%, var(--ailora-border-subtle))',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <div
                    className="font-medium flex items-center gap-1.5"
                    style={{ color: 'var(--ailora-accent-danger)' }}
                  >
                    <AlertCircle size={14} aria-hidden="true" />
                    <span>{copy.footprint.errorSummaryHeading}</span>
                  </div>
                  <p className="m-0 leading-relaxed break-words">{errorSummary}</p>
                </div>
              ) : null}

              {canResumeRun || canRedoRun ? (
                <div
                  className="rounded-2xl p-3 space-y-1.5 text-xs"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <label htmlFor={resumeInstructionId} className="block font-medium">
                    {copy.footprint.resumeInstructionLabel}
                  </label>
                  <input
                    id={resumeInstructionId}
                    type="text"
                    maxLength={2000}
                    value={resumeInstruction}
                    placeholder={copy.footprint.resumeInstructionPlaceholder}
                    onChange={(e) => setResumeInstruction(e.target.value)}
                    className="ailora-field w-full px-3 py-2 text-xs"
                  />
                </div>
              ) : null}

              <div
                className="ailora-serif text-sm leading-relaxed space-y-2.5"
                style={{ color: 'var(--ailora-text-primary)' }}
              >
                {renderLiteraryMarkdown(rightMarkdown)}
              </div>

              {selectedKey === 'summary' && agentMessages.length > 0 ? (
                <section
                  aria-label={copy.footprint.agentMessagesAria}
                  data-testid="footprint-agent-messages"
                  className="rounded-2xl p-3.5 space-y-2.5"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    {copy.footprint.agentMessagesHeading(agentMessages.length)}
                  </div>
                  <ul className="space-y-2 list-none p-0 m-0">
                    {agentMessages.map((msg) => {
                      const fromLabel =
                        msg.from_role === 'main'
                          ? copy.footprint.agentMessageRoleMain
                          : run.subagent_name || copy.footprint.agentMessageRoleSubagent;
                      const toLabel =
                        msg.to_role === 'main'
                          ? copy.footprint.agentMessageRoleMain
                          : run.subagent_name || copy.footprint.agentMessageRoleSubagent;
                      const kindLabel = copy.footprint.agentMessageKind[msg.kind];
                      return (
                        <li
                          key={msg.id}
                          data-testid="footprint-agent-message-item"
                          data-kind={msg.kind}
                          className="rounded-xl p-2.5 space-y-1.5 text-xs"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            border: '1px solid var(--ailora-border-subtle)',
                          }}
                        >
                          <div
                            className="flex flex-wrap items-center justify-between gap-2"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            <span className="inline-flex items-center gap-1.5 min-w-0">
                              <span
                                className="font-medium truncate"
                                style={{ color: 'var(--ailora-text-primary)' }}
                              >
                                {fromLabel} → {toLabel}
                              </span>
                              <Badge variant={msg.kind === 'error' ? 'destructive' : 'secondary'}>
                                {kindLabel}
                              </Badge>
                            </span>
                            <time dateTime={msg.created_at} className="shrink-0">
                              {formatDeskDate(msg.created_at, locale, timezone)}
                            </time>
                          </div>
                          <div
                            className="ailora-serif text-xs leading-relaxed break-words"
                            style={{ color: 'var(--ailora-text-primary)' }}
                          >
                            {renderLiteraryMarkdown(msg.content)}
                          </div>
                          {msg.deliverables && msg.deliverables.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5 pt-0.5">
                              {msg.deliverables.map((deliv, idx) => (
                                <span
                                  key={`${msg.id}-deliv-${idx}`}
                                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs"
                                  style={{
                                    background: 'var(--ailora-surface-subtle)',
                                    color: 'var(--ailora-text-secondary)',
                                  }}
                                >
                                  <FileText size={12} aria-hidden="true" />
                                  <span className="truncate max-w-[200px]">
                                    {deliv.title || deliv.path || deliv.kind}
                                  </span>
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}

              {selectedKey === 'summary' && permissionSummaryParts.length > 0 ? (
                <section
                  aria-label={copy.footprint.permissionsLabel}
                  className="footprint-permission-summary rounded-2xl p-3.5 space-y-2"
                  data-testid="footprint-permission-summary"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div
                    className="text-xs leading-relaxed"
                    style={{ color: 'var(--ailora-text-secondary)' }}
                  >
                    {copy.footprint.permissionSummaryPrefix}
                    {permissionSummaryParts.join(' · ')}
                  </div>
                  {permissionSummary && permissionSummary.events.length > 0 ? (
                    <Disclosure className="footprint-permission-fold">
                      <DisclosureTrigger className="footprint-permission-trigger">
                        {({ open }) => (
                          <>
                            <span>{copy.footprint.permissionSummaryDetailsToggle}</span>
                            <ChevronDown
                              size={16}
                              aria-hidden="true"
                              style={{ transform: open ? 'rotate(180deg)' : undefined }}
                            />
                          </>
                        )}
                      </DisclosureTrigger>
                      <DisclosureContent>
                        <ul className="footprint-permission-list">
                          {permissionSummary.events.slice(0, 12).map((event) => (
                            <li key={event.id} className="footprint-permission-item">
                              <span>
                                {pickLocaleText(locale, event.summary_zh, event.summary_en)}
                              </span>
                              <time dateTime={event.created_at}>
                                {new Intl.DateTimeFormat(locale, {
                                  month: 'numeric',
                                  day: 'numeric',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                }).format(new Date(event.created_at))}
                              </time>
                            </li>
                          ))}
                        </ul>
                      </DisclosureContent>
                    </Disclosure>
                  ) : null}
                </section>
              ) : null}

              {selectedKey === 'summary'
                ? (() => {
                    const rawFindings = (detail?.watch_findings ?? []).filter(
                      (f) =>
                        f.status !== 'resolved' &&
                        f.status !== 'dismissed' &&
                        (f.concern !== 'liveness' || isActive),
                    );
                    if (rawFindings.length === 0) return null;
                    const byConcern = new Map<string, (typeof rawFindings)[number]>();
                    for (const f of rawFindings) {
                      const prev = byConcern.get(f.concern);
                      if (
                        !prev ||
                        (f.severity === 'critical' && prev.severity !== 'critical') ||
                        (f.severity === prev.severity && f.created_at > prev.created_at)
                      ) {
                        byConcern.set(f.concern, f);
                      }
                    }
                    return (
                      <div className="space-y-1">
                        {Array.from(byConcern.values()).map((finding) => {
                          const label =
                            finding.concern === 'liveness'
                              ? canSteerRun
                                ? copy.footprint.stallGentleHint
                                : copy.footprint.findingLiveness
                              : finding.concern === 'progress'
                                ? copy.footprint.findingProgress
                                : finding.concern === 'cost'
                                  ? copy.footprint.findingCost
                                  : copy.footprint.findingAcceptance;
                          return (
                            <p
                              key={finding.id}
                              className="text-xs m-0 leading-relaxed"
                              style={{
                                color:
                                  finding.severity === 'critical'
                                    ? 'var(--ailora-accent-danger)'
                                    : 'var(--ailora-accent-amber)',
                              }}
                            >
                              {label}
                            </p>
                          );
                        })}
                      </div>
                    );
                  })()
                : null}

              {selectedPlanStep ? (
                <div className="space-y-2 pt-2">
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {copy.footprint.recordsHeading(selectedPlanEvidence.length)}
                  </div>
                  {selectedPlanEvidence.length === 0 ? (
                    <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                      {copy.footprint.noStepRecords}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {selectedPlanEvidence.map((ev) => (
                        <EvidenceRow
                          key={ev.id}
                          evidence={ev}
                          copy={copy}
                          displayName={displayName}
                        />
                      ))}
                    </div>
                  )}
                </div>
              ) : null}

              {selectedEvidence ? (
                <div className="space-y-2 pt-2">
                  <EvidenceRow evidence={selectedEvidence} copy={copy} displayName={displayName} />
                </div>
              ) : null}

              {deliverables.length > 0 ? (
                <div
                  className="pt-4 mt-4 space-y-2"
                  style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                >
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {copy.footprint.deliverablesHeading}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {deliverables.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => handleOpenDeliverable(d)}
                        className="inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs border cursor-pointer"
                        style={{
                          borderColor: 'var(--ailora-border-strong)',
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {d.board_id ? (
                          <LayoutGrid size={16} aria-hidden="true" />
                        ) : (
                          <FileText size={16} aria-hidden="true" />
                        )}
                        <span>{d.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Quiet L3 hairline disclosure at bottom (never blocks the main reading area) */}
              {selectedKey === 'summary' && threadIdForContext ? (
                <div
                  className="footprint-context-disclosure"
                  data-testid="footprint-context-episodes"
                >
                  <button
                    type="button"
                    aria-expanded={episodesOpen}
                    onClick={toggleContextEpisodes}
                    className="ailora-hit inline-flex items-center gap-1.5 border-0 bg-transparent px-0 py-2 cursor-pointer text-xs leading-normal"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {episodesOpen ? (
                      <ChevronDown size={16} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={16} aria-hidden="true" />
                    )}
                    <span>
                      {episodesOpen
                        ? copy.footprint.contextEpisodesCollapse
                        : copy.footprint.contextEpisodesExpand}
                    </span>
                  </button>
                  {episodesOpen ? (
                    <div className="mt-2.5 space-y-2">
                      {contextLoading ? (
                        <div
                          className="text-xs"
                          role="status"
                          aria-busy="true"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.footprint.contextEpisodesLoading}
                        </div>
                      ) : contextError ? (
                        <div
                          className="text-xs"
                          role="alert"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.footprint.contextEpisodesError}
                        </div>
                      ) : contextStatus ? (
                        <div className="space-y-2">
                          <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                            {copy.footprint.contextEpisodesLevel[contextStatus.level]} ·{' '}
                            {copy.footprint.contextEpisodesCount(contextStatus.episode_count)} ·{' '}
                            {copy.footprint.contextEpisodesPinned(contextStatus.pinned_count)}
                          </div>
                          {contextStatus.recent_episodes.length === 0 ? (
                            <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                              {copy.footprint.contextEpisodesEmpty}
                            </div>
                          ) : (
                            <ul className="space-y-2 list-none p-0 m-0">
                              {contextStatus.recent_episodes.map((episode) => (
                                <li
                                  key={episode.id}
                                  className="rounded-xl p-2.5 space-y-1.5"
                                  style={{ background: 'var(--ailora-surface-subtle)' }}
                                >
                                  <div
                                    className="flex flex-wrap items-center justify-between gap-1.5 text-xs"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    <span>
                                      #{episode.seq} ·{' '}
                                      {copy.footprint.contextEpisodesSource[episode.source]}
                                    </span>
                                    <span>
                                      {formatDeskDate(episode.created_at, locale, timezone)}
                                    </span>
                                  </div>
                                  <div
                                    className="ailora-serif text-xs leading-relaxed"
                                    style={{ color: 'var(--ailora-text-secondary)' }}
                                  >
                                    {renderLiteraryMarkdown(episode.summary_md)}
                                  </div>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      ) : (
                        <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                          {copy.footprint.contextEpisodesEmpty}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div
            className="flex items-center justify-end px-4 md:px-6 py-4 shrink-0"
            style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
          >
            <button
              type="button"
              onClick={onClose}
              aria-label={copy.closeLabel}
              className="icon-btn"
            >
              <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
            </button>
          </div>
          <div className="footprint-detail-pane flex-1 min-w-0 min-h-0 overflow-y-auto overflow-x-hidden ailora-scroll">
            {loading ? (
              <div
                role="status"
                aria-busy="true"
                className="py-10 flex flex-col items-center gap-2 text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span>{copy.detailLoadingLabel}</span>
              </div>
            ) : error ? (
              <div
                role="alert"
                className="py-10 flex flex-col items-center gap-3 text-xs text-center"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <AlertCircle
                  size={20}
                  style={{ color: 'var(--ailora-accent-danger)' }}
                  aria-hidden="true"
                />
                <span>{error}</span>
                {onRetry ? (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="ailora-btn ailora-btn-paper min-h-[44px] px-4 text-xs"
                  >
                    {copy.retryAction}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </dialog>
  );
}

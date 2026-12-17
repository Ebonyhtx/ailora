import { useEffect, useMemo, useState } from 'react';
import {
  WarningCircle as AlertCircle,
  Check,
  CaretDown as ChevronDown,
  CaretRight as ChevronRight,
  Prohibit as CircleSlash,
  FileText,
  SquaresFour as LayoutGrid,
  CircleNotch as Loader2,
  Minus,
  Square,
  X,
} from '@phosphor-icons/react';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { useAiloraDialog } from './ui/useAiloraDialog.js';
import { CheckpointDetailSection, type CheckpointDecision } from './CheckpointCard.js';
import { formatLongPendingHint } from '../lib/request-queue.js';
import type {
  LocaleCode,
  ProjectedEvidence,
  ProjectedPlanStep,
  RunDeliverableLink,
  RunDetailPayload,
  RunFootprintProjection,
  RunStepRecord,
} from '../lib/types.js';

export interface FootprintDetailDialogProps {
  readonly open: boolean;
  readonly detail: RunDetailPayload | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onRetry?: (() => void) | undefined;
  readonly displayName: string;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly onClose: () => void;
  readonly onStopRun: (runId: string) => void;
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

function planStatusLabel(status: PlanStepVisualStatus, locale: LocaleCode): string {
  const zh: Record<PlanStepVisualStatus, string> = {
    pending: '待开始',
    running: '正在做',
    done: '已做好',
    blocked: '等你点头',
    failed: '没做成',
    skipped: '略过',
  };
  const en: Record<PlanStepVisualStatus, string> = {
    pending: 'Not started',
    running: 'Working',
    done: 'Done',
    blocked: 'Waiting',
    failed: 'Not done',
    skipped: 'Skipped',
  };
  return locale === 'en-US' ? en[status] : zh[status];
}

function planStepFallback(status: PlanStepVisualStatus, isEn: boolean): string {
  switch (status) {
    case 'running':
      return isEn ? 'This step is happening now.' : '正在做这一步。';
    case 'done':
      return isEn ? 'This step is finished.' : '这一步已经做好了。';
    case 'failed':
      return isEn ? 'This step did not finish.' : '这一步没能做成。';
    case 'blocked':
      return isEn ? 'This step is waiting for your word.' : '这一步在等你点头。';
    case 'skipped':
      return isEn ? 'This step was skipped.' : '这一步略过了。';
    default:
      return isEn ? 'This step has not started yet.' : '还没开始这一步。';
  }
}

function isInternalEvidence(ev: ProjectedEvidence): boolean {
  const ref = `${ev.name} ${ev.output_ref ?? ''}`;
  if (/\bRESULT\.md\b/i.test(ref)) return true;
  return (
    ev.capability === 'worker.start' ||
    ev.capability === 'worker.complete' ||
    ev.capability === 'worker.finish'
  );
}

function cleanEvidenceDetail(detail: string): string {
  return detail.replace(/\/tasks\/run_[^/\s`)]+\//g, '');
}

function cleanEvidenceName(name: string): string {
  return name.replace(/[（(]需请示[）)]/g, '').trim();
}

function PlanStepIcon({ status }: { readonly status: PlanStepVisualStatus }) {
  if (status === 'running') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{
          background: 'var(--ailora-surface-paper)',
          border: '1px solid var(--ailora-border-strong)',
          color: 'var(--ailora-accent-indigo)',
        }}
      >
        <Loader2 size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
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
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{ background: 'rgba(176, 116, 40, 0.15)', color: 'var(--ailora-accent-amber)' }}
      >
        <AlertCircle size={16} aria-hidden="true" />
      </span>
    );
  }
  if (status === 'skipped') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{ background: 'var(--ailora-surface-subtle)', color: 'var(--ailora-text-muted)' }}
      >
        <CircleSlash size={16} aria-hidden="true" />
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{ background: 'var(--ailora-surface-paper)' }}
      >
        <span
          className="h-2 w-2 rounded-full"
          style={{ background: 'var(--ailora-border-strong)' }}
        />
      </span>
    );
  }
  return (
    <span
      className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
      style={{
        background: 'var(--ailora-text-primary)',
        color: 'var(--ailora-surface-paper)',
      }}
    >
      <Check size={16} weight="bold" aria-hidden="true" />
    </span>
  );
}

function StepTimelineIcon({
  status,
  capability,
}: {
  readonly status: RunStepRecord['status'];
  readonly capability: string;
}) {
  if (status === 'running') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{
          background: 'var(--ailora-surface-paper)',
          border: '1px solid var(--ailora-border-strong)',
          color: 'var(--ailora-accent-indigo)',
        }}
      >
        <Loader2 size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
      </span>
    );
  }
  if (status === 'failed' || status === 'interrupted') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{ background: 'rgba(179, 69, 59, 0.14)', color: 'var(--ailora-accent-danger)' }}
      >
        <AlertCircle size={16} aria-hidden="true" />
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{ background: 'var(--ailora-surface-paper)' }}
      >
        <span
          className="h-2 w-2 rounded-full"
          style={{ background: 'var(--ailora-border-strong)' }}
        />
      </span>
    );
  }
  if (capability === 'worker.start') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{ background: 'var(--ailora-surface-paper)' }}
      >
        <span className="h-2 w-2 rounded-full" style={{ background: 'var(--ailora-text-muted)' }} />
      </span>
    );
  }
  if (capability === 'worker.complete') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{
          background: 'var(--ailora-text-primary)',
          color: 'var(--ailora-surface-paper)',
        }}
      >
        <Check size={16} weight="bold" aria-hidden="true" />
      </span>
    );
  }
  return (
    <span
      className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
      style={{
        background: 'var(--ailora-surface-paper)',
        border: '1px solid var(--ailora-border-strong)',
        color: 'var(--ailora-text-secondary)',
      }}
    >
      <Check size={16} weight="bold" aria-hidden="true" />
    </span>
  );
}

function EvidenceRow({
  evidence,
  locale,
  displayName,
}: {
  readonly evidence: ProjectedEvidence;
  readonly locale: LocaleCode;
  readonly displayName: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const isEn = locale === 'en-US';
  const owner = evidence.worker_label || displayName;
  const detail = cleanEvidenceDetail((evidence.detail_md ?? '').trim());
  const displayNameText = cleanEvidenceName(evidence.name);
  const needsApproval =
    evidence.approval_state === 'pending' || detail.includes('需要确认授权后才可运行');
  const ok = evidence.status === 'succeeded';
  const running = evidence.status === 'running';
  const statusLabel = needsApproval
    ? isEn
      ? 'Waiting for you'
      : '等你点头'
    : running
      ? isEn
        ? 'Working'
        : '正在做'
      : evidence.status === 'failed' || evidence.status === 'interrupted'
        ? isEn
          ? 'Not done'
          : '没做成'
        : isEn
          ? 'Done'
          : '已做好';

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
              weight="bold"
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
            {evidence.approval_state === 'approved' ? (isEn ? ' · approved' : ' · 已确认') : ''}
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
              {isEn ? 'No extra note for this record.' : '这条记录没有留下更多细节。'}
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
  loading = false,
  error = null,
  onRetry,
  displayName,
  copy,
  locale,
  timezone,
  onClose,
  onStopRun,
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
  const isEn = locale === 'en-US';
  const [checkpointBusy, setCheckpointBusy] = useState(false);
  const [checkpointError, setCheckpointError] = useState<string | null>(null);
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
      setCheckpointError(
        err instanceof Error && err.message ? err.message : '操作没有完成，请稍后再试。',
      );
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
      setCheckpointError(
        err instanceof Error && err.message ? err.message : '操作没有完成，请稍后再试。',
      );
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
  const childRuns = detail?.child_runs ?? [];
  const deliverables = detail?.deliverables ?? [];
  const footprint: RunFootprintProjection | null =
    detail?.footprint ?? detail?.plan_projection ?? null;
  const hasPlan = Boolean(footprint?.has_plan && footprint.steps.length > 0);
  const briefVersion = detail?.brief?.version ?? run?.brief_version ?? 1;
  const briefPending = Boolean(detail?.brief?.pending_ack ?? run?.brief_pending_ack);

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

  const statusBadge = useMemo(() => {
    if (!run)
      return { label: '', bg: 'var(--ailora-surface-subtle)', fg: 'var(--ailora-text-secondary)' };
    switch (run.status) {
      case 'completed':
        return {
          label: isEn ? 'Completed' : '已完成',
          bg: 'rgba(61, 116, 87, 0.13)',
          fg: 'var(--ailora-accent-sage)',
        };
      case 'running':
        return {
          label: isEn ? 'Working' : '进行中',
          bg: 'rgba(62, 92, 118, 0.13)',
          fg: 'var(--ailora-accent-indigo)',
        };
      case 'queued':
        return {
          label: isEn ? 'Starting' : '准备中',
          bg: 'var(--ailora-surface-subtle)',
          fg: 'var(--ailora-text-secondary)',
        };
      case 'awaiting_approval':
      case 'awaiting_user':
        return {
          label: isEn ? 'Waiting for you' : '等你点个头',
          bg: 'rgba(176, 116, 40, 0.14)',
          fg: 'var(--ailora-accent-amber)',
        };
      case 'paused':
        return {
          label: isEn ? 'Paused' : '已暂停',
          bg: 'var(--ailora-surface-subtle)',
          fg: 'var(--ailora-text-muted)',
        };
      case 'interrupted':
        return {
          label: isEn ? 'Interrupted' : '上次中断',
          bg: 'rgba(176, 116, 40, 0.14)',
          fg: 'var(--ailora-accent-amber)',
        };
      case 'cancelled':
        return {
          label: isEn ? 'Stopped' : '已停下',
          bg: 'var(--ailora-surface-subtle)',
          fg: 'var(--ailora-text-muted)',
        };
      case 'failed':
      case 'escalated':
      default:
        return {
          label: isEn ? 'Needs attention' : '中途受阻',
          bg: 'rgba(179, 69, 59, 0.13)',
          fg: 'var(--ailora-accent-danger)',
        };
    }
  }, [isEn, run]);

  let fallbackSummary = '';
  if (detail?.latest_checkpoint?.state_json) {
    try {
      const parsed = JSON.parse(detail.latest_checkpoint.state_json) as { intent?: string };
      if (parsed.intent) fallbackSummary = parsed.intent;
    } catch {
      // Ignore invalid checkpoint JSON
    }
  }
  const summaryBody =
    (run?.summary_md && run.summary_md.trim()) ||
    fallbackSummary ||
    (isActive
      ? isEn
        ? `${displayName} is working quietly on this task.`
        : `${displayName} 正在台下稳步办理这件事。`
      : isEn
        ? 'Finished calmly.'
        : '这件事已经按约定收尾妥当。');

  const selectedEntry = selectedKey === 'summary' ? undefined : entryByKey.get(selectedKey);

  const selectedPlanStep = selectedEntry?.kind === 'plan' ? selectedEntry.step : undefined;
  const selectedRawStep = selectedEntry?.kind === 'raw' ? selectedEntry.step : undefined;
  const selectedEvidence = selectedEntry?.kind === 'evidence' ? selectedEntry.evidence : undefined;

  const rightTitle = selectedPlanStep
    ? selectedPlanStep.title
    : selectedRawStep && selectedRawStep.capability !== 'worker.complete'
      ? selectedRawStep.name
      : selectedEvidence
        ? selectedEvidence.name
        : isEn
          ? 'Summary'
          : '摘要';

  const selectedPlanEvidence = selectedPlanStep
    ? selectedPlanStep.evidence.filter((ev) => !isInternalEvidence(ev))
    : [];
  const rightMarkdown = selectedPlanStep
    ? (selectedPlanStep.summary ?? '').trim() || planStepFallback(selectedPlanStep.status, isEn)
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
    const evidenceCount = step.evidence.filter((ev) => !isInternalEvidence(ev)).length;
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
              {step.title}
            </span>
            <span
              className="mt-0.5 flex items-center gap-1.5 text-xs"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              <span>{planStatusLabel(step.status, locale)}</span>
              {evidenceCount > 0 ? (
                <span>· {isEn ? `${evidenceCount} records` : `${evidenceCount} 条记录`}</span>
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
                weight="bold"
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
        <div className="flex flex-col h-full min-h-0">
          {/* Header */}
          <div
            className="flex items-start justify-between gap-3 px-6 py-4 shrink-0"
            style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
          >
            <div className="min-w-0 space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium"
                  style={{ background: statusBadge.bg, color: statusBadge.fg }}
                >
                  {isActive ? (
                    <Loader2
                      size={16}
                      className="animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : null}
                  {statusBadge.label}
                </span>
                {hasPlan && footprint ? (
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs"
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    {isEn
                      ? `${footprint.plan.done} / ${footprint.plan.total} steps`
                      : `已做好 ${footprint.plan.done}/${footprint.plan.total} 步`}
                  </span>
                ) : null}
                {briefVersion > 1 || briefPending ? (
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs"
                    data-testid="footprint-brief-version"
                    data-brief-pending={briefPending ? 'true' : 'false'}
                    style={{
                      background: 'var(--ailora-surface-subtle)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    {isEn ? `Brief v${briefVersion}` : `要求 v${briefVersion}`}
                    {briefPending
                      ? isEn
                        ? ' · change pending'
                        : ' · 变更待确认'
                      : isEn
                        ? ' · confirmed'
                        : ' · 已确认'}
                  </span>
                ) : null}
                <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {formatDeskDate(run.updated_at, locale, timezone)}
                </span>
              </div>
              <h2 className="ailora-serif text-lg font-medium m-0 truncate">{run.title}</h2>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {isActive ? (
                <button
                  type="button"
                  onClick={() => onStopRun(run.id)}
                  className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium border cursor-pointer"
                  style={{
                    borderColor: 'var(--ailora-border-strong)',
                    background: 'var(--ailora-surface-elevated)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Square size={16} aria-hidden="true" />
                  {copy.composerStop}
                </button>
              ) : null}
              <button
                type="button"
                onClick={onClose}
                aria-label={copy.closeLabel}
                className="icon-btn"
              >
                <X size={18} aria-hidden="true" className="ailora-sig sig-close" />
              </button>
            </div>
          </div>

          {/* Two-column body */}
          <div className="flex-1 min-h-0 flex flex-col md:flex-row">
            {/* Left: plan checklist (new) or raw execution timeline (legacy fallback) */}
            <aside
              className="w-full md:w-[292px] max-h-[240px] md:max-h-none shrink-0 overflow-y-auto px-4 py-3.5 ailora-scroll border-b md:border-b-0 md:border-r"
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
                            <Loader2
                              size={16}
                              className="animate-spin motion-reduce:animate-none shrink-0"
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
                      <span>{isEn ? 'Summary' : '整体摘要'}</span>
                    </button>
                  </>
                ) : (
                  <>
                    <div
                      className="px-2.5 pb-1 text-xs font-medium"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {isEn ? 'Execution record' : '执行记录'}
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
                        <span className="truncate font-medium">{isEn ? 'Started' : '已开始'}</span>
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
                            <Loader2
                              size={16}
                              className="animate-spin motion-reduce:animate-none"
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
              className="flex-1 min-h-0 overflow-y-auto px-6 py-5 ailora-scroll space-y-4"
              style={{ background: 'var(--ailora-surface-paper)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="ailora-serif text-base font-medium m-0">{rightTitle}</h3>
                <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                  {selectedEntry ? selectedEntry.workerLabel : displayName}
                </span>
              </div>

              {checkpointsForRun.length > 0 || expiredApprovalsForRun.length > 0 ? (
                <section
                  aria-label={isEn ? 'Checkpoints and approvals' : '人工确认与审批'}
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
                    {isEn ? 'Checkpoints & approvals' : '人工确认与审批'}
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
                                <span className="block text-[11px] opacity-80">
                                  {cp.decision_comment}
                                </span>
                              ) : null}
                            </span>
                            <span
                              className="shrink-0 text-[11px]"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {cp.status === 'approved'
                                ? isEn
                                  ? 'Approved'
                                  : '已同意'
                                : cp.status === 'changes_requested'
                                  ? isEn
                                    ? 'Changes requested'
                                    : '已提修改'
                                  : cp.status === 'rejected'
                                    ? isEn
                                      ? 'Stopped'
                                      : '已停下'
                                    : isEn
                                      ? 'Cancelled'
                                      : '已取消'}
                            </span>
                          </li>
                        ))}
                    </ul>
                  ) : null}
                  {expiredApprovalsForRun.length > 0 ? (
                    <div className="space-y-1.5" data-testid="footprint-expired-approvals">
                      <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn ? 'Expired approvals' : '已过期的审批'}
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
                              className="block text-[11px]"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {approval.dismissed_at
                                ? isEn
                                  ? 'Ignored'
                                  : '已忽略'
                                : isEn
                                  ? 'Expired'
                                  : '已过期'}
                            </span>
                          </span>
                          <span className="flex items-center gap-1.5 shrink-0">
                            {onReissueApproval && approval.status === 'expired' ? (
                              <button
                                type="button"
                                className="slip-btn slip-btn-secondary !min-h-0 !px-2 !py-1 text-[11px]"
                                disabled={checkpointBusy}
                                onClick={() =>
                                  void runApprovalAction(() => onReissueApproval(approval.id))
                                }
                              >
                                {isEn ? 'Reissue' : '重新发起'}
                              </button>
                            ) : null}
                            {onDismissApproval && !approval.dismissed_at ? (
                              <button
                                type="button"
                                className="slip-btn slip-btn-quiet !min-h-0 !px-2 !py-1 text-[11px]"
                                disabled={checkpointBusy}
                                onClick={() =>
                                  void runApprovalAction(() => onDismissApproval(approval.id))
                                }
                              >
                                {isEn ? 'Ignore' : '忽略'}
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
                    <PlanStepIcon status={selectedPlanStep.status} />
                    {planStatusLabel(selectedPlanStep.status, locale)}
                  </span>
                  {selectedPlanStep.acceptance_criterion ? (
                    <span
                      className="rounded-full px-2 py-0.5"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {isEn ? 'Done when: ' : '做到怎样：'}
                      {selectedPlanStep.acceptance_criterion}
                    </span>
                  ) : null}
                </div>
              ) : null}

              <div
                className="ailora-serif text-sm leading-relaxed space-y-2.5"
                style={{ color: 'var(--ailora-text-primary)' }}
              >
                {renderLiteraryMarkdown(rightMarkdown)}
              </div>

              {selectedKey === 'summary' &&
              ((detail?.watch_findings?.length ?? 0) > 0 ||
                (detail?.watch_signals?.length ?? 0) > 0) ? (
                <section
                  aria-label={isEn ? 'Read-only observations' : '运行观察'}
                  className="rounded-2xl p-3.5 space-y-2"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="text-xs font-medium"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      {isEn ? 'Read-only observations' : '运行观察（只读）'}
                    </span>
                    <span className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                      {isEn
                        ? 'Observed only; never changes actions or messages.'
                        : '仅作观察记录，不会改动运行或发消息。'}
                    </span>
                  </div>
                  <ul className="space-y-1 list-none p-0 m-0">
                    {(detail?.watch_findings ?? []).map((finding) => {
                      const label =
                        finding.concern === 'liveness'
                          ? isEn
                            ? 'Run appears stalled'
                            : '运行暂时没有新进展'
                          : finding.concern === 'progress'
                            ? isEn
                              ? 'Repeated steps detected'
                              : '出现重复步骤'
                            : finding.concern === 'cost'
                              ? isEn
                                ? 'Cost is near the budget'
                                : '费用接近预算上限'
                              : isEn
                                ? 'Acceptance check failed'
                                : '验收未通过';
                      return (
                        <li
                          key={finding.id}
                          className="flex items-center justify-between gap-2 text-xs px-2.5 py-1.5 rounded-xl"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            color:
                              finding.severity === 'critical'
                                ? 'var(--ailora-accent-danger)'
                                : 'var(--ailora-text-secondary)',
                          }}
                        >
                          <span>{label}</span>
                          <span
                            className="text-[11px]"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {formatDeskDate(finding.created_at, locale, timezone)}
                          </span>
                        </li>
                      );
                    })}
                    {(detail?.watch_signals ?? []).map((signal) => {
                      const label = signal.signal_type.startsWith('watch.liveness')
                        ? isEn
                          ? 'Liveness check'
                          : '运行节奏检查'
                        : signal.signal_type.startsWith('watch.progress')
                          ? isEn
                            ? 'Progress check'
                            : '进度检查'
                          : signal.signal_type.startsWith('watch.cost')
                            ? isEn
                              ? 'Budget check'
                              : '费用检查'
                            : signal.signal_type.startsWith('watch.acceptance')
                              ? isEn
                                ? 'Acceptance check'
                                : '验收检查'
                              : isEn
                                ? 'Read-only signal'
                                : '只读观察记录';
                      const statusLabel =
                        signal.status === 'done'
                          ? isEn
                            ? 'recorded'
                            : '已记录'
                          : signal.status === 'pending'
                            ? isEn
                              ? 'queued'
                              : '待处理'
                            : signal.status === 'failed'
                              ? isEn
                                ? 'not recorded'
                                : '未完成'
                              : isEn
                                ? 'recorded'
                                : '已记录';
                      return (
                        <li
                          key={signal.id}
                          className="flex items-center justify-between gap-2 text-xs px-2.5 py-1.5 rounded-xl"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            color: 'var(--ailora-text-secondary)',
                          }}
                        >
                          <span>
                            {label} · {statusLabel}
                          </span>
                          <span
                            className="text-[11px]"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {formatDeskDate(signal.created_at, locale, timezone)}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}

              {selectedPlanStep ? (
                <div className="space-y-2 pt-2">
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {isEn
                      ? `Records (${selectedPlanEvidence.length})`
                      : `过程记录（${selectedPlanEvidence.length}）`}
                  </div>
                  {selectedPlanEvidence.length === 0 ? (
                    <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                      {isEn
                        ? 'No detailed records for this step yet.'
                        : '这一步还没有留下详细记录。'}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {selectedPlanEvidence.map((ev) => (
                        <EvidenceRow
                          key={ev.id}
                          evidence={ev}
                          locale={locale}
                          displayName={displayName}
                        />
                      ))}
                    </div>
                  )}
                </div>
              ) : null}

              {selectedEvidence ? (
                <div className="space-y-2 pt-2">
                  <EvidenceRow
                    evidence={selectedEvidence}
                    locale={locale}
                    displayName={displayName}
                  />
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
                    {isEn ? 'Deliverables' : '产出成果'}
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
            </section>
          </div>
        </div>
      ) : (
        <div className="flex flex-col h-full min-h-0">
          <div
            className="flex items-center justify-end px-6 py-4 shrink-0"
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
          <div className="flex-1 min-h-0 overflow-y-auto px-6 py-5 ailora-scroll">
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

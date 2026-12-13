import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, FileText, LayoutGrid, Loader2, Square, X } from 'lucide-react';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import type {
  LocaleCode,
  RunDeliverableLink,
  RunDetailPayload,
  RunStepRecord,
} from '../lib/types.js';

export interface FootprintDetailDialogProps {
  readonly open: boolean;
  readonly detail: RunDetailPayload | null;
  readonly displayName: string;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly onClose: () => void;
  readonly onStopRun: (runId: string) => void;
  readonly onOpenLibraryItem?: ((libraryItemId: string) => void) | undefined;
  readonly onOpenBoard?: ((boardId: string) => void) | undefined;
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
        <Loader2 size={11} className="animate-spin" aria-hidden="true" />
      </span>
    );
  }
  if (status === 'failed' || status === 'interrupted') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{
          background: 'rgba(179, 69, 59, 0.14)',
          color: 'var(--ailora-accent-danger)',
        }}
      >
        <AlertCircle size={11} aria-hidden="true" />
      </span>
    );
  }
  if (status === 'pending') {
    return (
      <span
        className="inline-flex h-5 w-5 items-center justify-center rounded-full shrink-0"
        style={{
          background: 'var(--ailora-surface-paper)',
        }}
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
        <Check size={11} strokeWidth={2.5} aria-hidden="true" />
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
      <Check size={10} strokeWidth={2.2} aria-hidden="true" />
    </span>
  );
}

export function FootprintDetailDialog({
  open,
  detail,
  displayName,
  copy,
  locale,
  timezone,
  onClose,
  onStopRun,
  onOpenLibraryItem,
  onOpenBoard,
}: FootprintDetailDialogProps) {
  const ref = useRef<HTMLDialogElement | null>(null);
  const [selectedNodeKey, setSelectedNodeKey] = useState<string>('summary');

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open && typeof el.showModal === 'function') {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  const run = detail?.run ?? null;
  const steps = detail?.steps ?? [];
  const childRuns = detail?.child_runs ?? [];
  const deliverables = detail?.deliverables ?? [];

  useEffect(() => {
    if (!run) {
      setSelectedNodeKey('summary');
      return;
    }
    const runningStep = steps.find((s) => s.status === 'running');
    if (runningStep) {
      setSelectedNodeKey(runningStep.id);
      return;
    }
    for (const child of childRuns) {
      const childRunning = child.steps.find((s) => s.status === 'running');
      if (childRunning) {
        setSelectedNodeKey(childRunning.id);
        return;
      }
    }
    setSelectedNodeKey('summary');
  }, [run?.id]);

  const isActive = run ? run.status === 'running' || run.status === 'queued' : false;

  const statusBadge = useMemo(() => {
    if (!run)
      return { label: '', bg: 'var(--ailora-surface-subtle)', fg: 'var(--ailora-text-secondary)' };
    switch (run.status) {
      case 'completed':
        return {
          label: locale === 'en-US' ? 'Completed' : '已完成',
          bg: 'rgba(61, 116, 87, 0.13)',
          fg: 'var(--ailora-accent-sage)',
        };
      case 'running':
        return {
          label: locale === 'en-US' ? 'Working' : '进行中',
          bg: 'rgba(62, 92, 118, 0.13)',
          fg: 'var(--ailora-accent-indigo)',
        };
      case 'queued':
        return {
          label: locale === 'en-US' ? 'Starting' : '准备中',
          bg: 'var(--ailora-surface-subtle)',
          fg: 'var(--ailora-text-secondary)',
        };
      case 'awaiting_approval':
        return {
          label: locale === 'en-US' ? 'Waiting for you' : '等你点个头',
          bg: 'rgba(176, 116, 40, 0.14)',
          fg: 'var(--ailora-accent-amber)',
        };
      case 'paused':
      case 'cancelled':
        return {
          label: locale === 'en-US' ? 'Paused' : '已停下',
          bg: 'var(--ailora-surface-subtle)',
          fg: 'var(--ailora-text-muted)',
        };
      case 'failed':
      case 'escalated':
      default:
        return {
          label: locale === 'en-US' ? 'Needs attention' : '中途受阻',
          bg: 'rgba(179, 69, 59, 0.13)',
          fg: 'var(--ailora-accent-danger)',
        };
    }
  }, [locale, run]);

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
      ? locale === 'en-US'
        ? `${displayName} is working quietly on this task.`
        : `${displayName} 正在台下稳步办理这件事。`
      : locale === 'en-US'
        ? 'Finished calmly.'
        : '这件事已经按约定收尾妥当。');

  const allStepMap = useMemo(() => {
    const map = new Map<string, { readonly step: RunStepRecord; readonly ownerLabel: string }>();
    for (const s of steps) {
      map.set(s.id, { step: s, ownerLabel: displayName });
    }
    for (const child of childRuns) {
      for (const cs of child.steps) {
        map.set(cs.id, { step: cs, ownerLabel: child.label });
      }
    }
    return map;
  }, [childRuns, displayName, steps]);

  const selectedEntry = selectedNodeKey === 'summary' ? undefined : allStepMap.get(selectedNodeKey);

  const rightTitle =
    selectedEntry && selectedEntry.step.capability !== 'worker.complete'
      ? selectedEntry.step.name
      : locale === 'en-US'
        ? 'Summary'
        : '摘要';

  const rightMarkdown =
    selectedEntry && selectedEntry.step.capability !== 'worker.complete'
      ? (selectedEntry.step.detail_md && selectedEntry.step.detail_md.trim()) ||
        selectedEntry.step.name
      : summaryBody;

  const dialogProps: Record<string, unknown> = { closedby: 'any' };

  const handleOpenDeliverable = (d: RunDeliverableLink) => {
    if (d.board_id && onOpenBoard) {
      onOpenBoard(d.board_id);
      return;
    }
    onOpenLibraryItem?.(d.id);
  };

  return (
    <dialog
      ref={ref}
      aria-label={run?.title ?? copy.companionTabTracks}
      className="ailora-dialog ailora-dialog-footprint"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => handleDialogBackdropDismiss(ref.current, e, onClose)}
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
              <div className="flex items-center gap-2">
                <span
                  className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                  style={{ background: statusBadge.bg, color: statusBadge.fg }}
                >
                  {isActive ? (
                    <Loader2 size={10} className="animate-spin" aria-hidden="true" />
                  ) : null}
                  {statusBadge.label}
                </span>
                <span className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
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
                  <Square size={11} aria-hidden="true" />
                  {copy.composerStop}
                </button>
              ) : null}
              <button
                type="button"
                onClick={onClose}
                aria-label={copy.closeLabel}
                className="icon-btn min-w-[36px] min-h-[36px]"
              >
                <X size={17} aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Two-column body */}
          <div className="flex-1 min-h-0 flex flex-col md:flex-row">
            {/* Left timeline */}
            <aside
              className="w-full md:w-[292px] max-h-[220px] md:max-h-none shrink-0 overflow-y-auto px-4 py-3.5 ailora-scroll border-b md:border-b-0 md:border-r"
              style={{
                borderColor: 'var(--ailora-border-subtle)',
                background: 'var(--ailora-surface-subtle)',
              }}
            >
              <div className="space-y-1">
                {steps.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => setSelectedNodeKey('summary')}
                    className="w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer"
                    style={{
                      background:
                        selectedNodeKey === 'summary'
                          ? 'var(--ailora-surface-paper)'
                          : 'transparent',
                      color: 'var(--ailora-text-primary)',
                    }}
                  >
                    <StepTimelineIcon
                      status={isActive ? 'running' : 'succeeded'}
                      capability="worker.start"
                    />
                    <span className="truncate font-medium">
                      {locale === 'en-US' ? 'Started' : '已开始'}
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
                          selectedNodeKey === st.id ||
                          (selectedNodeKey === 'summary' && isCompleteNode);
                        return (
                          <li key={st.id}>
                            <button
                              type="button"
                              onClick={() => setSelectedNodeKey(isCompleteNode ? 'summary' : st.id)}
                              className="w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer transition-colors"
                              style={{
                                background: isSelected
                                  ? 'var(--ailora-surface-paper)'
                                  : 'transparent',
                                color: 'var(--ailora-text-primary)',
                                boxShadow: isSelected ? '0 1px 3px rgba(0, 0, 0, 0.06)' : 'none',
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

                {/* Sub-agent groups */}
                {childRuns.map((child) => (
                  <div
                    key={child.run.id}
                    className="pt-3 mt-3 space-y-1.5"
                    style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                  >
                    <div
                      className="px-2.5 text-[11px] font-medium flex items-center justify-between gap-2"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      <span>{child.label}</span>
                      {child.run.status === 'running' || child.run.status === 'queued' ? (
                        <Loader2 size={11} className="animate-spin" aria-hidden="true" />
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
                          const isSelected = selectedNodeKey === cs.id;
                          return (
                            <li key={cs.id}>
                              <button
                                type="button"
                                onClick={() => setSelectedNodeKey(cs.id)}
                                className="w-full flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs border-0 cursor-pointer transition-colors"
                                style={{
                                  background: isSelected
                                    ? 'var(--ailora-surface-paper)'
                                    : 'transparent',
                                  color: 'var(--ailora-text-primary)',
                                  boxShadow: isSelected ? '0 1px 3px rgba(0, 0, 0, 0.06)' : 'none',
                                }}
                              >
                                <StepTimelineIcon status={cs.status} capability={cs.capability} />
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
              </div>
            </aside>

            {/* Right reading detail canvas */}
            <section
              className="flex-1 min-h-0 overflow-y-auto px-6 py-5 ailora-scroll space-y-4"
              style={{ background: 'var(--ailora-surface-paper)' }}
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="ailora-serif text-base font-medium m-0">{rightTitle}</h3>
                <span className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                  {selectedEntry ? selectedEntry.ownerLabel : displayName}
                </span>
              </div>

              <div
                className="ailora-serif text-sm leading-relaxed space-y-2.5"
                style={{ color: 'var(--ailora-text-primary)' }}
              >
                {renderLiteraryMarkdown(rightMarkdown)}
              </div>

              {deliverables.length > 0 ? (
                <div
                  className="pt-4 mt-4 space-y-2"
                  style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                >
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US' ? 'Deliverables' : '产出成果'}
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
                          <LayoutGrid size={13} aria-hidden="true" />
                        ) : (
                          <FileText size={13} aria-hidden="true" />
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
      ) : null}
    </dialog>
  );
}

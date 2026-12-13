import { useEffect, useState } from 'react';
import { ArrowUp, ChevronUp, Loader2, Square } from 'lucide-react';
import type { LocaleCode, RunRecord } from '../lib/types.js';

export interface WorkerDockPillProps {
  readonly runs: readonly RunRecord[];
  readonly locale: LocaleCode;
  readonly onSteerRun: (runId: string, instruction: string) => Promise<void>;
  readonly onStopRun: (runId: string) => Promise<void>;
  readonly onInspectRun?: ((runId: string) => void) | undefined;
}

const ACTIVE_STATUSES = new Set(['queued', 'running', 'awaiting_approval', 'paused']);

function formatRunStateLabel(status: RunRecord['status'], locale: LocaleCode): string {
  if (locale === 'en-US') {
    switch (status) {
      case 'queued':
        return 'Queued';
      case 'running':
        return 'Working';
      case 'awaiting_approval':
        return 'Needs your say';
      case 'paused':
        return 'Paused';
      default:
        return status;
    }
  }
  switch (status) {
    case 'queued':
      return '排队准备中';
    case 'running':
      return '正在台下忙碌';
    case 'awaiting_approval':
      return '等你点头确认';
    case 'paused':
      return '暂歇中';
    default:
      return status;
  }
}

export function WorkerDockPill({
  runs,
  locale,
  onSteerRun,
  onStopRun,
  onInspectRun,
}: WorkerDockPillProps) {
  const activeRuns = runs.filter((r) => ACTIVE_STATUSES.has(r.status));
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (activeRuns.length === 0) {
      setOpen(false);
    }
  }, [activeRuns.length]);

  if (activeRuns.length === 0) return null;

  const lead = activeRuns[0]!;
  const pillSummary =
    locale === 'en-US'
      ? activeRuns.length === 1
        ? `Working quietly: ${lead.title}`
        : `${activeRuns.length} tasks running quietly`
      : activeRuns.length === 1
        ? `台下办理中 · ${lead.title}`
        : `台下 ${activeRuns.length} 件事并进中`;

  const handleSubmitSteer = async (runId: string) => {
    const text = (drafts[runId] ?? '').trim();
    if (!text || busyId) return;
    setBusyId(runId);
    try {
      await onSteerRun(runId, text);
      setDrafts((prev) => ({ ...prev, [runId]: '' }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="worker-dock-wrap">
      {open ? (
        <div
          className="worker-dock-popover"
          role="region"
          aria-label={locale === 'en-US' ? 'Active background tasks' : '台下进行的事项'}
        >
          <div className="flex items-center justify-between px-3 py-2 border-b border-[var(--ailora-border-subtle)]">
            <span className="ailora-serif text-xs font-medium text-[var(--ailora-text-primary)]">
              {locale === 'en-US' ? 'Quietly in progress' : '台下照拂中的事'}
            </span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="text-xs px-2 py-1 rounded-lg border-0 bg-transparent cursor-pointer text-[var(--ailora-text-secondary)]"
            >
              {locale === 'en-US' ? 'Fold' : '收起'}
            </button>
          </div>
          <div className="max-h-64 overflow-y-auto divide-y divide-[var(--ailora-border-subtle)]">
            {activeRuns.map((run) => {
              const draft = drafts[run.id] ?? '';
              const isBusy = busyId === run.id;
              return (
                <div key={run.id} className="p-3 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onInspectRun?.(run.id)}
                      className="text-left bg-transparent border-0 p-0 cursor-pointer flex-1 min-w-0"
                    >
                      <div className="ailora-serif text-sm font-medium text-[var(--ailora-text-primary)] truncate">
                        {run.title}
                      </div>
                      <div className="text-[11px] text-[var(--ailora-text-muted)] mt-0.5">
                        {formatRunStateLabel(run.status, locale)}
                        {run.current_round > 0
                          ? locale === 'en-US'
                            ? ` · Step ${run.current_round}/${run.max_rounds}`
                            : ` · 第 ${run.current_round}/${run.max_rounds} 步`
                          : ''}
                      </div>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-label={locale === 'en-US' ? 'Stop task' : '停下这项'}
                      onClick={() => {
                        setBusyId(run.id);
                        void onStopRun(run.id).finally(() => setBusyId(null));
                      }}
                      className="ailora-hit shrink-0 inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs border border-[var(--ailora-border-strong)] bg-[var(--ailora-surface-paper)] text-[var(--ailora-text-secondary)] cursor-pointer disabled:opacity-45"
                    >
                      <Square size={11} aria-hidden="true" />
                      <span>{locale === 'en-US' ? 'Stop' : '停下'}</span>
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={draft}
                      onChange={(e) => setDrafts((prev) => ({ ...prev, [run.id]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void handleSubmitSteer(run.id);
                        }
                      }}
                      placeholder={locale === 'en-US' ? 'Add a mid-way note…' : '顺手补充一句要求…'}
                      className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-xs border border-[var(--ailora-border-subtle)] bg-[var(--ailora-surface-canvas)] text-[var(--ailora-text-primary)] outline-none"
                    />
                    <button
                      type="button"
                      disabled={!draft.trim() || isBusy}
                      aria-label={locale === 'en-US' ? 'Send note to task' : '递给台下'}
                      onClick={() => void handleSubmitSteer(run.id)}
                      className="ailora-hit shrink-0 rounded-xl px-2.5 py-1.5 text-xs border-0 cursor-pointer disabled:opacity-40"
                      style={{
                        background: 'var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal-ink)',
                      }}
                    >
                      {isBusy ? (
                        <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <ArrowUp size={13} aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="worker-dock-pill"
      >
        <span className="worker-dock-dot" aria-hidden="true" />
        <span className="truncate max-w-[260px] sm:max-w-[360px]">{pillSummary}</span>
        <ChevronUp
          size={13}
          aria-hidden="true"
          style={{
            transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 160ms ease-out',
          }}
        />
      </button>
    </div>
  );
}

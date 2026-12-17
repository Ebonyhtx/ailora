import { useEffect, useMemo, useState } from 'react';
import { Clock, WarningCircle as AlertCircle } from '@phosphor-icons/react';
import type { CopyBundle } from '../lib/i18n.js';
import { formatCountdown, formatLongPendingHint, formatWaitElapsed } from '../lib/request-queue.js';
import { selectActiveRuns } from '../lib/active-runs.js';
import type { LocaleCode, RequestEntry, RunRecord } from '../lib/types.js';

export interface ActiveRunsBoardProps {
  readonly runs: readonly RunRecord[];
  readonly requests: readonly RequestEntry[];
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly onInspectRun: (runId: string) => void;
  readonly nowMs?: number | undefined;
}

function statusLabel(status: RunRecord['status'], isEn: boolean): string {
  switch (status) {
    case 'awaiting_user':
    case 'awaiting_approval':
      return isEn ? 'Waiting' : '等待中';
    case 'paused':
      return isEn ? 'Paused' : '已暂停';
    case 'interrupted':
      return isEn ? 'Interrupted' : '已中断';
    case 'failed':
      return isEn ? 'Needs a look' : '没做成';
    case 'running':
      return isEn ? 'Working' : '正在做';
    case 'queued':
      return isEn ? 'Queued' : '排队中';
    default:
      return status;
  }
}

function subtitleForRun(run: RunRecord, locale: LocaleCode): string {
  const isEn = locale === 'en-US';
  const raw = (run.summary_md || run.active_step_name || '')
    .replace(/[#*`>_~[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (run.has_plan && run.plan && run.plan.total > 0) {
    const prefix = `${run.plan.done}/${run.plan.total}`;
    const current = run.plan.current_step_title || raw;
    return current ? `${prefix} · ${current}` : prefix;
  }
  if (raw) return raw.slice(0, 96);
  return isEn ? 'No step summary yet.' : '还在准备第一步。';
}

export function ActiveRunsBoard({
  runs,
  requests,
  locale,
  onInspectRun,
  nowMs,
}: ActiveRunsBoardProps) {
  const isEn = locale === 'en-US';
  const [clock, setClock] = useState<number>(() => nowMs ?? Date.now());
  useEffect(() => {
    if (nowMs !== undefined) return;
    const id = window.setInterval(() => setClock(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [nowMs]);
  const currentNow = nowMs ?? clock;
  const entries = useMemo(
    () => selectActiveRuns(runs, requests, currentNow),
    [currentNow, requests, runs],
  );
  if (entries.length === 0) return null;
  return (
    <section className="active-runs-board space-y-2" data-section="active">
      <div className="text-xs font-medium px-1" style={{ color: 'var(--ailora-text-muted)' }}>
        {isEn ? 'In progress' : '进行中'}
      </div>
      <ul className="space-y-1.5 list-none p-0 m-0">
        {entries.map((entry) => {
          const { run, pendingRequests, expiredWaitingRequests } = entry;
          const waiting = entry.priority === 0;
          const stuck = entry.priority === 1;
          const pending = pendingRequests[0] ?? null;
          const pendingExpiresMs = pending?.expires_at ? Date.parse(pending.expires_at) : null;
          const urgent =
            pendingExpiresMs !== null &&
            Number.isFinite(pendingExpiresMs) &&
            pendingExpiresMs > currentNow &&
            pendingExpiresMs - currentNow <= 2 * 60 * 1000;
          const waitElapsed = pending
            ? formatWaitElapsed(pending.created_at, currentNow, locale)
            : null;
          const longPendingHint =
            waiting && pending
              ? formatLongPendingHint(pending.created_at, currentNow, locale)
              : null;
          const hasExpiredApproval =
            waiting && pendingRequests.length === 0 && expiredWaitingRequests.length > 0;
          const elapsed = formatWaitElapsed(run.created_at, currentNow, locale);
          return (
            <li key={run.id}>
              <button
                type="button"
                onClick={() => onInspectRun(run.id)}
                className="active-run-card w-full text-left flex items-start gap-2.5 rounded-xl px-3 py-2.5 text-xs border-0 cursor-pointer"
                data-run-id={run.id}
                data-status={run.status}
                data-progress={
                  waiting ? 'awaiting_user' : run.status === 'running' ? 'working' : undefined
                }
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <span
                  className="active-run-dot shrink-0 mt-1"
                  data-kind={
                    waiting
                      ? 'waiting'
                      : stuck
                        ? 'stuck'
                        : run.status === 'running'
                          ? 'running'
                          : 'queued'
                  }
                  aria-hidden="true"
                >
                  {waiting ? (
                    <Clock size={16} />
                  ) : stuck ? (
                    <AlertCircle size={16} />
                  ) : (
                    <span className="active-run-pip" />
                  )}
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span className="block truncate font-medium">{run.title}</span>
                    {waiting ? (
                      <span className="active-run-badge" data-waiting="true">
                        {isEn ? 'Waiting for you' : '等你确认'}
                      </span>
                    ) : null}
                    {run.brief_pending_ack ? (
                      <span
                        className="active-run-badge"
                        data-brief-pending="true"
                        data-testid="active-run-brief-pending"
                      >
                        {isEn ? 'Change pending' : '变更待确认'}
                      </span>
                    ) : null}
                  </span>
                  <span
                    className="block truncate text-xs"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {subtitleForRun(run, locale)}
                  </span>
                  <span
                    className="flex items-center gap-2 flex-wrap text-[11px]"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    <span>{statusLabel(run.status, isEn)}</span>
                    {elapsed ? (
                      <span>{isEn ? `started ${elapsed} ago` : `已开始 ${elapsed}`}</span>
                    ) : null}
                    {pending ? (
                      <span data-testid="active-run-waiting">
                        {waiting
                          ? isEn
                            ? `waiting for you ${waitElapsed}`
                            : `已等你 ${waitElapsed}`
                          : null}
                        {pendingRequests.length > 1
                          ? isEn
                            ? ` · ${pendingRequests.length} items`
                            : ` · 共 ${pendingRequests.length} 项`
                          : ''}
                      </span>
                    ) : null}
                    {urgent && pendingExpiresMs !== null ? (
                      <span className="cp-wait-hint" data-urgent="true">
                        {isEn
                          ? `expires in ${formatCountdown(pendingExpiresMs - currentNow)}`
                          : `即将过期 ${formatCountdown(pendingExpiresMs - currentNow)}`}
                      </span>
                    ) : null}
                    {longPendingHint ? (
                      <span className="cp-wait-hint" data-testid="active-run-long-pending">
                        {longPendingHint}
                      </span>
                    ) : null}
                    {hasExpiredApproval ? (
                      <span>
                        {expiredWaitingRequests.some((r) => r.dismissed_at)
                          ? isEn
                            ? 'confirmation ignored'
                            : '确认已忽略'
                          : isEn
                            ? 'confirmation expired'
                            : '确认已过期'}
                      </span>
                    ) : null}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default ActiveRunsBoard;

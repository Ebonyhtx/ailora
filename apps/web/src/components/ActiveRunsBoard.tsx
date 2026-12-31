import { useEffect, useMemo, useState } from 'react';
import { stripInlineMarkdownForPlainTitle } from '@ailora/protocol';
import { AnimatedClock as Clock, AnimatedBadgeAlert as AlertCircle } from './motion/icons/index.js';

import type { CopyBundle } from '../lib/i18n.js';
import { formatCountdown, formatLongPendingHint } from '../lib/request-queue.js';
import { selectActiveRuns } from '../lib/active-runs.js';
import { AgentRelay, type RelayNodeItem } from './reactbits/AgentRelay.js';
import { StatusMark } from './reactbits/StatusMark.js';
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

function subtitleForRun(run: RunRecord, copy: CopyBundle): string {
  const errSummary = (run.error_summary || '').trim();
  if (errSummary) return errSummary.slice(0, 96);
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
  if (run.status === 'paused') {
    return copy.footprint.pausedSummary;
  }
  if (run.status === 'interrupted') {
    return copy.footprint.interruptedSummary;
  }
  return copy.common.activeNoStepSummary;
}

export function ActiveRunsBoard({
  runs,
  requests,
  copy,
  locale,
  onInspectRun,
  nowMs,
}: ActiveRunsBoardProps) {
  const [clock, setClock] = useState<number>(() => nowMs ?? Date.now());
  useEffect(() => {
    if (nowMs !== undefined) return;
    const id = window.setInterval(() => setClock(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [nowMs]);
  const currentNow = nowMs ?? clock;
  const entries = useMemo(() => selectActiveRuns(runs, requests), [requests, runs]);
  if (entries.length === 0) return null;

  const relayItems: RelayNodeItem[] = entries.map((entry) => {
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
    const longPendingHint =
      waiting && pending ? formatLongPendingHint(pending.created_at, currentNow, locale) : null;
    const hasExpiredApproval =
      waiting && pendingRequests.length === 0 && expiredWaitingRequests.length > 0;
    const stopped = run.status === 'interrupted' || stuck;
    const templateLabel = run.template ? formatTemplateLabel(run.template, copy) : null;
    const laneLabel = run.lane ? copy.footprint.laneLabels[run.lane] : null;
    const showLaneTag = Boolean(laneLabel && (run.lane === 'cron' || Boolean(run.template)));
    const errorSummary = (run.error_summary || '').trim();
    const kind = waiting
      ? 'waiting'
      : stuck
        ? 'stuck'
        : run.status === 'running'
          ? 'running'
          : 'queued';

    return {
      id: run.id,
      title: stripInlineMarkdownForPlainTitle(run.title),
      subtitle: subtitleForRun(run, copy),
      status: kind,
      dataRunId: run.id,
      dataStatus: run.status,
      dataProgress: waiting ? 'awaiting_user' : run.status === 'running' ? 'working' : undefined,
      onClick: () => onInspectRun(run.id),
      icon: waiting ? (
        <Clock size={15} />
      ) : stuck ? (
        <AlertCircle size={15} />
      ) : (
        <StatusMark status={run.status === 'running' ? 'running' : 'pending'} size={15} />
      ),
      badge: waiting ? (
        <span className="active-run-badge" data-waiting="true">
          {copy.common.activeWaitingForYou}
        </span>
      ) : stopped ? (
        <span
          className="active-run-badge"
          data-stopped-here="true"
          data-testid="active-run-stopped-here"
        >
          {copy.common.activeStoppedHere}
        </span>
      ) : run.brief_pending_ack ? (
        <span
          className="active-run-badge"
          data-brief-pending="true"
          data-testid="active-run-brief-pending"
        >
          {copy.common.activeChangePending}
        </span>
      ) : null,
      meta:
        templateLabel ||
        showLaneTag ||
        errorSummary ||
        urgent ||
        longPendingHint ||
        hasExpiredApproval ||
        pendingRequests.length > 1 ? (
          <>
            {templateLabel ? (
              <span
                className="active-run-badge"
                data-template={run.template ?? undefined}
                data-testid="active-run-template"
              >
                {templateLabel}
              </span>
            ) : null}
            {showLaneTag && laneLabel ? (
              <span className="active-run-badge" data-lane={run.lane} data-testid="active-run-lane">
                {laneLabel}
              </span>
            ) : null}
            {errorSummary ? (
              <span
                className="truncate max-w-full"
                data-testid="active-run-error-summary"
                style={{ color: 'var(--ailora-accent-danger)' }}
              >
                {errorSummary}
              </span>
            ) : null}
            {pendingRequests.length > 1 ? (
              <span data-testid="active-run-waiting">
                {copy.common.activeMoreItemsTemplate.replace(
                  '{count}',
                  String(pendingRequests.length),
                )}
              </span>
            ) : null}
            {urgent && pendingExpiresMs !== null ? (
              <span className="cp-wait-hint" data-urgent="true">
                {copy.common.activeExpiresInTemplate.replace(
                  '{time}',
                  formatCountdown(pendingExpiresMs - currentNow),
                )}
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
                  ? copy.common.activeConfirmationIgnored
                  : copy.common.activeConfirmationExpired}
              </span>
            ) : null}
          </>
        ) : undefined,
    };
  });

  const allWaiting = entries.every((entry) => entry.priority === 0);

  return (
    <section className="active-runs-board space-y-2" data-section="active">
      <div className="text-xs font-medium px-1" style={{ color: 'var(--ailora-text-muted)' }}>
        {copy.common.activeBoardInProgress}
      </div>
      <AgentRelay
        hubLabel="Ailora"
        hubIcon={
          <img
            src={
              allWaiting
                ? '/assets/companion/chibi-tea.webp'
                : '/assets/companion/chibi-thinking.webp'
            }
            alt=""
            width={34}
            height={34}
            decoding="async"
            aria-hidden="true"
            className="ailora-ink-cutout size-[34px] object-contain"
          />
        }
        items={relayItems}
      />
    </section>
  );
}

export default ActiveRunsBoard;

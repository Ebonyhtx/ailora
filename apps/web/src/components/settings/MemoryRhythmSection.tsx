import { useEffect, useRef, useState } from 'react';
import { AnimatedRefreshCw as RefreshCw } from '../motion/icons/index.js';
import { Switch } from '../ui/Switch.js';
import { formatLocalizedError } from '../../lib/errors.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import { ailoraApi } from '../../lib/api.js';
import { formatDeskDate } from '../../lib/i18n.js';
import type { LocaleCode, ThreadContextStatus, UiPrefs } from '../../lib/types.js';
import { SettingsConfirmDialog } from './SettingsConfirmDialog.js';

export interface MemoryRhythmSectionProps {
  readonly copy: SettingsCopyBundle;
  readonly locale: LocaleCode;
  readonly memoryPaused: boolean;
  readonly onToggleMemoryPaused: (paused: boolean) => Promise<void>;
  readonly uiPrefs: UiPrefs;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => Promise<void>;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
  readonly contextThreadId?: string | undefined;
  readonly contextThreadTitle?: string | undefined;
  readonly contextThreadKind?: 'main' | 'branch' | undefined;
  readonly timezone?: string | undefined;
  readonly isActive?: boolean | undefined;
}

function safeNonNegativeTokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function formatTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 10_000) {
    return `${(safe / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(1)}k`;
  }
  return String(safe);
}

function formatRatioPercent(ratio: number): string {
  const pct = Math.max(0, Math.round(ratio * 1000) / 10);
  return pct.toFixed(pct >= 10 || Number.isInteger(pct) ? 0 : 1);
}

type PendingToggle =
  | { readonly kind: 'familiar'; readonly nextValue: boolean }
  | { readonly kind: 'memoryPause'; readonly nextValue: boolean }
  | { readonly kind: 'proactiveReminders'; readonly nextValue: boolean }
  | { readonly kind: 'heartbeat'; readonly nextValue: boolean };

export function MemoryRhythmSection({
  copy,
  locale,
  memoryPaused,
  onToggleMemoryPaused,
  uiPrefs,
  onPatchUiPrefs,
  onNotify,
  contextThreadId = 'thread_main',
  contextThreadTitle,
  contextThreadKind = contextThreadId === 'thread_main' ? 'main' : 'branch',
  timezone = '',
  isActive = true,
}: MemoryRhythmSectionProps) {
  const [pendingToggle, setPendingToggle] = useState<PendingToggle | null>(null);
  const [contextStatus, setContextStatus] = useState<ThreadContextStatus | null>(null);
  const [contextError, setContextError] = useState(false);
  const [contextLoading, setContextLoading] = useState(true);
  const [contextReloadSeq, setContextReloadSeq] = useState(0);
  const prevActiveRef = useRef(isActive);

  useEffect(() => {
    const justBecameActive = isActive && !prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (justBecameActive) {
      setContextReloadSeq((n) => n + 1);
    }
  }, [isActive]);

  useEffect(() => {
    let cancelled = false;
    setContextLoading(true);
    setContextError(false);
    setContextStatus((prev) => (prev && prev.thread_id === contextThreadId ? prev : null));
    void ailoraApi
      .getThreadContextStatus(contextThreadId)
      .then((res) => {
        if (cancelled) return;
        if (res && typeof res === 'object' && typeof res.level === 'string') {
          setContextStatus({ ...res, thread_id: res.thread_id || contextThreadId });
          setContextError(false);
        } else {
          setContextStatus(null);
          setContextError(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setContextStatus(null);
          setContextError(true);
        }
      })
      .finally(() => {
        if (!cancelled) setContextLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [contextThreadId, contextReloadSeq]);

  const confirmCopy = (() => {
    if (!pendingToggle) return null;
    if (pendingToggle.kind === 'familiar') {
      if (pendingToggle.nextValue) {
        return {
          title: copy.models.familiarOnTitle,
          body: copy.models.familiarOnBody,
          confirmLabel: copy.models.familiarOnConfirm,
        };
      }
      return {
        title: copy.models.familiarOffTitle,
        body: copy.models.familiarOffBody,
        confirmLabel: copy.models.familiarOffConfirm,
      };
    }
    if (pendingToggle.kind === 'memoryPause') {
      if (pendingToggle.nextValue) {
        return {
          title: copy.models.memoryPauseOnTitle,
          body: copy.models.memoryPauseOnBody,
          confirmLabel: copy.models.memoryPauseOnConfirm,
        };
      }
      return {
        title: copy.models.memoryResumeTitle,
        body: copy.models.memoryResumeBody,
        confirmLabel: copy.models.memoryResumeConfirm,
      };
    }
    if (pendingToggle.kind === 'proactiveReminders') {
      if (pendingToggle.nextValue) {
        return {
          title: copy.models.proactiveOnTitle,
          body: copy.models.proactiveOnBody,
          confirmLabel: copy.models.proactiveOnConfirm,
        };
      }
      return {
        title: copy.models.proactiveOffTitle,
        body: copy.models.proactiveOffBody,
        confirmLabel: copy.models.proactiveOffConfirm,
      };
    }
    if (pendingToggle.kind === 'heartbeat') {
      if (pendingToggle.nextValue) {
        return {
          title: copy.models.heartbeatOnTitle,
          body: copy.models.heartbeatOnBody,
          confirmLabel: copy.models.heartbeatOnConfirm,
        };
      }
      return {
        title: copy.models.heartbeatOffTitle,
        body: copy.models.heartbeatOffBody,
        confirmLabel: copy.models.heartbeatOffConfirm,
      };
    }
    return null;
  })();

  const confirmPendingToggle = () => {
    const toggle = pendingToggle;
    if (!toggle) return;
    setPendingToggle(null);
    const task =
      toggle.kind === 'familiar'
        ? onPatchUiPrefs({ auto_approve_personality_edits: toggle.nextValue })
        : toggle.kind === 'memoryPause'
          ? onToggleMemoryPaused(toggle.nextValue)
          : toggle.kind === 'proactiveReminders'
            ? onPatchUiPrefs({ proactive_reminders_enabled: toggle.nextValue })
            : onPatchUiPrefs({ heartbeat_enabled: toggle.nextValue });
    void Promise.resolve(task).catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
  };

  return (
    <div className="settings-pane">
      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{copy.models.memoryCardEyebrow}</div>
            <h4 className="settings-card-title">{copy.models.memoryCardTitle}</h4>
          </div>
        </div>

        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.models.familiarRowTitle}</div>
              <div className="settings-row-desc">{copy.models.familiarRowDesc}</div>
            </div>
            <Switch
              checked={uiPrefs.auto_approve_personality_edits}
              onCheckedChange={(next) => setPendingToggle({ kind: 'familiar', nextValue: next })}
              ariaLabel={copy.models.familiarSwitchAria}
            />
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.memoryPauseTitle}</div>
              <div className="settings-row-desc">{copy.models.memoryPauseRowDesc}</div>
            </div>
            <Switch
              checked={memoryPaused}
              onCheckedChange={(next) => setPendingToggle({ kind: 'memoryPause', nextValue: next })}
              ariaLabel={copy.memoryPauseTitle}
            />
          </div>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{copy.models.proactiveCardEyebrow}</div>
            <h4 className="settings-card-title">{copy.models.proactiveCardTitle}</h4>
          </div>
        </div>

        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.models.proactiveRemindersTitle}</div>
              <div className="settings-row-desc">{copy.models.proactiveRemindersDesc}</div>
            </div>
            <Switch
              checked={uiPrefs.proactive_reminders_enabled}
              onCheckedChange={(next) =>
                setPendingToggle({ kind: 'proactiveReminders', nextValue: next })
              }
              ariaLabel={copy.models.proactiveRemindersTitle}
            />
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.heartbeatTitle}</div>
              <div className="settings-row-desc">{copy.heartbeatDesc}</div>
            </div>
            <Switch
              checked={uiPrefs.heartbeat_enabled}
              onCheckedChange={(next) => setPendingToggle({ kind: 'heartbeat', nextValue: next })}
              ariaLabel={copy.heartbeatTitle}
            />
          </div>
        </div>
      </section>

      <section className="settings-card space-y-3" data-testid="memory-context-status">
        <div className="settings-card-head settings-context-card-head">
          <div className="min-w-0">
            <div className="settings-eyebrow">{copy.models.contextStatusEyebrow}</div>
            <h4 className="settings-card-title">{copy.models.contextStatusTitle}</h4>
            <p className="settings-card-desc">{copy.models.contextStatusDesc}</p>
          </div>
          <button
            type="button"
            className="settings-icon-btn shrink-0"
            aria-label={copy.models.contextStatusRefreshAria}
            disabled={contextLoading}
            onClick={() => setContextReloadSeq((n) => n + 1)}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </div>

        {contextStatus && contextStatus.thread_id === contextThreadId ? (
          (() => {
            const budget = contextStatus.budget;
            const rawWindow = budget?.contextWindowTokens;
            const windowTokens =
              typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
                ? rawWindow
                : 128_000;
            const usedTokens = safeNonNegativeTokens(budget?.totalTokens);
            const rawHighWater = budget?.highWaterTokens;
            const highWaterTokens =
              typeof rawHighWater === 'number' && Number.isFinite(rawHighWater) && rawHighWater > 0
                ? rawHighWater
                : windowTokens * 0.75;
            const highWaterPct = Math.min(
              100,
              Math.max(1, Math.round((highWaterTokens / windowTokens) * 100)),
            );
            const usedPct = formatRatioPercent(usedTokens / windowTokens);
            const barDenominator = Math.max(windowTokens, usedTokens);
            const highWaterMarkerLeftPct = Math.min(
              98,
              Math.max(2, Math.round((highWaterTokens / barDenominator) * 1000) / 10),
            );
            const systemTokens =
              safeNonNegativeTokens(budget?.frozenPrefixTokens) +
              safeNonNegativeTokens(budget?.directContractTokens);
            const toolTokens = safeNonNegativeTokens(budget?.toolSchemaTokens);
            const memoryTokens =
              safeNonNegativeTokens(budget?.pinnedFactTokens) +
              safeNonNegativeTokens(budget?.recalledClaimTokens) +
              safeNonNegativeTokens(budget?.memoryUpdateTokens) +
              safeNonNegativeTokens(budget?.episodeTokens);
            const historyTokens = safeNonNegativeTokens(budget?.historyMessageTokens);
            const attachmentTokens =
              safeNonNegativeTokens(budget?.attachmentTokens) +
              safeNonNegativeTokens(budget?.currentUserTokens);
            const remainingTokens = Math.max(0, windowTokens - usedTokens);

            const segments = [
              {
                key: 'system',
                label: copy.models.contextStatusParts.system,
                tokens: systemTokens,
                color: 'var(--ailora-text-primary)',
              },
              {
                key: 'tools',
                label: copy.models.contextStatusParts.tools,
                tokens: toolTokens,
                color: 'var(--ailora-accent-amber)',
              },
              {
                key: 'memory',
                label: copy.models.contextStatusParts.memory,
                tokens: memoryTokens,
                color: 'var(--ailora-accent-sage)',
              },
              {
                key: 'history',
                label: copy.models.contextStatusParts.history,
                tokens: historyTokens,
                color: 'var(--ailora-accent-seal)',
              },
              {
                key: 'attachments',
                label: copy.models.contextStatusParts.attachments,
                tokens: attachmentTokens,
                color: 'var(--ailora-text-muted)',
              },
            ] as const;

            const threadKindLabel =
              contextThreadKind === 'branch'
                ? copy.models.contextStatusThreadBranch
                : copy.models.contextStatusThreadMain;
            const threadLabel = contextThreadTitle?.trim()
              ? `${threadKindLabel} · ${contextThreadTitle.trim()}`
              : threadKindLabel;
            const usageSummary = copy.models.contextStatusUsageTemplate
              .replace('{used}', formatTokenCount(usedTokens))
              .replace('{window}', formatTokenCount(windowTokens))
              .replace('{percent}', usedPct);
            const barAria = copy.models.contextStatusBarAriaTemplate
              .replace('{used}', formatTokenCount(usedTokens))
              .replace('{window}', formatTokenCount(windowTokens))
              .replace('{percent}', usedPct);
            const highWaterHint = copy.models.contextStatusHighWaterHintTemplate.replace(
              '{percent}',
              String(highWaterPct),
            );

            return (
              <div className="space-y-3">
                <div className="settings-context-head">
                  <div className="settings-context-thread-meta">
                    <span
                      className="settings-context-thread-pill"
                      data-testid="context-active-thread"
                      title={threadLabel}
                    >
                      {threadLabel}
                    </span>
                    {budget ? (
                      <span className="settings-context-total" data-testid="context-usage-summary">
                        {usageSummary}
                      </span>
                    ) : null}
                  </div>
                  <span
                    className="rounded-full px-2.5 py-1 text-xs font-medium shrink-0"
                    data-context-level={contextStatus.level}
                    style={{
                      background:
                        contextStatus.level === 'crowded'
                          ? 'color-mix(in srgb, var(--ailora-accent-amber) 18%, var(--ailora-surface-paper))'
                          : contextStatus.level === 'normal'
                            ? 'var(--ailora-surface-subtle)'
                            : 'color-mix(in srgb, var(--ailora-accent-sage) 16%, var(--ailora-surface-paper))',
                      color:
                        contextStatus.level === 'crowded'
                          ? 'var(--ailora-accent-amber)'
                          : 'var(--ailora-text-secondary)',
                    }}
                  >
                    {copy.models.contextStatusLevels[contextStatus.level]}
                  </span>
                </div>

                {budget ? (
                  <>
                    <div className="settings-context-bar-wrap">
                      <div
                        className="settings-context-bar-track"
                        role="img"
                        aria-label={barAria}
                        data-testid="context-budget-bar"
                      >
                        {segments.map((seg) => {
                          if (seg.tokens <= 0) return null;
                          const widthPct = (seg.tokens / barDenominator) * 100;
                          return (
                            <span
                              key={seg.key}
                              className="settings-context-bar-segment"
                              data-segment={seg.key}
                              title={`${seg.label}: ${formatTokenCount(seg.tokens)} (${formatRatioPercent(seg.tokens / windowTokens)}%)`}
                              style={{
                                width: `${Math.max(widthPct, 0.6)}%`,
                                background: seg.color,
                              }}
                            />
                          );
                        })}
                      </div>
                      <span
                        className="settings-context-bar-marker"
                        data-testid="context-high-water-marker"
                        style={{ left: `${highWaterMarkerLeftPct}%` }}
                        title={highWaterHint}
                        aria-hidden="true"
                      />
                    </div>

                    <ul className="settings-context-legend" data-testid="context-budget-breakdown">
                      {segments.map((seg) => (
                        <li key={seg.key} className="settings-context-legend-item">
                          <span className="settings-context-legend-name">
                            <span
                              className="settings-context-legend-dot"
                              style={{ background: seg.color }}
                              aria-hidden="true"
                            />
                            <span className="truncate">{seg.label}</span>
                          </span>
                          <span className="settings-context-legend-value">
                            {formatTokenCount(seg.tokens)} ·{' '}
                            {formatRatioPercent(seg.tokens / windowTokens)}%
                          </span>
                        </li>
                      ))}
                      <li className="settings-context-legend-item">
                        <span className="settings-context-legend-name">
                          <span
                            className="settings-context-legend-dot"
                            style={{ background: 'var(--ailora-border-strong)' }}
                            aria-hidden="true"
                          />
                          <span className="truncate">
                            {copy.models.contextStatusParts.remaining}
                          </span>
                        </span>
                        <span className="settings-context-legend-value">
                          {formatTokenCount(remainingTokens)} ·{' '}
                          {formatRatioPercent(remainingTokens / windowTokens)}%
                        </span>
                      </li>
                    </ul>
                  </>
                ) : null}

                <div className="settings-context-footer">
                  <span>
                    {copy.models.contextStatusEpisodes} {contextStatus.episode_count} ·{' '}
                    {copy.models.contextStatusPinned} {contextStatus.pinned_count} ·{' '}
                    <span className="whitespace-nowrap">
                      {copy.models.contextStatusLastCompacted}{' '}
                      {contextStatus.last_compacted_at
                        ? formatDeskDate(contextStatus.last_compacted_at, locale, timezone)
                        : copy.models.contextStatusNever}
                    </span>
                  </span>
                  {budget ? <span className="whitespace-nowrap">{highWaterHint}</span> : null}
                </div>
              </div>
            );
          })()
        ) : (
          <div className="settings-row-desc">
            {contextError ? copy.models.contextStatusUnavailable : copy.models.contextStatusLoading}
          </div>
        )}
      </section>

      <SettingsConfirmDialog
        open={pendingToggle !== null}
        title={confirmCopy?.title ?? ''}
        body={confirmCopy?.body ?? ''}
        confirmLabel={confirmCopy?.confirmLabel ?? ''}
        cancelLabel={copy.cancelAction}
        onCancel={() => setPendingToggle(null)}
        onConfirm={confirmPendingToggle}
      />
    </div>
  );
}

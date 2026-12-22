import { useEffect, useState } from 'react';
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
  readonly timezone?: string | undefined;
}

type PendingToggle =
  | { readonly kind: 'familiar'; readonly nextValue: boolean }
  | { readonly kind: 'memoryPause'; readonly nextValue: boolean }
  | { readonly kind: 'proactiveReminders'; readonly nextValue: boolean }
  | { readonly kind: 'heartbeat'; readonly nextValue: boolean }
  | { readonly kind: 'autoLocalCheckpoints'; readonly nextValue: boolean };

export function MemoryRhythmSection({
  copy,
  locale,
  memoryPaused,
  onToggleMemoryPaused,
  uiPrefs,
  onPatchUiPrefs,
  onNotify,
  contextThreadId = 'thread_main',
  timezone = '',
}: MemoryRhythmSectionProps) {
  const [pendingToggle, setPendingToggle] = useState<PendingToggle | null>(null);
  const [contextStatus, setContextStatus] = useState<ThreadContextStatus | null>(null);
  const [contextError, setContextError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setContextStatus(null);
    setContextError(false);
    void ailoraApi
      .getThreadContextStatus(contextThreadId)
      .then((res) => {
        if (cancelled) return;
        if (res && typeof res === 'object' && typeof res.level === 'string') {
          setContextStatus(res);
        } else {
          setContextError(true);
        }
      })
      .catch(() => {
        if (!cancelled) setContextError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [contextThreadId]);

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
    if (pendingToggle.nextValue) {
      return {
        title: copy.models.autoCheckOnTitle,
        body: copy.models.autoCheckOnBody,
        confirmLabel: copy.models.autoCheckOnConfirm,
      };
    }
    return {
      title: copy.models.autoCheckOffTitle,
      body: copy.models.autoCheckOffBody,
      confirmLabel: copy.models.autoCheckOffConfirm,
    };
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
            : toggle.kind === 'heartbeat'
              ? onPatchUiPrefs({ heartbeat_enabled: toggle.nextValue })
              : onPatchUiPrefs({ auto_approve_local_checkpoints: toggle.nextValue });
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

      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{copy.models.autoCheckCardEyebrow}</div>
            <h4 className="settings-card-title">{copy.models.autoCheckCardTitle}</h4>
          </div>
        </div>

        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.models.autoCheckRowTitle}</div>
              <div className="settings-row-desc">{copy.models.autoCheckRowDesc}</div>
            </div>
            <Switch
              checked={uiPrefs.auto_approve_local_checkpoints}
              onCheckedChange={(next) =>
                setPendingToggle({ kind: 'autoLocalCheckpoints', nextValue: next })
              }
              ariaLabel={copy.models.autoCheckRowTitle}
            />
          </div>
        </div>
      </section>

      <section className="settings-card" data-testid="memory-context-status">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{copy.models.contextStatusEyebrow}</div>
            <h4 className="settings-card-title">{copy.models.contextStatusTitle}</h4>
            <p className="settings-card-desc">{copy.models.contextStatusDesc}</p>
          </div>
        </div>
        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.models.contextStatusLevel}</div>
              <div className="settings-row-desc">
                {contextStatus ? (
                  <>
                    {copy.models.contextStatusLevels[contextStatus.level]} ·{' '}
                    {copy.models.contextStatusEpisodes} {contextStatus.episode_count} ·{' '}
                    {copy.models.contextStatusPinned} {contextStatus.pinned_count} ·{' '}
                    {copy.models.contextStatusLastCompacted}{' '}
                    {contextStatus.last_compacted_at
                      ? formatDeskDate(contextStatus.last_compacted_at, locale, timezone)
                      : copy.models.contextStatusNever}
                  </>
                ) : contextError ? (
                  copy.models.contextStatusUnavailable
                ) : (
                  copy.models.contextStatusLoading
                )}
              </div>
            </div>
            {contextStatus ? (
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
            ) : null}
          </div>
        </div>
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

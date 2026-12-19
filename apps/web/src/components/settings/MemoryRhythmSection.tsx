import { useState } from 'react';
import { Switch } from '../ui/Switch.js';
import { formatLocalizedError } from '../../lib/errors.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import type { LocaleCode, UiPrefs } from '../../lib/types.js';
import { SettingsConfirmDialog } from './SettingsConfirmDialog.js';

export interface MemoryRhythmSectionProps {
  readonly copy: SettingsCopyBundle;
  readonly locale: LocaleCode;
  readonly memoryPaused: boolean;
  readonly onToggleMemoryPaused: (paused: boolean) => Promise<void>;
  readonly uiPrefs: UiPrefs;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => Promise<void>;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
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
}: MemoryRhythmSectionProps) {
  const [pendingToggle, setPendingToggle] = useState<PendingToggle | null>(null);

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

import { useEffect, useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { formatLocalizedError } from '../../lib/errors.js';
import type { CopyBundle } from '../../lib/i18n.js';
import type { HousekeepingReport, LocaleCode, UiPrefs } from '../../lib/types.js';
import { SettingsConfirmDialog } from './SettingsConfirmDialog.js';

export interface MemoryRhythmSectionProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly memoryPaused: boolean;
  readonly onToggleMemoryPaused: (paused: boolean) => Promise<void>;
  readonly uiPrefs: UiPrefs;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => Promise<void>;
  readonly onRunHousekeeping?: (() => Promise<HousekeepingReport>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

type PendingToggle =
  | { readonly kind: 'familiar'; readonly nextValue: boolean }
  | { readonly kind: 'memoryPause'; readonly nextValue: boolean };

export function MemoryRhythmSection({
  copy,
  locale,
  memoryPaused,
  onToggleMemoryPaused,
  uiPrefs,
  onPatchUiPrefs,
  onRunHousekeeping,
  onNotify,
}: MemoryRhythmSectionProps) {
  const isEn = locale === 'en-US';
  const [limitDraft, setLimitDraft] = useState(String(uiPrefs.max_proactive_per_day));
  const [tidying, setTidying] = useState(false);
  const [pendingToggle, setPendingToggle] = useState<PendingToggle | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  useEffect(() => {
    setLimitDraft(String(uiPrefs.max_proactive_per_day));
  }, [uiPrefs.max_proactive_per_day]);

  const applyPrefs = async (key: string, patch: Partial<UiPrefs>) => {
    if (pendingKey) return;
    setPendingKey(key);
    try {
      await onPatchUiPrefs(patch);
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setPendingKey(null);
    }
  };

  const confirmCopy = (() => {
    if (!pendingToggle) return null;
    if (pendingToggle.kind === 'familiar') {
      if (pendingToggle.nextValue) {
        return {
          title: isEn ? 'Let Ailora know you over time?' : '让她慢慢熟悉你？',
          body: isEn
            ? 'What she learns about you will be written straight into “About You”, “Temperament”, and “Self”, without a card each time.'
            : '相处里了解到的你，会直接写进「关于你」「心性」和「自述」，不再每次都递卡片确认。「记忆」照常更新。',
          confirmLabel: isEn ? 'Turn on' : '确认开启',
        };
      }
      return {
        title: isEn ? 'Pause getting to know you?' : '先停下「慢慢熟悉你」？',
        body: isEn
          ? 'Changes to “About You”, “Temperament”, or “Self” will ask with a card first. What is already written stays as it is.'
          : '关闭后，改动「关于你」「心性」或「自述」前会先递卡片等你点头。已经写下的内容都会原样留着。',
        confirmLabel: isEn ? 'Turn off' : '确认关闭',
      };
    }
    if (pendingToggle.nextValue) {
      return {
        title: isEn ? 'Pause recording new details?' : '暂缓记下新的日常细节？',
        body: isEn
          ? 'New daily details stay unrecorded for now. Existing memories and notes remain untouched.'
          : '开启后，新的日常细节先不记录；已经记住的事与手稿都会原样留着。',
        confirmLabel: isEn ? 'Turn on' : '确认开启',
      };
    }
    return {
      title: isEn ? 'Resume recording new details?' : '恢复记下新的日常细节？',
      body: isEn
        ? 'Ailora will note new daily details again. Deleting a conversation still never erases what she remembers.'
        : '关闭后，会在相处中重新记下新的日常细节；删除对话，仍然不会抹掉已经记住的事。',
      confirmLabel: isEn ? 'Turn off' : '确认关闭',
    };
  })();

  const confirmPendingToggle = () => {
    const toggle = pendingToggle;
    if (!toggle) return;
    setPendingToggle(null);
    const task =
      toggle.kind === 'familiar'
        ? onPatchUiPrefs({ auto_approve_personality_edits: toggle.nextValue })
        : onToggleMemoryPaused(toggle.nextValue);
    void Promise.resolve(task).catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
  };

  const commitProactiveLimit = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    const clamped = Number.isFinite(parsed) ? Math.max(0, Math.min(999, parsed)) : 0;
    setLimitDraft(String(clamped));
    if (clamped !== uiPrefs.max_proactive_per_day) {
      void applyPrefs('proactive', { max_proactive_per_day: clamped });
    }
  };

  return (
    <div className="settings-pane">
      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{isEn ? 'Company' : '相处'}</div>
            <h4 className="settings-card-title">{isEn ? 'Memory & familiarity' : '记忆与熟悉'}</h4>
          </div>
        </div>

        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">
                {isEn ? 'Know you over time' : '让 Ailora 慢慢熟悉你'}
              </div>
              <div className="settings-row-desc">
                {isEn
                  ? 'What she learns can settle quietly into your notes without asking each time.'
                  : '相处里了解到的你，会直接写进手稿，不必次次先问。'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={uiPrefs.auto_approve_personality_edits}
              aria-label={isEn ? 'Let Ailora get to know you' : '让 Ailora 慢慢熟悉你'}
              onClick={() =>
                setPendingToggle({
                  kind: 'familiar',
                  nextValue: !uiPrefs.auto_approve_personality_edits,
                })
              }
              className="ailora-switch"
            >
              <span className="ailora-switch-thumb" />
            </button>
          </div>

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.memoryPauseTitle}</div>
              <div className="settings-row-desc">
                {isEn
                  ? 'Stop recording new daily details. Deleting a chat never erases saved memories.'
                  : '先不记下新的日常细节；删除对话不会抹掉已经记住的事。'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={memoryPaused}
              aria-label={copy.memoryPauseTitle}
              onClick={() =>
                setPendingToggle({
                  kind: 'memoryPause',
                  nextValue: !memoryPaused,
                })
              }
              className="ailora-switch"
            >
              <span className="ailora-switch-thumb" />
            </button>
          </div>
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{isEn ? 'Quiet' : '安静'}</div>
            <h4 className="settings-card-title">
              {isEn ? 'Quiet hours & check-ins' : '静谧时段与主动提醒'}
            </h4>
          </div>
        </div>

        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? 'Quiet hours' : '夜间静谧时段'}</div>
              <div className="settings-row-desc">
                {isEn
                  ? 'Non-urgent nudges wait until morning.'
                  : '这段时间里，不紧急的事先静静放着。'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={uiPrefs.quiet_hours_enabled}
              aria-label={isEn ? 'Quiet hours' : '夜间静谧时段'}
              disabled={pendingKey === 'quiet'}
              onClick={() =>
                void applyPrefs('quiet', {
                  quiet_hours_enabled: !uiPrefs.quiet_hours_enabled,
                })
              }
              className="ailora-switch"
            >
              <span className="ailora-switch-thumb" />
            </button>
          </div>

          {uiPrefs.quiet_hours_enabled ? (
            <div className="settings-subrow">
              <label className="settings-time-field">
                <span>{isEn ? 'From' : '开始'}</span>
                <input
                  type="time"
                  value={uiPrefs.quiet_hours_start}
                  onChange={(e) => {
                    if (e.target.value) {
                      void applyPrefs('quiet-start', { quiet_hours_start: e.target.value });
                    }
                  }}
                  className="ailora-field settings-time-input"
                />
              </label>
              <span className="settings-range-dash">—</span>
              <label className="settings-time-field">
                <span>{isEn ? 'To' : '结束'}</span>
                <input
                  type="time"
                  value={uiPrefs.quiet_hours_end}
                  onChange={(e) => {
                    if (e.target.value) {
                      void applyPrefs('quiet-end', { quiet_hours_end: e.target.value });
                    }
                  }}
                  className="ailora-field settings-time-input"
                />
              </label>
            </div>
          ) : null}

          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">
                {isEn ? 'Proactive check-ins' : '每日主动提醒'}
              </div>
              <div className="settings-row-desc">
                {isEn
                  ? 'Cap how often unfinished follow-ups can be raised.'
                  : '约束一天最多主动提起几次关心与跟进；设为 0 就只等你先开口。'}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={uiPrefs.proactive_reminders_enabled}
              aria-label={isEn ? 'Proactive check-ins' : '每日主动提醒'}
              disabled={pendingKey === 'proactive-on'}
              onClick={() =>
                void applyPrefs('proactive-on', {
                  proactive_reminders_enabled: !uiPrefs.proactive_reminders_enabled,
                })
              }
              className="ailora-switch"
            >
              <span className="ailora-switch-thumb" />
            </button>
          </div>

          {uiPrefs.proactive_reminders_enabled ? (
            <div className="settings-subrow">
              <label className="settings-limit-field">
                <span>{isEn ? 'Up to' : '每天最多'}</span>
                <input
                  type="number"
                  min={0}
                  max={999}
                  value={limitDraft}
                  onChange={(e) => setLimitDraft(e.target.value)}
                  onBlur={() => commitProactiveLimit(limitDraft)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.currentTarget.blur();
                    }
                  }}
                  aria-label={isEn ? 'Daily proactive limit' : '每日最多主动提醒次数'}
                  className="ailora-field settings-limit-input"
                />
                <span style={{ color: 'var(--ailora-text-muted)' }}>
                  {isEn ? 'times a day' : '次 / 天'}
                </span>
              </label>
            </div>
          ) : null}
        </div>
      </section>

      {onRunHousekeeping ? (
        <section className="settings-card settings-row-inline">
          <div className="settings-row-copy">
            <div className="settings-row-title">{isEn ? 'Gentle tidying' : '轻整理记忆与文稿'}</div>
            <div className="settings-row-desc">
              {isEn
                ? 'Merge duplicates and sweep away stale fragments.'
                : '归并重复条目，扫去过时的零碎记录。'}
            </div>
          </div>
          <button
            type="button"
            disabled={tidying}
            onClick={() => {
              setTidying(true);
              void onRunHousekeeping()
                .then((r) =>
                  onNotify(
                    isEn
                      ? `Tidied ${r.deduplicatedClaims} duplicates, pruned ${r.prunedNoiseClaims} stale notes.`
                      : `整理好了：归并 ${r.deduplicatedClaims} 条重复，扫去 ${r.prunedNoiseClaims} 条碎片。`,
                    'info',
                  ),
                )
                .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                .finally(() => setTidying(false));
            }}
            className="settings-btn settings-btn-quiet"
          >
            {tidying ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
            <span>{isEn ? 'Tidy now' : '现在轻整理'}</span>
          </button>
        </section>
      ) : null}

      <SettingsConfirmDialog
        open={pendingToggle !== null}
        title={confirmCopy?.title ?? ''}
        body={confirmCopy?.body ?? ''}
        confirmLabel={confirmCopy?.confirmLabel ?? ''}
        onCancel={() => setPendingToggle(null)}
        onConfirm={confirmPendingToggle}
      />
    </div>
  );
}

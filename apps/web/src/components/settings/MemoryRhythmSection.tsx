import { useEffect, useRef, useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { formatLocalizedError } from '../../lib/errors.js';
import type { CopyBundle } from '../../lib/i18n.js';
import { handleDialogBackdropDismiss } from '../../lib/motion.js';
import type { HousekeepingReport, LocaleCode, UiPrefs } from '../../lib/types.js';

export interface MemoryRhythmSectionProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly memoryPaused: boolean;
  readonly onToggleMemoryPaused: (paused: boolean) => void;
  readonly uiPrefs: UiPrefs;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => void;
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
  const confirmDialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    setLimitDraft(String(uiPrefs.max_proactive_per_day));
  }, [uiPrefs.max_proactive_per_day]);

  useEffect(() => {
    const el = confirmDialogRef.current;
    if (!el) return;
    if (pendingToggle && !el.open) {
      if (typeof el.showModal === 'function') {
        el.showModal();
      } else {
        el.setAttribute('open', '');
      }
    } else if (!pendingToggle && el.open) {
      if (typeof el.close === 'function') {
        el.close();
      } else {
        el.removeAttribute('open');
      }
    }
  }, [pendingToggle]);

  const confirmCopy = (() => {
    if (!pendingToggle) return null;
    if (pendingToggle.kind === 'familiar') {
      if (pendingToggle.nextValue) {
        return {
          title: isEn ? 'Let Ailora get to know you' : '让 Ailora 慢慢熟悉你',
          body: isEn
            ? 'Once on, what she learns about you in daily company is written straight into “About You”, “Temperament”, and “Self” without a card each time. “Memory” keeps updating as usual.'
            : '开启后，相处中慢慢了解到的你，会直接写进「关于你」「心性」和「自述」，不再每次都递卡片询问。「记忆」的更新照常进行，不受影响。',
          confirmLabel: isEn ? 'Turn on' : '确认开启',
        };
      }
      return {
        title: isEn ? 'Turn off getting to know you?' : '先关掉「慢慢熟悉你」？',
        body: isEn
          ? 'Once off, changes to “About You”, “Temperament”, or “Self” come back as a card in the conversation and wait for your nod. What is already written stays as it is.'
          : '关闭后，想改动「关于你」「心性」或「自述」时，Ailora 会重新在消息里递上卡片，等你点头之后再写。已经写下的内容都会原样留着。',
        confirmLabel: isEn ? 'Turn off' : '确认关闭',
      };
    }
    if (pendingToggle.nextValue) {
      return {
        title: isEn ? 'Pause recording new details?' : '暂缓记下新的日常细节？',
        body: isEn
          ? 'Once on, Ailora stops recording new daily details for now. What she already remembers, and the words in “About You” and “Temperament”, stay untouched.'
          : '开启后，Ailora 会先停下记下新的日常细节；已经记住的事，以及「关于你」「心性」里的内容都会原样留着。',
        confirmLabel: isEn ? 'Turn on' : '确认开启',
      };
    }
    return {
      title: isEn ? 'Resume recording new details?' : '恢复记下新的日常细节？',
      body: isEn
        ? 'Once off, Ailora starts noting new daily details again. Deleting a conversation still never erases what she remembers.'
        : '关闭后，Ailora 会重新在相处里记下新的日常细节；删除一段对话，仍然不会抹掉我已经记住的事。',
      confirmLabel: isEn ? 'Turn off' : '确认关闭',
    };
  })();

  const confirmPendingToggle = () => {
    if (!pendingToggle) return;
    if (pendingToggle.kind === 'familiar') {
      onPatchUiPrefs({ auto_approve_personality_edits: pendingToggle.nextValue });
    } else {
      onToggleMemoryPaused(pendingToggle.nextValue);
    }
    setPendingToggle(null);
  };

  const commitProactiveLimit = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) {
      const clamped = Math.max(0, Math.min(999, parsed));
      setLimitDraft(String(clamped));
      onPatchUiPrefs({ max_proactive_per_day: clamped });
    }
  };

  return (
    <div className="space-y-4">
      <section
        className="rounded-2xl p-4 flex items-center justify-between gap-4"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div>
          <div className="text-sm font-medium">
            {isEn ? 'Let Ailora get to know you' : '让 Ailora 慢慢熟悉你'}
          </div>
          <div
            className="text-xs mt-1 leading-relaxed"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {isEn
              ? 'What she learns about you can go into “About You”, “Temperament”, and “Self” without asking each time.'
              : '相处里慢慢了解到的你，会悄悄写进「关于你」「心性」和「自述」，不用每次都先来问一声。'}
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
      </section>

      <section
        className="rounded-2xl p-4 flex items-center justify-between gap-4"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div>
          <div className="text-sm font-medium">{copy.memoryPauseTitle}</div>
          <div
            className="text-xs mt-1 leading-relaxed"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {isEn
              ? 'Pause recording new daily details. Deleting a chat never erases saved memories.'
              : '开启后不再记下新的日常细节；删除一段对话，不会抹掉我记住的事。'}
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
      </section>

      <section
        className="rounded-2xl p-4 space-y-3"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium">{isEn ? 'Quiet hours' : '夜间静谧时段'}</div>
            <div className="text-xs mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
              {isEn
                ? 'Avoid non-urgent proactive nudges while you rest.'
                : '这段时间里非紧急的事先静静放着，不主动打扰。'}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={uiPrefs.quiet_hours_enabled}
            aria-label={isEn ? 'Quiet hours' : '夜间静谧时段'}
            onClick={() => onPatchUiPrefs({ quiet_hours_enabled: !uiPrefs.quiet_hours_enabled })}
            className="ailora-switch"
          >
            <span className="ailora-switch-thumb" />
          </button>
        </div>

        {uiPrefs.quiet_hours_enabled ? (
          <div className="flex flex-wrap items-center gap-3 text-xs pt-1">
            <label className="inline-flex items-center gap-2">
              <span style={{ color: 'var(--ailora-text-secondary)' }}>
                {isEn ? 'From' : '开始'}
              </span>
              <input
                type="time"
                value={uiPrefs.quiet_hours_start}
                onChange={(e) => {
                  if (e.target.value) onPatchUiPrefs({ quiet_hours_start: e.target.value });
                }}
                className="ailora-field px-3 py-1.5 text-xs"
              />
            </label>
            <span style={{ color: 'var(--ailora-text-muted)' }}>—</span>
            <label className="inline-flex items-center gap-2">
              <span style={{ color: 'var(--ailora-text-secondary)' }}>{isEn ? 'To' : '结束'}</span>
              <input
                type="time"
                value={uiPrefs.quiet_hours_end}
                onChange={(e) => {
                  if (e.target.value) onPatchUiPrefs({ quiet_hours_end: e.target.value });
                }}
                className="ailora-field px-3 py-1.5 text-xs"
              />
            </label>
          </div>
        ) : null}
      </section>

      <section
        className="rounded-2xl p-4 space-y-3"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium">
              {isEn ? 'Proactive check-ins' : '每日主动提醒分寸'}
            </div>
            <div className="text-xs mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
              {isEn
                ? 'Cap how often Ailora brings up unfinished goals or follow-ups.'
                : '约束一天最多主动提起多少次惦记与跟进；设为 0 则只等你先开口。'}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={uiPrefs.proactive_reminders_enabled}
            aria-label={isEn ? 'Proactive check-ins' : '每日主动提醒分寸'}
            onClick={() =>
              onPatchUiPrefs({ proactive_reminders_enabled: !uiPrefs.proactive_reminders_enabled })
            }
            className="ailora-switch"
          >
            <span className="ailora-switch-thumb" />
          </button>
        </div>

        {uiPrefs.proactive_reminders_enabled ? (
          <label className="inline-flex items-center gap-2.5 text-xs">
            <span style={{ color: 'var(--ailora-text-secondary)' }}>
              {isEn ? 'Daily cap (0–999)' : '每日最多次数'}
            </span>
            <input
              type="number"
              min={0}
              max={999}
              value={limitDraft}
              onChange={(e) => {
                setLimitDraft(e.target.value);
                const n = Number.parseInt(e.target.value, 10);
                if (Number.isFinite(n) && n >= 0 && n <= 999) {
                  onPatchUiPrefs({ max_proactive_per_day: n });
                }
              }}
              onBlur={() => commitProactiveLimit(limitDraft)}
              aria-label={isEn ? 'Daily proactive limit' : '每日最多主动提醒次数'}
              className="ailora-field w-24 px-3 py-1.5 text-xs tabular-nums"
            />
            <span style={{ color: 'var(--ailora-text-muted)' }}>
              {isEn ? 'times / day' : '次 / 天'}
            </span>
          </label>
        ) : null}
      </section>

      {onRunHousekeeping ? (
        <section
          className="rounded-2xl p-4 flex items-center justify-between gap-4"
          style={{ background: 'var(--ailora-surface-elevated)' }}
        >
          <div>
            <div className="text-sm font-medium">
              {isEn ? 'Gentle Tidying' : '轻整理记忆与文稿'}
            </div>
            <div className="text-xs mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
              {isEn
                ? 'Merge duplicates and prune stale temporary fragments.'
                : '悄悄归并重复条目、扫去过时的零碎记录。'}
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
                      ? `Tidied ${r.deduplicatedClaims} duplicates, pruned ${r.prunedNoiseClaims}.`
                      : `整理好了：归并 ${r.deduplicatedClaims} 条重复、扫净 ${r.prunedNoiseClaims} 条碎片。`,
                    'info',
                  ),
                )
                .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                .finally(() => setTidying(false));
            }}
            className="ailora-hit inline-flex items-center gap-1.5 rounded-xl px-3.5 text-xs font-medium border-0 cursor-pointer shrink-0 disabled:opacity-50"
            style={{
              background: 'var(--ailora-surface-paper)',
              color: 'var(--ailora-text-primary)',
            }}
          >
            {tidying ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
            <span>{isEn ? 'Tidy now' : '现在轻整理'}</span>
          </button>
        </section>
      ) : null}

      <dialog
        ref={confirmDialogRef}
        className="ailora-dialog ailora-dialog-switch-confirm"
        aria-label={confirmCopy?.title ?? ''}
        onCancel={(e) => {
          e.preventDefault();
          setPendingToggle(null);
        }}
        onClick={(e) =>
          handleDialogBackdropDismiss(confirmDialogRef.current, e, () => setPendingToggle(null))
        }
      >
        {confirmCopy ? (
          <div className="p-5 sm:p-6">
            <h3 className="ailora-serif text-lg font-medium m-0">{confirmCopy.title}</h3>
            <p
              className="mt-2.5 mb-5 text-sm leading-relaxed"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              {confirmCopy.body}
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                className="ailora-hit rounded-xl px-4 text-sm cursor-pointer"
                style={{
                  background: 'transparent',
                  border: '1px solid var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
                onClick={() => setPendingToggle(null)}
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="button"
                className="ailora-hit rounded-xl px-4 text-sm font-medium border-0 cursor-pointer"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
                onClick={confirmPendingToggle}
              >
                {confirmCopy.confirmLabel}
              </button>
            </div>
          </div>
        ) : null}
      </dialog>
    </div>
  );
}

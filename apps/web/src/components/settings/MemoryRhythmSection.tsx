import { useEffect, useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import type { CopyBundle } from '../../lib/i18n.js';
import type { HousekeepingReport, LocaleCode, UiPrefs } from '../../lib/types.js';

export interface MemoryRhythmSectionProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly memoryPaused: boolean;
  readonly onToggleMemoryPaused: (paused: boolean) => void;
  readonly uiPrefs: UiPrefs;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => void;
  readonly onRunHousekeeping?: (() => Promise<HousekeepingReport>) | undefined;
  readonly onNotify: (msg: string) => void;
}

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

  useEffect(() => {
    setLimitDraft(String(uiPrefs.max_proactive_per_day));
  }, [uiPrefs.max_proactive_per_day]);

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
          onClick={() => onToggleMemoryPaused(!memoryPaused)}
          className="ailora-hit rounded-full px-4 text-xs font-medium border-0 cursor-pointer shrink-0"
          style={{
            background: memoryPaused ? 'var(--ailora-accent-seal)' : 'var(--ailora-surface-paper)',
            color: memoryPaused ? 'var(--ailora-accent-seal-ink)' : 'var(--ailora-text-primary)',
          }}
        >
          {memoryPaused ? (isEn ? 'Paused' : '已暂停') : isEn ? 'Active' : '记录中'}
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
            onClick={() => onPatchUiPrefs({ quiet_hours_enabled: !uiPrefs.quiet_hours_enabled })}
            className="ailora-hit rounded-full px-4 text-xs font-medium border-0 cursor-pointer shrink-0"
            style={{
              background: uiPrefs.quiet_hours_enabled
                ? 'var(--ailora-accent-sage)'
                : 'var(--ailora-surface-paper)',
              color: uiPrefs.quiet_hours_enabled
                ? 'var(--ailora-accent-seal-ink)'
                : 'var(--ailora-text-secondary)',
            }}
          >
            {uiPrefs.quiet_hours_enabled ? (isEn ? 'On' : '开启') : isEn ? 'Off' : '关闭'}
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
                className="rounded-xl px-3 py-1.5 text-xs border-0 outline-none"
                style={{ background: 'var(--ailora-surface-paper)' }}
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
                className="rounded-xl px-3 py-1.5 text-xs border-0 outline-none"
                style={{ background: 'var(--ailora-surface-paper)' }}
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
            onClick={() =>
              onPatchUiPrefs({ proactive_reminders_enabled: !uiPrefs.proactive_reminders_enabled })
            }
            className="ailora-hit rounded-full px-4 text-xs font-medium border-0 cursor-pointer shrink-0"
            style={{
              background: uiPrefs.proactive_reminders_enabled
                ? 'var(--ailora-accent-sage)'
                : 'var(--ailora-surface-paper)',
              color: uiPrefs.proactive_reminders_enabled
                ? 'var(--ailora-accent-seal-ink)'
                : 'var(--ailora-text-secondary)',
            }}
          >
            {uiPrefs.proactive_reminders_enabled ? (isEn ? 'On' : '开启') : isEn ? 'Off' : '已关'}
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
              className="w-24 rounded-xl px-3 py-1.5 text-xs border-0 outline-none tabular-nums"
              style={{ background: 'var(--ailora-surface-paper)' }}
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
                  ),
                )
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
    </div>
  );
}

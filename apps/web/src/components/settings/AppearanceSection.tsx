import type { ThemePreference } from '@ailora/design-tokens';
import { RotateCcw } from 'lucide-react';
import type { CopyBundle } from '../../lib/i18n.js';
import { THEME_OPTIONS } from '../../lib/theme.js';
import type { FontScale, LocaleCode, UiPrefs } from '../../lib/types.js';

export interface AppearanceSectionProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly nameDraft: string;
  readonly onChangeNameDraft: (name: string) => void;
  readonly onSaveDisplayName: (name: string) => Promise<void>;
  readonly themePref: ThemePreference;
  readonly onSelectTheme: (pref: ThemePreference) => void;
  readonly onSelectLocale: (locale: LocaleCode) => void;
  readonly uiPrefs: UiPrefs;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => void;
  readonly liveVideoEnabled: boolean;
  readonly onToggleLiveVideo: (enabled: boolean) => void;
  readonly isCustomAvatar: boolean;
  readonly onRestoreDefaultAvatar?: (() => Promise<void>) | undefined;
  readonly onNotify: (msg: string) => void;
}

export function AppearanceSection({
  copy,
  locale,
  nameDraft,
  onChangeNameDraft,
  onSaveDisplayName,
  themePref,
  onSelectTheme,
  onSelectLocale,
  uiPrefs,
  onPatchUiPrefs,
  liveVideoEnabled,
  onToggleLiveVideo,
  isCustomAvatar,
  onRestoreDefaultAvatar,
  onNotify,
}: AppearanceSectionProps) {
  const isEn = locale === 'en-US';

  return (
    <div className="space-y-5">
      <section className="space-y-2">
        <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
          {copy.companionNameLabel}
        </div>
        <div className="flex gap-2">
          <input
            type="text"
            value={nameDraft}
            maxLength={32}
            onChange={(e) => onChangeNameDraft(e.target.value)}
            className="flex-1 rounded-xl px-3.5 py-2 text-sm border-0 outline-none"
            style={{
              background: 'var(--ailora-surface-elevated)',
              color: 'var(--ailora-text-primary)',
            }}
          />
          <button
            type="button"
            onClick={() => {
              const trimmed = nameDraft.trim();
              if (!trimmed) return;
              void onSaveDisplayName(trimmed)
                .then(() => onNotify(isEn ? 'Name updated.' : '称呼已记下。'))
                .catch(() => undefined);
            }}
            className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer"
            style={{
              background: 'var(--ailora-accent-ink)',
              color: 'var(--ailora-accent-seal-ink)',
            }}
          >
            {copy.saveAction}
          </button>
        </div>
      </section>

      <section className="space-y-2">
        <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
          {copy.themeTitle}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
          {THEME_OPTIONS.map((opt) => {
            const active = themePref === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => onSelectTheme(opt.id)}
                className="ailora-hit rounded-xl px-2.5 py-2 flex items-center gap-2 border-0 text-xs cursor-pointer"
                style={{
                  background: active
                    ? 'var(--ailora-surface-elevated)'
                    : 'var(--ailora-surface-subtle)',
                  boxShadow: active ? 'inset 0 0 0 1.5px var(--ailora-accent-seal)' : 'none',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <span
                  className="w-3.5 h-3.5 rounded-full shrink-0"
                  style={{
                    background: opt.dotColor,
                    border: '1px solid rgba(120,115,105,0.28)',
                  }}
                />
                <span className="truncate">{isEn ? opt.labelEn : opt.labelZh}</span>
              </button>
            );
          })}
        </div>
      </section>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <section className="space-y-2">
          <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {copy.languageTitle}
          </div>
          <div className="flex gap-2">
            {(['zh-CN', 'en-US'] as const).map((loc) => (
              <button
                key={loc}
                type="button"
                onClick={() => onSelectLocale(loc)}
                className="ailora-hit flex-1 rounded-xl px-3 py-2 text-xs border-0 cursor-pointer"
                style={{
                  background:
                    locale === loc ? 'var(--ailora-accent-ink)' : 'var(--ailora-surface-elevated)',
                  color:
                    locale === loc ? 'var(--ailora-accent-seal-ink)' : 'var(--ailora-text-primary)',
                }}
              >
                {loc === 'zh-CN' ? '中文' : 'English'}
              </button>
            ))}
          </div>
        </section>

        <section className="space-y-2">
          <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {isEn ? 'Reading size' : '阅读字号'}
          </div>
          <div className="flex gap-2">
            {(
              [
                { id: 'compact', zh: '紧凑', en: 'Compact' },
                { id: 'comfortable', zh: '舒展', en: 'Comfort' },
                { id: 'large', zh: '宽大', en: 'Large' },
              ] as const satisfies ReadonlyArray<{ id: FontScale; zh: string; en: string }>
            ).map((fs) => {
              const active = uiPrefs.font_scale === fs.id;
              return (
                <button
                  key={fs.id}
                  type="button"
                  onClick={() => onPatchUiPrefs({ font_scale: fs.id })}
                  className="ailora-hit flex-1 rounded-xl px-2.5 py-2 text-xs border-0 cursor-pointer"
                  style={{
                    background: active
                      ? 'var(--ailora-accent-ink)'
                      : 'var(--ailora-surface-elevated)',
                    color: active ? 'var(--ailora-accent-seal-ink)' : 'var(--ailora-text-primary)',
                  }}
                >
                  {isEn ? fs.en : fs.zh}
                </button>
              );
            })}
          </div>
        </section>
      </div>

      <section className="flex items-center justify-between gap-4 pt-1">
        <div>
          <div className="text-sm font-medium">{copy.liveAvatarTitle}</div>
          <div className="text-xs mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn
              ? 'Subtle presence animations in the study margin.'
              : '保留角落肖像随对话神态轻柔呼应。'}
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            role="switch"
            aria-checked={liveVideoEnabled}
            onClick={() => onToggleLiveVideo(!liveVideoEnabled)}
            className="ailora-hit rounded-full px-4 text-xs font-medium border-0 cursor-pointer"
            style={{
              background: liveVideoEnabled
                ? 'var(--ailora-accent-sage)'
                : 'var(--ailora-surface-elevated)',
              color: liveVideoEnabled
                ? 'var(--ailora-accent-seal-ink)'
                : 'var(--ailora-text-secondary)',
            }}
          >
            {liveVideoEnabled ? (isEn ? 'On' : '开启') : isEn ? 'Off' : '已关'}
          </button>
          {isCustomAvatar && onRestoreDefaultAvatar ? (
            <button
              type="button"
              onClick={() => {
                void onRestoreDefaultAvatar().then(() =>
                  onNotify(isEn ? 'Default portrait restored.' : '已恢复默认形象。'),
                );
              }}
              className="ailora-hit inline-flex items-center gap-1 rounded-xl px-3 text-xs border-0 cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              <RotateCcw size={13} />
              <span>{isEn ? 'Restore' : '恢复默认形象'}</span>
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}

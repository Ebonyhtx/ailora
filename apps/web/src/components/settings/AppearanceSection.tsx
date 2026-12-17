import { useState, type CSSProperties } from 'react';
import type { ThemePreference } from '@ailora/design-tokens';
import { Check, ArrowCounterClockwise as RotateCcw } from '@phosphor-icons/react';
import { formatLocalizedError } from '../../lib/errors.js';
import type { CopyBundle } from '../../lib/i18n.js';
import { THEME_OPTIONS, type ThemeOptionMeta, type ThemePreviewPalette } from '../../lib/theme.js';
import { Switch } from '../ui/Switch.js';
import type { FontScale, LocaleCode, UiPrefs } from '../../lib/types.js';

export interface AppearanceSectionProps {
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly themePref: ThemePreference;
  readonly onSelectTheme: (pref: ThemePreference) => void;
  readonly onSelectLocale: (locale: LocaleCode) => Promise<void>;
  readonly uiPrefs: UiPrefs;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => Promise<void>;
  readonly liveVideoEnabled: boolean;
  readonly onToggleLiveVideo: (enabled: boolean) => Promise<void>;
  readonly isCustomAvatar: boolean;
  readonly onRestoreDefaultAvatar?: (() => Promise<void>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

function PreviewSheet({ palette }: { readonly palette: ThemePreviewPalette }) {
  return (
    <span className="settings-theme-preview-sheet" style={{ background: palette.paper }}>
      <span className="settings-theme-preview-top" aria-hidden="true">
        <span className="settings-theme-preview-lines">
          <i style={{ background: palette.ink, width: '74%' }} />
          <i style={{ background: palette.muted, width: '52%' }} />
          <i style={{ background: palette.muted, width: '62%', opacity: 0.55 }} />
        </span>
        <i className="settings-theme-preview-seal" style={{ background: palette.seal }} />
      </span>
      <span className="settings-theme-preview-dots" aria-hidden="true">
        <i style={{ background: palette.seal }} />
        <i style={{ background: palette.accent }} />
        <i style={{ background: palette.success }} />
        <i style={{ background: palette.amber }} />
      </span>
    </span>
  );
}

function ThemePreview({ option }: { readonly option: ThemeOptionMeta }) {
  if (option.preview) {
    return (
      <span
        className="settings-theme-preview"
        style={{ background: option.preview.canvas } as CSSProperties}
        aria-hidden="true"
      >
        <PreviewSheet palette={option.preview} />
      </span>
    );
  }
  return (
    <span className="settings-theme-preview settings-theme-preview-split" aria-hidden="true">
      {option.lightPreview ? (
        <span
          className="settings-theme-preview-half"
          style={{ background: option.lightPreview.canvas }}
        >
          <PreviewSheet palette={option.lightPreview} />
        </span>
      ) : null}
      {option.darkPreview ? (
        <span
          className="settings-theme-preview-half"
          style={{ background: option.darkPreview.canvas }}
        >
          <PreviewSheet palette={option.darkPreview} />
        </span>
      ) : null}
    </span>
  );
}

export function AppearanceSection({
  copy,
  locale,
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
  const [pending, setPending] = useState<string | null>(null);

  const run = async (key: string, task: () => Promise<void>) => {
    if (pending) return;
    setPending(key);
    try {
      await task();
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="settings-pane">
      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-eyebrow">{isEn ? 'Paper & Ink' : '纸墨'}</div>
            <h4 className="settings-card-title">{copy.themeTitle}</h4>
          </div>
        </div>
        <div className="settings-theme-grid">
          {THEME_OPTIONS.map((opt) => {
            const active = themePref === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectTheme(opt.id)}
                className="settings-theme-card"
                data-active={active}
              >
                <ThemePreview option={opt} />
                <span className="settings-theme-label">{isEn ? opt.labelEn : opt.labelZh}</span>
                {active ? (
                  <Check size={16} className="settings-theme-check" aria-hidden="true" />
                ) : null}
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-card">
        <div className="settings-grid-2">
          <div className="settings-card-block">
            <div className="settings-eyebrow">{isEn ? 'Interface' : '界面'}</div>
            <h4 className="settings-card-title">{isEn ? 'Language' : '界面语言'}</h4>
            <div className="settings-segmented" role="group" aria-label={copy.languageTitle}>
              {(['zh-CN', 'en-US'] as const).map((loc) => {
                const active = locale === loc;
                return (
                  <button
                    key={loc}
                    type="button"
                    aria-pressed={active}
                    disabled={pending === 'locale'}
                    onClick={() => {
                      if (active) return;
                      void run('locale', () => onSelectLocale(loc));
                    }}
                    className="settings-seg"
                    data-active={active}
                  >
                    {loc === 'zh-CN' ? '中文' : 'English'}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-card-block">
            <div className="settings-eyebrow">{isEn ? 'Display' : '显示'}</div>
            <h4 className="settings-card-title">
              {isEn ? 'Text size for interface & reading' : '界面与阅读字号'}
            </h4>
            <div
              className="settings-segmented settings-segmented-five"
              role="group"
              aria-label={isEn ? 'Text size' : '界面与阅读字号'}
            >
              {(
                [
                  { id: 'small', zh: '小号', en: 'Small' },
                  { id: 'compact', zh: '紧凑', en: 'Compact' },
                  { id: 'comfortable', zh: '舒展', en: 'Comfort' },
                  { id: 'large', zh: '宽大', en: 'Large' },
                  { id: 'xlarge', zh: '特大', en: 'XL' },
                ] as const satisfies ReadonlyArray<{ id: FontScale; zh: string; en: string }>
              ).map((fs) => {
                const active = uiPrefs.font_scale === fs.id;
                return (
                  <button
                    key={fs.id}
                    type="button"
                    aria-pressed={active}
                    disabled={pending === 'font'}
                    onClick={() => {
                      if (active) return;
                      void run('font', () => onPatchUiPrefs({ font_scale: fs.id }));
                    }}
                    className="settings-seg"
                    data-active={active}
                  >
                    {isEn ? fs.en : fs.zh}
                  </button>
                );
              })}
            </div>
            <div className="settings-font-sample" aria-hidden="true">
              {isEn ? 'Ailora · calm words at your desk' : '案头灯下，字迹舒展。'}
            </div>
          </div>
        </div>
      </section>

      <section className="settings-card settings-row-inline">
        <div className="settings-row-copy">
          <div className="settings-row-title">{copy.liveAvatarTitle}</div>
          <div className="settings-row-desc">
            {isEn
              ? 'Her portrait answers conversation with a soft, fading expression.'
              : '肖像随对话神态轻轻回应，不抢话也不打扰。'}
          </div>
        </div>
        <div className="settings-row-actions">
          {isCustomAvatar && onRestoreDefaultAvatar ? (
            <button
              type="button"
              disabled={pending === 'avatar'}
              onClick={() => {
                void run('avatar', async () => {
                  await onRestoreDefaultAvatar();
                  onNotify(isEn ? 'Default portrait restored.' : '已恢复默认肖像。', 'info');
                });
              }}
              className="settings-btn settings-btn-quiet"
            >
              <RotateCcw size={16} aria-hidden="true" className="ailora-sig sig-refresh" />
              <span>{isEn ? 'Default' : '恢复默认'}</span>
            </button>
          ) : null}
          <Switch
            checked={liveVideoEnabled}
            onCheckedChange={(next) => {
              void run('video', () => onToggleLiveVideo(next));
            }}
            ariaLabel={copy.liveAvatarTitle}
            disabled={pending === 'video'}
          />
        </div>
      </section>
    </div>
  );
}

import { useState, type CSSProperties } from 'react';
import type { ThemePreference } from '@ailora/design-tokens';
import { Check, ArrowCounterClockwise as RotateCcw } from '@phosphor-icons/react';
import { formatLocalizedError } from '../../lib/errors.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import { THEME_OPTIONS, type ThemeOptionMeta, type ThemePreviewPalette } from '../../lib/theme.js';
import { Switch } from '../ui/Switch.js';
import type { FontScale, LocaleCode, MotionIntensity, UiPrefs } from '../../lib/types.js';

export interface AppearanceSectionProps {
  readonly copy: SettingsCopyBundle;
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
            <div className="settings-eyebrow">{copy.settings.appearance.eyebrowPaper}</div>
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
                <span className="settings-theme-label">
                  {copy.common.themeLabels[opt.id] ?? opt.id}
                </span>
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
            <div className="settings-eyebrow">{copy.settings.appearance.eyebrowInterface}</div>
            <h4 className="settings-card-title">{copy.settings.appearance.languageTitle}</h4>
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
                    {copy.settings.appearance.localeLabels[loc]}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="settings-card-block">
            <div className="settings-eyebrow">{copy.settings.appearance.eyebrowDisplay}</div>
            <h4 className="settings-card-title">{copy.settings.appearance.fontSizeTitle}</h4>
            <div
              className="settings-segmented settings-segmented-five"
              role="group"
              aria-label={copy.settings.appearance.fontSizeAria}
            >
              {(
                [
                  'small',
                  'compact',
                  'comfortable',
                  'large',
                  'xlarge',
                ] as const satisfies ReadonlyArray<FontScale>
              ).map((fontScale) => {
                const active = uiPrefs.font_scale === fontScale;
                return (
                  <button
                    key={fontScale}
                    type="button"
                    aria-pressed={active}
                    disabled={pending === 'font'}
                    onClick={() => {
                      if (active) return;
                      void run('font', () => onPatchUiPrefs({ font_scale: fontScale }));
                    }}
                    className="settings-seg"
                    data-active={active}
                  >
                    {copy.settings.appearance.fontScales[fontScale]}
                  </button>
                );
              })}
            </div>
            <div className="settings-font-sample" aria-hidden="true">
              {copy.settings.appearance.fontSample}
            </div>
          </div>
        </div>
      </section>

      <section className="settings-card settings-row-inline settings-motion-row">
        <div className="settings-row-copy">
          <div className="settings-row-title">{copy.settings.appearance.motionTitle}</div>
          <div className="settings-row-desc">{copy.settings.appearance.motionDesc}</div>
        </div>
        <div className="settings-row-actions">
          <div
            className="settings-segmented settings-segmented-motion"
            role="group"
            aria-label={copy.settings.appearance.motionAria}
          >
            {(['full', 'soft', 'off'] as const satisfies ReadonlyArray<MotionIntensity>).map(
              (level) => {
                const active = uiPrefs.motion_intensity === level;
                return (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={active}
                    disabled={pending === 'motion'}
                    onClick={() => {
                      if (active) return;
                      void run('motion', () => onPatchUiPrefs({ motion_intensity: level }));
                    }}
                    className="settings-seg"
                    data-active={active}
                  >
                    {copy.settings.appearance.motionLevels[level]}
                  </button>
                );
              },
            )}
          </div>
        </div>
      </section>

      <section className="settings-card settings-row-inline">
        <div className="settings-row-copy">
          <div className="settings-row-title">{copy.settings.appearance.receiptEntryTitle}</div>
          <div className="settings-row-desc">{copy.settings.appearance.receiptEntryDesc}</div>
        </div>
        <div className="settings-row-actions">
          <Switch
            checked={uiPrefs.show_receipt_entry}
            onCheckedChange={(next) => {
              void run('receipt', () => onPatchUiPrefs({ show_receipt_entry: next }));
            }}
            ariaLabel={copy.settings.appearance.receiptEntryTitle}
            disabled={pending === 'receipt'}
          />
        </div>
      </section>

      <section className="settings-card settings-row-inline">
        <div className="settings-row-copy">
          <div className="settings-row-title">{copy.liveAvatarTitle}</div>
          <div className="settings-row-desc">{copy.settings.appearance.liveAvatarDesc}</div>
        </div>
        <div className="settings-row-actions">
          {isCustomAvatar && onRestoreDefaultAvatar ? (
            <button
              type="button"
              disabled={pending === 'avatar'}
              onClick={() => {
                void run('avatar', async () => {
                  await onRestoreDefaultAvatar();
                  onNotify(copy.settings.appearance.restoreDefaultPortraitToast, 'info');
                });
              }}
              className="settings-btn settings-btn-quiet"
            >
              <RotateCcw size={16} aria-hidden="true" className="ailora-sig sig-refresh" />
              <span>{copy.settings.appearance.defaultPortraitBtn}</span>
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

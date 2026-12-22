import { useState, type CSSProperties } from 'react';
import { AnimatedCheck as Check, AnimatedRotateCcw as RotateCcw } from '../motion/icons/index.js';
import type { ThemePreference } from '@ailora/design-tokens';

import { formatLocalizedError } from '../../lib/errors.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import { THEME_OPTIONS, type ThemeOptionMeta, type ThemePreviewPalette } from '../../lib/theme.js';
import { Switch } from '../ui/Switch.js';
import { MagicCard } from '../magicui/magic-card.js';
import { AnimatedBackground } from '../motion-primitives/animated-background.js';
import { runAnimatedThemeTransition } from '../magicui/animated-theme-toggler.js';
import { useAiloraMotion } from '../../lib/motion-runtime.js';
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
  const { reduced } = useAiloraMotion();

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
              <MagicCard
                key={opt.id}
                className="rounded-[14px] h-full"
                gradientSize={160}
                gradientOpacity={0.08}
              >
                <button
                  type="button"
                  aria-pressed={active}
                  onClick={(e) =>
                    runAnimatedThemeTransition(e, () => onSelectTheme(opt.id), reduced)
                  }
                  className="settings-theme-card h-full w-full"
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
              </MagicCard>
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
              <AnimatedBackground
                value={locale}
                layoutIdPrefix="locale-seg"
                className="rounded-[7px] bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
              >
                {(['zh-CN', 'en-US'] as const).map((loc) => {
                  const active = locale === loc;
                  return (
                    <button
                      key={loc}
                      data-id={loc}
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
              </AnimatedBackground>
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
              <AnimatedBackground
                value={uiPrefs.font_scale}
                layoutIdPrefix="font-seg"
                className="rounded-[7px] bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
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
                      data-id={fontScale}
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
              </AnimatedBackground>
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
                    data-id={level}
                    type="button"
                    aria-pressed={active}
                    disabled={pending === 'motion'}
                    onClick={() => {
                      if (active) return;
                      void run('motion', () => onPatchUiPrefs({ motion_intensity: level }));
                    }}
                    className="relative settings-seg"
                    data-active={active}
                  >
                    {active ? (
                      <span
                        data-mp-pill="true"
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 rounded-[7px] bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
                      />
                    ) : null}
                    <span className="relative z-[1] inline-flex items-center justify-center gap-1.5">
                      {copy.settings.appearance.motionLevels[level]}
                    </span>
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

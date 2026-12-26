import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  AnimatedCheck as Check,
  AnimatedPlay as Play,
  AnimatedRotateCcw as RotateCcw,
} from '../motion/icons/index.js';
import type { ThemePreference } from '@ailora/design-tokens';

import {
  COMPANION_SKIN_IDS,
  COMPANION_SKIN_PREVIEW_SRC,
  setCompanionSkin,
  useCompanionSkin,
} from '../../lib/companion-skin.js';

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
  const [splashOpen, setSplashOpen] = useState(false);
  const [splashVideoError, setSplashVideoError] = useState(false);
  const splashDialogRef = useRef<HTMLDialogElement | null>(null);
  const splashVideoRef = useRef<HTMLVideoElement | null>(null);
  const activeSkin = useCompanionSkin();
  const { reduced } = useAiloraMotion();

  const wordmarkPoster = useMemo(() => {
    const resolvedThemeAttr =
      typeof document !== 'undefined' ? document.documentElement.dataset['theme'] : undefined;
    return resolvedThemeAttr === 'celadon-mist'
      ? '/assets/brand/ailora-wordmark-celadon.webp'
      : resolvedThemeAttr === 'midnight-study'
        ? '/assets/brand/ailora-wordmark-midnight.webp'
        : resolvedThemeAttr === 'ink-slate'
          ? '/assets/brand/ailora-wordmark-slate.webp'
          : '/assets/brand/ailora-wordmark-cotton.webp';
    // Re-evaluate after themePref or modal state changes.
  }, [themePref, splashOpen]);

  useEffect(() => {
    if (!splashOpen || reduced || splashVideoError) return;
    const vid = splashVideoRef.current;
    if (!vid) return;
    try {
      vid.currentTime = 0;
    } catch {
      // Ignore seek failures before metadata readiness
    }
    void vid.play().catch(() => undefined);
  }, [splashOpen, reduced, splashVideoError]);

  const openSplashReplay = () => {
    setSplashVideoError(false);
    setSplashOpen(true);
    const dlg = splashDialogRef.current;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  };

  const closeSplashReplay = () => {
    splashVideoRef.current?.pause();
    if (splashDialogRef.current?.open) {
      splashDialogRef.current.close();
    }
    setSplashOpen(false);
  };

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
                className="settings-theme-card-shell h-full"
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
                className="rounded-xs bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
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
                className="rounded-xs bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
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
                        className="pointer-events-none absolute inset-0 rounded-xs bg-[var(--ailora-surface-paper)] shadow-[0_1px_2px_rgba(0,0,0,0.06),inset_0_0_0_1px_color-mix(in_srgb,var(--ailora-text-primary)_12%,transparent)]"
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

      <section className="settings-card space-y-3">
        <div className="settings-row-copy">
          <div className="settings-row-title">{copy.settings.appearance.companionSkinTitle}</div>
          <div className="settings-row-desc">{copy.settings.appearance.companionSkinDesc}</div>
        </div>
        <div
          className="ailora-skin-grid"
          role="group"
          aria-label={copy.settings.appearance.companionSkinAria}
        >
          {COMPANION_SKIN_IDS.map((skinId) => {
            const active = activeSkin === skinId;
            return (
              <button
                key={skinId}
                type="button"
                aria-pressed={active}
                data-active={active ? 'true' : 'false'}
                disabled={isCustomAvatar}
                aria-disabled={isCustomAvatar || undefined}
                onClick={() => setCompanionSkin(skinId)}
                className="ailora-skin-btn disabled:opacity-45 disabled:cursor-not-allowed"
              >
                <span className="ailora-skin-thumb" aria-hidden="true">
                  <img
                    src={COMPANION_SKIN_PREVIEW_SRC[skinId]}
                    alt=""
                    width={52}
                    height={52}
                    loading="lazy"
                    decoding="async"
                    className="ailora-ink-art"
                  />
                </span>
                <span className="ailora-skin-label">
                  {copy.settings.appearance.companionSkins[skinId]}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="settings-card settings-row-inline">
        <div className="flex items-center gap-3 min-w-0">
          <img
            src="/assets/companion/chibi-smile.webp"
            alt=""
            width={44}
            height={44}
            loading="lazy"
            decoding="async"
            aria-hidden="true"
            className="ailora-ink-cutout shrink-0"
          />
          <div className="settings-row-copy">
            <div className="settings-row-title">{copy.settings.appearance.replaySplashTitle}</div>
            <div className="settings-row-desc">{copy.settings.appearance.replaySplashDesc}</div>
          </div>
        </div>
        <div className="settings-row-actions">
          <button
            type="button"
            onClick={openSplashReplay}
            className="settings-btn settings-btn-quiet"
          >
            <Play size={16} aria-hidden="true" />
            <span>{copy.settings.appearance.replaySplashBtn}</span>
          </button>
        </div>
      </section>

      <dialog
        ref={splashDialogRef}
        className="ailora-dialog ailora-splash-dialog"
        aria-label={copy.settings.appearance.replaySplashTitle}
        onCancel={(e) => {
          e.preventDefault();
          closeSplashReplay();
        }}
        onClick={(e) => {
          if (e.target === splashDialogRef.current) closeSplashReplay();
        }}
      >
        <div className="p-4 space-y-3 bg-[var(--ailora-surface-paper)]">
          <div className="overflow-hidden rounded-2xl border border-[color:var(--ailora-border-subtle)] bg-[var(--ailora-surface-elevated)] aspect-video">
            {splashOpen ? (
              reduced || splashVideoError ? (
                <img
                  src={wordmarkPoster}
                  alt={copy.settings.appearance.replaySplashTitle}
                  className="h-full w-full object-cover"
                />
              ) : (
                <video
                  ref={splashVideoRef}
                  src="/assets/companion/ailora-splash-morph-wide.mp4"
                  poster={wordmarkPoster}
                  autoPlay
                  muted
                  playsInline
                  controls
                  onError={() => setSplashVideoError(true)}
                  className="h-full w-full object-cover"
                />
              )
            ) : null}
          </div>
          <div className="flex items-center justify-end gap-2">
            {!reduced && !splashVideoError ? (
              <button
                type="button"
                className="settings-btn settings-btn-quiet"
                onClick={() => {
                  const vid = splashVideoRef.current;
                  if (!vid) return;
                  try {
                    vid.currentTime = 0;
                  } catch {
                    // Ignore seek errors
                  }
                  void vid.play().catch(() => undefined);
                }}
              >
                <RotateCcw size={16} aria-hidden="true" />
                <span>{copy.settings.appearance.replaySplashAgain}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="settings-btn settings-btn-primary"
              onClick={closeSplashReplay}
            >
              {copy.settings.appearance.replaySplashClose}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}

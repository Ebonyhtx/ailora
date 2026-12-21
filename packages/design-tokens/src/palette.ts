import rawTokens from '../theme.tokens.json' with { type: 'json' };

export const THEME_IDS = ['cotton-paper', 'celadon-mist', 'midnight-study', 'ink-slate'] as const;

export type ThemeId = (typeof THEME_IDS)[number];
export type ThemePreference = ThemeId | 'system';
export type ThemePolarity = 'light' | 'dark';

export const COLOR_TOKEN_KEYS = [
  'bg',
  'chatBg',
  'panel',
  'panelSubtle',
  'meBubble',
  'ink',
  'muted',
  'faint',
  'line',
  'accent',
  'accentSoft',
  'coral',
  'coralDeep',
  'coralSoft',
  'success',
  'danger',
  'elevated',
  'surfaceSubtle',
  'ribbon',
  'meBubbleInk',
  'textSecondary',
  'textMuted',
  'accentSeal',
  'accentSealInk',
  'accentInk',
  'accentAmber',
  'borderSubtle',
  'borderStrong',
  'scrollbarThumb',
] as const;

export type ColorTokenKey = (typeof COLOR_TOKEN_KEYS)[number];
export type ThemeColorTokens = Readonly<Record<ColorTokenKey, string>>;

interface DtcgLeaf<T> {
  readonly $value: T;
  readonly $description?: string;
}

type RawPalette = Readonly<Record<ColorTokenKey, DtcgLeaf<string>>>;

export const SHADOW_TOKEN_KEYS = ['soft', 'card', 'lifted', 'island', 'overlay'] as const;

export type ShadowTokenKey = (typeof SHADOW_TOKEN_KEYS)[number];
export type ThemeShadowTokens = Readonly<Record<ShadowTokenKey, string>>;

type RawShadow = Readonly<Record<ShadowTokenKey, DtcgLeaf<string>>>;

function unwrapShadow(raw: RawShadow): ThemeShadowTokens {
  return {
    soft: raw.soft.$value,
    card: raw.card.$value,
    lifted: raw.lifted.$value,
    island: raw.island.$value,
    overlay: raw.overlay.$value,
  };
}

function unwrapPalette(raw: RawPalette): ThemeColorTokens {
  return {
    bg: raw.bg.$value,
    chatBg: raw.chatBg.$value,
    panel: raw.panel.$value,
    panelSubtle: raw.panelSubtle.$value,
    meBubble: raw.meBubble.$value,
    ink: raw.ink.$value,
    muted: raw.muted.$value,
    faint: raw.faint.$value,
    line: raw.line.$value,
    accent: raw.accent.$value,
    accentSoft: raw.accentSoft.$value,
    coral: raw.coral.$value,
    coralDeep: raw.coralDeep.$value,
    coralSoft: raw.coralSoft.$value,
    success: raw.success.$value,
    danger: raw.danger.$value,
    elevated: raw.elevated.$value,
    surfaceSubtle: raw.surfaceSubtle.$value,
    ribbon: raw.ribbon.$value,
    meBubbleInk: raw.meBubbleInk.$value,
    textSecondary: raw.textSecondary.$value,
    textMuted: raw.textMuted.$value,
    accentSeal: raw.accentSeal.$value,
    accentSealInk: raw.accentSealInk.$value,
    accentInk: raw.accentInk.$value,
    accentAmber: raw.accentAmber.$value,
    borderSubtle: raw.borderSubtle.$value,
    borderStrong: raw.borderStrong.$value,
    scrollbarThumb: raw.scrollbarThumb.$value,
  };
}

export const DESIGN_TOKENS = {
  themes: {
    'cotton-paper': unwrapPalette(rawTokens.color.themes['cotton-paper']),
    'celadon-mist': unwrapPalette(rawTokens.color.themes['celadon-mist']),
    'midnight-study': unwrapPalette(rawTokens.color.themes['midnight-study']),
    'ink-slate': unwrapPalette(rawTokens.color.themes['ink-slate']),
  } satisfies Readonly<Record<ThemeId, ThemeColorTokens>>,
  shadow: {
    themes: {
      'cotton-paper': unwrapShadow(rawTokens.shadow.themes['cotton-paper']),
      'celadon-mist': unwrapShadow(rawTokens.shadow.themes['celadon-mist']),
      'midnight-study': unwrapShadow(rawTokens.shadow.themes['midnight-study']),
      'ink-slate': unwrapShadow(rawTokens.shadow.themes['ink-slate']),
    } satisfies Readonly<Record<ThemeId, ThemeShadowTokens>>,
  },
  font: {
    serif: rawTokens.font.serif.$value as readonly string[],
    sans: rawTokens.font.sans.$value as readonly string[],
    mono: rawTokens.font.mono.$value as readonly string[],
  },
  dimension: {
    chatMaxWidth: rawTokens.dimension.chatMaxWidth.$value,
    touchTargetMin: rawTokens.dimension.touchTargetMin.$value,
    radiusCard: rawTokens.dimension.radiusCard.$value,
    radiusMedium: rawTokens.dimension.radiusMedium.$value,
    radiusSmall: rawTokens.dimension.radiusSmall.$value,
    radiusPill: rawTokens.dimension.radiusPill.$value,
  },
  duration: {
    micro: rawTokens.duration.micro.$value,
    fast: rawTokens.duration.fast.$value,
    base: rawTokens.duration.base.$value,
    gentle: rawTokens.duration.gentle.$value,
    panel: rawTokens.duration.panel.$value,
  },
  texture: {
    paperGrainOpacityLight: rawTokens.texture.paperGrainOpacityLight.$value,
    paperGrainOpacityDark: rawTokens.texture.paperGrainOpacityDark.$value,
  },
  zIndex: {
    content: rawTokens.zIndex.content.$value,
    sticky: rawTokens.zIndex.sticky.$value,
    raised: rawTokens.zIndex.raised.$value,
    ribbon: rawTokens.zIndex.ribbon.$value,
    panel: rawTokens.zIndex.panel.$value,
    popover: rawTokens.zIndex.popover.$value,
    grain: rawTokens.zIndex.grain.$value,
    modal: rawTokens.zIndex.modal.$value,
    toast: rawTokens.zIndex.toast.$value,
    lightbox: rawTokens.zIndex.lightbox.$value,
    skipLink: rawTokens.zIndex.skipLink.$value,
    popup: rawTokens.zIndex.popup.$value,
    popupTop: rawTokens.zIndex.popupTop.$value,
  },
  breakpoint: {
    mobile: rawTokens.breakpoint.mobile.$value,
    tablet: rawTokens.breakpoint.tablet.$value,
    desktop: rawTokens.breakpoint.desktop.$value,
  },
  easing: {
    spring: rawTokens.easing.spring.$value,
    springFallback: rawTokens.easing.springFallback.$value,
    calm: rawTokens.easing.calm.$value,
  },
} as const;

export function isThemeId(value: string): value is ThemeId {
  return (THEME_IDS as readonly string[]).includes(value);
}

export function getThemePolarity(themeId: ThemeId): ThemePolarity {
  return themeId === 'midnight-study' || themeId === 'ink-slate' ? 'dark' : 'light';
}

export function resolveThemeId(preference: ThemePreference, systemIsDark: boolean): ThemeId {
  if (preference === 'system') {
    return systemIsDark ? 'midnight-study' : 'cotton-paper';
  }
  return preference;
}

export function getThemeColors(themeId: ThemeId): ThemeColorTokens {
  return DESIGN_TOKENS.themes[themeId];
}

export function getThemeShadows(themeId: ThemeId): ThemeShadowTokens {
  return DESIGN_TOKENS.shadow.themes[themeId];
}

function formatFontFamily(families: readonly string[]): string {
  return families.map((name) => (/\s/.test(name) ? `"${name}"` : name)).join(', ');
}

/**
 * Produces CSS custom properties for any client renderer without touching DOM APIs.
 */
export function toCssVariables(themeId: ThemeId): Readonly<Record<string, string>> {
  const colors = getThemeColors(themeId);
  const shadows = getThemeShadows(themeId);
  const polarity = getThemePolarity(themeId);
  const grainOpacity =
    polarity === 'dark'
      ? DESIGN_TOKENS.texture.paperGrainOpacityDark
      : DESIGN_TOKENS.texture.paperGrainOpacityLight;
  // Dark glass should not catch a white etching line; keep only a whisper of top rim light.
  const highlightTop =
    polarity === 'dark'
      ? 'inset 0 1px 0 rgba(255, 255, 255, 0.07)'
      : 'inset 0 1px 0 rgba(255, 255, 255, 0.22)';
  const sheen = polarity === 'dark' ? 'rgba(255, 255, 255, 0.07)' : 'rgba(255, 255, 255, 0.22)';

  return {
    '--ailora-bg': colors.bg,
    '--ailora-chat-bg': colors.chatBg,
    '--ailora-panel': colors.panel,
    '--ailora-panel-subtle': colors.panelSubtle,
    '--ailora-me-bubble': colors.meBubble,
    '--ailora-ink': colors.ink,
    '--ailora-muted': colors.muted,
    '--ailora-faint': colors.faint,
    '--ailora-line': colors.line,
    '--ailora-accent': colors.accent,
    '--ailora-accent-soft': colors.accentSoft,
    '--ailora-coral': colors.coral,
    '--ailora-coral-deep': colors.coralDeep,
    '--ailora-coral-soft': colors.coralSoft,
    '--ailora-success': colors.success,
    '--ailora-danger': colors.danger,
    '--ailora-surface-canvas': colors.bg,
    '--ailora-surface-paper': colors.panel,
    '--ailora-surface-elevated': colors.elevated,
    '--ailora-surface-subtle': colors.surfaceSubtle,
    '--ailora-surface-ribbon': colors.ribbon,
    '--ailora-surface-user-bubble': colors.meBubble,
    '--ailora-user-bubble-ink': colors.meBubbleInk,
    '--ailora-text-primary': colors.ink,
    '--ailora-text-secondary': colors.textSecondary,
    '--ailora-text-muted': colors.textMuted,
    '--ailora-accent-ink': colors.accentInk,
    '--ailora-accent-seal': colors.accentSeal,
    '--ailora-accent-seal-ink': colors.accentSealInk,
    '--ailora-accent-indigo': colors.accent,
    '--ailora-accent-sage': colors.success,
    '--ailora-accent-amber': colors.accentAmber,
    '--ailora-accent-danger': colors.danger,
    '--ailora-border-subtle': colors.borderSubtle,
    '--ailora-border-strong': colors.borderStrong,
    '--ailora-scrollbar-thumb': colors.scrollbarThumb,
    '--ailora-chart-input': colors.accentSeal,
    '--ailora-chart-output': colors.accent,
    '--ailora-chart-cache': colors.accentAmber,
    '--ailora-selection-bg': `color-mix(in srgb, ${colors.accentSeal} 12%, ${colors.panel})`,
    '--ailora-action-bg': colors.accent,
    '--ailora-action-ink': colors.panel,
    '--ailora-action-hover': `color-mix(in srgb, ${colors.accent} 86%, ${colors.ink})`,
    '--ailora-shadow-soft': shadows.soft,
    '--ailora-shadow-card': shadows.card,
    '--ailora-shadow-lifted': shadows.lifted,
    '--ailora-shadow-island': shadows.island,
    '--ailora-shadow-overlay': shadows.overlay,
    '--ailora-highlight-top': highlightTop,
    '--ailora-sheen': sheen,

    '--ailora-font-serif': formatFontFamily(DESIGN_TOKENS.font.serif),
    '--ailora-font-sans': formatFontFamily(DESIGN_TOKENS.font.sans),
    '--ailora-font-mono': formatFontFamily(DESIGN_TOKENS.font.mono),
    '--ailora-chat-max-width': DESIGN_TOKENS.dimension.chatMaxWidth,
    '--ailora-touch-target-min': DESIGN_TOKENS.dimension.touchTargetMin,
    '--ailora-radius-card': DESIGN_TOKENS.dimension.radiusCard,
    '--ailora-radius-medium': DESIGN_TOKENS.dimension.radiusMedium,
    '--ailora-radius-small': DESIGN_TOKENS.dimension.radiusSmall,
    '--ailora-radius-pill': DESIGN_TOKENS.dimension.radiusPill,
    '--ailora-duration-micro': DESIGN_TOKENS.duration.micro,
    '--ailora-duration-fast': DESIGN_TOKENS.duration.fast,
    '--ailora-duration-base': DESIGN_TOKENS.duration.base,
    '--ailora-duration-gentle': DESIGN_TOKENS.duration.gentle,
    '--ailora-duration-panel': DESIGN_TOKENS.duration.panel,
    '--ailora-motion-micro': DESIGN_TOKENS.duration.micro,
    '--ailora-motion-fast': DESIGN_TOKENS.duration.fast,
    '--ailora-motion-base': DESIGN_TOKENS.duration.base,
    '--ailora-motion-gentle': DESIGN_TOKENS.duration.gentle,
    '--ailora-motion-wing': DESIGN_TOKENS.duration.panel,
    '--ailora-grain-opacity': String(grainOpacity),
    '--ailora-z-content': String(DESIGN_TOKENS.zIndex.content),
    '--ailora-z-sticky': String(DESIGN_TOKENS.zIndex.sticky),
    '--ailora-z-raised': String(DESIGN_TOKENS.zIndex.raised),
    '--ailora-z-ribbon': String(DESIGN_TOKENS.zIndex.ribbon),
    '--ailora-z-panel': String(DESIGN_TOKENS.zIndex.panel),
    '--ailora-z-popover': String(DESIGN_TOKENS.zIndex.popover),
    '--ailora-z-grain': String(DESIGN_TOKENS.zIndex.grain),
    '--ailora-z-modal': String(DESIGN_TOKENS.zIndex.modal),
    '--ailora-z-toast': String(DESIGN_TOKENS.zIndex.toast),
    '--ailora-z-lightbox': String(DESIGN_TOKENS.zIndex.lightbox),
    '--ailora-z-skip-link': String(DESIGN_TOKENS.zIndex.skipLink),
    '--ailora-z-popup': String(DESIGN_TOKENS.zIndex.popup),
    '--ailora-z-popup-top': String(DESIGN_TOKENS.zIndex.popupTop),
    '--ailora-breakpoint-mobile': DESIGN_TOKENS.breakpoint.mobile,
    '--ailora-breakpoint-tablet': DESIGN_TOKENS.breakpoint.tablet,
    '--ailora-breakpoint-desktop': DESIGN_TOKENS.breakpoint.desktop,
    '--ailora-easing-spring': DESIGN_TOKENS.easing.spring,
    '--ailora-easing-spring-fallback': DESIGN_TOKENS.easing.springFallback,
    '--ailora-easing-calm': DESIGN_TOKENS.easing.calm,
  };
}

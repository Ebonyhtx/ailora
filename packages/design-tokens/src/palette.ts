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
] as const;

export type ColorTokenKey = (typeof COLOR_TOKEN_KEYS)[number];
export type ThemeColorTokens = Readonly<Record<ColorTokenKey, string>>;

interface DtcgLeaf<T> {
  readonly $value: T;
  readonly $description?: string;
}

type RawPalette = Readonly<Record<ColorTokenKey, DtcgLeaf<string>>>;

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
  };
}

export const DESIGN_TOKENS = {
  light: unwrapPalette(rawTokens.color.light),
  dark: unwrapPalette(rawTokens.color.dark),
  themes: {
    'cotton-paper': unwrapPalette(rawTokens.color.themes['cotton-paper']),
    'celadon-mist': unwrapPalette(rawTokens.color.themes['celadon-mist']),
    'midnight-study': unwrapPalette(rawTokens.color.themes['midnight-study']),
    'ink-slate': unwrapPalette(rawTokens.color.themes['ink-slate']),
  } satisfies Readonly<Record<ThemeId, ThemeColorTokens>>,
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
    transition: rawTokens.duration.transition.$value,
    panel: rawTokens.duration.panel.$value,
  },
  texture: {
    paperGrainOpacityLight: rawTokens.texture.paperGrainOpacityLight.$value,
    paperGrainOpacityDark: rawTokens.texture.paperGrainOpacityDark.$value,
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

function formatFontFamily(families: readonly string[]): string {
  return families.map((name) => (/\s/.test(name) ? `"${name}"` : name)).join(', ');
}

/**
 * Produces CSS custom properties for any client renderer without touching DOM APIs.
 */
export function toCssVariables(themeId: ThemeId): Readonly<Record<string, string>> {
  const colors = getThemeColors(themeId);
  const polarity = getThemePolarity(themeId);
  const grainOpacity =
    polarity === 'dark'
      ? DESIGN_TOKENS.texture.paperGrainOpacityDark
      : DESIGN_TOKENS.texture.paperGrainOpacityLight;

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
    '--ailora-duration-transition': DESIGN_TOKENS.duration.transition,
    '--ailora-duration-panel': DESIGN_TOKENS.duration.panel,
    '--ailora-grain-opacity': String(grainOpacity),
    '--ailora-easing-spring': DESIGN_TOKENS.easing.spring,
    '--ailora-easing-spring-fallback': DESIGN_TOKENS.easing.springFallback,
    '--ailora-easing-calm': DESIGN_TOKENS.easing.calm,
  };
}

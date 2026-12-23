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
    radiusXs: rawTokens.dimension.radiusXs.$value,
  },
  space: {
    '0': rawTokens.space['0'].$value,
    '2': rawTokens.space['2'].$value,
    '4': rawTokens.space['4'].$value,
    '6': rawTokens.space['6'].$value,
    '8': rawTokens.space['8'].$value,
    '10': rawTokens.space['10'].$value,
    '12': rawTokens.space['12'].$value,
    '16': rawTokens.space['16'].$value,
    '20': rawTokens.space['20'].$value,
    '24': rawTokens.space['24'].$value,
    '32': rawTokens.space['32'].$value,
    '40': rawTokens.space['40'].$value,
    '48': rawTokens.space['48'].$value,
    '64': rawTokens.space['64'].$value,
    '80': rawTokens.space['80'].$value,
    neg2: rawTokens.space.neg2.$value,
    neg4: rawTokens.space.neg4.$value,
    inline: {
      iconLabel: rawTokens.space.inline.iconLabel.$value,
      tight: rawTokens.space.inline.tight.$value,
      default: rawTokens.space.inline.default.$value,
    },
    inset: {
      card: rawTokens.space.inset.card.$value,
      cardLoose: rawTokens.space.inset.cardLoose.$value,
      dialog: rawTokens.space.inset.dialog.$value,
    },
    stack: {
      field: rawTokens.space.stack.field.$value,
      section: rawTokens.space.stack.section.$value,
    },
    page: {
      compact: rawTokens.space.page.compact.$value,
      medium: rawTokens.space.page.medium.$value,
      expanded: rawTokens.space.page.expanded.$value,
    },
  },
  layout: {
    chatColumn: rawTokens.layout.chatColumn.$value,
    bubbleMax: rawTokens.layout.bubbleMax.$value,
    deliveryMax: rawTokens.layout.deliveryMax.$value,
    companionDesktop: rawTokens.layout.companionDesktop.$value,
    companionCompact: rawTokens.layout.companionCompact.$value,
    panelWidth: rawTokens.layout.panelWidth.$value,
    panelInset: rawTokens.layout.panelInset.$value,
    panelMobileMaxHeight: rawTokens.layout.panelMobileMaxHeight.$value,
    settingsMax: rawTokens.layout.settingsMax.$value,
    settingsHeight: rawTokens.layout.settingsHeight.$value,
    settingsRail: rawTokens.layout.settingsRail.$value,
    dialogCompactMax: rawTokens.layout.dialogCompactMax.$value,
    cardMin: rawTokens.layout.cardMin.$value,
    splitLeftMin: rawTokens.layout.splitLeftMin.$value,
    splitRightMin: rawTokens.layout.splitRightMin.$value,
  },
  type: {
    minVisible: rawTokens.type.minVisible.$value,
    lineHeight: {
      brand: rawTokens.type.lineHeight.brand.$value,
      title: rawTokens.type.lineHeight.title.$value,
      heading: rawTokens.type.lineHeight.heading.$value,
      bodyReading: rawTokens.type.lineHeight.bodyReading.$value,
      bodyUi: rawTokens.type.lineHeight.bodyUi.$value,
      small: rawTokens.type.lineHeight.small.$value,
      label: rawTokens.type.lineHeight.label.$value,
      caption: rawTokens.type.lineHeight.caption.$value,
      eyebrow: rawTokens.type.lineHeight.eyebrow.$value,
    },
    weight: {
      body: rawTokens.type.weight.body.$value,
      label: rawTokens.type.weight.label.$value,
      heading: rawTokens.type.weight.heading.$value,
      eyebrow: rawTokens.type.weight.eyebrow.$value,
    },
    tracking: {
      body: rawTokens.type.tracking.body.$value,
      eyebrow: rawTokens.type.tracking.eyebrow.$value,
    },
  },
  state: {
    disabledOpacity: rawTokens.state.disabledOpacity.$value,
    hoverAlpha: rawTokens.state.hoverAlpha.$value,
    pressAlpha: rawTokens.state.pressAlpha.$value,
    focusWidth: rawTokens.state.focusWidth.$value,
    focusOffset: rawTokens.state.focusOffset.$value,
  },
  icon: {
    '16': rawTokens.icon['16'].$value,
    '18': rawTokens.icon['18'].$value,
    '20': rawTokens.icon['20'].$value,
    '24': rawTokens.icon['24'].$value,
    stroke: rawTokens.icon.stroke.$value,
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
    wide: rawTokens.breakpoint.wide.$value,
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
    '--ailora-selection-bg': `color-mix(in srgb, ${colors.accent} 10%, ${colors.panel})`,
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
    '--ailora-radius-xs': DESIGN_TOKENS.dimension.radiusXs,
    '--ailora-space-0': DESIGN_TOKENS.space['0'],
    '--ailora-space-2': DESIGN_TOKENS.space['2'],
    '--ailora-space-4': DESIGN_TOKENS.space['4'],
    '--ailora-space-6': DESIGN_TOKENS.space['6'],
    '--ailora-space-8': DESIGN_TOKENS.space['8'],
    '--ailora-space-10': DESIGN_TOKENS.space['10'],
    '--ailora-space-12': DESIGN_TOKENS.space['12'],
    '--ailora-space-16': DESIGN_TOKENS.space['16'],
    '--ailora-space-20': DESIGN_TOKENS.space['20'],
    '--ailora-space-24': DESIGN_TOKENS.space['24'],
    '--ailora-space-32': DESIGN_TOKENS.space['32'],
    '--ailora-space-40': DESIGN_TOKENS.space['40'],
    '--ailora-space-48': DESIGN_TOKENS.space['48'],
    '--ailora-space-64': DESIGN_TOKENS.space['64'],
    '--ailora-space-80': DESIGN_TOKENS.space['80'],
    '--ailora-space-neg-2': DESIGN_TOKENS.space.neg2,
    '--ailora-space-neg-4': DESIGN_TOKENS.space.neg4,
    '--ailora-space-inline-icon-label': DESIGN_TOKENS.space.inline.iconLabel,
    '--ailora-space-inline-tight': DESIGN_TOKENS.space.inline.tight,
    '--ailora-space-inline-default': DESIGN_TOKENS.space.inline.default,
    '--ailora-space-inset-card': DESIGN_TOKENS.space.inset.card,
    '--ailora-space-inset-card-loose': DESIGN_TOKENS.space.inset.cardLoose,
    '--ailora-space-inset-dialog': DESIGN_TOKENS.space.inset.dialog,
    '--ailora-space-stack-field': DESIGN_TOKENS.space.stack.field,
    '--ailora-space-stack-section': DESIGN_TOKENS.space.stack.section,
    '--ailora-space-page-compact': DESIGN_TOKENS.space.page.compact,
    '--ailora-space-page-medium': DESIGN_TOKENS.space.page.medium,
    '--ailora-space-page-expanded': DESIGN_TOKENS.space.page.expanded,
    '--ailora-layout-chat-column': DESIGN_TOKENS.layout.chatColumn,
    '--ailora-layout-bubble-max': DESIGN_TOKENS.layout.bubbleMax,
    '--ailora-layout-delivery-max': DESIGN_TOKENS.layout.deliveryMax,
    '--ailora-layout-companion-desktop': DESIGN_TOKENS.layout.companionDesktop,
    '--ailora-layout-companion-compact': DESIGN_TOKENS.layout.companionCompact,
    '--ailora-layout-panel-width': DESIGN_TOKENS.layout.panelWidth,
    '--ailora-layout-panel-inset': DESIGN_TOKENS.layout.panelInset,
    '--ailora-layout-panel-mobile-max-height': DESIGN_TOKENS.layout.panelMobileMaxHeight,
    '--ailora-layout-settings-max': DESIGN_TOKENS.layout.settingsMax,
    '--ailora-layout-settings-height': DESIGN_TOKENS.layout.settingsHeight,
    '--ailora-layout-settings-rail': DESIGN_TOKENS.layout.settingsRail,
    '--ailora-layout-dialog-compact-max': DESIGN_TOKENS.layout.dialogCompactMax,
    '--ailora-layout-card-min': DESIGN_TOKENS.layout.cardMin,
    '--ailora-layout-split-left-min': DESIGN_TOKENS.layout.splitLeftMin,
    '--ailora-layout-split-right-min': DESIGN_TOKENS.layout.splitRightMin,
    '--ailora-type-min-visible': DESIGN_TOKENS.type.minVisible,
    '--ailora-leading-brand': String(DESIGN_TOKENS.type.lineHeight.brand),
    '--ailora-leading-title': String(DESIGN_TOKENS.type.lineHeight.title),
    '--ailora-leading-heading': String(DESIGN_TOKENS.type.lineHeight.heading),
    '--ailora-leading-body-reading': String(DESIGN_TOKENS.type.lineHeight.bodyReading),
    '--ailora-leading-body-ui': String(DESIGN_TOKENS.type.lineHeight.bodyUi),
    '--ailora-leading-small': String(DESIGN_TOKENS.type.lineHeight.small),
    '--ailora-leading-label': String(DESIGN_TOKENS.type.lineHeight.label),
    '--ailora-leading-caption': String(DESIGN_TOKENS.type.lineHeight.caption),
    '--ailora-leading-eyebrow': String(DESIGN_TOKENS.type.lineHeight.eyebrow),
    '--ailora-weight-body': String(DESIGN_TOKENS.type.weight.body),
    '--ailora-weight-label': String(DESIGN_TOKENS.type.weight.label),
    '--ailora-weight-heading': String(DESIGN_TOKENS.type.weight.heading),
    '--ailora-weight-eyebrow': String(DESIGN_TOKENS.type.weight.eyebrow),
    '--ailora-tracking-body': DESIGN_TOKENS.type.tracking.body,
    '--ailora-tracking-eyebrow': DESIGN_TOKENS.type.tracking.eyebrow,
    '--ailora-state-disabled-opacity': String(DESIGN_TOKENS.state.disabledOpacity),
    '--ailora-state-hover-layer':
      'color-mix(in srgb, ' +
      colors.ink +
      ' ' +
      Math.round(DESIGN_TOKENS.state.hoverAlpha * 100) +
      '%, transparent)',
    '--ailora-state-press-layer':
      'color-mix(in srgb, ' +
      colors.ink +
      ' ' +
      Math.round(DESIGN_TOKENS.state.pressAlpha * 100) +
      '%, transparent)',
    '--ailora-focus-width': DESIGN_TOKENS.state.focusWidth,
    '--ailora-focus-offset': DESIGN_TOKENS.state.focusOffset,
    '--ailora-icon-16': DESIGN_TOKENS.icon['16'],
    '--ailora-icon-18': DESIGN_TOKENS.icon['18'],
    '--ailora-icon-20': DESIGN_TOKENS.icon['20'],
    '--ailora-icon-24': DESIGN_TOKENS.icon['24'],
    '--ailora-icon-stroke': String(DESIGN_TOKENS.icon.stroke),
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
    '--ailora-breakpoint-wide': DESIGN_TOKENS.breakpoint.wide,
    '--ailora-easing-spring': DESIGN_TOKENS.easing.spring,
    '--ailora-easing-spring-fallback': DESIGN_TOKENS.easing.springFallback,
    '--ailora-easing-calm': DESIGN_TOKENS.easing.calm,
  };
}

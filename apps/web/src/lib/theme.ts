import { resolveClientTheme } from './core/index.js';
import {
  THEME_IDS,
  getThemeColors,
  getThemePolarity,
  type ThemeId,
  type ThemePreference,
} from '@ailora/design-tokens';

import type { FontScale, MotionIntensity } from './types.js';

export const THEME_PREF_STORAGE_KEY = 'ailora_theme_pref';
export const FONT_SCALE_STORAGE_KEY = 'ailora_font_scale';
export const MOTION_INTENSITY_STORAGE_KEY = 'ailora_motion_intensity';

export function getSavedMotionIntensity(): MotionIntensity {
  try {
    const raw = window.localStorage.getItem(MOTION_INTENSITY_STORAGE_KEY);
    if (raw === 'full' || raw === 'soft' || raw === 'off') {
      return raw;
    }
  } catch {
    // Storage access blocked
  }
  return 'full';
}

export function applyMotionIntensity(intensity: MotionIntensity): MotionIntensity {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.motion = intensity;
  }
  try {
    window.localStorage.setItem(MOTION_INTENSITY_STORAGE_KEY, intensity);
  } catch {
    // Non-fatal in private browsing
  }
  return intensity;
}

export function getSavedFontScale(): FontScale {
  try {
    const raw = window.localStorage.getItem(FONT_SCALE_STORAGE_KEY);
    if (
      raw === 'small' ||
      raw === 'compact' ||
      raw === 'comfortable' ||
      raw === 'large' ||
      raw === 'xlarge'
    ) {
      return raw;
    }
  } catch {
    // Storage access blocked
  }
  return 'comfortable';
}

export function applyFontScale(scale: FontScale): FontScale {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.fontScale = scale;
  }
  try {
    window.localStorage.setItem(FONT_SCALE_STORAGE_KEY, scale);
  } catch {
    // Non-fatal in private browsing
  }
  return scale;
}

export interface ThemePreviewPalette {
  readonly canvas: string;
  readonly paper: string;
  readonly elevated: string;
  readonly ink: string;
  readonly muted: string;
  readonly seal: string;
  readonly accent: string;
  readonly success: string;
  readonly amber: string;
  readonly danger: string;
}

function themePreview(themeId: ThemeId): ThemePreviewPalette {
  const colors = getThemeColors(themeId);
  return {
    canvas: colors.bg,
    paper: colors.panel,
    elevated: colors.elevated,
    ink: colors.ink,
    muted: colors.muted,
    seal: colors.accentSeal,
    accent: colors.accent,
    success: colors.success,
    amber: colors.accentAmber,
    danger: colors.danger,
  };
}

export interface ThemeOptionMeta {
  readonly id: ThemePreference;
  readonly dotColor: string;
  readonly preview?: ThemePreviewPalette | undefined;
  readonly lightPreview?: ThemePreviewPalette | undefined;
  readonly darkPreview?: ThemePreviewPalette | undefined;
}

export const THEME_OPTIONS: readonly ThemeOptionMeta[] = [
  {
    id: 'cotton-paper',
    dotColor: getThemeColors('cotton-paper').panel,
    preview: themePreview('cotton-paper'),
  },
  {
    id: 'celadon-mist',
    dotColor: getThemeColors('celadon-mist').panel,
    preview: themePreview('celadon-mist'),
  },
  {
    id: 'midnight-study',
    dotColor: getThemeColors('midnight-study').panel,
    preview: themePreview('midnight-study'),
  },
  {
    id: 'ink-slate',
    dotColor: getThemeColors('ink-slate').panel,
    preview: themePreview('ink-slate'),
  },
  {
    id: 'system',
    dotColor: `linear-gradient(135deg, ${getThemeColors('cotton-paper').panel} 50%, ${getThemeColors('midnight-study').panel} 50%)`,
    lightPreview: themePreview('cotton-paper'),
    darkPreview: themePreview('midnight-study'),
  },
];

export function getSavedThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_PREF_STORAGE_KEY);
    if (raw === 'system' || (raw && (THEME_IDS as readonly string[]).includes(raw))) {
      return raw as ThemePreference;
    }
  } catch {
    // Storage access blocked
  }
  return 'cotton-paper';
}

export function prefersDarkScheme(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

export function prefersReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'off') {
    return true;
  }
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)')?.matches === true
  );
}

function writeThemeToDocument(preference: ThemePreference): ThemeId {
  const bundle = resolveClientTheme(preference, prefersDarkScheme());
  const resolved = bundle.themeId;
  const polarity = getThemePolarity(resolved);
  const colors = bundle.colors;

  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themePref = preference;
  root.style.colorScheme = polarity;
  root.style.backgroundColor = colors.bg;

  for (const [cssVar, value] of Object.entries(bundle.cssVariables)) {
    root.style.setProperty(cssVar, value);
  }

  const colorMeta = document.querySelector('meta[name="color-scheme"]');
  if (colorMeta) {
    colorMeta.setAttribute('content', polarity);
  }
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.setAttribute('content', colors.bg);
  }

  try {
    window.localStorage.setItem(THEME_PREF_STORAGE_KEY, preference);
  } catch {
    // Non-fatal in private browsing
  }

  return resolved;
}

export function applyClientTheme(
  preference: ThemePreference,
  options: { animate?: boolean | undefined } = {},
): ThemeId {
  if (
    options.animate &&
    !prefersReducedMotion() &&
    typeof document.startViewTransition === 'function'
  ) {
    let resolved: ThemeId = resolveClientTheme(preference, prefersDarkScheme()).themeId;
    document.startViewTransition(() => {
      resolved = writeThemeToDocument(preference);
    });
    return resolved;
  }

  return writeThemeToDocument(preference);
}

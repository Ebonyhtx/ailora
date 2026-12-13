import { resolveClientTheme } from '@ailora/core';
import {
  THEME_IDS,
  getThemePolarity,
  type ThemeId,
  type ThemePreference,
} from '@ailora/design-tokens';

import type { FontScale } from './types.js';

export const THEME_PREF_STORAGE_KEY = 'ailora_theme_pref';
export const FONT_SCALE_STORAGE_KEY = 'ailora_font_scale';

export function getSavedFontScale(): FontScale {
  try {
    const raw = window.localStorage.getItem(FONT_SCALE_STORAGE_KEY);
    if (raw === 'compact' || raw === 'comfortable' || raw === 'large') {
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

export interface ThemeOptionMeta {
  readonly id: ThemePreference;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly dotColor: string;
}

export const THEME_OPTIONS: readonly ThemeOptionMeta[] = [
  { id: 'cotton-paper', labelZh: '棉纸 · 暖灯', labelEn: 'Cotton Paper', dotColor: '#f5f2eb' },
  { id: 'celadon-mist', labelZh: '青瓷 · 晴昼', labelEn: 'Celadon Mist', dotColor: '#f0f4f2' },
  { id: 'midnight-study', labelZh: '夜读 · 炭纸', labelEn: 'Midnight Study', dotColor: '#161614' },
  { id: 'ink-slate', labelZh: '墨岩 · 深蓝', labelEn: 'Ink Slate', dotColor: '#13161a' },
  {
    id: 'system',
    labelZh: '跟随系统',
    labelEn: 'System',
    dotColor: 'linear-gradient(135deg, #f5f2eb 50%, #161614 50%)',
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
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

const SURFACE_OVERRIDES: Readonly<
  Record<
    ThemeId,
    {
      readonly canvas: string;
      readonly paper: string;
      readonly elevated: string;
      readonly subtle: string;
      readonly ribbon: string;
      readonly userBubble: string;
      readonly userBubbleInk: string;
      readonly textSecondary: string;
      readonly textMuted: string;
      readonly borderSubtle: string;
      readonly borderStrong: string;
      readonly accentSeal: string;
      readonly accentSealInk: string;
      readonly accentInk: string;
      readonly scrollbarThumb: string;
    }
  >
> = {
  'cotton-paper': {
    canvas: '#f3eee3',
    paper: '#faf7f0',
    elevated: '#fffdf8',
    subtle: '#e7dfd0',
    ribbon: 'rgba(250, 247, 240, 0.92)',
    userBubble: '#282420',
    userBubbleInk: '#faf7f0',
    textSecondary: '#544d44',
    textMuted: '#7c7267',
    borderSubtle: 'rgba(38, 34, 29, 0.085)',
    borderStrong: 'rgba(38, 34, 29, 0.18)',
    accentSeal: '#b84e30',
    accentSealInk: '#ffffff',
    accentInk: '#282420',
    scrollbarThumb: 'rgba(98, 91, 82, 0.24)',
  },
  'celadon-mist': {
    canvas: '#eef3ef',
    paper: '#f7faf8',
    elevated: '#ffffff',
    subtle: '#dce7e0',
    ribbon: 'rgba(247, 250, 248, 0.92)',
    userBubble: '#26312d',
    userBubbleInk: '#f7faf8',
    textSecondary: '#47544f',
    textMuted: '#687771',
    borderSubtle: 'rgba(31, 40, 37, 0.09)',
    borderStrong: 'rgba(31, 40, 37, 0.19)',
    accentSeal: '#b2503a',
    accentSealInk: '#ffffff',
    accentInk: '#26312d',
    scrollbarThumb: 'rgba(71, 84, 79, 0.24)',
  },
  'midnight-study': {
    canvas: '#141210',
    paper: '#1e1b17',
    elevated: '#29241f',
    subtle: '#352f28',
    ribbon: 'rgba(30, 27, 23, 0.92)',
    userBubble: '#3e372f',
    userBubbleInk: '#f5efe4',
    textSecondary: '#c5bbb0',
    textMuted: '#9a9085',
    borderSubtle: 'rgba(237, 230, 218, 0.10)',
    borderStrong: 'rgba(237, 230, 218, 0.22)',
    accentSeal: '#e07d5f',
    accentSealInk: '#191411',
    accentInk: '#efe7da',
    scrollbarThumb: 'rgba(197, 187, 176, 0.26)',
  },
  'ink-slate': {
    canvas: '#101417',
    paper: '#171d22',
    elevated: '#212930',
    subtle: '#2c3740',
    ribbon: 'rgba(23, 29, 34, 0.92)',
    userBubble: '#303d48',
    userBubbleInk: '#eef3f7',
    textSecondary: '#bcc8d0',
    textMuted: '#8f9da6',
    borderSubtle: 'rgba(227, 233, 237, 0.10)',
    borderStrong: 'rgba(227, 233, 237, 0.22)',
    accentSeal: '#dc7d65',
    accentSealInk: '#121619',
    accentInk: '#e6eef3',
    scrollbarThumb: 'rgba(188, 200, 208, 0.26)',
  },
};

function writeThemeToDocument(preference: ThemePreference): ThemeId {
  const bundle = resolveClientTheme(preference, prefersDarkScheme());
  const resolved = bundle.themeId;
  const polarity = getThemePolarity(resolved);
  const colors = bundle.colors;
  const surface = SURFACE_OVERRIDES[resolved];

  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themePref = preference;
  root.style.colorScheme = polarity;
  root.style.backgroundColor = surface.canvas;

  for (const [cssVar, value] of Object.entries(bundle.cssVariables)) {
    root.style.setProperty(cssVar, value);
  }

  root.style.setProperty('--ailora-surface-canvas', surface.canvas);
  root.style.setProperty('--ailora-surface-paper', surface.paper);
  root.style.setProperty('--ailora-surface-elevated', surface.elevated);
  root.style.setProperty('--ailora-surface-subtle', surface.subtle);
  root.style.setProperty('--ailora-surface-ribbon', surface.ribbon);
  root.style.setProperty('--ailora-surface-user-bubble', surface.userBubble);
  root.style.setProperty('--ailora-user-bubble-ink', surface.userBubbleInk);
  root.style.setProperty('--ailora-text-primary', colors.ink);
  root.style.setProperty('--ailora-text-secondary', surface.textSecondary);
  root.style.setProperty('--ailora-text-muted', surface.textMuted);
  root.style.setProperty('--ailora-accent-seal', surface.accentSeal);
  root.style.setProperty('--ailora-accent-seal-ink', surface.accentSealInk);
  root.style.setProperty('--ailora-accent-ink', surface.accentInk);
  root.style.setProperty('--ailora-accent-indigo', colors.accent);
  root.style.setProperty('--ailora-border-subtle', surface.borderSubtle);
  root.style.setProperty('--ailora-border-strong', surface.borderStrong);
  root.style.setProperty('--ailora-scrollbar-thumb', surface.scrollbarThumb);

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

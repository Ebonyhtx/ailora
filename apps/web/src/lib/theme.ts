import { resolveClientTheme } from '@ailora/core';
import {
  THEME_IDS,
  getThemePolarity,
  type ThemeId,
  type ThemePreference,
} from '@ailora/design-tokens';

export const THEME_PREF_STORAGE_KEY = 'ailora_theme_pref';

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

  root.style.setProperty('--ailora-surface-canvas', colors.bg);
  root.style.setProperty('--ailora-surface-paper', colors.panel);
  root.style.setProperty('--ailora-surface-elevated', colors.chatBg);
  root.style.setProperty('--ailora-surface-subtle', colors.panelSubtle);
  root.style.setProperty('--ailora-surface-user-bubble', colors.meBubble);
  root.style.setProperty('--ailora-user-bubble-ink', polarity === 'dark' ? colors.ink : '#faf7f0');
  root.style.setProperty('--ailora-text-primary', colors.ink);
  root.style.setProperty('--ailora-text-secondary', colors.muted);
  root.style.setProperty('--ailora-text-muted', colors.muted);
  root.style.setProperty('--ailora-accent-seal', colors.coralDeep);
  root.style.setProperty('--ailora-accent-indigo', colors.accent);
  root.style.setProperty('--ailora-border-subtle', colors.line);
  root.style.setProperty('--ailora-border-strong', colors.line);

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

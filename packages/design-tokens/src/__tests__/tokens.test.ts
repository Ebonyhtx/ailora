import { describe, expect, it } from 'vitest';
import {
  DESIGN_TOKENS,
  THEME_IDS,
  auditThemeContrast,
  contrastRatio,
  getThemeColors,
  getThemePolarity,
  getThemeShadows,
  resolveThemeId,
  toCssVariables,
} from '../index.js';

describe('@ailora/design-tokens palette & themes', () => {
  it('resolves system theme preference and polarity accurately', () => {
    expect(resolveThemeId('system', false)).toBe('cotton-paper');
    expect(resolveThemeId('system', true)).toBe('midnight-study');
    expect(resolveThemeId('celadon-mist', true)).toBe('celadon-mist');
    expect(getThemePolarity('cotton-paper')).toBe('light');
    expect(getThemePolarity('celadon-mist')).toBe('light');
    expect(getThemePolarity('midnight-study')).toBe('dark');
    expect(getThemePolarity('ink-slate')).toBe('dark');
  });

  it('produces complete CSS custom properties without DOM dependency', () => {
    const lightVars = toCssVariables('cotton-paper');
    expect(lightVars['--ailora-bg']).toBe('#f7f7f5');
    expect(lightVars['--ailora-panel']).toBe('#ffffff');
    expect(lightVars['--ailora-panel-subtle']).toBe('#f1f1ee');
    expect(lightVars['--ailora-ink']).toBe('#141413');
    expect(lightVars['--ailora-me-bubble']).toBe('#18181b');
    expect(lightVars['--ailora-user-bubble-ink']).toBe('#fafafa');
    expect(lightVars['--ailora-coral']).toBe('#c2412d');
    expect(DESIGN_TOKENS.texture.paperGrainOpacityLight).toBe(0);
    expect(DESIGN_TOKENS.texture.paperGrainOpacityDark).toBe(0);
    expect(lightVars['--ailora-grain-opacity']).toBe('0');
    expect(lightVars['--ailora-font-serif']).toContain('"Newsreader Variable"');
    expect(lightVars['--ailora-font-serif']).toContain('"Noto Serif SC Variable"');
    expect(lightVars['--ailora-font-sans']).toContain('Noto Sans SC Variable');
    expect(lightVars['--ailora-surface-elevated']).toBe('#ffffff');
    expect(lightVars['--ailora-text-secondary']).toBe('#3f3f3c');
    expect(lightVars['--ailora-accent-seal']).toBe('#c2412d');
    expect(lightVars['--ailora-motion-micro']).toBe('100ms');
    expect(lightVars['--ailora-motion-wing']).toBe('480ms');
    expect(lightVars['--ailora-z-panel']).toBe('40');
    expect(lightVars['--ailora-z-popover']).toBe('60');
    expect(lightVars['--ailora-breakpoint-mobile']).toBe('640px');
    expect(lightVars['--ailora-breakpoint-wide']).toBe('1440px');
    expect(lightVars['--ailora-radius-xs']).toBe('6px');
    expect(lightVars['--ailora-space-8']).toBe('8px');
    expect(lightVars['--ailora-space-inline-icon-label']).toBe('6px');
    expect(lightVars['--ailora-space-inset-card']).toBe('16px');
    expect(lightVars['--ailora-space-stack-section']).toBe('24px');
    expect(lightVars['--ailora-layout-chat-column']).toBe('720px');
    expect(lightVars['--ailora-layout-bubble-max']).toBe('590px');
    expect(lightVars['--ailora-layout-settings-max']).toBe('1060px');
    expect(lightVars['--ailora-type-min-visible']).toBe('12px');
    expect(lightVars['--ailora-leading-body-reading']).toBe('1.8');
    expect(lightVars['--ailora-focus-width']).toBe('2px');
    expect(lightVars['--ailora-state-disabled-opacity']).toBe('0.45');
    expect(lightVars['--ailora-state-hover-layer']).toContain('color-mix');
    expect(lightVars['--ailora-icon-20']).toBe('20px');
    expect(DESIGN_TOKENS.breakpoint.wide).toBe('1440px');
    expect(DESIGN_TOKENS.layout.panelWidth).toBe('312px');
    expect(lightVars['--ailora-action-bg']).toBeTruthy();
    expect(lightVars['--ailora-selection-bg']).toBeTruthy();
    expect(lightVars['--ailora-scrollbar-thumb']).toBeTruthy();
    expect(lightVars['--ailora-shadow-card']).toBe(getThemeShadows('cotton-paper').card);
    expect(lightVars['--ailora-shadow-overlay']).toContain('rgba(20, 20, 19');
    expect(lightVars['--ailora-highlight-top']).toBe('inset 0 1px 0 rgba(255, 255, 255, 0.22)');
    expect(lightVars['--ailora-sheen']).toBe('rgba(255, 255, 255, 0.22)');

    const darkVars = toCssVariables('ink-slate');
    expect(darkVars['--ailora-bg']).toBe('#0f1520');
    expect(darkVars['--ailora-grain-opacity']).toBe(
      String(DESIGN_TOKENS.texture.paperGrainOpacityDark),
    );
    expect(darkVars['--ailora-highlight-top']).toBe('inset 0 1px 0 rgba(255, 255, 255, 0.07)');
    expect(darkVars['--ailora-sheen']).toBe('rgba(255, 255, 255, 0.07)');

    const midnightVars = toCssVariables('midnight-study');
    expect(midnightVars['--ailora-highlight-top']).toBe('inset 0 1px 0 rgba(255, 255, 255, 0.07)');
    expect(midnightVars['--ailora-sheen']).toBe('rgba(255, 255, 255, 0.07)');
    for (const lightTheme of ['cotton-paper', 'celadon-mist'] as const) {
      expect(toCssVariables(lightTheme)['--ailora-highlight-top']).toBe(
        'inset 0 1px 0 rgba(255, 255, 255, 0.22)',
      );
      expect(toCssVariables(lightTheme)['--ailora-sheen']).toBe('rgba(255, 255, 255, 0.22)');
    }
  });

  it('defines the full semantic token set and distinct previews on all 4 themes', () => {
    const themes = THEME_IDS.map((id) => getThemeColors(id));
    for (const palette of themes) {
      for (const key of [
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
      ] as const) {
        expect(palette[key], `missing token ${key}`).toMatch(/^#|rgba\(/);
      }
      expect(palette.elevated).not.toBe(palette.bg);
      expect(palette.accentSeal).not.toBe(palette.accentInk);
    }
    const signatures = new Set(themes.map((p) => `${p.bg}:${p.panel}:${p.accentSeal}:${p.ink}`));
    expect(signatures.size).toBe(THEME_IDS.length);
    const shadowSignatures = new Set(
      THEME_IDS.map((id) => {
        const shadows = getThemeShadows(id);
        for (const key of ['soft', 'card', 'lifted', 'island', 'overlay'] as const) {
          expect(shadows[key].length, `${id} shadow ${key}`).toBeGreaterThan(20);
        }
        return `${shadows.card}:${shadows.overlay}`;
      }),
    );
    expect(shadowSignatures.size).toBe(THEME_IDS.length);
  });

  it('passes WCAG 2.1 AA contrast checks on all 4 built-in themes', () => {
    for (const id of THEME_IDS) {
      const palette = getThemeColors(id);
      const audit = auditThemeContrast(palette);
      expect(audit.failures, `Theme ${id} contrast failures`).toEqual([]);
      expect(audit.ok).toBe(true);
      // Guard the expanded matrix: every text token × surface plus inverse pairs must be checked.
      for (const key of [
        'textMuted/panel',
        'textMuted/elevated',
        'textSecondary/surfaceSubtle',
        'accentSeal/panel',
        'accentAmber/elevated',
        'accentSealInk/accentSeal',
        'actionInk/actionBg',
        'meBubbleInk/meBubble',
      ]) {
        expect(audit.ratios[key], `Theme ${id} missing check ${key}`).toBeGreaterThan(0);
      }
      expect(Object.keys(audit.ratios).length).toBeGreaterThanOrEqual(60);
    }
  });

  it('flags inaccessible low-contrast custom palettes', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 1);
    const badPalette = {
      ...getThemeColors('cotton-paper'),
      ink: '#dcd7cd',
      muted: '#e4dfd6',
    };
    const audit = auditThemeContrast(badPalette);
    expect(audit.ok).toBe(false);
    expect(audit.failures.length).toBeGreaterThanOrEqual(4);
  });

  it('flags custom palettes that only break a newly covered surface or inverse pair', () => {
    const base = getThemeColors('cotton-paper');
    const mutedOnElevated = auditThemeContrast({
      ...base,
      textMuted: base.elevated,
    });
    expect(mutedOnElevated.failures.map((f) => f.pair)).toContain('textMuted/elevated');

    const inverseSeal = auditThemeContrast({
      ...base,
      accentSealInk: base.accentSeal,
    });
    expect(inverseSeal.failures.map((f) => f.pair)).toContain('accentSealInk/accentSeal');

    const bubbleInk = auditThemeContrast({
      ...base,
      meBubbleInk: base.meBubble,
    });
    expect(bubbleInk.failures.map((f) => f.pair)).toContain('meBubbleInk/meBubble');
  });
});

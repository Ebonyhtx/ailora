import type { ThemeColorTokens } from './palette.js';

export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface ContrastFailure {
  readonly pair: string;
  readonly ratio: number;
  readonly required: number;
}

export interface ContrastAuditResult {
  readonly ok: boolean;
  readonly ratios: Readonly<Record<string, number>>;
  readonly failures: readonly ContrastFailure[];
}

export function parseHexColor(hex: string): RgbColor {
  const normalized = hex.trim();
  const shortMatch = /^#([0-9a-fA-F]{3})$/.exec(normalized);
  if (shortMatch?.[1]) {
    const [c0, c1, c2] = shortMatch[1].split('');
    return {
      r: Number.parseInt(`${c0}${c0}`, 16),
      g: Number.parseInt(`${c1}${c1}`, 16),
      b: Number.parseInt(`${c2}${c2}`, 16),
    };
  }
  const fullMatch = /^#([0-9a-fA-F]{6})$/.exec(normalized);
  if (fullMatch?.[1]) {
    const raw = fullMatch[1];
    return {
      r: Number.parseInt(raw.slice(0, 2), 16),
      g: Number.parseInt(raw.slice(2, 4), 16),
      b: Number.parseInt(raw.slice(4, 6), 16),
    };
  }
  throw new Error(`Invalid hex color: "${hex}"`);
}

function linearizeChannel(channel255: number): number {
  const srgb = channel255 / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(hex: string): number {
  const { r, g, b } = parseHexColor(hex);
  return 0.2126 * linearizeChannel(r) + 0.7152 * linearizeChannel(g) + 0.0722 * linearizeChannel(b);
}

export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Audits a palette against WCAG 2.1 AA thresholds. Every text-bearing token must reach
 * 4.5:1 on every surface it can sit on; decorative/UI accents must reach at least 3:1.
 */
export function auditThemeContrast(palette: ThemeColorTokens): ContrastAuditResult {
  const checks: Array<[string, string, string, number]> = [];
  const surfaces = [
    ['bg', palette.bg],
    ['chatBg', palette.chatBg],
    ['panel', palette.panel],
    ['panelSubtle', palette.panelSubtle],
    ['elevated', palette.elevated],
    ['surfaceSubtle', palette.surfaceSubtle],
  ] as const;
  const textTokens = [
    ['ink', palette.ink],
    ['muted', palette.muted],
    ['textSecondary', palette.textSecondary],
    ['textMuted', palette.textMuted],
    ['accent', palette.accent],
    ['accentSeal', palette.accentSeal],
    ['accentAmber', palette.accentAmber],
    ['success', palette.success],
    ['danger', palette.danger],
  ] as const;

  for (const [tokenName, tokenValue] of textTokens) {
    for (const [surfaceName, surfaceValue] of surfaces) {
      checks.push([`${tokenName}/${surfaceName}`, tokenValue, surfaceValue, 4.5]);
    }
  }
  for (const [tokenName, tokenValue] of [
    ['accentSeal', palette.accentSeal],
    ['success', palette.success],
    ['danger', palette.danger],
    ['coral', palette.coral],
  ] as const) {
    for (const [surfaceName, surfaceValue] of [
      ['panel', palette.panel],
      ['bg', palette.bg],
      ['surfaceSubtle', palette.surfaceSubtle],
    ] as const) {
      checks.push([`${tokenName}/${surfaceName}`, tokenValue, surfaceValue, 3.0]);
    }
  }
  checks.push(
    ['accentSealInk/accentSeal', palette.accentSealInk, palette.accentSeal, 4.5],
    ['actionInk/actionBg', palette.panel, palette.accent, 4.5],
    ['meBubbleInk/meBubble', palette.meBubbleInk, palette.meBubble, 4.5],
  );

  const ratios: Record<string, number> = {};
  const failures: ContrastFailure[] = [];

  for (const [pair, fg, bg, required] of checks) {
    let rawRatio = 0;
    try {
      rawRatio = contrastRatio(fg, bg);
    } catch {
      rawRatio = 0;
    }
    const ratio = Math.round(rawRatio * 100) / 100;
    ratios[pair] = ratio;
    if (rawRatio < required) {
      failures.push({ pair, ratio, required });
    }
  }

  return {
    ok: failures.length === 0,
    ratios,
    failures,
  };
}

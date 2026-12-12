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
 * Audits a palette against WCAG 2.1 AA thresholds (4.5:1 for primary/secondary text on panels/canvas,
 * 3.0:1 minimum for UI/semantic accents).
 */
export function auditThemeContrast(palette: ThemeColorTokens): ContrastAuditResult {
  const checks: ReadonlyArray<readonly [string, string, string, number]> = [
    ['ink/bg', palette.ink, palette.bg, 4.5],
    ['ink/chatBg', palette.ink, palette.chatBg, 4.5],
    ['ink/panel', palette.ink, palette.panel, 4.5],
    ['ink/panelSubtle', palette.ink, palette.panelSubtle, 4.5],
    ['muted/panel', palette.muted, palette.panel, 4.5],
    ['accent/panel', palette.accent, palette.panel, 3.0],
    ['coral/panel', palette.coral, palette.panel, 3.0],
    ['success/panel', palette.success, palette.panel, 3.0],
    ['danger/panel', palette.danger, palette.panel, 3.0],
  ];

  const ratios: Record<string, number> = {};
  const failures: ContrastFailure[] = [];

  for (const [pair, fg, bg, required] of checks) {
    let ratio = 0;
    try {
      ratio = Math.round(contrastRatio(fg, bg) * 100) / 100;
    } catch {
      ratio = 0;
    }
    ratios[pair] = ratio;
    if (ratio < required) {
      failures.push({ pair, ratio, required });
    }
  }

  return {
    ok: failures.length === 0,
    ratios,
    failures,
  };
}

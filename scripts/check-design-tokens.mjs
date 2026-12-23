#!/usr/bin/env node
/**
 * Design-token consumption guard (ADR-0081).
 *
 * Enforces that the stylesheet layer actually consumes the DTCG design tokens:
 *  - spacing properties use --ailora-space-* tokens (or documented responsive expressions);
 *  - global media queries use the canonical window classes only;
 *  - visible text respects the 12px floor and font sizes are tokenized;
 *  - border radii use the radius ladder (or explicit >=24px shape geometry);
 *  - elevation shadows use theme-tinted --ailora-shadow-* tokens;
 *  - key layout/dimension tokens are referenced from CSS instead of sitting unused.
 *
 * Narrow documented exceptions live in ALLOWLIST below; new exceptions require updating
 * the ADR and this file deliberately.
 *
 * Usage:
 *   node scripts/check-design-tokens.mjs [--self-test]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STYLES_DIR = join(ROOT, 'apps', 'web', 'src', 'styles');

const SPACING_PROPS = new Set([
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'padding-inline',
  'padding-inline-start',
  'padding-inline-end',
  'padding-block',
  'padding-block-start',
  'padding-block-end',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'margin-inline',
  'margin-inline-start',
  'margin-inline-end',
  'margin-block',
  'margin-block-start',
  'margin-block-end',
  'gap',
  'row-gap',
  'column-gap',
]);

const ALLOWED_MAX_WIDTHS = new Set([359, 639, 767, 1023]);
const ALLOWED_MIN_WIDTHS = new Set([640, 768, 1024, 1440]);

// Documented shape/geometry exceptions (not part of the spacing rhythm).
const SPACING_ALLOWLIST = new Set([
  'desk-batch22.css|margin|-190px 0 0 -190px',
  'desk-material.css|margin-top|-10px',
  'desk-batch22.css|padding-block|0.08em',
  'desk-batch22.css|margin-block|-0.08em',
  'desk-system.css|margin-top|13vh',
  'desk-shell.css|padding-inline-start|1.4em',
  'desk-shell.css|margin-block-start|0.28em',
]);

const GEOMETRY_RADIUS_SELECTOR =
  /top-companion-trigger|top-companion-media-wrap|companion-halo|companion-portrait-lg|top-companion-media/;

function splitShadowLayers(value) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function selectorAt(text, index) {
  const open = text.lastIndexOf('{', index);
  if (open < 0) return '';
  const prev = Math.max(
    text.lastIndexOf('}', open),
    text.lastIndexOf('{', open - 1),
    text.lastIndexOf(';', open),
  );
  return text.slice(prev + 1, open).trim();
}

const REQUIRED_CONSUMED_TOKENS = [
  '--ailora-chat-max-width',
  '--ailora-touch-target-min',
  '--ailora-layout-chat-column',
  '--ailora-layout-bubble-max',
  '--ailora-layout-delivery-max',
  '--ailora-layout-companion-desktop',
  '--ailora-layout-companion-compact',
  '--ailora-layout-panel-width',
  '--ailora-layout-panel-inset',
  '--ailora-layout-settings-max',
  '--ailora-layout-settings-rail',
  '--ailora-layout-dialog-compact-max',
  '--ailora-layout-card-min',
  '--ailora-layout-split-left-min',
  '--ailora-layout-split-right-min',
];

export function analyzeCss(files, label = 'css') {
  const findings = [];
  const consumed = new Set();
  let spacingDecls = 0;
  let tokenizedSpacing = 0;

  for (const { name, source } of files) {
    const text = source.replace(/\/\*[\s\S]*?\*\//g, '');

    // 1. Media query widths
    for (const match of text.matchAll(/@media\s*([^{]+)\{/g)) {
      const condition = match[1];
      for (const m of condition.matchAll(/\(max-width:\s*(\d+(?:\.\d+)?)px\)/g)) {
        const n = Number(m[1]);
        if (!ALLOWED_MAX_WIDTHS.has(n)) {
          findings.push(
            `${name}: non-canonical media max-width ${n}px (use 639/767/1023 or documented 359)`,
          );
        }
      }
      for (const m of condition.matchAll(/\(min-width:\s*(\d+(?:\.\d+)?)px\)/g)) {
        const n = Number(m[1]);
        if (!ALLOWED_MIN_WIDTHS.has(n)) {
          findings.push(`${name}: non-canonical media min-width ${n}px (use 640/768/1024/1440)`);
        }
      }
    }

    // 2. CSS variable consumption
    for (const match of text.matchAll(/var\((--ailora-[a-z0-9-]+)/g)) consumed.add(match[1]);

    // 3. Declaration-level checks
    for (const match of text.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)(?:;|})/g)) {
      const prop = match[1];
      const rawValue = match[2].trim();
      const value = rawValue.replace(/\s*!important$/, '');
      const line = text.slice(0, match.index).split('\n').length;

      if (SPACING_PROPS.has(prop)) {
        spacingDecls += 1;
        const stripped = value
          .replace(/(?:var|env|calc|clamp|min|max)\((?:[^()]|\([^()]*\))*\)/g, '')
          .replace(/(?:var|env|calc|clamp|min|max)\((?:[^()]|\([^()]*\))*\)/g, '')
          .trim();
        const hasBareNumber = /(^|\s)-?0*[1-9]\d*(?:\.\d+)?(?=\s|$)/.test(stripped);
        const hasRawUnit =
          /\d+px/.test(stripped) || /\d+(?:\.\d+)?(?:em|rem|vh|vw|vmin|vmax|pt|%)/.test(stripped);
        if (SPACING_ALLOWLIST.has(`${name}|${prop}|${value}`)) {
          // documented geometry / optical / viewport exception
        } else if (hasBareNumber || hasRawUnit) {
          findings.push(
            `${name}:${line}: raw spacing number in "${prop}: ${value}" (use --ailora-space-*)`,
          );
        } else if (/var\(--ailora-space-/.test(value)) {
          tokenizedSpacing += 1;
        } else if (
          /^(?:0|auto|inherit|unset|initial|none)(?:\s+(?:0|auto|inherit|unset|initial|none))*$/.test(
            value,
          )
        ) {
          tokenizedSpacing += 1;
        } else if (/(?:var|env|calc|clamp|min|max)\(/.test(value)) {
          // responsive/derived expression with no bare literal outside functions
        } else if (/\d+px/.test(value)) {
          findings.push(
            `${name}:${line}: raw spacing in "${prop}: ${value}" (use --ailora-space-*)`,
          );
        } else {
          tokenizedSpacing += 1;
        }
      }

      if (prop === 'font-size' && /\d+(?:\.\d+)?px/.test(value)) {
        const sizes = [...value.matchAll(/(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
        if (sizes.some((n) => n < 12)) {
          findings.push(`${name}:${line}: font-size below 12px floor in "${value}"`);
        } else if (!/var\(|clamp\(/.test(value)) {
          findings.push(`${name}:${line}: raw font-size "${value}" (use --ailora-text-*)`);
        }
      }

      if (prop === 'border-radius' && /\d+(?:\.\d+)?px/.test(value)) {
        const selector = selectorAt(text, match.index);
        for (const m of value.matchAll(/(\d+(?:\.\d+)?)px/g)) {
          const n = Number(m[1]);
          if (n === 999) continue;
          if (n < 24) {
            findings.push(
              `${name}:${line}: raw border-radius ${n}px (use radius ladder xs/small/medium/card/pill)`,
            );
          } else if (!GEOMETRY_RADIUS_SELECTOR.test(selector)) {
            findings.push(
              `${name}:${line}: raw large border-radius ${n}px outside companion/portrait geometry in "${selector.slice(0, 60)}"`,
            );
          }
        }
      }

      if (prop === 'box-shadow' && value !== 'none') {
        for (const layer of splitShadowLayers(value)) {
          if (/inset|var\(|color-mix/.test(layer)) continue;
          if (/\brgba?\(/.test(layer)) {
            findings.push(
              `${name}:${line}: raw elevation shadow layer "${layer.slice(0, 60)}" (use --ailora-shadow-*)`,
            );
          }
        }
      }
    }
  }

  for (const token of REQUIRED_CONSUMED_TOKENS) {
    if (!consumed.has(token)) {
      findings.push(`[${label}] required token is not consumed by CSS: ${token}`);
    }
  }

  return { findings, spacingDecls, tokenizedSpacing, consumed };
}

function loadCssFiles() {
  return readdirSync(STYLES_DIR)
    .filter((name) => /^desk(?:-.*)?\.css$/.test(name))
    .map((name) => ({ name, source: readFileSync(join(STYLES_DIR, name), 'utf8') }));
}

function selfTest() {
  const bad = analyzeCss([
    {
      name: 'fixture.css',
      source: `
        .x { padding: 13px; font-size: 11px; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,.2); }
        .mixed { box-shadow: inset 0 1px 0 rgba(255,255,255,.2), 0 12px 34px rgba(0,0,0,.2); }
        .large { border-radius: 26px; padding-block: 0.08em; }
        @media (max-width: 760px) { .x { gap: 5px; } }
      `,
    },
  ]);
  const expected = [
    'raw spacing',
    'font-size below 12px',
    'raw border-radius',
    'raw elevation shadow',
    'raw large border-radius',
    'non-canonical media max-width',
  ];
  for (const needle of expected) {
    if (!bad.findings.some((f) => f.includes(needle))) {
      throw new Error(`self-test missing expected finding: ${needle}`);
    }
  }
  console.log('[design-tokens] self-test OK');
}

if (process.argv.includes('--self-test')) {
  selfTest();
  process.exit(0);
}

const files = loadCssFiles();
const { findings, spacingDecls, tokenizedSpacing } = analyzeCss(files);
if (findings.length > 0) {
  console.error(`[design-tokens] FAILED: ${findings.length} issue(s)`);
  for (const finding of findings) console.error(`- ${finding}`);
  process.exit(1);
}
const pct = spacingDecls > 0 ? Math.round((tokenizedSpacing / spacingDecls) * 100) : 100;
console.log(
  `[design-tokens] OK: ${files.length} stylesheets, spacing token coverage ${pct}% (${tokenizedSpacing}/${spacingDecls}), canonical breakpoints, radius/shadow/type tokens enforced.`,
);

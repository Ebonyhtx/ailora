#!/usr/bin/env node
/**
 * Guardrail enforcing Ailora's UI icon & primitive constitution:
 *  1) Zero hand-drawn `<svg>` UI icons outside vendored MIT `lucide-animated`
 *     and explicitly allowlisted non-icon artwork/charts (`AppSquircleIcon`,
 *     `ChatStream` line chart, `SoundRibbon` waveform, `StatusMark`,
 *     `animated-beam`, `animated-circular-progress-bar`, `ui/Spinner`).
 *  2) `components/motion/icons/index.tsx` may ONLY re-export vendored library icons
 *     (zero `<svg>` or `<path>` definitions).
 *  3) Top bookmark ribbon active indicator stays circular (`border-radius: 999px`).
 *  4) Native UI icon tiles (`settings-tab-icon`, `collection-type-icon`,
 *     `companion-routine-badge`) stay calm monochrome (zero rainbow `--tab-tint`/`--doc-tint`/`--rt-tint`).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = process.cwd();
const WEB_SRC = join(ROOT, 'apps', 'web', 'src');
const ALLOWED_SVG_FILES = new Set([
  'components/AppSquircleIcon.tsx',
  'components/chat/ChartBlock.tsx',
  'components/motion/SoundRibbon.tsx',
  'components/reactbits/StatusMark.tsx',
  'components/magicui/animated-beam.tsx',
  'components/magicui/animated-circular-progress-bar.tsx',
  'components/ui/Spinner.tsx',
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      const relDir = relative(WEB_SRC, full).split(sep).join('/');
      if (entry === '__tests__' || relDir === 'components/icons/lucide-animated') continue;
      walk(full, out);
    } else if (entry.endsWith('.tsx') || entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const errors = [];

for (const file of walk(WEB_SRC)) {
  const rel = relative(WEB_SRC, file).split(sep).join('/');
  const text = readFileSync(file, 'utf8');
  if (/<svg\b/.test(text) && !ALLOWED_SVG_FILES.has(rel)) {
    errors.push(`[ui-primitives] Disallowed hand-drawn <svg> in apps/web/src/${rel}`);
  }
}

const bridge = readFileSync(join(WEB_SRC, 'components', 'motion', 'icons', 'index.tsx'), 'utf8');
if (/<svg\b|<path\b|<circle\b|<rect\b/.test(bridge)) {
  errors.push(
    '[ui-primitives] motion/icons/index.tsx must only bridge open-source library icons (no hand-drawn SVG shapes).',
  );
}

const materialCss = readFileSync(join(WEB_SRC, 'styles', 'desk-material.css'), 'utf8');
const indicatorMatch = materialCss.match(/\.ribbon-nav-indicator\s*\{([^}]*)\}/);
if (
  !indicatorMatch ||
  (!indicatorMatch[1].includes('border-radius: 999px') &&
    !indicatorMatch[1].includes('border-radius: var(--ailora-radius-pill)'))
) {
  errors.push(
    '[ui-primitives] .ribbon-nav-indicator must keep a circular pill radius (999px or --ailora-radius-pill).',
  );
}

for (const cssRel of readdirSync(join(WEB_SRC, 'styles')).filter((name) => name.endsWith('.css'))) {
  const css = readFileSync(join(WEB_SRC, 'styles', cssRel), 'utf8');
  if (/--tab-tint:|--doc-tint:|--rt-tint:/.test(css)) {
    errors.push(
      `[ui-primitives] Rainbow icon tint variable found in ${cssRel}; keep native UI icons monochrome.`,
    );
  }
}

if (errors.length > 0) {
  for (const e of errors) console.error(e);
  process.exit(1);
}
console.log(
  '[ui-primitives] OK: zero hand-drawn UI SVG icons, circular ribbon indicator, monochrome native icons.',
);

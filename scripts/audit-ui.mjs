#!/usr/bin/env node
/* global document, window, getComputedStyle, Node, Element */
/**
 * Automated UI audit for Ailora's paper-and-ink web client.
 *
 * Starts an isolated server against the built web app, drives the real UI at
 * desktop/tablet/mobile widths across the four themes and seven Settings tabs,
 * and writes a JSON + Markdown report with screenshots.
 *
 * Usage:
 *   node scripts/audit-ui.mjs [--out <dir>] [--strict] [--port <port>] [--headed]
 *
 * Without --strict the script always exits 0 after writing the report so it can
 * record a baseline; with --strict it exits non-zero when any threshold fails.
 */
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [{ THEME_IDS, getThemeColors }, { auditThemeContrast }] = await Promise.all([
  import(pathToFileURL(join(ROOT, 'packages/design-tokens/src/palette.ts')).href),
  import(pathToFileURL(join(ROOT, 'packages/design-tokens/src/contrast.ts')).href),
]);

const RETIRED_LABELS = [
  '端侧语音',
  '书案目录',
  '开卷对照',
  '旁聊',
  '深专注',
  'Ailora 要做的事',
  '行迹记录',
  'Ailora 的家',
  '惦记',
  'Ailora 的请求',
  '本地加密保险箱（Vault）',
  '身份',
  '画板',
];
const SETTINGS_TABS = ['外观', '模型', '分寸', '权限与凭据', '用量', '插件', '设备与备份'];
const THEME_CARDS = [
  { id: 'cotton-paper', label: '棉纸 · 暖灯' },
  { id: 'celadon-mist', label: '青瓷 · 晴昼' },
  { id: 'midnight-study', label: '夜读 · 炭纸' },
  { id: 'ink-slate', label: '墨岩 · 深蓝' },
];
// Raised from 250 KiB to 300 KiB gzip on 2026-12-17 (cake-approved 1217 plan §3.2),
// then modestly to 332 KiB (339,968 B) by ADR-0073 for the Motion ribbon/material layer,
// and temporarily to 480 KiB (491,520 B) for Batch 2.2 icons/micro-interactions/loading.
// while layout/animation features remain in the lazy domLayout chunk.
const INITIAL_JS_BUDGET_BYTES = 480 * 1024;
const SHADER_CHUNK_BUDGET_BYTES = 64 * 1024;
const SMALL_TEXT_PX = 12;
const MIN_TARGET_PX = 44;

function parseArgs(argv) {
  const opts = {
    outDir: join(ROOT, '.ailora-ui-audit'),
    strict: false,
    port: 18131,
    headed: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) opts.outDir = resolve(argv[++i]);
    else if (arg.startsWith('--out=')) opts.outDir = resolve(arg.slice(6));
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) opts.port = Number(arg.slice(7));
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--headed') opts.headed = true;
  }
  return opts;
}

async function launchBrowser(headed) {
  try {
    return await chromium.launch({ headless: !headed });
  } catch {
    for (const channel of ['msedge', 'chrome']) {
      try {
        return await chromium.launch({ channel, headless: !headed });
      } catch {
        // try next channel
      }
    }
    throw new Error('Could not launch Chromium, Microsoft Edge, or Chrome via playwright-core');
  }
}

async function waitForHealth(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function collectBuildBudget() {
  const webDist = join(ROOT, 'apps', 'web', 'dist');
  const indexPath = join(webDist, 'index.html');
  if (!existsSync(indexPath)) return { available: false };
  const html = readFileSync(indexPath, 'utf8');
  const jsRefs = new Set();
  for (const m of html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)) jsRefs.add(m[1]);
  for (const m of html.matchAll(/<link[^>]+href="([^"]+\.js)"/g)) jsRefs.add(m[1]);
  const cssRefs = new Set();
  for (const m of html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)) cssRefs.add(m[1]);

  const gzipFile = (ref) => {
    const file = join(webDist, ref.replace(/^\//, ''));
    if (!existsSync(file)) return 0;
    return gzipSync(readFileSync(file)).length;
  };
  const rawSize = (ref) => {
    const file = join(webDist, ref.replace(/^\//, ''));
    return existsSync(file) ? readFileSync(file).size : 0;
  };

  const initialJsGzipBytes = [...jsRefs].reduce((sum, ref) => sum + gzipFile(ref), 0);
  const cssGzipBytes = [...cssRefs].reduce((sum, ref) => sum + gzipFile(ref), 0);
  const cssText = [...cssRefs]
    .map((ref) => {
      const file = join(webDist, ref.replace(/^\//, ''));
      return existsSync(file) ? readFileSync(file, 'utf8') : '';
    })
    .join('\n');
  const assetsDir = join(webDist, 'assets');
  let woff2Count = 0;
  let woff2Bytes = 0;
  let shaderChunk = null;
  if (existsSync(assetsDir)) {
    for (const name of readdirSync(assetsDir)) {
      if (name.endsWith('.woff2')) {
        woff2Count += 1;
        woff2Bytes += statSync(join(assetsDir, name)).size;
      }
      if (/^PaperShimmerCanvas-.*\.js$/.test(name)) {
        const file = join(assetsDir, name);
        shaderChunk = {
          name,
          rawBytes: statSync(file).size,
          gzipBytes: gzipSync(readFileSync(file)).length,
        };
      }
    }
  }
  return {
    available: true,
    jsFiles: [...jsRefs].map((ref) => ({ ref, rawBytes: rawSize(ref), gzipBytes: gzipFile(ref) })),
    cssFiles: [...cssRefs].map((ref) => ({
      ref,
      rawBytes: rawSize(ref),
      gzipBytes: gzipFile(ref),
    })),
    initialJsGzipBytes,
    cssGzipBytes,
    fontFaceCount: (cssText.match(/@font-face/g) ?? []).length,
    woff2Count,
    woff2Bytes,
    shaderChunk,
  };
}

async function collectMetrics(page, scopeSelector) {
  return page.evaluate(
    ({ scopeSelector, smallTextPx, minTargetPx, retiredLabels }) => {
      const scope = scopeSelector ? document.querySelector(scopeSelector) : document.body;
      if (!scope) return { missingScope: true };
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        let cur = el;
        while (cur && cur !== document.documentElement) {
          const cs = getComputedStyle(cur);
          if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) <= 0.05) {
            return false;
          }
          cur = cur.parentElement;
        }
        return true;
      };
      const parseColor = (value) => {
        const m = String(value).match(/rgba?\(([^)]+)\)/);
        if (!m) return null;
        const parts = m[1]
          .split(/[,\s/]+/)
          .filter(Boolean)
          .map(Number);
        if (parts.length < 3) return null;
        return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
      };
      const linear = (v) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
      const contrast = (fg, bg) => {
        const l1 = luminance(fg);
        const l2 = luminance(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const effectiveBg = (el) => {
        let cur = el;
        while (cur && cur !== document.documentElement) {
          const cs = getComputedStyle(cur);
          if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
          const parsed = parseColor(cs.backgroundColor);
          if (parsed && parsed[3] > 0.5) return parsed.slice(0, 3);
          cur = cur.parentElement;
        }
        const bodyBg = parseColor(getComputedStyle(document.body).backgroundColor);
        return bodyBg && bodyBg[3] > 0.5 ? bodyBg.slice(0, 3) : null;
      };
      const describe = (el) => {
        const cls =
          typeof el.className === 'string'
            ? el.className.trim().split(/\s+/).slice(0, 2).join('.')
            : '';
        return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls ? `.${cls}` : ''}`;
      };
      const ownText = (el) =>
        [...el.childNodes]
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent ?? '')
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();

      const smallText = [];
      const lowContrast = [];
      const tinyTargets = [];
      const iconButtonsMissingLabel = [];
      const iconsMissingAriaHidden = [];
      const tinyIcons = [];
      const nonGpuTransitions = [];
      const unlabeledControls = [];
      const invalidAria = [];
      const unlinkedTabs = [];
      const seenTarget = new Set();
      const seenSvg = new Set();
      const seenTransition = new Set();
      const seenIds = new Set();

      for (const el of scope.querySelectorAll('*')) {
        if (!(el instanceof Element) || !visible(el)) continue;
        if (el.closest('[aria-hidden="true"]')) {
          // Still audit aria-hidden on SVG itself below when visible.
        }
        const elId = el.getAttribute('id');
        if (elId) {
          if (seenIds.has(elId)) {
            invalidAria.push({ selector: describe(el), attr: 'id', missing: elId });
          }
          seenIds.add(elId);
        }
        if (
          el.matches('input:not([type="hidden"]), select, textarea') &&
          el.getAttribute('aria-hidden') !== 'true'
        ) {
          const ariaName =
            (el.getAttribute('aria-label') || '').trim() ||
            (el.getAttribute('aria-labelledby') || '').trim();
          const wrappedLabel =
            el.labels &&
            Array.from(el.labels).some(
              (label) => (label.textContent || '').replace(/\s+/g, ' ').trim().length > 0,
            );
          if (!ariaName && !wrappedLabel && !(el.getAttribute('title') || '').trim()) {
            unlabeledControls.push({
              selector: describe(el),
              tag: el.tagName.toLowerCase(),
              type: el.getAttribute('type') || '',
              placeholder: (el.getAttribute('placeholder') || '').slice(0, 40),
            });
          }
        }
        for (const attr of [
          'aria-labelledby',
          'aria-describedby',
          'aria-controls',
          'aria-activedescendant',
        ]) {
          const raw = el.getAttribute(attr);
          if (!raw) continue;
          for (const refId of raw.split(/\s+/).filter(Boolean)) {
            if (!document.getElementById(refId)) {
              invalidAria.push({ selector: describe(el), attr, missing: refId });
            }
          }
        }
        const text = ownText(el);
        if (text) {
          const cs = getComputedStyle(el);
          const fontSize = Number.parseFloat(cs.fontSize);
          if (fontSize < smallTextPx) {
            smallText.push({ selector: describe(el), size: fontSize, text: text.slice(0, 48) });
          }
          const fg = parseColor(cs.color);
          const bg = effectiveBg(el);
          if (fg && bg) {
            const weight = Number.parseInt(cs.fontWeight, 10) || 400;
            const isLarge = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700);
            const required = isLarge ? 3 : 4.5;
            const ratio = contrast(fg.slice(0, 3), bg);
            if (ratio < required) {
              lowContrast.push({
                selector: describe(el),
                ratio: Math.round(ratio * 100) / 100,
                required,
                size: fontSize,
                color: cs.color,
                background: `rgb(${bg.join(',')})`,
                text: text.slice(0, 40),
              });
            }
          }
        }

        const isHiddenInternalInput =
          el.matches('input') &&
          (el.getAttribute('aria-hidden') === 'true' ||
            el.getAttribute('tabindex') === '-1' ||
            el.getAttribute('type') === 'hidden');
        if (
          !isHiddenInternalInput &&
          el.matches(
            'button, a[href], [role="button"], [role="switch"], [role="tab"], [role="checkbox"], [role="radio"], input:not([type="hidden"]), select, summary, [tabindex]:not([tabindex="-1"])',
          ) &&
          !el.matches(':disabled, [aria-disabled="true"]')
        ) {
          const rect = el.getBoundingClientRect();
          let hitWidth = rect.width;
          let hitHeight = rect.height;
          for (const pseudo of ['::before', '::after']) {
            const ps = getComputedStyle(el, pseudo);
            if (ps.content === 'none' || ps.display === 'none' || ps.visibility === 'hidden') {
              continue;
            }
            if (ps.position !== 'absolute') continue;
            const left = Number.parseFloat(ps.left);
            const right = Number.parseFloat(ps.right);
            const top = Number.parseFloat(ps.top);
            const bottom = Number.parseFloat(ps.bottom);
            if (Number.isFinite(left) && Number.isFinite(right) && (left < 0 || right < 0)) {
              hitWidth = Math.max(hitWidth, rect.width - left - right);
            }
            if (Number.isFinite(top) && Number.isFinite(bottom) && (top < 0 || bottom < 0)) {
              hitHeight = Math.max(hitHeight, rect.height - top - bottom);
            }
          }
          if ((hitWidth < minTargetPx || hitHeight < minTargetPx) && !seenTarget.has(el)) {
            seenTarget.add(el);
            tinyTargets.push({
              selector: describe(el),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              hitWidth: Math.round(hitWidth),
              hitHeight: Math.round(hitHeight),
              label: (
                el.getAttribute('aria-label') ||
                text ||
                el.getAttribute('title') ||
                ''
              ).slice(0, 36),
            });
          }
          const buttonText = (el.innerText || el.textContent || '').trim();
          if (el.tagName === 'BUTTON' && el.querySelector('svg') && !buttonText) {
            const accessible =
              el.getAttribute('aria-label') ||
              el.getAttribute('aria-labelledby') ||
              el.getAttribute('title');
            if (!accessible) {
              iconButtonsMissingLabel.push({ selector: describe(el) });
            }
          }
        }

        if (el.tagName.toLowerCase() === 'svg' && !seenSvg.has(el)) {
          seenSvg.add(el);
          const svgRect = el.getBoundingClientRect();
          if (
            Math.min(svgRect.width, svgRect.height) > 0 &&
            Math.min(svgRect.width, svgRect.height) < 15.5
          ) {
            tinyIcons.push({
              selector: describe(el.parentElement ?? el),
              width: Math.round(svgRect.width),
              height: Math.round(svgRect.height),
            });
          }
          const hidden =
            el.getAttribute('aria-hidden') === 'true' ||
            Boolean(el.closest('[aria-hidden="true"]')) ||
            el.getAttribute('focusable') === 'false';
          const labelled =
            el.getAttribute('role') === 'img' &&
            (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby'));
          if (!hidden && !labelled) {
            iconsMissingAriaHidden.push({
              selector: describe(el.parentElement ?? el),
              parent: el.parentElement ? describe(el.parentElement) : '',
            });
          }
        }

        if (!seenTransition.has(el)) {
          seenTransition.add(el);
          const cs = getComputedStyle(el);
          const props = cs.transitionProperty.split(',').map((x) => x.trim());
          const durations = cs.transitionDuration.split(',').map((x) => parseFloat(x) || 0);
          const offenders = props.filter((prop, idx) => {
            const active = (durations[idx % durations.length] ?? 0) > 0;
            return (
              active &&
              prop !== 'transform' &&
              prop !== 'translate' &&
              prop !== 'scale' &&
              prop !== 'rotate' &&
              prop !== 'opacity' &&
              prop !== 'none'
            );
          });
          if (offenders.length > 0) {
            nonGpuTransitions.push({
              selector: describe(el),
              properties: [...new Set(offenders)].join(', '),
            });
          }
        }
      }

      const textContent = (scope.innerText || '').replace(/\s+/g, ' ');
      const retiredFound = retiredLabels.filter((label) => textContent.includes(label));
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      const visibleTabs = [...scope.querySelectorAll('[role="tab"]')].filter(visible);
      for (const tab of visibleTabs) {
        const controls = tab.getAttribute('aria-controls');
        if (!controls) {
          unlinkedTabs.push({ selector: describe(tab), reason: 'missing aria-controls' });
          continue;
        }
        const panel = document.getElementById(controls);
        if (!panel) {
          unlinkedTabs.push({ selector: describe(tab), reason: `missing panel #${controls}` });
          continue;
        }
        if (panel.getAttribute('role') !== 'tabpanel') {
          unlinkedTabs.push({ selector: describe(tab), reason: `#${controls} is not tabpanel` });
          continue;
        }
        const tabId = tab.getAttribute('id');
        const labelRefs = (panel.getAttribute('aria-labelledby') || '')
          .split(/\s+/)
          .filter(Boolean);
        if (!tabId || !labelRefs.includes(tabId)) {
          unlinkedTabs.push({
            selector: describe(tab),
            reason: `panel #${controls} is not labelled by tab ${tabId || '(no id)'}`,
          });
        }
      }
      const tabs = visibleTabs
        .map((tab) => ((tab.innerText || tab.textContent || '').trim().split('\n')[0] || '').trim())
        .filter(Boolean);
      return {
        smallText,
        lowContrast,
        tinyTargets,
        iconButtonsMissingLabel,
        iconsMissingAriaHidden,
        tinyIcons,
        nonGpuTransitions,
        unlabeledControls,
        invalidAria,
        unlinkedTabs,
        retiredFound,
        overflow: {
          overflow,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        },
        tabs,
        theme: document.documentElement.dataset.theme ?? null,
      };
    },
    {
      scopeSelector,
      smallTextPx: SMALL_TEXT_PX,
      minTargetPx: MIN_TARGET_PX,
      retiredLabels: RETIRED_LABELS,
    },
  );
}

function mergeFindings(target, metrics, context) {
  for (const key of [
    'smallText',
    'lowContrast',
    'tinyTargets',
    'iconButtonsMissingLabel',
    'iconsMissingAriaHidden',
    'tinyIcons',
    'nonGpuTransitions',
    'unlabeledControls',
    'invalidAria',
    'unlinkedTabs',
  ]) {
    for (const item of metrics[key] ?? []) {
      target[key].push({ ...item, context });
    }
  }
  for (const label of metrics.retiredFound ?? []) {
    target.retiredLabels.add(`${context}: ${label}`);
  }
  if (metrics.overflow?.overflow) {
    target.overflows.push({
      context,
      scrollWidth: metrics.overflow.scrollWidth,
      innerWidth: metrics.overflow.innerWidth,
    });
  }
  if (Array.isArray(metrics.tabs) && metrics.tabs.length > 0) {
    target.tabSnapshots.push({
      context,
      tabs: metrics.tabs,
      expected: SETTINGS_TABS,
      ok:
        metrics.tabs.length === SETTINGS_TABS.length &&
        SETTINGS_TABS.every((tab) => metrics.tabs.includes(tab)),
    });
  }
}

function dedupeFindings(list, keyFn) {
  const map = new Map();
  for (const item of list) {
    const key = keyFn(item);
    if (!map.has(key)) map.set(key, { ...item, occurrences: 0, contexts: [] });
    const entry = map.get(key);
    entry.occurrences += 1;
    if (!entry.contexts.includes(item.context)) entry.contexts.push(item.context);
  }
  return [...map.values()];
}

async function openSettings(page) {
  const dlg = page.locator('dialog.ailora-dialog-settings[open]');
  if (await dlg.isVisible().catch(() => false)) return dlg;
  await page.locator('button[aria-label="设置"]').click();
  await dlg.waitFor({ state: 'visible', timeout: 15_000 });
  return dlg;
}

async function selectTheme(page, label) {
  await openSettings(page);
  await page.getByRole('tab', { name: '外观', exact: true }).click();
  await page.waitForTimeout(120);
  await page.getByRole('button', { name: label, exact: true }).click();
  await page.waitForTimeout(380);
}

async function measureChatInk(page) {
  return page.evaluate(() => {
    const chat = document.querySelector('#chatScroll');
    const chatRect = chat?.getBoundingClientRect();
    const rows = Array.from(document.querySelectorAll('.bubble-row'));
    const visibleRow =
      rows.find((row) => row.getBoundingClientRect().top >= (chatRect?.top ?? 0) - 1) ?? null;
    const rowRect = visibleRow?.getBoundingClientRect();
    const mask = chat
      ? getComputedStyle(chat).maskImage || getComputedStyle(chat).webkitMaskImage
      : '';
    const solidMatch = /rgb\(0, 0, 0\)\s+(\d+(?:\.\d+)?)px/.exec(mask);
    const transparentMatches = [
      ...mask.matchAll(/(?:rgba\(0, 0, 0, 0\)|transparent)\s+(\d+(?:\.\d+)?)px/g),
    ];
    const transparentStop = transparentMatches.length
      ? Math.max(...transparentMatches.map((match) => Number(match[1])))
      : null;
    const ribbon = document.querySelector('nav.bookmark-ribbon');
    const ribbonRect = ribbon?.getBoundingClientRect();
    const corner = document.querySelector('.top-right-corner');
    const cornerRect = corner?.getBoundingClientRect();
    const chapter = document.querySelector('#chatScroll .chapter-block');
    const chapterRect = chapter?.getBoundingClientRect();
    return {
      rowCount: rows.length,
      scrollTop: chat ? Math.round(chat.scrollTop) : null,
      scrollHeight: chat ? Math.round(chat.scrollHeight) : null,
      clientHeight: chat ? Math.round(chat.clientHeight) : null,
      chatPaddingTop: chat ? getComputedStyle(chat).paddingTop : '',
      firstVisibleTopRel: rowRect && chatRect ? Math.round(rowRect.top - chatRect.top) : null,
      mask,
      solidStop: solidMatch ? Number(solidMatch[1]) : null,
      transparentStop,
      ribbonOpen: ribbon?.getAttribute('data-open') ?? null,
      ribbonRight: ribbonRect ? Math.round(ribbonRect.right) : null,
      ribbonBottom: ribbonRect ? Math.round(ribbonRect.bottom) : null,
      cornerLeft: cornerRect ? Math.round(cornerRect.left) : null,
      chapterTop: chapterRect ? Math.round(chapterRect.top) : null,
    };
  });
}

async function openAuditRibbon(page) {
  const nav = page.locator('nav.bookmark-ribbon');
  if ((await nav.getAttribute('data-open')) === 'true') return;
  await page.locator('#topCompanionTrigger').click({ force: true });
  await page.waitForTimeout(420);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const screenshotsDir = join(opts.outDir, 'screenshots');
  mkdirSync(screenshotsDir, { recursive: true });
  const serverMain = join(ROOT, 'apps', 'server', 'dist', 'main.js');
  const webDist = join(ROOT, 'apps', 'web', 'dist');
  if (!existsSync(serverMain) || !existsSync(join(webDist, 'index.html'))) {
    throw new Error('Built artifacts missing. Run `pnpm build` before running audit-ui.');
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'ailora-ui-audit-'));
  const port = opts.port;
  const child = spawn(process.execPath, [serverMain], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'development',
      AILORA_PORT: String(port),
      AILORA_HOST: '127.0.0.1',
      AILORA_DOMAIN: 'localhost',
      AILORA_PUBLIC_ORIGIN:
        process.env['AILORA_PUBLIC_ORIGIN']?.trim() || `http://127.0.0.1:${port}`,
      AILORA_DATA_DIR: dataDir,
      AILORA_PUBLIC_DIR: webDist,
      AILORA_MASTER_KEY: randomBytes(32).toString('hex'),
      AILORA_LOG_LEVEL: 'error',
    },
  });
  let serverErr = '';
  child.stderr.on('data', (chunk) => {
    serverErr += chunk.toString();
  });

  const report = {
    generatedAt: new Date().toISOString(),
    options: { outDir: opts.outDir, strict: opts.strict },
    tokenContrast: {},
    build: {},
    firstPaint: {},
    scenarios: [],
    screenshots: [],
    aggregated: {},
    thresholds: {},
    consoleErrors: [],
    pageErrors: [],
  };

  let browser;
  try {
    if (!(await waitForHealth(`http://127.0.0.1:${port}/healthz`))) {
      throw new Error(`Audit server did not become healthy: ${serverErr.slice(0, 800)}`);
    }

    for (const themeId of THEME_IDS) {
      const audit = auditThemeContrast(getThemeColors(themeId));
      report.tokenContrast[themeId] = {
        ok: audit.ok,
        checks: Object.keys(audit.ratios).length,
        failures: audit.failures,
      };
    }
    report.build = collectBuildBudget();

    browser = await launchBrowser(opts.headed);

    // First-paint checks: CSS-only prefers-color-scheme fallback and generated bootstrap.
    const noJsContext = await browser.newContext({
      colorScheme: 'dark',
      javaScriptEnabled: false,
      viewport: { width: 900, height: 700 },
    });
    const noJsPage = await noJsContext.newPage();
    await noJsPage.goto(`http://127.0.0.1:${port}`, { waitUntil: 'networkidle' });
    report.firstPaint = await noJsPage.evaluate(() => ({
      theme: document.documentElement.dataset.theme ?? null,
      canvasVar: getComputedStyle(document.documentElement)
        .getPropertyValue('--ailora-surface-canvas')
        .trim(),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      colorScheme: getComputedStyle(document.documentElement).colorScheme,
    }));
    report.firstPaint.noJsDarkExpected = getThemeColors('midnight-study').bg;
    report.firstPaint.noJsDarkOk =
      report.firstPaint.canvasVar === report.firstPaint.noJsDarkExpected &&
      report.firstPaint.colorScheme === 'dark';
    await noJsContext.close();

    const earlyContext = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const earlyPage = await earlyContext.newPage();
    await earlyPage.addInitScript(() =>
      window.localStorage.setItem('ailora_theme_pref', 'midnight-study'),
    );
    await earlyPage.goto(`http://127.0.0.1:${port}`, { waitUntil: 'commit' });
    await earlyPage.waitForTimeout(40);
    report.firstPaint.early = await earlyPage.evaluate(() => ({
      theme: document.documentElement.dataset.theme ?? null,
      canvasVar: getComputedStyle(document.documentElement)
        .getPropertyValue('--ailora-surface-canvas')
        .trim(),
      background: getComputedStyle(document.documentElement).backgroundColor,
    }));
    report.firstPaint.earlyOk =
      report.firstPaint.early.theme === 'midnight-study' &&
      report.firstPaint.early.canvasVar === getThemeColors('midnight-study').bg;
    await earlyContext.close();

    const context = await browser.newContext({
      viewport: { width: 1360, height: 860 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') report.consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => report.pageErrors.push(err.message));

    const shot = async (name) => {
      const path = join(screenshotsDir, name);
      await page.screenshot({ path });
      report.screenshots.push(name);
    };

    await page.goto(`http://127.0.0.1:${port}`, { waitUntil: 'domcontentloaded' });
    const beginButton = page.getByRole('button', { name: /开始同桌|Sit down together/ });
    const composer = page.locator('#ailoraComposer');
    await Promise.race([
      beginButton.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {}),
      composer.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {}),
    ]);
    if (await beginButton.isVisible().catch(() => false)) {
      await beginButton.click();
      await page.getByRole('button', { name: /稍后再配，先看看|Skip for now/ }).click();
    }
    await composer.waitFor({ state: 'visible', timeout: 15_000 });
    await page.waitForTimeout(450);

    const agg = {
      smallText: [],
      lowContrast: [],
      tinyTargets: [],
      iconButtonsMissingLabel: [],
      iconsMissingAriaHidden: [],
      tinyIcons: [],
      nonGpuTransitions: [],
      unlabeledControls: [],
      invalidAria: [],
      unlinkedTabs: [],
      retiredLabels: new Set(),
      overflows: [],
      tabSnapshots: [],
    };

    for (const theme of THEME_CARDS) {
      await selectTheme(page, theme.label);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(320);
      report.scenarios.push(`desk-${theme.id}-1360`);
      const desk = await collectMetrics(page, null);
      mergeFindings(agg, desk, `desk-${theme.id}-1360`);
      await shot(`desk-${theme.id}-1360.png`);

      await openSettings(page);
      await page.getByRole('tab', { name: '外观', exact: true }).click();
      await page.waitForTimeout(220);
      report.scenarios.push(`settings-appearance-${theme.id}-1360`);
      const appearance = await collectMetrics(page, 'dialog.ailora-dialog-settings[open]');
      mergeFindings(agg, appearance, `settings-appearance-${theme.id}-1360`);
      await shot(`settings-appearance-${theme.id}-1360.png`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(260);
    }

    for (const theme of [
      { id: 'cotton-paper', label: '棉纸 · 暖灯' },
      { id: 'midnight-study', label: '夜读 · 炭纸' },
    ]) {
      await selectTheme(page, theme.label);
      for (const tab of SETTINGS_TABS) {
        await page.getByRole('tab', { name: tab, exact: true }).click();
        await page.waitForTimeout(300);
        const contextName = `settings-${tab}-${theme.id}-1360`;
        report.scenarios.push(contextName);
        const metrics = await collectMetrics(page, 'dialog.ailora-dialog-settings[open]');
        mergeFindings(agg, metrics, contextName);
        await shot(`settings-${tab}-${theme.id}-1360.png`);
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);
    }

    // Tablet overflow check
    await page.setViewportSize({ width: 768, height: 900 });
    await page.waitForTimeout(300);
    report.scenarios.push('desk-cotton-768');
    mergeFindings(agg, await collectMetrics(page, null), 'desk-cotton-768');

    // Mobile checks
    await page.setViewportSize({ width: 390, height: 844 });
    await selectTheme(page, '棉纸 · 暖灯');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(320);
    for (const theme of [
      { id: 'cotton-paper', label: '棉纸 · 暖灯' },
      { id: 'midnight-study', label: '夜读 · 炭纸' },
    ]) {
      await selectTheme(page, theme.label);
      for (const tab of SETTINGS_TABS) {
        await page.getByRole('tab', { name: tab, exact: true }).click();
        await page.waitForTimeout(260);
        const contextName = `settings-${tab}-${theme.id}-390`;
        report.scenarios.push(contextName);
        mergeFindings(
          agg,
          await collectMetrics(page, 'dialog.ailora-dialog-settings[open]'),
          contextName,
        );
        await shot(`settings-${tab}-${theme.id}-390.png`);
      }
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      report.scenarios.push(`desk-${theme.id}-390`);
      mergeFindings(agg, await collectMetrics(page, null), `desk-${theme.id}-390`);
      await shot(`desk-${theme.id}-390.png`);
    }

    await page.setViewportSize({ width: 1360, height: 860 });
    await page.waitForTimeout(250);
    const gearIcon = page.locator('.motion-icon-gear-six');
    const readGearMotion = () =>
      page.evaluate(() => {
        const gear = document.querySelector('.motion-icon-gear-six svg');
        if (!gear) return null;
        const cs = getComputedStyle(gear);
        return {
          animationName: cs.animationName,
          transform: cs.transform,
          source:
            document.querySelector('.motion-icon-gear-six')?.getAttribute('data-source') ?? null,
        };
      });
    const isIdentityTransform = (t) => !t || t === 'none' || t === 'matrix(1, 0, 0, 1, 0, 0)';
    // Measure reduced motion first so no leftover spring rotation contaminates the check.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForTimeout(160);
    await gearIcon.dispatchEvent('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      bubbles: true,
    });
    await page.waitForTimeout(160);
    const reducedMotion = await readGearMotion();
    await page.mouse.move(4, 4);
    await openSettings(page);
    await page.getByRole('tab', { name: '外观', exact: true }).click();
    await page.waitForTimeout(180);
    const searchCentering = await page.evaluate(() => {
      const input = document.querySelector('.settings-search-input');
      const icon = document.querySelector('.settings-search-icon');
      if (!input || !icon) return null;
      const ir = input.getBoundingClientRect();
      const xr = icon.getBoundingClientRect();
      const inputCenter = (ir.top + ir.bottom) / 2;
      const iconCenter = (xr.top + xr.bottom) / 2;
      const cs = getComputedStyle(icon);
      return {
        delta: Math.round(Math.abs(inputCenter - iconCenter) * 10) / 10,
        transform: cs.transform,
        translate: cs.translate,
      };
    });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.waitForTimeout(160);
    await gearIcon.dispatchEvent('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      bubbles: true,
    });
    await page.waitForTimeout(180);
    const normalMotion = await readGearMotion();
    await page.mouse.move(4, 4);
    report.signatureMotion = {
      normal: normalMotion,
      reduced: reducedMotion,
      reducedSearchCentering: searchCentering,
      ok:
        normalMotion?.source === 'lucide-animated' &&
        !isIdentityTransform(normalMotion?.transform) &&
        isIdentityTransform(reducedMotion?.transform) &&
        reducedMotion?.animationName === 'none' &&
        Boolean(searchCentering && searchCentering.delta <= 2),
    };

    await page.setViewportSize({ width: 1360, height: 860 });
    await selectTheme(page, '棉纸 · 暖灯');
    await page.getByRole('tab', { name: '模型', exact: true }).click();
    await page.waitForTimeout(300);
    const modalScope = 'dialog.ailora-dialog[open]:not(.ailora-dialog-settings)';
    const editModelButton = page.getByRole('button', { name: /编辑模型|Edit model/ }).first();
    if ((await editModelButton.count()) > 0) {
      await editModelButton.click();
      await page.waitForTimeout(320);
      const advancedToggle = page
        .locator('button', { hasText: /高级配置|Advanced Configuration/ })
        .first();
      if ((await advancedToggle.count()) > 0) {
        await advancedToggle.click();
        await page.waitForTimeout(220);
      }
      report.scenarios.push('settings-model-edit-1360');
      mergeFindings(agg, await collectMetrics(page, modalScope), 'settings-model-edit-1360');
      await shot('settings-model-edit-1360.png');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(260);
    }
    const modelsTab = page.getByRole('tab', { name: '模型', exact: true });
    if (!(await modelsTab.isVisible().catch(() => false))) {
      await selectTheme(page, '棉纸 · 暖灯');
      await modelsTab.click();
      await page.waitForTimeout(260);
    }
    const addProviderButton = page
      .locator('button', { hasText: /添加提供方|Add Provider/ })
      .first();
    if ((await addProviderButton.count()) > 0) {
      await addProviderButton.click();
      await page.waitForTimeout(320);
      report.scenarios.push('settings-provider-picker-1360');
      mergeFindings(agg, await collectMetrics(page, modalScope), 'settings-provider-picker-1360');
      await shot('settings-provider-picker-1360.png');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(260);
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(260);

    // Real-browser regression for the chat ink mask and ribbon clearance (ADR-0073 §2.6):
    // seed a conversation that overflows the desktop viewport so auto-bottom starts scrolled,
    // assert the computed mask solid stop stays <=160px and above the first visible bubble,
    // verify desktop ribbon-open clears the chapter, test quick scroll inside the old 300ms
    // opening window, test opening while already scrolled, and repeat the mask checks at 390px.
    {
      const seedDb = new DatabaseSync(join(dataDir, 'data', 'ailora.db'));
      const thread = seedDb.prepare("SELECT id FROM threads WHERE kind = 'main' LIMIT 1").get();
      if (!thread) throw new Error('main thread missing for chat mask audit');
      const insertMessage = seedDb.prepare(
        `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
         VALUES (?, ?, ?, ?, NULL, NULL, 0, ?)`,
      );
      const base = Date.now() - 30_000;
      const lines = [
        ['user', '帮我记一下今天读书的进展。'],
        ['ailora', '已经记好了，纸灯还温着，山里的风从瓦檐下穿过。'],
        ['user', '再帮我看看窗外的竹影。'],
        ['ailora', '竹影慢慢移到书页边缘，我把这一刻也写进了笔记里。'],
        ['user', '好，那今天的笔记就先留在这里。'],
        ['ailora', '好的，等你想继续时再翻开这一页。'],
        ['user', '那明天也照这样记。'],
      ];
      lines.forEach(([role, text], index) => {
        insertMessage.run(
          `msg_audit_chat_${index + 1}`,
          thread.id,
          role,
          JSON.stringify({ text }),
          new Date(base + index * 1000).toISOString(),
        );
      });
      seedDb
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
           ) VALUES ('brd_audit_mobile', 'audit-mobile', '素笺三篇', 'layout-grid', 'html_app', 1, 0, ?, ?, ?)`,
        )
        .run(
          JSON.stringify({
            html: '<main><h1>素笺三篇</h1></main>',
            app_icon: { glyph: 'book', tone: 'celadon', finish: 'paper' },
          }),
          new Date(base).toISOString(),
          new Date(base).toISOString(),
        );
      seedDb.close();

      const rowWait = () =>
        page.waitForFunction(
          () => document.querySelectorAll('.bubble-row').length >= 7,
          undefined,
          { timeout: 10_000 },
        );
      const navOpen = () =>
        page.evaluate(
          () => document.querySelector('nav.bookmark-ribbon')?.getAttribute('data-open') ?? null,
        );

      await page.setViewportSize({ width: 1360, height: 860 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
      await rowWait();
      await page.waitForTimeout(800);

      const chatInitial = await measureChatInk(page);
      // Opening the ribbon while the thread is scrolled keeps it usable for navigation; the
      // ribbon-open mask must fully hide content behind it, and a later scroll folds it.
      await page.locator('#topCompanionTrigger').click({ force: true });
      await page.waitForTimeout(500);
      const desktopScrolledRibbon = await measureChatInk(page);
      await page
        .locator('#chatScroll')
        .evaluate((el) => el.scrollTo(0, Math.max(1, Math.floor(el.scrollTop / 2))));
      await page.waitForTimeout(550);
      const desktopScrolledRibbonAfterScroll = await navOpen();
      await page.locator('#chatScroll').evaluate((el) => el.scrollTo(0, 0));
      await page.waitForTimeout(350);
      const chatTop = await measureChatInk(page);
      // Opening at the top and scrolling within the old 300ms guard must still fold the ribbon.
      await page.locator('#topCompanionTrigger').click({ force: true });
      await page.waitForTimeout(80);
      await page.locator('#chatScroll').evaluate((el) => el.scrollTo(0, 140));
      await page.waitForTimeout(600);
      const desktopRapidScrollRibbon = {
        ribbonOpen: await navOpen(),
        scrollTop: Math.round(await page.locator('#chatScroll').evaluate((el) => el.scrollTop)),
      };
      await page.locator('#chatScroll').evaluate((el) => el.scrollTo(0, 0));
      await page.waitForTimeout(350);
      await openAuditRibbon(page);
      await page.waitForTimeout(250);
      const ribbonOpen = await measureChatInk(page);
      await page.locator('#chatScroll').evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await page.waitForTimeout(550);
      const ribbonAfterScroll = await navOpen();

      const MAX_CHAT_MASK_SOLID_STOP = 160;
      const baseInkOk = (snap) =>
        snap.rowCount >= 7 &&
        snap.solidStop !== null &&
        snap.solidStop <= MAX_CHAT_MASK_SOLID_STOP &&
        snap.firstVisibleTopRel !== null &&
        snap.solidStop <= snap.firstVisibleTopRel;
      const ribbonInkOk = (snap) =>
        snap.rowCount >= 7 &&
        snap.solidStop !== null &&
        snap.firstVisibleTopRel !== null &&
        snap.solidStop <= snap.firstVisibleTopRel;

      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
      await rowWait();
      await page.waitForTimeout(700);
      const mobileInitial = await measureChatInk(page);
      await page.locator('#chatScroll').evaluate((el) => el.scrollTo(0, 0));
      await page.waitForTimeout(350);
      const mobileTop = await measureChatInk(page);
      await page.locator('#topCompanionTrigger').click({ force: true });
      await page.waitForTimeout(80);
      await page.locator('#chatScroll').evaluate((el) => el.scrollTo(0, 140));
      await page.waitForTimeout(600);
      const mobileRapidScrollRibbon = {
        ribbonOpen: await navOpen(),
        scrollTop: Math.round(await page.locator('#chatScroll').evaluate((el) => el.scrollTop)),
      };
      await page.locator('#chatScroll').evaluate((el) => el.scrollTo(0, 0));
      await page.waitForTimeout(350);
      await openAuditRibbon(page);
      await page.waitForTimeout(250);
      const mobileRibbonOpen = await measureChatInk(page);
      await page.locator('#chatScroll').evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await page.waitForTimeout(550);
      const mobileRibbonAfterScroll = await navOpen();

      report.chatInkMask = {
        desktopInitial: chatInitial,
        desktopScrolledRibbon,
        desktopScrolledRibbonAfterScroll,
        desktopTop: chatTop,
        desktopRapidScrollRibbon,
        desktopRibbonOpen: ribbonOpen,
        desktopRibbonAfterScroll: ribbonAfterScroll,
        mobileInitial,
        mobileTop,
        mobileRapidScrollRibbon,
        mobileRibbonOpen,
        mobileRibbonAfterScroll,
        ok:
          chatInitial.scrollTop !== null &&
          chatInitial.scrollTop > 0 &&
          baseInkOk(chatInitial) &&
          desktopScrolledRibbon.ribbonOpen === 'true' &&
          desktopScrolledRibbon.scrollTop !== null &&
          desktopScrolledRibbon.scrollTop > 0 &&
          desktopScrolledRibbon.ribbonBottom !== null &&
          desktopScrolledRibbon.transparentStop !== null &&
          desktopScrolledRibbon.transparentStop >= desktopScrolledRibbon.ribbonBottom &&
          desktopScrolledRibbonAfterScroll === 'false' &&
          baseInkOk(chatTop) &&
          desktopRapidScrollRibbon.ribbonOpen === 'false' &&
          desktopRapidScrollRibbon.scrollTop > 0 &&
          ribbonInkOk(ribbonOpen) &&
          ribbonOpen.ribbonOpen === 'true' &&
          ribbonOpen.ribbonBottom !== null &&
          ribbonOpen.chapterTop !== null &&
          ribbonOpen.ribbonBottom <= ribbonOpen.chapterTop &&
          ribbonOpen.transparentStop !== null &&
          ribbonOpen.transparentStop >= ribbonOpen.ribbonBottom &&
          ribbonAfterScroll === 'false' &&
          mobileInitial.scrollTop !== null &&
          mobileInitial.scrollTop > 0 &&
          mobileInitial.solidStop !== null &&
          mobileInitial.solidStop <= MAX_CHAT_MASK_SOLID_STOP &&
          baseInkOk(mobileTop) &&
          mobileRapidScrollRibbon.ribbonOpen === 'false' &&
          mobileRapidScrollRibbon.scrollTop > 0 &&
          ribbonInkOk(mobileRibbonOpen) &&
          mobileRibbonOpen.ribbonOpen === 'true' &&
          mobileRibbonOpen.ribbonBottom !== null &&
          mobileRibbonOpen.chapterTop !== null &&
          mobileRibbonOpen.ribbonBottom <= mobileRibbonOpen.chapterTop &&
          mobileRibbonOpen.transparentStop !== null &&
          mobileRibbonOpen.transparentStop >= mobileRibbonOpen.ribbonBottom &&
          mobileRibbonAfterScroll === 'false',
      };
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(200);
    }

    // Real-browser mobile Collection layout regression: the 44px app-card actions must
    // stay inside the card and the title/main region must remain readable at 390px and 320px.
    {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
      await page.waitForTimeout(500);
      await page.locator('#topCompanionTrigger').click({ force: true });
      await page.waitForTimeout(350);
      await page.getByRole('button', { name: '收藏', exact: true }).click();
      await page.locator('.collection-app-card').waitFor({ state: 'visible', timeout: 10_000 });
      await page.getByRole('button', { name: /按来源筛选/ }).click();
      await page.getByRole('button', { name: '列表视图', exact: true }).click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(350);
      const measureCollection = () =>
        page.evaluate(() => {
          const card = document.querySelector('.collection-app-card.collection-card-list');
          const actions = card?.querySelector('.collection-card-actions');
          const actionsInner = actions?.querySelector('div');
          const main = card?.querySelector('.collection-app-main');
          const title = main?.querySelector('.ailora-serif');
          const buttons = Array.from(
            card?.querySelectorAll('.collection-card-actions button') ?? [],
          );
          const cardRect = card?.getBoundingClientRect();
          const actionsRect = actions?.getBoundingClientRect();
          const mainRect = main?.getBoundingClientRect();
          const titleRect = title?.getBoundingClientRect();
          const buttonsInside =
            buttons.length >= 2 &&
            buttons.every((button) => {
              const r = button.getBoundingClientRect();
              return (
                Boolean(cardRect) &&
                r.width >= 44 &&
                r.height >= 44 &&
                r.left >= cardRect.left - 1 &&
                r.right <= cardRect.right + 1 &&
                r.top >= cardRect.top - 1 &&
                r.bottom <= cardRect.bottom + 1
              );
            });
          const browseButtons = Array.from(
            document.querySelectorAll('.collection-browse-header button'),
          );
          const browseTargetsOk =
            browseButtons.length >= 2 &&
            browseButtons.every((button) => {
              const r = button.getBoundingClientRect();
              return r.width >= 44 && r.height >= 44;
            });
          return {
            cardCount: document.querySelectorAll('.collection-app-card.collection-card-list')
              .length,
            buttonCount: buttons.length,
            buttonsInside,
            browseTargetsOk,
            browseButtonCount: browseButtons.length,
            cardRight: cardRect ? Math.round(cardRect.right) : null,
            actionsRight: actionsRect ? Math.round(actionsRect.right) : null,
            mainWidth: mainRect ? Math.round(mainRect.width) : 0,
            titleWidth: titleRect ? Math.round(titleRect.width) : 0,
            pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
            actionsWrap: actionsInner ? getComputedStyle(actionsInner).flexWrap : null,
          };
        });
      const at390 = await measureCollection();
      report.scenarios.push('collection-mobile-390');
      await shot('collection-mobile-390.png');
      await page.setViewportSize({ width: 320, height: 700 });
      await page.waitForTimeout(320);
      const at320 = await measureCollection();
      const collectionOk = (m) =>
        m.cardCount >= 1 &&
        m.buttonCount >= 2 &&
        m.buttonsInside &&
        m.browseTargetsOk &&
        m.mainWidth >= 140 &&
        m.titleWidth >= 40 &&
        m.actionsRight !== null &&
        m.cardRight !== null &&
        m.actionsRight <= m.cardRight + 1 &&
        m.pageOverflow <= 1;
      report.mobileCollection = {
        at390,
        at320,
        ok: collectionOk(at390) && collectionOk(at320),
      };
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(200);
    }

    report.aggregated = {
      smallText: dedupeFindings(agg.smallText, (x) => `${x.selector}|${x.size}|${x.text}`),
      lowContrast: dedupeFindings(
        agg.lowContrast,
        (x) => `${x.selector}|${x.color}|${x.background}|${x.text}`,
      ),
      tinyTargets: dedupeFindings(agg.tinyTargets, (x) => `${x.selector}|${x.label}`),
      iconButtonsMissingLabel: dedupeFindings(agg.iconButtonsMissingLabel, (x) => x.selector),
      iconsMissingAriaHidden: dedupeFindings(agg.iconsMissingAriaHidden, (x) => x.parent),
      tinyIcons: dedupeFindings(agg.tinyIcons, (x) => x.selector),
      nonGpuTransitions: dedupeFindings(
        agg.nonGpuTransitions,
        (x) => `${x.selector}|${x.properties}`,
      ),
      unlabeledControls: dedupeFindings(
        agg.unlabeledControls,
        (x) => `${x.selector}|${x.tag}|${x.type}`,
      ),
      invalidAria: dedupeFindings(agg.invalidAria, (x) => `${x.selector}|${x.attr}|${x.missing}`),
      unlinkedTabs: dedupeFindings(agg.unlinkedTabs, (x) => `${x.selector}|${x.reason}`),
      retiredLabels: [...agg.retiredLabels],
      overflows: agg.overflows,
      tabSnapshotsOk: agg.tabSnapshots.every((s) => s.ok),
      tabSnapshots: [...new Map(agg.tabSnapshots.map((s) => [s.context, s])).values()],
    };

    const buildOk = report.build.available
      ? report.build.initialJsGzipBytes <= INITIAL_JS_BUDGET_BYTES
      : false;
    const shaderSourceExists = existsSync(
      join(ROOT, 'apps', 'web', 'src', 'components', 'PaperShimmerCanvas.tsx'),
    );
    report.thresholds = {
      smallText: {
        pass: report.aggregated.smallText.length === 0,
        count: report.aggregated.smallText.length,
        rule: `visible text >= ${SMALL_TEXT_PX}px`,
      },
      runtimeContrast: {
        pass: report.aggregated.lowContrast.length === 0,
        count: report.aggregated.lowContrast.length,
        rule: 'visible text WCAG AA 4.5:1 (3:1 large) on solid backgrounds',
      },
      tokenContrast: {
        pass: Object.values(report.tokenContrast).every((x) => x.ok),
        themes: Object.keys(report.tokenContrast).length,
      },
      hitTargets: {
        pass: report.aggregated.tinyTargets.length === 0,
        count: report.aggregated.tinyTargets.length,
        rule: `interactive targets >= ${MIN_TARGET_PX}x${MIN_TARGET_PX}px`,
      },
      iconButtons: {
        pass: report.aggregated.iconButtonsMissingLabel.length === 0,
        count: report.aggregated.iconButtonsMissingLabel.length,
      },
      decorativeIcons: {
        pass: report.aggregated.iconsMissingAriaHidden.length === 0,
        count: report.aggregated.iconsMissingAriaHidden.length,
      },
      tinyIcons: {
        pass: report.aggregated.tinyIcons.length === 0,
        count: report.aggregated.tinyIcons.length,
        rule: 'visible icons >= 16px',
      },
      nonGpuTransitions: {
        pass: report.aggregated.nonGpuTransitions.length === 0,
        count: report.aggregated.nonGpuTransitions.length,
        rule: 'transitions animate only transform / translate / scale / rotate / opacity',
      },
      unlabeledControls: {
        pass: report.aggregated.unlabeledControls.length === 0,
        count: report.aggregated.unlabeledControls.length,
        rule: 'visible form controls have an accessible name',
      },
      invalidAria: {
        pass: report.aggregated.invalidAria.length === 0,
        count: report.aggregated.invalidAria.length,
        rule: 'ARIA IDREFs resolve and element ids are unique within the audited scope',
      },
      tabLinkage: {
        pass: report.aggregated.unlinkedTabs.length === 0,
        count: report.aggregated.unlinkedTabs.length,
        rule: 'visible tabs control an existing labelled tabpanel',
      },
      overflow: {
        pass: report.aggregated.overflows.length === 0,
        count: report.aggregated.overflows.length,
      },
      firstPaint: { pass: report.firstPaint.noJsDarkOk && report.firstPaint.earlyOk },
      retiredLabels: { pass: report.aggregated.retiredLabels.length === 0 },
      settingsTabs: { pass: report.aggregated.tabSnapshotsOk },
      signatureMotion: {
        pass: report.signatureMotion.ok,
      },
      chatInkMask: {
        pass: report.chatInkMask.ok,
      },
      mobileCollection: {
        pass: report.mobileCollection.ok,
      },
      buildBudget: {
        pass: buildOk,
        initialJsGzipBytes: report.build.initialJsGzipBytes,
        budgetBytes: INITIAL_JS_BUDGET_BYTES,
      },
      shaderChunkBudget: {
        pass:
          report.build.available &&
          (!shaderSourceExists ||
            (Boolean(report.build.shaderChunk) &&
              report.build.shaderChunk.gzipBytes <= SHADER_CHUNK_BUDGET_BYTES)),
        gzipBytes: report.build.shaderChunk?.gzipBytes ?? 0,
        budgetBytes: SHADER_CHUNK_BUDGET_BYTES,
      },
      consoleErrors: { pass: report.consoleErrors.length === 0 },
      pageErrors: { pass: report.pageErrors.length === 0 },
    };
    const failedChecks = Object.entries(report.thresholds)
      .filter(([, value]) => !value.pass)
      .map(([key]) => key);

    writeFileSync(join(opts.outDir, 'report.json'), JSON.stringify(report, null, 2));

    const md = [];
    md.push('# Ailora UI Audit Report');
    md.push('');
    md.push(`- Generated: ${report.generatedAt}`);
    md.push(`- Scenarios audited: ${report.scenarios.length}`);
    md.push(
      '- Coverage: desk (4 themes desktop/mobile), Settings seven tabs (cotton-paper + midnight-study desktop/mobile), model edit modal and provider picker modal; transient slips, composer tokens and goal detail dialogs are outside this automated pass.',
    );
    md.push(`- Failed checks: ${failedChecks.length ? failedChecks.join(', ') : 'none'}`);
    md.push(`- Screenshots: ${report.screenshots.length} in \`screenshots/\``);
    md.push('');
    md.push('## Gate summary');
    md.push('');
    md.push('| Check | Result | Detail |');
    md.push('| :--- | :--- | :--- |');
    for (const [key, value] of Object.entries(report.thresholds)) {
      const detail =
        value.count !== undefined
          ? `${value.count}`
          : value.initialJsGzipBytes !== undefined
            ? `${Math.round(value.initialJsGzipBytes / 1024)} KB gzip / ${Math.round(value.budgetBytes / 1024)} KB`
            : value.gzipBytes !== undefined
              ? `${value.gzipBytes} B gzip / ${value.budgetBytes} B`
              : value.themes !== undefined
                ? `${value.themes} themes`
                : value.pass
                  ? 'OK'
                  : 'FAIL';
      md.push(`| ${key} | ${value.pass ? 'PASS' : 'FAIL'} | ${detail} |`);
    }
    md.push('');
    md.push('## Build & assets');
    md.push('');
    if (report.build.available) {
      md.push(
        `- Initial JS: ${Math.round(report.build.initialJsGzipBytes / 1024)} KB gzip (${report.build.jsFiles.map((f) => f.ref).join(', ')})`,
      );
      md.push(`- CSS: ${Math.round(report.build.cssGzipBytes / 1024)} KB gzip`);
      if (report.build.shaderChunk) {
        md.push(
          `- Paper Shimmer lazy chunk: ${report.build.shaderChunk.name} (${report.build.shaderChunk.gzipBytes} B gzip / ${report.build.shaderChunk.rawBytes} B raw; budget ${SHADER_CHUNK_BUDGET_BYTES} B)`,
        );
      }
      md.push(
        `- Fonts: ${report.build.fontFaceCount} @font-face, ${report.build.woff2Count} woff2, ${(report.build.woff2Bytes / 1048576).toFixed(2)} MB`,
      );
    }
    md.push('');
    md.push('## First paint');
    md.push('');
    md.push(`- No-JS dark fallback: ${JSON.stringify(report.firstPaint)}`);
    md.push('');
    md.push('## Signature motion');
    md.push('');
    md.push(`- Triggered gear motion: ${JSON.stringify(report.signatureMotion)}`);
    md.push('');
    md.push('## Chat ink mask & ribbon clearance');
    md.push('');
    md.push(`- Geometry: ${JSON.stringify(report.chatInkMask)}`);
    md.push('');
    md.push('## Findings');
    md.push('');
    for (const [key, title] of [
      ['smallText', 'Visible text below 12px'],
      ['lowContrast', 'Runtime text contrast failures'],
      ['tinyTargets', 'Interactive targets under 44px'],
      ['iconButtonsMissingLabel', 'Icon-only buttons without accessible label'],
      ['iconsMissingAriaHidden', 'Decorative SVG without aria-hidden'],
      ['tinyIcons', 'Visible icons under 16px'],
      ['nonGpuTransitions', 'Non-GPU CSS transitions'],
      ['unlabeledControls', 'Form controls without accessible name'],
      ['invalidAria', 'Invalid or dangling ARIA references'],
      ['unlinkedTabs', 'Tabs without a valid labelled tabpanel'],
    ]) {
      const items = report.aggregated[key] ?? [];
      md.push(`### ${title} (${items.length})`);
      md.push('');
      if (items.length === 0) {
        md.push('None.');
      } else {
        md.push('| Item | Occurrences | Contexts |');
        md.push('| :--- | :---: | :--- |');
        for (const item of items.slice(0, 40)) {
          const label =
            key === 'smallText'
              ? `${item.selector} · ${item.size}px · “${item.text}”`
              : key === 'lowContrast'
                ? `${item.selector} · ${item.ratio}:1 (needs ${item.required}) · ${item.color} on ${item.background} · “${item.text}”`
                : key === 'tinyTargets'
                  ? `${item.selector} · ${item.hitWidth ?? item.width}×${item.hitHeight ?? item.height} · ${item.label || '—'}`
                  : key === 'invalidAria'
                    ? `${item.selector} · ${item.attr} → ${item.missing}`
                    : key === 'unlinkedTabs'
                      ? `${item.selector} · ${item.reason}`
                      : item.selector;
          md.push(
            `| ${label.replace(/\|/g, '\\|')} | ${item.occurrences} | ${item.contexts.slice(0, 3).join(', ')} |`,
          );
        }
        if (items.length > 40) md.push(`| … ${items.length - 40} more | | |`);
      }
      md.push('');
    }
    md.push(`- Retired labels: ${report.aggregated.retiredLabels.length}`);
    md.push(`- Horizontal overflows: ${report.aggregated.overflows.length}`);
    md.push(`- Settings tab snapshots ok: ${report.aggregated.tabSnapshotsOk}`);
    md.push(`- Console errors: ${report.consoleErrors.length}`);
    md.push(`- Page errors: ${report.pageErrors.length}`);
    md.push('');
    writeFileSync(join(opts.outDir, 'report.md'), md.join('\n'));

    console.log(
      `[audit-ui] Wrote ${join(opts.outDir, 'report.md')} | failed: ${
        failedChecks.length ? failedChecks.join(', ') : 'none'
      }`,
    );
    if (opts.strict && failedChecks.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    child.kill();
  }
}

await main();

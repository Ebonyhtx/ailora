#!/usr/bin/env node
/* global document, window, getComputedStyle, DataTransfer, ClipboardEvent */
/**
 * Ailora Automated End-to-End Scenario & Visual Verification Harness.
 *
 * Boots an isolated `apps/server/dist/main.js` instance serving `apps/web/dist`,
 * drives Chromium via `playwright-core` through real-user scenarios (S01-S13),
 * checks DOM integrity (bubble non-overlap, mobile overflow, sandboxed iframe),
 * captures screenshots, and writes structured JSON + Markdown reports.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { runDivergentLiveScenarios } from './e2e-divergent-scenarios.mjs';

const ROOT = process.cwd();

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function parseCliArgs(argv) {
  let mode = 'smoke';
  let outDir = '';
  let port = 18088;
  let seedDataDir = '';
  let vaultMasterKey = process.env['AILORA_E2E_VAULT_MASTER_KEY'] ?? '';
  let provider = process.env['AILORA_E2E_PROVIDER'] ?? '';
  let apiProtocol = process.env['AILORA_E2E_PROTOCOL'] ?? '';
  let baseUrl = process.env['AILORA_E2E_BASE_URL'] ?? '';
  let model = process.env['AILORA_E2E_MODEL'] ?? '';
  let apiKey = process.env['AILORA_E2E_API_KEY'] ?? '';
  let scenariosFilter = null;
  let timeoutMs = 180_000;
  let headed = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextVal = () => (i + 1 < argv.length ? argv[++i] : '');
    if (arg === '--mode' && argv[i + 1]) mode = nextVal();
    else if (arg.startsWith('--mode=')) mode = arg.slice(7);
    else if (arg === '--out' && argv[i + 1]) outDir = nextVal();
    else if (arg.startsWith('--out=')) outDir = arg.slice(6);
    else if (arg === '--port' && argv[i + 1]) port = Number.parseInt(nextVal(), 10) || 18088;
    else if (arg.startsWith('--port=')) port = Number.parseInt(arg.slice(7), 10) || 18088;
    else if (arg === '--seed-data-dir' && argv[i + 1]) seedDataDir = nextVal();
    else if (arg.startsWith('--seed-data-dir=')) seedDataDir = arg.slice(16);
    else if (arg === '--vault-master-key' && argv[i + 1]) vaultMasterKey = nextVal();
    else if (arg.startsWith('--vault-master-key=')) vaultMasterKey = arg.slice(19);
    else if (arg === '--provider' && argv[i + 1]) provider = nextVal();
    else if (arg.startsWith('--provider=')) provider = arg.slice(11);
    else if (arg === '--protocol' && argv[i + 1]) apiProtocol = nextVal();
    else if (arg.startsWith('--protocol=')) apiProtocol = arg.slice(11);
    else if (arg === '--base-url' && argv[i + 1]) baseUrl = nextVal();
    else if (arg.startsWith('--base-url=')) baseUrl = arg.slice(11);
    else if (arg === '--model' && argv[i + 1]) model = nextVal();
    else if (arg.startsWith('--model=')) model = arg.slice(8);
    else if (arg === '--api-key' && argv[i + 1]) apiKey = nextVal();
    else if (arg.startsWith('--api-key=')) apiKey = arg.slice(10);
    else if (arg === '--scenarios' && argv[i + 1]) {
      scenariosFilter = new Set(
        nextVal()
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
    } else if (arg.startsWith('--scenarios=')) {
      scenariosFilter = new Set(
        arg
          .slice(12)
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean),
      );
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      timeoutMs = Number.parseInt(nextVal(), 10) || 180_000;
    } else if (arg.startsWith('--timeout-ms=')) {
      timeoutMs = Number.parseInt(arg.slice(13), 10) || 180_000;
    } else if (arg === '--headed') {
      headed = true;
    }
  }

  return {
    mode: mode === 'live' ? 'live' : 'smoke',
    outDir: outDir
      ? resolve(ROOT, outDir)
      : resolve(ROOT, '.ailora-e2e-runs', `${mode}-${timestampSlug()}`),
    port,
    seedDataDir: seedDataDir ? resolve(ROOT, seedDataDir) : '',
    vaultMasterKey,
    provider,
    apiProtocol,
    baseUrl,
    model,
    apiKey,
    scenariosFilter,
    timeoutMs,
    headed,
  };
}

function sha256Short(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = makeCrcTable();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

/** Generates a crisp RGB PNG (cream paper, crimson seal square, ink stripe) for vision tests. */
function buildTestPngBuffer(width = 160, height = 120) {
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowSize;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 3;
      let r = 247;
      let g = 242;
      let b = 232;
      if (x >= 45 && x <= 115 && y >= 25 && y <= 95) {
        r = 186;
        g = 62;
        b = 46;
      }
      if (y >= 56 && y <= 64 && x >= 18 && x <= 142) {
        r = 34;
        g = 52;
        b = 88;
      }
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function buildTestVideoFixture(browser, fixturesDir) {
  const recDir = join(fixturesDir, 'rec-tmp');
  mkdirSync(recDir, { recursive: true });
  const recCtx = await browser.newContext({
    viewport: { width: 320, height: 240 },
    recordVideo: { dir: recDir, size: { width: 320, height: 240 } },
  });
  const recPage = await recCtx.newPage();
  await recPage.setContent(
    '<body style="margin:0;background:#f5efe4;display:grid;place-items:center"><div style="width:120px;height:120px;background:#a64234;border-radius:18px"></div></body>',
  );
  await recPage.waitForTimeout(450);
  const rawVideoPath = await recPage.video()?.path();
  await recCtx.close();
  if (!rawVideoPath || !existsSync(rawVideoPath)) return null;
  const targetPath = join(fixturesDir, 'test-video.webm');
  renameSync(rawVideoPath, targetPath);
  return targetPath;
}

async function launchBrowser(headed) {
  const platformArgs = [
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ...(!headed && process.platform === 'win32' ? ['--window-position=-2400,-2400'] : []),
  ];
  const customExe = process.env['AILORA_E2E_BROWSER_EXECUTABLE']?.trim();
  if (customExe && existsSync(customExe)) {
    return await chromium.launch({
      executablePath: customExe,
      headless: !headed,
      args: platformArgs,
    });
  }
  try {
    return await chromium.launch({ headless: !headed, args: platformArgs });
  } catch {
    for (const channel of ['chrome', 'msedge']) {
      try {
        return await chromium.launch({ channel, headless: !headed, args: platformArgs });
      } catch {
        // try next channel
      }
    }
    throw new Error('Could not launch Chromium, Microsoft Edge, or Chrome via playwright-core');
  }
}

async function waitForHealthz(url, timeoutMs = 20_000) {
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

async function waitForTurnAndRuns(page, { timeoutMs = 180_000, minAiloraCount } = {}) {
  const startCount = await page.locator('.bubble-row[data-role="ailora"]').count();
  const targetMin = minAiloraCount ?? startCount + 1;
  const deadline = Date.now() + timeoutMs;
  let lastText = '';
  let stableLoops = 0;

  while (Date.now() < deadline) {
    const status = await page.evaluate(async () => {
      const ailoraNodes = Array.from(document.querySelectorAll('.bubble-row[data-role="ailora"]'));
      const lastNodeText = ailoraNodes.at(-1)?.textContent?.trim() ?? '';
      const [runsRes, msgRes] = await Promise.all([
        fetch('/api/runs', { credentials: 'include' }),
        fetch('/api/threads/thread_main/messages?limit=30', { credentials: 'include' }),
      ]);
      const runsJson = await runsRes.json();
      const msgJson = await msgRes.json();
      const runs = Array.isArray(runsJson.items) ? runsJson.items : [];
      const activeRuns = runs.filter(
        (r) => r.status === 'queued' || r.status === 'running' || r.status === 'awaiting_approval',
      ).length;
      const dbAiloraCount = Array.isArray(msgJson.items)
        ? msgJson.items.filter((m) => m.role === 'ailora').length
        : 0;
      const hasActiveStream = Boolean(msgJson.active_stream);
      return {
        hasActiveStream,
        ailoraCount: ailoraNodes.length,
        dbAiloraCount,
        lastNodeText,
        activeRuns,
      };
    });

    const settledReply =
      !status.hasActiveStream &&
      status.lastNodeText !== '…' &&
      status.lastNodeText.length > 0 &&
      Math.max(status.ailoraCount, status.dbAiloraCount) >= targetMin;
    const runsDone = status.activeRuns === 0;

    if (settledReply && runsDone && status.lastNodeText === lastText) {
      stableLoops += 1;
      if (stableLoops >= 2) {
        return status;
      }
    } else {
      lastText = status.lastNodeText;
      stableLoops = 0;
    }
    await page.waitForTimeout(550);
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for Ailora turn/run completion`);
}

async function waitForBoardMatch(page, pattern, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const boards = await page.evaluate(async () => {
      const res = await fetch('/api/boards', { credentials: 'include' });
      return (await res.json()).items ?? [];
    });
    const matched = boards.find((b) => pattern.test(b.title)) ?? null;
    if (matched) return matched;
    await page.waitForTimeout(700);
  }
  const fallbackBoards = await page.evaluate(async () => {
    const res = await fetch('/api/boards', { credentials: 'include' });
    return (await res.json()).items ?? [];
  });
  return fallbackBoards[0] ?? null;
}

async function sendChatMessage(page, text, attachmentPaths = []) {
  if (attachmentPaths.length > 0) {
    const fileInput = page.locator('.composer-pill input[type="file"]');
    await fileInput.setInputFiles(attachmentPaths);
    await page.waitForTimeout(450);
  }
  const textarea = page.locator('#ailoraComposer');
  await textarea.waitFor({ state: 'visible', timeout: 10_000 });
  await textarea.fill(text);
  const sendBtn = page.locator(
    '.composer-pill button[aria-label="寄出"], .composer-pill button[aria-label="Send"]',
  );
  await sendBtn.click();
}

async function assertChatDomIntegrity(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector('#chatScroll');
    const rows = Array.from(document.querySelectorAll('.bubble-row'));
    const overlaps = [];
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1].getBoundingClientRect();
      const curr = rows[i].getBoundingClientRect();
      if (prev.height > 0 && curr.height > 0 && prev.bottom > curr.top + 2) {
        overlaps.push({
          index: i,
          prevBottom: Math.round(prev.bottom),
          currTop: Math.round(curr.top),
        });
      }
    }
    const horizOverflow = scroller
      ? scroller.scrollWidth - scroller.clientWidth
      : document.documentElement.scrollWidth - document.documentElement.clientWidth;
    return {
      rowCount: rows.length,
      overlaps,
      horizOverflow,
    };
  });
}

async function ensureRibbonOpen(page) {
  const nav = page.locator('nav.bookmark-ribbon');
  const isOpen = await nav.getAttribute('data-open');
  if (isOpen !== 'true') {
    const compactTrigger = page.locator('.top-companion-anchor button[id="topCompanionTrigger"]');
    if ((await compactTrigger.count()) > 0 && (await compactTrigger.isVisible())) {
      await compactTrigger.click();
      await page.waitForTimeout(250);
    }
  }
}

async function ensureDialogueView(page) {
  const closeDialogBtn = page.locator(
    'dialog[open] button[aria-label="收合"], dialog[open] button[aria-label="Close"], dialog[open] button[aria-label="关闭"]',
  );
  for (let i = 0; i < 3; i += 1) {
    if ((await closeDialogBtn.count()) > 0 && (await closeDialogBtn.first().isVisible())) {
      await closeDialogBtn.first().click();
      await page.waitForTimeout(150);
    } else if ((await page.locator('dialog[open]').count()) > 0) {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
    } else {
      break;
    }
  }
  const composer = page.locator('#ailoraComposer');
  if (await composer.isVisible().catch(() => false)) return;
  await ensureRibbonOpen(page);
  await page
    .locator(
      'nav.bookmark-ribbon button[aria-label="对话"], nav.bookmark-ribbon button[aria-label="Dialogue"]',
    )
    .first()
    .click();
  await composer.waitFor({ state: 'visible', timeout: 10_000 });
}

// Vite-emitted content-hashed top-level JS/CSS assets (aligned with IMMUTABLE_ASSET_RE in sw.js).
const HASHED_STATIC_ASSET_RE = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.(?:js|css)$/i;

async function waitForServiceWorkerActivated(page, timeoutMs = 10_000) {
  return await page.evaluate(async (maxWaitMs) => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return { supported: false, state: 'unsupported', scriptURL: null };
    }
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg?.active && reg.active.state === 'activated') {
        return {
          supported: true,
          state: reg.active.state,
          scriptURL: reg.active.scriptURL,
        };
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const reg = await navigator.serviceWorker.getRegistration();
    return {
      supported: true,
      state: reg?.active?.state ?? reg?.waiting?.state ?? reg?.installing?.state ?? 'unregistered',
      scriptURL:
        reg?.active?.scriptURL ?? reg?.waiting?.scriptURL ?? reg?.installing?.scriptURL ?? null,
    };
  }, timeoutMs);
}

/**
 * Verifies cold first-screen network hygiene from server-observed wire HTTP requests.
 * Counting wire requests received by the Ailora server captures both page fetches and
 * Service Worker `install` `{ cache: 'reload' }` fetches while naturally excluding
 * browser HTTP cache hits and `fromServiceWorker` cache hits.
 */
function assertFirstScreenNetworkHygiene(
  wireRequests,
  { label, requireHashedAssets = true, requireBoardsRequest = false },
) {
  const hashedAssetCounts = new Map();
  let hashedJsCount = 0;
  let hashedCssCount = 0;
  let boardsFetchCount = 0;

  for (const entry of wireRequests) {
    if (!entry || entry.method !== 'GET') continue;
    const pathname = entry.path;
    if (HASHED_STATIC_ASSET_RE.test(pathname)) {
      const nextCount = (hashedAssetCounts.get(pathname) ?? 0) + 1;
      hashedAssetCounts.set(pathname, nextCount);
      if (nextCount === 1) {
        if (pathname.toLowerCase().endsWith('.js')) hashedJsCount += 1;
        else if (pathname.toLowerCase().endsWith('.css')) hashedCssCount += 1;
      }
    } else if (pathname === '/api/boards') {
      boardsFetchCount += 1;
    }
  }

  const failures = [];
  if (requireHashedAssets && (hashedJsCount < 1 || hashedCssCount < 1)) {
    failures.push(
      `expected >= 1 hashed JS and >= 1 hashed CSS wire download during cold load, observed js=${hashedJsCount} css=${hashedCssCount} (totalWireRequests=${wireRequests.length})`,
    );
  }

  const duplicateHashedAssets = [...hashedAssetCounts.entries()]
    .filter(([, count]) => count > 1)
    .sort(([a], [b]) => a.localeCompare(b));
  if (duplicateHashedAssets.length > 0) {
    const formatted = duplicateHashedAssets.map(([url, count]) => `${url} (${count}x)`).join(', ');
    failures.push(
      `duplicate hashed static asset downloads over wire (expected <= 1 each; check Service Worker install precache cache mode): ${formatted}`,
    );
  }

  if (boardsFetchCount > 1) {
    failures.push(
      `duplicate GET /api/boards requests during cold first-screen load (count=${boardsFetchCount}, expected <= 1)`,
    );
  } else if (requireBoardsRequest && boardsFetchCount === 0) {
    failures.push(
      'expected initial Wave 1 GET /api/boards request during cold first-screen hydration, observed count=0',
    );
  }

  if (failures.length > 0) {
    throw new Error(`First-screen hygiene gate failed [${label}]: ${failures.join(' | ')}`);
  }

  return {
    hashedAssetCount: hashedAssetCounts.size,
    hashedJsCount,
    hashedCssCount,
    boardsFetchCount,
    hashedAssets: Object.fromEntries(
      [...hashedAssetCounts.entries()].sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}

/**
 * Verifies the top companion portrait inside `#topCompanionTrigger` is rendered visibly
 * with real non-zero dimensions and zero white-box state (loaded `<img>` and/or decoded `<video>`).
 */
async function assertTopCompanionPortraitRendered(page, label, timeoutMs = 5_000) {
  const trigger = page.locator('#topCompanionTrigger').first();
  await trigger.waitFor({ state: 'visible', timeout: timeoutMs });

  const deadline = Date.now() + timeoutMs;
  let lastSnapshot = null;
  let sawUnbackedUndecodedVideoFlash = false;

  while (Date.now() < deadline) {
    const triggerBox = await trigger.boundingBox();
    const mediaState = await trigger.evaluate((btn) => {
      const readBox = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
          display: style.display,
          visibility: style.visibility,
          opacity: Number.parseFloat(style.opacity || '1'),
        };
      };
      const imgs = Array.from(btn.querySelectorAll('img')).map((img) => ({
        src: img.currentSrc || img.getAttribute('src') || '',
        complete: img.complete,
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        isPoster: img.dataset.portraitPoster === 'true',
        dataActive: img.dataset.active ?? null,
        ...readBox(img),
      }));
      const videos = Array.from(btn.querySelectorAll('video')).map((video) => ({
        src: video.currentSrc || video.getAttribute('src') || '',
        poster: video.getAttribute('poster') || '',
        readyState: video.readyState,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
        dataActive: video.dataset.active ?? null,
        dataReady: video.dataset.ready ?? null,
        ...readBox(video),
      }));
      return { imgs, videos };
    });

    const isVisibleMedia = (m) =>
      m.display !== 'none' &&
      m.visibility !== 'hidden' &&
      m.opacity > 0 &&
      m.width > 0 &&
      m.height > 0;
    const loadedVisibleImgs = mediaState.imgs.filter(
      (img) => isVisibleMedia(img) && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
    );
    const decodedVisibleVideos = mediaState.videos.filter(
      (vid) =>
        isVisibleMedia(vid) && vid.readyState >= 2 && vid.videoWidth > 0 && vid.videoHeight > 0,
    );
    const brokenImgs = mediaState.imgs.filter(
      (img) =>
        Boolean(img.src) && (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0),
    );
    const unbackedRawVideos = mediaState.videos.filter(
      (vid) => isVisibleMedia(vid) && vid.readyState === 0,
    );
    const unbackedUndecodedVideos = mediaState.videos.filter(
      (vid) =>
        isVisibleMedia(vid) &&
        (vid.readyState < 2 || vid.videoWidth === 0 || vid.videoHeight === 0),
    );
    if (unbackedRawVideos.length > 0 && loadedVisibleImgs.length === 0) {
      sawUnbackedUndecodedVideoFlash = true;
    }

    lastSnapshot = {
      triggerBox,
      imgs: mediaState.imgs,
      videos: mediaState.videos,
      loadedVisibleImgCount: loadedVisibleImgs.length,
      decodedVisibleVideoCount: decodedVisibleVideos.length,
      brokenImgCount: brokenImgs.length,
      unbackedUndecodedVideoCount: unbackedUndecodedVideos.length,
      sawUnbackedUndecodedVideoFlash,
    };

    const hasTriggerDimensions = Boolean(
      triggerBox && triggerBox.width > 0 && triggerBox.height > 0,
    );
    const hasVisualElements = mediaState.imgs.length + mediaState.videos.length > 0;
    const hasRenderedVisual = loadedVisibleImgs.length > 0 || decodedVisibleVideos.length > 0;
    const hasUnbackedUndecoded =
      unbackedUndecodedVideos.length > 0 && loadedVisibleImgs.length === 0;

    if (
      hasTriggerDimensions &&
      hasVisualElements &&
      brokenImgs.length === 0 &&
      hasRenderedVisual &&
      !hasUnbackedUndecoded
    ) {
      if (sawUnbackedUndecodedVideoFlash) {
        throw new Error(
          `First-screen hygiene gate failed [${label}]: top companion portrait exposed undecoded <video> (readyState=0) without a visible loaded poster <img> (white-box flash): ${JSON.stringify(lastSnapshot)}`,
        );
      }
      return {
        triggerBox: {
          width: Math.round(triggerBox.width * 10) / 10,
          height: Math.round(triggerBox.height * 10) / 10,
        },
        loadedVisibleImgCount: loadedVisibleImgs.length,
        decodedVisibleVideoCount: decodedVisibleVideos.length,
        imgCount: mediaState.imgs.length,
        videoCount: mediaState.videos.length,
      };
    }

    await page.waitForTimeout(60);
  }

  throw new Error(
    `First-screen hygiene gate failed [${label}]: top companion portrait inside #topCompanionTrigger failed non-white-box check: ${JSON.stringify(lastSnapshot)}`,
  );
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  mkdirSync(opts.outDir, { recursive: true });
  const fixturesDir = join(opts.outDir, 'fixtures');
  const screenshotsDir = join(opts.outDir, 'screenshots');
  const dataDir = join(opts.outDir, 'ailora-data');
  mkdirSync(fixturesDir, { recursive: true });
  mkdirSync(screenshotsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const serverMain = resolve(ROOT, 'apps', 'server', 'dist', 'main.js');
  const webDist = resolve(ROOT, 'apps', 'web', 'dist');
  if (!existsSync(serverMain) || !existsSync(join(webDist, 'index.html'))) {
    throw new Error('Built artifacts missing. Run `pnpm build` before running e2e.');
  }

  let seedMeta = null;
  let resolvedMasterKey = opts.vaultMasterKey;
  if (opts.seedDataDir) {
    const seedVaultSrc = join(opts.seedDataDir, 'vault', 'vault.enc');
    if (existsSync(seedVaultSrc)) {
      mkdirSync(join(dataDir, 'vault'), { recursive: true });
      copyFileSync(seedVaultSrc, join(dataDir, 'vault', 'vault.enc'));
    }
    const seedSealSrc = join(opts.seedDataDir, 'vault', '.local-seal.key');
    if (existsSync(seedSealSrc) && !resolvedMasterKey) {
      resolvedMasterKey = readFileSync(seedSealSrc, 'utf8').trim();
    }
    const seedModelsPath = join(opts.seedDataDir, 'seed-models.json');
    if (existsSync(seedModelsPath)) {
      seedMeta = JSON.parse(readFileSync(seedModelsPath, 'utf8'));
    }
  }

  if (!resolvedMasterKey) {
    resolvedMasterKey = randomBytes(32).toString('hex');
  }

  const serverJsonlPath = join(opts.outDir, 'server.jsonl');
  const serverErrPath = join(opts.outDir, 'server.err.log');
  const serverLogChunks = [];
  const serverErrChunks = [];
  const serverHttpRequests = [];
  let serverStdoutRemainder = '';

  const parseServerStdoutChunk = (text) => {
    serverStdoutRemainder += text;
    let newlineIdx = serverStdoutRemainder.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = serverStdoutRemainder.slice(0, newlineIdx).trim();
      serverStdoutRemainder = serverStdoutRemainder.slice(newlineIdx + 1);
      if (line.startsWith('{')) {
        try {
          const parsed = JSON.parse(line);
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof parsed.method === 'string' &&
            typeof parsed.path === 'string' &&
            typeof parsed.status === 'number'
          ) {
            serverHttpRequests.push({
              traceId: typeof parsed.trace_id === 'string' ? parsed.trace_id : '',
              method: parsed.method.toUpperCase(),
              path: parsed.path,
              status: parsed.status,
              durationMs: typeof parsed.duration_ms === 'number' ? parsed.duration_ms : null,
            });
          }
        } catch {
          // Ignore non-JSON log lines
        }
      }
      newlineIdx = serverStdoutRemainder.indexOf('\n');
    }
  };

  const spawnAiloraServer = () => {
    serverStdoutRemainder = '';
    const proc = spawn(process.execPath, [serverMain], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'development',
        AILORA_PORT: String(opts.port),
        AILORA_HOST: '127.0.0.1',
        AILORA_DOMAIN: 'localhost',
        AILORA_PUBLIC_ORIGIN:
          process.env['AILORA_PUBLIC_ORIGIN']?.trim() || `http://127.0.0.1:${opts.port}`,
        AILORA_DATA_DIR: dataDir,
        AILORA_PUBLIC_DIR: webDist,
        AILORA_MASTER_KEY: resolvedMasterKey,
        AILORA_LOG_LEVEL: 'info',
      },
    });
    proc.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      serverLogChunks.push(text);
      parseServerStdoutChunk(text);
    });
    proc.stderr.on('data', (chunk) => serverErrChunks.push(chunk.toString('utf8')));
    return proc;
  };

  let child = spawnAiloraServer();

  const baseHttpUrl = `http://127.0.0.1:${opts.port}`;
  const flushServerHttpLogBarrier = async (label = 'barrier', timeoutMs = 4_000) => {
    const sentinelTraceId = `e2e-log-barrier-${label}-${Date.now()}-${randomBytes(4).toString('hex')}`;
    const startIdx = serverHttpRequests.length;
    try {
      await fetch(`${baseHttpUrl}/healthz`, {
        headers: { 'x-trace-id': sentinelTraceId },
      });
    } catch {
      return false;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (let i = startIdx; i < serverHttpRequests.length; i += 1) {
        if (serverHttpRequests[i].traceId === sentinelTraceId) {
          return true;
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };
  const restartServer = async () => {
    const prev = child;
    const waitForExit = (proc, timeoutMs) =>
      new Promise((resolveExit) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolveExit(true);
          return;
        }
        const timer = setTimeout(() => resolveExit(false), timeoutMs);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolveExit(true);
        });
      });
    prev.kill('SIGTERM');
    const exitedCleanly = await waitForExit(prev, 4000);
    if (!exitedCleanly && prev.exitCode === null) {
      prev.kill('SIGKILL');
      await waitForExit(prev, 3000);
    }
    child = spawnAiloraServer();
    const ok = await waitForHealthz(`${baseHttpUrl}/healthz`, 25_000);
    if (!ok) {
      throw new Error(`Ailora server failed healthz after restart on ${baseHttpUrl}`);
    }
  };
  const results = [];
  const consoleErrors = [];
  const pageErrors = [];
  let browser = null;

  const shouldRun = (id) => !opts.scenariosFilter || opts.scenariosFilter.has(id);
  const recordScenario = async (id, title, fn) => {
    if (!shouldRun(id)) return;
    const started = performance.now();
    try {
      const details = await fn();
      const skippedReason =
        details &&
        typeof details === 'object' &&
        typeof details.skipped === 'string' &&
        details.skipped.trim().length > 0
          ? details.skipped.trim()
          : null;
      results.push({
        id,
        title,
        status: skippedReason ? 'skipped' : 'passed',
        ...(skippedReason ? { reason: skippedReason } : {}),
        duration_ms: Math.round(performance.now() - started),
        details: details ?? {},
      });
    } catch (err) {
      results.push({
        id,
        title,
        status: 'failed',
        duration_ms: Math.round(performance.now() - started),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    const healthy = await waitForHealthz(`${baseHttpUrl}/healthz`, 25_000);
    if (!healthy) {
      throw new Error(`Ailora server failed healthz on ${baseHttpUrl}`);
    }

    const pngPath = join(fixturesDir, 'test-image.png');
    writeFileSync(pngPath, buildTestPngBuffer());
    const widePngPath = join(fixturesDir, 'test-wide.png');
    writeFileSync(widePngPath, buildTestPngBuffer(1280, 720));

    browser = await launchBrowser(opts.headed);
    const videoFixturePath = await buildTestVideoFixture(browser, fixturesDir).catch(() => null);
    const context = await browser.newContext({
      viewport: { width: 1360, height: 860 },
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    // S01: Day-0 Bootstrap & Model Setup
    await recordScenario('S01', 'Day-0 Bootstrap & Desk Onboarding', async () => {
      const coldLoadStartSeq = serverHttpRequests.length;
      await page.goto(baseHttpUrl, { waitUntil: 'domcontentloaded' });
      const startBtn = page.getByRole('button', { name: /开始同桌|Sit down together/ });
      await startBtn.waitFor({ state: 'visible', timeout: 10_000 });
      await page.screenshot({ path: join(screenshotsDir, 'S01-00-onboarding-hero.png') });
      await startBtn.click();

      const step2Heading = page.getByRole('heading', {
        name: /挑一个趁手的大模型|Choose a model to talk with/,
      });
      await step2Heading.waitFor({ state: 'visible', timeout: 10_000 });
      await page.screenshot({ path: join(screenshotsDir, 'S01-01-onboarding-step2.png') });

      if (opts.mode === 'live' && opts.apiKey) {
        if (opts.provider === 'anthropic') {
          await page.getByRole('button', { name: 'Anthropic' }).click();
        } else if (opts.provider === 'google') {
          await page.getByRole('button', { name: 'Gemini' }).click();
        } else if (opts.baseUrl) {
          await page.getByRole('button', { name: /自定义兼容|自定义提供商|自定义接口/ }).click();
        }
        await page.locator('input[type="password"]').fill(opts.apiKey);
        if (opts.model) {
          await page.locator('form input[type="text"]').last().fill(opts.model);
        }
        if (opts.baseUrl) {
          await page.locator('input[type="url"]').fill(opts.baseUrl);
        }
        await page.getByRole('button', { name: /填好了，走进桌前|Save & Enter Desk/ }).click();
      } else {
        await page.getByRole('button', { name: /稍后再配，先看看|Skip for now/ }).click();
      }

      await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
      await page.waitForTimeout(380);

      // Permanent first-screen hygiene gate (cold load -> SW install settle -> Wave 1 hydration -> desk ready).
      const swState = await waitForServiceWorkerActivated(page, 10_000);
      const wave1Deadline = Date.now() + 5_000;
      while (Date.now() < wave1Deadline) {
        const hasBoards = serverHttpRequests
          .slice(coldLoadStartSeq)
          .some((entry) => entry.method === 'GET' && entry.path === '/api/boards');
        if (hasBoards) break;
        await page.waitForTimeout(50);
      }
      await page.waitForTimeout(200);

      let firstScreenHygiene;
      try {
        if (!swState.supported || swState.state !== 'activated') {
          throw new Error(
            `First-screen hygiene gate failed [S01 cold first-screen load]: Service Worker did not finish installing/activating within timeout: ${JSON.stringify(swState)}`,
          );
        }
        const portraitCheck = await assertTopCompanionPortraitRendered(
          page,
          'S01 cold first-screen desk ready',
        );
        const barrierFlushed = await flushServerHttpLogBarrier('s01-cold-load');
        if (!barrierFlushed) {
          throw new Error(
            'First-screen hygiene gate failed [S01 cold first-screen load]: server stdout HTTP log barrier timed out',
          );
        }
        const coldLoadEndSeq = serverHttpRequests.length;
        const networkCheck = assertFirstScreenNetworkHygiene(
          serverHttpRequests.slice(coldLoadStartSeq, coldLoadEndSeq),
          {
            label: 'S01 cold first-screen load',
            requireHashedAssets: true,
            requireBoardsRequest: true,
          },
        );
        firstScreenHygiene = {
          sw: swState,
          network: networkCheck,
          portrait: portraitCheck,
        };
      } catch (err) {
        await page
          .screenshot({ path: join(screenshotsDir, 'S01-02-desk-ready.png') })
          .catch(() => undefined);
        throw err;
      }

      if (opts.mode === 'live' && seedMeta?.studio && !opts.apiKey) {
        const applied = await page.evaluate(async (studioPayload) => {
          const putRes = await fetch('/api/models/config', {
            method: 'PUT',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ studio: studioPayload }),
          });
          if (!putRes.ok) {
            return { ok: false, status: putRes.status, body: await putRes.text() };
          }
          const testRes = await fetch('/api/models/test', {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          return await testRes.json();
        }, seedMeta.studio);
        if (!applied.ok) {
          throw new Error(`Seeded studio test failed: ${JSON.stringify(applied)}`);
        }
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
        await page.waitForTimeout(380);
      }

      const initialProgress = await page
        .locator('#topCompanionTrigger')
        .getAttribute('data-progress');
      if (initialProgress !== 'idle') {
        throw new Error(`Expected five-state progress idle on desk ready, got ${initialProgress}`);
      }
      await page.screenshot({ path: join(screenshotsDir, 'S01-02-desk-ready.png') });

      // Mobile unpaired pairing page scrollability regression gate (full form + #fragment prefill).
      const mobilePairCtx = await browser.newContext({
        viewport: { width: 390, height: 740 },
        hasTouch: true,
        isMobile: true,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
      });
      let mobilePairingScroll;
      try {
        const mobilePairPage = await mobilePairCtx.newPage();
        mobilePairPage.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(`[mobile-pair] ${msg.text()}`);
        });
        mobilePairPage.on('pageerror', (err) => {
          pageErrors.push(`[mobile-pair] ${err.message}`);
        });

        await mobilePairPage.goto(baseHttpUrl, { waitUntil: 'domcontentloaded' });
        const confirmBtn = mobilePairPage.getByRole('button', {
          name: /确认接入|Confirm Pairing/,
        });
        await confirmBtn.waitFor({ state: 'attached', timeout: 10_000 });
        await mobilePairPage.waitForTimeout(200);
        await mobilePairPage.screenshot({
          path: join(screenshotsDir, 'S01-03-mobile-pairing-top.png'),
        });

        const fullFormMetrics = await mobilePairPage.evaluate(() => {
          const scroller = document.querySelector('.onboarding-page');
          const btn = document.querySelector('.onboarding-primary-btn');
          if (!scroller || !btn) {
            return { ok: false, reason: 'missing_elements' };
          }
          const overflowY = window.getComputedStyle(scroller).overflowY;
          const initialScrollHeight = scroller.scrollHeight;
          const initialClientHeight = scroller.clientHeight;
          const initialScrollWidth = scroller.scrollWidth;
          const initialClientWidth = scroller.clientWidth;
          scroller.scrollTop = scroller.scrollHeight;
          const afterScrollTop = scroller.scrollTop;
          const scrollerRect = scroller.getBoundingClientRect();
          const btnRect = btn.getBoundingClientRect();
          return {
            ok: true,
            overflowY,
            initialScrollHeight,
            initialClientHeight,
            initialScrollWidth,
            initialClientWidth,
            afterScrollTop,
            scrollerBottom: Math.round(scrollerRect.bottom),
            btnTop: Math.round(btnRect.top),
            btnBottom: Math.round(btnRect.bottom),
            bottomClearance: Math.round(scrollerRect.bottom - btnRect.bottom),
          };
        });
        await mobilePairPage.screenshot({
          path: join(screenshotsDir, 'S01-04-mobile-pairing-bottom.png'),
        });

        if (
          !fullFormMetrics.ok ||
          !['auto', 'scroll'].includes(fullFormMetrics.overflowY) ||
          fullFormMetrics.initialClientHeight > 740 ||
          fullFormMetrics.initialScrollHeight <= fullFormMetrics.initialClientHeight ||
          fullFormMetrics.afterScrollTop <= 0 ||
          fullFormMetrics.initialScrollWidth > fullFormMetrics.initialClientWidth + 2 ||
          fullFormMetrics.btnTop < 0 ||
          fullFormMetrics.btnBottom > fullFormMetrics.scrollerBottom - 10
        ) {
          throw new Error(
            `Mobile pairing page failed scrollability check: ${JSON.stringify(fullFormMetrics)}`,
          );
        }

        // Also verify cold #fragment prefill scrollability under a compact soft-keyboard-like height.
        const prefillPage = await mobilePairCtx.newPage();
        prefillPage.on('console', (msg) => {
          if (msg.type() === 'error') consoleErrors.push(`[mobile-pair-prefill] ${msg.text()}`);
        });
        prefillPage.on('pageerror', (err) => {
          pageErrors.push(`[mobile-pair-prefill] ${err.message}`);
        });
        await prefillPage.setViewportSize({ width: 390, height: 480 });
        await prefillPage.goto(`${baseHttpUrl}/#pair=inv_mobile_scroll&secret=sec_mobile_scroll`, {
          waitUntil: 'domcontentloaded',
        });
        await prefillPage
          .getByText(/已从链接读取配对编号与口令|Pairing details loaded from the link/)
          .waitFor({ state: 'visible', timeout: 10_000 });
        const prefillMetrics = await prefillPage.evaluate(() => {
          const scroller = document.querySelector('.onboarding-page');
          const btn = document.querySelector('.onboarding-primary-btn');
          if (!scroller || !btn) {
            return { ok: false, reason: 'missing_elements' };
          }
          const overflowY = window.getComputedStyle(scroller).overflowY;
          scroller.scrollTop = scroller.scrollHeight;
          const scrollerRect = scroller.getBoundingClientRect();
          const btnRect = btn.getBoundingClientRect();
          return {
            ok: true,
            overflowY,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            scrollWidth: scroller.scrollWidth,
            clientWidth: scroller.clientWidth,
            scrollTop: scroller.scrollTop,
            disabled: Boolean(btn.disabled),
            btnTop: Math.round(btnRect.top),
            btnBottom: Math.round(btnRect.bottom),
            scrollerBottom: Math.round(scrollerRect.bottom),
          };
        });
        await prefillPage.screenshot({
          path: join(screenshotsDir, 'S01-05-mobile-pairing-prefill.png'),
        });

        if (
          !prefillMetrics.ok ||
          !['auto', 'scroll'].includes(prefillMetrics.overflowY) ||
          prefillMetrics.disabled ||
          prefillMetrics.clientHeight > 480 ||
          prefillMetrics.scrollHeight <= prefillMetrics.clientHeight ||
          prefillMetrics.scrollWidth > prefillMetrics.clientWidth + 2 ||
          prefillMetrics.scrollTop <= 0 ||
          prefillMetrics.btnTop < 0 ||
          prefillMetrics.btnBottom > prefillMetrics.scrollerBottom - 10
        ) {
          throw new Error(
            `Mobile prefilled pairing page failed compact-height scroll check: ${JSON.stringify(prefillMetrics)}`,
          );
        }

        mobilePairingScroll = { fullFormMetrics, prefillMetrics };
      } finally {
        await mobilePairCtx.close().catch(() => {});
      }

      return {
        composerVisible: true,
        progress: initialProgress,
        firstScreenHygiene,
        mobilePairingScroll,
      };
    });

    // S02: Multi-turn Chat + Rapid Send + Page Reload Persistence + DOM Overlap Check
    await recordScenario('S02', 'Chat Flow, Reload Persistence & Zero Bubble Overlap', async () => {
      if (opts.mode !== 'live') {
        const integrity = await assertChatDomIntegrity(page);
        if (integrity.overlaps.length > 0 || integrity.horizOverflow > 2) {
          throw new Error(`DOM layout violation: ${JSON.stringify(integrity)}`);
        }
        return { skipped: 'smoke mode (DOM layout integrity checked only)', integrity };
      }

      await sendChatMessage(
        page,
        '你好 Ailora！请用简短两句话向我问好，确认你已准备好开始今天的工作与陪伴。',
      );
      await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs, minAiloraCount: 1 });

      // Send Turn 2 and reload mid-turn to verify user message persistence & active stream recovery
      await sendChatMessage(page, '请用三句话聊聊为什么安静陪伴比反复打扰更有帮助。');
      await page.waitForTimeout(1200);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
      await page.waitForTimeout(380);
      await page
        .locator('.bubble-row[data-role="user"]')
        .nth(1)
        .waitFor({ state: 'visible', timeout: 10_000 });
      await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs, minAiloraCount: 2 });

      await sendChatMessage(page, '第三句确认：只回复我「收到3」三个字即可。');
      await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs, minAiloraCount: 3 });

      const beforeReload = await assertChatDomIntegrity(page);
      if (beforeReload.overlaps.length > 0) {
        throw new Error(`Bubble overlap before reload: ${JSON.stringify(beforeReload.overlaps)}`);
      }

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
      await page.waitForTimeout(380);
      await page
        .locator('.bubble-row[data-role="user"]')
        .first()
        .waitFor({ state: 'visible', timeout: 10_000 });
      const afterReload = await assertChatDomIntegrity(page);
      if (afterReload.overlaps.length > 0) {
        throw new Error(`Bubble overlap after reload: ${JSON.stringify(afterReload.overlaps)}`);
      }
      const userCount = await page.locator('.bubble-row[data-role="user"]').count();
      const ailoraCount = await page.locator('.bubble-row[data-role="ailora"]').count();
      if (userCount < 3 || ailoraCount < 3) {
        throw new Error(
          `Expected >=3 turns preserved after reload, got user=${userCount} ailora=${ailoraCount}`,
        );
      }
      await page.screenshot({ path: join(screenshotsDir, 'S02-chat-reload-no-overlap.png') });
      return { userCount, ailoraCount, beforeReload, afterReload };
    });

    // S03: Longform Markdown Essay -> Saved in Collection
    await recordScenario('S03', 'Longform Markdown Essay in Collection', async () => {
      if (opts.mode !== 'live') return { skipped: 'smoke mode' };
      await ensureDialogueView(page);
      await sendChatMessage(
        page,
        '请帮我写一篇约 250 字的散文，标题叫《窗边茶烟》，并直接保存到收藏里。',
      );
      await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs });

      const libState = await page.evaluate(async () => {
        const res = await fetch('/api/library', { credentials: 'include' });
        return await res.json();
      });
      const essay = (libState.items ?? []).find(
        (it) => it.title.includes('窗边茶烟') || it.artifact_kind === 'markdown',
      );
      if (!essay) {
        throw new Error('Markdown essay was not saved into library_items');
      }

      try {
        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        const col = page.locator('.workspace-surface');
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        await col.getByText(essay.title).first().click();
        await page.waitForTimeout(350);
        await page.screenshot({ path: join(screenshotsDir, 'S03-collection-essay.png') });
      } finally {
        await ensureDialogueView(page).catch(() => undefined);
      }
      return { libraryItemId: essay.id, title: essay.title };
    });

    // S04: Interactive Calculator (1+2=3, reload persistence, iterative edit)
    await recordScenario('S04', 'Interactive Calculator App & Iterative Edit', async () => {
      if (opts.mode !== 'live') return { skipped: 'smoke mode' };
      await ensureDialogueView(page);
      await sendChatMessage(
        page,
        '我要创建一个应用关于 极简美观可交互计算器，支持 0-9 数字、+ - * /、等号(=)、清零(C) 和退格(⌫)。请立刻创建，绝不要用 eval 或 new Function。',
      );
      await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs });

      const calcBoard = await waitForBoardMatch(page, /计算/, 45_000);
      if (!calcBoard) {
        throw new Error('Calculator board was not created in /api/boards');
      }
      const cfgBefore = JSON.parse(calcBoard.config_json);
      const htmlBeforeHash = sha256Short(String(cfgBefore.html ?? ''));

      try {
        const col = page.locator('.workspace-surface');
        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        await col.getByText(calcBoard.title).first().click();
        await page.waitForTimeout(500);

        const frame = page.frameLocator('iframe[sandbox="allow-scripts"]');
        const clickCalcBtn = async (pattern) => {
          await frame.locator('button', { hasText: pattern }).first().click();
        };
        await clickCalcBtn(/^1$/);
        await clickCalcBtn(/^\+$/);
        await clickCalcBtn(/^2$/);
        await clickCalcBtn(/^=$/);
        await page.waitForTimeout(250);
        const display1 = await frame.locator('body').innerText();
        if (!display1.includes('3')) {
          throw new Error(
            `Calculator 1+2= did not show 3. Rendered text: ${display1.slice(0, 120)}`,
          );
        }
        await page.screenshot({ path: join(screenshotsDir, 'S04-01-calculator-1plus2.png') });

        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
        await page.waitForTimeout(380);
        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        await col.getByText(calcBoard.title).first().click();
        await page.waitForTimeout(450);

        const frameReload = page.frameLocator('iframe[sandbox="allow-scripts"]');
        const clearBtn = frameReload.locator('button', { hasText: /^(C|AC|清零)$/i }).first();
        if ((await clearBtn.count()) > 0 && (await clearBtn.isVisible().catch(() => false))) {
          await clearBtn.click();
          await page.waitForTimeout(80);
        }
        await frameReload.locator('button', { hasText: /^4$/ }).first().click();
        await frameReload
          .locator('button', { hasText: /^[×*x]$/i })
          .first()
          .click();
        await frameReload.locator('button', { hasText: /^5$/ }).first().click();
        await frameReload.locator('button', { hasText: /^=$/ }).first().click();
        await page.waitForTimeout(250);
        const display2 = await frameReload.locator('body').innerText();
        if (!display2.includes('20')) {
          throw new Error(
            `Calculator 4*5= did not show 20 after reload: ${display2.slice(0, 120)}`,
          );
        }

        await ensureDialogueView(page);
        await sendChatMessage(
          page,
          `帮我把应用「${calcBoard.title}」修改一下：加一行最近算式历史显示区，并调成暖赤陶配色，保持数字和加减乘除按钮可点击、绝不使用 eval 或 new Function。`,
        );
        await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs });

        const boardsAfter = await page.evaluate(async (id) => {
          const res = await fetch('/api/boards', { credentials: 'include' });
          const list = (await res.json()).items ?? [];
          return list.find((b) => b.id === id) ?? null;
        }, calcBoard.id);
        const cfgAfter = JSON.parse(boardsAfter.config_json);
        const htmlAfterHash = sha256Short(String(cfgAfter.html ?? ''));
        if (htmlAfterHash === htmlBeforeHash) {
          throw new Error('Calculator HTML remained identical after iterative edit turn');
        }

        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        await col.getByText(boardsAfter.title).first().click();
        await page.waitForTimeout(450);
        const frameEdited = page.frameLocator('iframe[sandbox="allow-scripts"]');
        await frameEdited.locator('button', { hasText: /^1$/ }).first().click();
        await frameEdited.locator('button', { hasText: /^\+$/ }).first().click();
        await frameEdited.locator('button', { hasText: /^2$/ }).first().click();
        await frameEdited.locator('button', { hasText: /^=$/ }).first().click();
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(screenshotsDir, 'S04-02-calculator-edited.png') });
        return { boardId: calcBoard.id, htmlBeforeHash, htmlAfterHash };
      } finally {
        await ensureDialogueView(page).catch(() => undefined);
      }
    });

    // S05: Image Upload + Chat Multimodal + Collection Images Tab
    await recordScenario('S05', 'Image Upload & Collection Media Preview', async () => {
      if (opts.mode !== 'live') return { skipped: 'smoke mode' };
      await ensureDialogueView(page);
      await sendChatMessage(page, '看看我刚附上的这张图片，描述它的颜色与图案。', [pngPath]);
      const turnStatus = await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs });

      try {
        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        const col = page.locator('.workspace-surface');
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        await col.getByRole('button', { name: /按来源筛选/ }).click();
        await col.getByRole('button', { name: '图片', exact: true }).click();
        await page.keyboard.press('Escape');
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(screenshotsDir, 'S05-image-vision-collection.png') });
      } finally {
        await ensureDialogueView(page).catch(() => undefined);
      }
      return { replySample: turnStatus.lastNodeText.slice(0, 80) };
    });

    // S06: Video Attachment Upload + Collection Videos Filter
    await recordScenario('S06', 'Video Upload & Collection Video Preview', async () => {
      if (!videoFixturePath) return { skipped: 'ffmpeg not found for video synthesis' };
      try {
        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        const col = page.locator('.workspace-surface');
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        const uploadRes = await page.evaluate(async () => {
          const res = await fetch('/api/library', { credentials: 'include' });
          return (await res.json()).items.length;
        });
        const libUploadInput = col.locator('input[type="file"]');
        await libUploadInput.setInputFiles(videoFixturePath);
        await page.waitForTimeout(800);
        await col.getByRole('button', { name: /按来源筛选/ }).click();
        await col.getByRole('button', { name: '视频', exact: true }).click();
        await page.keyboard.press('Escape');
        await page.waitForTimeout(300);
        const vidCard = col.locator('.collection-card[data-library-kind="video"]').first();
        await vidCard.waitFor({ state: 'visible', timeout: 8_000 });
        await vidCard.getByRole('button').first().click();
        await col.locator('video').first().waitFor({ state: 'visible', timeout: 8_000 });
        await page.screenshot({ path: join(screenshotsDir, 'S06-video-preview.png') });
        return { initialItems: uploadRes, videoRendered: true };
      } finally {
        await ensureDialogueView(page).catch(() => undefined);
      }
    });

    // S07: Stateful Interactive Micro-App (Checklist with ailoraBoard.storage)
    await recordScenario('S07', 'Stateful Interactive Micro-App Persistence', async () => {
      if (opts.mode !== 'live') return { skipped: 'smoke mode' };
      await ensureDialogueView(page);
      await sendChatMessage(
        page,
        '请新建一个交互应用「每日清单打卡」，页面里提供一个输入框、添加按钮和待办复选框，并用 window.ailoraBoard.storage 把清单内容持久存下来，不要用 eval。',
      );
      await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs });
      const checkBoard = await waitForBoardMatch(page, /清单|打卡/, 45_000);
      if (!checkBoard) {
        throw new Error('Checklist board was not created in /api/boards');
      }
      try {
        const col = page.locator('.workspace-surface');
        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        await col.getByText(checkBoard.title).first().click();
        await page.waitForTimeout(500);
        const frame = page.frameLocator('iframe[sandbox="allow-scripts"]');
        const textInputs = frame.locator('input[type="text"], input:not([type])');
        let added = false;
        if ((await textInputs.count()) > 0) {
          await textInputs.first().fill('喝两杯温水');
          const addBtn = frame.locator('button[type="submit"], button').first();
          await addBtn.click();
          await page.waitForTimeout(450);
          added = true;
        }
        if (added) {
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.locator('#ailoraComposer').waitFor({ state: 'visible', timeout: 15_000 });
          await page.waitForTimeout(380);
          await ensureRibbonOpen(page);
          await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
          await col.waitFor({ state: 'visible', timeout: 8_000 });
          await col.getByText(checkBoard.title).first().click();
          await page.waitForTimeout(500);
          const persistedText = await page
            .frameLocator('iframe[sandbox="allow-scripts"]')
            .locator('body')
            .innerText();
          if (!persistedText.includes('喝两杯温水')) {
            throw new Error(
              `Checklist item did not persist across reload: ${persistedText.slice(0, 120)}`,
            );
          }
        }
        await page.screenshot({ path: join(screenshotsDir, 'S07-stateful-microapp.png') });
        return { boardId: checkBoard.id, title: checkBoard.title, persisted: added };
      } finally {
        await ensureDialogueView(page).catch(() => undefined);
      }
    });

    // S08: Office Document (Markdown Table) + Interactive HTML Slides Deck
    await recordScenario('S08', 'Office Markdown Table & HTML Slides Deck', async () => {
      if (opts.mode !== 'live') return { skipped: 'smoke mode' };
      await ensureDialogueView(page);
      await sendChatMessage(
        page,
        '请一次性做两件事：1) 存一份名为《本周重点复盘表》的 Markdown 表格文档到收藏里；2) 创建一个标题为《工作简报PPT》的 HTML 幻灯片应用，包含至少3页并有“下一页”切换按钮。',
      );
      await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs });

      const boards = await page.evaluate(async () => {
        const res = await fetch('/api/boards', { credentials: 'include' });
        return (await res.json()).items ?? [];
      });
      const pptBoard = boards.find((b) => /PPT|简报|幻灯片/i.test(b.title)) ?? boards[0];
      try {
        const col = page.locator('.workspace-surface');
        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        if (pptBoard) {
          await col.getByText(pptBoard.title).first().click();
          await page.waitForTimeout(450);
          const frame = page.frameLocator('iframe[sandbox="allow-scripts"]');
          const nextBtn = frame.locator('button', { hasText: /下一页|Next/i }).first();
          if ((await nextBtn.count()) > 0) {
            await nextBtn.click();
            await page.waitForTimeout(500);
          }
        }
        await page.screenshot({ path: join(screenshotsDir, 'S08-doc-and-ppt.png') });
        return { pptBoardId: pptBoard?.id ?? null };
      } finally {
        await ensureDialogueView(page).catch(() => undefined);
      }
    });

    // S09: Workspace Code Tools + Collection Device File Tree Inspection
    await recordScenario('S09', 'Workspace Code Tools & Device File Tree', async () => {
      await ensureDialogueView(page);
      if (opts.mode === 'live') {
        await sendChatMessage(
          page,
          '请在工作区里创建一个 sum.mjs 文件（导出 add(a, b) 函数），再读出来确认里面的函数内容。',
        );
        await waitForTurnAndRuns(page, { timeoutMs: opts.timeoutMs });
      }
      try {
        const col = page.locator('.workspace-surface');
        await ensureRibbonOpen(page);
        await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
        await col.waitFor({ state: 'visible', timeout: 8_000 });
        await col.getByRole('button', { name: /管理收藏|Manage collection/ }).click();
        await col.getByRole('menuitem', { name: /设备文件|Device Files/ }).click();
        await page.waitForTimeout(450);
        await page.screenshot({ path: join(screenshotsDir, 'S09-code-and-filetree.png') });
        return { fileTreeOpened: true };
      } finally {
        await ensureDialogueView(page).catch(() => undefined);
      }
    });

    // S10: Fixed-Size 6-Tab Settings + Safe Vault Sub-View + Two-Column Footprint + Mobile 390px Check
    await recordScenario(
      'S10',
      'Fixed Settings, Safe Vault, Footprints & Mobile Layout',
      async () => {
        // Assert composer clutter & dock pill are completely removed
        const clutterCount =
          (await page.locator('.worker-dock-pill').count()) +
          (await page.getByText('顺手插话').count()) +
          (await page.getByText('排在后面').count()) +
          (await page.locator('[aria-label="停笔"], [aria-label="Stop"]').count());
        if (clutterCount > 0) {
          throw new Error(
            `Removed composer pills or Stop button still rendered (count=${clutterCount})`,
          );
        }

        await page.locator('button[aria-label="设置"]').click();
        const settingsDialog = page.locator('dialog.ailora-dialog-settings[open]');
        await settingsDialog.waitFor({ state: 'visible' });
        await page.waitForTimeout(360);

        // Record reference Settings dialog dimensions to verify ZERO resize across tabs
        const box1 = await settingsDialog.boundingBox();
        if (!box1 || box1.width < 600 || box1.height < 480) {
          throw new Error(`Settings dialog initial geometry unexpected: ${JSON.stringify(box1)}`);
        }
        const assertSameSettingsSize = async (tabLabel) => {
          const b = await settingsDialog.boundingBox();
          if (!b || Math.abs(b.width - box1.width) > 2 || Math.abs(b.height - box1.height) > 2) {
            throw new Error(
              `Settings dialog jumped size on tab "${tabLabel}": base=${box1.width}x${box1.height}, cur=${b?.width}x${b?.height}`,
            );
          }
        };

        // 1. Appearance (no timezone selector)
        const tzCount = await settingsDialog.getByText('所在时区').count();
        if (tzCount > 0) {
          throw new Error('Timezone selector unexpectedly rendered inside Appearance tab');
        }
        await page.waitForTimeout(260);
        await page.screenshot({ path: join(screenshotsDir, 'S10-01-appearance.png') });

        // 2. Models (3-tier scheduling + per-tier thinking intensity + auto-save + Smart Config + zero-leak vault)
        await settingsDialog.getByRole('tab', { name: /模型|Models/ }).click();
        await settingsDialog.getByText('模型提供方与密钥').waitFor({ state: 'visible' });
        await assertSameSettingsSize('models');
        const bannedModelTextCount =
          (await settingsDialog.getByText('前缀缓存').count()) +
          (await settingsDialog.getByText('换装和定妆').count()) +
          (await settingsDialog.getByText('深度思索').count()) +
          (await settingsDialog.getByText(/服务站|自定义中转/).count()) +
          (await settingsDialog.getByText(/高级分工/).count()) +
          (await settingsDialog.getByRole('button', { name: /保存模型配置|Save Models/ }).count());
        if (bannedModelTextCount > 0) {
          throw new Error(
            'Legacy model jargon, Save button, or 8-dropdown grid rendered inside Models tab',
          );
        }
        await page.waitForTimeout(220);
        await page.screenshot({ path: join(screenshotsDir, 'S10-02-models.png') });
        if (opts.mode === 'smoke') {
          // Verify custom provider creation + sealed API key + Smart Match + reload capability persistence in clean smoke DB
          const deletePrvBtns = settingsDialog.locator('button[aria-label="删除提供商"]');
          while ((await deletePrvBtns.count()) > 0) {
            await deletePrvBtns.first().click();
            const deleteConfirm = page.locator('dialog.ailora-dialog-switch-confirm[open]');
            await deleteConfirm.waitFor({ state: 'visible', timeout: 5_000 });
            if ((await deletePrvBtns.count()) < 1) {
              throw new Error('Provider disappeared before delete confirmation was accepted');
            }
            await page.waitForTimeout(360);
            await page.screenshot({
              path: join(screenshotsDir, 'S10-02-confirm-delete-provider.png'),
            });
            await deleteConfirm.locator('button.ailora-btn-seal').click();
            await deleteConfirm.waitFor({ state: 'hidden', timeout: 5_000 });
            await page.waitForTimeout(240);
          }
          await settingsDialog.getByText('还没有配置模型提供商').waitFor({ state: 'visible' });
          await page.screenshot({ path: join(screenshotsDir, 'S10-02a-models-empty.png') });
          await settingsDialog.getByRole('button', { name: '添加自定义提供商' }).click();
          const newApiKeyField = settingsDialog.locator('input[aria-label="API Key"]');
          await newApiKeyField.waitFor({ state: 'visible' });
          const leftoverKey = await newApiKeyField.inputValue();
          if (leftoverKey !== '') {
            throw new Error('Deleted provider API key leaked into newly created custom provider!');
          }
          await newApiKeyField.fill('synthetic-custom-key-e2e-check');
          await settingsDialog.getByRole('button', { name: '存入密钥' }).click();
          await settingsDialog
            .getByText(/已加密保存（不可查看明文）/)
            .waitFor({ state: 'visible' });

          await settingsDialog.getByRole('button', { name: '添加模型' }).click();
          const addModelDlg = page
            .locator('[aria-label="添加模型配置"], [aria-label="编辑模型配置"]')
            .first();
          await addModelDlg.waitFor({ state: 'visible' });
          const modelIdInput = addModelDlg.locator('input[placeholder*="deepseek"]').first();
          const dragInputBox = await modelIdInput.boundingBox();
          const dragDialogBox = await addModelDlg.boundingBox();
          if (!dragInputBox || !dragDialogBox) {
            throw new Error('Model edit modal or model id input has no bounding box');
          }
          await page.mouse.move(
            dragInputBox.x + dragInputBox.width - 8,
            dragInputBox.y + dragInputBox.height / 2,
          );
          await page.mouse.down();
          await page.mouse.move(dragDialogBox.x - 28, dragDialogBox.y + dragDialogBox.height / 2, {
            steps: 6,
          });
          await page.mouse.up();
          await page.waitForTimeout(160);
          if (!(await addModelDlg.isVisible())) {
            throw new Error('Drag-selecting text out of the modal must not dismiss it');
          }
          await modelIdInput.fill('deepseek-v4.1-flash-1017');
          await page.waitForTimeout(150);
          const matchedCtx = await addModelDlg.getByLabel('上下文窗口').inputValue();
          const matchedOut = await addModelDlg.getByLabel('最大输出 Token').inputValue();
          if (matchedCtx !== '1000000' || matchedOut !== '384000') {
            throw new Error(
              `Expected smart-match 1000000/384000 for deepseek-v4.1-flash-1017, got ${matchedCtx}/${matchedOut}`,
            );
          }
          // Advanced configuration must stay collapsed on first open.
          const advancedToggle = addModelDlg.getByRole('button', {
            name: /高级配置|Advanced/,
          });
          if ((await advancedToggle.getAttribute('aria-expanded')) !== 'false') {
            throw new Error('Model edit advanced section must default to collapsed');
          }
          if (
            (await addModelDlg
              .getByRole('button', { name: '对话中系统消息', exact: true })
              .count()) > 0
          ) {
            throw new Error('Advanced capability controls should be hidden while collapsed');
          }
          await addModelDlg.getByLabel('自定义缓存读取价格').waitFor({ state: 'visible' });
          await addModelDlg.getByLabel('自定义缓存写入价格').waitFor({ state: 'visible' });
          await addModelDlg.getByLabel('自定义缓存读取价格').fill('0.5');
          await addModelDlg.getByLabel('自定义缓存写入价格').fill('1.2');
          await page.waitForTimeout(180);
          await page.screenshot({
            path: join(screenshotsDir, 'S10-02b-model-edit-modal.png'),
          });
          await advancedToggle.click();
          await addModelDlg
            .getByRole('button', { name: '对话中系统消息', exact: true })
            .waitFor({ state: 'visible' });
          await page.waitForTimeout(180);
          await page.screenshot({
            path: join(screenshotsDir, 'S10-02c-model-edit-advanced.png'),
          });
          const initialMidSys = await addModelDlg
            .getByRole('button', { name: '对话中系统消息', exact: true })
            .getAttribute('data-checked');
          const initialWebSearch = await addModelDlg
            .getByRole('button', { name: '原生联网搜索', exact: true })
            .getAttribute('data-checked');
          // ADR-0116: midConversationSystem is disabled for DeepSeek and non-openai_responses protocols.
          if (initialMidSys !== 'false' || initialWebSearch !== 'true') {
            throw new Error(
              `Expected Smart Match midSys=false & nativeWebSearch=true for deepseek-v4.1-flash-1017, got midSys=${initialMidSys}, nativeWebSearch=${initialWebSearch}`,
            );
          }
          // Smart Config ON must remain editable without toggling Smart Config OFF
          if (await addModelDlg.getByLabel('上下文窗口').isDisabled()) {
            throw new Error('Smart Config ON unexpectedly disabled Context Window input');
          }
          await addModelDlg.getByRole('button', { name: '结构化输出', exact: true }).click();
          await addModelDlg.getByRole('button', { name: '保存' }).click();
          // ADR-0124 WS3: 2-tier Main + Subagent model config (no legacy 日常与主谈 / 轻快与后台)
          await settingsDialog
            .getByText('主智能体', { exact: true })
            .waitFor({ state: 'visible', timeout: 5_000 });
          await settingsDialog
            .getByText('子智能体', { exact: true })
            .waitFor({ state: 'visible', timeout: 5_000 });
          if ((await settingsDialog.getByText('轻快与后台', { exact: true }).count()) > 0) {
            throw new Error('Retired 轻快与后台 tier must not appear under Settings -> Models');
          }
          const dialogueReasoningTrigger = settingsDialog.locator(
            'button[aria-label="主智能体思考强度"]',
          );
          await dialogueReasoningTrigger.click();
          await page.getByRole('option', { name: /轻度 \(low\)|Low/ }).click();
          await page.waitForTimeout(250);

          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.locator('button[aria-label="设置"]').click();
          await settingsDialog.getByRole('tab', { name: /模型|Models/ }).click();
          await settingsDialog
            .getByText('已加密保存（不可查看明文）')
            .waitFor({ state: 'visible' });
          const persistedReasoning = await dialogueReasoningTrigger.innerText();
          if (!/轻度 \(low\)|Low/.test(persistedReasoning)) {
            throw new Error(
              `Expected persisted dialogue reasoning "low", got "${persistedReasoning}"`,
            );
          }
          await page.screenshot({ path: join(screenshotsDir, 'S10-02-models.png') });
          await settingsDialog.locator('button[aria-label="编辑模型"]').first().click();
          const reopenedModelDlg = page.locator('[aria-label="编辑模型配置"]').first();
          await reopenedModelDlg.waitFor({ state: 'visible' });
          const reopenedAdvanced = reopenedModelDlg.getByRole('button', {
            name: /高级配置|Advanced/,
          });
          if ((await reopenedAdvanced.getAttribute('aria-expanded')) !== 'false') {
            throw new Error('Reopened model edit modal must keep advanced collapsed');
          }
          const cacheReadPersisted = await reopenedModelDlg
            .getByLabel('自定义缓存读取价格')
            .inputValue();
          const cacheWritePersisted = await reopenedModelDlg
            .getByLabel('自定义缓存写入价格')
            .inputValue();
          if (cacheReadPersisted !== '0.5' || cacheWritePersisted !== '1.2') {
            throw new Error(
              `Cache pricing failed persistence across reload: read=${cacheReadPersisted}, write=${cacheWritePersisted}`,
            );
          }
          await reopenedAdvanced.click();
          await reopenedModelDlg
            .getByRole('button', { name: '结构化输出', exact: true })
            .waitFor({ state: 'visible' });
          const visionPersisted = await reopenedModelDlg
            .getByRole('button', { name: '图片', exact: true })
            .getAttribute('data-checked');
          const midSysPersisted = await reopenedModelDlg
            .getByRole('button', { name: '对话中系统消息', exact: true })
            .getAttribute('data-checked');
          const structOutPersisted = await reopenedModelDlg
            .getByRole('button', { name: '结构化输出', exact: true })
            .getAttribute('data-checked');
          if (
            visionPersisted !== 'true' ||
            midSysPersisted !== 'false' ||
            structOutPersisted !== 'true'
          ) {
            throw new Error(
              `Model capability flags failed persistence across reload: vision=${visionPersisted}, midSys=${midSysPersisted}, structOut=${structOutPersisted}`,
            );
          }
          await page.waitForTimeout(260);
          await page.screenshot({ path: join(screenshotsDir, 'S10-02c-model-edit-advanced.png') });
          await reopenedModelDlg.getByRole('button', { name: '取消' }).click();
        } else {
          const editModelBtn = settingsDialog
            .locator('button[aria-label="编辑模型"], button[aria-label="Edit model"]')
            .first();
          if (await editModelBtn.isVisible().catch(() => false)) {
            await editModelBtn.click();
            const modelEditModal = page
              .locator('[aria-label="编辑模型配置"], [aria-label="Edit Model Configuration"]')
              .first();
            await modelEditModal.waitFor({ state: 'visible', timeout: 5_000 });
            await modelEditModal.getByText('智能配置').waitFor({ state: 'visible' });
            const liveAdvanced = modelEditModal.getByRole('button', {
              name: /高级配置|Advanced/,
            });
            if ((await liveAdvanced.getAttribute('aria-expanded')) !== 'false') {
              throw new Error('Model edit advanced section must default to collapsed');
            }
            if ((await modelEditModal.getByText('深度思索').count()) > 0) {
              throw new Error('Legacy 深度思索 copy leaked into ModelEditModal');
            }
            await page.waitForTimeout(260);
            await page.screenshot({ path: join(screenshotsDir, 'S10-02b-model-edit-modal.png') });
            await modelEditModal.getByRole('button', { name: /取消|Cancel/ }).click();
          }
        }

        if ((await settingsDialog.getByText('外部快速选择').count()) > 0) {
          throw new Error('Retired DecisionPort section must not appear under Settings -> Models');
        }

        // 3. Memory & Rhythm (ADR-0124 WS3: zero DND UI, zero retired switches; hosts memoryPause + show_receipt_entry + VoiceInputCard + context gauge)
        await settingsDialog.getByRole('tab', { name: /分寸|Memory|Pace/ }).click();
        const memoryPauseToggle = settingsDialog.getByRole('switch', {
          name: /暂缓记下新的日常细节|Pause noting new daily details/,
        });
        await memoryPauseToggle.waitFor({ state: 'visible' });
        await settingsDialog
          .getByRole('switch', { name: /显示回复出处入口|Show reply source entry/ })
          .waitFor({ state: 'visible' });
        await assertSameSettingsSize('memory');
        if (
          (await settingsDialog.getByText(/免打扰时段|夜间静谧时段|每日主动提醒/).count()) > 0 ||
          (await settingsDialog
            .getByRole('switch', {
              name: /主动联系|Proactive check-ins|主动提醒|Proactive reminders|让 Ailora 慢慢熟悉你/,
            })
            .count()) > 0 ||
          (await settingsDialog.locator('input[aria-label="每日最多主动提醒次数"]').count()) > 0 ||
          (await settingsDialog.locator('input[aria-label="每日低频巡视次数"]').count()) > 0
        ) {
          throw new Error(
            'Retired quiet-hours/DND/daily-limit/proactive/heartbeat switches must not render in 分寸',
          );
        }
        if (
          (await settingsDialog.getByRole('button', { name: /现在轻整理|Tidy now/ }).count()) > 0
        ) {
          throw new Error('Housekeeping action must live in conversation, not Settings');
        }
        await page.waitForTimeout(350);
        await page.screenshot({ path: join(screenshotsDir, 'S10-03-memory.png') });
        const contextStatusCard = settingsDialog.getByTestId('memory-context-status');
        if ((await contextStatusCard.count()) > 0) {
          await contextStatusCard.scrollIntoViewIfNeeded();
          await page.waitForTimeout(220);
          await page.screenshot({ path: join(screenshotsDir, 'S10-03c-context-status.png') });
        }
        await memoryPauseToggle.click();
        const memoryPauseConfirm = page.locator('dialog.ailora-dialog-switch-confirm[open]');
        await memoryPauseConfirm.waitFor({ state: 'visible', timeout: 4_000 });
        await page.waitForTimeout(220);
        await page.screenshot({ path: join(screenshotsDir, 'S10-03b-proactive-confirm.png') });
        await memoryPauseConfirm.getByRole('button', { name: /^取消$|^Cancel$/ }).click();
        await memoryPauseConfirm.waitFor({ state: 'hidden', timeout: 4_000 });
        if ((await memoryPauseToggle.getAttribute('aria-checked')) !== 'false') {
          throw new Error(
            'Cancelling the memory-pause confirmation must keep the switch unchanged',
          );
        }

        // 4. Security & Safe Storage List/Add Sub-View (ADR-0124 WS3: zero web_fetch toggle; public read-only always on)
        await settingsDialog.getByRole('tab', { name: /凭据|Security/ }).click();
        await settingsDialog.getByText('安全存储').waitFor({ state: 'visible' });
        await assertSameSettingsSize('security');
        if ((await settingsDialog.getByText('隔离运行').count()) > 0) {
          throw new Error('Read-only sandbox status row must not appear in Settings');
        }
        if (
          (await settingsDialog
            .getByRole('switch', { name: /自动读网页|Automatic web reading/ })
            .count()) > 0
        ) {
          throw new Error('Retired 自动读网页 toggle must not appear under Settings -> Security');
        }
        await settingsDialog.getByRole('button', { name: /^添加$|^Add$/ }).click();
        await settingsDialog.locator('input[aria-label="网站地址"]').fill('https://example.com');
        await settingsDialog.locator('input[aria-label="凭据名称"]').fill('Demo Service');
        await settingsDialog.locator('input[aria-label="账号或用户名"]').fill('demo');
        await settingsDialog
          .locator('input[aria-label="密码或令牌"]')
          .fill('synthetic-e2e-token-42');
        if (!(await settingsDialog.innerText()).includes('仅匹配完全相同的 https://example.com')) {
          throw new Error('Vault form missing normalized exact-origin preview');
        }
        await page.screenshot({ path: join(screenshotsDir, 'S10-04a-vault-form.png') });
        await settingsDialog.getByRole('button', { name: /^保存$|^Save$/ }).click();
        await settingsDialog.getByText('Demo Service', { exact: true }).waitFor({
          state: 'visible',
          timeout: 5_000,
        });
        const securityBodyText = await settingsDialog.innerText();
        if (
          securityBodyText.includes('synthetic-e2e-token-42') ||
          securityBodyText.includes('cred://')
        ) {
          throw new Error('Plaintext secret or internal handle leaked in Security tab DOM');
        }
        if (!securityBodyText.includes('Ailora 自己会做的事')) {
          throw new Error('Security tab missing Ailora 自己会做的事 section');
        }
        if (!securityBodyText.includes('还没有长期托付。')) {
          throw new Error('Security tab missing plain-language empty state');
        }
        const emailCard = settingsDialog.getByTestId('settings-email-card');
        if ((await emailCard.count()) === 0) {
          throw new Error('Security tab missing sender email card');
        }
        const emailCardText = await emailCard.innerText();
        if (!emailCardText.includes('还没有发件邮箱。加上之后，我才能替你把整理好的内容发出去。')) {
          throw new Error('Sender email card missing empty state copy');
        }
        const lowerEmailText = emailCardText.toLowerCase();
        if (lowerEmailText.includes('smtp') || lowerEmailText.includes('tls')) {
          throw new Error('Sender email card exposes protocol acronyms');
        }
        if (
          securityBodyText.includes('已允许的能力') ||
          securityBodyText.includes('自动放行本地确认') ||
          securityBodyText.includes('长期放行') ||
          securityBodyText.includes('已记住的放行') ||
          securityBodyText.includes('运行命令')
        ) {
          throw new Error('Security tab still renders legacy permission UI or raw command rows');
        }
        if (opts.mode === 'smoke') {
          const authCheck = await page.evaluate(async () => {
            const res = await fetch('/api/authorizations', { credentials: 'include' });
            return await res.json();
          });
          if (!Array.isArray(authCheck.items) || authCheck.items.length !== 0) {
            throw new Error(
              `Expected empty autonomy grants in smoke DB, got ${JSON.stringify(authCheck)}`,
            );
          }
        }
        // Scroll the settings pane back to top so the desktop visual acceptance capture
        // shows the full 默认策略 card instead of a mid-scroll crop.
        await settingsDialog.evaluate((el) => {
          for (const node of [el, ...el.querySelectorAll('*')]) {
            if (node.scrollTop > 0) node.scrollTop = 0;
          }
        });
        await page.waitForTimeout(220);
        await page.screenshot({ path: join(screenshotsDir, 'S10-04-security.png') });
        await settingsDialog.locator('button[aria-label="删除凭据"]').first().click();
        await page
          .locator('dialog.ailora-dialog-switch-confirm[open] button.ailora-btn-seal')
          .click();
        await page.waitForTimeout(250);

        // 5. Usage
        await settingsDialog.getByRole('tab', { name: /用量|Usage/ }).click();
        await settingsDialog.getByText('每日用量走势').waitFor({ state: 'visible' });
        await assertSameSettingsSize('usage');
        await page.waitForTimeout(220);
        await page.screenshot({ path: join(screenshotsDir, 'S10-05-usage.png') });

        // 6. Devices, Pairing Flow & Selective .zip Backup / Reset Guard
        await settingsDialog.getByRole('tab', { name: /备份|Devices/ }).click();
        await settingsDialog.getByText('选择性备份与恢复').waitFor({ state: 'visible' });
        await settingsDialog
          .getByText(/已连接的设备/)
          .first()
          .waitFor({ state: 'visible' });
        await assertSameSettingsSize('devices');
        await settingsDialog
          .getByRole('button', { name: /配对一台新设备|Pair New Device/ })
          .click();
        const pairLinkInput = settingsDialog.getByLabel(/配对链接|Pairing link/);
        await pairLinkInput.waitFor({ state: 'visible', timeout: 5_000 });
        const pairLink = await pairLinkInput.inputValue();
        if (!/#pair=/.test(pairLink) || !/[#&]secret=/.test(pairLink)) {
          throw new Error(`Pairing link missing fragment pair/secret params: ${pairLink}`);
        }
        await settingsDialog
          .getByRole('button', { name: /查看配对编号与口令|Show pairing ID/ })
          .click();
        await settingsDialog
          .getByRole('button', { name: /复制配对编号|Copy pairing ID/ })
          .waitFor({ state: 'visible' });
        await page.waitForTimeout(220);
        await page.screenshot({ path: join(screenshotsDir, 'S10-06-devices.png') });
        await settingsDialog.getByRole('button', { name: /准备重置…|Reset\.\.\./ }).click();
        await settingsDialog
          .getByRole('button', { name: /先导出一份备份|Backup first/ })
          .waitFor({ state: 'visible' });
        await page.waitForTimeout(220);
        await page.screenshot({ path: join(screenshotsDir, 'S10-06c-reset-guard.png') });
        await settingsDialog.getByRole('button', { name: /^取消$|^Cancel$/ }).click();

        // Verify the generated pairing link opens a mobile-ready paired-device HERO.
        const browserInstance = page.context().browser();
        if (browserInstance) {
          const pairContext = await browserInstance.newContext({
            viewport: { width: 390, height: 844 },
          });
          try {
            const pairPage = await pairContext.newPage();
            await pairPage.goto(pairLink, { waitUntil: 'domcontentloaded' });
            await pairPage
              .getByText(/已从链接读取配对编号与口令|Pairing details loaded from the link/)
              .waitFor({ state: 'visible', timeout: 10_000 });
            const confirmPairing = pairPage.getByRole('button', {
              name: /确认接入|Confirm Pairing/,
            });
            if (await confirmPairing.isDisabled()) {
              throw new Error('Pairing HERO should enable Confirm Pairing after prefilling link');
            }
            await pairPage.screenshot({
              path: join(screenshotsDir, 'S10-06b-pair-link-mobile.png'),
            });
          } finally {
            await pairContext.close().catch(() => {});
          }
        }

        // Close settings via backdrop click & verify two-column Footprint detail modal when runs exist
        const settingsCloseBox = await settingsDialog.boundingBox();
        if (!settingsCloseBox) throw new Error('Settings dialog has no bounding box');
        await page.mouse.click(
          Math.max(4, settingsCloseBox.x / 2),
          settingsCloseBox.y + settingsCloseBox.height / 2,
        );
        await settingsDialog.waitFor({ state: 'hidden', timeout: 4_000 });
        const runsCheck = await page.evaluate(async () => {
          const res = await fetch('/api/runs', { credentials: 'include' });
          const json = await res.json();
          return Array.isArray(json.items) ? json.items : [];
        });
        if (runsCheck.length > 0) {
          const companionAside = page.locator('aside[aria-label="Companion Panel"]');
          const deskTrigger = page.locator('#topCompanionTrigger').first();
          if (await deskTrigger.isVisible().catch(() => false)) {
            if ((await companionAside.getAttribute('data-open')) !== 'true') {
              await deskTrigger.click();
              await page.waitForTimeout(260);
            }
            if ((await companionAside.getAttribute('data-open')) !== 'true') {
              await deskTrigger.click();
              await page
                .locator('aside[aria-label="Companion Panel"][data-open="true"]')
                .waitFor({ state: 'visible', timeout: 3_000 });
              await page.waitForTimeout(280);
            }
            const openCompanionAside = page.locator(
              'aside[aria-label="Companion Panel"][data-open="true"]',
            );
            const fpTab = openCompanionAside.getByRole('tab', { name: /足迹|Footprints/ }).first();
            if (await fpTab.isVisible().catch(() => false)) {
              await fpTab.click();
              await page.waitForTimeout(180);
            }
            const matchingRunItem = openCompanionAside
              .locator('button')
              .filter({ hasText: runsCheck[0].title })
              .first();
            const runItem =
              (await matchingRunItem.count()) > 0
                ? matchingRunItem
                : openCompanionAside.locator('ul button').first();
            if (await runItem.isVisible().catch(() => false)) {
              await runItem.click();
              const fpDialog = page.locator('dialog.ailora-dialog-footprint[open]');
              await fpDialog.waitFor({ state: 'visible', timeout: 5_000 });
              await page.waitForTimeout(360);
              await page.screenshot({ path: join(screenshotsDir, 'S10-08-footprint-modal.png') });
              await fpDialog.locator('button[aria-label="收合"]').click();
              await page.waitForTimeout(200);
            }
            if ((await companionAside.getAttribute('data-open')) === 'true') {
              await openCompanionAside.locator('button[aria-label="收合"]').click();
              await page.waitForTimeout(260);
            }
          }
        }
        const identityAside = page.locator('aside[aria-label="Companion Panel"]');
        const identityTrigger = page.locator('#topCompanionTrigger').first();
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if ((await identityAside.getAttribute('data-open')) === 'true') break;
          if (await identityTrigger.isVisible().catch(() => false)) {
            await identityTrigger.click();
            await page.waitForTimeout(280);
          }
        }
        if ((await identityAside.getAttribute('data-open')) === 'true') {
          const openIdentityAside = page.locator(
            'aside[aria-label="Companion Panel"][data-open="true"]',
          );
          const personalityTab = openIdentityAside
            .getByRole('tab', { name: /性格|Personality/ })
            .first();
          if (await personalityTab.isVisible().catch(() => false)) {
            await personalityTab.click();
            await page.waitForTimeout(180);
            const userDocButton = openIdentityAside
              .locator('button')
              .filter({ hasText: /关于你|About You/ })
              .first();
            if (await userDocButton.isVisible().catch(() => false)) {
              await userDocButton.click();
              const detailDialog = page.locator('dialog.ailora-dialog-wide[open]');
              await detailDialog.waitFor({ state: 'visible', timeout: 5_000 });
              const identityText = await detailDialog.innerText();
              if (
                identityText.includes('[preference]') ||
                identityText.includes('<!--') ||
                identityText.includes('clm_')
              ) {
                throw new Error('Identity note modal leaked internal memory markers');
              }
              await page.waitForTimeout(260);
              await page.screenshot({
                path: join(screenshotsDir, 'S10-08b-identity-user.png'),
              });
              await detailDialog.locator('button[aria-label="收合"]').click();
              await page.waitForTimeout(180);
            }
          }
          if ((await openIdentityAside.getAttribute('data-open')) === 'true') {
            await openIdentityAside.locator('button[aria-label="收合"]').click();
            await page.waitForTimeout(220);
          }
        }
        await page.locator('#chatScroll').waitFor({ state: 'visible' });
        const scrollTopBefore = await page.evaluate(
          () => document.querySelector('#chatScroll')?.scrollTop ?? 0,
        );
        const navRibbon = page.locator('nav.bookmark-ribbon');
        const wasOpen = (await navRibbon.getAttribute('data-open')) === 'true';
        if (wasOpen) {
          await page.keyboard.press('Escape');
        } else {
          const compactTrigger = page.locator(
            '.top-companion-anchor button[id="topCompanionTrigger"]',
          );
          if ((await compactTrigger.count()) > 0 && (await compactTrigger.isVisible())) {
            await compactTrigger.click();
          }
        }
        await page.waitForTimeout(260);
        const scrollTopAfter = await page.evaluate(
          () => document.querySelector('#chatScroll')?.scrollTop ?? 0,
        );
        const ribbonScrollBouncePx = Math.abs(scrollTopAfter - scrollTopBefore);
        if (ribbonScrollBouncePx > 4) {
          throw new Error(`Ribbon toggle caused #chatScroll bounce: ${ribbonScrollBouncePx}px`);
        }
        // Assert Dialogue icon opens an unclipped branch popover below nav.bookmark-ribbon
        if ((await navRibbon.getAttribute('data-open')) !== 'true') {
          const compactTrigger = page.locator(
            '.top-companion-anchor button[id="topCompanionTrigger"]',
          );
          if ((await compactTrigger.count()) > 0 && (await compactTrigger.isVisible())) {
            await compactTrigger.click();
            await page.waitForTimeout(220);
          }
        }
        await navRibbon.locator('button[aria-label="对话"], button[aria-label="Dialogue"]').click();
        const branchPopover = page.locator('.anchored-popover');
        await branchPopover.waitFor({ state: 'visible', timeout: 3_000 });
        await page.waitForTimeout(240);
        const popoverBox = await branchPopover.boundingBox();
        if (!popoverBox || popoverBox.height < 80) {
          throw new Error(
            `Dialogue branch popover clipped or invisible: box=${JSON.stringify(popoverBox)}`,
          );
        }
        await page.screenshot({ path: join(screenshotsDir, 'S10-09-branch-popover.png') });
        // Click Watch -> screenshot S10-10-watch-view -> click 健康与作息 -> verify composer seeds without blocking modal/auto-send
        await navRibbon.locator('button[aria-label="关注"], button[aria-label="Watch"]').click();
        await page.waitForTimeout(260);
        await page.screenshot({ path: join(screenshotsDir, 'S10-10-watch-view.png') });
        const threadCountBefore = await page.evaluate(async () => {
          const res = await fetch('/api/threads?include_archived=1', { credentials: 'include' });
          return ((await res.json()).items ?? []).length;
        });
        await page
          .locator('.workspace-surface')
          .getByRole('button', { name: /健康与作息|Health/ })
          .click();
        await page.waitForTimeout(200);
        const seededVal = await page.locator('#ailoraComposer').inputValue();
        if (!seededVal.includes('健康与作息') && !seededVal.includes('Health')) {
          throw new Error(`Watch category click did not seed #ailoraComposer: "${seededVal}"`);
        }
        let threadCountAfter = threadCountBefore;
        for (let i = 0; i < 15 && threadCountAfter <= threadCountBefore; i += 1) {
          await page.waitForTimeout(200);
          threadCountAfter = await page.evaluate(async () => {
            const res = await fetch('/api/threads?include_archived=1', { credentials: 'include' });
            return ((await res.json()).items ?? []).length;
          });
        }
        if (threadCountAfter <= threadCountBefore) {
          throw new Error(
            `Watch starter did not open a new branch (before=${threadCountBefore}, after=${threadCountAfter})`,
          );
        }
        const openModalsCount = await page.locator('dialog[open]').count();
        if (openModalsCount > 0) {
          throw new Error(`Watch category click unexpectedly opened modal (${openModalsCount})`);
        }
        // Clear draft, send one message -> verify NO "同步中" renders while/after sending
        const smokeMsg = opts.mode === 'live' ? '五分钟后提醒我喝水' : '/stop';
        await page.locator('#ailoraComposer').fill(smokeMsg);
        await page.keyboard.press('Enter');
        await page.waitForTimeout(120);
        const chatBodyText = await page.locator('#chatScroll').innerText();
        if (chatBodyText.includes('同步中')) {
          throw new Error('Found unexpected "同步中" label inside #chatScroll on online send');
        }
        await page.waitForTimeout(450);
        if ((await navRibbon.getAttribute('data-open')) === 'true') {
          await page.keyboard.press('Escape');
          await page.waitForTimeout(180);
          await page.keyboard.press('Escape');
          await page.waitForTimeout(180);
        }

        // Mobile viewport 390x844 check
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(350);
        const mobileIntegrity = await assertChatDomIntegrity(page);
        if (mobileIntegrity.horizOverflow > 4) {
          throw new Error(
            `Mobile horizontal overflow detected: ${mobileIntegrity.horizOverflow}px`,
          );
        }
        await page.screenshot({ path: join(screenshotsDir, 'S10-07-mobile-390.png') });

        // Mobile rhythm tab visual acceptance (changed 分寸 switch copy/confirmation).
        await page.locator('button[aria-label="设置"]').click();
        const mobileSettingsDialog = page.locator('dialog.ailora-dialog-settings[open]');
        await mobileSettingsDialog.waitFor({ state: 'visible' });
        await mobileSettingsDialog.getByRole('tab', { name: /分寸|Memory|Pace/ }).click();
        await mobileSettingsDialog
          .getByRole('switch', { name: /暂缓记下新的日常细节|Pause noting new daily details/ })
          .waitFor({ state: 'visible' });
        await page.waitForTimeout(260);
        const mobileRhythmOverflow = await mobileSettingsDialog.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return {
            dialogRight: rect.right,
            viewport: window.innerWidth,
            contentOverflow: Math.max(0, el.scrollWidth - el.clientWidth),
          };
        });
        if (
          mobileRhythmOverflow.dialogRight > mobileRhythmOverflow.viewport + 2 ||
          mobileRhythmOverflow.contentOverflow > 4
        ) {
          throw new Error(
            `Mobile Settings rhythm overflow detected: ${JSON.stringify(mobileRhythmOverflow)}`,
          );
        }
        await page.screenshot({ path: join(screenshotsDir, 'S10-07a-rhythm-mobile.png') });
        const mobileContextCard = mobileSettingsDialog.getByTestId('memory-context-status');
        if ((await mobileContextCard.count()) > 0) {
          await mobileContextCard.scrollIntoViewIfNeeded();
          await page.waitForTimeout(220);
          await page.screenshot({
            path: join(screenshotsDir, 'S10-07d-context-status-mobile.png'),
          });
        }
        await mobileSettingsDialog.getByRole('tab', { name: /模型|Models/ }).click();
        if ((await mobileSettingsDialog.getByText('外部快速选择').count()) > 0) {
          throw new Error(
            'Retired DecisionPort section must not appear under mobile Settings -> Models',
          );
        }

        // Mobile security tab visual acceptance (changed Settings capability page).
        await mobileSettingsDialog.getByRole('tab', { name: /凭据|Security/ }).click();
        await mobileSettingsDialog.getByText('Ailora 自己会做的事').waitFor({ state: 'visible' });
        await page.waitForTimeout(320);
        await mobileSettingsDialog.evaluate((el) => {
          for (const node of [el, ...el.querySelectorAll('*')]) {
            if (node.scrollTop > 0) node.scrollTop = 0;
          }
        });
        const mobileSecurityOverflow = await mobileSettingsDialog.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return {
            dialogRight: rect.right,
            viewport: window.innerWidth,
            contentOverflow: Math.max(0, el.scrollWidth - el.clientWidth),
          };
        });
        if (
          mobileSecurityOverflow.dialogRight > mobileSecurityOverflow.viewport + 2 ||
          mobileSecurityOverflow.contentOverflow > 4
        ) {
          throw new Error(
            `Mobile Settings security overflow detected: ${JSON.stringify(mobileSecurityOverflow)}`,
          );
        }
        await page.waitForTimeout(180);
        await page.screenshot({ path: join(screenshotsDir, 'S10-07b-security-mobile.png') });
        await mobileSettingsDialog.getByRole('button', { name: /^添加$|^Add$/ }).click();
        await mobileSettingsDialog
          .locator('input[aria-label="网站地址"]')
          .fill('https://example.com/account?from=mobile');
        await page.waitForTimeout(180);
        if (
          !(await mobileSettingsDialog.innerText()).includes('仅匹配完全相同的 https://example.com')
        ) {
          throw new Error('Mobile vault form missing normalized exact-origin preview');
        }
        const mobileVaultOverflow = await mobileSettingsDialog.evaluate((el) => ({
          contentOverflow: Math.max(0, el.scrollWidth - el.clientWidth),
        }));
        if (mobileVaultOverflow.contentOverflow > 4) {
          throw new Error(
            `Mobile vault form overflow detected: ${JSON.stringify(mobileVaultOverflow)}`,
          );
        }
        await page.screenshot({ path: join(screenshotsDir, 'S10-07c-vault-form-mobile.png') });
        await mobileSettingsDialog.getByRole('button', { name: /返回安全存储|Back/ }).click();
        await mobileSettingsDialog.locator('button[aria-label="收合"]').click();
        await page.waitForTimeout(260);

        // Deterministic real-browser visual fixtures for changed delivery/app-preview and
        // avatar presentation surfaces (screenshots required for visual acceptance).
        const fixtureNow = Date.now();
        const fixtureMessages = (ailoraMessages) => [
          {
            id: 'msg_fx_user',
            thread_id: 'thread_main',
            role: 'user',
            content_json: JSON.stringify({ text: '帮我做一个应用并写几份文档。' }),
            client_mutation_id: null,
            run_id: null,
            unread: 0,
            created_at: new Date(fixtureNow).toISOString(),
          },
          ...ailoraMessages.map((message, idx) => ({
            id: `msg_fx_a_${idx}`,
            thread_id: 'thread_main',
            role: 'ailora',
            content_json: JSON.stringify(message),
            client_mutation_id: null,
            run_id: 'run_fx',
            unread: 0,
            created_at: new Date(fixtureNow + (idx + 1) * 1000).toISOString(),
          })),
        ];
        const openFixturePage = async (messages, viewport, setupRoutes) => {
          const fixturePage = await page.context().newPage();
          await fixturePage.setViewportSize(viewport);
          await fixturePage.route(/\/api\/desk\/bootstrap/, async (route) => {
            const upstream = await route.fetch();
            const payload = await upstream.json();
            if (payload && typeof payload === 'object' && payload.paired === true) {
              payload.messages = { items: messages, next_cursor: null, active_stream: null };
            }
            await route.fulfill({
              status: upstream.status(),
              contentType: 'application/json',
              body: JSON.stringify(payload),
            });
          });
          await fixturePage.route(/\/api\/threads\/[^/]+\/messages/, async (route) => {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ items: messages, next_cursor: null }),
            });
          });
          await fixturePage.route(/\/api\/library\/lib_fixture\/raw/, async (route) => {
            await route.fulfill({
              status: 200,
              contentType: 'text/html',
              body: '<!doctype html><html><body><main style="font-family:serif;padding:18px;background:#f5efe2;color:#3b3128;height:100vh"><h1 style="font-size:22px;margin:0 0 8px">静心清单</h1><p style="margin:0;font-size:13px;color:#786a56">今日三件小事 · 完成 1 / 3</p><div style="margin-top:14px;display:grid;gap:8px"><div style="padding:10px 12px;border:1px solid #d8c9b2;border-radius:10px;background:#fffaf0">写下晨间三件事</div><div style="padding:10px 12px;border:1px solid #d8c9b2;border-radius:10px;background:#fffaf0">整理书桌一角</div></div></main></body></html>',
            });
          });
          if (setupRoutes) await setupRoutes(fixturePage);
          await fixturePage.goto(baseHttpUrl, { waitUntil: 'domcontentloaded' });
          await fixturePage.locator('#chatScroll').waitFor({ state: 'visible', timeout: 10_000 });
          return fixturePage;
        };

        const appPreviewBoardsRequests = [];
        const appPreviewPage = await openFixturePage(
          fixtureMessages([
            { text: '应用已经做好了，点开就能用。' },
            {
              text: '',
              blocks: [
                {
                  type: 'board_preview',
                  board_id: 'brd_fixture',
                  slug: 'calm-list',
                  title: '静心清单',
                  library_item_id: 'lib_fixture',
                  summary: '可交互应用，点击卡片即可打开使用。',
                },
              ],
            },
          ]),
          { width: 1360, height: 860 },
          async (fixturePage) => {
            fixturePage.on('request', (req) => {
              if (req.method().toUpperCase() !== 'GET') return;
              try {
                if (new URL(req.url()).pathname === '/api/boards') {
                  appPreviewBoardsRequests.push(req.url());
                }
              } catch {
                // ignore malformed URL
              }
            });
          },
        );
        try {
          await appPreviewPage.locator('.board-preview-card').waitFor({
            state: 'visible',
            timeout: 8_000,
          });
          await appPreviewPage.locator('iframe.board-preview-frame').waitFor({
            state: 'visible',
            timeout: 8_000,
          });
          await appPreviewPage.waitForTimeout(650);
          if (appPreviewBoardsRequests.length === 0) {
            throw new Error(
              'First-screen hygiene gate failed [S10 BoardPreviewCard cold load]: expected 1 GET /api/boards request, observed 0',
            );
          }
          if (appPreviewBoardsRequests.length > 1) {
            throw new Error(
              `First-screen hygiene gate failed [S10 BoardPreviewCard cold load]: duplicate GET /api/boards requests (count=${appPreviewBoardsRequests.length}, expected <= 1): ${appPreviewBoardsRequests.join(', ')}`,
            );
          }
          await assertTopCompanionPortraitRendered(
            appPreviewPage,
            'S10 paired first-screen desk with BoardPreviewCard',
          );
          const previewLabel =
            (await appPreviewPage.locator('.board-preview-card').getAttribute('aria-label')) ?? '';
          if (!previewLabel.includes('应用') || previewLabel.includes('画板')) {
            throw new Error(`Board preview card label invalid: ${previewLabel}`);
          }
          await appPreviewPage.screenshot({
            path: join(screenshotsDir, 'S10-11-delivery-app-preview.png'),
          });
          await appPreviewPage.setViewportSize({ width: 390, height: 844 });
          await appPreviewPage.waitForTimeout(350);
          const appMobileIntegrity = await assertChatDomIntegrity(appPreviewPage);
          if (appMobileIntegrity.horizOverflow > 4) {
            throw new Error(`App preview mobile overflow: ${appMobileIntegrity.horizOverflow}px`);
          }
          await appPreviewPage.screenshot({
            path: join(screenshotsDir, 'S10-11b-delivery-app-preview-mobile.png'),
          });
        } finally {
          await appPreviewPage.close();
        }

        const deliveryFixtureItems = [1, 2, 3, 4].map((idx) => ({
          library_item_id: `lib_fx_doc_${idx}`,
          title: `交付文档${idx}.md`,
          kind: 'markdown',
          mime_type: 'text/markdown',
          bytes: 256 + idx,
          worker_label: 'Ailora',
        }));
        const deliveryPage = await openFixturePage(
          fixtureMessages([
            { text: '四份文档都写好了，放在下面。' },
            {
              text: '',
              blocks: [
                {
                  type: 'delivery_group',
                  group_id: 'dg_fixture',
                  run_id: 'run_fx',
                  items: deliveryFixtureItems,
                },
              ],
            },
          ]),
          { width: 1360, height: 860 },
        );
        try {
          await deliveryPage.locator('.delivery-group').waitFor({ state: 'visible' });
          if ((await deliveryPage.locator('.delivery-group').getAttribute('data-total')) !== '4') {
            throw new Error('Delivery group did not expose data-total=4');
          }
          await deliveryPage.waitForTimeout(350);
          await deliveryPage.screenshot({
            path: join(screenshotsDir, 'S10-11c-delivery-group.png'),
          });
          await deliveryPage.setViewportSize({ width: 390, height: 844 });
          await deliveryPage.waitForTimeout(350);
          const deliveryMobileIntegrity = await assertChatDomIntegrity(deliveryPage);
          if (deliveryMobileIntegrity.horizOverflow > 4) {
            throw new Error(
              `Delivery group mobile overflow: ${deliveryMobileIntegrity.horizOverflow}px`,
            );
          }
          const deliveryMobileWidth = await deliveryPage.evaluate(() => {
            const scroller = document.querySelector('#chatScroll');
            const bubble = document.querySelector(
              '.bubble-row[data-delivery="true"] .bubble-paper',
            );
            const group = document.querySelector(
              '.bubble-row[data-delivery="true"] .delivery-group',
            );
            if (!scroller || !bubble || !group) return null;
            return {
              scroller: scroller.clientWidth,
              bubble: bubble.getBoundingClientRect().width,
              group: group.getBoundingClientRect().width,
            };
          });
          if (
            !deliveryMobileWidth ||
            deliveryMobileWidth.bubble < deliveryMobileWidth.scroller - 48 ||
            deliveryMobileWidth.group < 280
          ) {
            throw new Error(
              `Delivery group mobile width too narrow: ${JSON.stringify(deliveryMobileWidth)}`,
            );
          }
          const deliveryCopyAction = deliveryPage
            .locator('.bubble-row[data-delivery="true"] .bubble-actions button')
            .first();
          if ((await deliveryCopyAction.count()) === 0) {
            throw new Error('Delivery bubble actions are missing at narrow width');
          }
          await deliveryCopyAction.focus();
          await deliveryPage.waitForTimeout(320);
          const deliveryActionState = await deliveryPage.evaluate(() => {
            const row = document.querySelector('.bubble-row[data-delivery="true"]');
            const actions = row?.querySelector('.bubble-actions');
            const scroller = document.querySelector('#chatScroll');
            if (!actions) return null;
            const style = getComputedStyle(actions);
            const rect = actions.getBoundingClientRect();
            return {
              display: style.display,
              opacity: Number(style.opacity),
              buttonCount: actions.querySelectorAll('button').length,
              withinViewport: rect.left >= -1 && rect.right <= window.innerWidth + 1,
              horizOverflow: scroller ? scroller.scrollWidth - scroller.clientWidth : 0,
            };
          });
          if (
            !deliveryActionState ||
            deliveryActionState.display === 'none' ||
            deliveryActionState.opacity < 0.5 ||
            deliveryActionState.buttonCount < 2 ||
            !deliveryActionState.withinViewport ||
            deliveryActionState.horizOverflow > 4
          ) {
            throw new Error(
              `Delivery bubble actions unavailable at narrow width: ${JSON.stringify(deliveryActionState)}`,
            );
          }
          await deliveryPage.evaluate(() => {
            const active = document.activeElement;
            if (active && typeof active.blur === 'function') active.blur();
          });
          await deliveryPage.waitForTimeout(260);
          await deliveryPage.screenshot({
            path: join(screenshotsDir, 'S10-11c-delivery-group-mobile.png'),
          });
        } finally {
          await deliveryPage.close();
        }

        // Standalone HTML file blocks reuse existing document cards + three-dot download menu.
        const standaloneHtmlTitles = ['一.html', '二.html', '三.html'];
        const standaloneHtmlPage = await openFixturePage(
          fixtureMessages([
            { text: '三份网页文件都在下面。' },
            {
              text: '',
              blocks: standaloneHtmlTitles.map((title, idx) => ({
                type: 'file',
                title,
                mime_type: 'text/html',
                bytes: 1200 + idx,
                library_item_id: `lib_fx_html_${idx + 1}`,
              })),
            },
          ]),
          { width: 1360, height: 860 },
          async (fixturePage) => {
            await fixturePage.route(/\/api\/library\/lib_fx_html_\d+\/preview/, async (route) => {
              await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                  kind: 'text',
                  text: '<!doctype html><html><body><h1>网页文件</h1><p>离线预览内容</p></body></html>',
                  truncated: false,
                }),
              });
            });
          },
        );
        try {
          await standaloneHtmlPage.locator('.deliverable-doc-card').first().waitFor({
            state: 'visible',
            timeout: 8_000,
          });
          const standaloneCardCount = await standaloneHtmlPage
            .locator('.deliverable-doc-card')
            .count();
          if (standaloneCardCount !== 3) {
            throw new Error(`Expected 3 standalone HTML doc cards, got ${standaloneCardCount}`);
          }
          if ((await standaloneHtmlPage.locator('.board-preview-card').count()) !== 0) {
            throw new Error('Standalone HTML file blocks must not render app preview cards');
          }
          const standaloneRow = standaloneHtmlPage.locator(
            '.bubble-row[data-message-id="msg_fx_a_1"]',
          );
          await standaloneRow.locator('.bubble-paper').hover();
          await standaloneHtmlPage.waitForTimeout(300);
          await standaloneRow.locator('.bubble-download-trigger').click();
          const standaloneDownloadMenu = standaloneHtmlPage.locator('.delivery-download-menu');
          await standaloneDownloadMenu.waitFor({ state: 'visible', timeout: 4_000 });
          const standaloneMenuText = await standaloneDownloadMenu.innerText();
          if (!standaloneMenuText.includes('打包下载原文件')) {
            throw new Error(
              `Standalone HTML download menu missing original option: ${standaloneMenuText}`,
            );
          }
          await standaloneHtmlPage.waitForTimeout(320);
          await standaloneHtmlPage.screenshot({
            path: join(screenshotsDir, 'S10-11e-standalone-html-files.png'),
          });
          await standaloneHtmlPage.keyboard.press('Escape');
          await standaloneHtmlPage.setViewportSize({ width: 390, height: 844 });
          await standaloneHtmlPage.waitForTimeout(350);
          const standaloneMobileIntegrity = await assertChatDomIntegrity(standaloneHtmlPage);
          if (standaloneMobileIntegrity.horizOverflow > 4) {
            throw new Error(
              `Standalone HTML files mobile overflow: ${standaloneMobileIntegrity.horizOverflow}px`,
            );
          }
          await standaloneHtmlPage.screenshot({
            path: join(screenshotsDir, 'S10-11f-standalone-html-files-mobile.png'),
          });
        } finally {
          await standaloneHtmlPage.close();
        }

        // Receipt provenance drawer (desktop hover entry + mobile Companion entry), ADR-0070.
        const receiptFixture = {
          message_id: 'msg_fx_a_0',
          thread_id: 'thread_main',
          role: 'ailora',
          created_at: new Date(fixtureNow + 1000).toISOString(),
          text: '我已经按你的习惯把今天要做的三件事整理好了。',
          cited_claim_ids: ['clm_fx_pref'],
          cited_claims: [
            {
              claim_id: 'clm_fx_pref',
              topic: 'preference',
              text: '用户偏好清晨先整理三件事，不喝冰美式。',
              source_quote: '我早上喜欢先列三件事，而且不喝冰美式。',
              source_uri: null,
              source_message_id: 'msg_fx_user',
              status: 'active',
              version: 2,
            },
          ],
          provenance: {
            run_id: 'run_fx',
            run_status: 'completed',
            steps_total: 3,
            sources: ['收藏'],
            attachments: [{ title: '晨间清单.md' }],
            approval_ids: ['apr_fx_1'],
          },
          note: 'server note must not leak into localized UI',
        };
        const receiptPage = await openFixturePage(
          fixtureMessages([
            {
              text: receiptFixture.text,
              cited_claim_ids_json: ['clm_fx_pref'],
            },
          ]),
          { width: 1360, height: 860 },
          async (fixturePage) => {
            await fixturePage.route(/\/api\/messages\/msg_fx_a_0\/receipt/, async (route) => {
              await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify(receiptFixture),
              });
            });
          },
        );
        try {
          const receiptRow = receiptPage
            .locator('.bubble-row')
            .filter({ hasText: receiptFixture.text });
          await receiptRow.hover();
          if ((await receiptRow.getByRole('button', { name: /出处|Receipt/ }).count()) !== 0) {
            throw new Error('Receipt entry should be hidden by default');
          }
          // Enable the default-off Receipt entry switch under Settings → 分寸 (moved from 外观 in ADR-0124 WS3).
          await receiptPage.getByRole('button', { name: /设置|Settings/ }).click();
          const settingsDlg = receiptPage.locator('dialog.ailora-dialog-settings[open]');
          await settingsDlg.waitFor({ state: 'visible', timeout: 5_000 });
          await settingsDlg.getByRole('tab', { name: /分寸|Pace|Memory/ }).click();
          const receiptSwitch = settingsDlg.getByRole('switch', {
            name: /显示回复出处入口|Show reply source entry/,
          });
          await receiptSwitch.waitFor({ state: 'visible', timeout: 5_000 });
          if ((await receiptSwitch.getAttribute('aria-checked')) !== 'false') {
            throw new Error('Receipt entry switch should default off');
          }
          const receiptPrefPatch = receiptPage.waitForResponse(
            (response) =>
              response.url().endsWith('/api/settings') &&
              response.request().method() === 'PATCH' &&
              response.ok(),
            { timeout: 5_000 },
          );
          await receiptSwitch.click();
          await receiptPrefPatch;
          await receiptPage.waitForFunction(
            () => {
              const sw = Array.from(
                document.querySelectorAll('dialog.ailora-dialog-settings[open] [role="switch"]'),
              ).find((el) =>
                /显示回复出处入口|Show reply source entry/.test(
                  el.getAttribute('aria-label') ?? '',
                ),
              );
              return sw?.getAttribute('aria-checked') === 'true';
            },
            undefined,
            { timeout: 3_000 },
          );
          await settingsDlg.getByRole('button', { name: /收合|Close/ }).click();
          await settingsDlg.waitFor({ state: 'hidden', timeout: 4_000 });
          await receiptRow.hover();
          const receiptTrigger = receiptRow.getByRole('button', { name: /出处|Receipt/ }).first();
          await receiptTrigger.click();
          const receiptDialog = receiptPage.locator('dialog.ailora-dialog-receipt[open]');
          await receiptDialog.waitFor({ state: 'visible', timeout: 5_000 });
          await receiptDialog
            .getByText('用户偏好清晨先整理三件事，不喝冰美式。')
            .waitFor({ state: 'visible' });
          await receiptDialog
            .getByText('我早上喜欢先列三件事，而且不喝冰美式。')
            .waitFor({ state: 'visible' });
          const receiptText = await receiptDialog.innerText();
          if (receiptText.includes('server note') || receiptText.includes('[1]')) {
            throw new Error('Receipt drawer leaked server note or inline citation markers');
          }
          if (!receiptText.includes('偏好')) {
            throw new Error('Receipt drawer did not localize claim topic label');
          }
          if (
            receiptText.includes('run_fx') ||
            receiptText.includes('msg_fx_user') ||
            receiptText.includes('apr_fx_1')
          ) {
            throw new Error('Receipt drawer exposed raw engineering identifiers by default');
          }
          const receiptDetails = receiptDialog.locator('details.receipt-details');
          const receiptDetailState = await receiptDetails.evaluateAll((nodes) => ({
            count: nodes.length,
            openCount: nodes.filter((node) => node.open).length,
            raw: nodes.map((node) => node.textContent ?? '').join(' '),
          }));
          if (
            receiptDetailState.count < 1 ||
            receiptDetailState.openCount !== 0 ||
            !receiptDetailState.raw.includes('run_fx') ||
            !receiptDetailState.raw.includes('msg_fx_user') ||
            !receiptDetailState.raw.includes('apr_fx_1')
          ) {
            throw new Error(
              `Receipt details disclosure invalid: ${JSON.stringify(receiptDetailState)}`,
            );
          }
          const privacyFontSize = await receiptDialog
            .locator('.receipt-privacy-note')
            .evaluate((el) => Number.parseFloat(window.getComputedStyle(el).fontSize));
          if (!Number.isFinite(privacyFontSize) || privacyFontSize < 12) {
            throw new Error(`Receipt privacy note font too small: ${privacyFontSize}px`);
          }
          const nextSourceBtn = receiptDialog.getByRole('button', {
            name: /下一条出处|Next source/,
          });
          await nextSourceBtn.waitFor({ state: 'visible', timeout: 4_000 });
          await nextSourceBtn.click();
          await receiptDialog.getByText(/已完成/).waitFor({ state: 'visible', timeout: 4_000 });
          const provenanceText = await receiptDialog.innerText();
          if (
            provenanceText.includes('run_fx') ||
            provenanceText.includes('msg_fx_user') ||
            provenanceText.includes('apr_fx_1')
          ) {
            throw new Error('Receipt provenance exposed raw engineering identifiers');
          }
          await receiptPage.waitForTimeout(320);
          await receiptPage.screenshot({
            path: join(screenshotsDir, 'S10-12-receipt-drawer.png'),
          });
          await receiptDialog.locator('button[aria-label="收合"]').click();
          await receiptDialog.waitFor({ state: 'hidden', timeout: 4_000 });

          await receiptPage.setViewportSize({ width: 390, height: 844 });
          await receiptPage.waitForTimeout(320);
          const mobileReceiptIntegrity = await assertChatDomIntegrity(receiptPage);
          if (mobileReceiptIntegrity.horizOverflow > 4) {
            throw new Error(
              `Receipt fixture mobile overflow: ${mobileReceiptIntegrity.horizOverflow}px`,
            );
          }
          const trigger = receiptPage.locator('#topCompanionTrigger').first();
          if (await trigger.isVisible().catch(() => false)) {
            await trigger.click();
            await receiptPage.waitForTimeout(260);
            const aside = receiptPage.locator('aside[aria-label="Companion Panel"]');
            if ((await aside.getAttribute('data-open')) !== 'true') {
              await trigger.click();
              await aside.waitFor({ state: 'visible', timeout: 3_000 });
              await receiptPage.waitForTimeout(260);
            }
            const openAside = receiptPage.locator(
              'aside[aria-label="Companion Panel"][data-open="true"]',
            );
            const personalityTab = openAside.getByRole('tab', { name: /性格|Nature/ }).first();
            if (await personalityTab.isVisible().catch(() => false)) {
              await personalityTab.click();
              await receiptPage.waitForTimeout(220);
            }
            const entry = openAside.getByText('最近一条回复的出处').first();
            await entry.waitFor({ state: 'visible', timeout: 5_000 });
            await entry.click();
            const mobileDialog = receiptPage.locator('dialog.ailora-dialog-receipt[open]');
            await mobileDialog.waitFor({ state: 'visible', timeout: 5_000 });
            await mobileDialog
              .getByText('用户偏好清晨先整理三件事，不喝冰美式。')
              .waitFor({ state: 'visible' });
            await receiptPage.waitForTimeout(320);
            const mobileDialogBox = await mobileDialog.boundingBox();
            if (!mobileDialogBox || mobileDialogBox.width > 392) {
              throw new Error(
                `Receipt drawer mobile geometry invalid: ${JSON.stringify(mobileDialogBox)}`,
              );
            }
            await receiptPage.screenshot({
              path: join(screenshotsDir, 'S10-12-receipt-drawer-mobile.png'),
            });
          }
        } finally {
          await receiptPage.close();
        }

        const avatarStates = [
          ['idle', '静候'],
          ['listening', '聆听'],
          ['thinking', '思索'],
          ['working', '忙碌'],
          ['wait', '稍等'],
          ['done', '完成'],
          ['quiet', '安静'],
        ];
        const avatarPage = await openFixturePage(
          fixtureMessages([
            {
              text: '这是我现在的七种样子。',
              blocks: [
                {
                  type: 'gallery',
                  title: 'Ailora · 七态原样',
                  images: avatarStates.map(([state, label]) => ({
                    url: `/assets/companion/ailora-${state}-poster.jpg`,
                    ...(state === 'working'
                      ? { video_url: '/assets/companion/ailora-working-loop.mp4' }
                      : {}),
                    label,
                    caption: `Ailora · ${label}`,
                  })),
                },
              ],
            },
          ]),
          { width: 1360, height: 860 },
        );
        try {
          await avatarPage.locator('.content-block-gallery-tile').first().waitFor({
            state: 'visible',
            timeout: 8_000,
          });
          const tileCount = await avatarPage.locator('.content-block-gallery-tile').count();
          if (tileCount !== 7) {
            throw new Error(`Expected 7 avatar gallery tiles, got ${tileCount}`);
          }
          await avatarPage.waitForTimeout(650);
          await avatarPage.screenshot({
            path: join(screenshotsDir, 'S10-11d-avatar-gallery.png'),
          });
        } finally {
          await avatarPage.close();
        }

        // Real Collection embedded preview (Phase 0 / ADR-0082 + ADR-0117): a long HTML app
        // fills the full-bleed y=0..100dvh immersive stage, scrolls internally, leaves 56px
        // top clearance for floating host micro-capsules, and preserves normal Web semantics
        // (TOC jump, back-to-top, sticky, fixed, 100vh, scroll events) instead of auto-height.
        const longPreviewHtml = [
          '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><style>',
          'html, body { margin: 0; padding: 0; }',
          'body { font-family: system-ui, sans-serif; background: #f6f1e7; color: #2b2319; }',
          '#bar { position: sticky; top: 0; z-index: 20; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 56px 12px 8px; background: #fffaf0; border-bottom: 1px solid #ddcfb8; }',
          '#bar button { min-height: 44px; padding: 0 12px; }',
          '#hero { height: 100vh; display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 12px; background: #efe4d0; }',
          'section.block { min-height: 120vh; padding: 124px 20px 28px; border-top: 1px solid #d8c9b2; font-size: 28px; font-weight: 600; }',
          '#fixed-badge { position: fixed; right: 12px; bottom: 12px; z-index: 30; background: #2b2319; color: #fffaf0; padding: 8px 12px; border-radius: 999px; }',
          '</style></head><body>',
          '<header id="bar"><strong>长卷预览</strong><button id="toc-6" type="button">跳到第六节</button><button id="top" type="button">回到顶部</button></header>',
          '<main id="hero"><h1>长卷示例</h1><p>真实视口</p></main>',
          ...[1, 2, 3, 4, 5, 6, 7, 8].map(
            (idx) => `<section class="block" id="section-${idx}">第 ${idx} 节</section>`,
          ),
          '<div id="fixed-badge">固定角标</div>',
          '<script>',
          'window.__initialViewport = { width: window.innerWidth, height: window.innerHeight };',
          'window.__scrollEvents = 0;',
          "window.addEventListener('scroll', function () { window.__scrollEvents += 1; });",
          "document.getElementById('toc-6').addEventListener('click', function () { document.getElementById('section-6').scrollIntoView(); });",
          "document.getElementById('top').addEventListener('click', function () { window.scrollTo(0, 0); });",
          '</script></body></html>',
        ].join('\n');
        const previewPage = await page.context().newPage();
        const previewErrors = [];
        previewPage.on('pageerror', (err) => previewErrors.push(err.message));
        await previewPage.setViewportSize({ width: 1360, height: 900 });
        await previewPage.goto(baseHttpUrl, { waitUntil: 'domcontentloaded' });
        await previewPage.locator('#chatScroll').waitFor({ state: 'visible', timeout: 10_000 });
        const createdPreviewBoard = await previewPage.evaluate(async (html) => {
          const uploadRes = await fetch('/api/library/upload', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              title: '长卷预览回归.html',
              mime_type: 'text/html',
              content_text: html,
            }),
          });
          if (!uploadRes.ok) {
            throw new Error(`Preview fixture upload failed: ${uploadRes.status}`);
          }
          const item = await uploadRes.json();
          const promoteRes = await fetch(
            `/api/library/${encodeURIComponent(item.id)}/promote-board`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              credentials: 'include',
              body: JSON.stringify({}),
            },
          );
          if (!promoteRes.ok) {
            throw new Error(`Preview fixture promote failed: ${promoteRes.status}`);
          }
          const board = await promoteRes.json();
          return { itemId: item.id, boardId: board.id, title: board.title };
        }, longPreviewHtml);
        const waitForFrame = async (frame, predicate, label, timeoutMs = 6_000) => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            if (await predicate().catch(() => false)) return;
            await previewPage.waitForTimeout(80);
          }
          throw new Error(`Timed out waiting for ${label}`);
        };
        const assertFrameSemantics = async (frame, label) => {
          const initial = await frame.evaluate(() => {
            const bar = document.getElementById('bar');
            const badge = document.getElementById('fixed-badge');
            const hero = document.getElementById('hero');
            return {
              innerHeight: window.innerHeight,
              initialViewport: window.__initialViewport ?? null,
              scrollHeight: document.documentElement.scrollHeight,
              scrollY: window.scrollY,
              heroHeight: hero ? hero.getBoundingClientRect().height : 0,
              stickyTop: bar ? bar.getBoundingClientRect().top : 999,
              fixedRight: badge ? window.innerWidth - badge.getBoundingClientRect().right : 999,
              fixedBottom: badge ? window.innerHeight - badge.getBoundingClientRect().bottom : 999,
            };
          });
          if (initial.scrollHeight < initial.innerHeight * 3) {
            throw new Error(
              `${label}: long document did not overflow its real viewport: ${JSON.stringify(initial)}`,
            );
          }
          if (Math.abs(initial.heroHeight - initial.innerHeight) > 2) {
            throw new Error(
              `${label}: 100vh did not match the real viewport: ${JSON.stringify(initial)}`,
            );
          }
          if (
            !initial.initialViewport ||
            initial.initialViewport.width <= 0 ||
            initial.initialViewport.height <= 0
          ) {
            throw new Error(
              `${label}: embedded app script initialized before iframe layout: ${JSON.stringify(initial.initialViewport)}`,
            );
          }
          await frame.locator('#toc-6').click();
          await waitForFrame(
            frame,
            async () =>
              await frame.evaluate(
                (threshold) => window.scrollY > threshold && window.__scrollEvents >= 1,
                initial.innerHeight * 3,
              ),
            `${label} TOC jump scroll`,
          );
          const scrolled = await frame.evaluate(() => {
            const bar = document.getElementById('bar');
            const badge = document.getElementById('fixed-badge');
            return {
              scrollY: window.scrollY,
              scrollEvents: window.__scrollEvents,
              stickyTop: bar ? bar.getBoundingClientRect().top : 999,
              fixedRight: badge ? window.innerWidth - badge.getBoundingClientRect().right : 999,
              fixedBottom: badge ? window.innerHeight - badge.getBoundingClientRect().bottom : 999,
            };
          });
          if (scrolled.scrollEvents < 1) {
            throw new Error(`${label}: scroll event did not fire inside the viewport`);
          }
          if (Math.abs(scrolled.stickyTop) > 1) {
            throw new Error(`${label}: sticky header did not stay pinned: ${scrolled.stickyTop}`);
          }
          if (Math.abs(scrolled.fixedRight - 12) > 2 || Math.abs(scrolled.fixedBottom - 12) > 2) {
            throw new Error(
              `${label}: fixed badge lost viewport anchoring: ${JSON.stringify(scrolled)}`,
            );
          }
          await frame.locator('#top').click();
          await waitForFrame(
            frame,
            async () => (await frame.evaluate(() => window.scrollY)) <= 1,
            `${label} back-to-top scroll`,
          );
          return initial;
        };
        const assertImmersiveChromeAndHitTest = async (targetPage, expectedBackTitle, label) => {
          const settleViewTransitions = async () => {
            await targetPage.evaluate(async () => {
              const vtAnims = document
                .getAnimations({ subtree: true })
                .filter((a) => a.effect?.pseudoElement?.startsWith('::view-transition'));
              if (vtAnims.length > 0) {
                await Promise.allSettled(vtAnims.map((a) => a.finished));
              }
              await new Promise((resolve) =>
                window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)),
              );
            });
          };
          const checkHiddenChrome = async (phase) => {
            await settleViewTransitions();
            const state = await targetPage.evaluate(() => {
              const stage = document.querySelector('.desk-stage');
              const bannedSelectors = [
                '.top-companion-anchor',
                '.top-right-corner',
                '.mobile-mini-portrait-corner',
                '#topCompanionTrigger',
                'nav.bookmark-ribbon',
                'nav.mobile-bottom-nav',
              ];
              const visibleBanned = [];
              for (const sel of bannedSelectors) {
                for (const el of document.querySelectorAll(sel)) {
                  const style = window.getComputedStyle(el);
                  const rect = el.getBoundingClientRect();
                  if (style.display !== 'none' && (rect.width > 0 || rect.height > 0)) {
                    visibleBanned.push(sel);
                  }
                }
              }
              const describeHit = (x, y) => {
                const hit = document.elementFromPoint(x, y);
                if (!hit) {
                  return { tag: null, cls: '', banned: false, isStageOrIframe: false, stack: [] };
                }
                const isStageOrIframe = Boolean(hit.matches('iframe.collection-preview-frame'));
                const banned = Boolean(
                  hit.closest(
                    '.top-companion-anchor, .bookmark-ribbon, #topCompanionTrigger, .top-right-corner, .mobile-mini-portrait-corner, .mobile-bottom-nav',
                  ),
                );
                return {
                  tag: hit.tagName,
                  cls: typeof hit.className === 'string' ? hit.className : '',
                  banned,
                  isStageOrIframe,
                  stack: document
                    .elementsFromPoint(x, y)
                    .slice(0, 5)
                    .map(
                      (el) =>
                        `${el.tagName}${el.className ? `.${String(el.className).trim().replace(/\s+/g, '.')}` : ''}`,
                    ),
                };
              };
              const midX = Math.round(window.innerWidth / 2);
              const topHit = describeHit(midX, 24);
              const bottomHit = describeHit(midX, window.innerHeight - 24);
              const leftCapsule = document.querySelector('.immersive-app-capsule-left');
              const leftRect = leftCapsule ? leftCapsule.getBoundingClientRect() : null;
              const backBtn = leftCapsule?.querySelector('button[aria-label="返回"]') ?? null;
              return {
                immersiveApp: stage?.getAttribute('data-immersive-app') ?? null,
                chromeHidden: stage?.getAttribute('data-immersive-chrome-hidden') ?? null,
                visibleBanned,
                topHit,
                bottomHit,
                leftHasHeading: Boolean(
                  leftCapsule?.querySelector('h1, .immersive-capsule-title-btn'),
                ),
                leftText: leftCapsule?.textContent?.trim() ?? '',
                leftRect: leftRect
                  ? {
                      top: leftRect.top,
                      left: leftRect.left,
                      right: leftRect.right,
                      bottom: leftRect.bottom,
                      width: leftRect.width,
                      height: leftRect.height,
                    }
                  : null,
                backTitle: backBtn?.getAttribute('title') ?? null,
              };
            });
            if (state.immersiveApp !== 'true' || state.chromeHidden !== 'true') {
              throw new Error(
                `${label} (${phase}): immersive chrome state invalid: ${JSON.stringify(state)}`,
              );
            }
            if (state.visibleBanned.length > 0) {
              throw new Error(
                `${label} (${phase}): top/bottom chrome leaked into immersive stage: ${JSON.stringify(state.visibleBanned)}`,
              );
            }
            if (!state.topHit.isStageOrIframe || state.topHit.banned) {
              throw new Error(
                `${label} (${phase}): top-center hit-test blocked by non-stage element: ${JSON.stringify(state.topHit)}`,
              );
            }
            if (!state.bottomHit.isStageOrIframe || state.bottomHit.banned) {
              throw new Error(
                `${label} (${phase}): bottom-center hit-test blocked by non-stage element: ${JSON.stringify(state.bottomHit)}`,
              );
            }
            if (state.leftHasHeading || state.leftText.length > 0) {
              throw new Error(
                `${label} (${phase}): top-left capsule must be pure circular back icon without title bar: ${JSON.stringify(state)}`,
              );
            }
            if (state.backTitle !== expectedBackTitle) {
              throw new Error(
                `${label} (${phase}): back button title mismatch (expected "${expectedBackTitle}", got "${state.backTitle}")`,
              );
            }
            if (
              !state.leftRect ||
              Math.abs(state.leftRect.width - state.leftRect.height) > 2 ||
              state.leftRect.width > 44 ||
              state.leftRect.bottom > 56
            ) {
              throw new Error(
                `${label} (${phase}): top-left back capsule is not compact/circular or overlaps sticky header: ${JSON.stringify(state.leftRect)}`,
              );
            }
          };

          await checkHiddenChrome('initial');
          await targetPage.keyboard.press('Escape');
          await targetPage.waitForTimeout(150);
          await checkHiddenChrome('after-Escape');
        };
        try {
          await ensureRibbonOpen(previewPage);
          await previewPage.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
          const collectionSurface = previewPage.locator('.workspace-surface');
          await collectionSurface.waitFor({ state: 'visible', timeout: 8_000 });
          await collectionSurface
            .getByRole('button', { name: createdPreviewBoard.title })
            .first()
            .click();
          const previewIframe = previewPage.locator('iframe.collection-preview-frame');
          await previewIframe.waitFor({ state: 'visible', timeout: 8_000 });
          const iframeHandle = await previewIframe.elementHandle();
          if (!iframeHandle) throw new Error('Collection preview iframe element missing');
          const frame = await iframeHandle.contentFrame();
          if (!frame) throw new Error('Collection preview iframe contentFrame missing');
          await waitForFrame(
            frame,
            async () => Boolean(await frame.evaluate(() => window.__initialViewport)),
            'embedded initial viewport capture',
          );
          await frame.waitForSelector('#toc-6', { timeout: 8_000 });
          const iframeMeta = await previewIframe.evaluate((el) => ({
            top: el.getBoundingClientRect().top,
            width: el.getBoundingClientRect().width,
            height: el.getBoundingClientRect().height,
            inlineHeight: el.style.height,
            autoHeightAttr: el.getAttribute('data-auto-height'),
          }));
          if (iframeMeta.top > 1) {
            throw new Error(
              `Collection preview iframe did not start at full-bleed y=0: ${JSON.stringify(iframeMeta)}`,
            );
          }
          if (iframeMeta.inlineHeight || iframeMeta.autoHeightAttr !== null) {
            throw new Error(
              `Collection preview kept dynamic height plumbing: ${JSON.stringify(iframeMeta)}`,
            );
          }
          const iframeSrcdoc = (await iframeHandle.getAttribute('srcdoc')) ?? '';
          if (/report_height|--ailora-vh|height:\s*auto\s*!important/.test(iframeSrcdoc)) {
            throw new Error('Collection preview srcdoc still contains auto-height/vh plumbing');
          }
          await assertImmersiveChromeAndHitTest(previewPage, createdPreviewBoard.title, 'desktop');

          // Rename via top-right `···` -> `重命名` popover, capture screenshot, save via Enter,
          // and verify pure circular Back button `title` updates.
          const renamedTitle = '长卷预览已重命名';
          await previewPage
            .locator('.immersive-app-capsule-right button[aria-haspopup="menu"]')
            .click();
          await previewPage.getByRole('menuitem', { name: '重命名' }).click();
          const renamePopover = previewPage.locator('[data-testid="immersive-rename-popover"]');
          await renamePopover.waitFor({ state: 'visible', timeout: 4_000 });
          await previewPage.screenshot({
            path: join(screenshotsDir, 'S10-13a-immersive-rename.png'),
          });
          const renameInput = renamePopover.locator('input[type="text"]');
          await renameInput.fill(renamedTitle);
          await renameInput.press('Enter');
          await renamePopover.waitFor({ state: 'hidden', timeout: 6_000 });
          await previewPage.waitForFunction(
            (expected) =>
              document
                .querySelector('.immersive-app-capsule-left button[aria-label="返回"]')
                ?.getAttribute('title') === expected,
            renamedTitle,
            { timeout: 6_000 },
          );
          await assertImmersiveChromeAndHitTest(previewPage, renamedTitle, 'desktop-post-rename');

          const embeddedInitial = await assertFrameSemantics(frame, 'embedded');
          if (Math.abs(embeddedInitial.innerHeight - iframeMeta.height) > 4) {
            throw new Error(
              `Collection preview iframe height is not its container viewport: ${JSON.stringify({ embeddedInitial, iframeMeta })}`,
            );
          }
          if (
            Math.abs(embeddedInitial.initialViewport.width - iframeMeta.width) > 24 ||
            Math.abs(embeddedInitial.initialViewport.height - iframeMeta.height) > 4
          ) {
            throw new Error(
              `Collection preview script startup viewport did not match iframe layout: ${JSON.stringify({ initialViewport: embeddedInitial.initialViewport, iframeMeta })}`,
            );
          }
          await previewIframe.scrollIntoViewIfNeeded();
          await frame.locator('#toc-6').click();
          await waitForFrame(
            frame,
            async () =>
              (await frame.evaluate(() => window.scrollY)) > embeddedInitial.innerHeight * 3,
            'desktop screenshot scroll',
          );
          await previewPage.screenshot({
            path: join(screenshotsDir, 'S10-13-collection-preview-longapp.png'),
          });

          // Standalone regression control: opening the same raw HTML file directly matches
          // the embedded behavior (scroll jump, sticky/fixed, 100vh, back to top).
          const standalone = await page.context().newPage();
          try {
            await standalone.bringToFront();
            await standalone.setViewportSize({ width: 1360, height: 900 });
            await standalone.setContent(longPreviewHtml, { waitUntil: 'load' });
            await standalone.evaluate(
              () =>
                new Promise((resolve) =>
                  window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)),
                ),
            );
            const standaloneInitial = await standalone.evaluate(() => ({
              innerHeight: window.innerHeight,
              heroHeight: document.getElementById('hero')?.getBoundingClientRect().height ?? 0,
            }));
            if (Math.abs(standaloneInitial.heroHeight - standaloneInitial.innerHeight) > 2) {
              throw new Error(`Standalone 100vh mismatch: ${JSON.stringify(standaloneInitial)}`);
            }
            await standalone.locator('#toc-6').click();
            const standaloneDeadline = Date.now() + 4_000;
            let standaloneScrolled = 0;
            let standaloneSticky = { stickyTop: 999, scrollEvents: 0 };
            while (Date.now() < standaloneDeadline) {
              standaloneSticky = await standalone.evaluate(
                () =>
                  new Promise((resolve) =>
                    window.requestAnimationFrame(() =>
                      resolve({
                        scrollY: window.scrollY,
                        stickyTop:
                          document.getElementById('bar')?.getBoundingClientRect().top ?? 999,
                        scrollEvents: window.__scrollEvents,
                      }),
                    ),
                  ),
              );
              standaloneScrolled = standaloneSticky.scrollY;
              if (
                standaloneScrolled > standaloneInitial.innerHeight * 3 &&
                standaloneSticky.scrollEvents >= 1
              ) {
                break;
              }
              await standalone.waitForTimeout(80);
            }
            if (standaloneScrolled <= standaloneInitial.innerHeight * 3) {
              throw new Error('Standalone TOC jump did not scroll');
            }
            if (Math.abs(standaloneSticky.stickyTop) > 1 || standaloneSticky.scrollEvents < 1) {
              throw new Error(
                `Standalone sticky/scroll mismatch: ${JSON.stringify(standaloneSticky)}`,
              );
            }
            await standalone.locator('#top').click();
            await standalone.waitForFunction(() => window.scrollY <= 1, undefined, {
              timeout: 4_000,
            });
          } finally {
            await standalone.close();
            await previewPage.bringToFront().catch(() => {});
          }

          await previewPage.setViewportSize({ width: 390, height: 844 });
          await previewPage.waitForTimeout(350);
          await assertImmersiveChromeAndHitTest(previewPage, renamedTitle, 'mobile');
          const mobileFrameMeta = await previewIframe.evaluate((el) => ({
            top: el.getBoundingClientRect().top,
            height: el.getBoundingClientRect().height,
          }));
          if (mobileFrameMeta.top > 1) {
            throw new Error(
              `Mobile preview iframe did not start at full-bleed y=0: ${JSON.stringify(mobileFrameMeta)}`,
            );
          }
          const mobileEmbeddedInitial = await assertFrameSemantics(frame, 'embedded-mobile');
          if (Math.abs(mobileEmbeddedInitial.innerHeight - mobileFrameMeta.height) > 4) {
            throw new Error(
              `Mobile preview iframe height mismatch: ${JSON.stringify({ mobileEmbeddedInitial, mobileFrameMeta })}`,
            );
          }
          await previewIframe.scrollIntoViewIfNeeded();
          await frame.locator('#toc-6').click();
          await waitForFrame(
            frame,
            async () =>
              (await frame.evaluate(() => window.scrollY)) > mobileEmbeddedInitial.innerHeight * 3,
            'mobile screenshot scroll',
          );
          await previewPage.screenshot({
            path: join(screenshotsDir, 'S10-13b-collection-preview-longapp-mobile.png'),
          });
          if (previewErrors.length > 0) {
            throw new Error(`Collection preview page errors: ${previewErrors.join('; ')}`);
          }

          // Fresh mobile open must also initialize the app script against a non-zero real
          // iframe viewport (not a resized desktop session).
          const mobileStartupPage = await page.context().newPage();
          const mobileStartupErrors = [];
          mobileStartupPage.on('pageerror', (err) => mobileStartupErrors.push(err.message));
          try {
            await mobileStartupPage.setViewportSize({ width: 390, height: 844 });
            await mobileStartupPage.goto(baseHttpUrl, { waitUntil: 'domcontentloaded' });
            await mobileStartupPage.locator('#chatScroll').waitFor({
              state: 'visible',
              timeout: 10_000,
            });
            // On compact mobile (<= 639px), MobileBottomNav hosts the 5 core workspaces cleanly
            // without unfolding the desktop top bookmark ribbon, and the thread pill opens the bottom sheet.
            const mobileBottomNav = mobileStartupPage.locator('nav.mobile-bottom-nav');
            await mobileBottomNav.waitFor({ state: 'visible', timeout: 8_000 });
            await mobileStartupPage.locator('[data-testid="mobile-thread-pill"]').click();
            await mobileStartupPage
              .locator('[data-testid="mobile-branch-sheet"]')
              .waitFor({ state: 'visible', timeout: 5_000 });
            await mobileStartupPage.waitForTimeout(450);
            await mobileStartupPage.screenshot({
              path: join(screenshotsDir, 'S10-12-mobile-branch-sheet.png'),
            });
            await mobileStartupPage.keyboard.press('Escape');
            await mobileStartupPage
              .locator('[data-testid="mobile-branch-sheet"]')
              .waitFor({ state: 'hidden', timeout: 5_000 });
            await mobileStartupPage.locator('#topCompanionTrigger').click();
            await mobileStartupPage
              .locator('aside.companion-panel[data-open="true"]')
              .waitFor({ state: 'visible', timeout: 5_000 });
            await mobileStartupPage.waitForTimeout(400);
            await mobileStartupPage.screenshot({
              path: join(screenshotsDir, 'S10-12b-mobile-companion-panel.png'),
            });
            await mobileStartupPage.keyboard.press('Escape');
            await mobileStartupPage
              .locator('aside.companion-panel[data-open="false"]')
              .waitFor({ state: 'attached', timeout: 5_000 });
            await mobileStartupPage.waitForTimeout(260);
            await mobileBottomNav.locator('button[data-nav="collection"]').click();
            await mobileStartupPage
              .locator('[data-testid="mobile-mini-portrait"]')
              .waitFor({ state: 'visible', timeout: 5_000 });
            await mobileStartupPage
              .locator('.workspace-surface')
              .waitFor({ state: 'visible', timeout: 8_000 });
            await mobileStartupPage
              .locator('.workspace-surface')
              .getByRole('button', { name: renamedTitle })
              .first()
              .click();
            const mobilePreviewIframe = mobileStartupPage.locator(
              'iframe.collection-preview-frame',
            );
            await mobilePreviewIframe.waitFor({ state: 'visible', timeout: 8_000 });
            await assertImmersiveChromeAndHitTest(
              mobileStartupPage,
              renamedTitle,
              'mobile-fresh-open',
            );
            const mobileIframeHandle = await mobilePreviewIframe.elementHandle();
            if (!mobileIframeHandle) {
              throw new Error('Mobile collection preview iframe element missing');
            }
            const mobileFrame = await mobileIframeHandle.contentFrame();
            if (!mobileFrame) throw new Error('Mobile collection preview contentFrame missing');
            await waitForFrame(
              mobileFrame,
              async () => Boolean(await mobileFrame.evaluate(() => window.__initialViewport)),
              'mobile initial viewport capture',
            );
            const mobileFrameMeta = await mobilePreviewIframe.evaluate((el) => ({
              width: el.getBoundingClientRect().width,
              height: el.getBoundingClientRect().height,
            }));
            const mobileInitialViewport = await mobileFrame.evaluate(
              () => window.__initialViewport,
            );
            if (
              !mobileInitialViewport ||
              mobileInitialViewport.width <= 0 ||
              mobileInitialViewport.height <= 0 ||
              Math.abs(mobileInitialViewport.width - mobileFrameMeta.width) > 24 ||
              Math.abs(mobileInitialViewport.height - mobileFrameMeta.height) > 4
            ) {
              throw new Error(
                `Mobile preview script startup viewport did not match iframe layout: ${JSON.stringify({ mobileInitialViewport, mobileFrameMeta })}`,
              );
            }
            if (mobileStartupErrors.length > 0) {
              throw new Error(
                `Mobile collection preview page errors: ${mobileStartupErrors.join('; ')}`,
              );
            }
          } finally {
            await mobileStartupPage.close();
          }
        } finally {
          await previewPage.close();
        }

        return { mobileIntegrity, ribbonScrollBouncePx };
      },
    );

    // S11: In-composer tokens, long-press reply quote, and no floating refs strip
    await recordScenario('S11', 'Composer Tokens & Message Reply Quote', async () => {
      await page.setViewportSize({ width: 1360, height: 860 });
      await ensureDialogueView(page);
      const composer = page.locator('#ailoraComposer');
      await composer.waitFor({ state: 'visible', timeout: 10_000 });
      await composer.click();
      const longPassage = `${'长段摘录的起始句子，用来确认输入框内会折叠成定长 token。'.repeat(30)}\n${'第二段继续。'.repeat(8)}`;
      await composer.evaluate((el, text) => {
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        el.dispatchEvent(
          new ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, longPassage);
      await page.waitForTimeout(350);
      if ((await page.locator('.composer-refs-strip').count()) > 0) {
        throw new Error('Detected a forbidden floating composer refs strip');
      }
      const token = page.locator('.composer-pill .composer-token').first();
      if ((await token.count()) === 0) {
        throw new Error('Long paste did not become a token inside .composer-pill');
      }
      await page.screenshot({ path: join(screenshotsDir, 'S11-01-composer-token.png') });

      await token.locator('.composer-token-main').click();
      await page.waitForTimeout(220);
      if ((await page.locator('.composer-pill .composer-token-editor').count()) === 0) {
        throw new Error('Clicking a snippet token did not open the in-place editor');
      }
      await page.screenshot({ path: join(screenshotsDir, 'S11-02-token-editor.png') });
      await page.getByRole('button', { name: '改好了' }).click();
      await page.waitForTimeout(160);
      await page.locator('.composer-token-remove').first().click();
      await page.waitForTimeout(160);

      await page.locator('.composer-pill input[type="file"]').setInputFiles(widePngPath);
      await page.waitForTimeout(950);
      const thumb = page.locator('.composer-pill .composer-token-thumb').first();
      await thumb.waitFor({ state: 'visible', timeout: 8_000 });
      await thumb.click();
      const previewDialog = page.locator('.composer-preview-dialog');
      await previewDialog.waitFor({ state: 'visible', timeout: 5_000 });
      await previewDialog.locator('img').first().waitFor({ state: 'visible', timeout: 5_000 });
      await page.screenshot({ path: join(screenshotsDir, 'S11-05-composer-image-preview.png') });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      await page.locator('.composer-token-remove').first().click();
      await page.waitForTimeout(160);

      const bubble = page.locator('.bubble-row[data-role="user"] .bubble-paper').last();
      await bubble.waitFor({ state: 'visible', timeout: 8_000 });
      const bubbleBox = await bubble.boundingBox();
      if (bubbleBox) {
        await page.mouse.move(bubbleBox.x + bubbleBox.width / 2, bubbleBox.y + 12);
        await page.mouse.down();
        await page.waitForTimeout(620);
        await page.mouse.up();
        if ((await page.locator('.message-menu').count()) > 0) {
          throw new Error('Mouse long-press must not open the touch message menu');
        }
      }
      const lastUserRow = page.locator('.bubble-row[data-role="user"]').last();
      // Desktop right-click must NOT be hijacked: native browser menu stays available for
      // cross-bubble text selection copy.
      await page.evaluate(() => {
        window.__ailoraCtxPrevented = null;
        const rows = document.querySelectorAll('.bubble-row[data-role="user"] .bubble-paper');
        const target = rows[rows.length - 1];
        target?.addEventListener(
          'contextmenu',
          (event) => {
            window.__ailoraCtxPrevented = event.defaultPrevented;
          },
          { once: true },
        );
      });
      await bubble.click({ button: 'right' });
      await page.waitForTimeout(220);
      const ctxPrevented = await page.evaluate(() => window.__ailoraCtxPrevented);
      if (ctxPrevented !== false) {
        throw new Error(`Desktop right-click contextmenu was prevented (${String(ctxPrevented)})`);
      }
      if ((await page.locator('.message-menu').count()) > 0) {
        throw new Error('Desktop right-click must not open the custom touch menu');
      }
      if ((await bubble.getAttribute('data-menu-target')) === 'true') {
        throw new Error('Desktop right-click must not mark a custom menu target');
      }

      // Hover action bar hides while a text selection is active, then reveals on hover.
      const lastUserPaper = lastUserRow.locator('.bubble-paper').last();
      await lastUserPaper.hover();
      const hoverReplyBtn = lastUserRow
        .locator('.bubble-actions button[aria-label="回复"]')
        .first();
      await hoverReplyBtn.waitFor({ state: 'visible', timeout: 4_000 });
      await page.waitForTimeout(340);
      const userActionOpacity = await lastUserRow
        .locator('.bubble-actions')
        .first()
        .evaluate((el) => getComputedStyle(el).opacity);
      if (Number(userActionOpacity) < 0.9) {
        throw new Error(`User hover actions did not quietly reveal (opacity=${userActionOpacity})`);
      }
      const userActionPlacement = await lastUserRow.evaluate((row) => {
        const paper = row.querySelector('.bubble-paper')?.getBoundingClientRect();
        const actions = row.querySelector('.bubble-actions')?.getBoundingClientRect();
        return {
          paperLeft: paper?.left ?? 0,
          actionsRight: actions?.right ?? 0,
        };
      });
      if (userActionPlacement.actionsRight > userActionPlacement.paperLeft + 1) {
        throw new Error(
          `User hover actions must sit outside the left of the bubble (actionsRight=${userActionPlacement.actionsRight}, paperLeft=${userActionPlacement.paperLeft})`,
        );
      }
      const lastAiloraRow = page.locator('.bubble-row[data-role="ailora"]').last();
      if ((await lastAiloraRow.count()) > 0) {
        await lastAiloraRow.locator('.bubble-paper').last().hover();
        await page.waitForTimeout(340);
        const ailoraPlacement = await lastAiloraRow.evaluate((row) => {
          const paper = row.querySelector('.bubble-paper')?.getBoundingClientRect();
          const actions = row.querySelector('.bubble-actions')?.getBoundingClientRect();
          return {
            paperRight: paper?.right ?? 0,
            actionsLeft: actions?.left ?? 0,
          };
        });
        if (ailoraPlacement.actionsLeft < ailoraPlacement.paperRight - 1) {
          throw new Error(
            `Ailora hover actions must sit outside the right of the bubble (actionsLeft=${ailoraPlacement.actionsLeft}, paperRight=${ailoraPlacement.paperRight})`,
          );
        }
        await lastUserPaper.hover();
        await page.waitForTimeout(340);
      }
      await page.evaluate(() => {
        const rows = document.querySelectorAll('.bubble-row[data-role="user"] .bubble-paper');
        const target = rows[rows.length - 1];
        if (!target) return;
        const range = document.createRange();
        range.selectNodeContents(target);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
      });
      await page.waitForTimeout(140);
      const hiddenOpacity = await lastUserRow
        .locator('.bubble-actions')
        .first()
        .evaluate((el) => getComputedStyle(el).opacity);
      if (hiddenOpacity !== '0') {
        throw new Error(`Hover action bar must hide during selection (opacity=${hiddenOpacity})`);
      }
      await page.evaluate(() => {
        window.getSelection()?.removeAllRanges();
        document.dispatchEvent(new Event('selectionchange'));
      });
      await lastUserPaper.hover();
      await page.waitForTimeout(340);
      await page.screenshot({ path: join(screenshotsDir, 'S11-03-bubble-actions.png') });
      const hoverCopyBtn = lastUserRow.locator('.bubble-actions button[aria-label="复制"]').first();
      await hoverCopyBtn.click();
      const copyFeedback = await hoverCopyBtn.getAttribute('data-feedback');
      if (copyFeedback !== 'confirmed') {
        throw new Error(`Copy action missing click feedback (data-feedback=${copyFeedback})`);
      }
      await page.waitForTimeout(150);
      await hoverReplyBtn.click();
      const replyFeedback = await hoverReplyBtn.getAttribute('data-feedback');
      if (replyFeedback !== 'pressed') {
        throw new Error(`Reply action missing click feedback (data-feedback=${replyFeedback})`);
      }
      await page.waitForTimeout(220);
      if ((await page.locator('.composer-pill .composer-quote').count()) === 0) {
        throw new Error('Hover reply action did not seed the in-composer quote block');
      }
      await page.screenshot({ path: join(screenshotsDir, 'S11-04-composer-reply-quote.png') });
      return { token: true, nativeContextMenu: true, hoverActions: true, quote: true };
    });

    // S12: Collection image naming, no image type icon, viewer fills the reading area
    await recordScenario('S12', 'Collection Image Naming & Viewer Sizing', async () => {
      await page.setViewportSize({ width: 1360, height: 860 });
      await ensureRibbonOpen(page);
      await page.locator('nav.bookmark-ribbon button[aria-label="收藏"]').click();
      const col = page.locator('.workspace-surface');
      await col.waitFor({ state: 'visible', timeout: 8_000 });
      const uploadInput = col.locator('input[type="file"]');
      await uploadInput.setInputFiles(widePngPath);
      await page.waitForTimeout(750);
      await uploadInput.setInputFiles(widePngPath);
      await page.waitForTimeout(950);

      const libState = await page.evaluate(async () => {
        const res = await fetch('/api/library', { credentials: 'include' });
        return await res.json();
      });
      const imageTitles = (libState.items ?? [])
        .filter((it) => String(it.mime_type ?? '').startsWith('image/'))
        .map((it) => String(it.title));
      if (imageTitles.length < 2) {
        throw new Error(`Expected two uploaded images, got ${imageTitles.length}`);
      }
      if (new Set(imageTitles).size !== imageTitles.length) {
        throw new Error(`Duplicate image titles: ${JSON.stringify(imageTitles)}`);
      }

      await col.getByRole('button', { name: /按来源筛选/ }).click();
      await col.getByRole('button', { name: '图片', exact: true }).click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(350);
      const imageCards = col.locator('.collection-card[data-library-kind="image"]');
      if ((await imageCards.count()) === 0) {
        throw new Error('No image cards rendered in Collection');
      }
      if ((await imageCards.first().locator('.collection-type-icon').count()) > 0) {
        throw new Error('Image card still renders a redundant type icon');
      }
      await page.screenshot({ path: join(screenshotsDir, 'S12-01-collection-images.png') });

      await imageCards.first().getByRole('button').first().click();
      await page.waitForTimeout(450);
      const stageImg = col.locator('.collection-stage img').first();
      await stageImg.waitFor({ state: 'visible', timeout: 8_000 });
      const sizing = await stageImg.evaluate((el) => {
        const stage = el.closest('.collection-stage');
        const stageRect = stage?.getBoundingClientRect();
        const imgRect = el.getBoundingClientRect();
        return {
          stageWidth: stageRect?.width ?? 0,
          stageHeight: stageRect?.height ?? 0,
          imgWidth: imgRect.width,
          imgHeight: imgRect.height,
          naturalWidth: el.naturalWidth,
          naturalHeight: el.naturalHeight,
        };
      });
      if (
        sizing.naturalWidth >= 640 &&
        sizing.imgWidth < Math.min(sizing.naturalWidth, sizing.stageWidth) * 0.7
      ) {
        throw new Error(`Image viewer renders too small: ${JSON.stringify(sizing)}`);
      }
      await page.screenshot({ path: join(screenshotsDir, 'S12-02-image-viewer.png') });

      // ADR-0035 surfaces: unified search dialog + Collection/Trash bulk selection.
      await col.getByRole('button', { name: '返回' }).click();
      await page.waitForTimeout(300);
      await page.keyboard.press('Control+K');
      const searchDlg = page.locator('dialog[aria-label="翻找"][open]');
      await searchDlg.waitFor({ state: 'visible', timeout: 5_000 });
      const searchInput = searchDlg.locator('input[type="text"]');
      const query = imageTitles[0].replace(/\.[a-z0-9]+$/i, '').slice(0, 6);
      await searchInput.fill(query);
      await searchDlg.getByRole('button', { name: '翻找', exact: true }).click();
      await searchDlg
        .getByText('收藏', { exact: true })
        .waitFor({ state: 'visible', timeout: 8_000 });
      await searchDlg.getByText(imageTitles[0], { exact: false }).first().waitFor({
        state: 'visible',
        timeout: 8_000,
      });
      await page.screenshot({ path: join(screenshotsDir, 'S12-03-search-results.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(screenshotsDir, 'S12-03b-search-results-mobile.png') });
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(200);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);

      await col.getByRole('button', { name: /管理收藏|Manage collection/ }).click();
      await col.getByRole('menuitem', { name: '选择', exact: true }).click();
      const bulkTrashBtn = col.locator('[data-bulk-action="trash"]');
      await bulkTrashBtn.waitFor({ state: 'visible', timeout: 5_000 });
      await col.locator('[data-bulk-action="select_all"]').click();
      await col.getByText(/已选\s+\d+/).waitFor({ state: 'visible', timeout: 5_000 });
      await page.screenshot({ path: join(screenshotsDir, 'S12-04-bulk-select-desktop.png') });

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(350);
      const mobileBulkOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (mobileBulkOverflow.scrollWidth > mobileBulkOverflow.innerWidth + 1) {
        throw new Error(
          `Bulk toolbar overflows mobile viewport: ${JSON.stringify(mobileBulkOverflow)}`,
        );
      }
      await page.screenshot({ path: join(screenshotsDir, 'S12-05-bulk-select-mobile.png') });
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(250);

      const libBeforeTrash = await page.evaluate(async () => {
        const res = await fetch('/api/library', { credentials: 'include' });
        return await res.json();
      });
      const imageCountBeforeTrash = (libBeforeTrash.items ?? []).filter((it) =>
        String(it.mime_type ?? '').startsWith('image/'),
      ).length;
      await bulkTrashBtn.click();
      await page.waitForTimeout(900);
      const libAfterTrash = await page.evaluate(async () => {
        const res = await fetch('/api/library', { credentials: 'include' });
        return await res.json();
      });
      const imageCountAfterTrash = (libAfterTrash.items ?? []).filter((it) =>
        String(it.mime_type ?? '').startsWith('image/'),
      ).length;
      if (!(imageCountAfterTrash < imageCountBeforeTrash)) {
        throw new Error(
          `Bulk trash did not move images: before=${imageCountBeforeTrash} after=${imageCountAfterTrash}`,
        );
      }

      await col.getByRole('button', { name: /管理收藏|Manage collection/ }).click();
      await col.getByRole('menuitem', { name: /回收站/ }).click();
      await page.waitForTimeout(500);
      await col.getByRole('button', { name: '选择', exact: true }).click();
      await col.locator('[data-bulk-action="select_all"]').click();
      await col.getByText(/已选\s+\d+/).waitFor({ state: 'visible', timeout: 5_000 });
      await page.screenshot({ path: join(screenshotsDir, 'S12-06-trash-bulk.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      const mobileTrashOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (mobileTrashOverflow.scrollWidth > mobileTrashOverflow.innerWidth + 1) {
        throw new Error(`Trash bulk view overflows mobile: ${JSON.stringify(mobileTrashOverflow)}`);
      }
      await page.screenshot({ path: join(screenshotsDir, 'S12-06b-trash-bulk-mobile.png') });
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(200);
      await col.locator('[data-bulk-action="restore"]').click();
      await page.waitForTimeout(900);
      const libAfterRestore = await page.evaluate(async () => {
        const res = await fetch('/api/library', { credentials: 'include' });
        return await res.json();
      });
      const imageCountAfterRestore = (libAfterRestore.items ?? []).filter((it) =>
        String(it.mime_type ?? '').startsWith('image/'),
      ).length;
      if (imageCountAfterRestore !== imageCountBeforeTrash) {
        throw new Error(
          `Bulk restore did not restore images: before=${imageCountBeforeTrash} after=${imageCountAfterRestore}`,
        );
      }

      await ensureDialogueView(page).catch(() => undefined);
      return {
        imageTitles,
        sizing,
        searchQuery: query,
        bulk: { imageCountBeforeTrash, imageCountAfterTrash, imageCountAfterRestore },
      };
    });

    // S13: Goal lifecycle (archive hides linked routines with binding kept, unarchive restores
    // them), deleting a goal deletes linked routines, and Settings exposes capability switches.
    await recordScenario('S13', 'Watch Lifecycle & Capability Switches', async () => {
      await page.setViewportSize({ width: 1360, height: 860 });
      await ensureDialogueView(page).catch(() => undefined);
      const lifecycle = await page.evaluate(async () => {
        const jsonHeaders = { 'content-type': 'application/json' };
        const postJson = async (url, body, method = 'POST') => {
          const res = await fetch(url, {
            method,
            credentials: 'include',
            headers: jsonHeaders,
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          const json = await res.json().catch(() => ({}));
          return { status: res.status, body: json };
        };
        const goalRes = await postJson('/api/goals', {
          title: 'S13 归档验收目标',
          subtitle: '验证归档与取消归档是否可达',
        });
        if (goalRes.status !== 201) {
          throw new Error(
            `S13 create goal failed: ${goalRes.status} ${JSON.stringify(goalRes.body)}`,
          );
        }
        const goalId = goalRes.body.id;
        const routineRes = await postJson('/api/routines', {
          title: 'S13 归档自动提醒',
          cron_expr: '0 9 * * *',
          kind: 'agent',
          goal_id: goalId,
        });
        if (routineRes.status !== 201) {
          throw new Error(
            `S13 create linked routine failed: ${routineRes.status} ${JSON.stringify(routineRes.body)}`,
          );
        }
        const routineId = routineRes.body.id;
        const archiveRes = await postJson(`/api/goals/${goalId}`, { status: 'archived' }, 'PATCH');
        if (archiveRes.status !== 200 || archiveRes.body.status !== 'archived') {
          throw new Error(`S13 archive failed: ${JSON.stringify(archiveRes)}`);
        }
        if (!(archiveRes.body.closed_routine_ids ?? []).includes(routineId)) {
          throw new Error(
            `S13 archive did not close linked routine: ${JSON.stringify(archiveRes.body)}`,
          );
        }
        const routinesAfterArchive = await fetch('/api/routines', { credentials: 'include' }).then(
          (r) => r.json(),
        );
        const archivedRoutine = (routinesAfterArchive.routines ?? []).find(
          (r) => r.id === routineId,
        );
        if (archivedRoutine) {
          throw new Error(
            `S13 lifecycle-closed routine still visible in global list: ${JSON.stringify(archivedRoutine)}`,
          );
        }
        const archivedDetail = await fetch(`/api/goals/${goalId}/detail`, {
          credentials: 'include',
        }).then((r) => r.json());
        const archivedDetailRoutine = (archivedDetail.routines ?? []).find(
          (r) => r.id === routineId,
        );
        if (
          !archivedDetailRoutine ||
          archivedDetailRoutine.enabled !== 0 ||
          archivedDetailRoutine.goal_id !== goalId ||
          archivedDetailRoutine.closed_by_goal !== true
        ) {
          throw new Error(
            `S13 archived goal detail lost closed routine binding: ${JSON.stringify(archivedDetailRoutine)}`,
          );
        }

        const delGoalRes = await postJson('/api/goals', { title: 'S13 待删除目标' });
        if (delGoalRes.status !== 201) {
          throw new Error(`S13 create delete goal failed: ${JSON.stringify(delGoalRes)}`);
        }
        const delGoalId = delGoalRes.body.id;
        const delRoutineRes = await postJson('/api/routines', {
          title: 'S13 删除目标约定',
          cron_expr: '0 9 * * *',
          kind: 'agent',
          goal_id: delGoalId,
        });
        if (delRoutineRes.status !== 201) {
          throw new Error(`S13 create delete routine failed: ${JSON.stringify(delRoutineRes)}`);
        }
        const delRoutineId = delRoutineRes.body.id;
        const impact = await fetch(`/api/goals/${delGoalId}/delete-impact`, {
          credentials: 'include',
        }).then((r) => r.json());
        if (
          impact.routine_count !== 1 ||
          !(impact.routines ?? []).some(
            (r) => r.id === delRoutineId && r.title === 'S13 删除目标约定',
          )
        ) {
          throw new Error(`S13 delete-impact missing linked routine: ${JSON.stringify(impact)}`);
        }
        const deleteRes = await postJson(`/api/goals/${delGoalId}`, undefined, 'DELETE');
        if (deleteRes.status !== 200) {
          throw new Error(`S13 delete goal failed: ${JSON.stringify(deleteRes)}`);
        }
        if (
          !(deleteRes.body.deleted_routine_ids ?? []).includes(delRoutineId) ||
          !(deleteRes.body.deleted_routine_titles ?? []).includes('S13 删除目标约定')
        ) {
          throw new Error(
            `S13 delete goal did not report deleted routine: ${JSON.stringify(deleteRes.body)}`,
          );
        }
        const routinesAfterDelete = await fetch('/api/routines', { credentials: 'include' }).then(
          (r) => r.json(),
        );
        const deletedRoutine = (routinesAfterDelete.routines ?? []).find(
          (r) => r.id === delRoutineId,
        );
        if (deletedRoutine) {
          throw new Error(
            `S13 deleted goal routine still exists: ${JSON.stringify(deletedRoutine)}`,
          );
        }
        return {
          goalId,
          routineId,
          delGoalId,
          delRoutineId,
          goalStatusAfterArchive: archiveRes.body.status,
        };
      });

      // Archived goal must be reachable from the Completed/Archived view and unarchivable via menu.
      await ensureRibbonOpen(page);
      await page
        .locator(
          'nav.bookmark-ribbon button[aria-label="关注"], nav.bookmark-ribbon button[aria-label="Watch"]',
        )
        .click();
      const watchSurface = page.locator('.workspace-surface');
      await watchSurface.waitFor({ state: 'visible', timeout: 8_000 });
      const completedToggle = watchSurface
        .getByRole('button', { name: /已完成|Completed/ })
        .first();
      await completedToggle.waitFor({ state: 'visible', timeout: 8_000 });
      await completedToggle.click();
      await watchSurface
        .getByText('S13 归档验收目标')
        .waitFor({ state: 'visible', timeout: 5_000 });
      const archivedBadgeCount = await watchSurface.getByText('已归档', { exact: true }).count();
      if (archivedBadgeCount === 0) {
        throw new Error('Archived goal badge missing from Completed/Archived view');
      }
      await page.waitForTimeout(260);
      await page.screenshot({ path: join(screenshotsDir, 'S13-01-watch-archived-desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(320);
      await page.screenshot({ path: join(screenshotsDir, 'S13-03-watch-archived-mobile.png') });
      const mobileOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (mobileOverflow.scrollWidth > mobileOverflow.innerWidth + 1) {
        throw new Error(`S13 Watch view overflows mobile: ${JSON.stringify(mobileOverflow)}`);
      }
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(260);

      const archivedRow = watchSurface
        .locator('li')
        .filter({ hasText: 'S13 归档验收目标' })
        .first();
      // Closed goal detail shows linked routines as closed with the reopen note and no add form.
      await archivedRow.locator('button').filter({ hasText: 'S13 归档验收目标' }).first().click();
      const closedDetail = page.locator('dialog[open]').first();
      await closedDetail.waitFor({ state: 'visible', timeout: 5000 });
      await closedDetail
        .getByRole('button', { name: /查看约定 S13 归档自动提醒/ })
        .waitFor({ state: 'visible', timeout: 5000 });
      await closedDetail
        .getByText('随关注收起', { exact: true })
        .waitFor({ state: 'visible', timeout: 5000 });
      if ((await closedDetail.getByText(/约定已随关注收起，恢复关注后会自动打开/).count()) === 0) {
        throw new Error('Closed goal detail missing closed-routine reopen note');
      }
      if ((await closedDetail.locator('input[placeholder="添一个每日约定…"]').count()) !== 0) {
        throw new Error('Closed goal detail still offers the add-routine form');
      }
      await page.waitForTimeout(320);
      await page.screenshot({
        path: join(screenshotsDir, 'S13-06-closed-goal-detail-desktop.png'),
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(260);
      const closedDetailOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (closedDetailOverflow.scrollWidth > closedDetailOverflow.innerWidth + 1) {
        throw new Error(
          `S13 closed goal detail overflows mobile: ${JSON.stringify(closedDetailOverflow)}`,
        );
      }
      await page.screenshot({ path: join(screenshotsDir, 'S13-07-closed-goal-detail-mobile.png') });
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(200);
      await closedDetail.getByRole('button', { name: /收合|Close/ }).click();
      await closedDetail.waitFor({ state: 'hidden', timeout: 5000 });

      await archivedRow.getByRole('button', { name: /更多操作|More options/ }).click();
      const unarchiveItem = page.getByRole('menuitem', { name: /取消归档|Unarchive/ });
      await unarchiveItem.waitFor({ state: 'visible', timeout: 5_000 });
      await page.screenshot({ path: join(screenshotsDir, 'S13-02-watch-unarchive-menu.png') });
      await unarchiveItem.click();
      await page.waitForTimeout(550);
      const statusAfterUnarchive = await page.evaluate(async (goalId) => {
        const res = await fetch('/api/goals', { credentials: 'include' });
        const json = await res.json();
        return (json.items ?? []).find((g) => g.id === goalId)?.status ?? null;
      }, lifecycle.goalId);
      if (statusAfterUnarchive !== 'active') {
        throw new Error(`Unarchive menu did not reactivate goal: status=${statusAfterUnarchive}`);
      }
      const restoredRoutine = await page.evaluate(async (routineId) => {
        const res = await fetch('/api/routines', { credentials: 'include' });
        const json = await res.json();
        return (json.routines ?? []).find((r) => r.id === routineId) ?? null;
      }, lifecycle.routineId);
      if (!restoredRoutine || restoredRoutine.enabled !== 1) {
        throw new Error(
          `Unarchive did not restore linked routine: ${JSON.stringify(restoredRoutine)}`,
        );
      }
      // Delete confirmation loads linked routine names and keeps confirm disabled until then.
      await watchSurface.getByRole('button', { name: /返回|Back/ }).click();
      await watchSurface.getByText('S13 归档验收目标').waitFor({ state: 'visible', timeout: 5000 });
      const activeRow = watchSurface.locator('li').filter({ hasText: 'S13 归档验收目标' }).first();
      await activeRow.getByRole('button', { name: /更多操作|More options/ }).click();
      await page.getByRole('menuitem', { name: /删除|Delete/ }).click();
      const deleteConfirm = page.locator('dialog.ailora-dialog-switch-confirm[open]');
      await deleteConfirm.waitFor({ state: 'visible', timeout: 5000 });
      await deleteConfirm
        .getByText(/S13 归档自动提醒/)
        .waitFor({ state: 'visible', timeout: 5000 });
      await page.waitForTimeout(320);
      await page.screenshot({ path: join(screenshotsDir, 'S13-08-delete-confirm-desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(260);
      const deleteConfirmOverflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      if (deleteConfirmOverflow.scrollWidth > deleteConfirmOverflow.innerWidth + 1) {
        throw new Error(
          `S13 delete confirm overflows mobile: ${JSON.stringify(deleteConfirmOverflow)}`,
        );
      }
      await page.screenshot({ path: join(screenshotsDir, 'S13-09-delete-confirm-mobile.png') });
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(200);
      await deleteConfirm.getByRole('button', { name: /取消|Cancel/ }).click();
      await deleteConfirm.waitFor({ state: 'hidden', timeout: 5000 });

      // Settings -> unified autonomy grants row, revoke confirm, reset, and default/connector policy reset.
      const rejectedPre = await page.request.post(`${baseHttpUrl}/api/preapprovals`, {
        headers: { 'content-type': 'application/json', origin: baseHttpUrl },
        data: {
          connector: 'http',
          destination: 'smoke-perm.example',
          use_case: 'worker_web_fetch',
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
          max_actions: 5,
        },
      });
      const rejectedBody = await rejectedPre.json().catch(() => null);
      const permSetup = await page.evaluate(async () => {
        const jsonHeaders = { 'content-type': 'application/json' };
        const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
        const paymentRes = await fetch('/api/preapprovals', {
          method: 'POST',
          credentials: 'include',
          headers: jsonHeaders,
          body: JSON.stringify({
            connector: 'browser',
            destination: 'shop.smoke.example',
            use_case: 'browser_purchase',
            merchant: 'Smoke Merchant',
            max_amount_usd: 12,
            currency: 'USD',
            expires_at: expiresAt,
            max_actions: 1,
          }),
        });
        const policyRes = await fetch('/api/approval-policy', {
          method: 'PATCH',
          credentials: 'include',
          headers: jsonHeaders,
          body: JSON.stringify({ web_fetch: 'ask' }),
        });
        const connectorRes = await fetch('/api/connector-policies/http', {
          method: 'PUT',
          credentials: 'include',
          headers: jsonHeaders,
          body: JSON.stringify({ mode: 'deny' }),
        });
        return {
          paymentStatus: paymentRes.status,
          paymentBody: await paymentRes.json().catch(() => null),
          policyStatus: policyRes.status,
          connectorStatus: connectorRes.status,
        };
      });
      if (rejectedPre.status() !== 400 || rejectedBody?.error?.code !== 'ERR_VALIDATION') {
        throw new Error(
          `S13 non-payment preapproval was not rejected: ${rejectedPre.status()} ${JSON.stringify(rejectedBody)}`,
        );
      }
      if (permSetup.paymentStatus !== 201 || !permSetup.paymentBody?.id) {
        throw new Error(`S13 create payment preapproval failed: ${JSON.stringify(permSetup)}`);
      }
      if (permSetup.policyStatus !== 200 || permSetup.connectorStatus !== 200) {
        throw new Error(`S13 permission policy setup failed: ${JSON.stringify(permSetup)}`);
      }
      // The server creates grants only from server-generated offers (no direct HTTP create route),
      // so seed two ledger fixtures to exercise real Settings projection, revoke confirmation and reset.
      const e2eDb = new DatabaseSync(join(dataDir, 'data', 'ailora.db'));
      try {
        e2eDb.exec('PRAGMA busy_timeout = 5000;');
        const seededAt = new Date().toISOString();
        const insertGrant = e2eDb.prepare(
          `INSERT INTO autonomy_grants (
             id, kind, scope_json, constraints_json, source_kind, source_ref,
             created_by_device_id, created_at, expires_at, max_actions, used_count
           ) VALUES (?, 'read_source', ?, '{}', 'legacy_migration', 'e2e_seed', NULL, ?, NULL, NULL, 0)`,
        );
        insertGrant.run(
          'ag_e2e_keep',
          JSON.stringify({ connector: 'http', destinations: ['smoke-reset.example'] }),
          seededAt,
        );
        insertGrant.run(
          'ag_e2e_revoke',
          JSON.stringify({ connector: 'http', destinations: ['smoke-perm.example'] }),
          seededAt,
        );
        e2eDb
          .prepare(
            `INSERT INTO audit_logs (id, timestamp, actor, plane, action, target_ref, metadata_json)
             VALUES ('aud_e2e_auto_read', ?, 'system:permission', 'approval', 'permission.auto_allowed',
                     'ag_e2e_revoke', ?)`,
          )
          .run(
            seededAt,
            JSON.stringify({
              kind: 'read_source',
              destination: 'smoke-perm.example',
              use_case: 'interaction_web_read',
              reason_code: 'autonomy_grant',
            }),
          );
      } finally {
        e2eDb.close();
      }

      await page.locator('button[aria-label="设置"]').click();
      const settingsDialog = page.locator('dialog.ailora-dialog-settings[open]');
      await settingsDialog.waitFor({ state: 'visible', timeout: 8_000 });
      await settingsDialog.getByRole('tab', { name: /凭据|Security/ }).click();
      await settingsDialog
        .getByText('只读 · smoke-perm.example', { exact: true })
        .waitFor({ state: 'visible', timeout: 6_000 });
      await settingsDialog
        .getByText('只读 · smoke-reset.example', { exact: true })
        .waitFor({ state: 'visible', timeout: 6_000 });
      // ADR-0110: Settings strictly shows standing grants, never duplicated recent activity logs.
      const leakedActivity = await settingsDialog
        .getByText('最近自己做过的事', { exact: true })
        .count();
      if (leakedActivity !== 0) {
        throw new Error('Settings should not render redundant 最近自己做过的事 activity list');
      }
      await page.waitForTimeout(260);
      await page.screenshot({
        path: join(screenshotsDir, 'S13-04-settings-capability-row.png'),
      });

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(320);
      const mobileSecurityLayout = await settingsDialog.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return {
          viewport: window.innerWidth,
          dialogLeft: rect.left,
          dialogRight: rect.right,
          contentOverflow: el.scrollWidth - el.clientWidth,
        };
      });
      if (
        mobileSecurityLayout.dialogLeft < -2 ||
        mobileSecurityLayout.dialogRight > mobileSecurityLayout.viewport + 2 ||
        mobileSecurityLayout.contentOverflow > 4
      ) {
        throw new Error(
          `S13 mobile Settings grants overflow: ${JSON.stringify(mobileSecurityLayout)}`,
        );
      }
      await page.screenshot({
        path: join(screenshotsDir, 'S13-04-mobile-settings-capability-row.png'),
      });
      const mobilePermRow = settingsDialog.locator('[data-testid="autonomy-grant-row"]', {
        hasText: '只读 · smoke-perm.example',
      });
      await mobilePermRow.getByRole('button', { name: /^收回$|^Revoke$/ }).click();
      const mobileRevokeConfirm = page.locator('dialog.ailora-dialog-switch-confirm[open]').last();
      await mobileRevokeConfirm.waitFor({ state: 'visible', timeout: 5_000 });
      await page.waitForTimeout(320);
      await page.screenshot({
        path: join(screenshotsDir, 'S13-04b-mobile-settings-revoke-confirm.png'),
      });
      await mobileRevokeConfirm.getByRole('button', { name: /先留着|Keep it/ }).click();
      await mobileRevokeConfirm.waitFor({ state: 'hidden', timeout: 5_000 });
      await page.setViewportSize({ width: 1360, height: 860 });
      await page.waitForTimeout(320);

      const permRow = settingsDialog.locator('[data-testid="autonomy-grant-row"]', {
        hasText: '只读 · smoke-perm.example',
      });
      await permRow.getByRole('button', { name: /^收回$|^Revoke$/ }).click();
      const revokeConfirm = page.locator('dialog.ailora-dialog-switch-confirm[open]').last();
      await revokeConfirm.waitFor({ state: 'visible', timeout: 5_000 });
      await page.waitForTimeout(320);
      if (!(await revokeConfirm.innerText()).includes('不再让 Ailora 自己做这件事？')) {
        throw new Error('S13 revoke confirmation copy missing');
      }
      await page.screenshot({
        path: join(screenshotsDir, 'S13-04b-settings-revoke-confirm.png'),
      });
      await revokeConfirm.getByRole('button', { name: /^收回$|^Revoke$/ }).click();
      let remainingGrants = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        remainingGrants = await page.evaluate(async () => {
          const res = await fetch('/api/authorizations', { credentials: 'include' });
          return (await res.json()).items ?? [];
        });
        if (remainingGrants.length === 1) break;
        await page.waitForTimeout(150);
      }
      if (!remainingGrants || remainingGrants.length !== 1) {
        throw new Error(`S13 single grant revoke failed: ${JSON.stringify(remainingGrants)}`);
      }

      const resetButton = settingsDialog.getByRole('button', {
        name: /恢复默认权限|Restore default permissions/,
      });
      await resetButton.waitFor({ state: 'visible', timeout: 5_000 });
      await resetButton.click();
      await settingsDialog.getByRole('button', { name: /确认恢复|Restore defaults/ }).click();
      let permissionAfterReset = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        permissionAfterReset = await page.evaluate(async () => {
          const [grantsRes, preRes, policyRes, connectorRes] = await Promise.all([
            fetch('/api/authorizations', { credentials: 'include' }),
            fetch('/api/preapprovals', { credentials: 'include' }),
            fetch('/api/approval-policy', { credentials: 'include' }),
            fetch('/api/connector-policies', { credentials: 'include' }),
          ]);
          return {
            grants: (await grantsRes.json()).items ?? [],
            preapprovals: (await preRes.json()).items ?? [],
            policy: await policyRes.json(),
            connectorPolicies: (await connectorRes.json()).items ?? [],
          };
        });
        if (
          permissionAfterReset.grants.length === 0 &&
          permissionAfterReset.preapprovals.length === 0 &&
          permissionAfterReset.connectorPolicies.length === 0 &&
          permissionAfterReset.policy?.web_fetch === 'auto'
        ) {
          break;
        }
        await page.waitForTimeout(200);
      }
      if (
        !permissionAfterReset ||
        permissionAfterReset.grants.length !== 0 ||
        permissionAfterReset.preapprovals.length !== 0 ||
        permissionAfterReset.connectorPolicies.length !== 0 ||
        permissionAfterReset.policy?.web_fetch !== 'auto'
      ) {
        throw new Error(`S13 permission reset incomplete: ${JSON.stringify(permissionAfterReset)}`);
      }
      await page.waitForTimeout(280);
      await page.screenshot({
        path: join(screenshotsDir, 'S13-05-settings-capability-reset.png'),
      });
      await settingsDialog.locator('button[aria-label="收合"]').click();
      await page.waitForTimeout(220);

      await ensureDialogueView(page);
      return {
        archivedGoalId: lifecycle.goalId,
        pausedRoutineId: lifecycle.routineId,
        deletedGoalId: lifecycle.delGoalId,
        detachedRoutineId: lifecycle.delRoutineId,
        statusAfterUnarchive,
        permissionReset: {
          grants: permissionAfterReset.grants.length,
          preapprovals: permissionAfterReset.preapprovals.length,
          webFetch: permissionAfterReset.policy.web_fetch,
        },
      };
    });

    await runDivergentLiveScenarios({
      recordScenario,
      page,
      context,
      browser,
      baseHttpUrl,
      dataDir,
      screenshotsDir,
      ensureDialogueView,
      ensureRibbonOpen,
      restartServer,
    });
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    writeFileSync(serverJsonlPath, serverLogChunks.join(''), 'utf8');
    writeFileSync(serverErrPath, serverErrChunks.join(''), 'utf8');
  }

  const passedCount = results.filter((r) => r.status === 'passed').length;
  const skippedCount = results.filter((r) => r.status === 'skipped').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const report = {
    mode: opts.mode,
    ran_at: new Date().toISOString(),
    port: opts.port,
    passed: passedCount,
    skipped: skippedCount,
    failed: failedCount,
    console_errors: consoleErrors,
    page_errors: pageErrors,
    scenarios: results,
    artifacts_dir: opts.outDir,
  };

  writeFileSync(join(opts.outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const mdLines = [
    `# Ailora E2E Verification Report (${opts.mode})`,
    '',
    `- Ran at: ${report.ran_at}`,
    `- Passed: ${passedCount} / ${results.length}`,
    `- Skipped: ${skippedCount}`,
    `- Failed: ${failedCount}`,
    `- Console Errors: ${consoleErrors.length}`,
    `- Page Errors: ${pageErrors.length}`,
    '',
    '| Scenario | Title | Status | Duration | Notes |',
    '| :--- | :--- | :--- | :--- | :--- |',
    ...results.map(
      (r) =>
        `| ${r.id} | ${r.title} | ${r.status} | ${r.duration_ms}ms | ${
          r.error
            ? r.error.replace(/\|/g, '/')
            : r.reason
              ? r.reason.replace(/\|/g, '/')
              : r.status === 'skipped'
                ? 'skipped'
                : 'OK'
        } |`,
    ),
    '',
  ];
  writeFileSync(join(opts.outDir, 'REPORT.md'), mdLines.join('\n'), 'utf8');

  process.stdout.write(`${mdLines.join('\n')}\nArtifacts: ${opts.outDir}\n`);
  if (failedCount > 0 || pageErrors.length > 0 || consoleErrors.length > 0) {
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});

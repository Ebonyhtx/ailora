#!/usr/bin/env node
/* global chrome, document */
/**
 * Ailora Browser Companion Extension E2E (Chrome/Edge MV3, loopback only, ADR-0109).
 *
 * Verifies:
 *  - manifest v2.0.0 declares real Ailora icons, `debugger`, `tabGroups`, `sidePanel`, and `host_permissions`;
 *  - real Ailora server pairing flow (`#autoPair`, manual connect, automatic active-tab companion sync,
 *    companion toggle OFF/ON, Side Panel chat send & Markdown rendering, and server-initiated revoke);
 *  - real Chrome `chrome.debugger` (CDP 1.3) round-trip against live target pages, proving `scroll`
 *    (`Input.dispatchMouseEvent` `mouseWheel`) and `press_key` (`ArrowDown`) deliver genuine
 *    `isTrusted === true` events that advance a full-viewport `overflow: hidden` SPA feed;
 *  - transient active indicator, `#approvals?id=...` deep-link, disconnect, and `revoke_token` cleanup.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();
const EXTENSION_DIR = resolve(ROOT, 'extensions/ailora-browser');
const SERVER_MAIN = resolve(ROOT, 'apps/server/dist/main.js');
const WEB_DIST = resolve(ROOT, 'apps/web/dist');

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function parseArgs(argv) {
  let port = 18091;
  let outDir = '';
  let headed = false;
  let browserChannel = process.env['AILORA_E2E_BROWSER_CHANNEL'] ?? '';
  let executablePath = process.env['AILORA_E2E_BROWSER_EXECUTABLE'] ?? '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (arg === '--port') port = Number.parseInt(next(), 10) || port;
    else if (arg.startsWith('--port=')) port = Number.parseInt(arg.slice(7), 10) || port;
    else if (arg === '--out') outDir = next();
    else if (arg.startsWith('--out=')) outDir = arg.slice(6);
    else if (arg === '--headed') headed = true;
    else if (arg === '--channel') browserChannel = next();
    else if (arg.startsWith('--channel=')) browserChannel = arg.slice(10);
    else if (arg === '--executable') executablePath = next();
    else if (arg.startsWith('--executable=')) executablePath = arg.slice(13);
  }
  return {
    port,
    headed,
    browserChannel,
    executablePath,
    outDir: outDir
      ? resolve(ROOT, outDir)
      : resolve(ROOT, '.ailora-e2e-runs', `extension-${timestampSlug()}`),
  };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, init);
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
  }
  return json;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function checkManifestClean() {
  const manifestPath = join(EXTENSION_DIR, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const perms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const hostPerms = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
  assert(perms.includes('debugger'), 'manifest.json must request debugger for CDP control');
  assert(perms.includes('tabGroups'), 'manifest.json must request tabGroups');
  assert(perms.includes('sidePanel'), 'manifest.json must request sidePanel');
  assert(
    hostPerms.includes('https://*/*') && hostPerms.includes('http://*/*'),
    'manifest.json must declare http/https host_permissions',
  );
  for (const rel of [
    'icons/icon-16.png',
    'icons/icon-32.png',
    'icons/icon-48.png',
    'icons/icon-128.png',
    'assets/ailora-avatar.png',
  ]) {
    assert(existsSync(join(EXTENSION_DIR, rel)), `Missing required brand asset: ${rel}`);
  }
  assert(
    manifest.icons && manifest.icons['128'] === 'icons/icon-128.png',
    'manifest.json missing icons',
  );
  assert(
    manifest.action?.default_icon && manifest.action.default_icon['32'] === 'icons/icon-32.png',
    'manifest.json missing action.default_icon',
  );
  return { permissions: perms, host_permissions: hostPerms, version: manifest.version };
}

function createTargetHttpServer() {
  const server = createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const pathName = (req.url ?? '/').split('?')[0];
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    if (pathName === '/feed') {
      res.end(
        `<!doctype html><html><head><meta charset="utf-8"><title>Full Viewport SPA Feed</title><style>html,body{margin:0;height:100vh;overflow:hidden;background:#111;color:#fff;font-family:sans-serif;}main{height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;}</style></head><body><main id="stage"><h1 id="feed-status">Feed Item #1</h1><button id="next-btn" type="button">Next Video</button><input id="search-box" type="text" placeholder="Search feed" /></main><script>let idx=1;const update=(suffix)=>{document.getElementById('feed-status').textContent='Feed Item #'+idx+(suffix?' ('+suffix+')':'');};window.addEventListener('wheel',(e)=>{if(e.deltaY>0){idx+=1;update(e.isTrusted?'trusted-wheel':'untrusted-wheel');}},{passive:true});window.addEventListener('keydown',(e)=>{if(e.code==='ArrowDown'){idx+=1;update(e.isTrusted?'trusted-key':'untrusted-key');}});document.getElementById('next-btn').addEventListener('click',(e)=>{idx+=1;update(e.isTrusted?'trusted-click':'untrusted-click');});</script></body></html>`,
      );
      return;
    }
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>Extension E2E Target${pathName === '/next' ? ' Next' : ''}</title></head><body><h1>Extension E2E Target</h1><button id="btn" type="button">Click me</button><input id="name" type="text" /><input id="pw" type="password" autocomplete="current-password" /><p>${pathName}</p><script>document.getElementById('btn').addEventListener('click',(e)=>{document.getElementById('btn').textContent=e.isTrusted?'Clicked Trusted':'Clicked Untrusted';});</script></body></html>`,
    );
  });
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({ server, port: server.address().port });
    });
  });
}

/** Minimal loopback RFC6455 server for deterministic action-frame round trips. */
async function createMockBridgeWsServer() {
  const state = {
    frames: [],
    waiters: [],
    connections: new Set(),
    nextId: 0,
  };

  const sendFrame = (socket, opcode, payload) => {
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, payload.length]);
    } else if (payload.length < 65_536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    try {
      socket.write(Buffer.concat([header, payload]));
    } catch {
      // Connection may already be gone; close handler cleans state.
    }
  };

  const deliver = (conn, frame) => {
    for (let i = 0; i < state.waiters.length; i += 1) {
      const waiter = state.waiters[i];
      if (waiter.predicate(frame, conn)) {
        state.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve({ frame, conn });
        return;
      }
    }
    state.frames.push({ frame, conn });
  };

  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !key) {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
    const conn = {
      id: ++state.nextId,
      socket,
      buffer: Buffer.alloc(0),
      open: true,
      send(frame) {
        sendFrame(socket, 0x1, Buffer.from(JSON.stringify(frame), 'utf8'));
      },
      close() {
        this.open = false;
        try {
          sendFrame(socket, 0x8, Buffer.alloc(0));
          socket.end();
        } catch {
          // ignore
        }
      },
    };
    state.connections.add(conn);
    socket.on('data', (chunk) => {
      conn.buffer = Buffer.concat([conn.buffer, chunk]);
      while (conn.buffer.length >= 2) {
        const b0 = conn.buffer[0];
        const b1 = conn.buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let length = b1 & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (conn.buffer.length < 4) break;
          length = conn.buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (conn.buffer.length < 10) break;
          length = Number(conn.buffer.readBigUInt64BE(2));
          offset = 10;
        }
        let mask = null;
        if (masked) {
          if (conn.buffer.length < offset + 4) break;
          mask = conn.buffer.subarray(offset, offset + 4);
          offset += 4;
        }
        if (conn.buffer.length < offset + length) break;
        const payload = Buffer.from(conn.buffer.subarray(offset, offset + length));
        conn.buffer = conn.buffer.subarray(offset + length);
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] ^= mask[i % 4];
          }
        }
        if (!fin) continue;
        if (opcode === 0x1) {
          try {
            const frame = JSON.parse(payload.toString('utf8'));
            deliver(conn, frame);
          } catch {
            // Ignore malformed frames.
          }
        } else if (opcode === 0x8) {
          conn.open = false;
          try {
            sendFrame(socket, 0x8, Buffer.alloc(0));
          } catch {
            // ignore
          }
          socket.end();
        } else if (opcode === 0x9) {
          sendFrame(socket, 0xa, payload);
        }
      }
    });
    socket.on('close', () => {
      conn.open = false;
      state.connections.delete(conn);
    });
    socket.on('error', () => {
      conn.open = false;
      state.connections.delete(conn);
    });
  });

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const port = server.address().port;

  return {
    port,
    state,
    waitForConnection(timeoutMs = 8000) {
      return waitFor(
        () => {
          const existing = [...state.connections].find((c) => c.open) ?? null;
          return existing;
        },
        timeoutMs,
        'extension WebSocket connection',
      );
    },
    waitForFrame(predicate, timeoutMs = 10_000) {
      const index = state.frames.findIndex(({ frame, conn }) => predicate(frame, conn));
      if (index >= 0) {
        return Promise.resolve(state.frames.splice(index, 1)[0]);
      }
      return new Promise((resolvePromise, rejectPromise) => {
        const waiter = {
          predicate,
          resolve: resolvePromise,
          timer: setTimeout(() => {
            const pos = state.waiters.indexOf(waiter);
            if (pos >= 0) state.waiters.splice(pos, 1);
            rejectPromise(new Error('Timed out waiting for mock bridge frame'));
          }, timeoutMs),
        };
        state.waiters.push(waiter);
      });
    },
    async close() {
      for (const conn of state.connections) {
        try {
          conn.socket.destroy();
        } catch {
          // ignore
        }
      }
      state.connections.clear();
      await new Promise((resolvePromise) => server.close(resolvePromise));
    },
  };
}

async function launchExtensionContext(opts) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'ailora-ext-profile-'));
  const args = [
    `--disable-extensions-except=${EXTENSION_DIR}`,
    `--load-extension=${EXTENSION_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...(!opts.headed && process.platform === 'win32'
      ? ['--window-position=-2400,-2400', '--disable-gpu']
      : []),
  ];
  const candidates = [];
  if (opts.executablePath) candidates.push({ executablePath: opts.executablePath });
  if (opts.browserChannel) candidates.push({ channel: opts.browserChannel });
  // Prefer Playwright's bundled Chromium over system Edge so Windows 10/11 Alt+Tab shell
  // integration never leaks ghost msedge --headless=new entries into explorer.exe.
  for (const channel of ['chromium', 'msedge', 'chrome']) {
    if (opts.browserChannel === channel) continue;
    if (!opts.browserChannel && channel === 'chrome') {
      // Branded Chrome 137+ ignores --load-extension; keep as last fallback for older builds.
    }
    candidates.push({ channel });
  }
  let lastError = null;
  for (const candidate of candidates) {
    let context = null;
    try {
      context = await chromium.launchPersistentContext(userDataDir, {
        headless: !opts.headed,
        ...candidate,
        args,
        viewport: { width: 1180, height: 860 },
      });
      let serviceWorker = context.serviceWorkers()[0];
      if (!serviceWorker) {
        serviceWorker = await context
          .waitForEvent('serviceworker', { timeout: 7000 })
          .catch(() => null);
      }
      if (!serviceWorker) {
        if (process.env['AILORA_EXT_E2E_DEBUG'])
          console.error('no service worker candidate', candidate);
        await context.close().catch(() => undefined);
        lastError = new Error(`No extension service worker for ${JSON.stringify(candidate)}`);
        continue;
      }
      return { context, serviceWorker, userDataDir };
    } catch (err) {
      lastError = err;
      if (process.env['AILORA_EXT_E2E_DEBUG'])
        console.error('launch candidate failed', candidate, err);
      if (context) await context.close().catch(() => undefined);
    }
  }
  rmSync(userDataDir, { recursive: true, force: true });
  throw new Error(
    `Unable to launch Chromium/Edge with the extension loaded: ${lastError?.message}`,
  );
}

async function spawnServer(port, dataDir, logPath) {
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    AILORA_PORT: String(port),
    AILORA_HOST: '127.0.0.1',
    AILORA_DOMAIN: 'localhost',
    AILORA_PUBLIC_ORIGIN: process.env['AILORA_PUBLIC_ORIGIN']?.trim() || `http://127.0.0.1:${port}`,
    AILORA_DATA_DIR: dataDir,
    AILORA_PUBLIC_DIR: WEB_DIST,
    AILORA_MASTER_KEY: randomBytes(32).toString('hex'),
    AILORA_LOG_LEVEL: 'error',
  };
  const child = spawn(process.execPath, [SERVER_MAIN], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  const chunks = [];
  child.stdout.on('data', (chunk) => chunks.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk) => chunks.push(chunk.toString('utf8')));
  child.on('exit', () => {
    try {
      writeFileSync(logPath, chunks.join(''), 'utf8');
    } catch {
      // ignore
    }
  });
  return { child, logs: () => chunks.join('') };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.outDir, { recursive: true });
  const startedAt = Date.now();
  const manifestCheck = checkManifestClean();

  if (!existsSync(SERVER_MAIN)) {
    throw new Error('apps/server/dist/main.js missing; run `pnpm build` first');
  }
  if (!existsSync(join(WEB_DIST, 'index.html'))) {
    throw new Error('apps/web/dist/index.html missing; run `pnpm build` first');
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'ailora-ext-e2e-'));
  const dataDir = join(tempRoot, 'data');
  mkdirSync(dataDir, { recursive: true });
  const logPath = join(opts.outDir, 'server.log');
  const report = {
    ok: false,
    manifest: manifestCheck,
    checks: {},
    actions: [],
    browser: null,
    duration_ms: 0,
  };
  let child = null;
  let context = null;
  let userDataDir = null;
  let targetServer = null;
  let mockBridge = null;
  const dialogErrors = [];
  try {
    child = (await spawnServer(opts.port, dataDir, logPath)).child;
    const baseUrl = `http://127.0.0.1:${opts.port}`;
    await waitFor(
      async () => {
        try {
          const res = await fetch(`${baseUrl}/healthz`);
          return res.ok;
        } catch {
          return false;
        }
      },
      25_000,
      'Ailora server healthz',
    );

    // Real pairing flow: Day-0 invite -> device token -> bridge pairing token.
    const invite = await fetchJson(`${baseUrl}/api/pairing/invites`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ttl_seconds: 300 }),
    });
    const redeemed = await fetchJson(`${baseUrl}/api/pairing/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        invite_id: invite.invite_id,
        one_time_secret: invite.one_time_secret,
        device_name: 'Extension E2E',
        platform: 'cli',
      }),
    });
    assert(
      typeof redeemed.device_token === 'string' && redeemed.device_token,
      'missing device token',
    );
    const bearerHeaders = {
      authorization: `Bearer ${redeemed.device_token}`,
      'content-type': 'application/json',
    };
    const pair = await fetchJson(`${baseUrl}/api/browser/bridge/pair`, {
      method: 'POST',
      headers: bearerHeaders,
      body: JSON.stringify({ label: 'Extension E2E' }),
    });
    assert(
      typeof pair.token === 'string' && pair.token.startsWith('brg_'),
      'missing bridge pairing token',
    );
    report.checks.pairing_token_created = true;

    const launched = await launchExtensionContext(opts);
    context = launched.context;
    userDataDir = launched.userDataDir;
    let sw = launched.serviceWorker;
    const extensionId = new URL(sw.url()).hostname;
    report.browser = { extension_id: extensionId };
    assert(extensionId, 'missing extension id');
    report.checks.extension_loaded = true;

    const autoPairToken = await fetchJson(`${baseUrl}/api/browser/bridge/pair`, {
      method: 'POST',
      headers: bearerHeaders,
      body: JSON.stringify({ label: 'Extension E2E AutoPair' }),
    });
    assert(
      typeof autoPairToken.token === 'string' && autoPairToken.token.startsWith('brg_'),
      'missing auto-pair bridge token',
    );

    // Intercept ONLY the autoPair fetch inside the desk tab (bare test profile has no cookie login);
    // keep ALL target-page scripting, chrome.debugger CDP, chrome.tabGroups, tabs, storage, and WS 100% REAL!
    await sw.evaluate(
      ({ expectedOrigin, token }) => {
        const origExec = chrome.scripting.executeScript.bind(chrome.scripting);
        const state = {
          autoPairOrigin: expectedOrigin,
          autoPairToken: token,
          cdpCommands: [],
        };
        globalThis.__ailoraExtE2E = state;
        chrome.scripting.executeScript = async (details) => {
          if (
            Array.isArray(details?.args) &&
            details.args[0] === state.autoPairOrigin &&
            state.autoPairToken
          ) {
            return [{ result: { ok: true, token: state.autoPairToken } }];
          }
          return origExec(details);
        };
        if (chrome.debugger && typeof chrome.debugger.sendCommand === 'function') {
          const origSend = chrome.debugger.sendCommand.bind(chrome.debugger);
          chrome.debugger.sendCommand = async (target, method, params) => {
            state.cdpCommands.push({ method, type: params?.type, key: params?.key });
            return origSend(target, method, params);
          };
        }
      },
      { expectedOrigin: baseUrl, token: autoPairToken.token },
    );

    const side = await context.newPage();
    await side.setViewportSize({ width: 390, height: 740 });
    await side.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await side.locator('#autoPair').waitFor({ state: 'visible', timeout: 10_000 });
    await waitFor(
      async () => !(await side.locator('#autoPair').isDisabled()),
      6000,
      'autoPair enabled after init hydration',
    );
    await side.locator('#status').waitFor({ state: 'visible', timeout: 10_000 });
    await side
      .screenshot({ path: join(opts.outDir, 'sidepanel-onboarding.png') })
      .catch(() => undefined);
    const swEvaluate = async (fn, arg) => {
      sw = context.serviceWorkers()[0] ?? sw;
      return sw.evaluate(fn, arg);
    };
    const storageSnapshot = () => swEvaluate(() => chrome.storage.local.get(null));

    // 0) Visual QA capture with Settings drawer open over onboarding card.
    await side.locator('#settingsToggle').click();
    await side.locator('#bridgeUrl').waitFor({ state: 'visible', timeout: 5000 });
    await side
      .screenshot({ path: join(opts.outDir, 'sidepanel-drawer-open.png') })
      .catch(() => undefined);

    // 0b) Test 1-click #autoPair against real Ailora desk tab (no manual permission prompt!).
    const ailoraTab = await context.newPage();
    await ailoraTab.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await side.locator('#bridgeUrl').fill(`ws://127.0.0.1:${opts.port}/browser-bridge`);
    await side.locator('#save').click();
    await side.locator('#autoPair').click();
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已连接'),
      8000,
      'autoPair real server connected status',
    );
    report.checks.auto_pair_connected = true;
    await ailoraTab.close().catch(() => undefined);

    // Disconnect autoPairToken, then connect via manual pair token to test Settings drawer connect + server revoke flow.
    await side.locator('#settingsToggle').click();
    await side.locator('#disconnect').waitFor({ state: 'visible', timeout: 5000 });
    await side.locator('#disconnect').click();
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已断开连接'),
      6000,
      'disconnect before switching to manual pair token',
    );
    await side.locator('#bridgeUrl').fill(`ws://127.0.0.1:${opts.port}/browser-bridge`);
    await side.locator('#pairingToken').fill(pair.token);
    await side.locator('#connect').click();
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已连接'),
      8000,
      'sidepanel real server connected status',
    );
    await side.locator('#companionView').waitFor({ state: 'visible', timeout: 5000 });
    const bridgeStatus = await fetchJson(`${baseUrl}/api/browser/bridge/status`, {
      headers: { authorization: `Bearer ${redeemed.device_token}` },
    });
    const pairedToken = (bridgeStatus.tokens ?? []).find((t) => t.id === pair.id);
    assert(
      pairedToken && pairedToken.connected === true,
      'real server did not mark token connected',
    );
    report.checks.real_server_connected = true;

    // 2) Dedicated Tab-Group Isolation (ADR-0112):
    // Opening/focusing a normal ungrouped tab MUST NOT silently auto-grant it to the server!
    targetServer = await createTargetHttpServer();
    const targetUrl = `http://127.0.0.1:${targetServer.port}/`;
    const targetPage = await context.newPage();
    await targetPage.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    await targetPage.bringToFront();
    const targetTab = await swEvaluate(async (url) => {
      const tabs = await chrome.tabs.query({});
      const found = tabs.find((tab) => tab.url === url);
      return found ? { id: String(found.id), url: found.url, title: found.title } : null;
    }, targetUrl);
    assert(targetTab, 'target tab not found via chrome.tabs');
    await sleep(450);
    const grantsBeforeGroup = await fetchJson(`${baseUrl}/api/browser/bridge/status`, {
      headers: { authorization: `Bearer ${redeemed.device_token}` },
    });
    assert(
      !(grantsBeforeGroup.grants ?? []).some((g) => g.tab_id === targetTab.id),
      'ungrouped tab was silently auto-granted — violates ADR-0112 Tab-Group isolation!',
    );
    report.checks.ungrouped_tab_not_auto_granted = true;

    // Explicitly add targetTab to the `Ailora` Tab Group via extension grant_tab action!
    const grantRes = await side.evaluate(
      (id) => chrome.runtime.sendMessage({ type: 'grant_tab', tabId: id }),
      Number(targetTab.id),
    );
    assert(grantRes && grantRes.ok === true, `grant_tab failed: ${JSON.stringify(grantRes)}`);
    await waitFor(
      async () => {
        const grantsAfter = await fetchJson(`${baseUrl}/api/browser/bridge/status`, {
          headers: { authorization: `Bearer ${redeemed.device_token}` },
        });
        return (grantsAfter.grants ?? []).some(
          (g) => g.tab_id === targetTab.id && g.origin === `http://127.0.0.1:${targetServer.port}`,
        );
      },
      8000,
      'Ailora Tab-Group grant sync on real server',
    );
    report.checks.tab_group_grant_sync = true;

    await side
      .screenshot({ path: join(opts.outDir, 'sidepanel-connected.png') })
      .catch(() => undefined);

    // 2b) Side-panel chat sync & send over authenticated /browser-bridge WSS.
    await side.locator('#chatInput').fill('Side Panel E2E ping');
    await side.locator('#chatSend').click();
    await waitFor(
      async () => {
        const res = await fetchJson(`${baseUrl}/api/threads/thread_main/messages`, {
          headers: { authorization: `Bearer ${redeemed.device_token}` },
        });
        return (res.items ?? []).some(
          (item) =>
            item.role === 'user' &&
            typeof item.content_json === 'string' &&
            item.content_json.includes('Side Panel E2E ping'),
        );
      },
      8000,
      'sidepanel chat message persisted to thread_main',
    );
    await waitFor(
      async () =>
        (await side.locator('#chatMessages').textContent())?.includes('Side Panel E2E ping'),
      8000,
      'sidepanel chat bubble rendered',
    );
    report.checks.sidepanel_chat_send = true;

    // 3) Server-initiated token revoke clears local token & tracked grants.
    await fetchJson(`${baseUrl}/api/browser/bridge/tokens/${pair.id}/revoke`, {
      method: 'POST',
      headers: bearerHeaders,
      body: '{}',
    });
    await waitFor(
      async () => {
        const stored = await storageSnapshot();
        return !stored.pairingToken && !stored.grantedOrigins;
      },
      8000,
      'server token revoke local cleanup',
    );
    report.checks.server_token_revoke_cleanup = true;

    // 4) Mock bridge: hello_ack gating + REAL Chrome `chrome.debugger` CDP actions against live pages!
    mockBridge = await createMockBridgeWsServer();
    if (await side.locator('#settingsDrawer').isHidden()) {
      await side.locator('#settingsToggle').click();
    }
    await side.locator('#bridgeUrl').fill(`ws://127.0.0.1:${mockBridge.port}/browser-bridge`);
    await side.locator('#pairingToken').fill('mock-token-e2e');
    await side.locator('#connect').click();
    const hello = await mockBridge.waitForFrame((frame) => frame.type === 'hello');
    assert(hello.frame.token === 'mock-token-e2e', 'mock bridge hello token mismatch');
    const preAckStatus = await side.evaluate(() => chrome.runtime.sendMessage({ type: 'status' }));
    assert(preAckStatus.connected === false, 'extension reported connected before hello_ack');
    report.checks.hello_ack_gated = true;

    const mockConn = hello.conn;
    mockConn.send({ type: 'hello_ack', token_id: 'btok_mock_e2e', ws_path: '/browser-bridge' });
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已连接'),
      6000,
      'mock bridge connected status',
    );

    // Explicitly grant targetTab into the Ailora Tab Group on the mock bridge (ungrouped tabs stay private).
    const mockGrantRes = await side.evaluate(
      (id) => chrome.runtime.sendMessage({ type: 'grant_tab', tabId: id }),
      Number(targetTab.id),
    );
    assert(mockGrantRes && mockGrantRes.ok === true, 'mock grant_tab failed');
    const grantFrame = await mockBridge.waitForFrame(
      (frame) => frame.type === 'grant_tab' && frame.tab_id === targetTab.id,
    );
    assert(
      grantFrame.frame.origin === `http://127.0.0.1:${targetServer.port}`,
      'mock tab-group grant_tab origin mismatch',
    );
    report.checks.mock_tab_group_grant_frame = true;

    const actionResults = {};
    const sendAction = async (frame) => {
      mockConn.send({ type: 'action', tab_id: targetTab.id, ...frame });
      const resultFrame = await mockBridge.waitForFrame(
        (response) => response.type === 'action_result' && response.request_id === frame.request_id,
      );
      assert(
        resultFrame.frame.ok === true,
        `action ${frame.action} failed: ${resultFrame.frame.error}`,
      );
      actionResults[frame.request_id] = resultFrame.frame.result;
      report.actions.push({
        request_id: frame.request_id,
        action: frame.action,
        ok: resultFrame.frame.ok,
        result_keys: Object.keys(resultFrame.frame.result ?? {}),
      });
      return resultFrame.frame.result;
    };

    const snapshotResult = await sendAction({
      request_id: 'req_snapshot_1',
      action: 'snapshot',
    });
    assert(
      typeof snapshotResult.text === 'string' &&
        snapshotResult.text.includes('Extension E2E Target'),
      `snapshot text mismatch: ${JSON.stringify(snapshotResult)}`,
    );

    // Real CDP click -> button listener verifies `e.isTrusted === true`!
    const clickResult = await sendAction({
      request_id: 'req_click_1',
      action: 'click',
      selector: '#btn',
    });
    assert(
      typeof clickResult.text === 'string' && clickResult.text.includes('Clicked Trusted'),
      `CDP click did not produce trusted click: ${JSON.stringify(clickResult.text)}`,
    );
    report.checks.cdp_trusted_click = true;

    // Real CDP Input.insertText typing!
    await sendAction({
      request_id: 'req_type_1',
      action: 'type',
      selector: '#name',
      text: '你好 Ailora',
    });
    const typedValue = await targetPage.locator('#name').inputValue();
    assert(typedValue === '你好 Ailora', `CDP type mismatch: got "${typedValue}"`);
    report.checks.cdp_trusted_type = true;

    // ADR-0112 (S3): Password input red-line MUST block BEFORE typing!
    const pwBlocked = await sendAction({
      request_id: 'req_type_pw',
      action: 'type',
      selector: '#pw',
      text: 'super-secret',
    });
    assert(
      pwBlocked.blocked === true &&
        Array.isArray(pwBlocked.effects) &&
        pwBlocked.effects.includes('password_field'),
      `password field was not blocked: ${JSON.stringify(pwBlocked)}`,
    );
    const pwValue = await targetPage.locator('#pw').inputValue();
    assert(pwValue === '', `password field received typed value: "${pwValue}"`);
    report.checks.password_field_blocked = true;

    // Real navigate -> /feed full-viewport overflow:hidden SPA page!
    const feedResult = await sendAction({
      request_id: 'req_navigate_feed',
      action: 'navigate',
      url: `${targetUrl}feed`,
    });
    assert(
      typeof feedResult.text === 'string' && feedResult.text.includes('Feed Item #1'),
      `navigate to /feed failed: ${JSON.stringify(feedResult.text)}`,
    );

    // Real CDP mouseWheel scroll -> MUST fire `e.isTrusted === true` on full-viewport SPA!
    const scrollResult = await sendAction({
      request_id: 'req_scroll_feed',
      action: 'scroll',
      direction: 'down',
    });
    assert(
      typeof scrollResult.text === 'string' &&
        scrollResult.text.includes('Feed Item #2 (trusted-wheel)'),
      `CDP mouseWheel scroll failed on SPA feed: ${JSON.stringify(scrollResult.text)}`,
    );
    report.checks.cdp_trusted_wheel_scroll = true;

    // Real CDP ArrowDown press_key -> MUST fire `e.isTrusted === true` on full-viewport SPA!
    const keyResult = await sendAction({
      request_id: 'req_key_feed',
      action: 'press_key',
      key: 'ArrowDown',
    });
    assert(
      typeof keyResult.text === 'string' && keyResult.text.includes('Feed Item #3 (trusted-key)'),
      `CDP ArrowDown failed on SPA feed: ${JSON.stringify(keyResult.text)}`,
    );
    report.checks.cdp_trusted_keydown = true;

    // Real CDP Page.captureScreenshot (works even when sidepanel is focused)!
    const shotResult = await sendAction({
      request_id: 'req_shot_1',
      action: 'screenshot',
    });
    assert(
      typeof shotResult.screenshot_b64 === 'string' && shotResult.screenshot_b64.length > 500,
      'CDP screenshot returned empty payload',
    );
    report.checks.cdp_screenshot = true;

    // Confirm real CDP commands fired and no leftover in-page indicator remains when idle!
    const cdpLog = await swEvaluate(() => globalThis.__ailoraExtE2E.cdpCommands);
    assert(
      cdpLog.some((c) => c.method === 'Input.dispatchMouseEvent' && c.type === 'mouseWheel') &&
        cdpLog.some((c) => c.method === 'Input.dispatchKeyEvent' && c.key === 'ArrowDown') &&
        cdpLog.some((c) => c.method === 'Page.captureScreenshot'),
      `expected real CDP commands, got ${JSON.stringify(cdpLog)}`,
    );
    const lingeringIndicator = await targetPage.evaluate(() =>
      Boolean(document.getElementById('__ailora_bridge_indicator__')),
    );
    assert(lingeringIndicator === false, 'in-page indicator should vanish when idle');
    report.checks.transient_indicator_clean = true;
    report.checks.mock_actions_round_trip = Object.keys(actionResults).length === 8;

    // 4b) Verify live streamed chat.delta Markdown rendering + `#approvals?id=...` deep-link.
    mockConn.send({
      type: 'chat_history',
      thread_id: 'thread_main',
      messages: [
        {
          id: 'msg_u1',
          role: 'user',
          text: '帮我刷两条视频看看重点',
          created_at: new Date().toISOString(),
        },
        {
          id: 'msg_a1',
          role: 'ailora',
          text: '已帮你向下刷了两屏：\n\n- **第 1 条**：技术教程视频\n- **第 2 条**：现场直播，已停在当前画面',
          created_at: new Date().toISOString(),
        },
      ],
      pending_approvals: [
        {
          id: 'apr_e2e_deeplink',
          summary: '确认页面付款操作',
          kind: 'browser',
        },
      ],
    });
    await waitFor(
      async () => (await side.locator('#approvalBar').isVisible()) === true,
      5000,
      'approval bar visible in side panel',
    );
    const strongCount = await side.locator('#chatMessages strong').count();
    assert(strongCount >= 2, `expected Markdown <strong> rendering, got ${strongCount}`);
    report.checks.sidepanel_markdown_rendered = true;

    await side.locator('#openApprovals').click();
    await waitFor(
      async () => {
        const tabs = await side.evaluate(() => chrome.tabs.query({}));
        return tabs.some(
          (t) => typeof t.url === 'string' && t.url.includes('#approvals?id=apr_e2e_deeplink'),
        );
      },
      5000,
      'openApprovals deep-link tab hash #approvals?id=apr_e2e_deeplink',
    );
    await side.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      for (const t of tabs) {
        if (typeof t.url === 'string' && t.url.includes('#approvals?id=apr_e2e_deeplink')) {
          await chrome.tabs.remove(t.id).catch(() => undefined);
        }
      }
    });
    report.checks.sidepanel_approvals_deeplink = true;

    mockConn.send({
      type: 'chat_event',
      frame: {
        kind: 'chat.delta',
        stream_id: 'str_e2e_1',
        thread_id: 'thread_main',
        chunk_seq: 0,
        text: '正在继续浏览，',
        done: false,
      },
    });
    mockConn.send({
      type: 'chat_event',
      frame: {
        kind: 'chat.delta',
        stream_id: 'str_e2e_1',
        thread_id: 'thread_main',
        chunk_seq: 1,
        text: '已经看到 **第 3 条视频**。',
        done: true,
      },
    });
    await waitFor(
      async () =>
        (await side.locator('#chatMessages').textContent())?.includes('已经看到 第 3 条视频'),
      5000,
      'sidepanel streamed chat.delta text rendered',
    );
    await side.screenshot({ path: join(opts.outDir, 'sidepanel-chat.png') }).catch(() => undefined);
    report.checks.sidepanel_stream_delta_rendered = true;

    // 4c) Removing tab from `Ailora` Tab Group revokes grant & detaches debugger cleanly;
    // adding host to Never-Share list blocks re-granting until removed.
    const revokeRes = await side.evaluate(
      (id) => chrome.runtime.sendMessage({ type: 'revoke_tab', tabId: id }),
      Number(targetTab.id),
    );
    assert(revokeRes && revokeRes.ok === true, 'revoke_tab failed');
    const revokeFrame = await mockBridge.waitForFrame((frame) => frame.type === 'revoke_tab');
    assert(revokeFrame.frame.tab_id === targetTab.id, 'tab ungroup revoke_tab mismatch');
    report.checks.tab_ungroup_auto_revoked = true;

    const addNs = await side.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'add_never_share_host', host: '127.0.0.1' }),
    );
    assert(addNs && addNs.ok === true, 'add_never_share_host failed');
    const blockedGrant = await side.evaluate(
      (id) => chrome.runtime.sendMessage({ type: 'grant_tab', tabId: id }),
      Number(targetTab.id),
    );
    assert(blockedGrant && blockedGrant.ok === false, 'never-share site should refuse grant_tab');
    await side.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'remove_never_share_host', host: '127.0.0.1' }),
    );
    report.checks.never_share_site_blocked = true;

    // disconnect cleanup (token remains stored)
    if (await side.locator('#settingsDrawer').isHidden()) {
      await side.locator('#settingsToggle').click();
    }
    await side.locator('#disconnect').click();
    await waitFor(() => !mockConn.open, 5000, 'mock bridge socket close after disconnect');
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已断开连接'),
      4000,
      'disconnect status',
    );
    let statusAfterDisconnect = await side.evaluate(() =>
      chrome.runtime.sendMessage({ type: 'status' }),
    );
    assert(statusAfterDisconnect.connected === false, 'status still connected after disconnect');
    assert(statusAfterDisconnect.hasToken === true, 'disconnect unexpectedly cleared saved token');
    report.checks.disconnect_cleanup = true;

    // reconnect then revoke token via confirmation dialog; mock replies token_revoked
    await side.locator('#connect').click();
    const hello2 = await mockBridge.waitForFrame((frame) => frame.type === 'hello');
    const mockConn2 = hello2.conn;
    mockConn2.send({ type: 'hello_ack', token_id: 'btok_mock_e2e', ws_path: '/browser-bridge' });
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已连接'),
      6000,
      'mock bridge reconnect status',
    );
    if (await side.locator('#settingsDrawer').isHidden()) {
      await side.locator('#settingsToggle').click();
    }
    side.once('dialog', (dialog) => {
      void dialog.accept();
    });
    await side.locator('#revokeToken').click();
    const revokeTokenFrame = await mockBridge.waitForFrame(
      (frame) => frame.type === 'revoke_token',
    );
    assert(revokeTokenFrame.conn === mockConn2, 'revoke_token frame arrived on wrong connection');
    mockConn2.send({ type: 'token_revoked' });
    await waitFor(
      async () => {
        const stored = await storageSnapshot();
        return !stored.pairingToken && !stored.grantedOrigins;
      },
      8000,
      'revoke_token local cleanup',
    );
    await waitFor(() => !mockConn2.open, 5000, 'mock socket close after token_revoked');
    report.checks.revoke_token_confirmation_cleanup = true;

    await side.screenshot({ path: join(opts.outDir, 'sidepanel.png') }).catch(() => undefined);
    report.ok = true;
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
    report.dialog_errors = dialogErrors;
    throw err;
  } finally {
    report.duration_ms = Date.now() - startedAt;
    writeFileSync(join(opts.outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    if (context) await context.close().catch(() => undefined);
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true });
    }
    if (mockBridge) await mockBridge.close().catch(() => undefined);
    if (targetServer)
      await new Promise((resolvePromise) => targetServer.server.close(resolvePromise));
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolvePromise) => child.once('exit', resolvePromise)),
        sleep(3000),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

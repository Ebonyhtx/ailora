#!/usr/bin/env node
/* global chrome, document */
/**
 * Ailora Browser Extension E2E (Chrome/Edge MV3, loopback only).
 *
 * Verifies:
 *  - manifest no longer requests `debugger` and extension code has no chrome.debugger usage;
 *  - real Ailora server pairing token flow (auth bootstrap -> bridge/pair -> sidepanel connect),
 *    explicit tab grant, and server-initiated token revoke clearing local storage/permissions;
 *  - local mock bridge WebSocket round-trips action frames (snapshot/navigate/click/type/scroll),
 *    tab revoke, disconnect cleanup, and revoke_token confirmation cleanup.
 *
 * No external network is used. Chrome/Edge native permission prompts and scripting execution are
 * stubbed inside the loaded extension service worker so the test can run headless in CI while
 * still exercising tabs/storage/sidepanel/WebSocket wiring.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
  const optionalPerms = Array.isArray(manifest.optional_permissions)
    ? manifest.optional_permissions
    : [];
  const perms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  assert(!optionalPerms.includes('debugger'), 'manifest.json still requests optional debugger');
  assert(!perms.includes('debugger'), 'manifest.json must not request debugger');
  for (const name of readdirSync(EXTENSION_DIR)) {
    if (!/\.(?:js|html)$/.test(name)) continue;
    const text = readFileSync(join(EXTENSION_DIR, name), 'utf8');
    assert(!text.includes('chrome.debugger'), `${name} references chrome.debugger`);
  }
  return { permissions: perms, optional_permissions: optionalPerms };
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
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><title>Extension E2E Target${pathName === '/next' ? ' Next' : ''}</title></head><body><h1>Extension E2E Target</h1><button id="btn" type="button">Click me</button><input id="name" type="text" /><p>${pathName}</p></body></html>`,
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
  ];
  const candidates = [];
  if (opts.executablePath) candidates.push({ executablePath: opts.executablePath });
  if (opts.browserChannel) candidates.push({ channel: opts.browserChannel });
  for (const channel of ['msedge', 'chromium', 'chrome']) {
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

    // Stub native permission prompts / tab scripting while keeping tabs/storage/WS wiring real.
    await sw.evaluate(() => {
      const state = { requested: [], removed: [], scripting: 0 };
      globalThis.__ailoraExtE2E = state;
      chrome.permissions.request = async (perm) => {
        state.requested.push(perm);
        return true;
      };
      chrome.permissions.remove = async (perm) => {
        state.removed.push(perm);
        return true;
      };
      chrome.scripting.executeScript = async () => {
        state.scripting += 1;
        return [
          {
            result: {
              text: 'Extension E2E target body',
              is_login_page: false,
              has_captcha: false,
              looks_like_payment: false,
            },
          },
        ];
      };
    });

    const side = await context.newPage();
    await side.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await side.locator('#bridgeUrl').waitFor({ state: 'visible', timeout: 10_000 });
    await side.locator('#status').waitFor({ state: 'visible', timeout: 10_000 });
    const swEvaluate = async (fn, arg) => {
      sw = context.serviceWorkers()[0] ?? sw;
      return sw.evaluate(fn, arg);
    };
    const storageSnapshot = () => swEvaluate(() => chrome.storage.local.get(null));
    const stubState = () => swEvaluate(() => globalThis.__ailoraExtE2E);

    // 1) Connect to the real Ailora server through the sidepanel UI.
    await side.locator('#bridgeUrl').fill(`ws://127.0.0.1:${opts.port}/browser-bridge`);
    await side.locator('#pairingToken').fill(pair.token);
    await side.locator('#connect').click();
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已连接到本机 Ailora'),
      8000,
      'sidepanel real server connected status',
    );
    const bridgeStatus = await fetchJson(`${baseUrl}/api/browser/bridge/status`, {
      headers: { authorization: `Bearer ${redeemed.device_token}` },
    });
    const pairedToken = (bridgeStatus.tokens ?? []).find((t) => t.id === pair.id);
    assert(
      pairedToken && pairedToken.connected === true,
      'real server did not mark token connected',
    );
    report.checks.real_server_connected = true;

    // Target HTTP page for explicit tab grant.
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

    // 2) Explicit tab grant from sidepanel UI.
    await side.evaluate(() => document.getElementById('grant').click());
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已授权'),
      8000,
      'tab grant status',
    );
    const grantsAfter = await fetchJson(`${baseUrl}/api/browser/bridge/status`, {
      headers: { authorization: `Bearer ${redeemed.device_token}` },
    });
    assert(
      (grantsAfter.grants ?? []).some(
        (g) => g.tab_id === targetTab.id && g.origin === `http://127.0.0.1:${targetServer.port}`,
      ),
      'real server bridge status missing active tab grant',
    );
    const storedAfterGrant = await storageSnapshot();
    assert(
      storedAfterGrant.grantedOrigins &&
        storedAfterGrant.grantedOrigins[targetTab.id] === `http://127.0.0.1:${targetServer.port}`,
      'extension storage missing granted origin',
    );
    let stubs = await stubState();
    assert(
      stubs.requested.some(
        (p) =>
          Array.isArray(p.origins) && p.origins.includes(`http://127.0.0.1:${targetServer.port}/*`),
      ),
      'grant did not request the exact origin host permission',
    );
    report.checks.tab_granted = true;

    // 3) Server-initiated token revoke clears local token, tracked grants, and host permissions.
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
    stubs = await stubState();
    assert(
      stubs.removed.some(
        (p) =>
          Array.isArray(p.origins) && p.origins.includes(`http://127.0.0.1:${targetServer.port}/*`),
      ),
      'server token revoke did not remove host permission',
    );
    report.checks.server_token_revoke_cleanup = true;

    // 4) Mock bridge: grant/action/revoke_tab/disconnect/revoke_token round trips.
    mockBridge = await createMockBridgeWsServer();
    await side.locator('#bridgeUrl').fill(`ws://127.0.0.1:${mockBridge.port}/browser-bridge`);
    await side.locator('#pairingToken').fill('mock-token-e2e');
    await side.locator('#connect').click();
    const hello = await mockBridge.waitForFrame((frame) => frame.type === 'hello');
    assert(hello.frame.token === 'mock-token-e2e', 'mock bridge hello token mismatch');
    const mockConn = hello.conn;
    mockConn.send({ type: 'hello_ack', token_id: 'btok_mock_e2e', ws_path: '/browser-bridge' });
    await waitFor(
      async () => (await side.locator('#status').textContent())?.includes('已连接到本机 Ailora'),
      6000,
      'mock bridge connected status',
    );

    await targetPage.bringToFront();
    await side.evaluate(() => document.getElementById('grant').click());
    const grantFrame = await mockBridge.waitForFrame((frame) => frame.type === 'grant_tab');
    assert(grantFrame.frame.tab_id === targetTab.id, 'mock grant_tab tab id mismatch');
    assert(
      grantFrame.frame.origin === `http://127.0.0.1:${targetServer.port}`,
      'mock grant_tab origin mismatch',
    );
    report.checks.mock_grant_tab_frame = true;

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
      snapshotResult.text === 'Extension E2E target body' && snapshotResult.url === targetUrl,
      'snapshot action result mismatch',
    );
    const navigateResult = await sendAction({
      request_id: 'req_navigate_1',
      action: 'navigate',
      url: `${targetUrl}next`,
    });
    assert(
      typeof navigateResult.url === 'string' && navigateResult.url.endsWith('/next'),
      'navigate action did not update tab URL',
    );
    await sendAction({ request_id: 'req_click_1', action: 'click', selector: '#btn' });
    await sendAction({
      request_id: 'req_type_1',
      action: 'type',
      selector: '#name',
      text: 'hello',
    });
    await sendAction({ request_id: 'req_scroll_1', action: 'scroll', direction: 'down' });
    report.checks.mock_actions_round_trip = Object.keys(actionResults).length === 5;

    // tab revoke
    await targetPage.bringToFront();
    await side.evaluate(() => document.getElementById('revoke').click());
    const revokeFrame = await mockBridge.waitForFrame((frame) => frame.type === 'revoke_tab');
    assert(revokeFrame.frame.tab_id === targetTab.id, 'mock revoke_tab tab id mismatch');
    await waitFor(
      async () => {
        const stored = await storageSnapshot();
        return stored.grantedOrigins && Object.keys(stored.grantedOrigins).length === 0;
      },
      5000,
      'tab revoke storage cleanup',
    );
    report.checks.tab_revoke_cleanup = true;

    // disconnect cleanup (token remains stored)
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
      async () => (await side.locator('#status').textContent())?.includes('已连接到本机 Ailora'),
      6000,
      'mock bridge reconnect status',
    );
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

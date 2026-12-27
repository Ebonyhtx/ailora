#!/usr/bin/env node
/* global Buffer, console, process, setTimeout, URL */
/**
 * Managed browser sidecar entrypoint.
 *
 * Recent Chromium builds bind their DevTools HTTP/WebSocket endpoint to loopback only, while
 * core connects to `http://ailora-browser:9222` over the internal Compose network. This small
 * bridge launches the image's real Chromium with CDP on a loopback-only internal port and
 * exposes the standard CDP HTTP/WS endpoint on the container network. Every request must carry
 * the shared control token, an exact allowed Host, and (when present) an allowlisted Origin;
 * JSON/WS responses rewrite only the advertised loopback authority. It never serves `/api` or
 * main-app data.
 */
import { timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildChromiumEnv } from './sanitized-env.mjs';
import { startBrowserSsrfProxy } from './ssrf-proxy.mjs';

const publicPort = Number.parseInt(process.env.AILORA_BROWSER_CDP_PORT ?? '9222', 10);
const internalPort = Number.parseInt(process.env.AILORA_BROWSER_INTERNAL_CDP_PORT ?? '9223', 10);
const allowedHost = (process.env.AILORA_BROWSER_ALLOWED_HOST ?? `ailora-browser:${publicPort}`)
  .trim()
  .toLowerCase();
const controlToken = (process.env.AILORA_BROWSER_CDP_TOKEN ?? '').trim();
const configuredOrigins = (process.env.AILORA_BROWSER_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((entry) => entry.trim().toLowerCase())
  .filter((entry) => entry.length > 0);
const allowedOrigins = new Set(
  configuredOrigins.length > 0 ? configuredOrigins : [`http://${allowedHost}`],
);

if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:]+\]):\d{1,5}$/u.test(allowedHost)) {
  console.error(`[browser-sidecar] invalid AILORA_BROWSER_ALLOWED_HOST: ${allowedHost}`);
  process.exit(1);
}
if (controlToken.length < 32) {
  console.error('[browser-sidecar] AILORA_BROWSER_CDP_TOKEN (>=32 chars) is required');
  process.exit(1);
}

const expectedTokenBytes = Buffer.from(controlToken, 'utf8');

function tokenMatches(value) {
  if (typeof value !== 'string') return false;
  const receivedBytes = Buffer.from(value, 'utf8');
  if (receivedBytes.length !== expectedTokenBytes.length) return false;
  return timingSafeEqual(receivedBytes, expectedTokenBytes);
}

function pathAllowed(rawUrl) {
  let pathname;
  try {
    pathname = new URL(rawUrl ?? '/', 'http://sidecar.invalid').pathname;
  } catch {
    return false;
  }
  return pathname === '/json' || pathname.startsWith('/json/') || pathname.startsWith('/devtools/');
}

function requestAllowed(req) {
  const host = typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
  if (!host || host !== allowedHost) return false;
  const token = req.headers['x-ailora-browser-token'];
  if (!tokenMatches(Array.isArray(token) ? token[0] : token)) return false;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.trim().length > 0) {
    if (!allowedOrigins.has(origin.trim().toLowerCase())) return false;
  }
  return pathAllowed(req.url);
}

function findChromium() {
  const override = (process.env.AILORA_BROWSER_EXECUTABLE ?? '').trim();
  if (override && existsSync(override)) {
    return { path: override, headlessShell: /headless[-_]?shell/iu.test(override) };
  }
  const root =
    (process.env.PLAYWRIGHT_BROWSERS_PATH ?? '/ms-playwright').trim() || '/ms-playwright';
  let entries = [];
  try {
    entries = readdirSync(root).sort().reverse();
  } catch {
    entries = [];
  }
  // Prefer the headless shell: the Playwright image ships it for headless CDP work and it runs
  // under the hardened read-only/rootless container profile.
  for (const name of entries) {
    if (!name.startsWith('chromium_headless_shell-')) continue;
    for (const sub of ['chrome-headless-shell-linux64', 'chrome-headless-shell-linux']) {
      const candidate = join(root, name, sub, 'chrome-headless-shell');
      if (existsSync(candidate)) return { path: candidate, headlessShell: true };
    }
  }
  for (const name of entries) {
    if (!name.startsWith('chromium-')) continue;
    for (const sub of ['chrome-linux64', 'chrome-linux']) {
      const candidate = join(root, name, sub, 'chrome');
      if (existsSync(candidate)) return { path: candidate, headlessShell: false };
    }
  }
  throw new Error(`No Chromium executable found under ${root}`);
}

function rewriteAuthority(value, authority) {
  if (typeof value === 'string') {
    let out = value;
    for (const internal of [
      `127.0.0.1:${internalPort}`,
      `localhost:${internalPort}`,
      `[::1]:${internalPort}`,
    ]) {
      out = out.split(internal).join(authority);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((entry) => rewriteAuthority(entry, authority));
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      value[key] = rewriteAuthority(value[key], authority);
    }
    return value;
  }
  return value;
}

let ssrfProxy;
let chromium;
try {
  ssrfProxy = await startBrowserSsrfProxy();
  const executable = findChromium();
  const profileDir = mkdtempSync(join(tmpdir(), 'ailora-browser-profile-'));
  const allowedOriginsArg = [...allowedOrigins].join(',');
  const args = [
    ...(executable.headlessShell ? [] : ['--headless=new']),
    // The Playwright image ships no SUID sandbox helper and Docker blocks Chromium's user
    // namespace sandbox; the container still runs non-root, read-only, cap_drop=ALL, and
    // no-new-privileges with no published host port, and CDP requires the shared token.
    // Route all outbound HTTP/HTTPS/WS/redirect traffic through our loopback DNS-pinned SSRF
    // proxy so Chromium keeps native SOP/CORS/cookies/redirects while private/internal/metadata
    // IPs and DNS rebinding are blocked structurally at the socket boundary.
    // ADR-0086: use ANGLE SwiftShader software WebGL instead of `--disable-gpu` so headless
    // clean-room verification can render legitimate Three.js / WebGL 3D apps.
    '--no-sandbox',
    `--proxy-server=http://127.0.0.1:${ssrfProxy.port}`,
    '--proxy-bypass-list=<-loopback>',
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-quic',
    '--disable-blink-features=AutomationControlled',
    '--use-gl=angle',
    '--use-angle=swiftshader-webgl',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--disable-dev-shm-usage',
    '--disable-background-networking',
    '--disable-crash-reporter',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-allow-origins=${allowedOriginsArg}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${internalPort}`,
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ];
  chromium = spawn(executable.path, args, {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: buildChromiumEnv(process.env),
  });
  chromium.once('error', (error) => {
    console.error(`[browser-sidecar] failed to start Chromium: ${String(error)}`);
    process.exit(1);
  });
  chromium.once('exit', (code, signal) => {
    console.error(
      `[browser-sidecar] Chromium exited (code=${String(code)}, signal=${String(signal)})`,
    );
    process.exit(1);
  });
} catch (error) {
  console.error(`[browser-sidecar] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

function shutdown() {
  try {
    chromium?.kill('SIGTERM');
  } catch {
    // ignore shutdown races
  }
  void ssrfProxy?.close().catch(() => undefined);
  setTimeout(() => process.exit(0), 500).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

function denyHttp(res) {
  const body = JSON.stringify({ error: 'forbidden' });
  res.writeHead(403, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
  });
  res.end(body);
}

function denyUpgrade(socket) {
  try {
    socket.write(
      'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n',
    );
  } catch {
    // ignore socket races
  }
  socket.destroy();
}

const server = createServer((req, res) => {
  if (!requestAllowed(req)) {
    denyHttp(res);
    return;
  }
  const headers = { ...req.headers, host: `127.0.0.1:${internalPort}` };
  delete headers['accept-encoding'];
  delete headers['x-ailora-browser-token'];
  const upstream = httpRequest(
    {
      host: '127.0.0.1',
      port: internalPort,
      method: req.method,
      path: req.url ?? '/',
      headers,
    },
    (upstreamRes) => {
      const contentType = String(upstreamRes.headers['content-type'] ?? '').toLowerCase();
      const expectsJson = contentType.includes('json') || (req.url ?? '').startsWith('/json');
      if (expectsJson) {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          let text = Buffer.concat(chunks).toString('utf8');
          try {
            text = JSON.stringify(rewriteAuthority(JSON.parse(text), allowedHost));
          } catch {
            // Keep non-JSON error bodies intact.
          }
          const outHeaders = { ...upstreamRes.headers };
          delete outHeaders['content-encoding'];
          outHeaders['cache-control'] = 'no-store';
          outHeaders['content-length'] = String(Buffer.byteLength(text, 'utf8'));
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
          res.end(text);
        });
      } else {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    },
  );
  upstream.once('error', () => {
    if (!res.headersSent) {
      const body = JSON.stringify({ error: 'browser sidecar not ready' });
      res.writeHead(503, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'content-length': String(Buffer.byteLength(body, 'utf8')),
      });
      res.end(body);
    } else {
      res.destroy();
    }
  });
  req.pipe(upstream);
});

server.on('upgrade', (req, socket, head) => {
  if (!requestAllowed(req)) {
    denyUpgrade(socket);
    return;
  }
  upstreamConnect(req, socket, head);
});

function upstreamConnect(req, socket, head) {
  const upstream = netConnect(internalPort, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const key = req.rawHeaders[index];
      const value = req.rawHeaders[index + 1];
      if (key === undefined || value === undefined) continue;
      const lower = key.toLowerCase();
      if (lower === 'x-ailora-browser-token') continue;
      if (lower === 'host') {
        lines.push(`Host: 127.0.0.1:${internalPort}`);
      } else {
        lines.push(`${key}: ${value}`);
      }
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.once('error', () => socket.destroy());
  socket.once('error', () => upstream.destroy());
}

server.listen(publicPort, '0.0.0.0', () => {
  console.log(
    `[browser-sidecar] CDP bridge listening on 0.0.0.0:${publicPort} -> 127.0.0.1:${internalPort}`,
  );
});

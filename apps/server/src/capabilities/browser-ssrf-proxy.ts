/**
 * In-process loopback DNS-pinned HTTP/CONNECT/WebSocket SSRF egress proxy for the on-demand
 * local Playwright browser driver (ADR-0092).
 *
 * Parity with `deploy/browser-sidecar/ssrf-proxy.mjs` while sharing `@ailora/protocol`'s
 * single-source `isBlockedIpAddress` / `normalizeEgressHostname` / `isInternalEgressHostname`
 * classification. Every HTTP request, HTTPS CONNECT tunnel, multi-hop 3xx redirect, subresource,
 * worker, download, and WebSocket (`ws://` / `wss://`) passes through this proxy at the TCP
 * socket layer so private/loopback/link-local/metadata targets and DNS-rebinding TOCTOU are
 * blocked structurally before any upstream socket is opened.
 */
import { lookup as dnsLookupPromise } from 'node:dns/promises';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import {
  AiloraError,
  isBlockedIpAddress,
  isInternalEgressHostname,
  normalizeEgressHostname,
} from '@ailora/protocol';
import { normalizeHttpProxyUrl } from '../config/env.js';

const SOCKET_IDLE_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_CONNECTIONS = 128;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface ProxyResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type ProxyDnsLookup = (hostname: string) => Promise<readonly ProxyResolvedAddress[]>;
export type ProxySocketConnector = (
  address: string,
  family: 4 | 6,
  port: number,
) => Promise<Socket>;

export type ProxyTargetDecision =
  | {
      readonly ok: true;
      readonly host: string;
      readonly port: number;
      readonly addresses: readonly ProxyResolvedAddress[];
    }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 502;
      readonly reason: string;
    };

export interface BrowserSsrfProxyOptions {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly dnsLookup?: ProxyDnsLookup | undefined;
  readonly connectSocket?: ProxySocketConnector | undefined;
  readonly maxConnections?: number | undefined;
  /**
   * Optional host HTTP proxy URL (e.g. from HTTPS_PROXY/HTTP_PROXY) chained strictly AFTER
   * `validateBrowserProxyTarget()` blocks private/loopback/link-local/metadata destinations.
   */
  readonly upstreamProxyUrl?: string | undefined;
  /**
   * Optional per-job egress host allowlist (exact hostname, `*.suffix`, or `*`).
   * Applied strictly in addition to SSRF private-IP blocking.
   */
  readonly allowedHosts?: readonly string[] | undefined;
}

function stripIpv6Brackets(hostname: string): string {
  const trimmed = hostname.trim();
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

function formatHostPortForHttp(host: string, port: number): string {
  const bare = stripIpv6Brackets(host);
  return bare.includes(':') ? `[${bare}]:${port}` : `${bare}:${port}`;
}

function matchesAllowedEgressHost(hostname: string, allowlist: readonly string[]): boolean {
  const normalized = stripIpv6Brackets(hostname).toLowerCase().replace(/\.$/, '');
  if (!normalized) return false;
  for (const rawEntry of allowlist) {
    const entry = rawEntry.trim().toLowerCase().replace(/\.$/, '');
    if (!entry) continue;
    if (entry === '*') return true;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(2);
      if (suffix && normalized.endsWith(`.${suffix}`) && normalized.length > suffix.length + 1) {
        return true;
      }
      continue;
    }
    if (normalized === entry) return true;
  }
  return false;
}

/**
 * Extracts a valid host HTTP proxy URL from standard proxy env vars (`HTTPS_PROXY`/`HTTP_PROXY`).
 * Returns `undefined` if absent or malformed so callers cleanly default to direct DNS-pinned sockets.
 */
export function resolveHostHttpProxyUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw =
    env['HTTPS_PROXY']?.trim() ||
    env['https_proxy']?.trim() ||
    env['HTTP_PROXY']?.trim() ||
    env['http_proxy']?.trim();
  if (!raw) return undefined;
  return normalizeHttpProxyUrl(raw);
}

/**
 * Resolves the upstream HTTP proxy URL for the cloud browser SSRF proxy.
 * Prefers the browser-scoped `AILORA_BROWSER_PROXY_URL` over host-wide `HTTPS_PROXY`/`HTTP_PROXY`
 * so operators can route browser traffic through a dedicated exit node (e.g. a local Xray HTTP
 * inbound) without redirecting LLM APIs or server webhooks.
 * Fails closed with `ERR_VALIDATION` if an explicit `AILORA_BROWSER_PROXY_URL` is malformed so
 * callers can never silently fall back to `HTTPS_PROXY` or direct host-IP egress.
 */
export function resolveBrowserUpstreamProxyUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const rawExplicit = env['AILORA_BROWSER_PROXY_URL'];
  if (rawExplicit !== undefined && rawExplicit.trim().length > 0) {
    const normalized = normalizeHttpProxyUrl(rawExplicit);
    if (!normalized) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'AILORA_BROWSER_PROXY_URL must be a valid http:// proxy URL',
      );
    }
    return normalized;
  }
  return resolveHostHttpProxyUrl(env);
}

function buildProxyAuthHeader(upstream: URL): string | undefined {
  if (!upstream.username && !upstream.password) return undefined;
  let user = upstream.username;
  let pass = upstream.password;
  try {
    user = decodeURIComponent(user);
  } catch {
    // keep raw username if malformed percent-encoding
  }
  try {
    pass = decodeURIComponent(pass);
  } catch {
    // keep raw password if malformed percent-encoding
  }
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

function connectViaUpstreamHttpProxy(
  upstream: URL,
  pinnedIp: string,
  targetPort: number,
  trackedSockets: Set<Duplex>,
): Promise<Socket> {
  const proxyHost = stripIpv6Brackets(upstream.hostname);
  const proxyPort = upstream.port ? Number.parseInt(upstream.port, 10) : 80;
  const formattedTarget = formatHostPortForHttp(pinnedIp, targetPort);
  const authHeader = buildProxyAuthHeader(upstream);
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = netConnect({ host: proxyHost, port: proxyPort });
    trackedSockets.add(sock);
    const timer = setTimeout(() => {
      trackedSockets.delete(sock);
      sock.destroy(new Error('upstream_proxy_connect_timeout'));
    }, CONNECT_TIMEOUT_MS);
    timer.unref?.();

    const detachHandshakeListeners = () => {
      sock.off('error', onError);
      sock.off('close', onClose);
    };

    const fail = (err: Error) => {
      clearTimeout(timer);
      detachHandshakeListeners();
      trackedSockets.delete(sock);
      sock.destroy();
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const onError = (err: Error) => fail(err);
    const onClose = () => {
      if (!settled) fail(new Error('upstream_proxy_closed'));
    };

    sock.once('error', onError);
    sock.once('close', onClose);

    sock.once('connect', () => {
      const lines = [
        `CONNECT ${formattedTarget} HTTP/1.1`,
        `Host: ${formattedTarget}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (authHeader) lines.push(`Proxy-Authorization: ${authHeader}`);
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);

      let headerBuf = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) {
          if (headerBuf.length > 16_384) {
            sock.off('data', onData);
            fail(new Error('upstream_proxy_header_too_large'));
          }
          return;
        }
        sock.off('data', onData);
        const headText = headerBuf.subarray(0, idx).toString('latin1');
        const statusLine = headText.split('\r\n')[0] ?? '';
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
          fail(new Error(`upstream_proxy_rejected: ${statusLine}`));
          return;
        }
        clearTimeout(timer);
        detachHandshakeListeners();
        const leftover = headerBuf.subarray(idx + 4);
        if (leftover.length > 0) {
          sock.unshift(leftover);
        }
        if (!settled) {
          settled = true;
          resolve(sock);
        }
      };
      sock.on('data', onData);
    });
  });
}

async function connectFirstPinnedViaUpstreamHttpProxy(
  upstream: URL,
  addresses: readonly ProxyResolvedAddress[],
  targetPort: number,
  trackedSockets: Set<Duplex>,
): Promise<Socket> {
  let lastError: unknown;
  for (const addr of addresses) {
    try {
      return await connectViaUpstreamHttpProxy(upstream, addr.address, targetPort, trackedSockets);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('upstream_proxy_connect_failed');
}

export interface BrowserSsrfProxyHandle {
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

function parseAuthority(
  rawAuthority: string,
  defaultPort: number,
): { readonly host: string; readonly port: number } | null {
  const value = rawAuthority.trim();
  if (!value || /[\s/@]/.test(value)) return null;
  let host: string;
  let portStr = '';
  if (value.startsWith('[')) {
    const closeIdx = value.indexOf(']');
    if (closeIdx < 2) return null;
    host = value.slice(1, closeIdx);
    const rest = value.slice(closeIdx + 1);
    if (rest.startsWith(':')) portStr = rest.slice(1);
    else if (rest.length > 0) return null;
  } else {
    const colonIdx = value.lastIndexOf(':');
    if (colonIdx > 0 && value.indexOf(':') === colonIdx) {
      host = value.slice(0, colonIdx);
      portStr = value.slice(colonIdx + 1);
    } else {
      host = value;
    }
  }
  if (portStr && !/^\d{1,5}$/.test(portStr)) return null;
  const port = portStr ? Number.parseInt(portStr, 10) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const normalized = normalizeEgressHostname(host);
  if (!normalized) return null;
  return { host: normalized, port };
}

function isInternalBrowserHostname(host: string): boolean {
  if (!host) return true;
  if (isIP(host) !== 0) return false;
  return !host.includes('.') || isInternalEgressHostname(host);
}

async function defaultDnsLookup(hostname: string): Promise<readonly ProxyResolvedAddress[]> {
  const records = await dnsLookupPromise(hostname, { all: true, verbatim: true });
  return records.map((rec) => ({
    address: rec.address,
    family: rec.family === 6 ? 6 : 4,
  }));
}

export async function validateBrowserProxyTarget(
  rawHost: string,
  port: number,
  dnsLookup: ProxyDnsLookup = defaultDnsLookup,
): Promise<ProxyTargetDecision> {
  const host = normalizeEgressHostname(rawHost);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, status: 400, reason: 'invalid_target' };
  }
  const ipVersion = isIP(host);
  if (ipVersion !== 0) {
    if (isBlockedIpAddress(host)) {
      return { ok: false, status: 403, reason: 'blocked_ip' };
    }
    return {
      ok: true,
      host,
      port,
      addresses: [{ address: host, family: ipVersion === 6 ? 6 : 4 }],
    };
  }
  if (isInternalBrowserHostname(host)) {
    return { ok: false, status: 403, reason: 'blocked_internal_hostname' };
  }
  let resolved: readonly ProxyResolvedAddress[];
  try {
    resolved = await dnsLookup(host);
  } catch {
    return { ok: false, status: 502, reason: 'dns_failed' };
  }
  if (!Array.isArray(resolved) || resolved.length === 0) {
    return { ok: false, status: 502, reason: 'dns_empty' };
  }
  // Fail closed if ANY DNS answer resolves to a private/loopback/link-local/metadata IP.
  for (const record of resolved) {
    if (isBlockedIpAddress(record.address)) {
      return { ok: false, status: 403, reason: 'dns_ssrf_blocked' };
    }
  }
  const ordered = [
    ...resolved.filter((r) => r.family === 4),
    ...resolved.filter((r) => r.family === 6),
  ];
  return { ok: true, host, port, addresses: ordered };
}

function stripHopByHopHeaders(rawHeaders: IncomingHttpHeaders): Record<string, string | string[]> {
  const connectionTokens = new Set<string>();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (key.toLowerCase() !== 'connection' || value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const part of values.join(',').split(',')) {
      const token = part.trim().toLowerCase();
      if (token) connectionTokens.add(token);
    }
  }
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      lower.startsWith('proxy-') ||
      HOP_BY_HOP_HEADERS.has(lower) ||
      connectionTokens.has(lower)
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function createDefaultConnectSocket(trackedSockets: Set<Duplex>): ProxySocketConnector {
  return (address: string, family: 4 | 6, port: number): Promise<Socket> =>
    new Promise((resolve, reject) => {
      let settled = false;
      const socket = netConnect({ host: address, port, family });
      trackedSockets.add(socket);
      const timer = setTimeout(() => {
        trackedSockets.delete(socket);
        socket.destroy(new Error('connect_timeout'));
      }, CONNECT_TIMEOUT_MS);
      timer.unref?.();
      const onCloseBeforeConnect = (): void => {
        clearTimeout(timer);
        trackedSockets.delete(socket);
        if (!settled) {
          settled = true;
          reject(new Error('connect_aborted'));
        }
      };
      socket.once('close', onCloseBeforeConnect);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.off('close', onCloseBeforeConnect);
        if (!settled) {
          settled = true;
          resolve(socket);
        }
      });
      socket.once('error', (err) => {
        clearTimeout(timer);
        socket.off('close', onCloseBeforeConnect);
        trackedSockets.delete(socket);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
}

async function connectFirstPinned(
  addresses: readonly ProxyResolvedAddress[],
  port: number,
  connectSocket: ProxySocketConnector,
): Promise<{ readonly socket: Socket; readonly address: string }> {
  let lastError: unknown;
  for (const entry of addresses) {
    try {
      const socket = await connectSocket(entry.address, entry.family, port);
      return { socket, address: entry.address };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error('connect_failed');
}

function statusReasonPhrase(status: number): string {
  if (status === 400) return 'Bad Request';
  if (status === 407) return 'Proxy Authentication Required';
  if (status === 429) return 'Too Many Requests';
  if (status === 502) return 'Bad Gateway';
  return 'Forbidden';
}

export async function startLocalBrowserSsrfProxy(
  options: BrowserSsrfProxyOptions = {},
): Promise<BrowserSsrfProxyHandle> {
  const host = options.host ?? '127.0.0.1';
  const listenPort = options.port ?? 0;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const maxConnections = options.maxConnections ?? MAX_CONCURRENT_CONNECTIONS;
  let activeConnections = 0;
  const trackedSockets = new Set<Duplex>();
  const connectSocket = options.connectSocket ?? createDefaultConnectSocket(trackedSockets);
  const allowedHosts =
    options.allowedHosts && options.allowedHosts.length > 0 ? options.allowedHosts : undefined;
  let parsedUpstream: URL | null = null;
  if (options.upstreamProxyUrl !== undefined && options.upstreamProxyUrl.trim().length > 0) {
    const normalizedUpstream = normalizeHttpProxyUrl(options.upstreamProxyUrl);
    if (!normalizedUpstream) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'AILORA_BROWSER_PROXY_URL must be a valid http:// proxy URL',
      );
    }
    parsedUpstream = new URL(normalizedUpstream);
  }

  const reserveSlot = (): (() => void) | null => {
    if (activeConnections >= maxConnections) return null;
    activeConnections += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeConnections = Math.max(0, activeConnections - 1);
    };
  };

  const denyHttp = (res: ServerResponse, status: number, reason: string): void => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'close',
      });
    }
    res.end(reason);
  };

  const denySocket = (socket: Duplex, status: number, reason: string): void => {
    try {
      socket.write(
        `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n`,
      );
    } catch {
      // ignore socket race
    }
    socket.destroy();
  };

  const server = createHttpServer((req, res) => {
    const releaseSlot = reserveSlot();
    if (!releaseSlot) {
      denyHttp(res, 429, 'too_many_connections');
      req.resume();
      return;
    }
    void (async () => {
      let targetUrl: URL;
      try {
        targetUrl = new URL(req.url ?? '');
      } catch {
        denyHttp(res, 400, 'invalid_url');
        req.resume();
        releaseSlot();
        return;
      }
      if (targetUrl.protocol !== 'http:') {
        denyHttp(res, 400, 'unsupported_scheme');
        req.resume();
        releaseSlot();
        return;
      }
      if (targetUrl.username || targetUrl.password) {
        denyHttp(res, 403, 'embedded_credentials');
        req.resume();
        releaseSlot();
        return;
      }
      const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80;
      if (allowedHosts && !matchesAllowedEgressHost(targetUrl.hostname, allowedHosts)) {
        denyHttp(res, 403, 'egress_host_denied');
        req.resume();
        releaseSlot();
        return;
      }
      const decision = await validateBrowserProxyTarget(targetUrl.hostname, port, dnsLookup);
      if (!decision.ok) {
        denyHttp(res, decision.status, decision.reason);
        req.resume();
        releaseSlot();
        return;
      }
      let upstream: Socket;
      let pinnedAddress: string;
      let requestPort = port;
      let requestPath = `${targetUrl.pathname}${targetUrl.search}`;
      let extraProxyAuth: string | undefined;
      try {
        if (parsedUpstream) {
          const upHost = stripIpv6Brackets(parsedUpstream.hostname);
          const upPort = parsedUpstream.port ? Number.parseInt(parsedUpstream.port, 10) : 80;
          const pinnedTarget = decision.addresses[0];
          if (!pinnedTarget) throw new Error('no_pinned_address');
          const upIpVersion = isIP(upHost);
          upstream =
            upIpVersion === 4 || upIpVersion === 6
              ? await connectSocket(upHost, upIpVersion, upPort)
              : await new Promise<Socket>((resolveUp, rejectUp) => {
                  const sock = netConnect({ host: upHost, port: upPort });
                  trackedSockets.add(sock);
                  const timer = setTimeout(() => {
                    trackedSockets.delete(sock);
                    sock.destroy(new Error('upstream_proxy_connect_timeout'));
                  }, CONNECT_TIMEOUT_MS);
                  timer.unref?.();
                  const onErr = (err: Error) => {
                    clearTimeout(timer);
                    trackedSockets.delete(sock);
                    sock.destroy();
                    rejectUp(err);
                  };
                  sock.once('error', onErr);
                  sock.once('connect', () => {
                    clearTimeout(timer);
                    sock.off('error', onErr);
                    resolveUp(sock);
                  });
                });
          pinnedAddress = upHost;
          requestPort = upPort;
          // Forward ONLY the validated pinned IP (never the unpinned hostname or #fragment) so
          // DNS-rebinding or split-horizon DNS in the upstream proxy cannot bypass SSRF checks.
          const pinnedAuthority = formatHostPortForHttp(pinnedTarget.address, port);
          requestPath = `http://${pinnedAuthority}${targetUrl.pathname}${targetUrl.search}`;
          extraProxyAuth = buildProxyAuthHeader(parsedUpstream);
        } else {
          const connected = await connectFirstPinned(decision.addresses, port, connectSocket);
          upstream = connected.socket;
          pinnedAddress = connected.address;
        }
      } catch {
        denyHttp(res, 502, 'connect_failed');
        req.resume();
        releaseSlot();
        return;
      }

      const clientSocket = req.socket;
      if (clientSocket.destroyed || res.destroyed || upstream.destroyed) {
        trackedSockets.delete(upstream);
        upstream.destroy();
        if (!res.destroyed && !res.writableEnded) {
          denyHttp(res, 502, 'connect_failed');
        }
        releaseSlot();
        return;
      }
      trackedSockets.add(upstream);
      let cleaned = false;
      const onClientTimeout = (): void => {
        clientSocket.destroy();
        upstream.destroy();
      };
      const onUpstreamTimeout = (): void => {
        upstream.destroy();
        clientSocket.destroy();
      };
      clientSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, onClientTimeout);
      upstream.setTimeout(SOCKET_IDLE_TIMEOUT_MS, onUpstreamTimeout);

      const outHeaders = stripHopByHopHeaders(req.headers);
      delete outHeaders['host'];
      delete outHeaders['Host'];
      outHeaders['host'] = targetUrl.host;
      outHeaders['connection'] = 'close';
      if (extraProxyAuth) {
        outHeaders['proxy-authorization'] = extraProxyAuth;
      }

      // Omit `agent` when passing `createConnection` so Node never opens an unpinned socket.
      const upstreamReq = httpRequest({
        host: pinnedAddress,
        port: requestPort,
        ...(req.method ? { method: req.method } : {}),
        path: requestPath,
        headers: outHeaders,
        createConnection: () => upstream,
      });
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        releaseSlot();
        trackedSockets.delete(upstream);
        clientSocket.off('timeout', onClientTimeout);
        clientSocket.off('close', onClientClose);
        upstream.off('timeout', onUpstreamTimeout);
      };
      const onClientClose = (): void => {
        upstreamReq.destroy();
        upstream.destroy();
        cleanup();
      };
      res.once('finish', cleanup);
      res.once('close', cleanup);
      upstream.once('close', cleanup);
      clientSocket.once('close', onClientClose);

      upstreamReq.once('response', (upstreamRes) => {
        if (res.destroyed || res.writableEnded) {
          upstreamRes.destroy();
          upstream.destroy();
          cleanup();
          return;
        }
        const resHeaders = stripHopByHopHeaders(upstreamRes.headers);
        res.writeHead(upstreamRes.statusCode ?? 502, resHeaders);
        upstreamRes.once('error', () => {
          res.destroy();
          upstream.destroy();
          cleanup();
        });
        upstreamRes.once('aborted', () => {
          if (!res.writableEnded) res.destroy();
          upstream.destroy();
          cleanup();
        });
        upstreamRes.once('close', () => {
          if (!upstreamRes.complete && !res.writableEnded) {
            res.destroy();
          }
          cleanup();
        });
        upstreamRes.pipe(res);
      });
      upstreamReq.once('error', () => {
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          res.writeHead(502, {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'close',
          });
          res.end();
        } else {
          res.destroy();
        }
        upstream.destroy();
        cleanup();
      });
      if (req.readableEnded) upstreamReq.end();
      else req.pipe(upstreamReq);
    })().catch(() => {
      releaseSlot();
      try {
        if (!res.destroyed && !res.writableEnded) denyHttp(res, 500, 'proxy_error');
      } catch {
        // ignore
      }
    });
  });

  server.on('connect', (req, clientSocket, head) => {
    let upstream: Socket | null = null;
    clientSocket.on('error', () => {
      upstream?.destroy();
      clientSocket.destroy();
    });
    const releaseSlot = reserveSlot();
    if (!releaseSlot) {
      denySocket(clientSocket, 429, 'Too Many Requests');
      return;
    }
    void (async () => {
      if (clientSocket.destroyed) {
        releaseSlot();
        return;
      }
      const authority = parseAuthority(req.url ?? '', 443);
      if (!authority) {
        denySocket(clientSocket, 400, 'Bad Request');
        releaseSlot();
        return;
      }
      if (allowedHosts && !matchesAllowedEgressHost(authority.host, allowedHosts)) {
        denySocket(clientSocket, 403, 'Forbidden');
        releaseSlot();
        return;
      }
      const decision = await validateBrowserProxyTarget(authority.host, authority.port, dnsLookup);
      if (clientSocket.destroyed) {
        releaseSlot();
        return;
      }
      if (!decision.ok) {
        denySocket(clientSocket, decision.status, statusReasonPhrase(decision.status));
        releaseSlot();
        return;
      }
      try {
        if (parsedUpstream) {
          // Tunnel directly to the validated pinned IP; TLS SNI still rides inside the tunnel.
          upstream = await connectFirstPinnedViaUpstreamHttpProxy(
            parsedUpstream,
            decision.addresses,
            authority.port,
            trackedSockets,
          );
        } else {
          const connected = await connectFirstPinned(
            decision.addresses,
            authority.port,
            connectSocket,
          );
          upstream = connected.socket;
        }
      } catch {
        if (!clientSocket.destroyed) denySocket(clientSocket, 502, 'Bad Gateway');
        releaseSlot();
        return;
      }
      if (clientSocket.destroyed || upstream.destroyed) {
        trackedSockets.delete(upstream);
        upstream.destroy();
        if (!clientSocket.destroyed) denySocket(clientSocket, 502, 'Bad Gateway');
        releaseSlot();
        return;
      }
      trackedSockets.add(clientSocket);
      trackedSockets.add(upstream);
      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        releaseSlot();
        trackedSockets.delete(clientSocket);
        trackedSockets.delete(upstream!);
      };
      if ('setTimeout' in clientSocket && typeof clientSocket.setTimeout === 'function') {
        clientSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
          clientSocket.destroy();
          upstream?.destroy();
        });
      }
      upstream.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
        upstream?.destroy();
        clientSocket.destroy();
      });
      clientSocket.once('close', () => {
        upstream?.destroy();
        cleanup();
      });
      upstream.once('close', () => {
        clientSocket.destroy();
        cleanup();
      });
      upstream.on('error', () => {
        clientSocket.destroy();
        upstream?.destroy();
      });
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    })().catch(() => {
      releaseSlot();
      upstream?.destroy();
      try {
        clientSocket.destroy();
      } catch {
        // ignore
      }
    });
  });

  server.on('upgrade', (req, clientSocket, head) => {
    let upstream: Socket | null = null;
    clientSocket.on('error', () => {
      upstream?.destroy();
      clientSocket.destroy();
    });
    const releaseSlot = reserveSlot();
    if (!releaseSlot) {
      denySocket(clientSocket, 429, 'Too Many Requests');
      return;
    }
    void (async () => {
      if (clientSocket.destroyed) {
        releaseSlot();
        return;
      }
      let targetUrl: URL;
      try {
        targetUrl = new URL(req.url ?? '');
      } catch {
        denySocket(clientSocket, 400, 'Bad Request');
        releaseSlot();
        return;
      }
      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'ws:') {
        denySocket(clientSocket, 400, 'Bad Request');
        releaseSlot();
        return;
      }
      if (targetUrl.username || targetUrl.password) {
        denySocket(clientSocket, 403, 'Forbidden');
        releaseSlot();
        return;
      }
      const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80;
      if (allowedHosts && !matchesAllowedEgressHost(targetUrl.hostname, allowedHosts)) {
        denySocket(clientSocket, 403, 'Forbidden');
        releaseSlot();
        return;
      }
      const decision = await validateBrowserProxyTarget(targetUrl.hostname, port, dnsLookup);
      if (clientSocket.destroyed) {
        releaseSlot();
        return;
      }
      if (!decision.ok) {
        denySocket(clientSocket, decision.status, statusReasonPhrase(decision.status));
        releaseSlot();
        return;
      }
      try {
        if (parsedUpstream) {
          upstream = await connectFirstPinnedViaUpstreamHttpProxy(
            parsedUpstream,
            decision.addresses,
            port,
            trackedSockets,
          );
        } else {
          const connected = await connectFirstPinned(decision.addresses, port, connectSocket);
          upstream = connected.socket;
        }
      } catch {
        if (!clientSocket.destroyed) denySocket(clientSocket, 502, 'Bad Gateway');
        releaseSlot();
        return;
      }
      if (clientSocket.destroyed || upstream.destroyed) {
        trackedSockets.delete(upstream);
        upstream.destroy();
        if (!clientSocket.destroyed) denySocket(clientSocket, 502, 'Bad Gateway');
        releaseSlot();
        return;
      }
      trackedSockets.add(clientSocket);
      trackedSockets.add(upstream);
      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        releaseSlot();
        trackedSockets.delete(clientSocket);
        trackedSockets.delete(upstream!);
      };
      if ('setTimeout' in clientSocket && typeof clientSocket.setTimeout === 'function') {
        clientSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
          clientSocket.destroy();
          upstream?.destroy();
        });
      }
      upstream.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
        upstream?.destroy();
        clientSocket.destroy();
      });
      clientSocket.once('close', () => {
        upstream?.destroy();
        cleanup();
      });
      upstream.once('close', () => {
        clientSocket.destroy();
        cleanup();
      });
      upstream.on('error', () => {
        clientSocket.destroy();
        upstream?.destroy();
      });

      const lines = [`${req.method ?? 'GET'} ${targetUrl.pathname}${targetUrl.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (!key || value === undefined) continue;
        const lower = key.toLowerCase();
        if (lower.startsWith('proxy-') || lower === 'host') continue;
        lines.push(`${key}: ${value}`);
      }
      lines.push(`Host: ${targetUrl.host}`);
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    })().catch(() => {
      releaseSlot();
      upstream?.destroy();
      try {
        clientSocket.destroy();
      } catch {
        // ignore
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    host,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of [...trackedSockets]) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
        trackedSockets.clear();
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

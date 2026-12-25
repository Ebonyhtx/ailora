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
  isBlockedIpAddress,
  isInternalEgressHostname,
  normalizeEgressHostname,
} from '@ailora/protocol';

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
      const decision = await validateBrowserProxyTarget(targetUrl.hostname, port, dnsLookup);
      if (!decision.ok) {
        denyHttp(res, decision.status, decision.reason);
        req.resume();
        releaseSlot();
        return;
      }
      let upstream: Socket;
      let pinnedAddress: string;
      try {
        const connected = await connectFirstPinned(decision.addresses, port, connectSocket);
        upstream = connected.socket;
        pinnedAddress = connected.address;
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

      // Omit `agent` when passing `createConnection` so Node never opens an unpinned socket.
      const upstreamReq = httpRequest({
        host: pinnedAddress,
        port,
        ...(req.method ? { method: req.method } : {}),
        path: `${targetUrl.pathname}${targetUrl.search}`,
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
        const connected = await connectFirstPinned(
          decision.addresses,
          authority.port,
          connectSocket,
        );
        upstream = connected.socket;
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
        const connected = await connectFirstPinned(decision.addresses, port, connectSocket);
        upstream = connected.socket;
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

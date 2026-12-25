/* global setTimeout, clearTimeout, URL */
/**
 * Loopback DNS-pinned HTTP/CONNECT/WebSocket SSRF egress proxy for the managed browser sidecar.
 *
 * Chromium is launched with:
 *   --proxy-server=http://127.0.0.1:<port>
 *   --proxy-bypass-list=<-loopback>
 *   --host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1
 *
 * Every HTTP request, HTTPS CONNECT tunnel, multi-hop 3xx redirect, subresource, worker,
 * download, and WebSocket (ws:// and wss://) passes through this proxy at the TCP socket layer.
 * Chromium keeps native Same-Origin Policy, CORS, cookies, page.url(), document.baseURI, and
 * streaming intact while private/loopback/link-local/metadata/Docker-internal targets and
 * DNS-rebinding TOCTOU are blocked structurally before any upstream socket is opened.
 */
import { lookup as dnsLookupPromise } from 'node:dns/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect, isIP } from 'node:net';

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

function parseIpv4Int(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function isBlockedIpv4(ip) {
  const n = parseIpv4Int(ip);
  if (n === null) return true;
  const ranges = [
    [0x00000000, 0x00ffffff], // 0.0.0.0/8
    [0x0a000000, 0x0affffff], // 10.0.0.0/8 (RFC1918)
    [0x64400000, 0x647fffff], // 100.64.0.0/10 (CGNAT)
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8 (loopback)
    [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 (link-local / cloud metadata)
    [0xac100000, 0xac1fffff], // 172.16.0.0/12 (RFC1918)
    [0xc0000000, 0xc00000ff], // 192.0.0.0/24
    [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 (RFC1918)
    [0xc6120000, 0xc613ffff], // 198.18.0.0/15 (benchmarking)
    [0xe0000000, 0xffffffff], // 224.0.0.0/4+ (multicast & reserved)
  ];
  return ranges.some(([start, end]) => n >= start && n <= end);
}

function expandIpv6Words(rawIp) {
  const zoneIndex = rawIp.indexOf('%');
  const ip = zoneIndex >= 0 ? rawIp.slice(0, zoneIndex) : rawIp;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const parseSegmentList = (segStr) => {
    if (segStr === '') return [];
    const tokens = segStr.split(':');
    const words = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) return null;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Int(token);
        if (v4 === null) return null;
        words.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        words.push(Number.parseInt(token, 16));
      }
    }
    return words;
  };
  if (halves.length === 1) {
    const words = parseSegmentList(halves[0] ?? '');
    return words && words.length === 8 ? words : null;
  }
  const left = parseSegmentList(halves[0] ?? '');
  const right = parseSegmentList(halves[1] ?? '');
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array(missing).fill(0), ...right];
}

export function isBlockedIpAddress(rawIp) {
  const ip = String(rawIp ?? '')
    .trim()
    .replace(/^\[|\]$/g, '');
  if (parseIpv4Int(ip) !== null) return isBlockedIpv4(ip);
  if (ip.includes(':')) {
    const words = expandIpv6Words(ip);
    if (!words) return true;
    const w0 = words[0] ?? 0;
    const isAllZeroPrefix = words.slice(0, 7).every((w) => w === 0);
    if (isAllZeroPrefix && ((words[7] ?? 0) === 0 || (words[7] ?? 0) === 1)) return true;
    const hi = words[6] ?? 0;
    const lo = words[7] ?? 0;
    const embeddedIpv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0xffff
    ) {
      return isBlockedIpv4(embeddedIpv4);
    }
    // ::/96 IPv4-compatible IPv6
    if (words.slice(0, 6).every((w) => w === 0)) {
      return isBlockedIpv4(embeddedIpv4);
    }
    // 64:ff9b::/96 well-known NAT64 prefix & 64:ff9b:1::/48 RFC 8215 local-use NAT64 prefix
    if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 1) {
      return true;
    }
    if (
      words[0] === 0x0064 &&
      words[1] === 0xff9b &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0
    ) {
      return isBlockedIpv4(embeddedIpv4);
    }
    // 2002::/16 6to4 embedding IPv4 in words[1..2]
    if (w0 === 0x2002) {
      const h2 = words[1] ?? 0;
      const l2 = words[2] ?? 0;
      const v4 = `${(h2 >> 8) & 0xff}.${h2 & 0xff}.${(l2 >> 8) & 0xff}.${l2 & 0xff}`;
      if (isBlockedIpv4(v4)) return true;
    }
    if ((w0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((w0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((w0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

export function normalizeHostname(rawHost) {
  const stripped = String(rawHost ?? '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return stripped.endsWith('.') ? stripped.slice(0, -1) : stripped;
}

function parseAuthority(rawAuthority, defaultPort) {
  const value = String(rawAuthority ?? '').trim();
  if (!value || /[\s/@]/.test(value)) return null;
  let host;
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
  const normalized = normalizeHostname(host);
  if (!normalized) return null;
  return { host: normalized, port };
}

function isInternalHostname(host) {
  if (!host) return true;
  if (isIP(host) !== 0) return false;
  return (
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  );
}

async function defaultDnsLookup(hostname) {
  const records = await dnsLookupPromise(hostname, { all: true, verbatim: true });
  return records.map((rec) => ({
    address: rec.address,
    family: rec.family === 6 ? 6 : 4,
  }));
}

export async function validateProxyTarget(rawHost, port, dnsLookup = defaultDnsLookup) {
  const host = normalizeHostname(rawHost);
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
  if (isInternalHostname(host)) {
    return { ok: false, status: 403, reason: 'blocked_internal_hostname' };
  }
  let resolved;
  try {
    resolved = await dnsLookup(host);
  } catch {
    return { ok: false, status: 502, reason: 'dns_failed' };
  }
  if (!Array.isArray(resolved) || resolved.length === 0) {
    return { ok: false, status: 502, reason: 'dns_empty' };
  }
  // Fail closed if ANY DNS answer is private/loopback/link-local/metadata.
  for (const record of resolved) {
    if (isBlockedIpAddress(record.address)) {
      return { ok: false, status: 403, reason: 'dns_ssrf_blocked' };
    }
  }
  // Prefer IPv4 first for Docker bridge / IPv4-only environments while retaining validated IPv6.
  const ordered = [
    ...resolved.filter((r) => r.family === 4),
    ...resolved.filter((r) => r.family === 6),
  ];
  return { ok: true, host, port, addresses: ordered };
}

function stripHopByHopHeaders(rawHeaders, extraKeep = new Set()) {
  const connectionTokens = new Set();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (key.toLowerCase() !== 'connection' || value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const part of values.join(',').split(',')) {
      const token = part.trim().toLowerCase();
      if (token) connectionTokens.add(token);
    }
  }
  const out = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (extraKeep.has(lower)) {
      out[key] = value;
      continue;
    }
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

function defaultConnectSocket(address, family, port) {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: address, port, family });
    const timer = setTimeout(() => {
      socket.destroy(new Error('connect_timeout'));
    }, CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function connectFirstPinned(addresses, port, connectSocket) {
  let lastError;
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

export async function startBrowserSsrfProxy(options = {}) {
  const host = options.host ?? '127.0.0.1';
  const listenPort = options.port ?? 0;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const connectSocket = options.connectSocket ?? defaultConnectSocket;
  const maxConnections = options.maxConnections ?? MAX_CONCURRENT_CONNECTIONS;
  let activeConnections = 0;
  const trackedSockets = new Set();

  const statusReasonPhrase = (status) =>
    status === 400
      ? 'Bad Request'
      : status === 407
        ? 'Proxy Authentication Required'
        : status === 429
          ? 'Too Many Requests'
          : status === 502
            ? 'Bad Gateway'
            : 'Forbidden';

  const denyHttp = (res, status, reason) => {
    if (!res.headersSent) {
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'close',
      });
    }
    res.end(reason);
  };

  const denySocket = (socket, status, reason) => {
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
    void (async () => {
      if (activeConnections >= maxConnections) {
        denyHttp(res, 429, 'too_many_connections');
        req.resume();
        return;
      }
      let targetUrl;
      try {
        targetUrl = new URL(req.url ?? '');
      } catch {
        denyHttp(res, 400, 'invalid_url');
        req.resume();
        return;
      }
      if (targetUrl.protocol !== 'http:') {
        denyHttp(res, 400, 'unsupported_scheme');
        req.resume();
        return;
      }
      if (targetUrl.username || targetUrl.password) {
        denyHttp(res, 403, 'embedded_credentials');
        req.resume();
        return;
      }
      const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80;
      const decision = await validateProxyTarget(targetUrl.hostname, port, dnsLookup);
      if (!decision.ok) {
        denyHttp(res, decision.status, decision.reason);
        req.resume();
        return;
      }
      let upstream;
      let pinnedAddress;
      try {
        const connected = await connectFirstPinned(decision.addresses, port, connectSocket);
        upstream = connected.socket;
        pinnedAddress = connected.address;
      } catch {
        denyHttp(res, 502, 'connect_failed');
        req.resume();
        return;
      }

      const clientSocket = req.socket;
      if (clientSocket.destroyed || res.destroyed) {
        upstream.destroy();
        return;
      }
      activeConnections += 1;
      trackedSockets.add(upstream);
      let cleaned = false;
      const onClientTimeout = () => {
        clientSocket.destroy();
        upstream.destroy();
      };
      const onUpstreamTimeout = () => {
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

      // Omit `agent` when passing `createConnection`: in Node `_http_client`, `agent: false`
      // instantiates a fresh `http.Agent` whose `.createConnection` silently overrides
      // `options.createConnection` and opens an unpinned second socket.
      const upstreamReq = httpRequest({
        host: pinnedAddress,
        port,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: outHeaders,
        createConnection: () => upstream,
      });
      const onClientClose = () => {
        upstreamReq.destroy();
        upstream.destroy();
        cleanup();
      };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        activeConnections = Math.max(0, activeConnections - 1);
        trackedSockets.delete(upstream);
        clientSocket.off('timeout', onClientTimeout);
        clientSocket.off('close', onClientClose);
        upstream.off('timeout', onUpstreamTimeout);
      };
      res.once('finish', cleanup);
      res.once('close', cleanup);
      upstream.once('close', cleanup);
      clientSocket.once('close', onClientClose);

      upstreamReq.once('response', (upstreamRes) => {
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
        if (!res.headersSent) {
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
      try {
        denyHttp(res, 500, 'proxy_error');
      } catch {
        // ignore
      }
    });
  });

  server.on('connect', (req, clientSocket, head) => {
    // Synchronously attach error handler BEFORE any await: Node transfers socket ownership to
    // the connect listener, so a client RST during DNS/connect would otherwise crash the process.
    let upstream = null;
    clientSocket.on('error', () => {
      upstream?.destroy();
      clientSocket.destroy();
    });
    void (async () => {
      if (clientSocket.destroyed) return;
      if (activeConnections >= maxConnections) {
        denySocket(clientSocket, 429, 'Too Many Requests');
        return;
      }
      const authority = parseAuthority(req.url ?? '', 443);
      if (!authority) {
        denySocket(clientSocket, 400, 'Bad Request');
        return;
      }
      const decision = await validateProxyTarget(authority.host, authority.port, dnsLookup);
      if (clientSocket.destroyed) return;
      if (!decision.ok) {
        denySocket(clientSocket, decision.status, statusReasonPhrase(decision.status));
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
        return;
      }
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      activeConnections += 1;
      trackedSockets.add(clientSocket);
      trackedSockets.add(upstream);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        activeConnections = Math.max(0, activeConnections - 1);
        trackedSockets.delete(clientSocket);
        trackedSockets.delete(upstream);
      };
      clientSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
        clientSocket.destroy();
        upstream?.destroy();
      });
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
      upstream?.destroy();
      try {
        clientSocket.destroy();
      } catch {
        // ignore
      }
    });
  });

  // Plain HTTP WebSocket upgrade requests (ws://) sent through an HTTP proxy.
  server.on('upgrade', (req, clientSocket, head) => {
    // Synchronously attach error handler BEFORE any await so client RST during DNS never crashes.
    let upstream = null;
    clientSocket.on('error', () => {
      upstream?.destroy();
      clientSocket.destroy();
    });
    void (async () => {
      if (clientSocket.destroyed) return;
      if (activeConnections >= maxConnections) {
        denySocket(clientSocket, 429, 'Too Many Requests');
        return;
      }
      let targetUrl;
      try {
        targetUrl = new URL(req.url ?? '');
      } catch {
        denySocket(clientSocket, 400, 'Bad Request');
        return;
      }
      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'ws:') {
        denySocket(clientSocket, 400, 'Bad Request');
        return;
      }
      if (targetUrl.username || targetUrl.password) {
        denySocket(clientSocket, 403, 'Forbidden');
        return;
      }
      const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80;
      const decision = await validateProxyTarget(targetUrl.hostname, port, dnsLookup);
      if (clientSocket.destroyed) return;
      if (!decision.ok) {
        denySocket(clientSocket, decision.status, statusReasonPhrase(decision.status));
        return;
      }
      try {
        const connected = await connectFirstPinned(decision.addresses, port, connectSocket);
        upstream = connected.socket;
      } catch {
        if (!clientSocket.destroyed) denySocket(clientSocket, 502, 'Bad Gateway');
        return;
      }
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      activeConnections += 1;
      trackedSockets.add(clientSocket);
      trackedSockets.add(upstream);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        activeConnections = Math.max(0, activeConnections - 1);
        trackedSockets.delete(clientSocket);
        trackedSockets.delete(upstream);
      };
      clientSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
        clientSocket.destroy();
        upstream?.destroy();
      });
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
      upstream?.destroy();
      try {
        clientSocket.destroy();
      } catch {
        // ignore
      }
    });
  });

  await new Promise((resolve, reject) => {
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
    close: () =>
      new Promise((resolve) => {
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

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { lookup as dnsLookupPromise, Resolver } from 'node:dns/promises';
import { mkdirSync, unlinkSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import {
  hostMatchesEgressAllowlist,
  isBlockedIpAddress,
  isEgressEligibleHostname,
  normalizeEgressHostname,
} from '@ailora/protocol';

export const DEFAULT_EGRESS_PROXY_PORT = 3128;
export const DEFAULT_EGRESS_CONTROL_PORT = 3129;
export const DEFAULT_EGRESS_ALLOWED_PORTS = [80, 443] as const;
export const EGRESS_PROXY_ALIAS = 'ailora-egress-proxy';

const MAX_AUDIT_ENTRIES = 500;
const MAX_CONTROL_BODY_BYTES = 64 * 1024;
const MAX_CONCURRENT_CONNECTIONS = 256;
const TOKEN_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export interface EgressTokenGrant {
  readonly token_id: string;
  readonly job_id: string;
  readonly run_id: string;
  readonly allowlist: readonly string[];
  readonly allowed_ports?: readonly number[] | undefined;
  readonly expires_at_ms: number;
}

interface StoredToken extends EgressTokenGrant {
  readonly token_sha256: string;
  readonly allowed_ports: readonly number[];
  readonly activeSockets: Set<Socket>;
}

export interface EgressAuditEntry {
  readonly ts: string;
  readonly job_id: string | null;
  readonly host: string;
  readonly port: number;
  readonly decision: 'allow' | 'deny';
  readonly reason?: string | undefined;
  readonly bytes?: number | undefined;
  readonly duration_ms?: number | undefined;
}

export type EgressResolvedAddress = { readonly address: string; readonly family: 4 | 6 };
export type EgressProxyDnsLookup = (hostname: string) => Promise<readonly EgressResolvedAddress[]>;

export interface EgressProxyOptions {
  readonly proxyPort?: number | undefined;
  readonly proxyHost?: string | undefined;
  readonly controlSecret: string;
  readonly control:
    | { readonly kind: 'unix'; readonly socketPath: string }
    | { readonly kind: 'tcp'; readonly host: string; readonly port: number };
  readonly dnsLookup?: EgressProxyDnsLookup | undefined;
  readonly dnsServers?: readonly string[] | undefined;
  readonly connectSocket?:
    ((address: string, family: 4 | 6, port: number) => Promise<Socket>) | undefined;
  readonly maxConnections?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface EgressProxyHandle {
  readonly proxyPort: number;
  readonly close: () => Promise<void>;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (!SHA256_HEX_PATTERN.test(a) || !SHA256_HEX_PATTERN.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function parseProxyToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return null;
  }
  const colon = decoded.indexOf(':');
  const username = colon >= 0 ? decoded.slice(0, colon) : decoded;
  return TOKEN_HEX_PATTERN.test(username) ? username : null;
}

function parseAuthority(
  authority: string,
  defaultPort: number,
): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  let hostname: string;
  let portText: string | null = null;
  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    if (closing < 2) return null;
    hostname = trimmed.slice(1, closing);
    const rest = trimmed.slice(closing + 1);
    if (rest.startsWith(':')) portText = rest.slice(1);
    else if (rest.length > 0) return null;
  } else {
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon >= 0 && trimmed.indexOf(':') === lastColon) {
      hostname = trimmed.slice(0, lastColon);
      portText = trimmed.slice(lastColon + 1);
    } else {
      hostname = trimmed;
    }
  }
  if (!hostname) return null;
  if (portText !== null && !/^\d{1,5}$/.test(portText)) return null;
  const port = portText === null ? defaultPort : Number.parseInt(portText, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: hostname, port };
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_CONTROL_BODY_BYTES) {
        reject(new Error('Control request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('Malformed control JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendControlJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function validateGrant(raw: unknown): EgressTokenGrant {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid token grant');
  const value = raw as Record<string, unknown>;
  const tokenId = value['token_id'];
  const jobId = value['job_id'];
  const runId = value['run_id'];
  const allowlist = value['allowlist'];
  const expiresAt = value['expires_at_ms'];
  const allowedPorts = value['allowed_ports'];
  if (typeof tokenId !== 'string' || !/^[a-zA-Z0-9_-]{3,128}$/.test(tokenId)) {
    throw new Error('Invalid token_id');
  }
  if (typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) {
    throw new Error('Invalid job_id');
  }
  if (typeof runId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) {
    throw new Error('Invalid run_id');
  }
  if (!Array.isArray(allowlist) || allowlist.length < 1 || allowlist.length > 64) {
    throw new Error('Invalid allowlist');
  }
  for (const entry of allowlist) {
    if (typeof entry !== 'string' || entry.length < 1 || entry.length > 253) {
      throw new Error('Invalid allowlist entry');
    }
  }
  if (typeof expiresAt !== 'number' || !Number.isInteger(expiresAt) || expiresAt <= 0) {
    throw new Error('Invalid expires_at_ms');
  }
  if (allowedPorts !== undefined) {
    if (!Array.isArray(allowedPorts) || allowedPorts.length < 1 || allowedPorts.length > 8) {
      throw new Error('Invalid allowed_ports');
    }
    for (const port of allowedPorts) {
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Invalid allowed port');
      }
    }
  }
  return {
    token_id: tokenId,
    job_id: jobId,
    run_id: runId,
    allowlist: allowlist as string[],
    expires_at_ms: expiresAt,
    ...(allowedPorts !== undefined ? { allowed_ports: allowedPorts as number[] } : {}),
  };
}

function defaultLookup(dnsServers?: readonly string[]): EgressProxyDnsLookup {
  if (dnsServers && dnsServers.length > 0) {
    const resolver = new Resolver();
    resolver.setServers([...dnsServers]);
    return async (hostname: string) => {
      const results: EgressResolvedAddress[] = [];
      const [v4, v6] = await Promise.allSettled([
        resolver.resolve4(hostname),
        resolver.resolve6(hostname),
      ]);
      if (v4.status === 'fulfilled') {
        for (const address of v4.value) results.push({ address, family: 4 });
      }
      if (v6.status === 'fulfilled') {
        for (const address of v6.value) results.push({ address, family: 6 });
      }
      return results;
    };
  }
  return async (hostname: string) => {
    const records = await dnsLookupPromise(hostname, { all: true, verbatim: true });
    return records.map((record) => ({
      address: record.address,
      family: record.family === 6 ? 6 : 4,
    }));
  };
}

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

/**
 * Builds the upstream request headers for an absolute-form HTTP proxy request:
 * strips hop-by-hop and proxy-* headers, rewrites `Host` to the validated target
 * authority (preventing virtual-host/domain-fronting on shared IPs), and closes the
 * upstream connection. CONNECT SNI remains the client-supplied allowlisted host.
 */
export function buildUpstreamRequestHeaders(
  rawHeaders: IncomingHttpHeaders,
  targetAuthority: string,
): Record<string, string | string[] | undefined> {
  const connectionTokens = new Set<string>();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (key.toLowerCase() !== 'connection' || value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const part of values.join(',').split(',')) {
      const token = part.trim().toLowerCase();
      if (token) connectionTokens.add(token);
    }
  }
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (
      lower === 'host' ||
      lower.startsWith('proxy-') ||
      HOP_BY_HOP_HEADERS.has(lower) ||
      connectionTokens.has(lower)
    ) {
      continue;
    }
    headers[key] = value;
  }
  headers['host'] = targetAuthority;
  headers['connection'] = 'close';
  return headers;
}

/**
 * Strips hop-by-hop response headers (including upstream `Connection: close` and any tokens
 * named in `Connection`) before writing the proxied response back to the client so HTTP/1.1
 * client keep-alive reuse works cleanly while the upstream leg remains `Connection: close`.
 */
export function buildDownstreamResponseHeaders(
  rawHeaders: IncomingHttpHeaders,
): Record<string, string | string[] | undefined> {
  const connectionTokens = new Set<string>();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (key.toLowerCase() !== 'connection' || value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const part of values.join(',').split(',')) {
      const token = part.trim().toLowerCase();
      if (token) connectionTokens.add(token);
    }
  }
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith('proxy-') ||
      HOP_BY_HOP_HEADERS.has(lower) ||
      connectionTokens.has(lower)
    ) {
      continue;
    }
    headers[key] = value;
  }
  return headers;
}

export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxyHandle> {
  if (!options.controlSecret || options.controlSecret.length < 16) {
    throw new Error('Egress proxy control secret must be at least 16 characters');
  }
  const now = options.now ?? Date.now;
  const proxyPort = options.proxyPort ?? DEFAULT_EGRESS_PROXY_PORT;
  const proxyHost = options.proxyHost ?? '0.0.0.0';
  const maxConnections = options.maxConnections ?? MAX_CONCURRENT_CONNECTIONS;
  const dnsLookup = options.dnsLookup ?? defaultLookup(options.dnsServers);
  const controlSecretDigest = sha256Hex(options.controlSecret);

  const tokensByHash = new Map<string, StoredToken>();
  const tokensById = new Map<string, StoredToken>();
  const audit: EgressAuditEntry[] = [];
  let activeConnections = 0;

  const recordAudit = (entry: EgressAuditEntry): void => {
    audit.push(entry);
    if (audit.length > MAX_AUDIT_ENTRIES) audit.shift();
  };

  const revokeStoredToken = (stored: StoredToken): void => {
    tokensByHash.delete(stored.token_sha256);
    tokensById.delete(stored.token_id);
    for (const socket of stored.activeSockets) {
      try {
        socket.destroy();
      } catch {
        // ignore teardown errors
      }
    }
    stored.activeSockets.clear();
  };

  const authenticate = (header: string | undefined): StoredToken | null => {
    const token = parseProxyToken(header);
    if (!token) return null;
    const hash = sha256Hex(token);
    const stored = tokensByHash.get(hash);
    if (!stored) return null;
    if (stored.expires_at_ms <= now()) {
      revokeStoredToken(stored);
      return null;
    }
    return stored;
  };

  const evaluateTarget = async (
    stored: StoredToken,
    hostRaw: string,
    port: number,
  ): Promise<
    | {
        readonly ok: true;
        readonly host: string;
        readonly addresses: readonly EgressResolvedAddress[];
      }
    | {
        readonly ok: false;
        readonly status: number;
        readonly reason: string;
        readonly host: string;
      }
  > => {
    const host = normalizeEgressHostname(hostRaw);
    if (!isEgressEligibleHostname(host)) {
      return { ok: false, status: 403, reason: 'forbidden_host', host };
    }
    if (!hostMatchesEgressAllowlist(host, stored.allowlist)) {
      return { ok: false, status: 403, reason: 'not_allowlisted', host };
    }
    if (!stored.allowed_ports.includes(port)) {
      return { ok: false, status: 403, reason: 'port_not_allowed', host };
    }
    let resolved: readonly EgressResolvedAddress[];
    try {
      resolved = await dnsLookup(host);
    } catch {
      return { ok: false, status: 502, reason: 'dns_failure', host };
    }
    if (resolved.length === 0) {
      return { ok: false, status: 502, reason: 'dns_empty', host };
    }
    // Validate every answer; a single private/internal record fails closed.
    for (const record of resolved) {
      if (record.family !== 4 && record.family !== 6) {
        return { ok: false, status: 502, reason: 'dns_invalid_family', host };
      }
      if (isBlockedIpAddress(record.address)) {
        return { ok: false, status: 403, reason: 'blocked_address', host };
      }
    }
    // Prefer IPv4 before IPv6 across already-validated pinned addresses so dual-stack
    // public hosts succeed cleanly inside IPv4-only Docker bridge networks (ADR-0088).
    const ordered = [
      ...resolved.filter((record) => record.family === 4),
      ...resolved.filter((record) => record.family === 6),
    ];
    return { ok: true, host, addresses: ordered };
  };

  const writeRawResponse = (
    socket: Socket,
    status: number,
    statusText: string,
    headers: Record<string, string>,
  ): void => {
    if (socket.destroyed) return;
    const lines = [`HTTP/1.1 ${status} ${statusText}`];
    for (const [key, value] of Object.entries(headers)) lines.push(`${key}: ${value}`);
    lines.push('Connection: close', '', '');
    try {
      socket.end(lines.join('\r\n'));
    } catch {
      // ignore client teardown
    }
  };

  const denySocket = (
    socket: Socket,
    status: number,
    reason: string,
    host: string,
    port: number,
    jobId: string | null,
  ): void => {
    const headers: Record<string, string> = {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': '0',
    };
    if (status === 407) headers['Proxy-Authenticate'] = 'Basic realm="ailora-egress"';
    recordAudit({
      ts: new Date(now()).toISOString(),
      job_id: jobId,
      host,
      port,
      decision: 'deny',
      reason,
    });
    const statusText =
      status === 407
        ? 'Proxy Authentication Required'
        : status === 403
          ? 'Forbidden'
          : status === 429
            ? 'Too Many Requests'
            : status === 503
              ? 'Service Unavailable'
              : 'Bad Gateway';
    writeRawResponse(socket, status, statusText, headers);
  };

  const connectPinned = (address: string, family: 4 | 6, port: number): Promise<Socket> =>
    new Promise((resolve, reject) => {
      const socket = createConnection({ host: address, port, family });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('connect timeout'));
      }, 15_000);
      timer.unref?.();
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

  const connectFirstPinned = async (
    addresses: readonly EgressResolvedAddress[],
    port: number,
  ): Promise<{ readonly socket: Socket; readonly address: string; readonly family: 4 | 6 }> => {
    let lastError: unknown = new Error('no validated addresses');
    const dial = options.connectSocket ?? connectPinned;
    for (const candidate of addresses) {
      try {
        const socket = await dial(candidate.address, candidate.family, port);
        return { socket, address: candidate.address, family: candidate.family };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('connect failed');
  };

  const proxyServer: Server = createHttpServer((req, res) => {
    void handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end();
    });
  });

  const MAX_SOCKETS_PER_JOB = 128; // 64 bidirectional tunnels (client + upstream)
  const SOCKET_IDLE_TIMEOUT_MS = 60_000;

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const startedAt = now();
    const stored = authenticate(req.headers['proxy-authorization']);
    const rawUrl = req.url ?? '';
    let host = '';
    let port = 80;
    let targetUrl: URL | null = null;
    try {
      targetUrl = new URL(rawUrl);
    } catch {
      targetUrl = null;
    }
    if (targetUrl) {
      const parsed = parseAuthority(targetUrl.host, targetUrl.protocol === 'https:' ? 443 : 80);
      if (parsed) {
        host = parsed.host;
        port = parsed.port;
      }
    }
    const denyHttp = (status: number, reason: string): void => {
      recordAudit({
        ts: new Date(now()).toISOString(),
        job_id: stored?.job_id ?? null,
        host: normalizeEgressHostname(host),
        port,
        decision: 'deny',
        reason,
      });
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'close',
      });
      if (status === 407) res.setHeader('Proxy-Authenticate', 'Basic realm="ailora-egress"');
      res.end();
      req.resume();
    };

    if (!stored) {
      denyHttp(407, 'token_invalid');
      return;
    }
    if (activeConnections >= maxConnections) {
      denyHttp(429, 'too_many_connections');
      return;
    }
    if (stored.activeSockets.size >= MAX_SOCKETS_PER_JOB) {
      denyHttp(429, 'too_many_job_connections');
      return;
    }
    if (!targetUrl || targetUrl.protocol !== 'http:' || rawUrl.startsWith('https://')) {
      denyHttp(400, 'unsupported_request');
      return;
    }
    if (targetUrl.username || targetUrl.password) {
      denyHttp(403, 'embedded_credentials');
      return;
    }
    const decision = await evaluateTarget(stored, targetUrl.hostname, port);
    if (!decision.ok) {
      denyHttp(decision.status, decision.reason);
      return;
    }
    let upstream: Socket;
    let pinnedAddress: string;
    try {
      const connected = await connectFirstPinned(decision.addresses, port);
      upstream = connected.socket;
      pinnedAddress = connected.address;
    } catch {
      denyHttp(502, 'connect_failed');
      return;
    }
    const clientSocket = req.socket;
    if (clientSocket.destroyed || res.destroyed) {
      upstream.destroy();
      return;
    }
    activeConnections += 1;
    stored.activeSockets.add(upstream);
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

    const headers = buildUpstreamRequestHeaders(req.headers, targetUrl.host);
    // Omit `agent` when passing `createConnection`: in Node `_http_client`, `agent: false`
    // instantiates a fresh `http.Agent` whose `.createConnection` silently overrides
    // `options.createConnection` and opens an unpinned second socket.
    const upstreamReq = httpRequest({
      host: pinnedAddress,
      port,
      method: req.method,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers,
      createConnection: () => upstream,
    });
    const onClientClose = (): void => {
      upstreamReq.destroy();
      upstream.destroy();
      cleanup();
    };
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      activeConnections = Math.max(0, activeConnections - 1);
      stored.activeSockets.delete(upstream);
      clientSocket.off('timeout', onClientTimeout);
      clientSocket.off('close', onClientClose);
      upstream.off('timeout', onUpstreamTimeout);
      const bytes =
        typeof clientSocket.bytesRead === 'number' && typeof clientSocket.bytesWritten === 'number'
          ? clientSocket.bytesRead + clientSocket.bytesWritten
          : 0;
      recordAudit({
        ts: new Date(now()).toISOString(),
        job_id: stored.job_id,
        host: decision.host,
        port,
        decision: 'allow',
        bytes,
        duration_ms: Math.max(0, now() - startedAt),
      });
    };
    res.once('finish', cleanup);
    res.once('close', cleanup);
    upstream.once('close', cleanup);
    clientSocket.once('close', onClientClose);
    upstreamReq.once('response', (upstreamRes) => {
      res.writeHead(
        upstreamRes.statusCode ?? 502,
        buildDownstreamResponseHeaders(upstreamRes.headers),
      );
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
    if (req.readableEnded) {
      upstreamReq.end();
    } else {
      req.pipe(upstreamReq);
    }
  };

  proxyServer.on('connect', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    // Synchronously attach an error handler BEFORE any await so a client RST during DNS/connect
    // never throws an uncaught ECONNRESET and crashes the egress proxy container.
    let upstream: Socket | null = null;
    clientSocket.on('error', () => {
      upstream?.destroy();
      clientSocket.destroy();
    });
    void (async () => {
      if (clientSocket.destroyed) return;
      const startedAt = now();
      const stored = authenticate(req.headers['proxy-authorization']);
      const authority = parseAuthority(req.url ?? '', 443);
      const hostRaw = authority?.host ?? '';
      const port = authority?.port ?? 0;
      if (!authority) {
        denySocket(clientSocket, 400, 'invalid_authority', hostRaw, port, stored?.job_id ?? null);
        return;
      }
      if (!stored) {
        denySocket(clientSocket, 407, 'token_invalid', hostRaw, port, null);
        return;
      }
      if (activeConnections >= maxConnections) {
        denySocket(clientSocket, 429, 'too_many_connections', hostRaw, port, stored.job_id);
        return;
      }
      if (stored.activeSockets.size >= MAX_SOCKETS_PER_JOB) {
        denySocket(clientSocket, 429, 'too_many_job_connections', hostRaw, port, stored.job_id);
        return;
      }
      const decision = await evaluateTarget(stored, hostRaw, port);
      if (clientSocket.destroyed) return;
      if (!decision.ok) {
        denySocket(
          clientSocket,
          decision.status,
          decision.reason,
          decision.host || hostRaw,
          port,
          stored.job_id,
        );
        return;
      }
      try {
        const connected = await connectFirstPinned(decision.addresses, port);
        upstream = connected.socket;
      } catch {
        if (!clientSocket.destroyed) {
          denySocket(clientSocket, 502, 'connect_failed', decision.host, port, stored.job_id);
        }
        return;
      }
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      const upstreamSock = upstream;
      activeConnections += 1;
      stored.activeSockets.add(clientSocket);
      stored.activeSockets.add(upstreamSock);
      let bytes = 0;
      const onClientData = (chunk: Buffer): void => {
        bytes += chunk.length;
      };
      const onUpstreamData = (chunk: Buffer): void => {
        bytes += chunk.length;
      };
      clientSocket.on('data', onClientData);
      upstreamSock.on('data', onUpstreamData);
      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        activeConnections = Math.max(0, activeConnections - 1);
        stored.activeSockets.delete(clientSocket);
        stored.activeSockets.delete(upstreamSock);
        recordAudit({
          ts: new Date(now()).toISOString(),
          job_id: stored.job_id,
          host: decision.host,
          port,
          decision: 'allow',
          bytes,
          duration_ms: Math.max(0, now() - startedAt),
        });
      };
      clientSocket.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
        clientSocket.destroy();
        upstreamSock.destroy();
      });
      upstreamSock.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => {
        upstreamSock.destroy();
        clientSocket.destroy();
      });
      clientSocket.once('close', () => {
        upstreamSock.destroy();
        cleanup();
      });
      upstreamSock.once('close', () => {
        clientSocket.destroy();
        cleanup();
      });
      upstreamSock.on('error', () => {
        clientSocket.destroy();
        upstreamSock.destroy();
      });
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstreamSock.write(head);
      clientSocket.pipe(upstreamSock);
      upstreamSock.pipe(clientSocket);
    })().catch(() => {
      upstream?.destroy();
      try {
        clientSocket.destroy();
      } catch {
        // ignore
      }
    });
  });

  const controlServer = createHttpServer((req, res) => {
    void (async () => {
      const authDigest = sha256Hex(String(req.headers['x-ailora-egress-control-token'] ?? ''));
      if (!safeEqualHex(authDigest, controlSecretDigest)) {
        sendControlJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        sendControlJson(res, 200, { ok: true, active_tokens: tokensById.size });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/audit') {
        const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
        const limit = Number.isInteger(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 100;
        sendControlJson(res, 200, { entries: audit.slice(-limit) });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/tokens') {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          sendControlJson(res, 400, { error: 'invalid_body' });
          return;
        }
        let grant: EgressTokenGrant;
        let tokenSha256: string;
        try {
          const raw = body as Record<string, unknown>;
          grant = validateGrant(raw);
          if (
            typeof raw['token_sha256'] !== 'string' ||
            !SHA256_HEX_PATTERN.test(raw['token_sha256'])
          ) {
            throw new Error('Invalid token_sha256');
          }
          tokenSha256 = raw['token_sha256'];
        } catch {
          sendControlJson(res, 400, { error: 'invalid_grant' });
          return;
        }
        const stored: StoredToken = {
          ...grant,
          token_sha256: tokenSha256,
          allowed_ports:
            grant.allowed_ports && grant.allowed_ports.length > 0
              ? [...grant.allowed_ports]
              : [...DEFAULT_EGRESS_ALLOWED_PORTS],
          activeSockets: new Set(),
        };
        const prior = tokensById.get(grant.token_id);
        if (prior) revokeStoredToken(prior);
        tokensByHash.set(tokenSha256, stored);
        tokensById.set(grant.token_id, stored);
        sendControlJson(res, 201, { token_id: grant.token_id, expires_at_ms: grant.expires_at_ms });
        return;
      }
      const deleteMatch = /^\/tokens\/([a-zA-Z0-9_-]{3,128})$/.exec(url.pathname);
      if (req.method === 'DELETE' && deleteMatch?.[1]) {
        const stored = tokensById.get(deleteMatch[1]);
        if (stored) {
          revokeStoredToken(stored);
          sendControlJson(res, 200, { revoked: true });
        } else {
          sendControlJson(res, 200, { revoked: false });
        }
        return;
      }
      sendControlJson(res, 404, { error: 'not_found' });
    })().catch(() => {
      if (!res.headersSent) sendControlJson(res, 500, { error: 'internal' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    proxyServer.once('error', reject);
    proxyServer.listen(proxyPort, proxyHost, () => {
      proxyServer.off('error', reject);
      resolve();
    });
  });

  let boundControlPath: string | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      controlServer.once('error', reject);
      if (options.control.kind === 'unix') {
        const { socketPath } = options.control;
        try {
          mkdirSync(socketPath.slice(0, Math.max(0, socketPath.lastIndexOf('/'))) || '/', {
            recursive: true,
          });
        } catch {
          // directory may be a mounted volume path
        }
        try {
          unlinkSync(socketPath);
        } catch {
          // no stale socket
        }
        boundControlPath = socketPath;
        controlServer.listen(socketPath, () => {
          controlServer.off('error', reject);
          resolve();
        });
      } else {
        controlServer.listen(options.control.port, options.control.host, () => {
          controlServer.off('error', reject);
          resolve();
        });
      }
    });
  } catch (error) {
    proxyServer.close();
    throw error;
  }

  return {
    proxyPort,
    close: async () => {
      for (const stored of [...tokensById.values()]) revokeStoredToken(stored);
      await new Promise<void>((resolve) => {
        controlServer.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        proxyServer.close(() => resolve());
      });
      if (boundControlPath) {
        try {
          unlinkSync(boundControlPath);
        } catch {
          // ignore
        }
      }
    },
  };
}

export interface EgressProxyEnv {
  readonly AILORA_EGRESS_PROXY_PORT?: string | undefined;
  readonly AILORA_EGRESS_PROXY_HOST?: string | undefined;
  readonly AILORA_EGRESS_CONTROL_SECRET?: string | undefined;
  readonly AILORA_EGRESS_CONTROL_SOCKET?: string | undefined;
  readonly AILORA_EGRESS_CONTROL_BIND?: string | undefined;
  readonly AILORA_EGRESS_DNS_SERVERS?: string | undefined;
}

/** Starts the singleton egress proxy from process environment (dist entrypoint). */
export async function startEgressProxyFromEnv(env: EgressProxyEnv): Promise<EgressProxyHandle> {
  const controlSecret = env.AILORA_EGRESS_CONTROL_SECRET ?? '';
  if (!controlSecret) throw new Error('AILORA_EGRESS_CONTROL_SECRET is required');
  const proxyPortRaw = env.AILORA_EGRESS_PROXY_PORT;
  const proxyPort = proxyPortRaw ? Number.parseInt(proxyPortRaw, 10) : DEFAULT_EGRESS_PROXY_PORT;
  if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
    throw new Error('Invalid AILORA_EGRESS_PROXY_PORT');
  }
  const dnsServers = (env.AILORA_EGRESS_DNS_SERVERS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const socketPath = env.AILORA_EGRESS_CONTROL_SOCKET?.trim();
  let control: EgressProxyOptions['control'];
  if (socketPath) {
    control = { kind: 'unix', socketPath };
  } else {
    const bind = env.AILORA_EGRESS_CONTROL_BIND?.trim() || `0.0.0.0:${DEFAULT_EGRESS_CONTROL_PORT}`;
    const parsed = parseAuthority(bind, DEFAULT_EGRESS_CONTROL_PORT);
    if (!parsed) throw new Error('Invalid AILORA_EGRESS_CONTROL_BIND');
    control = { kind: 'tcp', host: parsed.host, port: parsed.port };
  }
  return startEgressProxy({
    controlSecret,
    control,
    proxyPort,
    proxyHost: env.AILORA_EGRESS_PROXY_HOST?.trim() || '0.0.0.0',
    ...(dnsServers.length > 0 ? { dnsServers } : {}),
  });
}

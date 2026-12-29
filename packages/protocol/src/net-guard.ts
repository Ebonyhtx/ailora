/**
 * Shared IPv4/IPv6 classification for outbound egress guards (`docs/07` Section 2.3.2).
 * Pure functions only; both `llm/vault` fetches and `sandbox-broker` egress proxy use this
 * single implementation so SSRF policy cannot drift between components.
 */

export function parseIpv4Int(ip: string): number | null {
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

function isBlockedIpv4(ip: string): boolean {
  const n = parseIpv4Int(ip);
  if (n === null) return true;

  const ranges: ReadonlyArray<readonly [number, number]> = [
    [0x00000000, 0x00ffffff], // 0.0.0.0/8 (this network)
    [0x0a000000, 0x0affffff], // 10.0.0.0/8 (RFC1918)
    [0x64400000, 0x647fffff], // 100.64.0.0/10 (CGNAT)
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8 (loopback)
    [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 (link-local / cloud metadata)
    [0xac100000, 0xac1fffff], // 172.16.0.0/12 (RFC1918)
    [0xc0000000, 0xc00000ff], // 192.0.0.0/24 (IETF protocol assignments)
    [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 (RFC1918)
    [0xc6120000, 0xc613ffff], // 198.18.0.0/15 (benchmarking)
    [0xe0000000, 0xffffffff], // 224.0.0.0/4+ (multicast & reserved)
  ];

  return ranges.some(([start, end]) => n >= start && n <= end);
}

function expandIpv6Words(rawIp: string): number[] | null {
  const zoneIndex = rawIp.indexOf('%');
  const ip = zoneIndex >= 0 ? rawIp.slice(0, zoneIndex) : rawIp;

  const halves = ip.split('::');
  if (halves.length > 2) return null;

  const parseSegmentList = (segStr: string): number[] | null => {
    if (segStr === '') return [];
    const tokens = segStr.split(':');
    const words: number[] = [];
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
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * Classifies IPv4 and IPv6 addresses to block loopback, RFC1918, link-local/metadata,
 * CGNAT, and IPv6 ULA/mapped internal ranges.
 */
function detectIpVersion(input: string): 4 | 6 | 0 {
  if (parseIpv4Int(input) !== null) return 4;
  if (input.includes(':') && expandIpv6Words(input) !== null) return 6;
  return 0;
}

export function isBlockedIpAddress(ip: string): boolean {
  const version = detectIpVersion(ip);
  if (version === 4) {
    return isBlockedIpv4(ip);
  }
  if (version === 6) {
    const words = expandIpv6Words(ip);
    if (!words) return true;

    const w0 = words[0] ?? 0;
    const isAllZeroPrefix = words.slice(0, 7).every((w) => w === 0);
    // :: and ::1
    if (isAllZeroPrefix && ((words[7] ?? 0) === 0 || (words[7] ?? 0) === 1)) {
      return true;
    }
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
    // ::/96 IPv4-compatible IPv6 (deprecated but still parsed by some stacks; e.g. ::7f00:1)
    if (words.slice(0, 6).every((w) => w === 0)) {
      return isBlockedIpv4(embeddedIpv4);
    }
    // 64:ff9b:1::/48 RFC 8215 local-use NAT64 prefix
    if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 1) {
      return true;
    }
    // 64:ff9b::/96 Well-Known Prefix NAT64 embedding an IPv4 destination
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
    // fc00::/7 Unique Local Addresses
    if ((w0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 Link-Local
    if ((w0 & 0xffc0) === 0xfe80) return true;
    // ff00::/8 Multicast
    if ((w0 & 0xff00) === 0xff00) return true;

    return false;
  }
  return true;
}

export function normalizeEgressHostname(rawHostname: string): string {
  const stripped = rawHostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return stripped.endsWith('.') ? stripped.slice(0, -1) : stripped;
}

export function isIpLiteralHostname(hostname: string): boolean {
  return detectIpVersion(normalizeEgressHostname(hostname)) !== 0;
}

/**
 * Local-only hostname suffixes that the egress proxy never allows as outbound targets.
 * Shared with package-registry preflight so configuration truth cannot drift from the
 * runtime egress decision (ADR-0086).
 */
export function isInternalEgressHostname(hostname: string): boolean {
  const host = normalizeEgressHostname(hostname);
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host.endsWith('.home.arpa')
  );
}

/** True only for a normalized DNS hostname eligible as a controlled egress target. */
export function isEgressEligibleHostname(hostname: string): boolean {
  const host = normalizeEgressHostname(hostname);
  return Boolean(host) && !isIpLiteralHostname(host) && !isInternalEgressHostname(host);
}

/**
 * Matches a normalized hostname against `'*'` (any egress-eligible public DNS hostname),
 * an exact hostname, or a controlled `*.suffix` rule. Wildcards and `'*'` never match IP
 * literals or internal/localhost hostnames.
 */
export function hostMatchesEgressAllowlist(
  hostname: string,
  allowlist: readonly string[],
): boolean {
  const host = normalizeEgressHostname(hostname);
  if (!isEgressEligibleHostname(host)) return false;
  for (const rawEntry of allowlist) {
    const trimmed = rawEntry.trim();
    if (trimmed === '*') return true;
    const entry = normalizeEgressHostname(trimmed);
    if (!entry) continue;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // ".example.com"
      if (suffix.length > 1 && host.endsWith(suffix) && host.length > suffix.length) {
        return true;
      }
      continue;
    }
    if (host === entry) return true;
  }
  return false;
}

/**
 * Parses an HTTP CONNECT / Host authority (`host`, `host:port`, `[ipv6]:port`) into a normalized
 * hostname and validated TCP port. Shared between `browser-ssrf-proxy` and `sandbox-broker`
 * `egress-proxy` so authority parsing cannot drift (ADR-0115).
 */
export function parseProxyAuthority(
  rawAuthority: string,
  defaultPort: number,
): { readonly host: string; readonly port: number } | null {
  const value = rawAuthority.trim();
  if (!value || /[\s/@]/.test(value)) return null;
  let host: string;
  let portStr: string | null = null;
  if (value.startsWith('[')) {
    const closeIdx = value.indexOf(']');
    if (closeIdx < 2) return null;
    host = value.slice(1, closeIdx);
    const rest = value.slice(closeIdx + 1);
    if (rest.startsWith(':')) portStr = rest.slice(1);
    else if (rest.length > 0) return null;
  } else {
    const colonIdx = value.lastIndexOf(':');
    if (colonIdx === 0) return null;
    if (colonIdx > 0 && value.indexOf(':') === colonIdx) {
      host = value.slice(0, colonIdx);
      portStr = value.slice(colonIdx + 1);
    } else {
      host = value;
    }
  }
  if (portStr !== null && !/^\d{1,5}$/.test(portStr)) return null;
  const port = portStr !== null ? Number.parseInt(portStr, 10) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const normalized = normalizeEgressHostname(host);
  if (!normalized) return null;
  return { host: normalized, port };
}

export const PROXY_HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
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
 * Strips RFC 9110 hop-by-hop headers, `proxy-*` headers, and any headers nominated in
 * `Connection:` before forwarding an HTTP proxy request upstream.
 */
export function stripProxyHopByHopHeaders(
  rawHeaders: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string | string[]> {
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
      PROXY_HOP_BY_HOP_HEADERS.has(lower) ||
      connectionTokens.has(lower)
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

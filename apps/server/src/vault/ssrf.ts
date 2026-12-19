import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AiloraError } from '@ailora/protocol';

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface EgressValidationOptions {
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
}

export interface ValidatedOutboundTarget {
  readonly url: URL;
  readonly pinnedAddress: string;
  readonly family: 4 | 6;
}

const MAX_REDIRECT_HOPS = 5;

function parseIpv4Int(ip: string): number | null {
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
 * CGNAT, and IPv6 ULA/mapped internal ranges (`docs/07` Section 2.3.2).
 */
export function isBlockedIpAddress(ip: string): boolean {
  const version = isIP(ip);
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
    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (
      words[0] === 0 &&
      words[1] === 0 &&
      words[2] === 0 &&
      words[3] === 0 &&
      words[4] === 0 &&
      words[5] === 0xffff
    ) {
      const hi = words[6] ?? 0;
      const lo = words[7] ?? 0;
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(ipv4);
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

async function defaultDnsLookup(hostname: string): Promise<readonly ResolvedAddress[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((rec) => ({
    address: rec.address,
    family: rec.family === 6 ? 6 : 4,
  }));
}

function normalizeHostname(rawHostname: string): string {
  const stripped = rawHostname.replace(/^\[|\]$/g, '').toLowerCase();
  return stripped.endsWith('.') ? stripped.slice(0, -1) : stripped;
}

/**
 * Resolves DNS and rejects private/internal IP targets unless explicitly allowlisted.
 */
export async function validateOutboundUrl(
  rawUrl: string,
  options: EgressValidationOptions = {},
): Promise<ValidatedOutboundTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (error) {
    throw new AiloraError('ERR_VALIDATION', `Malformed URL "${rawUrl}"`, { cause: error });
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AiloraError('ERR_SSRF_BLOCKED', `Disallowed outbound URL scheme "${url.protocol}"`);
  }

  if (url.username || url.password) {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'URL embedded credentials are forbidden');
  }

  const host = normalizeHostname(url.hostname);
  if (!host) {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Empty outbound hostname');
  }

  const allowPrivateSet = new Set((options.allowPrivateHosts ?? []).map((h) => h.toLowerCase()));
  const explicitlyAllowlisted = allowPrivateSet.has(host);

  if (isIP(host) !== 0) {
    if (!explicitlyAllowlisted && isBlockedIpAddress(host)) {
      throw new AiloraError('ERR_SSRF_BLOCKED', `Blocked internal IP address target "${host}"`);
    }
    return {
      url,
      pinnedAddress: host,
      family: isIP(host) === 6 ? 6 : 4,
    };
  }

  if (!explicitlyAllowlisted && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw new AiloraError('ERR_SSRF_BLOCKED', `Blocked local hostname "${host}"`);
  }

  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const resolved = await dnsLookup(host);
  if (resolved.length === 0) {
    throw new AiloraError('ERR_SSRF_BLOCKED', `DNS resolved no addresses for "${host}"`);
  }

  if (!explicitlyAllowlisted) {
    for (const record of resolved) {
      if (isBlockedIpAddress(record.address)) {
        throw new AiloraError(
          'ERR_SSRF_BLOCKED',
          `Hostname "${host}" resolved to blocked address "${record.address}"`,
        );
      }
    }
  }

  const primary = resolved[0];
  if (!primary) {
    throw new AiloraError('ERR_SSRF_BLOCKED', `No primary address resolved for "${host}"`);
  }

  return {
    url,
    pinnedAddress: primary.address,
    family: primary.family,
  };
}

export type TransportFetchFn = (
  target: ValidatedOutboundTarget,
  init: RequestInit,
) => Promise<Response>;

/**
 * Executes HTTP requests with pre-flight DNS SSRF validation and bounded redirect re-verification.
 */
export async function fetchWithSsrfGuard(
  initialUrl: string,
  options: EgressValidationOptions & {
    readonly init?: RequestInit | undefined;
    readonly transport?: TransportFetchFn | undefined;
    readonly maxRedirects?: number | undefined;
  } = {},
): Promise<{ readonly response: Response; readonly finalTarget: ValidatedOutboundTarget }> {
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECT_HOPS;
  const transport: TransportFetchFn =
    options.transport ??
    ((target, init) =>
      fetch(target.url.toString(), {
        ...init,
        redirect: 'manual',
      }));

  let currentUrl = initialUrl;
  let hops = 0;

  while (true) {
    const target = await validateOutboundUrl(currentUrl, options);
    const response = await transport(target, options.init ?? {});

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        return { response, finalTarget: target };
      }
      if (hops >= maxRedirects) {
        await response.body?.cancel().catch(() => undefined);
        throw new AiloraError(
          'ERR_SSRF_BLOCKED',
          `Outbound redirect count exceeded max limit of ${maxRedirects}`,
        );
      }
      hops += 1;
      await response.body?.cancel().catch(() => undefined);
      currentUrl = new URL(location, target.url).toString();
      continue;
    }

    return { response, finalTarget: target };
  }
}

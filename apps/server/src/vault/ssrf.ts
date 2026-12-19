import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AiloraError, isBlockedIpAddress } from '@ailora/protocol';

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

export { isBlockedIpAddress } from '@ailora/protocol';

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

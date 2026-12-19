import { AiloraError } from '@ailora/protocol';

export interface ParsedBundleOrigin {
  readonly origin: string;
  readonly protocol: 'http:' | 'https:';
  readonly hostname: string;
  readonly port: string;
}

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function normalizeHostname(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  const colon = host.lastIndexOf(':');
  if (colon > 0 && !host.includes(']') && host.indexOf(':') === colon) {
    host = host.slice(0, colon);
  }
  return host;
}

function looksLikeIpLiteral(host: string): boolean {
  if (host.includes(':')) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

/**
 * Parses `AILORA_BUNDLE_ORIGIN` (ADR-0069). The value is a concrete base origin such as
 * `https://bundles.example.com` or `http://bundle.localhost:8080`; each bundle gets a
 * `<bundle-id>.<base-host>` subdomain, never a wildcard string in configuration.
 */
export function parseBundleBaseOrigin(raw: string): ParsedBundleOrigin {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new AiloraError('ERR_VALIDATION', 'AILORA_BUNDLE_ORIGIN must be a concrete origin');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'AILORA_BUNDLE_ORIGIN must be a valid http(s) origin');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AiloraError('ERR_VALIDATION', 'AILORA_BUNDLE_ORIGIN must use http or https');
  }
  if (url.username || url.password) {
    throw new AiloraError('ERR_VALIDATION', 'AILORA_BUNDLE_ORIGIN must not include credentials');
  }
  if (url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'AILORA_BUNDLE_ORIGIN must be an origin without path, query, or fragment',
    );
  }
  const hostname = normalizeHostname(url.hostname);
  if (!hostname || looksLikeIpLiteral(hostname) || hostname === 'localhost') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'AILORA_BUNDLE_ORIGIN must use a DNS hostname (not an IP literal or bare localhost)',
    );
  }
  const labels = hostname.split('.');
  if (
    labels.length < 2 ||
    hostname.length > 204 ||
    !labels.every((label) => DNS_LABEL_RE.test(label))
  ) {
    throw new AiloraError('ERR_VALIDATION', 'AILORA_BUNDLE_ORIGIN has an invalid hostname');
  }
  return {
    origin: url.origin,
    protocol: url.protocol as 'http:' | 'https:',
    hostname,
    port: url.port,
  };
}

/**
 * Prevents the per-bundle wildcard namespace from colliding with the main application host.
 * Host-only session cookies never travel to sibling/subdomain hosts, but a base origin that
 * equals or is a parent of the main host would let `<bundle-id>.<base>` overlap the main host.
 */
export function validateBundleBaseOriginForMain(
  raw: string,
  mainHost: string | undefined,
): ParsedBundleOrigin {
  const parsed = parseBundleBaseOrigin(raw);
  if (!mainHost) return parsed;
  const normalizedMain = normalizeHostname(mainHost);
  if (!normalizedMain) return parsed;
  if (normalizedMain === parsed.hostname) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'AILORA_BUNDLE_ORIGIN host must differ from the main application host',
    );
  }
  if (normalizedMain.endsWith(`.${parsed.hostname}`)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'AILORA_BUNDLE_ORIGIN must not be a parent domain of the main application host',
    );
  }
  return parsed;
}

/**
 * True for the bundle base host and any subdomain under it (valid bundle id or not).
 * The interaction gateway uses this to keep malformed/unknown sibling hosts off main-app routes.
 */
export function isBundleHostNamespace(
  hostHeader: string | undefined,
  baseHostname: string,
): boolean {
  if (!hostHeader) return false;
  const host = normalizeHostname(hostHeader);
  const base = normalizeHostname(baseHostname);
  if (!host || !base) return false;
  return host === base || host.endsWith(`.${base}`);
}

/** Extracts the bundle id from `<bundle-id>.<base-host>[:port]`, or null for any other host. */
export function matchBundleHost(
  hostHeader: string | undefined,
  baseHostname: string,
): string | null {
  if (!hostHeader) return null;
  const host = normalizeHostname(hostHeader);
  const base = normalizeHostname(baseHostname);
  if (!host || !base || !host.endsWith(`.${base}`)) return null;
  const prefix = host.slice(0, -(base.length + 1));
  if (!prefix || prefix.includes('.')) return null;
  if (!/^[a-z0-9][a-z0-9-]{6,46}[a-z0-9]$/.test(prefix)) return null;
  return prefix;
}

/** Builds the isolated per-bundle origin from the configured base origin. */
export function primaryBundleOrigin(base: ParsedBundleOrigin, bundleId: string): string {
  if (!/^[a-z0-9][a-z0-9-]{6,46}[a-z0-9]$/.test(bundleId)) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid bundle id for preview origin');
  }
  const url = new URL(base.origin);
  url.hostname = `${bundleId}.${base.hostname}`;
  return url.origin;
}

export function bundleOriginTemplate(base: ParsedBundleOrigin): string {
  return `${base.protocol}//<bundle-id>.${base.hostname}${base.port ? `:${base.port}` : ''}`;
}

/**
 * Pure URL, loopback, SSRF, and Never-Share policy helpers for Ailora Browser Companion.
 * Shared ES module imported by `background.js` (ADR-0114).
 */

export function deriveAppOriginFromBridgeUrl(bridgeUrl) {
  if (typeof bridgeUrl !== 'string' || !bridgeUrl.trim()) return '';
  try {
    const parsed = new URL(bridgeUrl.trim());
    if (parsed.protocol === 'wss:') return `https://${parsed.host}`;
    if (parsed.protocol === 'ws:') return `http://${parsed.host}`;
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.origin;
  } catch {
    // Ignore malformed bridge URL.
  }
  return '';
}

export function deriveBridgeUrlFromAppOrigin(appOrigin) {
  if (typeof appOrigin !== 'string' || !appOrigin.trim()) return '';
  try {
    const parsed = new URL(appOrigin.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${parsed.host}/browser-bridge`;
  } catch {
    return '';
  }
}

export function normalizeHost(hostname) {
  return (hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

export function parseIpv4Octets(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

export function decodeIpv4MappedIpv6(host) {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(host);
  if (dotted) return parseIpv4Octets(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (hex) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

export function isIpv4PrivateOrSpecial(octets) {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

export function isLoopbackHost(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return ipv4[0] === 127;
  if (host.includes(':')) {
    const mapped = decodeIpv4MappedIpv6(host);
    if (mapped) return mapped[0] === 127;
  }
  return false;
}

export function isRestrictedHost(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || /^0(?::0){7}$/.test(host)) return true;
    const mapped = decodeIpv4MappedIpv6(host);
    if (mapped) return isIpv4PrivateOrSpecial(mapped);
    if (/^f[cd][0-9a-f]{0,2}:/i.test(host)) return true; // fc00::/7 ULA
    if (/^fe[89ab][0-9a-f]:/i.test(host)) return true; // fe80::/10 link-local
    if (/^ff[0-9a-f]{0,2}:/i.test(host)) return true; // ff00::/8 multicast
    return false;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host) || !host.includes('.')) {
    return true;
  }
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isIpv4PrivateOrSpecial(ipv4);
  return false;
}

export function effectivePort(parsedUrl) {
  if (parsedUrl.port) return parsedUrl.port;
  return parsedUrl.protocol === 'https:' ? '443' : '80';
}

export function isSameAppOrigin(rawUrl, appOrigin) {
  if (!rawUrl || !appOrigin) return false;
  try {
    const u = new URL(rawUrl);
    const app = new URL(appOrigin);
    if (u.origin === app.origin) return true;
    if (
      u.protocol === app.protocol &&
      effectivePort(u) === effectivePort(app) &&
      isLoopbackHost(u.hostname) &&
      isLoopbackHost(app.hostname)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function extractHttpOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function isPublicWebUrl(rawUrl, allowLoopbackOnly = false) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (allowLoopbackOnly && isLoopbackHost(parsed.hostname)) return true;
    return !isRestrictedHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isAppOriginLoopback(appOrigin) {
  if (!appOrigin) return false;
  try {
    return isLoopbackHost(new URL(appOrigin).hostname);
  } catch {
    return false;
  }
}

export function normalizeNeverShareHost(raw) {
  if (typeof raw !== 'string') return '';
  let candidate = raw.trim().toLowerCase();
  if (!candidate) return '';
  if (/^https?:\/\//.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  candidate = candidate.replace(/^\.+/, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  if (!candidate || candidate.length > 253 || /[^a-z0-9.-]/.test(candidate)) return '';
  return candidate;
}

export function isNeverShareUrl(rawUrl, neverShareHosts) {
  if (!Array.isArray(neverShareHosts) || neverShareHosts.length === 0) return false;
  let host = '';
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;
  return neverShareHosts.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

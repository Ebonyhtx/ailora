/**
 * Canonical site-origin normalization (scheme + lowercased host + non-default port).
 * Paths, query strings and fragments are stripped; userinfo, wildcards and non-http(s)
 * schemes are rejected.
 */
export function normalizeOrigin(
  raw: string,
  options?: { readonly assumeHttps?: boolean | undefined },
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    if (!options?.assumeHttps) return null;
    candidate = `https://${candidate}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    host.includes('*') ||
    host.includes('%') ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    [...host].some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code <= 0x20 || code === 0x7f || /\s/.test(ch);
    })
  ) {
    return null;
  }
  if (host.startsWith('[')) {
    if (!/^\[[0-9a-f:.]+\]$/.test(host)) return null;
  } else {
    if (!/^[a-z0-9._-]+$/.test(host)) return null;
    const labels = host.split('.');
    if (
      labels.some(
        (label) =>
          label.length === 0 || label.length > 63 || label.startsWith('-') || label.endsWith('-'),
      )
    ) {
      return null;
    }
  }
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`;
}

/** Strict URL origin for an already-absolute http(s) page/action URL. */
export function originFromUrl(raw: string): string | null {
  return normalizeOrigin(raw, { assumeHttps: false });
}

/** Exact origin equality (scheme + host + port), never a suffix/subdomain match. */
export function isExactOriginMatch(rawUrlOrOrigin: string, expectedOrigin: string): boolean {
  const actual = originFromUrl(rawUrlOrOrigin);
  const expected = normalizeOrigin(expectedOrigin, { assumeHttps: true });
  return actual !== null && expected !== null && actual === expected;
}

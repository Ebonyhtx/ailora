import { setGlobalProxyFromEnv } from 'node:http';

export type ProxyEnvironment = Readonly<Record<string, string | undefined>>;

export interface OutboundProxySetup {
  readonly applied: boolean;
  readonly restore: () => void;
  readonly error?: unknown;
}

/**
 * Normalize standard proxy environment variables for Node's built-in fetch/HTTP stack.
 * Local loopback destinations are always bypassed so the core can keep talking to the
 * sandbox broker, local sidecars and mock servers even when an HTTP(S) proxy is configured.
 */
function firstNonEmpty(values: ReadonlyArray<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim() ?? '';
    if (trimmed) return trimmed;
  }
  return '';
}

export function normalizeProxyEnvironment(env: ProxyEnvironment): ProxyEnvironment | null {
  const httpProxy = firstNonEmpty([env.HTTP_PROXY, env.http_proxy]);
  const httpsProxy = firstNonEmpty([env.HTTPS_PROXY, env.https_proxy]);
  if (!httpProxy && !httpsProxy) return null;

  const noProxyEntries = [env.NO_PROXY, env.no_proxy]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(',')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const local of ['localhost', '127.0.0.1', '::1']) {
    if (!noProxyEntries.includes(local)) noProxyEntries.push(local);
  }
  const noProxy = noProxyEntries.join(',');

  return {
    ...env,
    ...(httpProxy ? { HTTP_PROXY: httpProxy, http_proxy: httpProxy } : {}),
    ...(httpsProxy ? { HTTPS_PROXY: httpsProxy, https_proxy: httpsProxy } : {}),
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

/**
 * Enable standard HTTP_PROXY / HTTPS_PROXY / NO_PROXY support for Node's global fetch and
 * http(s).agent stack (Node >= 24). Returns a restore handle so callers/tests can roll back.
 */
export function configureOutboundProxy(env: ProxyEnvironment = process.env): OutboundProxySetup {
  const normalized = normalizeProxyEnvironment(env);
  if (!normalized) return { applied: false, restore: () => {} };
  try {
    const restore = setGlobalProxyFromEnv(normalized);
    return { applied: true, restore };
  } catch (error) {
    return { applied: false, restore: () => {}, error };
  }
}

import type { BundlePreviewDescriptorRecord, BundlePreviewTargetRecord } from './types.js';

const probeCache = new Map<string, Promise<boolean>>();

export function resetBundleProbeCacheForTests(): void {
  probeCache.clear();
}

/**
 * Probes whether `<bundle-id>.<base-host>` resolves to a real Ailora bundle preview host.
 * A CORS-readable marker header distinguishes the 204 probe from a misrouted 404 or unrelated
 * response. Results are cached per probe URL for the page lifetime.
 */
export function probeBundleOrigin(
  probeUrl: string,
  options: {
    readonly timeoutMs?: number | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
  } = {},
): Promise<boolean> {
  const cached = probeCache.get(probeUrl);
  if (cached) return cached;
  const timeoutMs = options.timeoutMs ?? 800;
  const fetchImpl = options.fetchImpl ?? fetch;
  const probe = new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      finish(false);
    }, timeoutMs);
    void fetchImpl(probeUrl, {
      mode: 'cors',
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal,
    })
      .then((response) => {
        const marker = response.headers.get('x-ailora-bundle-probe');
        finish(response.ok && marker === '1');
      })
      .catch(() => finish(false));
  });
  probeCache.set(probeUrl, probe);
  return probe;
}

/**
 * Resolves the preview target for an app bundle descriptor:
 * - explicit `per_bundle` uses the isolated subdomain (allow-scripts allow-same-origin)
 * - explicit `opaque_fallback` uses the tokenized path (allow-scripts only)
 * - `auto` probes the candidate host once; on failure/timeout falls back honestly.
 */
export async function resolveBundlePreviewTarget(
  descriptor: BundlePreviewDescriptorRecord,
  options: {
    readonly probe?: ((probeUrl: string) => Promise<boolean>) | undefined;
  } = {},
): Promise<BundlePreviewTargetRecord> {
  if (descriptor.mode === 'per_bundle' && descriptor.primary) return descriptor.primary;
  if (descriptor.mode === 'opaque_fallback' && descriptor.fallback) return descriptor.fallback;
  if (descriptor.mode === 'auto' && descriptor.primary) {
    const probeUrl = descriptor.primary.probe_url;
    const reachable = probeUrl
      ? await (options.probe ? options.probe(probeUrl) : probeBundleOrigin(probeUrl))
      : false;
    if (reachable) return descriptor.primary;
  }
  if (descriptor.fallback) return descriptor.fallback;
  if (descriptor.primary) return descriptor.primary;
  throw new Error('ERR_BUNDLE_PREVIEW_TARGET_UNAVAILABLE');
}

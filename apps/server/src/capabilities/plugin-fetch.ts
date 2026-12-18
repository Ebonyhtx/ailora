import { createHash } from 'node:crypto';
import { AiloraError } from '@ailora/protocol';
import { fetchWithSsrfGuard, type DnsLookupFn, type TransportFetchFn } from '../vault/index.js';

const MAX_PLUGIN_DOWNLOAD_BYTES = 50 * 1024 * 1024;

async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const header = response.headers.get('content-length');
  if (header) {
    const declared = Number.parseInt(header, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new AiloraError('ERR_VALIDATION', 'Plugin download exceeds size limit');
    }
  }
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new AiloraError('ERR_VALIDATION', 'Plugin download exceeds size limit');
    }
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          throw new AiloraError('ERR_VALIDATION', 'Plugin download exceeds size limit');
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // stream already closed
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Downloads a plugin archive from an HTTPS URL with mandatory pinned SHA-256, SSRF/redirect
 * validation, and bounded size. Bare URLs without a pinned digest are rejected upstream.
 */
export async function fetchPluginArchiveFromUrl(
  input: {
    readonly url: string;
    readonly sha256: string;
    readonly maxBytes?: number | undefined;
  },
  options: {
    readonly allowPrivateHosts?: readonly string[] | undefined;
    readonly dnsLookup?: DnsLookupFn | undefined;
    readonly transportFetch?: TransportFetchFn | undefined;
  } = {},
): Promise<Buffer> {
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    throw new AiloraError('ERR_VALIDATION', 'Invalid plugin URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new AiloraError('ERR_VALIDATION', 'Plugin URL must use HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new AiloraError('ERR_VALIDATION', 'Plugin URL credentials are forbidden');
  }
  if (!/^[a-f0-9]{64}$/.test(input.sha256)) {
    throw new AiloraError('ERR_VALIDATION', 'Plugin URL install requires a pinned sha256 digest');
  }
  const maxBytes = Math.min(input.maxBytes ?? MAX_PLUGIN_DOWNLOAD_BYTES, MAX_PLUGIN_DOWNLOAD_BYTES);
  const { response, finalTarget } = await fetchWithSsrfGuard(input.url, {
    allowPrivateHosts: options.allowPrivateHosts,
    dnsLookup: options.dnsLookup,
    transport: options.transportFetch,
    init: { method: 'GET', signal: AbortSignal.timeout(30_000) },
  });
  if (finalTarget.url.protocol !== 'https:') {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Plugin download redirect must remain HTTPS');
  }
  if (!response.ok) {
    throw new AiloraError('ERR_VALIDATION', `Plugin download failed with HTTP ${response.status}`);
  }
  const bytes = await readBoundedBody(response, maxBytes);
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== input.sha256) {
    throw new AiloraError(
      'ERR_SKILL_UNTRUSTED',
      `Plugin archive sha256 mismatch (expected ${input.sha256}, got ${actualSha})`,
    );
  }
  return bytes;
}

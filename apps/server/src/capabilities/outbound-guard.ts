import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { AiloraError, CredentialHandleSchema } from '@ailora/protocol';
import {
  validateOutboundUrl,
  type CredentialNamespace,
  type DnsLookupFn,
  type SealedVault,
  type SecretRedactor,
  type ValidatedOutboundTarget as VaultValidatedTarget,
} from '../vault/index.js';

/**
 * ADR-0071 narrow outbound interface exposed by `server-capabilities` so `server-worker`
 * can perform A2A SSRF checks and optional `cred://` injection without importing server-vault
 * (the boundary matrix keeps `server-worker -> server-vault` forbidden).
 */
export interface OutboundGuardValidation {
  readonly url: string;
  readonly pinnedAddress: string;
  readonly family: 4 | 6;
}

export interface OutboundGuardFetchRequest {
  readonly url: string;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | undefined;
  readonly credentialHandle?: string | undefined;
  readonly credentialHeader?: string | undefined;
  readonly credentialPrefix?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface OutboundGuardFetchResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly bytes: number;
  readonly truncated: boolean;
  readonly pinnedAddress: string;
}

export interface OutboundGuardTransportRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly pinnedAddress: string;
  readonly family: 4 | 6;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
}

export interface OutboundGuardTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | Buffer;
  readonly truncated?: boolean | undefined;
}

export type OutboundGuardTransport = (
  request: OutboundGuardTransportRequest,
) => Promise<OutboundGuardTransportResponse>;

export interface OutboundGuardOptions {
  readonly vault?: SealedVault | undefined;
  /** Optional narrow credential resolver (used by capabilities that receive a scoped resolver). */
  readonly resolveSecret?: ((handle: string) => string | null) | undefined;
  /** Vault namespaces permitted when falling back to `vault` directly (defaults to `['connector', 'general']`). */
  readonly allowedNamespaces?: readonly CredentialNamespace[] | undefined;
  readonly redactor?: SecretRedactor | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly ca?: string | Buffer | undefined;
  /** Test-only deterministic transport seam; still receives only validated/pinned targets. */
  readonly transport?: OutboundGuardTransport | undefined;
  readonly defaultMaxBytes?: number | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}

export interface OutboundHttpGuard {
  validate(url: string): Promise<OutboundGuardValidation>;
  fetch(request: OutboundGuardFetchRequest): Promise<OutboundGuardFetchResponse>;
}

const DEFAULT_MAX_BYTES = 512 * 1024;
const HARD_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const HARD_TIMEOUT_MS = 120_000;

const ALLOWED_OUTBOUND_REQUEST_HEADERS = new Set(['accept', 'content-type', 'user-agent']);

function normalizeHeaderMap(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.trim().toLowerCase();
    if (!ALLOWED_OUTBOUND_REQUEST_HEADERS.has(lower)) continue;
    out[lower] = value;
  }
  return out;
}

function targetToValidation(target: VaultValidatedTarget): OutboundGuardValidation {
  return {
    url: target.url.toString(),
    pinnedAddress: target.pinnedAddress,
    family: target.family,
  };
}

async function defaultTransport(
  req: OutboundGuardTransportRequest,
  options: OutboundGuardOptions,
): Promise<OutboundGuardTransportResponse> {
  if (req.url.protocol !== 'https:') {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Outbound guard only permits https URLs');
  }
  const hostname = req.url.hostname.replace(/^\[|\]$/g, '');
  const isIpLiteral = isIP(hostname) !== 0;
  const port = req.url.port ? Number.parseInt(req.url.port, 10) : 443;
  const requestFn = httpsRequest;
  return await new Promise<OutboundGuardTransportResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    const reqHandle = requestFn(
      {
        protocol: 'https:',
        hostname,
        port,
        path: `${req.url.pathname}${req.url.search}`,
        method: req.method,
        headers: req.headers,
        ...(isIpLiteral
          ? {}
          : {
              // Pin the connection to the already-validated DNS address; the resolver is never
              // consulted a second time, closing DNS-rebinding TOCTOU windows.
              lookup: (
                _lookupHost: string,
                lookupOptions: unknown,
                callback: (
                  err: NodeJS.ErrnoException | null,
                  address: string | Array<{ address: string; family: number }>,
                  family?: number,
                ) => void,
              ) => {
                const wantsAll =
                  typeof lookupOptions === 'object' &&
                  lookupOptions !== null &&
                  (lookupOptions as { all?: boolean }).all === true;
                if (wantsAll) {
                  callback(null, [{ address: req.pinnedAddress, family: req.family }]);
                } else {
                  callback(null, req.pinnedAddress, req.family);
                }
              },
            }),
        ...(req.family === 6 && !isIpLiteral ? { family: 6 } : {}),
        ...(isIpLiteral && req.family === 6 ? { family: 6 } : {}),
        ...(options.ca !== undefined ? { ca: options.ca } : {}),
        servername: isIpLiteral ? undefined : hostname,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let buffered = 0;
        let truncated = false;
        const collectHeaders = (): Record<string, string> => {
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(response.headers)) {
            if (typeof value === 'string') headers[key.toLowerCase()] = value;
            else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(', ');
          }
          return headers;
        };
        const resolveBounded = (): void => {
          finish(() =>
            resolve({
              status: response.statusCode ?? 0,
              headers: collectHeaders(),
              body: Buffer.concat(chunks),
              ...(truncated ? { truncated: true } : {}),
            }),
          );
        };
        response.on('data', (chunk: Buffer) => {
          total += chunk.length;
          const remaining = req.maxBytes - buffered;
          if (remaining > 0) {
            const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
            chunks.push(slice);
            buffered += slice.byteLength;
          }
          if (total > req.maxBytes && !truncated) {
            truncated = true;
            // Do not keep draining an oversized remote stream until timeout/EOF.
            response.destroy();
            reqHandle.destroy();
            resolveBounded();
          }
        });
        response.on('end', () => resolveBounded());
        response.on('error', (err) => finish(() => reject(err)));
      },
    );
    const timeout = setTimeout(() => {
      reqHandle.destroy(new AiloraError('ERR_TIMEOUT', 'Outbound HTTP request timed out'));
    }, req.timeoutMs);
    timeout.unref();
    const onAbort = (): void => {
      reqHandle.destroy(new AiloraError('ERR_CANCELLED', 'Outbound HTTP request was aborted'));
    };
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener('abort', onAbort, { once: true });
    reqHandle.on('error', (err) => {
      clearTimeout(timeout);
      req.signal.removeEventListener('abort', onAbort);
      finish(() => reject(err));
    });
    reqHandle.on('close', () => {
      clearTimeout(timeout);
      req.signal.removeEventListener('abort', onAbort);
    });
    if (req.body !== undefined) reqHandle.write(req.body, 'utf8');
    reqHandle.end();
  });
}

export function createOutboundHttpGuard(options: OutboundGuardOptions = {}): OutboundHttpGuard {
  const allowPrivateHosts = options.allowPrivateHosts ?? [];
  const defaultMaxBytes = Math.min(
    Math.max(options.defaultMaxBytes ?? DEFAULT_MAX_BYTES, 1),
    HARD_MAX_BYTES,
  );
  const defaultTimeoutMs = Math.min(
    Math.max(options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS, 1000),
    HARD_TIMEOUT_MS,
  );

  const validate = async (rawUrl: string): Promise<OutboundGuardValidation> => {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') {
      throw new AiloraError('ERR_SSRF_BLOCKED', 'Outbound guard only permits https URLs');
    }
    const target = await validateOutboundUrl(rawUrl, {
      allowPrivateHosts,
      dnsLookup: options.dnsLookup,
    });
    return targetToValidation(target);
  };

  return {
    validate,
    async fetch(req: OutboundGuardFetchRequest): Promise<OutboundGuardFetchResponse> {
      const method = req.method ?? 'GET';
      const parsedCheck = await validate(req.url);
      const url = new URL(parsedCheck.url);
      const headers = normalizeHeaderMap(req.headers ?? {});
      if (req.credentialHandle !== undefined) {
        const handle = CredentialHandleSchema.parse(req.credentialHandle);
        let secret: string | null = null;
        if (options.resolveSecret) {
          secret = options.resolveSecret(handle);
        } else if (options.vault) {
          secret = options.vault.getSecretForNamespaces(
            handle,
            options.allowedNamespaces ?? ['connector', 'general'],
          );
        } else {
          throw new AiloraError(
            'ERR_VAULT_LOCKED',
            'Vault is unavailable for credential injection',
          );
        }
        if (!secret) {
          throw new AiloraError(
            'ERR_VAULT_LOCKED',
            'Credential handle is unavailable in the vault',
          );
        }
        options.redactor?.registerSecret(secret);
        const headerName = (req.credentialHeader ?? 'authorization').toLowerCase();
        const prefix = req.credentialPrefix ?? (headerName === 'authorization' ? 'Bearer ' : '');
        headers[headerName] = `${prefix}${secret}`;
      }
      const maxBytes = Math.min(Math.max(req.maxBytes ?? defaultMaxBytes, 1), HARD_MAX_BYTES);
      const timeoutMs = Math.min(
        Math.max(req.timeoutMs ?? defaultTimeoutMs, 1000),
        HARD_TIMEOUT_MS,
      );
      const controller = new AbortController();
      let timedOut = false;
      let outerAborted = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      timer.unref();
      const onOuterAbort = (): void => {
        outerAborted = true;
        controller.abort();
      };
      if (req.signal) {
        if (req.signal.aborted) onOuterAbort();
        else req.signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      try {
        const transport = options.transport ?? ((r) => defaultTransport(r, options));
        const response = await transport({
          url,
          method,
          headers,
          ...(req.body !== undefined ? { body: req.body } : {}),
          pinnedAddress: parsedCheck.pinnedAddress,
          family: parsedCheck.family,
          timeoutMs,
          maxBytes,
          signal: controller.signal,
        });
        if (response.status >= 300 && response.status < 400) {
          throw new AiloraError(
            'ERR_SSRF_BLOCKED',
            'Redirects are disabled for guarded outbound requests',
            { details: { status: response.status, location: null } },
          );
        }
        const rawBody =
          typeof response.body === 'string' ? Buffer.from(response.body, 'utf8') : response.body;
        const truncated = Boolean(response.truncated) || rawBody.length > maxBytes;
        const bounded = truncated ? rawBody.subarray(0, maxBytes) : rawBody;
        const redact = (value: string): string => options.redactor?.redactString(value) ?? value;
        const responseHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers)) {
          const lower = key.toLowerCase();
          if (
            lower === 'set-cookie' ||
            lower === 'authorization' ||
            lower === 'www-authenticate' ||
            lower === 'proxy-authenticate'
          ) {
            continue;
          }
          responseHeaders[lower] = redact(value);
        }
        return {
          status: response.status,
          finalUrl: url.toString(),
          headers: responseHeaders,
          bodyText: redact(bounded.toString('utf8')),
          bytes: rawBody.length,
          truncated,
          pinnedAddress: parsedCheck.pinnedAddress,
        };
      } catch (err) {
        if (timedOut) {
          throw new AiloraError('ERR_TIMEOUT', 'Outbound HTTP request timed out');
        }
        if (outerAborted) {
          throw new AiloraError('ERR_CANCELLED', 'Outbound HTTP request was cancelled');
        }
        throw err;
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onOuterAbort);
      }
    },
  };
}

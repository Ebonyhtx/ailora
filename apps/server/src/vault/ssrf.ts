import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { PassThrough, Readable, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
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
  /** All DNS-validated IP addresses for Happy Eyeballs fallback without a second DNS lookup. */
  readonly resolvedAddresses?: readonly ResolvedAddress[] | undefined;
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

  const allowPrivateSet = new Set(
    (options.allowPrivateHosts ?? []).map((h) => normalizeHostname(h)),
  );
  const explicitlyAllowlisted = allowPrivateSet.has(host);

  if (isIP(host) !== 0) {
    if (!explicitlyAllowlisted && isBlockedIpAddress(host)) {
      throw new AiloraError('ERR_SSRF_BLOCKED', `Blocked internal IP address target "${host}"`);
    }
    const family: 4 | 6 = isIP(host) === 6 ? 6 : 4;
    return {
      url,
      pinnedAddress: host,
      family,
      resolvedAddresses: [{ address: host, family }],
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
    resolvedAddresses: [...resolved],
  };
}

export type TransportFetchFn = (
  target: ValidatedOutboundTarget,
  init: RequestInit,
) => Promise<Response>;

const DEFAULT_SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
]);

async function bodyInitToBuffer(body: RequestInit['body']): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  const ab = await new Response(body).arrayBuffer();
  return Buffer.from(ab);
}

/**
 * Real DNS-pinned Node HTTP/HTTPS transport: connects strictly to `target.pinnedAddress`
 * without performing a second DNS lookup (closing DNS-rebinding TOCTOU windows) while
 * returning a standard streaming Web `Response`.
 */
async function pinnedNodeTransport(
  target: ValidatedOutboundTarget,
  init: RequestInit,
): Promise<Response> {
  const isHttps = target.url.protocol === 'https:';
  const requestFn = isHttps ? httpsRequest : httpRequest;
  const hostname = normalizeHostname(target.url.hostname);
  const isIpLiteral = isIP(hostname) !== 0;
  const port = target.url.port ? Number.parseInt(target.url.port, 10) : isHttps ? 443 : 80;

  const headersObj: Record<string, string> = {};
  if (init.headers) {
    const hdrs = new Headers(init.headers);
    hdrs.forEach((value, key) => {
      headersObj[key] = value;
    });
  }
  const signal = init.signal;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Request aborted');
  }

  const bodyBuf = await bodyInitToBuffer(init.body);
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Request aborted');
  }
  if (bodyBuf && !Object.keys(headersObj).some((k) => k.toLowerCase() === 'content-length')) {
    headersObj['content-length'] = String(bodyBuf.byteLength);
  }

  const allAddresses: readonly ResolvedAddress[] =
    target.resolvedAddresses && target.resolvedAddresses.length > 0
      ? target.resolvedAddresses
      : [{ address: target.pinnedAddress, family: target.family }];
  const addressFamilies = new Set(allAddresses.map((entry) => entry.family));
  const singleFamily: 4 | 6 | undefined =
    addressFamilies.size === 1 ? allAddresses[0]!.family : undefined;

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };

    const req = requestFn(
      {
        agent: false,
        protocol: target.url.protocol,
        hostname,
        port,
        path: `${target.url.pathname}${target.url.search}`,
        method: (init.method ?? 'GET').toUpperCase(),
        headers: headersObj,
        ...(isIpLiteral
          ? {}
          : {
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
                  callback(
                    null,
                    allAddresses.map((entry) => ({
                      address: entry.address,
                      family: entry.family,
                    })),
                  );
                } else {
                  callback(null, allAddresses[0]!.address, allAddresses[0]!.family);
                }
              },
              ...(singleFamily === undefined ? { autoSelectFamily: true } : {}),
            }),
        ...(singleFamily !== undefined ? { family: singleFamily } : {}),
        ...(isHttps && !isIpLiteral ? { servername: hostname } : {}),
      },
      (res) => {
        try {
          const status = res.statusCode ?? 502;
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(key, item);
            } else {
              responseHeaders.set(key, value);
            }
          }
          const safeStatusText = (res.statusMessage ?? '').replace(/[^\x20-\x7e]/g, '');
          const noBodyStatus =
            status === 101 ||
            status === 204 ||
            status === 205 ||
            status === 304 ||
            (init.method ?? 'GET').toUpperCase() === 'HEAD';
          if (noBodyStatus) {
            res.resume();
            finish(() =>
              resolve(
                new Response(null, {
                  status,
                  statusText: safeStatusText,
                  headers: responseHeaders,
                }),
              ),
            );
            return;
          }

          // Match standard Web Fetch semantics: transparently decode gzip/deflate/br bodies
          // (reverse order for stacked encodings) and strip content-encoding / content-length.
          // Lazily wire decoders only on the first non-empty byte so empty 0-byte responses with
          // Content-Encoding headers succeed cleanly (matching Fetch) instead of throwing Z_BUF_ERROR.
          const rawEncoding = res.headers['content-encoding'];
          const encodings = (
            Array.isArray(rawEncoding) ? rawEncoding.join(',') : (rawEncoding ?? '')
          )
            .split(',')
            .map((part) => part.trim().toLowerCase())
            .filter((part) => part.length > 0 && part !== 'identity');
          const MAX_CONTENT_ENCODING_LAYERS = 5;
          if (encodings.length > MAX_CONTENT_ENCODING_LAYERS) {
            res.destroy();
            finish(() =>
              reject(
                new AiloraError(
                  'ERR_VALIDATION',
                  `Excessive Content-Encoding layers (${encodings.length})`,
                ),
              ),
            );
            return;
          }
          const allEncodingsSupported =
            encodings.length > 0 &&
            encodings.every(
              (enc) => enc === 'gzip' || enc === 'x-gzip' || enc === 'deflate' || enc === 'br',
            );
          const declaredEmpty = res.headers['content-length']?.trim() === '0';

          let bodyStream: Readable = res;
          if (allEncodingsSupported) {
            responseHeaders.delete('content-encoding');
            responseHeaders.delete('content-length');
            if (!declaredEmpty) {
              const out = new PassThrough();
              let decoders: Transform[] = [];
              let headDecoder: Transform | null = null;
              const destroyAll = (): void => {
                for (const dec of decoders) {
                  if (!dec.destroyed) dec.destroy();
                }
                if (!res.destroyed) res.destroy();
              };
              const initDecoders = (): Transform => {
                decoders = [...encodings]
                  .reverse()
                  .map((enc) =>
                    enc === 'gzip' || enc === 'x-gzip'
                      ? createGunzip()
                      : enc === 'deflate'
                        ? createInflate()
                        : createBrotliDecompress(),
                  );
                let prev: Transform = decoders[0]!;
                for (let i = 1; i < decoders.length; i++) {
                  const next = decoders[i]!;
                  prev.on('error', (err) => {
                    next.destroy(err);
                    out.destroy(err);
                  });
                  prev.pipe(next);
                  prev = next;
                }
                prev.on('error', (err) => out.destroy(err));
                prev.pipe(out);
                return decoders[0]!;
              };
              res.on('data', (chunk: Buffer) => {
                if (out.destroyed || chunk.byteLength === 0) return;
                if (!headDecoder) {
                  headDecoder = initDecoders();
                }
                if (!headDecoder.write(chunk)) {
                  res.pause();
                  headDecoder.once('drain', () => res.resume());
                }
              });
              res.on('end', () => {
                if (headDecoder) {
                  headDecoder.end();
                } else {
                  out.end();
                }
              });
              res.on('error', (err) => {
                out.destroy(err);
                destroyAll();
              });
              out.once('close', destroyAll);
              bodyStream = out;
            }
          }

          const webStream = Readable.toWeb(bodyStream) as ReadableStream<Uint8Array>;
          finish(() =>
            resolve(
              new Response(webStream, {
                status,
                statusText: safeStatusText,
                headers: responseHeaders,
              }),
            ),
          );
        } catch (err) {
          res.destroy();
          finish(() => reject(err));
        }
      },
    );

    const onAbort = (): void => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error('Request aborted');
      req.destroy(reason);
      finish(() => reject(reason));
    };

    // Attach error/close listeners BEFORE binding signal or writing body so a synchronous or
    // immediate destroy never emits an uncaught ClientRequest error.
    req.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      finish(() => reject(err));
    });
    req.on('close', () => {
      signal?.removeEventListener('abort', onAbort);
    });

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * Executes HTTP requests with pre-flight DNS SSRF validation, real IP-pinned connections
 * (eliminating DNS-rebinding TOCTOU), bounded redirect re-verification, and cross-origin
 * credential header stripping.
 */
export async function fetchWithSsrfGuard(
  initialUrl: string,
  options: EgressValidationOptions & {
    readonly init?: RequestInit | undefined;
    readonly transport?: TransportFetchFn | undefined;
    readonly maxRedirects?: number | undefined;
    /** Extra caller-specific credential header names to strip on cross-origin redirect. */
    readonly sensitiveHeaders?: readonly string[] | undefined;
    /** Optional per-hop policy validator invoked on each redirect target after SSRF checks. */
    readonly onRedirect?:
      ((nextTarget: ValidatedOutboundTarget, hop: number) => void | Promise<void>) | undefined;
  } = {},
): Promise<{ readonly response: Response; readonly finalTarget: ValidatedOutboundTarget }> {
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECT_HOPS;
  const transport: TransportFetchFn = options.transport ?? pinnedNodeTransport;
  const sensitiveHeaderSet = new Set(DEFAULT_SENSITIVE_REDIRECT_HEADERS);
  for (const hdr of options.sensitiveHeaders ?? []) {
    const lower = hdr.trim().toLowerCase();
    if (lower) sensitiveHeaderSet.add(lower);
  }

  let target = await validateOutboundUrl(initialUrl, options);
  let currentInit: RequestInit = options.init ?? {};
  let hops = 0;

  while (true) {
    const response = await transport(target, currentInit);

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
      const nextUrl = new URL(location, target.url);
      const nextTarget = await validateOutboundUrl(nextUrl.toString(), options);
      await options.onRedirect?.(nextTarget, hops);

      const nextHeaders = new Headers(currentInit.headers);
      if (nextTarget.url.origin !== target.url.origin) {
        for (const key of [...nextHeaders.keys()]) {
          const lower = key.toLowerCase();
          if (sensitiveHeaderSet.has(lower) || lower === 'host') {
            nextHeaders.delete(key);
          }
        }
      }
      const prevMethod = (currentInit.method ?? 'GET').toUpperCase();
      const shouldSwitchToGet =
        (response.status === 303 && prevMethod !== 'GET' && prevMethod !== 'HEAD') ||
        ((response.status === 301 || response.status === 302) && prevMethod === 'POST');
      if (shouldSwitchToGet) {
        for (const bodyHeader of ['content-length', 'content-type', 'transfer-encoding']) {
          nextHeaders.delete(bodyHeader);
        }
      }
      currentInit = {
        ...currentInit,
        headers: nextHeaders,
        ...(shouldSwitchToGet ? { method: 'GET', body: null } : {}),
      };
      target = nextTarget;
      continue;
    }

    return { response, finalTarget: target };
  }
}

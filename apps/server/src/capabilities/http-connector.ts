import {
  AiloraError,
  CredentialHandleSchema,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  type ApprovalGate,
  type ConnectorPolicyStore,
  type PreapprovalStore,
} from '../approval/index.js';
import {
  fetchWithSsrfGuard,
  type DnsLookupFn,
  type SealedVault,
  type SecretRedactor,
  type TransportFetchFn,
} from '../vault/index.js';

function sliceUtf8Boundary(buf: Buffer, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes;
  let backed = 0;
  while (end > 0 && backed < 3 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
    backed += 1;
  }
  return buf
    .subarray(0, end)
    .toString('utf8')
    .replace(/\uFFFD+$/g, '');
}

const SENSITIVE_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'authorization',
  'www-authenticate',
  'proxy-authenticate',
  'x-api-key',
]);

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export { wrapUntrustedExternalContent } from '@ailora/protocol';

export interface HttpConnectorOptions {
  readonly vault: SealedVault;
  readonly redactor: SecretRedactor;
  readonly approvalGate: ApprovalGate;
  readonly connectorPolicy?: ConnectorPolicyStore | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly transport?: TransportFetchFn | undefined;
}

export interface HostHttpRequest {
  readonly url: string;
  readonly method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | undefined;
  readonly runId: string;
  readonly useCase: string;
  readonly approvalId?: string | undefined;
  readonly routineId?: string | undefined;
  readonly permissionMode?: 'auto' | 'ask' | undefined;
  readonly credentialHandle?: string | undefined;
  readonly credentialHeader?: string | undefined;
  readonly credentialPrefix?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  /** Optional per-hop redirect validator (e.g., active skill egress_domains enforcement). */
  readonly onRedirect?: ((nextUrl: URL, hop: number) => void | Promise<void>) | undefined;
  /** Policy/approval connector namespace; defaults to `http`. Typed host connectors pass `github` etc. */
  readonly connector?: string | undefined;
}

export interface HostHttpApprovalGrant {
  readonly approvalId: string;
  readonly connector: string;
  readonly destination: string;
  readonly useCase: string;
  readonly runId: string;
}

export interface HostHttpResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly untrustedWrappedBody: string;
  readonly truncated: boolean;
}

/**
 * Host-side HTTP Egress Connector enforcing Approval 4-tuple verification, Vault surrogate
 * injection outside sandboxes, post-DNS SSRF pinning, and response secret stripping.
 */
export class HostHttpConnector {
  constructor(private readonly options: HttpConnectorOptions) {}

  async execute(req: HostHttpRequest): Promise<HostHttpResponse> {
    const method = req.method ?? 'GET';
    const parsedUrl = this.parseUrl(req.url);
    const connector = req.connector ?? 'http';
    this.options.connectorPolicy?.assertNotDenied(connector);
    if (req.credentialHandle !== undefined) {
      this.assertCredentialAllowed(req.credentialHandle);
    }

    const requiresApproval = MUTATING_METHODS.has(method) || req.credentialHandle !== undefined;
    if (requiresApproval) {
      const authorizer = new ActionAuthorizer({
        approvalGate: this.options.approvalGate,
        preapprovalStore: this.options.preapprovalStore,
      });
      authorizer.authorize({
        connector,
        destination: parsedUrl.hostname.toLowerCase(),
        use_case: req.useCase,
        run_id: req.runId,
        ...(req.approvalId ? { approval_id: req.approvalId } : {}),
        ...(req.routineId ? { routine_id: req.routineId } : {}),
        ...(req.permissionMode ? { permission_mode: req.permissionMode } : {}),
        risk_tier: method === 'DELETE' ? 'high' : 'medium',
        impact_summary:
          method === 'GET'
            ? `读取 ${parsedUrl.hostname} 的页面内容`
            : method === 'DELETE'
              ? `删除 ${parsedUrl.hostname} 上的内容`
              : `向 ${parsedUrl.hostname} 提交更改`,
        actor: 'capabilities:http-connector',
      });
    }
    return this.performHttp(req);
  }

  /**
   * Executes an HTTP request under an already-approved high-level connector grant (for example a
   * multi-call GitHub branch/PR/push operation). The grant is re-validated against the stored
   * approval record and must match the request connector, destination host, use case and run.
   */
  async executeWithGrant(
    req: HostHttpRequest,
    grant: HostHttpApprovalGrant,
  ): Promise<HostHttpResponse> {
    const parsedUrl = this.parseUrl(req.url);
    const connector = req.connector ?? grant.connector;
    this.options.connectorPolicy?.assertNotDenied(connector);
    if (
      connector !== grant.connector ||
      req.runId !== grant.runId ||
      req.useCase !== grant.useCase ||
      parsedUrl.hostname.toLowerCase() !== grant.destination.toLowerCase()
    ) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'HTTP grant does not match the requested connector, destination, use case or run',
      );
    }
    const approval = this.options.approvalGate.getById(grant.approvalId);
    if (!approval || approval.status !== 'approved') {
      throw new AiloraError('ERR_APPROVAL_REQUIRED', 'A matching approved grant is required');
    }
    if (
      approval.connector !== grant.connector ||
      approval.destination !== grant.destination ||
      approval.use_case !== grant.useCase ||
      approval.run_id !== grant.runId
    ) {
      throw new AiloraError('ERR_APPROVAL_MISMATCH', 'Approval grant does not match request');
    }
    if (approval.expires_at !== null && Date.now() >= Date.parse(approval.expires_at)) {
      throw new AiloraError('ERR_APPROVAL_EXPIRED', 'Approval grant has expired');
    }
    return this.performHttp(req);
  }

  private parseUrl(raw: string): URL {
    try {
      return new URL(raw);
    } catch (error) {
      throw new AiloraError('ERR_VALIDATION', `Invalid HTTP request URL "${raw}"`, {
        cause: error,
      });
    }
  }

  assertCredentialAllowed(handle: string): void {
    const parsed = CredentialHandleSchema.parse(handle);
    this.options.vault.assertHandleUsableInNamespaces(parsed, ['connector', 'general']);
  }

  private async performHttp(req: HostHttpRequest): Promise<HostHttpResponse> {
    const method = req.method ?? 'GET';
    const outboundHeaders = new Headers(req.headers ?? {});
    const sensitiveHeaders: string[] = [];
    if (req.credentialHandle !== undefined) {
      const handle = CredentialHandleSchema.parse(req.credentialHandle);
      const rawSecret = this.options.vault.getSecretForNamespaces(handle, ['connector', 'general']);
      this.options.redactor.registerSecret(rawSecret);

      const headerName = req.credentialHeader ?? 'authorization';
      sensitiveHeaders.push(headerName);
      const prefix =
        req.credentialPrefix ?? (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
      outboundHeaders.set(headerName, `${prefix}${rawSecret}`);
    }

    const { response, finalTarget } = await fetchWithSsrfGuard(req.url, {
      allowPrivateHosts: this.options.allowPrivateHosts,
      dnsLookup: this.options.dnsLookup,
      transport: this.options.transport,
      sensitiveHeaders,
      ...(req.onRedirect
        ? {
            onRedirect: (nextTarget, hop) => req.onRedirect?.(nextTarget.url, hop),
          }
        : {}),
      init: {
        method,
        headers: outboundHeaders,
        ...(req.body !== undefined ? { body: req.body } : {}),
        ...(req.abortSignal !== undefined ? { signal: req.abortSignal } : {}),
      },
    });

    if (
      response.status === 429 ||
      response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge'
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new AiloraError(
        'ERR_CONNECTOR_RATE_LIMITED',
        `HTTP connector hard-stopped on ${response.status} from ${finalTarget.url.hostname}; no retry/bypass is permitted`,
        {
          retryable: false,
          httpStatus: 429,
          details: {
            status: response.status,
            final_url: finalTarget.url.toString(),
            hard_stop: true,
          },
        },
      );
    }

    const maxBytes = req.maxBytes ?? 512 * 1024;
    let rawBuf: Buffer;
    let truncated = false;
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const remaining = maxBytes - total;
          if (remaining > 0) {
            const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
            chunks.push(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
            total += slice.byteLength;
          }
          if (total >= maxBytes && value.byteLength > remaining) {
            truncated = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
      rawBuf = Buffer.concat(chunks);
    } else {
      const rawText = await response.text();
      const fullBuf = Buffer.from(rawText, 'utf8');
      truncated = fullBuf.length > maxBytes;
      rawBuf = truncated ? fullBuf.subarray(0, maxBytes) : fullBuf;
    }
    const boundedText = truncated ? sliceUtf8Boundary(rawBuf, maxBytes) : rawBuf.toString('utf8');
    const redactedBody = this.options.redactor.redactString(boundedText);

    const sanitizedHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (!SENSITIVE_RESPONSE_HEADERS.has(key.toLowerCase())) {
        sanitizedHeaders[key.toLowerCase()] = this.options.redactor.redactString(value);
      }
    });

    const finalUrl = finalTarget.url.toString();
    return {
      status: response.status,
      finalUrl,
      headers: sanitizedHeaders,
      bodyText: redactedBody,
      untrustedWrappedBody: wrapUntrustedExternalContent(finalUrl, redactedBody),
      truncated,
    };
  }
}

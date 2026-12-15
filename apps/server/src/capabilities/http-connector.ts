import { AiloraError, CredentialHandleSchema } from '@ailora/protocol';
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

function escapeAttribute(value: string): string {
  return value.replace(/["<>\r\n]/g, '_');
}

/**
 * Wraps untrusted external payloads cleanly inside explicit delimiters (`docs/07` Section 2.1).
 */
export function wrapUntrustedExternalContent(sourceUri: string, content: string): string {
  const safeContent = content.replaceAll('</external_data>', '</external_data_escaped>');
  return `<external_data source="${escapeAttribute(sourceUri)}" trust="untrusted">\n${safeContent}\n</external_data>`;
}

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
        risk_tier: 'medium',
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

  private async performHttp(req: HostHttpRequest): Promise<HostHttpResponse> {
    const method = req.method ?? 'GET';
    const outboundHeaders = new Headers(req.headers ?? {});
    if (req.credentialHandle !== undefined) {
      const handle = CredentialHandleSchema.parse(req.credentialHandle);
      const rawSecret = this.options.vault.getSecret(handle);
      this.options.redactor.registerSecret(rawSecret);

      const headerName = req.credentialHeader ?? 'authorization';
      const prefix =
        req.credentialPrefix ?? (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
      outboundHeaders.set(headerName, `${prefix}${rawSecret}`);
    }

    const { response, finalTarget } = await fetchWithSsrfGuard(req.url, {
      allowPrivateHosts: this.options.allowPrivateHosts,
      dnsLookup: this.options.dnsLookup,
      transport: this.options.transport,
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
    const rawText = await response.text();
    const rawBuf = Buffer.from(rawText, 'utf8');
    const truncated = rawBuf.length > maxBytes;
    const boundedText = truncated ? sliceUtf8Boundary(rawBuf, maxBytes) : rawText;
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

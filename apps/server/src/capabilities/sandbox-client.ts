import {
  AiloraError,
  ApiErrorEnvelopeSchema,
  BrokerBrowserStateResponseSchema,
  BrokerExecRequestSchema,
  BrokerExecResponseSchema,
  BrokerHealthResponseSchema,
  safeJsonParse,
  type BrokerBrowserStateResponse,
  type BrokerExecRequest,
  type BrokerExecResponse,
  type BrokerHealthResponse,
} from '@ailora/protocol';
import type { ApprovalGate } from '../approval/index.js';

export interface SandboxBrokerClientOptions {
  readonly baseUrl: string;
  readonly brokerSecret: string;
  readonly approvalGate?: ApprovalGate | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

export interface ExecSandboxApprovalContext {
  readonly approvalId: string;
  readonly useCase: string;
  readonly actor?: string | undefined;
}

/**
 * Typed authenticated RPC client communicating exclusively with `sandbox-broker`
 * over the internal network bridge (`docs/03` Section 4).
 */
export class SandboxBrokerClient {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: SandboxBrokerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async health(signal?: AbortSignal): Promise<BrokerHealthResponse> {
    const raw = await this.requestJson('GET', '/v1/health', undefined, signal);
    return BrokerHealthResponseSchema.parse(raw);
  }

  async execJob(
    rawRequest: BrokerExecRequest,
    approvalCtx?: ExecSandboxApprovalContext,
    signal?: AbortSignal,
  ): Promise<BrokerExecResponse> {
    const req = BrokerExecRequestSchema.parse(rawRequest);

    if (approvalCtx) {
      if (!this.options.approvalGate) {
        throw new AiloraError(
          'ERR_APPROVAL_REQUIRED',
          'ApprovalGate is required to validate sandbox approval grants',
        );
      }
      this.options.approvalGate.verifyAndConsumeGrant(approvalCtx.approvalId, {
        connector: 'sandbox',
        destination: req.workspace_subdir,
        use_case: approvalCtx.useCase,
        run_id: req.run_id,
        actor: approvalCtx.actor ?? 'capabilities:sandbox-client',
      });
    }

    const raw = await this.requestJson('POST', '/v1/jobs/exec', req, signal);
    return BrokerExecResponseSchema.parse(raw);
  }

  async killJob(
    jobId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly killed: boolean; readonly job_id: string }> {
    const raw = await this.requestJson(
      'POST',
      `/v1/jobs/${encodeURIComponent(jobId)}/kill`,
      {},
      signal,
    );
    return raw as { readonly killed: boolean; readonly job_id: string };
  }

  async acquireBrowser(
    leaseOwner: string,
    signal?: AbortSignal,
  ): Promise<BrokerBrowserStateResponse> {
    const raw = await this.requestJson(
      'POST',
      '/v1/browser/acquire',
      { lease_owner: leaseOwner },
      signal,
    );
    return BrokerBrowserStateResponseSchema.parse(raw);
  }

  async releaseBrowser(
    leaseOwner: string,
    signal?: AbortSignal,
  ): Promise<BrokerBrowserStateResponse> {
    const raw = await this.requestJson(
      'POST',
      '/v1/browser/release',
      { lease_owner: leaseOwner },
      signal,
    );
    return BrokerBrowserStateResponseSchema.parse(raw);
  }

  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'x-ailora-broker-token': this.options.brokerSecret,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });

    const text = await res.text();
    const parsed = safeJsonParse<unknown>(text || '{}');

    if (!res.ok) {
      const envelope = ApiErrorEnvelopeSchema.safeParse(parsed);
      if (envelope.success) {
        throw new AiloraError(envelope.data.error.code, envelope.data.error.message, {
          httpStatus: res.status,
          retryable: envelope.data.error.retryable,
          traceId: envelope.data.error.trace_id,
          details: envelope.data.error.details,
        });
      }
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Broker returned HTTP ${res.status} on ${method} ${path}`,
        { httpStatus: res.status },
      );
    }

    return parsed;
  }
}

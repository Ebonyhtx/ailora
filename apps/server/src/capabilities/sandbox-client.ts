import { createHmac } from 'node:crypto';
import {
  AiloraError,
  ApiErrorEnvelopeSchema,
  BrokerBrowserStateResponseSchema,
  BrokerExecInputSchema,
  BrokerExecRequestSchema,
  BrokerExecResponseSchema,
  BrokerHealthResponseSchema,
  BrokerJobControlRequestSchema,
  BrokerJobKillResponseSchema,
  BrokerJobListResponseSchema,
  BrokerJobPollResponseSchema,
  BrokerJobStartInputSchema,
  BrokerJobStartRequestSchema,
  BrokerJobStartResponseSchema,
  BrokerJobWriteResponseSchema,
  SANDBOX_APPROVAL_TOKEN_TTL_MS,
  buildBrokerExecApprovalPayload,
  buildBrokerJobControlApprovalPayload,
  buildBrokerJobStartApprovalPayload,
  safeJsonParse,
  type BrokerBrowserStateResponse,
  type BrokerExecInput,
  type BrokerExecRequest,
  type BrokerExecResponse,
  type BrokerHealthResponse,
  type BrokerJobControlRequest,
  type BrokerJobKillResponse,
  type BrokerJobListResponse,
  type BrokerJobPollResponse,
  type BrokerJobStartInput,
  type BrokerJobStartRequest,
  type BrokerJobStartResponse,
  type BrokerJobWriteResponse,
  type RiskTier,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  type ApprovalGate,
  type ConnectorPolicyStore,
  type PreapprovalStore,
} from '../approval/index.js';

export interface SandboxBrokerClientOptions {
  readonly baseUrl: string;
  readonly brokerSecret: string;
  readonly approvalGate?: ApprovalGate | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly connectorPolicy?: ConnectorPolicyStore | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Mandatory authorization context for every sandbox execution request. `approval_id` may be
 * supplied as a receipt reference, but it is only an input to `ActionAuthorizer`; it can never
 * cause authorization to be skipped.
 */
export interface ExecSandboxApprovalContext {
  readonly use_case: string;
  readonly approval_id?: string | undefined;
  readonly routine_id?: string | undefined;
  readonly permission_mode?: 'auto' | 'ask' | undefined;
  readonly risk_tier?: RiskTier | undefined;
  readonly impact_summary?: string | undefined;
  readonly script_preview?: string | undefined;
  readonly actor?: string | undefined;
  /** ADR-0046: package-scoped approval destination for `worker_package_install` only. */
  readonly approval_destination?: string | undefined;
  /** True only when the trusted package resolver produced the deterministic identity. */
  readonly package_resolved?: boolean | undefined;
  /**
   * ADR-0123: When true (e.g. `'research'` template), enforces kernel read-only mount
   * (`--ro-bind`) over `<dataDir>/workspace` (only isolated temp/cache writable).
   */
  readonly read_only_workspace?: boolean | undefined;
  /** Structural origin channel (e.g. `'inbound_email'`) blocking Step 2/3/4 auto-allow. */
  readonly origin_channel?: string | undefined;
}

export interface SandboxAuthorizationReceipt {
  readonly approval_id: string;
  readonly use_case: string;
  readonly destination: string;
  readonly run_id: string;
  readonly read_only_workspace?: boolean | undefined;
  readonly origin_channel?: string | undefined;
}

/**
 * Common structural execution contract implemented by both Docker `SandboxBrokerClient`
 * and zero-Docker `LocalWorkspaceExecClient` (ADR-0096).
 */
export interface SandboxClientLike {
  health(signal?: AbortSignal): Promise<BrokerHealthResponse>;
  authorizeSandboxAction(request: {
    readonly run_id: string;
    readonly workspace_subdir: string;
    readonly use_case: string;
    readonly approval_id?: string | undefined;
    readonly routine_id?: string | undefined;
    readonly permission_mode?: 'auto' | 'ask' | undefined;
    readonly risk_tier?: RiskTier | undefined;
    readonly impact_summary?: string | undefined;
    readonly script_preview?: string | undefined;
    readonly actor?: string | undefined;
    readonly approval_destination?: string | undefined;
    readonly package_resolved?: boolean | undefined;
    readonly read_only_workspace?: boolean | undefined;
    readonly origin_channel?: string | undefined;
  }): SandboxAuthorizationReceipt;
  execJob(
    rawRequest: BrokerExecInput,
    auth: ExecSandboxApprovalContext,
    signal?: AbortSignal,
  ): Promise<BrokerExecResponse>;
  execJobWithReceipt(
    rawRequest: BrokerExecInput,
    receipt: SandboxAuthorizationReceipt,
    signal?: AbortSignal,
  ): Promise<BrokerExecResponse>;
  startJob(
    rawRequest: BrokerJobStartInput,
    auth: ExecSandboxApprovalContext,
    signal?: AbortSignal,
  ): Promise<BrokerJobStartResponse>;
  startJobWithReceipt(
    rawInput: Omit<BrokerJobStartInput, 'use_case'>,
    receipt: SandboxAuthorizationReceipt,
    signal?: AbortSignal,
  ): Promise<BrokerJobStartResponse>;
  pollJob(
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
    },
    signal?: AbortSignal,
  ): Promise<BrokerJobPollResponse>;
  writeJob(
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
      readonly input_text: string;
    },
    signal?: AbortSignal,
  ): Promise<BrokerJobWriteResponse>;
  killPersistentJob(
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
    },
    signal?: AbortSignal,
  ): Promise<BrokerJobKillResponse>;
  listPersistentJobs(
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
    },
    signal?: AbortSignal,
  ): Promise<BrokerJobListResponse['jobs']>;
  acquireBrowser?(leaseOwner: string, signal?: AbortSignal): Promise<BrokerBrowserStateResponse>;
  releaseBrowser?(leaseOwner: string, signal?: AbortSignal): Promise<BrokerBrowserStateResponse>;
  shutdown?(): Promise<void>;
}

/**
 * Typed authenticated RPC client communicating exclusively with `sandbox-broker`
 * over the internal network bridge (`docs/03` Section 4, `ADR-0034`).
 *
 * Every execution path authorizes through `ActionAuthorizer` in core and attaches an
 * HMAC-SHA256 token bound to immutable request fields. The broker rejects missing,
 * tampered or expired tokens.
 */
export class SandboxBrokerClient implements SandboxClientLike {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private buildExecTail: Promise<void> = Promise.resolve();

  constructor(private readonly options: SandboxBrokerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async health(signal?: AbortSignal): Promise<BrokerHealthResponse> {
    const raw = await this.requestJson('GET', '/v1/health', undefined, signal);
    return BrokerHealthResponseSchema.parse(raw);
  }

  /**
   * Authorizes a sandbox action in core without executing. Used for approval-batch flows
   * (e.g. acceptance checks) so one out-of-band approval covers a batch of signed requests.
   */
  authorizeSandboxAction(request: {
    readonly run_id: string;
    readonly workspace_subdir: string;
    readonly use_case: string;
    readonly approval_id?: string | undefined;
    readonly routine_id?: string | undefined;
    readonly permission_mode?: 'auto' | 'ask' | undefined;
    readonly risk_tier?: RiskTier | undefined;
    readonly impact_summary?: string | undefined;
    readonly script_preview?: string | undefined;
    readonly actor?: string | undefined;
    readonly approval_destination?: string | undefined;
    readonly package_resolved?: boolean | undefined;
    readonly read_only_workspace?: boolean | undefined;
    readonly origin_channel?: string | undefined;
  }): SandboxAuthorizationReceipt {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    if (!this.options.approvalGate) {
      throw new AiloraError(
        'ERR_APPROVAL_REQUIRED',
        'ApprovalGate is required to authorize sandbox execution',
      );
    }
    const approvalDestination = request.approval_destination?.trim();
    if (approvalDestination !== undefined && approvalDestination.length > 0) {
      if (
        request.use_case !== 'worker_package_install' ||
        !/^package:[a-z0-9.+-]+:[A-Za-z0-9._-]+@[0-9a-f]{16,64}$/.test(approvalDestination)
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'approval_destination is only permitted for normalized package install identities',
        );
      }
    }
    const authorizer = new ActionAuthorizer({
      approvalGate: this.options.approvalGate,
      preapprovalStore: this.options.preapprovalStore,
    });
    // ADR-0086: task-workspace `worker_package_install` authorizes against the real
    // `tasks/<run-id>` workspace alongside its deterministically validated package identity,
    // allowing reversible builds under the controlled package registry without approval cards
    // while still failing closed on undeclared/out-of-workspace targets.
    const source = authorizer.authorize({
      connector: 'sandbox',
      destination: request.workspace_subdir,
      use_case: request.use_case,
      run_id: request.run_id,
      risk_tier: request.risk_tier ?? 'medium',
      ...(request.approval_id ? { approval_id: request.approval_id } : {}),
      ...(request.routine_id ? { routine_id: request.routine_id } : {}),
      ...(request.permission_mode ? { permission_mode: request.permission_mode } : {}),
      ...(request.origin_channel ? { origin_channel: request.origin_channel } : {}),
      ...(request.impact_summary ? { impact_summary: request.impact_summary } : {}),
      ...(request.script_preview ? { script_preview: request.script_preview } : {}),
      ...(approvalDestination && approvalDestination.length > 0
        ? {
            detail: {
              package_identity: approvalDestination,
              package_resolved: request.package_resolved === true,
            },
          }
        : {}),
      actor: request.actor ?? 'capabilities:sandbox-client',
    });
    const approvalId =
      source.mode === 'approval'
        ? source.approval.id
        : source.mode === 'autonomy_grant'
          ? `ag:${source.grant.id}`
          : source.mode === 'policy_allow'
            ? `policy:${source.action_key}`
            : `auto:${source.action_key}`;
    return {
      approval_id: approvalId,
      use_case: request.use_case,
      destination: request.workspace_subdir,
      run_id: request.run_id,
      ...(request.read_only_workspace ? { read_only_workspace: true } : {}),
      ...(request.origin_channel ? { origin_channel: request.origin_channel } : {}),
    };
  }

  /**
   * Always authorizes through `ActionAuthorizer`, then signs and sends one request.
   * `auth.approval_id` is a receipt reference only; omitting it never skips authorization.
   */
  async execJob(
    rawRequest: BrokerExecInput,
    auth: ExecSandboxApprovalContext,
    signal?: AbortSignal,
  ): Promise<BrokerExecResponse> {
    const input = BrokerExecInputSchema.parse(rawRequest);
    const receipt = this.authorizeSandboxAction({
      run_id: input.run_id,
      workspace_subdir: input.workspace_subdir,
      use_case: auth.use_case,
      ...(auth.approval_id ? { approval_id: auth.approval_id } : {}),
      ...(auth.routine_id ? { routine_id: auth.routine_id } : {}),
      ...(auth.permission_mode ? { permission_mode: auth.permission_mode } : {}),
      ...(auth.origin_channel ? { origin_channel: auth.origin_channel } : {}),
      ...(auth.risk_tier ? { risk_tier: auth.risk_tier } : {}),
      ...(auth.impact_summary ? { impact_summary: auth.impact_summary } : {}),
      ...(auth.script_preview ? { script_preview: auth.script_preview } : {}),
      ...(auth.actor ? { actor: auth.actor } : {}),
      ...(auth.approval_destination ? { approval_destination: auth.approval_destination } : {}),
      ...(auth.package_resolved !== undefined ? { package_resolved: auth.package_resolved } : {}),
      ...(auth.read_only_workspace ? { read_only_workspace: true } : {}),
    });
    return this.execJobWithReceipt(input, receipt, signal);
  }

  /**
   * Executes a request signed with an already-authorized receipt (approval batch flow).
   * Only the signed token is sent; broker re-verifies signature, binding and expiry.
   *
   * `sandbox_profile: 'build'` requests serialize through an abort-aware FIFO slot so
   * parallel tool calls in one step or concurrent app tasks queue cleanly instead of
   * hitting the broker's single-build OOM cap (`429 Build concurrency cap reached`), and
   * sign a fresh HMAC token only after acquiring the slot (ADR-0088).
   */
  private assertInboundEmailNoNetwork(
    runId: string,
    networkProfile: string | undefined,
    originChannel?: string | undefined,
  ): void {
    if (!networkProfile || networkProfile === 'none') return;
    if (originChannel === 'inbound_email') {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Inbound-email-originated sandbox executions cannot enable network egress',
      );
    }
    const db = this.options.approvalGate?.getDatabase();
    if (!db) return;
    try {
      const metaRow = db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(runId) as { value_json?: string } | undefined;
      if (!metaRow?.value_json) return;
      const parsed = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      if (parsed['origin_channel'] === 'inbound_email') {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Inbound-email-originated sandbox executions cannot enable network egress',
        );
      }
    } catch (err) {
      if (err instanceof AiloraError) throw err;
    }
  }

  async execJobWithReceipt(
    rawRequest: BrokerExecInput,
    receipt: SandboxAuthorizationReceipt,
    signal?: AbortSignal,
  ): Promise<BrokerExecResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const input = BrokerExecInputSchema.parse(rawRequest);
    if (receipt.run_id !== input.run_id || receipt.destination !== input.workspace_subdir) {
      throw new AiloraError('ERR_APPROVAL_MISMATCH', 'Sandbox receipt does not match request');
    }
    this.assertInboundEmailNoNetwork(input.run_id, input.network_profile, receipt.origin_channel);
    const dispatchSigned = async (): Promise<BrokerExecResponse> => {
      const expiresAt = this.now() + SANDBOX_APPROVAL_TOKEN_TTL_MS;
      const payload = buildBrokerExecApprovalPayload({
        ...input,
        use_case: receipt.use_case,
        approval_id: receipt.approval_id,
        approval_expires_at_ms: expiresAt,
      });
      const req: BrokerExecRequest = BrokerExecRequestSchema.parse({
        ...input,
        use_case: receipt.use_case,
        approval_id: receipt.approval_id,
        approval_expires_at_ms: expiresAt,
        approval_token: this.signToken(payload),
      });
      const raw = await this.requestJson('POST', '/v1/jobs/exec', req, signal);
      return BrokerExecResponseSchema.parse(raw);
    };
    if (input.sandbox_profile === 'build') {
      return this.withBuildExecSlot(signal, dispatchSigned);
    }
    return dispatchSigned();
  }

  private async withBuildExecSlot<T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const abortError = (): unknown =>
      signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    if (signal?.aborted) throw abortError();

    const prev = this.buildExecTail;
    let releaseSlot!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    this.buildExecTail = prev.then(
      () => gate,
      () => gate,
    );

    let slotAcquired = false;
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      releaseSlot();
    };
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const onAbort = (): void => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            reject(abortError());
          };
          if (signal.aborted) {
            settled = true;
            reject(abortError());
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          prev.then(
            () => {
              if (settled) return;
              settled = true;
              signal.removeEventListener('abort', onAbort);
              if (signal.aborted) reject(abortError());
              else {
                slotAcquired = true;
                resolve();
              }
            },
            () => {
              if (settled) return;
              settled = true;
              signal.removeEventListener('abort', onAbort);
              if (signal.aborted) reject(abortError());
              else {
                slotAcquired = true;
                resolve();
              }
            },
          );
        });
      } else {
        await prev;
        slotAcquired = true;
      }
      return await fn();
    } finally {
      if (slotAcquired) {
        releaseOnce();
      } else {
        // An aborted waiter must not resolve its own gate early: later waiters would then
        // bypass the still-running predecessor and exceed the single build-slot cap.
        void prev.then(releaseOnce, releaseOnce);
      }
    }
  }

  async startJob(
    rawRequest: BrokerJobStartInput,
    auth: ExecSandboxApprovalContext,
    signal?: AbortSignal,
  ): Promise<BrokerJobStartResponse> {
    const input = BrokerJobStartInputSchema.parse(rawRequest);
    const receipt = this.authorizeSandboxAction({
      run_id: input.run_id,
      workspace_subdir: input.workspace_subdir,
      use_case: auth.use_case,
      ...(auth.approval_id ? { approval_id: auth.approval_id } : {}),
      ...(auth.routine_id ? { routine_id: auth.routine_id } : {}),
      ...(auth.permission_mode ? { permission_mode: auth.permission_mode } : {}),
      ...(auth.origin_channel ? { origin_channel: auth.origin_channel } : {}),
      ...(auth.risk_tier ? { risk_tier: auth.risk_tier } : {}),
      ...(auth.impact_summary ? { impact_summary: auth.impact_summary } : {}),
      ...(auth.actor ? { actor: auth.actor } : {}),
      ...(auth.approval_destination ? { approval_destination: auth.approval_destination } : {}),
      ...(auth.package_resolved !== undefined ? { package_resolved: auth.package_resolved } : {}),
      ...(auth.read_only_workspace ? { read_only_workspace: true } : {}),
    });
    return this.startJobWithReceipt(input, receipt, signal);
  }

  async startJobWithReceipt(
    rawInput: Omit<BrokerJobStartInput, 'use_case'>,
    receipt: SandboxAuthorizationReceipt,
    signal?: AbortSignal,
  ): Promise<BrokerJobStartResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const input = BrokerJobStartInputSchema.parse(rawInput);
    if (receipt.run_id !== input.run_id || receipt.destination !== input.workspace_subdir) {
      throw new AiloraError('ERR_APPROVAL_MISMATCH', 'Sandbox receipt does not match job request');
    }
    this.assertInboundEmailNoNetwork(input.run_id, input.network_profile, receipt.origin_channel);
    const expiresAt = this.now() + SANDBOX_APPROVAL_TOKEN_TTL_MS;
    const payload = buildBrokerJobStartApprovalPayload({
      ...input,
      use_case: receipt.use_case,
      approval_id: receipt.approval_id,
      approval_expires_at_ms: expiresAt,
    });
    const req: BrokerJobStartRequest = BrokerJobStartRequestSchema.parse({
      ...input,
      use_case: receipt.use_case,
      approval_id: receipt.approval_id,
      approval_expires_at_ms: expiresAt,
      approval_token: this.signToken(payload),
    });
    const raw = await this.requestJson('POST', '/v1/jobs/start', req, signal);
    return BrokerJobStartResponseSchema.parse(raw);
  }

  async pollJob(
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
    },
    signal?: AbortSignal,
  ): Promise<BrokerJobPollResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const req = this.signControlRequest('job_poll', input);
    const raw = await this.requestJson('POST', `/v1/jobs/${req.job_id}/poll`, req, signal);
    return BrokerJobPollResponseSchema.parse(raw);
  }

  async writeJob(
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
      readonly input_text: string;
    },
    signal?: AbortSignal,
  ): Promise<BrokerJobWriteResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const req = this.signControlRequest('job_write', input);
    const raw = await this.requestJson('POST', `/v1/jobs/${req.job_id}/write`, req, signal);
    return BrokerJobWriteResponseSchema.parse(raw);
  }

  async killPersistentJob(
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
    },
    signal?: AbortSignal,
  ): Promise<BrokerJobKillResponse> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const req = this.signControlRequest('job_kill', input);
    const raw = await this.requestJson('POST', `/v1/jobs/${req.job_id}/terminate`, req, signal);
    return BrokerJobKillResponseSchema.parse(raw);
  }

  async listPersistentJobs(
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
    },
    signal?: AbortSignal,
  ): Promise<BrokerJobListResponse['jobs']> {
    this.options.connectorPolicy?.assertNotDenied('sandbox');
    const req = this.signControlRequest('job_list', input);
    const raw = await this.requestJson('POST', '/v1/jobs/list', req, signal);
    return BrokerJobListResponseSchema.parse(raw).jobs;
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

  private signToken(payload: string): string {
    return createHmac('sha256', this.options.brokerSecret).update(payload, 'utf8').digest('hex');
  }

  private signControlRequest(
    operation: 'job_poll' | 'job_write' | 'job_kill' | 'job_list',
    input: {
      readonly job_id: string;
      readonly run_id: string;
      readonly use_case: string;
      readonly approval_id: string;
      readonly input_text?: string | undefined;
      readonly timeout_ms?: number | undefined;
    },
  ): BrokerJobControlRequest {
    const expiresAt = this.now() + SANDBOX_APPROVAL_TOKEN_TTL_MS;
    const base = {
      job_id: input.job_id,
      run_id: input.run_id,
      use_case: input.use_case,
      approval_id: input.approval_id,
      approval_expires_at_ms: expiresAt,
      ...(input.input_text !== undefined ? { input_text: input.input_text } : {}),
      ...(input.timeout_ms !== undefined ? { timeout_ms: input.timeout_ms } : {}),
    };
    const payload = buildBrokerJobControlApprovalPayload(operation, base);
    return BrokerJobControlRequestSchema.parse({
      ...base,
      approval_token: this.signToken(payload),
    });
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

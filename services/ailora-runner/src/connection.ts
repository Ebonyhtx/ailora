import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import {
  AiloraError,
  RUNNER_PROTOCOL_VERSION,
  RunnerDispatchMessageSchema,
  RunnerHeartbeatMessageSchema,
  RunnerPairingRedeemRequestSchema,
  RunnerPairingRedeemResponseSchema,
  RunnerPermissionDecisionMessageSchema,
  RunnerPermissionRequestSchema,
  RunnerProtocolErrorMessageSchema,
  RunnerRegisterMessageSchema,
  RunnerResultMessageSchema,
  RunnerArtifactUploadMessageSchema,
  ServerToRunnerMessageSchema,
  WorkerRuntimeEventSchema,
  type RunnerDispatchMessage,
  type RunnerPermissionRequest,
  type RunnerProtocolErrorMessage,
  type RunnerResultMessage,
  type RunnerToServerMessage,
  type ServerToRunnerMessage,
} from '@ailora/protocol';
import { AcpClient, type AcpPermissionRequestParams } from './acp-client.js';
import { collectChangedArtifactsForUpload } from './artifact-upload.js';
import {
  buildProfileChildEnv,
  buildSanitizedChildEnv,
  loadRunnerState,
  runnerProfilesToCards,
  saveRunnerState,
  type ResolvedRunnerConfig,
  type RunnerAgentProfileConfig,
  type RunnerState,
} from './config.js';
import { PermissionCoordinator, buildRunnerPermissionRequest } from './permissions.js';
import {
  scanWorkspaceFiles,
  resolveWorkspaceRequest,
  type WorkspaceFileInfo,
} from './workspace-guard.js';

export interface RunnerLogger {
  (event: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface PairRunnerInput {
  readonly config: ResolvedRunnerConfig;
  readonly fetchImpl?: typeof fetch | undefined;
}

/** One-time pairing exchange (HTTPS/HTTPS loopback only). Only device token is persisted locally. */
export async function pairRunner(input: PairRunnerInput): Promise<RunnerState> {
  const { config } = input;
  if (!config.pairingCode) {
    throw new AiloraError(
      'ERR_AUTH_UNAUTHENTICATED',
      'Runner is not paired yet and no pairing_code was configured',
    );
  }
  const base = config.serverUrl
    .replace(/^wss:/, 'https:')
    .replace(/^ws:/, 'http:')
    .replace(/\/+$/, '');
  const redeemUrl = `${base}/api/runner/pairing/redeem`;
  const body = RunnerPairingRedeemRequestSchema.parse({
    pairing_code: config.pairingCode,
    display_name: config.displayName,
    profiles: runnerProfilesToCards(config.profiles, config.allowedWorkspaces),
    allowed_workspaces: [...config.allowedWorkspaces],
    capabilities: {},
  });
  const fetchImpl = input.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(redeemUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new AiloraError('ERR_RUNNER_PAIRING_FAILED', 'Unable to reach Ailora server for pairing');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new AiloraError(
      response.status === 401 ? 'ERR_AUTH_UNAUTHENTICATED' : 'ERR_RUNNER_PAIRING_FAILED',
      `Runner pairing failed with HTTP ${response.status}`,
    );
  }
  let raw: unknown;
  try {
    raw = (await response.json()) as unknown;
  } catch {
    throw new AiloraError('ERR_RUNNER_PAIRING_FAILED', 'Pairing response is not valid JSON');
  }
  const parsed = RunnerPairingRedeemResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AiloraError('ERR_RUNNER_PAIRING_FAILED', 'Pairing response failed validation');
  }
  const state: RunnerState = {
    device_id: parsed.data.device_id,
    device_token: parsed.data.device_token,
    server_url: config.serverUrl,
    paired_at: parsed.data.paired_at,
  };
  saveRunnerState(config.statePath, state);
  return state;
}

interface ActiveDispatchRuntime {
  readonly dispatch: RunnerDispatchMessage;
  readonly controller: AbortController;
  client: AcpClient | null;
  cancelRequested: boolean;
  cancelReason: string | null;
  timedOut: boolean;
  finished: boolean;
  timer: NodeJS.Timeout | null;
}

interface CachedDispatchFrames {
  readonly frames: readonly RunnerToServerMessage[];
}

export interface RunnerClientOptions {
  readonly config: ResolvedRunnerConfig;
  readonly state?: RunnerState | null | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly logger?: RunnerLogger | undefined;
  readonly autoApproveReadOnlyKinds?: readonly string[] | undefined;
}

/**
 * ADR-0071 outbound-only runner client. Opens a single outbound WSS/HTTPS connection with its
 * independent device token, never listens on any port, executes dispatch tasks via local ACP
 * agents, and reconnects idempotently by `dispatch_id` without duplicate process launches.
 */
export class RunnerConnectionClient {
  private state: RunnerState | null;
  private ws: WebSocket | null = null;
  private stopped = false;
  private revoked = false;
  private revocationHandled = false;
  private ready = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private readonly active = new Map<string, ActiveDispatchRuntime>();
  private readonly completed = new Map<string, CachedDispatchFrames>();
  private readonly readyWaiters: Array<{ resolve: () => void; timer: NodeJS.Timeout }> = [];
  private readonly permissions: PermissionCoordinator;
  private readonly parentEnv: NodeJS.ProcessEnv;
  private readonly childEnv: Record<string, string>;
  private readonly logger: RunnerLogger;

  constructor(private readonly options: RunnerClientOptions) {
    this.state =
      options.state !== undefined ? options.state : loadRunnerState(options.config.statePath);
    if (this.state && this.state.server_url !== options.config.serverUrl) {
      this.state = null;
    }
    this.parentEnv = options.env ?? process.env;
    this.childEnv = buildSanitizedChildEnv(this.parentEnv);
    this.logger = options.logger ?? (() => undefined);
    this.permissions = new PermissionCoordinator({
      send: (request) => this.sendPermissionRequest(request),
      timeoutMs: options.config.permissionTimeoutMs,
      ...(options.autoApproveReadOnlyKinds
        ? { autoApproveReadOnlyKinds: options.autoApproveReadOnlyKinds }
        : {}),
    });
  }

  isReady(): boolean {
    return this.ready;
  }

  getActiveDispatchIds(): string[] {
    return [...this.active.keys()];
  }

  getDeviceId(): string | null {
    return this.state?.device_id ?? null;
  }

  async ensurePaired(): Promise<RunnerState> {
    if (this.state) return this.state;
    const state = await pairRunner({
      config: this.options.config,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    });
    this.state = state;
    return state;
  }

  async start(): Promise<void> {
    await this.ensurePaired();
    this.stopped = false;
    this.connect();
  }

  async waitForReady(timeoutMs = 10_000): Promise<void> {
    if (this.ready) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.readyWaiters.splice(idx, 1);
        reject(new AiloraError('ERR_TIMEOUT', 'Timed out waiting for runner registration'));
      }, timeoutMs);
      timer.unref?.();
      this.readyWaiters.push({ resolve, timer });
    });
  }

  private resolveReadyWaiters(): void {
    for (const waiter of this.readyWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  private connect(): void {
    if (this.stopped || this.revoked || !this.state) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    const token = this.state.device_token;
    this.logger('runner.connecting');
    const ws = new WebSocket(this.options.config.wsUrl, {
      headers: { authorization: `Bearer ${token}` },
      handshakeTimeout: 10_000,
      maxPayload: 8 * 1024 * 1024,
    });
    this.ws = ws;
    ws.on('open', () => {
      if (this.ws !== ws) return;
      const cards = runnerProfilesToCards(
        this.options.config.profiles,
        this.options.config.allowedWorkspaces,
      );
      this.sendMessage(
        RunnerRegisterMessageSchema.parse({
          type: 'register',
          protocol_version: RUNNER_PROTOCOL_VERSION,
          runner_version: '0.1.0',
          profiles: cards,
          allowed_workspaces_hint: [...this.options.config.allowedWorkspaces],
          capabilities: {},
          active_dispatches: [...this.active.keys()],
        }),
      );
    });
    ws.on('message', (data: WebSocket.RawData) => {
      if (this.ws !== ws) return;
      const raw = typeof data === 'string' ? data : data.toString();
      this.handleServerFrame(raw);
    });
    ws.on('unexpected-response', (_request, response) => {
      const status = response.statusCode ?? 0;
      response.resume();
      if (status === 401 || status === 403) {
        // An authenticated runner whose token was revoked/invalidated must stop reconnecting and
        // kill any local child processes immediately rather than retrying forever.
        this.handleRevokedLocally('device_revoked');
        return;
      }
      // Any other non-upgrade response (e.g. 503 draining, 502 proxy, 404/200 wrong path) is a
      // transient handshake failure: abort this CONNECTING socket and schedule reconnect instead
      // of leaving the WebSocket permanently stuck with no close/error event.
      try {
        ws.terminate();
      } catch {
        // Socket may already be closed.
      }
      if (this.ws === ws) {
        this.ws = null;
        this.ready = false;
        this.stopHeartbeat();
        if (!this.stopped && !this.revoked) this.scheduleReconnect();
      }
    });
    ws.on('error', (err: Error) => {
      // Error details may contain addresses; treat explicit 401/403 handshake rejections as
      // revocation and otherwise let the close/reconnect path handle transient transport errors.
      if (/\b(?:401|403)\b/.test(err.message)) {
        this.handleRevokedLocally('device_revoked');
      }
    });
    ws.on('close', (code: number) => {
      if (this.ws === ws) this.ws = null;
      this.ready = false;
      this.stopHeartbeat();
      if (this.revoked || code === 4003) {
        this.handleRevokedLocally('device_revoked');
        return;
      }
      if (this.stopped) return;
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revoked || this.reconnectTimer) return;
    const { reconnectMinMs, reconnectMaxMs } = this.options.config;
    const delay = Math.min(
      reconnectMaxMs,
      reconnectMinMs * 2 ** Math.min(this.reconnectAttempt, 10),
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    // Deliberately keep this timer referenced: when no task is active the WebSocket close event
    // may leave the process with no other active handles, and an unref'd timer would let the idle
    // runner CLI exit instead of reconnecting after a transient disconnect/server restart.
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const sendBeat = (): void => {
      if (!this.ready) return;
      this.sendMessage(
        RunnerHeartbeatMessageSchema.parse({
          type: 'heartbeat',
          protocol_version: RUNNER_PROTOCOL_VERSION,
          ts_ms: Date.now(),
          active_dispatches: [...this.active.keys()],
        }),
      );
    };
    sendBeat();
    this.heartbeatTimer = setInterval(sendBeat, this.options.config.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendMessage(message: RunnerToServerMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private sendPermissionRequest(request: RunnerPermissionRequest): boolean {
    return this.sendMessage({
      type: 'permission_request',
      protocol_version: RUNNER_PROTOCOL_VERSION,
      dispatch_id: request.dispatch_id,
      request: RunnerPermissionRequestSchema.parse(request),
    });
  }

  private sendProtocolError(code: string, message: string): void {
    const frame: RunnerProtocolErrorMessage = {
      type: 'protocol_error',
      protocol_version: RUNNER_PROTOCOL_VERSION,
      code: code.slice(0, 80),
      message: message.slice(0, 1000),
    };
    this.sendMessage(RunnerProtocolErrorMessageSchema.parse(frame));
  }

  private handleServerFrame(raw: string): void {
    if (Buffer.byteLength(raw, 'utf8') > 4 * 1024 * 1024) {
      this.sendProtocolError('ERR_FRAME_TOO_LARGE', 'Server frame exceeds runner limit');
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw) as unknown;
    } catch {
      this.sendProtocolError('ERR_PROTOCOL', 'Malformed server JSON frame');
      return;
    }
    const parsed = ServerToRunnerMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.sendProtocolError('ERR_PROTOCOL', 'Invalid server protocol frame');
      return;
    }
    const msg = parsed.data;
    if (msg.type === 'register_ack') {
      this.ready = true;
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      this.permissions.resendPending((request) => this.sendPermissionRequest(request));
      this.resolveReadyWaiters();
      this.logger('runner.registered');
      return;
    }
    if (msg.type === 'heartbeat_ack' || msg.type === 'protocol_error') return;
    if (msg.type === 'dispatch') {
      this.handleDispatch(msg);
      return;
    }
    if (msg.type === 'permission_decision') {
      const decision = RunnerPermissionDecisionMessageSchema.parse(msg);
      this.permissions.handleDecision(decision);
      return;
    }
    if (msg.type === 'cancel') {
      this.cancelDispatch(msg.dispatch_id, msg.reason ?? 'cancelled', false);
      return;
    }
    if (msg.type === 'kill') {
      this.cancelDispatch(msg.dispatch_id, msg.reason ?? 'killed', true);
      return;
    }
    if (msg.type === 'revoked') {
      this.handleRevokedLocally(msg.reason ?? 'device_revoked');
      try {
        this.ws?.close(4003, 'revoked');
      } catch {
        // ignore
      }
    }
  }

  private handleDispatch(rawDispatch: ServerToRunnerMessage & { type: 'dispatch' }): void {
    let dispatch: RunnerDispatchMessage;
    try {
      dispatch = RunnerDispatchMessageSchema.parse(rawDispatch);
    } catch {
      this.sendProtocolError('ERR_PROTOCOL', 'Invalid dispatch message');
      return;
    }
    if (this.revoked) return;
    const cached = this.completed.get(dispatch.dispatch_id);
    if (cached) {
      this.sendMessage({
        type: 'dispatch_ack',
        protocol_version: RUNNER_PROTOCOL_VERSION,
        dispatch_id: dispatch.dispatch_id,
        accepted: true,
      });
      for (const frame of cached.frames) this.sendMessage(frame);
      return;
    }
    const existing = this.active.get(dispatch.dispatch_id);
    if (existing) {
      this.sendMessage({
        type: 'dispatch_ack',
        protocol_version: RUNNER_PROTOCOL_VERSION,
        dispatch_id: dispatch.dispatch_id,
        accepted: true,
      });
      // Re-send any pending permission request for this dispatch (server dedupes request_id).
      for (const request of this.permissions.getPendingRequests()) {
        if (request.dispatch_id === dispatch.dispatch_id) this.sendPermissionRequest(request);
      }
      return;
    }
    const profile = this.options.config.profiles.find((item) => item.id === dispatch.profile_id);
    if (!profile || !profile.healthy) {
      this.sendMessage({
        type: 'dispatch_ack',
        protocol_version: RUNNER_PROTOCOL_VERSION,
        dispatch_id: dispatch.dispatch_id,
        accepted: false,
        code: 'ERR_RUNNER_PROFILE_UNAVAILABLE',
        reason: 'Unknown or unhealthy runner profile',
      });
      return;
    }
    let workspace: string;
    try {
      workspace = resolveWorkspaceRequest(
        this.options.config.allowedWorkspaces,
        dispatch.workspace ?? profile.canonicalWorkspace,
      );
    } catch (err) {
      this.logger('runner.workspace_rejected', {
        dispatch_id: dispatch.dispatch_id,
        profile_id: profile.id,
        reason: err instanceof AiloraError ? err.code : 'forbidden',
      });
      this.sendMessage({
        type: 'dispatch_ack',
        protocol_version: RUNNER_PROTOCOL_VERSION,
        dispatch_id: dispatch.dispatch_id,
        accepted: false,
        code: 'ERR_WORKSPACE_FORBIDDEN',
        reason: 'Requested workspace is not in the local allowlist',
      });
      return;
    }
    const runtime: ActiveDispatchRuntime = {
      dispatch,
      controller: new AbortController(),
      client: null,
      cancelRequested: false,
      cancelReason: null,
      timedOut: false,
      finished: false,
      timer: null,
    };
    this.active.set(dispatch.dispatch_id, runtime);
    this.sendMessage({
      type: 'dispatch_ack',
      protocol_version: RUNNER_PROTOCOL_VERSION,
      dispatch_id: dispatch.dispatch_id,
      accepted: true,
    });
    void this.runDispatch(runtime, profile, workspace);
  }

  private emitEvent(dispatchId: string, event: Record<string, unknown>): void {
    const parsed = WorkerRuntimeEventSchema.safeParse(event);
    if (!parsed.success) return;
    this.sendMessage({
      type: 'event',
      protocol_version: RUNNER_PROTOCOL_VERSION,
      dispatch_id: dispatchId,
      event: parsed.data,
    });
  }

  private buildPrompt(dispatch: RunnerDispatchMessage): string {
    return [
      dispatch.intent,
      ...(dispatch.acceptance_criteria.length > 0
        ? ['', 'Acceptance criteria:', ...dispatch.acceptance_criteria.map((item) => `- ${item}`)]
        : []),
    ].join('\n');
  }

  private async runDispatch(
    runtime: ActiveDispatchRuntime,
    profile: RunnerAgentProfileConfig & { readonly canonicalWorkspace: string },
    workspace: string,
  ): Promise<void> {
    const dispatch = runtime.dispatch;
    const limits = {
      maxFiles: this.options.config.maxWorkspaceFiles,
      maxFileBytes: Math.min(this.options.config.maxArtifactBytes, 2 * 1024 * 1024),
      maxArtifactBytes: this.options.config.maxArtifactBytes,
    };
    runtime.timer = setTimeout(() => {
      runtime.timedOut = true;
      runtime.controller.abort();
      void runtime.client?.kill();
    }, dispatch.timeout_ms);
    runtime.timer.unref?.();
    try {
      const before: ReadonlyMap<string, WorkspaceFileInfo> = scanWorkspaceFiles(workspace, {
        maxFiles: limits.maxFiles,
        maxFileBytes: limits.maxFileBytes,
      });
      this.emitEvent(dispatch.dispatch_id, {
        kind: 'progress',
        state: 'working',
        message: `外部代理「${profile.display_name}」开始处理任务。`,
      });
      const client = new AcpClient({
        command: profile.command,
        args: profile.args,
        cwd: workspace,
        env: buildProfileChildEnv(
          this.childEnv,
          this.parentEnv,
          profile.passthrough_env_vars,
          profile.id,
        ),
        maxFileBytes: limits.maxFileBytes,
      });
      runtime.client = client;
      let agentText = '';
      const { stopReason } = await client.start(this.buildPrompt(dispatch), {
        onUpdate: (params) => {
          const update =
            params['update'] && typeof params['update'] === 'object'
              ? (params['update'] as Record<string, unknown>)
              : params;
          const kind = String(update['sessionUpdate'] ?? update['session_update'] ?? 'update');
          let text = '';
          const content = update['content'];
          if (content && typeof content === 'object' && !Array.isArray(content)) {
            const c = content as Record<string, unknown>;
            if (typeof c['text'] === 'string') text = c['text'];
          }
          if (!text && typeof update['text'] === 'string') text = update['text'];
          if (text) {
            agentText = `${agentText}${text}`.slice(-4000);
            this.emitEvent(dispatch.dispatch_id, {
              kind: 'update',
              message: text.slice(0, 4000),
            });
          } else if (kind === 'tool_call' || kind === 'tool_call_update') {
            const title = String(update['title'] ?? update['toolCallId'] ?? 'tool call');
            this.emitEvent(dispatch.dispatch_id, {
              kind: 'progress',
              state: 'checking',
              message: `外部代理调用工具：${title.slice(0, 120)}`,
            });
          }
        },
        onPermissionRequest: async (params: AcpPermissionRequestParams, signal) => {
          const toolCall = params.toolCall ?? {};
          const rawInput = toolCall.rawInput;
          let toolName: string | undefined;
          if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
            const inputObj = rawInput as Record<string, unknown>;
            if (typeof inputObj['toolName'] === 'string') toolName = inputObj['toolName'];
            else if (typeof inputObj['command'] === 'string') toolName = 'command';
          }
          const request = buildRunnerPermissionRequest({
            dispatchId: dispatch.dispatch_id,
            workspacePath: workspace,
            toolKind: toolCall.kind ?? 'other',
            ...(toolName ? { toolName } : {}),
            ...(toolCall.title ? { title: toolCall.title } : {}),
            ...(rawInput !== undefined ? { rawInput } : {}),
            ...(toolCall.locations !== undefined ? { locations: toolCall.locations } : {}),
            ...(params.options ? { options: params.options } : {}),
          });
          const decision = await this.permissions.request(request, signal);
          return decision;
        },
      });
      if (runtime.finished) return;
      if (runtime.cancelRequested || runtime.controller.signal.aborted) {
        this.finishDispatch(runtime, {
          type: 'result',
          protocol_version: RUNNER_PROTOCOL_VERSION,
          dispatch_id: dispatch.dispatch_id,
          status: runtime.timedOut ? 'failed' : 'cancelled',
          summary: runtime.timedOut ? 'ACP task timed out.' : 'ACP task cancelled.',
          ...(runtime.timedOut
            ? { error_code: 'ERR_TIMEOUT', error_message: 'ACP task timed out' }
            : runtime.cancelReason
              ? { error_message: runtime.cancelReason.slice(0, 500) }
              : {}),
          artifacts: [],
        });
        return;
      }
      if (stopReason === 'cancelled' || stopReason === 'error') {
        this.finishDispatch(runtime, {
          type: 'result',
          protocol_version: RUNNER_PROTOCOL_VERSION,
          dispatch_id: dispatch.dispatch_id,
          status: stopReason === 'cancelled' ? 'cancelled' : 'failed',
          summary: stopReason === 'cancelled' ? 'ACP task cancelled.' : 'ACP task failed.',
          ...(stopReason === 'error'
            ? { error_code: 'ERR_ACP_FAILED', error_message: 'ACP agent reported an error' }
            : {}),
          artifacts: [],
        });
        return;
      }
      const artifacts = collectChangedArtifactsForUpload(workspace, before, limits);
      const frames: RunnerToServerMessage[] = [];
      for (const artifact of artifacts) {
        frames.push(
          RunnerArtifactUploadMessageSchema.parse({
            type: 'artifact_upload',
            protocol_version: RUNNER_PROTOCOL_VERSION,
            dispatch_id: dispatch.dispatch_id,
            artifact,
          }),
        );
      }
      const manifest = artifacts.map((artifact) => ({
        path: artifact.path,
        title: artifact.title,
        artifact_kind: artifact.artifact_kind,
        mime_type: artifact.mime_type,
        size: artifact.size,
        sha256: artifact.sha256,
      }));
      const resultFrame = RunnerResultMessageSchema.parse({
        type: 'result',
        protocol_version: RUNNER_PROTOCOL_VERSION,
        dispatch_id: dispatch.dispatch_id,
        status: 'completed',
        summary: 'ACP agent completed the task.',
        artifacts: manifest,
      });
      frames.push(resultFrame);
      this.finishDispatch(runtime, resultFrame, frames);
      void agentText;
    } catch (err) {
      if (runtime.finished) return;
      if (runtime.cancelRequested || runtime.controller.signal.aborted) {
        this.finishDispatch(runtime, {
          type: 'result',
          protocol_version: RUNNER_PROTOCOL_VERSION,
          dispatch_id: dispatch.dispatch_id,
          status: runtime.timedOut ? 'failed' : 'cancelled',
          summary: runtime.timedOut ? 'ACP task timed out.' : 'ACP task cancelled.',
          ...(runtime.timedOut
            ? { error_code: 'ERR_TIMEOUT', error_message: 'ACP task timed out' }
            : runtime.cancelReason
              ? { error_message: runtime.cancelReason.slice(0, 500) }
              : {}),
          artifacts: [],
        });
        return;
      }
      const code = err instanceof AiloraError ? err.code : 'ERR_ACP_FAILED';
      this.finishDispatch(runtime, {
        type: 'result',
        protocol_version: RUNNER_PROTOCOL_VERSION,
        dispatch_id: dispatch.dispatch_id,
        status: 'failed',
        summary: 'ACP agent failed to complete the task.',
        error_code: code,
        error_message:
          code === 'ERR_ACP_SPAWN' ? 'Unable to launch local ACP agent' : 'ACP agent failed',
        artifacts: [],
      });
    } finally {
      if (runtime.timer) {
        clearTimeout(runtime.timer);
        runtime.timer = null;
      }
      this.permissions.rejectForDispatch(dispatch.dispatch_id);
      const client = runtime.client;
      if (client) {
        try {
          await client.kill();
        } catch {
          // Process may already have exited.
        }
      }
      if (this.active.get(dispatch.dispatch_id) === runtime) {
        this.active.delete(dispatch.dispatch_id);
      }
    }
  }

  private finishDispatch(
    runtime: ActiveDispatchRuntime,
    resultFrame: RunnerResultMessage,
    artifactFrames: readonly RunnerToServerMessage[] = [],
  ): void {
    if (runtime.finished) return;
    runtime.finished = true;
    runtime.controller.abort();
    if (runtime.timer) {
      clearTimeout(runtime.timer);
      runtime.timer = null;
    }
    this.permissions.rejectForDispatch(runtime.dispatch.dispatch_id);
    const frames = [
      ...artifactFrames.filter((frame) => frame.type === 'artifact_upload'),
      resultFrame,
    ];
    // Only deterministic success results are replayable. Cancelled/failed dispatches must be
    // able to start a fresh local task after pause/abort resume rather than replaying stale
    // terminal noise from a prior attempt under the same dispatch id.
    if (resultFrame.status === 'completed') {
      if (this.completed.size >= 64) {
        const firstKey = this.completed.keys().next().value;
        if (firstKey) this.completed.delete(firstKey);
      }
      this.completed.set(runtime.dispatch.dispatch_id, { frames });
    }
    for (const frame of frames) this.sendMessage(frame);
    this.active.delete(runtime.dispatch.dispatch_id);
  }

  private cancelDispatch(dispatchId: string, reason: string, kill: boolean): void {
    const runtime = this.active.get(dispatchId);
    if (!runtime) return;
    runtime.cancelRequested = true;
    runtime.cancelReason = reason;
    runtime.controller.abort();
    this.permissions.rejectForDispatch(dispatchId);
    if (kill) {
      void (async () => {
        try {
          await runtime.client?.kill();
        } catch {
          // ignore
        }
        this.finishDispatch(runtime, {
          type: 'result',
          protocol_version: RUNNER_PROTOCOL_VERSION,
          dispatch_id: dispatchId,
          status: 'cancelled',
          summary: 'ACP task cancelled.',
          error_message: reason.slice(0, 500),
          artifacts: [],
        });
      })();
      return;
    }
    runtime.client?.cancel();
    const client = runtime.client;
    setTimeout(() => {
      if (!runtime.finished) {
        void client?.kill().catch(() => undefined);
      }
    }, 500).unref?.();
  }

  private handleRevokedLocally(reason: string): void {
    if (this.revocationHandled) return;
    this.revocationHandled = true;
    this.revoked = true;
    this.stopped = true;
    this.ready = false;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.permissions.rejectAll();
    for (const runtime of [...this.active.values()]) {
      runtime.cancelRequested = true;
      runtime.cancelReason = reason;
      runtime.controller.abort();
      const client = runtime.client;
      void (async () => {
        try {
          await client?.kill();
        } catch {
          // ignore
        }
        this.finishDispatch(runtime, {
          type: 'result',
          protocol_version: RUNNER_PROTOCOL_VERSION,
          dispatch_id: runtime.dispatch.dispatch_id,
          status: 'cancelled',
          summary: 'Runner device revoked.',
          error_message: reason.slice(0, 500),
          artifacts: [],
        });
      })();
    }
    try {
      const ws = this.ws;
      if (ws) {
        if (ws.readyState === WebSocket.OPEN) ws.close(4003, 'revoked');
        else ws.terminate();
      }
    } catch {
      // ignore
    }
    this.logger('runner.revoked');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ready = false;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.permissions.rejectAll();
    for (const runtime of [...this.active.values()]) {
      runtime.cancelRequested = true;
      runtime.cancelReason = 'runner_stop';
      runtime.controller.abort();
      try {
        await runtime.client?.kill();
      } catch {
        // ignore
      }
      this.active.delete(runtime.dispatch.dispatch_id);
    }
    try {
      this.ws?.close(1000, 'runner_stop');
    } catch {
      // ignore
    }
    this.ws = null;
  }
}

export const RUNNER_ARTIFACT_FRAME_LIMIT = 3 * 1024 * 1024;
export type RunnerFrame = RunnerToServerMessage;

// Deterministic helper for tests: compute a dispatch payload digest without credentials.
export function runnerDispatchPayloadDigest(profileId: string, intent: string): string {
  return createHash('sha256').update(`${profileId}:${intent}`).digest('hex').slice(0, 16);
}

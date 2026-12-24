import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  RUNNER_MAX_ARTIFACTS,
  RUNNER_MAX_ARTIFACT_BYTES,
  RUNNER_HEARTBEAT_TIMEOUT_MS,
  RUNNER_MAX_FRAME_BYTES,
  RUNNER_MAX_TOTAL_ARTIFACT_BYTES,
  RunnerArtifactUploadMessageSchema,
  RunnerCancelMessageSchema,
  RunnerDispatchAckMessageSchema,
  RunnerDispatchMessageSchema,
  RunnerEventMessageSchema,
  RunnerHeartbeatMessageSchema,
  RunnerKillMessageSchema,
  RunnerPermissionDecisionMessageSchema,
  RunnerPermissionRequestMessageSchema,
  RunnerProtocolErrorMessageSchema,
  RunnerRegisterMessageSchema,
  RunnerResultMessageSchema,
  RunnerRevokedMessageSchema,
  RunnerToServerMessageSchema,
  type AgentProfileCard,
  type RunnerDispatchMessage,
  type RunnerPermissionRequest,
  type RunnerResultMessage,
  type RunnerToServerMessage,
  normalizeRunnerArtifactPath,
  type ServerToRunnerMessage,
  type WorkerRuntimeEvent,
} from '@ailora/protocol';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import {
  appendAuditLog,
  getRunnerDeviceById,
  listRunnerDevices,
  parseRunnerProfiles,
  updateRunnerDevicePresence,
} from '../db/index.js';

export interface RunnerConnectionSink {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface RunnerDispatchInput {
  readonly runId: string;
  readonly dispatchId?: string | undefined;
  readonly profileId: string;
  readonly title: string;
  readonly intent: string;
  readonly acceptanceCriteria: readonly string[];
  readonly timeoutMs: number;
  readonly maxCostUsd?: number | undefined;
  readonly briefVersion?: number | undefined;
  readonly workspace?: string | undefined;
  readonly repairIdempotencyKey?: string | undefined;
}

export interface RunnerStagedArtifact {
  readonly path: string;
  readonly title: string;
  readonly artifactKind:
    'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
  readonly mimeType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly stagingRelPath: string;
  readonly absolutePath: string;
}

export type RunnerDispatchOutcome =
  | {
      readonly kind: 'permission_request';
      readonly dispatchId: string;
      readonly request: RunnerPermissionRequest;
    }
  | {
      readonly kind: 'completed';
      readonly dispatchId: string;
      readonly summary: string;
      readonly artifacts: readonly RunnerStagedArtifact[];
    }
  | {
      readonly kind: 'failed';
      readonly dispatchId: string;
      readonly code: string;
      readonly message: string;
      readonly artifacts: readonly RunnerStagedArtifact[];
    }
  | {
      readonly kind: 'cancelled';
      readonly dispatchId: string;
      readonly reason?: string | undefined;
      readonly artifacts: readonly RunnerStagedArtifact[];
    };

export interface RunnerDispatchOptions {
  readonly onEvent?: ((event: WorkerRuntimeEvent) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Immutable owner identity of a live dispatch with a pending permission request. */
export interface RunnerPendingPermissionOwner {
  readonly deviceId: string;
  readonly profileId: string;
  readonly workspace?: string | undefined;
}

interface ConnectionState {
  readonly deviceId: string;
  readonly connectionId: string;
  readonly sink: RunnerConnectionSink;
  registered: boolean;
  lastSeenMs: number;
  frameWindowStartMs: number;
  frameCount: number;
  closed: boolean;
}

interface ActiveDispatch {
  readonly dispatchId: string;
  readonly deviceId: string;
  readonly runId: string;
  readonly message: RunnerDispatchMessage;
  state: 'dispatched' | 'acked' | 'permission_pending';
  readonly uploads: Map<string, RunnerStagedArtifact>;
  totalUploadBytes: number;
  pendingPermission: RunnerPermissionRequest | null;
  readonly pendingPermissionQueue: RunnerPermissionRequest[];
  readonly pendingDecisions: Map<string, ServerToRunnerMessage>;
  readonly seenPermissions: Set<string>;
  readonly queuedOutcomes: RunnerDispatchOutcome[];
  readonly waiters: Array<(outcome: RunnerDispatchOutcome) => void>;
  readonly terminalWaiters: Array<(outcome: RunnerDispatchOutcome) => void>;
  readonly timeoutTimer: NodeJS.Timeout;
  graceTimer: NodeJS.Timeout | null;
  readonly abortCleanup: (() => void) | null;
  readonly onEvent?: ((event: WorkerRuntimeEvent) => void) | undefined;
}

export interface RunnerRegistryOptions {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly reconnectGraceMs?: number | undefined;
  readonly maxFrameBytes?: number | undefined;
  readonly heartbeatTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly onDispatchEvent?:
    | ((input: {
        readonly deviceId: string;
        readonly dispatchId: string;
        readonly runId: string;
        readonly event: WorkerRuntimeEvent;
      }) => void)
    | undefined;
}

export interface RunnerConnectionHandle {
  readonly deviceId: string;
  readonly connectionId: string;
  handleMessage(raw: string): void;
  detach(): void;
}

const MAX_FRAMES_PER_SECOND = 240;

/** Runner-supplied profiles are untrusted non-authoritative hints; strip server-only fields. */
function sanitizeRunnerProfile(profile: AgentProfileCard): AgentProfileCard {
  return {
    id: profile.id,
    display_name: profile.display_name,
    runtime_kind: profile.runtime_kind,
    capabilities: [...profile.capabilities],
    tool_families: [...profile.tool_families],
    workspace_requirements: [...profile.workspace_requirements],
    online: profile.online,
    local_only: profile.local_only,
    allowed_workspaces: [...profile.allowed_workspaces],
    ...(profile.default_workspace !== undefined
      ? { default_workspace: profile.default_workspace }
      : {}),
    ...(profile.version !== undefined ? { version: profile.version } : {}),
    ...(profile.health !== undefined ? { health: profile.health } : {}),
  };
}

/** Rejects symlinks anywhere along a destination path under the per-run staging root. */
function assertNoSymlinkPath(rootDir: string, absPath: string): void {
  const rootResolved = resolve(rootDir);
  const target = resolve(absPath);
  if (target !== rootResolved && !target.startsWith(`${rootResolved}${sep}`)) {
    throw new AiloraError('ERR_RUNNER_ARTIFACT_PATH', 'Artifact path escapes staging root');
  }
  let current = rootResolved;
  const relative = target.slice(rootResolved.length).replace(/^[\\/]+/, '');
  for (const segment of relative.split(/[\\/]+/)) {
    if (!segment) continue;
    current = resolve(current, segment);
    // lstat directly: existsSync follows dangling symlinks and would skip them.
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new AiloraError('ERR_RUNNER_ARTIFACT_PATH', 'Unable to inspect artifact staging path');
    }
    if (stat.isSymbolicLink()) {
      throw new AiloraError('ERR_RUNNER_ARTIFACT_PATH', 'Artifact path crosses a symlink');
    }
  }
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export { normalizeRunnerArtifactPath };

function safeDispatchSegment(dispatchId: string): string {
  const cleaned = dispatchId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || 'dispatch';
}

function decodeArtifactData(artifact: {
  readonly size: number;
  readonly sha256: string;
  readonly data_b64: string;
}): Buffer {
  if (artifact.size < 0 || artifact.size > RUNNER_MAX_ARTIFACT_BYTES) {
    throw new AiloraError('ERR_VALIDATION', 'Runner artifact exceeds per-file size limit');
  }
  const b64 = artifact.data_b64;
  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    throw new AiloraError('ERR_VALIDATION', 'Runner artifact base64 payload is malformed');
  }
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.byteLength !== artifact.size) {
    throw new AiloraError('ERR_VALIDATION', 'Runner artifact size mismatch');
  }
  if (sha256Hex(bytes) !== artifact.sha256) {
    throw new AiloraError('ERR_VALIDATION', 'Runner artifact SHA-256 mismatch');
  }
  return bytes;
}

/**
 * ADR-0071 outbound runner state: online connections, profile/workspace inventory,
 * idempotent dispatch, reconnect grace, permission callback bridge, bounded artifact
 * staging and immediate revocation.
 */
export class RunnerRegistry {
  private readonly db: DatabaseSync;
  private readonly dataDir: string;
  private readonly reconnectGraceMs: number;
  private readonly maxFrameBytes: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly now: () => number;
  private readonly onDispatchEvent: RunnerRegistryOptions['onDispatchEvent'];
  private readonly connections = new Map<string, ConnectionState>();
  private readonly active = new Map<string, ActiveDispatch>();
  private readonly completedCache = new Map<string, RunnerDispatchOutcome>();
  private readonly pendingControlFrames = new Map<string, ServerToRunnerMessage[]>();
  private readonly heartbeatSweepTimer: NodeJS.Timeout;
  private connectionSeq = 0;

  constructor(options: RunnerRegistryOptions) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.reconnectGraceMs = Math.max(0, options.reconnectGraceMs ?? 10_000);
    this.maxFrameBytes = options.maxFrameBytes ?? RUNNER_MAX_FRAME_BYTES;
    this.heartbeatTimeoutMs = Math.max(
      100,
      options.heartbeatTimeoutMs ?? RUNNER_HEARTBEAT_TIMEOUT_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.onDispatchEvent = options.onDispatchEvent;
    const sweepMs = Math.max(100, Math.min(5_000, Math.floor(this.heartbeatTimeoutMs / 3)));
    this.heartbeatSweepTimer = setInterval(() => {
      this.sweepHeartbeatTimeouts();
    }, sweepMs);
    this.heartbeatSweepTimer.unref?.();
  }

  isOnline(deviceId: string): boolean {
    const conn = this.connections.get(deviceId);
    return Boolean(conn && conn.registered && !conn.closed);
  }

  onlineDeviceIds(): string[] {
    return [...this.connections.values()]
      .filter((conn) => conn.registered && !conn.closed)
      .map((conn) => conn.deviceId);
  }

  listChoices(): Array<{
    readonly deviceId: string;
    readonly deviceName: string;
    readonly online: boolean;
    readonly profile: AgentProfileCard;
    readonly allowedWorkspaces: readonly string[];
  }> {
    const online = new Set(this.onlineDeviceIds());
    const out: Array<{
      readonly deviceId: string;
      readonly deviceName: string;
      readonly online: boolean;
      readonly profile: AgentProfileCard;
      readonly allowedWorkspaces: readonly string[];
    }> = [];
    for (const device of listRunnerDevices(this.db)) {
      if (device.revoked_at) continue;
      for (const profile of device.profiles) {
        if (profile.runtime_kind !== 'acp') continue;
        out.push({
          deviceId: device.id,
          deviceName: device.display_name,
          online: online.has(device.id),
          profile: {
            ...profile,
            runner_device_id: device.id,
            runner_device_name: device.display_name,
            online: online.has(device.id) && profile.online,
            health: online.has(device.id) ? (profile.health ?? 'online') : 'offline',
            allowed_workspaces: device.allowed_workspaces,
          },
          allowedWorkspaces: device.allowed_workspaces,
        });
      }
    }
    return out;
  }

  listProfiles(): AgentProfileCard[] {
    const online = new Set(this.onlineDeviceIds());
    const profiles: AgentProfileCard[] = [];
    for (const device of listRunnerDevices(this.db)) {
      if (device.revoked_at) continue;
      for (const profile of device.profiles) {
        if (profile.runtime_kind !== 'acp') continue;
        const isOnline = online.has(device.id);
        profiles.push({
          ...profile,
          runner_device_id: device.id,
          runner_device_name: device.display_name,
          online: isOnline && profile.online,
          health: isOnline ? (profile.health ?? 'online') : 'offline',
          allowed_workspaces: device.allowed_workspaces,
        });
      }
    }
    return profiles;
  }

  attachConnection(deviceId: string, sink: RunnerConnectionSink): RunnerConnectionHandle {
    const device = getRunnerDeviceById(this.db, deviceId);
    if (!device || device.revoked_at) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Runner device is revoked or unknown');
    }
    const existing = this.connections.get(deviceId);
    if (existing && !existing.closed) {
      existing.closed = true;
      this.connections.delete(deviceId);
      try {
        existing.sink.close(4001, 'replaced');
      } catch {
        // Best-effort close of superseded connection.
      }
      for (const entry of this.active.values()) {
        if (entry.deviceId === deviceId) this.scheduleReconnectGrace(entry);
      }
    }
    this.connectionSeq += 1;
    const connectionId = `rc_${this.connectionSeq}`;
    const state: ConnectionState = {
      deviceId,
      connectionId,
      sink,
      registered: false,
      lastSeenMs: this.now(),
      frameWindowStartMs: this.now(),
      frameCount: 0,
      closed: false,
    };
    this.connections.set(deviceId, state);
    return {
      deviceId,
      connectionId,
      handleMessage: (raw) => this.handleMessage(deviceId, connectionId, raw),
      detach: () => this.detachConnection(deviceId, connectionId),
    };
  }

  private getActiveConnection(deviceId: string): ConnectionState | null {
    const conn = this.connections.get(deviceId);
    return conn && !conn.closed ? conn : null;
  }

  private send(deviceId: string, message: ServerToRunnerMessage): boolean {
    const conn = this.getActiveConnection(deviceId);
    if (!conn) return false;
    try {
      conn.sink.send(JSON.stringify(message));
      return true;
    } catch {
      this.detachConnection(deviceId, conn.connectionId);
      return false;
    }
  }

  private controlKey(message: ServerToRunnerMessage): string | null {
    if (message.type === 'kill' || message.type === 'cancel') {
      return `${message.type}:${message.dispatch_id}`;
    }
    return null;
  }

  private queueControlFrame(deviceId: string, message: ServerToRunnerMessage): void {
    if (message.type !== 'kill' && message.type !== 'cancel') return;
    const key = this.controlKey(message);
    const existing = this.pendingControlFrames.get(deviceId) ?? [];
    const filtered = existing.filter((frame) => this.controlKey(frame) !== key);
    filtered.push(message);
    this.pendingControlFrames.set(deviceId, filtered.slice(-64));
  }

  private sendOrQueueControl(deviceId: string, message: ServerToRunnerMessage): boolean {
    const sent = this.send(deviceId, message);
    if (!sent) this.queueControlFrame(deviceId, message);
    return sent;
  }

  private flushPendingControlFrames(deviceId: string): void {
    const pending = this.pendingControlFrames.get(deviceId);
    if (!pending || pending.length === 0) return;
    const remaining: ServerToRunnerMessage[] = [];
    for (const frame of pending) {
      if (!this.send(deviceId, frame)) remaining.push(frame);
    }
    if (remaining.length > 0) this.pendingControlFrames.set(deviceId, remaining);
    else this.pendingControlFrames.delete(deviceId);
  }

  private reconcileActiveDispatches(deviceId: string, reportedIds: readonly string[]): void {
    if (reportedIds.length === 0) return;
    const activeForDevice = new Set(
      [...this.active.values()]
        .filter((entry) => entry.deviceId === deviceId)
        .map((entry) => entry.dispatchId),
    );
    for (const dispatchId of reportedIds) {
      if (activeForDevice.has(dispatchId)) continue;
      this.sendOrQueueControl(
        deviceId,
        RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          reason: 'unknown_dispatch',
        }),
      );
    }
  }

  private detachConnection(deviceId: string, connectionId: string): void {
    const conn = this.connections.get(deviceId);
    if (!conn || conn.connectionId !== connectionId || conn.closed) return;
    conn.closed = true;
    this.connections.delete(deviceId);
    for (const entry of this.active.values()) {
      if (entry.deviceId === deviceId) this.scheduleReconnectGrace(entry);
    }
  }

  private scheduleReconnectGrace(entry: ActiveDispatch): void {
    if (entry.graceTimer) return;
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      if (!this.active.has(entry.dispatchId)) return;
      if (this.isOnline(entry.deviceId)) return;
      this.queueControlFrame(
        entry.deviceId,
        RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: entry.dispatchId,
          reason: 'runner_disconnected',
        }),
      );
      this.failEntry(entry, {
        kind: 'failed',
        dispatchId: entry.dispatchId,
        code: 'ERR_RUNNER_DISCONNECTED',
        message: 'Runner disconnected before the dispatch completed',
        artifacts: [],
      });
    }, this.reconnectGraceMs);
    entry.graceTimer.unref?.();
  }

  private handleMessage(deviceId: string, connectionId: string, raw: string): void {
    const conn = this.connections.get(deviceId);
    if (!conn || conn.connectionId !== connectionId || conn.closed) return;
    const nowMs = this.now();
    if (nowMs - conn.frameWindowStartMs >= 1000) {
      conn.frameWindowStartMs = nowMs;
      conn.frameCount = 0;
    }
    conn.frameCount += 1;
    if (conn.frameCount > MAX_FRAMES_PER_SECOND) {
      this.sendProtocolError(deviceId, 'ERR_RATE_LIMITED', 'Too many runner frames in one second');
      conn.closed = true;
      this.connections.delete(deviceId);
      try {
        conn.sink.close(4008, 'rate_limited');
      } catch {
        // ignore
      }
      for (const entry of this.active.values()) {
        if (entry.deviceId === deviceId) this.scheduleReconnectGrace(entry);
      }
      return;
    }
    if (Buffer.byteLength(raw, 'utf8') > this.maxFrameBytes) {
      this.sendProtocolError(deviceId, 'ERR_FRAME_TOO_LARGE', 'Runner frame exceeds limit');
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.sendProtocolError(deviceId, 'ERR_PROTOCOL', 'Malformed JSON frame');
      return;
    }
    const parsed = RunnerToServerMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.sendProtocolError(deviceId, 'ERR_PROTOCOL', 'Invalid runner protocol frame');
      return;
    }
    conn.lastSeenMs = nowMs;
    try {
      this.routeMessage(conn, parsed.data);
    } catch (err) {
      const code = err instanceof AiloraError ? err.code : 'ERR_PROTOCOL';
      const message = err instanceof Error ? err.message.slice(0, 500) : 'Runner protocol failure';
      this.sendProtocolError(deviceId, code, message);
    }
  }

  private sendProtocolError(deviceId: string, code: string, message: string): void {
    this.send(deviceId, {
      type: 'protocol_error',
      protocol_version: '1.0',
      code: code.slice(0, 80),
      message: message.slice(0, 1000),
    });
  }

  private routeMessage(conn: ConnectionState, msg: RunnerToServerMessage): void {
    const deviceId = conn.deviceId;
    if (msg.type === 'register') {
      const parsed = RunnerRegisterMessageSchema.parse(msg);
      const profiles = parsed.profiles
        .filter((p) => p.runtime_kind === 'acp')
        .map(sanitizeRunnerProfile);
      updateRunnerDevicePresence(this.db, {
        deviceId,
        profiles,
        allowedWorkspaces: parsed.allowed_workspaces_hint,
        capabilities: parsed.capabilities,
        nowIso: new Date(this.now()).toISOString(),
      });
      conn.registered = true;
      this.send(deviceId, {
        type: 'register_ack',
        protocol_version: '1.0',
        device_id: deviceId,
        server_time: new Date(this.now()).toISOString(),
      });
      this.reconcileActiveDispatches(deviceId, parsed.active_dispatches);
      for (const entry of this.active.values()) {
        if (entry.deviceId !== deviceId) continue;
        if (entry.graceTimer) {
          clearTimeout(entry.graceTimer);
          entry.graceTimer = null;
        }
        this.send(deviceId, entry.message);
        for (const decision of entry.pendingDecisions.values()) {
          this.send(deviceId, decision);
        }
      }
      this.flushPendingControlFrames(deviceId);
      return;
    }
    if (msg.type === 'heartbeat') {
      const heartbeat = RunnerHeartbeatMessageSchema.parse(msg);
      this.reconcileActiveDispatches(deviceId, heartbeat.active_dispatches);
      updateRunnerDevicePresence(this.db, {
        deviceId,
        nowIso: new Date(this.now()).toISOString(),
      });
      this.send(deviceId, {
        type: 'heartbeat_ack',
        protocol_version: '1.0',
        server_time: new Date(this.now()).toISOString(),
      });
      return;
    }
    if (msg.type === 'protocol_error') {
      RunnerProtocolErrorMessageSchema.parse(msg);
      return;
    }
    if (msg.type === 'dispatch_ack') {
      const ack = RunnerDispatchAckMessageSchema.parse(msg);
      const entry = this.active.get(ack.dispatch_id);
      if (!entry || entry.deviceId !== deviceId) return;
      if (!ack.accepted) {
        this.failEntry(entry, {
          kind: 'failed',
          dispatchId: entry.dispatchId,
          code: ack.code ?? 'ERR_RUNNER_REJECTED',
          message: ack.reason ?? 'Runner rejected the dispatch',
          artifacts: [],
        });
        return;
      }
      if (entry.state === 'dispatched') entry.state = 'acked';
      try {
        this.db
          .prepare('UPDATE runs SET runner_device_id = ?, updated_at = ? WHERE id = ?')
          .run(deviceId, new Date(this.now()).toISOString(), entry.runId);
      } catch {
        // Run row may have been deleted during shutdown; dispatch remains tracked.
      }
      return;
    }
    if (msg.type === 'event') {
      const eventMsg = RunnerEventMessageSchema.parse(msg);
      const entry = this.active.get(eventMsg.dispatch_id);
      if (!entry || entry.deviceId !== deviceId) return;
      this.onDispatchEvent?.({
        deviceId,
        dispatchId: entry.dispatchId,
        runId: entry.runId,
        event: eventMsg.event,
      });
      entry.onEvent?.(eventMsg.event);
      return;
    }
    if (msg.type === 'permission_request') {
      const permMsg = RunnerPermissionRequestMessageSchema.parse(msg);
      const entry = this.active.get(permMsg.dispatch_id);
      if (!entry || entry.deviceId !== deviceId) return;
      const request = permMsg.request;
      const pendingDecision = entry.pendingDecisions.get(request.request_id);
      if (pendingDecision) {
        // Reconnect replay of the same permission request: resend the queued user decision that
        // may have failed to send while the socket was down instead of deduping it away.
        this.send(deviceId, pendingDecision);
        return;
      }
      if (entry.seenPermissions.has(request.request_id)) return;
      entry.seenPermissions.add(request.request_id);
      if (!entry.pendingPermission) entry.pendingPermission = request;
      else entry.pendingPermissionQueue.push(request);
      entry.state = 'permission_pending';
      this.deliverOutcome(entry, {
        kind: 'permission_request',
        dispatchId: entry.dispatchId,
        request,
      });
      return;
    }
    if (msg.type === 'artifact_upload') {
      const upload = RunnerArtifactUploadMessageSchema.parse(msg);
      const entry = this.active.get(upload.dispatch_id);
      if (!entry || entry.deviceId !== deviceId) return;
      this.stageArtifact(entry, upload.artifact);
      return;
    }
    if (msg.type === 'result') {
      const result = RunnerResultMessageSchema.parse(msg);
      const entry = this.active.get(result.dispatch_id);
      if (!entry || entry.deviceId !== deviceId) return;
      this.finishFromResult(entry, result);
      return;
    }
  }

  private stageArtifact(
    entry: ActiveDispatch,
    artifact: {
      readonly path: string;
      readonly title?: string | undefined;
      readonly artifact_kind:
        'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
      readonly mime_type: string;
      readonly size: number;
      readonly sha256: string;
      readonly data_b64: string;
    },
  ): void {
    const normalizedPath = normalizeRunnerArtifactPath(artifact.path);
    if (!normalizedPath) {
      this.rejectDispatchForSecurity(
        entry,
        'ERR_RUNNER_ARTIFACT_PATH',
        `Rejected unsafe artifact path "${artifact.path.slice(0, 120)}"`,
      );
      return;
    }
    let bytes: Buffer;
    try {
      bytes = decodeArtifactData(artifact);
    } catch (err) {
      this.rejectDispatchForSecurity(
        entry,
        'ERR_RUNNER_ARTIFACT_INVALID',
        err instanceof Error ? err.message : 'Invalid artifact payload',
      );
      return;
    }
    const existing = entry.uploads.get(normalizedPath);
    if (existing && existing.sha256 === artifact.sha256 && existing.bytes === bytes.byteLength) {
      return; // idempotent replay after reconnect, even when limits are already reached
    }
    if (existing) {
      this.rejectDispatchForSecurity(
        entry,
        'ERR_RUNNER_ARTIFACT_DUPLICATE',
        'Duplicate artifact path with differing content',
      );
      return;
    }
    if (entry.uploads.size >= RUNNER_MAX_ARTIFACTS) {
      this.rejectDispatchForSecurity(entry, 'ERR_RUNNER_ARTIFACT_LIMIT', 'Too many artifacts');
      return;
    }
    if (entry.totalUploadBytes + bytes.byteLength > RUNNER_MAX_TOTAL_ARTIFACT_BYTES) {
      this.rejectDispatchForSecurity(
        entry,
        'ERR_RUNNER_ARTIFACT_LIMIT',
        'Total artifact bytes exceed limit',
      );
      return;
    }
    const stagingRelPath = `tasks/${entry.runId}/incoming/${safeDispatchSegment(entry.dispatchId)}/${normalizedPath}`;
    let resolved: ReturnType<typeof resolveSafeDataPath>;
    try {
      resolved = resolveSafeDataPath(this.dataDir, stagingRelPath);
    } catch {
      this.rejectDispatchForSecurity(entry, 'ERR_RUNNER_ARTIFACT_PATH', 'Unsafe staging path');
      return;
    }
    try {
      assertNoSymlinkPath(this.dataDir, resolved.absPath);
      mkdirSync(dirname(resolved.absPath), { recursive: true });
      assertNoSymlinkPath(this.dataDir, resolved.absPath);
      if (existsSync(resolved.absPath)) {
        const stat = lstatSync(resolved.absPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          this.rejectDispatchForSecurity(
            entry,
            'ERR_RUNNER_ARTIFACT_PATH',
            'Artifact staging target is not a regular file',
          );
          return;
        }
      }
      writeFileSync(resolved.absPath, bytes, { flag: 'wx' });
    } catch (err) {
      if (err instanceof AiloraError) {
        this.rejectDispatchForSecurity(entry, err.code, err.message);
        return;
      }
      if (existsSync(resolved.absPath)) {
        try {
          const stat = lstatSync(resolved.absPath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            this.rejectDispatchForSecurity(
              entry,
              'ERR_RUNNER_ARTIFACT_PATH',
              'Artifact staging target is not a regular file',
            );
            return;
          }
          const prior = readFileSync(resolved.absPath);
          if (prior.byteLength !== bytes.byteLength || sha256Hex(prior) !== artifact.sha256) {
            this.rejectDispatchForSecurity(
              entry,
              'ERR_RUNNER_ARTIFACT_WRITE',
              'Artifact staging file already exists',
            );
            return;
          }
        } catch {
          this.rejectDispatchForSecurity(
            entry,
            'ERR_RUNNER_ARTIFACT_WRITE',
            'Artifact staging file could not be verified',
          );
          return;
        }
      } else {
        this.rejectDispatchForSecurity(
          entry,
          'ERR_RUNNER_ARTIFACT_WRITE',
          'Artifact staging write failed',
        );
        return;
      }
    }
    entry.totalUploadBytes += bytes.byteLength;
    entry.uploads.set(normalizedPath, {
      path: normalizedPath,
      title: (artifact.title ?? normalizedPath.split('/').at(-1) ?? normalizedPath).slice(0, 240),
      artifactKind: artifact.artifact_kind,
      mimeType: artifact.mime_type,
      bytes: bytes.byteLength,
      sha256: artifact.sha256,
      stagingRelPath,
      absolutePath: resolved.absPath,
    });
  }

  private rejectDispatchForSecurity(entry: ActiveDispatch, code: string, message: string): void {
    this.send(entry.deviceId, {
      type: 'kill',
      protocol_version: '1.0',
      dispatch_id: entry.dispatchId,
      reason: 'security_violation',
    });
    appendAuditLog(this.db, {
      actor: 'system:runner-registry',
      plane: 'orchestrator',
      action: 'runner.artifact.rejected',
      targetRef: entry.dispatchId,
      metadata: { run_id: entry.runId, device_id: entry.deviceId, code },
      timestamp: new Date(this.now()).toISOString(),
    });
    this.failEntry(entry, {
      kind: 'failed',
      dispatchId: entry.dispatchId,
      code,
      message,
      artifacts: [],
    });
  }

  private finishFromResult(entry: ActiveDispatch, result: RunnerResultMessage): void {
    const artifacts: RunnerStagedArtifact[] = [];
    const seen = new Set<string>();
    for (const declared of result.artifacts) {
      const normalized = normalizeRunnerArtifactPath(declared.path);
      if (!normalized || seen.has(normalized)) {
        this.rejectDispatchForSecurity(
          entry,
          'ERR_RUNNER_ARTIFACT_INVALID',
          'Runner result declares an invalid or duplicate artifact path',
        );
        return;
      }
      seen.add(normalized);
      const upload = entry.uploads.get(normalized);
      if (
        !upload ||
        upload.sha256 !== declared.sha256 ||
        upload.bytes !== declared.size ||
        upload.mimeType !== declared.mime_type
      ) {
        this.rejectDispatchForSecurity(
          entry,
          'ERR_RUNNER_ARTIFACT_MISMATCH',
          `Runner artifact "${normalized}" is missing or does not match its manifest`,
        );
        return;
      }
      artifacts.push({
        ...upload,
        title: (declared.title ?? upload.title).slice(0, 240),
        artifactKind: declared.artifact_kind,
      });
    }
    if (entry.uploads.size !== seen.size) {
      this.rejectDispatchForSecurity(
        entry,
        'ERR_RUNNER_ARTIFACT_UNDECLARED',
        'Runner uploaded artifacts that were not declared in its result',
      );
      return;
    }
    if (result.status === 'completed') {
      this.completeEntry(entry, {
        kind: 'completed',
        dispatchId: entry.dispatchId,
        summary: result.summary.slice(0, 4000),
        artifacts,
      });
    } else if (result.status === 'cancelled') {
      this.completeEntry(entry, {
        kind: 'cancelled',
        dispatchId: entry.dispatchId,
        reason: result.error_message ?? result.summary,
        artifacts,
      });
    } else {
      this.completeEntry(entry, {
        kind: 'failed',
        dispatchId: entry.dispatchId,
        code: result.error_code ?? 'ERR_RUNNER_FAILED',
        message: result.error_message ?? result.summary ?? 'Runner execution failed',
        artifacts,
      });
    }
  }

  private deliverOutcome(entry: ActiveDispatch, outcome: RunnerDispatchOutcome): void {
    const waiter = entry.waiters.shift();
    if (waiter) waiter(outcome);
    else entry.queuedOutcomes.push(outcome);
  }

  private nextOutcome(entry: ActiveDispatch): Promise<RunnerDispatchOutcome> {
    const queued = entry.queuedOutcomes.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      entry.waiters.push(resolve);
    });
  }

  private clearEntryTimers(entry: ActiveDispatch): void {
    clearTimeout(entry.timeoutTimer);
    if (entry.graceTimer) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
    entry.abortCleanup?.();
  }

  private completeEntry(entry: ActiveDispatch, outcome: RunnerDispatchOutcome): void {
    if (!this.active.has(entry.dispatchId)) return;
    if (outcome.kind !== 'permission_request') entry.queuedOutcomes.length = 0;
    this.clearEntryTimers(entry);
    this.active.delete(entry.dispatchId);
    // Only replayable deterministic success outcomes are cached. Cancelled/failed attempts (for
    // example pause/abort cancellation) must allow a fresh dispatch after resume.
    if (outcome.kind === 'completed') {
      if (this.completedCache.size >= 128) {
        const firstKey = this.completedCache.keys().next().value;
        if (firstKey) this.completedCache.delete(firstKey);
      }
      this.completedCache.set(entry.dispatchId, outcome);
    }
    this.deliverOutcome(entry, outcome);
    for (const waiter of entry.terminalWaiters.splice(0)) waiter(outcome);
  }

  private failEntry(entry: ActiveDispatch, outcome: RunnerDispatchOutcome): void {
    this.completeEntry(entry, outcome);
  }

  /** Deterministic dispatch id ensures permission resume and reconnect reuse the same task. */
  makeDispatchId(input: {
    readonly runId: string;
    readonly briefVersion?: number | undefined;
    readonly repairIdempotencyKey?: string | undefined;
  }): string {
    const material = `${input.runId}:${input.briefVersion ?? 1}:${input.repairIdempotencyKey ?? 'initial'}`;
    const digest = createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 20);
    return `dsp_${digest}`;
  }

  async dispatch(
    deviceId: string,
    input: RunnerDispatchInput,
    options: RunnerDispatchOptions = {},
  ): Promise<RunnerDispatchOutcome> {
    const dispatchId =
      input.dispatchId ??
      this.makeDispatchId({
        runId: input.runId,
        briefVersion: input.briefVersion,
        repairIdempotencyKey: input.repairIdempotencyKey,
      });
    const cached = this.completedCache.get(dispatchId);
    if (cached) return cached;
    const existing = this.active.get(dispatchId);
    if (existing) {
      if (existing.deviceId !== deviceId) {
        throw new AiloraError('ERR_CONFLICT', 'Dispatch id is owned by another runner device');
      }
      // Idempotent duplicate dispatch joins the in-flight task and resolves on its terminal
      // outcome without stealing permission_request outcomes from the primary executor.
      return new Promise<RunnerDispatchOutcome>((resolve) => {
        existing.terminalWaiters.push(resolve);
      });
    }
    if (!this.isOnline(deviceId)) {
      throw new AiloraError('ERR_RUNNER_UNAVAILABLE', 'Runner device is offline');
    }
    const device = getRunnerDeviceById(this.db, deviceId);
    if (!device || device.revoked_at) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Runner device is revoked');
    }
    if (!device.profiles.some((profile) => profile.id === input.profileId)) {
      throw new AiloraError(
        'ERR_RUNNER_PROFILE_UNAVAILABLE',
        `Runner profile "${input.profileId}" is not registered on this device`,
      );
    }
    const timeoutMs = Math.max(1000, Math.min(input.timeoutMs, 3_600_000));
    let message: RunnerDispatchMessage;
    try {
      message = RunnerDispatchMessageSchema.parse({
        type: 'dispatch',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        run_id: input.runId,
        profile_id: input.profileId,
        title: input.title,
        intent: input.intent,
        acceptance_criteria: [...input.acceptanceCriteria],
        timeout_ms: timeoutMs,
        ...(input.maxCostUsd !== undefined ? { max_cost_usd: input.maxCostUsd } : {}),
        ...(input.briefVersion !== undefined ? { brief_version: input.briefVersion } : {}),
        ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
      });
    } catch (err) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid runner dispatch payload', { cause: err });
    }
    const entry = {} as ActiveDispatch;
    const abortHandler = (): void => {
      this.sendOrQueueControl(
        deviceId,
        RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          reason: 'aborted',
        }),
      );
      this.completeEntry(entry, {
        kind: 'cancelled',
        dispatchId,
        reason: 'run_cancelled',
        artifacts: [],
      });
    };
    const timeoutTimer = setTimeout(() => {
      if (!this.active.has(dispatchId)) return;
      this.sendOrQueueControl(
        deviceId,
        RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          reason: 'timeout',
        }),
      );
      this.failEntry(entry, {
        kind: 'failed',
        dispatchId,
        code: 'ERR_TIMEOUT',
        message: 'Runner dispatch timed out',
        artifacts: [],
      });
    }, timeoutMs);
    timeoutTimer.unref?.();
    Object.assign(entry, {
      dispatchId,
      deviceId,
      runId: input.runId,
      message,
      state: 'dispatched' as const,
      uploads: new Map<string, RunnerStagedArtifact>(),
      totalUploadBytes: 0,
      pendingPermission: null,
      pendingPermissionQueue: [],
      pendingDecisions: new Map<string, ServerToRunnerMessage>(),
      seenPermissions: new Set<string>(),
      queuedOutcomes: [],
      waiters: [],
      terminalWaiters: [],
      timeoutTimer,
      graceTimer: null,
      abortCleanup: options.signal
        ? () => options.signal?.removeEventListener('abort', abortHandler)
        : null,
      onEvent: options.onEvent,
    });
    this.active.set(dispatchId, entry);
    if (options.signal) {
      if (options.signal.aborted) abortHandler();
      else options.signal.addEventListener('abort', abortHandler, { once: true });
    }
    const outcomePromise = this.nextOutcome(entry);
    if (!this.active.has(dispatchId)) return outcomePromise;
    if (!this.send(deviceId, message)) {
      this.scheduleReconnectGrace(entry);
    }
    return outcomePromise;
  }

  async resumePermission(
    dispatchId: string,
    decision: 'approved' | 'rejected' | 'changes_requested',
    comment?: string,
    options?: {
      readonly signal?: AbortSignal | undefined;
      readonly decisionSource?: 'user' | 'grant' | undefined;
    },
  ): Promise<RunnerDispatchOutcome> {
    const entry = this.active.get(dispatchId);
    if (!entry) {
      throw new AiloraError(
        'ERR_RUNNER_DISPATCH_MISSING',
        'The runner dispatch is no longer active (disconnected or expired)',
      );
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      this.cancelDispatch(dispatchId, { reason: 'run_cancelled', kill: true });
      return this.nextOutcome(entry);
    }
    const pending = entry.pendingPermission;
    if (pending) {
      const frame = RunnerPermissionDecisionMessageSchema.parse({
        type: 'permission_decision',
        protocol_version: '1.0',
        dispatch_id: dispatchId,
        request_id: pending.request_id,
        decision,
        // Only grant auto-approvals carry the new field; omitting it for user decisions keeps
        // older paired runners (strict schemas without decision_source) working.
        ...(options?.decisionSource === 'grant' ? { decision_source: 'grant' } : {}),
        ...(comment ? { comment: comment.slice(0, 4000) } : {}),
      });
      // Keep the decision until the dispatch terminates so a reconnect replay of the same
      // permission_request still receives it even if this send raced a socket drop.
      entry.pendingDecisions.set(pending.request_id, frame);
      entry.pendingPermission = entry.pendingPermissionQueue.shift() ?? null;
      entry.state = entry.pendingPermission ? 'permission_pending' : 'acked';
      if (!this.send(entry.deviceId, frame)) {
        this.scheduleReconnectGrace(entry);
      }
    }
    if (signal?.aborted) {
      this.cancelDispatch(dispatchId, { reason: 'run_cancelled', kill: true });
      return this.nextOutcome(entry);
    }
    const outcomePromise = this.nextOutcome(entry);
    if (!signal) return outcomePromise;
    return await new Promise<RunnerDispatchOutcome>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        cleanup();
        if (this.active.has(dispatchId)) {
          this.cancelDispatch(dispatchId, { reason: 'run_cancelled', kill: true });
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      outcomePromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  }

  pendingPermissionFor(dispatchId: string): RunnerPermissionRequest | null {
    return this.active.get(dispatchId)?.pendingPermission ?? null;
  }

  pendingPermissionOwner(dispatchId: string): RunnerPendingPermissionOwner | null {
    const entry = this.active.get(dispatchId);
    if (!entry || !entry.pendingPermission) return null;
    return {
      deviceId: entry.deviceId,
      profileId: entry.message.profile_id,
      ...(entry.message.workspace !== undefined ? { workspace: entry.message.workspace } : {}),
    };
  }

  cancelDispatch(
    dispatchId: string,
    options: { readonly reason?: string | undefined; readonly kill?: boolean | undefined } = {},
  ): boolean {
    const entry = this.active.get(dispatchId);
    if (!entry) return false;
    entry.queuedOutcomes.length = 0;
    entry.pendingPermission = null;
    entry.pendingPermissionQueue.length = 0;
    const frame: ServerToRunnerMessage = options.kill
      ? RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          ...(options.reason ? { reason: options.reason.slice(0, 500) } : {}),
        })
      : RunnerCancelMessageSchema.parse({
          type: 'cancel',
          protocol_version: '1.0',
          dispatch_id: dispatchId,
          ...(options.reason ? { reason: options.reason.slice(0, 500) } : {}),
        });
    this.sendOrQueueControl(entry.deviceId, frame);
    this.completeEntry(entry, {
      kind: 'cancelled',
      dispatchId,
      reason: options.reason ?? 'cancelled',
      artifacts: [],
    });
    return true;
  }

  cancelRun(runId: string, reason = 'run_cancelled'): boolean {
    let cancelled = false;
    for (const entry of [...this.active.values()]) {
      if (entry.runId !== runId) continue;
      this.sendOrQueueControl(
        entry.deviceId,
        RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: entry.dispatchId,
          reason: reason.slice(0, 500),
        }),
      );
      this.completeEntry(entry, {
        kind: 'cancelled',
        dispatchId: entry.dispatchId,
        reason,
        artifacts: [],
      });
      cancelled = true;
    }
    return cancelled;
  }

  cancelRunsForDevice(deviceId: string, reason: string): number {
    let count = 0;
    for (const entry of [...this.active.values()]) {
      if (entry.deviceId !== deviceId) continue;
      this.sendOrQueueControl(
        deviceId,
        RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: entry.dispatchId,
          reason: reason.slice(0, 500),
        }),
      );
      this.completeEntry(entry, {
        kind: 'cancelled',
        dispatchId: entry.dispatchId,
        reason,
        artifacts: [],
      });
      count += 1;
    }
    return count;
  }

  /**
   * Revocation: notify the runner, close its socket, cancel active dispatches and leave kill
   * frames queued for the device so a runner reconnecting with a stale token is rejected and any
   * still-running local dispatch is terminated on its next valid session or immediately on
   * `revoked` / WS 401/403. Pending control frames are never discarded here.
   */
  revokeDevice(deviceId: string): boolean {
    const conn = this.getActiveConnection(deviceId);
    if (conn) {
      try {
        conn.sink.send(
          JSON.stringify(
            RunnerRevokedMessageSchema.parse({
              type: 'revoked',
              protocol_version: '1.0',
              reason: 'device_revoked',
            }),
          ),
        );
      } catch {
        // Socket may already be dead.
      }
      conn.closed = true;
      this.connections.delete(deviceId);
      try {
        conn.sink.close(4003, 'revoked');
      } catch {
        // Best effort.
      }
    }
    this.cancelRunsForDevice(deviceId, 'runner_revoked');
    return Boolean(conn);
  }

  /**
   * Backup restore / Day-0: sever every live connection AND every device that still owns an
   * active dispatch (including grace-offline devices) or pending kill/cancel control frame.
   */
  revokeAllOnlineDevices(): number {
    const ids = new Set<string>([
      ...this.connections.keys(),
      ...[...this.active.values()].map((entry) => entry.deviceId),
      ...this.pendingControlFrames.keys(),
    ]);
    for (const id of ids) this.revokeDevice(id);
    return ids.size;
  }

  private sweepHeartbeatTimeouts(nowMs: number = this.now()): void {
    for (const conn of [...this.connections.values()]) {
      if (conn.closed || !conn.registered) continue;
      if (nowMs - conn.lastSeenMs <= this.heartbeatTimeoutMs) continue;
      this.expireConnection(conn);
    }
  }

  private expireConnection(conn: ConnectionState): void {
    if (conn.closed) return;
    const deviceId = conn.deviceId;
    conn.closed = true;
    this.connections.delete(deviceId);
    for (const entry of [...this.active.values()]) {
      if (entry.deviceId !== deviceId) continue;
      this.queueControlFrame(
        deviceId,
        RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: entry.dispatchId,
          reason: 'heartbeat_timeout',
        }),
      );
      this.failEntry(entry, {
        kind: 'failed',
        dispatchId: entry.dispatchId,
        code: 'ERR_RUNNER_DISCONNECTED',
        message: 'Runner heartbeat timed out',
        artifacts: [],
      });
    }
    try {
      conn.sink.close(4408, 'heartbeat_timeout');
    } catch {
      // ignore
    }
  }

  /**
   * Graceful shutdown: send kill to every active dispatch, allow a short flush window, then
   * close sockets and fail remaining dispatches fail-closed.
   */
  async shutdown(graceMs = 100): Promise<void> {
    clearInterval(this.heartbeatSweepTimer);
    for (const entry of [...this.active.values()]) {
      this.sendOrQueueControl(
        entry.deviceId,
        RunnerKillMessageSchema.parse({
          type: 'kill',
          protocol_version: '1.0',
          dispatch_id: entry.dispatchId,
          reason: 'server_shutdown',
        }),
      );
    }
    if (this.connections.size > 0 && graceMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, graceMs);
        timer.unref?.();
      });
    }
    for (const deviceId of [...this.connections.keys()]) {
      const conn = this.getActiveConnection(deviceId);
      if (!conn) continue;
      conn.closed = true;
      this.connections.delete(deviceId);
      try {
        conn.sink.close(1001, 'server_shutdown');
      } catch {
        // ignore
      }
    }
    for (const entry of [...this.active.values()]) {
      this.completeEntry(entry, {
        kind: 'failed',
        dispatchId: entry.dispatchId,
        code: 'ERR_RUNNER_DISCONNECTED',
        message: 'Server shut down during runner dispatch',
        artifacts: [],
      });
    }
  }

  getConnectionCount(): number {
    return this.connections.size;
  }

  getActiveDispatchCount(): number {
    return this.active.size;
  }
}

export { parseRunnerProfiles };

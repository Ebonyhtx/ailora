import { ResumableStreamAssembler, SyncCursorTracker, type StreamSnapshot } from './core/index.js';
import {
  WS_CLIENT_PING_INTERVAL_MS,
  WS_CLIENT_PONG_TIMEOUT_MS,
  WsServerFrameSchema,
  type ChatStreamCloseReason,
  type EventLogEntry,
  type PresenceState,
  type ProgressState,
  type RunLiveActivity,
  type SystemNotice,
  type TurnErrorState,
  type WsClientFrame,
  type WsServerFrame,
} from '@ailora/protocol';

export type WsConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WsStreamUpdateMeta {
  readonly reason?: ChatStreamCloseReason | undefined;
}

export interface WsMuxOptions {
  readonly pingIntervalMs?: number | undefined;
  readonly pongTimeoutMs?: number | undefined;
}

export type WsInboxUpdatedFrame = Extract<WsServerFrame, { kind: 'inbox.updated' }>;
export type WsSubagentStatusFrame = Extract<WsServerFrame, { kind: 'subagent.status' }>;
export type WsSubagentMessageFrame = Extract<WsServerFrame, { kind: 'subagent.message' }>;

export interface WsMuxCallbacks {
  onStatus(status: WsConnectionStatus): void;
  onEvent(event: EventLogEntry): void;
  onPresence(state: PresenceState): void;
  onProgress?(state: ProgressState): void;
  onRunActivity?(activity: RunLiveActivity): void;
  onInboxUpdated?(frame: WsInboxUpdatedFrame): void;
  onSubagentStatus?(frame: WsSubagentStatusFrame): void;
  onSubagentMessage?(frame: WsSubagentMessageFrame): void;
  onStreamUpdate(stream: StreamSnapshot, meta?: WsStreamUpdateMeta): void;
  onTurnError?(event: {
    readonly threadId: string;
    readonly streamId: string;
    readonly error: TurnErrorState;
  }): void;
  onSystemNotice?(event: { readonly threadId: string; readonly notice: SystemNotice }): void;
  onCursorExpired(): void;
  onAuthRequired(): void;
}

/**
 * Multi-tab WebSocket multiplexer backed by `SharedWorker('/ws-worker.js')` when available,
 * falling back cleanly to a single-tab direct ticketed WebSocket with application-level
 * ping/pong liveness detection and foreground resume probing (ADR-0122).
 */
export class AiloraWsMultiplexer {
  readonly cursor = new SyncCursorTracker(0);
  readonly streams = new ResumableStreamAssembler();

  private readonly callbacks: WsMuxCallbacks;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private worker: SharedWorker | null = null;
  private workerPort: MessagePort | null = null;
  private workerFallbackTimer: number | null = null;
  private directSocket: WebSocket | null = null;
  private directReconnectTimer: number | null = null;
  private directPingTimer: number | null = null;
  private directPongTimer: number | null = null;
  private directConnecting = false;
  private directStopped = false;
  private directAttempt = 0;
  private gapRecovery: Promise<void> | null = null;
  private gapTargetSeq = 0;

  constructor(callbacks: WsMuxCallbacks, options?: WsMuxOptions) {
    this.callbacks = callbacks;
    this.pingIntervalMs = options?.pingIntervalMs ?? WS_CLIENT_PING_INTERVAL_MS;
    this.pongTimeoutMs = options?.pongTimeoutMs ?? WS_CLIENT_PONG_TIMEOUT_MS;
  }

  connect(sinceSeq: number): void {
    this.cursor.reset(sinceSeq);
    this.directStopped = false;

    if (typeof SharedWorker === 'function') {
      try {
        const worker = new SharedWorker('/ws-worker.js', { name: 'ailora-ws-mux' });
        const port = worker.port;
        this.worker = worker;
        this.workerPort = port;
        worker.onerror = () => {
          this.fallbackToDirectSocket();
        };
        this.workerFallbackTimer = window.setTimeout(() => {
          this.fallbackToDirectSocket();
        }, 2500);
        port.onmessage = (evt: MessageEvent) => {
          this.handleMuxEnvelope(evt.data);
        };
        port.start();
        port.postMessage({ type: 'connect', sinceSeq: this.cursor.currentSeq });
        return;
      } catch {
        this.worker = null;
        this.workerPort = null;
      }
    }

    void this.openDirectSocket();
  }

  private clearWorkerFallbackTimer(): void {
    if (this.workerFallbackTimer !== null) {
      window.clearTimeout(this.workerFallbackTimer);
      this.workerFallbackTimer = null;
    }
  }

  private fallbackToDirectSocket(): void {
    this.clearWorkerFallbackTimer();
    if (this.directStopped) return;
    if (this.workerPort) {
      try {
        this.workerPort.postMessage({ type: 'detach' });
        this.workerPort.close();
      } catch {
        // Ignore already-closed worker port
      }
      this.workerPort = null;
    }
    this.worker = null;
    if (!this.directSocket) {
      void this.openDirectSocket();
    }
  }

  updateSinceSeq(seq: number): void {
    this.cursor.reset(seq);
    if (this.workerPort) {
      this.workerPort.postMessage({ type: 'set_since_seq', sinceSeq: seq });
    }
  }

  disconnect(): void {
    this.directStopped = true;
    this.directConnecting = false;
    this.clearWorkerFallbackTimer();
    this.clearDirectHeartbeatTimers();
    if (this.workerPort) {
      try {
        this.workerPort.postMessage({ type: 'detach' });
        this.workerPort.close();
      } catch {
        // Ignore cleanup errors
      }
      this.workerPort = null;
    }
    this.worker = null;
    if (this.directReconnectTimer !== null) {
      window.clearTimeout(this.directReconnectTimer);
      this.directReconnectTimer = null;
    }
    if (this.directSocket) {
      const closing = this.directSocket;
      this.directSocket = null;
      try {
        closing.close();
      } catch {
        // Ignore already-closed sockets
      }
    }
    this.callbacks.onStatus('disconnected');
  }

  /**
   * Probes an open socket immediately (arming the pong liveness watchdog) or reconnects right
   * away if the socket is closed/half-open. Designed for `visibilitychange` / `pageshow` resume.
   */
  checkConnection(): void {
    if (this.directStopped) return;
    if (this.workerPort) {
      try {
        this.workerPort.postMessage({
          type: 'check_connection',
          sinceSeq: this.cursor.currentSeq,
        });
      } catch {
        this.fallbackToDirectSocket();
      }
      return;
    }
    const ws = this.directSocket;
    if (!ws || ws.readyState !== 1) {
      if (!this.directConnecting) {
        this.reconnectNow();
      }
      return;
    }
    this.sendDirectPing(ws);
  }

  /**
   * Forces an immediate zero-backoff reconnect (e.g. after `online` recovery or user action).
   */
  reconnectNow(): void {
    if (this.directStopped) return;
    this.directAttempt = 0;
    if (this.workerPort) {
      try {
        this.workerPort.postMessage({
          type: 'reconnect',
          sinceSeq: this.cursor.currentSeq,
        });
      } catch {
        this.fallbackToDirectSocket();
      }
      return;
    }
    this.forceReconnectDirectSocket();
  }

  private handleMuxEnvelope(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;
    if (msg.type === 'ws_status' && typeof msg.status === 'string') {
      if (msg.status === 'connected') {
        this.clearWorkerFallbackTimer();
      }
      this.callbacks.onStatus(msg.status as WsConnectionStatus);
      return;
    }
    if (msg.type === 'auth_required') {
      this.fallbackToDirectSocket();
      return;
    }
    if (msg.type === 'cursor_expired') {
      this.callbacks.onCursorExpired();
      return;
    }
    if (msg.type === 'gap_hint') {
      void this.recoverGap();
      return;
    }
    if (msg.type === 'ws_frame') {
      this.handleWsFrame(msg.frame);
    }
  }

  private handleWsFrame(rawFrame: unknown): void {
    const parsed = WsServerFrameSchema.safeParse(rawFrame);
    if (!parsed.success) return;
    const frame: WsServerFrame = parsed.data;

    if (frame.kind === 'event') {
      const applied = this.cursor.applyBatch([frame.event]);
      for (const evt of applied.accepted) {
        this.callbacks.onEvent(evt);
      }
      if (applied.gapDetected) {
        this.gapTargetSeq = Math.max(this.gapTargetSeq, frame.event.seq);
        void this.recoverGap();
      }
      return;
    }

    if (frame.kind === 'presence.state') {
      this.callbacks.onPresence(frame.state);
      return;
    }

    if (frame.kind === 'progress.state') {
      this.callbacks.onProgress?.(frame.state);
      return;
    }

    if (frame.kind === 'run.activity') {
      this.callbacks.onRunActivity?.(frame.activity);
      return;
    }

    if (frame.kind === 'inbox.updated') {
      this.callbacks.onInboxUpdated?.(frame);
      return;
    }

    if (frame.kind === 'subagent.status') {
      this.callbacks.onSubagentStatus?.(frame);
      return;
    }

    if (frame.kind === 'subagent.message') {
      this.callbacks.onSubagentMessage?.(frame);
      return;
    }

    if (frame.kind === 'chat.delta') {
      let assembled = this.streams.push({
        streamId: frame.stream_id,
        threadId: frame.thread_id,
        chunkSeq: frame.chunk_seq,
        text: frame.text,
        done: frame.done,
      });
      if (frame.done && assembled.status === 'streaming') {
        assembled = this.streams.markStopped(frame.stream_id) ?? assembled;
      }
      this.callbacks.onStreamUpdate(assembled, frame.reason ? { reason: frame.reason } : undefined);
      return;
    }

    if (frame.kind === 'chat.error') {
      this.streams.markStopped(frame.stream_id);
      this.callbacks.onTurnError?.({
        threadId: frame.thread_id,
        streamId: frame.stream_id,
        error: frame.error,
      });
      return;
    }

    if (frame.kind === 'system.notice') {
      this.callbacks.onSystemNotice?.({
        threadId: frame.thread_id,
        notice: {
          notice: frame.notice,
          ...(frame.run_titles ? { run_titles: frame.run_titles } : {}),
          ...(frame.run_id ? { run_id: frame.run_id } : {}),
          ...(frame.run_kind ? { run_kind: frame.run_kind } : {}),
        },
      });
    }
  }

  /**
   * Self-heal a cursor gap (e.g. a SharedWorker already opened the socket with a newer cursor
   * than a freshly mounted tab) by replaying the retained event_log range over HTTP before
   * resuming live WS frames. Without this a single missed seq would permanently stall UI sync.
   */
  private recoverGap(): Promise<void> {
    if (this.gapRecovery) return this.gapRecovery;
    this.gapRecovery = (async () => {
      try {
        for (let pass = 0; pass < 20; pass += 1) {
          if (this.directStopped) return;
          const sinceSeq = this.cursor.currentSeq;
          const res = await fetch(
            `/api/sync/events?since_seq=${encodeURIComponent(String(sinceSeq))}`,
            {
              credentials: 'include',
              headers: { 'x-ailora-client': 'web-pwa' },
            },
          );
          if (this.directStopped || !res.ok) return;
          const payload = (await res.json()) as {
            items?: unknown;
            next_seq?: unknown;
          };
          if (this.directStopped) return;
          const items = Array.isArray(payload.items) ? (payload.items as EventLogEntry[]) : [];
          if (items.length === 0) return;
          const applied = this.cursor.applyBatch(items);
          for (const evt of applied.accepted) {
            this.callbacks.onEvent(evt);
          }
          if (applied.gapDetected || this.cursor.currentSeq <= sinceSeq) return;
          const nextSeq =
            typeof payload.next_seq === 'number' && Number.isFinite(payload.next_seq)
              ? payload.next_seq
              : this.cursor.currentSeq;
          // `/api/sync/events` caps each page at 200 rows: keep paging while a full page keeps
          // advancing the cursor (or while a live frame has already advertised a newer target),
          // and stop once we caught up to both next_seq and the highest observed gap frame.
          if (
            items.length < 200 &&
            this.cursor.currentSeq >= nextSeq &&
            this.cursor.currentSeq >= this.gapTargetSeq
          ) {
            this.gapTargetSeq = 0;
            return;
          }
        }
      } catch {
        // The next live WS frame or reconnect hint will retry the HTTP catch-up.
      }
    })().finally(() => {
      this.gapRecovery = null;
    });
    return this.gapRecovery;
  }

  private clearDirectHeartbeatTimers(): void {
    if (this.directPingTimer !== null) {
      window.clearInterval(this.directPingTimer);
      this.directPingTimer = null;
    }
    if (this.directPongTimer !== null) {
      window.clearTimeout(this.directPongTimer);
      this.directPongTimer = null;
    }
  }

  private noteDirectSocketActivity(): void {
    if (this.directPongTimer !== null) {
      window.clearTimeout(this.directPongTimer);
      this.directPongTimer = null;
    }
  }

  private sendDirectPing(ws: WebSocket): void {
    if (this.directStopped || this.directSocket !== ws || ws.readyState !== 1) return;
    const pingFrame: WsClientFrame = { type: 'ping', ts: Date.now() };
    try {
      ws.send(JSON.stringify(pingFrame));
    } catch {
      this.forceReconnectDirectSocket();
      return;
    }
    if (this.directPongTimer === null) {
      this.directPongTimer = window.setTimeout(() => {
        this.directPongTimer = null;
        if (this.directStopped || this.directSocket !== ws) return;
        this.forceReconnectDirectSocket();
      }, this.pongTimeoutMs);
    }
  }

  private startDirectHeartbeat(ws: WebSocket): void {
    this.clearDirectHeartbeatTimers();
    this.directPingTimer = window.setInterval(() => {
      this.sendDirectPing(ws);
    }, this.pingIntervalMs);
  }

  private forceReconnectDirectSocket(): void {
    this.clearDirectHeartbeatTimers();
    if (this.directReconnectTimer !== null) {
      window.clearTimeout(this.directReconnectTimer);
      this.directReconnectTimer = null;
    }
    const prev = this.directSocket;
    this.directSocket = null;
    this.directConnecting = false;
    if (prev) {
      try {
        prev.close();
      } catch {
        // Ignore already-closed sockets
      }
    }
    if (!this.directStopped) {
      void this.openDirectSocket();
    }
  }

  private async openDirectSocket(): Promise<void> {
    if (this.directStopped || this.directConnecting || typeof WebSocket !== 'function') return;
    this.directConnecting = true;
    this.callbacks.onStatus('connecting');

    try {
      const res = await fetch('/api/ws-ticket', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (this.directStopped) {
        this.directConnecting = false;
        return;
      }
      if (res.status === 401 || res.status === 403) {
        this.directConnecting = false;
        this.callbacks.onAuthRequired();
        this.callbacks.onStatus('disconnected');
        return;
      }
      if (!res.ok) {
        this.directConnecting = false;
        this.scheduleDirectReconnect();
        return;
      }
      const data = (await res.json()) as { ticket?: string };
      if (this.directStopped) {
        this.directConnecting = false;
        return;
      }
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws?since_seq=${this.cursor.currentSeq}&ticket=${encodeURIComponent(data.ticket ?? '')}`;
      const ws = new WebSocket(url);
      this.directSocket = ws;
      this.directConnecting = false;

      ws.onopen = () => {
        if (this.directSocket !== ws || this.directStopped) return;
        this.directAttempt = 0;
        this.startDirectHeartbeat(ws);
        this.callbacks.onStatus('connected');
      };

      ws.onmessage = (evt) => {
        if (this.directSocket !== ws) return;
        this.noteDirectSocketActivity();
        try {
          this.handleWsFrame(JSON.parse(String(evt.data)));
        } catch {
          // Ignore invalid JSON frames
        }
      };

      ws.onerror = () => {
        if (this.directSocket !== ws) return;
        if (ws.readyState === 1) {
          try {
            ws.close();
          } catch {
            // Ignore close errors
          }
        }
      };

      ws.onclose = (evt) => {
        if (this.directSocket !== ws) return;
        this.directSocket = null;
        this.clearDirectHeartbeatTimers();
        if (evt.code === 4410) {
          this.callbacks.onCursorExpired();
        }
        if (!this.directStopped) {
          this.scheduleDirectReconnect();
        }
      };
    } catch {
      this.directConnecting = false;
      this.scheduleDirectReconnect();
    }
  }

  private scheduleDirectReconnect(): void {
    if (this.directStopped || this.directReconnectTimer !== null) return;
    const delay = Math.min(30_000, 600 * Math.pow(2, this.directAttempt)) + Math.random() * 400;
    this.directAttempt = Math.min(this.directAttempt + 1, 6);
    this.callbacks.onStatus('reconnecting');
    this.directReconnectTimer = window.setTimeout(() => {
      this.directReconnectTimer = null;
      void this.openDirectSocket();
    }, delay);
  }
}

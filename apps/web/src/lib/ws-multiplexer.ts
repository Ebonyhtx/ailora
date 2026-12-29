import { ResumableStreamAssembler, SyncCursorTracker, type StreamSnapshot } from './core/index.js';
import {
  WsServerFrameSchema,
  type EventLogEntry,
  type PresenceState,
  type ProgressState,
  type RunLiveActivity,
  type SystemNotice,
  type TurnErrorState,
  type WsServerFrame,
} from '@ailora/protocol';

export type WsConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface WsMuxCallbacks {
  onStatus(status: WsConnectionStatus): void;
  onEvent(event: EventLogEntry): void;
  onPresence(state: PresenceState): void;
  onProgress?(state: ProgressState): void;
  onRunActivity?(activity: RunLiveActivity): void;
  onStreamUpdate(stream: StreamSnapshot): void;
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
 * falling back cleanly to a single-tab direct ticketed WebSocket.
 */
export class AiloraWsMultiplexer {
  readonly cursor = new SyncCursorTracker(0);
  readonly streams = new ResumableStreamAssembler();

  private readonly callbacks: WsMuxCallbacks;
  private worker: SharedWorker | null = null;
  private workerPort: MessagePort | null = null;
  private workerFallbackTimer: number | null = null;
  private directSocket: WebSocket | null = null;
  private directReconnectTimer: number | null = null;
  private directStopped = false;
  private directAttempt = 0;
  private gapRecovery: Promise<void> | null = null;
  private gapTargetSeq = 0;

  constructor(callbacks: WsMuxCallbacks) {
    this.callbacks = callbacks;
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
    this.clearWorkerFallbackTimer();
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
      this.directSocket.close();
      this.directSocket = null;
    }
    this.callbacks.onStatus('disconnected');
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

    if (frame.kind === 'chat.delta') {
      const assembled = this.streams.push({
        streamId: frame.stream_id,
        threadId: frame.thread_id,
        chunkSeq: frame.chunk_seq,
        text: frame.text,
        done: frame.done,
      });
      this.callbacks.onStreamUpdate(assembled);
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

  private async openDirectSocket(): Promise<void> {
    if (this.directStopped || typeof WebSocket !== 'function') return;
    this.callbacks.onStatus('connecting');

    try {
      const res = await fetch('/api/ws-ticket', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (res.status === 401 || res.status === 403) {
        this.callbacks.onAuthRequired();
        this.callbacks.onStatus('disconnected');
        return;
      }
      if (!res.ok) {
        this.scheduleDirectReconnect();
        return;
      }
      const data = (await res.json()) as { ticket?: string };
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws?since_seq=${this.cursor.currentSeq}&ticket=${encodeURIComponent(data.ticket ?? '')}`;
      const ws = new WebSocket(url);
      this.directSocket = ws;

      ws.onopen = () => {
        this.directAttempt = 0;
        this.callbacks.onStatus('connected');
      };

      ws.onmessage = (evt) => {
        try {
          this.handleWsFrame(JSON.parse(String(evt.data)));
        } catch {
          // Ignore invalid JSON frames
        }
      };

      ws.onclose = (evt) => {
        this.directSocket = null;
        if (evt.code === 4410) {
          this.callbacks.onCursorExpired();
        }
        if (!this.directStopped) {
          this.scheduleDirectReconnect();
        }
      };
    } catch {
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

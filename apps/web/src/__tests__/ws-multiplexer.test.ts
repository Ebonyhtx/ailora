import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WS_CLIENT_PING_INTERVAL_MS,
  WS_CLIENT_PONG_TIMEOUT_MS,
  type EventLogEntry,
} from '@ailora/protocol';
import { AiloraWsMultiplexer } from '../lib/ws-multiplexer.js';

function event(seq: number): EventLogEntry {
  return {
    seq,
    event_type: 'message.created',
    entity_type: 'message',
    entity_id: `msg_${seq}`,
    payload: { message_id: `msg_${seq}` },
    is_tombstone: false,
    created_at: '2026-12-16T00:00:00.000Z',
  };
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readonly sent: string[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: ((evt: { code: number; reason?: string }) => void) | null = null;
  onerror: ((evt: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: '' });
  }

  emitFrame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('AiloraWsMultiplexer cursor gap recovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    FakeWebSocket.instances = [];
  });

  it('replays missed events over HTTP when the first live frame leaves a seq gap', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/ws-ticket') return jsonResponse({ ticket: 'ticket-1' });
      if (url.startsWith('/api/sync/events?since_seq=')) {
        return jsonResponse({
          items: [event(1), event(2), event(3)],
          next_seq: 3,
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('SharedWorker', undefined);

    const delivered: number[] = [];
    const mux = new AiloraWsMultiplexer({
      onStatus: () => undefined,
      onEvent: (evt) => delivered.push(evt.seq),
      onPresence: () => undefined,
      onStreamUpdate: () => undefined,
      onCursorExpired: () => undefined,
      onAuthRequired: () => undefined,
    });
    mux.connect(0);
    await flushAsync();
    const socket = FakeWebSocket.instances[0];
    expect(socket).toBeDefined();
    socket!.onopen?.();

    // SharedWorker already advanced the shared socket to seq 3 while this tab retained cursor 0.
    socket!.emitFrame({ kind: 'event', event: event(3) });
    await flushAsync();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sync/events?since_seq=0',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(delivered).toEqual([1, 2, 3]);
    expect(mux.cursor.currentSeq).toBe(3);

    // Once healed, subsequent live frames continue normally without duplicate delivery.
    socket!.emitFrame({ kind: 'event', event: event(4) });
    expect(delivered).toEqual([1, 2, 3, 4]);
    expect(mux.cursor.currentSeq).toBe(4);
    mux.disconnect();
  });

  it('heals a gap when the shared worker reports a stale tab cursor via gap_hint', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/ws-ticket') return jsonResponse({ ticket: 'ticket-2' });
      if (url === '/api/sync/events?since_seq=2') {
        return jsonResponse({ items: [event(3), event(4)], next_seq: 4 });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('SharedWorker', undefined);

    const delivered: number[] = [];
    const mux = new AiloraWsMultiplexer({
      onStatus: () => undefined,
      onEvent: (evt) => delivered.push(evt.seq),
      onPresence: () => undefined,
      onStreamUpdate: () => undefined,
      onCursorExpired: () => undefined,
      onAuthRequired: () => undefined,
    });
    mux.connect(2);
    await flushAsync();
    const socket = FakeWebSocket.instances[0];
    expect(socket).toBeDefined();
    socket!.onopen?.();

    const handleEnvelope = (
      mux as unknown as { handleMuxEnvelope(raw: unknown): void }
    ).handleMuxEnvelope.bind(mux);
    handleEnvelope({ type: 'gap_hint', sinceSeq: 2 });
    await flushAsync();
    expect(delivered).toEqual([3, 4]);
    expect(mux.cursor.currentSeq).toBe(4);
    mux.disconnect();
  });

  it('delivers five-state progress.state frames to onProgress only', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/ws-ticket') return jsonResponse({ ticket: 'ticket-3' });
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('SharedWorker', undefined);

    const progressStates: string[] = [];
    const presenceStates: string[] = [];
    const mux = new AiloraWsMultiplexer({
      onStatus: () => undefined,
      onEvent: () => undefined,
      onPresence: (state) => presenceStates.push(state),
      onProgress: (state) => progressStates.push(state),
      onStreamUpdate: () => undefined,
      onCursorExpired: () => undefined,
      onAuthRequired: () => undefined,
    });
    mux.connect(0);
    await flushAsync();
    const socket = FakeWebSocket.instances[0];
    expect(socket).toBeDefined();
    socket!.onopen?.();
    socket!.emitFrame({
      kind: 'progress.state',
      state: 'checking',
      updated_at: '2026-12-17T09:00:00.000Z',
      active_run_id: 'run_1',
    });
    socket!.emitFrame({
      kind: 'progress.state',
      state: 'needs_attention',
      updated_at: '2026-12-17T09:00:01.000Z',
      active_run_id: 'run_1',
    });
    socket!.emitFrame({
      kind: 'progress.state',
      state: 'made_up',
      updated_at: '2026-12-17T09:00:02.000Z',
    });
    expect(progressStates).toEqual(['checking', 'needs_attention']);
    expect(presenceStates).toEqual([]);
    mux.disconnect();
  });

  it('sends periodic client pings and reconnects when pong times out (ADR-0122)', async () => {
    vi.useFakeTimers();
    try {
      let ticketNum = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/ws-ticket') {
          ticketNum += 1;
          return jsonResponse({ ticket: `ticket-hb-${ticketNum}` });
        }
        throw new Error(`Unexpected fetch ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('WebSocket', FakeWebSocket);
      vi.stubGlobal('SharedWorker', undefined);

      const statuses: string[] = [];
      const mux = new AiloraWsMultiplexer({
        onStatus: (st) => statuses.push(st),
        onEvent: () => undefined,
        onPresence: () => undefined,
        onStreamUpdate: () => undefined,
        onCursorExpired: () => undefined,
        onAuthRequired: () => undefined,
      });

      mux.connect(0);
      await vi.advanceTimersByTimeAsync(0);
      const firstSocket = FakeWebSocket.instances[0]!;
      expect(firstSocket).toBeDefined();
      firstSocket.onopen?.();

      // Advance to first heartbeat interval -> client sends `{ type: 'ping', ts }`.
      await vi.advanceTimersByTimeAsync(WS_CLIENT_PING_INTERVAL_MS);
      expect(firstSocket.sent.length).toBe(1);
      const ping1 = JSON.parse(firstSocket.sent[0]!) as { type: string; ts: number };
      expect(ping1.type).toBe('ping');
      expect(typeof ping1.ts).toBe('number');

      // Replying with `{ kind: 'pong', ts }` keeps the socket healthy past timeout.
      firstSocket.emitFrame({ kind: 'pong', ts: ping1.ts });
      await vi.advanceTimersByTimeAsync(WS_CLIENT_PONG_TIMEOUT_MS + 1_000);
      expect(FakeWebSocket.instances.length).toBe(1);

      // Next heartbeat goes unanswered -> socket force-closes & reconnects cleanly.
      await vi.advanceTimersByTimeAsync(WS_CLIENT_PING_INTERVAL_MS);
      expect(firstSocket.sent.length).toBe(2);
      await vi.advanceTimersByTimeAsync(WS_CLIENT_PONG_TIMEOUT_MS);
      expect(firstSocket.readyState).toBe(3);
      expect(FakeWebSocket.instances.length).toBe(2);
      expect(FakeWebSocket.instances[1]!.url).toContain('ticket=ticket-hb-2');
      expect(statuses).toContain('connected');
      mux.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('probes open socket via checkConnection() and passes chat.delta close reason to onStreamUpdate', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/ws-ticket') return jsonResponse({ ticket: 'ticket-probe' });
        throw new Error(`Unexpected fetch ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('WebSocket', FakeWebSocket);
      vi.stubGlobal('SharedWorker', undefined);

      const streamEvents: Array<{ status: string; reason?: string | undefined }> = [];
      const mux = new AiloraWsMultiplexer({
        onStatus: () => undefined,
        onEvent: () => undefined,
        onPresence: () => undefined,
        onStreamUpdate: (stream, meta) => {
          streamEvents.push({ status: stream.status, reason: meta?.reason });
        },
        onCursorExpired: () => undefined,
        onAuthRequired: () => undefined,
      });

      mux.connect(0);
      await vi.advanceTimersByTimeAsync(0);
      const ws = FakeWebSocket.instances[0]!;
      ws.onopen?.();

      // Superseded terminal frame closes deterministically even if earlier chunks were missed.
      ws.emitFrame({
        kind: 'chat.delta',
        stream_id: 'str_old',
        thread_id: 'thread_main',
        chunk_seq: 4,
        text: '',
        done: true,
        reason: 'superseded',
      });
      expect(streamEvents).toEqual([{ status: 'stopped', reason: 'superseded' }]);

      // Foreground checkConnection() sends an immediate ping probe and reconnects if unanswered.
      mux.checkConnection();
      expect(ws.sent.length).toBe(1);
      expect(JSON.parse(ws.sent[0]!).type).toBe('ping');
      await vi.advanceTimersByTimeAsync(WS_CLIENT_PONG_TIMEOUT_MS);
      expect(FakeWebSocket.instances.length).toBe(2);

      // reconnectNow() immediately replaces the socket without waiting for exponential backoff.
      mux.reconnectNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeWebSocket.instances.length).toBe(3);
      mux.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
});

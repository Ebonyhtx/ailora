import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EventLogEntry } from '@ailora/protocol';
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
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: ((evt: { code: number; reason?: string }) => void) | null = null;
  onerror: ((evt: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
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
});

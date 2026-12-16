import { describe, expect, it } from 'vitest';
import type { EventLogEntry, OutboxMutation } from '@ailora/protocol';
import {
  IncidentCircuitTracker,
  MemoryOutboxStorage,
  OutboxQueue,
  ResumableStreamAssembler,
  SyncCursorTracker,
  assertRunTransition,
  resolveClientTheme,
} from '../index.js';

const mkMutation = (id: string): OutboxMutation => ({
  client_mutation_id: id,
  entity_type: 'message',
  op: 'create',
  payload: { text: `msg-${id}` },
  created_at: '2026-12-12T10:00:00Z',
});

const mkEvent = (seq: number): EventLogEntry => ({
  seq,
  event_type: 'message.created',
  entity_type: 'message',
  entity_id: `m-${seq}`,
  payload: { seq },
  is_tombstone: false,
  created_at: '2026-12-12T10:00:00Z',
});

describe('@ailora/core OutboxQueue', () => {
  it('deduplicates client_mutation_id and preserves FIFO order across retryable disconnects', async () => {
    const queue = new OutboxQueue(new MemoryOutboxStorage());
    expect((await queue.enqueue(mkMutation('mut-00000001'))).enqueued).toBe(true);
    expect((await queue.enqueue(mkMutation('mut-00000001'))).enqueued).toBe(false);
    expect((await queue.enqueue(mkMutation('mut-00000002'))).enqueued).toBe(true);

    const dispatched: string[] = [];
    const firstPass = await queue.flush(async (mut) => {
      dispatched.push(mut.client_mutation_id);
      if (mut.client_mutation_id === 'mut-00000001') {
        return { ok: true };
      }
      return { ok: false, retryable: true, errorCode: 'ERR_LLM_TIMEOUT' };
    });

    expect(dispatched).toEqual(['mut-00000001', 'mut-00000002']);
    expect(firstPass.sentCount).toBe(1);
    expect(firstPass.pausedOnRetryableError).toBe(true);
    expect(firstPass.remainingCount).toBe(1);

    const secondPass = await queue.flush(async () => ({ ok: true }));
    expect(secondPass.sentCount).toBe(1);
    expect(secondPass.remainingCount).toBe(0);
  });
});

describe('@ailora/core SyncCursorTracker', () => {
  it('deduplicates replayed events, halts cleanly at sequence gaps, and handles 410 resets', () => {
    const tracker = new SyncCursorTracker(2);
    const res = tracker.applyBatch([mkEvent(1), mkEvent(2), mkEvent(3), mkEvent(5)]);
    expect(res.accepted.map((e) => e.seq)).toEqual([3]);
    expect(res.lastSeq).toBe(3);
    expect(res.gapDetected).toBe(true);
    expect(res.missingFromSeq).toBe(4);

    const catchup = tracker.applyBatch([mkEvent(4), mkEvent(5)]);
    expect(catchup.accepted.map((e) => e.seq)).toEqual([4, 5]);
    expect(catchup.gapDetected).toBe(false);
    expect(tracker.currentSeq).toBe(5);

    const reset = tracker.evaluateHttpStatus(410);
    expect(reset.requiresFullResync).toBe(true);
    expect(tracker.currentSeq).toBe(0);
  });
});

describe('@ailora/core ResumableStreamAssembler', () => {
  it('reorders buffered chunks, ignores replayed chunks, and stops cleanly on demand', () => {
    const assembler = new ResumableStreamAssembler();

    assembler.push({
      streamId: 'st-1',
      threadId: 'th-main',
      chunkSeq: 0,
      text: 'Hello ',
      done: false,
    });
    assembler.push({
      streamId: 'st-1',
      threadId: 'th-main',
      chunkSeq: 2,
      text: '!',
      done: true,
    });
    expect(assembler.get('st-1')?.text).toBe('Hello ');
    expect(assembler.get('st-1')?.status).toBe('streaming');

    // Duplicate chunk 0 ignored; chunk 1 closes gap and completes stream
    assembler.push({
      streamId: 'st-1',
      threadId: 'th-main',
      chunkSeq: 0,
      text: 'DUPE',
      done: false,
    });
    const finalSnap = assembler.push({
      streamId: 'st-1',
      threadId: 'th-main',
      chunkSeq: 1,
      text: 'Ailora',
      done: false,
    });
    expect(finalSnap.text).toBe('Hello Ailora!');
    expect(finalSnap.status).toBe('completed');

    assembler.push({
      streamId: 'st-2',
      threadId: 'th-main',
      chunkSeq: 0,
      text: 'Working...',
      done: false,
    });
    expect(assembler.markStopped('st-2')?.status).toBe('stopped');

    // Legacy `replace` frames no longer exist; any stray field is ignored and chunks only append.
    const noReplace = new ResumableStreamAssembler();
    noReplace.push({
      streamId: 'st-3',
      threadId: 'th-main',
      chunkSeq: 0,
      text: 'base',
      done: false,
    });
    const appended = noReplace.push({
      streamId: 'st-3',
      threadId: 'th-main',
      chunkSeq: 1,
      text: ' + more',
      done: true,
      replace: true,
    } as never);
    expect(appended.text).toBe('base + more');
  });
});

describe('@ailora/core run machine & theme resolver', () => {
  it('enforces state transitions, incident breaker, and client theme resolution', () => {
    expect(() => assertRunTransition('queued', 'running')).not.toThrow();
    expect(() => assertRunTransition('completed', 'running')).toThrowError();

    const tracker = new IncidentCircuitTracker();
    expect(tracker.recordIncident('run-1', 'sandbox', 'oom').escalated).toBe(false);
    expect(tracker.recordIncident('run-1', 'sandbox', 'oom').escalated).toBe(false);
    expect(tracker.recordIncident('run-1', 'sandbox', 'oom').escalated).toBe(true);

    const theme = resolveClientTheme('system', true);
    expect(theme.themeId).toBe('midnight-study');
    expect(theme.cssVariables['--ailora-bg']).toBe('#141210');
  });
});

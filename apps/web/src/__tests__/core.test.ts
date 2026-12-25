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
} from '../lib/core/index.js';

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

describe('web core OutboxQueue', () => {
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

  it('supports retrying failed entries and removing discarded entries cleanly', async () => {
    const queue = new OutboxQueue(new MemoryOutboxStorage());
    await queue.enqueue({
      client_mutation_id: 'mut-fail-1',
      entity_type: 'message',
      op: 'create',
      payload: {
        thread_id: 'thread_main',
        text: 'hello with attachment',
        attachments: [{ library_item_id: 'lib_1' }],
      },
      created_at: '2026-12-26T00:00:00Z',
    });
    await queue.enqueue(mkMutation('mut-keep-2'));

    const failPass = await queue.flush(async (mut) =>
      mut.client_mutation_id === 'mut-fail-1'
        ? { ok: false, retryable: false, errorCode: 'ERR_VALIDATION' }
        : { ok: false, retryable: true, errorCode: 'ERR_NETWORK' },
    );
    expect(failPass.failedPermanentCount).toBe(1);
    const afterFail = await queue.list();
    expect(afterFail.find((e) => e.mutation.client_mutation_id === 'mut-fail-1')?.status).toBe(
      'failed',
    );

    expect(await queue.retry('mut-fail-1')).toBe(true);
    expect(await queue.retry('mut-missing')).toBe(false);
    const afterRetryMark = await queue.list();
    const retriedEntry = afterRetryMark.find((e) => e.mutation.client_mutation_id === 'mut-fail-1');
    expect(retriedEntry?.status).toBe('pending');
    expect(retriedEntry?.lastErrorCode).toBeUndefined();

    expect(await queue.remove('mut-keep-2')).toBe(true);
    expect(await queue.remove('mut-missing')).toBe(false);
    const remaining = await queue.list();
    expect(remaining.map((e) => e.mutation.client_mutation_id)).toEqual(['mut-fail-1']);
  });

  it('serializes concurrent flush/remove/enqueue without duplicating sends or resurrecting discarded entries', async () => {
    const queue = new OutboxQueue(new MemoryOutboxStorage());
    await queue.enqueue(mkMutation('mut-conc-001'));
    await queue.enqueue(mkMutation('mut-conc-002'));

    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    const dispatched: string[] = [];

    const flushA = queue.flush(async (mut) => {
      dispatched.push(mut.client_mutation_id);
      if (mut.client_mutation_id === 'mut-conc-001') {
        await firstSendGate;
      }
      return { ok: true };
    });
    // Concurrent second flush shares single-flight and must NOT duplicate sends
    const flushB = queue.flush(async (mut) => {
      dispatched.push(`dup:${mut.client_mutation_id}`);
      return { ok: true };
    });

    // While mut-conc-001 is in-flight, remove mut-conc-002 and enqueue mut-conc-003
    const removePromise = queue.remove('mut-conc-002');
    const enqueuePromise = queue.enqueue(mkMutation('mut-conc-003'));
    releaseFirstSend();

    const [resA, resB, removed] = await Promise.all([
      flushA,
      flushB,
      removePromise,
      enqueuePromise,
    ]);
    expect(resA).toEqual(resB);
    expect(removed).toBe(true);
    // mut-conc-001 sent once (never duplicated), mut-conc-002 never sent/resurrected, mut-conc-003 drained on follow-up pass
    expect(dispatched).toEqual(['mut-conc-001', 'mut-conc-003']);
    expect(await queue.list()).toEqual([]);
  });

  it('drains a failed entry retried mid-flush when a coalesced flush() arrives', async () => {
    // Seed: M1 pending, M2 permanently failed
    const q2 = new OutboxQueue(new MemoryOutboxStorage());
    await q2.enqueue(mkMutation('mut-fail-m2'));
    await q2.flush(async () => ({ ok: false, retryable: false, errorCode: 'ERR_VALIDATION' }));
    await q2.enqueue(mkMutation('mut-pend-m1'));

    let releaseM1!: () => void;
    const m1Gate = new Promise<void>((resolve) => {
      releaseM1 = resolve;
    });
    const dispatched: string[] = [];

    const flush1 = q2.flush(async (mut) => {
      dispatched.push(mut.client_mutation_id);
      if (mut.client_mutation_id === 'mut-pend-m1') {
        await m1Gate;
      }
      return { ok: true };
    });

    // While M1 is in-flight, user retries M2 and triggers flush()
    await q2.retry('mut-fail-m2');
    const flush2 = q2.flush(async () => ({ ok: true }));
    releaseM1();

    const [r1, r2] = await Promise.all([flush1, flush2]);
    expect(r1.sentCount).toBe(2);
    expect(r2.remainingCount).toBe(0);
    expect(dispatched).toEqual(['mut-pend-m1', 'mut-fail-m2']);
    expect(await q2.list()).toEqual([]);
  });
});

describe('web core SyncCursorTracker', () => {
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

describe('web core ResumableStreamAssembler', () => {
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

describe('web core run machine & theme resolver', () => {
  it('enforces state transitions, incident breaker, and client theme resolution', () => {
    expect(() => assertRunTransition('queued', 'running')).not.toThrow();
    expect(() => assertRunTransition('completed', 'running')).toThrowError();

    const tracker = new IncidentCircuitTracker();
    expect(tracker.recordIncident('run-1', 'sandbox', 'oom').escalated).toBe(false);
    expect(tracker.recordIncident('run-1', 'sandbox', 'oom').escalated).toBe(false);
    expect(tracker.recordIncident('run-1', 'sandbox', 'oom').escalated).toBe(true);

    const theme = resolveClientTheme('system', true);
    expect(theme.themeId).toBe('midnight-study');
    expect(theme.cssVariables['--ailora-bg']).toBe('#151310');
  });
});

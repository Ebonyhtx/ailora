import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError, jsonSchema, streamText, tool } from 'ai';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway } from '../llm/gateway.js';
import type { TierCatalog } from '../llm/catalog.js';
import {
  ModelRequestAdmission,
  modelRequestAdmissionBucketKey,
  wrapModelWithRequestAdmission,
  type ModelRequestAdmissionEvent,
} from '../llm/request-admission.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTempVault() {
  const dir = makeTempDir('ailora-admission-vault-');
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('test-vault-master-key-1234');
  return vault;
}

function makeCatalog(modelId = 'm1', provider: 'openai' | 'anthropic' = 'openai'): TierCatalog {
  return {
    balanced: [
      {
        provider,
        modelId,
        credentialHandle: provider === 'openai' ? 'cred://openai' : 'cred://anthropic',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
      },
    ],
  };
}

function insertRunRow(
  db: ReturnType<typeof openAiloraDatabase>,
  runId: string,
  traceId: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title,
       mode, status, current_round, max_rounds, max_cost_usd, timeout_ms, durability,
       created_at, updated_at
     ) VALUES (?, 'thread_main', ?, ?, ?, 'react', 'running', 1, 4, 100, 60000, 'async', ?, ?)`,
  ).run(runId, `ik_${runId}`, traceId, `title-${runId}`, now, now);
}

function makeRequest(
  runId: string,
  overrides: Partial<Parameters<ModelRequestAdmission['acquire']>[0]> = {},
): Parameters<ModelRequestAdmission['acquire']>[0] {
  return {
    credentialHandle: 'cred://openai',
    provider: 'openai',
    modelId: 'm1',
    runId,
    traceId: `tr-${runId}`,
    usageScope: 'worker',
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

describe('ModelRequestAdmission (ADR-0076)', () => {
  it('enforces the per-bucket cap, queues overflow, and emits queued/admitted events', async () => {
    const events: ModelRequestAdmissionEvent[] = [];
    const admission = new ModelRequestAdmission({
      initialCap: 2,
      onEvent: (event) => events.push(event),
    });
    const key = makeRequest('r1');
    const snap = () => admission.getBucketSnapshot(key);

    const t1 = await admission.acquire(makeRequest('r1'));
    const t2 = await admission.acquire(makeRequest('r2'));
    expect(snap()).toMatchObject({ limit: 2, inFlight: 2, queued: 0 });
    expect(events.map((event) => event.type)).toEqual([
      'model_request_admitted',
      'model_request_admitted',
    ]);

    const p3 = admission.acquire(makeRequest('r3'));
    await waitFor(() => events.some((event) => event.type === 'model_request_queued'));
    expect(snap()).toMatchObject({ limit: 2, inFlight: 2, queued: 1 });
    let resolved = false;
    void p3.then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resolved).toBe(false);

    t1.finish('success');
    const t3 = await p3;
    expect(snap()).toMatchObject({ inFlight: 2, queued: 0 });

    const queuedEvent = events.find((event) => event.type === 'model_request_queued');
    expect(queuedEvent).toMatchObject({
      ticketId: t3.id,
      bucket: modelRequestAdmissionBucketKey(key),
      provider: 'openai',
      modelId: 'm1',
      runId: 'r3',
      traceId: 'tr-r3',
      usageScope: 'worker',
    });
    expect(queuedEvent?.admittedAt).toBeUndefined();
    expect(queuedEvent?.queuedAt).toBeTruthy();

    const admittedEvent = events.filter((event) => event.type === 'model_request_admitted')[2];
    expect(admittedEvent).toMatchObject({ ticketId: t3.id, runId: 'r3', limit: 2, inFlight: 2 });
    expect(admittedEvent?.waitMs).toBeGreaterThanOrEqual(0);
    expect(admittedEvent?.admittedAt).toBeTruthy();

    t2.finish('success');
    t3.finish('success');
    expect(snap()).toMatchObject({ inFlight: 0, queued: 0 });
  });

  it('admits queued requests round-robin across Runs, FIFO within a Run', async () => {
    const events: ModelRequestAdmissionEvent[] = [];
    const admission = new ModelRequestAdmission({
      initialCap: 1,
      maxCap: 1,
      onEvent: (event) => events.push(event),
    });
    const holder = await admission.acquire(makeRequest('holder'));
    events.length = 0;

    const p1a = admission.acquire(makeRequest('run-1'));
    const p1b = admission.acquire(makeRequest('run-1'));
    const p2a = admission.acquire(makeRequest('run-2'));
    const p2b = admission.acquire(makeRequest('run-2'));
    const p3a = admission.acquire(makeRequest('run-3'));
    const admittedRuns = () =>
      events.filter((event) => event.type === 'model_request_admitted').map((event) => event.runId);

    holder.finish('success');
    const t1a = await p1a;
    expect(admittedRuns()).toEqual(['run-1']);
    t1a.finish('success');
    const t2a = await p2a;
    expect(admittedRuns()).toEqual(['run-1', 'run-2']);
    t2a.finish('success');
    const t3a = await p3a;
    expect(admittedRuns()).toEqual(['run-1', 'run-2', 'run-3']);
    t3a.finish('success');
    const t1b = await p1b;
    expect(admittedRuns()).toEqual(['run-1', 'run-2', 'run-3', 'run-1']);
    t1b.finish('success');
    const t2b = await p2b;
    expect(admittedRuns()).toEqual(['run-1', 'run-2', 'run-3', 'run-1', 'run-2']);
    t2b.finish('success');
    expect(admission.getBucketSnapshot(makeRequest('run-1'))).toMatchObject({
      inFlight: 0,
      queued: 0,
    });
  });

  it('removes an aborted queued entry immediately and rejects already-aborted requests', async () => {
    const admission = new ModelRequestAdmission({ initialCap: 1 });
    const holder = await admission.acquire(makeRequest('holder'));
    const abortController = new AbortController();
    const queued = admission.acquire(
      makeRequest('aborted', { abortSignal: abortController.signal }),
    );
    const queuedOutcome = queued.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    const after = admission.acquire(makeRequest('after'));
    expect(admission.getBucketSnapshot(makeRequest('holder'))).toMatchObject({ queued: 2 });

    abortController.abort();
    const error = await withTimeout(queuedOutcome, 200, 'aborted queue rejection');
    expect(error).toMatchObject({ code: 'ERR_LLM_TIMEOUT' });
    expect(admission.getBucketSnapshot(makeRequest('holder'))).toMatchObject({ queued: 1 });

    holder.finish('success');
    const afterTicket = await after;
    afterTicket.finish('success');
    expect(admission.getBucketSnapshot(makeRequest('holder'))).toMatchObject({
      inFlight: 0,
      queued: 0,
    });

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(
      admission.acquire(makeRequest('never', { abortSignal: alreadyAborted.signal })),
    ).rejects.toMatchObject({ code: 'ERR_LLM_TIMEOUT' });
  });

  it('does not release capacity when an admitted request aborts after admission', async () => {
    const admission = new ModelRequestAdmission({ initialCap: 1 });
    const abortController = new AbortController();
    const ticket = await admission.acquire(
      makeRequest('admitted', { abortSignal: abortController.signal }),
    );
    abortController.abort();
    expect(admission.getBucketSnapshot(makeRequest('admitted'))).toMatchObject({ inFlight: 1 });
    ticket.finish('success');
    expect(admission.getBucketSnapshot(makeRequest('admitted'))).toMatchObject({ inFlight: 0 });
  });

  it('halves the cap and cools the bucket on rate-limit, then recovers additively', async () => {
    const admission = new ModelRequestAdmission({
      initialCap: 4,
      defaultCooldownMs: 1_000,
    });
    const key = makeRequest('r1');
    const tickets = await Promise.all([
      admission.acquire(makeRequest('r1')),
      admission.acquire(makeRequest('r2')),
      admission.acquire(makeRequest('r3')),
      admission.acquire(makeRequest('r4')),
    ]);
    expect(admission.getBucketSnapshot(key)).toMatchObject({ limit: 4, inFlight: 4 });

    const beforeRateLimit = Date.now();
    tickets[0]!.finish('rate_limited', 40);
    const afterRateLimit = admission.getBucketSnapshot(key);
    expect(afterRateLimit).toMatchObject({ limit: 2, inFlight: 3 });
    expect(afterRateLimit?.cooldownUntil).toBeGreaterThanOrEqual(beforeRateLimit + 35);
    for (const ticket of tickets.slice(1)) ticket.finish('neutral');
    expect(admission.getBucketSnapshot(key)).toMatchObject({ limit: 2, inFlight: 0 });

    const queuedAt = Date.now();
    const afterCooldown = await withTimeout(
      admission.acquire(makeRequest('cooldown-waiter')),
      500,
      'cooldown admission',
    );
    expect(Date.now() - queuedAt).toBeGreaterThanOrEqual(25);
    afterCooldown.finish('neutral');
    expect(admission.getBucketSnapshot(key)).toMatchObject({ inFlight: 0, queued: 0 });

    const grow = new ModelRequestAdmission({ initialCap: 2, maxCap: 4 });
    const runOnce = async (outcome: 'success' | 'neutral') => {
      const ticket = await grow.acquire(makeRequest('grow'));
      ticket.finish(outcome);
    };
    await runOnce('success');
    expect(grow.getBucketSnapshot(makeRequest('grow'))).toMatchObject({
      limit: 2,
      successStreak: 1,
    });
    await runOnce('neutral');
    expect(grow.getBucketSnapshot(makeRequest('grow'))).toMatchObject({
      limit: 2,
      successStreak: 0,
    });
    await runOnce('success');
    await runOnce('success');
    expect(grow.getBucketSnapshot(makeRequest('grow'))).toMatchObject({
      limit: 3,
      successStreak: 0,
    });
    await runOnce('success');
    await runOnce('success');
    await runOnce('success');
    expect(grow.getBucketSnapshot(makeRequest('grow'))).toMatchObject({
      limit: 4,
      successStreak: 0,
    });
    await runOnce('success');
    await runOnce('success');
    await runOnce('success');
    await runOnce('success');
    expect(grow.getBucketSnapshot(makeRequest('grow'))).toMatchObject({ limit: 4 });

    const odd = new ModelRequestAdmission({ initialCap: 3 });
    const oddTickets = await Promise.all([
      odd.acquire(makeRequest('odd-1')),
      odd.acquire(makeRequest('odd-2')),
      odd.acquire(makeRequest('odd-3')),
    ]);
    expect(odd.getBucketSnapshot(makeRequest('odd-1'))).toMatchObject({
      limit: 3,
      maxLimit: 6,
      inFlight: 3,
    });
    oddTickets[0]!.finish('rate_limited');
    expect(odd.getBucketSnapshot(makeRequest('odd-1'))).toMatchObject({
      limit: 2,
      maxLimit: 6,
      inFlight: 2,
    });
    for (const ticket of oddTickets.slice(1)) ticket.finish('neutral');
  });

  it('isolates buckets by credential handle, provider, and model', async () => {
    const admission = new ModelRequestAdmission({ initialCap: 1 });
    const openai = await admission.acquire(makeRequest('openai', { modelId: 'm1' }));
    const otherCredential = await admission.acquire(
      makeRequest('other-cred', { credentialHandle: 'cred://other' }),
    );
    const otherProvider = await admission.acquire(
      makeRequest('other-provider', { provider: 'anthropic' }),
    );
    const otherModel = await admission.acquire(makeRequest('other-model', { modelId: 'm2' }));
    expect(
      new Set([openai.bucket, otherCredential.bucket, otherProvider.bucket, otherModel.bucket])
        .size,
    ).toBe(4);
    const sameBucket = admission.acquire(makeRequest('same-bucket'));
    expect(admission.getBucketSnapshot(makeRequest('openai'))).toMatchObject({
      inFlight: 1,
      queued: 1,
    });
    openai.finish('success');
    const admitted = await sameBucket;
    admitted.finish('success');
    otherCredential.finish('success');
    otherProvider.finish('success');
    otherModel.finish('success');
  });

  it('swallows observability callback failures', async () => {
    const admission = new ModelRequestAdmission({
      initialCap: 1,
      onEvent: () => {
        throw new Error('observer failed');
      },
    });
    const ticket = await admission.acquire(makeRequest('cb'));
    ticket.finish('success');
    const second = await admission.acquire(makeRequest('cb2'));
    second.finish('success');
  });
});

describe('request admission gateway and middleware integration', () => {
  it('tickets each physical tool-loop step and holds no ticket during tool execution', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const vault = createTempVault();
    cleanups.push(() => db.close());
    runMigrations(db);
    insertRunRow(db, 'run-tool-loop', 'tr-tool-loop');
    const events: ModelRequestAdmissionEvent[] = [];
    const admission = new ModelRequestAdmission({
      initialCap: 1,
      onEvent: (event) => events.push(event),
    });
    let calls = 0;
    let inFlightDuringTool = -1;
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: makeCatalog('m1'),
      admission,
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doGenerate: async () => {
            calls += 1;
            if (calls === 1) {
              return {
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: 'tc_echo_1',
                    toolName: 'echo',
                    input: JSON.stringify({ msg: 'hi' }),
                  },
                ],
                finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
                usage: {
                  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 5, text: 5, reasoning: 0 },
                },
                warnings: [],
              };
            }
            return {
              content: [{ type: 'text', text: 'done' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 6, text: 6, reasoning: 0 },
              },
              warnings: [],
            };
          },
        }),
    });

    const result = await gateway.generateText({
      tier: 'balanced',
      scenario: 'creation',
      plane: 'capabilities',
      layer: 'worker',
      usageScope: 'worker',
      runId: 'run-tool-loop',
      traceId: 'tr-tool-loop',
      prompt: 'echo hi',
      tools: {
        echo: tool({
          description: 'Echo',
          inputSchema: jsonSchema({
            type: 'object',
            properties: { msg: { type: 'string' } },
            required: ['msg'],
          }),
          execute: async () => {
            inFlightDuringTool =
              admission.getBucketSnapshot(makeRequest('run-tool-loop'))?.inFlight ?? -1;
            return { ok: true };
          },
        }),
      },
      maxSteps: 3,
    });

    expect(result.text).toBe('done');
    expect(calls).toBe(2);
    expect(inFlightDuringTool).toBe(0);
    const admitted = events.filter(
      (event) => event.type === 'model_request_admitted' && event.runId === 'run-tool-loop',
    );
    expect(admitted).toHaveLength(2);
    expect(new Set(admitted.map((event) => event.ticketId)).size).toBe(2);
    expect(admitted.every((event) => event.waitMs === 0)).toBe(true);
    expect(admission.getBucketSnapshot(makeRequest('run-tool-loop'))).toMatchObject({
      inFlight: 0,
      queued: 0,
    });
  });

  it('queues background Runs, persists events, and lets main_turn/observer calls bypass capacity', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const vault = createTempVault();
    cleanups.push(() => db.close());
    runMigrations(db);
    insertRunRow(db, 'run-1', 't1');
    insertRunRow(db, 'run-2', 't2');
    const firstStarted = deferred();
    const releaseFirst = deferred();
    let generateCalls = 0;
    let streamCalls = 0;
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: makeCatalog('m1'),
      maxConcurrentRuns: 1,
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doStream: async () => {
            streamCalls += 1;
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-start', id: 'sm' },
                  { type: 'text-delta', id: 'sm', delta: 'main stream' },
                  { type: 'text-end', id: 'sm' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  },
                ],
              }),
            };
          },
          doGenerate: async () => {
            generateCalls += 1;
            const callNumber = generateCalls;
            if (callNumber === 1) {
              firstStarted.resolve();
              await releaseFirst.promise;
            }
            return {
              content: [{ type: 'text', text: `reply-${callNumber}` }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
              warnings: [],
            };
          },
        }),
    });
    const countEvents = (eventType: string): number =>
      (
        db.prepare('SELECT COUNT(*) AS c FROM event_log WHERE event_type = ?').get(eventType) as {
          c: number;
        }
      ).c;

    try {
      const firstPromise = gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'worker',
        usageScope: 'worker',
        runId: 'run-1',
        traceId: 't1',
        prompt: 'first',
      });
      await withTimeout(firstStarted.promise, 500, 'first worker start');

      const secondPromise = gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'worker',
        usageScope: 'worker',
        runId: 'run-2',
        traceId: 't2',
        prompt: 'second',
      });
      await waitFor(() => countEvents('model_request_queued') === 1);
      expect(generateCalls).toBe(1);

      const mainResult = await withTimeout(
        gateway.generateText({
          tier: 'balanced',
          scenario: 'dialogue',
          plane: 'interaction',
          usageScope: 'main_turn',
          traceId: 'tm',
          prompt: 'main turn',
        }),
        500,
        'main_turn bypass',
      );
      const observerResult = await withTimeout(
        gateway.generateText({
          tier: 'balanced',
          scenario: 'dialogue',
          plane: 'interaction',
          usageScope: 'sidecar',
          observer: true,
          traceId: 'to',
          prompt: 'observer presentation',
        }),
        500,
        'observer bypass',
      );
      expect(mainResult.text).toMatch(/^reply-/);
      expect(observerResult.text).toMatch(/^reply-/);
      expect(generateCalls).toBe(3);
      expect(countEvents('model_request_admitted')).toBe(1);
      const usageScopes = db
        .prepare('SELECT usage_scope, COUNT(*) AS c FROM model_usage GROUP BY usage_scope')
        .all() as Array<{ usage_scope: string; c: number }>;
      expect(Object.fromEntries(usageScopes.map((row) => [row.usage_scope, row.c]))).toEqual({
        main_turn: 1,
        sidecar: 1,
      });

      const mainStreamHandle = await withTimeout(
        gateway.streamText({
          tier: 'balanced',
          scenario: 'dialogue',
          plane: 'interaction',
          usageScope: 'main_turn',
          traceId: 'tm-stream',
          prompt: 'main stream turn',
        }),
        1_000,
        'main_turn stream bypass',
      );
      let mainStreamText = '';
      for await (const delta of mainStreamHandle.textStream) mainStreamText += delta;
      const mainStreamFinal = await mainStreamHandle.finalize();
      expect(mainStreamText).toBe('main stream');
      expect(mainStreamFinal.text).toBe('main stream');
      expect(streamCalls).toBe(1);
      expect(generateCalls).toBe(3);
      expect(countEvents('model_request_admitted')).toBe(1);
      expect(countEvents('model_request_queued')).toBe(1);

      releaseFirst.resolve();
      const [firstResult, secondResult] = await withTimeout(
        Promise.all([firstPromise, secondPromise]),
        1_000,
        'queued worker completion',
      );
      expect(firstResult.text).toBe('reply-1');
      expect(secondResult.text).toBe('reply-4');
      expect(countEvents('model_request_admitted')).toBe(2);
      expect(countEvents('model_request_queued')).toBe(1);

      const queuedRow = db
        .prepare(
          "SELECT entity_type, entity_id, payload_json FROM event_log WHERE event_type = 'model_request_queued'",
        )
        .get() as { entity_type: string; entity_id: string; payload_json: string };
      expect(queuedRow.entity_type).toBe('model_request');
      const queuedPayload = JSON.parse(queuedRow.payload_json) as Record<string, unknown>;
      expect(queuedPayload).toMatchObject({
        bucket: 'cred://openai::openai::m1',
        provider: 'openai',
        model_id: 'm1',
        run_id: 'run-2',
        trace_id: 't2',
        usage_scope: 'worker',
        limit: 1,
        in_flight: 1,
        admitted_at: null,
      });
      expect(queuedPayload['ticket_id']).toBe(queuedRow.entity_id);
      expect(typeof queuedPayload['queued_at']).toBe('string');
      expect(typeof queuedPayload['wait_ms']).toBe('number');

      const admittedRows = db
        .prepare(
          "SELECT payload_json FROM event_log WHERE event_type = 'model_request_admitted' ORDER BY rowid ASC",
        )
        .all() as Array<{ payload_json: string }>;
      const admittedPayloads = admittedRows.map(
        (row) => JSON.parse(row.payload_json) as Record<string, unknown>,
      );
      expect(admittedPayloads.map((payload) => payload['run_id'])).toEqual(['run-1', 'run-2']);
      expect(admittedPayloads[0]).toMatchObject({ wait_ms: 0, in_flight: 1 });
      expect(admittedPayloads[1]?.['wait_ms']).toBeGreaterThanOrEqual(0);
      expect(typeof admittedPayloads[1]?.['admitted_at']).toBe('string');
    } finally {
      releaseFirst.resolve();
    }
  });

  it('releases a failed attempt before backoff/retry and cools a failed-over bucket', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const vault = createTempVault();
    cleanups.push(() => db.close());
    runMigrations(db);
    insertRunRow(db, 'run-retry', 'tr-retry');
    insertRunRow(db, 'run-failover', 'tr-failover');
    const events: ModelRequestAdmissionEvent[] = [];
    const admission = new ModelRequestAdmission({
      initialCap: 2,
      defaultCooldownMs: 1_000,
      onEvent: (event) => events.push(event),
    });
    let calls = 0;
    let snapshotDuringRetry: ReturnType<typeof admission.getBucketSnapshot>;
    const retryGateway = new ModelGateway({
      db,
      vault,
      catalog: makeCatalog('primary-model'),
      admission,
      maxAttemptsPerRoute: 2,
      baseBackoffMs: 1,
      rateLimitBackoffMs: 1,
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doGenerate: async () => {
            calls += 1;
            if (calls === 1) {
              throw new APICallError({
                message: 'Rate limit reached',
                url: 'https://api.openai.com/v1/chat',
                requestBodyValues: {},
                statusCode: 429,
                isRetryable: true,
                responseHeaders: { 'retry-after': '0' },
              });
            }
            snapshotDuringRetry = admission.getBucketSnapshot({
              credentialHandle: 'cred://openai',
              provider: 'openai',
              modelId: 'primary-model',
            });
            return {
              content: [{ type: 'text', text: 'recovered' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
              warnings: [],
            };
          },
        }),
    });
    const recovered = await withTimeout(
      retryGateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'worker',
        usageScope: 'worker',
        runId: 'run-retry',
        traceId: 'tr-retry',
        prompt: 'retry please',
      }),
      1_000,
      'retry after rate limit',
    );
    expect(recovered.text).toBe('recovered');
    expect(calls).toBe(2);
    expect(snapshotDuringRetry).toMatchObject({ inFlight: 1, limit: 1 });
    expect(
      admission.getBucketSnapshot({
        credentialHandle: 'cred://openai',
        provider: 'openai',
        modelId: 'primary-model',
      }),
    ).toMatchObject({ inFlight: 0, queued: 0 });
    const runAdmitted = events.filter(
      (event) => event.type === 'model_request_admitted' && event.runId === 'run-retry',
    );
    expect(runAdmitted).toHaveLength(2);
    expect(new Set(runAdmitted.map((event) => event.ticketId)).size).toBe(2);

    let failoverPrimaryCalls = 0;
    let failoverBackupCalls = 0;
    const failoverAdmission = new ModelRequestAdmission({
      initialCap: 2,
      defaultCooldownMs: 5_000,
      onEvent: (event) => events.push(event),
    });
    const catalog: TierCatalog = {
      balanced: [
        {
          provider: 'openai',
          modelId: 'limited-model',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
        {
          provider: 'anthropic',
          modelId: 'backup-model',
          credentialHandle: 'cred://anthropic',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    };
    const failoverGateway = new ModelGateway({
      db,
      vault,
      catalog,
      admission: failoverAdmission,
      maxAttemptsPerRoute: 1,
      baseBackoffMs: 1,
      resolveLanguageModel: (route) =>
        new MockLanguageModelV4({
          doGenerate: async () => {
            if (route.modelId === 'limited-model') {
              failoverPrimaryCalls += 1;
              throw new APICallError({
                message: 'overloaded',
                url: 'https://api.openai.com/v1/chat',
                requestBodyValues: {},
                statusCode: 503,
                isRetryable: true,
              });
            }
            failoverBackupCalls += 1;
            return {
              content: [{ type: 'text', text: 'backup ok' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
              warnings: [],
            };
          },
        }),
    });
    const failoverStartedAt = Date.now();
    const failoverResult = await withTimeout(
      failoverGateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'worker',
        usageScope: 'worker',
        runId: 'run-failover',
        traceId: 'tr-failover',
        prompt: 'failover please',
      }),
      1_000,
      'failover after overload',
    );
    expect(failoverResult.text).toBe('backup ok');
    expect(failoverPrimaryCalls).toBe(1);
    expect(failoverBackupCalls).toBe(1);
    const limitedSnapshot = failoverAdmission.getBucketSnapshot({
      credentialHandle: 'cred://openai',
      provider: 'openai',
      modelId: 'limited-model',
    });
    expect(limitedSnapshot).toMatchObject({ limit: 1, inFlight: 0 });
    expect(limitedSnapshot?.cooldownUntil).toBeGreaterThanOrEqual(failoverStartedAt + 4_000);
    expect(limitedSnapshot?.cooldownUntil).toBeGreaterThan(Date.now());
    expect(
      failoverAdmission.getBucketSnapshot({
        credentialHandle: 'cred://anthropic',
        provider: 'anthropic',
        modelId: 'backup-model',
      }),
    ).toMatchObject({ limit: 2, inFlight: 0 });
  });

  it('reports overload Retry-After into bucket cooldown and keeps queued requests waiting', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const vault = createTempVault();
    cleanups.push(() => db.close());
    runMigrations(db);
    insertRunRow(db, 'run-overload', 'tr-overload');
    const events: ModelRequestAdmissionEvent[] = [];
    const admission = new ModelRequestAdmission({
      initialCap: 4,
      defaultCooldownMs: 40,
      onEvent: (event) => events.push(event),
    });
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: makeCatalog('m1'),
      admission,
      maxAttemptsPerRoute: 1,
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doGenerate: async () => {
            throw new APICallError({
              message: 'overloaded',
              url: 'https://api.openai.com/v1/chat',
              requestBodyValues: {},
              statusCode: 503,
              isRetryable: true,
              responseHeaders: { 'retry-after': '5' },
            });
          },
        }),
    });
    const failedAt = Date.now();
    await expect(
      gateway.generateText({
        tier: 'balanced',
        scenario: 'creation',
        plane: 'capabilities',
        layer: 'worker',
        usageScope: 'worker',
        runId: 'run-overload',
        traceId: 'tr-overload',
        prompt: 'overload please',
      }),
    ).rejects.toMatchObject({ code: 'ERR_LLM_RATE_LIMIT' });
    const snapshot = admission.getBucketSnapshot(makeRequest('run-overload'));
    expect(snapshot).toMatchObject({ limit: 2, maxLimit: 8, inFlight: 0 });
    expect(snapshot?.cooldownUntil).toBeGreaterThanOrEqual(failedAt + 4_500);

    const abortController = new AbortController();
    const queued = admission.acquire(
      makeRequest('overload-queued', { abortSignal: abortController.signal }),
    );
    const queuedOutcome = queued.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    let settled = false;
    void queued.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await waitFor(() =>
      events.some(
        (event) => event.type === 'model_request_queued' && event.runId === 'overload-queued',
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    expect(admission.getBucketSnapshot(makeRequest('run-overload'))).toMatchObject({
      limit: 2,
      inFlight: 0,
      queued: 1,
    });
    abortController.abort();
    const queuedError = await withTimeout(queuedOutcome, 500, 'queued overload abort');
    expect(queuedError).toMatchObject({ code: 'ERR_LLM_TIMEOUT' });
    expect(admission.getBucketSnapshot(makeRequest('run-overload'))).toMatchObject({
      inFlight: 0,
      queued: 0,
    });
  });

  it('holds a stream ticket until stream completion and dequeues an aborted queued request', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const vault = createTempVault();
    cleanups.push(() => db.close());
    runMigrations(db);
    insertRunRow(db, 'run-stream', 'tr-stream');
    insertRunRow(db, 'run-second', 'tr-second');
    insertRunRow(db, 'run-abort-queue', 'tr-abort-queue');
    const events: ModelRequestAdmissionEvent[] = [];
    const admission = new ModelRequestAdmission({
      initialCap: 1,
      onEvent: (event) => events.push(event),
    });
    const streamStarted = deferred();
    let streamController!: ReadableStreamDefaultController<unknown>;
    let secondGenerateCalls = 0;
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: makeCatalog('m1'),
      admission,
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doStream: async () => {
            streamStarted.resolve();
            return {
              stream: new ReadableStream({
                start(controller) {
                  streamController = controller;
                },
              }),
            };
          },
          doGenerate: async () => {
            secondGenerateCalls += 1;
            return {
              content: [{ type: 'text', text: 'second done' }],
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
              warnings: [],
            };
          },
        }),
    });

    const handle = await gateway.streamText({
      tier: 'balanced',
      scenario: 'creation',
      plane: 'capabilities',
      layer: 'worker',
      usageScope: 'worker',
      runId: 'run-stream',
      traceId: 'tr-stream',
      prompt: 'stream please',
    });
    let streamedText = '';
    const consumePromise = (async () => {
      for await (const delta of handle.textStream) streamedText += delta;
      return handle.finalize();
    })();
    await withTimeout(streamStarted.promise, 500, 'stream start');
    expect(admission.getBucketSnapshot(makeRequest('run-stream'))).toMatchObject({
      inFlight: 1,
      queued: 0,
    });

    const secondPromise = gateway.generateText({
      tier: 'balanced',
      scenario: 'creation',
      plane: 'capabilities',
      layer: 'worker',
      usageScope: 'worker',
      runId: 'run-second',
      traceId: 'tr-second',
      prompt: 'second please',
    });
    const abortController = new AbortController();
    const abortPromise = gateway.generateText({
      tier: 'balanced',
      scenario: 'creation',
      plane: 'capabilities',
      layer: 'worker',
      usageScope: 'worker',
      runId: 'run-abort-queue',
      traceId: 'tr-abort-queue',
      prompt: 'abort please',
      abortSignal: abortController.signal,
    });
    const abortOutcome = abortPromise.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await waitFor(() =>
      events.some(
        (event) => event.type === 'model_request_queued' && event.runId === 'run-abort-queue',
      ),
    );
    expect(secondGenerateCalls).toBe(0);
    expect(admission.getBucketSnapshot(makeRequest('run-stream'))).toMatchObject({
      inFlight: 1,
      queued: 2,
    });

    abortController.abort();
    const abortError = await withTimeout(abortOutcome, 500, 'queued abort rejection');
    expect(abortError).toMatchObject({ code: 'ERR_LLM_TIMEOUT' });
    expect(admission.getBucketSnapshot(makeRequest('run-stream'))).toMatchObject({
      inFlight: 1,
      queued: 1,
    });

    streamController.enqueue({ type: 'text-start', id: 't1' });
    streamController.enqueue({ type: 'text-delta', id: 't1', delta: 'hello stream' });
    streamController.enqueue({ type: 'text-end', id: 't1' });
    streamController.enqueue({
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      },
    });
    streamController.close();

    const finalized = await withTimeout(consumePromise, 1_000, 'stream completion');
    expect(streamedText).toBe('hello stream');
    expect(finalized.text).toBe('hello stream');
    const secondResult = await withTimeout(secondPromise, 1_000, 'second worker completion');
    expect(secondResult.text).toBe('second done');
    expect(secondGenerateCalls).toBe(1);
    expect(admission.getBucketSnapshot(makeRequest('run-stream'))).toMatchObject({
      inFlight: 0,
      queued: 0,
    });
    const secondEvents = events.filter((event) => event.runId === 'run-second');
    expect(secondEvents.map((event) => event.type)).toEqual([
      'model_request_queued',
      'model_request_admitted',
    ]);
    expect(secondEvents[1]?.waitMs).toBeGreaterThanOrEqual(0);
  });

  it('releases and reacquires stream tickets across same-route pre-output retries', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const vault = createTempVault();
    cleanups.push(() => db.close());
    runMigrations(db);
    insertRunRow(db, 'run-stream-retry', 'tr-stream-retry');
    const events: ModelRequestAdmissionEvent[] = [];
    const admission = new ModelRequestAdmission({
      initialCap: 2,
      defaultCooldownMs: 40,
      onEvent: (event) => events.push(event),
    });
    let streamCalls = 0;
    let inFlightDuringSecond = -1;
    const gateway = new ModelGateway({
      db,
      vault,
      catalog: makeCatalog('m1'),
      admission,
      maxAttemptsPerRoute: 2,
      baseBackoffMs: 1,
      rateLimitBackoffMs: 1,
      resolveLanguageModel: () =>
        new MockLanguageModelV4({
          doStream: async () => {
            streamCalls += 1;
            if (streamCalls === 1) {
              return {
                stream: simulateReadableStream({
                  chunks: [
                    {
                      type: 'error',
                      error: new APICallError({
                        message: 'overloaded',
                        url: 'https://api.openai.com/v1/chat',
                        requestBodyValues: {},
                        statusCode: 503,
                        isRetryable: true,
                        responseHeaders: { 'retry-after': '0' },
                      }),
                    },
                  ],
                }),
              };
            }
            inFlightDuringSecond =
              admission.getBucketSnapshot(makeRequest('run-stream-retry'))?.inFlight ?? -1;
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-start', id: 'sr' },
                  { type: 'text-delta', id: 'sr', delta: 'stream retry ok' },
                  { type: 'text-end', id: 'sr' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: 'stop' },
                    usage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  },
                ],
              }),
            };
          },
        }),
    });
    const handle = await gateway.streamText({
      tier: 'balanced',
      scenario: 'creation',
      plane: 'capabilities',
      layer: 'worker',
      usageScope: 'worker',
      runId: 'run-stream-retry',
      traceId: 'tr-stream-retry',
      prompt: 'retry stream please',
    });
    let text = '';
    for await (const delta of handle.textStream) text += delta;
    const finalized = await handle.finalize();
    expect(text).toBe('stream retry ok');
    expect(finalized.text).toBe('stream retry ok');
    expect(streamCalls).toBe(2);
    expect(inFlightDuringSecond).toBe(1);
    expect(admission.getBucketSnapshot(makeRequest('run-stream-retry'))).toMatchObject({
      inFlight: 0,
      queued: 0,
    });
    const admitted = events.filter(
      (event) => event.type === 'model_request_admitted' && event.runId === 'run-stream-retry',
    );
    expect(admitted).toHaveLength(2);
    expect(new Set(admitted.map((event) => event.ticketId)).size).toBe(2);
  });

  it('releases the stream ticket when the model stream consumer cancels', async () => {
    const admission = new ModelRequestAdmission({ initialCap: 1 });
    const started = deferred();
    let controller!: ReadableStreamDefaultController<unknown>;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        started.resolve();
        return {
          stream: new ReadableStream({
            start(startController) {
              controller = startController;
            },
          }),
        };
      },
    });
    const wrapped = wrapModelWithRequestAdmission(model, {
      admission,
      credentialHandle: 'cred://openai',
      provider: 'openai',
      modelId: 'm-stream-consumer-cancel',
      traceId: 'tr-stream-consumer-cancel',
      usageScope: 'worker',
    }) as Exclude<ReturnType<typeof wrapModelWithRequestAdmission>, string>;
    const streamPromise = wrapped.doStream({ prompt: [] } as never);
    await withTimeout(started.promise, 500, 'wrapped stream start');
    const result = await streamPromise;
    const reader = (result.stream as ReadableStream<unknown>).getReader();
    controller.enqueue({ type: 'text-start', id: 'cc' });
    const first = await withTimeout(reader.read(), 500, 'wrapped stream first chunk');
    expect(first.done).toBe(false);
    expect(
      admission.getBucketSnapshot({
        credentialHandle: 'cred://openai',
        provider: 'openai',
        modelId: 'm-stream-consumer-cancel',
      }),
    ).toMatchObject({ inFlight: 1 });
    await reader.cancel();
    await waitFor(
      () =>
        admission.getBucketSnapshot({
          credentialHandle: 'cred://openai',
          provider: 'openai',
          modelId: 'm-stream-consumer-cancel',
        })?.inFlight === 0,
    );
    expect(
      admission.getBucketSnapshot({
        credentialHandle: 'cred://openai',
        provider: 'openai',
        modelId: 'm-stream-consumer-cancel',
      }),
    ).toMatchObject({ inFlight: 0, queued: 0 });
    try {
      controller.close();
    } catch {
      // stream already cancelled
    }
  });

  it('reports stream error chunks as rate-limit and releases the ticket when a stream is cancelled', async () => {
    const admission = new ModelRequestAdmission({
      initialCap: 2,
      defaultCooldownMs: 40,
    });
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            {
              type: 'error',
              error: new APICallError({
                message: 'too many requests',
                url: 'https://api.openai.com/v1/chat',
                requestBodyValues: {},
                statusCode: 429,
                isRetryable: true,
                responseHeaders: { 'retry-after': '1' },
              }),
            },
          ],
        }),
      }),
    });
    const wrapped = wrapModelWithRequestAdmission(model, {
      admission,
      credentialHandle: 'cred://openai',
      provider: 'openai',
      modelId: 'm-stream-error',
      traceId: 'tr-stream-error',
      usageScope: 'worker',
    });
    const streamErrorStartedAt = Date.now();
    const result = streamText({
      model: wrapped,
      prompt: 'hello',
      maxRetries: 0,
      onError: () => undefined,
    });
    await Promise.resolve(result.text).catch(() => undefined);
    const snapshot = admission.getBucketSnapshot({
      credentialHandle: 'cred://openai',
      provider: 'openai',
      modelId: 'm-stream-error',
    });
    expect(snapshot).toMatchObject({ limit: 1, inFlight: 0 });
    expect(snapshot?.cooldownUntil).toBeGreaterThanOrEqual(streamErrorStartedAt + 900);
    expect(snapshot?.cooldownUntil).toBeGreaterThan(Date.now());

    const abortController = new AbortController();
    const started = deferred();
    let cancelController!: ReadableStreamDefaultController<unknown>;
    const heldModel = new MockLanguageModelV4({
      doStream: async () => {
        started.resolve();
        return {
          stream: new ReadableStream({
            start(controller) {
              cancelController = controller;
            },
          }),
        };
      },
    });
    const heldWrapped = wrapModelWithRequestAdmission(heldModel, {
      admission,
      credentialHandle: 'cred://openai',
      provider: 'openai',
      modelId: 'm-stream-cancel',
      traceId: 'tr-stream-cancel',
      usageScope: 'worker',
      abortSignal: abortController.signal,
    });
    const heldResult = streamText({
      model: heldWrapped,
      prompt: 'cancel me',
      abortSignal: abortController.signal,
      maxRetries: 0,
      onError: () => undefined,
    });
    const consumed = Promise.resolve(heldResult.text).catch(() => undefined);
    await withTimeout(started.promise, 500, 'held stream start');
    expect(
      admission.getBucketSnapshot({
        credentialHandle: 'cred://openai',
        provider: 'openai',
        modelId: 'm-stream-cancel',
      }),
    ).toMatchObject({ inFlight: 1 });

    abortController.abort();
    await waitFor(
      () =>
        admission.getBucketSnapshot({
          credentialHandle: 'cred://openai',
          provider: 'openai',
          modelId: 'm-stream-cancel',
        })?.inFlight === 0,
    );
    expect(
      admission.getBucketSnapshot({
        credentialHandle: 'cred://openai',
        provider: 'openai',
        modelId: 'm-stream-cancel',
      }),
    ).toMatchObject({ inFlight: 0 });
    try {
      cancelController.enqueue({ type: 'text-start', id: 'x' });
    } catch {
      // stream already cancelled
    }
    await flushMicrotasks();
    await withTimeout(consumed, 500, 'aborted stream consumption');
  });
});

import { randomUUID } from 'node:crypto';
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from 'ai';
import { AiloraError } from '@ailora/protocol';
import { classifyErrorDetails } from './catalog.js';

export type AdmissionUsageScope =
  'main_turn' | 'sidecar' | 'worker' | 'verifier' | 'steward' | 'unknown';

export type AdmissionEventType = 'model_request_queued' | 'model_request_admitted';

export type AdmissionTicketOutcomeKind = 'success' | 'neutral' | 'rate_limited';

export interface ModelRequestAdmissionEvent {
  readonly type: AdmissionEventType;
  readonly ticketId: string;
  readonly bucket: string;
  readonly provider: string;
  readonly modelId: string;
  readonly runId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly usageScope: AdmissionUsageScope;
  readonly waitMs: number;
  readonly limit: number;
  readonly inFlight: number;
  readonly queuedAt: string;
  readonly admittedAt?: string | undefined;
}

export interface ModelRequestAdmissionRequest {
  readonly credentialHandle: string;
  readonly provider: string;
  readonly modelId: string;
  readonly runId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly usageScope?: AdmissionUsageScope | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export interface ModelRequestAdmissionTicket {
  readonly id: string;
  readonly bucket: string;
  finish(outcome?: AdmissionTicketOutcomeKind, retryAfterMs?: number): void;
}

export interface ModelRequestAdmissionOptions {
  readonly initialCap?: number | undefined;
  readonly maxCap?: number | undefined;
  /** Cooldown applied when a rate-limit/overload response carries no Retry-After. */
  readonly defaultCooldownMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly onEvent?: ((event: ModelRequestAdmissionEvent) => void) | undefined;
}

export interface RequestAdmissionMiddlewareOptions {
  readonly admission: ModelRequestAdmission;
  readonly credentialHandle: string;
  readonly provider: string;
  readonly modelId: string;
  readonly runId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly usageScope?: AdmissionUsageScope | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

const DEFAULT_INITIAL_CAP = 3;
const DEFAULT_COOLDOWN_MS = 2_000;
const MAX_RETRY_AFTER_MS = 60_000;

type ProviderModel = Exclude<LanguageModel, string>;

interface QueueEntry {
  readonly ticketId: string;
  readonly groupKey: string;
  readonly request: ModelRequestAdmissionRequest;
  readonly queuedAtMs: number;
  readonly queuedAtIso: string;
  readonly resolve: (ticket: ModelRequestAdmissionTicket) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
  abortSignal?: AbortSignal | undefined;
  onAbort?: (() => void) | undefined;
}

interface BucketState {
  readonly key: string;
  readonly provider: string;
  readonly modelId: string;
  readonly initialLimit: number;
  readonly maxLimit: number;
  limit: number;
  inFlight: number;
  successStreak: number;
  cooldownUntil: number;
  cooldownTimer: ReturnType<typeof setTimeout> | null;
  readonly queues: Map<string, QueueEntry[]>;
  readonly groupOrder: string[];
}

export function modelRequestAdmissionBucketKey(input: {
  readonly credentialHandle: string;
  readonly provider: string;
  readonly modelId: string;
}): string {
  return `${input.credentialHandle}::${input.provider}::${input.modelId}`;
}

function admissionAbortError(): AiloraError {
  return new AiloraError('ERR_LLM_TIMEOUT', 'Aborted while waiting for model request admission');
}

function isRateLimitLike(error: unknown): {
  readonly matched: boolean;
  readonly retryAfterMs?: number | undefined;
} {
  const details = classifyErrorDetails(error);
  if (details.errorClass === 'rate_limit' || details.errorClass === 'overloaded') {
    return {
      matched: true,
      ...(details.retryAfterMs !== undefined ? { retryAfterMs: details.retryAfterMs } : {}),
    };
  }
  return { matched: false };
}

/**
 * Process-local admission controller for provider model requests (ADR-0076).
 *
 * - Buckets by opaque credential handle + provider + modelId so parallel Runs share one
 *   provider/model capacity budget and back off together on rate limits.
 * - Starts at `AILORA_MAX_CONCURRENT_RUNS` (default 3), grows additively up to 2x after a
 *   streak of successes, and halves on rate-limit/overload with a bounded cooldown.
 * - Queues by run id (or trace/ticket identity) and admits round-robin, one request per Run
 *   per turn, FIFO within a Run. Abort removes a queued entry immediately.
 * - Every physical provider attempt acquires exactly one ticket; callers finish it on
 *   success, neutral failure, or rate limit. Backoff sleeps and tool execution hold no ticket.
 */
export class ModelRequestAdmission {
  private readonly initialCap: number;
  private readonly maxCap: number;
  private readonly defaultCooldownMs: number;
  private readonly now: () => number;
  private readonly onEvent: ((event: ModelRequestAdmissionEvent) => void) | undefined;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: ModelRequestAdmissionOptions = {}) {
    const requestedInitial = Number.isFinite(options.initialCap)
      ? Math.floor(options.initialCap ?? DEFAULT_INITIAL_CAP)
      : DEFAULT_INITIAL_CAP;
    this.initialCap = Math.max(1, requestedInitial);
    const requestedMax = Number.isFinite(options.maxCap)
      ? Math.floor(options.maxCap ?? this.initialCap * 2)
      : this.initialCap * 2;
    this.maxCap = Math.max(this.initialCap, requestedMax);
    const requestedCooldown = Number.isFinite(options.defaultCooldownMs)
      ? Math.floor(options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS)
      : DEFAULT_COOLDOWN_MS;
    this.defaultCooldownMs = Math.max(0, Math.min(MAX_RETRY_AFTER_MS, requestedCooldown));
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
  }

  /** Snapshot for diagnostics/tests; never exposes credential material. */
  getBucketSnapshot(input: {
    readonly credentialHandle: string;
    readonly provider: string;
    readonly modelId: string;
  }):
    | {
        readonly bucket: string;
        readonly limit: number;
        readonly maxLimit: number;
        readonly inFlight: number;
        readonly successStreak: number;
        readonly cooldownUntil: number;
        readonly queued: number;
      }
    | undefined {
    const key = modelRequestAdmissionBucketKey(input);
    const bucket = this.buckets.get(key);
    if (!bucket) return undefined;
    let queued = 0;
    for (const entries of bucket.queues.values()) queued += entries.length;
    return {
      bucket: bucket.key,
      limit: bucket.limit,
      maxLimit: bucket.maxLimit,
      inFlight: bucket.inFlight,
      successStreak: bucket.successStreak,
      cooldownUntil: bucket.cooldownUntil,
      queued,
    };
  }

  acquire(request: ModelRequestAdmissionRequest): Promise<ModelRequestAdmissionTicket> {
    if (request.abortSignal?.aborted) {
      return Promise.reject(admissionAbortError());
    }
    const bucket = this.getOrCreateBucket(request);
    const ticketId = randomUUID();
    const queuedAtMs = this.now();
    const queuedAtIso = new Date(queuedAtMs).toISOString();
    const usageScope = request.usageScope ?? 'unknown';

    if (
      bucket.groupOrder.length === 0 &&
      bucket.inFlight < bucket.limit &&
      bucket.cooldownUntil <= queuedAtMs
    ) {
      bucket.inFlight += 1;
      const admittedAtIso = new Date(this.now()).toISOString();
      this.emitEvent({
        type: 'model_request_admitted',
        ticketId,
        bucket: bucket.key,
        provider: bucket.provider,
        modelId: bucket.modelId,
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        ...(request.traceId !== undefined ? { traceId: request.traceId } : {}),
        usageScope,
        waitMs: 0,
        limit: bucket.limit,
        inFlight: bucket.inFlight,
        queuedAt: queuedAtIso,
        admittedAt: admittedAtIso,
      });
      return Promise.resolve(this.createTicket(bucket, ticketId));
    }

    return new Promise<ModelRequestAdmissionTicket>((resolve, reject) => {
      const groupKey = request.runId
        ? `run:${request.runId}`
        : request.traceId
          ? `trace:${request.traceId}`
          : `ticket:${ticketId}`;
      const entry: QueueEntry = {
        ticketId,
        groupKey,
        request,
        queuedAtMs,
        queuedAtIso,
        resolve,
        reject,
        settled: false,
      };
      let queue = bucket.queues.get(groupKey);
      if (!queue) {
        queue = [];
        bucket.queues.set(groupKey, queue);
        bucket.groupOrder.push(groupKey);
      }
      queue.push(entry);
      if (request.abortSignal) {
        const signal = request.abortSignal;
        const onAbort = (): void => {
          this.cancelQueued(bucket, entry);
        };
        entry.abortSignal = signal;
        entry.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.emitEvent({
        type: 'model_request_queued',
        ticketId,
        bucket: bucket.key,
        provider: bucket.provider,
        modelId: bucket.modelId,
        ...(request.runId !== undefined ? { runId: request.runId } : {}),
        ...(request.traceId !== undefined ? { traceId: request.traceId } : {}),
        usageScope,
        waitMs: 0,
        limit: bucket.limit,
        inFlight: bucket.inFlight,
        queuedAt: queuedAtIso,
      });
      this.pump(bucket);
    });
  }

  private getOrCreateBucket(request: ModelRequestAdmissionRequest): BucketState {
    const key = modelRequestAdmissionBucketKey(request);
    const existing = this.buckets.get(key);
    if (existing) return existing;
    const bucket: BucketState = {
      key,
      provider: request.provider,
      modelId: request.modelId,
      initialLimit: this.initialCap,
      maxLimit: this.maxCap,
      limit: this.initialCap,
      inFlight: 0,
      successStreak: 0,
      cooldownUntil: 0,
      cooldownTimer: null,
      queues: new Map(),
      groupOrder: [],
    };
    this.buckets.set(key, bucket);
    return bucket;
  }

  private createTicket(bucket: BucketState, ticketId: string): ModelRequestAdmissionTicket {
    let finished = false;
    return {
      id: ticketId,
      bucket: bucket.key,
      finish: (outcome: AdmissionTicketOutcomeKind = 'neutral', retryAfterMs?: number) => {
        if (finished) return;
        finished = true;
        this.applyOutcome(bucket, outcome, retryAfterMs);
        bucket.inFlight = Math.max(0, bucket.inFlight - 1);
        this.pump(bucket);
      },
    };
  }

  private applyOutcome(
    bucket: BucketState,
    outcome: AdmissionTicketOutcomeKind,
    retryAfterMs?: number,
  ): void {
    if (outcome === 'success') {
      if (bucket.limit < bucket.maxLimit) {
        bucket.successStreak += 1;
        if (bucket.successStreak >= bucket.limit) {
          bucket.limit = Math.min(bucket.maxLimit, bucket.limit + 1);
          bucket.successStreak = 0;
        }
      } else {
        bucket.successStreak = 0;
      }
      return;
    }
    if (outcome === 'rate_limited') {
      bucket.limit = Math.max(1, Math.ceil(bucket.limit / 2));
      bucket.successStreak = 0;
      const boundedRetryAfter =
        retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
          ? Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.floor(retryAfterMs)))
          : undefined;
      const cooldownMs = boundedRetryAfter ?? this.defaultCooldownMs;
      const until = this.now() + cooldownMs;
      if (until > bucket.cooldownUntil) bucket.cooldownUntil = until;
      if (bucket.groupOrder.length > 0) {
        this.scheduleCooldownPump(bucket, Math.max(0, bucket.cooldownUntil - this.now()));
      }
      return;
    }
    bucket.successStreak = 0;
  }

  private scheduleCooldownPump(bucket: BucketState, delayMs: number): void {
    if (bucket.cooldownTimer !== null) return;
    const timer = setTimeout(
      () => {
        bucket.cooldownTimer = null;
        this.pump(bucket);
      },
      Math.max(0, delayMs),
    );
    const maybeUnref = timer as unknown as { unref?: (() => void) | undefined };
    maybeUnref.unref?.();
    bucket.cooldownTimer = timer;
  }

  private detachAbort(entry: QueueEntry): void {
    if (entry.abortSignal && entry.onAbort) {
      entry.abortSignal.removeEventListener('abort', entry.onAbort);
    }
    entry.abortSignal = undefined;
    entry.onAbort = undefined;
  }

  private removeFromQueue(bucket: BucketState, entry: QueueEntry): void {
    const queue = bucket.queues.get(entry.groupKey);
    if (!queue) return;
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) {
      bucket.queues.delete(entry.groupKey);
      const groupIndex = bucket.groupOrder.indexOf(entry.groupKey);
      if (groupIndex >= 0) bucket.groupOrder.splice(groupIndex, 1);
    }
  }

  private cancelQueued(bucket: BucketState, entry: QueueEntry): void {
    if (entry.settled) return;
    entry.settled = true;
    this.detachAbort(entry);
    this.removeFromQueue(bucket, entry);
    entry.reject(admissionAbortError());
  }

  private pump(bucket: BucketState): void {
    if (bucket.groupOrder.length === 0) return;
    const nowMs = this.now();
    if (bucket.cooldownUntil > nowMs) {
      this.scheduleCooldownPump(bucket, bucket.cooldownUntil - nowMs);
      return;
    }
    while (bucket.inFlight < bucket.limit && bucket.groupOrder.length > 0) {
      const groupKey = bucket.groupOrder[0];
      if (groupKey === undefined) break;
      const queue = bucket.queues.get(groupKey);
      if (!queue || queue.length === 0) {
        bucket.queues.delete(groupKey);
        bucket.groupOrder.shift();
        continue;
      }
      const entry = queue.shift();
      if (!entry) {
        bucket.queues.delete(groupKey);
        bucket.groupOrder.shift();
        continue;
      }
      if (queue.length === 0) {
        bucket.queues.delete(groupKey);
        bucket.groupOrder.shift();
      } else {
        bucket.groupOrder.shift();
        bucket.groupOrder.push(groupKey);
      }
      if (entry.settled) continue;
      entry.settled = true;
      this.detachAbort(entry);
      bucket.inFlight += 1;
      const admittedAtMs = this.now();
      const admittedAtIso = new Date(admittedAtMs).toISOString();
      this.emitEvent({
        type: 'model_request_admitted',
        ticketId: entry.ticketId,
        bucket: bucket.key,
        provider: bucket.provider,
        modelId: bucket.modelId,
        ...(entry.request.runId !== undefined ? { runId: entry.request.runId } : {}),
        ...(entry.request.traceId !== undefined ? { traceId: entry.request.traceId } : {}),
        usageScope: entry.request.usageScope ?? 'unknown',
        waitMs: Math.max(0, admittedAtMs - entry.queuedAtMs),
        limit: bucket.limit,
        inFlight: bucket.inFlight,
        queuedAt: entry.queuedAtIso,
        admittedAt: admittedAtIso,
      });
      entry.resolve(this.createTicket(bucket, entry.ticketId));
    }
  }

  private emitEvent(event: ModelRequestAdmissionEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // Observability callbacks must never break model execution or admission accounting.
    }
  }
}

function observeAdmissionStream(
  stream: ReadableStream<unknown>,
  ticket: ModelRequestAdmissionTicket,
  abortSignal: AbortSignal | undefined,
): ReadableStream<unknown> {
  const reader = stream.getReader();
  let finished = false;
  let cancelled = false;
  const finishOnce = (outcome: AdmissionTicketOutcomeKind, retryAfterMs?: number): void => {
    if (finished) return;
    finished = true;
    abortSignal?.removeEventListener('abort', onAbort);
    ticket.finish(outcome, retryAfterMs);
  };
  const finishFromError = (error: unknown): void => {
    const rateLimit = isRateLimitLike(error);
    if (rateLimit.matched) {
      finishOnce('rate_limited', rateLimit.retryAfterMs);
    } else {
      finishOnce('neutral');
    }
  };
  const onAbort = (): void => {
    finishOnce('neutral');
    void reader.cancel().catch(() => {
      // ignore cancellation cleanup failure
    });
  };
  if (abortSignal) {
    if (abortSignal.aborted) {
      onAbort();
    } else {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  }
  return new ReadableStream<unknown>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (done) {
          finishOnce('success');
          controller.close();
          return;
        }
        const chunk = value as { readonly type?: unknown; readonly error?: unknown } | null;
        if (chunk && typeof chunk === 'object' && chunk.type === 'error') {
          finishFromError(chunk.error);
        }
        controller.enqueue(value);
      } catch (error) {
        finishFromError(error);
        if (!cancelled) {
          try {
            controller.error(error);
          } catch {
            // The consumer may have closed the stream concurrently.
          }
        }
      }
    },
    async cancel(reason) {
      cancelled = true;
      finishOnce('neutral');
      try {
        await reader.cancel(reason);
      } catch {
        // ignore cancellation cleanup failure
      }
    },
  });
}

/**
 * Wraps a resolved language model so every physical provider attempt acquires an admission
 * ticket. Multi-step tool loops call the wrapped model once per step, so each model step gets
 * a fresh ticket while local tool execution holds none. Streams keep their ticket until the
 * stream completes, errors, or is cancelled/aborted.
 */
export function wrapModelWithRequestAdmission(
  model: ProviderModel,
  options: RequestAdmissionMiddlewareOptions,
): LanguageModel {
  const baseRequest = {
    credentialHandle: options.credentialHandle,
    provider: options.provider,
    modelId: options.modelId,
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    ...(options.traceId !== undefined ? { traceId: options.traceId } : {}),
    ...(options.usageScope !== undefined ? { usageScope: options.usageScope } : {}),
  };
  const middleware: LanguageModelMiddleware = {
    specificationVersion: 'v4',
    wrapGenerate: async ({ doGenerate, params }) => {
      const callSignal = (params as unknown as { readonly abortSignal?: AbortSignal }).abortSignal;
      const signal = callSignal ?? options.abortSignal;
      const ticket = await options.admission.acquire({
        ...baseRequest,
        ...(signal !== undefined ? { abortSignal: signal } : {}),
      });
      try {
        const result = await doGenerate();
        ticket.finish('success');
        return result;
      } catch (error) {
        const rateLimit = isRateLimitLike(error);
        if (rateLimit.matched) {
          ticket.finish('rate_limited', rateLimit.retryAfterMs);
        } else {
          ticket.finish('neutral');
        }
        throw error;
      }
    },
    wrapStream: async ({ doStream, params }) => {
      const callSignal = (params as unknown as { readonly abortSignal?: AbortSignal }).abortSignal;
      const signal = callSignal ?? options.abortSignal;
      const ticket = await options.admission.acquire({
        ...baseRequest,
        ...(signal !== undefined ? { abortSignal: signal } : {}),
      });
      let result;
      try {
        result = await doStream();
      } catch (error) {
        const rateLimit = isRateLimitLike(error);
        if (rateLimit.matched) {
          ticket.finish('rate_limited', rateLimit.retryAfterMs);
        } else {
          ticket.finish('neutral');
        }
        throw error;
      }
      let observed: typeof result.stream;
      try {
        observed = observeAdmissionStream(
          result.stream as ReadableStream<unknown>,
          ticket,
          signal,
        ) as typeof result.stream;
      } catch (error) {
        ticket.finish('neutral');
        throw error;
      }
      return { ...result, stream: observed };
    },
  };
  return wrapLanguageModel({ model, middleware });
}

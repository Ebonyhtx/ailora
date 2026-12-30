import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LanguageModelUsage } from 'ai';
import { appendEventLog, withImmediateTx } from '../db/index.js';
import {
  estimateCostUsd,
  resolveApiProtocol,
  type LlmFetchStageTelemetry,
  type ModelRouteCandidate,
} from './catalog.js';
import {
  deriveUsageScope,
  normalizeUsage,
  type CacheStatus,
  type GenerateChatRequest,
  type ModelLayer,
  type UsageRowEntry,
} from './gateway-helpers.js';
import { routeSignature } from './gateway-routing.js';
import type { ModelRequestAdmissionEvent } from './request-admission.js';
import { extractThinkBlocks } from './thinking-bridge.js';

export function recordAdmissionEvent(db: DatabaseSync, event: ModelRequestAdmissionEvent): void {
  try {
    appendEventLog(db, {
      eventType: event.type,
      entityType: 'model_request',
      entityId: event.ticketId,
      payload: {
        ticket_id: event.ticketId,
        bucket: event.bucket,
        provider: event.provider,
        model_id: event.modelId,
        run_id: event.runId ?? null,
        trace_id: event.traceId ?? null,
        usage_scope: event.usageScope,
        wait_ms: event.waitMs,
        limit: event.limit,
        in_flight: event.inFlight,
        queued_at: event.queuedAt,
        admitted_at: event.admittedAt ?? null,
      },
    });
  } catch {
    // Observability must never affect model execution or admission accounting.
  }
}

export function recordFetchTelemetryEvent(
  db: DatabaseSync,
  input: {
    readonly telemetry: LlmFetchStageTelemetry;
    readonly attempt: number;
    readonly candidate: ModelRouteCandidate;
    readonly req: GenerateChatRequest;
    readonly layer: ModelLayer;
  },
): void {
  try {
    const usageScope = deriveUsageScope(input.req, input.layer);
    appendEventLog(db, {
      eventType: 'model_request_telemetry',
      entityType: 'model_request',
      entityId: `req_${randomUUID()}`,
      payload: {
        provider: input.candidate.provider,
        model_id: input.candidate.modelId,
        run_id: input.req.runId ?? null,
        trace_id: input.req.traceId ?? null,
        usage_scope: usageScope,
        attempt: input.attempt,
        request_started_at: input.telemetry.requestStartedAt,
        headers_ms: input.telemetry.headersMs,
        first_chunk_ms: input.telemetry.firstChunkMs,
        stream_ms: input.telemetry.streamMs,
        total_ms: input.telemetry.totalMs,
        timeout_phase: input.telemetry.timeoutPhase,
        http_status: input.telemetry.httpStatus,
        ok: input.telemetry.ok,
      },
    });
  } catch {
    // Observability must never affect model execution or admission accounting.
  }
}

export function resolveCacheTrackingKey(req: GenerateChatRequest, layer: ModelLayer): string {
  const explicit = req.cacheKey?.trim();
  if (explicit) return explicit;
  const scope = deriveUsageScope(req, layer);
  return req.runId ? `${scope}:run:${req.runId}` : `${scope}:plane:${req.plane}`;
}

export function computeEffectivePrefixSha256(req: GenerateChatRequest): string {
  const explicit = req.prefixSha256?.trim();
  if (explicit) return explicit;
  let sourceText = '';
  if (req.systemBlocks && req.systemBlocks.length > 0) {
    const cacheable = req.systemBlocks.filter(
      (b) => b.cacheControl !== false && b.text.trim().length > 0,
    );
    const chosen =
      cacheable.length > 0 ? cacheable : req.systemBlocks.filter((b) => b.text.trim().length > 0);
    sourceText = chosen.map((b) => b.text).join('\n\n');
  } else if (req.system && req.system.trim().length > 0) {
    sourceText = req.system;
  } else if (req.messages && req.messages[0]?.role === 'system') {
    const firstContent = req.messages[0].content;
    sourceText = typeof firstContent === 'string' ? firstContent : JSON.stringify(firstContent);
  }
  if (!sourceText) return '';
  return createHash('sha256').update(sourceText, 'utf8').digest('hex');
}

export class GatewayCacheTracker {
  private readonly lastCacheStateByKey = new Map<
    string,
    {
      readonly prefixSha256: string;
      readonly toolsSha256: string;
      readonly modelSig: string;
    }
  >();

  clear(): void {
    this.lastCacheStateByKey.clear();
  }

  computePrefixBreakAndStatus(params: {
    readonly req: GenerateChatRequest;
    readonly candidate: ModelRouteCandidate;
    readonly layer: ModelLayer;
    readonly tokens: ReturnType<typeof normalizeUsage>;
    readonly toolsSha256: string;
  }): {
    readonly cacheStatus: CacheStatus;
    readonly cacheBreakReason: string | null;
  } {
    const trackingKey = resolveCacheTrackingKey(params.req, params.layer);
    const prefixSha256 = computeEffectivePrefixSha256(params.req);
    const modelSig = routeSignature(params.candidate);
    const prev = this.lastCacheStateByKey.get(trackingKey);

    let structuralCause:
      'cold_start' | 'model_switched' | 'tools_changed' | 'prefix_changed' | null = null;
    if (!prev) {
      structuralCause = 'cold_start';
    } else if (prev.modelSig !== modelSig) {
      structuralCause = 'model_switched';
    } else if (prev.toolsSha256 !== params.toolsSha256) {
      structuralCause = 'tools_changed';
    } else if (prev.prefixSha256 !== prefixSha256) {
      structuralCause = 'prefix_changed';
    }

    if (this.lastCacheStateByKey.has(trackingKey)) {
      this.lastCacheStateByKey.delete(trackingKey);
    }
    this.lastCacheStateByKey.set(trackingKey, {
      prefixSha256,
      toolsSha256: params.toolsSha256,
      modelSig,
    });
    if (this.lastCacheStateByKey.size > 512) {
      const oldestKey = this.lastCacheStateByKey.keys().next().value;
      if (oldestKey !== undefined) this.lastCacheStateByKey.delete(oldestKey);
    }

    if (params.tokens.cacheReadTokens > 0) {
      const hitReason =
        structuralCause !== null && structuralCause !== 'cold_start' ? structuralCause : null;
      return { cacheStatus: 'hit', cacheBreakReason: hitReason };
    }

    const protocol = resolveApiProtocol(params.candidate.provider, params.candidate.apiProtocol);
    const cachingCapable =
      (params.candidate.capabilities?.promptCaching ?? true) &&
      (protocol === 'anthropic_messages' ||
        protocol === 'openai_responses' ||
        protocol === 'google_genai' ||
        params.tokens.hasCacheMetrics);

    if (params.tokens.inputTokens > 0 && (params.tokens.cacheWriteTokens > 0 || cachingCapable)) {
      return {
        cacheStatus: 'miss',
        cacheBreakReason: structuralCause ?? 'provider_evicted_or_ttl',
      };
    }

    return { cacheStatus: 'unknown', cacheBreakReason: structuralCause };
  }
}

export function insertModelUsageRow(db: DatabaseSync, entry: UsageRowEntry): void {
  const id = `use_${randomUUID()}`;
  const createdAt = new Date().toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO model_usage (
         id, run_id, plane, layer, usage_scope, provider, model,
         input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, thinking_tokens, cache_status,
         cache_break_reason, reasoning_effort,
         latency_ms, cost_usd, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      entry.runId ?? null,
      entry.plane,
      entry.layer,
      entry.usageScope ?? 'unknown',
      entry.provider,
      entry.model,
      entry.inputTokens,
      entry.outputTokens,
      entry.cacheReadTokens,
      entry.cacheWriteTokens ?? 0,
      entry.thinkingTokens ?? 0,
      entry.cacheStatus,
      entry.cacheBreakReason ?? null,
      entry.reasoningEffort ?? null,
      entry.latencyMs,
      entry.costUsd,
      createdAt,
    );
  });
}

export function recordStepUsages(params: {
  readonly cacheTracker: GatewayCacheTracker;
  readonly recordUsageRow: (entry: UsageRowEntry) => void;
  readonly req: GenerateChatRequest;
  readonly candidate: ModelRouteCandidate;
  readonly layer: ModelLayer;
  readonly latencyMs: number;
  readonly totalTokens: ReturnType<typeof normalizeUsage>;
  readonly toolsSha256: string;
  readonly steps: readonly {
    readonly usage: LanguageModelUsage;
    readonly text?: string | undefined;
  }[];
}): {
  readonly costUsd: number;
  readonly thinkingTokens: number;
} {
  const { cacheTracker, recordUsageRow, req, candidate, layer, totalTokens, toolsSha256, steps } =
    params;
  const usageScope = deriveUsageScope(req, layer);
  const thinkingFallback = (step: { readonly text?: string | undefined }): number => {
    if (!step.text) return 0;
    return extractThinkBlocks(step.text).estimatedThinkingTokens;
  };
  if (steps.length <= 1) {
    const costUsd = estimateCostUsd(candidate, {
      ...totalTokens,
      timestamp: new Date().toISOString(),
    });
    const thinkingTokens =
      totalTokens.reasoningTokens > 0
        ? totalTokens.reasoningTokens
        : steps[0]
          ? thinkingFallback(steps[0])
          : 0;
    const { cacheStatus, cacheBreakReason } = cacheTracker.computePrefixBreakAndStatus({
      req,
      candidate,
      layer,
      tokens: totalTokens,
      toolsSha256,
    });
    recordUsageRow({
      runId: req.runId,
      plane: req.plane,
      layer,
      usageScope,
      provider: candidate.provider,
      model: candidate.modelId,
      inputTokens: totalTokens.inputTokens,
      outputTokens: totalTokens.outputTokens,
      cacheReadTokens: totalTokens.cacheReadTokens,
      cacheWriteTokens: totalTokens.cacheWriteTokens,
      thinkingTokens,
      cacheStatus,
      cacheBreakReason,
      reasoningEffort: candidate.reasoningEffort ?? 'default',
      latencyMs: params.latencyMs,
      costUsd,
    });
    return { costUsd, thinkingTokens };
  }

  let totalCost = 0;
  let totalThinking = 0;
  const perStepLatency = Math.max(1, Math.round(params.latencyMs / steps.length));
  for (const step of steps) {
    const tokens = normalizeUsage(step.usage);
    const costUsd = estimateCostUsd(candidate, {
      ...tokens,
      timestamp: new Date().toISOString(),
    });
    const thinkingTokens =
      tokens.reasoningTokens > 0 ? tokens.reasoningTokens : thinkingFallback(step);
    totalCost += costUsd;
    totalThinking += thinkingTokens;
    const { cacheStatus, cacheBreakReason } = cacheTracker.computePrefixBreakAndStatus({
      req,
      candidate,
      layer,
      tokens,
      toolsSha256,
    });
    recordUsageRow({
      runId: req.runId,
      plane: req.plane,
      layer,
      usageScope,
      provider: candidate.provider,
      model: candidate.modelId,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      cacheReadTokens: tokens.cacheReadTokens,
      cacheWriteTokens: tokens.cacheWriteTokens,
      thinkingTokens,
      cacheStatus,
      cacheBreakReason,
      reasoningEffort: candidate.reasoningEffort ?? 'default',
      latencyMs: perStepLatency,
      costUsd,
    });
  }
  return {
    costUsd: Math.round(totalCost * 1_000_000) / 1_000_000,
    thinkingTokens: totalThinking,
  };
}

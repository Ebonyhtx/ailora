import type { LanguageModelUsage, ModelMessage } from 'ai';
import { AiloraError } from '@ailora/protocol';
import { resolveApiProtocol, type ModelRouteCandidate } from './catalog.js';
import type { ModelLayer, ServerPlane } from './gateway.js';
// Never leave provider max_tokens at a tiny SDK default (e.g. Anthropic 4096) while a
// reasoning budget consumes most of it; respect the route profile but cap runaway defaults.
export const MAX_DEFAULT_OUTPUT_TOKENS = 65_536;
export function defaultMaxOutputTokensForRoute(
  route: Pick<ModelRouteCandidate, 'maxOutputTokens'>,
): number {
  const configured = route.maxOutputTokens ?? 16_384;
  return Math.max(1_024, Math.min(configured, MAX_DEFAULT_OUTPUT_TOKENS));
}

export function resolveLayerFromRequest(
  layer: ModelLayer | undefined,
  plane: ServerPlane,
): ModelLayer {
  if (layer) return layer;
  switch (plane) {
    case 'interaction':
    case 'orchestrator':
      return 'main';
    case 'capabilities':
      return 'worker';
    case 'steward':
      return 'steward';
  }
}

export function normalizeUsage(usage: LanguageModelUsage | undefined): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly hasCacheMetrics: boolean;
} {
  const rawRead = usage?.inputTokenDetails?.cacheReadTokens;
  const rawWrite = usage?.inputTokenDetails?.cacheWriteTokens;
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadTokens: rawRead ?? 0,
    cacheWriteTokens: rawWrite ?? 0,
    reasoningTokens: usage?.outputTokenDetails?.reasoningTokens ?? 0,
    hasCacheMetrics: rawRead !== undefined || rawWrite !== undefined,
  };
}

/**
 * Applies Anthropic ephemeral prompt cache breakpoints (`<= 4` total) cleanly without
 * duplicating `system` messages when history already begins with a system entry.
 */
export function applyProviderCacheHints(
  route: Pick<ModelRouteCandidate, 'provider' | 'modelId' | 'apiProtocol' | 'capabilities'>,
  system: string | undefined,
  messages: ModelMessage[] | undefined,
): {
  readonly system: string | undefined;
  readonly messages: ModelMessage[] | undefined;
} {
  if (!messages || messages.length === 0) {
    return { system, messages };
  }
  const protocol = resolveApiProtocol(route.provider, route.apiProtocol);
  const cachingEnabled = route.capabilities?.promptCaching ?? true;
  if (protocol !== 'anthropic_messages' || !cachingEnabled) {
    return { system, messages };
  }

  const annotated: ModelMessage[] = messages.map((m) => ({ ...m }));
  let nextSystem = system;
  let breakpointsUsed = 0;

  if (nextSystem && nextSystem.length >= 1024 && annotated[0]?.role !== 'system') {
    annotated.unshift({
      role: 'system',
      content: nextSystem,
      providerOptions: {
        anthropic: {
          cacheControl: { type: 'ephemeral' },
        },
      },
    });
    nextSystem = undefined;
    breakpointsUsed += 1;
  }

  if (messages.length >= 4 && breakpointsUsed < 4) {
    const bpIdx = annotated.length - 2;
    const bpMsg = annotated[bpIdx];
    if (bpMsg) {
      annotated[bpIdx] = {
        ...bpMsg,
        providerOptions: {
          ...(bpMsg.providerOptions ?? {}),
          anthropic: {
            ...((bpMsg.providerOptions?.['anthropic'] as Record<string, unknown> | undefined) ??
              {}),
            cacheControl: { type: 'ephemeral' },
          },
        },
      } as ModelMessage;
      breakpointsUsed += 1;
    }
  }

  // Enforce hard <= 4 cache breakpoints cap across any pre-annotated message arrays
  let seenBp = 0;
  for (let i = 0; i < annotated.length; i += 1) {
    const msg = annotated[i] as unknown as Record<string, unknown>;
    const po = msg['providerOptions'] as Record<string, Record<string, unknown>> | undefined;
    if (po?.['anthropic']?.['cacheControl']) {
      seenBp += 1;
      if (seenBp > 4) {
        const nextAnthropic = { ...po['anthropic'] };
        delete nextAnthropic['cacheControl'];
        annotated[i] = {
          ...annotated[i]!,
          providerOptions: {
            ...po,
            anthropic: nextAnthropic,
          },
        } as ModelMessage;
      }
    }
  }

  return { system: nextSystem, messages: annotated };
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiloraError('ERR_LLM_TIMEOUT', 'Aborted before retry backoff'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AiloraError('ERR_LLM_TIMEOUT', 'Aborted during retry backoff'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function extractStepToolNames(step: {
  readonly toolCalls?: readonly { toolName: string }[];
}): string[] {
  return (step.toolCalls ?? []).map((tc) => tc.toolName);
}

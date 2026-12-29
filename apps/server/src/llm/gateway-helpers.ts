import type { LanguageModelUsage, ModelMessage } from 'ai';
import { AiloraError } from '@ailora/protocol';
import { resolveApiProtocol, type ModelRouteCandidate } from './catalog.js';
import type { ModelLayer, ServerPlane } from './gateway.js';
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

export interface SystemPromptBlock {
  readonly text: string;
  readonly cacheControl?: boolean | undefined;
}

/**
 * Applies Anthropic ephemeral prompt cache breakpoints (`<= 4` total) cleanly without
 * duplicating `system` messages when history already begins with a system entry.
 * Supports multi-block `systemBlocks` (ADR-0113) so `immutablePrefix` keeps its own cache
 * breakpoint independent of a changing `semiStaticAnchor`.
 */
export function applyProviderCacheHints(
  route: Pick<ModelRouteCandidate, 'provider' | 'modelId' | 'apiProtocol' | 'capabilities'>,
  system: string | undefined,
  messages: ModelMessage[] | undefined,
  systemBlocks?: readonly SystemPromptBlock[] | undefined,
): {
  readonly system: string | undefined;
  readonly messages: ModelMessage[] | undefined;
} {
  const nonEmptyBlocks = (systemBlocks ?? []).filter((b) => b.text.trim().length > 0);
  const effectiveSystem =
    nonEmptyBlocks.length > 0 ? nonEmptyBlocks.map((b) => b.text).join('\n\n') : system;

  if (!messages || messages.length === 0) {
    return { system: effectiveSystem, messages };
  }
  const protocol = resolveApiProtocol(route.provider, route.apiProtocol);
  const cachingEnabled = route.capabilities?.promptCaching ?? true;
  if (protocol !== 'anthropic_messages' || !cachingEnabled) {
    return { system: effectiveSystem, messages };
  }

  const annotated: ModelMessage[] = messages.map((m) => ({ ...m }));
  let nextSystem = effectiveSystem;
  let breakpointsUsed = 0;

  if (annotated[0]?.role !== 'system') {
    if (nonEmptyBlocks.length > 0) {
      const systemMessages: ModelMessage[] = [];
      for (const block of nonEmptyBlocks) {
        const shouldCache =
          block.cacheControl !== false && block.text.length >= 1024 && breakpointsUsed < 3;
        if (shouldCache) {
          breakpointsUsed += 1;
          systemMessages.push({
            role: 'system',
            content: block.text,
            providerOptions: {
              anthropic: {
                cacheControl: { type: 'ephemeral' },
              },
            },
          });
        } else {
          systemMessages.push({
            role: 'system',
            content: block.text,
          });
        }
      }
      if (breakpointsUsed > 0) {
        annotated.unshift(...systemMessages);
        nextSystem = undefined;
      }
    } else if (nextSystem && nextSystem.length >= 1024) {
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

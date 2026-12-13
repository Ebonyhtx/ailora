import type { ModelMessage } from 'ai';

export interface ExtractedThinkPayload {
  readonly visibleText: string;
  readonly thinkingText: string;
  readonly estimatedThinkingTokens: number;
}

/**
 * Strips `<think>...</think>` reasoning blocks emitted by OpenAI-compatible relays from
 * user-visible prose while preserving rough token accounting cleanly.
 */
export function extractThinkBlocks(rawText: string): ExtractedThinkPayload {
  const thinkChunks: string[] = [];
  let visible = rawText.replace(/<think\b[^>]*>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
    const clean = inner.trim();
    if (clean) thinkChunks.push(clean);
    return '';
  });

  // Handle truncated trailing `<think>` if stream aborted mid-thought
  const unclosedIdx = visible.search(/<think\b[^>]*>/i);
  if (unclosedIdx >= 0) {
    const partial = visible
      .slice(unclosedIdx)
      .replace(/^<think\b[^>]*>/i, '')
      .trim();
    if (partial) thinkChunks.push(partial);
    visible = visible.slice(0, unclosedIdx);
  }

  const thinkingText = thinkChunks.join('\n\n').trim();
  return {
    visibleText: visible.trim(),
    thinkingText,
    estimatedThinkingTokens: estimateThinkingTokens(thinkingText),
  };
}

export function estimateThinkingTokens(thinkingText: string): number {
  const trimmed = thinkingText.trim();
  if (!trimmed) return 0;
  // Rough cross-script heuristic (~3 chars/token mixed CJK/Latin)
  return Math.max(1, Math.ceil(trimmed.length / 3));
}

export interface AssistantReasoningRecord {
  readonly channel:
    'anthropic_thinking' | 'openai_reasoning' | 'gemini_thought' | 'compat_think_tag';
  readonly text?: string | undefined;
  readonly signature?: string | undefined;
  readonly data?: unknown | undefined;
}

/**
 * Normalizes multi-turn assistant reasoning parts across all 4 protocol channels
 * (Anthropic thinking+signature, OpenAI Responses encrypted reasoning, Gemini thoughtSignature,
 * and `<think>` relay tags) so multi-step tool loops keep reasoning intact safely.
 */
export function normalizeAssistantReasoningParts(parts: readonly unknown[]): {
  readonly reasoning: AssistantReasoningRecord[];
  readonly visibleParts: unknown[];
} {
  const reasoning: AssistantReasoningRecord[] = [];
  const visibleParts: unknown[] = [];

  for (const part of parts) {
    if (!part || typeof part !== 'object') {
      visibleParts.push(part);
      continue;
    }
    const obj = part as Record<string, unknown>;
    const partType = typeof obj['type'] === 'string' ? obj['type'] : '';

    if (partType === 'reasoning') {
      const providerMeta = obj['providerMetadata'] as
        Record<string, Record<string, unknown>> | undefined;
      if (providerMeta?.['anthropic']?.['signature'] || typeof obj['signature'] === 'string') {
        reasoning.push({
          channel: 'anthropic_thinking',
          text: typeof obj['text'] === 'string' ? obj['text'] : undefined,
          signature:
            (providerMeta?.['anthropic']?.['signature'] as string | undefined) ??
            (obj['signature'] as string | undefined),
        });
      } else if (providerMeta?.['openai']?.['itemId'] || obj['encryptedContent']) {
        reasoning.push({
          channel: 'openai_reasoning',
          text: typeof obj['text'] === 'string' ? obj['text'] : undefined,
          data: providerMeta?.['openai'] ?? obj['encryptedContent'],
        });
      } else if (providerMeta?.['google']?.['thoughtSignature']) {
        reasoning.push({
          channel: 'gemini_thought',
          text: typeof obj['text'] === 'string' ? obj['text'] : undefined,
          signature: String(providerMeta['google']['thoughtSignature']),
        });
      } else {
        reasoning.push({
          channel: 'compat_think_tag',
          text: typeof obj['text'] === 'string' ? obj['text'] : undefined,
        });
      }
      visibleParts.push(part);
      continue;
    }

    if (partType === 'text' && typeof obj['text'] === 'string' && /<think\b/i.test(obj['text'])) {
      const extracted = extractThinkBlocks(obj['text']);
      if (extracted.thinkingText) {
        reasoning.push({
          channel: 'compat_think_tag',
          text: extracted.thinkingText,
        });
      }
      if (extracted.visibleText) {
        visibleParts.push({ ...obj, text: extracted.visibleText });
      }
      continue;
    }

    visibleParts.push(part);
  }

  return { reasoning, visibleParts };
}

/**
 * Preserves provider reasoning parts across assistant messages in multi-step tool histories
 * while cleaning exposed `<think>` tags if switching protocols mid-session.
 */
export function sanitizeMessagesForCrossProtocolSwitch(
  messages: readonly ModelMessage[],
  targetProtocol: string,
): ModelMessage[] {
  return messages.map((msg) => {
    if (msg.role !== 'assistant' || typeof msg.content !== 'string') {
      return msg;
    }
    if (targetProtocol !== 'openai_chat' && /<think\b/i.test(msg.content)) {
      return {
        ...msg,
        content: extractThinkBlocks(msg.content).visibleText,
      };
    }
    return msg;
  });
}

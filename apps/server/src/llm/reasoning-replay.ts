import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from 'ai';

export type ReplayApiProtocol =
  'openai_responses' | 'openai_chat' | 'anthropic_messages' | 'google_genai';

export type ReplayProviderKind = 'openai' | 'anthropic' | 'google' | 'openai_compatible';

export interface ReasoningReplaySource {
  readonly protocol: ReplayApiProtocol;
  readonly provider: ReplayProviderKind;
  readonly modelId: string;
  readonly endpoint?: string | undefined;
}

export interface ReasoningReplayWrapOptions {
  readonly protocol: ReplayApiProtocol;
  readonly provider?: ReplayProviderKind | undefined;
  readonly modelId?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly omitReasoningContentPlaceholder?: boolean | undefined;
}

export const REASONING_SOURCE_METADATA_KEY = 'ailoraReasoningSource';
export const REASONING_REPLAY_METADATA_KEY = 'ailoraReasoningReplay';
export const RAW_TOOL_INPUT_METADATA_KEY = 'ailoraRawToolInput';

type JsonRecord = Record<string, unknown>;

interface RawToolCallPartLike {
  type?: unknown;
  input?: unknown;
  providerOptions?: unknown;
  providerMetadata?: unknown;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEndpoint(endpoint: string | undefined): string | undefined {
  const trimmed = endpoint?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/\/+$/, '');
}

type ProviderModel = Exclude<LanguageModel, string>;

function buildSource(
  model: ProviderModel,
  options: ReasoningReplayWrapOptions,
): ReasoningReplaySource {
  const endpoint = normalizeEndpoint(options.endpoint);
  return {
    protocol: options.protocol,
    provider: options.provider ?? (model.provider as ReplayProviderKind),
    modelId: options.modelId ?? model.modelId,
    ...(endpoint ? { endpoint } : {}),
  };
}

function readPartSource(part: JsonRecord): ReasoningReplaySource | undefined {
  const providerOptions = isRecord(part['providerOptions'])
    ? (part['providerOptions'] as JsonRecord)
    : undefined;
  const marker = providerOptions?.[REASONING_SOURCE_METADATA_KEY];
  if (!isRecord(marker)) return undefined;
  const protocol = marker['protocol'];
  const provider = marker['provider'];
  const modelId = marker['modelId'];
  if (typeof protocol !== 'string' || typeof provider !== 'string' || typeof modelId !== 'string') {
    return undefined;
  }
  const endpoint = typeof marker['endpoint'] === 'string' ? marker['endpoint'] : undefined;
  return {
    protocol: protocol as ReplayApiProtocol,
    provider: provider as ReplayProviderKind,
    modelId,
    ...(endpoint ? { endpoint: normalizeEndpoint(endpoint) } : {}),
  };
}

function sourcesMatch(
  recorded: ReasoningReplaySource | undefined,
  current: ReasoningReplaySource,
): boolean {
  // Legacy persisted reasoning without source identity cannot be proven to belong to the
  // current model/provider; fail closed and strip it rather than replaying cross-model state.
  if (!recorded) return false;
  return (
    recorded.protocol === current.protocol &&
    recorded.provider === current.provider &&
    recorded.modelId === current.modelId &&
    (recorded.endpoint ?? '') === (current.endpoint ?? '')
  );
}

function partMatchesSource(part: JsonRecord, current: ReasoningReplaySource): boolean {
  return sourcesMatch(readPartSource(part), current);
}

function hasRejectedRepairMarker(message: JsonRecord): boolean {
  const providerOptions = isRecord(message['providerOptions'])
    ? (message['providerOptions'] as JsonRecord)
    : undefined;
  const marker = providerOptions?.[REASONING_REPLAY_METADATA_KEY];
  if (!isRecord(marker)) return false;
  return marker['rejected'] === true || marker['reason'] === 'rejected';
}

function setMessageRepairMarker(
  message: JsonRecord,
  reason: 'cross_model' | 'rejected',
): JsonRecord {
  const existingProviderOptions = isRecord(message['providerOptions'])
    ? (message['providerOptions'] as JsonRecord)
    : {};
  return {
    ...message,
    providerOptions: {
      ...existingProviderOptions,
      [REASONING_REPLAY_METADATA_KEY]: {
        stripped: true,
        reason,
        ...(reason === 'rejected' ? { rejected: true } : {}),
      },
    },
  };
}

function stripGoogleThoughtSignature(part: JsonRecord): JsonRecord {
  const providerOptions = isRecord(part['providerOptions'])
    ? (part['providerOptions'] as JsonRecord)
    : undefined;
  const google = providerOptions?.['google'];
  if (!isRecord(google) || !('thoughtSignature' in google)) return part;
  const nextGoogle = { ...google };
  delete nextGoogle['thoughtSignature'];
  const nextProviderOptions = { ...(providerOptions ?? {}) };
  if (Object.keys(nextGoogle).length > 0) {
    nextProviderOptions['google'] = nextGoogle;
  } else {
    delete nextProviderOptions['google'];
  }
  const nextPart: JsonRecord = { ...part };
  if (Object.keys(nextProviderOptions).length > 0) {
    nextPart['providerOptions'] = nextProviderOptions;
  } else {
    delete nextPart['providerOptions'];
  }
  return nextPart;
}

function stripOpenAiItemReference(part: JsonRecord): JsonRecord {
  const providerOptions = isRecord(part['providerOptions'])
    ? (part['providerOptions'] as JsonRecord)
    : undefined;
  const openai = providerOptions?.['openai'];
  if (!isRecord(openai) || (!('itemId' in openai) && !('reasoningEncryptedContent' in openai))) {
    return part;
  }
  const nextOpenai = { ...openai };
  delete nextOpenai['itemId'];
  delete nextOpenai['reasoningEncryptedContent'];
  const nextProviderOptions = { ...(providerOptions ?? {}) };
  if (Object.keys(nextOpenai).length > 0) {
    nextProviderOptions['openai'] = nextOpenai;
  } else {
    delete nextProviderOptions['openai'];
  }
  const nextPart: JsonRecord = { ...part };
  if (Object.keys(nextProviderOptions).length > 0) {
    nextPart['providerOptions'] = nextProviderOptions;
  } else {
    delete nextPart['providerOptions'];
  }
  return nextPart;
}

function withoutOpenAiCompatibleReasoningPlaceholder(message: JsonRecord): JsonRecord {
  const existingProviderOptions = isRecord(message['providerOptions'])
    ? (message['providerOptions'] as JsonRecord)
    : undefined;
  const existingCompatible = existingProviderOptions?.['openaiCompatible'];
  if (!isRecord(existingCompatible) || !('reasoning_content' in existingCompatible)) {
    return message;
  }
  const nextCompatible = { ...existingCompatible };
  delete nextCompatible['reasoning_content'];
  const nextProviderOptions = { ...(existingProviderOptions ?? {}) };
  if (Object.keys(nextCompatible).length > 0) {
    nextProviderOptions['openaiCompatible'] = nextCompatible;
  } else {
    delete nextProviderOptions['openaiCompatible'];
  }
  const nextMessage: JsonRecord = { ...message };
  if (Object.keys(nextProviderOptions).length > 0) {
    nextMessage['providerOptions'] = nextProviderOptions;
  } else {
    delete nextMessage['providerOptions'];
  }
  return nextMessage;
}

function addOpenAiCompatibleReasoningPlaceholder(message: JsonRecord): JsonRecord {
  const existingProviderOptions = isRecord(message['providerOptions'])
    ? (message['providerOptions'] as JsonRecord)
    : {};
  const existingCompatible = isRecord(existingProviderOptions['openaiCompatible'])
    ? (existingProviderOptions['openaiCompatible'] as JsonRecord)
    : {};
  return {
    ...message,
    providerOptions: {
      ...existingProviderOptions,
      openaiCompatible: {
        ...existingCompatible,
        reasoning_content: '',
      },
    },
  };
}

function restoreRawToolCallInput(part: JsonRecord): JsonRecord {
  if (part['type'] !== 'tool-call') return part;
  const raw = readRawToolInputMarker(part['providerOptions']);
  if (!raw || !isJsonText(raw) || part['input'] === raw) return part;
  return { ...part, input: raw };
}

/**
 * Protocol-owned reasoning projection for one assistant message. Returns the original message
 * when no change is required so repeated projections are byte-identical (idempotent) and
 * provider prefix caches stay warm across tool-loop steps and checkpoint resumes.
 */
function projectAssistantMessage(
  message: JsonRecord,
  current: ReasoningReplaySource,
  options: {
    readonly omitReasoningContentPlaceholder: boolean;
    readonly isActiveTurn: boolean;
  },
): JsonRecord | null {
  if (!Array.isArray(message['content'])) return message;
  const { omitReasoningContentPlaceholder, isActiveTurn } = options;
  const rejected = hasRejectedRepairMarker(message);
  const stripAllReasoning = rejected;
  const protocol = current.protocol;
  const nextContent: unknown[] = [];
  let contentChanged = false;
  let keptActiveCompatibleReasoning = false;
  let strippedActiveCompatibleReasoning = false;
  let stripReason: 'cross_model' | 'rejected' | null = null;

  for (const rawPart of message['content']) {
    if (!isRecord(rawPart)) {
      nextContent.push(rawPart);
      continue;
    }
    const part = rawPart;
    const partType = part['type'];
    if (partType === 'reasoning') {
      if (protocol === 'openai_chat') {
        if (isActiveTurn && !stripAllReasoning && partMatchesSource(part, current)) {
          // Active tool turn (index > lastUserIndex) from the same unrejected model:
          // preserve reasoning parts untouched so `@ai-sdk/openai-compatible` serializes
          // `reasoning_content` natively, keeping multi-step thinking continuity and KV blocks.
          keptActiveCompatibleReasoning = true;
          nextContent.push(part);
          continue;
        }
        contentChanged = true;
        if (isActiveTurn) {
          strippedActiveCompatibleReasoning = true;
          stripReason = stripAllReasoning ? 'rejected' : 'cross_model';
        }
        continue;
      }
      if (stripAllReasoning) {
        contentChanged = true;
        stripReason = 'rejected';
        continue;
      }
      if (!partMatchesSource(part, current)) {
        contentChanged = true;
        stripReason = 'cross_model';
        continue;
      }
      nextContent.push(part);
      continue;
    }

    if (protocol === 'google_genai' && (stripAllReasoning || !partMatchesSource(part, current))) {
      const strippedPart = stripGoogleThoughtSignature(part);
      if (strippedPart !== part) {
        contentChanged = true;
        if (!stripAllReasoning && stripReason === null) stripReason = 'cross_model';
        nextContent.push(strippedPart);
        continue;
      }
    }
    if (
      protocol === 'openai_responses' &&
      (stripAllReasoning || !partMatchesSource(part, current))
    ) {
      const strippedPart = stripOpenAiItemReference(part);
      if (strippedPart !== part) {
        contentChanged = true;
        if (!stripAllReasoning && stripReason === null) stripReason = 'cross_model';
        nextContent.push(strippedPart);
        continue;
      }
    }
    nextContent.push(part);
  }

  if (!contentChanged) {
    if (protocol === 'openai_chat' && (keptActiveCompatibleReasoning || !isActiveTurn)) {
      return withoutOpenAiCompatibleReasoningPlaceholder(message);
    }
    return message;
  }

  if (protocol === 'openai_chat') {
    if (nextContent.length === 0) return null;
    let projected: JsonRecord = { ...message, content: nextContent };
    if (!isActiveTurn) {
      // Completed prior user turn (index < lastUserIndex): omit reasoning without
      // emitting an empty `reasoning_content` placeholder, matching provider template stripping.
      return withoutOpenAiCompatibleReasoningPlaceholder(projected);
    }
    const hasToolCall = nextContent.some((part) => isRecord(part) && part['type'] === 'tool-call');
    if (stripReason !== null) {
      projected = setMessageRepairMarker(projected, stripReason);
    }
    if (keptActiveCompatibleReasoning) {
      return withoutOpenAiCompatibleReasoningPlaceholder(projected);
    }
    return strippedActiveCompatibleReasoning && hasToolCall && !omitReasoningContentPlaceholder
      ? addOpenAiCompatibleReasoningPlaceholder(projected)
      : projected;
  }

  if (nextContent.length === 0) return null;
  const projected: JsonRecord = { ...message, content: nextContent };
  if (stripReason !== null) {
    return setMessageRepairMarker(projected, stripReason);
  }
  return projected;
}

/**
 * Projects a provider prompt into the protocol-owned deterministic reasoning replay view.
 * Raw tool-call argument bytes are restored for OpenAI-compatible requests at the same time.
 */
export function projectPromptForReasoningReplay<T extends readonly unknown[]>(
  prompt: T,
  options: {
    readonly source: ReasoningReplaySource;
    readonly omitReasoningContentPlaceholder?: boolean | undefined;
  },
): T {
  if (!Array.isArray(prompt)) return prompt;
  let lastUserIndex = -1;
  for (let index = 0; index < prompt.length; index += 1) {
    const candidate = prompt[index];
    if (isRecord(candidate) && candidate['role'] === 'user') {
      lastUserIndex = index;
    }
  }
  let changed = false;
  const nextMessages: unknown[] = [];
  for (let index = 0; index < prompt.length; index += 1) {
    const rawMessage = prompt[index];
    if (!isRecord(rawMessage) || rawMessage['role'] !== 'assistant') {
      nextMessages.push(rawMessage);
      continue;
    }
    let message = rawMessage;
    if (options.source.protocol === 'openai_chat' && Array.isArray(message['content'])) {
      const restoredContent = message['content'].map((part) =>
        isRecord(part) ? restoreRawToolCallInput(part) : part,
      );
      if (
        restoredContent.some(
          (part, partIndex) => part !== (message['content'] as unknown[])[partIndex],
        )
      ) {
        message = { ...message, content: restoredContent };
        changed = true;
      }
    }
    const isActiveTurn = index > lastUserIndex;
    const projected = projectAssistantMessage(message, options.source, {
      omitReasoningContentPlaceholder: options.omitReasoningContentPlaceholder === true,
      isActiveTurn,
    });
    if (projected === null) {
      changed = true;
      continue;
    }
    const finalMessage =
      options.source.protocol === 'openai_chat' && options.omitReasoningContentPlaceholder === true
        ? withoutOpenAiCompatibleReasoningPlaceholder(projected)
        : projected;
    if (finalMessage !== message) changed = true;
    nextMessages.push(finalMessage);
  }
  return (changed ? nextMessages : prompt) as T;
}

/**
 * Gateway repair path for a provider rejection caused by stale/cross-model reasoning metadata.
 * Removes reasoning/signature state from caller-owned messages and persists a deterministic
 * rejected-reasoning marker on each repaired assistant message. Worker conversations are
 * persisted after the call, so subsequent rounds keep the repaired prefix byte-stable.
 */
export function repairRejectedReasoningHistory(
  messages: unknown[],
  protocol?: ReplayApiProtocol,
): number {
  let repaired = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const rawMessage = messages[index];
    if (!isRecord(rawMessage) || rawMessage['role'] !== 'assistant') continue;
    if (!Array.isArray(rawMessage['content'])) continue;
    const nextContent: unknown[] = [];
    let changed = false;
    let removedReasoning = false;
    for (const rawPart of rawMessage['content']) {
      if (!isRecord(rawPart)) {
        nextContent.push(rawPart);
        continue;
      }
      if (rawPart['type'] === 'reasoning') {
        changed = true;
        removedReasoning = true;
        continue;
      }
      let stripped = stripGoogleThoughtSignature(rawPart);
      stripped = stripOpenAiItemReference(stripped);
      if (stripped !== rawPart) changed = true;
      nextContent.push(stripped);
    }
    if (!changed) continue;
    repaired += 1;
    if (nextContent.length === 0) {
      messages.splice(index, 1);
      continue;
    }
    let marked = setMessageRepairMarker({ ...rawMessage, content: nextContent }, 'rejected');
    const hasToolCall = nextContent.some((part) => isRecord(part) && part['type'] === 'tool-call');
    // Keep the OpenAI-compatible deterministic empty reasoning placeholder after repair so a
    // DeepSeek-style relay does not re-inject cached chain-of-thought on the next round.
    if (protocol === 'openai_chat' && removedReasoning && hasToolCall) {
      marked = addOpenAiCompatibleReasoningPlaceholder(marked);
    }
    rawMessage['content'] = nextContent;
    if (isRecord(marked['providerOptions'])) {
      rawMessage['providerOptions'] = marked['providerOptions'];
    }
  }
  return repaired;
}

/**
 * Detects provider 400 responses rejecting historical reasoning/signature metadata so the
 * gateway can repair the prompt instead of stripping the user's reasoning_effort setting.
 */
const UNSUPPORTED_REASONING_FIELD_RE =
  /(?:unsupported|not supported|unknown field|unrecognized|invalid field|cannot be used)[\s\S]{0,80}(?:reasoning[_\s]?(?:effort|content)|thinking[\s_-]*(?:type|budget|parameter|field))|(?:reasoning[_\s]?(?:effort|content)|thinking[\s_-]*(?:type|budget|parameter|field)|thinking)[\s\S]{0,80}(?:is not supported|not supported|unsupported|unknown field|unrecognized|invalid field)/i;

export function isUnsupportedReasoningFieldMessage(message: string): boolean {
  return UNSUPPORTED_REASONING_FIELD_RE.test(message);
}

export function isReasoningReplayRejectedMessage(message: string): boolean {
  const text = message.toLowerCase();
  // A provider rejecting an unsupported request field (e.g. reasoning_content) is not
  // historical reasoning metadata corruption; keep it on the field-strip path instead.
  if (isUnsupportedReasoningFieldMessage(message)) return false;
  const target =
    /(signature|encrypted_content|thought_signature|redacted_thinking|thinking[\s._-]*block|reasoning[\s._-]*(?:item|content|block))/i;
  if (!target.test(text)) return false;
  if (/expected\s+(?:a\s+)?thinking|expected\s+thinking\s+or\s+redacted_thinking/i.test(text)) {
    return true;
  }
  return /(invalid|mismatch|rejected|unsupported|unrecognized|corrupt|expired|missing|required|does not match|not found)/i.test(
    text,
  );
}

export function readRawToolInputMarker(providerOptions: unknown): string | undefined {
  if (!isRecord(providerOptions)) return undefined;
  const marker = providerOptions[RAW_TOOL_INPUT_METADATA_KEY];
  if (!isRecord(marker)) return undefined;
  const raw = marker['raw'];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

export function isJsonText(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

export function withoutRawToolInputMarker(
  providerOptions: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!isRecord(providerOptions)) return undefined;
  const rest = { ...providerOptions };
  delete rest[RAW_TOOL_INPUT_METADATA_KEY];
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function annotateGeneratedPart<T extends object>(part: T, source: ReasoningReplaySource): T {
  if (!isRecord(part)) return part;
  const record = part as RawToolCallPartLike & JsonRecord;
  const hasRawInput =
    record.type === 'tool-call' && typeof record.input === 'string' && record.input.length > 0;
  const existingMetadata = isRecord(record.providerMetadata) ? record.providerMetadata : {};
  const shouldAnnotateSource =
    record.type === 'reasoning' ||
    record.type === 'tool-call' ||
    Object.keys(existingMetadata).length > 0;
  if (!hasRawInput && !shouldAnnotateSource) return part;
  return {
    ...part,
    providerMetadata: {
      ...existingMetadata,
      ...(hasRawInput ? { [RAW_TOOL_INPUT_METADATA_KEY]: { raw: record.input } } : {}),
      ...(shouldAnnotateSource ? { [REASONING_SOURCE_METADATA_KEY]: source } : {}),
    },
  } as T;
}

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMergeMetadata(base: JsonRecord, incoming: JsonRecord): JsonRecord {
  const out: JsonRecord = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    if (FORBIDDEN_MERGE_KEYS.has(key) || value === undefined) continue;
    const prev = out[key];
    if (isRecord(prev) && isRecord(value)) {
      out[key] = deepMergeMetadata(prev, value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function annotateStreamChunk(
  chunk: unknown,
  source: ReasoningReplaySource,
  accumulatedByBlockId?: Map<string, JsonRecord>,
): unknown {
  if (!isRecord(chunk)) return chunk;
  const chunkType = typeof chunk['type'] === 'string' ? chunk['type'] : '';
  const chunkId = typeof chunk['id'] === 'string' ? chunk['id'] : undefined;
  const incomingMetadata = isRecord(chunk['providerMetadata'])
    ? chunk['providerMetadata']
    : undefined;
  const hasIncomingEntries =
    incomingMetadata !== undefined && Object.keys(incomingMetadata).length > 0;
  const record = chunk as RawToolCallPartLike & JsonRecord;
  const hasRawInput =
    chunkType === 'tool-call' && typeof record.input === 'string' && record.input.length > 0;

  const isBlockChunk =
    chunkId !== undefined &&
    (chunkType === 'reasoning-start' ||
      chunkType === 'reasoning-delta' ||
      chunkType === 'reasoning-end' ||
      chunkType === 'text-start' ||
      chunkType === 'text-delta' ||
      chunkType === 'text-end');
  const blockKey = isBlockChunk
    ? `${chunkType.startsWith('reasoning-') ? 'r' : 't'}:${chunkId}`
    : undefined;
  const priorBlockMetadata =
    blockKey !== undefined ? accumulatedByBlockId?.get(blockKey) : undefined;

  if (chunkType === 'reasoning-end' || chunkType === 'text-end') {
    if (blockKey !== undefined) {
      accumulatedByBlockId?.delete(blockKey);
    }
    if (incomingMetadata === undefined) {
      return chunk;
    }
    // Deep-merge incoming metadata (even if `{}`) into accumulated metadata so an empty
    // end-chunk metadata object never erases prior provider signatures or `ailoraReasoningSource`.
    const base = priorBlockMetadata ?? {};
    const merged = deepMergeMetadata(base, incomingMetadata);
    if (chunkType === 'reasoning-end' || Object.keys(merged).length > 0) {
      merged[REASONING_SOURCE_METADATA_KEY] = source;
    }
    if (Object.keys(merged).length === 0) {
      const nextChunk: JsonRecord = { ...chunk };
      delete nextChunk['providerMetadata'];
      return nextChunk;
    }
    return {
      ...chunk,
      providerMetadata: merged,
    };
  }

  const shouldAnnotateSource =
    hasIncomingEntries ||
    priorBlockMetadata !== undefined ||
    chunkType === 'reasoning-start' ||
    chunkType === 'tool-call';

  if (
    !hasRawInput &&
    !hasIncomingEntries &&
    incomingMetadata === undefined &&
    !shouldAnnotateSource
  ) {
    return chunk;
  }

  // On delta chunks with no incoming `providerMetadata`, avoid emitting a new `providerMetadata`
  // field so the stream collector preserves the accumulated metadata without redundant rewrites.
  if (
    (chunkType === 'reasoning-delta' || chunkType === 'text-delta') &&
    incomingMetadata === undefined
  ) {
    return chunk;
  }

  const base = priorBlockMetadata ?? {};
  const merged =
    incomingMetadata !== undefined ? deepMergeMetadata(base, incomingMetadata) : { ...base };
  if (hasRawInput) {
    merged[RAW_TOOL_INPUT_METADATA_KEY] = { raw: record.input };
  }
  if (shouldAnnotateSource) {
    merged[REASONING_SOURCE_METADATA_KEY] = source;
  }

  if (blockKey !== undefined && accumulatedByBlockId && Object.keys(merged).length > 0) {
    accumulatedByBlockId.set(blockKey, merged);
  }

  if (Object.keys(merged).length === 0) {
    if (incomingMetadata !== undefined) {
      const nextChunk: JsonRecord = { ...chunk };
      delete nextChunk['providerMetadata'];
      return nextChunk;
    }
    return chunk;
  }

  return {
    ...chunk,
    providerMetadata: merged,
  };
}

/**
 * Unified provider-owned reasoning replay middleware for all four wire protocols.
 * It:
 * - stamps generated reasoning/signature parts with the source model/provider identity;
 * - restores byte-identical OpenAI-compatible raw tool-call arguments;
 * - projects history per protocol (preserve same-origin active-turn `openai_chat` reasoning
 *   and strip completed prior turns; keep matching Anthropic thinking/signature, OpenAI
 *   Responses encrypted reasoning, and Google thought signatures; strip cross-model/rejected
 *   reasoning with a deterministic repair marker).
 */
export function wrapProviderReasoningReplay(
  model: ProviderModel,
  options: ReasoningReplayWrapOptions,
): LanguageModel {
  const source = buildSource(model, options);
  const middleware: LanguageModelMiddleware = {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => {
      const prompt = (params as unknown as { prompt?: unknown }).prompt;
      if (!Array.isArray(prompt)) return params;
      const projected = projectPromptForReasoningReplay(prompt, {
        source,
        ...(options.omitReasoningContentPlaceholder === true
          ? { omitReasoningContentPlaceholder: true }
          : {}),
      });
      return projected === prompt ? params : ({ ...params, prompt: projected } as typeof params);
    },
    wrapGenerate: async ({ doGenerate }) => {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.map((part) => annotateGeneratedPart(part, source)),
      };
    },
    wrapStream: async ({ doStream }) => {
      const result = await doStream();
      const accumulatedByBlockId = new Map<string, JsonRecord>();
      const stream = result.stream.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            controller.enqueue(annotateStreamChunk(chunk, source, accumulatedByBlockId));
          },
        }),
      );
      return { ...result, stream };
    },
  };
  return wrapLanguageModel({ model, middleware });
}

/**
 * Backward-compatible helper used by existing OpenAI-compatible cache-prefix callers/tests.
 * New code should call `wrapProviderReasoningReplay` with an explicit route source.
 */
export function wrapOpenAICompatibleRawToolInput(model: ProviderModel): LanguageModel {
  return wrapProviderReasoningReplay(model, {
    protocol: 'openai_chat',
    provider: model.provider === 'openai' ? 'openai' : 'openai_compatible',
    modelId: model.modelId,
  });
}

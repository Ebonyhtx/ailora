import { BUNDLED_CATALOG } from './bundled-catalog.js';
import { composeMatchedRulePatches } from './merge-patch.js';
import { evaluateReasoningParamMap } from './reasoning-param-map.js';
import type {
  ApiProtocol,
  BundledCatalogData,
  CascadingModelRule,
  CompileProviderOptionsInput,
  ExplicitReasoningLevel,
  ModelCatalogEntry,
  ModelCapabilities,
  ModelKind,
  ModelOptionContext,
  ModelOptionRule,
  ProviderKind,
  ProviderTemplate,
  ReasoningEffort,
  ResolveModelMetaInput,
  ResolvedModelMeta,
} from './types.js';

export function defaultProtocolForProvider(provider: ProviderKind): ApiProtocol {
  switch (provider) {
    case 'openai':
      return 'openai_responses';
    case 'anthropic':
      return 'anthropic_messages';
    case 'google':
      return 'google_genai';
    case 'openai_compatible':
      return 'openai_chat';
  }
}

export function resolveApiProtocol(
  provider: ProviderKind,
  explicit?: ApiProtocol | undefined,
): ApiProtocol {
  return explicit ?? defaultProtocolForProvider(provider);
}

function extractHost(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function findProviderTemplate(
  input: {
    readonly templateId?: string | undefined;
    readonly baseUrl?: string | undefined;
    readonly provider?: ProviderKind | undefined;
  },
  catalog: BundledCatalogData = BUNDLED_CATALOG,
): ProviderTemplate | null {
  if (input.templateId) {
    const direct = catalog.templates.find((t) => t.id === input.templateId);
    if (direct) return direct;
  }
  const host = extractHost(input.baseUrl);
  if (host) {
    const normalizedUrl = input.baseUrl?.trim().replace(/\/+$/, '').toLowerCase();
    if (normalizedUrl) {
      const byExactUrl = catalog.templates.find(
        (t) => t.defaultBaseUrl.replace(/\/+$/, '').toLowerCase() === normalizedUrl,
      );
      if (byExactUrl) return byExactUrl;
    }
    const byHost = catalog.templates.find((t) =>
      t.siteHosts.some((site) => host === site || host.endsWith(`.${site}`)),
    );
    if (byHost) return byHost;
  }
  if (input.provider && input.provider !== 'openai_compatible') {
    const byKind = catalog.templates.find((t) => t.providerKind === input.provider);
    if (byKind) return byKind;
  }
  return null;
}

function findMatchingModelEntry(
  modelId: string,
  templateId: string | null,
  catalog: BundledCatalogData,
): ModelCatalogEntry | null {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return null;

  for (const entry of catalog.models) {
    if (entry.providerIds && templateId && !entry.providerIds.includes(templateId)) {
      continue;
    }
    if (entry.id.toLowerCase() === normalized) {
      return entry;
    }
    if (entry.pattern) {
      try {
        if (new RegExp(entry.pattern, 'i').test(normalized)) {
          return entry;
        }
      } catch {
        // Ignore malformed custom patterns safely
      }
    }
  }

  // Fallback: match snapshot/date-suffixed IDs (e.g. `deepseek-v4.1-flash-1017` -> `deepseek-v4.1-flash`)
  const stripped = normalized.replace(/(?:-\d{4,8}|@\d+)$/, '');
  if (stripped && stripped !== normalized) {
    for (const entry of catalog.models) {
      if (entry.providerIds && templateId && !entry.providerIds.includes(templateId)) {
        continue;
      }
      if (entry.id.toLowerCase() === stripped) {
        return entry;
      }
    }
  }
  return null;
}

function inferFallbackMeta(
  modelId: string,
  protocol: ApiProtocol,
  explicitKind?: ModelKind | undefined,
): Omit<ResolvedModelMeta, 'matchedEntryId' | 'templateId' | 'protocol'> {
  const id = modelId.toLowerCase();
  const modelKind: ModelKind =
    explicitKind ??
    (/embedding|text-embedding|embed|bge-|nomic-embed/.test(id)
      ? 'embedding'
      : /dall-e|gpt-image|imagen|flux|recraft|seedream|wanx|cogview/.test(id)
        ? 'image'
        : /sora|veo|cogvideo|wan2|kling|runway|seedance/.test(id)
          ? 'video'
          : 'chat');

  let contextWindow = 128_000;
  let maxOutputTokens = 16_384;
  let vision = false;
  let pdf = false;
  let audio = false;
  let video = false;
  let reasoning = false;
  let reasoningLevels: readonly ExplicitReasoningLevel[] = [];

  let structuredOutput = false;
  let nativeWebSearch = false;
  let midConversationSystem = false;

  if (/claude/.test(id)) {
    const isGen5 = /(?:fable|mythos|opus|sonnet|haiku)-5/.test(id);
    const is46Plus = /4\.6|4-6|4\.7|4-7|4\.8|4-8/.test(id);
    contextWindow = isGen5 || is46Plus ? 1_000_000 : 200_000;
    maxOutputTokens = isGen5 || is46Plus ? 128_000 : 64_000;
    vision = true;
    pdf = true;
    reasoning = true;
    structuredOutput = true;
    midConversationSystem = /(?:opus-(?:4[.-]8|5)|(?:fable|mythos)-5)/.test(id);
    reasoningLevels =
      isGen5 || is46Plus
        ? ['low', 'medium', 'high', 'xhigh', 'max']
        : ['off', 'low', 'medium', 'high'];
  } else if (/gemini/.test(id)) {
    const isGen4 = /gemini-4/.test(id);
    contextWindow = isGen4 ? 1_048_576 : /3/.test(id) ? 2_000_000 : 1_048_576;
    maxOutputTokens = 65_536;
    vision = true;
    pdf = true;
    audio = true;
    video = true;
    structuredOutput = true;
    nativeWebSearch = true;
    reasoning = isGen4 || /2\.5|3|thinking/.test(id);
    if (isGen4) {
      reasoningLevels = /neon|hydrogen/.test(id)
        ? ['low', 'medium', 'high', 'xhigh']
        : ['low', 'medium', 'high'];
    } else if (reasoning) {
      reasoningLevels = ['off', 'low', 'medium', 'high'];
    }
  } else if (/gpt-6|gpt-5|o1|o3|o4/.test(id)) {
    contextWindow = /gpt-6|gpt-5\.[46]/.test(id) ? 1_050_000 : /gpt-5/.test(id) ? 400_000 : 200_000;
    maxOutputTokens = 128_000;
    vision = !/o1-mini/.test(id);
    pdf = true;
    structuredOutput = true;
    reasoning = true;
    reasoningLevels = /gpt-6/.test(id)
      ? ['low', 'medium', 'high', 'xhigh', 'max']
      : /gpt-5\.6/.test(id)
        ? ['none', 'low', 'medium', 'high', 'xhigh', 'max']
        : /gpt-5/.test(id)
          ? ['minimal', 'low', 'medium', 'high', 'xhigh']
          : ['low', 'medium', 'high'];
  } else if (/deepseek-(?:v4|flash)/.test(id)) {
    contextWindow = 1_000_000;
    maxOutputTokens = 384_000;
    vision = /4\.1|4-1|deepseek-flash/.test(id);
    nativeWebSearch = true;
    midConversationSystem = true;
    reasoning = true;
    reasoningLevels = ['disabled', 'low', 'high', 'max'];
  } else if (/glm-5|glm5/.test(id)) {
    contextWindow = /glm-5\.[34]/.test(id) ? 500_000 : 1_000_000;
    maxOutputTokens = 128_000;
    vision = /flash|v/.test(id);
    video = /flash|v/.test(id);
    pdf = /flash/.test(id);
    reasoning = true;
    reasoningLevels = /5\.[34]/.test(id) ? ['low', 'high', 'max'] : ['disabled', 'high', 'max'];
  } else if (/kimi-k3|\bk3\b/.test(id)) {
    contextWindow = 1_048_576;
    maxOutputTokens = 131_072;
    vision = true;
    video = true;
    reasoning = true;
    reasoningLevels = ['low', 'high', 'max'];
  } else if (/qwen3\.8/.test(id)) {
    contextWindow = /omni/.test(id) ? 65_536 : 1_000_000;
    maxOutputTokens = /omni/.test(id) ? 16_384 : 131_072;
    vision = true;
    video = true;
    audio = /omni/.test(id);
    structuredOutput = !/omni/.test(id);
    reasoning = true;
    reasoningLevels = /omni/.test(id)
      ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      : ['low', 'medium', 'xhigh'];
  } else if (/grok-4\.[67]/.test(id)) {
    contextWindow = 500_000;
    maxOutputTokens = 128_000;
    vision = true;
    structuredOutput = true;
    reasoning = true;
    reasoningLevels = ['low', 'medium', 'high', 'xhigh'];
  } else if (/thinking|reasoner|r1|qwq|mimo-v2|minimax-m[34]|doubao-seed|step-5/.test(id)) {
    reasoning = true;
    reasoningLevels = ['disabled', 'enabled'];
  } else if (/vl|vision/.test(id)) {
    vision = true;
  }

  return {
    modelKind,
    contextWindow,
    maxOutputTokens,
    capabilities: {
      vision,
      pdf,
      audio,
      video,
      tools: modelKind === 'chat',
      reasoning,
      imageGen: modelKind === 'image',
      videoGen: modelKind === 'video',
      promptCaching:
        modelKind === 'chat' &&
        (protocol === 'anthropic_messages' ||
          protocol === 'openai_responses' ||
          protocol === 'openai_chat' ||
          (protocol === 'google_genai' && /gemini-(?:2\.5|3|4)(?:[.-]|$)/.test(id))),
      structuredOutput,
      nativeWebSearch,
      midConversationSystem,
    },
    reasoningLevels,
    defaultReasoningLevel: reasoningLevels.includes('medium')
      ? 'medium'
      : reasoningLevels.includes('high')
        ? 'high'
        : (reasoningLevels[0] ?? 'off'),
    inputCostPer1M: 0,
    outputCostPer1M: 0,
    cacheReadCostPer1M: undefined,
  };
}

const CASCADING_TIER_ORDER: Record<CascadingModelRule['tier'], number> = {
  modelRules: 1,
  modelApiRules: 2,
  providerSiteRules: 3,
  templateModelRules: 4,
};

function evaluateCascadingRules(input: {
  readonly rules: readonly CascadingModelRule[] | undefined;
  readonly modelId: string;
  readonly protocol: ApiProtocol;
  readonly templateId: string | null;
  readonly baseUrl: string | undefined;
}): {
  readonly matchedSpecific: boolean;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly capabilities: Required<ModelCapabilities>;
  readonly reasoningLevels: readonly ExplicitReasoningLevel[];
  readonly defaultReasoningLevel: ExplicitReasoningLevel;
  readonly reasoningParamMap: string | undefined;
  readonly hasSpecificReasoningParamMap: boolean;
} {
  const rules = input.rules ?? [];
  const lowerId = input.modelId.trim().toLowerCase();
  const cleanUrl = input.baseUrl?.trim();

  let matchedSpecific = false;
  let contextWindow = 1_000_000;
  let maxOutputTokens = 128_000;
  let vision = false;
  let pdf = false;
  let audio = false;
  let video = false;
  let tools = true;
  let jsonSchema = false;
  let nativeWebSearch = false;
  let midConversationSystem = false;
  let reasoningLevels: readonly ExplicitReasoningLevel[] = [];
  let reasoningParamMap: string | undefined;
  let specificReasoningParamMap: string | undefined;

  const sorted = [...rules].sort(
    (a, b) => CASCADING_TIER_ORDER[a.tier] - CASCADING_TIER_ORDER[b.tier],
  );

  for (const rule of sorted) {
    if (rule.apiProtocol && rule.apiProtocol !== input.protocol) {
      continue;
    }
    if (rule.baseUrlMatch) {
      if (!cleanUrl) continue;
      try {
        if (!new RegExp(rule.baseUrlMatch, 'i').test(cleanUrl)) continue;
      } catch {
        continue;
      }
    }
    if (rule.templateId && rule.templateId !== input.templateId) {
      continue;
    }
    if (rule.modelId && rule.modelId.toLowerCase() !== lowerId) {
      continue;
    }
    if (rule.modelMatch) {
      try {
        const anchored = `^(?:${rule.modelMatch})$`;
        if (!new RegExp(anchored, 'i').test(lowerId)) continue;
      } catch {
        continue;
      }
    }

    const c = rule.config;
    const isWildcardCatchAll =
      rule.modelMatch === '.*' && !rule.baseUrlMatch && !rule.templateId && !rule.modelId;
    const hasSpecChange = Boolean(
      c.contextWindow !== undefined ||
      c.inputFormat ||
      c.maxOutputTokens !== undefined ||
      c.reasoningLevels !== undefined ||
      c.reasoningParamMap !== undefined ||
      c.supportsToolCall !== undefined ||
      c.supportsJsonSchemaOutput !== undefined ||
      c.supportsNativeWebSearch !== undefined ||
      c.supportsMidConversationSystem !== undefined,
    );
    if (!isWildcardCatchAll && hasSpecChange) {
      matchedSpecific = true;
    }
    if (c.contextWindow !== undefined) contextWindow = c.contextWindow;
    if (c.inputFormat) {
      if (c.inputFormat.supportsImage !== undefined) vision = c.inputFormat.supportsImage;
      if (c.inputFormat.supportsVideo !== undefined) video = c.inputFormat.supportsVideo;
      if (c.inputFormat.supportsAudio !== undefined) audio = c.inputFormat.supportsAudio;
      if (c.inputFormat.supportsPdf !== undefined) pdf = c.inputFormat.supportsPdf;
    }
    if (c.supportsToolCall !== undefined) tools = c.supportsToolCall;
    if (c.supportsJsonSchemaOutput !== undefined) jsonSchema = c.supportsJsonSchemaOutput;
    if (c.supportsNativeWebSearch !== undefined) nativeWebSearch = c.supportsNativeWebSearch;
    if (c.supportsMidConversationSystem !== undefined) {
      midConversationSystem = c.supportsMidConversationSystem;
    }
    if (c.maxOutputTokens !== undefined) maxOutputTokens = c.maxOutputTokens;
    if (c.reasoningLevels !== undefined) reasoningLevels = c.reasoningLevels;
    if (c.reasoningParamMap !== undefined) {
      reasoningParamMap = c.reasoningParamMap;
      if (!isWildcardCatchAll) {
        specificReasoningParamMap = c.reasoningParamMap;
      }
    }
  }

  const reasoning = reasoningLevels.some((l) => !['off', 'disabled', 'none'].includes(l));
  const defaultReasoningLevel: ExplicitReasoningLevel = reasoningLevels.includes('medium')
    ? 'medium'
    : reasoningLevels.includes('high')
      ? 'high'
      : (reasoningLevels[0] ?? 'off');

  return {
    matchedSpecific,
    contextWindow,
    maxOutputTokens,
    capabilities: {
      vision,
      pdf,
      audio,
      video,
      tools,
      reasoning,
      imageGen: false,
      videoGen: false,
      promptCaching:
        input.protocol === 'anthropic_messages' ||
        input.protocol === 'openai_responses' ||
        input.protocol === 'openai_chat' ||
        (input.protocol === 'google_genai' && /gemini-(?:2\.5|3|4)(?:[.-]|$)/.test(lowerId)),
      structuredOutput: jsonSchema,
      nativeWebSearch,
      midConversationSystem,
    },
    reasoningLevels,
    defaultReasoningLevel,
    reasoningParamMap: specificReasoningParamMap ?? reasoningParamMap,
    hasSpecificReasoningParamMap: specificReasoningParamMap !== undefined,
  };
}

const OFF_REASONING_LEVELS: ReadonlySet<ReasoningEffort> = new Set(['off', 'disabled', 'none']);

export function isOffReasoningLevel(level: ReasoningEffort | undefined): boolean {
  return level !== undefined && OFF_REASONING_LEVELS.has(level);
}

export function resolveEconomyLevel(
  levels: readonly ExplicitReasoningLevel[],
): ExplicitReasoningLevel | undefined {
  return levels[0];
}

/**
 * Canonicalizes a requested reasoning level against the model's effective declaration.
 * Off aliases map to the model-declared off alias; undeclared levels return undefined so
 * callers fail closed instead of silently downgrading the user's choice.
 */
export function canonicalizeReasoningLevel(
  level: ReasoningEffort,
  levels: readonly ExplicitReasoningLevel[],
): ReasoningEffort | undefined {
  if (level === 'default') return 'default';
  if (isOffReasoningLevel(level)) {
    const declaredOff = levels.find((candidate) => isOffReasoningLevel(candidate));
    if (declaredOff !== undefined) return declaredOff;
    // Non-reasoning models declare no levels; an explicit off selection is a valid no-op
    // (Settings stores this for such models) and resolves to the neutral default.
    return levels.length === 0 ? 'default' : undefined;
  }
  return levels.includes(level) ? level : undefined;
}

export function pickDefaultReasoningLevel(
  levels: readonly ExplicitReasoningLevel[],
): ExplicitReasoningLevel {
  return levels.includes('medium')
    ? 'medium'
    : levels.includes('high')
      ? 'high'
      : (levels[0] ?? 'off');
}

export function resolveEffectiveReasoningLevels(
  input: ResolveModelMetaInput,
): readonly ExplicitReasoningLevel[] {
  if (input.reasoningLevels !== undefined) return input.reasoningLevels;
  return resolveModelMeta(input).reasoningLevels;
}

function inferProtocolFromTemplateOrUrl(
  input: Pick<ResolveModelMetaInput, 'provider' | 'templateId' | 'baseUrl' | 'apiProtocol'>,
  template: ProviderTemplate | null,
): ApiProtocol {
  if (input.apiProtocol !== undefined) return input.apiProtocol;
  const normalizedUrl = input.baseUrl?.trim().replace(/\/+$/, '').toLowerCase();
  if (template) {
    if (input.templateId && !normalizedUrl) {
      return template.defaultProtocol;
    }
    const templateUrl = template.defaultBaseUrl.trim().replace(/\/+$/, '').toLowerCase();
    if (normalizedUrl && templateUrl && normalizedUrl === templateUrl) {
      return template.defaultProtocol;
    }
  }
  if (normalizedUrl && input.provider === 'openai_compatible') {
    try {
      const pathname = new URL(normalizedUrl).pathname.replace(/\/+$/, '').toLowerCase();
      if (pathname === '/anthropic' || pathname.endsWith('/anthropic')) {
        return 'anthropic_messages';
      }
    } catch {
      // Ignore malformed URL here; validation rejects it downstream.
    }
  }
  return defaultProtocolForProvider(input.provider);
}

/**
 * Resolves full model capabilities, real context/output bounds (unconstrained beyond 256K),
 * and valid per-model reasoning levels from the 5-tier cascading catalog.
 */
export function resolveModelMeta(input: ResolveModelMetaInput): ResolvedModelMeta {
  const catalog = input.catalog ?? BUNDLED_CATALOG;
  const template = findProviderTemplate(
    {
      templateId: input.templateId,
      baseUrl: input.baseUrl,
      provider: input.provider,
    },
    catalog,
  );
  const protocol = inferProtocolFromTemplateOrUrl(input, template);
  const cascade = evaluateCascadingRules({
    rules: catalog.cascadingRules,
    modelId: input.modelId,
    protocol,
    templateId: template?.id ?? null,
    baseUrl: input.baseUrl,
  });
  const entry = findMatchingModelEntry(input.modelId, template?.id ?? null, catalog);
  const fallbackMeta =
    cascade.matchedSpecific || entry
      ? null
      : inferFallbackMeta(input.modelId, protocol, input.modelKind);

  // Explicit user overlays (`entry.overridden`) or specialty non-chat entries always win;
  // otherwise cascading tier rules take authority over static flattened catalog rows.
  const useEntry =
    entry !== null &&
    (entry.overridden === true || entry.kind !== 'chat' || !cascade.matchedSpecific);
  const base = useEntry ? entry : cascade.matchedSpecific ? cascade : (entry ?? fallbackMeta!);
  const baseKind =
    entry?.kind && entry.kind !== 'chat'
      ? entry.kind
      : fallbackMeta
        ? fallbackMeta.modelKind
        : inferFallbackMeta(input.modelId, protocol, input.modelKind).modelKind;
  const allowManualOverride = input.smartConfig !== true;

  const modelKind = (allowManualOverride ? input.modelKind : undefined) ?? baseKind;
  const contextWindow =
    (allowManualOverride ? input.contextWindow : undefined) ?? base.contextWindow;
  const maxOutputTokens =
    (allowManualOverride ? input.maxOutputTokens : undefined) ?? base.maxOutputTokens;
  const ov = allowManualOverride ? input.capabilities : undefined;

  const capabilities: Required<ModelCapabilities> = {
    vision: ov?.vision ?? base.capabilities.vision,
    pdf: ov?.pdf ?? base.capabilities.pdf,
    audio: ov?.audio ?? base.capabilities.audio,
    video: ov?.video ?? base.capabilities.video,
    tools: ov?.tools ?? (modelKind === 'chat' ? base.capabilities.tools : false),
    reasoning:
      input.reasoningLevels !== undefined
        ? input.reasoningLevels.some((level) => !isOffReasoningLevel(level))
        : (ov?.reasoning ?? base.capabilities.reasoning),
    imageGen: ov?.imageGen ?? (modelKind === 'image' || base.capabilities.imageGen),
    videoGen: ov?.videoGen ?? (modelKind === 'video' || base.capabilities.videoGen),
    promptCaching:
      ov?.promptCaching ??
      (base.capabilities.promptCaching ||
        (entry?.overridden !== true &&
          modelKind === 'chat' &&
          protocol === 'google_genai' &&
          /gemini-(?:2\.5|3|4)(?:[.-]|$)/i.test(input.modelId))),
    structuredOutput: ov?.structuredOutput ?? base.capabilities.structuredOutput,
    nativeWebSearch: ov?.nativeWebSearch ?? base.capabilities.nativeWebSearch,
    midConversationSystem: ov?.midConversationSystem ?? base.capabilities.midConversationSystem,
  };

  let reasoningLevels = base.reasoningLevels;
  if (input.reasoningLevels !== undefined) {
    reasoningLevels = input.reasoningLevels;
  } else if (ov?.reasoning === false) {
    reasoningLevels = [];
  } else if (ov?.reasoning === true && reasoningLevels.length === 0 && modelKind === 'chat') {
    reasoningLevels = ['off', 'low', 'medium', 'high'];
  }
  const defaultReasoningLevel: ExplicitReasoningLevel =
    input.reasoningLevels !== undefined
      ? pickDefaultReasoningLevel(reasoningLevels)
      : (base.defaultReasoningLevel ?? pickDefaultReasoningLevel(reasoningLevels));

  const baseParamMap = useEntry
    ? entry.reasoningParamMap
    : cascade.hasSpecificReasoningParamMap
      ? cascade.reasoningParamMap
      : undefined;
  const reasoningParamMap =
    baseParamMap ??
    defaultReasoningParamMapForProtocol(input.modelId, protocol) ??
    cascade.reasoningParamMap;

  return {
    matchedEntryId:
      useEntry && entry
        ? entry.id
        : cascade.matchedSpecific
          ? input.modelId.trim()
          : (entry?.id ?? null),
    templateId: template?.id ?? null,
    protocol,
    modelKind,
    contextWindow,
    maxOutputTokens,
    capabilities,
    reasoningLevels,
    defaultReasoningLevel,
    ...(reasoningParamMap !== undefined ? { reasoningParamMap } : {}),
    inputCostPer1M: useEntry && entry ? (entry.inputCostPer1M ?? 0) : 0,
    outputCostPer1M: useEntry && entry ? (entry.outputCostPer1M ?? 0) : 0,
    cacheReadCostPer1M: useEntry && entry ? entry.cacheReadCostPer1M : undefined,
  };
}

function isAnthropicAdaptiveModelId(modelId: string): boolean {
  return /claude-(?:(?:fable|mythos|opus|sonnet|haiku)-5|(?:opus|sonnet|haiku)-4[.-][678])/i.test(
    modelId,
  );
}

function isGeminiLevelThinkingModelId(modelId: string): boolean {
  return /gemini-[34](?:[.-]|$)/i.test(modelId);
}

function defaultReasoningParamMapForProtocol(
  modelId: string,
  protocol: ApiProtocol,
): string | undefined {
  const id = modelId.toLowerCase();
  if (/embedding|text-embedding|dall-e|gpt-image|imagen|sora|veo/.test(id)) {
    return undefined;
  }
  switch (protocol) {
    case 'anthropic_messages':
      if (/deepseek|glm-5\.[234]|glm-4/.test(id)) {
        return 'reasoningLevel == "disabled"\n  ? {\n      "thinking": {\n        "type": "disabled"\n      }\n    }\n  : reasoningLevel == "enabled"\n    ? {\n        "thinking": {\n          "type": "enabled"\n        }\n      }\n    : {\n        "thinking": {\n          "type": "enabled"\n        },\n        "output_config": {\n          "effort": reasoningLevel == "minimal" ? "low" : reasoningLevel\n        }\n      }';
      }
      if (/claude/.test(id) && !isAnthropicAdaptiveModelId(id)) {
        return 'reasoningLevel == "disabled"\n  ? {\n      "thinking": {\n        "type": "disabled"\n      }\n    }\n  : {\n      "thinking": {\n        "type": "enabled"\n      }\n    }';
      }
      return 'reasoningLevel == "disabled"\n  ? {\n      "thinking": {\n        "type": "disabled"\n      }\n    }\n  : {\n      "thinking": {\n        "type": "adaptive"\n      },\n      "output_config": {\n        "effort": reasoningLevel == "enabled" ? "high" : reasoningLevel == "minimal" ? "low" : reasoningLevel\n      }\n    }';
    case 'openai_responses':
      return '{\n  "reasoning": {\n    "effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel\n  }\n}';
    case 'google_genai':
      return isGeminiLevelThinkingModelId(id)
        ? '{\n  "generationConfig": {\n    "thinkingConfig": {\n      "thinkingLevel": reasoningLevel\n    }\n  }\n}'
        : '{\n  "generationConfig": {\n    "thinkingConfig": {\n      "thinkingBudget": reasoningLevel == "disabled" || reasoningLevel == "off" ? 0 : 8192\n    }\n  }\n}';
    case 'openai_chat':
      return /deepseek-flash|deepseek-v4/.test(id)
        ? 'reasoningLevel == "disabled"\n  ? {\n      "thinking": {\n        "type": "disabled"\n      }\n    }\n  : {\n      "thinking": {\n        "type": "enabled"\n      },\n      "reasoning_effort": reasoningLevel\n    }'
        : '{\n  "reasoning_effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel\n}';
  }
}

function interpolatePlaceholders(
  obj: Record<string, unknown>,
  vars: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && v.startsWith('${') && v.endsWith('}')) {
      const varName = v.slice(2, -1).trim();
      out[k] = vars[varName];
    } else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = interpolatePlaceholders(v as Record<string, unknown>, vars);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function resolveReasoningBudgetTokens(effort: ReasoningEffort): {
  readonly anthropicBudget: number;
  readonly googleBudget: number;
} {
  switch (effort) {
    case 'minimal':
    case 'low':
      return { anthropicBudget: 2_048, googleBudget: 1_024 };
    case 'high':
    case 'enabled':
      return { anthropicBudget: 16_384, googleBudget: 12_288 };
    case 'xhigh':
    case 'max':
      return { anthropicBudget: 32_768, googleBudget: 24_576 };
    case 'off':
    case 'disabled':
    case 'none':
      return { anthropicBudget: 0, googleBudget: 0 };
    case 'medium':
    case 'default':
    default:
      return { anthropicBudget: 8_192, googleBudget: 4_096 };
  }
}

const O_SERIES_MODEL_RE = /^(?:openai\/)?o(?:1|3|4)(?:-mini|-pro)?$/i;
const GPT5_MODEL_RE = /^(?:openai\/)?gpt-5/i;
const GPT6_MODEL_RE = /^(?:openai\/)?gpt-6/i;

const VALID_ANTHROPIC_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_OPENAI_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const VALID_GOOGLE_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

function normalizeAnthropicEffort(raw: string): string | undefined {
  if (VALID_ANTHROPIC_EFFORTS.has(raw)) return raw;
  if (raw === 'minimal') return 'low';
  if (raw === 'enabled') return 'high';
  return undefined;
}

function normalizeOpenAiReasoningEffort(raw: string): string | undefined {
  if (VALID_OPENAI_EFFORTS.has(raw)) return raw;
  if (raw === 'enabled') return 'high';
  if (raw === 'off' || raw === 'disabled') return 'none';
  return undefined;
}

function normalizeGoogleThinkingLevel(
  raw: string,
  googleOffThinkingLevel: string,
): string | undefined {
  if (isOffReasoningLevel(raw as ReasoningEffort)) return googleOffThinkingLevel;
  if (VALID_GOOGLE_THINKING_LEVELS.has(raw)) return raw;
  if (raw === 'enabled') return 'high';
  if (raw === 'max') return 'xhigh';
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function applyEvaluatedReasoningParamMap(params: {
  readonly protocol: ApiProtocol;
  readonly provider: ProviderKind;
  readonly modelId: string;
  readonly effort: ReasoningEffort;
  readonly reasoningLevels: readonly ExplicitReasoningLevel[];
  readonly budgets: { readonly anthropicBudget: number; readonly googleBudget: number };
  readonly googleOffThinkingLevel: string;
  readonly explicitParamMap: boolean;
  readonly compatibleNamespaceSuppressed: boolean;
  readonly mapped: Record<string, unknown>;
  readonly finalOptions: Record<string, Record<string, unknown>>;
}): void {
  const {
    protocol,
    provider,
    modelId,
    effort,
    reasoningLevels,
    budgets,
    googleOffThinkingLevel,
    explicitParamMap,
    compatibleNamespaceSuppressed,
    mapped,
    finalOptions,
  } = params;

  switch (protocol) {
    case 'openai_chat': {
      if (provider !== 'openai') {
        if (compatibleNamespaceSuppressed) return;
        const existing = { ...(finalOptions['ailoraCompatible'] ?? {}) };
        delete existing['reasoningEffort'];
        for (const [key, value] of Object.entries(mapped)) {
          existing[key] = value;
        }
        if (Object.keys(existing).length > 0) {
          finalOptions['ailoraCompatible'] = existing;
        } else {
          delete finalOptions['ailoraCompatible'];
        }
        return;
      }
      const existing = { ...(finalOptions['openai'] ?? {}) };
      const reasoningObj = isPlainRecord(mapped['reasoning']) ? mapped['reasoning'] : undefined;
      const mappedEffort =
        typeof mapped['reasoning_effort'] === 'string'
          ? mapped['reasoning_effort']
          : typeof reasoningObj?.['effort'] === 'string'
            ? reasoningObj['effort']
            : undefined;
      if (mappedEffort !== undefined) {
        const normalizedEffort = normalizeOpenAiReasoningEffort(mappedEffort);
        if (!explicitParamMap && O_SERIES_MODEL_RE.test(modelId) && isOffReasoningLevel(effort)) {
          delete existing['reasoningEffort'];
        } else if (
          !explicitParamMap &&
          GPT5_MODEL_RE.test(modelId) &&
          !reasoningLevels.includes('none') &&
          isOffReasoningLevel(effort)
        ) {
          existing['reasoningEffort'] = 'minimal';
        } else if (!explicitParamMap && isOffReasoningLevel(effort)) {
          existing['reasoningEffort'] = 'none';
        } else if (
          !explicitParamMap &&
          normalizedEffort === 'max' &&
          !reasoningLevels.includes('max') &&
          !GPT6_MODEL_RE.test(modelId)
        ) {
          existing['reasoningEffort'] = 'high';
        } else if (normalizedEffort !== undefined) {
          existing['reasoningEffort'] = normalizedEffort;
        } else {
          delete existing['reasoningEffort'];
        }
      } else if (Object.keys(mapped).length === 0 && explicitParamMap) {
        delete existing['reasoningEffort'];
      }
      if (Object.keys(existing).length > 0) {
        finalOptions['openai'] = existing;
      } else {
        delete finalOptions['openai'];
      }
      return;
    }

    case 'openai_responses': {
      const existing = { ...(finalOptions['openai'] ?? {}) };
      const reasoningObj = isPlainRecord(mapped['reasoning']) ? mapped['reasoning'] : undefined;
      const mappedEffort =
        typeof reasoningObj?.['effort'] === 'string'
          ? reasoningObj['effort']
          : typeof mapped['reasoning_effort'] === 'string'
            ? mapped['reasoning_effort']
            : undefined;
      if (mappedEffort !== undefined) {
        const normalizedEffort = normalizeOpenAiReasoningEffort(mappedEffort);
        if (!explicitParamMap && O_SERIES_MODEL_RE.test(modelId) && isOffReasoningLevel(effort)) {
          delete existing['reasoningEffort'];
        } else if (
          !explicitParamMap &&
          GPT5_MODEL_RE.test(modelId) &&
          !reasoningLevels.includes('none') &&
          isOffReasoningLevel(effort)
        ) {
          existing['reasoningEffort'] = 'minimal';
        } else if (!explicitParamMap && isOffReasoningLevel(effort)) {
          existing['reasoningEffort'] = 'none';
        } else if (
          !explicitParamMap &&
          normalizedEffort === 'max' &&
          !reasoningLevels.includes('max') &&
          !GPT6_MODEL_RE.test(modelId)
        ) {
          existing['reasoningEffort'] = 'high';
        } else if (normalizedEffort !== undefined) {
          existing['reasoningEffort'] = normalizedEffort;
        } else {
          delete existing['reasoningEffort'];
        }
      } else if (Object.keys(mapped).length === 0 && explicitParamMap) {
        delete existing['reasoningEffort'];
      }
      if (Object.keys(existing).length > 0) {
        finalOptions['openai'] = existing;
      } else {
        delete finalOptions['openai'];
      }
      return;
    }

    case 'anthropic_messages': {
      if (Object.keys(mapped).length === 0) {
        if (explicitParamMap && finalOptions['anthropic']) {
          const existing = { ...finalOptions['anthropic'] };
          delete existing['thinking'];
          delete existing['effort'];
          if (Object.keys(existing).length > 0) {
            finalOptions['anthropic'] = existing;
          } else {
            delete finalOptions['anthropic'];
          }
        }
        return;
      }
      const existing = { ...(finalOptions['anthropic'] ?? {}) };
      delete existing['thinking'];
      delete existing['effort'];

      // Catalog models with level-only rules (e.g. Claude 5 / Kimi / Qwen) may omit a
      // `disabled` ternary branch; an explicit off/disabled/none request must still disable thinking.
      if (!explicitParamMap && isOffReasoningLevel(effort)) {
        existing['thinking'] = { type: 'disabled' };
        finalOptions['anthropic'] = existing;
        return;
      }

      const thinkingObj = isPlainRecord(mapped['thinking']) ? mapped['thinking'] : undefined;
      const outputConfigObj = isPlainRecord(mapped['output_config'])
        ? mapped['output_config']
        : undefined;
      const mappedEffort =
        typeof outputConfigObj?.['effort'] === 'string' ? outputConfigObj['effort'] : undefined;
      const thinkingType =
        typeof thinkingObj?.['type'] === 'string' ? thinkingObj['type'] : undefined;

      if (thinkingType === 'disabled') {
        existing['thinking'] = { type: 'disabled' };
      } else if (thinkingType === 'adaptive') {
        existing['thinking'] = { type: 'adaptive' };
      } else if (thinkingType === 'between_tools') {
        existing['thinking'] = { type: 'between_tools' };
      } else if (thinkingType === 'enabled') {
        const rawBudget = thinkingObj?.['budget_tokens'] ?? thinkingObj?.['budgetTokens'];
        const budgetTokens =
          typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
            ? Math.floor(rawBudget)
            : budgets.anthropicBudget;
        existing['thinking'] =
          budgetTokens > 0 ? { type: 'enabled', budgetTokens } : { type: 'enabled' };
      }

      if (mappedEffort !== undefined && thinkingType !== 'disabled') {
        // Toggle-only `type: 'enabled'` models (e.g. deepseek-reasoner, GLM-4.6V) must not emit
        // invalid `effort: 'enabled'`; omit `effort` when binary `'enabled'` is paired with `type: 'enabled'`.
        if (!(thinkingType === 'enabled' && mappedEffort === 'enabled')) {
          let normalizedEffort = normalizeAnthropicEffort(mappedEffort);
          if (
            thinkingType === 'between_tools' &&
            (normalizedEffort === 'xhigh' || normalizedEffort === 'max')
          ) {
            normalizedEffort = 'high';
          }
          if (normalizedEffort !== undefined) {
            existing['effort'] = normalizedEffort;
          }
        }
      }

      if (Object.keys(existing).length > 0) {
        finalOptions['anthropic'] = existing;
      } else {
        delete finalOptions['anthropic'];
      }
      return;
    }

    case 'google_genai': {
      if (Object.keys(mapped).length === 0) {
        if (explicitParamMap && finalOptions['google']) {
          const existing = { ...finalOptions['google'] };
          delete existing['thinkingConfig'];
          if (Object.keys(existing).length > 0) {
            finalOptions['google'] = existing;
          } else {
            delete finalOptions['google'];
          }
        }
        return;
      }
      const genConfig = isPlainRecord(mapped['generationConfig'])
        ? mapped['generationConfig']
        : undefined;
      const thinkingConfig = isPlainRecord(genConfig?.['thinkingConfig'])
        ? genConfig['thinkingConfig']
        : isPlainRecord(mapped['thinking'])
          ? mapped['thinking']
          : undefined;
      if (!thinkingConfig) return;

      const existing = { ...(finalOptions['google'] ?? {}) };
      if (typeof thinkingConfig['thinkingLevel'] === 'string') {
        const rawLevel = thinkingConfig['thinkingLevel'];
        const normalizedLevel =
          !explicitParamMap && isOffReasoningLevel(effort)
            ? googleOffThinkingLevel
            : (normalizeGoogleThinkingLevel(rawLevel, googleOffThinkingLevel) ??
              googleOffThinkingLevel);
        const includeThoughts =
          typeof thinkingConfig['includeThoughts'] === 'boolean'
            ? thinkingConfig['includeThoughts']
            : true;
        existing['thinkingConfig'] = {
          includeThoughts,
          thinkingLevel: normalizedLevel,
        };
      } else if (
        typeof thinkingConfig['thinkingBudget'] === 'number' &&
        Number.isFinite(thinkingConfig['thinkingBudget'])
      ) {
        const rawBudget =
          !explicitParamMap && isOffReasoningLevel(effort)
            ? 0
            : Math.floor(thinkingConfig['thinkingBudget']);
        if (rawBudget <= 0) {
          if (!explicitParamMap && isGeminiLevelThinkingModelId(modelId)) {
            existing['thinkingConfig'] = {
              includeThoughts: true,
              thinkingLevel: googleOffThinkingLevel,
            };
          } else {
            existing['thinkingConfig'] = { thinkingBudget: 0 };
          }
        } else {
          const includeThoughts =
            typeof thinkingConfig['includeThoughts'] === 'boolean'
              ? thinkingConfig['includeThoughts']
              : true;
          const resolvedBudget =
            explicitParamMap || budgets.googleBudget <= 0 ? rawBudget : budgets.googleBudget;
          existing['thinkingConfig'] = {
            includeThoughts,
            thinkingBudget: resolvedBudget,
          };
        }
      }

      if (Object.keys(existing).length > 0) {
        finalOptions['google'] = existing;
      } else {
        delete finalOptions['google'];
      }
      return;
    }
  }
}

export const PROVIDER_OPTIONS_CACHE_LIMIT = 256;
const compiledOptionsCache = new Map<
  string,
  { readonly protocol: ApiProtocol; readonly base: Record<string, Record<string, unknown>> }
>();

export function providerOptionsCacheSize(): number {
  return compiledOptionsCache.size;
}

export function clearProviderOptionsCache(): void {
  compiledOptionsCache.clear();
}

function cloneOptionSections(
  source: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const cloneValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(cloneValue);
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        out[key] = cloneValue(item);
      }
      return out;
    }
    return value;
  };
  const out: Record<string, Record<string, unknown>> = {};
  for (const [ns, section] of Object.entries(source)) {
    out[ns] = cloneValue(section) as Record<string, unknown>;
  }
  return out;
}

function providerOptionsCacheKey(input: CompileProviderOptionsInput): string {
  const capEntries = input.capabilities
    ? Object.keys(input.capabilities)
        .sort()
        .map((key) => [key, (input.capabilities as Record<string, unknown>)[key]])
        .filter((entry) => entry[1] !== undefined)
    : null;
  return JSON.stringify([
    input.provider,
    input.templateId ?? null,
    input.baseUrl ?? null,
    input.apiProtocol ?? null,
    input.modelId,
    input.modelKind ?? null,
    input.contextWindow ?? null,
    input.maxOutputTokens ?? null,
    input.reasoningEffort ?? null,
    input.reasoningLevels ?? null,
    input.reasoningParamMap ?? null,
    capEntries,
  ]);
}

/**
 * Evaluates all 5 rule tiers via predicate functions + RFC 7396 Merge Patch to emit
 * deterministic provider SDK options and cache keys for any model/protocol combo.
 * The rule/map evaluation result (excluding per-request promptCacheKey) is compiled once
 * per immutable model binding input and cached in a bounded insertion-order map.
 */
export function compileProviderRequestOptions(
  input: CompileProviderOptionsInput,
): Record<string, Record<string, unknown>> | undefined {
  const catalog = input.catalog ?? BUNDLED_CATALOG;
  const cacheable = input.catalog === undefined || input.catalog === BUNDLED_CATALOG;
  const cacheKey = cacheable ? providerOptionsCacheKey(input) : undefined;
  let cached = cacheKey !== undefined ? compiledOptionsCache.get(cacheKey) : undefined;

  if (cached === undefined) {
    const meta = resolveModelMeta({
      provider: input.provider,
      templateId: input.templateId,
      baseUrl: input.baseUrl,
      apiProtocol: input.apiProtocol,
      modelId: input.modelId,
      modelKind: input.modelKind,
      contextWindow: input.contextWindow,
      maxOutputTokens: input.maxOutputTokens,
      capabilities: input.capabilities,
      reasoningLevels: input.reasoningLevels,
      catalog,
    });

    const requestedEffort: ReasoningEffort = input.reasoningEffort ?? 'default';
    const effort: ReasoningEffort =
      canonicalizeReasoningLevel(requestedEffort, meta.reasoningLevels) ?? requestedEffort;
    const budgets = resolveReasoningBudgetTokens(effort);
    const siteHost = extractHost(input.baseUrl);
    const googleOffThinkingLevel = meta.reasoningLevels.includes('minimal')
      ? 'minimal'
      : meta.reasoningLevels.includes('low')
        ? 'low'
        : 'minimal';
    const anthropicEffort = normalizeAnthropicEffort(effort) ?? 'medium';
    const googleThinkingLevel =
      normalizeGoogleThinkingLevel(effort, googleOffThinkingLevel) ?? 'medium';

    const context: ModelOptionContext & Record<string, unknown> = {
      provider: input.provider,
      templateId: meta.templateId ?? '',
      apiProtocol: meta.protocol,
      modelId: input.modelId,
      modelKind: meta.modelKind,
      siteHost: siteHost ?? '',
      reasoningEffort: effort,
      anthropicEffort,
      reasoningBudgetTokens: budgets.anthropicBudget,
      googleThinkingBudget: budgets.googleBudget,
      googleThinkingLevel,
      googleOffThinkingLevel,
      contextWindow: meta.contextWindow,
      maxOutputTokens: meta.maxOutputTokens,
      capabilities: meta.capabilities,
    };

    const matched: ModelOptionRule[] = [];
    for (const rule of catalog.rules) {
      if (rule.when(context)) {
        matched.push(rule);
      }
    }
    // A rule that explicitly deletes the whole `ailoraCompatible` namespace (e.g. the
    // deepseek-reasoner/r1 no-off-override model rule) must also suppress the raw per-model
    // reasoning map so it cannot re-introduce a field the rule intentionally removed.
    const compatibleNamespaceSuppressed = matched.some(
      (rule) => rule.mergePatch['ailoraCompatible'] === null,
    );

    let compiled = composeMatchedRulePatches(matched);
    compiled = interpolatePlaceholders(compiled, context);

    // Clean out null keys left by template interpolation edge cases and ensure structured shape
    const finalOptions: Record<string, Record<string, unknown>> = {};
    for (const [providerNs, section] of Object.entries(compiled)) {
      if (section !== null && typeof section === 'object' && !Array.isArray(section)) {
        const cleaned = section as Record<string, unknown>;
        if (Object.keys(cleaned).length > 0) {
          finalOptions[providerNs] = cleaned;
        }
      }
    }

    // Unified 4-protocol `reasoningParamMap` evaluation: translates each model's wire-level
    // reasoningParamMap expression into the target AI SDK provider options shape across
    // `openai_chat`, `openai_responses`, `anthropic_messages`, and `google_genai`.
    const reasoningParamMap = input.reasoningParamMap ?? meta.reasoningParamMap;
    if (effort !== 'default' && reasoningParamMap !== undefined) {
      const mapped = evaluateReasoningParamMap(reasoningParamMap, effort, {
        offAlias: meta.reasoningLevels.find((level) => isOffReasoningLevel(level)) ?? 'none',
      });
      if (mapped !== undefined) {
        applyEvaluatedReasoningParamMap({
          protocol: meta.protocol,
          provider: input.provider,
          modelId: input.modelId,
          effort,
          reasoningLevels: meta.reasoningLevels,
          budgets,
          googleOffThinkingLevel,
          explicitParamMap: input.reasoningParamMap !== undefined,
          compatibleNamespaceSuppressed,
          mapped,
          finalOptions,
        });
      }
    }

    cached = { protocol: meta.protocol, base: finalOptions };
    if (cacheKey !== undefined) {
      if (compiledOptionsCache.size >= PROVIDER_OPTIONS_CACHE_LIMIT) {
        const oldest = compiledOptionsCache.keys().next().value;
        if (oldest !== undefined) compiledOptionsCache.delete(oldest);
      }
      compiledOptionsCache.set(cacheKey, cached);
    }
  }

  const finalOptions = cloneOptionSections(cached.base);
  // Inject promptCacheKey uniformly across OpenAI Responses and Chat protocols
  if (
    input.cacheKey &&
    (cached.protocol === 'openai_responses' || cached.protocol === 'openai_chat')
  ) {
    if (cached.protocol === 'openai_responses' || input.provider === 'openai') {
      finalOptions['openai'] = {
        ...(finalOptions['openai'] ?? {}),
        promptCacheKey: input.cacheKey,
      };
    } else {
      finalOptions['ailoraCompatible'] = {
        ...(finalOptions['ailoraCompatible'] ?? {}),
        promptCacheKey: input.cacheKey,
      };
    }
  }

  return Object.keys(finalOptions).length > 0 ? finalOptions : undefined;
}

import { BUNDLED_CATALOG } from './bundled-catalog.js';
import { evaluateCelExpression } from './cel.js';
import { composeMatchedRulePatches } from './merge-patch.js';
import type {
  ApiProtocol,
  BundledCatalogData,
  CompileProviderOptionsInput,
  ExplicitReasoningLevel,
  ModelCatalogEntry,
  ModelCapabilities,
  ModelKind,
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

  if (/claude/.test(id)) {
    contextWindow = /4\.6|4-6/.test(id) ? 1_000_000 : 200_000;
    maxOutputTokens = /4\.6|4-6/.test(id) ? 128_000 : 64_000;
    vision = true;
    pdf = true;
    reasoning = true;
    reasoningLevels = ['off', 'low', 'medium', 'high'];
  } else if (/gemini/.test(id)) {
    contextWindow = 1_048_576;
    maxOutputTokens = 65_536;
    vision = true;
    pdf = true;
    audio = true;
    video = true;
    reasoning = /2\.5|3|thinking/.test(id);
    if (reasoning) reasoningLevels = ['off', 'low', 'medium', 'high'];
  } else if (/gpt-5|o1|o3|o4/.test(id)) {
    contextWindow = /gpt-5/.test(id) ? 400_000 : 200_000;
    maxOutputTokens = 128_000;
    vision = !/o1-mini/.test(id);
    pdf = true;
    reasoning = true;
    reasoningLevels = /gpt-5/.test(id)
      ? ['minimal', 'low', 'medium', 'high', 'xhigh']
      : ['low', 'medium', 'high'];
  } else if (/thinking|reasoner|r1|qwq/.test(id)) {
    reasoning = true;
    reasoningLevels = ['low', 'medium', 'high'];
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
          protocol === 'openai_chat'),
    },
    reasoningLevels,
    defaultReasoningLevel: reasoningLevels.includes('medium')
      ? 'medium'
      : (reasoningLevels[0] ?? 'off'),
    inputCostPer1M: 0,
    outputCostPer1M: 0,
    cacheReadCostPer1M: undefined,
  };
}

/**
 * Resolves full model capabilities, real context/output bounds (unconstrained beyond 256K),
 * and valid per-model reasoning levels from the 5-tier catalog.
 */
export function resolveModelMeta(input: ResolveModelMetaInput): ResolvedModelMeta {
  const catalog = input.catalog ?? BUNDLED_CATALOG;
  const protocol = resolveApiProtocol(input.provider, input.apiProtocol);
  const template = findProviderTemplate(
    {
      templateId: input.templateId,
      baseUrl: input.baseUrl,
      provider: input.provider,
    },
    catalog,
  );
  const entry = findMatchingModelEntry(input.modelId, template?.id ?? null, catalog);
  const fallbackMeta = entry ? null : inferFallbackMeta(input.modelId, protocol, input.modelKind);
  const base = entry ?? fallbackMeta!;
  const baseKind = entry ? entry.kind : fallbackMeta!.modelKind;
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
    reasoning: ov?.reasoning ?? base.capabilities.reasoning,
    imageGen: ov?.imageGen ?? (modelKind === 'image' || base.capabilities.imageGen),
    videoGen: ov?.videoGen ?? (modelKind === 'video' || base.capabilities.videoGen),
    promptCaching: ov?.promptCaching ?? base.capabilities.promptCaching,
  };

  let reasoningLevels = base.reasoningLevels;
  if (ov?.reasoning === false) {
    reasoningLevels = [];
  } else if (ov?.reasoning === true && reasoningLevels.length === 0 && modelKind === 'chat') {
    reasoningLevels = ['off', 'low', 'medium', 'high'];
  }

  return {
    matchedEntryId: entry?.id ?? null,
    templateId: template?.id ?? null,
    protocol,
    modelKind,
    contextWindow,
    maxOutputTokens,
    capabilities,
    reasoningLevels,
    defaultReasoningLevel: base.defaultReasoningLevel ?? reasoningLevels[0] ?? 'off',
    inputCostPer1M: base.inputCostPer1M ?? 0,
    outputCostPer1M: base.outputCostPer1M ?? 0,
    cacheReadCostPer1M: base.cacheReadCostPer1M,
  };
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

function resolveBudgetTokens(effort: ReasoningEffort): {
  readonly anthropicBudget: number;
  readonly googleBudget: number;
} {
  switch (effort) {
    case 'minimal':
    case 'low':
      return { anthropicBudget: 2_048, googleBudget: 1_024 };
    case 'high':
      return { anthropicBudget: 16_384, googleBudget: 12_288 };
    case 'xhigh':
      return { anthropicBudget: 32_768, googleBudget: 24_576 };
    case 'medium':
    case 'default':
    case 'off':
    default:
      return { anthropicBudget: 8_192, googleBudget: 4_096 };
  }
}

/**
 * Evaluates all 5 rule tiers via Restricted CEL + RFC 7396 Merge Patch to emit
 * deterministic provider SDK options and cache keys for any model/protocol combo.
 */
export function compileProviderRequestOptions(
  input: CompileProviderOptionsInput,
): Record<string, Record<string, unknown>> | undefined {
  const catalog = input.catalog ?? BUNDLED_CATALOG;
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
    catalog,
  });

  const effort: ReasoningEffort = input.reasoningEffort ?? 'default';
  const budgets = resolveBudgetTokens(effort);
  const siteHost = extractHost(input.baseUrl);

  const celContext: Record<string, unknown> = {
    provider: input.provider,
    templateId: meta.templateId ?? '',
    apiProtocol: meta.protocol,
    modelId: input.modelId,
    modelKind: meta.modelKind,
    siteHost: siteHost ?? '',
    reasoningEffort: effort,
    reasoningBudgetTokens: budgets.anthropicBudget,
    googleThinkingBudget: budgets.googleBudget,
    contextWindow: meta.contextWindow,
    maxOutputTokens: meta.maxOutputTokens,
    capabilities: meta.capabilities,
  };

  const matched: ModelOptionRule[] = [];
  for (const rule of catalog.rules) {
    if (evaluateCelExpression(rule.when, celContext)) {
      matched.push(rule);
    }
  }

  let compiled = composeMatchedRulePatches(matched);
  compiled = interpolatePlaceholders(compiled, celContext);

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

  // Inject promptCacheKey uniformly across OpenAI Responses and Chat protocols
  if (input.cacheKey && (meta.protocol === 'openai_responses' || meta.protocol === 'openai_chat')) {
    if (meta.protocol === 'openai_responses' || input.provider === 'openai') {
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

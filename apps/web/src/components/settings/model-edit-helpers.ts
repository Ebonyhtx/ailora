import {
  BUNDLED_CATALOG,
  resolveModelMeta,
  type BundledCatalogData,
  type ModelCatalogEntry,
} from '@ailora/model-option-map';
import { localizeApiProtocol, localizeProviderKind } from '../../lib/i18n.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import type {
  ApiProtocol,
  CatalogModelSpec,
  ProviderKind,
  ReasoningEffort,
} from '../../lib/types.js';
export function formatProviderMeta(
  kind: ProviderKind,
  protocol: ApiProtocol,
  copy: SettingsCopyBundle,
): string {
  const kindLabel = localizeProviderKind(kind, copy);
  const protocolLabel = localizeApiProtocol(protocol, copy);
  return protocolLabel.toLowerCase().includes(kindLabel.toLowerCase())
    ? protocolLabel
    : `${kindLabel} · ${protocolLabel}`;
}

export function buildEffectiveCatalog(
  catalogModels: readonly CatalogModelSpec[] | undefined,
): BundledCatalogData {
  if (!catalogModels || catalogModels.length === 0) {
    return BUNDLED_CATALOG;
  }
  const byId = new Map<string, ModelCatalogEntry>();
  for (const m of BUNDLED_CATALOG.models) {
    byId.set(m.id.toLowerCase(), m);
  }
  for (const m of catalogModels) {
    const key = m.id.toLowerCase();
    if (!byId.has(key)) {
      byId.set(key, {
        id: m.id,
        ...(m.pattern ? { pattern: m.pattern } : {}),
        ...(m.label ? { label: m.label } : {}),
        kind: m.kind,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        capabilities: {
          vision: Boolean(m.capabilities.vision),
          pdf: Boolean(m.capabilities.pdf),
          audio: Boolean(m.capabilities.audio),
          video: Boolean(m.capabilities.video),
          tools: m.capabilities.tools ?? true,
          reasoning: Boolean(m.capabilities.reasoning),
          imageGen: Boolean(m.capabilities.imageGen),
          videoGen: Boolean(m.capabilities.videoGen),
          promptCaching: m.capabilities.promptCaching ?? true,
          structuredOutput: Boolean(m.capabilities.structuredOutput),
          nativeWebSearch: Boolean(m.capabilities.nativeWebSearch),
          midConversationSystem: Boolean(m.capabilities.midConversationSystem),
        },
        reasoningLevels: m.reasoningLevels.filter(
          (l): l is Exclude<ReasoningEffort, 'default'> => l !== 'default',
        ),
        ...(m.defaultReasoningLevel && m.defaultReasoningLevel !== 'default'
          ? { defaultReasoningLevel: m.defaultReasoningLevel }
          : {}),
        ...(m.reasoningParamMap ? { reasoningParamMap: m.reasoningParamMap } : {}),
      });
    }
  }
  return {
    ...BUNDLED_CATALOG,
    models: [...byId.values()],
  };
}

export function resolveModelMetaForUi(input: {
  readonly modelId: string;
  readonly providerKind: ProviderKind;
  readonly apiProtocol: ApiProtocol;
  readonly templateId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly catalogModels?: readonly CatalogModelSpec[] | undefined;
}) {
  const effectiveCatalog = buildEffectiveCatalog(input.catalogModels);
  return resolveModelMeta({
    provider: input.providerKind,
    templateId: input.templateId,
    baseUrl: input.baseUrl,
    apiProtocol: input.apiProtocol,
    modelId: input.modelId,
    smartConfig: true,
    catalog: effectiveCatalog,
  });
}

export function matchCatalogSpec(
  modelId: string,
  catalogModels: readonly CatalogModelSpec[],
  context?: {
    readonly providerKind?: ProviderKind | undefined;
    readonly apiProtocol?: ApiProtocol | undefined;
    readonly templateId?: string | undefined;
    readonly baseUrl?: string | undefined;
  },
): CatalogModelSpec | null {
  const clean = modelId.trim();
  if (!clean) return null;
  const resolved = resolveModelMetaForUi({
    modelId: clean,
    providerKind: context?.providerKind ?? 'openai_compatible',
    apiProtocol: context?.apiProtocol ?? 'openai_chat',
    templateId: context?.templateId,
    baseUrl: context?.baseUrl,
    catalogModels,
  });
  if (!resolved.matchedEntryId) return null;
  return {
    id: resolved.matchedEntryId,
    kind: resolved.modelKind,
    contextWindow: resolved.contextWindow,
    maxOutputTokens: resolved.maxOutputTokens,
    capabilities: resolved.capabilities,
    reasoningLevels: resolved.reasoningLevels,
    defaultReasoningLevel: resolved.defaultReasoningLevel,
    ...(resolved.reasoningParamMap ? { reasoningParamMap: resolved.reasoningParamMap } : {}),
  };
}

export const ALL_REASONING_CANDIDATES: readonly ReasoningEffort[] = [
  'disabled',
  'none',
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'enabled',
];

export function defaultReasoningMapSnippet(modelId: string, protocol: ApiProtocol): string {
  const id = modelId.toLowerCase();
  if (protocol === 'anthropic_messages') {
    return /deepseek|glm-5\.[234]|glm-4/.test(id)
      ? 'reasoningLevel == "disabled"\n  ? {\n      "thinking": {\n        "type": "disabled"\n      }\n    }\n  : {\n      "thinking": {\n        "type": "enabled"\n      },\n      "output_config": {\n        "effort": reasoningLevel\n      }\n    }'
      : 'reasoningLevel == "disabled"\n  ? {\n      "thinking": {\n        "type": "disabled"\n      }\n    }\n  : {\n      "thinking": {\n        "type": "adaptive"\n      },\n      "output_config": {\n        "effort": reasoningLevel == "enabled" ? "high" : reasoningLevel\n      }\n    }';
  }
  if (protocol === 'openai_responses') {
    return '{\n  "reasoning": {\n    "effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel\n  }\n}';
  }
  if (protocol === 'google_genai') {
    return '{\n  "generationConfig": {\n    "thinkingConfig": {\n      "thinkingLevel": reasoningLevel\n    }\n  }\n}';
  }
  return /deepseek-flash|deepseek-v4/.test(id)
    ? 'reasoningLevel == "disabled"\n  ? {\n      "thinking": {\n        "type": "disabled"\n      }\n    }\n  : {\n      "thinking": {\n        "type": "enabled"\n      },\n      "reasoning_effort": reasoningLevel\n    }'
    : '{\n  "reasoning_effort": reasoningLevel == "disabled" ? "none" : reasoningLevel == "enabled" ? "high" : reasoningLevel\n}';
}

import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import type {
  ApiProtocol,
  CatalogTemplateItem,
  ModelEntryV2,
  ProviderEntryV2,
  ProviderGroup,
  ProviderKind,
  ProvidersConfigV2,
  ReasoningEffort,
} from '../../lib/types.js';
export function getTemplateName(tpl: CatalogTemplateItem): string {
  return tpl.displayName || tpl.name || tpl.id;
}

export function getTemplateProvider(tpl: CatalogTemplateItem): ProviderKind {
  return tpl.provider ?? tpl.providerKind ?? 'openai_compatible';
}

export function getTemplateBaseUrl(tpl: CatalogTemplateItem): string {
  return tpl.baseUrl ?? tpl.defaultBaseUrl ?? '';
}

export function getTemplateModels(tpl: CatalogTemplateItem): readonly string[] {
  return tpl.defaultModels ?? tpl.suggestedModels ?? [];
}

export const TEMPLATE_GROUPS: ReadonlyArray<{
  readonly group: ProviderGroup;
  readonly labelKey:
    'templateGroupOfficial' | 'templateGroupCloud' | 'templateGroupRelay' | 'templateGroupLocal';
}> = [
  { group: 'official', labelKey: 'templateGroupOfficial' },
  { group: 'cloud', labelKey: 'templateGroupCloud' },
  { group: 'relay', labelKey: 'templateGroupRelay' },
  { group: 'local', labelKey: 'templateGroupLocal' },
];

export const PROTOCOL_CHOICES: ReadonlyArray<{
  readonly value: ApiProtocol;
  readonly labelKey:
    | 'protocolOptionOpenAiChat'
    | 'protocolOptionOpenAiResponses'
    | 'protocolOptionAnthropicMessages'
    | 'protocolOptionGoogleGemini';
  readonly providerKind: ProviderKind;
}> = [
  {
    value: 'openai_chat',
    labelKey: 'protocolOptionOpenAiChat',
    providerKind: 'openai_compatible',
  },
  {
    value: 'openai_responses',
    labelKey: 'protocolOptionOpenAiResponses',
    providerKind: 'openai',
  },
  {
    value: 'anthropic_messages',
    labelKey: 'protocolOptionAnthropicMessages',
    providerKind: 'anthropic',
  },
  {
    value: 'google_genai',
    labelKey: 'protocolOptionGoogleGemini',
    providerKind: 'google',
  },
];

export function makeUniqueSlug(prefix: string): string {
  const rand =
    typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 6)
      : Math.random().toString(36).slice(2, 8);
  return `${prefix.replace(/[^a-zA-Z0-9_]/g, '_')}_${Date.now().toString(36)}_${rand}`;
}

export function withUpdatedProviderFields(
  prv: ProviderEntryV2,
  patch: {
    readonly name?: string | undefined;
    readonly baseUrl?: string | undefined;
    readonly models?: readonly ModelEntryV2[] | undefined;
  },
): ProviderEntryV2 {
  const next: ProviderEntryV2 = {
    id: prv.id,
    name: patch.name !== undefined ? patch.name : prv.name,
    ...(prv.templateId !== undefined ? { templateId: prv.templateId } : {}),
    providerKind: prv.providerKind,
    apiProtocol: prv.apiProtocol,
    ...(patch.baseUrl !== undefined
      ? patch.baseUrl
        ? { baseUrl: patch.baseUrl }
        : {}
      : prv.baseUrl !== undefined
        ? { baseUrl: prv.baseUrl }
        : {}),
    credentialHandle: prv.credentialHandle,
    ...(prv.allowPrivateHost !== undefined ? { allowPrivateHost: prv.allowPrivateHost } : {}),
    enabled: prv.enabled,
    models: patch.models ?? prv.models,
  };
  return next;
}

export function formatReasoningLabel(level: ReasoningEffort, copy: SettingsCopyBundle): string {
  switch (level) {
    case 'default':
      return copy.models.reasoningDefaultModel;
    case 'off':
    case 'disabled':
    case 'none':
      return `${copy.models.reasoningOffPrefix}${level})`;
    case 'minimal':
      return copy.models.reasoningMinimal;
    case 'low':
      return copy.models.reasoningLow;
    case 'medium':
      return copy.models.reasoningMedium;
    case 'high':
      return copy.models.reasoningHigh;
    case 'xhigh':
      return copy.models.reasoningXhigh;
    case 'max':
      return copy.models.reasoningMax;
    case 'enabled':
      return copy.models.reasoningEnabled;
  }
}

export const EMPTY_PROVIDERS_CONFIG: ProvidersConfigV2 = {
  version: 2,
  providers: [],
  assignments: { primaryModelRef: null },
};

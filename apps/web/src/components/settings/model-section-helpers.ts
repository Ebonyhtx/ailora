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
  readonly zh: string;
  readonly en: string;
}> = [
  { group: 'official', zh: '官方直连', en: 'Official Labs' },
  { group: 'cloud', zh: '主流云平台', en: 'Cloud Platforms' },
  { group: 'relay', zh: '聚合平台', en: 'Gateways' },
  { group: 'local', zh: '本地运行', en: 'Local Runtimes' },
];

export const PROTOCOL_CHOICES: ReadonlyArray<{
  readonly value: ApiProtocol;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly providerKind: ProviderKind;
}> = [
  {
    value: 'openai_chat',
    labelZh: 'OpenAI Chat 接口 (/v1/chat/completions)',
    labelEn: 'OpenAI Chat (/v1/chat/completions)',
    providerKind: 'openai_compatible',
  },
  {
    value: 'openai_responses',
    labelZh: 'OpenAI Responses 官方接口 (/v1/responses)',
    labelEn: 'OpenAI Responses (/v1/responses)',
    providerKind: 'openai',
  },
  {
    value: 'anthropic_messages',
    labelZh: 'Anthropic Messages 接口 (/v1/messages)',
    labelEn: 'Anthropic Messages (/v1/messages)',
    providerKind: 'anthropic',
  },
  {
    value: 'google_genai',
    labelZh: 'Google Gemini 原生接口',
    labelEn: 'Google Gemini (generateContent)',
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

export function formatReasoningLabel(level: ReasoningEffort, isEn: boolean): string {
  switch (level) {
    case 'default':
      return isEn ? 'Model Default' : '跟随模型默认';
    case 'off':
    case 'disabled':
    case 'none':
      return isEn ? `Off (${level})` : `关闭思考 (${level})`;
    case 'minimal':
      return isEn ? 'Minimal' : '极简 (minimal)';
    case 'low':
      return isEn ? 'Low' : '轻度 (low)';
    case 'medium':
      return isEn ? 'Balanced (medium)' : '适中 (medium)';
    case 'high':
      return isEn ? 'Deep (high)' : '深度 (high)';
    case 'xhigh':
      return isEn ? 'Ultra (xhigh)' : '极高 (xhigh)';
    case 'max':
      return isEn ? 'Max' : '极致 (max)';
    case 'enabled':
      return isEn ? 'Enabled' : '开启思考 (enabled)';
  }
}

export const EMPTY_PROVIDERS_CONFIG: ProvidersConfigV2 = {
  version: 2,
  providers: [],
  assignments: { primaryModelRef: null },
};

import { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { formatLocalizedError } from '../../lib/errors.js';
import type {
  ApiProtocol,
  BundledCatalogPayload,
  CatalogTemplateItem,
  LocaleCode,
  ModelConfigState,
  ModelEntryV2,
  ModelProfile,
  ModelStudioConfig,
  ProviderEntryV2,
  ProviderGroup,
  ProviderKind,
  ProvidersConfigV2,
  ProvidersV2State,
  ReasoningEffort,
} from '../../lib/types.js';
import { ModelEditModal, matchCatalogSpec } from './ModelEditModal.js';

function getTemplateName(tpl: CatalogTemplateItem): string {
  return tpl.displayName || tpl.name || tpl.id;
}

function getTemplateProvider(tpl: CatalogTemplateItem): ProviderKind {
  return tpl.provider ?? tpl.providerKind ?? 'openai_compatible';
}

function getTemplateBaseUrl(tpl: CatalogTemplateItem): string {
  return tpl.baseUrl ?? tpl.defaultBaseUrl ?? '';
}

function getTemplateModels(tpl: CatalogTemplateItem): readonly string[] {
  return tpl.defaultModels ?? tpl.suggestedModels ?? [];
}

const TEMPLATE_GROUPS: ReadonlyArray<{
  readonly group: ProviderGroup;
  readonly zh: string;
  readonly en: string;
}> = [
  { group: 'official', zh: '官方直连', en: 'Official Labs' },
  { group: 'cloud', zh: '主流云平台', en: 'Cloud Platforms' },
  { group: 'relay', zh: '聚合与中转', en: 'Gateways & Relays' },
  { group: 'local', zh: '本地运行', en: 'Local Runtimes' },
];

export interface ModelsSectionProps {
  readonly locale: LocaleCode;
  readonly modelConfig: ModelConfigState | null;
  readonly providersState?: ProvidersV2State | null | undefined;
  readonly catalog?: BundledCatalogPayload | null | undefined;
  readonly onSaveProvidersV2?:
    | ((payload: {
        providers_v2: ProvidersConfigV2;
        inline_secrets?: Record<string, string> | undefined;
      }) => Promise<void>)
    | undefined;
  readonly onSaveModelStudio: (payload: {
    studio: ModelStudioConfig;
    inline_secrets?: Record<string, string> | undefined;
  }) => Promise<void>;
  readonly onTestModel: (draft?: {
    profile_id?: string | undefined;
    provider?: ProviderKind | undefined;
    api_protocol?: ApiProtocol | undefined;
    model_id?: string | undefined;
    credential_handle?: string | undefined;
    api_key?: string | undefined;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
    reasoning_effort?: ReasoningEffort | undefined;
  }) => Promise<{
    ok: boolean;
    model?: string | undefined;
    latency_ms?: number | undefined;
    message?: string | undefined;
  }>;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

const PROTOCOL_CHOICES: ReadonlyArray<{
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

function inferProtocol(p: ProviderKind): ApiProtocol {
  if (p === 'openai') return 'openai_responses';
  if (p === 'anthropic') return 'anthropic_messages';
  if (p === 'google') return 'google_genai';
  return 'openai_chat';
}

function buildFallbackV2FromStudio(studio: ModelStudioConfig | undefined): ProvidersConfigV2 {
  if (!studio || studio.profiles.length === 0) {
    return {
      version: 2,
      providers: [],
      assignments: { primaryModelRef: null },
    };
  }
  const byKey = new Map<string, ProviderEntryV2>();
  const refByProfileId = new Map<string, string>();
  for (const prof of studio.profiles) {
    const key = `${prof.provider}:${prof.baseUrl ?? ''}:${prof.credentialHandle}`;
    const existing = byKey.get(key);
    const proto = prof.apiProtocol ?? inferProtocol(prof.provider);
    const entry: ModelEntryV2 = {
      id: prof.id,
      modelId: prof.modelId,
      label: prof.name,
      kind: prof.modelKind ?? 'chat',
      ...(prof.contextWindow ? { contextWindow: prof.contextWindow } : {}),
      ...(prof.maxOutputTokens ? { maxOutputTokens: prof.maxOutputTokens } : {}),
      ...(prof.capabilities ? { capabilities: prof.capabilities } : {}),
      ...(prof.reasoningEffort ? { reasoningEffort: prof.reasoningEffort } : {}),
      inputCostPer1M: prof.inputCostPer1M,
      outputCostPer1M: prof.outputCostPer1M,
      enabled: true,
    };
    if (existing) {
      byKey.set(key, { ...existing, models: [...existing.models, entry] });
      refByProfileId.set(prof.id, `${existing.id}:${prof.modelId}`);
    } else {
      const prvId = `prv_${prof.id.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 16) || 'main'}`;
      byKey.set(key, {
        id: prvId,
        name: prof.name || prof.provider,
        providerKind: prof.provider,
        apiProtocol: proto,
        ...(prof.baseUrl ? { baseUrl: prof.baseUrl } : {}),
        credentialHandle: prof.credentialHandle,
        ...(prof.allowPrivateHost ? { allowPrivateHost: true } : {}),
        enabled: true,
        models: [entry],
      });
      refByProfileId.set(prof.id, `${prvId}:${prof.modelId}`);
    }
  }
  const mapId = (id?: string | null) => (id ? (refByProfileId.get(id) ?? null) : null);
  return {
    version: 2,
    providers: [...byKey.values()],
    assignments: {
      primaryModelRef:
        mapId(studio.assignments.dialogue) ??
        mapId(studio.defaultProfileId) ??
        refByProfileId.values().next().value ??
        null,
      lightweightModelRef: mapId(studio.assignments.quick) ?? mapId(studio.assignments.steward),
      dialogue: mapId(studio.assignments.dialogue),
      worker: mapId(studio.assignments.creation),
      watch: mapId(studio.assignments.watch),
      attention: mapId(studio.assignments.steward),
      quick: mapId(studio.assignments.quick),
      ...(studio.mediaGeneration?.enabled && studio.mediaGeneration.profileId
        ? { media: mapId(studio.mediaGeneration.profileId) }
        : {}),
    },
  };
}

function toLegacyStudio(v2: ProvidersConfigV2): ModelStudioConfig {
  const profiles: ModelProfile[] = [];
  const profileByRef = new Map<string, string>();
  for (const prv of v2.providers) {
    if (!prv.enabled) continue;
    for (const m of prv.models) {
      if (!m.enabled) continue;
      const pid = `${prv.id}__${m.id}`.slice(0, 60);
      profileByRef.set(`${prv.id}:${m.modelId}`, pid);
      profiles.push({
        id: pid,
        name: m.label || `${prv.name} · ${m.modelId}`,
        provider: prv.providerKind,
        modelId: m.modelId,
        credentialHandle: prv.credentialHandle,
        ...(prv.baseUrl ? { baseUrl: prv.baseUrl } : {}),
        ...(prv.allowPrivateHost ? { allowPrivateHost: prv.allowPrivateHost } : {}),
        apiProtocol: prv.apiProtocol,
        modelKind: m.kind,
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
        ...(m.capabilities ? { capabilities: m.capabilities } : {}),
        ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}),
        inputCostPer1M: m.inputCostPer1M,
        outputCostPer1M: m.outputCostPer1M,
      });
    }
  }
  const mapRef = (ref?: string | null) => (ref ? (profileByRef.get(ref) ?? null) : null);
  const primaryId = mapRef(v2.assignments.primaryModelRef) ?? profiles[0]?.id ?? null;
  const quickId = mapRef(v2.assignments.lightweightModelRef) ?? primaryId;
  return {
    profiles,
    defaultProfileId: primaryId,
    assignments: {
      dialogue: mapRef(v2.assignments.dialogue) ?? primaryId,
      creation: mapRef(v2.assignments.worker) ?? primaryId,
      watch: mapRef(v2.assignments.watch) ?? quickId,
      steward: mapRef(v2.assignments.attention) ?? quickId,
      quick: mapRef(v2.assignments.quick) ?? quickId,
    },
  };
}

export function ModelsSection({
  locale,
  modelConfig,
  providersState,
  catalog,
  onSaveProvidersV2,
  onSaveModelStudio,
  onTestModel,
  onNotify,
}: ModelsSectionProps) {
  const isEn = locale === 'en-US';
  const [draft, setDraft] = useState<ProvidersConfigV2>(
    () => providersState?.providers_v2 ?? buildFallbackV2FromStudio(modelConfig?.studio),
  );
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    () => draft.providers[0]?.id ?? null,
  );
  const [apiKeyDrafts, setApiKeyDrafts] = useState<Record<string, string>>({});
  const [showApiKey, setShowApiKey] = useState(false);
  const [showAddTemplate, setShowAddTemplate] = useState(false);
  const [showLayerOverrides, setShowLayerOverrides] = useState(false);
  const [editingModel, setEditingModel] = useState<ModelEntryV2 | null | 'new'>(null);
  const [testingProvider, setTestingProvider] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const source = providersState?.providers_v2 ?? buildFallbackV2FromStudio(modelConfig?.studio);
    setDraft(source);
    setSelectedProviderId((prev) =>
      prev && source.providers.some((p) => p.id === prev)
        ? prev
        : (source.providers[0]?.id ?? null),
    );
  }, [providersState, modelConfig?.studio]);

  const templates: readonly CatalogTemplateItem[] = catalog?.templates ?? [
    {
      id: 'openai',
      displayName: 'OpenAI',
      provider: 'openai',
      group: 'official',
      defaultProtocol: 'openai_responses',
      baseUrl: 'https://api.openai.com/v1',
      defaultModels: ['gpt-6-astra', 'gpt-5.6'],
    },
    {
      id: 'anthropic',
      displayName: 'Claude',
      provider: 'anthropic',
      group: 'official',
      defaultProtocol: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      defaultModels: ['claude-fable-5-1', 'claude-sonnet-5-5'],
    },
    {
      id: 'google',
      displayName: 'Gemini',
      provider: 'google',
      group: 'official',
      defaultProtocol: 'google_genai',
      baseUrl: '',
      defaultModels: ['gemini-4-neon', 'gemini-3.5-flash'],
    },
    {
      id: 'deepseek',
      displayName: 'DeepSeek',
      provider: 'openai_compatible',
      group: 'cloud',
      defaultProtocol: 'anthropic_messages',
      baseUrl: 'https://api.deepseek.com/anthropic',
      defaultModels: ['deepseek-flash', 'deepseek-v4.1-flash'],
    },
    {
      id: 'openrouter',
      displayName: 'OpenRouter',
      provider: 'openai_compatible',
      group: 'relay',
      defaultProtocol: 'openai_chat',
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModels: ['anthropic/claude-sonnet-5-5'],
    },
    {
      id: 'ollama',
      displayName: isEn ? 'Ollama (Local)' : 'Ollama 本地模型',
      provider: 'openai_compatible',
      group: 'local',
      defaultProtocol: 'openai_chat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModels: ['qwen3.8-flash'],
    },
  ];

  const configuredHandles = new Set(
    providersState?.configured_handles ?? modelConfig?.configured_handles ?? [],
  );
  const selectedProvider =
    draft.providers.find((p) => p.id === selectedProviderId) ?? draft.providers[0] ?? null;

  const updateProvider = (id: string, updater: (prev: ProviderEntryV2) => ProviderEntryV2) => {
    setDraft((prev) => ({
      ...prev,
      providers: prev.providers.map((p) => (p.id === id ? updater(p) : p)),
    }));
  };

  const addProviderFromTemplate = (tpl: CatalogTemplateItem) => {
    const slug = `${tpl.id}_${Date.now().toString(36).slice(-4)}`;
    const handle = `cred://prv_${slug}`;
    const suggested = getTemplateModels(tpl);
    const models: ModelEntryV2[] = suggested.slice(0, 3).map((mId, idx) => {
      const spec = matchCatalogSpec(mId, catalog?.models ?? []);
      return {
        id: `m_${idx}_${Date.now().toString(36).slice(-3)}`,
        modelId: mId,
        kind: spec?.kind ?? 'chat',
        smartConfig: true,
        ...(spec
          ? {
              capabilities: spec.capabilities,
              contextWindow: spec.contextWindow,
              maxOutputTokens: spec.maxOutputTokens,
              reasoningLevels: [...spec.reasoningLevels],
              ...(spec.reasoningParamMap ? { reasoningParamMap: spec.reasoningParamMap } : {}),
            }
          : {}),
        reasoningEffort: spec?.defaultReasoningLevel ?? 'default',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        enabled: true,
      };
    });
    const baseUrl = getTemplateBaseUrl(tpl);
    const nextPrv: ProviderEntryV2 = {
      id: `prv_${slug}`,
      name: getTemplateName(tpl),
      templateId: tpl.id,
      providerKind: getTemplateProvider(tpl),
      apiProtocol: tpl.defaultProtocol,
      ...(baseUrl ? { baseUrl } : {}),
      credentialHandle: handle,
      ...(tpl.group === 'local' || tpl.id === 'ollama' || tpl.id === 'lmstudio'
        ? { allowPrivateHost: true }
        : {}),
      enabled: true,
      models,
    };
    const firstRef = models[0]
      ? `${nextPrv.id}:${models[0].modelId}`
      : draft.assignments.primaryModelRef;
    setDraft((prev) => ({
      ...prev,
      providers: [...prev.providers, nextPrv],
      assignments: {
        ...prev.assignments,
        primaryModelRef: prev.assignments.primaryModelRef ?? firstRef,
      },
    }));
    setSelectedProviderId(nextPrv.id);
    setShowAddTemplate(false);
  };

  const allModelRefs = draft.providers.flatMap((prv) =>
    prv.enabled
      ? prv.models
          .filter((m) => m.enabled)
          .map((m) => ({
            ref: `${prv.id}:${m.modelId}`,
            label: `${prv.name} · ${m.modelId}`,
            kind: m.kind,
          }))
      : [],
  );

  const persistAll = async () => {
    setSaving(true);
    try {
      const inline_secrets: Record<string, string> = {};
      for (const prv of draft.providers) {
        const keyVal = apiKeyDrafts[prv.credentialHandle]?.trim();
        if (keyVal) inline_secrets[prv.credentialHandle] = keyVal;
      }
      if (onSaveProvidersV2) {
        await onSaveProvidersV2({
          providers_v2: draft,
          ...(Object.keys(inline_secrets).length > 0 ? { inline_secrets } : {}),
        });
      } else {
        await onSaveModelStudio({
          studio: toLegacyStudio(draft),
          ...(Object.keys(inline_secrets).length > 0 ? { inline_secrets } : {}),
        });
      }
      setApiKeyDrafts({});
      onNotify(isEn ? 'Models saved cleanly.' : '模型与密钥配置已生效。', 'info');
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header action */}
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium">{isEn ? 'Model Providers' : '模型提供方与密钥'}</h3>
          <p className="text-xs mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
            {isEn
              ? 'Fill address & key; capabilities match automatically.'
              : '填好地址、密钥与模型名，规格与推理方式会自动匹配。'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowAddTemplate((v) => !v)}
          className="ailora-hit inline-flex items-center gap-1.5 rounded-xl px-3.5 text-xs font-medium border-0 cursor-pointer shrink-0"
          style={{
            background: 'var(--ailora-accent-ink)',
            color: 'var(--ailora-accent-seal-ink)',
          }}
        >
          <Plus size={14} />
          <span>{isEn ? 'Add Provider' : '添加提供方'}</span>
        </button>
      </div>

      {/* Grouped 2026 Template Picker */}
      {showAddTemplate ? (
        <div
          className="rounded-2xl p-3.5 space-y-3 max-h-[260px] overflow-y-auto ailora-panel-scroll"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          {TEMPLATE_GROUPS.map((grp) => {
            const items = templates.filter((t) => {
              const inferredGroup =
                t.group ??
                (t.id === 'openai' || t.id === 'anthropic' || t.id === 'google'
                  ? 'official'
                  : t.id === 'ollama' || t.id === 'lmstudio'
                    ? 'local'
                    : 'cloud');
              return inferredGroup === grp.group;
            });
            if (items.length === 0) return null;
            return (
              <div key={grp.group} className="space-y-1.5">
                <div
                  className="text-[11px] font-medium px-1"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {isEn ? grp.en : grp.zh}
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {items.map((tpl) => {
                    const modelsList = getTemplateModels(tpl);
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => addProviderFromTemplate(tpl)}
                        className="rounded-xl px-3 py-2 text-left text-xs border cursor-pointer transition-transform active:scale-[0.98]"
                        style={{
                          borderColor: 'var(--ailora-border-subtle)',
                          background: 'var(--ailora-surface-paper)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <div className="font-medium truncate">{getTemplateName(tpl)}</div>
                        <div
                          className="text-[11px] truncate mt-0.5"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {modelsList[0] ?? (isEn ? 'Custom URL & Key' : '自由配置接口')}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="pt-1 flex justify-end">
            <button
              type="button"
              onClick={() =>
                addProviderFromTemplate({
                  id: 'custom',
                  displayName: isEn ? 'Custom Relay' : '自定义服务站',
                  provider: 'openai_compatible',
                  defaultProtocol: 'openai_chat',
                  baseUrl: '',
                  defaultModels: [],
                })
              }
              className="rounded-xl px-3 py-1.5 text-xs border cursor-pointer"
              style={{
                borderColor: 'var(--ailora-border-strong)',
                background: 'var(--ailora-surface-paper)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              + {isEn ? 'Custom OpenAI/Anthropic Endpoint' : '添加自定义中转 / 私有接口'}
            </button>
          </div>
        </div>
      ) : null}

      {/* Master-Detail Provider List */}
      <div className="grid grid-cols-1 md:grid-cols-[200px_1fr] gap-3">
        <div
          className="rounded-2xl p-2 space-y-1 min-h-[210px] max-h-[290px] overflow-y-auto ailora-panel-scroll"
          style={{ background: 'var(--ailora-surface-subtle)' }}
        >
          {draft.providers.length === 0 ? (
            <div
              className="px-3 py-6 text-center text-xs"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {isEn ? 'No provider yet' : '点击右上角添加服务站'}
            </div>
          ) : (
            draft.providers.map((prv) => {
              const active = selectedProvider?.id === prv.id;
              const hasKey =
                configuredHandles.has(prv.credentialHandle) ||
                Boolean(apiKeyDrafts[prv.credentialHandle]?.trim());
              return (
                <button
                  key={prv.id}
                  type="button"
                  onClick={() => setSelectedProviderId(prv.id)}
                  className="w-full rounded-xl px-3 py-2 text-left text-xs border-0 cursor-pointer flex items-center justify-between gap-2"
                  style={{
                    background: active ? 'var(--ailora-surface-paper)' : 'transparent',
                    color: 'var(--ailora-text-primary)',
                    boxShadow: active ? '0 2px 8px rgba(0,0,0,0.05)' : 'none',
                  }}
                >
                  <span className="truncate font-medium">{prv.name}</span>
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{
                      background: !prv.enabled
                        ? 'var(--ailora-text-muted)'
                        : hasKey
                          ? 'var(--ailora-accent-sage)'
                          : 'var(--ailora-accent-amber)',
                    }}
                  />
                </button>
              );
            })
          )}
        </div>

        {/* Selected Provider Detail Card */}
        {selectedProvider ? (
          <div
            className="rounded-2xl p-3.5 space-y-2.5"
            style={{ background: 'var(--ailora-surface-elevated)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <input
                type="text"
                value={selectedProvider.name}
                onChange={(e) =>
                  updateProvider(selectedProvider.id, (p) => ({ ...p, name: e.target.value }))
                }
                aria-label={isEn ? 'Provider Name' : '提供方名称'}
                className="font-medium text-sm bg-transparent border-0 outline-none flex-1 min-w-0"
                style={{ color: 'var(--ailora-text-primary)' }}
              />
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  role="switch"
                  aria-checked={selectedProvider.enabled}
                  aria-label={isEn ? 'Enable provider' : '启用提供方'}
                  onClick={() =>
                    updateProvider(selectedProvider.id, (p) => ({ ...p, enabled: !p.enabled }))
                  }
                  className="ailora-switch"
                >
                  <span className="ailora-switch-thumb" />
                </button>
                <button
                  type="button"
                  aria-label={isEn ? 'Delete provider' : '移除提供方'}
                  onClick={() => {
                    setDraft((prev) => ({
                      ...prev,
                      providers: prev.providers.filter((p) => p.id !== selectedProvider.id),
                    }));
                  }}
                  className="rounded-lg p-1.5 border-0 bg-transparent cursor-pointer"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>

            <div className="space-y-2.5 text-xs">
              <label className="block space-y-1">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>
                  {isEn ? 'API Protocol' : '接口协议'}
                </span>
                <select
                  value={selectedProvider.apiProtocol}
                  onChange={(e) => {
                    const nextProto = e.target.value as ApiProtocol;
                    const mappedKind =
                      selectedProvider.providerKind === 'openai_compatible'
                        ? 'openai_compatible'
                        : (PROTOCOL_CHOICES.find((c) => c.value === nextProto)?.providerKind ??
                          selectedProvider.providerKind);
                    updateProvider(selectedProvider.id, (p) => ({
                      ...p,
                      apiProtocol: nextProto,
                      providerKind: mappedKind,
                    }));
                  }}
                  className="ailora-select w-full px-3 py-2 text-xs"
                >
                  {PROTOCOL_CHOICES.map((c) => (
                    <option key={c.value} value={c.value}>
                      {isEn ? c.labelEn : c.labelZh}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>
                  {isEn ? 'Base URL' : '接口地址 (Base URL)'}
                </span>
                <input
                  type="url"
                  value={selectedProvider.baseUrl ?? ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateProvider(selectedProvider.id, (p) => ({
                      ...p,
                      ...(val.trim() ? { baseUrl: val } : {}),
                    }));
                  }}
                  placeholder={
                    (selectedProvider.templateId &&
                      templates.find((t) => t.id === selectedProvider.templateId)?.baseUrl) ||
                    (selectedProvider.providerKind === 'anthropic' ||
                    selectedProvider.apiProtocol === 'anthropic_messages'
                      ? 'https://api.anthropic.com/v1'
                      : selectedProvider.providerKind === 'google' ||
                          selectedProvider.apiProtocol === 'google_genai'
                        ? 'https://generativelanguage.googleapis.com/v1beta'
                        : 'https://api.openai.com/v1')
                  }
                  className="ailora-field w-full px-3 py-2 text-xs"
                />
              </label>

              <label className="block space-y-1">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>API Key</span>
                <div className="relative">
                  <input
                    type={showApiKey ? 'text' : 'password'}
                    value={apiKeyDrafts[selectedProvider.credentialHandle] ?? ''}
                    onChange={(e) => {
                      const v = e.target.value;
                      setApiKeyDrafts((prev) => ({
                        ...prev,
                        [selectedProvider.credentialHandle]: v,
                      }));
                    }}
                    placeholder={
                      configuredHandles.has(selectedProvider.credentialHandle)
                        ? isEn
                          ? 'Saved securely (leave blank to keep)'
                          : '已加密保存在安全箱中（留空保持不变）'
                        : isEn
                          ? 'Paste API key'
                          : '粘贴 API Key'
                    }
                    className="ailora-field w-full pl-3 pr-9 py-2 text-xs"
                  />
                  <button
                    type="button"
                    aria-label={
                      showApiKey
                        ? isEn
                          ? 'Hide API key'
                          : '隐藏密钥'
                        : isEn
                          ? 'Show API key'
                          : '显示密钥'
                    }
                    onClick={() => setShowApiKey((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 border-0 bg-transparent p-1 cursor-pointer"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </label>
            </div>

            {/* Models under this provider */}
            <div className="space-y-2 pt-1">
              <div className="flex items-center justify-between text-xs">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>
                  {isEn ? 'Models' : '已配模型'}
                </span>
                <button
                  type="button"
                  onClick={() => setEditingModel('new')}
                  className="rounded-lg px-2.5 py-1 text-[11px] border-0 cursor-pointer inline-flex items-center gap-1"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <Plus size={12} />
                  <span>{isEn ? 'Add Model' : '添加模型'}</span>
                </button>
              </div>

              <ul className="space-y-1.5 list-none p-0 m-0">
                {selectedProvider.models.map((m) => {
                  const spec = matchCatalogSpec(m.modelId, catalog?.models ?? []);
                  const ctxK = Math.round(
                    (m.contextWindow ?? spec?.contextWindow ?? 128_000) / 1024,
                  );
                  const caps = m.capabilities ?? spec?.capabilities;
                  return (
                    <li
                      key={m.id}
                      className="rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs"
                      style={{ background: 'var(--ailora-surface-paper)' }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-medium truncate">{m.modelId}</span>
                          <span
                            className="rounded px-1.5 py-0.5 text-[10px]"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-text-muted)',
                            }}
                          >
                            {ctxK >= 1000 ? `${Number((ctxK / 1000).toFixed(1))}M` : `${ctxK}K`}
                          </span>
                          {caps?.vision ? (
                            <span
                              className="rounded px-1.5 py-0.5 text-[10px]"
                              style={{ background: 'var(--ailora-surface-subtle)' }}
                            >
                              {isEn ? 'Vision' : '视觉'}
                            </span>
                          ) : null}
                          {caps?.pdf ? (
                            <span
                              className="rounded px-1.5 py-0.5 text-[10px]"
                              style={{ background: 'var(--ailora-surface-subtle)' }}
                            >
                              PDF
                            </span>
                          ) : null}
                          {caps?.reasoning ? (
                            <span
                              className="rounded px-1.5 py-0.5 text-[10px]"
                              style={{ background: 'var(--ailora-surface-subtle)' }}
                            >
                              {isEn ? 'Reason' : '推理'}
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={m.enabled}
                          aria-label={isEn ? `Toggle ${m.modelId}` : `开关 ${m.modelId}`}
                          onClick={() =>
                            updateProvider(selectedProvider.id, (p) => ({
                              ...p,
                              models: p.models.map((item) =>
                                item.id === m.id ? { ...item, enabled: !item.enabled } : item,
                              ),
                            }))
                          }
                          className="ailora-switch scale-[0.82]"
                        >
                          <span className="ailora-switch-thumb" />
                        </button>
                        <button
                          type="button"
                          aria-label={isEn ? 'Edit model' : '编辑模型'}
                          onClick={() => setEditingModel(m)}
                          className="rounded-lg p-1.5 border-0 bg-transparent cursor-pointer"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          aria-label={isEn ? 'Remove model' : '删除模型'}
                          onClick={() =>
                            updateProvider(selectedProvider.id, (p) => ({
                              ...p,
                              models: p.models.filter((item) => item.id !== m.id),
                            }))
                          }
                          className="rounded-lg p-1.5 border-0 bg-transparent cursor-pointer"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  disabled={testingProvider || selectedProvider.models.length === 0}
                  onClick={() => {
                    const targetModel = selectedProvider.models[0];
                    if (!targetModel) return;
                    setTestingProvider(true);
                    void onTestModel({
                      provider: selectedProvider.providerKind,
                      api_protocol: selectedProvider.apiProtocol,
                      model_id: targetModel.modelId,
                      credential_handle: selectedProvider.credentialHandle,
                      ...(apiKeyDrafts[selectedProvider.credentialHandle]?.trim()
                        ? { api_key: apiKeyDrafts[selectedProvider.credentialHandle]!.trim() }
                        : {}),
                      ...(selectedProvider.baseUrl ? { base_url: selectedProvider.baseUrl } : {}),
                      allow_private_host: selectedProvider.allowPrivateHost,
                      reasoning_effort: targetModel.reasoningEffort,
                    })
                      .then((r) =>
                        onNotify(
                          r.ok
                            ? `${targetModel.modelId} ${isEn ? 'OK' : '连通正常'} (${r.latency_ms ?? 0}ms)`
                            : formatLocalizedError(r.message, locale),
                          r.ok ? 'info' : 'error',
                        ),
                      )
                      .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                      .finally(() => setTestingProvider(false));
                  }}
                  className="rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {testingProvider ? <Loader2 size={12} className="animate-spin" /> : null}
                  <span>{isEn ? 'Test Provider' : '测试连通'}</span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div
            className="rounded-2xl p-6 text-center text-xs"
            style={{
              background: 'var(--ailora-surface-elevated)',
              color: 'var(--ailora-text-muted)',
            }}
          >
            {isEn
              ? 'Add a provider on the top right to begin.'
              : '还没有模型配置。点击右上方“添加提供方”，选一个常用模型填好密钥即可。'}
          </div>
        )}
      </div>

      {/* Primary / Lightweight + Collapsible Advanced Assignments */}
      {allModelRefs.length > 0 ? (
        <section
          className="rounded-2xl p-3.5 space-y-2.5"
          style={{ background: 'var(--ailora-surface-elevated)' }}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <label className="block space-y-1">
              <span style={{ color: 'var(--ailora-text-secondary)' }}>
                {isEn ? 'Primary Model' : '主力对话与创作'}
              </span>
              <select
                value={draft.assignments.primaryModelRef ?? ''}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    assignments: {
                      ...prev.assignments,
                      primaryModelRef: e.target.value || null,
                    },
                  }))
                }
                className="ailora-select w-full px-3 py-2 text-xs"
              >
                <option value="">{isEn ? 'Auto select' : '自动挑选'}</option>
                {allModelRefs.map((m) => (
                  <option key={m.ref} value={m.ref}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1">
              <span style={{ color: 'var(--ailora-text-secondary)' }}>
                {isEn ? 'Lightweight Model' : '轻快梳理与日常'}
              </span>
              <select
                value={draft.assignments.lightweightModelRef ?? ''}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    assignments: {
                      ...prev.assignments,
                      lightweightModelRef: e.target.value || null,
                    },
                  }))
                }
                className="ailora-select w-full px-3 py-2 text-xs"
              >
                <option value="">{isEn ? 'Follow Primary' : '跟随主力模型'}</option>
                {allModelRefs.map((m) => (
                  <option key={m.ref} value={m.ref}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <button
            type="button"
            onClick={() => setShowLayerOverrides((v) => !v)}
            className="inline-flex items-center gap-1 text-xs border-0 bg-transparent p-0 cursor-pointer"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {showLayerOverrides ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>{isEn ? 'Advanced Role Assignment' : '高级分工（按需单独指定）'}</span>
          </button>

          {showLayerOverrides ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs pt-1">
              {(
                [
                  { key: 'dialogue', zh: '日常陪伴对话', en: 'Dialogue' },
                  { key: 'worker', zh: '独立任务执行', en: 'Execution' },
                  { key: 'router', zh: '轻量意图分流', en: 'Routing' },
                  { key: 'watch', zh: '任务进度巡检', en: 'Observation' },
                  { key: 'attention', zh: '记忆沉淀与梳理', en: 'Memory' },
                  { key: 'media', zh: '生图画作接口（可选）', en: 'Visual Generation' },
                ] as const
              ).map((slot) => (
                <label key={slot.key} className="block space-y-1">
                  <span style={{ color: 'var(--ailora-text-muted)' }}>
                    {isEn ? slot.en : slot.zh}
                  </span>
                  <select
                    value={draft.assignments[slot.key] ?? ''}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        assignments: {
                          ...prev.assignments,
                          [slot.key]: e.target.value || null,
                        },
                      }))
                    }
                    className="ailora-select w-full px-2.5 py-1.5 text-xs"
                  >
                    <option value="">{isEn ? 'Follow default' : '跟随上面默认'}</option>
                    {allModelRefs.map((m) => (
                      <option key={m.ref} value={m.ref}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="h-5" aria-hidden="true" />
      <div
        className="sticky -bottom-6 z-10 -mx-5 sm:-mx-6 px-5 sm:px-6 pt-3 pb-4 flex justify-end border-t shadow-[0_-8px_20px_rgba(38,34,29,0.05)]"
        style={{
          background: 'var(--ailora-surface-paper)',
          borderColor: 'var(--ailora-border-subtle)',
        }}
      >
        <button
          type="button"
          disabled={saving}
          onClick={() => void persistAll()}
          className="ailora-hit rounded-xl px-5 text-xs font-medium border-0 cursor-pointer disabled:opacity-50 inline-flex items-center gap-1.5"
          style={{
            background: 'var(--ailora-accent-ink)',
            color: 'var(--ailora-accent-seal-ink)',
          }}
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : null}
          <span>{isEn ? 'Save Models' : '保存模型配置'}</span>
        </button>
      </div>

      {selectedProvider ? (
        <ModelEditModal
          open={editingModel !== null}
          model={editingModel === 'new' || editingModel === null ? null : editingModel}
          providerKind={selectedProvider.providerKind}
          apiProtocol={selectedProvider.apiProtocol}
          credentialHandle={selectedProvider.credentialHandle}
          baseUrl={selectedProvider.baseUrl}
          allowPrivateHost={selectedProvider.allowPrivateHost}
          apiKeyDraft={apiKeyDrafts[selectedProvider.credentialHandle]}
          catalogModels={catalog?.models ?? []}
          locale={locale}
          onTestConnection={onTestModel}
          onClose={() => setEditingModel(null)}
          onSave={(savedModel) => {
            updateProvider(selectedProvider.id, (p) => {
              const exists = p.models.some((x) => x.id === savedModel.id);
              const nextModels = exists
                ? p.models.map((x) => (x.id === savedModel.id ? savedModel : x))
                : [...p.models, savedModel];
              return { ...p, models: nextModels };
            });
            if (!draft.assignments.primaryModelRef) {
              setDraft((prev) => ({
                ...prev,
                assignments: {
                  ...prev.assignments,
                  primaryModelRef: `${selectedProvider.id}:${savedModel.modelId}`,
                },
              }));
            }
            setEditingModel(null);
          }}
        />
      ) : null}
    </div>
  );
}

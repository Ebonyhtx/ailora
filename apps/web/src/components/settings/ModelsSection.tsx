import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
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
  ProviderKind,
  ProvidersConfigV2,
  ProvidersV2State,
  ReasoningEffort,
} from '../../lib/types.js';
import { ModelEditModal, matchCatalogSpec } from './ModelEditModal.js';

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
  readonly onNotify: (msg: string) => void;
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
      defaultProtocol: 'openai_responses',
      baseUrl: 'https://api.openai.com/v1',
      defaultModels: ['gpt-4o', 'gpt-4o-mini'],
    },
    {
      id: 'anthropic',
      displayName: 'Claude',
      provider: 'anthropic',
      defaultProtocol: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      defaultModels: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
    },
    {
      id: 'google',
      displayName: 'Gemini',
      provider: 'google',
      defaultProtocol: 'google_genai',
      baseUrl: '',
      defaultModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
    },
    {
      id: 'deepseek',
      displayName: 'DeepSeek',
      provider: 'openai_compatible',
      defaultProtocol: 'openai_chat',
      baseUrl: 'https://api.deepseek.com/v1',
      defaultModels: ['deepseek-chat', 'deepseek-reasoner'],
    },
    {
      id: 'openrouter',
      displayName: 'OpenRouter',
      provider: 'openai_compatible',
      defaultProtocol: 'openai_chat',
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModels: ['anthropic/claude-sonnet-4-5'],
    },
    {
      id: 'ollama',
      displayName: isEn ? 'Ollama (Local)' : 'Ollama 本地模型',
      provider: 'openai_compatible',
      defaultProtocol: 'openai_chat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModels: ['qwen3:14b'],
    },
    {
      id: 'custom',
      displayName: isEn ? 'Custom Relay' : '自定义服务站',
      provider: 'openai_compatible',
      defaultProtocol: 'openai_chat',
      baseUrl: '',
      defaultModels: [],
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
    const models: ModelEntryV2[] = tpl.defaultModels.slice(0, 3).map((mId, idx) => {
      const spec = matchCatalogSpec(mId, catalog?.models ?? []);
      return {
        id: `m_${idx}_${Date.now().toString(36).slice(-3)}`,
        modelId: mId,
        kind: spec?.kind ?? 'chat',
        ...(spec ? { capabilities: spec.capabilities, contextWindow: spec.contextWindow } : {}),
        reasoningEffort: 'default',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        enabled: true,
      };
    });
    const nextPrv: ProviderEntryV2 = {
      id: `prv_${slug}`,
      name: tpl.displayName,
      templateId: tpl.id,
      providerKind: tpl.provider,
      apiProtocol: tpl.defaultProtocol,
      ...(tpl.baseUrl ? { baseUrl: tpl.baseUrl } : {}),
      credentialHandle: handle,
      ...(tpl.id === 'ollama' ? { allowPrivateHost: true } : {}),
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
      onNotify(isEn ? 'Models saved cleanly.' : '模型与密钥配置已生效。');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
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

      {/* Template Grid Picker */}
      {showAddTemplate ? (
        <div
          className="rounded-2xl p-3.5 grid grid-cols-2 sm:grid-cols-3 gap-2"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          {templates.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              onClick={() => addProviderFromTemplate(tpl)}
              className="rounded-xl px-3 py-2.5 text-left text-xs border-0 cursor-pointer transition-transform active:scale-[0.98]"
              style={{
                background: 'var(--ailora-surface-paper)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              <div className="font-medium truncate">{tpl.displayName}</div>
              <div
                className="text-[11px] truncate mt-0.5"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {tpl.defaultModels[0] ?? (isEn ? 'Custom URL & Key' : '自由配置接口')}
              </div>
            </button>
          ))}
        </div>
      ) : null}

      {/* Master-Detail Provider List */}
      <div className="grid grid-cols-1 md:grid-cols-[200px_1fr] gap-3.5">
        <div
          className="rounded-2xl p-2 space-y-1 max-h-72 overflow-y-auto ailora-panel-scroll"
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
            className="rounded-2xl p-4 space-y-3.5"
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
                  onClick={() =>
                    updateProvider(selectedProvider.id, (p) => ({ ...p, enabled: !p.enabled }))
                  }
                  className="rounded-full px-3 py-1 text-[11px] border-0 cursor-pointer"
                  style={{
                    background: selectedProvider.enabled
                      ? 'var(--ailora-accent-sage)'
                      : 'var(--ailora-surface-paper)',
                    color: selectedProvider.enabled
                      ? 'var(--ailora-accent-seal-ink)'
                      : 'var(--ailora-text-muted)',
                  }}
                >
                  {selectedProvider.enabled ? (isEn ? 'Active' : '启用') : isEn ? 'Muted' : '停用'}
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
                  className="w-full rounded-xl px-3 py-2 text-xs border-0 outline-none"
                  style={{ background: 'var(--ailora-surface-paper)' }}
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
                  placeholder="https://api.openai.com/v1"
                  className="w-full rounded-xl px-3 py-2 text-xs border-0 outline-none"
                  style={{ background: 'var(--ailora-surface-paper)' }}
                />
              </label>

              <label className="block space-y-1">
                <span style={{ color: 'var(--ailora-text-secondary)' }}>API Key</span>
                <input
                  type="password"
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
                  className="w-full rounded-xl px-3 py-2 text-xs border-0 outline-none"
                  style={{ background: 'var(--ailora-surface-paper)' }}
                />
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
                            {ctxK >= 1000 ? '1M' : `${ctxK}K`}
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

                      <div className="flex items-center gap-1 shrink-0">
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
                            : (r.message ?? 'Test failed'),
                        ),
                      )
                      .catch((err) => onNotify(err instanceof Error ? err.message : 'Test failed'))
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
          className="rounded-2xl p-4 space-y-3"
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
                className="w-full rounded-xl px-3 py-2 text-xs border-0 outline-none"
                style={{ background: 'var(--ailora-surface-paper)' }}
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
                className="w-full rounded-xl px-3 py-2 text-xs border-0 outline-none"
                style={{ background: 'var(--ailora-surface-paper)' }}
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
                    className="w-full rounded-xl px-2.5 py-1.5 text-xs border-0 outline-none"
                    style={{ background: 'var(--ailora-surface-paper)' }}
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

      <div className="flex justify-end">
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

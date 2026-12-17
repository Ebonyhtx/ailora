import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { BUNDLED_CATALOG, lookupModelPrice } from '@ailora/model-option-map';
import {
  Check,
  CircleNotch as Loader2,
  Lock,
  PencilSimple as Pencil,
  Plus,
  MagnifyingGlass as Search,
  Sparkle as Sparkles,
  Trash as Trash2,
  X,
} from '@phosphor-icons/react';
import { ScrollArea } from '../ui/ScrollArea.js';
import { Select } from '../ui/Select.js';
import { Switch } from '../ui/Switch.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import { useAiloraDialog } from '../ui/useAiloraDialog.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getCopy } from '../../lib/i18n.js';
import type {
  ApiProtocol,
  BundledCatalogPayload,
  CatalogTemplateItem,
  LocaleCode,
  ModelConfigState,
  ModelEntryV2,
  ModelProfile,
  ModelScenario,
  ModelStudioConfig,
  ProviderEntryV2,
  ProviderGroup,
  ProviderKind,
  ProvidersConfigV2,
  ProvidersV2State,
  ReasoningEffort,
} from '../../lib/types.js';
import { ModelEditModal, resolveModelMetaForUi } from './ModelEditModal.js';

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
  { group: 'relay', zh: '聚合平台', en: 'Gateways' },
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

function makeUniqueSlug(prefix: string): string {
  const rand =
    typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 6)
      : Math.random().toString(36).slice(2, 8);
  return `${prefix.replace(/[^a-zA-Z0-9_]/g, '_')}_${Date.now().toString(36)}_${rand}`;
}

function withUpdatedProviderFields(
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

function formatReasoningLabel(level: ReasoningEffort, isEn: boolean): string {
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
      ...(prof.cacheReadCostPer1M !== undefined
        ? { cacheReadCostPer1M: prof.cacheReadCostPer1M }
        : {}),
      ...(prof.cacheWriteCostPer1M !== undefined
        ? { cacheWriteCostPer1M: prof.cacheWriteCostPer1M }
        : {}),
      enabled: true,
    };
    if (existing) {
      byKey.set(key, { ...existing, models: [...existing.models, entry] });
      refByProfileId.set(prof.id, `${existing.id}:${entry.id}`);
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
      refByProfileId.set(prof.id, `${prvId}:${entry.id}`);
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
    ...(studio.scenarioReasoning ? { scenarioReasoning: studio.scenarioReasoning } : {}),
  };
}

function toLegacyStudio(v2: ProvidersConfigV2): ModelStudioConfig {
  const profiles: ModelProfile[] = [];
  const profileByRef = new Map<string, string>();
  for (const prv of v2.providers) {
    if (!prv.enabled) continue;
    for (const m of prv.models) {
      if (!m.enabled) continue;
      const pid = m.id;
      profileByRef.set(`${prv.id}:${m.id}`, pid);
      if (!profileByRef.has(`${prv.id}:${m.modelId}`)) {
        profileByRef.set(`${prv.id}:${m.modelId}`, pid);
      }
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
        ...(m.cacheReadCostPer1M !== undefined ? { cacheReadCostPer1M: m.cacheReadCostPer1M } : {}),
        ...(m.cacheWriteCostPer1M !== undefined
          ? { cacheWriteCostPer1M: m.cacheWriteCostPer1M }
          : {}),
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
    ...(v2.scenarioReasoning ? { scenarioReasoning: v2.scenarioReasoning } : {}),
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
  const copy = getCopy(locale);
  const pickerHeadingId = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  const {
    ref: pickerDialogRef,
    onCancel: onPickerCancel,
    onClickBackdrop: onPickerBackdrop,
    dialogProps: pickerDialogProps,
  } = useAiloraDialog(pickerOpen, () => setPickerOpen(false));

  const [draft, setDraft] = useState<ProvidersConfigV2>(
    () => providersState?.providers_v2 ?? buildFallbackV2FromStudio(modelConfig?.studio),
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const lastConfirmedRef = useRef<ProvidersConfigV2>(draft);

  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    () => draft.providers[0]?.id ?? null,
  );
  const [nameInputDraft, setNameInputDraft] = useState('');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [keyDraftInput, setKeyDraftInput] = useState('');
  const [replacingKeyForId, setReplacingKeyForId] = useState<string | null>(null);
  const [keyFieldNonce, setKeyFieldNonce] = useState(1);

  const [pickerQuery, setPickerQuery] = useState('');
  const [editingModel, setEditingModel] = useState<ModelEntryV2 | null | 'new'>(null);
  const [pendingDelete, setPendingDelete] = useState<
    | { readonly kind: 'provider'; readonly id: string }
    | { readonly kind: 'model'; readonly providerId: string; readonly modelId: string }
    | null
  >(null);
  const [testingProvider, setTestingProvider] = useState(false);
  const [syncState, setSyncState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightCountRef = useRef(0);
  const savedBadgeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (inFlightCountRef.current > 0) return;
    const source = providersState?.providers_v2 ?? buildFallbackV2FromStudio(modelConfig?.studio);
    setDraft(source);
    draftRef.current = source;
    lastConfirmedRef.current = source;
    setSelectedProviderId((prev) =>
      prev && source.providers.some((p) => p.id === prev)
        ? prev
        : (source.providers[0]?.id ?? null),
    );
  }, [providersState, modelConfig?.studio]);

  const templates: readonly CatalogTemplateItem[] =
    catalog && Array.isArray(catalog.templates) && catalog.templates.length > 0
      ? catalog.templates
      : BUNDLED_CATALOG.templates.map((t) => ({
          ...t,
          displayName: t.name,
          provider: t.providerKind,
          baseUrl: t.defaultBaseUrl,
          defaultModels: t.suggestedModels,
        }));
  const catalogModelsList = catalog && Array.isArray(catalog.models) ? catalog.models : undefined;

  const configuredHandles = useMemo(
    () => new Set(providersState?.configured_handles ?? modelConfig?.configured_handles ?? []),
    [modelConfig?.configured_handles, providersState?.configured_handles],
  );

  const selectedProvider = useMemo(
    () => draft.providers.find((p) => p.id === selectedProviderId) ?? draft.providers[0] ?? null,
    [draft.providers, selectedProviderId],
  );

  useEffect(() => {
    setNameInputDraft(selectedProvider?.name ?? '');
    setBaseUrlDraft(selectedProvider?.baseUrl ?? '');
  }, [selectedProvider?.id, selectedProvider?.name, selectedProvider?.baseUrl]);

  // Only switching providers clears a half-typed key draft; renaming or editing the
  // Base URL must never wipe a key the user just pasted.
  useEffect(() => {
    setKeyDraftInput('');
    setReplacingKeyForId(null);
  }, [selectedProvider?.id]);

  useEffect(
    () => () => {
      if (savedBadgeTimerRef.current !== null) {
        window.clearTimeout(savedBadgeTimerRef.current);
      }
    },
    [],
  );

  const persistV2 = useCallback(
    (nextDraft: ProvidersConfigV2, inlineSecrets?: Record<string, string>) => {
      setDraft(nextDraft);
      draftRef.current = nextDraft;
      inFlightCountRef.current += 1;
      setSyncState('saving');
      if (savedBadgeTimerRef.current !== null) {
        window.clearTimeout(savedBadgeTimerRef.current);
        savedBadgeTimerRef.current = null;
      }

      const task = saveQueueRef.current
        .then(async () => {
          if (onSaveProvidersV2) {
            await onSaveProvidersV2({
              providers_v2: nextDraft,
              ...(inlineSecrets && Object.keys(inlineSecrets).length > 0
                ? { inline_secrets: inlineSecrets }
                : {}),
            });
          } else {
            await onSaveModelStudio({
              studio: toLegacyStudio(nextDraft),
              ...(inlineSecrets && Object.keys(inlineSecrets).length > 0
                ? { inline_secrets: inlineSecrets }
                : {}),
            });
          }
        })
        .finally(() => {
          inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
        });

      saveQueueRef.current = task.then(
        () => {
          lastConfirmedRef.current = nextDraft;
          setSyncState('saved');
          savedBadgeTimerRef.current = window.setTimeout(() => {
            setSyncState('idle');
            savedBadgeTimerRef.current = null;
          }, 1800);
        },
        (err) => {
          setSyncState('idle');
          const confirmed = lastConfirmedRef.current;
          if (draftRef.current === nextDraft) {
            setDraft(confirmed);
            draftRef.current = confirmed;
            setSelectedProviderId((prev) =>
              prev && confirmed.providers.some((p) => p.id === prev)
                ? prev
                : (confirmed.providers[0]?.id ?? null),
            );
          }
          onNotify(formatLocalizedError(err, locale), 'error');
        },
      );
      return task;
    },
    [locale, onNotify, onSaveModelStudio, onSaveProvidersV2],
  );

  const allModelRefs = useMemo(() => {
    const out: Array<{
      readonly canonicalRef: string;
      readonly legacyRef: string;
      readonly label: string;
      readonly provider: ProviderEntryV2;
      readonly model: ModelEntryV2;
    }> = [];
    for (const prv of draft.providers) {
      if (!prv.enabled) continue;
      for (const m of prv.models) {
        if (!m.enabled) continue;
        out.push({
          canonicalRef: `${prv.id}:${m.id}`,
          legacyRef: `${prv.id}:${m.modelId}`,
          label: `${prv.name} · ${m.modelId}`,
          provider: prv,
          model: m,
        });
      }
    }
    return out;
  }, [draft.providers]);

  const chatModelRefs = useMemo(
    () => allModelRefs.filter((r) => r.model.kind === 'chat' || !r.model.kind),
    [allModelRefs],
  );

  const normalizeRef = useCallback(
    (rawRef: string | null | undefined): string => {
      if (!rawRef) return '';
      const byCanonical = allModelRefs.find((r) => r.canonicalRef === rawRef);
      if (byCanonical) return byCanonical.canonicalRef;
      const byLegacy = allModelRefs.find((r) => r.legacyRef === rawRef);
      if (byLegacy) return byLegacy.canonicalRef;
      return '';
    },
    [allModelRefs],
  );

  const primaryRef = normalizeRef(draft.assignments.dialogue ?? draft.assignments.primaryModelRef);
  const creationRef = normalizeRef(draft.assignments.worker);
  const lightweightRef = normalizeRef(
    draft.assignments.quick ?? draft.assignments.lightweightModelRef,
  );

  const findEffectiveModelItem = (explicitRef: string) =>
    allModelRefs.find((r) => r.canonicalRef === explicitRef) ??
    allModelRefs.find((r) => r.canonicalRef === primaryRef) ??
    chatModelRefs[0] ??
    allModelRefs[0] ??
    null;

  const resolveReasoningChoicesForTier = (explicitRef: string): readonly ReasoningEffort[] => {
    const item = findEffectiveModelItem(explicitRef);
    if (!item) return [];
    if (item.model.reasoningLevels !== undefined) {
      return item.model.reasoningLevels;
    }
    return resolveModelMetaForUi({
      modelId: item.model.modelId,
      providerKind: item.provider.providerKind,
      apiProtocol: item.provider.apiProtocol,
      templateId: item.provider.templateId,
      baseUrl: item.provider.baseUrl,
      catalogModels: catalogModelsList,
    }).reasoningLevels;
  };

  const updateSelectedProviderAndPersist = (
    id: string,
    updater: (prev: ProviderEntryV2) => ProviderEntryV2,
    inlineSecrets?: Record<string, string>,
  ) => {
    const cur = draftRef.current;
    const nextDraft: ProvidersConfigV2 = {
      ...cur,
      providers: cur.providers.map((p) => (p.id === id ? updater(p) : p)),
    };
    return persistV2(nextDraft, inlineSecrets).catch(() => undefined);
  };

  const addProviderFromTemplate = (tpl: CatalogTemplateItem) => {
    const slug = makeUniqueSlug(tpl.id);
    const handle = `cred://prv_${slug}`;
    const suggested = getTemplateModels(tpl);
    const baseUrl = getTemplateBaseUrl(tpl);
    const prvKind = getTemplateProvider(tpl);
    const models: ModelEntryV2[] = suggested.slice(0, 3).map((mId, idx) => {
      const meta = resolveModelMetaForUi({
        modelId: mId,
        providerKind: prvKind,
        apiProtocol: tpl.defaultProtocol,
        templateId: tpl.id,
        baseUrl: baseUrl || undefined,
        catalogModels: catalogModelsList,
      });
      return {
        id: `m_${idx}_${Date.now().toString(36).slice(-3)}_${Math.random().toString(36).slice(2, 4)}`,
        modelId: mId,
        kind: meta.modelKind,
        smartConfig: true,
        capabilities: meta.capabilities,
        contextWindow: meta.contextWindow,
        maxOutputTokens: meta.maxOutputTokens,
        reasoningLevels: [...meta.reasoningLevels],
        ...(meta.reasoningParamMap ? { reasoningParamMap: meta.reasoningParamMap } : {}),
        reasoningEffort: meta.defaultReasoningLevel ?? 'default',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        enabled: true,
      };
    });
    const nextPrv: ProviderEntryV2 = {
      id: `prv_${slug}`,
      name: getTemplateName(tpl),
      ...(tpl.id !== 'custom' ? { templateId: tpl.id } : {}),
      providerKind: prvKind,
      apiProtocol: tpl.defaultProtocol,
      ...(baseUrl ? { baseUrl } : {}),
      credentialHandle: handle,
      ...(tpl.group === 'local' || tpl.id === 'ollama' || tpl.id === 'lmstudio'
        ? { allowPrivateHost: true }
        : {}),
      enabled: true,
      models,
    };
    const cur = draftRef.current;
    const firstRef = models[0] ? `${nextPrv.id}:${models[0].id}` : null;
    const nextPrimary = cur.assignments.primaryModelRef || firstRef;
    const nextDraft: ProvidersConfigV2 = {
      ...cur,
      providers: [...cur.providers, nextPrv],
      assignments: {
        ...cur.assignments,
        primaryModelRef: nextPrimary,
        dialogue: cur.assignments.dialogue || nextPrimary,
      },
    };
    setSelectedProviderId(nextPrv.id);
    setKeyDraftInput('');
    setReplacingKeyForId(null);
    setKeyFieldNonce((n) => n + 1);
    setPickerOpen(false);
    setPickerQuery('');
    void persistV2(nextDraft).catch(() => undefined);
  };

  const addCustomProvider = () =>
    addProviderFromTemplate({
      id: 'custom',
      displayName: isEn ? 'Custom Provider' : '自定义提供商',
      provider: 'openai_compatible',
      defaultProtocol: 'openai_chat',
      baseUrl: '',
      defaultModels: [],
    });

  const handleDeleteProvider = (prv: ProviderEntryV2) => {
    const cur = draftRef.current;
    const remaining = cur.providers.filter((p) => p.id !== prv.id);
    const removedPrefix = `${prv.id}:`;
    const scrub = (ref: string | null | undefined) =>
      ref && ref.startsWith(removedPrefix) ? null : (ref ?? null);

    let fallbackRef: string | null = null;
    for (const p of remaining) {
      if (p.enabled && p.models.length > 0) {
        const m = p.models.find((x) => x.enabled) ?? p.models[0];
        if (m) {
          fallbackRef = `${p.id}:${m.id}`;
          break;
        }
      }
    }

    const nextPrimary = scrub(cur.assignments.primaryModelRef) ?? fallbackRef;
    const nextDraft: ProvidersConfigV2 = {
      ...cur,
      providers: remaining,
      assignments: {
        ...cur.assignments,
        primaryModelRef: nextPrimary,
        lightweightModelRef: scrub(cur.assignments.lightweightModelRef),
        dialogue: scrub(cur.assignments.dialogue) ?? nextPrimary,
        worker: scrub(cur.assignments.worker),
        router: scrub(cur.assignments.router),
        watch: scrub(cur.assignments.watch),
        attention: scrub(cur.assignments.attention),
        quick: scrub(cur.assignments.quick),
      },
    };
    // With no model left, stale per-tier reasoning intensities must not survive into
    // the next provider the user adds.
    if (nextPrimary === null) {
      delete (nextDraft as { scenarioReasoning?: unknown }).scenarioReasoning;
    }
    setKeyDraftInput('');
    setReplacingKeyForId(null);
    setKeyFieldNonce((n) => n + 1);
    setSelectedProviderId(remaining[0]?.id ?? null);
    void persistV2(nextDraft).catch(() => undefined);
  };

  const confirmPendingDelete = () => {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!target) return;
    if (target.kind === 'provider') {
      const prv = draftRef.current.providers.find((p) => p.id === target.id);
      if (prv) handleDeleteProvider(prv);
      return;
    }
    void updateSelectedProviderAndPersist(target.providerId, (p) => ({
      ...p,
      models: p.models.filter((item) => item.id !== target.modelId),
    }));
  };

  const commitProviderName = () => {
    if (!selectedProvider) return;
    const trimmed = nameInputDraft.trim();
    if (!trimmed) {
      setNameInputDraft(selectedProvider.name);
      return;
    }
    if (trimmed === selectedProvider.name) return;
    void updateSelectedProviderAndPersist(selectedProvider.id, (p) => ({ ...p, name: trimmed }));
  };

  const commitBaseUrl = () => {
    if (!selectedProvider) return;
    const trimmed = baseUrlDraft.trim();
    if (trimmed === (selectedProvider.baseUrl ?? '')) return;
    void updateSelectedProviderAndPersist(selectedProvider.id, (p) =>
      withUpdatedProviderFields(p, { baseUrl: trimmed }),
    );
  };

  const commitApiKey = async () => {
    if (!selectedProvider) return;
    const trimmed = keyDraftInput.trim();
    if (!trimmed) return;
    const targetHandle = selectedProvider.credentialHandle;
    const trimmedUrl = baseUrlDraft.trim();
    const trimmedName = nameInputDraft.trim() || selectedProvider.name;
    const cur = draftRef.current;
    const nextDraft: ProvidersConfigV2 = {
      ...cur,
      providers: cur.providers.map((p) =>
        p.id === selectedProvider.id
          ? withUpdatedProviderFields(p, { name: trimmedName, baseUrl: trimmedUrl })
          : p,
      ),
    };
    try {
      await persistV2(nextDraft, { [targetHandle]: trimmed });
      setKeyDraftInput('');
      setReplacingKeyForId(null);
      setKeyFieldNonce((n) => n + 1);
    } catch {
      // persistV2 notifies error cleanly
    }
  };

  const updateTierAssignment = (
    tier: 'dialogue' | 'creation' | 'lightweight',
    nextCanonicalRef: string,
  ) => {
    const cur = draftRef.current;
    const val = nextCanonicalRef || null;
    const prevSr = cur.scenarioReasoning ?? {};
    const tierModelChoices = resolveReasoningChoicesForTier(val ?? '');
    const scrubInvalidReasoning = (
      lvl: ReasoningEffort | undefined,
    ): ReasoningEffort | undefined =>
      lvl && lvl !== 'default' && tierModelChoices.length > 0 && !tierModelChoices.includes(lvl)
        ? 'default'
        : lvl;

    const nextAssignments =
      tier === 'dialogue'
        ? { ...cur.assignments, primaryModelRef: val, dialogue: val }
        : tier === 'creation'
          ? { ...cur.assignments, worker: val }
          : {
              ...cur.assignments,
              lightweightModelRef: val,
              router: val,
              watch: val,
              attention: val,
              quick: val,
            };

    const nextSrMap: Partial<Record<ModelScenario, ReasoningEffort>> = { ...prevSr };
    if (tier === 'dialogue') {
      const nextDialogue = scrubInvalidReasoning(prevSr.dialogue);
      if (nextDialogue === undefined) delete nextSrMap.dialogue;
      else nextSrMap.dialogue = nextDialogue;
    } else if (tier === 'creation') {
      const nextCreation = scrubInvalidReasoning(prevSr.creation);
      if (nextCreation === undefined) delete nextSrMap.creation;
      else nextSrMap.creation = nextCreation;
    } else {
      for (const key of ['quick', 'watch', 'steward'] as const) {
        const nextVal = scrubInvalidReasoning(prevSr[key]);
        if (nextVal === undefined) delete nextSrMap[key];
        else nextSrMap[key] = nextVal;
      }
    }

    void persistV2({
      ...cur,
      assignments: nextAssignments,
      scenarioReasoning: nextSrMap,
    }).catch(() => undefined);
  };

  const updateTierReasoning = (
    tier: 'dialogue' | 'creation' | 'lightweight',
    effort: ReasoningEffort,
  ) => {
    const cur = draftRef.current;
    const prevSr = cur.scenarioReasoning ?? {};
    const nextSr =
      tier === 'dialogue'
        ? { ...prevSr, dialogue: effort }
        : tier === 'creation'
          ? { ...prevSr, creation: effort }
          : { ...prevSr, quick: effort, watch: effort, steward: effort };

    void persistV2({
      ...cur,
      scenarioReasoning: nextSr,
    }).catch(() => undefined);
  };

  const selectedTemplate = selectedProvider?.templateId
    ? templates.find((t) => t.id === selectedProvider.templateId)
    : undefined;

  const hasSavedKey = Boolean(
    selectedProvider && configuredHandles.has(selectedProvider.credentialHandle),
  );
  const showKeyInput = Boolean(
    selectedProvider && (!hasSavedKey || replacingKeyForId === selectedProvider.id),
  );

  const normalizedQuery = pickerQuery.trim().toLowerCase();
  const matchesTemplate = (tpl: CatalogTemplateItem) => {
    if (!normalizedQuery) return true;
    return (
      getTemplateName(tpl).toLowerCase().includes(normalizedQuery) ||
      tpl.id.toLowerCase().includes(normalizedQuery) ||
      getTemplateModels(tpl).some((m) => m.toLowerCase().includes(normalizedQuery))
    );
  };

  return (
    <div className="space-y-4">
      {/* Header action + silent auto-save indicator */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="ailora-serif text-[18px] font-semibold m-0 leading-snug">
              {isEn ? 'Model Providers' : '模型提供方与密钥'}
            </h3>
            {syncState === 'saving' ? (
              <span
                className="inline-flex items-center gap-1 text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
                <span>{isEn ? 'Saving...' : '保存中…'}</span>
              </span>
            ) : syncState === 'saved' ? (
              <span
                className="inline-flex items-center gap-1 text-xs"
                style={{ color: 'var(--ailora-accent-sage)' }}
              >
                <Check size={16} aria-hidden="true" />
                <span>{isEn ? 'Saved' : '已自动保存'}</span>
              </span>
            ) : null}
          </div>
          <p
            className="text-xs mt-1 m-0 leading-relaxed"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {isEn
              ? 'Changes save automatically; specs, thinking modes and the official reference price match as you type. Open a model to override its price.'
              : '改动自动保存；填好密钥与模型名后，规格、思考方式与官方参考价会自动匹配，点开模型可改自定义价格。'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setPickerOpen(true)}
          className="ailora-hit inline-flex items-center justify-center gap-1.5 self-start rounded-xl px-3.5 text-xs font-medium border-0 cursor-pointer shrink-0 sm:self-auto"
          style={{
            background: 'var(--ailora-action-bg)',
            color: 'var(--ailora-action-ink)',
          }}
        >
          <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
          <span>{isEn ? 'Add Provider' : '添加提供方'}</span>
        </button>
      </div>

      {/* Empty State vs Master-Detail Provider List */}
      {draft.providers.length === 0 ? (
        <section
          className="rounded-2xl px-6 py-8 text-center space-y-4"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div
            className="mx-auto w-10 h-10 rounded-2xl flex items-center justify-center"
            style={{
              background: 'var(--ailora-surface-paper)',
              color: 'var(--ailora-accent-seal)',
            }}
          >
            <Sparkles size={18} aria-hidden="true" className="ailora-sig sig-sparkle" />
          </div>
          <div className="space-y-1 max-w-sm mx-auto">
            <div className="ailora-serif text-sm font-medium">
              {isEn ? 'No model providers configured yet' : '还没有配置模型提供商'}
            </div>
            <p
              className="text-xs leading-relaxed m-0"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {isEn
                ? 'Choose a popular preset or add any OpenAI / Anthropic / Gemini compatible custom provider.'
                : '挑一个常用官方或云平台，或直接添加自定义提供商，填入密钥就能开启对话与创作。'}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="ailora-hit inline-flex items-center gap-1.5 rounded-xl px-4 text-xs font-medium border-0 cursor-pointer"
              style={{
                background: 'var(--ailora-action-bg)',
                color: 'var(--ailora-action-ink)',
              }}
            >
              <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
              <span>{isEn ? 'Choose a Preset' : '挑选常用平台'}</span>
            </button>
            <button
              type="button"
              onClick={addCustomProvider}
              className="ailora-hit inline-flex items-center gap-1.5 rounded-xl px-4 text-xs font-medium border cursor-pointer"
              style={{
                background: 'var(--ailora-surface-paper)',
                borderColor: 'var(--ailora-border-strong)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
              <span>{isEn ? 'Add Custom Provider' : '添加自定义提供商'}</span>
            </button>
          </div>
        </section>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-[184px_minmax(0,1fr)] gap-3.5 items-start">
          {/* Left Provider List (compact; never stretches to create empty wells) */}
          <ScrollArea
            className="self-start w-full rounded-2xl max-h-[240px] md:max-h-[320px]"
            style={{
              background: 'var(--ailora-surface-subtle)',
              border: '1px solid var(--ailora-border-subtle)',
            }}
            viewportClassName="p-2 space-y-1"
          >
            {draft.providers.map((prv) => {
              const active = selectedProvider?.id === prv.id;
              const prvHasKey = configuredHandles.has(prv.credentialHandle);
              return (
                <button
                  key={prv.id}
                  type="button"
                  onClick={() => setSelectedProviderId(prv.id)}
                  className="ailora-hit w-full rounded-xl px-3 py-2.5 text-left text-sm border-0 cursor-pointer flex items-center justify-between gap-2"
                  style={{
                    background: active ? 'var(--ailora-surface-paper)' : 'transparent',
                    color: 'var(--ailora-text-primary)',
                    boxShadow: active
                      ? 'inset 0 0 0 1px var(--ailora-border-subtle), 0 2px 8px rgba(0,0,0,0.05)'
                      : 'none',
                  }}
                >
                  <span className="truncate font-medium">{prv.name}</span>
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    title={
                      !prv.enabled
                        ? isEn
                          ? 'Disabled'
                          : '已停用'
                        : prvHasKey
                          ? isEn
                            ? 'Key saved'
                            : '密钥已保存'
                          : isEn
                            ? 'Needs key'
                            : '待填密钥'
                    }
                    style={{
                      background: !prv.enabled
                        ? 'var(--ailora-text-muted)'
                        : prvHasKey
                          ? 'var(--ailora-accent-sage)'
                          : 'var(--ailora-accent-amber)',
                    }}
                  />
                </button>
              );
            })}
          </ScrollArea>

          {/* Right Selected Provider Detail */}
          {selectedProvider ? (
            <div
              className="rounded-2xl p-4 space-y-3"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <input
                  type="text"
                  value={nameInputDraft}
                  onChange={(e) => setNameInputDraft(e.target.value)}
                  onBlur={commitProviderName}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.currentTarget.blur();
                    }
                  }}
                  aria-label={isEn ? 'Provider Name' : '提供商名称'}
                  className="ailora-field font-medium text-sm bg-transparent border-0 outline-none flex-1 min-w-0 rounded-lg px-1.5 py-0.5 min-h-[44px] focus:bg-[var(--ailora-surface-paper)]"
                  style={{ color: 'var(--ailora-text-primary)' }}
                />
                <div className="flex items-center gap-2 shrink-0">
                  <Switch
                    checked={selectedProvider.enabled}
                    onCheckedChange={(next) =>
                      void updateSelectedProviderAndPersist(selectedProvider.id, (p) => ({
                        ...p,
                        enabled: next,
                      }))
                    }
                    ariaLabel={isEn ? 'Enable provider' : '启用提供商'}
                  />
                  <button
                    type="button"
                    aria-label={isEn ? 'Delete provider' : '删除提供商'}
                    onClick={() => setPendingDelete({ kind: 'provider', id: selectedProvider.id })}
                    className="icon-btn"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                  </button>
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <div className="block space-y-1">
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                    {isEn ? 'API Protocol' : '接口协议'}
                  </span>
                  <Select
                    value={selectedProvider.apiProtocol}
                    onChange={(nextProtoValue) => {
                      const nextProto = nextProtoValue as ApiProtocol;
                      const mappedKind =
                        selectedProvider.providerKind === 'openai_compatible'
                          ? 'openai_compatible'
                          : (PROTOCOL_CHOICES.find((c) => c.value === nextProto)?.providerKind ??
                            selectedProvider.providerKind);
                      void updateSelectedProviderAndPersist(selectedProvider.id, (p) => ({
                        ...p,
                        apiProtocol: nextProto,
                        providerKind: mappedKind,
                      }));
                    }}
                    ariaLabel={isEn ? 'API Protocol' : '接口协议'}
                    options={PROTOCOL_CHOICES.map((c) => ({
                      value: c.value,
                      label: isEn ? c.labelEn : c.labelZh,
                    }))}
                    className="text-xs"
                  />
                </div>

                <label className="block space-y-1">
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                    {isEn ? 'Base URL' : '接口地址 (Base URL)'}
                  </span>
                  <input
                    type="url"
                    value={baseUrlDraft}
                    onChange={(e) => setBaseUrlDraft(e.target.value)}
                    onBlur={commitBaseUrl}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.currentTarget.blur();
                      }
                    }}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder={
                      selectedTemplate?.baseUrl ||
                      selectedTemplate?.defaultBaseUrl ||
                      (selectedProvider.providerKind === 'anthropic' ||
                      selectedProvider.apiProtocol === 'anthropic_messages'
                        ? 'https://api.anthropic.com/v1'
                        : selectedProvider.providerKind === 'google' ||
                            selectedProvider.apiProtocol === 'google_genai'
                          ? 'https://generativelanguage.googleapis.com/v1beta'
                          : 'https://api.openai.com/v1')
                    }
                    className="ailora-field w-full px-3 py-1.5 text-xs"
                  />
                </label>

                {/* API Key: Write-only Sealed Vault Pattern (zero plaintext reveal once saved) */}
                <div className="space-y-1">
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>API Key</span>
                  {showKeyInput ? (
                    <div className="flex items-center gap-2">
                      <input
                        key={`key_${selectedProvider.id}_${keyFieldNonce}`}
                        type="password"
                        name={`ailora_prv_key_${selectedProvider.id}_${keyFieldNonce}`}
                        autoComplete="new-password"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        value={keyDraftInput}
                        onChange={(e) => setKeyDraftInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void commitApiKey();
                          }
                        }}
                        aria-label="API Key"
                        placeholder={
                          isEn
                            ? 'Paste API key (sealed on save, never shown again)'
                            : '粘贴 API Key（保存后加密封存，不再显示明文）'
                        }
                        className="ailora-field flex-1 min-w-0 px-3 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={!keyDraftInput.trim()}
                        onClick={() => void commitApiKey()}
                        className="ailora-hit rounded-xl px-3 py-1.5 text-xs font-medium border-0 cursor-pointer shrink-0 disabled:opacity-45"
                        style={{
                          background: 'var(--ailora-action-bg)',
                          color: 'var(--ailora-action-ink)',
                        }}
                      >
                        {isEn ? 'Seal Key' : '存入密钥'}
                      </button>
                      {hasSavedKey ? (
                        <button
                          type="button"
                          onClick={() => {
                            setKeyDraftInput('');
                            setReplacingKeyForId(null);
                          }}
                          className="ailora-hit rounded-xl px-2.5 py-1.5 text-xs border-0 cursor-pointer shrink-0"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            color: 'var(--ailora-text-secondary)',
                          }}
                        >
                          {isEn ? 'Cancel' : '取消'}
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <div
                      className="rounded-xl px-3 py-1.5 flex items-center justify-between gap-2"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Lock
                          size={16}
                          aria-hidden="true"
                          style={{ color: 'var(--ailora-accent-sage)' }}
                          className="ailora-sig sig-lock"
                        />
                        <span className="ailora-mono tracking-widest text-xs">••••••••••••</span>
                        <span
                          className="text-xs truncate"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {isEn
                            ? 'Encrypted in Vault (cannot reveal plaintext)'
                            : '已加密保存（不可查看明文）'}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setKeyDraftInput('');
                          setKeyFieldNonce((n) => n + 1);
                          setReplacingKeyForId(selectedProvider.id);
                        }}
                        className="ailora-hit rounded-lg px-2.5 py-1 text-xs border-0 cursor-pointer shrink-0"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {isEn ? 'Replace Key' : '更换密钥'}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Models under this provider */}
              <div className="space-y-1.5 pt-0.5">
                <div className="flex items-center justify-between text-xs gap-2">
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                    {isEn ? 'Models' : '已配模型'}
                  </span>
                  <div className="flex items-center gap-1.5">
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
                          ...(keyDraftInput.trim() ? { api_key: keyDraftInput.trim() } : {}),
                          ...(baseUrlDraft.trim() ? { base_url: baseUrlDraft.trim() } : {}),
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
                      className="ailora-hit rounded-lg px-2.5 py-1 text-xs border-0 cursor-pointer inline-flex items-center gap-1 disabled:opacity-50"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      {testingProvider ? (
                        <Loader2
                          size={16}
                          className="animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : null}
                      <span>{isEn ? 'Test Provider' : '测试连通'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingModel('new')}
                      className="ailora-hit rounded-lg px-2.5 py-1 text-xs border-0 cursor-pointer inline-flex items-center gap-1"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                      <span>{isEn ? 'Add Model' : '添加模型'}</span>
                    </button>
                  </div>
                </div>

                {selectedProvider.models.length === 0 ? (
                  <div
                    className="rounded-xl px-3 py-4 text-center text-xs"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      color: 'var(--ailora-text-muted)',
                    }}
                  >
                    {isEn
                      ? 'Click "Add Model" on the top right and enter a model ID.'
                      : '点击右上方“添加模型”，填入模型 ID 即可自动匹配规格。'}
                  </div>
                ) : (
                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {selectedProvider.models.map((m) => {
                      const meta = resolveModelMetaForUi({
                        modelId: m.modelId,
                        providerKind: selectedProvider.providerKind,
                        apiProtocol: selectedProvider.apiProtocol,
                        templateId: selectedProvider.templateId,
                        baseUrl: selectedProvider.baseUrl,
                        catalogModels: catalogModelsList,
                      });
                      // Saved per-model values win; catalog meta is only the fallback. This keeps
                      // the list badge in sync with manual edits made inside the edit modal.
                      const effectiveCtx = m.contextWindow ?? meta.contextWindow;
                      const ctxK = Math.round(effectiveCtx / 1024);
                      const caps = m.capabilities ?? meta.capabilities;
                      const levels = m.reasoningLevels ?? meta.reasoningLevels;
                      const officialPrice = lookupModelPrice({
                        provider: selectedProvider.providerKind,
                        model: m.modelId,
                        templateId: selectedProvider.templateId,
                        baseUrl: selectedProvider.baseUrl,
                        applyTimeWindows: false,
                      });
                      const hasCustomPrice =
                        (m.inputCostPer1M ?? 0) > 0 || (m.outputCostPer1M ?? 0) > 0;
                      const fmtPrice = (v: number) =>
                        `$${new Intl.NumberFormat(isEn ? 'en-US' : 'zh-CN', { maximumFractionDigits: 4 }).format(v)}`;
                      const priceLine = hasCustomPrice
                        ? `${isEn ? 'Custom' : '自定义'} ${fmtPrice(m.inputCostPer1M ?? 0)} / ${fmtPrice(m.outputCostPer1M ?? 0)} · 1M`
                        : officialPrice.status === 'priced'
                          ? `${isEn ? 'Official' : '官方参考'} ${fmtPrice(officialPrice.inputPer1M ?? 0)} / ${fmtPrice(officialPrice.outputPer1M ?? 0)} · 1M`
                          : officialPrice.status === 'free'
                            ? isEn
                              ? 'Local · free'
                              : '本地运行 · 免费'
                            : isEn
                              ? 'No built-in reference price'
                              : '暂未收录参考价';
                      return (
                        <li
                          key={m.id}
                          className="rounded-2xl px-3.5 py-3 flex items-center justify-between gap-3 text-sm"
                          style={{ background: 'var(--ailora-surface-paper)' }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-medium truncate">{m.modelId}</span>
                              <span
                                className="rounded-md px-1.5 py-0.5 text-xs tabular-nums"
                                style={{
                                  background: 'var(--ailora-surface-subtle)',
                                  color: 'var(--ailora-text-secondary)',
                                }}
                              >
                                {ctxK >= 1000 ? `${Number((ctxK / 1000).toFixed(1))}M` : `${ctxK}K`}
                              </span>
                              {caps?.vision ? (
                                <span
                                  className="rounded-md px-1.5 py-0.5 text-xs"
                                  style={{
                                    background: 'var(--ailora-surface-subtle)',
                                    color: 'var(--ailora-text-secondary)',
                                  }}
                                >
                                  {isEn ? 'Image' : '图片'}
                                </span>
                              ) : null}
                              {caps?.pdf ? (
                                <span
                                  className="rounded-md px-1.5 py-0.5 text-xs"
                                  style={{
                                    background: 'var(--ailora-surface-subtle)',
                                    color: 'var(--ailora-text-secondary)',
                                  }}
                                >
                                  PDF
                                </span>
                              ) : null}
                              {levels.length > 0 || caps?.reasoning ? (
                                <span
                                  className="rounded-md px-1.5 py-0.5 text-xs"
                                  style={{
                                    background: 'var(--ailora-surface-subtle)',
                                    color: 'var(--ailora-text-secondary)',
                                  }}
                                >
                                  {isEn ? 'Thinking' : '思考'}
                                </span>
                              ) : null}
                            </div>
                            <div
                              className="mt-1 text-xs tabular-nums"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {priceLine}
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <Switch
                              checked={m.enabled}
                              onCheckedChange={(next) =>
                                void updateSelectedProviderAndPersist(selectedProvider.id, (p) => ({
                                  ...p,
                                  models: p.models.map((item) =>
                                    item.id === m.id ? { ...item, enabled: next } : item,
                                  ),
                                }))
                              }
                              ariaLabel={isEn ? `Toggle ${m.modelId}` : `开关 ${m.modelId}`}
                            />
                            <button
                              type="button"
                              aria-label={isEn ? 'Edit model' : '编辑模型'}
                              onClick={() => setEditingModel(m)}
                              className="icon-btn"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              <Pencil size={16} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              aria-label={isEn ? 'Remove model' : '删除模型'}
                              onClick={() =>
                                setPendingDelete({
                                  kind: 'model',
                                  providerId: selectedProvider.id,
                                  modelId: m.id,
                                })
                              }
                              className="icon-btn"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              <Trash2
                                size={16}
                                aria-hidden="true"
                                className="ailora-sig sig-trash"
                              />
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                <div className="hidden" />
              </div>
            </div>
          ) : null}
        </div>
      )}

      {/* Simple 3-Tier Scheduling with Per-Tier Thinking Intensity */}
      {allModelRefs.length > 0 ? (
        <section
          className="rounded-2xl p-4 space-y-3"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div className="space-y-1">
            <h4
              className="ailora-serif text-[16px] font-semibold m-0"
              style={{ color: 'var(--ailora-text-primary)' }}
            >
              {isEn ? '3-Tier Model & Thinking Preferences' : '三档模型与思考强度'}
            </h4>
            <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
              {isEn
                ? 'Pick the model and thinking depth for each kind of work.'
                : '按事情轻重，选好每档的模型与思考深度。'}
            </p>
          </div>

          <div className="space-y-2 text-xs">
            {(
              [
                {
                  tier: 'dialogue' as const,
                  title: isEn ? 'Daily & Main Chat' : '日常与主谈',
                  desc: isEn
                    ? 'Everyday conversation, companion care & quick Q&A'
                    : '平时聊天沟通、随手问事与日常陪伴',
                  value: primaryRef,
                  emptyLabel: isEn ? 'Auto select best match' : '自动挑选',
                  reasoningVal: draft.scenarioReasoning?.dialogue ?? 'default',
                },
                {
                  tier: 'creation' as const,
                  title: isEn ? 'Deep Work & Creation' : '深度与创作',
                  desc: isEn
                    ? 'Writing essays, building apps & complex multi-step tasks'
                    : '长文撰写、构建交互应用与多步复杂任务',
                  value: creationRef,
                  emptyLabel: isEn ? 'Follow Daily & Main' : '跟随日常与主谈',
                  reasoningVal: draft.scenarioReasoning?.creation ?? 'default',
                },
                {
                  tier: 'lightweight' as const,
                  title: isEn ? 'Quiet Housekeeping' : '轻快与后台',
                  desc: isEn
                    ? 'Background memory tidying, branch naming & calm check-ins'
                    : '后台记忆梳理、支线拟题与关注巡检',
                  value: lightweightRef,
                  emptyLabel: isEn ? 'Follow Daily & Main' : '跟随日常与主谈',
                  reasoningVal: draft.scenarioReasoning?.quick ?? 'default',
                },
              ] as const
            ).map((row) => {
              const supportedLevels = resolveReasoningChoicesForTier(row.value);
              const selectReasoningValue = supportedLevels.includes(row.reasoningVal)
                ? row.reasoningVal
                : 'default';
              return (
                <div
                  key={row.tier}
                  className="rounded-xl p-3.5 space-y-2.5"
                  style={{ background: 'var(--ailora-surface-paper)' }}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span className="font-medium text-xs">{row.title}</span>
                    <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                      {row.desc}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_148px] gap-2 items-center">
                    <Select
                      ariaLabel={row.title}
                      value={row.value}
                      onChange={(nextValue) => updateTierAssignment(row.tier, nextValue)}
                      options={[
                        { value: '', label: row.emptyLabel },
                        ...chatModelRefs.map((m) => ({
                          value: m.canonicalRef,
                          label: m.label,
                        })),
                      ]}
                    />

                    {supportedLevels.length > 0 ? (
                      <Select
                        ariaLabel={`${row.title}${isEn ? ' Thinking Intensity' : '思考强度'}`}
                        value={selectReasoningValue}
                        onChange={(nextValue) =>
                          updateTierReasoning(row.tier, nextValue as ReasoningEffort)
                        }
                        options={[
                          {
                            value: 'default',
                            label:
                              row.tier === 'lightweight'
                                ? isEn
                                  ? 'Auto · Economy'
                                  : '自动省流'
                                : isEn
                                  ? 'Model Default'
                                  : '跟随模型默认',
                          },
                          ...supportedLevels.map((lvl) => ({
                            value: lvl,
                            label: formatReasoningLabel(lvl, isEn),
                          })),
                        ]}
                      />
                    ) : (
                      <span
                        className="rounded-xl px-2.5 py-1.5 text-xs text-center"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-muted)',
                        }}
                      >
                        {isEn ? 'Standard output' : '常规直出'}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Spacious Provider Preset + Custom Provider Picker Modal */}
      {pickerOpen ? (
        <dialog
          ref={pickerDialogRef}
          aria-labelledby={pickerHeadingId}
          aria-label={isEn ? 'Choose a Model Provider' : '选择模型提供方'}
          className="ailora-dialog ailora-modal m-auto rounded-3xl p-0 shadow-2xl overflow-hidden"
          style={{
            width: 'min(620px, calc(100vw - 32px))',
            maxHeight: '84dvh',
            background: 'var(--ailora-surface-paper)',
            border: '1px solid var(--ailora-border-strong)',
            color: 'var(--ailora-text-primary)',
          }}
          onCancel={onPickerCancel}
          onClick={onPickerBackdrop}
          {...pickerDialogProps}
        >
          <div className="flex flex-col max-h-[84dvh] min-h-0">
            <div
              className="flex items-center justify-between px-6 py-4 shrink-0"
              style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
            >
              <h3 id={pickerHeadingId} className="ailora-serif text-base font-semibold m-0">
                {isEn ? 'Add Model Provider' : '添加模型提供方'}
              </h3>
              <button
                type="button"
                onClick={() => setPickerOpen(false)}
                aria-label={isEn ? 'Close' : '关闭'}
                className="icon-btn shrink-0"
              >
                <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
              </button>
            </div>

            <div className="px-6 pt-3.5 pb-2 shrink-0 space-y-3">
              <div className="relative">
                <Search
                  size={16}
                  aria-hidden="true"
                  className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  style={{ color: 'var(--ailora-text-muted)' }}
                />
                <input
                  type="search"
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  placeholder={isEn ? 'Search presets or model names...' : '搜索平台或模型名称…'}
                  aria-label={isEn ? 'Search providers' : '搜索提供方'}
                  className="ailora-field w-full pl-9 pr-3 py-2 text-xs"
                />
              </div>

              {/* Peer-level Custom Provider Entry */}
              <button
                type="button"
                onClick={addCustomProvider}
                className="w-full rounded-2xl px-4 py-3 text-left border cursor-pointer flex items-center justify-between gap-3"
                style={{
                  borderColor: 'var(--ailora-border-strong)',
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    className="w-8 h-8 rounded-xl inline-flex items-center justify-center shrink-0"
                    style={{
                      background: 'var(--ailora-action-bg)',
                      color: 'var(--ailora-action-ink)',
                    }}
                  >
                    <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-xs font-medium">
                      {isEn ? 'Add Custom Provider' : '添加自定义提供商'}
                    </div>
                    <div
                      className="text-xs mt-0.5 truncate"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {isEn
                        ? 'Any OpenAI, Anthropic, or Gemini compatible Base URL & key'
                        : '自由填写 OpenAI、Anthropic 或 Gemini 兼容地址与密钥'}
                    </div>
                  </div>
                </div>
              </button>
            </div>

            <ScrollArea className="flex-1 min-h-0" viewportClassName="px-6 pb-6 pt-2 space-y-4">
              {TEMPLATE_GROUPS.map((grp) => {
                const items = templates.filter((t) => {
                  const inferredGroup =
                    t.group ??
                    (t.id === 'openai' || t.id === 'anthropic' || t.id === 'google'
                      ? 'official'
                      : t.id === 'ollama' || t.id === 'lmstudio'
                        ? 'local'
                        : 'cloud');
                  return inferredGroup === grp.group && matchesTemplate(t);
                });
                if (items.length === 0) return null;
                return (
                  <div key={grp.group} className="space-y-2 pt-1 first:pt-0">
                    <div
                      className="text-xs font-medium px-0.5 tracking-wide"
                      style={{ color: 'var(--ailora-text-secondary)' }}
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
                            className="min-h-[52px] rounded-xl px-3 py-2.5 text-left text-[13px] border cursor-pointer transition-transform active:scale-[0.98]"
                            style={{
                              borderColor: 'var(--ailora-border-subtle)',
                              background: 'var(--ailora-surface-elevated)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            <div className="font-medium truncate">{getTemplateName(tpl)}</div>
                            <div
                              className="text-xs truncate mt-0.5"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {modelsList[0] ?? (isEn ? 'Custom Model' : '自由填入模型')}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </ScrollArea>
          </div>
        </dialog>
      ) : null}

      {selectedProvider ? (
        <ModelEditModal
          open={editingModel !== null}
          model={editingModel === 'new' || editingModel === null ? null : editingModel}
          templateId={selectedProvider.templateId}
          suggestedModels={selectedTemplate ? getTemplateModels(selectedTemplate) : []}
          providerKind={selectedProvider.providerKind}
          apiProtocol={selectedProvider.apiProtocol}
          credentialHandle={selectedProvider.credentialHandle}
          baseUrl={baseUrlDraft.trim() || selectedProvider.baseUrl}
          allowPrivateHost={selectedProvider.allowPrivateHost}
          apiKeyDraft={keyDraftInput}
          catalogModels={catalogModelsList}
          locale={locale}
          onTestConnection={onTestModel}
          onClose={() => setEditingModel(null)}
          onSave={(savedModel) => {
            const cur = draftRef.current;
            const pendingUrl = baseUrlDraft.trim();
            const pendingName = nameInputDraft.trim();
            const pendingKey = keyDraftInput.trim();
            const updatedProviders = cur.providers.map((p) => {
              if (p.id !== selectedProvider.id) return p;
              const exists = p.models.some((x) => x.id === savedModel.id);
              const nextModels = exists
                ? p.models.map((x) => (x.id === savedModel.id ? savedModel : x))
                : [...p.models, savedModel];
              return withUpdatedProviderFields(p, {
                name: pendingName || p.name,
                baseUrl: pendingUrl,
                models: nextModels,
              });
            });
            const defaultRef =
              cur.assignments.primaryModelRef || `${selectedProvider.id}:${savedModel.id}`;
            const nextDraft: ProvidersConfigV2 = {
              ...cur,
              providers: updatedProviders,
              assignments: {
                ...cur.assignments,
                primaryModelRef: defaultRef,
                dialogue: cur.assignments.dialogue || defaultRef,
              },
            };
            setEditingModel(null);
            if (pendingKey) {
              setKeyDraftInput('');
              setReplacingKeyForId(null);
              setKeyFieldNonce((n) => n + 1);
            }
            void persistV2(
              nextDraft,
              pendingKey ? { [selectedProvider.credentialHandle]: pendingKey } : undefined,
            ).catch(() => undefined);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={copy.confirmDeleteTitle}
        body={copy.confirmDeleteBody}
        confirmLabel={copy.confirmDeleteConfirm}
        cancelLabel={copy.cancelAction}
        onCancel={() => setPendingDelete(null)}
        onConfirm={confirmPendingDelete}
      />
    </div>
  );
}

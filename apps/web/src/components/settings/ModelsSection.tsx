import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BUNDLED_CATALOG, lookupModelPrice } from '@ailora/model-option-map';
import { BUILTIN_SUBAGENT_TEMPLATES } from '@ailora/protocol';
import { ChevronDown, LoaderCircle as Loader2 } from 'lucide-react';
import {
  AnimatedLock,
  AnimatedCheck as Check,
  AnimatedPencil as Pencil,
  AnimatedPlus as Plus,
  AnimatedSparkle as Sparkles,
  AnimatedTrash as Trash2,
} from '../motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../motion-primitives/disclosure.js';
import { ScrollArea } from '../ui/ScrollArea.js';
import { Select } from '../ui/Select.js';
import { Switch } from '../ui/Switch.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';

import { formatLocalizedError } from '../../lib/errors.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../lib/copy/settings.js';
import type {
  ApiProtocol,
  BuiltinSubagentTemplate,
  BundledCatalogPayload,
  CatalogTemplateItem,
  LocaleCode,
  ModelConfigState,
  ModelEntryV2,
  ModelScenario,
  ProviderEntryV2,
  ProviderKind,
  ProvidersConfigV2,
  ReasoningEffort,
  SubagentTemplateModelOverride,
  SubagentTemplateOverridesMap,
} from '../../lib/types.js';
import { ModelEditModal, resolveModelMetaForUi } from './ModelEditModal.js';
import {
  EMPTY_PROVIDERS_CONFIG,
  PROTOCOL_CHOICES,
  formatReasoningLabel,
  getTemplateBaseUrl,
  getTemplateModels,
  getTemplateName,
  getTemplateProvider,
  makeUniqueSlug,
  withUpdatedProviderFields,
} from './model-section-helpers.js';
import { ModelProviderPicker } from './ModelProviderPicker.js';
import { ProviderLogo } from '../ProviderLogo.js';

export function scrubReasoningLevelForChoices(
  level: ReasoningEffort | undefined,
  choices: readonly ReasoningEffort[],
): ReasoningEffort | undefined {
  return level && level !== 'default' && (choices.length === 0 || !choices.includes(level))
    ? 'default'
    : level;
}

export interface ModelsSectionProps {
  readonly locale: LocaleCode;
  readonly modelConfig: ModelConfigState | null;
  readonly modelConfigError?: string | null | undefined;
  readonly catalog?: BundledCatalogPayload | null | undefined;
  readonly onSaveModelConfig: (payload: {
    providers_v2: ProvidersConfigV2;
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
    reasoning_levels?: readonly ReasoningEffort[] | undefined;
    reasoning_param_map?: string | undefined;
  }) => Promise<{
    ok: boolean;
    model?: string | undefined;
    latency_ms?: number | undefined;
    message?: string | undefined;
  }>;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

export function ModelsSection({
  locale,
  modelConfig,
  modelConfigError = null,
  catalog,
  onSaveModelConfig,
  onTestModel,
  onNotify,
}: ModelsSectionProps) {
  const copy = getSettingsCopy(locale);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [draft, setDraft] = useState<ProvidersConfigV2>(
    () => modelConfig?.providers_v2 ?? EMPTY_PROVIDERS_CONFIG,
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

  const [editingModel, setEditingModel] = useState<ModelEntryV2 | null | 'new'>(null);
  const [pendingDelete, setPendingDelete] = useState<
    | { readonly kind: 'provider'; readonly id: string }
    | { readonly kind: 'model'; readonly providerId: string; readonly modelId: string }
    | null
  >(null);
  const [testingProvider, setTestingProvider] = useState(false);
  const [subagentTemplatesOpen, setSubagentTemplatesOpen] = useState(false);
  const [syncState, setSyncState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightCountRef = useRef(0);
  const savedBadgeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (inFlightCountRef.current > 0) return;
    const source = modelConfig?.providers_v2 ?? EMPTY_PROVIDERS_CONFIG;
    setDraft(source);
    draftRef.current = source;
    lastConfirmedRef.current = source;
    setSelectedProviderId((prev) =>
      prev && source.providers.some((p) => p.id === prev)
        ? prev
        : (source.providers[0]?.id ?? null),
    );
  }, [modelConfig?.providers_v2]);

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
    () => new Set(modelConfig?.configured_handles ?? []),
    [modelConfig?.configured_handles],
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
          await onSaveModelConfig({
            providers_v2: nextDraft,
            ...(inlineSecrets && Object.keys(inlineSecrets).length > 0
              ? { inline_secrets: inlineSecrets }
              : {}),
          });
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
    [locale, onNotify, onSaveModelConfig],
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
  const subagentRef = normalizeRef(draft.assignments.worker);

  const findEffectiveModelItem = (explicitRef: string, fallbackRef = '') =>
    allModelRefs.find((r) => r.canonicalRef === explicitRef) ??
    allModelRefs.find((r) => r.canonicalRef === fallbackRef) ??
    allModelRefs.find((r) => r.canonicalRef === primaryRef) ??
    chatModelRefs[0] ??
    allModelRefs[0] ??
    null;

  const resolveReasoningChoicesForRef = (
    explicitRef: string,
    fallbackRef = '',
  ): readonly ReasoningEffort[] => {
    const item = findEffectiveModelItem(explicitRef, fallbackRef);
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

  const customizedTemplateCount = useMemo(() => {
    const overrides = draft.subagentTemplateOverrides;
    if (!overrides) return 0;
    let count = 0;
    for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
      const entry = overrides[tpl];
      if (!entry) continue;
      const hasModel = Boolean(normalizeRef(entry.modelRef));
      const hasReasoning = Boolean(entry.reasoningEffort && entry.reasoningEffort !== 'default');
      if (hasModel || hasReasoning) count += 1;
    }
    return count;
  }, [draft.subagentTemplateOverrides, normalizeRef]);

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
      displayName: copy.models.customProviderName,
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
    const nextTemplateOverrides: Partial<
      Record<BuiltinSubagentTemplate, SubagentTemplateModelOverride>
    > = {};
    if (nextPrimary !== null && cur.subagentTemplateOverrides) {
      for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
        const entry = cur.subagentTemplateOverrides[tpl];
        if (!entry) continue;
        const nextModelRef = scrub(entry.modelRef);
        const nextEffort =
          entry.reasoningEffort && entry.reasoningEffort !== 'default'
            ? entry.reasoningEffort
            : undefined;
        if (nextModelRef || nextEffort) {
          nextTemplateOverrides[tpl] = {
            ...(nextModelRef ? { modelRef: nextModelRef } : {}),
            ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
          };
        }
      }
    }
    const nextDraft: ProvidersConfigV2 = {
      ...cur,
      providers: remaining,
      assignments: {
        ...cur.assignments,
        primaryModelRef: nextPrimary,
        lightweightModelRef: null,
        dialogue: scrub(cur.assignments.dialogue) ?? nextPrimary,
        worker: scrub(cur.assignments.worker),
        router: null,
        watch: null,
        attention: null,
        quick: null,
      },
      ...(Object.keys(nextTemplateOverrides).length > 0
        ? { subagentTemplateOverrides: nextTemplateOverrides as SubagentTemplateOverridesMap }
        : {}),
    };
    if (Object.keys(nextTemplateOverrides).length === 0) {
      delete (nextDraft as { subagentTemplateOverrides?: unknown }).subagentTemplateOverrides;
    }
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

  const buildCleanedTemplateOverrides = (
    raw: Partial<Record<BuiltinSubagentTemplate, SubagentTemplateModelOverride | undefined>>,
  ): SubagentTemplateOverridesMap | undefined => {
    const out: Partial<Record<BuiltinSubagentTemplate, SubagentTemplateModelOverride>> = {};
    for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
      const entry = raw[tpl];
      if (!entry) continue;
      const modelRef = entry.modelRef ? entry.modelRef : null;
      const reasoningEffort =
        entry.reasoningEffort && entry.reasoningEffort !== 'default'
          ? entry.reasoningEffort
          : undefined;
      if (modelRef || reasoningEffort) {
        out[tpl] = {
          ...(modelRef ? { modelRef } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        };
      }
    }
    return Object.keys(out).length > 0 ? (out as SubagentTemplateOverridesMap) : undefined;
  };

  const updateTierAssignment = (tier: 'main' | 'subagent', nextCanonicalRef: string) => {
    const cur = draftRef.current;
    const val = nextCanonicalRef || null;
    const prevSr = cur.scenarioReasoning ?? {};
    const nextAssignments =
      tier === 'main'
        ? {
            ...cur.assignments,
            primaryModelRef: val,
            dialogue: val,
            // ADR-0124 WS3: maintenance defaults follow Main; drop legacy lightweight overrides.
            lightweightModelRef: null,
            router: null,
            watch: null,
            attention: null,
            quick: null,
          }
        : {
            ...cur.assignments,
            worker: val,
          };

    const nextMainRef = tier === 'main' ? (val ?? '') : primaryRef;
    const nextSubagentRef = tier === 'subagent' ? (val ?? '') : subagentRef;

    const nextSrMap: Partial<Record<ModelScenario, ReasoningEffort>> = { ...prevSr };
    if (tier === 'main') {
      const mainChoices = resolveReasoningChoicesForRef(nextMainRef);
      const nextDialogue = scrubReasoningLevelForChoices(prevSr.dialogue, mainChoices);
      if (nextDialogue === undefined) delete nextSrMap.dialogue;
      else nextSrMap.dialogue = nextDialogue;
      // Clear retired lightweight/maintenance overrides so background follows Main cleanly.
      delete nextSrMap.quick;
      delete nextSrMap.watch;
      delete nextSrMap.steward;
      if (!nextSubagentRef && prevSr.creation !== undefined) {
        const nextCreation = scrubReasoningLevelForChoices(prevSr.creation, mainChoices);
        if (nextCreation === undefined || nextCreation === 'default') delete nextSrMap.creation;
        else nextSrMap.creation = nextCreation;
      }
    } else {
      const subagentChoices = resolveReasoningChoicesForRef(nextSubagentRef, nextMainRef);
      const nextCreation = scrubReasoningLevelForChoices(prevSr.creation, subagentChoices);
      if (nextCreation === undefined || nextCreation === 'default') delete nextSrMap.creation;
      else nextSrMap.creation = nextCreation;
    }

    const nextOverridesDraft: Partial<
      Record<BuiltinSubagentTemplate, SubagentTemplateModelOverride | undefined>
    > = { ...(cur.subagentTemplateOverrides ?? {}) };
    for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
      const entry = nextOverridesDraft[tpl];
      if (!entry?.reasoningEffort || entry.reasoningEffort === 'default') continue;
      if (entry.modelRef) continue;
      const effectiveChoices = resolveReasoningChoicesForRef(nextSubagentRef, nextMainRef);
      const scrubbed = scrubReasoningLevelForChoices(entry.reasoningEffort, effectiveChoices);
      nextOverridesDraft[tpl] = {
        ...(entry.modelRef ? { modelRef: entry.modelRef } : {}),
        ...(scrubbed && scrubbed !== 'default' ? { reasoningEffort: scrubbed } : {}),
      };
    }
    const cleanedOverrides = buildCleanedTemplateOverrides(nextOverridesDraft);

    const nextDraft: ProvidersConfigV2 = {
      ...cur,
      assignments: nextAssignments,
      scenarioReasoning: nextSrMap,
      ...(cleanedOverrides ? { subagentTemplateOverrides: cleanedOverrides } : {}),
    };
    if (!cleanedOverrides) {
      delete (nextDraft as { subagentTemplateOverrides?: unknown }).subagentTemplateOverrides;
    }

    void persistV2(nextDraft).catch(() => undefined);
  };

  const updateTierReasoning = (tier: 'main' | 'subagent', effort: ReasoningEffort) => {
    const cur = draftRef.current;
    const prevSr = cur.scenarioReasoning ?? {};
    const nextSr: Partial<Record<ModelScenario, ReasoningEffort>> = { ...prevSr };
    if (tier === 'main') {
      nextSr.dialogue = effort;
      delete nextSr.quick;
      delete nextSr.watch;
      delete nextSr.steward;
    } else if (effort === 'default') {
      delete nextSr.creation;
    } else {
      nextSr.creation = effort;
    }

    void persistV2({
      ...cur,
      scenarioReasoning: nextSr,
    }).catch(() => undefined);
  };

  const updateSubagentTemplateOverride = (
    template: BuiltinSubagentTemplate,
    patch: { readonly modelRef?: string | null; readonly reasoningEffort?: ReasoningEffort },
  ) => {
    const cur = draftRef.current;
    const prevEntry = cur.subagentTemplateOverrides?.[template];
    const nextModelRef =
      patch.modelRef !== undefined ? patch.modelRef || null : (prevEntry?.modelRef ?? null);
    const effectiveChoices = resolveReasoningChoicesForRef(
      nextModelRef ?? subagentRef,
      nextModelRef ? '' : primaryRef,
    );
    const rawEffort =
      patch.reasoningEffort !== undefined ? patch.reasoningEffort : prevEntry?.reasoningEffort;
    const scrubbedEffort =
      patch.modelRef !== undefined
        ? scrubReasoningLevelForChoices(rawEffort, effectiveChoices)
        : rawEffort;

    const nextOverridesDraft: Partial<
      Record<BuiltinSubagentTemplate, SubagentTemplateModelOverride | undefined>
    > = {
      ...(cur.subagentTemplateOverrides ?? {}),
      [template]: {
        ...(nextModelRef ? { modelRef: nextModelRef } : {}),
        ...(scrubbedEffort && scrubbedEffort !== 'default'
          ? { reasoningEffort: scrubbedEffort }
          : {}),
      },
    };
    const cleanedOverrides = buildCleanedTemplateOverrides(nextOverridesDraft);
    const nextDraft: ProvidersConfigV2 = {
      ...cur,
      ...(cleanedOverrides ? { subagentTemplateOverrides: cleanedOverrides } : {}),
    };
    if (!cleanedOverrides) {
      delete (nextDraft as { subagentTemplateOverrides?: unknown }).subagentTemplateOverrides;
    }
    void persistV2(nextDraft).catch(() => undefined);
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

  return (
    <div className="space-y-4">
      {modelConfigError ? (
        <section
          role="alert"
          className="rounded-2xl px-4 py-3 space-y-1"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-accent-amber)',
          }}
        >
          <div className="text-sm font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
            {copy.models.configLoadErrorTitle}
          </div>
          <p className="text-xs leading-relaxed m-0" style={{ color: 'var(--ailora-text-muted)' }}>
            {copy.models.configLoadErrorDesc}
          </p>
        </section>
      ) : null}
      {/* Header action + silent auto-save indicator */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="ailora-serif text-lg font-semibold m-0 leading-snug">
              {copy.models.providersHeading}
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
                <span>{copy.models.saving}</span>
              </span>
            ) : syncState === 'saved' ? (
              <span
                className="inline-flex items-center gap-1 text-xs"
                style={{ color: 'var(--ailora-accent-sage)' }}
              >
                <Check size={16} aria-hidden="true" />
                <span>{copy.models.saved}</span>
              </span>
            ) : null}
          </div>
          <p
            className="text-xs mt-1 m-0 leading-relaxed"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {copy.models.providersDescription}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setPickerOpen(true)}
          className="ailora-btn ailora-btn-pine shrink-0 self-start sm:self-auto"
        >
          <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
          <span>{copy.models.addProvider}</span>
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
              {copy.models.emptyProvidersTitle}
            </div>
            <p
              className="text-xs leading-relaxed m-0"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {copy.models.emptyProvidersDesc}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="ailora-btn ailora-btn-pine"
            >
              <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
              <span>{copy.models.choosePreset}</span>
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
              <span>{copy.models.addCustomProvider}</span>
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
                  <span className="flex items-center gap-2 min-w-0">
                    <ProviderLogo id={prv.templateId ?? prv.id} size={15} />
                    <span className="truncate font-medium">{prv.name}</span>
                  </span>
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    title={
                      !prv.enabled
                        ? copy.models.providerStatusDisabled
                        : prvHasKey
                          ? copy.models.providerStatusKeySaved
                          : copy.models.providerStatusNeedsKey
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
                  aria-label={copy.models.providerNameAria}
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
                    ariaLabel={copy.models.enableProviderAria}
                  />
                  <button
                    type="button"
                    aria-label={copy.models.deleteProviderAria}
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
                    {copy.models.apiProtocol}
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
                    ariaLabel={copy.models.apiProtocol}
                    options={PROTOCOL_CHOICES.map((c) => ({
                      value: c.value,
                      label: copy.models[c.labelKey],
                    }))}
                    className="text-xs"
                  />
                </div>

                <label className="block space-y-1">
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                    {copy.models.baseUrl}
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
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                    {copy.models.apiKey}
                  </span>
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
                        aria-label={copy.models.apiKey}
                        placeholder={copy.models.apiKeyPlaceholder}
                        className="ailora-field flex-1 min-w-0 px-3 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={!keyDraftInput.trim()}
                        onClick={() => void commitApiKey()}
                        className="ailora-hit models-seal-key-btn rounded-xl px-3 py-1.5 text-xs font-medium border-0 cursor-pointer shrink-0"
                      >
                        {copy.models.sealKey}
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
                          {copy.cancelAction}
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
                        <AnimatedLock
                          size={16}
                          weight="regular"
                          aria-hidden="true"
                          className="settings-key-sealed-lock"
                        />
                        <span className="ailora-mono tracking-widest text-xs">••••••••••••</span>
                        <span
                          className="text-xs truncate"
                          style={{ color: 'var(--ailora-text-muted)' }}
                        >
                          {copy.models.keySealedNote}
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
                        {copy.models.replaceKey}
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Models under this provider */}
              <div className="space-y-1.5 pt-0.5">
                <div className="flex items-center justify-between text-xs gap-2">
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                    {copy.models.modelsLabel}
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
                          ...(targetModel.reasoningLevels
                            ? { reasoning_levels: targetModel.reasoningLevels }
                            : {}),
                          ...(targetModel.reasoningParamMap
                            ? { reasoning_param_map: targetModel.reasoningParamMap }
                            : {}),
                        })
                          .then((r) =>
                            onNotify(
                              r.ok
                                ? `${targetModel.modelId} ${copy.models.testOk} (${r.latency_ms ?? 0}ms)`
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
                      <span>{copy.models.testProvider}</span>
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
                      <span>{copy.models.addModel}</span>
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
                    {copy.models.emptyModelsHint}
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
                        `$${new Intl.NumberFormat(locale, { maximumFractionDigits: 4 }).format(v)}`;
                      const priceLine = hasCustomPrice
                        ? `${copy.models.priceCustom} ${fmtPrice(m.inputCostPer1M ?? 0)} / ${fmtPrice(m.outputCostPer1M ?? 0)} · 1M`
                        : officialPrice.status === 'priced'
                          ? `${copy.models.priceOfficial} ${fmtPrice(officialPrice.inputPer1M ?? 0)} / ${fmtPrice(officialPrice.outputPer1M ?? 0)} · 1M`
                          : officialPrice.status === 'free'
                            ? copy.models.priceLocalFree
                            : copy.models.priceUnknown;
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
                                  {copy.models.capabilityImage}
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
                                  {copy.models.capabilityPdf}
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
                                  {copy.models.capabilityThinking}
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
                              ariaLabel={`${copy.models.toggleModelAriaPrefix}${m.modelId}`}
                            />
                            <button
                              type="button"
                              aria-label={copy.models.editModelAria}
                              onClick={() => setEditingModel(m)}
                              className="icon-btn"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              <Pencil size={16} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              aria-label={copy.models.removeModelAria}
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

      {/* 2-Tier Model & Thinking Intensity Configuration (ADR-0124 WS3) */}
      {allModelRefs.length > 0 ? (
        <section
          className="rounded-2xl p-4 space-y-3"
          data-testid="models-two-tier-section"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div className="space-y-1">
            <h4
              className="ailora-serif text-md font-semibold m-0"
              style={{ color: 'var(--ailora-text-primary)' }}
            >
              {copy.models.tierSectionTitle}
            </h4>
            <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.models.tierSectionDesc}
            </p>
          </div>

          <div className="space-y-2 text-xs">
            {/* Tier 1: Main Agent */}
            {(() => {
              const supportedMainLevels = resolveReasoningChoicesForRef(primaryRef);
              const rawMainReasoning = draft.scenarioReasoning?.dialogue ?? 'default';
              const mainReasoningValue = supportedMainLevels.includes(rawMainReasoning)
                ? rawMainReasoning
                : 'default';
              return (
                <div
                  className="rounded-xl p-3.5 space-y-2.5"
                  data-testid="model-tier-main"
                  style={{ background: 'var(--ailora-surface-paper)' }}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span className="font-medium text-xs">{copy.models.tierMainTitle}</span>
                    <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                      {copy.models.tierMainDesc}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_148px] gap-2 items-center">
                    <Select
                      ariaLabel={copy.models.tierMainTitle}
                      value={primaryRef}
                      onChange={(nextValue) => updateTierAssignment('main', nextValue)}
                      options={[
                        { value: '', label: copy.models.tierMainEmpty },
                        ...chatModelRefs.map((m) => ({
                          value: m.canonicalRef,
                          label: m.label,
                        })),
                      ]}
                    />

                    {supportedMainLevels.length > 0 ? (
                      <Select
                        ariaLabel={`${copy.models.tierMainTitle}${copy.models.thinkingIntensitySuffix}`}
                        value={mainReasoningValue}
                        onChange={(nextValue) =>
                          updateTierReasoning('main', nextValue as ReasoningEffort)
                        }
                        options={[
                          {
                            value: 'default',
                            label: copy.models.reasoningDefaultModel,
                          },
                          ...supportedMainLevels.map((lvl) => ({
                            value: lvl,
                            label: formatReasoningLabel(lvl, copy),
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
                        {copy.models.standardOutput}
                      </span>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* Tier 2: Subagents (Follow Main by default + collapsed per-template overrides) */}
            {(() => {
              const supportedSubagentLevels = resolveReasoningChoicesForRef(
                subagentRef,
                primaryRef,
              );
              const rawSubagentReasoning = draft.scenarioReasoning?.creation ?? 'default';
              const subagentReasoningValue = supportedSubagentLevels.includes(rawSubagentReasoning)
                ? rawSubagentReasoning
                : 'default';
              return (
                <div
                  className="rounded-xl p-3.5 space-y-2.5"
                  data-testid="model-tier-subagent"
                  style={{ background: 'var(--ailora-surface-paper)' }}
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                    <span className="font-medium text-xs">{copy.models.tierSubagentTitle}</span>
                    <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                      {copy.models.tierSubagentDesc}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_148px] gap-2 items-center">
                    <Select
                      ariaLabel={copy.models.tierSubagentTitle}
                      value={subagentRef}
                      onChange={(nextValue) => updateTierAssignment('subagent', nextValue)}
                      options={[
                        { value: '', label: copy.models.tierSubagentFollowMain },
                        ...chatModelRefs.map((m) => ({
                          value: m.canonicalRef,
                          label: m.label,
                        })),
                      ]}
                    />

                    {supportedSubagentLevels.length > 0 ? (
                      <Select
                        ariaLabel={`${copy.models.tierSubagentTitle}${copy.models.thinkingIntensitySuffix}`}
                        value={subagentReasoningValue}
                        onChange={(nextValue) =>
                          updateTierReasoning('subagent', nextValue as ReasoningEffort)
                        }
                        options={[
                          {
                            value: 'default',
                            label: copy.models.reasoningFollowMain,
                          },
                          ...supportedSubagentLevels.map((lvl) => ({
                            value: lvl,
                            label: formatReasoningLabel(lvl, copy),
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
                        {copy.models.standardOutput}
                      </span>
                    )}
                  </div>

                  {/* Default-collapsed L2 per-template overrides across 4 built-in templates */}
                  <div
                    className="pt-1 border-t"
                    style={{ borderColor: 'var(--ailora-border-subtle)' }}
                    data-testid="subagent-template-overrides-disclosure"
                  >
                    <Disclosure
                      className="settings-email-advanced"
                      open={subagentTemplatesOpen}
                      onOpenChange={setSubagentTemplatesOpen}
                    >
                      <DisclosureTrigger
                        className="settings-email-advanced-toggle"
                        data-testid="subagent-template-overrides-trigger"
                      >
                        {({ open }) => (
                          <>
                            <span className="settings-email-advanced-label flex items-center gap-2 min-w-0">
                              <span>{copy.models.subagentTemplateDisclosureTitle}</span>
                              {customizedTemplateCount > 0 ? (
                                <span
                                  className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap"
                                  style={{
                                    background: 'var(--ailora-surface-elevated)',
                                    color: 'var(--ailora-text-secondary)',
                                  }}
                                >
                                  {formatSettingsCopy(
                                    copy.models.subagentTemplateCustomizedTemplate,
                                    {
                                      count: customizedTemplateCount,
                                    },
                                  )}
                                </span>
                              ) : null}
                            </span>
                            <ChevronDown
                              size={16}
                              aria-hidden="true"
                              style={{ transform: open ? 'rotate(180deg)' : undefined }}
                            />
                          </>
                        )}
                      </DisclosureTrigger>
                      <DisclosureContent>
                        <div className="space-y-2 pt-2">
                          <p
                            className="text-xs m-0 leading-relaxed"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            {copy.models.subagentTemplateDisclosureDesc}
                          </p>
                          {BUILTIN_SUBAGENT_TEMPLATES.map((tpl) => {
                            const metaCopy = copy.models.subagentTemplates[tpl];
                            const entry = draft.subagentTemplateOverrides?.[tpl];
                            const tplModelRef = normalizeRef(entry?.modelRef);
                            const tplLevels = resolveReasoningChoicesForRef(
                              tplModelRef || subagentRef,
                              tplModelRef ? '' : primaryRef,
                            );
                            const rawTplReasoning = entry?.reasoningEffort ?? 'default';
                            const tplReasoningVal = tplLevels.includes(rawTplReasoning)
                              ? rawTplReasoning
                              : 'default';
                            return (
                              <div
                                key={tpl}
                                className="rounded-xl p-2.5 space-y-2"
                                data-testid={`subagent-template-override-${tpl}`}
                                style={{ background: 'var(--ailora-surface-elevated)' }}
                              >
                                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                                  <span className="font-medium text-xs">{metaCopy.label}</span>
                                  <span
                                    className="text-xs"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    {metaCopy.desc}
                                  </span>
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_148px] gap-2 items-center">
                                  <Select
                                    ariaLabel={metaCopy.label}
                                    value={tplModelRef}
                                    onChange={(nextValue) =>
                                      updateSubagentTemplateOverride(tpl, {
                                        modelRef: nextValue || null,
                                      })
                                    }
                                    options={[
                                      {
                                        value: '',
                                        label: copy.models.subagentTemplateFollowParent,
                                      },
                                      ...chatModelRefs.map((m) => ({
                                        value: m.canonicalRef,
                                        label: m.label,
                                      })),
                                    ]}
                                  />
                                  {tplLevels.length > 0 ? (
                                    <Select
                                      ariaLabel={`${metaCopy.label}${copy.models.thinkingIntensitySuffix}`}
                                      value={tplReasoningVal}
                                      onChange={(nextValue) =>
                                        updateSubagentTemplateOverride(tpl, {
                                          reasoningEffort: nextValue as ReasoningEffort,
                                        })
                                      }
                                      options={[
                                        {
                                          value: 'default',
                                          label: copy.models.reasoningFollowInherited,
                                        },
                                        ...tplLevels.map((lvl) => ({
                                          value: lvl,
                                          label: formatReasoningLabel(lvl, copy),
                                        })),
                                      ]}
                                    />
                                  ) : (
                                    <span
                                      className="rounded-xl px-2.5 py-1.5 text-xs text-center"
                                      style={{
                                        background: 'var(--ailora-surface-paper)',
                                        color: 'var(--ailora-text-muted)',
                                      }}
                                    >
                                      {copy.models.standardOutput}
                                    </span>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </DisclosureContent>
                    </Disclosure>
                  </div>
                </div>
              );
            })()}
          </div>
        </section>
      ) : null}

      <ModelProviderPicker
        open={pickerOpen}
        locale={locale}
        templates={templates}
        query={pickerQuery}
        onQueryChange={setPickerQuery}
        onAddCustomProvider={addCustomProvider}
        onAddTemplate={addProviderFromTemplate}
        onClose={() => setPickerOpen(false)}
      />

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
            const savedChoices =
              savedModel.reasoningLevels !== undefined
                ? savedModel.reasoningLevels
                : resolveModelMetaForUi({
                    modelId: savedModel.modelId,
                    providerKind: selectedProvider.providerKind,
                    apiProtocol: selectedProvider.apiProtocol,
                    templateId: selectedProvider.templateId,
                    baseUrl: pendingUrl || selectedProvider.baseUrl,
                    catalogModels: catalogModelsList,
                  }).reasoningLevels;
            const savedCanonicalRef = `${selectedProvider.id}:${savedModel.id}`;
            const savedLegacyRef = `${selectedProvider.id}:${savedModel.modelId}`;
            const matchesSaved = (ref: string | null | undefined): boolean =>
              ref === savedCanonicalRef || ref === savedLegacyRef;
            const nextSrMap: Partial<Record<ModelScenario, ReasoningEffort>> = {
              ...(cur.scenarioReasoning ?? {}),
            };
            const scrubAssignedTier = (
              keys: readonly ModelScenario[],
              assignedRef: string | null | undefined,
            ): void => {
              if (!matchesSaved(assignedRef)) return;
              for (const key of keys) {
                const current = nextSrMap[key];
                if (current === undefined) continue;
                const next = scrubReasoningLevelForChoices(current, savedChoices);
                if (next === undefined) delete nextSrMap[key];
                else nextSrMap[key] = next;
              }
            };
            scrubAssignedTier(
              ['dialogue'],
              cur.assignments.dialogue ?? cur.assignments.primaryModelRef,
            );
            scrubAssignedTier(
              ['creation'],
              cur.assignments.worker ?? cur.assignments.dialogue ?? cur.assignments.primaryModelRef,
            );
            scrubAssignedTier(
              ['quick', 'watch', 'steward'],
              cur.assignments.quick ?? cur.assignments.lightweightModelRef,
            );
            let nextTemplateOverrides: SubagentTemplateOverridesMap | undefined =
              cur.subagentTemplateOverrides;
            if (cur.subagentTemplateOverrides) {
              const updatedOverrides: Partial<
                Record<BuiltinSubagentTemplate, SubagentTemplateModelOverride | undefined>
              > = { ...cur.subagentTemplateOverrides };
              for (const tpl of BUILTIN_SUBAGENT_TEMPLATES) {
                const entry = updatedOverrides[tpl];
                if (!entry?.reasoningEffort || entry.reasoningEffort === 'default') continue;
                const effectiveTplRef =
                  entry.modelRef ??
                  cur.assignments.worker ??
                  cur.assignments.dialogue ??
                  cur.assignments.primaryModelRef;
                if (!matchesSaved(effectiveTplRef)) continue;
                const scrubbed = scrubReasoningLevelForChoices(entry.reasoningEffort, savedChoices);
                updatedOverrides[tpl] = {
                  ...(entry.modelRef ? { modelRef: entry.modelRef } : {}),
                  ...(scrubbed && scrubbed !== 'default' ? { reasoningEffort: scrubbed } : {}),
                };
              }
              nextTemplateOverrides = buildCleanedTemplateOverrides(updatedOverrides);
            }
            const nextDraft: ProvidersConfigV2 = {
              ...cur,
              providers: updatedProviders,
              assignments: {
                ...cur.assignments,
                primaryModelRef: defaultRef,
                dialogue: cur.assignments.dialogue || defaultRef,
              },
              ...(cur.scenarioReasoning !== undefined ? { scenarioReasoning: nextSrMap } : {}),
              ...(nextTemplateOverrides
                ? { subagentTemplateOverrides: nextTemplateOverrides }
                : {}),
            };
            if (!nextTemplateOverrides) {
              delete (nextDraft as { subagentTemplateOverrides?: unknown })
                .subagentTemplateOverrides;
            }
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

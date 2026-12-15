import { useEffect, useId, useMemo, useState } from 'react';
import {
  BUNDLED_CATALOG,
  lookupModelPrice,
  resolveModelMeta,
  type BundledCatalogData,
  type ModelCatalogEntry,
} from '@ailora/model-option-map';
import {
  Check,
  CaretDown as ChevronDown,
  CaretRight as ChevronRight,
  CircleNotch as Loader2,
  Lock,
  Plus,
  X,
} from '@phosphor-icons/react';
import { NumberField } from '../ui/NumberField.js';
import { ScrollArea } from '../ui/ScrollArea.js';
import { Switch } from '../ui/Switch.js';
import { useAiloraDialog } from '../ui/useAiloraDialog.js';
import { formatLocalizedError } from '../../lib/errors.js';
import {
  getCopy,
  localizeApiProtocol,
  localizeCatalogPricingNote,
  localizeProviderKind,
  type CopyBundle,
} from '../../lib/i18n.js';
import type {
  ApiProtocol,
  CatalogModelSpec,
  LocaleCode,
  ModelEntryV2,
  ProviderKind,
  ReasoningEffort,
} from '../../lib/types.js';

function formatProviderMeta(kind: ProviderKind, protocol: ApiProtocol, copy: CopyBundle): string {
  const kindLabel = localizeProviderKind(kind, copy);
  const protocolLabel = localizeApiProtocol(protocol, copy);
  return protocolLabel.toLowerCase().includes(kindLabel.toLowerCase())
    ? protocolLabel
    : `${kindLabel} · ${protocolLabel}`;
}

export interface ModelEditModalProps {
  readonly open: boolean;
  readonly model: ModelEntryV2 | null;
  readonly templateId?: string | undefined;
  readonly suggestedModels?: readonly string[] | undefined;
  readonly providerKind: ProviderKind;
  readonly apiProtocol: ApiProtocol;
  readonly credentialHandle: string;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
  readonly apiKeyDraft?: string | undefined;
  readonly catalogModels?: readonly CatalogModelSpec[] | undefined;
  readonly locale: LocaleCode;
  readonly onSave: (nextModel: ModelEntryV2) => void;
  readonly onTestConnection?:
    | ((draft: {
        provider: ProviderKind;
        api_protocol: ApiProtocol;
        model_id: string;
        credential_handle: string;
        api_key?: string | undefined;
        base_url?: string | undefined;
        allow_private_host?: boolean | undefined;
        reasoning_effort?: ReasoningEffort | undefined;
      }) => Promise<{ ok: boolean; latency_ms?: number | undefined; message?: string | undefined }>)
    | undefined;
  readonly onClose: () => void;
}

function buildEffectiveCatalog(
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

const ALL_REASONING_CANDIDATES: readonly ReasoningEffort[] = [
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

function defaultReasoningMapSnippet(modelId: string, protocol: ApiProtocol): string {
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

export function ModelEditModal({
  open,
  model,
  templateId,
  suggestedModels = [],
  providerKind,
  apiProtocol,
  credentialHandle,
  baseUrl,
  allowPrivateHost,
  apiKeyDraft,
  catalogModels = [],
  locale,
  onSave,
  onTestConnection,
  onClose,
}: ModelEditModalProps) {
  const isEn = locale === 'en-US';
  const copy = getCopy(locale);
  const headingId = useId();
  const suggestionListId = useId();
  const {
    ref: dialogRef,
    onCancel: onDialogCancel,
    onClickBackdrop,
    dialogProps,
  } = useAiloraDialog(open, onClose);
  const [smartConfig, setSmartConfig] = useState(true);
  const [modelId, setModelId] = useState('');
  const [contextWindow, setContextWindow] = useState('1000000');
  const [maxOutputTokens, setMaxOutputTokens] = useState('128000');
  const [inputCostDraft, setInputCostDraft] = useState('');
  const [outputCostDraft, setOutputCostDraft] = useState('');
  const [cacheReadCostDraft, setCacheReadCostDraft] = useState('');
  const [cacheWriteCostDraft, setCacheWriteCostDraft] = useState('');
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [suggestionActiveIndex, setSuggestionActiveIndex] = useState(0);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [capVision, setCapVision] = useState(false);
  const [capVideo, setCapVideo] = useState(false);
  const [capPdf, setCapPdf] = useState(false);
  const [capAudio, setCapAudio] = useState(false);

  const [capStructuredOutput, setCapStructuredOutput] = useState(false);
  const [capNativeWebSearch, setCapNativeWebSearch] = useState(false);
  const [capMidConvSystem, setCapMidConvSystem] = useState(false);

  const [reasoningLevels, setReasoningLevels] = useState<readonly ReasoningEffort[]>([]);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('default');
  const [reasoningParamMap, setReasoningParamMap] = useState('');
  const [showAddLevelMenu, setShowAddLevelMenu] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testBanner, setTestBanner] = useState<{ ok: boolean; msg: string } | null>(null);

  const resolvedMeta = useMemo(
    () =>
      modelId.trim()
        ? resolveModelMetaForUi({
            modelId: modelId.trim(),
            providerKind,
            apiProtocol,
            templateId,
            baseUrl,
            catalogModels,
          })
        : null,
    [apiProtocol, baseUrl, catalogModels, modelId, providerKind, templateId],
  );
  const isMatched = Boolean(resolvedMeta?.matchedEntryId);

  const applyResolvedToForm = (targetModelId: string, useSmartSpec: boolean) => {
    const clean = targetModelId.trim();
    if (!clean) {
      setContextWindow('128000');
      setMaxOutputTokens('16384');
      setCapVision(false);
      setCapVideo(false);
      setCapPdf(false);
      setCapAudio(false);
      setCapStructuredOutput(false);
      setCapNativeWebSearch(false);
      setCapMidConvSystem(false);
      setReasoningLevels([]);
      setReasoningEffort('default');
      setReasoningParamMap(defaultReasoningMapSnippet('', apiProtocol));
      return;
    }

    const meta = resolveModelMetaForUi({
      modelId: clean,
      providerKind,
      apiProtocol,
      templateId,
      baseUrl,
      catalogModels,
    });

    if (useSmartSpec || meta.matchedEntryId) {
      setContextWindow(String(meta.contextWindow));
      setMaxOutputTokens(String(meta.maxOutputTokens));
      setCapVision(Boolean(meta.capabilities.vision));
      setCapVideo(Boolean(meta.capabilities.video));
      setCapPdf(Boolean(meta.capabilities.pdf));
      setCapAudio(Boolean(meta.capabilities.audio));
      setCapStructuredOutput(Boolean(meta.capabilities.structuredOutput));
      setCapNativeWebSearch(Boolean(meta.capabilities.nativeWebSearch));
      setCapMidConvSystem(Boolean(meta.capabilities.midConversationSystem));
      setReasoningLevels([...meta.reasoningLevels]);
      setReasoningParamMap(
        meta.reasoningParamMap ?? defaultReasoningMapSnippet(clean, apiProtocol),
      );
      setReasoningEffort(meta.defaultReasoningLevel ?? meta.reasoningLevels[0] ?? 'default');
      return;
    }

    setContextWindow(String(meta.contextWindow));
    setMaxOutputTokens(String(meta.maxOutputTokens));
    setCapVision(Boolean(meta.capabilities.vision));
    setCapVideo(Boolean(meta.capabilities.video));
    setCapPdf(Boolean(meta.capabilities.pdf));
    setCapAudio(Boolean(meta.capabilities.audio));
    setCapStructuredOutput(Boolean(meta.capabilities.structuredOutput));
    setCapNativeWebSearch(Boolean(meta.capabilities.nativeWebSearch));
    setCapMidConvSystem(Boolean(meta.capabilities.midConversationSystem));
    setReasoningLevels([...meta.reasoningLevels]);
    setReasoningEffort(meta.defaultReasoningLevel ?? 'default');
    setReasoningParamMap(meta.reasoningParamMap ?? defaultReasoningMapSnippet(clean, apiProtocol));
  };

  useEffect(() => {
    if (!open) return;
    setTestBanner(null);
    setShowAddLevelMenu(false);
    const initialId = model?.modelId ?? '';
    const initialResolved = initialId.trim()
      ? resolveModelMetaForUi({
          modelId: initialId,
          providerKind,
          apiProtocol,
          templateId,
          baseUrl,
          catalogModels,
        })
      : null;
    const isSmart = model?.smartConfig ?? true;
    setModelId(initialId);
    setSmartConfig(isSmart);
    setAdvancedOpen(false);
    setSuggestionsOpen(false);
    setInputCostDraft(model && (model.inputCostPer1M ?? 0) > 0 ? String(model.inputCostPer1M) : '');
    setOutputCostDraft(
      model && (model.outputCostPer1M ?? 0) > 0 ? String(model.outputCostPer1M) : '',
    );
    setCacheReadCostDraft(
      model && (model.cacheReadCostPer1M ?? 0) > 0 ? String(model.cacheReadCostPer1M) : '',
    );
    setCacheWriteCostDraft(
      model && (model.cacheWriteCostPer1M ?? 0) > 0 ? String(model.cacheWriteCostPer1M) : '',
    );

    if (model) {
      // Lossless restore even when smartConfig is true: preserve user edits made while Smart Config is ON
      setContextWindow(String(model.contextWindow ?? initialResolved?.contextWindow ?? 128_000));
      setMaxOutputTokens(
        String(model.maxOutputTokens ?? initialResolved?.maxOutputTokens ?? 16_384),
      );
      const savedCaps = model.capabilities ?? initialResolved?.capabilities;
      setCapVision(Boolean(savedCaps?.vision));
      setCapVideo(Boolean(savedCaps?.video));
      setCapPdf(Boolean(savedCaps?.pdf));
      setCapAudio(Boolean(savedCaps?.audio));
      setCapStructuredOutput(Boolean(savedCaps?.structuredOutput));
      setCapNativeWebSearch(Boolean(savedCaps?.nativeWebSearch));
      setCapMidConvSystem(Boolean(savedCaps?.midConversationSystem));
      setReasoningLevels(
        model.reasoningLevels !== undefined
          ? [...model.reasoningLevels]
          : [...(initialResolved?.reasoningLevels ?? [])],
      );
      setReasoningEffort(
        model.reasoningEffort ?? initialResolved?.defaultReasoningLevel ?? 'default',
      );
      setReasoningParamMap(
        model.reasoningParamMap ??
          initialResolved?.reasoningParamMap ??
          defaultReasoningMapSnippet(initialId, apiProtocol),
      );
      return;
    }

    applyResolvedToForm('', true);
  }, [apiProtocol, baseUrl, catalogModels, model, open, providerKind, templateId]);

  const suggestionPool = useMemo(
    () => Array.from(new Set([...suggestedModels, ...BUNDLED_CATALOG.models.map((m) => m.id)])),
    [suggestedModels],
  );
  const visibleSuggestions = useMemo(() => {
    const query = modelId.trim().toLowerCase();
    const source = query
      ? suggestionPool.filter(
          (id) => id.toLowerCase().includes(query) && id.toLowerCase() !== query,
        )
      : [...suggestedModels];
    return source.slice(0, 8);
  }, [modelId, suggestionPool, suggestedModels]);
  const activeSuggestionIdx =
    visibleSuggestions.length > 0
      ? Math.min(suggestionActiveIndex, visibleSuggestions.length - 1)
      : -1;
  const suggestionOptionId = (index: number) => `${suggestionListId}-opt-${index}`;

  const officialPrice = useMemo(() => {
    const clean = modelId.trim();
    if (!clean) return null;
    return lookupModelPrice({
      provider: providerKind,
      model: clean,
      templateId,
      baseUrl,
      applyTimeWindows: false,
    });
  }, [baseUrl, modelId, providerKind, templateId]);
  const formatUsd = (value: number) =>
    `$${new Intl.NumberFormat(isEn ? 'en-US' : 'zh-CN', { maximumFractionDigits: 4 }).format(value)}`;
  const hasCustomOverride = [
    inputCostDraft,
    outputCostDraft,
    cacheReadCostDraft,
    cacheWriteCostDraft,
  ].some((draft) => {
    if (!draft.trim()) return false;
    const parsed = Number.parseFloat(draft);
    return Number.isFinite(parsed) && parsed >= 0;
  });
  const advancedSummary = (() => {
    const bits: string[] = [];
    if (capVision) bits.push(isEn ? 'Image' : '图片');
    if (capVideo) bits.push(isEn ? 'Video' : '视频');
    if (capPdf) bits.push('PDF');
    if (capAudio) bits.push(isEn ? 'Audio' : '音频');
    if (reasoningLevels.length > 0) {
      bits.push(
        isEn ? `${reasoningLevels.length} reasoning levels` : `推理 ${reasoningLevels.length} 档`,
      );
    }
    return bits.length > 0
      ? bits.join(' · ')
      : isEn
        ? 'Modalities, capabilities & reasoning'
        : '输入类型、模型能力与推理参数';
  })();

  if (!open) return null;

  // Smart Config populates recommended defaults without locking any field (text remains fixed)
  const isLockedBySmart = false;

  const handleModelIdChange = (nextId: string) => {
    setModelId(nextId);
    if (smartConfig) {
      applyResolvedToForm(nextId, true);
    }
  };

  const handleToggleSmart = () => {
    const nextSmart = !smartConfig;
    setSmartConfig(nextSmart);
    if (nextSmart) {
      applyResolvedToForm(modelId, true);
    }
  };

  const markManualEdit = () => {
    // Keep Smart Config ON while allowing direct field adjustments; user chooses Reset Form to revert
  };

  const handleResetForm = () => {
    setSmartConfig(true);
    applyResolvedToForm(modelId, true);
    setTestBanner(null);
  };

  const parsedCtx = Number.parseInt(contextWindow, 10);
  const parsedOut = Number.parseInt(maxOutputTokens, 10);
  const safeCtx = Number.isFinite(parsedCtx) && parsedCtx >= 1024 ? parsedCtx : 128_000;
  const safeOut = Number.isFinite(parsedOut) && parsedOut >= 128 ? parsedOut : 16_384;

  const availableAddLevels = ALL_REASONING_CANDIDATES.filter(
    (lvl) => !reasoningLevels.includes(lvl),
  );

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      aria-label={isEn ? 'Edit Model Configuration' : '编辑模型配置'}
      className="ailora-dialog ailora-modal m-auto rounded-3xl p-0 shadow-2xl overflow-hidden"
      style={{
        width: 'min(600px, calc(100vw - 28px))',
        maxHeight: '92dvh',
        background: 'var(--ailora-surface-paper)',
        border: '1px solid var(--ailora-border-strong)',
        color: 'var(--ailora-text-primary)',
      }}
      onCancel={onDialogCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex flex-col max-h-[90dvh] min-h-0">
        {/* Modal Header */}
        <div
          className="flex items-center justify-between gap-3 px-6 py-3.5 shrink-0"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <div className="min-w-0">
            <h3 id={headingId} className="ailora-serif text-[18px] font-semibold m-0">
              {isEn
                ? model
                  ? 'Edit Model Configuration'
                  : 'Add Model'
                : model
                  ? '编辑模型配置'
                  : '添加模型配置'}
            </h3>
            <div className="model-edit-headmeta">
              {formatProviderMeta(providerKind, apiProtocol, copy)}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isEn ? 'Close' : '关闭'}
            className="icon-btn shrink-0"
          >
            <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
          </button>
        </div>

        {/* Scrollable Body */}
        <ScrollArea className="flex-1 min-h-0" viewportClassName="px-6 pt-4 pb-6 space-y-4 text-xs">
          <section className="model-edit-section">
            <div className="model-edit-section-head">
              <div>
                <div className="model-edit-eyebrow">{isEn ? 'Basics' : '基础'}</div>
                <h4 className="model-edit-title">
                  {isEn ? 'Model & context limits' : '模型与上下文'}
                </h4>
              </div>
              <div className="model-edit-smart">
                <span className="model-edit-smart-label">{isEn ? 'Smart Config' : '智能配置'}</span>
                <Switch
                  checked={smartConfig}
                  onCheckedChange={() => handleToggleSmart()}
                  ariaLabel={isEn ? 'Smart Config' : '智能配置'}
                />
              </div>
            </div>
            <div className="model-edit-statusline">
              <span className="model-edit-status-dot" data-matched={isMatched} aria-hidden="true" />
              <span>
                {isMatched
                  ? isEn
                    ? smartConfig
                      ? 'Recognized specification · recommendations filled in automatically'
                      : 'Recognized specification · manual edits preserved'
                    : smartConfig
                      ? '已识别推荐规格 · 已自动补全参数'
                      : '已识别推荐规格 · 已保留手动调整'
                  : isEn
                    ? smartConfig
                      ? 'Not in catalog · using family defaults; you can adjust below'
                      : 'Not in catalog · manual settings kept; use Reset Form for defaults'
                    : smartConfig
                      ? '未收录该型号 · 使用通用默认规格，可在下方自由调整'
                      : '未收录该型号 · 已保留手动设置，可点重置表单恢复默认'}
              </span>
            </div>

            <label className="block space-y-1.5">
              <span className="model-edit-label">{isEn ? 'Model ID' : '模型 ID'}</span>
              <div className="ailora-model-combo">
                <input
                  type="text"
                  role="combobox"
                  aria-expanded={suggestionsOpen && visibleSuggestions.length > 0}
                  aria-controls={
                    suggestionsOpen && visibleSuggestions.length > 0 ? suggestionListId : undefined
                  }
                  aria-autocomplete="list"
                  aria-activedescendant={
                    suggestionsOpen && activeSuggestionIdx >= 0
                      ? suggestionOptionId(activeSuggestionIdx)
                      : undefined
                  }
                  value={modelId}
                  onChange={(e) => {
                    handleModelIdChange(e.target.value);
                    setSuggestionsOpen(true);
                    setSuggestionActiveIndex(0);
                  }}
                  onFocus={() => setSuggestionsOpen(true)}
                  onBlur={() => setSuggestionsOpen(false)}
                  onKeyDown={(event) => {
                    const count = visibleSuggestions.length;
                    if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      if (count === 0) return;
                      setSuggestionsOpen(true);
                      setSuggestionActiveIndex((prev) =>
                        suggestionsOpen ? (Math.min(prev, count - 1) + 1) % count : 0,
                      );
                    } else if (event.key === 'ArrowUp') {
                      event.preventDefault();
                      if (count === 0) return;
                      setSuggestionsOpen(true);
                      setSuggestionActiveIndex((prev) =>
                        suggestionsOpen
                          ? (Math.min(prev, count - 1) - 1 + count) % count
                          : count - 1,
                      );
                    } else if (event.key === 'Enter' && suggestionsOpen && count > 0) {
                      event.preventDefault();
                      const picked = visibleSuggestions[Math.max(0, activeSuggestionIdx)];
                      if (picked) {
                        handleModelIdChange(picked);
                        setSuggestionsOpen(false);
                      }
                    } else if (event.key === 'Escape' && suggestionsOpen) {
                      event.preventDefault();
                      event.stopPropagation();
                      setSuggestionsOpen(false);
                    }
                  }}
                  placeholder="deepseek-v4.1-flash / GLM-5.4 / gpt-5.6"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  autoFocus={!model}
                  className="ailora-field w-full px-3.5 py-2.5 text-xs"
                />
                {suggestionsOpen && visibleSuggestions.length > 0 ? (
                  <ul
                    id={suggestionListId}
                    role="listbox"
                    aria-label={isEn ? 'Model ID suggestions' : '模型 ID 建议'}
                    className="ailora-model-suggestion-list"
                  >
                    {visibleSuggestions.map((sid, idx) => (
                      <li
                        key={sid}
                        id={suggestionOptionId(idx)}
                        role="option"
                        aria-selected={activeSuggestionIdx === idx}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => setSuggestionActiveIndex(idx)}
                        onClick={() => {
                          handleModelIdChange(sid);
                          setSuggestionsOpen(false);
                        }}
                        className="ailora-model-suggestion-option"
                        style={
                          activeSuggestionIdx === idx
                            ? {
                                background: 'var(--ailora-selection-bg)',
                                color: 'var(--ailora-accent-seal)',
                              }
                            : undefined
                        }
                      >
                        {sid}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
              <span className="model-edit-hint">
                {isEn
                  ? 'Type a fragment to filter a few matches, or enter any model ID directly.'
                  : '输入片段可筛出少量匹配，也可以直接填写任意模型 ID。'}
              </span>
            </label>

            <div className="model-edit-grid-2">
              <div className="block space-y-1.5">
                <span className="model-edit-label">{isEn ? 'Context Window' : '上下文窗口'}</span>
                <NumberField
                  min={1024}
                  max={4_000_000}
                  step={1000}
                  disabled={isLockedBySmart}
                  value={contextWindow}
                  onChange={(next) => {
                    markManualEdit();
                    setContextWindow(next);
                  }}
                  ariaLabel={isEn ? 'Context Window' : '上下文窗口'}
                  decreaseLabel={copy.numberDecrease}
                  increaseLabel={copy.numberIncrease}
                  width="100%"
                  inputClassName="flex-1"
                />
              </div>

              <div className="block space-y-1.5">
                <span className="model-edit-label">
                  {isEn ? 'Max Output Tokens' : '最大输出 Token'}
                </span>
                <NumberField
                  min={128}
                  max={4_000_000}
                  step={1000}
                  disabled={isLockedBySmart}
                  value={maxOutputTokens}
                  onChange={(next) => {
                    markManualEdit();
                    setMaxOutputTokens(next);
                  }}
                  ariaLabel={isEn ? 'Max Output Tokens' : '最大输出 Token'}
                  decreaseLabel={copy.numberDecrease}
                  increaseLabel={copy.numberIncrease}
                  width="100%"
                  inputClassName="flex-1"
                />
              </div>
            </div>
          </section>

          {/* Built-in official price reference + optional custom override */}
          <section className="model-edit-price" aria-label={isEn ? 'Price estimate' : '价格估算'}>
            <div className="model-edit-price-head">
              <div>
                <div className="model-edit-eyebrow">{isEn ? 'Pricing' : '计费'}</div>
                <h4 className="model-edit-title">{isEn ? 'Price estimate' : '价格估算'}</h4>
              </div>
              <div className="model-edit-price-tags">
                <span className="model-edit-price-unit">USD / 1M tokens</span>
                <span
                  className="model-edit-price-badge"
                  data-status={officialPrice?.status ?? 'unknown'}
                >
                  {hasCustomOverride
                    ? isEn
                      ? 'Custom override'
                      : '自定义覆盖'
                    : !officialPrice
                      ? isEn
                        ? 'Awaiting model ID'
                        : '待填写模型 ID'
                      : officialPrice.status === 'free'
                        ? isEn
                          ? 'Local · free'
                          : '本地 · 免费'
                        : officialPrice.status === 'priced'
                          ? isEn
                            ? 'Official reference'
                            : '官方参考'
                          : isEn
                            ? 'Not catalogued'
                            : '未收录'}
                </span>
              </div>
            </div>

            {officialPrice?.status === 'priced' ? (
              <>
                <div className="model-edit-price-metrics">
                  {(
                    [
                      {
                        key: 'input',
                        label: isEn ? 'Input' : '输入',
                        value: officialPrice.inputPer1M,
                      },
                      {
                        key: 'output',
                        label: isEn ? 'Output' : '输出',
                        value: officialPrice.outputPer1M,
                      },
                      {
                        key: 'cacheRead',
                        label: isEn ? 'Cache read' : '缓存读取',
                        value: officialPrice.cacheReadPer1M,
                      },
                      {
                        key: 'cacheWrite',
                        label: isEn ? 'Cache write' : '缓存写入',
                        value: officialPrice.cacheWritePer1M,
                      },
                    ] as const
                  ).map((metric) => (
                    <div key={metric.key} className="model-edit-price-metric">
                      <span className="model-edit-price-metric-label">{metric.label}</span>
                      <strong>{metric.value === undefined ? '—' : formatUsd(metric.value)}</strong>
                    </div>
                  ))}
                </div>
                <div className="model-edit-price-meta">
                  {officialPrice.providerLabel ?? officialPrice.providerId}
                  {officialPrice.checkedAt ? ` · ${officialPrice.checkedAt}` : ''}
                  {officialPrice.stale ? (isEn ? ' · latest known price' : ' · 最近已知价格') : ''}
                  {officialPrice.note
                    ? ` · ${localizeCatalogPricingNote(officialPrice.note, locale, copy)}`
                    : ''}
                </div>
              </>
            ) : (
              <p className="model-edit-price-note">
                {!officialPrice
                  ? isEn
                    ? 'Enter a model ID to match the built-in public reference price.'
                    : '填入模型 ID 后会自动匹配内置公开参考价。'
                  : officialPrice.status === 'free'
                    ? isEn
                      ? 'Runs locally — no provider token billing.'
                      : '本地运行模型，不产生云端调用费用。'
                    : isEn
                      ? 'Not in the built-in list yet. Leave overrides blank and usage stays unpriced.'
                      : '内置清单尚未收录该型号；不填自定义价时，用量会标为未定价。'}
              </p>
            )}

            <div className="model-edit-price-divider" />
            <div className="model-edit-override-head">
              <span className="model-edit-label">
                {isEn ? 'Custom rates (optional)' : '自定义价格（可选）'}
              </span>
              <span className="model-edit-hint">
                {officialPrice?.status === 'priced'
                  ? isEn
                    ? 'Blank follows official reference'
                    : '留空沿用官方参考价'
                  : isEn
                    ? 'Leave blank to keep unpriced'
                    : '留空则保持未定价'}
              </span>
            </div>
            <div className="model-edit-price-fields">
              {(
                [
                  {
                    key: 'input',
                    label: isEn ? 'Input' : '输入',
                    value: inputCostDraft,
                    set: setInputCostDraft,
                    placeholder:
                      officialPrice?.status === 'priced'
                        ? String(officialPrice.inputPer1M ?? '')
                        : '0',
                    ariaLabel: isEn ? 'Custom input price per million tokens' : '自定义输入价格',
                  },
                  {
                    key: 'output',
                    label: isEn ? 'Output' : '输出',
                    value: outputCostDraft,
                    set: setOutputCostDraft,
                    placeholder:
                      officialPrice?.status === 'priced'
                        ? String(officialPrice.outputPer1M ?? '')
                        : '0',
                    ariaLabel: isEn ? 'Custom output price per million tokens' : '自定义输出价格',
                  },
                  {
                    key: 'cacheRead',
                    label: isEn ? 'Cache read' : '缓存读取',
                    value: cacheReadCostDraft,
                    set: setCacheReadCostDraft,
                    placeholder:
                      officialPrice?.status === 'priced' &&
                      officialPrice.cacheReadPer1M !== undefined
                        ? String(officialPrice.cacheReadPer1M)
                        : '—',
                    ariaLabel: isEn
                      ? 'Custom cache read price per million tokens'
                      : '自定义缓存读取价格',
                  },
                  {
                    key: 'cacheWrite',
                    label: isEn ? 'Cache write' : '缓存写入',
                    value: cacheWriteCostDraft,
                    set: setCacheWriteCostDraft,
                    placeholder:
                      officialPrice?.status === 'priced' &&
                      officialPrice.cacheWritePer1M !== undefined
                        ? String(officialPrice.cacheWritePer1M)
                        : '—',
                    ariaLabel: isEn
                      ? 'Custom cache write price per million tokens'
                      : '自定义缓存写入价格',
                  },
                ] as const
              ).map((field) => (
                <label key={field.key} className="model-edit-price-field">
                  <span>
                    {field.label}
                    <em>$ / 1M</em>
                  </span>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={field.value}
                    onChange={(e) => field.set(e.target.value)}
                    placeholder={field.placeholder}
                    aria-label={field.ariaLabel}
                    className="ailora-field w-full px-3 py-2 text-xs"
                  />
                </label>
              ))}
            </div>
            <p className="model-edit-price-note">
              {officialPrice?.status === 'priced'
                ? isEn
                  ? 'Entered rates override the built-in reference for usage estimates.'
                  : '填写后，用量估算按自定义价格计算；未填项目继续沿用参考价。'
                : isEn
                  ? 'Entered rates are used for usage estimates; blank items stay unpriced.'
                  : '填写后，用量估算按自定义价格计算；未填写的项目仍会标为未定价。'}
            </p>
          </section>

          {/* Collapsible Advanced Configuration */}
          <div className="model-edit-advanced">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
              className="model-edit-advanced-toggle"
            >
              {advancedOpen ? (
                <ChevronDown size={16} aria-hidden="true" />
              ) : (
                <ChevronRight size={16} aria-hidden="true" />
              )}
              <span className="model-edit-advanced-label">
                {isEn ? 'Advanced Configuration' : '高级配置'}
              </span>
              <span className="model-edit-advanced-summary">{advancedSummary}</span>
            </button>

            {advancedOpen ? (
              <div className="model-advanced-panel space-y-4">
                {/* Input Modalities */}
                <div className="space-y-1.5">
                  <div style={{ color: 'var(--ailora-text-secondary)' }}>
                    {isEn ? 'Input Modalities' : '输入类型'}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled
                      data-checked="true"
                      className="ailora-check-chip"
                    >
                      <Check size={16} aria-hidden="true" />
                      <span>{isEn ? 'Text' : '文本'}</span>
                      <Lock
                        size={16}
                        aria-hidden="true"
                        style={{ color: 'var(--ailora-text-muted)' }}
                        className="ailora-sig sig-lock"
                      />
                    </button>
                    {(
                      [
                        {
                          key: 'vision',
                          label: isEn ? 'Image' : '图片',
                          val: capVision,
                          set: setCapVision,
                        },
                        {
                          key: 'video',
                          label: isEn ? 'Video' : '视频',
                          val: capVideo,
                          set: setCapVideo,
                        },
                        { key: 'pdf', label: 'PDF', val: capPdf, set: setCapPdf },
                        {
                          key: 'audio',
                          label: isEn ? 'Audio' : '音频',
                          val: capAudio,
                          set: setCapAudio,
                        },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.key}
                        type="button"
                        disabled={isLockedBySmart}
                        aria-pressed={item.val}
                        data-checked={item.val ? 'true' : 'false'}
                        onClick={() => {
                          markManualEdit();
                          item.set(!item.val);
                        }}
                        className="ailora-check-chip"
                      >
                        {item.val ? <Check size={16} aria-hidden="true" /> : null}
                        <span>{item.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Model Capabilities */}
                <div className="space-y-1.5">
                  <div style={{ color: 'var(--ailora-text-secondary)' }}>
                    {isEn ? 'Capabilities' : '模型能力'}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        {
                          key: 'structuredOutput',
                          label: isEn ? 'Structured Output' : '结构化输出',
                          val: capStructuredOutput,
                          set: setCapStructuredOutput,
                        },
                        {
                          key: 'nativeWebSearch',
                          label: isEn ? 'Native Web Search' : '原生联网搜索',
                          val: capNativeWebSearch,
                          set: setCapNativeWebSearch,
                        },
                        {
                          key: 'midConversationSystem',
                          label: isEn ? 'Mid-chat System Msg' : '对话中系统消息',
                          val: capMidConvSystem,
                          set: setCapMidConvSystem,
                        },
                      ] as const
                    ).map((cap) => (
                      <button
                        key={cap.key}
                        type="button"
                        disabled={isLockedBySmart}
                        aria-pressed={cap.val}
                        data-checked={cap.val ? 'true' : 'false'}
                        onClick={() => {
                          markManualEdit();
                          cap.set(!cap.val);
                        }}
                        className="ailora-check-chip"
                      >
                        {cap.val ? <Check size={16} aria-hidden="true" /> : null}
                        <span>{cap.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Reasoning Levels (Low to High) */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span style={{ color: 'var(--ailora-text-secondary)' }}>
                      {isEn ? 'Reasoning Levels (Low to High)' : '推理等级（从低到高）'}
                    </span>
                    {reasoningLevels.length > 0 ? (
                      <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn ? `Default: ${reasoningEffort}` : `默认选中：${reasoningEffort}`}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {reasoningLevels.length === 0 ? (
                      <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn
                          ? 'No reasoning levels (non-thinking model)'
                          : '无独立推理档位（常规模型）'}
                      </span>
                    ) : (
                      reasoningLevels.map((lvl) => {
                        const isDefault = reasoningEffort === lvl;
                        return (
                          <span
                            key={lvl}
                            className="ailora-check-chip"
                            data-checked={isDefault ? 'true' : 'false'}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                markManualEdit();
                                setReasoningEffort(lvl);
                              }}
                              className="border-0 bg-transparent p-0 text-xs cursor-pointer text-inherit"
                            >
                              {lvl}
                            </button>
                            {!isLockedBySmart ? (
                              <button
                                type="button"
                                aria-label={`${copy.removeReasoningLevel} ${lvl}`}
                                onClick={() => {
                                  markManualEdit();
                                  const nextLevels = reasoningLevels.filter((x) => x !== lvl);
                                  setReasoningLevels(nextLevels);
                                  if (reasoningEffort === lvl) {
                                    setReasoningEffort(nextLevels[0] ?? 'default');
                                  }
                                }}
                                className="chip-remove-btn"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
                              </button>
                            ) : null}
                          </span>
                        );
                      })
                    )}

                    {!isLockedBySmart && availableAddLevels.length > 0 ? (
                      <div className="relative">
                        <button
                          type="button"
                          aria-label={isEn ? 'Add reasoning level' : '添加推理等级'}
                          onClick={() => setShowAddLevelMenu((v) => !v)}
                          className="ailora-check-chip"
                        >
                          <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                        </button>
                        {showAddLevelMenu ? (
                          <div
                            className="absolute left-0 top-full mt-1 z-20 rounded-xl p-1.5 flex flex-wrap gap-1 w-48 shadow-lg"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              border: '1px solid var(--ailora-border-strong)',
                            }}
                          >
                            {availableAddLevels.map((lvl) => (
                              <button
                                key={lvl}
                                type="button"
                                onClick={() => {
                                  markManualEdit();
                                  setReasoningLevels((prev) => [...prev, lvl]);
                                  setShowAddLevelMenu(false);
                                }}
                                className="rounded-lg px-2 py-1 text-xs border-0 cursor-pointer"
                                style={{
                                  background: 'var(--ailora-surface-elevated)',
                                  color: 'var(--ailora-text-primary)',
                                }}
                              >
                                {lvl}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>

                {/* Reasoning Parameter Mapping */}
                <label className="block space-y-1.5">
                  <span style={{ color: 'var(--ailora-text-secondary)' }}>
                    {isEn ? 'Reasoning Parameter Mapping' : '推理参数映射'}
                  </span>
                  <textarea
                    rows={6}
                    disabled={isLockedBySmart}
                    value={reasoningParamMap}
                    onChange={(e) => {
                      markManualEdit();
                      setReasoningParamMap(e.target.value);
                    }}
                    spellCheck={false}
                    className="ailora-field ailora-panel-scroll h-[126px] min-h-[126px] w-full resize-y px-3.5 py-2 text-xs font-mono leading-[18px] disabled:opacity-75"
                  />
                </label>
              </div>
            ) : null}
          </div>

          {testBanner ? (
            <div
              className="rounded-xl px-3 py-2 text-xs"
              style={{
                background: testBanner.ok ? 'rgba(61, 116, 87, 0.12)' : 'rgba(179, 69, 59, 0.1)',
                color: testBanner.ok ? 'var(--ailora-accent-sage)' : 'var(--ailora-accent-danger)',
              }}
            >
              {testBanner.msg}
            </div>
          ) : null}
        </ScrollArea>

        {/* Footer */}
        <div
          className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-6 py-3.5 shrink-0 shadow-[0_-6px_18px_rgba(38,34,29,0.045)]"
          style={{
            background: 'var(--ailora-surface-paper)',
            borderTop: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleResetForm}
              className="ailora-hit inline-flex items-center border-0 bg-transparent p-0 text-xs underline underline-offset-2 cursor-pointer"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              {isEn ? 'Reset Form' : '重置表单'}
            </button>
            {onTestConnection ? (
              <button
                type="button"
                disabled={testing || !modelId.trim()}
                onClick={async () => {
                  setTesting(true);
                  setTestBanner(null);
                  try {
                    const res = await onTestConnection({
                      provider: providerKind,
                      api_protocol: apiProtocol,
                      model_id: modelId.trim(),
                      credential_handle: credentialHandle,
                      ...(apiKeyDraft?.trim() ? { api_key: apiKeyDraft.trim() } : {}),
                      ...(baseUrl ? { base_url: baseUrl } : {}),
                      ...(allowPrivateHost !== undefined
                        ? { allow_private_host: allowPrivateHost }
                        : {}),
                      reasoning_effort: reasoningEffort,
                    });
                    setTestBanner({
                      ok: res.ok,
                      msg: res.ok
                        ? `${isEn ? 'Connected' : '连通正常'} (${res.latency_ms ?? 0}ms)`
                        : formatLocalizedError(res.message, locale),
                    });
                  } catch (err) {
                    setTestBanner({ ok: false, msg: formatLocalizedError(err, locale) });
                  } finally {
                    setTesting(false);
                  }
                }}
                className="ailora-hit rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {testing ? (
                  <Loader2
                    size={16}
                    className="animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : null}
                <span>{isEn ? 'Test' : '测试连通'}</span>
              </button>
            ) : null}
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="ailora-hit rounded-xl px-3.5 text-xs border-0 cursor-pointer whitespace-nowrap"
              style={{
                background: 'var(--ailora-surface-elevated)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              disabled={!modelId.trim()}
              onClick={() => {
                const cleanId = modelId.trim();
                if (!cleanId) return;
                onSave({
                  id: model?.id ?? `mdl_${Date.now().toString(36)}`,
                  modelId: cleanId,
                  kind: resolvedMeta?.modelKind ?? model?.kind ?? 'chat',
                  smartConfig,
                  contextWindow: safeCtx,
                  maxOutputTokens: safeOut,
                  capabilities: {
                    vision: capVision,
                    pdf: capPdf,
                    audio: capAudio,
                    video: capVideo,
                    tools: resolvedMeta?.capabilities.tools ?? true,
                    reasoning: reasoningLevels.length > 0,
                    promptCaching: resolvedMeta?.capabilities.promptCaching ?? true,
                    structuredOutput: capStructuredOutput,
                    nativeWebSearch: capNativeWebSearch,
                    midConversationSystem: capMidConvSystem,
                  },
                  reasoningEffort,
                  reasoningLevels: [...reasoningLevels],
                  ...(reasoningParamMap.trim()
                    ? { reasoningParamMap: reasoningParamMap.trim() }
                    : {}),
                  inputCostPer1M: (() => {
                    const parsed = Number.parseFloat(inputCostDraft);
                    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
                  })(),
                  outputCostPer1M: (() => {
                    const parsed = Number.parseFloat(outputCostDraft);
                    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
                  })(),
                  ...(() => {
                    const parsed = Number.parseFloat(cacheReadCostDraft);
                    return cacheReadCostDraft.trim() && Number.isFinite(parsed) && parsed >= 0
                      ? { cacheReadCostPer1M: parsed }
                      : {};
                  })(),
                  ...(() => {
                    const parsed = Number.parseFloat(cacheWriteCostDraft);
                    return cacheWriteCostDraft.trim() && Number.isFinite(parsed) && parsed >= 0
                      ? { cacheWriteCostPer1M: parsed }
                      : {};
                  })(),
                  enabled: model?.enabled ?? true,
                });
              }}
              className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-50 whitespace-nowrap"
              style={{
                background: 'var(--ailora-action-bg)',
                color: 'var(--ailora-action-ink)',
              }}
            >
              {isEn ? 'Save' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}

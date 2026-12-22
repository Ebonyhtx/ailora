import { useEffect, useId, useMemo, useState } from 'react';
import { BUNDLED_CATALOG, lookupModelPrice } from '@ailora/model-option-map';
import { LoaderCircle as Loader2 } from 'lucide-react';
import {
  AnimatedLock,
  AnimatedCheck as Check,
  AnimatedChevronDown as ChevronDown,
  AnimatedChevronRight as ChevronRight,
  AnimatedPlus as Plus,
  AnimatedX as X,
} from '../motion/icons/index.js';
import { NumberField } from '../ui/NumberField.js';
import { ScrollArea } from '../ui/ScrollArea.js';
import { Switch } from '../ui/Switch.js';
import { useAiloraDialog } from '../ui/useAiloraDialog.js';
import {
  ALL_REASONING_CANDIDATES,
  defaultReasoningMapSnippet,
  formatProviderMeta,
  resolveModelMetaForUi,
} from './model-edit-helpers.js';
import { ModelPricingFields } from './ModelPricingFields.js';
export { matchCatalogSpec, resolveModelMetaForUi } from './model-edit-helpers.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import type {
  ApiProtocol,
  CatalogModelSpec,
  LocaleCode,
  ModelEntryV2,
  ProviderKind,
  ReasoningEffort,
} from '../../lib/types.js';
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
        reasoning_levels?: readonly ReasoningEffort[] | undefined;
        reasoning_param_map?: string | undefined;
      }) => Promise<{ ok: boolean; latency_ms?: number | undefined; message?: string | undefined }>)
    | undefined;
  readonly onClose: () => void;
}

const EMPTY_SUGGESTED_MODELS: readonly string[] = [];
const EMPTY_CATALOG_MODELS: readonly CatalogModelSpec[] = [];

export function ModelEditModal({
  open,
  model,
  templateId,
  suggestedModels = EMPTY_SUGGESTED_MODELS,
  providerKind,
  apiProtocol,
  credentialHandle,
  baseUrl,
  allowPrivateHost,
  apiKeyDraft,
  catalogModels = EMPTY_CATALOG_MODELS,
  locale,
  onSave,
  onTestConnection,
  onClose,
}: ModelEditModalProps) {
  const copy = getSettingsCopy(locale);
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
    if (capVision) bits.push(copy.models.capabilityImage);
    if (capVideo) bits.push(copy.models.capabilityVideo);
    if (capPdf) bits.push(copy.models.capabilityPdf);
    if (capAudio) bits.push(copy.models.capabilityAudio);
    if (reasoningLevels.length > 0) {
      bits.push(
        `${copy.models.reasoningLevelsCountPrefix}${reasoningLevels.length}${copy.models.reasoningLevelsCountSuffix}`,
      );
    }
    return bits.length > 0 ? bits.join(' · ') : copy.models.advancedSummaryFallback;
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
      aria-label={copy.models.editModalTitleEdit}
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
              {model ? copy.models.editModalTitleEdit : copy.models.editModalTitleAdd}
            </h3>
            <div className="model-edit-headmeta">
              {formatProviderMeta(providerKind, apiProtocol, copy)}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.models.close}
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
                <div className="model-edit-eyebrow">{copy.models.sectionBasicsEyebrow}</div>
                <h4 className="model-edit-title">{copy.models.sectionBasicsTitle}</h4>
              </div>
              <div className="model-edit-smart">
                <span className="model-edit-smart-label">{copy.models.smartConfig}</span>
                <Switch
                  checked={smartConfig}
                  onCheckedChange={() => handleToggleSmart()}
                  ariaLabel={copy.models.smartConfig}
                />
              </div>
            </div>
            <div className="model-edit-statusline">
              <span className="model-edit-status-dot" data-matched={isMatched} aria-hidden="true" />
              <span>
                {isMatched
                  ? smartConfig
                    ? copy.models.statusMatchedSmart
                    : copy.models.statusMatchedManual
                  : smartConfig
                    ? copy.models.statusUnmatchedSmart
                    : copy.models.statusUnmatchedManual}
              </span>
            </div>

            <label className="block space-y-1.5">
              <span className="model-edit-label">{copy.models.modelId}</span>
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
                    aria-label={copy.models.modelIdSuggestions}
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
              <span className="model-edit-hint">{copy.models.modelIdHint}</span>
            </label>

            <div className="model-edit-grid-2">
              <div className="block space-y-1.5">
                <span className="model-edit-label">{copy.models.contextWindow}</span>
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
                  ariaLabel={copy.models.contextWindow}
                  decreaseLabel={copy.numberDecrease}
                  increaseLabel={copy.numberIncrease}
                  width="100%"
                  inputClassName="flex-1"
                />
              </div>

              <div className="block space-y-1.5">
                <span className="model-edit-label">{copy.models.maxOutputTokens}</span>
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
                  ariaLabel={copy.models.maxOutputTokens}
                  decreaseLabel={copy.numberDecrease}
                  increaseLabel={copy.numberIncrease}
                  width="100%"
                  inputClassName="flex-1"
                />
              </div>
            </div>
          </section>

          <ModelPricingFields
            locale={locale}
            copy={copy}
            officialPrice={officialPrice}
            hasCustomOverride={hasCustomOverride}
            inputCostDraft={inputCostDraft}
            setInputCostDraft={setInputCostDraft}
            outputCostDraft={outputCostDraft}
            setOutputCostDraft={setOutputCostDraft}
            cacheReadCostDraft={cacheReadCostDraft}
            setCacheReadCostDraft={setCacheReadCostDraft}
            cacheWriteCostDraft={cacheWriteCostDraft}
            setCacheWriteCostDraft={setCacheWriteCostDraft}
          />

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
              <span className="model-edit-advanced-label">{copy.models.advancedConfiguration}</span>
              <span className="model-edit-advanced-summary">{advancedSummary}</span>
            </button>

            {advancedOpen ? (
              <div className="model-advanced-panel space-y-4">
                {/* Input Modalities */}
                <div className="space-y-1.5">
                  <div style={{ color: 'var(--ailora-text-secondary)' }}>
                    {copy.models.inputModalities}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled
                      data-checked="true"
                      className="ailora-check-chip"
                    >
                      <Check size={16} aria-hidden="true" />
                      <span>{copy.models.textModality}</span>
                      <AnimatedLock
                        size={16}
                        weight="regular"
                        aria-hidden="true"
                        className="model-lock-chip"
                      />
                    </button>
                    {(
                      [
                        {
                          key: 'vision',
                          label: copy.models.capabilityImage,
                          val: capVision,
                          set: setCapVision,
                        },
                        {
                          key: 'video',
                          label: copy.models.capabilityVideo,
                          val: capVideo,
                          set: setCapVideo,
                        },
                        {
                          key: 'pdf',
                          label: copy.models.capabilityPdf,
                          val: capPdf,
                          set: setCapPdf,
                        },
                        {
                          key: 'audio',
                          label: copy.models.capabilityAudio,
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
                    {copy.models.capabilities}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        {
                          key: 'structuredOutput',
                          label: copy.models.structuredOutput,
                          val: capStructuredOutput,
                          set: setCapStructuredOutput,
                        },
                        {
                          key: 'nativeWebSearch',
                          label: copy.models.nativeWebSearch,
                          val: capNativeWebSearch,
                          set: setCapNativeWebSearch,
                        },
                        {
                          key: 'midConversationSystem',
                          label: copy.models.midConversationSystem,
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
                      {copy.models.reasoningLevels}
                    </span>
                    {reasoningLevels.length > 0 ? (
                      <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                        {`${copy.models.reasoningDefaultPrefix}${reasoningEffort}`}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {reasoningLevels.length === 0 ? (
                      <span className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                        {copy.models.noReasoningLevels}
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
                          aria-label={copy.models.addReasoningLevel}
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
                    {copy.models.reasoningParamMapping}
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
              {copy.models.resetForm}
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
                      reasoning_levels: [...reasoningLevels],
                      ...(reasoningParamMap.trim()
                        ? { reasoning_param_map: reasoningParamMap.trim() }
                        : {}),
                    });
                    setTestBanner({
                      ok: res.ok,
                      msg: res.ok
                        ? `${copy.models.testConnected} (${res.latency_ms ?? 0}ms)`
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
                <span>{copy.models.test}</span>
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
              {copy.cancelAction}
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
              className="ailora-btn ailora-btn-pine disabled:opacity-50 whitespace-nowrap"
            >
              {copy.saveAction}
            </button>
          </div>
        </div>
      </div>
    </dialog>
  );
}

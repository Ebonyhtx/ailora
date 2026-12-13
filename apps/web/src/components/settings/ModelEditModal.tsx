import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BUNDLED_CATALOG,
  resolveModelMeta,
  type BundledCatalogData,
  type ModelCatalogEntry,
} from '@ailora/model-option-map';
import { Check, ChevronDown, ChevronRight, Loader2, Lock, Plus, X } from 'lucide-react';
import { formatLocalizedError } from '../../lib/errors.js';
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
  const headingId = useId();
  const modelListId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const backdropPressedRef = useRef(false);
  const [smartConfig, setSmartConfig] = useState(true);
  const [modelId, setModelId] = useState('');
  const [contextWindow, setContextWindow] = useState('1000000');
  const [maxOutputTokens, setMaxOutputTokens] = useState('128000');
  const [advancedOpen, setAdvancedOpen] = useState(true);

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
    const matchedOnOpen = Boolean(initialResolved?.matchedEntryId);
    const isSmart = model?.smartConfig ?? true;
    setModelId(initialId);
    setSmartConfig(isSmart);
    setAdvancedOpen(true);

    if (model && isSmart && matchedOnOpen && initialResolved) {
      setContextWindow(String(initialResolved.contextWindow));
      setMaxOutputTokens(String(initialResolved.maxOutputTokens));
      setCapVision(Boolean(initialResolved.capabilities.vision));
      setCapVideo(Boolean(initialResolved.capabilities.video));
      setCapPdf(Boolean(initialResolved.capabilities.pdf));
      setCapAudio(Boolean(initialResolved.capabilities.audio));
      setCapStructuredOutput(Boolean(initialResolved.capabilities.structuredOutput));
      setCapNativeWebSearch(Boolean(initialResolved.capabilities.nativeWebSearch));
      setCapMidConvSystem(Boolean(initialResolved.capabilities.midConversationSystem));
      setReasoningLevels([...initialResolved.reasoningLevels]);
      const effortToUse =
        model.reasoningEffort &&
        (model.reasoningEffort === 'default' ||
          initialResolved.reasoningLevels.includes(model.reasoningEffort))
          ? model.reasoningEffort
          : (initialResolved.defaultReasoningLevel ?? 'default');
      setReasoningEffort(effortToUse);
      setReasoningParamMap(
        initialResolved.reasoningParamMap ?? defaultReasoningMapSnippet(initialId, apiProtocol),
      );
      return;
    }

    if (model) {
      // Lossless restore: never overwrite manually edited capabilities, limits, or reasoning settings on reopen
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

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') {
          el.showModal();
        } else {
          el.setAttribute('open', '');
        }
      }
    } else if (el.open) {
      if (typeof el.close === 'function') {
        el.close();
      } else {
        el.removeAttribute('open');
      }
    }
  }, [open]);

  if (!open) return null;

  const isLockedBySmart = smartConfig && isMatched;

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
    if (smartConfig && !isMatched) {
      setSmartConfig(false);
    }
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

  const uniqueSuggestions = Array.from(
    new Set([...suggestedModels, ...BUNDLED_CATALOG.models.slice(0, 32).map((m) => m.id)]),
  );

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      aria-label={isEn ? 'Edit Model Configuration' : '编辑模型配置'}
      className="ailora-dialog ailora-modal m-auto rounded-3xl p-0 shadow-2xl overflow-hidden"
      style={{
        width: 'min(560px, calc(100vw - 32px))',
        maxHeight: '86dvh',
        background: 'var(--ailora-surface-paper)',
        border: '1px solid var(--ailora-border-strong)',
        color: 'var(--ailora-text-primary)',
      }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        backdropPressedRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropPressedRef.current && e.target === e.currentTarget) {
          onClose();
        }
        backdropPressedRef.current = false;
      }}
    >
      <div className="flex flex-col max-h-[86dvh] min-h-0">
        {/* Modal Header */}
        <div
          className="flex items-center justify-between px-6 py-4 shrink-0"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <h3 id={headingId} className="ailora-serif text-base font-semibold m-0">
            {isEn
              ? model
                ? 'Edit Model Configuration'
                : 'Add Model'
              : model
                ? '编辑模型配置'
                : '添加模型配置'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={isEn ? 'Close' : '关闭'}
            className="rounded-full p-1.5 border-0 bg-transparent cursor-pointer"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto ailora-panel-scroll px-6 pt-4 pb-6 space-y-3.5 text-xs">
          {/* Smart Config Switch */}
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="font-medium text-[13px]">
                  {isEn ? 'Smart Config' : '智能配置'}
                </span>
                <span
                  style={{
                    color: isMatched ? 'var(--ailora-accent-sage)' : 'var(--ailora-text-muted)',
                  }}
                >
                  {isMatched
                    ? isEn
                      ? '· Auto-matched spec'
                      : '· 已自动识别规格'
                    : smartConfig
                      ? isEn
                        ? '· Family defaults'
                        : '· 等待识别或自填'
                      : isEn
                        ? '· Custom manual'
                        : '· 手动微调中'}
                </span>
              </div>
              {isLockedBySmart ? (
                <div className="text-[11px] mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
                  {isEn
                    ? 'Turn off Smart Config to customize limits or capabilities.'
                    : '已自动填入该模型规格；如需手调，关闭右侧开关即可。'}
                </div>
              ) : null}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={smartConfig}
              aria-label={isEn ? 'Smart Config' : '智能配置'}
              onClick={handleToggleSmart}
              className="ailora-switch"
            >
              <span className="ailora-switch-thumb" />
            </button>
          </div>

          <label className="block space-y-1.5">
            <span style={{ color: 'var(--ailora-text-secondary)' }}>
              {isEn ? 'Model ID' : '模型 ID'}
            </span>
            <input
              type="text"
              list={modelListId}
              value={modelId}
              onChange={(e) => handleModelIdChange(e.target.value)}
              placeholder="deepseek-v4.1-flash / GLM-5.4 / gpt-5.6"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus={!model}
              className="ailora-field w-full px-3.5 py-2.5 text-xs"
            />
            <datalist id={modelListId}>
              {uniqueSuggestions.map((sid) => (
                <option key={sid} value={sid} />
              ))}
            </datalist>
            {!model && suggestedModels.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {suggestedModels.slice(0, 6).map((sid) => (
                  <button
                    key={sid}
                    type="button"
                    onClick={() => handleModelIdChange(sid)}
                    className="rounded-lg px-2 py-1 text-[11px] border cursor-pointer"
                    style={{
                      borderColor:
                        modelId.trim() === sid
                          ? 'var(--ailora-accent-seal)'
                          : 'var(--ailora-border-subtle)',
                      background: 'var(--ailora-surface-elevated)',
                      color: 'var(--ailora-text-secondary)',
                    }}
                  >
                    {sid}
                  </button>
                ))}
              </div>
            ) : null}
          </label>

          <label className="block space-y-1.5">
            <span style={{ color: 'var(--ailora-text-secondary)' }}>
              {isEn ? 'Context Window' : '上下文窗口'}
            </span>
            <input
              type="number"
              min={1024}
              max={4_000_000}
              disabled={isLockedBySmart}
              value={contextWindow}
              onChange={(e) => {
                markManualEdit();
                setContextWindow(e.target.value);
              }}
              className="ailora-field w-full px-3.5 py-2.5 text-xs tabular-nums disabled:opacity-70"
            />
          </label>

          <label className="block space-y-1.5">
            <span style={{ color: 'var(--ailora-text-secondary)' }}>
              {isEn ? 'Max Output Tokens' : '最大输出 Token'}
            </span>
            <input
              type="number"
              min={128}
              max={4_000_000}
              disabled={isLockedBySmart}
              value={maxOutputTokens}
              onChange={(e) => {
                markManualEdit();
                setMaxOutputTokens(e.target.value);
              }}
              className="ailora-field w-full px-3.5 py-2.5 text-xs tabular-nums disabled:opacity-70"
            />
          </label>

          {/* Collapsible Advanced Configuration */}
          <div className="space-y-3 pt-1">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="inline-flex items-center gap-1 text-xs font-medium border-0 bg-transparent p-0 cursor-pointer"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              {advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>{isEn ? 'Advanced Configuration' : '高级配置'}</span>
            </button>

            {advancedOpen ? (
              <div className="space-y-4 pl-1">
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
                      <Check size={12} aria-hidden="true" />
                      <span>{isEn ? 'Text' : '文本'}</span>
                      <Lock
                        size={11}
                        aria-hidden="true"
                        style={{ color: 'var(--ailora-text-muted)' }}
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
                        {item.val ? <Check size={12} aria-hidden="true" /> : null}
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
                        {cap.val ? <Check size={12} aria-hidden="true" /> : null}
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
                      <span className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                        {isEn ? `Default: ${reasoningEffort}` : `默认选中：${reasoningEffort}`}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {reasoningLevels.length === 0 ? (
                      <span className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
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
                                aria-label={`Remove ${lvl}`}
                                onClick={() => {
                                  markManualEdit();
                                  setReasoningLevels((prev) => prev.filter((x) => x !== lvl));
                                }}
                                className="border-0 bg-transparent p-0 ml-0.5 cursor-pointer"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                <X size={10} />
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
                          <Plus size={12} />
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
                                className="rounded-lg px-2 py-1 text-[11px] border-0 cursor-pointer"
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
                    rows={4}
                    disabled={isLockedBySmart}
                    value={reasoningParamMap}
                    onChange={(e) => {
                      markManualEdit();
                      setReasoningParamMap(e.target.value);
                    }}
                    spellCheck={false}
                    className="ailora-field w-full min-h-[96px] resize-y px-3.5 py-2.5 text-[11px] font-mono leading-relaxed disabled:opacity-75"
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
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-between gap-3 px-6 py-3.5 shrink-0 shadow-[0_-6px_18px_rgba(38,34,29,0.045)]"
          style={{
            background: 'var(--ailora-surface-paper)',
            borderTop: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={handleResetForm}
              className="border-0 bg-transparent p-0 text-xs underline underline-offset-2 cursor-pointer"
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
                className="rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {testing ? <Loader2 size={12} className="animate-spin" /> : null}
                <span>{isEn ? 'Test' : '测试连通'}</span>
              </button>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="ailora-hit rounded-xl px-3.5 text-xs border-0 cursor-pointer"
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
                  inputCostPer1M: model?.inputCostPer1M ?? 0,
                  outputCostPer1M: model?.outputCostPer1M ?? 0,
                  enabled: model?.enabled ?? true,
                });
              }}
              className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
              style={{
                background: 'var(--ailora-accent-ink)',
                color: 'var(--ailora-accent-seal-ink)',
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

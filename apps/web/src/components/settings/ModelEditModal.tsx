import { useEffect, useMemo, useRef, useState } from 'react';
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
  readonly providerKind: ProviderKind;
  readonly apiProtocol: ApiProtocol;
  readonly credentialHandle: string;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
  readonly apiKeyDraft?: string | undefined;
  readonly catalogModels: readonly CatalogModelSpec[];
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

export function matchCatalogSpec(
  modelId: string,
  catalogModels: readonly CatalogModelSpec[],
): CatalogModelSpec | null {
  const clean = modelId.trim().toLowerCase();
  if (!clean) return null;
  for (const spec of catalogModels) {
    if (spec.id.toLowerCase() === clean) {
      return spec;
    }
    if (spec.pattern) {
      try {
        if (new RegExp(spec.pattern, 'i').test(clean)) {
          return spec;
        }
      } catch {
        // Ignore malformed pattern safely
      }
    }
  }
  return null;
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
  providerKind,
  apiProtocol,
  credentialHandle,
  baseUrl,
  allowPrivateHost,
  apiKeyDraft,
  catalogModels,
  locale,
  onSave,
  onTestConnection,
  onClose,
}: ModelEditModalProps) {
  const isEn = locale === 'en-US';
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

  const matchedSpec = useMemo(
    () => matchCatalogSpec(modelId, catalogModels),
    [catalogModels, modelId],
  );

  const applySpecToForm = (spec: CatalogModelSpec | null, targetModelId: string) => {
    if (spec) {
      setContextWindow(String(spec.contextWindow));
      setMaxOutputTokens(String(spec.maxOutputTokens));
      setCapVision(Boolean(spec.capabilities.vision));
      setCapVideo(Boolean(spec.capabilities.video));
      setCapPdf(Boolean(spec.capabilities.pdf));
      setCapAudio(Boolean(spec.capabilities.audio));
      setCapStructuredOutput(Boolean(spec.capabilities.structuredOutput));
      setCapNativeWebSearch(Boolean(spec.capabilities.nativeWebSearch));
      setCapMidConvSystem(Boolean(spec.capabilities.midConversationSystem));
      setReasoningLevels(spec.reasoningLevels);
      setReasoningParamMap(
        spec.reasoningParamMap ?? defaultReasoningMapSnippet(targetModelId, apiProtocol),
      );
      if (spec.defaultReasoningLevel && spec.reasoningLevels.includes(spec.defaultReasoningLevel)) {
        setReasoningEffort(spec.defaultReasoningLevel);
      } else {
        setReasoningEffort(spec.reasoningLevels[0] ?? 'default');
      }
      return;
    }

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
    setReasoningParamMap(defaultReasoningMapSnippet(targetModelId, apiProtocol));
  };

  useEffect(() => {
    if (!open) return;
    setTestBanner(null);
    setShowAddLevelMenu(false);
    const initialId = model?.modelId ?? '';
    const spec = matchCatalogSpec(initialId, catalogModels);
    const isSmart = model?.smartConfig ?? true;
    setModelId(initialId);
    setSmartConfig(isSmart);
    setAdvancedOpen(true);

    if (model && !isSmart) {
      setContextWindow(String(model.contextWindow ?? spec?.contextWindow ?? 128_000));
      setMaxOutputTokens(String(model.maxOutputTokens ?? spec?.maxOutputTokens ?? 16_384));
      setCapVision(Boolean(model.capabilities?.vision));
      setCapVideo(Boolean(model.capabilities?.video));
      setCapPdf(Boolean(model.capabilities?.pdf));
      setCapAudio(Boolean(model.capabilities?.audio));
      setCapStructuredOutput(Boolean(model.capabilities?.structuredOutput));
      setCapNativeWebSearch(Boolean(model.capabilities?.nativeWebSearch));
      setCapMidConvSystem(Boolean(model.capabilities?.midConversationSystem));
      setReasoningLevels(model.reasoningLevels ?? spec?.reasoningLevels ?? []);
      setReasoningEffort(model.reasoningEffort ?? spec?.defaultReasoningLevel ?? 'default');
      setReasoningParamMap(
        model.reasoningParamMap ??
          spec?.reasoningParamMap ??
          defaultReasoningMapSnippet(initialId, apiProtocol),
      );
    } else if (model) {
      applySpecToForm(spec, initialId);
      if (!spec) {
        if (model.contextWindow) setContextWindow(String(model.contextWindow));
        if (model.maxOutputTokens) setMaxOutputTokens(String(model.maxOutputTokens));
        if (model.reasoningEffort) setReasoningEffort(model.reasoningEffort);
      }
    } else {
      applySpecToForm(null, '');
    }
  }, [apiProtocol, catalogModels, model, open]);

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

  const isLockedBySmart = smartConfig && matchedSpec !== null;

  const handleModelIdChange = (nextId: string) => {
    setModelId(nextId);
    if (smartConfig) {
      const nextSpec = matchCatalogSpec(nextId, catalogModels);
      if (nextSpec) {
        applySpecToForm(nextSpec, nextId);
      } else {
        setReasoningParamMap(defaultReasoningMapSnippet(nextId, apiProtocol));
      }
    }
  };

  const handleToggleSmart = () => {
    const nextSmart = !smartConfig;
    setSmartConfig(nextSmart);
    if (nextSmart) {
      applySpecToForm(matchedSpec, modelId);
    }
  };

  const handleResetForm = () => {
    setSmartConfig(true);
    applySpecToForm(matchedSpec, modelId);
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
      aria-modal="true"
      aria-label={isEn ? 'Edit Model Configuration' : '编辑模型配置'}
      className="ailora-dialog ailora-modal m-auto rounded-3xl p-0 shadow-2xl overflow-hidden"
      style={{
        display: 'flex',
        flexDirection: 'column',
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
      {/* Modal Header */}
      <div
        className="flex items-center justify-between px-6 py-4 shrink-0"
        style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
      >
        <h3 className="ailora-serif text-base font-semibold m-0">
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
          <div className="flex items-center gap-1.5">
            <span className="font-medium text-[13px]">{isEn ? 'Smart Config' : '智能配置'}</span>
            <span
              title={
                isEn
                  ? 'Auto-matches context window, output limit, capabilities, and reasoning parameters from built-in specs.'
                  : '开启后自动从内置清单匹配上下文、输出上限与推理能力。'
              }
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {matchedSpec ? (isEn ? '· Matched' : '· 已识别规格') : isEn ? '· Auto' : '· 自动匹配'}
            </span>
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
            value={modelId}
            onChange={(e) => handleModelIdChange(e.target.value)}
            placeholder="deepseek-v4.1-flash / GLM-5.4 / gpt-5.6"
            className="ailora-field w-full px-3.5 py-2.5 text-xs"
          />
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
            onChange={(e) => setContextWindow(e.target.value)}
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
            onChange={(e) => setMaxOutputTokens(e.target.value)}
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
                  <button type="button" disabled data-checked="true" className="ailora-check-chip">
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
                      data-checked={item.val ? 'true' : 'false'}
                      onClick={() => item.set(!item.val)}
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
                      data-checked={cap.val ? 'true' : 'false'}
                      onClick={() => cap.set(!cap.val)}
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
                            onClick={() => setReasoningEffort(lvl)}
                            className="border-0 bg-transparent p-0 text-xs cursor-pointer text-inherit"
                          >
                            {lvl}
                          </button>
                          {!isLockedBySmart ? (
                            <button
                              type="button"
                              aria-label={`Remove ${lvl}`}
                              onClick={() =>
                                setReasoningLevels((prev) => prev.filter((x) => x !== lvl))
                              }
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
                  onChange={(e) => setReasoningParamMap(e.target.value)}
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
                kind: matchedSpec?.kind ?? 'chat',
                smartConfig,
                contextWindow: safeCtx,
                maxOutputTokens: safeOut,
                capabilities: {
                  vision: capVision,
                  pdf: capPdf,
                  audio: capAudio,
                  video: capVideo,
                  tools: matchedSpec?.capabilities.tools ?? true,
                  reasoning: reasoningLevels.length > 0,
                  promptCaching: matchedSpec?.capabilities.promptCaching ?? true,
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
    </dialog>
  );
}

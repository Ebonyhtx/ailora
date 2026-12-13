import { useEffect, useState } from 'react';
import { Check, Loader2, X } from 'lucide-react';
import type {
  ApiProtocol,
  CatalogModelSpec,
  LocaleCode,
  ModelEntryV2,
  ModelKind,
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
  const clean = modelId.trim();
  if (!clean) return null;
  for (const spec of catalogModels) {
    try {
      if (new RegExp(spec.pattern, 'i').test(clean)) {
        return spec;
      }
    } catch {
      // Ignore malformed pattern safely
    }
  }
  return null;
}

const REASONING_LABELS: Record<ReasoningEffort, { zh: string; en: string }> = {
  default: { zh: '跟随默认', en: 'Default' },
  off: { zh: '关闭思考', en: 'Off' },
  minimal: { zh: '极简', en: 'Minimal' },
  low: { zh: '轻度', en: 'Low' },
  medium: { zh: '均衡', en: 'Medium' },
  high: { zh: '深入', en: 'High' },
  xhigh: { zh: '极致深入', en: 'Max' },
};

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
  const [modelId, setModelId] = useState('');
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<ModelKind>('chat');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('default');
  const [capVision, setCapVision] = useState(false);
  const [capPdf, setCapPdf] = useState(false);
  const [capAudio, setCapAudio] = useState(false);
  const [capVideo, setCapVideo] = useState(false);
  const [capTools, setCapTools] = useState(true);
  const [capReasoning, setCapReasoning] = useState(false);
  const [ctxWindowInput, setCtxWindowInput] = useState('');
  const [maxOutInput, setMaxOutInput] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testNotice, setTestNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (model) {
      const matched = matchCatalogSpec(model.modelId, catalogModels);
      setModelId(model.modelId);
      setLabel(model.label ?? '');
      setKind(model.kind);
      setReasoningEffort(model.reasoningEffort ?? 'default');
      setCapVision(model.capabilities?.vision ?? matched?.capabilities.vision ?? false);
      setCapPdf(model.capabilities?.pdf ?? matched?.capabilities.pdf ?? false);
      setCapAudio(model.capabilities?.audio ?? matched?.capabilities.audio ?? false);
      setCapVideo(model.capabilities?.video ?? matched?.capabilities.video ?? false);
      setCapTools(model.capabilities?.tools ?? matched?.capabilities.tools ?? true);
      setCapReasoning(model.capabilities?.reasoning ?? matched?.capabilities.reasoning ?? false);
      setCtxWindowInput(model.contextWindow ? String(model.contextWindow) : '');
      setMaxOutInput(model.maxOutputTokens ? String(model.maxOutputTokens) : '');
    } else {
      setModelId('');
      setLabel('');
      setKind('chat');
      setReasoningEffort('default');
      setCapVision(true);
      setCapPdf(false);
      setCapAudio(false);
      setCapVideo(false);
      setCapTools(true);
      setCapReasoning(false);
      setCtxWindowInput('');
      setMaxOutInput('');
    }
    setTestNotice(null);
    setShowAdvanced(false);
  }, [open, model, catalogModels]);

  if (!open) return null;

  const matchedSpec = matchCatalogSpec(modelId, catalogModels);
  const availableEfforts: readonly ReasoningEffort[] =
    matchedSpec && matchedSpec.reasoningLevels.length > 0
      ? ['default', ...matchedSpec.reasoningLevels.filter((r) => r !== 'default')]
      : ['default', 'off', 'low', 'medium', 'high'];

  const handleModelIdChange = (val: string) => {
    setModelId(val);
    const spec = matchCatalogSpec(val, catalogModels);
    if (spec) {
      setKind(spec.kind);
      setCapVision(Boolean(spec.capabilities.vision));
      setCapPdf(Boolean(spec.capabilities.pdf));
      setCapAudio(Boolean(spec.capabilities.audio));
      setCapVideo(Boolean(spec.capabilities.video));
      setCapTools(spec.capabilities.tools !== false);
      setCapReasoning(Boolean(spec.capabilities.reasoning));
    }
  };

  const handleSave = () => {
    const cleanId = modelId.trim();
    if (!cleanId) return;
    const parsedCtx = Number.parseInt(ctxWindowInput, 10);
    const parsedOut = Number.parseInt(maxOutInput, 10);
    const next: ModelEntryV2 = {
      id: model?.id ?? `mod_${Date.now().toString(36)}`,
      modelId: cleanId,
      ...(label.trim() ? { label: label.trim() } : {}),
      kind,
      ...(Number.isFinite(parsedCtx) && parsedCtx >= 1024 ? { contextWindow: parsedCtx } : {}),
      ...(Number.isFinite(parsedOut) && parsedOut >= 128 ? { maxOutputTokens: parsedOut } : {}),
      capabilities: {
        vision: capVision,
        pdf: capPdf,
        audio: capAudio,
        video: capVideo,
        tools: capTools,
        reasoning: capReasoning,
        promptCaching: true,
      },
      reasoningEffort,
      inputCostPer1M: model?.inputCostPer1M ?? 0,
      outputCostPer1M: model?.outputCostPer1M ?? 0,
      enabled: model?.enabled ?? true,
    };
    onSave(next);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/35 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'Edit model' : '编辑模型能力'}
        className="w-full max-w-md rounded-2xl p-5 shadow-2xl space-y-4"
        style={{
          background: 'var(--ailora-surface-paper)',
          color: 'var(--ailora-text-primary)',
          border: '1px solid var(--ailora-border-subtle)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="ailora-serif text-base font-semibold">
            {model ? (isEn ? 'Model Settings' : '模型设置') : isEn ? 'Add Model' : '添加模型'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={isEn ? 'Close' : '关闭'}
            className="rounded-full p-1.5 border-0 bg-transparent cursor-pointer"
            style={{ color: 'var(--ailora-text-secondary)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span style={{ color: 'var(--ailora-text-secondary)' }}>
              {isEn ? 'Model ID' : '模型标识 (Model ID)'}
            </span>
            <input
              type="text"
              value={modelId}
              onChange={(e) => handleModelIdChange(e.target.value)}
              placeholder="gpt-4o / deepseek-chat / claude-sonnet-4-5"
              className="w-full rounded-xl px-3 py-2 text-xs border-0 outline-none"
              style={{ background: 'var(--ailora-surface-elevated)' }}
            />
          </label>

          {matchedSpec ? (
            <div
              className="rounded-xl px-3 py-2 text-[11px]"
              style={{
                background: 'var(--ailora-surface-subtle)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              {isEn ? 'Matched catalog specs: ' : '已自动匹配内置规格：'}
              <span className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
                {Math.round(matchedSpec.contextWindow / 1024)}K ·{' '}
                {matchedSpec.kind === 'image'
                  ? isEn
                    ? 'Image'
                    : '图像生成'
                  : matchedSpec.kind === 'video'
                    ? isEn
                      ? 'Video'
                      : '视频生成'
                    : matchedSpec.kind === 'embedding'
                      ? isEn
                        ? 'Embedding'
                        : '检索向量'
                      : isEn
                        ? 'Dialogue'
                        : '对话推理'}
              </span>
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span style={{ color: 'var(--ailora-text-secondary)' }}>
                {isEn ? 'Type' : '模型类型'}
              </span>
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as ModelKind)}
                className="w-full rounded-xl px-2.5 py-2 text-xs border-0 outline-none"
                style={{ background: 'var(--ailora-surface-elevated)' }}
              >
                <option value="chat">{isEn ? 'Dialogue / Reasoning' : '对话与推理'}</option>
                <option value="image">{isEn ? 'Image Generation' : '画作生成'}</option>
                <option value="video">{isEn ? 'Video Generation' : '视频生成'}</option>
                <option value="embedding">{isEn ? 'Memory Index' : '记忆索引'}</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span style={{ color: 'var(--ailora-text-secondary)' }}>
                {isEn ? 'Reasoning depth' : '思索深度'}
              </span>
              <select
                value={reasoningEffort}
                onChange={(e) => setReasoningEffort(e.target.value as ReasoningEffort)}
                className="w-full rounded-xl px-2.5 py-2 text-xs border-0 outline-none"
                style={{ background: 'var(--ailora-surface-elevated)' }}
              >
                {availableEfforts.map((eff) => (
                  <option key={eff} value={eff}>
                    {isEn ? REASONING_LABELS[eff].en : REASONING_LABELS[eff].zh}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="space-y-1.5">
            <div style={{ color: 'var(--ailora-text-secondary)' }}>
              {isEn ? 'Supported capabilities' : '支持能力（自动识别，也可手调）'}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  {
                    key: 'vision',
                    label: isEn ? 'Vision' : '看图',
                    state: capVision,
                    set: setCapVision,
                  },
                  { key: 'pdf', label: 'PDF', state: capPdf, set: setCapPdf },
                  {
                    key: 'audio',
                    label: isEn ? 'Audio' : '音频',
                    state: capAudio,
                    set: setCapAudio,
                  },
                  {
                    key: 'video',
                    label: isEn ? 'Video' : '视频',
                    state: capVideo,
                    set: setCapVideo,
                  },
                  {
                    key: 'tools',
                    label: isEn ? 'Tools' : '工具',
                    state: capTools,
                    set: setCapTools,
                  },
                  {
                    key: 'reasoning',
                    label: isEn ? 'Reasoning' : '深度思索',
                    state: capReasoning,
                    set: setCapReasoning,
                  },
                ] as const
              ).map((c) => (
                <button
                  key={c.key}
                  type="button"
                  onClick={() => c.set(!c.state)}
                  className="rounded-lg px-2.5 py-1 text-[11px] border-0 cursor-pointer"
                  style={{
                    background: c.state
                      ? 'var(--ailora-accent-ink)'
                      : 'var(--ailora-surface-elevated)',
                    color: c.state
                      ? 'var(--ailora-accent-seal-ink)'
                      : 'var(--ailora-text-secondary)',
                  }}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="text-[11px] border-0 bg-transparent p-0 cursor-pointer underline"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            {showAdvanced
              ? isEn
                ? 'Hide window limits'
                : '收起长度覆写'
              : isEn
                ? 'Override context / output limit'
                : '按需覆写上下文与单次回复长度'}
          </button>

          {showAdvanced ? (
            <div className="grid grid-cols-2 gap-2.5">
              <label className="block space-y-1">
                <span style={{ color: 'var(--ailora-text-muted)' }}>
                  {isEn ? 'Context window' : '上下文上限 (可选)'}
                </span>
                <input
                  type="number"
                  min={1024}
                  max={4000000}
                  value={ctxWindowInput}
                  onChange={(e) => setCtxWindowInput(e.target.value)}
                  placeholder={matchedSpec ? String(matchedSpec.contextWindow) : '128000'}
                  className="w-full rounded-xl px-2.5 py-1.5 text-xs border-0 outline-none"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                />
              </label>
              <label className="block space-y-1">
                <span style={{ color: 'var(--ailora-text-muted)' }}>
                  {isEn ? 'Max output' : '单次回复上限 (可选)'}
                </span>
                <input
                  type="number"
                  min={128}
                  max={4000000}
                  value={maxOutInput}
                  onChange={(e) => setMaxOutInput(e.target.value)}
                  placeholder={matchedSpec ? String(matchedSpec.maxOutputTokens) : '16384'}
                  className="w-full rounded-xl px-2.5 py-1.5 text-xs border-0 outline-none"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                />
              </label>
            </div>
          ) : null}

          {testNotice ? (
            <div
              className="rounded-xl px-3 py-2 text-[11px]"
              style={{
                background: 'var(--ailora-surface-elevated)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              {testNotice}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 pt-2">
          {onTestConnection ? (
            <button
              type="button"
              disabled={testing || !modelId.trim()}
              onClick={() => {
                setTesting(true);
                setTestNotice(null);
                void onTestConnection({
                  provider: providerKind,
                  api_protocol: apiProtocol,
                  model_id: modelId.trim(),
                  credential_handle: credentialHandle,
                  ...(apiKeyDraft?.trim() ? { api_key: apiKeyDraft.trim() } : {}),
                  ...(baseUrl?.trim() ? { base_url: baseUrl.trim() } : {}),
                  allow_private_host: allowPrivateHost,
                  reasoning_effort: reasoningEffort,
                })
                  .then((r) => {
                    setTestNotice(
                      r.ok
                        ? isEn
                          ? `Connected (${r.latency_ms ?? 0}ms)`
                          : `连通正常（${r.latency_ms ?? 0}ms）`
                        : (r.message ?? (isEn ? 'Failed' : '连接未通')),
                    );
                  })
                  .catch((err) => {
                    setTestNotice(err instanceof Error ? err.message : 'Test failed');
                  })
                  .finally(() => setTesting(false));
              }}
              className="rounded-xl px-3 py-2 text-xs border-0 cursor-pointer disabled:opacity-50 inline-flex items-center gap-1.5"
              style={{
                background: 'var(--ailora-surface-elevated)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              {testing ? <Loader2 size={13} className="animate-spin" /> : null}
              <span>{isEn ? 'Test connection' : '测试连通'}</span>
            </button>
          ) : (
            <span />
          )}

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl px-3.5 py-2 text-xs border-0 cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={!modelId.trim()}
              className="rounded-xl px-4 py-2 text-xs font-medium border-0 cursor-pointer inline-flex items-center gap-1 disabled:opacity-50"
              style={{
                background: 'var(--ailora-accent-ink)',
                color: 'var(--ailora-accent-seal-ink)',
              }}
            >
              <Check size={13} />
              <span>{isEn ? 'Save' : '确定'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

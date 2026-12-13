import { useState } from 'react';
import type { LocaleCode, ProviderKind } from '../lib/types.js';

export interface ModelPreset {
  readonly id: string;
  readonly label: string;
  readonly provider: ProviderKind;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly allowPrivateHost?: boolean | undefined;
  readonly needsKey: boolean;
}

export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    provider: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/anthropic',
    defaultModel: 'deepseek-flash',
    needsKey: true,
  },
  {
    id: 'bigmodel',
    label: '智谱 GLM',
    provider: 'openai_compatible',
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    defaultModel: 'GLM-5.4',
    needsKey: true,
  },
  {
    id: 'kimi',
    label: 'Kimi',
    provider: 'openai_compatible',
    baseUrl: 'https://api.moonshot.cn/anthropic',
    defaultModel: 'kimi-k3',
    needsKey: true,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    baseUrl: '',
    defaultModel: 'gpt-5.6',
    needsKey: true,
  },
  {
    id: 'anthropic',
    label: 'Claude',
    provider: 'anthropic',
    baseUrl: '',
    defaultModel: 'claude-sonnet-5-5',
    needsKey: true,
  },
  {
    id: 'google',
    label: 'Gemini',
    provider: 'google',
    baseUrl: '',
    defaultModel: 'gemini-4-neon',
    needsKey: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    provider: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-5.5',
    needsKey: true,
  },
  {
    id: 'ollama',
    label: 'Ollama 本地',
    provider: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3.8-flash',
    allowPrivateHost: true,
    needsKey: false,
  },
  {
    id: 'custom',
    label: '自定义提供商',
    provider: 'openai_compatible',
    baseUrl: '',
    defaultModel: '',
    needsKey: true,
  },
];

export interface OnboardingHeroProps {
  readonly locale: LocaleCode;
  readonly canBootstrap: boolean;
  readonly prefillInviteId?: string | undefined;
  readonly prefillSecret?: string | undefined;
  readonly errorText: string | null;
  readonly onBootstrapComplete: (input: {
    companionName: string;
    deviceName: string;
  }) => Promise<boolean>;
  readonly onRedeemInvite: (
    inviteId: string,
    secret: string,
    deviceName: string,
  ) => Promise<boolean>;
  readonly onQuickModelSetup?: (input: {
    provider: ProviderKind;
    api_key?: string | undefined;
    model_id: string;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
  }) => Promise<void>;
  readonly onEnterDeskAfterModel?: () => void;
}

export function OnboardingHero({
  locale,
  canBootstrap,
  prefillInviteId = '',
  prefillSecret = '',
  errorText,
  onBootstrapComplete,
  onRedeemInvite,
  onQuickModelSetup,
  onEnterDeskAfterModel,
}: OnboardingHeroProps) {
  const defaultDeviceLabel =
    typeof window !== 'undefined' && window.innerWidth < 768 ? '手机随身' : '桌前电脑';

  const [step, setStep] = useState<'hero' | 'model'>('hero');
  const [companionName, setCompanionName] = useState('Ailora');
  const [deviceName, setDeviceName] = useState(defaultDeviceLabel);
  const [showInviteForm, setShowInviteForm] = useState(
    Boolean(prefillInviteId && prefillSecret) || !canBootstrap,
  );
  const [inviteId, setInviteId] = useState(prefillInviteId);
  const [secret, setSecret] = useState(prefillSecret);
  const [busy, setBusy] = useState(false);

  // Optional step-2 model quick preset
  const [selectedPreset, setSelectedPreset] = useState<string>('deepseek');
  const [modelId, setModelId] = useState('deepseek-flash');
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com/anthropic');
  const [apiKey, setApiKey] = useState('');
  const [modelNotice, setModelNotice] = useState<string | null>(null);

  const activePreset = MODEL_PRESETS.find((p) => p.id === selectedPreset) ?? MODEL_PRESETS[0]!;

  const handleSelectPreset = (preset: ModelPreset) => {
    setSelectedPreset(preset.id);
    setModelId(preset.defaultModel);
    setBaseUrl(preset.baseUrl);
    setModelNotice(null);
  };

  const handleStart = async () => {
    setBusy(true);
    try {
      const ok = await onBootstrapComplete({
        companionName: companionName.trim() || 'Ailora',
        deviceName: deviceName.trim() || defaultDeviceLabel,
      });
      if (ok && onQuickModelSetup) {
        setStep('model');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteId.trim() || !secret.trim()) return;
    setBusy(true);
    try {
      await onRedeemInvite(inviteId.trim(), secret.trim(), deviceName.trim() || defaultDeviceLabel);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveModelStep = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onQuickModelSetup || !modelId.trim()) return;
    setBusy(true);
    setModelNotice(null);
    try {
      await onQuickModelSetup({
        provider: activePreset.provider,
        api_key: apiKey.trim() || undefined,
        model_id: modelId.trim(),
        base_url: baseUrl.trim() || undefined,
        allow_private_host: activePreset.allowPrivateHost,
      });
      onEnterDeskAfterModel?.();
    } catch (err) {
      setModelNotice(err instanceof Error ? err.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const keyPlaceholder =
    activePreset.provider === 'anthropic'
      ? 'sk-ant-...'
      : activePreset.provider === 'google'
        ? 'AIza...'
        : 'sk-...';

  return (
    <main className="h-full w-full flex items-center justify-center p-5 overflow-y-auto ailora-scroll">
      <div
        className="w-full max-w-[460px] rounded-3xl p-7 sm:p-8 space-y-6"
        style={{
          background: 'var(--ailora-surface-paper)',
          border: '1px solid var(--ailora-border-subtle)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.08)',
        }}
      >
        {step === 'hero' ? (
          <>
            <div className="flex flex-col items-center text-center space-y-4">
              <div
                className="relative h-24 w-24 rounded-2xl overflow-hidden"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                <img
                  src="/assets/companion/ailora-idle-poster.jpg"
                  alt="Ailora"
                  width={96}
                  height={96}
                  className="companion-portrait-media h-full w-full object-cover"
                />
              </div>
              <div className="space-y-2">
                <h1 className="ailora-serif text-2xl font-medium m-0">
                  {prefillInviteId
                    ? locale === 'en-US'
                      ? 'Welcome to your desk'
                      : '扫码成功 · 准备坐到桌前'
                    : canBootstrap
                      ? locale === 'en-US'
                        ? 'Hello, I am here whenever you are ready.'
                        : '你好，我安安静静在这里了。'
                      : locale === 'en-US'
                        ? 'Connect another device'
                        : '接入一台新设备'}
                </h1>
                <p
                  className="ailora-serif text-sm m-0 leading-relaxed"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  {locale === 'en-US'
                    ? 'Your letters, companionships, and memories stay softly inside your own space.'
                    : '所有对话、手稿与记忆都只留在你自己的设备里。'}
                </p>
              </div>
            </div>

            {errorText ? (
              <div
                role="alert"
                className="rounded-2xl px-4 py-3 text-xs"
                style={{
                  background: 'rgba(179, 69, 59, 0.1)',
                  color: 'var(--ailora-accent-danger)',
                }}
              >
                {errorText}
              </div>
            ) : null}

            {canBootstrap && !showInviteForm ? (
              <div className="space-y-4">
                <label
                  className="block space-y-1.5 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <span>
                    {locale === 'en-US' ? 'What would you like to call me?' : '你想怎么称呼我？'}
                  </span>
                  <input
                    type="text"
                    value={companionName}
                    onChange={(e) => setCompanionName(e.target.value)}
                    placeholder="Ailora"
                    className="w-full rounded-2xl px-3.5 py-2.5 text-sm ailora-serif"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </label>

                <label
                  className="block space-y-1.5 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <span>{locale === 'en-US' ? 'Device name' : '给这台设备起个名字'}</span>
                  <input
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    className="w-full rounded-2xl px-3.5 py-2.5 text-sm"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </label>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStart()}
                  className="ailora-hit w-full rounded-2xl py-3 text-sm font-medium border-0 cursor-pointer transition-transform active:scale-[0.98] disabled:opacity-50"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  {locale === 'en-US' ? 'Sit down together' : '开始同桌'}
                </button>

                <button
                  type="button"
                  onClick={() => setShowInviteForm(true)}
                  className="w-full text-center py-1 text-xs border-0 bg-transparent cursor-pointer"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {locale === 'en-US' ? 'Already set up? Pair with code' : '已有设备？用配对码接入'}
                </button>
              </div>
            ) : (
              <form onSubmit={(e) => void handleRedeem(e)} className="space-y-3.5">
                <label
                  className="block space-y-1 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <span>{locale === 'en-US' ? 'This device' : '这台设备名称'}</span>
                  <input
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    className="w-full rounded-2xl px-3.5 py-2.5 text-sm"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </label>

                <label
                  className="block space-y-1 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <span>{locale === 'en-US' ? 'Pairing ID' : '配对编号'}</span>
                  <input
                    type="text"
                    value={inviteId}
                    onChange={(e) => setInviteId(e.target.value)}
                    placeholder="inv_..."
                    className="w-full rounded-2xl px-3.5 py-2.5 text-sm ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </label>

                <label
                  className="block space-y-1 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <span>{locale === 'en-US' ? 'One-time secret' : '一次性口令'}</span>
                  <input
                    type="password"
                    name="ailora-onboarding-invite-secret"
                    autoComplete="new-password"
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    className="w-full rounded-2xl px-3.5 py-2.5 text-sm ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </label>

                <button
                  type="submit"
                  disabled={busy || !inviteId.trim() || !secret.trim()}
                  className="ailora-hit w-full rounded-2xl py-3 text-sm font-medium border-0 cursor-pointer disabled:cursor-default transition-colors"
                  style={{
                    background:
                      busy || !inviteId.trim() || !secret.trim()
                        ? 'var(--ailora-surface-subtle)'
                        : 'var(--ailora-accent-seal)',
                    color:
                      busy || !inviteId.trim() || !secret.trim()
                        ? 'var(--ailora-text-muted)'
                        : 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  {locale === 'en-US' ? 'Confirm Pairing' : '确认接入'}
                </button>

                {canBootstrap ? (
                  <button
                    type="button"
                    onClick={() => setShowInviteForm(false)}
                    className="w-full text-center py-1 text-xs border-0 bg-transparent cursor-pointer"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US' ? 'Back to first-time welcome' : '返回首次开启'}
                  </button>
                ) : null}
              </form>
            )}
          </>
        ) : (
          /* Optional Step 2: 1-Click Model Preset */
          <form onSubmit={(e) => void handleSaveModelStep(e)} className="space-y-4">
            <div className="space-y-1.5 text-center">
              <h2 className="ailora-serif text-xl font-medium m-0">
                {locale === 'en-US' ? 'Choose a model to talk with' : '挑一个趁手的大模型'}
              </h2>
              <p className="text-xs m-0" style={{ color: 'var(--ailora-text-secondary)' }}>
                {locale === 'en-US'
                  ? 'Fill in your key to start right away, or skip for later.'
                  : '选好常用服务填上密钥就能开口聊，也可以先跳过去。'}
              </p>
            </div>

            <div className="flex flex-wrap gap-1.5 justify-center">
              {MODEL_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSelectPreset(p)}
                  className="rounded-xl px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors"
                  style={{
                    background:
                      selectedPreset === p.id
                        ? 'var(--ailora-surface-subtle)'
                        : 'var(--ailora-surface-elevated)',
                    color: 'var(--ailora-text-primary)',
                    border:
                      selectedPreset === p.id
                        ? '1.5px solid var(--ailora-accent-seal)'
                        : '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {modelNotice ? (
              <div
                className="rounded-xl px-3 py-2 text-xs"
                style={{
                  background: 'rgba(179, 69, 59, 0.1)',
                  color: 'var(--ailora-accent-danger)',
                }}
              >
                {modelNotice}
              </div>
            ) : null}

            <div className="space-y-3">
              {activePreset.needsKey ? (
                <label
                  className="block space-y-1 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <span>API 密钥</span>
                  <input
                    type="password"
                    name="ailora-onboarding-api-key"
                    autoComplete="new-password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={keyPlaceholder}
                    className="w-full rounded-2xl px-3.5 py-2.5 text-xs ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </label>
              ) : null}

              <label
                className="block space-y-1 text-xs"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                <span>模型名称</span>
                <input
                  type="text"
                  value={modelId}
                  onChange={(e) => setModelId(e.target.value)}
                  className="w-full rounded-2xl px-3.5 py-2.5 text-xs ailora-mono"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-strong)',
                    color: 'var(--ailora-text-primary)',
                  }}
                />
              </label>

              {activePreset.provider === 'openai_compatible' ? (
                <label
                  className="block space-y-1 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <span>接口地址</span>
                  <input
                    type="url"
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://api.example.com/v1"
                    className="w-full rounded-2xl px-3.5 py-2.5 text-xs ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </label>
              ) : null}
            </div>

            <div className="space-y-2 pt-1">
              <button
                type="submit"
                disabled={busy || !modelId.trim() || (activePreset.needsKey && !apiKey.trim())}
                className="ailora-hit w-full rounded-2xl py-2.5 text-sm font-medium border-0 cursor-pointer disabled:cursor-default transition-colors"
                style={{
                  background:
                    busy || !modelId.trim() || (activePreset.needsKey && !apiKey.trim())
                      ? 'var(--ailora-surface-subtle)'
                      : 'var(--ailora-accent-seal)',
                  color:
                    busy || !modelId.trim() || (activePreset.needsKey && !apiKey.trim())
                      ? 'var(--ailora-text-muted)'
                      : 'var(--ailora-accent-seal-ink)',
                }}
              >
                {locale === 'en-US' ? 'Save & Enter Desk' : '填好了，走进桌前'}
              </button>
              <button
                type="button"
                onClick={() => onEnterDeskAfterModel?.()}
                className="w-full text-center py-2 text-xs border-0 bg-transparent cursor-pointer"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {locale === 'en-US' ? 'Skip for now' : '稍后再配，先看看'}
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}

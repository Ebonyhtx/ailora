import { useEffect, useState } from 'react';
import {
  CheckCircle,
  CircleNotch as Loader2,
  DeviceMobile,
  Key,
  LinkSimple,
  Monitor,
  ShieldCheck,
} from '@phosphor-icons/react';
import type { LocaleCode, ProviderKind } from '../lib/types.js';
import { Field, FieldLabel } from './ui/Field.js';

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

function parsePairingLink(raw: string): { inviteId: string; secret: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const extract = (params: URLSearchParams) => {
    const inviteId = params.get('pair') ?? params.get('pair_id') ?? params.get('invite_id') ?? '';
    const secret =
      params.get('secret') ?? params.get('pair_secret') ?? params.get('one_time_secret') ?? '';
    return { inviteId: inviteId.trim(), secret: secret.trim() };
  };
  try {
    const url = new URL(trimmed);
    const fromQuery = extract(url.searchParams);
    if (fromQuery.inviteId && fromQuery.secret) return fromQuery;
    const hash = url.hash.replace(/^#/, '');
    if (hash) {
      const fromHash = extract(new URLSearchParams(hash));
      if (fromHash.inviteId && fromHash.secret) return fromHash;
    }
  } catch {
    // Also accept a bare query fragment pasted from the address bar.
    const fragment = trimmed.replace(/^[?#]/, '');
    if (fragment.includes('=')) {
      const fromFragment = extract(new URLSearchParams(fragment));
      if (fromFragment.inviteId && fromFragment.secret) return fromFragment;
    }
  }
  return null;
}

function detectPresetIdFromKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^sk-ant-/i.test(trimmed)) return 'anthropic';
  if (/^sk-proj-/i.test(trimmed)) return 'openai';
  if (/^AIza/.test(trimmed)) return 'google';
  if (/^sk-or-/i.test(trimmed)) return 'openrouter';
  return null;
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
  const isEn = locale === 'en-US';
  const defaultDeviceLabel =
    typeof window !== 'undefined' && window.innerWidth < 768
      ? isEn
        ? 'Phone'
        : '手机随身'
      : isEn
        ? 'Desk computer'
        : '桌前电脑';

  const [step, setStep] = useState<'hero' | 'model'>('hero');
  const [companionName, setCompanionName] = useState('Ailora');
  const [deviceName, setDeviceName] = useState(defaultDeviceLabel);
  const [inviteId, setInviteId] = useState(prefillInviteId);
  const [secret, setSecret] = useState(prefillSecret);
  const [showInviteForm, setShowInviteForm] = useState(
    Boolean(prefillInviteId && prefillSecret) || !canBootstrap,
  );
  const [manualPairOpen, setManualPairOpen] = useState(!(prefillInviteId && prefillSecret));
  const [pairLinkInput, setPairLinkInput] = useState('');
  const [pairLinkNotice, setPairLinkNotice] = useState<string | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);

  // Optional step-2 model quick preset
  const [selectedPreset, setSelectedPreset] = useState<string>('deepseek');
  const [modelId, setModelId] = useState('deepseek-flash');
  const [baseUrl, setBaseUrl] = useState('https://api.deepseek.com/anthropic');
  const [apiKey, setApiKey] = useState('');
  const [modelNotice, setModelNotice] = useState<string | null>(null);
  const [showModelAdvanced, setShowModelAdvanced] = useState(false);

  const hasLinkedPrefill = Boolean(prefillInviteId && prefillSecret);
  const activePreset = MODEL_PRESETS.find((p) => p.id === selectedPreset) ?? MODEL_PRESETS[0]!;

  useEffect(() => {
    if (!prefillInviteId || !prefillSecret) return;
    setInviteId(prefillInviteId);
    setSecret(prefillSecret);
    setShowInviteForm(true);
    setManualPairOpen(false);
    setPairLinkNotice(null);
  }, [prefillInviteId, prefillSecret]);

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

  const handleReadPairLink = () => {
    const parsed = parsePairingLink(pairLinkInput);
    if (!parsed) {
      setPairLinkNotice(
        isEn
          ? 'That does not look like a complete pairing link. Make sure it includes both the pairing ID and secret.'
          : '没有识别到完整的配对链接，请确认链接里同时带有配对编号和一次性口令。',
      );
      return;
    }
    setInviteId(parsed.inviteId);
    setSecret(parsed.secret);
    setPairLinkNotice(
      isEn
        ? 'Pairing details filled in. Tap “Confirm Pairing” below.'
        : '已从链接读入配对编号与口令，点下方「确认接入」即可。',
    );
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
      setModelNotice(err instanceof Error ? err.message : isEn ? 'Save failed' : '保存失败');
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
  const maskedInviteId =
    inviteId.length <= 12 ? inviteId : `${inviteId.slice(0, 6)}…${inviteId.slice(-4)}`;

  return (
    <main className="onboarding-page">
      <div className="onboarding-shell">
        <div className="onboarding-brand">
          <span className="settings-seal" aria-hidden="true">
            笺
          </span>
          <span className="onboarding-brand-name">Ailora</span>
          <span className="onboarding-brand-sub">
            {isEn ? 'Private desk companion' : '只属于你的案头伙伴'}
          </span>
        </div>

        {step === 'hero' ? (
          <div className="onboarding-card">
            <div className="onboarding-hero-head">
              <div className="onboarding-portrait">
                <img
                  src="/assets/companion/ailora-idle-poster.jpg"
                  alt="Ailora"
                  width={84}
                  height={84}
                  decoding="async"
                  className="companion-portrait-media h-full w-full object-cover"
                />
              </div>
              <div className="min-w-0">
                <div className="onboarding-eyebrow">
                  {prefillInviteId && prefillSecret
                    ? isEn
                      ? 'PAIRING LINK READY'
                      : '配对链接已识别'
                    : canBootstrap && !showInviteForm
                      ? isEn
                        ? 'FIRST MEETING · STEP 1 OF 2'
                        : '初次开启 · 第 1 步 / 共 2 步'
                      : isEn
                        ? 'ADD A DEVICE'
                        : '接入新设备'}
                </div>
                <h1 className="onboarding-title">
                  {prefillInviteId && prefillSecret
                    ? isEn
                      ? 'Bring this device to your desk'
                      : '把这台设备接到桌前'
                    : canBootstrap && !showInviteForm
                      ? isEn
                        ? 'Hello, I am here whenever you are ready.'
                        : '你好，我安安静静在这里了。'
                      : isEn
                        ? 'Connect another device'
                        : '接入一台新设备'}
                </h1>
                <p className="onboarding-lead">
                  {prefillInviteId && prefillSecret
                    ? isEn
                      ? 'The pairing details came with your link. Just name this device and step in.'
                      : '配对信息已经随链接带好，给这台设备起个名字，点一下就能坐回桌前。'
                    : canBootstrap && !showInviteForm
                      ? isEn
                        ? 'Name your companion and this device, then pick a model to start. Everything stays on your own device.'
                        : '先给伙伴和这台设备起个名字，再挑一个模型就能开始。一切都只留在这台设备里。'
                      : isEn
                        ? 'Open Settings → Devices & Backup → Pairing on the device where Ailora already lives, then scan or paste the pairing link here.'
                        : '先在已有 Ailora 的设备上打开「设置 → 设备与备份 → 配对一台新设备」，再扫描二维码或把配对链接粘贴到下面。'}
                </p>
              </div>
            </div>

            {errorText ? (
              <div role="alert" className="onboarding-alert">
                {errorText}
              </div>
            ) : null}

            {canBootstrap && !showInviteForm ? (
              <>
                <div className="onboarding-steps" aria-hidden="true">
                  <span className="onboarding-step-chip" data-active="true">
                    <span>1</span>
                    {isEn ? 'Name & device' : '起名与设备'}
                  </span>
                  <span className="onboarding-step-sep" />
                  <span className="onboarding-step-chip" data-active="false">
                    <span>2</span>
                    {isEn ? 'Pick a model' : '选择模型'}
                  </span>
                </div>

                <div className="onboarding-form-grid">
                  <Field className="onboarding-field">
                    <FieldLabel htmlFor="ailora-onboarding-companion-name">
                      {isEn ? 'What would you like to call me?' : '你想怎么称呼我？'}
                    </FieldLabel>
                    <input
                      id="ailora-onboarding-companion-name"
                      type="text"
                      value={companionName}
                      onChange={(e) => setCompanionName(e.target.value)}
                      placeholder="Ailora"
                      className="ailora-field onboarding-serif-input"
                    />
                  </Field>

                  <Field className="onboarding-field">
                    <FieldLabel htmlFor="ailora-onboarding-device-name">
                      {isEn ? 'Name this device' : '给这台设备起个名字'}
                    </FieldLabel>
                    <input
                      id="ailora-onboarding-device-name"
                      type="text"
                      value={deviceName}
                      onChange={(e) => setDeviceName(e.target.value)}
                      placeholder={defaultDeviceLabel}
                      className="ailora-field"
                    />
                  </Field>
                </div>

                <button
                  type="button"
                  disabled={busy}
                  aria-busy={busy}
                  onClick={() => void handleStart()}
                  className="onboarding-primary-btn"
                >
                  {busy ? (
                    <Loader2
                      size={18}
                      aria-hidden="true"
                      className="animate-spin motion-reduce:animate-none"
                    />
                  ) : null}
                  {isEn ? 'Sit down together' : '开始同桌'}
                </button>

                <div className="onboarding-trust-row">
                  <span>
                    <ShieldCheck size={16} aria-hidden="true" />
                    {isEn ? 'Local-first · no telemetry' : '本地优先 · 无遥测上报'}
                  </span>
                  <span>
                    <DeviceMobile size={16} aria-hidden="true" />
                    {isEn ? 'Add phones later in Settings' : '之后可在设置里添加手机或电脑'}
                  </span>
                  <span>
                    <Key size={16} aria-hidden="true" />
                    {isEn ? 'Keys stay encrypted' : '密钥加密保存'}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setShowInviteForm(true);
                    setManualPairOpen(true);
                  }}
                  className="onboarding-secondary-link"
                >
                  {isEn
                    ? 'Already have Ailora on another device? Pair with a link or code'
                    : '已有 Ailora 在别的设备上？用配对链接或配对码接入'}
                </button>
              </>
            ) : (
              <form onSubmit={(e) => void handleRedeem(e)} className="onboarding-pair-form">
                <label className="onboarding-field">
                  <span>{isEn ? 'Name this device' : '这台设备叫什么'}</span>
                  <input
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    placeholder={defaultDeviceLabel}
                    className="ailora-field"
                  />
                </label>

                {hasLinkedPrefill && !manualPairOpen ? (
                  <div className="onboarding-pair-summary">
                    <span className="onboarding-pair-check" aria-hidden="true">
                      <CheckCircle size={18} weight="fill" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="onboarding-pair-summary-title">
                        {isEn
                          ? 'Pairing details loaded from the link'
                          : '已从链接读取配对编号与口令'}
                      </div>
                      <div className="onboarding-pair-summary-meta">
                        <code title={inviteId}>{maskedInviteId}</code>
                        <span>{isEn ? 'Secret filled automatically' : '一次性口令已自动填入'}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setManualPairOpen(true)}
                      className="settings-link-btn"
                    >
                      {isEn ? 'Edit' : '修改'}
                    </button>
                  </div>
                ) : (
                  <>
                    {!hasLinkedPrefill ? (
                      <div className="onboarding-paste-link">
                        <label className="onboarding-field">
                          <span>
                            <LinkSimple size={16} aria-hidden="true" />
                            {isEn
                              ? 'Paste the pairing link from the other device'
                              : '粘贴另一台设备生成的配对链接（最省事）'}
                          </span>
                          <div className="onboarding-link-row">
                            <input
                              type="text"
                              value={pairLinkInput}
                              onChange={(e) => {
                                setPairLinkInput(e.target.value);
                                setPairLinkNotice(null);
                              }}
                              placeholder="http://.../?pair=...&secret=..."
                              className="ailora-field flex-1 min-w-0"
                            />
                            <button
                              type="button"
                              onClick={handleReadPairLink}
                              className="settings-btn settings-btn-quiet settings-btn-small"
                            >
                              {isEn ? 'Fill' : '识别填入'}
                            </button>
                          </div>
                        </label>
                        {pairLinkNotice ? (
                          <div className="onboarding-inline-note">{pairLinkNotice}</div>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="onboarding-manual-divider">
                      <span>
                        {isEn ? 'Or enter the pairing code manually' : '或手动填写配对编号与口令'}
                      </span>
                    </div>

                    <div className="onboarding-form-grid">
                      <label className="onboarding-field">
                        <span>{isEn ? 'Pairing ID' : '配对编号'}</span>
                        <input
                          type="text"
                          value={inviteId}
                          onChange={(e) => setInviteId(e.target.value)}
                          placeholder="inv_..."
                          className="ailora-field ailora-mono"
                        />
                      </label>
                      <label className="onboarding-field">
                        <span>
                          {isEn ? 'One-time secret' : '一次性口令'}
                          <button
                            type="button"
                            onClick={() => setShowSecret((v) => !v)}
                            className="onboarding-inline-toggle"
                          >
                            {showSecret ? (isEn ? 'Hide' : '隐藏') : isEn ? 'Show' : '显示'}
                          </button>
                        </span>
                        <input
                          type={showSecret ? 'text' : 'password'}
                          name="ailora-onboarding-invite-secret"
                          autoComplete="new-password"
                          value={secret}
                          onChange={(e) => setSecret(e.target.value)}
                          placeholder={isEn ? 'Paste one-time secret' : '粘贴一次性口令'}
                          className="ailora-field ailora-mono"
                        />
                      </label>
                    </div>
                    {hasLinkedPrefill ? (
                      <button
                        type="button"
                        onClick={() => setManualPairOpen(false)}
                        className="settings-link-btn"
                      >
                        {isEn ? 'Use the pair details from the link' : '改用链接里的配对信息'}
                      </button>
                    ) : null}
                  </>
                )}

                <button
                  type="submit"
                  disabled={busy || !inviteId.trim() || !secret.trim()}
                  aria-busy={busy}
                  className="onboarding-primary-btn"
                >
                  {busy ? (
                    <Loader2
                      size={18}
                      aria-hidden="true"
                      className="animate-spin motion-reduce:animate-none"
                    />
                  ) : null}
                  {isEn ? 'Confirm Pairing' : '确认接入'}
                </button>

                {canBootstrap ? (
                  <button
                    type="button"
                    onClick={() => setShowInviteForm(false)}
                    className="onboarding-secondary-link"
                  >
                    {isEn ? 'Back to first-time welcome' : '返回首次开启'}
                  </button>
                ) : null}
              </form>
            )}
          </div>
        ) : (
          /* Optional Step 2: 1-Click Model Preset */
          <form onSubmit={(e) => void handleSaveModelStep(e)} className="onboarding-card">
            <div className="onboarding-model-head">
              <div className="onboarding-eyebrow">
                {isEn ? 'FIRST MEETING · STEP 2 OF 2' : '初次开启 · 第 2 步 / 共 2 步'}
              </div>
              <h2 className="onboarding-title">
                {isEn ? 'Choose a model to talk with' : '挑一个趁手的大模型'}
              </h2>
              <p className="onboarding-lead">
                {isEn
                  ? 'Pick a service and paste your key to begin — or skip and finish later in Settings → Models.'
                  : '选一个常用服务，粘贴密钥就能开始；也可以先跳过，之后在「设置 → 模型」里补齐。'}
              </p>
            </div>

            <div
              className="onboarding-preset-grid"
              role="group"
              aria-label={isEn ? 'Model providers' : '模型服务'}
            >
              {MODEL_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={selectedPreset === p.id}
                  onClick={() => handleSelectPreset(p)}
                  className="onboarding-preset-btn"
                >
                  {p.label}
                </button>
              ))}
            </div>

            {modelNotice ? (
              <div role="alert" className="onboarding-alert">
                {modelNotice}
              </div>
            ) : null}

            <div className="onboarding-form-grid">
              {activePreset.needsKey ? (
                <label className="onboarding-field onboarding-field-wide">
                  <span>{isEn ? 'Paste API key' : '粘贴 API 密钥'}</span>
                  <input
                    type="password"
                    name="ailora-onboarding-api-key"
                    autoComplete="new-password"
                    value={apiKey}
                    onChange={(e) => {
                      const next = e.target.value;
                      setApiKey(next);
                      const detected = detectPresetIdFromKey(next);
                      if (detected && detected !== selectedPreset) {
                        const preset = MODEL_PRESETS.find((p) => p.id === detected);
                        if (preset) handleSelectPreset(preset);
                      }
                    }}
                    placeholder={keyPlaceholder}
                    className="ailora-field ailora-mono"
                  />
                </label>
              ) : null}
            </div>

            <div className="onboarding-model-advanced">
              <button
                type="button"
                aria-expanded={showModelAdvanced}
                onClick={() => setShowModelAdvanced((v) => !v)}
                className="onboarding-secondary-link"
              >
                {isEn ? 'More options (model & endpoint)' : '更多设置（模型与接口）'}
              </button>
              {showModelAdvanced || selectedPreset === 'custom' ? (
                <div className="onboarding-form-grid pt-2">
                  <label className="onboarding-field">
                    <span>{isEn ? 'Model name' : '模型名称'}</span>
                    <input
                      type="text"
                      value={modelId}
                      onChange={(e) => setModelId(e.target.value)}
                      className="ailora-field ailora-mono"
                    />
                  </label>

                  {activePreset.provider === 'openai_compatible' ? (
                    <label className="onboarding-field onboarding-field-wide">
                      <span>{isEn ? 'Endpoint URL' : '接口地址'}</span>
                      <input
                        type="url"
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                        placeholder="https://api.example.com/v1"
                        className="ailora-field ailora-mono"
                      />
                    </label>
                  ) : null}
                </div>
              ) : null}
            </div>

            {activePreset.needsKey ? (
              <div className="onboarding-hint-row">
                <Monitor size={16} aria-hidden="true" />
                <span>
                  {isEn
                    ? 'The key is encrypted on this device; its unlock key stays in your user config folder, not in the data folder.'
                    : '密钥加密保存在本机，解锁钥匙放在用户配置目录，不放在数据目录里。'}
                </span>
              </div>
            ) : null}

            <div className="onboarding-model-actions">
              <button
                type="submit"
                disabled={busy || !modelId.trim() || (activePreset.needsKey && !apiKey.trim())}
                aria-busy={busy}
                className="onboarding-primary-btn"
              >
                {busy ? (
                  <Loader2
                    size={18}
                    aria-hidden="true"
                    className="animate-spin motion-reduce:animate-none"
                  />
                ) : null}
                {isEn ? 'Save & Enter Desk' : '填好了，走进桌前'}
              </button>
              <button
                type="button"
                onClick={() => onEnterDeskAfterModel?.()}
                className="onboarding-secondary-link"
              >
                {isEn ? 'Skip for now' : '稍后再配，先看看'}
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}

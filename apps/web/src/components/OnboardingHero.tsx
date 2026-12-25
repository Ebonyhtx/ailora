import { useEffect, useState } from 'react';
import { LoaderCircle as Loader2, Smartphone as DeviceMobile, Monitor } from 'lucide-react';
import {
  AnimatedCircleCheck as CheckCircle,
  AnimatedKey as Key,
  AnimatedLink as LinkSimple,
  AnimatedShieldCheck as ShieldCheck,
} from './motion/icons/index.js';
import { getCopy } from '../lib/i18n.js';
import type { ApiProtocol, LocaleCode, ProviderKind } from '../lib/types.js';
import { ProviderLogo } from './ProviderLogo.js';
import { Field, FieldLabel } from './ui/Field.js';

export interface ModelPreset {
  readonly id: string;
  readonly provider: ProviderKind;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly allowPrivateHost?: boolean | undefined;
  readonly needsKey: boolean;
}

export const MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: 'deepseek',
    provider: 'openai_compatible',
    apiProtocol: 'anthropic_messages',
    baseUrl: 'https://api.deepseek.com/anthropic',
    defaultModel: 'deepseek-flash',
    needsKey: true,
  },
  {
    id: 'bigmodel',
    provider: 'openai_compatible',
    apiProtocol: 'anthropic_messages',
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    defaultModel: 'GLM-5.4',
    needsKey: true,
  },
  {
    id: 'kimi',
    provider: 'openai_compatible',
    apiProtocol: 'anthropic_messages',
    baseUrl: 'https://api.moonshot.cn/anthropic',
    defaultModel: 'kimi-k3',
    needsKey: true,
  },
  {
    id: 'openai',
    provider: 'openai',
    baseUrl: '',
    defaultModel: 'gpt-5.6',
    needsKey: true,
  },
  {
    id: 'anthropic',
    provider: 'anthropic',
    baseUrl: '',
    defaultModel: 'claude-sonnet-5-5',
    needsKey: true,
  },
  {
    id: 'google',
    provider: 'google',
    baseUrl: '',
    defaultModel: 'gemini-4-neon',
    needsKey: true,
  },
  {
    id: 'openrouter',
    provider: 'openai_compatible',
    apiProtocol: 'openai_chat',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-5.5',
    needsKey: true,
  },
  {
    id: 'ollama',
    provider: 'openai_compatible',
    apiProtocol: 'openai_chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3.8-flash',
    allowPrivateHost: true,
    needsKey: false,
  },
  {
    id: 'custom',
    provider: 'openai_compatible',
    baseUrl: '',
    defaultModel: '',
    needsKey: true,
  },
];

export interface OnboardingHeroProps {
  readonly locale: LocaleCode;
  readonly canBootstrap: boolean;
  readonly initialStep?: 'hero' | 'model' | undefined;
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
    api_protocol?: ApiProtocol | undefined;
    api_key?: string | undefined;
    model_id: string;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
  }) => Promise<void>;
  readonly onTestModelConnection?: (input: {
    provider: ProviderKind;
    api_protocol?: ApiProtocol | undefined;
    api_key?: string | undefined;
    model_id: string;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
  }) => Promise<{
    ok: boolean;
    latency_ms?: number | undefined;
    message?: string | undefined;
  }>;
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
  initialStep = 'hero',
  prefillInviteId = '',
  prefillSecret = '',
  errorText,
  onBootstrapComplete,
  onRedeemInvite,
  onQuickModelSetup,
  onTestModelConnection,
  onEnterDeskAfterModel,
}: OnboardingHeroProps) {
  const copy = getCopy(locale);
  const defaultDeviceLabel =
    typeof window !== 'undefined' && window.innerWidth < 768
      ? copy.chat.devicePhone
      : copy.chat.deviceDesktop;

  const [step, setStep] = useState<'hero' | 'model'>(initialStep);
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
  const [modelOkNotice, setModelOkNotice] = useState<string | null>(null);
  const [lastTestFailed, setLastTestFailed] = useState(false);
  const [testingModel, setTestingModel] = useState(false);
  const [showModelAdvanced, setShowModelAdvanced] = useState(false);

  const hasLinkedPrefill = Boolean(prefillInviteId && prefillSecret);
  const activePreset = MODEL_PRESETS.find((p) => p.id === selectedPreset) ?? MODEL_PRESETS[0]!;

  useEffect(() => {
    if (initialStep === 'model') setStep('model');
  }, [initialStep]);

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
    setModelOkNotice(null);
    setLastTestFailed(false);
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
      setPairLinkNotice(copy.chat.pairLinkInvalid);
      return;
    }
    setInviteId(parsed.inviteId);
    setSecret(parsed.secret);
    setPairLinkNotice(copy.chat.pairLinkFilled);
  };

  const buildModelDraft = () => {
    const trimmedBaseUrl = baseUrl.trim();
    const keepPresetProtocol =
      Boolean(activePreset.apiProtocol) && trimmedBaseUrl === activePreset.baseUrl;
    return {
      provider: activePreset.provider,
      ...(keepPresetProtocol && activePreset.apiProtocol
        ? { api_protocol: activePreset.apiProtocol }
        : {}),
      api_key: apiKey.trim() || undefined,
      model_id: modelId.trim(),
      base_url: trimmedBaseUrl || undefined,
      allow_private_host: activePreset.allowPrivateHost,
    };
  };

  const handleSaveModelStep = async (e: React.FormEvent, skipLiveTest = false) => {
    e.preventDefault();
    if (!onQuickModelSetup || !modelId.trim()) return;
    setBusy(true);
    setModelNotice(null);
    setModelOkNotice(null);
    const draft = buildModelDraft();
    try {
      if (onTestModelConnection && !skipLiveTest) {
        setTestingModel(true);
        const testResult = await onTestModelConnection(draft);
        setTestingModel(false);
        if (!testResult.ok) {
          setLastTestFailed(true);
          setModelNotice(testResult.message?.trim() || copy.chat.connectionFailed);
          return;
        }
        setLastTestFailed(false);
        setModelOkNotice(copy.chat.connectionOk(testResult.latency_ms));
      }
      await onQuickModelSetup(draft);
      onEnterDeskAfterModel?.();
    } catch (err) {
      setTestingModel(false);
      setModelOkNotice(null);
      setLastTestFailed(true);
      setModelNotice(err instanceof Error ? err.message : copy.chat.saveFailed);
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
  const activeTheme =
    typeof document !== 'undefined'
      ? (document.documentElement.dataset['theme'] ?? 'cotton-paper')
      : 'cotton-paper';
  const motionDisabled =
    typeof document !== 'undefined' &&
    (document.documentElement.dataset['motion'] === 'off' ||
      (typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches));
  const isDarkTheme = activeTheme === 'midnight-study' || activeTheme === 'ink-slate';
  const staticWordmarkSrc =
    activeTheme === 'celadon-mist'
      ? '/assets/brand/ailora-wordmark-celadon.webp'
      : activeTheme === 'midnight-study'
        ? '/assets/brand/ailora-wordmark-midnight.webp'
        : activeTheme === 'ink-slate'
          ? '/assets/brand/ailora-wordmark-slate.webp'
          : '/assets/brand/ailora-wordmark-cotton.webp';

  return (
    <main className="onboarding-page">
      <div className="onboarding-shell">
        <div className="onboarding-brand">
          <span className="settings-seal" aria-hidden="true">
            {copy.chapterSeal}
          </span>
          <span className="onboarding-brand-name">Ailora</span>
          <span className="onboarding-brand-sub">{copy.chat.brandSub}</span>
        </div>

        {step === 'hero' ? (
          <div className="onboarding-card">
            <div
              className="mb-4 overflow-hidden rounded-2xl"
              style={{
                aspectRatio: '16 / 9',
                maxHeight: '168px',
                width: '100%',
                marginInline: 'auto',
                background: isDarkTheme ? 'transparent' : '#faf7ef',
              }}
              aria-hidden="true"
            >
              {motionDisabled || isDarkTheme ? (
                <img
                  src={staticWordmarkSrc}
                  alt=""
                  decoding="async"
                  className="h-full w-full object-contain"
                />
              ) : (
                <video
                  src="/assets/companion/ailora-splash-morph-wide.mp4"
                  poster="/assets/brand/ailora-wordmark-cotton.webp"
                  autoPlay
                  muted
                  playsInline
                  preload="metadata"
                  className="h-full w-full object-cover"
                  style={{ mixBlendMode: 'multiply' }}
                />
              )}
            </div>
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
                    ? copy.chat.eyebrowPairingReady
                    : canBootstrap && !showInviteForm
                      ? copy.chat.eyebrowFirstStep
                      : copy.chat.eyebrowAddDevice}
                </div>
                <h1 className="onboarding-title">
                  {prefillInviteId && prefillSecret
                    ? copy.chat.titlePairingPrefill
                    : canBootstrap && !showInviteForm
                      ? copy.chat.titleWelcome
                      : copy.chat.titleConnectDevice}
                </h1>
                <p className="onboarding-lead">
                  {prefillInviteId && prefillSecret
                    ? copy.chat.leadPairingPrefill
                    : canBootstrap && !showInviteForm
                      ? copy.onboardingHeroLead
                      : copy.chat.leadAddDevice}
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
                    {copy.chat.stepNameDevice}
                  </span>
                  <span className="onboarding-step-sep" />
                  <span className="onboarding-step-chip" data-active="false">
                    <span>2</span>
                    {copy.chat.stepPickModel}
                  </span>
                </div>

                <div className="onboarding-form-grid">
                  <Field className="onboarding-field">
                    <FieldLabel htmlFor="ailora-onboarding-companion-name">
                      {copy.chat.fieldCompanionName}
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
                      {copy.chat.fieldDeviceName}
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
                  {copy.chat.startTogether}
                </button>

                <div className="onboarding-trust-row">
                  <span>
                    <ShieldCheck size={16} aria-hidden="true" />
                    {copy.chat.trustLocal}
                  </span>
                  <span>
                    <DeviceMobile size={16} aria-hidden="true" />
                    {copy.chat.trustAddDevices}
                  </span>
                  <span>
                    <Key size={16} aria-hidden="true" />
                    {copy.chat.trustKeysEncrypted}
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
                  {copy.chat.pairExistingLink}
                </button>
              </>
            ) : (
              <form onSubmit={(e) => void handleRedeem(e)} className="onboarding-pair-form">
                <label className="onboarding-field">
                  <span>{copy.chat.fieldDeviceNamePair}</span>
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
                      <div className="onboarding-pair-summary-title">{copy.chat.pairLoaded}</div>
                      <div className="onboarding-pair-summary-meta">
                        <code title={inviteId}>{maskedInviteId}</code>
                        <span>{copy.chat.secretFilled}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setManualPairOpen(true)}
                      className="settings-link-btn"
                    >
                      {copy.editAction}
                    </button>
                  </div>
                ) : (
                  <>
                    {!hasLinkedPrefill ? (
                      <div className="onboarding-paste-link">
                        <label className="onboarding-field">
                          <span>
                            <LinkSimple size={16} aria-hidden="true" />
                            {copy.chat.pasteLinkLabel}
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
                              {copy.chat.fillBtn}
                            </button>
                          </div>
                        </label>
                        {pairLinkNotice ? (
                          <div className="onboarding-inline-note">{pairLinkNotice}</div>
                        ) : null}
                      </div>
                    ) : null}

                    <div className="onboarding-manual-divider">
                      <span>{copy.chat.manualDivider}</span>
                    </div>

                    <div className="onboarding-form-grid">
                      <label className="onboarding-field">
                        <span>{copy.chat.pairingIdLabel}</span>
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
                          {copy.chat.oneTimeSecretLabel}
                          <button
                            type="button"
                            onClick={() => setShowSecret((v) => !v)}
                            className="onboarding-inline-toggle"
                          >
                            {showSecret ? copy.chat.hideSecret : copy.chat.showSecret}
                          </button>
                        </span>
                        <input
                          type={showSecret ? 'text' : 'password'}
                          name="ailora-onboarding-invite-secret"
                          autoComplete="new-password"
                          value={secret}
                          onChange={(e) => setSecret(e.target.value)}
                          placeholder={copy.chat.secretPlaceholder}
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
                        {copy.chat.useLinkPairDetails}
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
                  {copy.chat.confirmPairing}
                </button>

                {canBootstrap ? (
                  <button
                    type="button"
                    onClick={() => setShowInviteForm(false)}
                    className="onboarding-secondary-link"
                  >
                    {copy.chat.backToWelcome}
                  </button>
                ) : null}
              </form>
            )}
          </div>
        ) : (
          /* Optional Step 2: 1-Click Model Preset */
          <form onSubmit={(e) => void handleSaveModelStep(e)} className="onboarding-card">
            <div className="onboarding-model-head">
              <div className="onboarding-eyebrow">{copy.chat.eyebrowSecondStep}</div>
              <h2 className="onboarding-title">{copy.chat.modelTitle}</h2>
              <p className="onboarding-lead">{copy.onboardingModelLead}</p>
            </div>

            <div
              className="onboarding-preset-grid"
              role="group"
              aria-label={copy.chat.modelProvidersAria}
            >
              {MODEL_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={selectedPreset === p.id}
                  onClick={() => handleSelectPreset(p)}
                  className="onboarding-preset-btn"
                >
                  <ProviderLogo id={p.id} size={14} />
                  <span>{copy.chat.modelPresetLabels[p.id] ?? p.id}</span>
                </button>
              ))}
            </div>

            {modelNotice ? (
              <div role="alert" className="onboarding-alert">
                {modelNotice}
              </div>
            ) : null}
            {modelOkNotice ? (
              <div role="status" className="onboarding-inline-note">
                {modelOkNotice}
              </div>
            ) : null}

            <div className="onboarding-form-grid">
              {activePreset.needsKey ? (
                <label className="onboarding-field onboarding-field-wide">
                  <span>{copy.onboardingPasteKey}</span>
                  <input
                    type="password"
                    name="ailora-onboarding-api-key"
                    autoComplete="new-password"
                    value={apiKey}
                    onChange={(e) => {
                      const next = e.target.value;
                      setApiKey(next);
                      setLastTestFailed(false);
                      setModelNotice(null);
                      if (selectedPreset !== 'custom') {
                        const detected = detectPresetIdFromKey(next);
                        if (detected && detected !== selectedPreset) {
                          const preset = MODEL_PRESETS.find((p) => p.id === detected);
                          if (preset) handleSelectPreset(preset);
                        }
                      }
                    }}
                    placeholder={keyPlaceholder}
                    className="ailora-field ailora-mono"
                  />
                </label>
              ) : null}
            </div>

            <div className="onboarding-model-advanced">
              {selectedPreset === 'custom' || !activePreset.needsKey ? null : (
                <button
                  type="button"
                  aria-expanded={showModelAdvanced}
                  onClick={() => setShowModelAdvanced((v) => !v)}
                  className="onboarding-secondary-link"
                >
                  {copy.onboardingMoreOptions}
                </button>
              )}
              {showModelAdvanced || selectedPreset === 'custom' || !activePreset.needsKey ? (
                <div className="onboarding-form-grid pt-2">
                  <label className="onboarding-field">
                    <span>{copy.chat.modelNameLabel}</span>
                    <input
                      type="text"
                      value={modelId}
                      onChange={(e) => {
                        setModelId(e.target.value);
                        setLastTestFailed(false);
                      }}
                      className="ailora-field ailora-mono"
                    />
                  </label>

                  {activePreset.provider === 'openai_compatible' ? (
                    <label className="onboarding-field onboarding-field-wide">
                      <span>{copy.chat.endpointUrlLabel}</span>
                      <input
                        type="url"
                        value={baseUrl}
                        onChange={(e) => {
                          setBaseUrl(e.target.value);
                          setLastTestFailed(false);
                        }}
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
                <span>{copy.chat.localKeyHint}</span>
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
                {testingModel ? copy.chat.testingConnection : copy.chat.saveEnterDesk}
              </button>
              {lastTestFailed && onTestModelConnection ? (
                <button
                  type="button"
                  disabled={busy || !modelId.trim() || (activePreset.needsKey && !apiKey.trim())}
                  onClick={(e) => void handleSaveModelStep(e, true)}
                  className="onboarding-secondary-link"
                >
                  {copy.chat.saveAnyway}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => onEnterDeskAfterModel?.()}
                className="onboarding-secondary-link"
              >
                {copy.chat.skipForNow}
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}

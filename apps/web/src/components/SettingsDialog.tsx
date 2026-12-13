import { useEffect, useRef, useState } from 'react';
import {
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  KeyRound,
  Laptop,
  Lock,
  Palette,
  Plus,
  QrCode,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import QRCode from 'qrcode';
import type { ThemePreference } from '@ailora/design-tokens';
import type { CopyBundle } from '../lib/i18n.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import { THEME_OPTIONS } from '../lib/theme.js';
import type {
  ApiProtocol,
  ApprovalItem,
  ApprovalPolicyState,
  DeviceRecord,
  FontScale,
  HousekeepingReport,
  LocaleCode,
  MediaGenerationConfig,
  ModelCapabilities,
  ModelConfigState,
  ModelKind,
  ModelProfile,
  ModelScenario,
  ModelStudioConfig,
  PairingInvitePayload,
  ProviderKind,
  ReasoningEffort,
  ScenarioAssignments,
  UiPrefs,
  UsageBreakdownPayload,
  UsageRange,
  VaultCredentialsPayload,
} from '../lib/types.js';
import { MODEL_PRESETS, type ModelPreset } from './OnboardingHero.js';

export type SettingsTabId = 'appearance' | 'models' | 'memory' | 'security' | 'usage' | 'devices';

export interface SettingsDialogProps {
  readonly open: boolean;
  readonly copy: CopyBundle;
  readonly displayName: string;
  readonly themePref: ThemePreference;
  readonly locale: LocaleCode;
  readonly uiPrefs: UiPrefs;
  readonly liveVideoEnabled: boolean;
  readonly isCustomAvatar?: boolean | undefined;
  readonly memoryPaused: boolean;
  readonly devices: readonly DeviceRecord[];
  readonly currentDeviceId?: string | null | undefined;
  readonly latestInvite: PairingInvitePayload | null;
  readonly modelConfig: ModelConfigState | null;
  readonly vaultCredentials?: VaultCredentialsPayload | null | undefined;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly approvals?: readonly ApprovalItem[] | undefined;
  readonly usageBreakdown?: UsageBreakdownPayload | null | undefined;
  readonly usageRange?: UsageRange | undefined;
  readonly onClose: () => void;
  readonly onSaveDisplayName: (name: string) => Promise<void>;
  readonly onSelectTheme: (pref: ThemePreference) => void;
  readonly onSelectLocale: (locale: LocaleCode) => void;
  readonly onPatchUiPrefs: (patch: Partial<UiPrefs>) => void;
  readonly onToggleLiveVideo: (enabled: boolean) => void;
  readonly onRestoreDefaultAvatar?: (() => Promise<void>) | undefined;
  readonly onToggleMemoryPaused: (paused: boolean) => void;
  readonly onCreateInvite: () => Promise<void>;
  readonly onRevokeDevice: (id: string) => Promise<void>;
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
  readonly onSaveCredential?: ((handle: string, secret: string) => Promise<void>) | undefined;
  readonly onDeleteCredential?: ((alias: string) => Promise<void>) | undefined;
  readonly onPatchApprovalPolicy?:
    | ((patch: {
        web_fetch?: 'auto' | 'ask' | undefined;
        workspace_write?: 'auto' | 'ask' | undefined;
        sandbox_exec?: 'ask' | 'allow' | undefined;
      }) => Promise<void>)
    | undefined;
  readonly onRevokeApproval?: ((id: string) => Promise<void>) | undefined;
  readonly onRunHousekeeping?: (() => Promise<HousekeepingReport>) | undefined;
  readonly onChangeUsageRange?: ((range: UsageRange) => Promise<void>) | undefined;
  readonly onExportBackup: () => Promise<void>;
  readonly onRestoreBackup: (bundle: Record<string, unknown>) => Promise<void>;
  readonly onSystemReset?:
    ((input: { confirm: 'RESET'; keep_models: boolean }) => Promise<void>) | undefined;
}

function defaultProtocolForProvider(provider: ProviderKind): ApiProtocol {
  if (provider === 'openai') return 'openai_responses';
  if (provider === 'anthropic') return 'anthropic_messages';
  if (provider === 'google') return 'google_genai';
  return 'openai_chat';
}

const API_PROTOCOL_OPTIONS: ReadonlyArray<{
  readonly value: ApiProtocol;
  readonly labelZh: string;
  readonly labelEn: string;
}> = [
  {
    value: 'openai_chat',
    labelZh: 'OpenAI Chat Completions (/chat/completions)',
    labelEn: 'OpenAI Chat Completions',
  },
  {
    value: 'openai_responses',
    labelZh: 'OpenAI Responses (/responses)',
    labelEn: 'OpenAI Responses API',
  },
  {
    value: 'anthropic_messages',
    labelZh: 'Anthropic Messages (/messages)',
    labelEn: 'Anthropic Messages',
  },
  { value: 'google_genai', labelZh: 'Google Gemini (generateContent)', labelEn: 'Google Gemini' },
];

const PLANE_LABELS_ZH: Record<string, string> = {
  interaction: '日常对话与陪伴',
  orchestrator: '应用与长期任务',
  steward: '记忆梳理与回顾',
  capabilities: '工具与网页能力',
};

const PLANE_LABELS_EN: Record<string, string> = {
  interaction: 'Daily Dialogue',
  orchestrator: 'Apps & Tasks',
  steward: 'Memory Tidying',
  capabilities: 'Tools & Web',
};

const REASONING_OPTIONS: ReadonlyArray<{
  readonly value: ReasoningEffort;
  readonly labelZh: string;
  readonly labelEn: string;
}> = [
  { value: 'default', labelZh: '跟随默认', labelEn: 'Default' },
  { value: 'off', labelZh: '不额外展开', labelEn: 'Off' },
  { value: 'low', labelZh: '轻度思索', labelEn: 'Light' },
  { value: 'medium', labelZh: '均衡思索', labelEn: 'Balanced' },
  { value: 'high', labelZh: '深度推敲', labelEn: 'Deep' },
];

function presetFromProfile(p: ModelProfile): string {
  if (p.provider === 'anthropic') return 'anthropic';
  if (p.provider === 'google') return 'google';
  if (p.provider === 'openai') return 'openai';
  if (p.baseUrl?.includes('deepseek')) return 'deepseek';
  if (p.baseUrl?.includes('openrouter')) return 'openrouter';
  if (p.baseUrl?.includes('127.0.0.1') || p.baseUrl?.includes('localhost')) return 'ollama';
  return 'custom';
}

export function SettingsDialog({
  open,
  copy,
  displayName,
  themePref,
  locale,
  uiPrefs,
  liveVideoEnabled,
  isCustomAvatar = false,
  memoryPaused,
  devices,
  currentDeviceId = null,
  latestInvite,
  modelConfig,
  vaultCredentials = null,
  approvalPolicy = null,
  approvals = [],
  usageBreakdown = null,
  usageRange = '30d',
  onClose,
  onSaveDisplayName,
  onSelectTheme,
  onSelectLocale,
  onPatchUiPrefs,
  onToggleLiveVideo,
  onRestoreDefaultAvatar,
  onToggleMemoryPaused,
  onCreateInvite,
  onRevokeDevice,
  onSaveModelStudio,
  onTestModel,
  onSaveCredential,
  onDeleteCredential,
  onPatchApprovalPolicy,
  onRevokeApproval,
  onRunHousekeeping,
  onChangeUsageRange,
  onExportBackup,
  onRestoreBackup,
  onSystemReset,
}: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [activeTab, setActiveTab] = useState<SettingsTabId>('appearance');
  const [nameDraft, setNameDraft] = useState(displayName);
  const [notice, setNotice] = useState<string | null>(null);

  // Multi-profile Studio local draft synced cleanly with server state
  const [studioDraft, setStudioDraft] = useState<ModelStudioConfig>(() => ({
    profiles: [],
    defaultProfileId: null,
    assignments: {},
    mediaGeneration: null,
  }));
  const [selectedProfileId, setSelectedProfileId] = useState<string>('new');
  const [presetId, setPresetId] = useState<string>('deepseek');
  const [profileNameInput, setProfileNameInput] = useState('日常主力');
  const [providerInput, setProviderInput] = useState<ProviderKind>('openai_compatible');
  const [apiProtocolInput, setApiProtocolInput] = useState<ApiProtocol>('openai_chat');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [modelIdInput, setModelIdInput] = useState('deepseek-chat');
  const [baseUrlInput, setBaseUrlInput] = useState('https://api.deepseek.com/v1');
  const [allowPrivateInput, setAllowPrivateInput] = useState(false);
  const [reasoningInput, setReasoningInput] = useState<ReasoningEffort>('default');
  const [showModelSpecs, setShowModelSpecs] = useState(false);
  const [modelKindInput, setModelKindInput] = useState<ModelKind>('chat');
  const [contextWindowInput, setContextWindowInput] = useState('');
  const [maxOutputTokensInput, setMaxOutputTokensInput] = useState('');
  const [capVision, setCapVision] = useState(true);
  const [capPdf, setCapPdf] = useState(false);
  const [capAudio, setCapAudio] = useState(false);
  const [capVideo, setCapVideo] = useState(false);
  const [capTools, setCapTools] = useState(true);
  const [capReasoning, setCapReasoning] = useState(false);
  const [capPromptCaching, setCapPromptCaching] = useState(true);
  const [testingModel, setTestingModel] = useState(false);

  const [showScenarioMap, setShowScenarioMap] = useState(false);
  const [showMediaSection, setShowMediaSection] = useState(false);
  const [mediaProfileId, setMediaProfileId] = useState('');
  const [mediaEnabled, setMediaEnabled] = useState(false);
  const [mediaModelId, setMediaModelId] = useState('gpt-image-1');
  const [mediaBaseUrl, setMediaBaseUrl] = useState('https://api.openai.com/v1');
  const [mediaApiKeyInput, setMediaApiKeyInput] = useState('');

  const [customProactiveInput, setCustomProactiveInput] = useState(
    String(uiPrefs.max_proactive_per_day),
  );
  const [housekeepingBusy, setHousekeepingBusy] = useState(false);

  const [credAliasInput, setCredAliasInput] = useState('');
  const [credSecretInput, setCredSecretInput] = useState('');
  const [savingCred, setSavingCred] = useState(false);
  const [loadingUsage, setLoadingUsage] = useState(false);

  const [resetPanelOpen, setResetPanelOpen] = useState(false);
  const [resetKeepModels, setResetKeepModels] = useState(true);
  const [resetConfirmInput, setResetConfirmInput] = useState('');
  const [resettingWorkspace, setResettingWorkspace] = useState(false);

  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedPairUrl, setCopiedPairUrl] = useState(false);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setCustomProactiveInput(String(uiPrefs.max_proactive_per_day));
  }, [uiPrefs.max_proactive_per_day]);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open && typeof el.showModal === 'function') {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  useEffect(() => {
    setNameDraft(displayName);
  }, [displayName]);

  const loadEditorFromProfile = (p: ModelProfile) => {
    setSelectedProfileId(p.id);
    setPresetId(presetFromProfile(p));
    setProfileNameInput(p.name);
    setProviderInput(p.provider);
    setApiProtocolInput(p.apiProtocol ?? defaultProtocolForProvider(p.provider));
    setModelIdInput(p.modelId);
    setBaseUrlInput(p.baseUrl ?? '');
    setAllowPrivateInput(Boolean(p.allowPrivateHost));
    setReasoningInput(p.reasoningEffort ?? 'default');
    setModelKindInput(p.modelKind ?? 'chat');
    setContextWindowInput(p.contextWindow ? String(p.contextWindow) : '');
    setMaxOutputTokensInput(p.maxOutputTokens ? String(p.maxOutputTokens) : '');
    setCapVision(p.capabilities?.vision ?? true);
    setCapPdf(p.capabilities?.pdf ?? false);
    setCapAudio(p.capabilities?.audio ?? false);
    setCapVideo(p.capabilities?.video ?? false);
    setCapTools(p.capabilities?.tools ?? true);
    setCapReasoning(p.capabilities?.reasoning ?? false);
    setCapPromptCaching(p.capabilities?.promptCaching ?? true);
    setApiKeyInput('');
  };

  useEffect(() => {
    const serverStudio = modelConfig?.studio;
    if (!serverStudio) return;
    setStudioDraft(serverStudio);
    if (serverStudio.mediaGeneration) {
      setMediaEnabled(serverStudio.mediaGeneration.enabled);
      setMediaProfileId(serverStudio.mediaGeneration.profileId ?? '');
      setMediaModelId(serverStudio.mediaGeneration.modelId);
      setMediaBaseUrl(serverStudio.mediaGeneration.baseUrl ?? '');
    } else {
      setMediaProfileId('');
    }
    const target =
      serverStudio.profiles.find((p) => p.id === selectedProfileId) ??
      serverStudio.profiles.find((p) => p.id === serverStudio.defaultProfileId) ??
      serverStudio.profiles[0];
    if (target && (selectedProfileId === 'new' || selectedProfileId === target.id)) {
      loadEditorFromProfile(target);
    }
  }, [modelConfig?.studio]);

  const activePreset = MODEL_PRESETS.find((p) => p.id === presetId) ?? MODEL_PRESETS[0]!;
  const currentEditingProfile = studioDraft.profiles.find((p) => p.id === selectedProfileId);
  const resolvedCredHandle =
    currentEditingProfile?.credentialHandle ??
    (providerInput === 'openai_compatible'
      ? `cred://prof_${selectedProfileId === 'new' ? 'custom' : selectedProfileId.replace(/[^a-z0-9_-]/gi, '')}`
      : `cred://${providerInput}`);
  const hasSavedKey = Boolean(
    modelConfig?.configured_handles?.includes(resolvedCredHandle) ||
    (providerInput === 'openai_compatible' &&
      modelConfig?.configured_handles?.includes('cred://custom')),
  );

  const pairUrl = latestInvite
    ? `${typeof window !== 'undefined' ? window.location.origin : ''}/?pair_id=${encodeURIComponent(latestInvite.invite_id)}&pair_secret=${encodeURIComponent(latestInvite.one_time_secret)}`
    : null;

  useEffect(() => {
    if (!pairUrl) {
      setQrDataUrl(null);
      return;
    }
    let active = true;
    void QRCode.toString(pairUrl, {
      type: 'svg',
      margin: 1,
      width: 168,
      color: { dark: '#26221d', light: '#faf7f0' },
    })
      .then((svgText) => {
        if (!active) return;
        setQrDataUrl(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [pairUrl]);

  const applyPreset = (p: ModelPreset) => {
    setPresetId(p.id);
    setProviderInput(p.provider);
    setApiProtocolInput(defaultProtocolForProvider(p.provider));
    setModelIdInput(p.defaultModel);
    setBaseUrlInput(p.baseUrl);
    setAllowPrivateInput(p.allowPrivateHost ?? false);
    if (selectedProfileId === 'new' || !profileNameInput.trim()) {
      setProfileNameInput(p.label);
    }
    setNotice(null);
  };

  const handleStartNewProfile = () => {
    setSelectedProfileId('new');
    setPresetId('deepseek');
    setProfileNameInput(locale === 'en-US' ? 'New Model Profile' : '新模型配置');
    setProviderInput('openai_compatible');
    setApiProtocolInput('openai_chat');
    setModelIdInput('deepseek-chat');
    setBaseUrlInput('https://api.deepseek.com/v1');
    setAllowPrivateInput(false);
    setReasoningInput('default');
    setModelKindInput('chat');
    setContextWindowInput('');
    setMaxOutputTokensInput('');
    setCapVision(true);
    setCapPdf(false);
    setCapAudio(false);
    setCapVideo(false);
    setCapTools(true);
    setCapReasoning(false);
    setCapPromptCaching(true);
    setApiKeyInput('');
    setNotice(null);
  };

  const buildNextMediaConfig = (): MediaGenerationConfig | null => {
    if (mediaProfileId) {
      const refProf = studioDraft.profiles.find((p) => p.id === mediaProfileId);
      if (refProf) {
        return {
          enabled: mediaEnabled,
          profileId: refProf.id,
          provider: refProf.provider === 'openai' ? 'openai' : 'openai_compatible',
          modelId: refProf.modelId,
          credentialHandle: refProf.credentialHandle,
          ...(refProf.baseUrl ? { baseUrl: refProf.baseUrl } : {}),
          ...(refProf.allowPrivateHost ? { allowPrivateHost: true } : {}),
        };
      }
    }
    if (!mediaEnabled && !mediaModelId.trim()) return null;
    return {
      enabled: mediaEnabled,
      provider: mediaBaseUrl.trim() ? 'openai_compatible' : 'openai',
      modelId: mediaModelId.trim() || 'gpt-image-1',
      credentialHandle: 'cred://media_gen',
      ...(mediaBaseUrl.trim() ? { baseUrl: mediaBaseUrl.trim() } : {}),
    };
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modelIdInput.trim()) return;
    const isCreating = selectedProfileId === 'new' || !currentEditingProfile;
    const profId = isCreating ? `prof_${Date.now().toString(36)}` : currentEditingProfile.id;
    const credHandle =
      isCreating && providerInput === 'openai_compatible' ? `cred://${profId}` : resolvedCredHandle;

    const cleanBaseUrl = baseUrlInput.trim() ? baseUrlInput.trim() : undefined;
    const parsedCtx = Number.parseInt(contextWindowInput.trim(), 10);
    const parsedMaxOut = Number.parseInt(maxOutputTokensInput.trim(), 10);
    const capabilities: ModelCapabilities = {
      vision: capVision,
      pdf: capPdf,
      audio: capAudio,
      video: capVideo,
      tools: capTools,
      reasoning: capReasoning,
      promptCaching: capPromptCaching,
    };

    const newProfile: ModelProfile = {
      id: profId,
      name: profileNameInput.trim() || modelIdInput.trim(),
      provider: providerInput,
      apiProtocol: apiProtocolInput,
      modelKind: modelKindInput,
      ...(Number.isFinite(parsedCtx) && parsedCtx >= 1024 && parsedCtx <= 4_000_000
        ? { contextWindow: parsedCtx }
        : {}),
      ...(Number.isFinite(parsedMaxOut) && parsedMaxOut >= 128 && parsedMaxOut <= 256_000
        ? { maxOutputTokens: parsedMaxOut }
        : {}),
      capabilities,
      modelId: modelIdInput.trim(),
      credentialHandle: credHandle,
      ...(cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
      ...(allowPrivateInput ? { allowPrivateHost: true } : {}),
      reasoningEffort: reasoningInput,
      inputCostPer1M: currentEditingProfile?.inputCostPer1M ?? 1,
      outputCostPer1M: currentEditingProfile?.outputCostPer1M ?? 4,
    };

    const nextProfiles = isCreating
      ? [...studioDraft.profiles, newProfile]
      : studioDraft.profiles.map((p) => (p.id === profId ? newProfile : p));
    const nextDefault = studioDraft.defaultProfileId ?? profId;
    const nextStudio: ModelStudioConfig = {
      profiles: nextProfiles,
      defaultProfileId: nextDefault,
      assignments: {
        ...studioDraft.assignments,
        dialogue: studioDraft.assignments.dialogue ?? nextDefault,
      },
      ...(studioDraft.scenarioReasoning
        ? { scenarioReasoning: studioDraft.scenarioReasoning }
        : {}),
      mediaGeneration: buildNextMediaConfig(),
    };

    const inlineSecrets: Record<string, string> = {};
    if (apiKeyInput.trim()) {
      inlineSecrets[credHandle] = apiKeyInput.trim();
    } else if (allowPrivateInput && !hasSavedKey) {
      inlineSecrets[credHandle] = 'local-ollama';
    }
    if (mediaApiKeyInput.trim()) {
      inlineSecrets['cred://media_gen'] = mediaApiKeyInput.trim();
    }

    try {
      await onSaveModelStudio({
        studio: nextStudio,
        ...(Object.keys(inlineSecrets).length > 0 ? { inline_secrets: inlineSecrets } : {}),
      });
      setSelectedProfileId(profId);
      setApiKeyInput('');
      setMediaApiKeyInput('');
      setNotice(locale === 'en-US' ? 'Saved cleanly.' : '配置已安稳收好。');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Save failed');
    }
  };

  const handleSaveStudioAssignments = async (
    nextAssignments: ScenarioAssignments,
    nextDefaultId: string | null,
    nextScenarioReasoning = studioDraft.scenarioReasoning,
  ) => {
    const nextStudio: ModelStudioConfig = {
      ...studioDraft,
      defaultProfileId: nextDefaultId,
      assignments: nextAssignments,
      ...(nextScenarioReasoning ? { scenarioReasoning: nextScenarioReasoning } : {}),
      mediaGeneration: buildNextMediaConfig(),
    };
    setStudioDraft(nextStudio);
    try {
      await onSaveModelStudio({ studio: nextStudio });
      setNotice(locale === 'en-US' ? 'Routing updated.' : '场景分工已生效。');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Save failed');
    }
  };

  const handleDeleteProfile = async (id: string) => {
    const remaining = studioDraft.profiles.filter((p) => p.id !== id);
    const nextDefault =
      studioDraft.defaultProfileId === id
        ? (remaining[0]?.id ?? null)
        : studioDraft.defaultProfileId;
    const cleanAssign = (val: string | null | undefined) => (val === id ? nextDefault : val);
    const nextStudio: ModelStudioConfig = {
      profiles: remaining,
      defaultProfileId: nextDefault,
      assignments: {
        dialogue: cleanAssign(studioDraft.assignments.dialogue),
        creation: cleanAssign(studioDraft.assignments.creation),
        steward: cleanAssign(studioDraft.assignments.steward),
        watch: cleanAssign(studioDraft.assignments.watch),
        quick: cleanAssign(studioDraft.assignments.quick),
      },
      ...(studioDraft.scenarioReasoning
        ? { scenarioReasoning: studioDraft.scenarioReasoning }
        : {}),
      mediaGeneration: studioDraft.mediaGeneration ?? null,
    };
    await onSaveModelStudio({ studio: nextStudio });
    if (remaining[0]) loadEditorFromProfile(remaining[0]);
    else handleStartNewProfile();
  };

  const navItems: ReadonlyArray<{
    readonly id: SettingsTabId;
    readonly label: string;
    readonly Icon: typeof Palette;
  }> = [
    { id: 'appearance', label: locale === 'en-US' ? 'Appearance' : '外观与阅读', Icon: Palette },
    { id: 'models', label: locale === 'en-US' ? 'Models' : '模型与能力', Icon: Cpu },
    {
      id: 'memory',
      label: locale === 'en-US' ? 'Memory & Rhythm' : '记忆与分寸',
      Icon: Sparkles,
    },
    {
      id: 'security',
      label: locale === 'en-US' ? 'Security & Access' : '安全与权限',
      Icon: ShieldCheck,
    },
    {
      id: 'usage',
      label: locale === 'en-US' ? 'Usage' : '用量统计',
      Icon: BarChart3,
    },
    { id: 'devices', label: locale === 'en-US' ? 'Devices & Data' : '设备与数据', Icon: Laptop },
  ];

  const dialogProps: Record<string, unknown> = { closedby: 'any' };

  return (
    <dialog
      ref={dialogRef}
      aria-label={copy.navSettings}
      className="ailora-dialog ailora-dialog-settings"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => handleDialogBackdropDismiss(dialogRef.current, e, onClose)}
      {...dialogProps}
    >
      <div className="flex flex-col max-h-[88dvh]">
        <div
          className="flex items-center justify-between px-5 py-4"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <h2 className="ailora-serif text-lg font-medium m-0">{copy.navSettings}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.closeLabel}
            className="icon-btn min-w-[36px] min-h-[36px]"
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          {/* Calm Navigation Rail */}
          <nav
            aria-label={copy.navSettings}
            role="tablist"
            className="grid grid-cols-3 md:flex md:flex-col gap-1 p-2.5 md:p-3.5 md:w-48 shrink-0"
            style={{
              background: 'var(--ailora-surface-canvas)',
              borderBottom: '1px solid var(--ailora-border-subtle)',
              borderRight: '1px solid var(--ailora-border-subtle)',
            }}
          >
            {navItems.map(({ id, label, Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setNotice(null);
                    setActiveTab(id);
                    if (id === 'usage' && onChangeUsageRange) {
                      void onChangeUsageRange(usageRange);
                    }
                  }}
                  className="ailora-hit flex items-center gap-2 rounded-xl px-2.5 md:px-3 py-2 text-xs font-medium border-0 cursor-pointer shrink-0 transition-colors text-left"
                  style={{
                    background: active ? 'var(--ailora-surface-elevated)' : 'transparent',
                    color: active ? 'var(--ailora-text-primary)' : 'var(--ailora-text-secondary)',
                    boxShadow: active ? '0 2px 8px rgba(0,0,0,0.06)' : undefined,
                  }}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
          </nav>

          {/* Content Area */}
          <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 ailora-scroll space-y-5">
            {notice ? (
              <div
                className="rounded-xl px-3.5 py-2.5 text-xs"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {notice}
              </div>
            ) : null}

            {/* 1. Appearance & Reading */}
            {activeTab === 'appearance' ? (
              <div className="space-y-5">
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!nameDraft.trim()) return;
                    await onSaveDisplayName(nameDraft.trim());
                    setNotice(locale === 'en-US' ? 'Saved.' : '称呼已记下。');
                  }}
                  className="space-y-2"
                >
                  <label
                    className="block text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US' ? 'Companion Name' : '称呼'}
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      className="flex-1 rounded-xl px-3 py-2 text-sm"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-strong)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    />
                    <button
                      type="submit"
                      className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal-ink)',
                      }}
                    >
                      {copy.docSaveBtn}
                    </button>
                  </div>
                </form>

                {/* Paper & Ink Theme */}
                <div className="space-y-2">
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US' ? 'Paper & Ink' : '纸墨与外观'}
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {THEME_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={themePref === opt.id}
                        onClick={() => onSelectTheme(opt.id)}
                        className="ailora-hit flex items-center gap-2 rounded-xl px-3 py-2 text-xs cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border:
                            themePref === opt.id
                              ? '1.5px solid var(--ailora-accent-seal)'
                              : '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <span
                          className="inline-block h-4 w-4 rounded-full shrink-0 border border-black/15"
                          style={{ background: opt.dotColor }}
                        />
                        <span className="truncate">
                          {locale === 'en-US' ? opt.labelEn : opt.labelZh}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Font Size Scale */}
                <div className="space-y-2">
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US' ? 'Reading Font Size' : '正文字号'}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        ['compact', locale === 'en-US' ? 'Compact' : '紧凑'],
                        ['comfortable', locale === 'en-US' ? 'Standard' : '舒展'],
                        ['large', locale === 'en-US' ? 'Large' : '大字'],
                      ] as ReadonlyArray<readonly [FontScale, string]>
                    ).map(([scale, label]) => (
                      <button
                        key={scale}
                        type="button"
                        aria-pressed={uiPrefs.font_scale === scale}
                        onClick={() => onPatchUiPrefs({ font_scale: scale })}
                        className="ailora-hit rounded-xl px-3 py-2 text-xs cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border:
                            uiPrefs.font_scale === scale
                              ? '1.5px solid var(--ailora-accent-seal)'
                              : '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Living Portrait & Language */}
                <div
                  className="rounded-2xl p-3.5 space-y-3"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium">
                      {locale === 'en-US' ? 'Subtle Living Portrait' : '动态小像'}
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={liveVideoEnabled}
                      onClick={() => onToggleLiveVideo(!liveVideoEnabled)}
                      className="ailora-switch"
                    >
                      <span className="ailora-switch-thumb" />
                    </button>
                  </div>
                  {isCustomAvatar && onRestoreDefaultAvatar ? (
                    <div className="flex items-center justify-between pt-1">
                      <span className="text-xs" style={{ color: 'var(--ailora-text-secondary)' }}>
                        {locale === 'en-US'
                          ? 'Custom companion portrait active'
                          : '当前使用定制虚拟形象'}
                      </span>
                      <button
                        type="button"
                        onClick={() => void onRestoreDefaultAvatar()}
                        className="rounded-full px-3 py-1 text-xs border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {copy.restoreDefaultAvatar}
                      </button>
                    </div>
                  ) : null}
                </div>

                {/* Language */}
                <div className="space-y-1.5">
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US' ? 'Language' : '界面语言'}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {(['zh-CN', 'en-US'] as const).map((loc) => (
                      <button
                        key={loc}
                        type="button"
                        onClick={() => onSelectLocale(loc)}
                        className="ailora-hit rounded-xl text-xs cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border:
                            locale === loc
                              ? '1.5px solid var(--ailora-accent-seal)'
                              : '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {loc === 'zh-CN' ? '简体中文' : 'English'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}

            {/* 2. Models & Capabilities (Multi-Profile + Reasoning Effort + Scenario Routing) */}
            {activeTab === 'models' ? (
              <div className="space-y-5">
                {/* Profile Selector Strip */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span
                      className="text-xs font-medium"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {locale === 'en-US' ? 'Model Profiles' : '已配置的模型档案'}
                    </span>
                    <button
                      type="button"
                      onClick={handleStartNewProfile}
                      className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      <Plus size={12} aria-hidden="true" />
                      <span>{locale === 'en-US' ? 'Add Model' : '新增模型'}</span>
                    </button>
                  </div>

                  {studioDraft.profiles.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {studioDraft.profiles.map((p) => {
                        const active = selectedProfileId === p.id;
                        const isDefault = studioDraft.defaultProfileId === p.id;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => loadEditorFromProfile(p)}
                            className="inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs cursor-pointer"
                            style={{
                              background: active
                                ? 'var(--ailora-surface-subtle)'
                                : 'var(--ailora-surface-elevated)',
                              border: active
                                ? '1.5px solid var(--ailora-accent-seal)'
                                : '1px solid var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            <span className="font-medium truncate max-w-[150px]">{p.name}</span>
                            {isDefault ? (
                              <span
                                className="rounded-full px-1.5 py-0.5 text-[10px]"
                                style={{
                                  background: 'var(--ailora-accent-seal)',
                                  color: 'var(--ailora-accent-seal-ink)',
                                }}
                              >
                                {locale === 'en-US' ? 'Default' : '默认'}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>

                {/* Active Profile Editor */}
                <form
                  onSubmit={(e) => void handleSaveProfile(e)}
                  className="rounded-2xl p-4 space-y-3"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className="text-xs font-medium"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      {selectedProfileId === 'new'
                        ? locale === 'en-US'
                          ? 'New Model Configuration'
                          : '新建模型配置'
                        : locale === 'en-US'
                          ? 'Edit Profile'
                          : '编辑当前配置'}
                    </span>
                    {currentEditingProfile ? (
                      <div className="flex items-center gap-2">
                        {studioDraft.defaultProfileId !== currentEditingProfile.id ? (
                          <button
                            type="button"
                            onClick={() =>
                              void handleSaveStudioAssignments(
                                studioDraft.assignments,
                                currentEditingProfile.id,
                              )
                            }
                            className="rounded-lg px-2.5 py-1 text-[11px] border-0 cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {locale === 'en-US' ? 'Set as Default' : '设为默认对话模型'}
                          </button>
                        ) : null}
                        {studioDraft.profiles.length > 1 ? (
                          <button
                            type="button"
                            aria-label={copy.branchDelete}
                            onClick={() => void handleDeleteProfile(currentEditingProfile.id)}
                            className="icon-btn min-w-[28px] min-h-[28px]"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>

                  {/* Quick Provider Presets */}
                  <div className="flex flex-wrap gap-1.5">
                    {MODEL_PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => applyPreset(p)}
                        className="rounded-lg px-2.5 py-1 text-[11px] cursor-pointer"
                        style={{
                          background:
                            presetId === p.id
                              ? 'var(--ailora-surface-subtle)'
                              : 'var(--ailora-surface-paper)',
                          border:
                            presetId === p.id
                              ? '1.5px solid var(--ailora-accent-seal)'
                              : '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="space-y-1 text-xs">
                      <span style={{ color: 'var(--ailora-text-muted)' }}>
                        {locale === 'en-US' ? 'Profile Label' : '配置名称'}
                      </span>
                      <input
                        type="text"
                        value={profileNameInput}
                        onChange={(e) => setProfileNameInput(e.target.value)}
                        className="w-full rounded-xl px-3 py-2 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                    </label>

                    <label className="space-y-1 text-xs">
                      <span style={{ color: 'var(--ailora-text-muted)' }}>
                        {locale === 'en-US' ? 'Provider Type' : '接口类型'}
                      </span>
                      <select
                        value={providerInput}
                        onChange={(e) => {
                          const nextProv = e.target.value as ProviderKind;
                          setProviderInput(nextProv);
                          setApiProtocolInput(defaultProtocolForProvider(nextProv));
                        }}
                        className="w-full rounded-xl px-3 py-2 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <option value="openai_compatible">OpenAI 兼容中转 / 本地接口</option>
                        <option value="openai">OpenAI 官方</option>
                        <option value="anthropic">Anthropic 官方</option>
                        <option value="google">Google Gemini 官方</option>
                      </select>
                    </label>
                  </div>

                  <label className="block space-y-1 text-xs">
                    <span style={{ color: 'var(--ailora-text-muted)' }}>
                      {locale === 'en-US' ? 'API Wire Protocol' : '请求协议标准'}
                    </span>
                    <select
                      value={apiProtocolInput}
                      onChange={(e) => setApiProtocolInput(e.target.value as ApiProtocol)}
                      className="w-full rounded-xl px-3 py-2 text-xs"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {API_PROTOCOL_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {locale === 'en-US' ? opt.labelEn : opt.labelZh}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="block space-y-1 text-xs">
                    <span
                      className="flex items-center justify-between"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      <span>{locale === 'en-US' ? 'API Key' : '访问密钥'}</span>
                      {hasSavedKey ? (
                        <span style={{ color: 'var(--ailora-accent-sage)' }}>
                          {locale === 'en-US' ? 'Saved securely' : '已安全保存，留空则沿用'}
                        </span>
                      ) : null}
                    </span>
                    <input
                      type="password"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder={
                        hasSavedKey
                          ? '••••••••••••••••'
                          : locale === 'en-US'
                            ? 'Paste API key'
                            : '填入 API 密钥'
                      }
                      className="w-full rounded-xl px-3 py-2 text-sm"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    />
                  </label>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="space-y-1 text-xs">
                      <span style={{ color: 'var(--ailora-text-muted)' }}>
                        {locale === 'en-US' ? 'Model Name' : '模型名称'}
                      </span>
                      <input
                        type="text"
                        value={modelIdInput}
                        onChange={(e) => setModelIdInput(e.target.value)}
                        required
                        className="w-full rounded-xl px-3 py-2 text-xs ailora-mono"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                    </label>

                    <label className="space-y-1 text-xs">
                      <span style={{ color: 'var(--ailora-text-muted)' }}>
                        {locale === 'en-US' ? 'Thinking Depth' : '思索深度'}
                      </span>
                      <select
                        value={reasoningInput}
                        onChange={(e) => setReasoningInput(e.target.value as ReasoningEffort)}
                        className="w-full rounded-xl px-3 py-2 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {REASONING_OPTIONS.map((ro) => (
                          <option key={ro.value} value={ro.value}>
                            {locale === 'en-US' ? ro.labelEn : ro.labelZh}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {activePreset.baseUrl || providerInput === 'openai_compatible' || baseUrlInput ? (
                    <label className="block space-y-1 text-xs">
                      <span style={{ color: 'var(--ailora-text-muted)' }}>
                        {locale === 'en-US' ? 'Endpoint URL' : '接口地址 (Base URL)'}
                      </span>
                      <input
                        type="url"
                        value={baseUrlInput}
                        onChange={(e) => setBaseUrlInput(e.target.value)}
                        placeholder="https://api.example.com/v1"
                        className="w-full rounded-xl px-3 py-2 text-xs ailora-mono"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                    </label>
                  ) : null}

                  <div
                    className="rounded-xl overflow-hidden"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setShowModelSpecs((v) => !v)}
                      className="w-full flex items-center justify-between px-3 py-2 text-xs border-0 bg-transparent cursor-pointer"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      <span>
                        {locale === 'en-US' ? 'Model Specs & Capabilities' : '模型规格与多模态能力'}
                      </span>
                      {showModelSpecs ? (
                        <ChevronDown size={14} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={14} aria-hidden="true" />
                      )}
                    </button>
                    {showModelSpecs ? (
                      <div
                        className="px-3 pb-3 pt-2 space-y-2.5 text-xs"
                        style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          <label className="space-y-1">
                            <span style={{ color: 'var(--ailora-text-muted)' }}>
                              {locale === 'en-US' ? 'Model Kind' : '模型类型'}
                            </span>
                            <select
                              value={modelKindInput}
                              onChange={(e) => setModelKindInput(e.target.value as ModelKind)}
                              className="w-full rounded-lg px-2.5 py-1.5 text-xs"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                border: '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            >
                              <option value="chat">
                                {locale === 'en-US' ? 'Dialogue / Reasoning' : '对话与推理'}
                              </option>
                              <option value="embedding">
                                {locale === 'en-US' ? 'Embedding' : '向量检索 (Embedding)'}
                              </option>
                              <option value="image">
                                {locale === 'en-US' ? 'Image Generation' : '图像生成'}
                              </option>
                            </select>
                          </label>
                          <label className="space-y-1">
                            <span style={{ color: 'var(--ailora-text-muted)' }}>
                              {locale === 'en-US' ? 'Context Window' : '上下文上限 (Tokens)'}
                            </span>
                            <input
                              type="number"
                              min={1024}
                              max={4000000}
                              value={contextWindowInput}
                              onChange={(e) => setContextWindowInput(e.target.value)}
                              placeholder="128000"
                              className="w-full rounded-lg px-2.5 py-1.5 text-xs ailora-mono"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                border: '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            />
                          </label>
                          <label className="space-y-1">
                            <span style={{ color: 'var(--ailora-text-muted)' }}>
                              {locale === 'en-US' ? 'Max Output' : '单次输出上限'}
                            </span>
                            <input
                              type="number"
                              min={128}
                              max={256000}
                              value={maxOutputTokensInput}
                              onChange={(e) => setMaxOutputTokensInput(e.target.value)}
                              placeholder="16384"
                              className="w-full rounded-lg px-2.5 py-1.5 text-xs ailora-mono"
                              style={{
                                background: 'var(--ailora-surface-elevated)',
                                border: '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            />
                          </label>
                        </div>

                        <div className="flex flex-wrap gap-2.5 pt-0.5">
                          {(
                            [
                              [
                                'vision',
                                capVision,
                                setCapVision,
                                locale === 'en-US' ? 'Vision' : '识图',
                              ],
                              ['pdf', capPdf, setCapPdf, 'PDF'],
                              [
                                'audio',
                                capAudio,
                                setCapAudio,
                                locale === 'en-US' ? 'Audio' : '音频',
                              ],
                              [
                                'video',
                                capVideo,
                                setCapVideo,
                                locale === 'en-US' ? 'Video' : '视频',
                              ],
                              [
                                'tools',
                                capTools,
                                setCapTools,
                                locale === 'en-US' ? 'Tools' : '工具调用',
                              ],
                              [
                                'reasoning',
                                capReasoning,
                                setCapReasoning,
                                locale === 'en-US' ? 'Reasoning' : '深度思考',
                              ],
                              [
                                'promptCaching',
                                capPromptCaching,
                                setCapPromptCaching,
                                locale === 'en-US' ? 'Prompt Cache' : '前缀缓存',
                              ],
                            ] as const
                          ).map(([capKey, checked, setter, label]) => (
                            <label
                              key={capKey}
                              className="inline-flex items-center gap-1.5 cursor-pointer select-none"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => setter(e.target.checked)}
                              />
                              <span>{label}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="submit"
                      className="ailora-hit rounded-xl px-5 text-xs font-medium border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal-ink)',
                      }}
                    >
                      {locale === 'en-US' ? 'Save Model' : '保存模型配置'}
                    </button>
                    <button
                      type="button"
                      disabled={testingModel || !modelIdInput.trim()}
                      onClick={async () => {
                        setTestingModel(true);
                        setNotice(null);
                        try {
                          const res = await onTestModel({
                            profile_id: selectedProfileId !== 'new' ? selectedProfileId : undefined,
                            provider: providerInput,
                            api_protocol: apiProtocolInput,
                            model_id: modelIdInput.trim(),
                            credential_handle: resolvedCredHandle,
                            ...(apiKeyInput.trim() ? { api_key: apiKeyInput.trim() } : {}),
                            ...(baseUrlInput.trim() ? { base_url: baseUrlInput.trim() } : {}),
                            ...(allowPrivateInput ? { allow_private_host: true } : {}),
                            reasoning_effort: reasoningInput,
                          });
                          setNotice(
                            res.ok
                              ? locale === 'en-US'
                                ? `Connected (${res.model}, ${res.latency_ms}ms)`
                                : `连接顺畅（${res.model}，${res.latency_ms}ms）`
                              : (res.message ?? '连接失败'),
                          );
                        } finally {
                          setTestingModel(false);
                        }
                      }}
                      className="ailora-hit rounded-xl px-4 text-xs cursor-pointer disabled:opacity-50"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {testingModel
                        ? locale === 'en-US'
                          ? 'Testing…'
                          : '正在试连…'
                        : locale === 'en-US'
                          ? 'Test Connection'
                          : '测试连接'}
                    </button>
                  </div>
                </form>

                {/* Collapsible Scenario Model Routing */}
                <div
                  className="rounded-2xl overflow-hidden"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setShowScenarioMap((v) => !v)}
                    className="w-full flex items-center justify-between px-4 py-3 text-xs font-medium border-0 bg-transparent cursor-pointer"
                    style={{ color: 'var(--ailora-text-primary)' }}
                  >
                    <span>
                      {locale === 'en-US' ? 'Task-Based Model Assignment' : '按事项分派不同模型'}
                    </span>
                    {showScenarioMap ? (
                      <ChevronDown size={15} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={15} aria-hidden="true" />
                    )}
                  </button>
                  {showScenarioMap ? (
                    <div
                      className="px-4 pb-4 pt-1 space-y-2.5"
                      style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                    >
                      {(
                        [
                          [
                            'dialogue',
                            locale === 'en-US' ? 'Daily Conversation' : '日常聊天与陪伴',
                          ],
                          [
                            'creation',
                            locale === 'en-US' ? 'Apps & Deep Writing' : '应用搭建与深度创作',
                          ],
                          ['steward', locale === 'en-US' ? 'Memory Tidying' : '记忆整理与回顾'],
                          ['watch', locale === 'en-US' ? 'Watch Check-ins' : '关注巡检与跟进'],
                          [
                            'quick',
                            locale === 'en-US' ? 'Titles & Light Tasks' : '标题归纳与轻快分流',
                          ],
                        ] as ReadonlyArray<readonly [keyof ScenarioAssignments, string]>
                      ).map(([key, label]) => {
                        const scenarioKey = key as ModelScenario;
                        const defaultEffort: ReasoningEffort =
                          scenarioKey === 'steward' || scenarioKey === 'quick' ? 'off' : 'default';
                        const scenarioEffort =
                          studioDraft.scenarioReasoning?.[scenarioKey] ?? defaultEffort;
                        return (
                          <div
                            key={key}
                            className="flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                          >
                            <span
                              className="text-xs"
                              style={{ color: 'var(--ailora-text-secondary)' }}
                            >
                              {label}
                            </span>
                            <div className="flex items-center gap-2">
                              <select
                                value={studioDraft.assignments[key] ?? ''}
                                onChange={(e) => {
                                  const nextVal = e.target.value || null;
                                  void handleSaveStudioAssignments(
                                    { ...studioDraft.assignments, [key]: nextVal },
                                    studioDraft.defaultProfileId,
                                  );
                                }}
                                className="w-36 sm:w-40 rounded-lg px-2.5 py-1.5 text-xs"
                                style={{
                                  background: 'var(--ailora-surface-paper)',
                                  border: '1px solid var(--ailora-border-strong)',
                                  color: 'var(--ailora-text-primary)',
                                }}
                              >
                                <option value="">
                                  {locale === 'en-US' ? '(Follow Default)' : '（跟随默认模型）'}
                                </option>
                                {studioDraft.profiles.map((p) => (
                                  <option key={p.id} value={p.id}>
                                    {p.name}
                                  </option>
                                ))}
                              </select>
                              <select
                                aria-label={`${label} 思索深度`}
                                value={scenarioEffort}
                                onChange={(e) => {
                                  const nextEffort = e.target.value as ReasoningEffort;
                                  void handleSaveStudioAssignments(
                                    studioDraft.assignments,
                                    studioDraft.defaultProfileId,
                                    {
                                      ...(studioDraft.scenarioReasoning ?? {}),
                                      [scenarioKey]: nextEffort,
                                    },
                                  );
                                }}
                                className="w-24 rounded-lg px-2 py-1.5 text-xs"
                                style={{
                                  background: 'var(--ailora-surface-paper)',
                                  border: '1px solid var(--ailora-border-strong)',
                                  color: 'var(--ailora-text-primary)',
                                }}
                              >
                                {REASONING_OPTIONS.map((ro) => (
                                  <option key={ro.value} value={ro.value}>
                                    {locale === 'en-US' ? ro.labelEn : ro.labelZh}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>

                {/* Collapsible Avatar Image Generation Endpoint */}
                <div
                  className="rounded-2xl overflow-hidden"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setShowMediaSection((v) => !v)}
                    className="w-full flex items-center justify-between px-4 py-3 text-xs font-medium border-0 bg-transparent cursor-pointer"
                    style={{ color: 'var(--ailora-text-primary)' }}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Sparkles
                        size={13}
                        aria-hidden="true"
                        style={{ color: 'var(--ailora-accent-seal)' }}
                      />
                      <span>
                        {locale === 'en-US'
                          ? 'Portrait Image Generation (Optional)'
                          : '虚拟形象与画作生成接口（可选）'}
                      </span>
                    </span>
                    {showMediaSection ? (
                      <ChevronDown size={15} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={15} aria-hidden="true" />
                    )}
                  </button>
                  {showMediaSection ? (
                    <div
                      className="px-4 pb-4 pt-2 space-y-3 text-xs"
                      style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
                    >
                      <div className="flex items-center justify-between">
                        <span style={{ color: 'var(--ailora-text-secondary)' }}>
                          {locale === 'en-US'
                            ? 'Enable dedicated image generation endpoint'
                            : '在换装和定妆时优先使用指定生图模型'}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={mediaEnabled}
                          onClick={() => setMediaEnabled((v) => !v)}
                          className="ailora-switch"
                        >
                          <span className="ailora-switch-thumb" />
                        </button>
                      </div>
                      <label className="block space-y-1">
                        <span style={{ color: 'var(--ailora-text-muted)' }}>
                          {locale === 'en-US' ? 'Model Source' : '选用模型来源'}
                        </span>
                        <select
                          value={mediaProfileId}
                          onChange={(e) => setMediaProfileId(e.target.value)}
                          className="w-full rounded-xl px-3 py-2 text-xs"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            border: '1px solid var(--ailora-border-strong)',
                            color: 'var(--ailora-text-primary)',
                          }}
                        >
                          <option value="">
                            {locale === 'en-US'
                              ? 'Custom standalone image endpoint'
                              : '自定义独立生图接口'}
                          </option>
                          {studioDraft.profiles.map((p) => (
                            <option key={p.id} value={p.id}>
                              {locale === 'en-US'
                                ? `Reuse profile: ${p.name}`
                                : `复用档案：${p.name}`}
                            </option>
                          ))}
                        </select>
                      </label>
                      {!mediaProfileId ? (
                        <>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                            <input
                              type="text"
                              value={mediaModelId}
                              onChange={(e) => setMediaModelId(e.target.value)}
                              placeholder="gpt-image-1"
                              className="rounded-xl px-3 py-2 text-xs ailora-mono"
                              style={{
                                background: 'var(--ailora-surface-paper)',
                                border: '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            />
                            <input
                              type="url"
                              value={mediaBaseUrl}
                              onChange={(e) => setMediaBaseUrl(e.target.value)}
                              placeholder="https://api.openai.com/v1"
                              className="rounded-xl px-3 py-2 text-xs ailora-mono"
                              style={{
                                background: 'var(--ailora-surface-paper)',
                                border: '1px solid var(--ailora-border-strong)',
                                color: 'var(--ailora-text-primary)',
                              }}
                            />
                          </div>
                          <input
                            type="password"
                            value={mediaApiKeyInput}
                            onChange={(e) => setMediaApiKeyInput(e.target.value)}
                            placeholder={
                              modelConfig?.configured_handles.includes('cred://media_gen')
                                ? '••••••••（留空则沿用已保存密钥）'
                                : '生图接口密钥'
                            }
                            className="w-full rounded-xl px-3 py-2 text-xs"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              border: '1px solid var(--ailora-border-strong)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          />
                        </>
                      ) : null}
                      <button
                        type="button"
                        onClick={() =>
                          void onSaveModelStudio({
                            studio: {
                              ...studioDraft,
                              mediaGeneration: buildNextMediaConfig(),
                            },
                            ...(!mediaProfileId && mediaApiKeyInput.trim()
                              ? { inline_secrets: { 'cred://media_gen': mediaApiKeyInput.trim() } }
                              : {}),
                          }).then(() => {
                            setMediaApiKeyInput('');
                            setNotice(locale === 'en-US' ? 'Saved.' : '生图接口配置已保存。');
                          })
                        }
                        className="rounded-xl px-4 py-2 text-xs font-medium border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {copy.docSaveBtn}
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* 3. Memory & Rhythm */}
            {activeTab === 'memory' ? (
              <div className="space-y-4">
                <div
                  className="rounded-2xl p-4 space-y-2"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="text-xs font-medium">
                        {locale === 'en-US' ? 'Pause Recording New Memories' : '暂缓记录新记忆'}
                      </div>
                      <p
                        className="text-[11px] m-0 mt-1 leading-relaxed"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {locale === 'en-US'
                          ? `Stops capturing new daily facts into long-term memory; existing notes remain untouched. ${copy.memoryHonesty}`
                          : `开启后只暂缓记下新的日常片段，不会删掉已经记住的事。「${copy.memoryHonesty}」`}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={memoryPaused}
                      onClick={() => onToggleMemoryPaused(!memoryPaused)}
                      className="ailora-switch"
                    >
                      <span className="ailora-switch-thumb" />
                    </button>
                  </div>
                </div>

                <div
                  className="rounded-2xl p-4 space-y-3"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="text-xs font-medium">
                        {locale === 'en-US' ? 'Quiet Night Hours' : '开启夜间静谧时段'}
                      </div>
                      <p
                        className="text-[11px] m-0 mt-1"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {locale === 'en-US'
                          ? 'Companion presence rests quietly during night hours and holds non-urgent reminders.'
                          : '开启后，这段夜深时间里小像会切换为安静静候，非紧急提醒不打扰休息。'}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label={locale === 'en-US' ? 'Quiet Night Hours' : '开启夜间静谧时段'}
                      aria-checked={uiPrefs.quiet_hours_enabled}
                      onClick={() =>
                        onPatchUiPrefs({ quiet_hours_enabled: !uiPrefs.quiet_hours_enabled })
                      }
                      className="ailora-switch"
                    >
                      <span className="ailora-switch-thumb" />
                    </button>
                  </div>
                  {uiPrefs.quiet_hours_enabled ? (
                    <div className="flex items-center gap-2 text-xs pt-1">
                      <input
                        type="time"
                        aria-label={locale === 'en-US' ? 'Quiet hours start' : '静谧开始时间'}
                        value={uiPrefs.quiet_hours_start}
                        onChange={(e) => onPatchUiPrefs({ quiet_hours_start: e.target.value })}
                        className="rounded-xl px-3 py-1.5"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                      <span style={{ color: 'var(--ailora-text-muted)' }}>—</span>
                      <input
                        type="time"
                        aria-label={locale === 'en-US' ? 'Quiet hours end' : '静谧结束时间'}
                        value={uiPrefs.quiet_hours_end}
                        onChange={(e) => onPatchUiPrefs({ quiet_hours_end: e.target.value })}
                        className="rounded-xl px-3 py-1.5"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                    </div>
                  ) : null}
                </div>

                <div
                  className="rounded-2xl p-4 space-y-3"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="text-xs font-medium">
                        {locale === 'en-US' ? 'Daily Gentle Check-in Cap' : '开启每日主动提醒'}
                      </div>
                      <p
                        className="text-[11px] m-0 mt-1"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {locale === 'en-US'
                          ? 'Controls how often scheduled follow-ups and goal digests surface proactively each day.'
                          : '当关注事项有变化或约定到点时轻声递上简报；关闭后仅在你打开查看时呈现。'}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label={
                        locale === 'en-US' ? 'Daily Gentle Check-in Cap' : '开启每日主动提醒'
                      }
                      aria-checked={uiPrefs.proactive_reminders_enabled}
                      onClick={() =>
                        onPatchUiPrefs({
                          proactive_reminders_enabled: !uiPrefs.proactive_reminders_enabled,
                        })
                      }
                      className="ailora-switch"
                    >
                      <span className="ailora-switch-thumb" />
                    </button>
                  </div>
                  {uiPrefs.proactive_reminders_enabled ? (
                    <div className="space-y-2.5">
                      <div className="grid grid-cols-3 gap-2">
                        {[1, 3, 6].map((cap) => (
                          <button
                            key={cap}
                            type="button"
                            onClick={() => onPatchUiPrefs({ max_proactive_per_day: cap })}
                            className="ailora-hit rounded-xl text-xs cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              border:
                                uiPrefs.max_proactive_per_day === cap
                                  ? '1.5px solid var(--ailora-accent-seal)'
                                  : '1px solid var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {locale === 'en-US' ? `Up to ${cap}/day` : `每日最多 ${cap} 次`}
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center gap-2 text-xs">
                        <span style={{ color: 'var(--ailora-text-secondary)' }}>
                          {locale === 'en-US'
                            ? 'Custom daily limit (1–12):'
                            : '自定义每日上限（1–12）：'}
                        </span>
                        <input
                          type="number"
                          min={1}
                          max={12}
                          value={customProactiveInput}
                          onChange={(e) => {
                            setCustomProactiveInput(e.target.value);
                            const n = Number.parseInt(e.target.value, 10);
                            if (Number.isFinite(n) && n >= 1 && n <= 12) {
                              onPatchUiPrefs({ max_proactive_per_day: n });
                            }
                          }}
                          className="w-20 rounded-xl px-2.5 py-1.5 text-xs ailora-mono"
                          style={{
                            background: 'var(--ailora-surface-paper)',
                            border: '1px solid var(--ailora-border-strong)',
                            color: 'var(--ailora-text-primary)',
                          }}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>

                {onRunHousekeeping ? (
                  <div
                    className="rounded-2xl p-4 flex items-center justify-between gap-4"
                    style={{ background: 'var(--ailora-surface-elevated)' }}
                  >
                    <div>
                      <div className="text-xs font-medium">
                        {locale === 'en-US'
                          ? 'Memory & Cache Housekeeping'
                          : '记忆与工作区例行整理'}
                      </div>
                      <p
                        className="text-[11px] m-0 mt-1"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {locale === 'en-US'
                          ? 'Clean duplicate fragments, refresh MEMORY.md sections, and clear expired temp tasks.'
                          : '手动整理重复碎片、同步手稿分栏并清理过期的临时缓存。'}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={housekeepingBusy}
                      onClick={async () => {
                        setHousekeepingBusy(true);
                        try {
                          const r = await onRunHousekeeping();
                          setNotice(
                            locale === 'en-US'
                              ? `Tidied: ${r.prunedNoiseClaims + r.deduplicatedClaims} duplicates cleaned.`
                              : `整理完成：归并 ${r.deduplicatedClaims} 条重复、清理 ${r.prunedNoiseClaims} 条碎片。`,
                          );
                        } finally {
                          setHousekeepingBusy(false);
                        }
                      }}
                      className="ailora-hit shrink-0 rounded-xl px-3.5 text-xs font-medium cursor-pointer disabled:opacity-50"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {housekeepingBusy
                        ? locale === 'en-US'
                          ? 'Tidying…'
                          : '整理中…'
                        : locale === 'en-US'
                          ? 'Tidy Now'
                          : '立即整理记忆与缓存'}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 4. Security, Safe Vault & Permission Boundaries */}
            {activeTab === 'security' ? (
              <div className="space-y-4">
                <section
                  className="rounded-2xl p-4 space-y-3"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium">
                      <KeyRound
                        size={14}
                        aria-hidden="true"
                        style={{ color: 'var(--ailora-accent-seal)' }}
                      />
                      <span>{locale === 'en-US' ? 'Safe Secret Vault' : '安全凭据箱'}</span>
                    </div>
                    <span className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                      {vaultCredentials?.vault_unlocked
                        ? locale === 'en-US'
                          ? 'Encrypted at rest'
                          : '已加密锁存'
                        : locale === 'en-US'
                          ? 'Vault sealed'
                          : '未解锁'}
                    </span>
                  </div>
                  <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {locale === 'en-US'
                      ? 'Store tokens or keys here; models and sandboxed apps only see cred:// handles, never raw values.'
                      : '存入的凭据会在加密后安全隔离；模型与沙盒应用仅能引用句柄名，无法读取明文。'}
                  </p>

                  {vaultCredentials && vaultCredentials.items.length > 0 ? (
                    <ul className="space-y-1.5 list-none p-0 m-0">
                      {vaultCredentials.items.map((item) => (
                        <li
                          key={item.handle}
                          className="flex items-center justify-between rounded-xl px-3 py-2 text-xs"
                          style={{ background: 'var(--ailora-surface-paper)' }}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="ailora-mono truncate">{item.handle}</span>
                            <span
                              className="rounded-full px-2 py-0.5 text-[10px]"
                              style={{
                                background: 'var(--ailora-surface-subtle)',
                                color: 'var(--ailora-text-secondary)',
                              }}
                            >
                              {item.kind === 'model'
                                ? locale === 'en-US'
                                  ? 'Model'
                                  : '模型密钥'
                                : locale === 'en-US'
                                  ? 'Custom'
                                  : '自定义'}
                            </span>
                          </div>
                          {item.kind === 'custom' && onDeleteCredential ? (
                            <button
                              type="button"
                              aria-label={`${copy.branchDelete} ${item.alias}`}
                              onClick={async () => {
                                await onDeleteCredential(item.alias);
                                setNotice(
                                  locale === 'en-US' ? 'Credential removed.' : '凭据已移除。',
                                );
                              }}
                              className="icon-btn min-w-[28px] min-h-[28px]"
                              style={{ color: 'var(--ailora-accent-danger)' }}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  {onSaveCredential ? (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const alias = credAliasInput
                          .trim()
                          .replace(/^cred:\/\//i, '')
                          .replace(/[^a-zA-Z0-9_.-]/g, '_');
                        if (!alias || !credSecretInput.trim()) return;
                        setSavingCred(true);
                        try {
                          await onSaveCredential(`cred://${alias}`, credSecretInput.trim());
                          setCredAliasInput('');
                          setCredSecretInput('');
                          setNotice(
                            locale === 'en-US'
                              ? 'Saved to vault.'
                              : `凭据 cred://${alias} 已加密存入。`,
                          );
                        } finally {
                          setSavingCred(false);
                        }
                      }}
                      className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1"
                    >
                      <input
                        type="text"
                        value={credAliasInput}
                        onChange={(e) => setCredAliasInput(e.target.value)}
                        placeholder={
                          locale === 'en-US' ? 'Alias (e.g. github)' : '别名（如 github_token）'
                        }
                        className="rounded-xl px-3 py-2 text-xs ailora-mono"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                      <input
                        type="password"
                        value={credSecretInput}
                        onChange={(e) => setCredSecretInput(e.target.value)}
                        placeholder={locale === 'en-US' ? 'Secret value' : '输入密钥明文'}
                        className="rounded-xl px-3 py-2 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      />
                      <button
                        type="submit"
                        disabled={savingCred || !credAliasInput.trim() || !credSecretInput.trim()}
                        className="ailora-hit rounded-xl px-3 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
                        style={{
                          background: 'var(--ailora-accent-seal)',
                          color: 'var(--ailora-accent-seal-ink)',
                        }}
                      >
                        {locale === 'en-US' ? 'Save Secret' : '加密存入'}
                      </button>
                    </form>
                  ) : null}
                </section>

                <section
                  className="rounded-2xl p-4 space-y-3"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="text-xs font-medium">
                    {locale === 'en-US' ? 'Permission Boundaries' : '请示与权限边界'}
                  </div>
                  <div className="space-y-2 text-xs">
                    <div className="flex items-center justify-between gap-3">
                      <span>{locale === 'en-US' ? 'Web & Doc Reading' : '网页读取与外部查询'}</span>
                      <select
                        value={approvalPolicy?.web_fetch ?? 'auto'}
                        onChange={(e) =>
                          void onPatchApprovalPolicy?.({
                            web_fetch: e.target.value as 'auto' | 'ask',
                          })
                        }
                        className="w-40 rounded-lg px-2.5 py-1.5 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <option value="auto">
                          {locale === 'en-US' ? 'Allow silently' : '默认允许直接查看'}
                        </option>
                        <option value="ask">
                          {locale === 'en-US' ? 'Ask before fetch' : '每次先向我请示'}
                        </option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span>
                        {locale === 'en-US' ? 'Workspace File Editing' : '工作区文档与代码修改'}
                      </span>
                      <select
                        value={approvalPolicy?.workspace_write ?? 'auto'}
                        onChange={(e) =>
                          void onPatchApprovalPolicy?.({
                            workspace_write: e.target.value as 'auto' | 'ask',
                          })
                        }
                        className="w-40 rounded-lg px-2.5 py-1.5 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <option value="auto">
                          {locale === 'en-US' ? 'Within workspace' : '工作区内直接完成'}
                        </option>
                        <option value="ask">
                          {locale === 'en-US' ? 'Ask before write' : '写入前先向我请示'}
                        </option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <span>
                        {locale === 'en-US' ? 'Sandboxed Script Run' : '沙盒脚本与命令执行'}
                      </span>
                      <select
                        value={approvalPolicy?.sandbox_exec ?? 'ask'}
                        onChange={(e) =>
                          void onPatchApprovalPolicy?.({
                            sandbox_exec: e.target.value as 'ask' | 'allow',
                          })
                        }
                        className="w-40 rounded-lg px-2.5 py-1.5 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <option value="ask">
                          {locale === 'en-US' ? 'Always ask first' : '执行前向我请示'}
                        </option>
                        <option value="allow">
                          {locale === 'en-US' ? 'Allow in sandbox' : '沙盒内自动运行'}
                        </option>
                      </select>
                    </div>

                    <div
                      className="flex items-center justify-between pt-2"
                      style={{
                        borderTop: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-secondary)',
                      }}
                    >
                      <span>
                        {locale === 'en-US' ? 'External Emails & Messages' : '对外发信与公开发布'}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11px]">
                        <Lock size={12} aria-hidden="true" />
                        <span>{locale === 'en-US' ? 'Always ask' : '始终必须请示'}</span>
                      </span>
                    </div>
                    <div
                      className="flex items-center justify-between"
                      style={{ color: 'var(--ailora-text-secondary)' }}
                    >
                      <span>
                        {locale === 'en-US'
                          ? 'Payments & Irreversible Delete'
                          : '支付、删库与高危外发'}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11px]">
                        <Lock size={12} aria-hidden="true" />
                        <span>{locale === 'en-US' ? 'Strict once-only' : '严格逐次当面确认'}</span>
                      </span>
                    </div>
                  </div>
                </section>

                <section
                  className="rounded-2xl p-4 space-y-2.5"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="text-xs font-medium">
                    {locale === 'en-US' ? 'Granted Authorizations' : '已授予的持久权限'}
                  </div>
                  {approvals.filter((a) => a.status === 'approved').length === 0 ? (
                    <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                      {locale === 'en-US'
                        ? 'No standing capability grants recorded yet.'
                        : '眼下没有尚在生效的授权记录。'}
                    </p>
                  ) : (
                    <ul className="space-y-1.5 list-none p-0 m-0">
                      {approvals
                        .filter((a) => a.status === 'approved')
                        .map((a) => (
                          <li
                            key={a.id}
                            className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                            style={{ background: 'var(--ailora-surface-paper)' }}
                          >
                            <div className="min-w-0">
                              <div className="truncate font-medium">{a.impact_summary}</div>
                              <div
                                className="text-[11px] truncate ailora-mono"
                                style={{ color: 'var(--ailora-text-muted)' }}
                              >
                                {a.connector} · {a.scope}
                              </div>
                            </div>
                            {onRevokeApproval ? (
                              <button
                                type="button"
                                onClick={() => void onRevokeApproval(a.id)}
                                className="shrink-0 rounded-lg px-2.5 py-1 text-xs border-0 cursor-pointer"
                                style={{
                                  background: 'var(--ailora-surface-subtle)',
                                  color: 'var(--ailora-accent-danger)',
                                }}
                              >
                                {locale === 'en-US' ? 'Revoke' : '撤销'}
                              </button>
                            ) : null}
                          </li>
                        ))}
                    </ul>
                  )}
                </section>
              </div>
            ) : null}

            {/* 5. Token & Cost Usage Breakdown */}
            {activeTab === 'usage' ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US' ? 'Time Window' : '统计周期'}
                  </span>
                  <div className="flex gap-1.5">
                    {(
                      [
                        ['today', locale === 'en-US' ? 'Today' : '今日'],
                        ['7d', locale === 'en-US' ? '7 Days' : '近 7 天'],
                        ['30d', locale === 'en-US' ? '30 Days' : '近 30 天'],
                        ['all', locale === 'en-US' ? 'All Time' : '全部'],
                      ] as ReadonlyArray<readonly [UsageRange, string]>
                    ).map(([rng, label]) => (
                      <button
                        key={rng}
                        type="button"
                        disabled={loadingUsage}
                        onClick={async () => {
                          if (!onChangeUsageRange) return;
                          setLoadingUsage(true);
                          try {
                            await onChangeUsageRange(rng);
                          } finally {
                            setLoadingUsage(false);
                          }
                        }}
                        className="rounded-xl px-3 py-1.5 text-xs cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          border:
                            usageRange === rng
                              ? '1.5px solid var(--ailora-accent-seal)'
                              : '1px solid var(--ailora-border-subtle)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div
                    className="rounded-2xl p-3 space-y-1"
                    style={{ background: 'var(--ailora-surface-elevated)' }}
                  >
                    <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                      {locale === 'en-US' ? 'Calls' : '调用次数'}
                    </div>
                    <div className="text-base font-medium ailora-mono">
                      {usageBreakdown?.totals.calls ?? 0}
                    </div>
                  </div>
                  <div
                    className="rounded-2xl p-3 space-y-1"
                    style={{ background: 'var(--ailora-surface-elevated)' }}
                  >
                    <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                      {locale === 'en-US' ? 'Input / Output' : '输入 / 输出 Tokens'}
                    </div>
                    <div className="text-xs font-medium ailora-mono">
                      {(usageBreakdown?.totals.input_tokens ?? 0).toLocaleString()} /{' '}
                      {(usageBreakdown?.totals.output_tokens ?? 0).toLocaleString()}
                    </div>
                  </div>
                  <div
                    className="rounded-2xl p-3 space-y-1"
                    style={{ background: 'var(--ailora-surface-elevated)' }}
                  >
                    <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                      {locale === 'en-US' ? 'Cache Hit Rate' : '前缀缓存命中率'}
                    </div>
                    <div className="text-base font-medium ailora-mono">
                      {Math.round((usageBreakdown?.totals.cache_hit_rate ?? 0) * 100)}%
                    </div>
                  </div>
                  <div
                    className="rounded-2xl p-3 space-y-1"
                    style={{ background: 'var(--ailora-surface-elevated)' }}
                  >
                    <div className="text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                      {locale === 'en-US' ? 'Estimated Cost' : '估算费用'}
                    </div>
                    <div className="text-base font-medium ailora-mono">
                      ${(usageBreakdown?.totals.cost_usd ?? 0).toFixed(4)}
                    </div>
                  </div>
                </div>

                <section
                  className="rounded-2xl p-4 space-y-2.5"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="text-xs font-medium">
                    {locale === 'en-US' ? 'By Purpose' : '按事项分布'}
                  </div>
                  {!usageBreakdown || usageBreakdown.by_plane.length === 0 ? (
                    <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                      {locale === 'en-US'
                        ? 'No usage logged in this range yet.'
                        : '当前时段暂无用量记录。'}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {usageBreakdown.by_plane.map((row) => (
                        <div
                          key={row.plane}
                          className="flex items-center justify-between rounded-xl px-3 py-2 text-xs"
                          style={{ background: 'var(--ailora-surface-paper)' }}
                        >
                          <span>
                            {locale === 'en-US'
                              ? (PLANE_LABELS_EN[row.plane] ?? row.plane)
                              : (PLANE_LABELS_ZH[row.plane] ?? row.plane)}
                          </span>
                          <span
                            className="ailora-mono text-[11px]"
                            style={{ color: 'var(--ailora-text-secondary)' }}
                          >
                            {row.calls} 次 ·{' '}
                            {(row.input_tokens + row.output_tokens).toLocaleString()} tok · $
                            {row.cost_usd.toFixed(4)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section
                  className="rounded-2xl p-4 space-y-2.5"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="text-xs font-medium">
                    {locale === 'en-US' ? 'By Model' : '按模型明细'}
                  </div>
                  {!usageBreakdown || usageBreakdown.by_model.length === 0 ? (
                    <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                      {locale === 'en-US' ? 'No model calls recorded yet.' : '暂无模型调用明细。'}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {usageBreakdown.by_model.map((row, idx) => (
                        <div
                          key={`${row.plane}-${row.provider}-${row.model}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                          style={{ background: 'var(--ailora-surface-paper)' }}
                        >
                          <div className="min-w-0">
                            <div className="truncate ailora-mono font-medium">{row.model}</div>
                            <div
                              className="text-[11px]"
                              style={{ color: 'var(--ailora-text-muted)' }}
                            >
                              {locale === 'en-US'
                                ? (PLANE_LABELS_EN[row.plane] ?? row.plane)
                                : (PLANE_LABELS_ZH[row.plane] ?? row.plane)}{' '}
                              · {row.provider}
                            </div>
                          </div>
                          <span className="shrink-0 ailora-mono text-[11px]">
                            {row.calls} 次 · ${row.costUsd.toFixed(4)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            ) : null}

            {/* 6. Devices, Backup & Safe Reset */}
            {activeTab === 'devices' ? (
              <div className="space-y-4">
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span
                      className="text-xs font-medium"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {locale === 'en-US' ? 'Paired Devices' : '已连接的设备'}
                    </span>
                    <button
                      type="button"
                      onClick={() => void onCreateInvite()}
                      className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium border-0 cursor-pointer"
                      style={{
                        background: 'var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal-ink)',
                      }}
                    >
                      <QrCode size={13} aria-hidden="true" />
                      <span>{locale === 'en-US' ? 'Scan to Pair Device' : '扫码添加新设备'}</span>
                    </button>
                  </div>

                  {latestInvite ? (
                    <div
                      className="rounded-2xl p-4 flex flex-col sm:flex-row items-center gap-4"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                      }}
                    >
                      {qrDataUrl ? (
                        <img
                          src={qrDataUrl}
                          alt="Pairing QR Code"
                          width={156}
                          height={156}
                          className="rounded-xl shrink-0"
                        />
                      ) : null}
                      <div className="space-y-2 text-xs min-w-0 flex-1">
                        <div className="ailora-serif text-sm font-medium">
                          {locale === 'en-US'
                            ? 'Scan with phone or browser'
                            : '用手机或另一台设备的浏览器扫码'}
                        </div>
                        <div
                          className="ailora-mono text-[11px] space-y-0.5"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          <div>
                            {locale === 'en-US' ? 'ID: ' : '配对号：'}
                            {latestInvite.invite_id}
                          </div>
                          <div>
                            {locale === 'en-US' ? 'Code: ' : '一次性口令：'}
                            {latestInvite.one_time_secret}
                          </div>
                        </div>
                        {pairUrl ? (
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(pairUrl);
                              setCopiedPairUrl(true);
                              window.setTimeout(() => setCopiedPairUrl(false), 1800);
                            }}
                            className="inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs border-0 cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {copiedPairUrl ? (
                              <Check size={12} aria-hidden="true" />
                            ) : (
                              <Copy size={12} aria-hidden="true" />
                            )}
                            <span>
                              {copiedPairUrl
                                ? locale === 'en-US'
                                  ? 'Copied'
                                  : '已复制链接'
                                : locale === 'en-US'
                                  ? 'Copy Pair Link'
                                  : '复制接入链接'}
                            </span>
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  <ul className="space-y-1.5 list-none p-0 m-0">
                    {devices.map((dev) => (
                      <li
                        key={dev.id}
                        className="flex items-center justify-between rounded-xl px-3.5 py-2.5 text-xs"
                        style={{ background: 'var(--ailora-surface-elevated)' }}
                      >
                        <span>{dev.name}</span>
                        {currentDeviceId && dev.id === currentDeviceId ? (
                          <span
                            className="rounded-full px-2 py-0.5 text-[11px]"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-text-secondary)',
                            }}
                          >
                            {locale === 'en-US' ? 'This device' : '当前设备'}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void onRevokeDevice(dev.id)}
                            className="rounded-lg px-2 py-1 text-xs cursor-pointer border-0 bg-transparent"
                            style={{ color: 'var(--ailora-accent-danger)' }}
                          >
                            {locale === 'en-US' ? 'Remove' : '移除'}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>

                <section
                  className="rounded-2xl p-4 space-y-2.5"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div
                    className="text-xs font-medium"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US' ? 'Backup & Transfer' : '个人数据备份与迁出'}
                  </div>
                  <p
                    className="text-[11px] m-0 leading-relaxed"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {locale === 'en-US'
                      ? 'Includes conversations, identity/memory manuscripts, goals, routines, collection items, apps, and reading prefs (secrets stay excluded).'
                      : '备份包含：全部对话与分支、自述/心性/记忆手稿、关注目标与约定、收藏文稿及应用清单与外观偏好；安全凭据箱中的密钥明文不会随导出文件泄露。'}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void onExportBackup()}
                      className="ailora-hit rounded-xl px-3.5 text-xs font-medium cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {locale === 'en-US' ? 'Export Backup' : '导出备份文件'}
                    </button>
                    <input
                      ref={restoreInputRef}
                      type="file"
                      accept="application/json"
                      className="hidden"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        try {
                          const raw = await file.text();
                          await onRestoreBackup(JSON.parse(raw) as Record<string, unknown>);
                          setNotice(locale === 'en-US' ? 'Restored cleanly.' : '备份已恢复完成。');
                        } catch (err) {
                          setNotice(err instanceof Error ? err.message : 'Restore failed');
                        }
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => restoreInputRef.current?.click()}
                      className="ailora-hit rounded-xl px-3.5 text-xs font-medium cursor-pointer"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {locale === 'en-US' ? 'Restore Backup' : '从备份文件恢复'}
                    </button>
                  </div>
                </section>

                {onSystemReset ? (
                  <section
                    className="rounded-2xl p-4 space-y-2.5"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-medium">
                        <RotateCcw
                          size={13}
                          aria-hidden="true"
                          style={{ color: 'var(--ailora-accent-danger)' }}
                        />
                        <span>
                          {locale === 'en-US'
                            ? 'Reset Workspace to Initial State'
                            : '重置为初始状态'}
                        </span>
                      </div>
                      {!resetPanelOpen ? (
                        <button
                          type="button"
                          onClick={() => {
                            setResetConfirmInput('');
                            setResetPanelOpen(true);
                          }}
                          className="rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer"
                          style={{
                            background: 'var(--ailora-surface-subtle)',
                            color: 'var(--ailora-accent-danger)',
                          }}
                        >
                          {locale === 'en-US' ? 'Reset…' : '清空并重新开始'}
                        </button>
                      ) : null}
                    </div>
                    {resetPanelOpen ? (
                      <div className="space-y-3 pt-1 text-xs">
                        <p
                          className="m-0 leading-relaxed"
                          style={{ color: 'var(--ailora-text-secondary)' }}
                        >
                          {locale === 'en-US'
                            ? 'Clears all threads, memories, goals, footmarks, and collection artifacts cleanly. Export a backup first if you may want them later.'
                            : '将清空对话、记忆手稿、关注目标、足迹与收藏应用，回到初见状态。建议先导出一份备份再继续。'}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={resetKeepModels}
                              onChange={(e) => setResetKeepModels(e.target.checked)}
                            />
                            <span>
                              {locale === 'en-US'
                                ? 'Keep configured models & secrets'
                                : '保留已配置好的模型档案与密钥'}
                            </span>
                          </label>
                          <button
                            type="button"
                            onClick={() => void onExportBackup()}
                            className="rounded-xl px-3 py-1 text-xs border-0 cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {locale === 'en-US' ? 'Export Backup First' : '先导出一份备份'}
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            value={resetConfirmInput}
                            onChange={(e) => setResetConfirmInput(e.target.value)}
                            placeholder={
                              locale === 'en-US' ? 'Type RESET to confirm' : '输入 RESET 确认清空'
                            }
                            className="flex-1 min-w-[160px] rounded-xl px-3 py-2 text-xs ailora-mono"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              border: '1px solid var(--ailora-border-strong)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          />
                          <button
                            type="button"
                            disabled={
                              resettingWorkspace ||
                              resetConfirmInput.trim().toUpperCase() !== 'RESET'
                            }
                            onClick={async () => {
                              setResettingWorkspace(true);
                              try {
                                await onSystemReset({
                                  confirm: 'RESET',
                                  keep_models: resetKeepModels,
                                });
                                setResetPanelOpen(false);
                                setResetConfirmInput('');
                              } finally {
                                setResettingWorkspace(false);
                              }
                            }}
                            className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-40"
                            style={{
                              background: 'var(--ailora-accent-danger)',
                              color: '#ffffff',
                            }}
                          >
                            {resettingWorkspace
                              ? locale === 'en-US'
                                ? 'Resetting…'
                                : '正在重置…'
                              : locale === 'en-US'
                                ? 'Confirm Reset'
                                : '确认彻底重置'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setResetPanelOpen(false);
                              setResetConfirmInput('');
                            }}
                            className="rounded-xl px-3 py-2 text-xs border-0 cursor-pointer"
                            style={{
                              background: 'var(--ailora-surface-subtle)',
                              color: 'var(--ailora-text-primary)',
                            }}
                          >
                            {locale === 'en-US' ? 'Cancel' : '取消'}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </section>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </dialog>
  );
}

import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Laptop,
  Palette,
  Plus,
  QrCode,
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
  DeviceRecord,
  FontScale,
  LocaleCode,
  MediaGenerationConfig,
  ModelConfigState,
  ModelProfile,
  ModelStudioConfig,
  PairingInvitePayload,
  ProviderKind,
  ReasoningEffort,
  ScenarioAssignments,
  UiPrefs,
} from '../lib/types.js';
import { MODEL_PRESETS, type ModelPreset } from './OnboardingHero.js';

export interface SettingsDialogProps {
  readonly open: boolean;
  readonly copy: CopyBundle;
  readonly displayName: string;
  readonly themePref: ThemePreference;
  readonly locale: LocaleCode;
  readonly timezone: string;
  readonly uiPrefs: UiPrefs;
  readonly liveVideoEnabled: boolean;
  readonly isCustomAvatar?: boolean | undefined;
  readonly memoryPaused: boolean;
  readonly devices: readonly DeviceRecord[];
  readonly currentDeviceId?: string | null | undefined;
  readonly latestInvite: PairingInvitePayload | null;
  readonly modelConfig: ModelConfigState | null;
  readonly onClose: () => void;
  readonly onSaveDisplayName: (name: string) => Promise<void>;
  readonly onSelectTheme: (pref: ThemePreference) => void;
  readonly onSelectLocale: (locale: LocaleCode) => void;
  readonly onChangeTimezone: (timezone: string) => void;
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
  readonly onExportBackup: () => Promise<void>;
  readonly onRestoreBackup: (bundle: Record<string, unknown>) => Promise<void>;
}

const TIMEZONE_OPTIONS = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Europe/London',
  'Europe/Paris',
  'America/New_York',
  'America/Los_Angeles',
  'UTC',
];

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
  timezone,
  uiPrefs,
  liveVideoEnabled,
  isCustomAvatar = false,
  memoryPaused,
  devices,
  currentDeviceId = null,
  latestInvite,
  modelConfig,
  onClose,
  onSaveDisplayName,
  onSelectTheme,
  onSelectLocale,
  onChangeTimezone,
  onPatchUiPrefs,
  onToggleLiveVideo,
  onRestoreDefaultAvatar,
  onToggleMemoryPaused,
  onCreateInvite,
  onRevokeDevice,
  onSaveModelStudio,
  onTestModel,
  onExportBackup,
  onRestoreBackup,
}: SettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [activeTab, setActiveTab] = useState<'appearance' | 'models' | 'memory' | 'devices'>(
    'appearance',
  );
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
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [modelIdInput, setModelIdInput] = useState('deepseek-chat');
  const [baseUrlInput, setBaseUrlInput] = useState('https://api.deepseek.com/v1');
  const [allowPrivateInput, setAllowPrivateInput] = useState(false);
  const [reasoningInput, setReasoningInput] = useState<ReasoningEffort>('default');
  const [testingModel, setTestingModel] = useState(false);

  const [showScenarioMap, setShowScenarioMap] = useState(false);
  const [showMediaSection, setShowMediaSection] = useState(false);
  const [mediaEnabled, setMediaEnabled] = useState(false);
  const [mediaModelId, setMediaModelId] = useState('gpt-image-1');
  const [mediaBaseUrl, setMediaBaseUrl] = useState('https://api.openai.com/v1');
  const [mediaApiKeyInput, setMediaApiKeyInput] = useState('');

  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedPairUrl, setCopiedPairUrl] = useState(false);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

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
    setModelIdInput(p.modelId);
    setBaseUrlInput(p.baseUrl ?? '');
    setAllowPrivateInput(Boolean(p.allowPrivateHost));
    setReasoningInput(p.reasoningEffort ?? 'default');
    setApiKeyInput('');
  };

  useEffect(() => {
    const serverStudio = modelConfig?.studio;
    if (!serverStudio) return;
    setStudioDraft(serverStudio);
    if (serverStudio.mediaGeneration) {
      setMediaEnabled(serverStudio.mediaGeneration.enabled);
      setMediaModelId(serverStudio.mediaGeneration.modelId);
      setMediaBaseUrl(serverStudio.mediaGeneration.baseUrl ?? '');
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
    setModelIdInput('deepseek-chat');
    setBaseUrlInput('https://api.deepseek.com/v1');
    setAllowPrivateInput(false);
    setReasoningInput('default');
    setApiKeyInput('');
    setNotice(null);
  };

  const buildNextMediaConfig = (): MediaGenerationConfig | null => {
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
    const newProfile: ModelProfile = {
      id: profId,
      name: profileNameInput.trim() || modelIdInput.trim(),
      provider: providerInput,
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
  ) => {
    const nextStudio: ModelStudioConfig = {
      ...studioDraft,
      defaultProfileId: nextDefaultId,
      assignments: nextAssignments,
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
      mediaGeneration: studioDraft.mediaGeneration ?? null,
    };
    await onSaveModelStudio({ studio: nextStudio });
    if (remaining[0]) loadEditorFromProfile(remaining[0]);
    else handleStartNewProfile();
  };

  const handleSyncBrowserTimezone = () => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) {
        onChangeTimezone(tz);
        setNotice(locale === 'en-US' ? `Timezone set to ${tz}` : `已同步当前时区：${tz}`);
      }
    } catch {
      // ignore
    }
  };

  const navItems: ReadonlyArray<{
    readonly id: 'appearance' | 'models' | 'memory' | 'devices';
    readonly label: string;
    readonly Icon: typeof Palette;
  }> = [
    { id: 'appearance', label: locale === 'en-US' ? 'Appearance' : '外观与阅读', Icon: Palette },
    { id: 'models', label: locale === 'en-US' ? 'Models' : '模型与能力', Icon: Cpu },
    {
      id: 'memory',
      label: locale === 'en-US' ? 'Memory & Rhythm' : '记忆与分寸',
      Icon: ShieldCheck,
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
            className="flex md:flex-col gap-1 p-2.5 md:p-3.5 md:w-48 shrink-0 overflow-x-auto md:overflow-visible"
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
                  }}
                  className="ailora-hit flex items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium border-0 cursor-pointer shrink-0 transition-colors text-left"
                  style={{
                    background: active ? 'var(--ailora-surface-elevated)' : 'transparent',
                    color: active ? 'var(--ailora-text-primary)' : 'var(--ailora-text-secondary)',
                    boxShadow: active ? '0 2px 8px rgba(0,0,0,0.06)' : undefined,
                  }}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span>{label}</span>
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

                {/* Language & Timezone */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <div
                      className="text-xs font-medium"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {locale === 'en-US' ? 'Language' : '界面语言'}
                    </div>
                    <div className="flex gap-2">
                      {(['zh-CN', 'en-US'] as const).map((loc) => (
                        <button
                          key={loc}
                          type="button"
                          onClick={() => onSelectLocale(loc)}
                          className="ailora-hit flex-1 rounded-xl text-xs cursor-pointer"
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

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span
                        className="text-xs font-medium"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {locale === 'en-US' ? 'Timezone' : '所在时区'}
                      </span>
                      <button
                        type="button"
                        onClick={handleSyncBrowserTimezone}
                        className="text-[11px] border-0 bg-transparent cursor-pointer"
                        style={{ color: 'var(--ailora-accent-seal)' }}
                      >
                        {locale === 'en-US' ? 'Sync local' : '同步本机时区'}
                      </button>
                    </div>
                    <select
                      value={TIMEZONE_OPTIONS.includes(timezone) ? timezone : 'Asia/Shanghai'}
                      onChange={(e) => onChangeTimezone(e.target.value)}
                      className="w-full rounded-xl px-3 py-2.5 text-xs"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                        border: '1px solid var(--ailora-border-subtle)',
                        color: 'var(--ailora-text-primary)',
                      }}
                    >
                      {!TIMEZONE_OPTIONS.includes(timezone) && timezone ? (
                        <option value={timezone}>{timezone}</option>
                      ) : null}
                      {TIMEZONE_OPTIONS.map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                    </select>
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
                        {locale === 'en-US' ? 'Protocol' : '连接协议'}
                      </span>
                      <select
                        value={providerInput}
                        onChange={(e) => setProviderInput(e.target.value as ProviderKind)}
                        className="w-full rounded-xl px-3 py-2 text-xs"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          border: '1px solid var(--ailora-border-strong)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <option value="openai_compatible">OpenAI 兼容接口</option>
                        <option value="openai">OpenAI 官方</option>
                        <option value="anthropic">Anthropic Claude</option>
                        <option value="google">Google Gemini</option>
                      </select>
                    </label>
                  </div>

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
                      ).map(([key, label]) => (
                        <div key={key} className="flex items-center justify-between gap-3">
                          <span
                            className="text-xs"
                            style={{ color: 'var(--ailora-text-secondary)' }}
                          >
                            {label}
                          </span>
                          <select
                            value={studioDraft.assignments[key] ?? ''}
                            onChange={(e) => {
                              const nextVal = e.target.value || null;
                              void handleSaveStudioAssignments(
                                { ...studioDraft.assignments, [key]: nextVal },
                                studioDraft.defaultProfileId,
                              );
                            }}
                            className="w-44 rounded-lg px-2.5 py-1.5 text-xs"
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
                        </div>
                      ))}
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
                            ? 'Enable custom image generation endpoint'
                            : '在换装和定妆时优先使用独立生图模型'}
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
                      <button
                        type="button"
                        onClick={() =>
                          void onSaveModelStudio({
                            studio: {
                              ...studioDraft,
                              mediaGeneration: buildNextMediaConfig(),
                            },
                            ...(mediaApiKeyInput.trim()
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
                        {locale === 'en-US' ? 'Pause Automatic Memory' : '暂缓记下新的日常细节'}
                      </div>
                      <p
                        className="text-[11px] m-0 mt-1"
                        style={{ color: 'var(--ailora-text-muted)' }}
                      >
                        {copy.memoryHonesty}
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
                  <div className="text-xs font-medium">
                    {locale === 'en-US' ? 'Quiet Night Hours' : '夜间静谧时段'}
                  </div>
                  <p className="text-[11px] m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                    {locale === 'en-US'
                      ? 'During these hours, companion presence rests quietly and holds non-urgent updates.'
                      : '这段夜深时段里，小像会切成轻声静候状态，非紧急事情不打扰休息。'}
                  </p>
                  <div className="flex items-center gap-2 text-xs">
                    <input
                      type="time"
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
                </div>

                <div
                  className="rounded-2xl p-4 space-y-2.5"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <div className="text-xs font-medium">
                    {locale === 'en-US' ? 'Daily Gentle Check-in Cap' : '每日主动提醒分寸'}
                  </div>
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
                </div>
              </div>
            ) : null}

            {/* 4. Devices & Data */}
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
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </dialog>
  );
}

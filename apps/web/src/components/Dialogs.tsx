import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader2, QrCode, Square, X } from 'lucide-react';
import QRCode from 'qrcode';
import type { ThemePreference } from '@ailora/design-tokens';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import { handleDialogBackdropDismiss } from '../lib/motion.js';
import { THEME_OPTIONS } from '../lib/theme.js';
import type {
  DeviceRecord,
  LocaleCode,
  ModelConfigState,
  PairingInvitePayload,
  ProviderKind,
  RunDetailPayload,
  SearchResultPayload,
} from '../lib/types.js';
import { MODEL_PRESETS, type ModelPreset } from './OnboardingHero.js';

function useModalDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open && typeof el.showModal === 'function') {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  const onCancel = (e: React.SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    onClose();
  };

  const onClickBackdrop = (e: React.MouseEvent<HTMLDialogElement>) => {
    handleDialogBackdropDismiss(ref.current, e, onClose);
  };

  return { ref, onCancel, onClickBackdrop };
}

function ModalShell({
  open,
  title,
  onClose,
  closeLabel,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  closeLabel: string;
  children: React.ReactNode;
}) {
  const { ref, onCancel, onClickBackdrop } = useModalDialog(open, onClose);
  const dialogProps: Record<string, unknown> = { closedby: 'any' };

  return (
    <dialog
      ref={ref}
      aria-label={title}
      className="ailora-dialog"
      onCancel={onCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex flex-col max-h-[86dvh]">
        <div
          className="flex items-center justify-between px-5 py-4"
          style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
        >
          <h2 className="ailora-serif text-lg font-medium m-0">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            className="icon-btn min-w-[36px] min-h-[36px]"
          >
            <X size={17} aria-hidden="true" />
          </button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 ailora-scroll">{children}</div>
      </div>
    </dialog>
  );
}

export function SearchDialog({
  open,
  copy,
  onClose,
  onRunSearch,
  onSelectThread,
}: {
  open: boolean;
  copy: CopyBundle;
  onClose: () => void;
  onRunSearch: (q: string) => Promise<SearchResultPayload>;
  onSelectThread: (threadId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<SearchResultPayload | null>(null);
  const [searching, setSearching] = useState(false);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;
    setSearching(true);
    try {
      const data = await onRunSearch(trimmed);
      setResult(data);
    } finally {
      setSearching(false);
    }
  };

  return (
    <ModalShell open={open} title={copy.navSearch} onClose={onClose} closeLabel={copy.closeLabel}>
      <form onSubmit={(e) => void handleSearch(e)} className="flex gap-2 mb-4">
        <div className="relative flex-1 min-w-0">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={copy.searchPlaceholder}
            autoFocus
            className="w-full rounded-xl pl-3.5 pr-9 py-2.5 text-sm outline-none"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-strong)',
              color: 'var(--ailora-text-primary)',
            }}
          />
          {query ? (
            <button
              type="button"
              aria-label={copy.closeLabel}
              onClick={() => {
                setQuery('');
                setResult(null);
              }}
              className="icon-btn min-w-[28px] min-h-[28px]"
              style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)' }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <button
          type="submit"
          disabled={searching}
          className="ailora-hit rounded-xl px-4 text-sm font-medium border-0 cursor-pointer shrink-0"
          style={{
            background: 'var(--ailora-accent-seal)',
            color: 'var(--ailora-accent-seal-ink)',
          }}
        >
          {copy.navSearch}
        </button>
      </form>

      {result ? (
        <div className="space-y-5">
          <section>
            <h3 className="text-xs font-medium mb-2" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.searchClaimsHeading}
            </h3>
            {result.claims.length === 0 ? (
              <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {copy.backLabel === 'Back' ? 'No matching memories yet.' : '没有找到相关的记忆片段'}
              </p>
            ) : (
              <ul className="space-y-2 list-none p-0 m-0">
                {result.claims.map((c) => (
                  <li
                    key={c.claim.id}
                    className="rounded-xl p-3 text-sm"
                    style={{ background: 'var(--ailora-surface-elevated)' }}
                  >
                    <div className="ailora-serif">{c.claim.text}</div>
                    {c.claim.source_quote ? (
                      <div
                        className="mt-1 text-xs pl-2.5"
                        style={{
                          color: 'var(--ailora-text-muted)',
                          borderLeft: '2px solid var(--ailora-border-strong)',
                        }}
                      >
                        “{c.claim.source_quote}”
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h3 className="text-xs font-medium mb-2" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.searchMessagesHeading}
            </h3>
            {result.messages.length === 0 ? (
              <p className="text-xs m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {copy.backLabel === 'Back' ? 'No matching messages found.' : '没有翻到匹配的对话'}
              </p>
            ) : (
              <ul className="space-y-1.5 list-none p-0 m-0">
                {result.messages.map((m) => {
                  let txt = '';
                  try {
                    txt = (JSON.parse(m.content_json) as { text?: string }).text ?? '';
                  } catch {
                    txt = m.content_json;
                  }
                  return (
                    <li key={m.id}>
                      <button
                        type="button"
                        onClick={() => {
                          onSelectThread(m.thread_id);
                          onClose();
                        }}
                        className="w-full rounded-xl p-3 text-left text-sm ailora-serif border-0 cursor-pointer"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                          color: 'var(--ailora-text-primary)',
                        }}
                      >
                        <div className="line-clamp-2">{txt}</div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      ) : null}
    </ModalShell>
  );
}

export function SettingsDialog({
  open,
  copy,
  displayName,
  themePref,
  locale,
  liveVideoEnabled,
  memoryPaused,
  devices,
  currentDeviceId = null,
  latestInvite,
  modelConfig,
  onClose,
  onSaveDisplayName,
  onSelectTheme,
  onSelectLocale,
  onToggleLiveVideo,
  onToggleMemoryPaused,
  onCreateInvite,
  onRevokeDevice,
  onQuickSaveModel,
  onTestModel,
  onExportBackup,
  onRestoreBackup,
}: {
  open: boolean;
  copy: CopyBundle;
  displayName: string;
  themePref: ThemePreference;
  locale: LocaleCode;
  liveVideoEnabled: boolean;
  memoryPaused: boolean;
  devices: readonly DeviceRecord[];
  currentDeviceId?: string | null | undefined;
  latestInvite: PairingInvitePayload | null;
  modelConfig: ModelConfigState | null;
  onClose: () => void;
  onSaveDisplayName: (name: string) => Promise<void>;
  onSelectTheme: (pref: ThemePreference) => void;
  onSelectLocale: (locale: LocaleCode) => void;
  onToggleLiveVideo: (enabled: boolean) => void;
  onToggleMemoryPaused: (paused: boolean) => void;
  onCreateInvite: () => Promise<void>;
  onRevokeDevice: (id: string) => Promise<void>;
  onQuickSaveModel: (input: {
    provider: ProviderKind;
    api_key?: string | undefined;
    model_id: string;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
  }) => Promise<void>;
  onTestModel: () => Promise<{
    ok: boolean;
    model?: string | undefined;
    latency_ms?: number | undefined;
    message?: string | undefined;
  }>;
  onExportBackup: () => Promise<void>;
  onRestoreBackup: (bundle: Record<string, unknown>) => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<'appearance' | 'models' | 'devices'>('appearance');
  const [nameDraft, setNameDraft] = useState(displayName);
  const [notice, setNotice] = useState<string | null>(null);

  // Simplified human-friendly model fields (3 plain fields max)
  const [presetId, setPresetId] = useState<string>('deepseek');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [modelIdInput, setModelIdInput] = useState('deepseek-chat');
  const [baseUrlInput, setBaseUrlInput] = useState('https://api.deepseek.com/v1');
  const [testingModel, setTestingModel] = useState(false);

  // Scannable QR image Data URL generated cleanly in-browser
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedPairUrl, setCopiedPairUrl] = useState(false);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setNameDraft(displayName);
  }, [displayName]);

  useEffect(() => {
    const primary = modelConfig?.catalog?.balanced?.[0];
    if (!primary) return;
    setModelIdInput(primary.modelId);
    setBaseUrlInput(primary.baseUrl ?? '');
    if (primary.provider === 'anthropic') setPresetId('anthropic');
    else if (primary.provider === 'google') setPresetId('google');
    else if (primary.provider === 'openai') setPresetId('openai');
    else if (primary.baseUrl?.includes('deepseek')) setPresetId('deepseek');
    else if (primary.baseUrl?.includes('openrouter')) setPresetId('openrouter');
    else if (primary.baseUrl?.includes('127.0.0.1') || primary.baseUrl?.includes('localhost')) {
      setPresetId('ollama');
    } else {
      setPresetId('custom');
    }
  }, [modelConfig?.catalog]);

  const activePreset = MODEL_PRESETS.find((p) => p.id === presetId) ?? MODEL_PRESETS[0]!;
  const expectedHandle =
    activePreset.provider === 'openai'
      ? 'cred://openai'
      : activePreset.provider === 'anthropic'
        ? 'cred://anthropic'
        : activePreset.provider === 'google'
          ? 'cred://google'
          : 'cred://custom';
  const hasSavedKey = Boolean(modelConfig?.configured_handles?.includes(expectedHandle));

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
      width: 176,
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
    setModelIdInput(p.defaultModel);
    setBaseUrlInput(p.baseUrl);
    setNotice(null);
  };

  return (
    <ModalShell open={open} title={copy.navSettings} onClose={onClose} closeLabel={copy.closeLabel}>
      <div className="space-y-5">
        <div
          role="tablist"
          aria-label={copy.navSettings}
          className="grid grid-cols-3 gap-1 p-1 rounded-2xl"
          style={{ background: 'var(--ailora-surface-elevated)' }}
        >
          {(
            [
              ['appearance', locale === 'en-US' ? 'Appearance' : '外观'],
              ['models', locale === 'en-US' ? 'Model' : '模型'],
              ['devices', locale === 'en-US' ? 'Devices & Data' : '设备与数据'],
            ] as const
          ).map(([tabId, label]) => (
            <button
              key={tabId}
              type="button"
              role="tab"
              aria-selected={activeTab === tabId}
              onClick={() => {
                setNotice(null);
                setActiveTab(tabId);
              }}
              className="ailora-hit rounded-xl text-xs font-medium cursor-pointer border-0"
              style={{
                background: activeTab === tabId ? 'var(--ailora-surface-subtle)' : 'transparent',
                color:
                  activeTab === tabId ? 'var(--ailora-text-primary)' : 'var(--ailora-text-muted)',
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {notice ? (
          <div
            role="status"
            className="rounded-xl px-3.5 py-2 text-xs"
            style={{
              background: 'var(--ailora-surface-subtle)',
              color: 'var(--ailora-text-primary)',
            }}
          >
            {notice}
          </div>
        ) : null}

        {activeTab === 'appearance' ? (
          <div className="space-y-6">
            <section className="space-y-2">
              <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                {locale === 'en-US' ? 'Companion Name' : '对她的称呼'}
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (nameDraft.trim()) {
                    void onSaveDisplayName(nameDraft.trim()).then(() =>
                      setNotice(locale === 'en-US' ? 'Updated name.' : '称呼已经改好了。'),
                    );
                  }
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  className="flex-1 min-w-0 rounded-xl px-3 py-2 text-sm ailora-serif"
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
              </form>
            </section>

            <section className="space-y-2.5">
              <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                {locale === 'en-US' ? 'Paper & Ink' : '纸墨气息'}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {THEME_OPTIONS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    aria-pressed={themePref === t.id}
                    onClick={() => onSelectTheme(t.id)}
                    className="ailora-hit flex items-center gap-2 rounded-xl px-3 text-xs font-medium cursor-pointer"
                    style={{
                      background:
                        themePref === t.id
                          ? 'var(--ailora-surface-subtle)'
                          : 'var(--ailora-surface-elevated)',
                      color: 'var(--ailora-text-primary)',
                      border:
                        themePref === t.id
                          ? '1.5px solid var(--ailora-accent-seal)'
                          : '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <span
                      className="inline-block h-4 w-4 rounded-full shrink-0"
                      style={{
                        background: t.dotColor,
                        boxShadow: 'inset 0 0 0 1px rgba(128, 128, 128, 0.42)',
                      }}
                    />
                    <span>{locale === 'en-US' ? t.labelEn : t.labelZh}</span>
                  </button>
                ))}
              </div>
            </section>

            <section className="flex items-center justify-between gap-3">
              <div className="text-sm">{locale === 'en-US' ? 'Language' : '界面语言'}</div>
              <div className="flex gap-2">
                {(['zh-CN', 'en-US'] as const).map((loc) => (
                  <button
                    key={loc}
                    type="button"
                    aria-pressed={locale === loc}
                    onClick={() => onSelectLocale(loc)}
                    className="ailora-hit rounded-xl px-3 text-xs font-medium cursor-pointer"
                    style={{
                      background:
                        locale === loc
                          ? 'var(--ailora-surface-subtle)'
                          : 'var(--ailora-surface-elevated)',
                      color: 'var(--ailora-text-primary)',
                      border:
                        locale === loc
                          ? '1.5px solid var(--ailora-accent-seal)'
                          : '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    {loc === 'zh-CN' ? '简体中文' : 'English'}
                  </button>
                ))}
              </div>
            </section>

            <section className="space-y-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span>
                  {locale === 'en-US' ? 'Subtle living portrait motion' : '桌前形象微动循环'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-label={
                    locale === 'en-US' ? 'Subtle living portrait motion' : '桌前形象微动循环'
                  }
                  aria-checked={liveVideoEnabled}
                  onClick={() => onToggleLiveVideo(!liveVideoEnabled)}
                  className="ailora-switch"
                >
                  <span className="ailora-switch-thumb" />
                </button>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span>
                  {locale === 'en-US' ? 'Pause automatic memory updates' : '暂缓自动记下新事项'}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-label={
                    locale === 'en-US' ? 'Pause automatic memory updates' : '暂缓自动记下新事项'
                  }
                  aria-checked={memoryPaused}
                  onClick={() => onToggleMemoryPaused(!memoryPaused)}
                  className="ailora-switch"
                >
                  <span className="ailora-switch-thumb" />
                </button>
              </div>
            </section>
          </div>
        ) : null}

        {activeTab === 'models' ? (
          <div className="space-y-5">
            <section className="space-y-2">
              <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                {locale === 'en-US' ? 'Provider Preset' : '常用模型服务'}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {MODEL_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => applyPreset(p)}
                    className="rounded-full px-3 py-1.5 text-xs font-medium cursor-pointer"
                    style={{
                      background:
                        presetId === p.id
                          ? 'var(--ailora-surface-subtle)'
                          : 'var(--ailora-surface-elevated)',
                      color: 'var(--ailora-text-primary)',
                      border:
                        presetId === p.id
                          ? '1.5px solid var(--ailora-accent-seal)'
                          : '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </section>

            <section className="space-y-3">
              {activePreset.needsKey ? (
                <label
                  className="block space-y-1 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <div className="flex items-center justify-between">
                    <span>{locale === 'en-US' ? 'API Key' : 'API 密钥'}</span>
                    {hasSavedKey ? (
                      <span style={{ color: 'var(--ailora-accent-sage)' }}>
                        {locale === 'en-US' ? 'Configured' : '已存好（留空即沿用）'}
                      </span>
                    ) : null}
                  </div>
                  <input
                    type="password"
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={
                      hasSavedKey
                        ? '••••••••••••'
                        : activePreset.provider === 'anthropic'
                          ? 'sk-ant-...'
                          : activePreset.provider === 'google'
                            ? 'AIza...'
                            : 'sk-...'
                    }
                    className="w-full rounded-xl px-3 py-2 text-xs ailora-mono"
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
                <span>{locale === 'en-US' ? 'Model Name' : '模型名称'}</span>
                <input
                  type="text"
                  value={modelIdInput}
                  onChange={(e) => setModelIdInput(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 text-xs ailora-mono"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-strong)',
                    color: 'var(--ailora-text-primary)',
                  }}
                />
              </label>

              {activePreset.provider === 'openai_compatible' || baseUrlInput ? (
                <label
                  className="block space-y-1 text-xs"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  <span>{locale === 'en-US' ? 'Base URL' : '接口地址'}</span>
                  <input
                    type="url"
                    value={baseUrlInput}
                    onChange={(e) => setBaseUrlInput(e.target.value)}
                    placeholder="https://api.example.com/v1"
                    className="w-full rounded-xl px-3 py-2 text-xs ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-strong)',
                      color: 'var(--ailora-text-primary)',
                    }}
                  />
                </label>
              ) : null}

              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  disabled={!modelIdInput.trim()}
                  onClick={async () => {
                    try {
                      await onQuickSaveModel({
                        provider: activePreset.provider,
                        api_key: apiKeyInput.trim() || undefined,
                        model_id: modelIdInput.trim(),
                        base_url: baseUrlInput.trim() || undefined,
                        allow_private_host: activePreset.allowPrivateHost,
                      });
                      setApiKeyInput('');
                      setNotice(
                        locale === 'en-US' ? 'Model saved and ready.' : '模型配置已保存生效。',
                      );
                    } catch (err) {
                      setNotice(err instanceof Error ? err.message : 'Save failed');
                    }
                  }}
                  className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-45"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                >
                  {locale === 'en-US' ? 'Save' : '保存启用'}
                </button>

                <button
                  type="button"
                  disabled={testingModel}
                  onClick={async () => {
                    setTestingModel(true);
                    setNotice(null);
                    try {
                      const res = await onTestModel();
                      setNotice(
                        res.ok
                          ? locale === 'en-US'
                            ? `Connected (${res.model}, ${res.latency_ms}ms)`
                            : `连接通畅（${res.model ?? modelIdInput}，${res.latency_ms ?? 1}ms）`
                          : (res.message ?? '连接失败'),
                      );
                    } finally {
                      setTestingModel(false);
                    }
                  }}
                  className="ailora-hit rounded-xl px-4 text-xs font-medium cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-strong)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {testingModel
                    ? locale === 'en-US'
                      ? 'Testing…'
                      : '正在测试…'
                    : locale === 'en-US'
                      ? 'Test Connection'
                      : '测试连接'}
                </button>
              </div>
            </section>
          </div>
        ) : null}

        {activeTab === 'devices' ? (
          <div className="space-y-5">
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
                  {locale === 'en-US' ? 'Paired Devices' : '已连接设备'}
                </span>
                <button
                  type="button"
                  onClick={() => void onCreateInvite()}
                  className="ailora-hit inline-flex items-center gap-1.5 rounded-xl px-3 text-xs font-medium cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-strong)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  <QrCode size={14} aria-hidden="true" />
                  <span>{locale === 'en-US' ? 'Add Device QR' : '扫码添加新设备'}</span>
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
              <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-muted)' }}>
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
    </ModalShell>
  );
}

export function FootprintDetailDialog({
  open,
  detail,
  displayName,
  copy,
  locale,
  timezone,
  onClose,
  onStopRun,
}: {
  open: boolean;
  detail: RunDetailPayload | null;
  displayName: string;
  copy: CopyBundle;
  locale: LocaleCode;
  timezone: string;
  onClose: () => void;
  onStopRun: (runId: string) => void;
}) {
  const run = detail?.run ?? null;
  const steps = detail?.steps ?? [];
  const isActive = run ? run.status === 'running' || run.status === 'queued' : false;

  const statusTextMap: Record<string, string> = {
    completed: locale === 'en-US' ? 'Completed' : '已办妥',
    running: locale === 'en-US' ? 'Working' : '进行中',
    queued: locale === 'en-US' ? 'Starting' : '准备中',
    awaiting_approval: locale === 'en-US' ? 'Waiting for you' : '等你点个头',
    failed: locale === 'en-US' ? 'Stopped early' : '中途受阻',
    cancelled: locale === 'en-US' ? 'Stopped' : '已停笔',
  };

  let summaryLine = '';
  if (detail?.latest_checkpoint?.state_json) {
    try {
      const parsed = JSON.parse(detail.latest_checkpoint.state_json) as { intent?: string };
      if (parsed.intent) summaryLine = parsed.intent;
    } catch {
      // Ignore unparseable checkpoint JSON
    }
  }

  return (
    <ModalShell
      open={open}
      title={run?.title ?? copy.companionTabTracks}
      onClose={onClose}
      closeLabel={copy.closeLabel}
    >
      {run ? (
        <div className="space-y-4 text-sm">
          <div
            className="rounded-2xl p-4 space-y-2"
            style={{ background: 'var(--ailora-surface-elevated)' }}
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span
                className="rounded-full px-2.5 py-0.5 font-medium"
                style={{
                  background: 'var(--ailora-surface-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              >
                {statusTextMap[run.status] ?? run.status}
              </span>
              <span style={{ color: 'var(--ailora-text-muted)' }}>
                {formatDeskDate(run.updated_at, locale, timezone)}
              </span>
            </div>
            {summaryLine ? (
              <p
                className="ailora-serif text-sm m-0"
                style={{ color: 'var(--ailora-text-secondary)' }}
              >
                {summaryLine}
              </p>
            ) : null}
            <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
              {locale === 'en-US' ? `Handled by ${displayName}` : `执行同伴：${displayName}`}
            </div>
          </div>

          {steps.length > 0 ? (
            <ol className="space-y-2 list-none p-0 m-0">
              {steps.map((st) => (
                <li
                  key={st.id}
                  className="flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs"
                  style={{ background: 'var(--ailora-surface-elevated)' }}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    {st.status === 'running' ? (
                      <Loader2 size={13} className="animate-spin shrink-0" aria-hidden="true" />
                    ) : st.status === 'succeeded' ? (
                      <Check
                        size={13}
                        className="shrink-0"
                        aria-hidden="true"
                        style={{ color: 'var(--ailora-accent-sage)' }}
                      />
                    ) : null}
                    <span className="truncate">{st.name}</span>
                  </span>
                </li>
              ))}
            </ol>
          ) : null}

          {isActive ? (
            <button
              type="button"
              onClick={() => onStopRun(run.id)}
              className="ailora-hit inline-flex items-center gap-2 rounded-xl px-4 text-xs font-medium border-0 cursor-pointer"
              style={{
                background: 'var(--ailora-accent-seal)',
                color: 'var(--ailora-accent-seal-ink)',
              }}
            >
              <Square size={12} aria-hidden="true" />
              {copy.composerStop}
            </button>
          ) : null}
        </div>
      ) : null}
    </ModalShell>
  );
}

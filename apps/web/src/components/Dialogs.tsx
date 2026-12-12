import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BookOpen,
  Home,
  LayoutGrid,
  Loader2,
  MessageSquare,
  Settings,
  Sparkles,
  X,
} from 'lucide-react';
import type { ThemePreference } from '@ailora/design-tokens';
import { formatDeskDate, type CopyBundle } from '../lib/i18n.js';
import { THEME_OPTIONS } from '../lib/theme.js';
import type {
  BoardRecord,
  DeviceRecord,
  LocaleCode,
  ModelConfigState,
  PairingInvitePayload,
  ProviderKind,
  RunRecord,
  RunStepRecord,
  SearchResultPayload,
  SpreadTab,
  TierCatalogConfig,
  UsageSummaryItem,
} from '../lib/types.js';

function useModalDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = ref.current;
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
    } else if (el.hasAttribute('open')) {
      el.removeAttribute('open');
    }
  }, [open]);

  const onCancel = (e: React.SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    onClose();
  };

  /* Fallback for browsers lacking HTMLDialogElement closedby="any" */
  const onClickBackdrop = (e: React.MouseEvent<HTMLDialogElement>) => {
    const el = ref.current;
    if (!el || e.target !== el) return;
    const rect = el.getBoundingClientRect();
    const inside =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    if (!inside) {
      onClose();
    }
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
  children: ReactNode;
}) {
  const { ref, onCancel, onClickBackdrop } = useModalDialog(open, onClose);
  const dialogProps: Record<string, unknown> = { closedby: 'any' };

  return (
    <dialog
      ref={ref}
      aria-labelledby="ailora-modal-title"
      className="ailora-dialog"
      onCancel={onCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div
        className="flex items-center justify-between px-5 py-3.5"
        style={{ borderBottom: '1px solid var(--ailora-border-subtle)' }}
      >
        <h2
          id="ailora-modal-title"
          tabIndex={-1}
          className="ailora-serif text-base font-medium m-0"
        >
          {title}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={closeLabel}
          className="ailora-hit rounded-full inline-flex items-center justify-center border-0 bg-transparent cursor-pointer"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="p-5 overflow-y-auto max-h-[calc(86dvh-64px)] ailora-scroll">{children}</div>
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
  const [results, setResults] = useState<SearchResultPayload>({ claims: [], messages: [] });

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults({ claims: [], messages: [] });
      return;
    }
    const timer = window.setTimeout(() => {
      void onRunSearch(trimmed)
        .then(setResults)
        .catch(() => undefined);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [open, query, onRunSearch]);

  return (
    <ModalShell open={open} title={copy.navSearch} onClose={onClose} closeLabel={copy.closeLabel}>
      <div className="space-y-4">
        <input
          type="search"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={copy.searchPlaceholder}
          className="w-full rounded-xl px-3.5 py-2.5 text-sm"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-strong)',
          }}
        />

        {results.claims.length > 0 ? (
          <section>
            <h3 className="text-xs font-medium mb-2" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.searchClaimsHeading}
            </h3>
            <ul className="space-y-2 list-none p-0 m-0">
              {results.claims.map((item) => (
                <li
                  key={item.claim.id}
                  className="rounded-xl p-3 text-sm"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  <div className="ailora-serif">{item.claim.text}</div>
                  {item.claim.source_quote ? (
                    <blockquote
                      className="m-0 mt-1.5 pl-2.5 text-xs italic"
                      style={{
                        color: 'var(--ailora-text-secondary)',
                        borderLeft: '2px solid var(--ailora-accent-seal)',
                      }}
                    >
                      {item.claim.source_quote}
                    </blockquote>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {results.messages.length > 0 ? (
          <section>
            <h3 className="text-xs font-medium mb-2" style={{ color: 'var(--ailora-text-muted)' }}>
              {copy.searchMessagesHeading}
            </h3>
            <ul className="space-y-1.5 list-none p-0 m-0">
              {results.messages.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onSelectThread(m.thread_id);
                      onClose();
                    }}
                    className="ailora-hit w-full text-left rounded-xl p-3 text-sm cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <div className="truncate ailora-serif">{m.content_json}</div>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </ModalShell>
  );
}

export function RunDetailsDialog({
  open,
  run,
  steps,
  copy,
  locale,
  timezone,
  onClose,
  onStopRun,
}: {
  open: boolean;
  run: RunRecord | null;
  steps: readonly RunStepRecord[];
  copy: CopyBundle;
  locale: LocaleCode;
  timezone: string;
  onClose: () => void;
  onStopRun: (runId: string) => void;
}) {
  return (
    <ModalShell
      open={open}
      title={run?.title ?? copy.folioRunsTitle}
      onClose={onClose}
      closeLabel={copy.closeLabel}
    >
      {run ? (
        <div className="space-y-4">
          <div
            className="flex items-center justify-between text-xs"
            style={{ color: 'var(--ailora-text-muted)' }}
          >
            <span>
              {run.status} · {formatDeskDate(run.updated_at, locale, timezone)}
            </span>
            {run.status === 'running' ||
            run.status === 'queued' ||
            run.status === 'awaiting_approval' ? (
              <button
                type="button"
                onClick={() => onStopRun(run.id)}
                className="ailora-hit rounded-lg px-3 text-xs font-medium cursor-pointer"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                  border: 0,
                }}
              >
                {copy.composerStop}
              </button>
            ) : null}
          </div>

          <ol className="space-y-2 list-none p-0 m-0">
            {steps.map((st) => (
              <li
                key={st.id}
                className="rounded-xl p-3 flex items-center justify-between gap-2 text-sm"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                <div>
                  <div className="font-medium">
                    {st.step_index + 1}. {st.name}
                  </div>
                  <div className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                    {st.capability}
                  </div>
                </div>
                <span className="inline-flex items-center gap-1.5 text-xs">
                  {st.status === 'running' ? (
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  ) : null}
                  <span>{st.status}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </ModalShell>
  );
}

export function SettingsDialog({
  open,
  copy,
  themePref,
  locale,
  liveVideoEnabled,
  memoryPaused,
  devices,
  latestInvite,
  modelConfig,
  usageSummary,
  onClose,
  onSelectTheme,
  onSelectLocale,
  onToggleLiveVideo,
  onToggleMemoryPaused,
  onCreateInvite,
  onRevokeDevice,
  onUnlockVault,
  onSaveCredential,
  onDeleteCredential,
  onSaveCatalog,
  onExportBackup,
  onRestoreBackup,
}: {
  open: boolean;
  copy: CopyBundle;
  themePref: ThemePreference;
  locale: LocaleCode;
  liveVideoEnabled: boolean;
  memoryPaused: boolean;
  devices: readonly DeviceRecord[];
  latestInvite: PairingInvitePayload | null;
  modelConfig: ModelConfigState | null;
  usageSummary: readonly UsageSummaryItem[];
  onClose: () => void;
  onSelectTheme: (pref: ThemePreference) => void;
  onSelectLocale: (loc: LocaleCode) => void;
  onToggleLiveVideo: (enabled: boolean) => void;
  onToggleMemoryPaused: (paused: boolean) => void;
  onCreateInvite: () => void;
  onRevokeDevice: (id: string) => void;
  onUnlockVault: (masterKey: string) => Promise<void>;
  onSaveCredential: (handle: string, secret: string) => Promise<void>;
  onDeleteCredential: (alias: string) => Promise<void>;
  onSaveCatalog: (catalog: TierCatalogConfig) => Promise<void>;
  onExportBackup: () => Promise<void>;
  onRestoreBackup: (bundle: Record<string, unknown>) => Promise<void>;
}) {
  const [activeTab, setActiveTab] = useState<'appearance' | 'models' | 'backup'>('appearance');
  const [vaultKeyInput, setVaultKeyInput] = useState('');
  const [credHandle, setCredHandle] = useState('cred://openai');
  const [credSecret, setCredSecret] = useState('');
  const [balancedProvider, setBalancedProvider] = useState<ProviderKind>(
    modelConfig?.catalog?.balanced?.[0]?.provider ?? 'anthropic',
  );
  const [balancedModelId, setBalancedModelId] = useState(
    modelConfig?.catalog?.balanced?.[0]?.modelId ?? 'claude-sonnet-4-5',
  );
  const [balancedHandle, setBalancedHandle] = useState(
    modelConfig?.catalog?.balanced?.[0]?.credentialHandle ?? 'cred://anthropic',
  );
  const [balancedBaseUrl, setBalancedBaseUrl] = useState(
    modelConfig?.catalog?.balanced?.[0]?.baseUrl ?? '',
  );
  const [fastProvider, setFastProvider] = useState<ProviderKind>(
    modelConfig?.catalog?.fast_cheap?.[0]?.provider ?? 'openai',
  );
  const [fastModelId, setFastModelId] = useState(
    modelConfig?.catalog?.fast_cheap?.[0]?.modelId ?? 'gpt-4o-mini',
  );
  const [fastHandle, setFastHandle] = useState(
    modelConfig?.catalog?.fast_cheap?.[0]?.credentialHandle ?? 'cred://openai',
  );
  const [fastBaseUrl, setFastBaseUrl] = useState(
    modelConfig?.catalog?.fast_cheap?.[0]?.baseUrl ?? '',
  );
  const [allowLocalEndpoint, setAllowLocalEndpoint] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const b = modelConfig?.catalog?.balanced?.[0];
    if (b) {
      setBalancedProvider(b.provider);
      setBalancedModelId(b.modelId);
      setBalancedHandle(b.credentialHandle);
      setBalancedBaseUrl(b.baseUrl ?? '');
    }
    const f = modelConfig?.catalog?.fast_cheap?.[0];
    if (f) {
      setFastProvider(f.provider);
      setFastModelId(f.modelId);
      setFastHandle(f.credentialHandle);
      setFastBaseUrl(f.baseUrl ?? '');
    }
  }, [modelConfig]);

  return (
    <ModalShell open={open} title={copy.navSettings} onClose={onClose} closeLabel={copy.closeLabel}>
      <div className="space-y-5">
        <div
          role="tablist"
          aria-label={copy.navSettings}
          className="grid grid-cols-3 gap-1.5 p-1 rounded-xl"
          style={{ background: 'var(--ailora-surface-elevated)' }}
        >
          {(
            [
              ['appearance', locale === 'en-US' ? 'Appearance' : '外观与习惯'],
              ['models', locale === 'en-US' ? 'Models & Vault' : '模型与密钥'],
              ['backup', locale === 'en-US' ? 'Devices & Backup' : '设备与备份'],
            ] as const
          ).map(([tabId, label]) => (
            <button
              key={tabId}
              type="button"
              role="tab"
              aria-selected={activeTab === tabId}
              onClick={() => {
                setSettingsNotice(null);
                setActiveTab(tabId);
              }}
              className="ailora-hit rounded-lg text-xs font-medium cursor-pointer border-0"
              style={{
                background: activeTab === tabId ? 'var(--ailora-surface-paper)' : 'transparent',
                color:
                  activeTab === tabId ? 'var(--ailora-text-primary)' : 'var(--ailora-text-muted)',
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {settingsNotice ? (
          <div
            role="status"
            className="rounded-xl px-3 py-2 text-xs"
            style={{
              background: 'var(--ailora-surface-subtle)',
              color: 'var(--ailora-text-primary)',
              border: '1px solid var(--ailora-border-strong)',
            }}
          >
            {settingsNotice}
          </div>
        ) : null}

        {activeTab === 'appearance' ? (
          <div className="space-y-6">
            <section>
              <h3
                className="text-xs font-medium mb-2.5"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {locale === 'en-US' ? 'Paper & Ink Theme' : '纸墨主题'}
              </h3>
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
                          ? '1px solid var(--ailora-border-strong)'
                          : '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <span
                      className="inline-block h-4 w-4 rounded-full border border-black/15 shrink-0"
                      style={{ background: t.dotColor }}
                    />
                    <span>{locale === 'en-US' ? t.labelEn : t.labelZh}</span>
                  </button>
                ))}
              </div>
            </section>

            <section className="flex flex-wrap gap-3 items-center justify-between">
              <div className="text-sm font-medium">
                {locale === 'en-US' ? 'Language' : '界面语言'}
              </div>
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
                          ? '1px solid var(--ailora-border-strong)'
                          : '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    {loc === 'zh-CN' ? '简体中文' : 'English'}
                  </button>
                ))}
              </div>
            </section>

            <section className="space-y-2.5">
              <label className="flex items-center justify-between gap-3 cursor-pointer">
                <span className="text-sm">
                  {locale === 'en-US'
                    ? 'Living companion video loops (quiet static by default)'
                    : '伴侣形象微动循环（默认保持静图，减少动态打扰）'}
                </span>
                <input
                  type="checkbox"
                  checked={liveVideoEnabled}
                  onChange={(e) => onToggleLiveVideo(e.target.checked)}
                />
              </label>

              <label className="flex items-center justify-between gap-3 cursor-pointer">
                <span className="text-sm">
                  {locale === 'en-US' ? 'Pause automatic memory extraction' : '暂缓新记忆提炼'}
                </span>
                <input
                  type="checkbox"
                  checked={memoryPaused}
                  onChange={(e) => onToggleMemoryPaused(e.target.checked)}
                />
              </label>
            </section>
          </div>
        ) : null}

        {activeTab === 'models' ? (
          <div className="space-y-5">
            <section
              className="rounded-xl p-3.5 space-y-2.5"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium">
                  {locale === 'en-US' ? 'Encrypted Local Vault' : '本地加密保险箱（Vault）'}
                </span>
                <span
                  className="px-2 py-0.5 rounded-full font-medium"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-primary)',
                    border: '1px solid var(--ailora-border-subtle)',
                  }}
                >
                  {modelConfig?.vault_unlocked
                    ? locale === 'en-US'
                      ? 'Unlocked'
                      : '已解锁'
                    : locale === 'en-US'
                      ? 'Locked'
                      : '未解锁'}
                </span>
              </div>

              {!modelConfig?.vault_unlocked ? (
                <div className="flex gap-2">
                  <input
                    type="password"
                    value={vaultKeyInput}
                    onChange={(e) => setVaultKeyInput(e.target.value)}
                    placeholder={
                      locale === 'en-US'
                        ? 'Passphrase (>=16 chars)'
                        : '输入至少 16 位主口令以开启/解锁 Vault'
                    }
                    className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-strong)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await onUnlockVault(vaultKeyInput);
                        setVaultKeyInput('');
                        setSettingsNotice(
                          locale === 'en-US' ? 'Vault unlocked.' : 'Vault 已解锁。',
                        );
                      } catch (err) {
                        setSettingsNotice(
                          err instanceof Error ? err.message : 'Vault unlock failed',
                        );
                      }
                    }}
                    className="ailora-hit rounded-xl px-3 text-xs font-medium cursor-pointer border-0"
                    style={{
                      background: 'var(--ailora-accent-seal)',
                      color: 'var(--ailora-accent-seal-ink)',
                    }}
                  >
                    {locale === 'en-US' ? 'Unlock' : '解开 Vault'}
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap gap-1.5">
                    {(modelConfig.configured_handles ?? []).map((handle) => {
                      const alias = handle.replace(/^cred:\/\//, '');
                      return (
                        <span
                          key={handle}
                          className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ailora-mono"
                          style={{ background: 'var(--ailora-surface-paper)' }}
                        >
                          <span>{handle}</span>
                          <button
                            type="button"
                            onClick={() => void onDeleteCredential(alias)}
                            className="border-0 bg-transparent cursor-pointer text-[11px]"
                            style={{ color: 'var(--ailora-accent-seal)' }}
                            aria-label={`Remove ${handle}`}
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <select
                      aria-label="Credential handle"
                      value={credHandle}
                      onChange={(e) => setCredHandle(e.target.value)}
                      className="rounded-xl px-2.5 py-2 text-xs ailora-mono"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                      }}
                    >
                      <option value="cred://openai">cred://openai</option>
                      <option value="cred://anthropic">cred://anthropic</option>
                      <option value="cred://google">cred://google</option>
                      <option value="cred://custom">cred://custom</option>
                    </select>
                    <input
                      type="password"
                      value={credSecret}
                      onChange={(e) => setCredSecret(e.target.value)}
                      placeholder="sk-..."
                      className="sm:col-span-2 rounded-xl px-3 py-2 text-xs ailora-mono"
                      style={{
                        background: 'var(--ailora-surface-paper)',
                        border: '1px solid var(--ailora-border-strong)',
                      }}
                    />
                  </div>
                  <button
                    type="button"
                    disabled={!credSecret.trim()}
                    onClick={async () => {
                      try {
                        await onSaveCredential(credHandle, credSecret);
                        setCredSecret('');
                        setSettingsNotice(
                          locale === 'en-US'
                            ? 'API credential sealed into Vault.'
                            : '密钥已加密封存至 Vault（永不入库明文）。',
                        );
                      } catch (err) {
                        setSettingsNotice(err instanceof Error ? err.message : 'Save failed');
                      }
                    }}
                    className="ailora-hit rounded-xl px-3 text-xs font-medium cursor-pointer border-0 disabled:opacity-45"
                    style={{
                      background: 'var(--ailora-accent-seal)',
                      color: 'var(--ailora-accent-seal-ink)',
                    }}
                  >
                    {locale === 'en-US' ? 'Save Secret into Vault' : '写入 Vault 保险箱'}
                  </button>
                </div>
              )}
            </section>

            <section className="space-y-3">
              <h3 className="text-xs font-medium m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {locale === 'en-US' ? 'Active Model Routes' : '对话与后台模型路由'}
              </h3>

              <div
                className="rounded-xl p-3 space-y-2 text-xs"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                <div className="font-medium">Balanced（主对话 / 思考）</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select
                    aria-label="Balanced provider"
                    value={balancedProvider}
                    onChange={(e) => setBalancedProvider(e.target.value as ProviderKind)}
                    className="rounded-lg px-2 py-2"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <option value="anthropic">anthropic</option>
                    <option value="openai">openai</option>
                    <option value="google">google</option>
                    <option value="openai_compatible">openai_compatible</option>
                  </select>
                  <input
                    type="text"
                    aria-label="Balanced model ID"
                    value={balancedModelId}
                    onChange={(e) => setBalancedModelId(e.target.value)}
                    placeholder="claude-sonnet-4-5"
                    className="rounded-lg px-2.5 py-2 ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  />
                  <input
                    type="text"
                    aria-label="Balanced credential handle"
                    value={balancedHandle}
                    onChange={(e) => setBalancedHandle(e.target.value)}
                    placeholder="cred://anthropic"
                    className="rounded-lg px-2.5 py-2 ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  />
                </div>
                {balancedProvider === 'openai_compatible' || balancedBaseUrl ? (
                  <input
                    type="url"
                    aria-label="Balanced Base URL"
                    value={balancedBaseUrl}
                    onChange={(e) => setBalancedBaseUrl(e.target.value)}
                    placeholder="https://api.example.com/v1"
                    className="w-full rounded-lg px-2.5 py-2 ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  />
                ) : null}
              </div>

              <div
                className="rounded-xl p-3 space-y-2 text-xs"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                <div className="font-medium">Fast & Cheap（摘要 / 记忆提炼）</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select
                    aria-label="Fast provider"
                    value={fastProvider}
                    onChange={(e) => setFastProvider(e.target.value as ProviderKind)}
                    className="rounded-lg px-2 py-2"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <option value="openai">openai</option>
                    <option value="anthropic">anthropic</option>
                    <option value="google">google</option>
                    <option value="openai_compatible">openai_compatible</option>
                  </select>
                  <input
                    type="text"
                    aria-label="Fast model ID"
                    value={fastModelId}
                    onChange={(e) => setFastModelId(e.target.value)}
                    placeholder="gpt-4o-mini"
                    className="rounded-lg px-2.5 py-2 ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  />
                  <input
                    type="text"
                    aria-label="Fast credential handle"
                    value={fastHandle}
                    onChange={(e) => setFastHandle(e.target.value)}
                    placeholder="cred://openai"
                    className="rounded-lg px-2.5 py-2 ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  />
                </div>
                {fastProvider === 'openai_compatible' || fastBaseUrl ? (
                  <input
                    type="url"
                    aria-label="Fast Base URL"
                    value={fastBaseUrl}
                    onChange={(e) => setFastBaseUrl(e.target.value)}
                    placeholder="https://api.example.com/v1"
                    className="w-full rounded-lg px-2.5 py-2 ailora-mono"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  />
                ) : null}
              </div>

              {balancedProvider === 'openai_compatible' ||
              fastProvider === 'openai_compatible' ||
              balancedBaseUrl ||
              fastBaseUrl ? (
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={allowLocalEndpoint}
                    onChange={(e) => setAllowLocalEndpoint(e.target.checked)}
                  />
                  <span>
                    {locale === 'en-US'
                      ? 'Allow localhost / private LAN endpoint (e.g. Ollama)'
                      : '允许连接本机 / 内网兼容端点（如 Ollama 127.0.0.1）'}
                  </span>
                </label>
              ) : null}

              <button
                type="button"
                onClick={async () => {
                  try {
                    const nextCatalog: TierCatalogConfig = {
                      ...modelConfig?.catalog,
                      balanced: [
                        {
                          provider: balancedProvider,
                          modelId: balancedModelId.trim(),
                          credentialHandle: balancedHandle.trim(),
                          ...(balancedBaseUrl.trim() ? { baseUrl: balancedBaseUrl.trim() } : {}),
                          ...(allowLocalEndpoint ? { allowPrivateHost: true } : {}),
                          inputCostPer1M: 3.0,
                          outputCostPer1M: 15.0,
                        },
                      ],
                      fast_cheap: [
                        {
                          provider: fastProvider,
                          modelId: fastModelId.trim(),
                          credentialHandle: fastHandle.trim(),
                          ...(fastBaseUrl.trim() ? { baseUrl: fastBaseUrl.trim() } : {}),
                          ...(allowLocalEndpoint ? { allowPrivateHost: true } : {}),
                          inputCostPer1M: 0.15,
                          outputCostPer1M: 0.6,
                        },
                      ],
                    };
                    await onSaveCatalog(nextCatalog);
                    setSettingsNotice(
                      locale === 'en-US'
                        ? 'Model routes updated live.'
                        : '模型路由已热更新生效，无需重启。',
                    );
                  } catch (err) {
                    setSettingsNotice(err instanceof Error ? err.message : 'Save catalog failed');
                  }
                }}
                className="ailora-hit rounded-xl px-4 text-xs font-medium cursor-pointer border-0"
                style={{
                  background: 'var(--ailora-accent-seal)',
                  color: 'var(--ailora-accent-seal-ink)',
                }}
              >
                {locale === 'en-US' ? 'Save Model Catalog' : '保存并热更新路由'}
              </button>
            </section>

            {usageSummary.length > 0 ? (
              <section className="space-y-1.5">
                <h3
                  className="text-xs font-medium m-0"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {locale === 'en-US' ? 'Model Usage Ledger' : '用量与开销台账'}
                </h3>
                <ul className="space-y-1 list-none p-0 m-0 text-xs">
                  {usageSummary.map((u, idx) => (
                    <li
                      key={`${u.plane}:${u.model}:${idx}`}
                      className="flex justify-between rounded-lg px-3 py-1.5"
                      style={{ background: 'var(--ailora-surface-elevated)' }}
                    >
                      <span className="ailora-mono truncate">
                        {u.plane} · {u.model} ({u.calls}x)
                      </span>
                      <span className="ailora-mono shrink-0">${u.costUsd.toFixed(4)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}

        {activeTab === 'backup' ? (
          <div className="space-y-5">
            <section className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3
                  className="text-xs font-medium m-0"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {locale === 'en-US' ? 'Paired Devices' : '已配对设备'}
                </h3>
                <button
                  type="button"
                  onClick={onCreateInvite}
                  className="ailora-hit rounded-xl px-3 text-xs font-medium cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-strong)',
                  }}
                >
                  {locale === 'en-US' ? 'New Pair Code' : '生成新配对码'}
                </button>
              </div>

              {latestInvite ? (
                <div
                  className="rounded-xl p-3 text-xs ailora-mono space-y-1"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                    border: '1px solid var(--ailora-border-strong)',
                  }}
                >
                  <div>invite_id: {latestInvite.invite_id}</div>
                  <div>secret: {latestInvite.one_time_secret}</div>
                </div>
              ) : null}

              <ul className="space-y-1.5 list-none p-0 m-0">
                {devices.map((dev) => (
                  <li
                    key={dev.id}
                    className="flex items-center justify-between rounded-xl px-3 py-2 text-xs"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      border: '1px solid var(--ailora-border-subtle)',
                    }}
                  >
                    <span>
                      {dev.name} ({dev.platform})
                    </span>
                    <button
                      type="button"
                      onClick={() => onRevokeDevice(dev.id)}
                      className="ailora-hit rounded-lg px-2 text-xs cursor-pointer border-0 bg-transparent"
                      style={{ color: 'var(--ailora-accent-seal)' }}
                    >
                      {locale === 'en-US' ? 'Revoke' : '撤销'}
                    </button>
                  </li>
                ))}
              </ul>
            </section>

            <section
              className="rounded-xl p-3.5 space-y-2.5"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
              }}
            >
              <h3 className="text-xs font-medium m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                {locale === 'en-US' ? 'Workspace Export & Restore' : '数据迁移与备份恢复'}
              </h3>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void onExportBackup()}
                  className="ailora-hit rounded-xl px-3 text-xs font-medium cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-strong)',
                  }}
                >
                  {locale === 'en-US' ? 'Export Backup (.json)' : '导出记忆与工作区 (.json)'}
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
                      setSettingsNotice(
                        locale === 'en-US'
                          ? 'Workspace restored cleanly.'
                          : '工作区记录与画板已恢复导入。',
                      );
                    } catch (err) {
                      setSettingsNotice(err instanceof Error ? err.message : 'Restore failed');
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={() => restoreInputRef.current?.click()}
                  className="ailora-hit rounded-xl px-3 text-xs font-medium cursor-pointer"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    border: '1px solid var(--ailora-border-strong)',
                  }}
                >
                  {locale === 'en-US' ? 'Restore from JSON' : '从备份 JSON 恢复'}
                </button>
              </div>
            </section>
          </div>
        ) : null}
      </div>
    </ModalShell>
  );
}

export function MobileDrawerDialog({
  open,
  copy,
  pinnedBoards,
  onClose,
  onSelectDialogue,
  onOpenSpread,
  onOpenSettings,
}: {
  open: boolean;
  copy: CopyBundle;
  pinnedBoards: readonly BoardRecord[];
  onClose: () => void;
  onSelectDialogue: () => void;
  onOpenSpread: (tab: SpreadTab, boardId?: string) => void;
  onOpenSettings: () => void;
}) {
  const { ref, onCancel, onClickBackdrop } = useModalDialog(open, onClose);
  const dialogProps: Record<string, unknown> = { closedby: 'any' };

  return (
    <dialog
      ref={ref}
      aria-label={copy.drawerTitle}
      className="ailora-drawer"
      onCancel={onCancel}
      onClick={onClickBackdrop}
      {...dialogProps}
    >
      <div className="flex items-center justify-between mb-4">
        <span className="ailora-serif text-base font-medium">{copy.drawerTitle}</span>
        <button
          type="button"
          onClick={onClose}
          aria-label={copy.closeLabel}
          className="ailora-hit rounded-full inline-flex items-center justify-center border-0 bg-transparent cursor-pointer"
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <nav className="space-y-1.5">
        <button
          type="button"
          onClick={() => {
            onSelectDialogue();
            onClose();
          }}
          className="ailora-hit w-full flex items-center gap-3 rounded-xl px-3 text-sm cursor-pointer border-0 bg-transparent text-left"
        >
          <MessageSquare size={16} aria-hidden="true" />
          <span>{copy.navDialogue}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onOpenSpread('notes');
            onClose();
          }}
          className="ailora-hit w-full flex items-center gap-3 rounded-xl px-3 text-sm cursor-pointer border-0 bg-transparent text-left"
        >
          <Sparkles size={16} aria-hidden="true" />
          <span>{copy.navNotes}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onOpenSpread('library');
            onClose();
          }}
          className="ailora-hit w-full flex items-center gap-3 rounded-xl px-3 text-sm cursor-pointer border-0 bg-transparent text-left"
        >
          <Home size={16} aria-hidden="true" />
          <span>{copy.navHome}</span>
        </button>

        {pinnedBoards.map((board) => (
          <button
            key={board.id}
            type="button"
            onClick={() => {
              onOpenSpread('board', board.id);
              onClose();
            }}
            className="ailora-hit w-full flex items-center gap-3 rounded-xl px-3 text-sm cursor-pointer border-0 bg-transparent text-left"
          >
            <LayoutGrid size={16} aria-hidden="true" />
            <span>{board.title}</span>
          </button>
        ))}

        <button
          type="button"
          onClick={() => {
            onOpenSpread('library');
            onClose();
          }}
          className="ailora-hit w-full flex items-center gap-3 rounded-xl px-3 text-sm cursor-pointer border-0 bg-transparent text-left"
        >
          <BookOpen size={16} aria-hidden="true" />
          <span>{copy.navSpreadToggle}</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onOpenSettings();
            onClose();
          }}
          className="ailora-hit w-full flex items-center gap-3 rounded-xl px-3 text-sm cursor-pointer border-0 bg-transparent text-left"
        >
          <Settings size={16} aria-hidden="true" />
          <span>{copy.navSettings}</span>
        </button>
      </nav>
    </dialog>
  );
}

export function PairingGate({
  copy,
  errorText,
  onBootstrapPair,
  onRedeemInvite,
}: {
  copy: CopyBundle;
  errorText: string | null;
  onBootstrapPair: (deviceName: string) => Promise<void>;
  onRedeemInvite: (inviteId: string, secret: string, deviceName: string) => Promise<void>;
}) {
  const [inviteId, setInviteId] = useState('');
  const [secret, setSecret] = useState('');
  const [deviceName, setDeviceName] = useState('Web Desk');
  const [busy, setBusy] = useState(false);

  const handleBootstrap = async () => {
    setBusy(true);
    try {
      await onBootstrapPair(deviceName.trim() || 'Web Desk');
    } finally {
      setBusy(false);
    }
  };

  const handleRedeem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteId.trim() || !secret.trim()) return;
    setBusy(true);
    try {
      await onRedeemInvite(inviteId.trim(), secret.trim(), deviceName.trim() || 'Web Desk');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="h-full w-full flex items-center justify-center p-4">
      <div
        className="w-full max-w-md rounded-2xl p-6 space-y-5 shadow-lg"
        style={{
          background: 'var(--ailora-surface-paper)',
          border: '1px solid var(--ailora-border-strong)',
        }}
      >
        <div className="flex items-center gap-3">
          <img
            src="/assets/companion/ailora-idle-poster.jpg"
            alt="Ailora"
            width={52}
            height={52}
            className="rounded-xl object-cover"
          />
          <div>
            <h1 className="ailora-serif text-lg font-medium m-0">{copy.pairingHeading}</h1>
            <p
              className="text-xs m-0 mt-1 leading-relaxed"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              {copy.pairingLead}
            </p>
          </div>
        </div>

        {errorText ? (
          <div
            role="alert"
            className="rounded-xl p-3 text-xs"
            style={{
              background: 'rgba(178, 66, 52, 0.1)',
              color: 'var(--ailora-accent-seal)',
            }}
          >
            {errorText}
          </div>
        ) : null}

        <div className="space-y-2">
          <label className="block text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
            设备名 / Device Name
            <input
              type="text"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              className="mt-1 w-full rounded-xl px-3 py-2 text-sm"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-strong)',
              }}
            />
          </label>

          <button
            type="button"
            disabled={busy}
            onClick={handleBootstrap}
            className="ailora-hit w-full rounded-xl px-4 text-sm font-medium cursor-pointer border-0 disabled:opacity-50"
            style={{
              background: 'var(--ailora-accent-seal)',
              color: 'var(--ailora-accent-seal-ink)',
            }}
          >
            {copy.pairingBootstrapBtn}
          </button>
        </div>

        <form
          onSubmit={handleRedeem}
          className="space-y-2.5 pt-2"
          style={{ borderTop: '1px solid var(--ailora-border-subtle)' }}
        >
          <input
            type="text"
            value={inviteId}
            onChange={(e) => setInviteId(e.target.value)}
            placeholder="invite_id"
            className="w-full rounded-xl px-3 py-2 text-sm ailora-mono"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-subtle)',
            }}
          />
          <input
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder="one_time_secret"
            className="w-full rounded-xl px-3 py-2 text-sm ailora-mono"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-subtle)',
            }}
          />
          <button
            type="submit"
            disabled={busy}
            className="ailora-hit w-full rounded-xl px-4 text-sm font-medium cursor-pointer"
            style={{
              background: 'var(--ailora-surface-elevated)',
              border: '1px solid var(--ailora-border-strong)',
            }}
          >
            {copy.pairingRedeemBtn}
          </button>
        </form>
      </div>
    </main>
  );
}

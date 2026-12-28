import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Download,
  ExternalLink,
  KeyRound,
  LoaderCircle as Loader2,
  Mail,
  Play,
  ShieldCheck,
} from 'lucide-react';
import {
  AnimatedCheck as Check,
  AnimatedCopy as Copy,
  AnimatedRefreshCw as RefreshCw,
  AnimatedX as X,
} from '../../motion/icons/index.js';
import { ailoraApi } from '../../../lib/api.js';
import { formatLocalizedError } from '../../../lib/errors.js';
import type { CopyBundle } from '../../../lib/i18n.js';
import { getSettingsCopy } from '../../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../../lib/copy/settings.js';
import type {
  DetectedExternalAgentRecord,
  EmailAccountView,
  EmailProviderKind,
  EphemeralSlipPayload,
  HostAgentCredentialEnvVar,
  HostAgentInstallJobRecord,
  HostAgentLoginMode,
  HostAgentLoginSessionRecord,
  LocaleCode,
  LocalHostRunnerStatusRecord,
} from '../../../lib/types.js';
import { SlipShell } from './SlipCards.js';

function isSafeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export interface EmailSetupSlipCardProps {
  readonly slip: EphemeralSlipPayload;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly busy: boolean;
  readonly error?: string | null | undefined;
  readonly highlightStyle?: CSSProperties | undefined;
  readonly onSaved?: (() => void) | undefined;
  readonly onComplete: (summaryLabel: string) => void;
  readonly onDismiss: () => void;
}

export function EmailSetupSlipCard({
  slip,
  copy,
  locale,
  busy,
  error,
  highlightStyle,
  onSaved,
  onComplete,
  onDismiss,
}: EmailSetupSlipCardProps) {
  const c = copy.chat;
  const prefill = slip.setup_email;

  const [provider, setProvider] = useState<EmailProviderKind>(prefill?.provider ?? 'resend');
  const [address, setAddress] = useState(prefill?.address ?? '');
  const [displayName, setDisplayName] = useState(prefill?.display_name ?? '');
  const [boundOwnersText, setBoundOwnersText] = useState(
    (prefill?.bound_owner_emails ?? []).join(', '),
  );
  const [inboundEnabled, setInboundEnabled] = useState<boolean>(
    prefill?.inbound_enabled ?? (prefill?.provider ?? 'resend') !== 'smtp',
  );
  const [smtpHost, setSmtpHost] = useState(prefill?.smtp_host ?? '');
  const [smtpPort, setSmtpPort] = useState(String(prefill?.smtp_port ?? 465));
  const [smtpSecure, setSmtpSecure] = useState(prefill?.secure ?? true);
  const [smtpUsername, setSmtpUsername] = useState(prefill?.username ?? prefill?.address ?? '');

  // Write-only masked secrets — submitted directly to authenticated /api/email-accounts,
  // never passed to LLM context, messages, or interaction_cards.
  const [authCode, setAuthCode] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');

  const [vaultLocked, setVaultLocked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdAccount, setCreatedAccount] = useState<EmailAccountView | null>(null);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [postSaveWebhookSecret, setPostSaveWebhookSecret] = useState('');
  const [savingWebhookSecret, setSavingWebhookSecret] = useState(false);
  const [webhookSecretSaved, setWebhookSecretSaved] = useState(false);
  const [webhookSecretError, setWebhookSecretError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testOutcome, setTestOutcome] = useState<'ok' | 'fail' | null>(null);
  const [testDetail, setTestDetail] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    void ailoraApi
      .listEmailAccounts()
      .then((res) => {
        if (mountedRef.current) setVaultLocked(res.vault_unlocked === false);
      })
      .catch(() => undefined);
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canSave = useMemo(() => {
    if (saving || busy || vaultLocked) return false;
    if (!address.trim() || !authCode.trim()) return false;
    if (provider === 'smtp') {
      const portNum = Number.parseInt(smtpPort, 10);
      if (!smtpHost.trim() || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return false;
      }
    }
    return true;
  }, [saving, busy, vaultLocked, address, authCode, provider, smtpHost, smtpPort]);

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setFormError(null);
    try {
      const owners = boundOwnersText
        .split(/[,，;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 5);
      const isSmtp = provider === 'smtp';
      const parsedPort = Number.parseInt(smtpPort, 10);
      const res = await ailoraApi.createEmailAccount({
        provider,
        address: address.trim(),
        ...(displayName.trim() ? { display_name: displayName.trim() } : {}),
        auth_code: authCode.trim(),
        ...(isSmtp
          ? {
              smtp_host: smtpHost.trim(),
              smtp_port: Number.isInteger(parsedPort) ? parsedPort : 465,
              secure: smtpSecure,
              username: smtpUsername.trim() || address.trim(),
              inbound_enabled: false,
            }
          : {
              inbound_enabled: inboundEnabled,
              ...(inboundEnabled && webhookSecret.trim()
                ? { webhook_secret: webhookSecret.trim() }
                : {}),
              ...(owners.length > 0 ? { bound_owner_emails: owners, owner_auto_route: true } : {}),
            }),
      });
      if (!mountedRef.current) return;
      setAuthCode('');
      setWebhookSecret('');
      setCreatedAccount(res.item);
      onSaved?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setFormError(formatLocalizedError(err, locale));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleCopyWebhook = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      if (!mountedRef.current) return;
      setCopiedWebhook(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedWebhook(false);
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const handleTest = async () => {
    if (!createdAccount || testing) return;
    setTesting(true);
    setTestOutcome(null);
    setTestDetail(null);
    try {
      const res = await ailoraApi.testEmailAccount({ account_id: createdAccount.id });
      if (!mountedRef.current) return;
      setTestOutcome(res.ok ? 'ok' : 'fail');
      if (!res.ok && res.message?.trim()) {
        setTestDetail(res.message.trim().slice(0, 180));
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setTestOutcome('fail');
      const detail = formatLocalizedError(err, locale).trim();
      if (detail) setTestDetail(detail.slice(0, 180));
    } finally {
      if (mountedRef.current) setTesting(false);
    }
  };

  const handleSavePostWebhookSecret = async () => {
    if (!createdAccount || savingWebhookSecret || !postSaveWebhookSecret.trim()) return;
    setSavingWebhookSecret(true);
    setWebhookSecretError(null);
    setWebhookSecretSaved(false);
    try {
      const res = await ailoraApi.updateEmailAccount(createdAccount.id, {
        webhook_secret: postSaveWebhookSecret.trim(),
      });
      if (!mountedRef.current) return;
      setCreatedAccount(res.item);
      setPostSaveWebhookSecret('');
      setWebhookSecretSaved(true);
      onSaved?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setWebhookSecretError(formatLocalizedError(err, locale));
    } finally {
      if (mountedRef.current) setSavingWebhookSecret(false);
    }
  };

  const providerOptions: ReadonlyArray<{ readonly id: EmailProviderKind; readonly label: string }> =
    [
      { id: 'resend', label: c.setupEmailProviderResend },
      { id: 'agentmail', label: c.setupEmailProviderAgentmail },
      { id: 'smtp', label: c.setupEmailProviderSmtp },
    ];

  const headerAction = (
    <button
      type="button"
      onClick={() => {
        if (createdAccount) onComplete(createdAccount.address);
        else onDismiss();
      }}
      disabled={saving || busy}
      aria-label={createdAccount ? c.setupDoneBtn : c.setupDismissBtn}
      className="icon-btn slip-card-close"
    >
      <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
    </button>
  );

  const body = createdAccount ? (
    <div className="space-y-3 text-xs" data-testid="email-setup-card-success">
      <div
        className="rounded-xl p-3 border flex items-start gap-2.5"
        style={{
          background: 'var(--ailora-surface-elevated)',
          borderColor: 'var(--ailora-border-subtle)',
        }}
      >
        <Mail
          size={16}
          className="shrink-0 mt-0.5"
          style={{ color: 'var(--ailora-accent-sage)' }}
          aria-hidden="true"
        />
        <div className="min-w-0 space-y-1 flex-1">
          <div className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
            {c.setupEmailSavedTitle}
          </div>
          <div
            className="break-words [overflow-wrap:anywhere]"
            style={{ color: 'var(--ailora-text-secondary)' }}
          >
            {createdAccount.display_name
              ? `${createdAccount.display_name} <${createdAccount.address}>`
              : createdAccount.address}
          </div>
        </div>
      </div>

      {createdAccount.webhook_url ? (
        <div
          className="rounded-xl p-3 border space-y-2"
          style={{
            background: 'var(--ailora-surface-elevated)',
            borderColor: 'var(--ailora-border-subtle)',
          }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
              {c.setupEmailWebhookUrlLabel}
            </span>
            <button
              type="button"
              onClick={() => void handleCopyWebhook(createdAccount.webhook_url!)}
              className="slip-btn slip-btn-quiet"
            >
              {copiedWebhook ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              <span>{copiedWebhook ? c.setupEmailCopiedBtn : c.setupEmailCopyBtn}</span>
            </button>
          </div>
          <code
            className="block text-xs break-words [overflow-wrap:anywhere] select-all rounded-lg px-2.5 py-2 border"
            style={{
              background: 'var(--ailora-surface-paper)',
              borderColor: 'var(--ailora-border-subtle)',
              color: 'var(--ailora-text-primary)',
            }}
          >
            {createdAccount.webhook_url}
          </code>
          <p className="m-0 leading-relaxed" style={{ color: 'var(--ailora-text-muted)' }}>
            {c.setupEmailWebhookHint}
          </p>
          <div
            className="pt-2 border-t space-y-1.5"
            style={{ borderColor: 'var(--ailora-border-subtle)' }}
          >
            <label
              htmlFor={`post-whsec-${slip.id}`}
              className="block font-medium"
              style={{ color: 'var(--ailora-text-primary)' }}
            >
              {c.setupEmailWebhookSecretLabel}
            </label>
            <div className="flex items-center gap-2 flex-wrap">
              <input
                id={`post-whsec-${slip.id}`}
                type="password"
                value={postSaveWebhookSecret}
                onChange={(e) => {
                  setPostSaveWebhookSecret(e.target.value);
                  if (webhookSecretSaved) setWebhookSecretSaved(false);
                }}
                placeholder={c.setupEmailWebhookSecretPlaceholder}
                autoComplete="new-password"
                className="flex-1 min-w-[180px] rounded-lg px-2.5 py-2 border text-xs"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  borderColor: 'var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-primary)',
                }}
              />
              <button
                type="button"
                disabled={savingWebhookSecret || !postSaveWebhookSecret.trim()}
                onClick={() => void handleSavePostWebhookSecret()}
                className="slip-btn slip-btn-secondary"
              >
                {savingWebhookSecret
                  ? c.setupEmailWebhookSecretSavingBtn
                  : c.setupEmailWebhookSecretSaveBtn}
              </button>
            </div>
            {webhookSecretSaved || createdAccount.webhook_secret_configured ? (
              <div role="status" style={{ color: 'var(--ailora-accent-sage)' }}>
                {c.setupEmailWebhookSecretSavedHint}
              </div>
            ) : null}
            {webhookSecretError ? (
              <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
                {webhookSecretError}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          disabled={testing}
          onClick={() => void handleTest()}
          className="slip-btn slip-btn-secondary"
        >
          {testing ? (
            <Loader2
              size={14}
              className="animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : null}
          <span>{testing ? c.setupEmailTestingBtn : c.setupEmailTestBtn}</span>
        </button>
        {testOutcome === 'ok' ? (
          <span role="status" style={{ color: 'var(--ailora-accent-sage)' }}>
            {c.setupEmailTestOk}
          </span>
        ) : testOutcome === 'fail' ? (
          <span role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
            {testDetail ? `${c.setupEmailTestFail} (${testDetail})` : c.setupEmailTestFail}
          </span>
        ) : null}
      </div>

      {error ? (
        <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
          {error}
        </div>
      ) : null}
    </div>
  ) : (
    <div className="space-y-2.5 text-xs" data-testid="email-setup-card-form">
      {slip.prompt ? (
        <p className="m-0 leading-relaxed" style={{ color: 'var(--ailora-text-secondary)' }}>
          {slip.prompt}
        </p>
      ) : null}

      {vaultLocked ? (
        <div
          role="alert"
          className="rounded-lg px-3 py-2 border"
          style={{
            background: 'var(--ailora-surface-elevated)',
            borderColor: 'var(--ailora-border-strong)',
            color: 'var(--ailora-accent-amber)',
          }}
        >
          {c.setupEmailVaultLockedHint}
        </div>
      ) : null}

      <div
        className="settings-segmented w-full"
        style={{ display: 'flex', width: '100%' }}
        role="group"
        aria-label={c.setupEmailProviderAria}
      >
        {providerOptions.map((opt) => {
          const active = provider === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={active}
              data-active={active ? 'true' : 'false'}
              onClick={() => {
                setProvider(opt.id);
                if (opt.id === 'smtp') setInboundEnabled(false);
                else if (prefill?.inbound_enabled !== false) setInboundEnabled(true);
              }}
              className="settings-seg flex-1 text-xs"
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <label className="space-y-1 block">
          <span className="block font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {c.setupEmailAddressLabel}
          </span>
          <input
            type="email"
            autoComplete="email"
            aria-label={c.setupEmailAddressLabel}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={c.setupEmailAddressPlaceholder}
            className="ailora-field w-full px-3 py-2 text-xs"
            style={{
              background: 'var(--ailora-surface-elevated)',
              borderColor: 'var(--ailora-border-strong)',
            }}
          />
        </label>

        <label className="space-y-1 block">
          <span className="block font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {c.setupEmailDisplayNameLabel}
          </span>
          <input
            type="text"
            autoComplete="off"
            aria-label={c.setupEmailDisplayNameLabel}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            placeholder={c.setupEmailDisplayNamePlaceholder}
            className="ailora-field w-full px-3 py-2 text-xs"
            style={{
              background: 'var(--ailora-surface-elevated)',
              borderColor: 'var(--ailora-border-strong)',
            }}
          />
        </label>
      </div>

      {provider === 'smtp' ? (
        <div className="space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <label className="space-y-1 block sm:col-span-2">
              <span className="block font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
                {c.setupEmailSmtpHostLabel}
              </span>
              <input
                type="text"
                autoComplete="off"
                aria-label={c.setupEmailSmtpHostLabel}
                value={smtpHost}
                onChange={(e) => setSmtpHost(e.target.value)}
                placeholder="smtp.example.com"
                className="ailora-field w-full px-3 py-2 text-xs"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  borderColor: 'var(--ailora-border-strong)',
                }}
              />
            </label>
            <label className="space-y-1 block">
              <span className="block font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
                {c.setupEmailSmtpPortLabel}
              </span>
              <input
                type="number"
                aria-label={c.setupEmailSmtpPortLabel}
                value={smtpPort}
                onChange={(e) => setSmtpPort(e.target.value)}
                min={1}
                max={65535}
                className="ailora-field w-full px-3 py-2 text-xs"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  borderColor: 'var(--ailora-border-strong)',
                }}
              />
            </label>
          </div>
          <label className="space-y-1 block">
            <span className="block font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
              {c.setupEmailSmtpUserLabel}
            </span>
            <input
              type="text"
              autoComplete="username"
              aria-label={c.setupEmailSmtpUserLabel}
              value={smtpUsername}
              onChange={(e) => setSmtpUsername(e.target.value)}
              placeholder={address || c.setupEmailAddressPlaceholder}
              className="ailora-field w-full px-3 py-2 text-xs"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-strong)',
              }}
            />
          </label>
          <label className="inline-flex items-center gap-2 min-h-[44px] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={smtpSecure}
              onChange={(e) => setSmtpSecure(e.target.checked)}
              className="h-4 w-4"
              style={{ accentColor: 'var(--ailora-accent-seal)' }}
            />
            <span style={{ color: 'var(--ailora-text-primary)' }}>
              {c.setupEmailSmtpSecureToggle}
            </span>
          </label>
        </div>
      ) : (
        <div className="space-y-2.5">
          <label className="space-y-1 block">
            <span className="block font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
              {c.setupEmailOwnersLabel}
            </span>
            <input
              type="text"
              autoComplete="off"
              aria-label={c.setupEmailOwnersLabel}
              value={boundOwnersText}
              onChange={(e) => setBoundOwnersText(e.target.value)}
              placeholder={c.setupEmailOwnersPlaceholder}
              className="ailora-field w-full px-3 py-2 text-xs"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-strong)',
              }}
            />
            <span className="block leading-relaxed" style={{ color: 'var(--ailora-text-muted)' }}>
              {c.setupEmailOwnersHint}
            </span>
          </label>

          <label className="inline-flex items-center gap-2 min-h-[44px] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={inboundEnabled}
              onChange={(e) => setInboundEnabled(e.target.checked)}
              className="h-4 w-4"
              style={{ accentColor: 'var(--ailora-accent-seal)' }}
            />
            <span style={{ color: 'var(--ailora-text-primary)' }}>{c.setupEmailInboundToggle}</span>
          </label>
        </div>
      )}

      <div
        className={
          provider !== 'smtp' && inboundEnabled ? 'grid grid-cols-1 sm:grid-cols-2 gap-2.5' : ''
        }
      >
        <label className="space-y-1 block">
          <span className="block font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {provider === 'smtp' ? c.setupEmailSmtpPassLabel : c.setupEmailApiKeyLabel}
          </span>
          <input
            type="password"
            autoComplete="off"
            aria-label={provider === 'smtp' ? c.setupEmailSmtpPassLabel : c.setupEmailApiKeyLabel}
            value={authCode}
            onChange={(e) => setAuthCode(e.target.value)}
            placeholder={
              provider === 'smtp' ? c.setupEmailSmtpPassPlaceholder : c.setupEmailApiKeyPlaceholder
            }
            className="ailora-field w-full px-3 py-2 text-xs"
            style={{
              background: 'var(--ailora-surface-elevated)',
              borderColor: 'var(--ailora-border-strong)',
            }}
          />
        </label>

        {provider !== 'smtp' && inboundEnabled ? (
          <label className="space-y-1 block">
            <span className="block font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
              {c.setupEmailWebhookSecretLabel}
            </span>
            <input
              type="password"
              autoComplete="off"
              aria-label={c.setupEmailWebhookSecretLabel}
              value={webhookSecret}
              onChange={(e) => setWebhookSecret(e.target.value)}
              placeholder={c.setupEmailWebhookSecretPlaceholder}
              className="ailora-field w-full px-3 py-2 text-xs"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-strong)',
              }}
            />
          </label>
        ) : null}
      </div>

      <div className="flex items-center gap-1.5" style={{ color: 'var(--ailora-text-muted)' }}>
        <ShieldCheck size={14} className="shrink-0" aria-hidden="true" />
        <span>{c.setupEmailSecretNote}</span>
      </div>

      {formError || error ? (
        <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
          {formError || error}
        </div>
      ) : null}
    </div>
  );

  const footer = createdAccount ? (
    <div className="flex items-center justify-end gap-2 flex-wrap w-full">
      <button
        type="button"
        disabled={busy}
        onClick={() => onComplete(createdAccount.address)}
        className="slip-btn slip-btn-primary"
      >
        {c.setupDoneBtn}
      </button>
    </div>
  ) : (
    <div className="flex items-center justify-between gap-2 flex-wrap w-full">
      <button
        type="button"
        disabled={saving || busy}
        onClick={onDismiss}
        className="slip-btn slip-btn-quiet"
      >
        {c.setupDismissBtn}
      </button>
      <button
        type="button"
        disabled={!canSave}
        onClick={() => void handleSave()}
        className="slip-btn slip-btn-primary"
      >
        {saving ? (
          <Loader2
            size={14}
            className="animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
        ) : null}
        <span>{saving ? c.setupEmailSavingBtn : c.setupEmailSaveBtn}</span>
      </button>
    </div>
  );

  return (
    <SlipShell
      slipKind="email_setup"
      eyebrow={c.setupEmailEyebrow}
      title={slip.title || c.setupEmailDefaultTitle}
      headerAction={headerAction}
      body={body}
      footer={footer}
      highlightStyle={highlightStyle}
    />
  );
}

export interface ExternalAgentSetupSlipCardProps {
  readonly slip: EphemeralSlipPayload;
  readonly copy: CopyBundle;
  readonly locale: LocaleCode;
  readonly busy: boolean;
  readonly error?: string | null | undefined;
  readonly highlightStyle?: CSSProperties | undefined;
  readonly onStateChanged?: (() => void) | undefined;
  readonly onComplete: (summaryLabel: string) => void;
  readonly onDismiss: () => void;
}

export function ExternalAgentSetupSlipCard({
  slip,
  copy,
  locale,
  busy,
  error,
  highlightStyle,
  onStateChanged,
  onComplete,
  onDismiss,
}: ExternalAgentSetupSlipCardProps) {
  const c = copy.chat;
  const d = useMemo(() => getSettingsCopy(locale).settings.devices, [locale]);
  const targetAgentId = slip.setup_external_agent?.agent_id ?? null;

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [runnerEnabled, setRunnerEnabled] = useState(true);
  const [localHostRunner, setLocalHostRunner] = useState<LocalHostRunnerStatusRecord | null>(null);
  const [hostAgents, setHostAgents] = useState<DetectedExternalAgentRecord[]>([]);
  const [showAllAgents, setShowAllAgents] = useState(!targetAgentId);

  const [enablingHost, setEnablingHost] = useState(false);
  const [localHostError, setLocalHostError] = useState<string | null>(null);
  const [agentErrorByAgent, setAgentErrorByAgent] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // 1-click install state
  const [confirmInstallId, setConfirmInstallId] = useState<string | null>(null);
  const [startingInstallId, setStartingInstallId] = useState<string | null>(null);
  const [installJobs, setInstallJobs] = useState<Record<string, HostAgentInstallJobRecord>>({});
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);

  // In-app login drawer state
  const [openLoginAgentId, setOpenLoginAgentId] = useState<string | null>(null);
  const [loginModeByAgent, setLoginModeByAgent] = useState<Record<string, HostAgentLoginMode>>({});
  const [loginSessionByAgent, setLoginSessionByAgent] = useState<
    Record<string, HostAgentLoginSessionRecord>
  >({});
  const [submittedPollingByAgent, setSubmittedPollingByAgent] = useState<Record<string, string>>(
    {},
  );
  const [loginBusyOpByAgent, setLoginBusyOpByAgent] = useState<
    Record<string, 'start' | 'submit' | 'cancel'>
  >({});
  const [loginCodeInput, setLoginCodeInput] = useState('');
  const [loginCallbackInput, setLoginCallbackInput] = useState('');
  const [loginKeyInput, setLoginKeyInput] = useState('');
  const [loginEnvVar, setLoginEnvVar] = useState<HostAgentCredentialEnvVar | ''>('');

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const loginOpSeqRef = useRef<Record<string, number>>({});
  const cancelledLoginSessionIdsRef = useRef<Set<string>>(new Set());
  const installJobsRef = useRef(installJobs);
  installJobsRef.current = installJobs;
  const loginSessionsRef = useRef(loginSessionByAgent);
  loginSessionsRef.current = loginSessionByAgent;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const displayLocalizedError = (raw: string | null | undefined, fallback: string): string => {
    const cleaned = raw?.trim().slice(0, 180);
    if (!cleaned) return fallback;
    if (locale.startsWith('zh')) {
      return /[\u4e00-\u9fff]/.test(cleaned) ? cleaned : fallback;
    }
    return cleaned;
  };

  const rawErrorDetailForZh = (raw: string | null | undefined): string | null => {
    if (!locale.startsWith('zh')) return null;
    const cleaned = raw?.trim().slice(0, 240);
    if (!cleaned || /[\u4e00-\u9fff]/.test(cleaned)) return null;
    return cleaned;
  };

  const refreshLiveState = useCallback(async (force = false) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(false);
    try {
      const devicesRes = await ailoraApi.listRunnerDevices();
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setRunnerEnabled(Boolean(devicesRes.runner_enabled));
      setLocalHostRunner(devicesRes.local_host ?? null);
      if (devicesRes.runner_enabled) {
        const agentsRes = await ailoraApi.detectHostExternalAgents(force);
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setHostAgents(Array.isArray(agentsRes.items) ? [...agentsRes.items] : []);
      }
    } catch {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setLoadError(true);
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refreshLiveState(false);
  }, [refreshLiveState]);

  const refreshRef = useRef(refreshLiveState);
  refreshRef.current = refreshLiveState;
  const onStateChangedRef = useRef(onStateChanged);
  onStateChangedRef.current = onStateChanged;

  // Poll active installation jobs
  const runningInstallIds = Object.values(installJobs)
    .filter((job) => job.status === 'running')
    .map((job) => `${job.agent_id}:${job.job_id}`)
    .sort()
    .join(',');

  useEffect(() => {
    if (!runningInstallIds) return;
    let cancelled = false;
    const inFlight = new Set<string>();
    const entries = runningInstallIds
      .split(',')
      .filter(Boolean)
      .map((pair) => {
        const idx = pair.indexOf(':');
        return { agentId: pair.slice(0, idx), jobId: pair.slice(idx + 1) };
      });
    const timer = window.setInterval(() => {
      for (const { agentId, jobId } of entries) {
        if (inFlight.has(agentId)) continue;
        inFlight.add(agentId);
        void ailoraApi
          .getHostAgentInstallStatus(agentId)
          .then(({ job }) => {
            if (!mountedRef.current || cancelled || !job) return;
            const current = installJobsRef.current[agentId];
            if (!current || current.job_id !== jobId || job.job_id !== jobId) return;
            const wasRunning = current.status === 'running';
            setInstallJobs((prev) => {
              const latest = prev[agentId];
              if (!latest || latest.job_id !== jobId) return prev;
              return { ...prev, [agentId]: job };
            });
            if (wasRunning && job.status === 'completed') {
              void refreshRef.current(true);
              onStateChangedRef.current?.();
            } else if (wasRunning && job.status === 'failed') {
              setExpandedLogId(agentId);
            }
          })
          .catch(() => undefined)
          .finally(() => {
            inFlight.delete(agentId);
          });
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [runningInstallIds]);

  // Poll active login sessions (device_code + slow post-submit completion)
  const pollingLoginIds = Object.values(loginSessionByAgent)
    .filter(
      (s) =>
        s.status === 'starting' ||
        s.status === 'awaiting_browser' ||
        ((s.status === 'awaiting_code' || s.status === 'awaiting_callback') &&
          submittedPollingByAgent[s.agent_id] === s.session_id),
    )
    .map((s) => `${s.agent_id}:${s.session_id}`)
    .sort()
    .join(',');

  useEffect(() => {
    if (!pollingLoginIds) return;
    let cancelled = false;
    const inFlight = new Set<string>();
    const entries = pollingLoginIds
      .split(',')
      .filter(Boolean)
      .map((pair) => {
        const idx = pair.indexOf(':');
        return { agentId: pair.slice(0, idx), sessionId: pair.slice(idx + 1) };
      });
    const timer = window.setInterval(() => {
      for (const { agentId, sessionId } of entries) {
        if (inFlight.has(agentId) || cancelledLoginSessionIdsRef.current.has(sessionId)) continue;
        inFlight.add(agentId);
        void ailoraApi
          .getHostAgentLoginStatus(agentId)
          .then(({ session }) => {
            if (!mountedRef.current || cancelled || !session) return;
            if (cancelledLoginSessionIdsRef.current.has(session.session_id)) return;
            const current = loginSessionsRef.current[agentId];
            if (!current || current.session_id !== sessionId || session.session_id !== sessionId) {
              return;
            }
            const wasActive =
              current.status === 'starting' ||
              current.status === 'awaiting_browser' ||
              current.status === 'awaiting_code' ||
              current.status === 'awaiting_callback';
            setLoginSessionByAgent((prev) => {
              const latest = prev[agentId];
              if (!latest || latest.session_id !== sessionId) return prev;
              if (cancelledLoginSessionIdsRef.current.has(session.session_id)) return prev;
              return { ...prev, [agentId]: session };
            });
            if (
              session.status === 'completed' ||
              session.status === 'failed' ||
              session.status === 'cancelled'
            ) {
              setSubmittedPollingByAgent((prev) => {
                if (prev[agentId] !== sessionId) return prev;
                const next = { ...prev };
                delete next[agentId];
                return next;
              });
            }
            if (wasActive && session.status === 'completed') {
              setOpenLoginAgentId((cur) => (cur === agentId ? null : cur));
              void refreshRef.current(true);
              onStateChangedRef.current?.();
            }
          })
          .catch(() => undefined)
          .finally(() => {
            inFlight.delete(agentId);
          });
      }
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [pollingLoginIds]);

  const beginAgentLoginOp = (agentId: string, op: 'start' | 'submit' | 'cancel'): number => {
    const seq = (loginOpSeqRef.current[agentId] ?? 0) + 1;
    loginOpSeqRef.current[agentId] = seq;
    setLoginBusyOpByAgent((prev) => ({ ...prev, [agentId]: op }));
    return seq;
  };
  const endAgentLoginOp = (agentId: string, seq: number): void => {
    if (!mountedRef.current || loginOpSeqRef.current[agentId] !== seq) return;
    setLoginBusyOpByAgent((prev) => {
      if (!prev[agentId]) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
  };

  const anyInstalling =
    startingInstallId !== null ||
    Object.values(installJobs).some((job) => job.status === 'running');
  const readyCount = hostAgents.filter((a) => a.status === 'ready').length;

  const visibleAgents = useMemo(() => {
    if (!targetAgentId || showAllAgents) return hostAgents;
    const focused = hostAgents.filter((a) => a.id === targetAgentId);
    return focused.length > 0 ? focused : hostAgents;
  }, [hostAgents, targetAgentId, showAllAgents]);

  const loginModeLabel = (mode: HostAgentLoginMode): string => {
    if (mode === 'device_code') return d.hostLoginModeDevice;
    if (mode === 'oauth_code_paste') return d.hostLoginModeCode;
    if (mode === 'oauth_callback_replay') return d.hostLoginModeCallback;
    return d.hostLoginModeKey;
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopiedKey(key);
      window.setTimeout(() => {
        if (mountedRef.current) setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1800);
    } catch {
      // ignore clipboard unavailability
    }
  };

  const handleEnableLocalHost = async () => {
    setEnablingHost(true);
    setLocalHostError(null);
    try {
      const res = await ailoraApi.enableLocalHostRunner();
      if (!mountedRef.current) return;
      setLocalHostRunner(res.status);
      onStateChanged?.();
    } catch (err) {
      if (!mountedRef.current) return;
      setLocalHostError(formatLocalizedError(err, locale));
    } finally {
      if (mountedRef.current) setEnablingHost(false);
    }
  };

  const clearAgentError = (agentId: string) => {
    setAgentErrorByAgent((prev) => {
      if (!(agentId in prev)) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
  };

  const setAgentError = (agentId: string, msg: string) => {
    setAgentErrorByAgent((prev) => ({ ...prev, [agentId]: msg }));
  };

  const openLoginForAgent = (item: DetectedExternalAgentRecord) => {
    const modes = item.login_modes ?? [];
    if (modes.length === 0) return;
    setLoginCodeInput('');
    setLoginCallbackInput('');
    setLoginKeyInput('');
    if (openLoginAgentId === item.id) {
      setOpenLoginAgentId(null);
      return;
    }
    const defaultMode = loginModeByAgent[item.id] ?? modes[0]!;
    setLoginModeByAgent((prev) => ({ ...prev, [item.id]: defaultMode }));
    setLoginEnvVar(item.credential_env_options?.[0]?.env_var ?? '');
    setOpenLoginAgentId(item.id);
  };

  const headerAction = (
    <button
      type="button"
      onClick={onDismiss}
      disabled={busy}
      aria-label={c.setupDismissBtn}
      className="icon-btn slip-card-close"
    >
      <X size={16} aria-hidden="true" className="ailora-sig sig-close" />
    </button>
  );

  const summaryLabel = useMemo(() => {
    if (targetAgentId) {
      const match = hostAgents.find((a) => a.id === targetAgentId);
      if (match) return match.display_name;
    }
    if (localHostRunner?.online) return d.localHostOnlineBadge;
    return slip.title || c.setupExternalAgentDefaultTitle;
  }, [
    targetAgentId,
    hostAgents,
    localHostRunner?.online,
    d.localHostOnlineBadge,
    slip.title,
    c.setupExternalAgentDefaultTitle,
  ]);

  const body = (
    <div className="space-y-3 text-xs" data-testid="external-agent-setup-card">
      {slip.prompt ? (
        <p className="m-0 leading-relaxed" style={{ color: 'var(--ailora-text-secondary)' }}>
          {slip.prompt}
        </p>
      ) : null}

      {loading && hostAgents.length === 0 ? (
        <div className="flex items-center gap-2 py-2" style={{ color: 'var(--ailora-text-muted)' }}>
          <Loader2
            size={14}
            className="animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          <span>{c.setupExternalAgentLoading}</span>
        </div>
      ) : !runnerEnabled ? (
        <div
          className="rounded-lg px-3 py-2.5 border"
          style={{
            background: 'var(--ailora-surface-elevated)',
            borderColor: 'var(--ailora-border-subtle)',
            color: 'var(--ailora-text-secondary)',
          }}
        >
          {c.setupExternalAgentDisabled}
        </div>
      ) : (
        <>
          {loadError ? (
            <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
              {c.setupExternalAgentLoadError}
            </div>
          ) : null}

          {/* Same-host 1-click runner status + CTA */}
          <div
            className="rounded-xl p-3 border space-y-2.5"
            style={{
              background: 'var(--ailora-surface-elevated)',
              borderColor: 'var(--ailora-border-subtle)',
            }}
            data-testid="setup-card-local-host-bar"
          >
            <div className="flex flex-col gap-2.5">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
                    {d.localHostTitle}
                  </span>
                  <span
                    className="inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap shrink-0"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      color: localHostRunner?.online
                        ? 'var(--ailora-accent-sage)'
                        : localHostRunner?.enabled
                          ? 'var(--ailora-accent-amber)'
                          : 'var(--ailora-text-muted)',
                    }}
                  >
                    {localHostRunner?.online
                      ? d.localHostOnlineBadge
                      : localHostRunner?.enabled
                        ? d.localHostStartingBadge
                        : d.localHostStoppedBadge}
                  </span>
                </div>
                <p className="m-0 leading-relaxed" style={{ color: 'var(--ailora-text-muted)' }}>
                  {localHostRunner?.online
                    ? c.setupExternalAgentOnlineHint
                    : readyCount === 0
                      ? d.localHostNeedCliHint
                      : d.localHostDesc}
                </p>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                <button
                  type="button"
                  disabled={enablingHost || (!localHostRunner?.enabled && readyCount === 0)}
                  onClick={() => void handleEnableLocalHost()}
                  className="slip-btn slip-btn-primary"
                >
                  {enablingHost ? (
                    <Loader2
                      size={14}
                      className="animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                  ) : localHostRunner?.enabled ? (
                    <RefreshCw size={14} aria-hidden="true" />
                  ) : (
                    <Play size={14} aria-hidden="true" />
                  )}
                  <span>
                    {enablingHost
                      ? d.localHostEnablingBtn
                      : localHostRunner?.enabled
                        ? d.localHostSyncBtn
                        : d.localHostEnableBtn}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void refreshLiveState(true)}
                  className="slip-btn slip-btn-quiet"
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  <span>{c.setupExternalAgentRescanBtn}</span>
                </button>
              </div>
            </div>

            {localHostError ? (
              <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
                {localHostError}
              </div>
            ) : localHostRunner?.last_error ? (
              <div className="space-y-1">
                <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
                  {displayLocalizedError(localHostRunner.last_error, d.localHostErrorFallback)}
                </div>
                {rawErrorDetailForZh(localHostRunner.last_error) ? (
                  <details className="text-xs" style={{ color: 'var(--ailora-text-muted)' }}>
                    <summary className="cursor-pointer select-none">{d.errorDetailsToggle}</summary>
                    <div className="mt-1 break-words [overflow-wrap:anywhere]">
                      {rawErrorDetailForZh(localHostRunner.last_error)}
                    </div>
                  </details>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Focused or full host CLI onboarding list */}
          {visibleAgents.length > 0 ? (
            <ul className="space-y-2 m-0 p-0 list-none">
              {visibleAgents.map((item) => {
                const statusLabel =
                  item.status === 'ready'
                    ? d.runnerHostCliStatusReady
                    : item.status === 'needs_bridge'
                      ? d.runnerHostCliStatusNeedsBridge
                      : d.runnerHostCliStatusMissing;
                const statusColor =
                  item.status === 'ready'
                    ? 'var(--ailora-accent-sage)'
                    : item.status === 'needs_bridge'
                      ? 'var(--ailora-accent-amber)'
                      : 'var(--ailora-text-muted)';
                const installJob = installJobs[item.id];
                const isInstalling =
                  startingInstallId === item.id || installJob?.status === 'running';
                const canAutoInstall = item.auto_installable === true && item.status !== 'ready';
                const loginModes = item.login_modes ?? [];
                const canInAppLogin = item.status !== 'not_installed' && loginModes.length > 0;
                const loginOpen = openLoginAgentId === item.id;
                const activeLoginMode = loginModeByAgent[item.id] ?? loginModes[0] ?? 'api_key';
                const loginSession = loginSessionByAgent[item.id] ?? null;
                const safeAuthUrl =
                  loginSession?.mode === activeLoginMode
                    ? isSafeHttpsUrl(loginSession.auth_url)
                    : null;
                const loginBusyOp = loginBusyOpByAgent[item.id] ?? null;
                const loginBusy = loginBusyOp !== null;
                const isStartingLogin = loginBusyOp === 'start';
                const isSubmittingLogin = loginBusyOp === 'submit';
                const agentError = agentErrorByAgent[item.id] ?? null;

                return (
                  <li
                    key={item.id}
                    className="rounded-lg p-3 border space-y-2"
                    style={{
                      background: 'var(--ailora-surface-elevated)',
                      borderColor:
                        item.id === targetAgentId
                          ? 'var(--ailora-border-strong)'
                          : 'var(--ailora-border-subtle)',
                    }}
                    data-testid={`setup-agent-row-${item.id}`}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <span
                          className="font-medium"
                          style={{ color: 'var(--ailora-text-primary)' }}
                        >
                          {item.display_name}
                        </span>
                        <span
                          className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap"
                          style={{ background: 'var(--ailora-surface-paper)', color: statusColor }}
                        >
                          {statusLabel}
                        </span>
                        {item.auth_status === 'signed_in' ? (
                          <span
                            className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              color: 'var(--ailora-accent-sage)',
                            }}
                          >
                            {d.hostAuthSignedIn}
                          </span>
                        ) : item.auth_status === 'signed_out' ? (
                          <span
                            className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              color: 'var(--ailora-accent-amber)',
                            }}
                          >
                            {d.hostAuthSignedOut}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {canAutoInstall ? (
                          <button
                            type="button"
                            disabled={isInstalling || anyInstalling}
                            onClick={() =>
                              setConfirmInstallId((cur) => (cur === item.id ? null : item.id))
                            }
                            className="slip-btn slip-btn-secondary"
                          >
                            {isInstalling ? (
                              <Loader2
                                size={14}
                                className="animate-spin motion-reduce:animate-none"
                                aria-hidden="true"
                              />
                            ) : (
                              <Download size={14} aria-hidden="true" />
                            )}
                            <span>
                              {isInstalling
                                ? d.hostInstallingBtn
                                : item.status === 'needs_bridge'
                                  ? d.hostInstallBridgeBtn
                                  : d.hostInstallBtn}
                            </span>
                          </button>
                        ) : null}

                        {canInAppLogin ? (
                          <button
                            type="button"
                            aria-expanded={loginOpen}
                            onClick={() => openLoginForAgent(item)}
                            className="slip-btn slip-btn-quiet"
                          >
                            {loginOpen ? (
                              <X size={14} aria-hidden="true" />
                            ) : (
                              <KeyRound size={14} aria-hidden="true" />
                            )}
                            <span>
                              {loginOpen
                                ? d.hostLoginCloseBtn
                                : item.auth_status === 'signed_in'
                                  ? d.hostReloginBtn
                                  : d.hostLoginBtn}
                            </span>
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {confirmInstallId === item.id && canAutoInstall && !anyInstalling ? (
                      <div
                        className="rounded-lg px-2.5 py-2 border flex items-center justify-between gap-2 flex-wrap"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          borderColor: 'var(--ailora-border-strong)',
                        }}
                      >
                        <span style={{ color: 'var(--ailora-text-secondary)' }}>
                          {d.hostInstallConfirmPrompt}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={anyInstalling}
                            onClick={() => {
                              if (anyInstalling) return;
                              const bridgeOnly = item.status === 'needs_bridge';
                              setConfirmInstallId(null);
                              setStartingInstallId(item.id);
                              clearAgentError(item.id);
                              void ailoraApi
                                .installHostAgent(item.id, {
                                  confirmed: true,
                                  bridge_only: bridgeOnly,
                                })
                                .then(({ job }) => {
                                  if (!mountedRef.current) return;
                                  setInstallJobs((prev) => ({ ...prev, [item.id]: job }));
                                  if (job.status === 'completed') {
                                    void refreshLiveState(true);
                                    onStateChanged?.();
                                  } else if (job.status === 'failed') {
                                    setExpandedLogId(item.id);
                                  }
                                })
                                .catch((err) => {
                                  if (!mountedRef.current) return;
                                  setAgentError(item.id, formatLocalizedError(err, locale));
                                })
                                .finally(() => {
                                  if (mountedRef.current) {
                                    setStartingInstallId((cur) => (cur === item.id ? null : cur));
                                  }
                                });
                            }}
                            className="slip-btn slip-btn-primary"
                          >
                            {d.hostInstallConfirmBtn}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmInstallId(null)}
                            className="slip-btn slip-btn-quiet"
                          >
                            {d.cancelBtn}
                          </button>
                        </div>
                      </div>
                    ) : null}

                    {installJob && installJob.status === 'failed' ? (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
                            {displayLocalizedError(
                              installJob.error_message,
                              formatSettingsCopy(d.hostInstallFailedToastTemplate, {
                                name: item.display_name,
                              }),
                            )}
                          </span>
                          {installJob.log_tail ? (
                            <button
                              type="button"
                              aria-expanded={expandedLogId === item.id}
                              onClick={() =>
                                setExpandedLogId((cur) => (cur === item.id ? null : item.id))
                              }
                              className="slip-btn slip-btn-quiet"
                            >
                              {d.hostInstallShowLog}
                            </button>
                          ) : null}
                        </div>
                        {!installJob.log_tail && rawErrorDetailForZh(installJob.error_message) ? (
                          <details
                            className="text-xs"
                            style={{ color: 'var(--ailora-text-muted)' }}
                          >
                            <summary className="cursor-pointer select-none">
                              {d.errorDetailsToggle}
                            </summary>
                            <div className="mt-1 break-words [overflow-wrap:anywhere]">
                              {rawErrorDetailForZh(installJob.error_message)}
                            </div>
                          </details>
                        ) : null}
                        {expandedLogId === item.id && installJob.log_tail ? (
                          <pre
                            className="rounded-md p-2 text-xs whitespace-pre-wrap break-words max-h-36 overflow-auto m-0 border"
                            style={{
                              background: 'var(--ailora-surface-paper)',
                              borderColor: 'var(--ailora-border-subtle)',
                              color: 'var(--ailora-text-secondary)',
                            }}
                          >
                            {installJob.log_tail}
                          </pre>
                        ) : null}
                      </div>
                    ) : null}

                    {item.status === 'not_installed' && item.auto_installable === false ? (
                      <p className="m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                        {d.hostInstallManualNote}
                      </p>
                    ) : null}

                    {loginOpen && canInAppLogin ? (
                      <div
                        className="rounded-lg p-3 border space-y-2.5"
                        style={{
                          background: 'var(--ailora-surface-paper)',
                          borderColor: 'var(--ailora-border-strong)',
                        }}
                        data-testid="setup-agent-login-drawer"
                      >
                        {loginModes.length > 1 ? (
                          <div
                            className="settings-segmented w-full"
                            style={{ display: 'flex', width: '100%' }}
                            role="group"
                            aria-label={d.hostLoginBtn}
                          >
                            {loginModes.map((mode) => {
                              const selected = activeLoginMode === mode;
                              return (
                                <button
                                  key={mode}
                                  type="button"
                                  aria-pressed={selected}
                                  data-active={selected ? 'true' : 'false'}
                                  onClick={() => {
                                    setLoginKeyInput('');
                                    setLoginCodeInput('');
                                    setLoginCallbackInput('');
                                    setLoginModeByAgent((prev) => ({
                                      ...prev,
                                      [item.id]: mode,
                                    }));
                                  }}
                                  className="settings-seg flex-1 text-xs"
                                >
                                  {loginModeLabel(mode)}
                                </button>
                              );
                            })}
                          </div>
                        ) : null}

                        {activeLoginMode === 'api_key' ? (
                          <div className="space-y-2">
                            {item.credential_env_options &&
                            item.credential_env_options.length > 1 ? (
                              <select
                                aria-label={d.hostLoginModeKey}
                                value={loginEnvVar || item.credential_env_options[0]!.env_var}
                                onChange={(e) =>
                                  setLoginEnvVar(e.target.value as HostAgentCredentialEnvVar)
                                }
                                className="ailora-select w-full px-3 py-2 text-xs"
                                style={{
                                  background: 'var(--ailora-surface-elevated)',
                                  borderColor: 'var(--ailora-border-strong)',
                                }}
                              >
                                {item.credential_env_options.map((opt) => (
                                  <option key={opt.env_var} value={opt.env_var}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            ) : null}
                            <div className="flex items-center gap-2 flex-wrap">
                              <input
                                type="password"
                                autoComplete="off"
                                aria-label={d.hostLoginKeyPlaceholder}
                                value={loginKeyInput}
                                onChange={(e) => setLoginKeyInput(e.target.value)}
                                placeholder={d.hostLoginKeyPlaceholder}
                                className="ailora-field flex-1 min-w-[10rem] w-full sm:w-auto px-3 py-2 text-xs"
                                style={{
                                  background: 'var(--ailora-surface-elevated)',
                                  borderColor: 'var(--ailora-border-strong)',
                                }}
                              />
                              <button
                                type="button"
                                disabled={loginBusy || !loginKeyInput.trim()}
                                onClick={() => {
                                  const secret = loginKeyInput.trim();
                                  if (!secret) return;
                                  const envVar = (loginEnvVar ||
                                    item.credential_env_options?.[0]?.env_var) as
                                    HostAgentCredentialEnvVar | undefined;
                                  const seq = beginAgentLoginOp(item.id, 'submit');
                                  clearAgentError(item.id);
                                  void ailoraApi
                                    .submitHostAgentLogin(item.id, {
                                      mode: 'api_key',
                                      api_key: secret,
                                      ...(envVar ? { env_var: envVar } : {}),
                                    })
                                    .then(({ session }) => {
                                      if (
                                        !mountedRef.current ||
                                        loginOpSeqRef.current[item.id] !== seq
                                      ) {
                                        return;
                                      }
                                      setLoginKeyInput('');
                                      setLoginSessionByAgent((prev) => ({
                                        ...prev,
                                        [item.id]: session,
                                      }));
                                      setOpenLoginAgentId((cur) => (cur === item.id ? null : cur));
                                      void refreshLiveState(true);
                                      onStateChanged?.();
                                    })
                                    .catch((err) => {
                                      if (
                                        !mountedRef.current ||
                                        loginOpSeqRef.current[item.id] !== seq
                                      ) {
                                        return;
                                      }
                                      setAgentError(item.id, formatLocalizedError(err, locale));
                                    })
                                    .finally(() => endAgentLoginOp(item.id, seq));
                                }}
                                className="slip-btn slip-btn-primary"
                              >
                                {isSubmittingLogin
                                  ? d.hostLoginSubmittingBtn
                                  : d.hostLoginSubmitBtn}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-2">
                            <div className="flex items-center gap-2 flex-wrap">
                              <button
                                type="button"
                                disabled={loginBusy}
                                onClick={() => {
                                  const seq = beginAgentLoginOp(item.id, 'start');
                                  clearAgentError(item.id);
                                  void ailoraApi
                                    .startHostAgentLogin(item.id, activeLoginMode)
                                    .then(({ session }) => {
                                      if (
                                        !mountedRef.current ||
                                        loginOpSeqRef.current[item.id] !== seq
                                      ) {
                                        return;
                                      }
                                      setSubmittedPollingByAgent((prev) => {
                                        if (!(item.id in prev)) return prev;
                                        const next = { ...prev };
                                        delete next[item.id];
                                        return next;
                                      });
                                      setLoginSessionByAgent((prev) => ({
                                        ...prev,
                                        [item.id]: session,
                                      }));
                                      if (session.status === 'completed') {
                                        setLoginCodeInput('');
                                        setLoginCallbackInput('');
                                        setLoginKeyInput('');
                                        setOpenLoginAgentId((cur) =>
                                          cur === item.id ? null : cur,
                                        );
                                        void refreshLiveState(true);
                                        onStateChanged?.();
                                      }
                                    })
                                    .catch((err) => {
                                      if (
                                        !mountedRef.current ||
                                        loginOpSeqRef.current[item.id] !== seq
                                      ) {
                                        return;
                                      }
                                      setAgentError(item.id, formatLocalizedError(err, locale));
                                    })
                                    .finally(() => endAgentLoginOp(item.id, seq));
                                }}
                                className="slip-btn slip-btn-secondary"
                              >
                                {isStartingLogin ? (
                                  <Loader2
                                    size={14}
                                    className="animate-spin motion-reduce:animate-none"
                                    aria-hidden="true"
                                  />
                                ) : null}
                                <span>
                                  {isStartingLogin ? d.hostLoginStartingBtn : d.hostLoginStartBtn}
                                </span>
                              </button>

                              {safeAuthUrl ? (
                                <a
                                  href={safeAuthUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="slip-btn slip-btn-primary no-underline"
                                >
                                  <span>{d.hostLoginOpenUrlBtn}</span>
                                  <ExternalLink size={13} aria-hidden="true" />
                                </a>
                              ) : null}

                              {loginSession &&
                              (loginSession.status === 'starting' ||
                                loginSession.status === 'awaiting_browser' ||
                                loginSession.status === 'awaiting_code' ||
                                loginSession.status === 'awaiting_callback') ? (
                                <button
                                  type="button"
                                  disabled={loginBusy}
                                  onClick={() => {
                                    const cancelledId = loginSession.session_id;
                                    const seq = beginAgentLoginOp(item.id, 'cancel');
                                    cancelledLoginSessionIdsRef.current.add(cancelledId);
                                    setSubmittedPollingByAgent((prev) => {
                                      if (!(item.id in prev)) return prev;
                                      const next = { ...prev };
                                      delete next[item.id];
                                      return next;
                                    });
                                    setLoginSessionByAgent((prev) => {
                                      if (prev[item.id]?.session_id !== cancelledId) return prev;
                                      const next = { ...prev };
                                      delete next[item.id];
                                      return next;
                                    });
                                    void ailoraApi
                                      .cancelHostAgentLogin(item.id, cancelledId)
                                      .catch(() => undefined)
                                      .finally(() => endAgentLoginOp(item.id, seq));
                                  }}
                                  className="slip-btn slip-btn-quiet"
                                >
                                  {d.cancelBtn}
                                </button>
                              ) : null}
                            </div>

                            {activeLoginMode === 'device_code' &&
                            loginSession?.mode === 'device_code' &&
                            loginSession.user_code ? (
                              <div className="space-y-1.5">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <code
                                    className="rounded-md px-2.5 py-1 text-sm font-semibold tracking-wider border select-all"
                                    style={{
                                      background: 'var(--ailora-surface-elevated)',
                                      borderColor: 'var(--ailora-border-subtle)',
                                      color: 'var(--ailora-text-primary)',
                                    }}
                                  >
                                    {loginSession.user_code}
                                  </code>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void handleCopy(
                                        `setup_code_${item.id}`,
                                        loginSession.user_code!,
                                      )
                                    }
                                    className="slip-btn slip-btn-quiet"
                                  >
                                    {copiedKey === `setup_code_${item.id}` ? (
                                      <Check size={14} aria-hidden="true" />
                                    ) : (
                                      <Copy size={14} aria-hidden="true" />
                                    )}
                                    <span>
                                      {copiedKey === `setup_code_${item.id}`
                                        ? d.copiedBtn
                                        : d.hostLoginCopyCodeBtn}
                                    </span>
                                  </button>
                                </div>
                                <p className="m-0" style={{ color: 'var(--ailora-text-muted)' }}>
                                  {d.hostLoginWaitingDevice}
                                </p>
                              </div>
                            ) : null}

                            {activeLoginMode === 'oauth_code_paste' &&
                            loginSession?.mode === 'oauth_code_paste' &&
                            loginSession.status === 'awaiting_code' ? (
                              <div className="flex items-center gap-2 flex-wrap">
                                <input
                                  type="text"
                                  autoComplete="off"
                                  aria-label={d.hostLoginCodePlaceholder}
                                  value={loginCodeInput}
                                  onChange={(e) => setLoginCodeInput(e.target.value)}
                                  placeholder={d.hostLoginCodePlaceholder}
                                  className="ailora-field flex-1 min-w-[10rem] w-full sm:w-auto px-3 py-2 text-xs"
                                  style={{
                                    background: 'var(--ailora-surface-elevated)',
                                    borderColor: 'var(--ailora-border-strong)',
                                  }}
                                />
                                <button
                                  type="button"
                                  disabled={loginBusy || !loginCodeInput.trim()}
                                  onClick={() => {
                                    if (!loginCodeInput.trim()) return;
                                    const seq = beginAgentLoginOp(item.id, 'submit');
                                    clearAgentError(item.id);
                                    void ailoraApi
                                      .submitHostAgentLogin(item.id, {
                                        session_id: loginSession.session_id,
                                        code: loginCodeInput.trim(),
                                      })
                                      .then(({ session }) => {
                                        if (
                                          !mountedRef.current ||
                                          loginOpSeqRef.current[item.id] !== seq
                                        ) {
                                          return;
                                        }
                                        setLoginCodeInput('');
                                        setLoginSessionByAgent((prev) => ({
                                          ...prev,
                                          [item.id]: session,
                                        }));
                                        if (session.status === 'completed') {
                                          setOpenLoginAgentId((cur) =>
                                            cur === item.id ? null : cur,
                                          );
                                          void refreshLiveState(true);
                                          onStateChanged?.();
                                        } else if (session.status === 'awaiting_code') {
                                          setSubmittedPollingByAgent((prev) => ({
                                            ...prev,
                                            [item.id]: session.session_id,
                                          }));
                                        }
                                      })
                                      .catch((err) => {
                                        if (
                                          !mountedRef.current ||
                                          loginOpSeqRef.current[item.id] !== seq
                                        ) {
                                          return;
                                        }
                                        setAgentError(item.id, formatLocalizedError(err, locale));
                                      })
                                      .finally(() => endAgentLoginOp(item.id, seq));
                                  }}
                                  className="slip-btn slip-btn-primary"
                                >
                                  {isSubmittingLogin
                                    ? d.hostLoginSubmittingBtn
                                    : d.hostLoginSubmitBtn}
                                </button>
                              </div>
                            ) : null}

                            {activeLoginMode === 'oauth_callback_replay' &&
                            loginSession?.mode === 'oauth_callback_replay' &&
                            loginSession.status === 'awaiting_callback' ? (
                              <div className="space-y-1.5">
                                <p
                                  className="m-0 leading-relaxed"
                                  style={{ color: 'var(--ailora-text-muted)' }}
                                >
                                  {d.hostLoginCallbackHint}
                                </p>
                                <div className="flex items-center gap-2 flex-wrap">
                                  <input
                                    type="text"
                                    autoComplete="off"
                                    aria-label={d.hostLoginCallbackPlaceholder}
                                    value={loginCallbackInput}
                                    onChange={(e) => setLoginCallbackInput(e.target.value)}
                                    placeholder={d.hostLoginCallbackPlaceholder}
                                    className="ailora-field flex-1 min-w-[10rem] w-full sm:w-auto px-3 py-2 text-xs"
                                    style={{
                                      background: 'var(--ailora-surface-elevated)',
                                      borderColor: 'var(--ailora-border-strong)',
                                    }}
                                  />
                                  <button
                                    type="button"
                                    disabled={loginBusy || !loginCallbackInput.trim()}
                                    onClick={() => {
                                      if (!loginCallbackInput.trim()) return;
                                      const seq = beginAgentLoginOp(item.id, 'submit');
                                      clearAgentError(item.id);
                                      void ailoraApi
                                        .submitHostAgentLogin(item.id, {
                                          session_id: loginSession.session_id,
                                          callback_url: loginCallbackInput.trim(),
                                        })
                                        .then(({ session }) => {
                                          if (
                                            !mountedRef.current ||
                                            loginOpSeqRef.current[item.id] !== seq
                                          ) {
                                            return;
                                          }
                                          setLoginCallbackInput('');
                                          setLoginSessionByAgent((prev) => ({
                                            ...prev,
                                            [item.id]: session,
                                          }));
                                          if (session.status === 'completed') {
                                            setOpenLoginAgentId((cur) =>
                                              cur === item.id ? null : cur,
                                            );
                                            void refreshLiveState(true);
                                            onStateChanged?.();
                                          } else if (session.status === 'awaiting_callback') {
                                            setSubmittedPollingByAgent((prev) => ({
                                              ...prev,
                                              [item.id]: session.session_id,
                                            }));
                                          }
                                        })
                                        .catch((err) => {
                                          if (
                                            !mountedRef.current ||
                                            loginOpSeqRef.current[item.id] !== seq
                                          ) {
                                            return;
                                          }
                                          setAgentError(item.id, formatLocalizedError(err, locale));
                                        })
                                        .finally(() => endAgentLoginOp(item.id, seq));
                                    }}
                                    className="slip-btn slip-btn-primary"
                                  >
                                    {isSubmittingLogin
                                      ? d.hostLoginSubmittingBtn
                                      : d.hostLoginSubmitBtn}
                                  </button>
                                </div>
                              </div>
                            ) : null}

                            {loginSession?.status === 'failed' ? (
                              <div className="space-y-1">
                                <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
                                  {displayLocalizedError(
                                    loginSession.message,
                                    d.hostLoginFailedFallback,
                                  )}
                                </div>
                                {rawErrorDetailForZh(loginSession.message) ? (
                                  <details
                                    className="text-xs"
                                    style={{ color: 'var(--ailora-text-muted)' }}
                                  >
                                    <summary className="cursor-pointer select-none">
                                      {d.errorDetailsToggle}
                                    </summary>
                                    <div className="mt-1 break-words [overflow-wrap:anywhere]">
                                      {rawErrorDetailForZh(loginSession.message)}
                                    </div>
                                  </details>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        )}
                      </div>
                    ) : null}

                    {agentError ? (
                      <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
                        {agentError}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}

          {targetAgentId && hostAgents.length > 1 ? (
            <div>
              <button
                type="button"
                aria-expanded={showAllAgents}
                onClick={() => setShowAllAgents((prev) => !prev)}
                className="slip-btn slip-btn-quiet"
              >
                {showAllAgents ? c.setupExternalAgentHideAllBtn : c.setupExternalAgentShowAllBtn}
              </button>
            </div>
          ) : null}
        </>
      )}

      {error ? (
        <div role="alert" style={{ color: 'var(--ailora-accent-danger)' }}>
          {error}
        </div>
      ) : null}
    </div>
  );

  const footer = (
    <div className="flex items-center justify-between gap-2 flex-wrap w-full">
      <button type="button" disabled={busy} onClick={onDismiss} className="slip-btn slip-btn-quiet">
        {c.setupDismissBtn}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => onComplete(summaryLabel)}
        className="slip-btn slip-btn-primary"
      >
        {c.setupDoneBtn}
      </button>
    </div>
  );

  return (
    <SlipShell
      slipKind="external_agent_setup"
      eyebrow={c.setupExternalAgentEyebrow}
      title={slip.title || c.setupExternalAgentDefaultTitle}
      headerAction={headerAction}
      body={body}
      footer={footer}
      highlightStyle={highlightStyle}
    />
  );
}

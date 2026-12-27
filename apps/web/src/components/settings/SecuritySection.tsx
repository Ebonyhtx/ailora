import { useState } from 'react';
import { isValidSvixWebhookSecret, normalizeEmailAddress, normalizeOrigin } from '@ailora/protocol';
import { Copy, Globe, RefreshCw } from 'lucide-react';
import {
  AnimatedEye,
  AnimatedArrowLeft as ArrowLeft,
  AnimatedChevronDown as ChevronDown,
  AnimatedChevronRight as ChevronRight,
  AnimatedEyeOff as EyeOff,
  AnimatedPlus as Plus,
  AnimatedTrash as Trash2,
} from '../motion/icons/index.js';
import { Switch } from '../ui/Switch.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../motion-primitives/disclosure.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import { formatSettingsCopy, type SettingsCopy } from '../../lib/copy/settings.js';
import type {
  ApprovalPolicyState,
  AutonomyGrantView,
  EmailAccountCreatePayload,
  EmailAccountPayload,
  EmailAccountUpdatePayload,
  EmailAccountView,
  EmailProviderKind,
  EmailTestConnectionPayload,
  EmailTestConnectionResult,
  InboundEmailView,
  LocaleCode,
  BrowserSiteStateRecord,
  PermissionActivityView,
  PersonalVaultItem,
  PersonalVaultPayload,
} from '../../lib/types.js';
import { SettingsConfirmDialog } from './SettingsConfirmDialog.js';
import { getCopy, pickLocaleText } from '../../lib/i18n.js';

export interface SecuritySectionProps {
  readonly locale: LocaleCode;
  readonly approvalPolicy?: ApprovalPolicyState | null | undefined;
  readonly authorizations?: readonly AutonomyGrantView[] | undefined;
  readonly recentPermissionActivity?: readonly PermissionActivityView[] | undefined;
  readonly personalVault?: PersonalVaultPayload | null | undefined;
  readonly browserSiteStates?: readonly BrowserSiteStateRecord[] | undefined;
  readonly onDeleteBrowserSiteState?: ((id: string) => Promise<void>) | undefined;
  readonly emailAccounts?: EmailAccountPayload | null | undefined;
  readonly inboundEmails?: readonly InboundEmailView[] | undefined;
  readonly inboundEmailsLoading?: boolean | undefined;
  readonly onRefreshInboundEmails?: (() => Promise<void>) | undefined;
  readonly onPatchApprovalPolicy?:
    ((patch: { web_fetch?: 'auto' | 'ask' | undefined }) => Promise<void>) | undefined;
  readonly onRevokeAuthorization?: ((id: string) => Promise<void>) | undefined;
  readonly onResetPermissions?: (() => Promise<void>) | undefined;
  readonly onCreatePersonalVaultItem?:
    | ((input: {
        name: string;
        site_url?: string | undefined;
        username?: string | undefined;
        secret: string;
        notes?: string | undefined;
      }) => Promise<PersonalVaultItem>)
    | undefined;
  readonly onUpdatePersonalVaultItem?:
    | ((
        id: string,
        input: {
          name?: string | undefined;
          site_url?: string | undefined;
          username?: string | undefined;
          secret?: string | undefined;
          notes?: string | null | undefined;
        },
      ) => Promise<PersonalVaultItem>)
    | undefined;
  readonly onDeletePersonalVaultItem?: ((id: string) => Promise<void>) | undefined;
  readonly onCreateEmailAccount?:
    ((input: EmailAccountCreatePayload) => Promise<EmailAccountView>) | undefined;
  readonly onUpdateEmailAccount?:
    ((id: string, input: EmailAccountUpdatePayload) => Promise<EmailAccountView>) | undefined;
  readonly onDeleteEmailAccount?: ((id: string) => Promise<void>) | undefined;
  readonly onTestEmailAccount?:
    ((input: EmailTestConnectionPayload) => Promise<EmailTestConnectionResult>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

type VaultViewMode = 'list' | 'create' | { readonly editId: string };
type EmailViewMode = 'list' | 'create' | { readonly editId: string };

function maskAccount(value: string): string {
  const clean = value.trim();
  if (!clean) return '';
  const at = clean.indexOf('@');
  if (at > 0) {
    const local = clean.slice(0, at);
    const domain = clean.slice(at + 1);
    return `${local.slice(0, 1)}***@${domain}`;
  }
  if (clean.length <= 2) return '•••';
  return `${clean.slice(0, 1)}***${clean.slice(-1)}`;
}

interface EmailProviderPreset {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
}

const EMAIL_PROVIDER_PRESETS: Readonly<Record<string, EmailProviderPreset>> = {
  'gmail.com': { host: 'smtp.gmail.com', port: 465, secure: true },
  'googlemail.com': { host: 'smtp.gmail.com', port: 465, secure: true },
  'qq.com': { host: 'smtp.qq.com', port: 465, secure: true },
  'foxmail.com': { host: 'smtp.qq.com', port: 465, secure: true },
  '163.com': { host: 'smtp.163.com', port: 465, secure: true },
  '126.com': { host: 'smtp.126.com', port: 465, secure: true },
  'yeah.net': { host: 'smtp.yeah.net', port: 465, secure: true },
  'outlook.com': { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  'hotmail.com': { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  'live.com': { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  'msn.com': { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  'icloud.com': { host: 'smtp.mail.me.com', port: 587, secure: false },
  'me.com': { host: 'smtp.mail.me.com', port: 587, secure: false },
  'yahoo.com': { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
};

function presetForEmailAddress(raw: string): EmailProviderPreset | null {
  const normalized = normalizeEmailAddress(raw);
  if (!normalized) return null;
  const domain = normalized.slice(normalized.indexOf('@') + 1);
  if (!domain) return null;
  return EMAIL_PROVIDER_PRESETS[domain] ?? { host: `smtp.${domain}`, port: 465, secure: true };
}

const GRANT_KIND_ORDER: Readonly<Record<string, number>> = {
  project: 0,
  email_recipient: 1,
  site: 2,
  read_source: 3,
  mcp_tool: 4,
};

function describeGrantDetail(
  row: AutonomyGrantView,
  locale: LocaleCode,
  settings: SettingsCopy,
): string {
  const detail = pickLocaleText(locale, row.detail_zh, row.detail_en);
  const parts: string[] = [detail];
  if (row.expires_at) {
    const expiresMs = Date.parse(row.expires_at);
    if (Number.isFinite(expiresMs)) {
      const formatted = new Intl.DateTimeFormat(locale, {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(expiresMs));
      parts.push(formatSettingsCopy(settings.security.expiresTemplate, { date: formatted }));
    }
  }
  if (row.max_actions !== null) {
    const remaining = row.remaining_actions ?? Math.max(0, row.max_actions - row.used_count);
    parts.push(
      formatSettingsCopy(settings.security.usedOfMaxLeftTemplate, {
        used: row.used_count,
        max: row.max_actions,
        remaining,
      }),
    );
  }
  return parts.filter(Boolean).join(' · ');
}

export function SecuritySection({
  locale,
  approvalPolicy,
  authorizations = [],
  recentPermissionActivity = [],
  personalVault,
  browserSiteStates = [],
  onDeleteBrowserSiteState,
  emailAccounts,
  inboundEmails = [],
  inboundEmailsLoading = false,
  onRefreshInboundEmails,
  onPatchApprovalPolicy,
  onRevokeAuthorization,
  onResetPermissions,
  onCreatePersonalVaultItem,
  onUpdatePersonalVaultItem,
  onDeletePersonalVaultItem,
  onCreateEmailAccount,
  onUpdateEmailAccount,
  onDeleteEmailAccount,
  onTestEmailAccount,
  onNotify,
}: SecuritySectionProps) {
  const copy = getSettingsCopy(locale);
  const browserCopy = getCopy(locale).browserWorkspace;
  const [pendingDelete, setPendingDelete] = useState<{
    readonly kind: 'vault';
    readonly id: string;
    readonly fromDetail: boolean;
  } | null>(null);
  const [vaultView, setVaultView] = useState<VaultViewMode>('list');
  const [siteUrlInput, setSiteUrlInput] = useState('');
  const [nameInput, setNameInput] = useState('');
  const [usernameInput, setUsernameInput] = useState('');
  const [secretInput, setSecretInput] = useState('');
  const [notesInput, setNotesInput] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [saving, setSaving] = useState(false);
  const [vaultInvalid, setVaultInvalid] = useState(false);
  const [pendingWeb, setPendingWeb] = useState(false);
  const [webConfirmNext, setWebConfirmNext] = useState<boolean | null>(null);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [pendingDeleteBrowserSite, setPendingDeleteBrowserSite] =
    useState<BrowserSiteStateRecord | null>(null);
  const [deletingBrowserSiteIds, setDeletingBrowserSiteIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingRevoke, setPendingRevoke] = useState<AutonomyGrantView | null>(null);
  const [emailView, setEmailView] = useState<EmailViewMode>('list');
  const [emailProvider, setEmailProvider] = useState<EmailProviderKind>('smtp');
  const [emailAddressInput, setEmailAddressInput] = useState('');
  const [emailInitialAddress, setEmailInitialAddress] = useState('');
  const [emailDisplayNameInput, setEmailDisplayNameInput] = useState('');
  const [emailAuthCodeInput, setEmailAuthCodeInput] = useState('');
  const [emailHostInput, setEmailHostInput] = useState('');
  const [emailPortInput, setEmailPortInput] = useState('465');
  const [emailSecureInput, setEmailSecureInput] = useState(true);
  const [emailAdvancedOpen, setEmailAdvancedOpen] = useState(false);
  const [emailAdvancedTouched, setEmailAdvancedTouched] = useState(false);
  const [showEmailAuthCode, setShowEmailAuthCode] = useState(false);
  const [emailInboundEnabled, setEmailInboundEnabled] = useState(false);
  const [emailWebhookSecretInput, setEmailWebhookSecretInput] = useState('');
  const [emailClearWebhookSecret, setEmailClearWebhookSecret] = useState(false);
  const [showEmailWebhookSecret, setShowEmailWebhookSecret] = useState(false);
  const [emailBoundOwnersInput, setEmailBoundOwnersInput] = useState('');
  const [emailOwnerAutoRoute, setEmailOwnerAutoRoute] = useState(true);
  const [emailInboundOpen, setEmailInboundOpen] = useState(false);
  const [emailSaving, setEmailSaving] = useState(false);
  const [emailTesting, setEmailTesting] = useState(false);
  const [emailTestingId, setEmailTestingId] = useState<string | null>(null);
  const [emailInvalidField, setEmailInvalidField] = useState<
    'address' | 'auth' | 'host' | 'port' | 'webhook' | 'owners' | null
  >(null);
  const [emailTestFeedback, setEmailTestFeedback] = useState<{
    readonly tone: 'ok' | 'error';
    readonly message: string;
  } | null>(null);
  const [emailRowFeedback, setEmailRowFeedback] = useState<{
    readonly id: string;
    readonly tone: 'ok' | 'error';
    readonly message: string;
  } | null>(null);
  const [pendingDeleteEmail, setPendingDeleteEmail] = useState<EmailAccountView | null>(null);

  const emailItems = emailAccounts?.items ?? [];
  const mapEmailTestError = (code: string | undefined): string => {
    switch (code) {
      case 'ERR_EMAIL_AUTH_REQUIRED':
        return copy.settings.security.emailReauthRequired;
      case 'ERR_EMAIL_AUTH_FAILED':
        return copy.settings.security.emailTestAuthFailed;
      case 'ERR_EMAIL_TLS_FAILED':
        return copy.settings.security.emailTestEncryptionFailed;
      case 'ERR_EMAIL_RECIPIENT_REJECTED':
        return copy.settings.security.emailTestRejected;
      case 'ERR_EMAIL_NOT_CONFIGURED':
        return copy.settings.security.emailTestMissingSecret;
      case 'ERR_VALIDATION':
      case 'ERR_SSRF_BLOCKED':
        return copy.settings.security.emailTestInvalidSettings;
      case 'ERR_SANDBOX_BROKER_UNAVAILABLE':
      case 'ERR_TIMEOUT':
      case 'ERR_EMAIL_DELIVERY_FAILED':
        return copy.settings.security.emailTestUnavailable;
      default:
        return copy.settings.security.emailTestFailed;
    }
  };

  const openCreateEmailView = () => {
    setEmailView('create');
    setEmailProvider('smtp');
    setEmailAddressInput('');
    setEmailInitialAddress('');
    setEmailDisplayNameInput('');
    setEmailAuthCodeInput('');
    setEmailHostInput('');
    setEmailPortInput('465');
    setEmailSecureInput(true);
    setEmailAdvancedOpen(false);
    setEmailAdvancedTouched(false);
    setShowEmailAuthCode(false);
    setEmailInboundEnabled(false);
    setEmailWebhookSecretInput('');
    setEmailClearWebhookSecret(false);
    setShowEmailWebhookSecret(false);
    setEmailBoundOwnersInput('');
    setEmailOwnerAutoRoute(true);
    setEmailInvalidField(null);
    setEmailTestFeedback(null);
  };

  const openEditEmailView = (item: EmailAccountView) => {
    const provider: EmailProviderKind = item.provider ?? 'smtp';
    setEmailView({ editId: item.id });
    setEmailProvider(provider);
    setEmailAddressInput(item.address);
    setEmailInitialAddress(item.address);
    setEmailDisplayNameInput(item.display_name);
    setEmailAuthCodeInput('');
    if (provider === 'smtp') {
      setEmailHostInput(item.smtp_host);
      setEmailPortInput(String(item.smtp_port));
      setEmailSecureInput(item.secure);
      setEmailAdvancedTouched(true);
    } else {
      setEmailHostInput('');
      setEmailPortInput('465');
      setEmailSecureInput(true);
      setEmailAdvancedTouched(false);
    }
    setEmailAdvancedOpen(false);
    setShowEmailAuthCode(false);
    setEmailInboundEnabled(provider !== 'smtp' && Boolean(item.inbound_enabled));
    setEmailWebhookSecretInput('');
    setEmailClearWebhookSecret(false);
    setShowEmailWebhookSecret(false);
    setEmailBoundOwnersInput((item.bound_owner_emails ?? []).join(', '));
    setEmailOwnerAutoRoute(item.owner_auto_route ?? true);
    setEmailInvalidField(null);
    setEmailTestFeedback(null);
  };

  const returnToEmailList = () => {
    setEmailView('list');
    setEmailAuthCodeInput('');
    setEmailDisplayNameInput('');
    setEmailWebhookSecretInput('');
    setEmailClearWebhookSecret(false);
    setEmailTestFeedback(null);
    setEmailInvalidField(null);
    setShowEmailAuthCode(false);
    setShowEmailWebhookSecret(false);
  };

  const handleEmailProviderChange = (next: EmailProviderKind) => {
    setEmailProvider(next);
    setEmailInvalidField(null);
    setEmailTestFeedback(null);
    if (next === 'smtp') {
      setEmailInboundEnabled(false);
      setEmailWebhookSecretInput('');
      setEmailClearWebhookSecret(false);
      if (editingEmailAccount?.provider === 'smtp') {
        setEmailHostInput(editingEmailAccount.smtp_host);
        setEmailPortInput(String(editingEmailAccount.smtp_port));
        setEmailSecureInput(editingEmailAccount.secure);
        setEmailAdvancedTouched(true);
      } else {
        setEmailAdvancedTouched(false);
        const preset = emailAddressInput.trim() ? presetForEmailAddress(emailAddressInput) : null;
        if (preset) {
          setEmailHostInput(preset.host);
          setEmailPortInput(String(preset.port));
          setEmailSecureInput(preset.secure);
        } else {
          setEmailHostInput('');
          setEmailPortInput('465');
          setEmailSecureInput(true);
        }
      }
    } else if (emailView === 'create') {
      setEmailInboundEnabled(true);
    }
  };

  const handleCopyCallbackUrl = (url: string) => {
    if (!url) return;
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard?.writeText) {
      void clipboard
        .writeText(url)
        .then(() => onNotify(copy.settings.security.emailCopiedToast, 'info'))
        .catch(() => undefined);
    }
  };

  const handleEmailAddressChange = (value: string) => {
    setEmailAddressInput(value);
    setEmailInvalidField(null);
    if (emailProvider !== 'smtp' || emailAdvancedTouched) return;
    const preset = presetForEmailAddress(value);
    if (!preset) return;
    setEmailHostInput(preset.host);
    setEmailPortInput(String(preset.port));
    setEmailSecureInput(preset.secure);
  };

  const validateEmailForm = (): {
    readonly provider: EmailProviderKind;
    readonly address: string;
    readonly host: string;
    readonly port: number;
    readonly boundOwners: readonly string[];
    readonly webhookSecret: string;
  } | null => {
    const trimmedAddress = emailAddressInput.trim();
    if (!trimmedAddress) {
      setEmailInvalidField('address');
      onNotify(copy.settings.security.emailRequired, 'error');
      return null;
    }
    const normalizedAddress = normalizeEmailAddress(trimmedAddress);
    if (!normalizedAddress) {
      setEmailInvalidField('address');
      onNotify(copy.settings.security.emailInvalid, 'error');
      return null;
    }
    if (emailView === 'create' && !emailAuthCodeInput.trim()) {
      setEmailInvalidField('auth');
      onNotify(copy.settings.security.emailAuthRequired, 'error');
      return null;
    }
    const editing =
      typeof emailView === 'object'
        ? emailItems.find((item) => item.id === emailView.editId)
        : undefined;
    const prevProvider: EmailProviderKind = editing?.provider ?? 'smtp';

    let host = '';
    let port = 443;
    if (emailProvider === 'smtp') {
      host = emailHostInput.trim().toLowerCase();
      if (!host) {
        setEmailInvalidField('host');
        setEmailAdvancedOpen(true);
        onNotify(copy.settings.security.emailHostRequired, 'error');
        return null;
      }
      const portText = emailPortInput.trim();
      port = Number(portText);
      if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
        setEmailInvalidField('port');
        setEmailAdvancedOpen(true);
        onNotify(copy.settings.security.emailPortInvalid, 'error');
        return null;
      }
    }

    const webhookSecret = emailProvider !== 'smtp' ? emailWebhookSecretInput.trim() : '';
    if (webhookSecret && !isValidSvixWebhookSecret(webhookSecret)) {
      setEmailInvalidField('webhook');
      onNotify(copy.settings.security.emailSigningSecretInvalid, 'error');
      return null;
    }

    const boundOwners: string[] = [];
    if (emailProvider !== 'smtp' && emailBoundOwnersInput.trim()) {
      const seen = new Set<string>();
      const tokens = emailBoundOwnersInput
        .split(/[\n,;，；]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      for (const token of tokens) {
        const normalized = normalizeEmailAddress(token);
        if (!normalized) {
          setEmailInvalidField('owners');
          onNotify(copy.settings.security.emailBoundOwnersInvalid, 'error');
          return null;
        }
        if (normalized === normalizedAddress) {
          setEmailInvalidField('owners');
          onNotify(copy.settings.security.emailBoundOwnersSelfError, 'error');
          return null;
        }
        if (!seen.has(normalized)) {
          seen.add(normalized);
          boundOwners.push(normalized);
        }
      }
      if (boundOwners.length > 5) {
        setEmailInvalidField('owners');
        onNotify(copy.settings.security.emailBoundOwnersLimitError, 'error');
        return null;
      }
    }

    if (editing && !emailAuthCodeInput.trim()) {
      const connectionChanged =
        emailProvider !== prevProvider ||
        normalizedAddress !== editing.address ||
        (emailProvider === 'smtp' &&
          (host.replace(/\.$/, '') !== editing.smtp_host ||
            port !== editing.smtp_port ||
            emailSecureInput !== editing.secure));
      if (connectionChanged) {
        setEmailInvalidField('auth');
        onNotify(copy.settings.security.emailReauthRequired, 'error');
        return null;
      }
    }
    setEmailInvalidField(null);
    return {
      provider: emailProvider,
      address: normalizedAddress,
      host,
      port,
      boundOwners,
      webhookSecret,
    };
  };

  const handleSaveEmailAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = validateEmailForm();
    if (!clean) return;
    const authCode = emailAuthCodeInput.trim();
    setEmailSaving(true);
    try {
      if (emailView === 'create') {
        if (!onCreateEmailAccount) return;
        if (clean.provider === 'smtp') {
          await onCreateEmailAccount({
            address: clean.address,
            display_name: emailDisplayNameInput.trim(),
            smtp_host: clean.host,
            smtp_port: clean.port,
            secure: emailSecureInput,
            username: clean.address,
            auth_code: authCode,
          });
        } else {
          await onCreateEmailAccount({
            provider: clean.provider,
            address: clean.address,
            display_name: emailDisplayNameInput.trim(),
            auth_code: authCode,
            inbound_enabled: emailInboundEnabled,
            ...(clean.webhookSecret ? { webhook_secret: clean.webhookSecret } : {}),
            bound_owner_emails: clean.boundOwners,
            owner_auto_route: emailOwnerAutoRoute,
          });
        }
        onNotify(copy.settings.security.emailSavedToast, 'info');
      } else if (typeof emailView === 'object' && onUpdateEmailAccount) {
        const editing = emailItems.find((item) => item.id === emailView.editId);
        const prevProvider: EmailProviderKind = editing?.provider ?? 'smtp';
        if (clean.provider === 'smtp') {
          await onUpdateEmailAccount(emailView.editId, {
            ...(prevProvider !== 'smtp' ? { provider: 'smtp' } : {}),
            address: clean.address,
            display_name: emailDisplayNameInput.trim(),
            smtp_host: clean.host,
            smtp_port: clean.port,
            secure: emailSecureInput,
            ...(clean.address !== emailInitialAddress ? { username: clean.address } : {}),
            ...(authCode ? { auth_code: authCode } : {}),
          });
        } else {
          await onUpdateEmailAccount(emailView.editId, {
            provider: clean.provider,
            address: clean.address,
            display_name: emailDisplayNameInput.trim(),
            ...(authCode ? { auth_code: authCode } : {}),
            inbound_enabled: emailInboundEnabled,
            ...(clean.webhookSecret
              ? { webhook_secret: clean.webhookSecret }
              : emailClearWebhookSecret
                ? { clear_webhook_secret: true }
                : {}),
            bound_owner_emails: clean.boundOwners,
            owner_auto_route: emailOwnerAutoRoute,
          });
        }
        onNotify(copy.settings.security.emailUpdatedToast, 'info');
      }
      returnToEmailList();
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      onNotify(
        code === 'ERR_VAULT_LOCKED'
          ? copy.settings.security.emailVaultLocked
          : code === 'ERR_EMAIL_AUTH_REQUIRED'
            ? copy.settings.security.emailReauthRequired
            : formatLocalizedError(err, locale),
        'error',
      );
    } finally {
      setEmailSaving(false);
    }
  };

  const handleTestEmailForm = async () => {
    const clean = validateEmailForm();
    if (!clean) return;
    const authCode = emailAuthCodeInput.trim();
    const editingId = typeof emailView === 'object' ? emailView.editId : undefined;
    if (emailView === 'create' && !authCode) {
      setEmailTestFeedback({
        tone: 'error',
        message: copy.settings.security.emailTestMissingSecret,
      });
      return;
    }
    if (!onTestEmailAccount) return;
    setEmailTesting(true);
    setEmailTestFeedback(null);
    try {
      const result = await onTestEmailAccount(
        clean.provider === 'smtp'
          ? {
              ...(editingId ? { account_id: editingId } : {}),
              address: clean.address,
              display_name: emailDisplayNameInput.trim(),
              smtp_host: clean.host,
              smtp_port: clean.port,
              secure: emailSecureInput,
              ...(authCode ? { auth_code: authCode } : {}),
            }
          : {
              provider: clean.provider,
              ...(editingId ? { account_id: editingId } : {}),
              address: clean.address,
              display_name: emailDisplayNameInput.trim(),
              ...(authCode ? { auth_code: authCode } : {}),
            },
      );
      setEmailTestFeedback(
        result.ok
          ? { tone: 'ok', message: copy.settings.security.emailTestOk }
          : { tone: 'error', message: mapEmailTestError(result.code) },
      );
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setEmailTestFeedback({ tone: 'error', message: mapEmailTestError(code) });
    } finally {
      setEmailTesting(false);
    }
  };

  const handleTestSavedEmail = async (item: EmailAccountView) => {
    if (!onTestEmailAccount) return;
    setEmailTestingId(item.id);
    setEmailRowFeedback(null);
    const provider: EmailProviderKind = item.provider ?? 'smtp';
    try {
      const result = await onTestEmailAccount(
        provider === 'smtp'
          ? {
              account_id: item.id,
              address: item.address,
              display_name: item.display_name,
              smtp_host: item.smtp_host,
              smtp_port: item.smtp_port,
              secure: item.secure,
              username: item.username,
            }
          : {
              provider,
              account_id: item.id,
              address: item.address,
              display_name: item.display_name,
            },
      );
      setEmailRowFeedback({
        id: item.id,
        tone: result.ok ? 'ok' : 'error',
        message: result.ok ? copy.settings.security.emailTestOk : mapEmailTestError(result.code),
      });
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setEmailRowFeedback({ id: item.id, tone: 'error', message: mapEmailTestError(code) });
    } finally {
      setEmailTestingId(null);
    }
  };

  const webEnabled = approvalPolicy?.web_fetch !== 'ask';
  const authorizationRows = [...authorizations]
    .filter((row) => row.kind !== 'package_set')
    .sort(
      (left, right) =>
        (GRANT_KIND_ORDER[left.kind] ?? 9) - (GRANT_KIND_ORDER[right.kind] ?? 9) ||
        right.created_at.localeCompare(left.created_at),
    );
  const recentActivity = recentPermissionActivity.slice(0, 5);
  const emailPresetReady =
    emailProvider === 'smtp' &&
    !emailAdvancedTouched &&
    presetForEmailAddress(emailAddressInput) !== null;
  const hasApiEmailAccount = emailItems.some(
    (item) => item.provider === 'resend' || item.provider === 'agentmail',
  );
  const editingEmailAccount =
    typeof emailView === 'object'
      ? emailItems.find((item) => item.id === emailView.editId)
      : undefined;
  const normalizedEditingEmailInput =
    normalizeEmailAddress(emailAddressInput) ?? emailAddressInput.trim().toLowerCase();
  const webhookSecretRemainsBound = Boolean(
    editingEmailAccount?.webhook_secret_configured &&
    !emailClearWebhookSecret &&
    editingEmailAccount.provider === emailProvider &&
    normalizedEditingEmailInput === editingEmailAccount.address,
  );
  const vaultItems = personalVault?.items ?? [];
  const normalizedSitePreview = siteUrlInput.trim()
    ? normalizeOrigin(siteUrlInput, { assumeHttps: true })
    : null;
  const siteUrlInvalid = Boolean(siteUrlInput.trim() && !normalizedSitePreview);

  const openCreateView = () => {
    setSiteUrlInput('');
    setNameInput('');
    setUsernameInput('');
    setSecretInput('');
    setNotesInput('');
    setShowSecret(false);
    setVaultView('create');
  };

  const openEditView = (item: PersonalVaultItem) => {
    setSiteUrlInput(item.site_url ?? '');
    setNameInput(item.name);
    setUsernameInput(item.username ?? '');
    setSecretInput('');
    setNotesInput(item.notes ?? '');
    setShowSecret(false);
    setVaultView({ editId: item.id });
  };

  const returnToList = () => {
    setVaultView('list');
    setShowSecret(false);
    setVaultInvalid(false);
  };

  const handleSaveVault = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = nameInput.trim();
    const cleanSecret = secretInput.trim();
    if (!cleanName) {
      setVaultInvalid(true);
      onNotify(copy.settings.security.nameRequired, 'error');
      return;
    }
    if (vaultView === 'create' && !cleanSecret) {
      setVaultInvalid(true);
      onNotify(copy.settings.security.secretRequired, 'error');
      return;
    }
    const cleanSiteUrl = siteUrlInput.trim();
    const normalizedSiteOrigin = cleanSiteUrl
      ? normalizeOrigin(cleanSiteUrl, { assumeHttps: true })
      : null;
    if (cleanSiteUrl && !normalizedSiteOrigin) {
      setVaultInvalid(true);
      onNotify(copy.settings.security.invalidWebsite, 'error');
      return;
    }
    setVaultInvalid(false);

    setSaving(true);
    try {
      if (vaultView === 'create') {
        if (!onCreatePersonalVaultItem) return;
        await onCreatePersonalVaultItem({
          name: cleanName,
          ...(normalizedSiteOrigin ? { site_url: normalizedSiteOrigin } : {}),
          ...(usernameInput.trim() ? { username: usernameInput.trim() } : {}),
          secret: cleanSecret,
          ...(notesInput.trim() ? { notes: notesInput.trim() } : {}),
        });
        onNotify(copy.settings.security.savedSafely, 'info');
      } else if (typeof vaultView === 'object' && onUpdatePersonalVaultItem) {
        await onUpdatePersonalVaultItem(vaultView.editId, {
          name: cleanName,
          site_url: normalizedSiteOrigin ?? '',
          username: usernameInput.trim(),
          ...(cleanSecret ? { secret: cleanSecret } : {}),
          notes: notesInput.trim() ? notesInput.trim() : null,
        });
        onNotify(copy.settings.security.updated, 'info');
      }
      returnToList();
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setSaving(false);
    }
  };

  const confirmWebToggle = () => {
    const next = webConfirmNext;
    if (next === null) return;
    setWebConfirmNext(null);
    if (!onPatchApprovalPolicy) return;
    setPendingWeb(true);
    void onPatchApprovalPolicy({ web_fetch: next ? 'auto' : 'ask' })
      .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
      .finally(() => setPendingWeb(false));
  };

  return (
    <div className="settings-pane">
      <section className="settings-card">
        <div className="settings-card-head">
          <div>
            <h4 className="settings-card-title">{copy.settings.security.defaultPolicyTitle}</h4>
          </div>
        </div>

        <div className="settings-row-list">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{copy.settings.security.webReadingTitle}</div>
              <div className="settings-row-desc">
                {webEnabled
                  ? copy.settings.security.webReadingDescOn
                  : copy.settings.security.webReadingDescOff}
              </div>
            </div>
            <Switch
              checked={webEnabled}
              onCheckedChange={(next) => setWebConfirmNext(next)}
              ariaLabel={copy.settings.security.webReadingTitle}
              disabled={pendingWeb || !onPatchApprovalPolicy}
            />
          </div>
        </div>

        <p className="settings-footnote">{copy.settings.security.webReadingFootnote}</p>
      </section>

      <section className="settings-card">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <h4 className="settings-card-title">
              {copy.settings.security.allowedCapabilitiesTitle}
              <span className="settings-capability-count">
                {formatSettingsCopy(copy.settings.security.allowedCapabilitiesCountTemplate, {
                  count: authorizationRows.length,
                })}
              </span>
            </h4>
            <p className="settings-card-desc">{copy.settings.security.allowedCapabilitiesDesc}</p>
          </div>
        </div>
        {authorizationRows.length === 0 || !onRevokeAuthorization ? (
          <p className="settings-capability-empty">
            {copy.settings.security.allowedCapabilitiesEmpty}
          </p>
        ) : (
          <ul className="settings-list">
            {authorizationRows.map((row) => (
              <li
                key={row.id}
                className="settings-list-row"
                data-grant-kind={row.kind}
                data-testid="autonomy-grant-row"
              >
                <span className="settings-list-label">
                  <span className="settings-capability-label">
                    <span>{pickLocaleText(locale, row.title_zh, row.title_en)}</span>
                  </span>
                  <span className="settings-row-desc" style={{ display: 'block' }}>
                    {describeGrantDetail(row, locale, copy.settings)}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setPendingRevoke(row)}
                  className="settings-link-danger"
                >
                  {copy.settings.security.revokeBtn}
                </button>
              </li>
            ))}
          </ul>
        )}
        {recentActivity.length > 0 ? (
          <Disclosure className="settings-capability-recent">
            <DisclosureTrigger className="request-fold-trigger">
              {({ open }) => (
                <>
                  <span>{copy.settings.security.permissionActivityTitle}</span>
                  <ChevronDown
                    size={16}
                    aria-hidden="true"
                    style={{ transform: open ? 'rotate(180deg)' : undefined }}
                  />
                </>
              )}
            </DisclosureTrigger>
            <DisclosureContent>
              <ul className="settings-capability-activity-list">
                {recentActivity.map((item) => (
                  <li key={item.id} className="settings-capability-activity-item">
                    <span>{pickLocaleText(locale, item.summary_zh, item.summary_en)}</span>
                    <time dateTime={item.created_at} className="settings-row-desc">
                      {new Intl.DateTimeFormat(locale, {
                        month: 'numeric',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      }).format(new Date(item.created_at))}
                    </time>
                  </li>
                ))}
              </ul>
            </DisclosureContent>
          </Disclosure>
        ) : null}
        {onResetPermissions ? (
          <div className="settings-capability-footer">
            <button
              type="button"
              onClick={() => setResetConfirmOpen(true)}
              className="settings-link-danger"
            >
              {copy.settings.security.restoreDefaultPermissionsBtn}
            </button>
          </div>
        ) : null}
      </section>

      <section className="settings-card" data-testid="settings-email-card">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <h4 className="settings-card-title">{copy.settings.security.emailTitle}</h4>
            <p className="settings-card-desc">{copy.settings.security.emailDesc}</p>
          </div>
          {emailView === 'list' && onCreateEmailAccount ? (
            <button
              type="button"
              onClick={openCreateEmailView}
              className="settings-btn settings-btn-primary"
            >
              <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
              <span>{copy.settings.security.addEmailBtn}</span>
            </button>
          ) : null}
        </div>

        {emailView === 'list' ? (
          emailItems.length === 0 ? (
            <div className="settings-empty">{copy.settings.security.emailEmpty}</div>
          ) : (
            <ul className="settings-list">
              {emailItems.map((item) => {
                const provider: EmailProviderKind = item.provider ?? 'smtp';
                const isApiProvider = provider === 'resend' || provider === 'agentmail';
                const boundCount = item.bound_owner_emails?.length ?? 0;
                return (
                  <li key={item.id} data-testid="email-account-row">
                    <div className="settings-list-row settings-list-row-card settings-email-row">
                      <div className="settings-row-copy">
                        <div className="settings-row-title">
                          {isApiProvider ? item.address : maskAccount(item.address)}
                        </div>
                        {item.display_name || !item.credential_configured ? (
                          <div className="settings-row-desc">
                            {[
                              item.display_name,
                              !item.credential_configured
                                ? copy.settings.security.emailCredentialMissing
                                : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        ) : null}
                        {isApiProvider ? (
                          <div className="settings-email-badges">
                            <span className="settings-email-badge">
                              {provider === 'resend'
                                ? copy.settings.security.emailProviderTagResend
                                : copy.settings.security.emailProviderTagAgentMail}
                            </span>
                            {item.inbound_enabled ? (
                              <span
                                className="settings-email-badge"
                                data-tone={item.webhook_secret_configured ? 'sage' : 'warn'}
                              >
                                {item.webhook_secret_configured
                                  ? copy.settings.security.emailBadgeBidirectional
                                  : copy.settings.security.emailBadgeNeedsSigningKey}
                              </span>
                            ) : null}
                            {boundCount > 0 ? (
                              <span className="settings-email-badge">
                                {formatSettingsCopy(
                                  copy.settings.security.emailBadgeBoundCountTemplate,
                                  { count: boundCount },
                                )}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        {emailRowFeedback?.id === item.id ? (
                          <div
                            className="settings-row-desc settings-email-feedback"
                            role={emailRowFeedback.tone === 'error' ? 'alert' : 'status'}
                            data-tone={emailRowFeedback.tone}
                          >
                            {emailRowFeedback.message}
                          </div>
                        ) : null}
                      </div>
                      <div className="settings-email-actions">
                        {isApiProvider && item.webhook_url ? (
                          <button
                            type="button"
                            onClick={() => handleCopyCallbackUrl(item.webhook_url ?? '')}
                            className="settings-btn settings-btn-small"
                          >
                            <Copy size={14} aria-hidden="true" />
                            <span>{copy.settings.security.emailCopyUrlBtn}</span>
                          </button>
                        ) : null}
                        {onTestEmailAccount ? (
                          <button
                            type="button"
                            disabled={emailTestingId === item.id}
                            onClick={() => void handleTestSavedEmail(item)}
                            className="settings-btn settings-btn-small"
                          >
                            {emailTestingId === item.id
                              ? copy.settings.security.emailTestingBtn
                              : copy.settings.security.emailTestBtn}
                          </button>
                        ) : null}
                        {onUpdateEmailAccount ? (
                          <button
                            type="button"
                            aria-label={copy.settings.security.emailEditAria}
                            onClick={() => openEditEmailView(item)}
                            className="settings-link-btn settings-email-edit-btn"
                          >
                            {copy.settings.security.emailEditBtn}
                          </button>
                        ) : null}
                        {onDeleteEmailAccount ? (
                          <button
                            type="button"
                            aria-label={copy.settings.security.emailDeleteAria}
                            onClick={() => setPendingDeleteEmail(item)}
                            className="settings-icon-btn"
                          >
                            <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )
        ) : (
          <form
            onSubmit={(e) => void handleSaveEmailAccount(e)}
            aria-busy={emailSaving}
            className="settings-form"
          >
            <div className="settings-form-head">
              <button type="button" onClick={returnToEmailList} className="settings-back-btn">
                <ArrowLeft size={16} aria-hidden="true" />
                <span>{copy.settings.security.backToEmailAccounts}</span>
              </button>
              <span className="settings-form-name">
                {emailView === 'create'
                  ? copy.settings.security.newEmailTitle
                  : copy.settings.security.editEmailTitle}
              </span>
            </div>

            <div className="settings-field">
              <span>{copy.settings.security.emailProviderLabel}</span>
              <div
                role="radiogroup"
                aria-label={copy.settings.security.emailProviderLabel}
                className="settings-email-provider-grid"
              >
                {(
                  [
                    {
                      id: 'smtp' as const,
                      title: copy.settings.security.emailProviderStandard,
                      hint: copy.settings.security.emailProviderStandardHint,
                    },
                    {
                      id: 'resend' as const,
                      title: copy.settings.security.emailProviderResend,
                      hint: copy.settings.security.emailProviderResendHint,
                    },
                    {
                      id: 'agentmail' as const,
                      title: copy.settings.security.emailProviderAgentMail,
                      hint: copy.settings.security.emailProviderAgentMailHint,
                    },
                  ] as const
                ).map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    role="radio"
                    aria-checked={emailProvider === option.id}
                    onClick={() => handleEmailProviderChange(option.id)}
                    className="settings-email-provider-option"
                    data-testid={`email-provider-${option.id}`}
                  >
                    <span className="settings-email-provider-title">{option.title}</span>
                    <span className="settings-email-provider-hint">{option.hint}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="settings-form-grid">
              <label className="settings-field">
                <span>{copy.settings.security.emailAddressLabel}</span>
                <input
                  type="text"
                  inputMode="email"
                  autoComplete="email"
                  value={emailAddressInput}
                  onChange={(e) => handleEmailAddressChange(e.target.value)}
                  placeholder={
                    emailProvider === 'resend'
                      ? copy.settings.security.emailAddressPlaceholderResend
                      : emailProvider === 'agentmail'
                        ? copy.settings.security.emailAddressPlaceholderAgentMail
                        : copy.settings.security.emailAddressPlaceholder
                  }
                  aria-label={copy.settings.security.emailAddressAria}
                  aria-invalid={emailInvalidField === 'address' || undefined}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field">
                <span>{copy.settings.security.emailDisplayNameLabel}</span>
                <input
                  type="text"
                  value={emailDisplayNameInput}
                  onChange={(e) => setEmailDisplayNameInput(e.target.value)}
                  placeholder={copy.settings.security.emailDisplayNamePlaceholder}
                  aria-label={copy.settings.security.emailDisplayNameAria}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field settings-field-wide">
                <span>
                  {emailProvider === 'smtp'
                    ? emailView === 'create'
                      ? copy.settings.security.emailAuthCodeLabelCreate
                      : copy.settings.security.emailAuthCodeLabelEdit
                    : emailView === 'create'
                      ? copy.settings.security.emailApiKeyLabelCreate
                      : copy.settings.security.emailApiKeyLabelEdit}
                </span>
                <div className="settings-secret-wrap">
                  <input
                    type={showEmailAuthCode ? 'text' : 'password'}
                    name="ailora-email-auth-code"
                    autoComplete="new-password"
                    value={emailAuthCodeInput}
                    onChange={(e) => {
                      setEmailAuthCodeInput(e.target.value);
                      if (emailInvalidField === 'auth') setEmailInvalidField(null);
                    }}
                    placeholder={
                      emailProvider === 'smtp'
                        ? emailView === 'create'
                          ? copy.settings.security.emailAuthCodePlaceholderCreate
                          : copy.settings.security.emailAuthCodePlaceholderEdit
                        : emailView === 'create'
                          ? emailProvider === 'resend'
                            ? copy.settings.security.emailApiKeyPlaceholderResend
                            : copy.settings.security.emailApiKeyPlaceholderAgentMail
                          : copy.settings.security.emailApiKeyPlaceholderEdit
                    }
                    aria-label={copy.settings.security.emailAuthCodeAria}
                    aria-invalid={emailInvalidField === 'auth' || undefined}
                    className="ailora-field"
                  />
                  <button
                    type="button"
                    aria-label={
                      showEmailAuthCode
                        ? copy.settings.security.hideSecretAria
                        : copy.settings.security.showSecretAria
                    }
                    onClick={() => setShowEmailAuthCode((v) => !v)}
                    className="settings-secret-toggle"
                  >
                    {showEmailAuthCode ? (
                      <EyeOff size={16} weight="regular" aria-hidden="true" />
                    ) : (
                      <AnimatedEye size={16} weight="regular" />
                    )}
                  </button>
                </div>
              </label>
            </div>

            {emailProvider === 'smtp' ? (
              <>
                {emailPresetReady ? (
                  <p className="settings-footnote settings-email-preset-note">
                    {copy.settings.security.emailPresetNote}
                  </p>
                ) : null}

                <Disclosure
                  className="settings-email-advanced"
                  open={emailAdvancedOpen}
                  onOpenChange={setEmailAdvancedOpen}
                >
                  <DisclosureTrigger className="settings-email-advanced-toggle">
                    {({ open }) => (
                      <>
                        <span className="settings-email-advanced-label">
                          {copy.settings.security.emailAdvancedTitle}
                        </span>
                        <ChevronDown
                          size={16}
                          aria-hidden="true"
                          style={{ transform: open ? 'rotate(180deg)' : undefined }}
                        />
                      </>
                    )}
                  </DisclosureTrigger>
                  <DisclosureContent>
                    <div className="settings-email-advanced-panel">
                      <p className="settings-row-desc">
                        {copy.settings.security.emailAdvancedHint}
                      </p>
                      <div className="settings-form-grid">
                        <label className="settings-field">
                          <span>{copy.settings.security.emailHostLabel}</span>
                          <input
                            type="text"
                            value={emailHostInput}
                            onChange={(e) => {
                              setEmailHostInput(e.target.value);
                              setEmailAdvancedTouched(true);
                              if (emailInvalidField === 'host') setEmailInvalidField(null);
                            }}
                            aria-label={copy.settings.security.emailHostAria}
                            aria-invalid={emailInvalidField === 'host' || undefined}
                            className="ailora-field"
                          />
                        </label>
                        <label className="settings-field">
                          <span>{copy.settings.security.emailPortLabel}</span>
                          <input
                            type="text"
                            inputMode="numeric"
                            value={emailPortInput}
                            onChange={(e) => {
                              setEmailPortInput(e.target.value);
                              setEmailAdvancedTouched(true);
                              if (emailInvalidField === 'port') setEmailInvalidField(null);
                            }}
                            aria-label={copy.settings.security.emailPortAria}
                            aria-invalid={emailInvalidField === 'port' || undefined}
                            className="ailora-field"
                          />
                        </label>
                        <div className="settings-row settings-email-secure-row">
                          <div className="settings-row-copy">
                            <div className="settings-row-title">
                              {copy.settings.security.emailSecureLabel}
                            </div>
                          </div>
                          <Switch
                            checked={emailSecureInput}
                            onCheckedChange={(next) => {
                              setEmailSecureInput(next);
                              setEmailAdvancedTouched(true);
                            }}
                            ariaLabel={copy.settings.security.emailSecureLabel}
                          />
                        </div>
                      </div>
                    </div>
                  </DisclosureContent>
                </Disclosure>
              </>
            ) : (
              <div className="settings-email-inbound-box" data-testid="email-inbound-config">
                <div className="settings-row-title">
                  {copy.settings.security.emailInboundSectionTitle}
                </div>
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <div className="settings-row-title">
                      {copy.settings.security.emailInboundToggleLabel}
                    </div>
                    <p className="settings-row-desc">
                      {copy.settings.security.emailInboundToggleDesc}
                    </p>
                  </div>
                  <Switch
                    checked={emailInboundEnabled}
                    onCheckedChange={setEmailInboundEnabled}
                    ariaLabel={copy.settings.security.emailInboundToggleLabel}
                  />
                </div>

                {editingEmailAccount?.webhook_url ? (
                  <div className="settings-field">
                    <span>{copy.settings.security.emailCallbackUrlLabel}</span>
                    <div className="settings-email-callback-row">
                      <code className="settings-email-callback-code select-all">
                        {editingEmailAccount.webhook_url}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleCopyCallbackUrl(editingEmailAccount.webhook_url ?? '')}
                        className="settings-btn settings-btn-small"
                      >
                        <Copy size={14} aria-hidden="true" />
                        <span>{copy.settings.security.emailCopyUrlBtn}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="settings-row-desc">
                    {copy.settings.security.emailCallbackUrlPendingHint}
                  </p>
                )}

                <label className="settings-field">
                  <span>
                    {webhookSecretRemainsBound
                      ? copy.settings.security.emailSigningSecretLabelEdit
                      : copy.settings.security.emailSigningSecretLabelCreate}
                  </span>
                  <div className="settings-secret-wrap">
                    <input
                      type={showEmailWebhookSecret ? 'text' : 'password'}
                      name="ailora-email-signing-secret"
                      autoComplete="new-password"
                      value={emailWebhookSecretInput}
                      onChange={(e) => {
                        setEmailWebhookSecretInput(e.target.value);
                        setEmailClearWebhookSecret(false);
                        if (emailInvalidField === 'webhook') setEmailInvalidField(null);
                      }}
                      placeholder={copy.settings.security.emailSigningSecretPlaceholder}
                      aria-label={copy.settings.security.emailSigningSecretLabelCreate}
                      aria-invalid={emailInvalidField === 'webhook' || undefined}
                      className="ailora-field"
                    />
                    <button
                      type="button"
                      aria-label={
                        showEmailWebhookSecret
                          ? copy.settings.security.hideSecretAria
                          : copy.settings.security.showSecretAria
                      }
                      onClick={() => setShowEmailWebhookSecret((v) => !v)}
                      className="settings-secret-toggle"
                    >
                      {showEmailWebhookSecret ? (
                        <EyeOff size={16} weight="regular" aria-hidden="true" />
                      ) : (
                        <AnimatedEye size={16} weight="regular" />
                      )}
                    </button>
                  </div>
                  {webhookSecretRemainsBound ? (
                    <div className="settings-email-inbound-head">
                      <span className="settings-row-desc">
                        {copy.settings.security.emailSigningSecretSavedHint}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setEmailClearWebhookSecret(true);
                          setEmailWebhookSecretInput('');
                        }}
                        className="settings-link-danger"
                      >
                        {copy.settings.security.emailSigningSecretClearBtn}
                      </button>
                    </div>
                  ) : null}
                </label>

                <label className="settings-field">
                  <span>{copy.settings.security.emailBoundOwnersLabel}</span>
                  <input
                    type="text"
                    value={emailBoundOwnersInput}
                    onChange={(e) => {
                      setEmailBoundOwnersInput(e.target.value);
                      if (emailInvalidField === 'owners') setEmailInvalidField(null);
                    }}
                    placeholder={copy.settings.security.emailBoundOwnersPlaceholder}
                    aria-label={copy.settings.security.emailBoundOwnersLabel}
                    aria-invalid={emailInvalidField === 'owners' || undefined}
                    className="ailora-field"
                  />
                  <span className="settings-row-desc">
                    {copy.settings.security.emailBoundOwnersHint}
                  </span>
                </label>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <div className="settings-row-title">
                      {copy.settings.security.emailAutoRouteLabel}
                    </div>
                    <p className="settings-row-desc">{copy.settings.security.emailAutoRouteDesc}</p>
                  </div>
                  <Switch
                    checked={emailOwnerAutoRoute}
                    onCheckedChange={setEmailOwnerAutoRoute}
                    ariaLabel={copy.settings.security.emailAutoRouteLabel}
                  />
                </div>
              </div>
            )}

            {emailTestFeedback ? (
              <p
                className="settings-row-desc settings-email-feedback"
                role={emailTestFeedback.tone === 'error' ? 'alert' : 'status'}
                data-tone={emailTestFeedback.tone}
              >
                {emailTestFeedback.message}
              </p>
            ) : null}

            <div className="settings-form-actions">
              <div>
                {onTestEmailAccount ? (
                  <button
                    type="button"
                    disabled={emailTesting || emailSaving}
                    onClick={() => void handleTestEmailForm()}
                    className="settings-btn"
                  >
                    {emailTesting
                      ? copy.settings.security.emailTestingBtn
                      : copy.settings.security.emailTestBtn}
                  </button>
                ) : null}
              </div>
              <div className="settings-form-buttons">
                <button type="button" onClick={returnToEmailList} className="settings-btn">
                  {copy.settings.security.cancelBtn}
                </button>
                <button
                  type="submit"
                  disabled={emailSaving}
                  className="settings-btn settings-btn-primary"
                >
                  {emailSaving ? copy.settings.security.savingBtn : copy.settings.security.saveBtn}
                </button>
              </div>
            </div>
          </form>
        )}

        {emailView === 'list' && (hasApiEmailAccount || inboundEmails.length > 0) ? (
          <Disclosure
            className="settings-email-advanced"
            open={emailInboundOpen}
            onOpenChange={setEmailInboundOpen}
          >
            <DisclosureTrigger className="settings-email-advanced-toggle">
              {({ open }) => (
                <>
                  <span className="settings-email-advanced-label">
                    {copy.settings.security.emailRecentInboundTitle}
                    {inboundEmails.length > 0 ? ` (${inboundEmails.length})` : ''}
                  </span>
                  <ChevronDown
                    size={16}
                    aria-hidden="true"
                    style={{ transform: open ? 'rotate(180deg)' : undefined }}
                  />
                </>
              )}
            </DisclosureTrigger>
            <DisclosureContent>
              <div className="settings-email-advanced-panel" data-testid="email-inbound-history">
                {onRefreshInboundEmails ? (
                  <div className="settings-email-inbound-toolbar">
                    <button
                      type="button"
                      disabled={inboundEmailsLoading}
                      onClick={() => void onRefreshInboundEmails()}
                      className="settings-btn settings-btn-small"
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      <span>{copy.settings.security.emailRecentInboundRefreshBtn}</span>
                    </button>
                  </div>
                ) : null}
                {inboundEmails.length === 0 ? (
                  <p className="settings-row-desc">
                    {copy.settings.security.emailRecentInboundEmpty}
                  </p>
                ) : (
                  <ul className="settings-email-inbound-list">
                    {inboundEmails.slice(0, 10).map((entry) => {
                      const trustLabel =
                        entry.sender_trust === 'owner_verified'
                          ? copy.settings.security.emailTrustOwnerVerified
                          : entry.sender_trust === 'owner_unverified'
                            ? copy.settings.security.emailTrustOwnerUnverified
                            : copy.settings.security.emailTrustExternal;
                      const trustTone =
                        entry.sender_trust === 'owner_verified'
                          ? 'sage'
                          : entry.sender_trust === 'owner_unverified'
                            ? 'warn'
                            : undefined;
                      const dispLabel =
                        entry.disposition === 'routed_branch'
                          ? copy.settings.security.emailDispRoutedBranch
                          : entry.disposition === 'routed_main'
                            ? copy.settings.security.emailDispRoutedMain
                            : entry.disposition === 'digest_only'
                              ? copy.settings.security.emailDispDigestOnly
                              : copy.settings.security.emailDispIgnored;
                      return (
                        <li key={entry.id} className="settings-email-inbound-item">
                          <div className="settings-email-inbound-head">
                            <span className="settings-row-title">
                              {entry.subject || entry.from_address}
                            </span>
                            <div className="settings-email-badges">
                              <span className="settings-email-badge" data-tone={trustTone}>
                                {trustLabel}
                              </span>
                              <span className="settings-email-badge">{dispLabel}</span>
                            </div>
                          </div>
                          <div className="settings-row-desc">
                            {entry.from_address}
                            {entry.snippet ? ` · ${entry.snippet}` : ''}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </DisclosureContent>
          </Disclosure>
        ) : null}

        {emailView === 'list' ? (
          <p className="settings-footnote" style={{ marginBottom: 0 }}>
            {copy.settings.security.emailPersonalMailboxMcpNote}
          </p>
        ) : null}
      </section>

      <section className="settings-card">
        {vaultView === 'list' ? (
          <>
            <div className="settings-card-head settings-card-head-row">
              <div>
                <h4 className="settings-card-title">{copy.settings.security.safeStorageTitle}</h4>
                <p className="settings-card-desc">{copy.settings.security.safeStorageDesc}</p>
              </div>
              {onCreatePersonalVaultItem ? (
                <button
                  type="button"
                  onClick={openCreateView}
                  className="settings-btn settings-btn-primary"
                >
                  <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                  <span>{copy.settings.security.addBtn}</span>
                </button>
              ) : null}
            </div>

            {vaultItems.length === 0 ? (
              <div className="settings-empty">{copy.settings.security.safeStorageEmpty}</div>
            ) : (
              <ul className="settings-list">
                {vaultItems.map((item) => (
                  <li key={item.id}>
                    <div className="settings-list-row settings-list-row-card">
                      <button
                        type="button"
                        onClick={() => openEditView(item)}
                        className="settings-vault-main"
                      >
                        <span className="settings-vault-icon">
                          <Globe size={16} aria-hidden="true" />
                        </span>
                        <span className="settings-vault-copy">
                          <span className="settings-row-title">{item.name}</span>
                          <span className="settings-row-desc">
                            {[
                              item.origin || item.site_url,
                              item.masked_username || maskAccount(item.username || '') || '••••••',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </span>
                        <ChevronRight
                          size={16}
                          style={{ color: 'var(--ailora-text-muted)' }}
                          aria-hidden="true"
                        />
                      </button>
                      {onDeletePersonalVaultItem ? (
                        <button
                          type="button"
                          aria-label={copy.settings.security.deleteCredentialAria}
                          onClick={() =>
                            setPendingDelete({ kind: 'vault', id: item.id, fromDetail: false })
                          }
                          className="settings-icon-btn"
                        >
                          <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                        </button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <form
            onSubmit={(e) => void handleSaveVault(e)}
            aria-busy={saving}
            className="settings-form"
          >
            <div className="settings-form-head">
              <button type="button" onClick={returnToList} className="settings-back-btn">
                <ArrowLeft size={16} aria-hidden="true" />
                <span>{copy.settings.security.backToSafeStorage}</span>
              </button>
              <span className="settings-form-name">
                {vaultView === 'create'
                  ? copy.settings.security.newCredentialTitle
                  : copy.settings.security.editCredentialTitle}
              </span>
            </div>

            <div className="settings-form-grid">
              <label className="settings-field">
                <span>{copy.settings.security.websiteOriginLabel}</span>
                <input
                  type="text"
                  value={siteUrlInput}
                  onChange={(e) => setSiteUrlInput(e.target.value)}
                  placeholder="https://example.com"
                  aria-label={copy.settings.security.websiteUrlAria}
                  aria-invalid={siteUrlInvalid || undefined}
                  className="ailora-field"
                />
                {siteUrlInput.trim() && normalizedSitePreview ? (
                  <span className="settings-row-desc">
                    {formatSettingsCopy(copy.settings.security.websiteMatchesTemplate, {
                      origin: normalizedSitePreview,
                    })}
                  </span>
                ) : null}
                {siteUrlInvalid ? (
                  <span
                    className="settings-row-desc"
                    role="alert"
                    style={{ color: 'var(--ailora-accent-seal)' }}
                  >
                    {copy.settings.security.websiteInvalid}
                  </span>
                ) : null}
              </label>

              <label className="settings-field">
                <span>{copy.settings.security.nameLabel}</span>
                <input
                  type="text"
                  required
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  placeholder={copy.settings.security.namePlaceholder}
                  aria-label={copy.settings.security.nameAria}
                  aria-invalid={vaultInvalid && !nameInput.trim() ? true : undefined}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field">
                <span>{copy.settings.security.accountOptionalLabel}</span>
                <input
                  type="text"
                  value={usernameInput}
                  onChange={(e) => setUsernameInput(e.target.value)}
                  placeholder={copy.settings.security.accountPlaceholder}
                  aria-label={copy.settings.security.accountAria}
                  className="ailora-field"
                />
              </label>

              <label className="settings-field settings-field-wide">
                <span>
                  {vaultView === 'create'
                    ? copy.settings.security.secretLabelCreate
                    : copy.settings.security.secretLabelEdit}
                </span>
                <div className="settings-secret-wrap">
                  <input
                    type={showSecret ? 'text' : 'password'}
                    name="ailora-vault-secret"
                    autoComplete="new-password"
                    required={vaultView === 'create'}
                    value={secretInput}
                    onChange={(e) => setSecretInput(e.target.value)}
                    placeholder={
                      vaultView === 'create'
                        ? copy.settings.security.secretPlaceholderCreate
                        : copy.settings.security.secretPlaceholderEdit
                    }
                    aria-label={copy.settings.security.secretAria}
                    aria-invalid={
                      vaultInvalid && vaultView === 'create' && !secretInput.trim()
                        ? true
                        : undefined
                    }
                    className="ailora-field"
                  />
                  <button
                    type="button"
                    aria-label={
                      showSecret
                        ? copy.settings.security.hideSecretAria
                        : copy.settings.security.showSecretAria
                    }
                    onClick={() => setShowSecret((v) => !v)}
                    className="settings-secret-toggle"
                  >
                    {showSecret ? (
                      <EyeOff size={16} weight="regular" aria-hidden="true" />
                    ) : (
                      <AnimatedEye size={16} weight="regular" />
                    )}
                  </button>
                </div>
              </label>

              <label className="settings-field settings-field-wide">
                <span>{copy.settings.security.notesOptionalLabel}</span>
                <input
                  type="text"
                  value={notesInput}
                  onChange={(e) => setNotesInput(e.target.value)}
                  placeholder={copy.settings.security.notesPlaceholder}
                  aria-label={copy.settings.security.notesAria}
                  className="ailora-field"
                />
              </label>
            </div>

            <div className="settings-form-actions">
              {typeof vaultView === 'object' && onDeletePersonalVaultItem ? (
                <button
                  type="button"
                  onClick={() =>
                    setPendingDelete({
                      kind: 'vault',
                      id: vaultView.editId,
                      fromDetail: true,
                    })
                  }
                  className="settings-link-danger"
                >
                  <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                  <span>{copy.settings.security.deleteBtn}</span>
                </button>
              ) : (
                <span />
              )}
              <div className="settings-form-buttons">
                <button type="button" onClick={returnToList} className="settings-btn">
                  {copy.settings.security.cancelBtn}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="settings-btn settings-btn-primary"
                >
                  {saving ? copy.settings.security.savingBtn : copy.settings.security.saveBtn}
                </button>
              </div>
            </div>
          </form>
        )}
      </section>

      <section className="settings-card" data-testid="settings-browser-site-states">
        <div className="settings-card-head">
          <div>
            <h4 className="settings-card-title">{browserCopy.loginsHeading}</h4>
            <p className="settings-card-desc">{browserCopy.loginsDesc}</p>
          </div>
        </div>
        {browserSiteStates.length === 0 ? (
          <p className="settings-empty-note">{browserCopy.loginsEmpty}</p>
        ) : (
          <ul className="settings-list">
            {browserSiteStates.map((site) => (
              <li key={site.id} className="settings-list-row">
                <div className="settings-row-main">
                  <div className="settings-row-title">{site.site_label}</div>
                  <div className="settings-row-desc">
                    {site.origin} · {browserCopy.loginsCookieCount(site.cookie_count)}
                    {(() => {
                      if (!site.expires_at) return '';
                      const dt = new Date(site.expires_at);
                      if (Number.isNaN(dt.getTime())) return '';
                      return ` · ${browserCopy.loginsExpiresAt(
                        new Intl.DateTimeFormat(locale, {
                          month: 'short',
                          day: 'numeric',
                        }).format(dt),
                      )}`;
                    })()}
                  </div>
                </div>
                {onDeleteBrowserSiteState ? (
                  <button
                    type="button"
                    aria-label={`${browserCopy.loginsForgetBtn}: ${site.site_label}`}
                    disabled={deletingBrowserSiteIds.has(site.id)}
                    className="settings-btn settings-btn-quiet"
                    onClick={() => setPendingDeleteBrowserSite(site)}
                  >
                    {browserCopy.loginsForgetBtn}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <SettingsConfirmDialog
        open={pendingDeleteBrowserSite !== null}
        title={browserCopy.loginsConfirmTitle}
        body={
          pendingDeleteBrowserSite
            ? browserCopy.loginsConfirmBody(pendingDeleteBrowserSite.site_label)
            : ''
        }
        confirmLabel={browserCopy.loginsForgetBtn}
        cancelLabel={copy.cancelAction}
        onCancel={() => setPendingDeleteBrowserSite(null)}
        onConfirm={() => {
          const target = pendingDeleteBrowserSite;
          setPendingDeleteBrowserSite(null);
          if (!target || !onDeleteBrowserSiteState) return;
          setDeletingBrowserSiteIds((prev) => {
            const next = new Set(prev);
            next.add(target.id);
            return next;
          });
          void onDeleteBrowserSiteState(target.id)
            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
            .finally(() =>
              setDeletingBrowserSiteIds((prev) => {
                const next = new Set(prev);
                next.delete(target.id);
                return next;
              }),
            );
        }}
      />

      <SettingsConfirmDialog
        open={resetConfirmOpen}
        title={copy.settings.security.resetConfirmTitle}
        body={copy.settings.security.resetConfirmBody}
        confirmLabel={copy.settings.security.resetConfirmConfirm}
        cancelLabel={copy.cancelAction}
        onCancel={() => setResetConfirmOpen(false)}
        onConfirm={() => {
          if (!onResetPermissions) return;
          void onResetPermissions()
            .then(() => {
              setResetConfirmOpen(false);
              onNotify(copy.settings.security.defaultsRestoredToast, 'info');
            })
            .catch((err) => {
              setResetConfirmOpen(false);
              onNotify(formatLocalizedError(err, locale), 'error');
            });
        }}
      />

      <SettingsConfirmDialog
        open={webConfirmNext !== null}
        title={
          webConfirmNext
            ? copy.settings.security.webConfirmOnTitle
            : copy.settings.security.webConfirmOffTitle
        }
        body={
          webConfirmNext
            ? copy.settings.security.webConfirmOnBody
            : copy.settings.security.webConfirmOffBody
        }
        confirmLabel={
          webConfirmNext
            ? copy.settings.security.webConfirmOnConfirm
            : copy.settings.security.webConfirmOffConfirm
        }
        cancelLabel={copy.cancelAction}
        onCancel={() => setWebConfirmNext(null)}
        onConfirm={confirmWebToggle}
      />
      <SettingsConfirmDialog
        open={pendingRevoke !== null}
        title={copy.settings.security.revokeGrantConfirmTitle}
        body={copy.settings.security.revokeGrantConfirmBody}
        confirmLabel={copy.settings.security.revokeGrantConfirmConfirm}
        cancelLabel={copy.settings.security.revokeGrantConfirmCancel}
        onCancel={() => setPendingRevoke(null)}
        onConfirm={() => {
          const target = pendingRevoke;
          setPendingRevoke(null);
          if (!target || !onRevokeAuthorization) return;
          void onRevokeAuthorization(target.id)
            .then(() => onNotify(copy.settings.security.capabilityRevokedToast, 'info'))
            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
        }}
      />
      <SettingsConfirmDialog
        open={pendingDeleteEmail !== null}
        title={copy.settings.security.emailDeleteConfirmTitle}
        body={copy.settings.security.emailDeleteConfirmBody}
        confirmLabel={copy.settings.security.emailDeleteConfirmConfirm}
        cancelLabel={copy.settings.security.emailDeleteConfirmCancel}
        onCancel={() => setPendingDeleteEmail(null)}
        onConfirm={() => {
          const target = pendingDeleteEmail;
          setPendingDeleteEmail(null);
          if (!target || !onDeleteEmailAccount) return;
          void onDeleteEmailAccount(target.id)
            .then(() => {
              if (typeof emailView === 'object' && emailView.editId === target.id) {
                returnToEmailList();
              }
              setEmailRowFeedback(null);
              onNotify(copy.settings.security.emailRemovedToast, 'info');
            })
            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
        }}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={copy.confirmDeleteTitle}
        body={copy.confirmDeleteBody}
        confirmLabel={copy.confirmDeleteConfirm}
        cancelLabel={copy.cancelAction}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const target = pendingDelete;
          setPendingDelete(null);
          if (!target) return;
          void onDeletePersonalVaultItem?.(target.id)
            .then(() => {
              if (target.fromDetail) returnToList();
              onNotify(copy.settings.security.removedToast, 'info');
            })
            .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'));
        }}
      />
    </div>
  );
}

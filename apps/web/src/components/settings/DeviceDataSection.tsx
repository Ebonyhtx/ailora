import { useEffect, useId, useRef, useState } from 'react';
import {
  Bell,
  Smartphone as DeviceMobile,
  Globe,
  Laptop,
  Monitor,
  LoaderCircle as Loader2,
  QrCode,
} from 'lucide-react';
import {
  AnimatedArchive as Archive,
  AnimatedCheck as Check,
  AnimatedCopy as Copy,
  AnimatedEye as Eye,
  AnimatedEyeOff as EyeOff,
} from '../motion/icons/index.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Switch } from '../ui/Switch.js';
import { HoldButton } from '../reactbits/HoldButton.js';
import { ExternalAgentsCard } from './ExternalAgentsCard.js';
import { ailoraApi, type PushStatusPayload } from '../../lib/api.js';
import { formatLocalizedError } from '../../lib/errors.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../lib/copy/settings.js';
import type {
  BackupPreviewPayload,
  BackupRestoreResult,
  BackupScope,
  DetectedExternalAgentRecord,
  DeviceRecord,
  HostAgentCredentialEnvVar,
  HostAgentInstallJobRecord,
  HostAgentLoginMode,
  HostAgentLoginSessionRecord,
  LocaleCode,
  LocalHostRunnerStatusRecord,
  PairingInvitePayload,
  ResetPreviewPayload,
  RunnerDeviceRecord,
  RunnerPairingCodePayload,
  RunnerProfileCardRecord,
} from '../../lib/types.js';

export interface DeviceDataSectionProps {
  readonly active?: boolean | undefined;
  readonly copy: SettingsCopyBundle;
  readonly locale: LocaleCode;
  readonly devices: readonly DeviceRecord[];
  readonly currentDeviceId?: string | null | undefined;
  readonly latestInvite: PairingInvitePayload | null;
  readonly backupPreview?: BackupPreviewPayload | null | undefined;
  readonly onCreateInvite: () => Promise<void>;
  readonly onRevokeDevice: (id: string) => Promise<void>;
  readonly onRefreshDevices?: (() => Promise<void>) | undefined;
  readonly onExportBackup: () => Promise<void>;
  readonly onExportBackupZip?: ((scopes: readonly BackupScope[]) => Promise<void>) | undefined;
  readonly onExportBackupEncrypted?:
    ((scopes: readonly BackupScope[], passphrase: string) => Promise<void>) | undefined;
  readonly onRestoreBackup: (bundle: Record<string, unknown>) => Promise<void>;
  readonly onRestoreBackupArchive?:
    | ((input: {
        readonly fileBytes: ArrayBuffer;
        readonly isZip: boolean;
        readonly passphrase?: string | undefined;
        readonly scopes?: readonly BackupScope[] | undefined;
        readonly dryRun?: boolean | undefined;
      }) => Promise<BackupRestoreResult>)
    | undefined;
  readonly onPreviewReset?: (() => Promise<ResetPreviewPayload>) | undefined;
  readonly onSystemReset?:
    | ((input: {
        confirm: 'RESET';
        keep_models: boolean;
        keep_vault?: boolean | undefined;
      }) => Promise<void>)
    | undefined;
  readonly runnerEnabled?: boolean | undefined;
  readonly runnerDevices?: readonly RunnerDeviceRecord[] | undefined;
  readonly runnerPublicOrigin?: string | null | undefined;
  readonly runnerAllowInsecureLoopback?: boolean | undefined;
  readonly localHostRunner?: LocalHostRunnerStatusRecord | null | undefined;
  readonly externalProfiles?: readonly RunnerProfileCardRecord[] | undefined;
  readonly hostAgents?: readonly DetectedExternalAgentRecord[] | undefined;
  readonly hostAgentsLoading?: boolean | undefined;
  readonly hostAgentsError?: boolean | undefined;
  readonly onRefreshHostAgents?: ((force?: boolean) => Promise<void>) | undefined;
  readonly latestRunnerPairing?: RunnerPairingCodePayload | null | undefined;
  readonly onCreateRunnerPairing?: (() => Promise<void>) | undefined;
  readonly onRevokeRunnerDevice?: ((id: string) => Promise<void>) | undefined;
  readonly onEnableLocalHostRunner?: (() => Promise<void>) | undefined;
  readonly onDisableLocalHostRunner?: (() => Promise<void>) | undefined;
  readonly onInstallHostAgent?:
    ((agentId: string, bridgeOnly: boolean) => Promise<HostAgentInstallJobRecord>) | undefined;
  readonly onPollHostAgentInstall?:
    ((agentId: string) => Promise<HostAgentInstallJobRecord | null>) | undefined;
  readonly onStartHostAgentLogin?:
    | ((agentId: string, mode: HostAgentLoginMode) => Promise<HostAgentLoginSessionRecord>)
    | undefined;
  readonly onSubmitHostAgentLogin?:
    | ((
        agentId: string,
        input: {
          readonly session_id?: string | undefined;
          readonly mode?: HostAgentLoginMode | undefined;
          readonly code?: string | undefined;
          readonly callback_url?: string | undefined;
          readonly api_key?: string | undefined;
          readonly env_var?: HostAgentCredentialEnvVar | undefined;
        },
      ) => Promise<HostAgentLoginSessionRecord>)
    | undefined;
  readonly onPollHostAgentLogin?:
    ((agentId: string) => Promise<HostAgentLoginSessionRecord | null>) | undefined;
  readonly onCancelHostAgentLogin?:
    ((agentId: string, sessionId?: string | undefined) => Promise<void>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

const SCOPE_META: ReadonlyArray<{ readonly scope: BackupScope }> = [
  { scope: 'conversations' },
  { scope: 'memories' },
  { scope: 'library_files' },
  { scope: 'boards_apps' },
  { scope: 'routines' },
  { scope: 'plugins' },
  { scope: 'settings' },
];

function isBrowserPushSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return (
    window.isSecureContext === true &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

function applicationServerKeyMatches(
  existingKey: ArrayBuffer | ArrayBufferView | null | undefined,
  expectedKey: Uint8Array,
): boolean {
  if (!existingKey) return false;
  const actual = ArrayBuffer.isView(existingKey)
    ? new Uint8Array(existingKey.buffer, existingKey.byteOffset, existingKey.byteLength)
    : existingKey instanceof ArrayBuffer
      ? new Uint8Array(existingKey)
      : null;
  if (!actual || actual.byteLength !== expectedKey.byteLength) return false;
  for (let i = 0; i < expectedKey.byteLength; i += 1) {
    if (actual[i] !== expectedKey[i]) return false;
  }
  return true;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string | null {
  if (!buf) return null;
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function extractSubscriptionKeys(sub: PushSubscription): {
  readonly p256dh: string;
  readonly auth: string;
} | null {
  const jsonKeys = typeof sub.toJSON === 'function' ? sub.toJSON().keys : undefined;
  const p256dh =
    (typeof jsonKeys?.['p256dh'] === 'string' && jsonKeys['p256dh']) ||
    (typeof sub.getKey === 'function' ? arrayBufferToBase64Url(sub.getKey('p256dh')) : null);
  const auth =
    (typeof jsonKeys?.['auth'] === 'string' && jsonKeys['auth']) ||
    (typeof sub.getKey === 'function' ? arrayBufferToBase64Url(sub.getKey('auth')) : null);
  if (!p256dh || !auth) return null;
  return { p256dh, auth };
}

function isEncryptedBackupBuffer(buf: ArrayBuffer, isZip: boolean): boolean {
  if (isZip) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(buf)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    return (
      obj['format'] === 'ailora-enc-v1' ||
      (typeof obj['envelope'] === 'object' && obj['envelope'] !== null) ||
      (typeof obj['cipher'] === 'string' && typeof obj['ciphertext_b64'] === 'string')
    );
  } catch {
    return false;
  }
}

function formatRestorePrecheckItems(
  counts: Readonly<Record<string, number>>,
  copy: SettingsCopyBundle,
): string {
  const parts: string[] = [];
  let unknownTotal = 0;
  for (const [key, cnt] of Object.entries(counts)) {
    if (!(cnt > 0)) continue;
    const label = copy.settings.devices.restoreCountLabels[key];
    if (label) {
      parts.push(`${label} ${cnt}`);
    } else {
      unknownTotal += cnt;
    }
  }
  if (unknownTotal > 0) {
    parts.push(`${copy.settings.devices.restoreCountFallback} ${unknownTotal}`);
  }
  return parts.join(' · ') || copy.settings.devices.restoreMetadataOnly;
}

export function DeviceDataSection({
  active = true,
  copy,
  locale,
  devices,
  currentDeviceId,
  latestInvite,
  backupPreview,
  onCreateInvite,
  onRevokeDevice,
  onRefreshDevices,
  onExportBackup,
  onExportBackupZip,
  onExportBackupEncrypted,
  onRestoreBackup,
  onRestoreBackupArchive,
  onPreviewReset,
  onSystemReset,
  onNotify,
  runnerEnabled = false,
  runnerDevices = [],
  runnerPublicOrigin = null,
  runnerAllowInsecureLoopback = false,
  localHostRunner = null,
  externalProfiles = [],
  hostAgents,
  hostAgentsLoading = false,
  hostAgentsError = false,
  onRefreshHostAgents,
  latestRunnerPairing = null,
  onCreateRunnerPairing,
  onRevokeRunnerDevice,
  onEnableLocalHostRunner,
  onDisableLocalHostRunner,
  onInstallHostAgent,
  onPollHostAgentInstall,
  onStartHostAgentLogin,
  onSubmitHostAgentLogin,
  onPollHostAgentLogin,
  onCancelHostAgentLogin,
}: DeviceDataSectionProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [showManualCode, setShowManualCode] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const hostAgentsRequestedRef = useRef(false);

  const browserPushSupported = isBrowserPushSupported();
  const [pushPermission, setPushPermission] = useState<NotificationPermission>(() =>
    browserPushSupported ? Notification.permission : 'default',
  );
  const [pushStatus, setPushStatus] = useState<PushStatusPayload | null>(null);
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushEndpoint, setPushEndpoint] = useState<string | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushTestBusy, setPushTestBusy] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<{
    readonly text: string;
    readonly tone: 'info' | 'error';
  } | null>(null);

  useEffect(() => {
    if (!active || !browserPushSupported) return;
    let cancelled = false;
    setPushPermission(Notification.permission);
    void (async () => {
      try {
        const reg = await navigator.serviceWorker.ready;
        const existingSub = await reg.pushManager.getSubscription();
        const endpoint = existingSub?.endpoint ?? undefined;
        const status = await ailoraApi.getPushStatus(endpoint);
        if (cancelled) return;
        setPushStatus(status);
        setPushEndpoint(endpoint ?? null);
        setPushSubscribed(Boolean(status.subscribed && endpoint));
      } catch {
        // Keep passive status load quiet if offline or endpoint not yet ready.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, browserPushSupported]);

  const handleToggleLockScreenReminders = async (next: boolean) => {
    if (!browserPushSupported || pushBusy) return;
    setPushBusy(true);
    setPushFeedback(null);
    try {
      if (next) {
        let perm: NotificationPermission = Notification.permission;
        if (perm === 'denied') {
          setPushPermission('denied');
          return;
        }
        if (perm !== 'granted') {
          perm = await Notification.requestPermission();
          setPushPermission(perm);
          if (perm !== 'granted') return;
        }
        const status = pushStatus?.public_key ? pushStatus : await ailoraApi.getPushStatus();
        setPushStatus(status);
        if (!status.supported || !status.public_key) {
          setPushFeedback({
            text: copy.settings.devices.lockScreenServerUnavailable,
            tone: 'error',
          });
          return;
        }
        const expectedKey = urlBase64ToUint8Array(status.public_key);
        const reg = await navigator.serviceWorker.ready;
        let existingSub = await reg.pushManager.getSubscription();
        if (
          existingSub &&
          !applicationServerKeyMatches(existingSub.options?.applicationServerKey, expectedKey)
        ) {
          if (typeof existingSub.unsubscribe === 'function') {
            await existingSub.unsubscribe();
          }
          existingSub = null;
        }
        const sub =
          existingSub ??
          (await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: expectedKey,
          }));
        const keys = extractSubscriptionKeys(sub);
        if (!sub.endpoint || !keys) {
          const msg = copy.settings.devices.lockScreenSubscribeFailed;
          setPushFeedback({ text: msg, tone: 'error' });
          onNotify(msg, 'error');
          return;
        }
        const result = await ailoraApi.subscribePush({
          endpoint: sub.endpoint,
          keys,
          ...(navigator.userAgent ? { user_agent: navigator.userAgent } : {}),
        });
        setPushEndpoint(sub.endpoint);
        setPushSubscribed(result.subscribed);
        setPushStatus((prev) =>
          prev
            ? {
                ...prev,
                subscribed: result.subscribed,
                subscription_count: result.subscription_count,
              }
            : {
                supported: true,
                public_key: status.public_key,
                subscribed: result.subscribed,
                subscription_count: result.subscription_count,
              },
        );
        onNotify(copy.settings.devices.lockScreenEnabledToast, 'info');
      } else {
        const reg = await navigator.serviceWorker.ready;
        const existingSub = await reg.pushManager.getSubscription();
        const targetEndpoint = pushEndpoint ?? existingSub?.endpoint;
        const result = await ailoraApi.unsubscribePush(targetEndpoint);
        if (existingSub && typeof existingSub.unsubscribe === 'function') {
          await existingSub.unsubscribe().catch(() => false);
        }
        setPushEndpoint(null);
        setPushSubscribed(false);
        setPushStatus((prev) =>
          prev
            ? {
                ...prev,
                subscribed: false,
                subscription_count: result.subscription_count,
              }
            : prev,
        );
        onNotify(copy.settings.devices.lockScreenDisabledToast, 'info');
      }
    } catch (err) {
      const msg = formatLocalizedError(err, locale);
      setPushFeedback({ text: msg, tone: 'error' });
      onNotify(msg, 'error');
    } finally {
      setPushBusy(false);
    }
  };

  const handleSendTestPush = async () => {
    if (pushTestBusy || !pushSubscribed) return;
    setPushTestBusy(true);
    setPushFeedback(null);
    try {
      const res = await ailoraApi.sendTestPush(pushEndpoint ?? undefined);
      if (res.sent > 0) {
        const msg = copy.settings.devices.lockScreenTestSentToast;
        setPushFeedback({ text: msg, tone: 'info' });
        onNotify(msg, 'info');
      } else {
        const msg = copy.settings.devices.lockScreenTestEmptyToast;
        setPushFeedback({ text: msg, tone: 'error' });
        onNotify(msg, 'error');
      }
    } catch (err) {
      const msg = formatLocalizedError(err, locale);
      setPushFeedback({ text: msg, tone: 'error' });
      onNotify(msg, 'error');
    } finally {
      setPushTestBusy(false);
    }
  };

  useEffect(() => {
    if (!active || !runnerEnabled || !onRefreshHostAgents) return;
    if (hostAgentsRequestedRef.current) return;
    hostAgentsRequestedRef.current = true;
    void onRefreshHostAgents(false).catch(() => undefined);
  }, [active, runnerEnabled, onRefreshHostAgents]);

  const [selectedScopes, setSelectedScopes] = useState<ReadonlySet<BackupScope>>(
    () => new Set(SCOPE_META.map((m) => m.scope)),
  );
  const [exporting, setExporting] = useState(false);
  const [encryptBackup, setEncryptBackup] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportPassphraseConfirm, setExportPassphraseConfirm] = useState('');
  const [showExportPassphrase, setShowExportPassphrase] = useState(false);
  const [exportPassphraseError, setExportPassphraseError] = useState<string | null>(null);
  const exportPassphraseInputRef = useRef<HTMLInputElement | null>(null);
  const exportPassphraseConfirmRef = useRef<HTMLInputElement | null>(null);
  const exportPassphraseId = useId();
  const exportPassphraseConfirmId = useId();
  const exportPassphraseHintId = useId();
  const exportPassphraseErrorId = useId();
  const restorePassphraseId = useId();
  const restorePassphraseErrorId = useId();

  const restoreFileRef = useRef<HTMLInputElement | null>(null);
  const restorePassphraseInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingEncryptedRestore, setPendingEncryptedRestore] = useState<{
    readonly name: string;
    readonly bytes: ArrayBuffer;
  } | null>(null);
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [showRestorePassphrase, setShowRestorePassphrase] = useState(false);
  const [restorePassphraseError, setRestorePassphraseError] = useState<string | null>(null);
  const [verifyingEncryptedRestore, setVerifyingEncryptedRestore] = useState(false);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<{
    readonly name: string;
    readonly bytes: ArrayBuffer;
    readonly isZip: boolean;
    readonly passphrase?: string | undefined;
    readonly dryResult: BackupRestoreResult;
  } | null>(null);
  const [restoring, setRestoring] = useState(false);

  const [resetOpen, setResetOpen] = useState(false);
  const [resetKeepModels, setResetKeepModels] = useState(false);
  const [resetKeepVault, setResetKeepVault] = useState(false);
  const [resetConfirm, setResetConfirm] = useState('');
  const [resetting, setResetting] = useState(false);
  const [resetPreview, setResetPreview] = useState<ResetPreviewPayload | null>(null);
  const [loadingResetPreview, setLoadingResetPreview] = useState(false);
  const resetCancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const clearSensitivePassphrases = () => {
      setExportPassphrase('');
      setExportPassphraseConfirm('');
      setShowExportPassphrase(false);
      setExportPassphraseError(null);
      setPendingEncryptedRestore(null);
      setRestorePassphrase('');
      setShowRestorePassphrase(false);
      setRestorePassphraseError(null);
      setPendingRestoreFile((prev) => (prev?.passphrase ? null : prev));
    };
    if (!active) {
      clearSensitivePassphrases();
    }
    return () => {
      clearSensitivePassphrases();
    };
  }, [active]);

  useEffect(() => {
    if (resetOpen) {
      resetCancelRef.current?.focus();
      if (onPreviewReset) {
        setLoadingResetPreview(true);
        void onPreviewReset()
          .then((preview) => setResetPreview(preview))
          .catch(() => setResetPreview(null))
          .finally(() => setLoadingResetPreview(false));
      }
    }
  }, [resetOpen, onPreviewReset]);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    if (!latestInvite && !latestRunnerPairing) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [latestInvite, latestRunnerPairing]);

  const pairUrl = latestInvite
    ? (latestInvite.pair_url ??
      `${window.location.origin}/#pair=${encodeURIComponent(latestInvite.invite_id)}&secret=${encodeURIComponent(latestInvite.one_time_secret)}`)
    : '';
  const activeDevices = devices.filter((d) => !d.revoked_at);
  const revokedDeviceCount = devices.length - activeDevices.length;
  const inviteExpired = Boolean(latestInvite && Date.parse(latestInvite.expires_at) <= nowMs);
  const copyText = (key: string, text: string) => {
    const execFallbackCopy = (): boolean => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    };
    const markCopied = () => {
      setCopiedField(key);
      window.setTimeout(() => {
        setCopiedField((current) => (current === key ? null : current));
      }, 1800);
    };
    if (navigator.clipboard?.writeText) {
      markCopied();
      void navigator.clipboard.writeText(text).catch(() => {
        if (!execFallbackCopy()) {
          setCopiedField((current) => (current === key ? null : current));
        }
      });
      return;
    }
    if (execFallbackCopy()) {
      markCopied();
    }
  };
  const platformLabel = (platform: DeviceRecord['platform']) =>
    copy.settings.devices.platforms[platform];
  const PlatformIcon = (platform: DeviceRecord['platform']) => {
    if (platform === 'ios' || platform === 'android' || platform === 'pwa') return DeviceMobile;
    if (platform === 'web' || platform === 'desktop')
      return platform === 'desktop' ? Monitor : Laptop;
    return Globe;
  };
  const formatTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };
  const formatDay = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  };
  const maskInviteId = (id: string) => (id.length <= 10 ? id : `${id.slice(0, 6)}…${id.slice(-4)}`);

  useEffect(() => {
    if (!pairUrl) {
      setQrDataUrl(null);
      return;
    }
    let active = true;
    void import('qrcode')
      .then(({ default: QRCode }) => QRCode.toDataURL(pairUrl, { width: 176, margin: 1 }))
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl(null);
      });
    return () => {
      active = false;
    };
  }, [pairUrl]);

  const toggleScope = (scope: BackupScope) => {
    setSelectedScopes((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) {
        if (next.size > 1) next.delete(scope);
      } else {
        next.add(scope);
      }
      return next;
    });
  };

  const validateExportPassphrase = (pass: string, confirm: string): string | null => {
    if (pass.length < 8) return copy.settings.devices.backupPassphraseMinError;
    if (pass !== confirm) return copy.settings.devices.backupPassphraseMismatchError;
    return null;
  };

  const triggerExport = async () => {
    if (encryptBackup && onExportBackupEncrypted) {
      const validationError = validateExportPassphrase(exportPassphrase, exportPassphraseConfirm);
      if (validationError) {
        setExportPassphraseError(validationError);
        if (exportPassphrase.length < 8) {
          exportPassphraseInputRef.current?.focus();
        } else {
          exportPassphraseConfirmRef.current?.focus();
        }
        return;
      }
      setExportPassphraseError(null);
    }
    setExporting(true);
    try {
      const scopesArr = SCOPE_META.map((m) => m.scope).filter((s) => selectedScopes.has(s));
      if (encryptBackup && onExportBackupEncrypted) {
        await onExportBackupEncrypted(scopesArr, exportPassphrase);
        setExportPassphrase('');
        setExportPassphraseConfirm('');
        setShowExportPassphrase(false);
        setExportPassphraseError(null);
        onNotify(copy.settings.devices.backupEncryptedDownloadedToast, 'info');
      } else if (onExportBackupZip) {
        await onExportBackupZip(scopesArr);
        onNotify(copy.settings.devices.backupDownloadedToast, 'info');
      } else {
        await onExportBackup();
        onNotify(copy.settings.devices.backupDownloadedToast, 'info');
      }
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setExporting(false);
    }
  };

  const verifyEncryptedRestore = async () => {
    if (!pendingEncryptedRestore || !onRestoreBackupArchive) return;
    if (!restorePassphrase) {
      setRestorePassphraseError(copy.settings.devices.restorePassphraseRequiredError);
      restorePassphraseInputRef.current?.focus();
      return;
    }
    setVerifyingEncryptedRestore(true);
    setRestorePassphraseError(null);
    try {
      const dryResult = await onRestoreBackupArchive({
        fileBytes: pendingEncryptedRestore.bytes,
        isZip: false,
        passphrase: restorePassphrase,
        dryRun: true,
      });
      setPendingRestoreFile({
        name: pendingEncryptedRestore.name,
        bytes: pendingEncryptedRestore.bytes,
        isZip: false,
        passphrase: restorePassphrase,
        dryResult,
      });
      setPendingEncryptedRestore(null);
      setRestorePassphrase('');
      setShowRestorePassphrase(false);
    } catch (err) {
      setRestorePassphraseError(formatLocalizedError(err, locale));
      restorePassphraseInputRef.current?.focus();
    } finally {
      setVerifyingEncryptedRestore(false);
    }
  };

  return (
    <div className="settings-pane">
      {/* Devices & QR Pairing */}
      <section className="settings-card space-y-4">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <div className="settings-eyebrow">{copy.settings.devices.pairingEyebrow}</div>
            <h4 className="settings-card-title">{copy.devicesTitle}</h4>
            <p className="settings-card-desc">{copy.settings.devices.pairingDesc}</p>
          </div>
          <button
            type="button"
            onClick={() => void onCreateInvite()}
            className="ailora-btn ailora-btn-pine shrink-0 whitespace-nowrap"
          >
            <QrCode size={16} aria-hidden="true" />
            <span>{copy.settings.devices.pairNewDeviceBtn}</span>
          </button>
        </div>

        {latestInvite ? (
          <div className="device-pair-panel">
            <div className="device-pair-qr">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt={copy.settings.devices.pairingQrAlt}
                  width={144}
                  height={144}
                  loading="lazy"
                  decoding="async"
                  className="w-36 h-36 rounded-xl bg-white p-1.5 block"
                />
              ) : (
                <div className="w-36 h-36 rounded-xl inline-flex items-center justify-center">
                  <QrCode
                    size={24}
                    style={{ color: 'var(--ailora-text-muted)' }}
                    aria-hidden="true"
                  />
                </div>
              )}
              <div className="device-pair-expiry" data-expired={inviteExpired}>
                {inviteExpired
                  ? copy.settings.devices.inviteExpired
                  : formatSettingsCopy(copy.settings.devices.inviteValidUntilTemplate, {
                      time: formatTime(latestInvite.expires_at),
                    })}
              </div>
            </div>

            <div className="device-pair-copy">
              <div className="device-pair-title">{copy.settings.devices.scanOrOpenTitle}</div>
              <ol className="device-pair-steps">
                <li>{copy.settings.devices.pairingStep1}</li>
                <li>{copy.settings.devices.pairingStep2}</li>
                <li>{copy.settings.devices.pairingStep3}</li>
              </ol>

              <div className="device-pair-link-row">
                <input
                  readOnly
                  value={pairUrl}
                  aria-label={copy.settings.devices.pairingLinkAria}
                  className="ailora-field flex-1 min-w-0 px-3 py-2 text-xs"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button
                  type="button"
                  onClick={() => copyText('link', pairUrl)}
                  className="settings-btn settings-btn-quiet settings-btn-small"
                >
                  {copiedField === 'link' ? (
                    <Check size={16} aria-hidden="true" />
                  ) : (
                    <Copy size={16} aria-hidden="true" className="ailora-sig sig-copy" />
                  )}
                  <span>
                    {copiedField === 'link'
                      ? copy.settings.devices.copiedBtn
                      : copy.settings.devices.copyLinkBtn}
                  </span>
                </button>
              </div>

              <button
                type="button"
                aria-expanded={showManualCode}
                onClick={() => setShowManualCode((v) => !v)}
                className="settings-link-btn"
              >
                {showManualCode
                  ? copy.settings.devices.hidePairingDetails
                  : copy.settings.devices.showPairingDetails}
              </button>

              {showManualCode ? (
                <div className="device-pair-manual">
                  <div className="device-pair-manual-row">
                    <span>{copy.settings.devices.pairingIdLabel}</span>
                    <code title={latestInvite.invite_id}>
                      {maskInviteId(latestInvite.invite_id)}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText('invite', latestInvite.invite_id)}
                      className="settings-icon-btn"
                      aria-label={copy.settings.devices.copyPairingIdAria}
                    >
                      {copiedField === 'invite' ? (
                        <Check size={16} aria-hidden="true" />
                      ) : (
                        <Copy size={16} aria-hidden="true" className="ailora-sig sig-copy" />
                      )}
                    </button>
                  </div>
                  <div className="device-pair-manual-row">
                    <span>{copy.settings.devices.oneTimeSecretLabel}</span>
                    <code title={latestInvite.one_time_secret}>
                      {copy.settings.devices.secretHiddenHint}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText('secret', latestInvite.one_time_secret)}
                      className="settings-icon-btn"
                      aria-label={copy.settings.devices.copyOneTimeSecretAria}
                    >
                      {copiedField === 'secret' ? (
                        <Check size={16} aria-hidden="true" />
                      ) : (
                        <Copy size={16} aria-hidden="true" className="ailora-sig sig-copy" />
                      )}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="settings-empty">{copy.settings.devices.noInviteEmpty}</div>
        )}
      </section>

      {/* Connected devices management */}
      <section className="settings-card space-y-3">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <div className="settings-eyebrow">{copy.settings.devices.connectedEyebrow}</div>
            <h4 className="settings-card-title">
              {activeDevices.length > 0
                ? formatSettingsCopy(copy.settings.devices.connectedDevicesTitleCountTemplate, {
                    count: activeDevices.length,
                  })
                : copy.settings.devices.connectedDevicesTitle}
            </h4>
            <p className="settings-card-desc">{copy.settings.devices.connectedDevicesDesc}</p>
          </div>
          {onRefreshDevices ? (
            <button
              type="button"
              disabled={refreshingDevices}
              onClick={() => {
                setRefreshingDevices(true);
                void onRefreshDevices()
                  .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                  .finally(() => setRefreshingDevices(false));
              }}
              className="settings-btn settings-btn-quiet settings-btn-small"
            >
              {refreshingDevices ? (
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : null}
              <span>{copy.settings.devices.refreshBtn}</span>
            </button>
          ) : null}
        </div>

        {activeDevices.length === 0 ? (
          <div className="settings-empty">{copy.settings.devices.noActiveDevices}</div>
        ) : (
          <ul className="device-list">
            {activeDevices.map((d) => {
              const isSelf = currentDeviceId === d.id;
              const Icon = PlatformIcon(d.platform);
              const confirming = confirmRevokeId === d.id;
              const revoking = revokingId === d.id;
              return (
                <li key={d.id} className="device-list-row" data-self={isSelf}>
                  <span className="device-list-icon" aria-hidden="true">
                    <Icon size={18} />
                  </span>
                  <div className="device-list-main">
                    <div className="device-list-title-row">
                      <span className="device-list-name">{d.name}</span>
                      {isSelf ? (
                        <span className="device-list-badge">
                          {copy.settings.devices.thisDeviceBadge}
                        </span>
                      ) : null}
                    </div>
                    <div className="device-list-meta">
                      <span>{platformLabel(d.platform)}</span>
                      <span>
                        {copy.settings.devices.lastActivePrefix}
                        {formatTime(d.last_seen_at)}
                      </span>
                      <span>
                        {copy.settings.devices.pairedPrefix}
                        {formatDay(d.created_at)}
                      </span>
                    </div>
                  </div>
                  {!isSelf ? (
                    confirming ? (
                      <div className="device-list-confirm">
                        <span>{copy.settings.devices.removeThisDevicePrompt}</span>
                        <button
                          type="button"
                          disabled={revoking}
                          onClick={() => {
                            setRevokingId(d.id);
                            void onRevokeDevice(d.id)
                              .then(() => {
                                setConfirmRevokeId(null);
                                onNotify(copy.settings.devices.deviceRemovedToast, 'info');
                              })
                              .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                              .finally(() => setRevokingId(null));
                          }}
                          className="settings-btn settings-btn-danger settings-btn-small"
                        >
                          {revoking ? (
                            <Loader2
                              size={16}
                              className="animate-spin motion-reduce:animate-none"
                              aria-hidden="true"
                            />
                          ) : (
                            <span>{copy.settings.devices.removeConfirmBtn}</span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={revoking}
                          onClick={() => setConfirmRevokeId(null)}
                          className="settings-btn settings-btn-small"
                        >
                          {copy.settings.devices.cancelBtn}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRevokeId(d.id)}
                        className="settings-btn settings-btn-quiet settings-btn-small device-list-remove"
                      >
                        {copy.settings.devices.removeBtn}
                      </button>
                    )
                  ) : (
                    <span className="device-list-current-note">
                      {copy.settings.devices.signedInHereNote}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {revokedDeviceCount > 0 ? (
          <div className="device-list-history-note">
            {formatSettingsCopy(
              revokedDeviceCount === 1
                ? copy.settings.devices.removedDevicesHistoryOneTemplate
                : copy.settings.devices.removedDevicesHistoryManyTemplate,
              { count: revokedDeviceCount },
            )}
          </div>
        ) : null}

        {/* Per-device lock-screen reminders (ADR-0120) */}
        <div
          className="pt-3 mt-1 space-y-2 border-t"
          style={{ borderColor: 'var(--ailora-border-subtle)' }}
          data-testid="lock-screen-reminders-control"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5 flex-1">
              <div className="flex items-center gap-1.5">
                <Bell
                  size={15}
                  aria-hidden="true"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                />
                <span
                  className="text-sm font-medium"
                  style={{ color: 'var(--ailora-text-primary)' }}
                >
                  {copy.settings.devices.lockScreenTitle}
                </span>
              </div>
              <p
                className="text-xs m-0 leading-relaxed"
                style={{ color: 'var(--ailora-text-muted)' }}
              >
                {copy.settings.devices.lockScreenDesc}
              </p>
            </div>
            <Switch
              checked={pushSubscribed}
              disabled={
                !browserPushSupported ||
                pushBusy ||
                pushPermission === 'denied' ||
                pushStatus?.supported === false
              }
              ariaLabel={copy.settings.devices.lockScreenAria}
              onCheckedChange={(next) => void handleToggleLockScreenReminders(next)}
            />
          </div>

          {!browserPushSupported ? (
            <p
              className="text-xs m-0 leading-relaxed"
              style={{ color: 'var(--ailora-text-muted)' }}
              data-testid="lock-screen-unsupported-hint"
            >
              {copy.settings.devices.lockScreenUnsupported}
            </p>
          ) : pushPermission === 'denied' ? (
            <p
              role="alert"
              className="text-xs m-0 leading-relaxed"
              style={{ color: 'var(--ailora-accent-danger)' }}
              data-testid="lock-screen-denied-hint"
            >
              {copy.settings.devices.lockScreenDenied}
            </p>
          ) : pushStatus?.supported === false ? (
            <p
              className="text-xs m-0 leading-relaxed"
              style={{ color: 'var(--ailora-text-muted)' }}
              data-testid="lock-screen-server-unavailable-hint"
            >
              {copy.settings.devices.lockScreenServerUnavailable}
            </p>
          ) : pushSubscribed ? (
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs" style={{ color: 'var(--ailora-accent-sage)' }}>
                {copy.settings.devices.lockScreenEnabledStatus}
              </span>
              <button
                type="button"
                disabled={pushTestBusy}
                onClick={() => void handleSendTestPush()}
                className="settings-btn settings-btn-quiet settings-btn-small"
                data-testid="lock-screen-test-btn"
              >
                {pushTestBusy ? (
                  <Loader2
                    size={14}
                    className="animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                ) : null}
                <span>
                  {pushTestBusy
                    ? copy.settings.devices.lockScreenTestingBtn
                    : copy.settings.devices.lockScreenTestBtn}
                </span>
              </button>
            </div>
          ) : null}

          {pushFeedback ? (
            <div
              role={pushFeedback.tone === 'error' ? 'alert' : 'status'}
              className="text-xs"
              style={{
                color:
                  pushFeedback.tone === 'error'
                    ? 'var(--ailora-accent-danger)'
                    : 'var(--ailora-accent-sage)',
              }}
              data-testid="lock-screen-feedback"
            >
              {pushFeedback.text}
            </div>
          ) : null}
        </div>
      </section>

      {/* External worker runner devices (ADR-0071 / ADR-0099 / ADR-0102) */}
      <ExternalAgentsCard
        copy={copy}
        locale={locale}
        runnerEnabled={runnerEnabled}
        runnerDevices={runnerDevices}
        runnerPublicOrigin={runnerPublicOrigin}
        runnerAllowInsecureLoopback={runnerAllowInsecureLoopback}
        localHostRunner={localHostRunner}
        externalProfiles={externalProfiles}
        hostAgents={hostAgents}
        hostAgentsLoading={hostAgentsLoading}
        hostAgentsError={hostAgentsError}
        latestRunnerPairing={latestRunnerPairing}
        copiedField={copiedField}
        onCopyText={copyText}
        formatTime={formatTime}
        formatDay={formatDay}
        nowMs={nowMs}
        onRefreshHostAgents={onRefreshHostAgents}
        onCreateRunnerPairing={onCreateRunnerPairing}
        onRevokeRunnerDevice={onRevokeRunnerDevice}
        onEnableLocalHostRunner={onEnableLocalHostRunner}
        onDisableLocalHostRunner={onDisableLocalHostRunner}
        onInstallHostAgent={onInstallHostAgent}
        onPollHostAgentInstall={onPollHostAgentInstall}
        onStartHostAgentLogin={onStartHostAgentLogin}
        onSubmitHostAgentLogin={onSubmitHostAgentLogin}
        onPollHostAgentLogin={onPollHostAgentLogin}
        onCancelHostAgentLogin={onCancelHostAgentLogin}
        onNotify={onNotify}
      />

      {/* Selective backup & dry-run restore */}
      <section className="settings-card space-y-3">
        <div className="flex items-center gap-2">
          <Archive size={18} aria-hidden="true" />
          <h4 className="settings-card-title">{copy.backupSectionTitle}</h4>
        </div>
        <p className="settings-card-desc" style={{ marginTop: 0 }}>
          {copy.backupSectionDesc}
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
          {SCOPE_META.map((item) => {
            const checked = selectedScopes.has(item.scope);
            const stat = Array.isArray(backupPreview?.scopes)
              ? backupPreview.scopes.find((s) => s.scope === item.scope)
              : undefined;
            return (
              <label
                key={item.scope}
                className="flex items-center justify-between gap-2 rounded-xl px-3 py-2 cursor-pointer"
                style={{ background: 'var(--ailora-surface-paper)' }}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <Checkbox
                    checked={checked}
                    onChange={() => toggleScope(item.scope)}
                    ariaLabel={copy.settings.devices.backupScopes[item.scope]}
                  />
                  <span className="truncate">{copy.settings.devices.backupScopes[item.scope]}</span>
                </span>
                {stat ? (
                  <span
                    className="text-xs shrink-0 tabular-nums"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {formatSettingsCopy(copy.settings.devices.backupItemCountTemplate, {
                      count: stat.count,
                    })}
                  </span>
                ) : null}
              </label>
            );
          })}
        </div>

        {onExportBackupEncrypted ? (
          <div className="space-y-2.5 pt-1">
            <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
              <Checkbox
                checked={encryptBackup}
                onChange={(next) => {
                  setEncryptBackup(next);
                  if (!next) {
                    setExportPassphrase('');
                    setExportPassphraseConfirm('');
                    setShowExportPassphrase(false);
                    setExportPassphraseError(null);
                  }
                }}
                ariaLabel={copy.settings.devices.backupEncryptToggle}
              />
              <span>{copy.settings.devices.backupEncryptToggle}</span>
            </label>

            {encryptBackup ? (
              <div
                className="rounded-xl p-3.5 space-y-3 text-xs"
                style={{
                  background: 'var(--ailora-surface-paper)',
                  border: '1px solid var(--ailora-border-subtle)',
                }}
              >
                <p
                  id={exportPassphraseHintId}
                  className="m-0 leading-relaxed"
                  style={{ color: 'var(--ailora-text-muted)' }}
                >
                  {copy.settings.devices.backupPassphraseHint}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-0.5">
                  <div className="space-y-1.5">
                    <label htmlFor={exportPassphraseId} className="block font-medium">
                      {copy.settings.devices.backupPassphraseLabel}
                    </label>
                    <div className="settings-secret-wrap">
                      <input
                        ref={exportPassphraseInputRef}
                        id={exportPassphraseId}
                        type={showExportPassphrase ? 'text' : 'password'}
                        value={exportPassphrase}
                        minLength={8}
                        maxLength={256}
                        autoComplete="new-password"
                        aria-invalid={exportPassphraseError ? 'true' : 'false'}
                        aria-describedby={
                          exportPassphraseError
                            ? `${exportPassphraseHintId} ${exportPassphraseErrorId}`
                            : exportPassphraseHintId
                        }
                        onChange={(e) => {
                          const next = e.target.value;
                          setExportPassphrase(next);
                          if (
                            exportPassphraseError &&
                            !validateExportPassphrase(next, exportPassphraseConfirm)
                          ) {
                            setExportPassphraseError(null);
                          }
                        }}
                        onBlur={() => {
                          if (exportPassphrase.length > 0 && exportPassphrase.length < 8) {
                            setExportPassphraseError(
                              copy.settings.devices.backupPassphraseMinError,
                            );
                          }
                        }}
                        className="ailora-field w-full px-3 py-2 text-xs"
                        style={{
                          background: 'var(--ailora-surface-elevated)',
                        }}
                      />
                      <button
                        type="button"
                        aria-pressed={showExportPassphrase}
                        aria-label={
                          showExportPassphrase
                            ? copy.settings.devices.backupHidePassphrase
                            : copy.settings.devices.backupShowPassphrase
                        }
                        onClick={() => setShowExportPassphrase((v) => !v)}
                        className="settings-secret-toggle"
                      >
                        {showExportPassphrase ? (
                          <EyeOff size={16} aria-hidden="true" />
                        ) : (
                          <Eye size={16} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor={exportPassphraseConfirmId} className="block font-medium">
                      {copy.settings.devices.backupPassphraseConfirmLabel}
                    </label>
                    <input
                      ref={exportPassphraseConfirmRef}
                      id={exportPassphraseConfirmId}
                      type={showExportPassphrase ? 'text' : 'password'}
                      value={exportPassphraseConfirm}
                      minLength={8}
                      maxLength={256}
                      autoComplete="new-password"
                      aria-invalid={exportPassphraseError ? 'true' : 'false'}
                      aria-describedby={
                        exportPassphraseError
                          ? `${exportPassphraseHintId} ${exportPassphraseErrorId}`
                          : exportPassphraseHintId
                      }
                      onChange={(e) => {
                        const next = e.target.value;
                        setExportPassphraseConfirm(next);
                        if (
                          exportPassphraseError &&
                          !validateExportPassphrase(exportPassphrase, next)
                        ) {
                          setExportPassphraseError(null);
                        }
                      }}
                      onBlur={() => {
                        if (
                          exportPassphraseConfirm.length > 0 &&
                          exportPassphrase !== exportPassphraseConfirm
                        ) {
                          setExportPassphraseError(
                            copy.settings.devices.backupPassphraseMismatchError,
                          );
                        }
                      }}
                      className="ailora-field w-full px-3 py-2 text-xs"
                      style={{
                        background: 'var(--ailora-surface-elevated)',
                      }}
                    />
                  </div>
                </div>
                {exportPassphraseError ? (
                  <div
                    id={exportPassphraseErrorId}
                    role="alert"
                    style={{ color: 'var(--ailora-accent-danger)' }}
                  >
                    {exportPassphraseError}
                  </div>
                ) : null}
                <p className="m-0" style={{ color: 'var(--ailora-text-secondary)' }}>
                  {copy.settings.devices.backupPassphraseWarning}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            disabled={exporting}
            onClick={() => void triggerExport()}
            className="ailora-btn ailora-btn-pine disabled:opacity-50"
          >
            {exporting ? (
              <Loader2
                size={16}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : null}
            <span>{copy.backupExportBtn}</span>
          </button>

          <input
            ref={restoreFileRef}
            type="file"
            accept=".zip,application/zip,.json,application/json"
            aria-label={copy.fieldBackupFileLabel}
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              try {
                const buf = await file.arrayBuffer();
                const isZip = file.name.toLowerCase().endsWith('.zip') || file.type.includes('zip');
                if (onRestoreBackupArchive && isEncryptedBackupBuffer(buf, isZip)) {
                  setPendingRestoreFile(null);
                  setPendingEncryptedRestore({ name: file.name, bytes: buf });
                  setRestorePassphrase('');
                  setShowRestorePassphrase(false);
                  setRestorePassphraseError(null);
                  window.requestAnimationFrame(() => restorePassphraseInputRef.current?.focus());
                } else if (onRestoreBackupArchive) {
                  setPendingEncryptedRestore(null);
                  setRestorePassphrase('');
                  setRestorePassphraseError(null);
                  const dryResult = await onRestoreBackupArchive({
                    fileBytes: buf,
                    isZip,
                    dryRun: true,
                  });
                  setPendingRestoreFile({ name: file.name, bytes: buf, isZip, dryResult });
                } else {
                  const raw = new TextDecoder().decode(buf);
                  await onRestoreBackup(JSON.parse(raw) as Record<string, unknown>);
                  onNotify(copy.settings.devices.restoreLegacyDoneToast, 'info');
                }
              } catch (err) {
                onNotify(formatLocalizedError(err, locale), 'error');
              } finally {
                if (e.target) e.target.value = '';
              }
            }}
          />
          <button
            type="button"
            onClick={() => restoreFileRef.current?.click()}
            className="ailora-hit rounded-xl px-3.5 text-xs border-0 cursor-pointer"
            style={{
              background: 'var(--ailora-surface-paper)',
              color: 'var(--ailora-text-primary)',
            }}
          >
            {copy.backupRestoreBtn}
          </button>
        </div>

        {pendingEncryptedRestore ? (
          <form
            className="rounded-xl p-3 space-y-2.5 text-xs"
            style={{
              background: 'var(--ailora-surface-paper)',
              border: '1px solid var(--ailora-border-strong)',
            }}
            onSubmit={(e) => {
              e.preventDefault();
              void verifyEncryptedRestore();
            }}
          >
            <div className="font-medium">
              {copy.settings.devices.restorePassphrasePrompt} {pendingEncryptedRestore.name}
            </div>
            <div className="space-y-1.5">
              <label htmlFor={restorePassphraseId} className="block font-medium">
                {copy.settings.devices.restorePassphraseLabel}
              </label>
              <div className="settings-secret-wrap">
                <input
                  ref={restorePassphraseInputRef}
                  id={restorePassphraseId}
                  type={showRestorePassphrase ? 'text' : 'password'}
                  value={restorePassphrase}
                  maxLength={256}
                  autoComplete="current-password"
                  aria-invalid={restorePassphraseError ? 'true' : 'false'}
                  aria-describedby={restorePassphraseError ? restorePassphraseErrorId : undefined}
                  onChange={(e) => {
                    setRestorePassphrase(e.target.value);
                    if (restorePassphraseError) setRestorePassphraseError(null);
                  }}
                  className="ailora-field w-full px-3 py-2 text-xs"
                  style={{
                    background: 'var(--ailora-surface-elevated)',
                  }}
                />
                <button
                  type="button"
                  aria-pressed={showRestorePassphrase}
                  aria-label={
                    showRestorePassphrase
                      ? copy.settings.devices.backupHidePassphrase
                      : copy.settings.devices.backupShowPassphrase
                  }
                  onClick={() => setShowRestorePassphrase((v) => !v)}
                  className="settings-secret-toggle"
                >
                  {showRestorePassphrase ? (
                    <EyeOff size={16} aria-hidden="true" />
                  ) : (
                    <Eye size={16} aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
            {restorePassphraseError ? (
              <div
                id={restorePassphraseErrorId}
                role="alert"
                style={{ color: 'var(--ailora-accent-danger)' }}
              >
                {restorePassphraseError}
              </div>
            ) : null}
            <div className="flex gap-2 pt-1">
              <button
                type="submit"
                disabled={verifyingEncryptedRestore}
                className="ailora-btn ailora-btn-pine disabled:opacity-50"
              >
                {verifyingEncryptedRestore
                  ? copy.settings.devices.restoreVerifyingBtn
                  : copy.settings.devices.restoreVerifyBtn}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPendingEncryptedRestore(null);
                  setRestorePassphrase('');
                  setShowRestorePassphrase(false);
                  setRestorePassphraseError(null);
                }}
                className="ailora-hit rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                {copy.settings.devices.cancelBtn}
              </button>
            </div>
          </form>
        ) : null}

        {pendingRestoreFile ? (
          <div
            className="rounded-xl p-3 space-y-2 text-xs"
            data-testid="backup-restore-precheck"
            style={{
              background: 'var(--ailora-surface-paper)',
              border: '1px solid var(--ailora-border-strong)',
            }}
          >
            <div className="font-medium">
              {copy.settings.devices.restorePrecheckPrefix}
              {pendingRestoreFile.name}
            </div>
            <div style={{ color: 'var(--ailora-text-muted)' }}>
              {formatRestorePrecheckItems(pendingRestoreFile.dryResult.counts, copy)}
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                disabled={restoring || !onRestoreBackupArchive}
                onClick={async () => {
                  if (!onRestoreBackupArchive) return;
                  setRestoring(true);
                  try {
                    await onRestoreBackupArchive({
                      fileBytes: pendingRestoreFile.bytes,
                      isZip: pendingRestoreFile.isZip,
                      ...(pendingRestoreFile.passphrase
                        ? { passphrase: pendingRestoreFile.passphrase }
                        : {}),
                      dryRun: false,
                    });
                    setPendingRestoreFile(null);
                    onNotify(copy.settings.devices.restoreDoneToast, 'info');
                  } catch (err) {
                    onNotify(formatLocalizedError(err, locale), 'error');
                  } finally {
                    setRestoring(false);
                  }
                }}
                className="ailora-btn ailora-btn-pine"
              >
                {copy.settings.devices.restoreConfirmBtn}
              </button>
              <button
                type="button"
                onClick={() => setPendingRestoreFile(null)}
                className="ailora-hit rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  color: 'var(--ailora-text-secondary)',
                }}
              >
                {copy.settings.devices.cancelBtn}
              </button>
            </div>
          </div>
        ) : null}
      </section>

      {/* True Day-0 Reset */}
      {onSystemReset ? (
        <section className="settings-card space-y-2.5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium" style={{ color: 'var(--ailora-accent-danger)' }}>
                {copy.settings.devices.resetTitle}
              </div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
                {copy.settings.devices.resetDesc}
              </div>
            </div>
            <button
              type="button"
              ref={resetOpen ? resetCancelRef : undefined}
              onClick={() => setResetOpen((v) => !v)}
              className="ailora-hit rounded-xl px-3 py-1.5 text-xs border cursor-pointer shrink-0"
              style={{
                borderColor: 'var(--ailora-border-subtle)',
                background: 'var(--ailora-surface-paper)',
                color: resetOpen ? 'var(--ailora-text-secondary)' : 'var(--ailora-accent-danger)',
              }}
            >
              {resetOpen
                ? copy.settings.devices.resetCancelBtn
                : copy.settings.devices.resetPrepareBtn}
            </button>
          </div>

          {resetOpen ? (
            <div className="pt-2 space-y-2.5 text-xs">
              {loadingResetPreview ? (
                <div style={{ color: 'var(--ailora-text-muted)' }}>
                  {copy.settings.devices.resetCheckingPreview}
                </div>
              ) : resetPreview ? (
                <div
                  className="rounded-xl px-3 py-2 space-y-1"
                  style={{
                    background: 'var(--ailora-surface-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  <div className="font-medium" style={{ color: 'var(--ailora-text-primary)' }}>
                    {copy.settings.devices.resetWillClearTitle}
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                    {resetPreview.items
                      .filter((item) => item.count > 0)
                      .map((item) => (
                        <span key={item.kind}>
                          {item.label} · {item.count}
                        </span>
                      ))}
                  </div>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-3">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <Checkbox
                    checked={resetKeepModels}
                    onChange={setResetKeepModels}
                    ariaLabel={copy.settings.devices.resetKeepModelsLabel}
                  />
                  <span>{copy.settings.devices.resetKeepModelsLabel}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <Checkbox
                    checked={resetKeepVault}
                    onChange={setResetKeepVault}
                    ariaLabel={copy.settings.devices.resetKeepVaultLabel}
                  />
                  <span>{copy.settings.devices.resetKeepVaultLabel}</span>
                </label>
                <button
                  type="button"
                  onClick={() => void triggerExport()}
                  className="rounded-xl px-3 py-1 text-xs border cursor-pointer"
                  style={{
                    borderColor: 'var(--ailora-border-subtle)',
                    background: 'var(--ailora-surface-paper)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {copy.settings.devices.resetBackupFirstBtn}
                </button>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={resetConfirm}
                  aria-label={copy.fieldResetConfirmLabel}
                  aria-invalid={
                    resetConfirm.trim().length > 0 && resetConfirm.trim().toUpperCase() !== 'RESET'
                      ? true
                      : undefined
                  }
                  onChange={(e) => setResetConfirm(e.target.value)}
                  placeholder={copy.settings.devices.resetConfirmPlaceholder}
                  className="ailora-field flex-1 px-3 py-2 text-xs"
                />
                <HoldButton
                  size="sm"
                  radius={12}
                  holdTime={1400}
                  disabled={resetting || resetConfirm.trim().toUpperCase() !== 'RESET'}
                  doneLabel={copy.settings.devices.resettingBtn}
                  onHold={() => {
                    if (resetting || resetConfirm.trim().toUpperCase() !== 'RESET') return;
                    setResetting(true);
                    void onSystemReset({
                      confirm: 'RESET',
                      keep_models: resetKeepModels,
                      keep_vault: resetKeepVault,
                    })
                      .then(() => {
                        setResetOpen(false);
                        setResetConfirm('');
                        setPushStatus(null);
                        setPushSubscribed(false);
                        setPushEndpoint(null);
                        setPushFeedback(null);
                      })
                      .catch((err) => {
                        onNotify(formatLocalizedError(err, locale), 'error');
                      })
                      .finally(() => {
                        setResetting(false);
                      });
                  }}
                >
                  {resetting
                    ? copy.settings.devices.resettingBtn
                    : copy.settings.devices.resetConfirmBtn}
                </HoldButton>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

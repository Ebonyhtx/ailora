import { useEffect, useRef, useState } from 'react';
import {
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
} from '../motion/icons/index.js';
import { Checkbox } from '../ui/Checkbox.js';
import { HoldButton } from '../reactbits/HoldButton.js';
import { CodeSlots } from '../reactbits/CodeSlots.js';
import { formatLocalizedError } from '../../lib/errors.js';
import type { SettingsCopyBundle } from '../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../lib/copy/settings.js';
import type {
  BackupPreviewPayload,
  BackupRestoreResult,
  BackupScope,
  DeviceRecord,
  LocaleCode,
  PairingInvitePayload,
  ResetPreviewPayload,
  RunnerDeviceRecord,
  RunnerPairingCodePayload,
} from '../../lib/types.js';

export interface DeviceDataSectionProps {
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
  readonly onRestoreBackup: (bundle: Record<string, unknown>) => Promise<void>;
  readonly onRestoreBackupArchive?:
    | ((input: {
        readonly fileBytes: ArrayBuffer;
        readonly isZip: boolean;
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
  readonly latestRunnerPairing?: RunnerPairingCodePayload | null | undefined;
  readonly onCreateRunnerPairing?: (() => Promise<void>) | undefined;
  readonly onRevokeRunnerDevice?: ((id: string) => Promise<void>) | undefined;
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

export function DeviceDataSection({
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
  onRestoreBackup,
  onRestoreBackupArchive,
  onPreviewReset,
  onSystemReset,
  onNotify,
  runnerEnabled = false,
  runnerDevices = [],
  latestRunnerPairing = null,
  onCreateRunnerPairing,
  onRevokeRunnerDevice,
}: DeviceDataSectionProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [showManualCode, setShowManualCode] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const [creatingRunnerPairing, setCreatingRunnerPairing] = useState(false);
  const [confirmRunnerRevokeId, setConfirmRunnerRevokeId] = useState<string | null>(null);
  const [revokingRunnerId, setRevokingRunnerId] = useState<string | null>(null);

  const [selectedScopes, setSelectedScopes] = useState<ReadonlySet<BackupScope>>(
    () => new Set(SCOPE_META.map((m) => m.scope)),
  );
  const [exporting, setExporting] = useState(false);

  const restoreFileRef = useRef<HTMLInputElement | null>(null);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<{
    readonly name: string;
    readonly bytes: ArrayBuffer;
    readonly isZip: boolean;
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

  const pairUrl = latestInvite
    ? `${window.location.origin}/?pair=${encodeURIComponent(latestInvite.invite_id)}&secret=${encodeURIComponent(latestInvite.one_time_secret)}`
    : '';
  const activeDevices = devices.filter((d) => !d.revoked_at);
  const revokedDeviceCount = devices.length - activeDevices.length;
  const inviteExpired = Boolean(latestInvite && Date.parse(latestInvite.expires_at) <= Date.now());
  const activeRunnerDevices = runnerDevices.filter((d) => !d.revoked_at);
  const runnerCodeExpired = Boolean(
    latestRunnerPairing && Date.parse(latestRunnerPairing.expires_at) <= Date.now(),
  );
  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedField(key);
    window.setTimeout(() => {
      setCopiedField((current) => (current === key ? null : current));
    }, 1800);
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

  const triggerExport = async () => {
    setExporting(true);
    try {
      const scopesArr = SCOPE_META.map((m) => m.scope).filter((s) => selectedScopes.has(s));
      if (onExportBackupZip) {
        await onExportBackupZip(scopesArr);
      } else {
        await onExportBackup();
      }
      onNotify(copy.settings.devices.backupDownloadedToast, 'info');
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setExporting(false);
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
      </section>

      {/* External worker runner devices (outbound-only ailora-runner) */}
      <section className="settings-card space-y-3" data-testid="runner-devices-section">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <div className="settings-eyebrow">{copy.settings.devices.runnerEyebrow}</div>
            <h4 className="settings-card-title">{copy.settings.devices.runnerTitle}</h4>
            <p className="settings-card-desc">{copy.settings.devices.runnerDesc}</p>
          </div>
          {runnerEnabled && onCreateRunnerPairing ? (
            <button
              type="button"
              disabled={creatingRunnerPairing}
              onClick={() => {
                setCreatingRunnerPairing(true);
                void onCreateRunnerPairing()
                  .catch((err) => onNotify(formatLocalizedError(err, locale), 'error'))
                  .finally(() => setCreatingRunnerPairing(false));
              }}
              className="settings-btn settings-btn-small"
            >
              {creatingRunnerPairing ? (
                <Loader2
                  size={16}
                  className="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : null}
              <span>
                {creatingRunnerPairing
                  ? copy.settings.devices.runnerGeneratingBtn
                  : copy.settings.devices.runnerGenerateBtn}
              </span>
            </button>
          ) : null}
        </div>

        {!runnerEnabled ? (
          <div className="settings-empty">{copy.settings.devices.runnerDisabled}</div>
        ) : (
          <>
            {latestRunnerPairing ? (
              <div
                className="rounded-xl px-3 py-3 space-y-2 text-xs"
                style={{ background: 'var(--ailora-surface-paper)' }}
                data-testid="runner-pairing-code"
              >
                <div className="device-list-title-row">
                  <span className="settings-eyebrow">
                    {copy.settings.devices.runnerPairingCodeLabel}
                  </span>
                  {runnerCodeExpired ? (
                    <span className="device-list-badge">{copy.settings.devices.inviteExpired}</span>
                  ) : null}
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {/^\d{6}$/.test(latestRunnerPairing.pairing_code.trim()) ? (
                    <CodeSlots
                      length={6}
                      value={latestRunnerPairing.pairing_code.trim()}
                      readOnly
                      ariaLabel={copy.settings.devices.runnerPairingCodeLabel}
                    />
                  ) : (
                    <code className="text-sm break-all select-all">
                      {latestRunnerPairing.pairing_code}
                    </code>
                  )}
                  <button
                    type="button"
                    onClick={() => copyText('runner_code', latestRunnerPairing.pairing_code)}
                    aria-label={copy.settings.devices.runnerCopyCodeAria}
                    className="settings-btn settings-btn-quiet settings-btn-small"
                  >
                    {copiedField === 'runner_code' ? (
                      <Check size={16} aria-hidden="true" />
                    ) : (
                      <Copy size={16} aria-hidden="true" />
                    )}
                    <span>
                      {copiedField === 'runner_code'
                        ? copy.settings.devices.copiedBtn
                        : copy.settings.devices.runnerCopyCodeBtn}
                    </span>
                  </button>
                </div>
                <div className="device-list-meta">
                  {runnerCodeExpired
                    ? copy.settings.devices.inviteExpired
                    : formatSettingsCopy(copy.settings.devices.runnerCodeExpiresTemplate, {
                        time: formatTime(latestRunnerPairing.expires_at),
                      })}
                </div>
                <p className="settings-card-desc" style={{ marginTop: 0 }}>
                  {copy.settings.devices.runnerPairingSteps}
                </p>
              </div>
            ) : null}

            {activeRunnerDevices.length === 0 ? (
              <div className="settings-empty">{copy.settings.devices.runnerEmpty}</div>
            ) : (
              <ul className="device-list">
                {activeRunnerDevices.map((device) => {
                  const confirming = confirmRunnerRevokeId === device.id;
                  const revoking = revokingRunnerId === device.id;
                  const profileNames = device.profiles
                    .map((profile) => profile.display_name)
                    .filter(Boolean)
                    .join(' · ');
                  return (
                    <li key={device.id} className="device-list-row">
                      <span className="device-list-icon" aria-hidden="true">
                        <Laptop size={18} />
                      </span>
                      <div className="device-list-main">
                        <div className="device-list-title-row">
                          <span className="device-list-name">{device.display_name}</span>
                          <span className="device-list-badge">
                            {device.online
                              ? copy.settings.devices.runnerOnline
                              : copy.settings.devices.runnerOffline}
                          </span>
                        </div>
                        <div className="device-list-meta">
                          {profileNames ? <span>{profileNames}</span> : null}
                          <span>
                            {formatSettingsCopy(copy.settings.devices.runnerProfilesTemplate, {
                              count: device.profiles.length,
                            })}
                          </span>
                          <span>
                            {formatSettingsCopy(copy.settings.devices.runnerWorkspacesTemplate, {
                              count: device.allowed_workspaces.length,
                            })}
                          </span>
                          <span>
                            {copy.settings.devices.runnerLastSeenPrefix}
                            {formatTime(device.last_seen_at ?? device.paired_at)}
                          </span>
                          <span>
                            {copy.settings.devices.pairedPrefix}
                            {formatDay(device.paired_at)}
                          </span>
                        </div>
                      </div>
                      {onRevokeRunnerDevice ? (
                        confirming ? (
                          <div className="device-list-confirm">
                            <span>{copy.settings.devices.runnerRemovePrompt}</span>
                            <button
                              type="button"
                              disabled={revoking}
                              onClick={() => {
                                setRevokingRunnerId(device.id);
                                void onRevokeRunnerDevice(device.id)
                                  .then(() => {
                                    setConfirmRunnerRevokeId(null);
                                    onNotify(copy.settings.devices.runnerRemovedToast, 'info');
                                  })
                                  .catch((err) =>
                                    onNotify(formatLocalizedError(err, locale), 'error'),
                                  )
                                  .finally(() => setRevokingRunnerId(null));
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
                                <span>{copy.settings.devices.runnerRemoveConfirmBtn}</span>
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={revoking}
                              onClick={() => setConfirmRunnerRevokeId(null)}
                              className="settings-btn settings-btn-small"
                            >
                              {copy.settings.devices.cancelBtn}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmRunnerRevokeId(device.id)}
                            className="settings-btn settings-btn-quiet settings-btn-small device-list-remove"
                          >
                            {copy.settings.devices.runnerRemoveBtn}
                          </button>
                        )
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </section>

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
                if (onRestoreBackupArchive) {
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

        {pendingRestoreFile ? (
          <div
            className="rounded-xl p-3 space-y-2 text-xs"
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
              {Object.entries(pendingRestoreFile.dryResult.counts)
                .filter(([, cnt]) => cnt > 0)
                .map(([k, cnt]) => `${k}: ${cnt}`)
                .join(' · ') || copy.settings.devices.restoreMetadataOnly}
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
                className="rounded-xl px-3 py-1.5 text-xs border-0 cursor-pointer"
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

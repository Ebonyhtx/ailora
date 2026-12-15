import { useEffect, useRef, useState } from 'react';
import {
  Archive,
  Check,
  Copy,
  DeviceMobile,
  Globe,
  Laptop,
  Monitor,
  CircleNotch as Loader2,
  QrCode,
} from '@phosphor-icons/react';
import QRCode from 'qrcode';
import { Checkbox } from '../ui/Checkbox.js';
import { formatLocalizedError } from '../../lib/errors.js';
import type { CopyBundle } from '../../lib/i18n.js';
import type {
  BackupPreviewPayload,
  BackupRestoreResult,
  BackupScope,
  DeviceRecord,
  LocaleCode,
  PairingInvitePayload,
  ResetPreviewPayload,
} from '../../lib/types.js';

export interface DeviceDataSectionProps {
  readonly copy: CopyBundle;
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
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

const SCOPE_META: ReadonlyArray<{
  readonly scope: BackupScope;
  readonly zh: string;
  readonly en: string;
}> = [
  { scope: 'conversations', zh: '对话与分支记录', en: 'Conversations & Branches' },
  { scope: 'memories', zh: '自述、心性与记忆', en: 'Identity & Memories' },
  { scope: 'library_files', zh: '收藏文档与附件原件', en: 'Collection Files & Media' },
  { scope: 'boards_apps', zh: '自定义应用', en: 'Custom Apps' },
  { scope: 'routines', zh: '关注约定与计划', en: 'Routines & Schedules' },
  { scope: 'settings', zh: '主题与使用分寸偏好', en: 'Themes & Preferences' },
];

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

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
}: DeviceDataSectionProps) {
  const isEn = locale === 'en-US';
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [showManualCode, setShowManualCode] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [refreshingDevices, setRefreshingDevices] = useState(false);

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
  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedField(key);
    window.setTimeout(() => {
      setCopiedField((current) => (current === key ? null : current));
    }, 1800);
  };
  const platformLabel = (platform: DeviceRecord['platform']) => {
    if (isEn) {
      switch (platform) {
        case 'web':
          return 'Browser';
        case 'pwa':
          return 'Installed web app';
        case 'ios':
          return 'iPhone / iPad';
        case 'android':
          return 'Android';
        case 'desktop':
          return 'Desktop';
        default:
          return 'Command line';
      }
    }
    switch (platform) {
      case 'web':
        return '浏览器';
      case 'pwa':
        return '已安装的网页应用';
      case 'ios':
        return 'iPhone / iPad';
      case 'android':
        return 'Android';
      case 'desktop':
        return '桌面端';
      default:
        return '命令行';
    }
  };
  const PlatformIcon = (platform: DeviceRecord['platform']) => {
    if (platform === 'ios' || platform === 'android' || platform === 'pwa') return DeviceMobile;
    if (platform === 'web' || platform === 'desktop')
      return platform === 'desktop' ? Monitor : Laptop;
    return Globe;
  };
  const formatTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString(isEn ? 'en-US' : 'zh-CN', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };
  const formatDay = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString(isEn ? 'en-US' : 'zh-CN', {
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
    void QRCode.toDataURL(pairUrl, { width: 176, margin: 1 })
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
      onNotify(isEn ? 'Backup archive downloaded.' : '备份压缩包已生成并下载。', 'info');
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
            <div className="settings-eyebrow">{isEn ? 'Companionship' : '多端同桌'}</div>
            <h4 className="settings-card-title">{copy.devicesTitle}</h4>
            <p className="settings-card-desc">
              {isEn
                ? 'Add a phone or another computer to the same desk. Pairing only takes one scan or link.'
                : '把手机或另一台电脑也接到同一张桌前，扫码或打开链接就能一起使用。'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onCreateInvite()}
            className="ailora-btn ailora-btn-pine shrink-0 whitespace-nowrap"
          >
            <QrCode size={16} aria-hidden="true" />
            <span>{isEn ? 'Pair New Device' : '配对一台新设备'}</span>
          </button>
        </div>

        {latestInvite ? (
          <div className="device-pair-panel">
            <div className="device-pair-qr">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt={isEn ? 'Device pairing QR code' : '设备配对二维码'}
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
                  ? isEn
                    ? 'Expired · generate a new one'
                    : '已过期 · 请重新生成'
                  : isEn
                    ? `Valid until ${formatTime(latestInvite.expires_at)}`
                    : `${formatTime(latestInvite.expires_at)} 前有效`}
              </div>
            </div>

            <div className="device-pair-copy">
              <div className="device-pair-title">
                {isEn
                  ? 'Scan with the new device, or open the link'
                  : '用新设备扫一扫，或直接打开链接'}
              </div>
              <ol className="device-pair-steps">
                <li>
                  {isEn
                    ? 'On the new phone or computer, scan this code or open the link below.'
                    : '在新手机或新电脑上扫描二维码，或复制链接在浏览器里打开。'}
                </li>
                <li>
                  {isEn
                    ? 'The page reads the pairing ID and one-time secret automatically — just confirm the device name.'
                    : '页面会自动读入配对编号与一次性口令，只需确认设备名称即可接入。'}
                </li>
                <li>
                  {isEn
                    ? 'Single-use only. If it expires, tap “Pair New Device” again.'
                    : '链接仅可使用一次；过期后重新点「配对一台新设备」即可。'}
                </li>
              </ol>

              <div className="device-pair-link-row">
                <input
                  readOnly
                  value={pairUrl}
                  aria-label={isEn ? 'Pairing link' : '配对链接'}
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
                      ? isEn
                        ? 'Copied'
                        : '已复制'
                      : isEn
                        ? 'Copy link'
                        : '复制链接'}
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
                  ? isEn
                    ? 'Hide pairing ID & secret'
                    : '收起配对编号与口令'
                  : isEn
                    ? 'Show pairing ID & secret'
                    : '查看配对编号与口令'}
              </button>

              {showManualCode ? (
                <div className="device-pair-manual">
                  <div className="device-pair-manual-row">
                    <span>{isEn ? 'Pairing ID' : '配对编号'}</span>
                    <code title={latestInvite.invite_id}>
                      {maskInviteId(latestInvite.invite_id)}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText('invite', latestInvite.invite_id)}
                      className="settings-icon-btn"
                      aria-label={isEn ? 'Copy pairing ID' : '复制配对编号'}
                    >
                      {copiedField === 'invite' ? (
                        <Check size={16} aria-hidden="true" />
                      ) : (
                        <Copy size={16} aria-hidden="true" className="ailora-sig sig-copy" />
                      )}
                    </button>
                  </div>
                  <div className="device-pair-manual-row">
                    <span>{isEn ? 'One-time secret' : '一次性口令'}</span>
                    <code title={latestInvite.one_time_secret}>
                      {isEn ? 'Hidden · tap copy' : '已隐藏 · 点右侧复制'}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText('secret', latestInvite.one_time_secret)}
                      className="settings-icon-btn"
                      aria-label={isEn ? 'Copy one-time secret' : '复制一次性口令'}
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
          <div className="settings-empty">
            {isEn
              ? 'No pairing invite active. Tap “Pair New Device” to create a QR code and link for a new phone or computer.'
              : '当前没有待使用的配对链接。点右上角「配对一台新设备」，会生成二维码和链接，用新手机或新电脑扫一扫就能加入。'}
          </div>
        )}
      </section>

      {/* Connected devices management */}
      <section className="settings-card space-y-3">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <div className="settings-eyebrow">{isEn ? 'Connected' : '已连接'}</div>
            <h4 className="settings-card-title">
              {isEn
                ? `Connected devices${activeDevices.length > 0 ? ` (${activeDevices.length})` : ''}`
                : `已连接的设备${activeDevices.length > 0 ? `（${activeDevices.length}）` : ''}`}
            </h4>
            <p className="settings-card-desc">
              {isEn
                ? 'Each device has its own session. Removing a device signs it out immediately; conversations and memories stay on this desk.'
                : '每台设备各自登录。移除后该设备会立刻退出；对话与记忆仍安全留在这张桌前。'}
            </p>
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
              <span>{isEn ? 'Refresh' : '刷新'}</span>
            </button>
          ) : null}
        </div>

        {activeDevices.length === 0 ? (
          <div className="settings-empty">
            {isEn ? 'No active devices yet.' : '还没有已连接的设备。'}
          </div>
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
                          {isEn ? 'This device' : '当前设备'}
                        </span>
                      ) : null}
                    </div>
                    <div className="device-list-meta">
                      <span>{platformLabel(d.platform)}</span>
                      <span>
                        {isEn ? 'Last active ' : '最近活跃 '}
                        {formatTime(d.last_seen_at)}
                      </span>
                      <span>
                        {isEn ? 'Paired ' : '接入于 '}
                        {formatDay(d.created_at)}
                      </span>
                    </div>
                  </div>
                  {!isSelf ? (
                    confirming ? (
                      <div className="device-list-confirm">
                        <span>{isEn ? 'Remove this device?' : '移除这台设备？'}</span>
                        <button
                          type="button"
                          disabled={revoking}
                          onClick={() => {
                            setRevokingId(d.id);
                            void onRevokeDevice(d.id)
                              .then(() => {
                                setConfirmRevokeId(null);
                                onNotify(isEn ? 'Device removed.' : '已移除该设备。', 'info');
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
                            <span>{isEn ? 'Remove' : '确认移除'}</span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={revoking}
                          onClick={() => setConfirmRevokeId(null)}
                          className="settings-btn settings-btn-small"
                        >
                          {isEn ? 'Cancel' : '取消'}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRevokeId(d.id)}
                        className="settings-btn settings-btn-quiet settings-btn-small device-list-remove"
                      >
                        {isEn ? 'Remove' : '移除'}
                      </button>
                    )
                  ) : (
                    <span className="device-list-current-note">
                      {isEn ? 'Signed in here' : '正在这里使用'}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {revokedDeviceCount > 0 ? (
          <div className="device-list-history-note">
            {isEn
              ? `${revokedDeviceCount} removed device${revokedDeviceCount === 1 ? '' : 's'} kept in history.`
              : `历史中保留 ${revokedDeviceCount} 台已移除设备。`}
          </div>
        ) : null}
      </section>

      {/* Selective .zip Backup & Dry-Run Restore */}
      <section className="settings-card space-y-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Archive size={16} aria-hidden="true" />
          <span>{isEn ? 'Selective .zip Backup & Restore' : '选择性备份 (.zip) 与恢复'}</span>
        </div>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--ailora-text-muted)' }}>
          {isEn
            ? 'Choose what to pack into a portable .zip archive. Model keys and saved secrets stay out.'
            : '勾选想打包带走的内容；模型密钥与私密凭据不会进备份包。'}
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
                    ariaLabel={isEn ? item.en : item.zh}
                  />
                  <span className="truncate">{isEn ? item.en : item.zh}</span>
                </span>
                {stat ? (
                  <span
                    className="text-xs shrink-0 tabular-nums"
                    style={{ color: 'var(--ailora-text-muted)' }}
                  >
                    {stat.count} {isEn ? 'items' : '项'} · {formatBytes(stat.estimated_bytes)}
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
            className="ailora-hit inline-flex items-center gap-1.5 rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-50"
            style={{
              background: 'var(--ailora-action-bg)',
              color: 'var(--ailora-action-ink)',
            }}
          >
            {exporting ? (
              <Loader2
                size={16}
                className="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : null}
            <span>{isEn ? 'Export .zip Backup' : '导出 .zip 备份包'}</span>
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
                  onNotify(isEn ? 'Restored cleanly.' : '备份已恢复完成。', 'info');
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
            {isEn ? 'Restore from .zip / .json' : '从备份包恢复'}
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
              {isEn ? 'Ready to restore: ' : '预检完成，确认恢复：'}
              {pendingRestoreFile.name}
            </div>
            <div style={{ color: 'var(--ailora-text-muted)' }}>
              {Object.entries(pendingRestoreFile.dryResult.counts)
                .filter(([, cnt]) => cnt > 0)
                .map(([k, cnt]) => `${k}: ${cnt}`)
                .join(' · ') || (isEn ? 'Metadata settings only' : '仅偏好设置')}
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
                    onNotify(isEn ? 'Workspace restored cleanly.' : '备份已恢复生效。', 'info');
                  } catch (err) {
                    onNotify(formatLocalizedError(err, locale), 'error');
                  } finally {
                    setRestoring(false);
                  }
                }}
                className="rounded-xl px-3 py-1.5 text-xs font-medium border-0 cursor-pointer"
                style={{
                  background: 'var(--ailora-action-bg)',
                  color: 'var(--ailora-action-ink)',
                }}
              >
                {isEn ? 'Confirm Restore' : '确认写入并恢复'}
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
                {isEn ? 'Cancel' : '取消'}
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
                {isEn ? 'Reset to Fresh Start' : '重置为初见状态'}
              </div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
                {isEn
                  ? 'Clear chats, files, runs, memories, notes, apps, recycle bin, and pending requests back to a fresh start. Private credentials are cleared too unless kept. This cannot be undone.'
                  : '清空对话、文件、任务、记忆、手稿、应用、回收站与未决请示，回到初次打开的样子。默认连私密凭据一起清除；不可撤销，请先备份。'}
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
              {resetOpen ? (isEn ? 'Cancel' : '取消') : isEn ? 'Reset...' : '准备重置…'}
            </button>
          </div>

          {resetOpen ? (
            <div className="pt-2 space-y-2.5 text-xs">
              {loadingResetPreview ? (
                <div style={{ color: 'var(--ailora-text-muted)' }}>
                  {isEn ? 'Checking what will be cleared…' : '正在清点将被擦除的内容…'}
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
                    {isEn ? 'Will be cleared' : '将被清除'}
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
                    ariaLabel={isEn ? 'Keep model setup & keys' : '保留已配置好的模型与密钥'}
                  />
                  <span>{isEn ? 'Keep model setup & keys' : '保留已配置好的模型与密钥'}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <Checkbox
                    checked={resetKeepVault}
                    onChange={setResetKeepVault}
                    ariaLabel={isEn ? 'Keep personal credentials' : '保留私密凭据与账号密码'}
                  />
                  <span>{isEn ? 'Keep personal credentials' : '保留私密凭据与账号密码'}</span>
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
                  {isEn ? 'Backup first' : '先导出一份备份'}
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
                  placeholder={isEn ? 'Type RESET to confirm' : '输入 RESET 确认清空'}
                  className="ailora-field flex-1 px-3 py-2 text-xs"
                />
                <button
                  type="button"
                  disabled={resetting || resetConfirm.trim().toUpperCase() !== 'RESET'}
                  onClick={async () => {
                    setResetting(true);
                    try {
                      await onSystemReset({
                        confirm: 'RESET',
                        keep_models: resetKeepModels,
                        keep_vault: resetKeepVault,
                      });
                      setResetOpen(false);
                      setResetConfirm('');
                    } catch (err) {
                      onNotify(formatLocalizedError(err, locale), 'error');
                    } finally {
                      setResetting(false);
                    }
                  }}
                  className="ailora-hit rounded-xl px-4 text-xs font-medium border-0 cursor-pointer disabled:opacity-45"
                  style={{
                    background: 'var(--ailora-accent-danger)',
                    color: '#ffffff',
                  }}
                >
                  {resetting
                    ? isEn
                      ? 'Resetting...'
                      : '正在重置…'
                    : isEn
                      ? 'Confirm Reset'
                      : '彻底重置'}
                </button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

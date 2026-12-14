import { useEffect, useRef, useState } from 'react';
import { Archive, Check, Copy, Loader2, QrCode } from 'lucide-react';
import QRCode from 'qrcode';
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
  { scope: 'boards_apps', zh: '自定义画板与应用', en: 'Custom Boards & Apps' },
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
  const [copiedUrl, setCopiedUrl] = useState(false);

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
    <div className="space-y-5">
      {/* Devices & QR Pairing */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-medium" style={{ color: 'var(--ailora-text-secondary)' }}>
            {copy.devicesTitle}
          </div>
          <button
            type="button"
            onClick={() => void onCreateInvite()}
            className="ailora-hit inline-flex items-center gap-1.5 rounded-xl px-3.5 text-xs font-medium border-0 cursor-pointer"
            style={{
              background: 'var(--ailora-accent-ink)',
              color: 'var(--ailora-accent-seal-ink)',
            }}
          >
            <QrCode size={14} />
            <span>{isEn ? 'Pair New Device' : '扫码配对新设备'}</span>
          </button>
        </div>

        {latestInvite ? (
          <div
            className="rounded-2xl p-4 flex flex-col sm:flex-row items-center gap-4"
            style={{ background: 'var(--ailora-surface-elevated)' }}
          >
            {qrDataUrl ? (
              <img
                src={qrDataUrl}
                alt={isEn ? 'Device pairing QR code' : '设备配对二维码'}
                className="w-36 h-36 rounded-xl bg-white p-1.5 shrink-0"
              />
            ) : null}
            <div className="min-w-0 flex-1 space-y-2 text-xs">
              <div className="font-medium">
                {isEn ? 'Scan on your phone or tablet' : '用手机或平板扫一扫即可配对'}
              </div>
              <div className="flex items-center gap-2">
                <input
                  readOnly
                  value={pairUrl}
                  className="flex-1 min-w-0 rounded-xl px-2.5 py-1.5 text-[11px] border-0"
                  style={{ background: 'var(--ailora-surface-paper)' }}
                />
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(pairUrl);
                    setCopiedUrl(true);
                    window.setTimeout(() => setCopiedUrl(false), 1800);
                  }}
                  className="rounded-xl px-2.5 py-1.5 text-[11px] border-0 cursor-pointer inline-flex items-center gap-1 shrink-0"
                  style={{
                    background: 'var(--ailora-surface-paper)',
                    color: 'var(--ailora-text-primary)',
                  }}
                >
                  {copiedUrl ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedUrl ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy' : '复制'}</span>
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <ul className="space-y-1.5 list-none p-0 m-0 text-xs">
          {devices.map((d) => {
            const isSelf = currentDeviceId === d.id;
            return (
              <li
                key={d.id}
                className="flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5"
                style={{ background: 'var(--ailora-surface-elevated)' }}
              >
                <div className="min-w-0">
                  <span className="font-medium">{d.name}</span>
                  <span className="ml-2 text-[11px]" style={{ color: 'var(--ailora-text-muted)' }}>
                    {d.platform}
                    {isSelf ? (isEn ? ' · Current' : ' · 本机') : ''}
                  </span>
                </div>
                {!isSelf && !d.revoked_at ? (
                  <button
                    type="button"
                    onClick={() =>
                      void onRevokeDevice(d.id).catch((err) =>
                        onNotify(formatLocalizedError(err, locale), 'error'),
                      )
                    }
                    className="rounded-lg px-2.5 py-1 text-[11px] border-0 cursor-pointer"
                    style={{
                      background: 'var(--ailora-surface-paper)',
                      color: 'var(--ailora-accent-danger)',
                    }}
                  >
                    {isEn ? 'Remove' : '移除'}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      {/* Selective .zip Backup & Dry-Run Restore */}
      <section
        className="rounded-2xl p-4 space-y-3"
        style={{ background: 'var(--ailora-surface-elevated)' }}
      >
        <div className="flex items-center gap-2 text-sm font-medium">
          <Archive size={15} />
          <span>{isEn ? 'Selective .zip Backup & Restore' : '选择性备份 (.zip) 与恢复'}</span>
        </div>
        <p className="text-xs leading-relaxed" style={{ color: 'var(--ailora-text-muted)' }}>
          {isEn
            ? 'Choose what to pack into a portable .zip archive. Saved secrets and keys are excluded cleanly.'
            : '勾上想打包带走的内容（大附件可按需跳过）。个人凭据与模型密钥明文永远不会随包导出。'}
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
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleScope(item.scope)}
                  />
                  <span className="truncate">{isEn ? item.en : item.zh}</span>
                </span>
                {stat ? (
                  <span
                    className="text-[11px] shrink-0 tabular-nums"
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
              background: 'var(--ailora-accent-ink)',
              color: 'var(--ailora-accent-seal-ink)',
            }}
          >
            {exporting ? <Loader2 size={13} className="animate-spin" /> : null}
            <span>{isEn ? 'Export .zip Backup' : '导出 .zip 备份包'}</span>
          </button>

          <input
            ref={restoreFileRef}
            type="file"
            accept=".zip,application/zip,.json,application/json"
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
                  background: 'var(--ailora-accent-ink)',
                  color: 'var(--ailora-accent-seal-ink)',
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
        <section
          className="rounded-2xl p-4 space-y-2.5"
          style={{
            background: 'var(--ailora-surface-elevated)',
            border: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-medium" style={{ color: 'var(--ailora-accent-danger)' }}>
                {isEn ? 'Reset to Fresh Start' : '重置为初见状态'}
              </div>
              <div className="text-xs mt-0.5" style={{ color: 'var(--ailora-text-muted)' }}>
                {isEn
                  ? 'Return to Day 0: clears chats, files, runs, memory, identity notes, apps, recycle bin, pending requests, and by default private credentials. Export a backup first.'
                  : '回到初次打开的状态：清空对话、文件、任务、记忆、手账、应用、回收站与未决请示；默认连同私密凭据一并清除。不可撤销，动手前记得先导出一份备份。'}
              </div>
            </div>
            <button
              type="button"
              ref={resetOpen ? resetCancelRef : undefined}
              onClick={() => setResetOpen((v) => !v)}
              className="rounded-xl px-3 py-1.5 text-xs border cursor-pointer shrink-0"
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
                  <input
                    type="checkbox"
                    checked={resetKeepModels}
                    onChange={(e) => setResetKeepModels(e.target.checked)}
                  />
                  <span>{isEn ? 'Keep model setup & keys' : '保留已配置好的模型与密钥'}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={resetKeepVault}
                    onChange={(e) => setResetKeepVault(e.target.checked)}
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

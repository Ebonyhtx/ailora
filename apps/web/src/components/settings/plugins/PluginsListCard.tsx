import { useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  AnimatedChevronRight as ChevronRight,
  AnimatedCircleCheck as CheckCircle,
  AnimatedBlocks as Plug,
  AnimatedShieldCheck as ShieldCheck,
  AnimatedTrash as Trash2,
  AnimatedBadgeAlert as WarningCircle,
} from '../../motion/icons/index.js';
import {
  Disclosure,
  DisclosureContent,
  DisclosureTrigger,
} from '../../motion-primitives/disclosure.js';
import { Select } from '../../ui/Select.js';
import { Switch } from '../../ui/Switch.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { formatLocalizedError } from '../../../lib/errors.js';
import { getSettingsCopy } from '../../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../../lib/copy/settings.js';
import type {
  LocaleCode,
  PluginAuditResult,
  PluginRecord,
  PluginStagePreview,
} from '../../../lib/types.js';

export interface PluginsListCardProps {
  readonly locale: LocaleCode;
  readonly plugins: readonly PluginRecord[];
  readonly onSelectDetail: (pluginName: string) => void;
  readonly onImportPlugin?:
    | ((input: {
        readonly source: 'url' | 'upload' | 'directory';
        readonly url?: string | undefined;
        readonly sha256?: string | undefined;
        readonly filename?: string | undefined;
        readonly archive_base64?: string | undefined;
        readonly directory_path?: string | undefined;
      }) => Promise<PluginStagePreview>)
    | undefined;
  readonly onConfirmPluginImport?:
    | ((
        ticketId: string,
        decision: 'confirm' | 'cancel',
      ) => Promise<{
        readonly ok: boolean;
        readonly cancelled: boolean;
        readonly plugin?: PluginRecord;
      }>)
    | undefined;
  readonly onTogglePlugin?: ((name: string, enabled: boolean) => Promise<void>) | undefined;
  readonly onDeletePlugin?: ((name: string) => Promise<void>) | undefined;
  readonly onAuditPlugins?: (() => Promise<PluginAuditResult>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

function readString(rec: Readonly<Record<string, unknown>>, key: string): string {
  const value = rec[key];
  return typeof value === 'string' ? value : '';
}

function readStringArray(rec: Readonly<Record<string, unknown>>, key: string): string[] {
  const value = rec[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function fileToBase64(file: File, readErrorMessage: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(readErrorMessage));
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.readAsDataURL(file);
  });
}

export function PluginsListCard({
  locale,
  plugins,
  onSelectDetail,
  onImportPlugin,
  onConfirmPluginImport,
  onTogglePlugin,
  onDeletePlugin,
  onAuditPlugins,
  onNotify,
}: PluginsListCardProps) {
  const copy = getSettingsCopy(locale);
  const [addOpen, setAddOpen] = useState(false);
  const [addMode, setAddMode] = useState<'url' | 'upload' | 'directory'>('url');
  const [urlInput, setUrlInput] = useState('');
  const [shaInput, setShaInput] = useState('');
  const [directoryInput, setDirectoryInput] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<PluginStagePreview | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [pendingToggle, setPendingToggle] = useState<{
    readonly name: string;
    readonly displayName: string;
    readonly enabled: boolean;
  } | null>(null);
  const [audit, setAudit] = useState<PluginAuditResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const userPlugins = useMemo(
    () => plugins.filter((plugin) => !plugin.built_in && plugin.source_type !== 'direct_mcp'),
    [plugins],
  );
  const builtinPlugins = useMemo(() => plugins.filter((plugin) => plugin.built_in), [plugins]);

  const statusLabel = (status: string): string => copy.settings.plugins.status[status] ?? status;
  const sourceLabel = (source: string): string => copy.settings.plugins.sources[source] ?? source;
  const componentTypeLabel = (type: string): string => {
    if (type === 'skill') return copy.settings.plugins.componentTypeSkill;
    if (type === 'mcp') return copy.settings.plugins.componentTypeExternalTool;
    if (type === 'unsupported') return copy.settings.plugins.componentTypeUnsupported;
    return type;
  };

  const runAction = async (fn: () => Promise<void>, okMessage?: string) => {
    setBusy(true);
    try {
      await fn();
      if (okMessage) onNotify(okMessage, 'info');
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onImportPlugin) return;
    setBusy(true);
    try {
      let result: PluginStagePreview;
      if (addMode === 'url') {
        if (!/^https:\/\//i.test(urlInput.trim())) {
          onNotify(copy.settings.plugins.invalidHttpsUrl, 'error');
          return;
        }
        if (!/^[a-f0-9]{64}$/.test(shaInput.trim())) {
          onNotify(copy.settings.plugins.invalidSha256, 'error');
          return;
        }
        result = await onImportPlugin({
          source: 'url',
          url: urlInput.trim(),
          sha256: shaInput.trim(),
        });
      } else if (addMode === 'upload') {
        if (!uploadFile) {
          onNotify(copy.settings.plugins.chooseArchiveFirst, 'error');
          return;
        }
        const archive_base64 = await fileToBase64(uploadFile, copy.errors.fileReadFailed);
        result = await onImportPlugin({
          source: 'upload',
          filename: uploadFile.name,
          archive_base64,
        });
      } else {
        if (!directoryInput.trim()) {
          onNotify(copy.settings.plugins.enterFolderFirst, 'error');
          return;
        }
        result = await onImportPlugin({
          source: 'directory',
          directory_path: directoryInput.trim(),
        });
      }
      setPreview(result);
      setAddOpen(false);
      setUrlInput('');
      setShaInput('');
      setDirectoryInput('');
      setUploadFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmPreview = async (decision: 'confirm' | 'cancel') => {
    if (!preview || !onConfirmPluginImport) return;
    setBusy(true);
    try {
      const res = await onConfirmPluginImport(preview.ticket_id, decision);
      setPreview(null);
      if (decision === 'confirm') {
        onNotify(
          res.cancelled
            ? copy.settings.plugins.previewCancelled
            : copy.settings.plugins.pluginInstalled,
          'info',
        );
        if (res.plugin?.name) onSelectDetail(res.plugin.name);
      } else {
        onNotify(copy.settings.plugins.importCancelled, 'info');
      }
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  const renderPreviewComponent = (comp: Readonly<Record<string, unknown>>, index: number) => {
    const tools = readStringArray(comp, 'allowed_tools');
    const egress = readStringArray(comp, 'egress_domains');
    return (
      <li
        key={`${readString(comp, 'component_key')}:${index}`}
        className="settings-plugin-component"
      >
        <div className="settings-list-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">
              {readString(comp, 'display_name') || readString(comp, 'component_key')}
              <span className="settings-plugin-tag">
                {componentTypeLabel(readString(comp, 'component_type'))}
              </span>
              <span className="settings-plugin-tag">{statusLabel(readString(comp, 'status'))}</span>
            </div>
            {tools.length > 0 ? (
              <div className="settings-row-desc">
                {copy.settings.plugins.toolsPrefix}
                {tools.join(', ')}
              </div>
            ) : null}
            {egress.length > 0 ? (
              <div className="settings-row-desc">
                {copy.settings.plugins.allowedSitesPrefix}
                {egress.join(', ')}
              </div>
            ) : null}
          </div>
        </div>
      </li>
    );
  };

  const pluginStatusBadge = (plugin: PluginRecord) => (
    <span className={`settings-plugin-status is-${plugin.status}`}>
      {statusLabel(plugin.status)}
    </span>
  );

  return (
    <>
      <section className="settings-card">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <h4 className="settings-card-title">{copy.settings.plugins.pluginsTitle}</h4>
            <p className="settings-card-desc">{copy.settings.plugins.pluginsDesc}</p>
          </div>
          <div className="settings-row-actions">
            {onAuditPlugins ? (
              <button
                type="button"
                className="settings-btn settings-btn-quiet settings-btn-small"
                disabled={busy}
                onClick={() =>
                  void runAction(async () => {
                    const result = await onAuditPlugins();
                    setAudit(result);
                    onNotify(
                      result.ok
                        ? copy.settings.plugins.auditHealthyToast
                        : copy.settings.plugins.auditAttentionToast,
                      result.ok ? 'info' : 'error',
                    );
                  })
                }
              >
                <ShieldCheck size={16} aria-hidden="true" />
                <span>{copy.settings.plugins.auditBtn}</span>
              </button>
            ) : null}
          </div>
        </div>

        {audit ? (
          <div className="settings-plugin-audit" role="status">
            <span>
              {formatSettingsCopy(copy.settings.plugins.auditSummaryTemplate, {
                plugins: audit.plugins,
                components: audit.components,
              })}
            </span>
            {audit.quarantined.length + audit.invalid.length + audit.unavailable.length > 0 ? (
              <span className="settings-plugin-error">
                {[
                  audit.quarantined.length > 0
                    ? `${copy.settings.plugins.quarantinedPrefix}${audit.quarantined.join(', ')}`
                    : '',
                  audit.invalid.length > 0
                    ? `${copy.settings.plugins.invalidPrefix}${audit.invalid.join(', ')}`
                    : '',
                  audit.unavailable.length > 0
                    ? `${copy.settings.plugins.unavailablePrefix}${audit.unavailable.join(', ')}`
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            ) : null}
          </div>
        ) : null}

        {preview ? (
          <div className="settings-plugin-preview" data-testid="plugin-import-preview">
            <div className="settings-row-title">
              <CheckCircle size={16} aria-hidden="true" />
              <span>
                {copy.settings.plugins.confirmImportPrefix}
                {preview.display_name || preview.plugin_name}
              </span>
            </div>
            <p className="settings-row-desc">
              {preview.description || preview.plugin_name} · v{preview.version} ·{' '}
              {sourceLabel(preview.source_type)}
              {preview.source_ref ? ` · ${preview.source_ref}` : ''}
            </p>
            <p className="settings-row-desc settings-row-desc-mono" title={preview.archive_sha256}>
              sha256 {preview.archive_sha256 ? `${preview.archive_sha256.slice(0, 16)}…` : '—'}
            </p>
            {preview.warnings.length > 0 ? (
              <p className="settings-row-desc settings-plugin-error">
                {preview.warnings.join(' · ')}
              </p>
            ) : null}
            {preview.components.length > 0 ? (
              <ul className="settings-list settings-plugin-components">
                {preview.components.map((comp, index) => renderPreviewComponent(comp, index))}
              </ul>
            ) : (
              <p className="settings-row-desc">{copy.settings.plugins.noComponentsInPackage}</p>
            )}
            <div className="settings-form-actions">
              <span />
              <div className="settings-form-buttons">
                <button
                  type="button"
                  className="settings-btn"
                  disabled={busy}
                  onClick={() => void handleConfirmPreview('cancel')}
                >
                  {copy.settings.plugins.cancelBtn}
                </button>
                <button
                  type="button"
                  className="settings-btn settings-btn-primary"
                  disabled={busy}
                  onClick={() => void handleConfirmPreview('confirm')}
                >
                  {busy
                    ? copy.settings.plugins.installingBtn
                    : copy.settings.plugins.installPluginBtn}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {onImportPlugin ? (
          <Disclosure className="settings-email-advanced" open={addOpen} onOpenChange={setAddOpen}>
            <DisclosureTrigger
              className="settings-email-advanced-toggle"
              data-testid="plugin-import-disclosure-trigger"
            >
              {({ open }) => (
                <>
                  <span className="settings-email-advanced-label">
                    {copy.settings.plugins.advancedImportToggle}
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
                <p className="settings-row-desc">{copy.settings.plugins.advancedImportHint}</p>
                <form
                  aria-busy={busy}
                  onSubmit={(e) => void handlePreviewImport(e)}
                  className="settings-form"
                  data-testid="plugin-import-form"
                >
                  <div className="settings-form-grid settings-form-grid-2">
                    <div className="settings-field">
                      <span>{copy.settings.plugins.sourceLabel}</span>
                      <Select
                        value={addMode}
                        onChange={(next) =>
                          setAddMode(next === 'upload' || next === 'directory' ? next : 'url')
                        }
                        ariaLabel={copy.settings.plugins.pluginSourceAria}
                        options={[
                          { value: 'url', label: copy.settings.plugins.sourceUrl },
                          { value: 'upload', label: copy.settings.plugins.sourceUpload },
                          { value: 'directory', label: copy.settings.plugins.sourceDirectory },
                        ]}
                      />
                    </div>
                    {addMode === 'url' ? (
                      <>
                        <label className="settings-field">
                          <span>{copy.settings.plugins.pinnedShaLabel}</span>
                          <input
                            type="text"
                            required
                            value={shaInput}
                            onChange={(e) => setShaInput(e.target.value)}
                            placeholder={copy.settings.plugins.pinnedShaPlaceholder}
                            aria-label={copy.settings.plugins.pluginShaAria}
                            className="ailora-field"
                          />
                        </label>
                        <label className="settings-field settings-field-wide">
                          <span>{copy.settings.plugins.archiveUrlLabel}</span>
                          <input
                            type="url"
                            required
                            value={urlInput}
                            onChange={(e) => setUrlInput(e.target.value)}
                            placeholder="https://example.com/plugin.zip"
                            aria-label={copy.settings.plugins.pluginArchiveUrlAria}
                            className="ailora-field"
                          />
                        </label>
                      </>
                    ) : null}
                    {addMode === 'upload' ? (
                      <label className="settings-field settings-field-wide">
                        <span>{copy.settings.plugins.pluginArchiveLabel}</span>
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".zip,application/zip"
                          required
                          onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                          aria-label={copy.settings.plugins.pluginArchiveFileAria}
                          className="ailora-field"
                        />
                      </label>
                    ) : null}
                    {addMode === 'directory' ? (
                      <label className="settings-field settings-field-wide">
                        <span>{copy.settings.plugins.folderPathLabel}</span>
                        <input
                          type="text"
                          required
                          value={directoryInput}
                          onChange={(e) => setDirectoryInput(e.target.value)}
                          placeholder={copy.settings.plugins.folderPathPlaceholder}
                          aria-label={copy.settings.plugins.pluginFolderPathAria}
                          className="ailora-field"
                        />
                      </label>
                    ) : null}
                  </div>
                  <p className="settings-footnote">{copy.settings.plugins.importFootnote}</p>
                  <div className="settings-form-actions settings-form-actions-end">
                    <button
                      type="submit"
                      disabled={busy}
                      className="settings-btn settings-btn-primary"
                    >
                      {busy
                        ? copy.settings.plugins.checkingBtn
                        : copy.settings.plugins.validatePreviewBtn}
                    </button>
                  </div>
                </form>
              </div>
            </DisclosureContent>
          </Disclosure>
        ) : null}

        {userPlugins.length === 0 ? (
          <div className="settings-empty">{copy.settings.plugins.pluginsEmpty}</div>
        ) : (
          <ul className="settings-list">
            {userPlugins.map((plugin) => (
              <li key={plugin.name} className="settings-plugin-item">
                <div className="settings-list-row settings-list-row-card">
                  <button
                    type="button"
                    onClick={() => onSelectDetail(plugin.name)}
                    className="settings-vault-main"
                  >
                    <span className="settings-vault-icon">
                      <Plug size={16} aria-hidden="true" />
                    </span>
                    <span className="settings-vault-copy">
                      <span className="settings-row-title">
                        {plugin.display_name} {pluginStatusBadge(plugin)}
                      </span>
                      <span className="settings-row-desc">
                        {plugin.description || plugin.name} · {sourceLabel(plugin.source_type)} ·{' '}
                        {formatSettingsCopy(copy.settings.plugins.componentCountTemplate, {
                          count: (plugin.components ?? []).length,
                        })}
                      </span>
                    </span>
                    <ChevronRight
                      size={16}
                      style={{ color: 'var(--ailora-text-muted)' }}
                      aria-hidden="true"
                    />
                  </button>
                  <div className="settings-row-actions">
                    {onTogglePlugin ? (
                      <Switch
                        checked={plugin.enabled}
                        disabled={busy}
                        ariaLabel={plugin.display_name}
                        onCheckedChange={(next) =>
                          setPendingToggle({
                            name: plugin.name,
                            displayName: plugin.display_name,
                            enabled: next,
                          })
                        }
                      />
                    ) : null}
                    {onDeletePlugin ? (
                      <button
                        type="button"
                        aria-label={copy.settings.plugins.removePluginAria}
                        onClick={() => setPendingDelete(plugin.name)}
                        className="settings-icon-btn"
                      >
                        <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {builtinPlugins.length > 0 ? (
        <section className="settings-card">
          <div className="settings-card-head">
            <div>
              <h4 className="settings-card-title">{copy.settings.plugins.builtinTitle}</h4>
              <p className="settings-card-desc">{copy.settings.plugins.builtinDesc}</p>
            </div>
          </div>
          <ul className="settings-list">
            {builtinPlugins.map((plugin) => (
              <li key={plugin.name} className="settings-plugin-item">
                <div className="settings-list-row settings-list-row-card">
                  <button
                    type="button"
                    onClick={() => onSelectDetail(plugin.name)}
                    className="settings-vault-main"
                  >
                    <span className="settings-vault-icon">
                      <Plug size={16} aria-hidden="true" />
                    </span>
                    <span className="settings-vault-copy">
                      <span className="settings-row-title">{plugin.display_name}</span>
                      <span className="settings-row-desc">
                        {formatSettingsCopy(copy.settings.plugins.readOnlyComponentCountTemplate, {
                          count: (plugin.components ?? []).length,
                        })}
                      </span>
                    </span>
                    <ChevronRight
                      size={16}
                      style={{ color: 'var(--ailora-text-muted)' }}
                      aria-hidden="true"
                    />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <ConfirmDialog
        open={pendingToggle !== null}
        title={
          pendingToggle?.enabled
            ? formatSettingsCopy(copy.settings.plugins.enablePluginTitleTemplate, {
                name: pendingToggle.displayName,
              })
            : formatSettingsCopy(copy.settings.plugins.disablePluginTitleTemplate, {
                name: pendingToggle?.displayName ?? copy.settings.plugins.pluginFallbackName,
              })
        }
        body={
          pendingToggle?.enabled
            ? copy.settings.plugins.enablePluginBody
            : copy.settings.plugins.disablePluginBody
        }
        confirmLabel={
          pendingToggle?.enabled
            ? copy.settings.plugins.confirmEnableBtn
            : copy.settings.plugins.confirmDisableBtn
        }
        cancelLabel={copy.settings.plugins.cancelBtn}
        onCancel={() => setPendingToggle(null)}
        onConfirm={() => {
          const target = pendingToggle;
          setPendingToggle(null);
          if (!target || !onTogglePlugin) return;
          void runAction(
            () => onTogglePlugin(target.name, target.enabled),
            target.enabled
              ? copy.settings.plugins.pluginEnabledToast
              : copy.settings.plugins.pluginDisabledToast,
          );
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={copy.settings.plugins.removePluginTitle}
        body={copy.settings.plugins.removePluginBody}
        confirmLabel={copy.settings.plugins.confirmRemoveBtn}
        cancelLabel={copy.settings.plugins.cancelBtn}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const name = pendingDelete;
          setPendingDelete(null);
          if (!name || !onDeletePlugin) return;
          void runAction(() => onDeletePlugin(name), copy.settings.plugins.pluginRemovedToast);
        }}
      />

      {audit && !audit.ok ? (
        <p className="settings-footnote settings-plugin-error" role="alert">
          <WarningCircle size={16} aria-hidden="true" /> {copy.settings.plugins.reviewAuditFindings}
        </p>
      ) : null}
    </>
  );
}

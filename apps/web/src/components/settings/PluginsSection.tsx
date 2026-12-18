import { useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CaretRight as ChevronRight,
  CheckCircle,
  Plug,
  Plus,
  ShieldCheck,
  Trash as Trash2,
  WarningCircle,
} from '@phosphor-icons/react';
import { Select } from '../ui/Select.js';
import { Switch } from '../ui/Switch.js';
import { ConfirmDialog } from '../ui/ConfirmDialog.js';
import { formatLocalizedError } from '../../lib/errors.js';
import { getSettingsCopy } from '../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../lib/copy/settings.js';
import type {
  LocaleCode,
  PluginAuditResult,
  PluginComponentRecord,
  PluginComponentType,
  PluginRecord,
  PluginStagePreview,
} from '../../lib/types.js';

export interface PluginsSectionProps {
  readonly locale: LocaleCode;
  readonly plugins?: readonly PluginRecord[] | undefined;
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
  readonly onPluginComponentAction?:
    | ((
        name: string,
        type: PluginComponentType,
        key: string,
        action: 'approve' | 'revoke' | 'enable' | 'disable',
      ) => Promise<void>)
    | undefined;
  readonly onPatchPluginComponent?:
    | ((
        name: string,
        key: string,
        patch: {
          readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
          readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
        },
      ) => Promise<void>)
    | undefined;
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

export function PluginsSection({
  locale,
  plugins = [],
  onImportPlugin,
  onConfirmPluginImport,
  onTogglePlugin,
  onDeletePlugin,
  onPluginComponentAction,
  onPatchPluginComponent,
  onAuditPlugins,
  onNotify,
}: PluginsSectionProps) {
  const copy = getSettingsCopy(locale);
  const [detailName, setDetailName] = useState<string | null>(null);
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
  const [pendingComponentAction, setPendingComponentAction] = useState<{
    readonly name: string;
    readonly displayName: string;
    readonly type: PluginComponentType;
    readonly key: string;
    readonly componentDisplay: string;
    readonly action: 'approve' | 'revoke' | 'enable' | 'disable';
  } | null>(null);
  const [pendingPatch, setPendingPatch] = useState<{
    readonly name: string;
    readonly componentKey: string;
    readonly componentDisplay: string;
    readonly patch: {
      readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
      readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
    };
    readonly label: string;
  } | null>(null);
  const [audit, setAudit] = useState<PluginAuditResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const userPlugins = useMemo(() => plugins.filter((plugin) => !plugin.built_in), [plugins]);
  const builtinPlugins = useMemo(() => plugins.filter((plugin) => plugin.built_in), [plugins]);
  const detail = detailName ? (plugins.find((plugin) => plugin.name === detailName) ?? null) : null;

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
        if (res.plugin?.name) setDetailName(res.plugin.name);
      } else {
        onNotify(copy.settings.plugins.importCancelled, 'info');
      }
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  const renderComponentActions = (plugin: PluginRecord, comp: PluginComponentRecord) => {
    const builtin = plugin.built_in === true;
    if (builtin) return null;
    const canApprove =
      comp.status !== 'invalid' &&
      comp.status !== 'unsupported' &&
      comp.status !== 'quarantined' &&
      comp.approval_state !== 'approved' &&
      !(comp.approval_state === 'not_required' && comp.status === 'ready');
    const canRevoke = comp.approval_state === 'approved' || comp.approval_state === 'pending';
    return (
      <div className="settings-row-actions">
        {onPluginComponentAction ? (
          <>
            {canApprove ? (
              <button
                type="button"
                className="settings-btn settings-btn-primary settings-btn-small"
                disabled={busy}
                onClick={() =>
                  setPendingComponentAction({
                    name: plugin.name,
                    displayName: plugin.display_name,
                    type: comp.component_type,
                    key: comp.component_key,
                    componentDisplay: comp.display_name,
                    action: 'approve',
                  })
                }
              >
                {copy.settings.plugins.approveBtn}
              </button>
            ) : null}
            {canRevoke ? (
              <button
                type="button"
                className="settings-btn settings-btn-quiet settings-btn-small"
                disabled={busy}
                onClick={() =>
                  setPendingComponentAction({
                    name: plugin.name,
                    displayName: plugin.display_name,
                    type: comp.component_type,
                    key: comp.component_key,
                    componentDisplay: comp.display_name,
                    action: 'revoke',
                  })
                }
              >
                {copy.settings.plugins.revokeBtn}
              </button>
            ) : null}
            {comp.status !== 'invalid' && comp.status !== 'unsupported' ? (
              <button
                type="button"
                className="settings-btn settings-btn-quiet settings-btn-small"
                disabled={busy || comp.status === 'quarantined'}
                onClick={() =>
                  setPendingComponentAction({
                    name: plugin.name,
                    displayName: plugin.display_name,
                    type: comp.component_type,
                    key: comp.component_key,
                    componentDisplay: comp.display_name,
                    action: comp.enabled ? 'disable' : 'enable',
                  })
                }
              >
                {comp.enabled ? copy.settings.plugins.disableBtn : copy.settings.plugins.enableBtn}
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    );
  };

  const renderComponentCard = (plugin: PluginRecord, comp: PluginComponentRecord) => {
    const config = comp.config;
    const transport = readString(config, 'transport');
    const isStdio = transport === 'stdio_sandbox' || transport === 'stdio';
    const url = readString(config, 'command_or_url') || readString(config, 'url');
    const command = readString(config, 'command');
    const policy = readString(config, 'elicitation_policy') || 'approval_gated';
    const risk = readString(config, 'default_risk_tier') || 'medium';
    return (
      <li
        key={`${comp.component_type}:${comp.component_key}`}
        className="settings-plugin-component"
      >
        <div className="settings-list-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">
              {comp.display_name}
              <span className="settings-plugin-tag">{componentTypeLabel(comp.component_type)}</span>
              <span className={`settings-plugin-status is-${comp.status}`}>
                {statusLabel(comp.status)}
              </span>
              {comp.approval_state !== 'not_required' ? (
                <span className="settings-plugin-tag">{statusLabel(comp.approval_state)}</span>
              ) : null}
            </div>
            <div className="settings-row-desc settings-row-desc-mono">
              {comp.component_key} · {comp.digest.slice(0, 12)}…
            </div>
            {comp.component_type === 'mcp' ? (
              <div className="settings-row-desc settings-row-desc-mono">
                {[transport, url || command].filter(Boolean).join(' · ')}
              </div>
            ) : null}
            {comp.allowed_tools.length > 0 ? (
              <div className="settings-row-desc">
                {copy.settings.plugins.toolsPrefix}
                {comp.allowed_tools.join(', ')}
              </div>
            ) : null}
            {comp.egress_domains.length > 0 ? (
              <div className="settings-row-desc">
                {copy.settings.plugins.allowedSitesPrefix}
                {comp.egress_domains.join(', ')}
              </div>
            ) : null}
            <div className="settings-row-desc" data-testid="plugin-component-usage">
              {formatSettingsCopy(copy.settings.plugins.usageTemplate, {
                used: comp.usage_count,
                ok: comp.success_count,
                failed: comp.failure_count,
              })}
              {comp.last_used_at
                ? formatSettingsCopy(copy.settings.plugins.lastUsedTemplate, {
                    date: new Date(comp.last_used_at).toLocaleDateString(locale),
                  })
                : ''}
            </div>
            {comp.quarantine_reason ? (
              <div className="settings-row-desc settings-plugin-error">
                {copy.settings.plugins.quarantinePrefix}
                {comp.quarantine_reason}
              </div>
            ) : null}
            {comp.component_type === 'mcp' &&
            plugin.built_in !== true &&
            onPatchPluginComponent &&
            comp.status !== 'invalid' &&
            comp.status !== 'unsupported' &&
            comp.status !== 'quarantined' ? (
              <div className="settings-plugin-policy">
                <span>{copy.settings.plugins.elicitationRequestsLabel}</span>
                {isStdio ? (
                  <>
                    <span className="settings-plugin-tag">
                      {copy.settings.plugins.unsupportedLabel}
                    </span>
                    <span className="settings-row-desc">
                      {copy.settings.plugins.stdioElicitationUnsupported}
                    </span>
                  </>
                ) : (
                  <Select
                    value={policy}
                    disabled={busy}
                    ariaLabel={copy.settings.plugins.elicitationPolicyAria}
                    onChange={(next) =>
                      setPendingPatch({
                        name: plugin.name,
                        componentKey: comp.component_key,
                        componentDisplay: comp.display_name,
                        patch: {
                          elicitation_policy: next === 'deny' ? 'deny' : 'approval_gated',
                        },
                        label: copy.settings.plugins.elicitationPolicyLabel,
                      })
                    }
                    options={[
                      {
                        value: 'approval_gated',
                        label: copy.settings.plugins.elicitationAskFirst,
                      },
                      { value: 'deny', label: copy.settings.plugins.elicitationDeny },
                    ]}
                  />
                )}
                <span>{copy.settings.plugins.riskLabel}</span>
                <Select
                  value={risk}
                  disabled={busy}
                  ariaLabel={copy.settings.plugins.defaultRiskAria}
                  onChange={(next) =>
                    setPendingPatch({
                      name: plugin.name,
                      componentKey: comp.component_key,
                      componentDisplay: comp.display_name,
                      patch: {
                        default_risk_tier: next === 'low' || next === 'high' ? next : 'medium',
                      },
                      label: copy.settings.plugins.defaultRiskLabel,
                    })
                  }
                  options={[
                    { value: 'low', label: copy.settings.plugins.riskLow },
                    { value: 'medium', label: copy.settings.plugins.riskMedium },
                    { value: 'high', label: copy.settings.plugins.riskHigh },
                  ]}
                />
              </div>
            ) : null}
          </div>
          {renderComponentActions(plugin, comp)}
        </div>
      </li>
    );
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

  if (detail) {
    return (
      <div className="settings-pane">
        <div className="settings-form-head">
          <button type="button" onClick={() => setDetailName(null)} className="settings-back-btn">
            <ArrowLeft size={16} aria-hidden="true" />
            <span>{copy.settings.plugins.backToPlugins}</span>
          </button>
          <span className="settings-form-name">{copy.settings.plugins.pluginDetailsTitle}</span>
        </div>
        <section className="settings-card">
          <div className="settings-card-head settings-card-head-row">
            <div>
              <h4 className="settings-card-title">
                {detail.display_name} {pluginStatusBadge(detail)}
              </h4>
              <p className="settings-card-desc">{detail.description || detail.name}</p>
              <p className="settings-row-desc settings-row-desc-mono">
                {detail.name} · v{detail.version} · {sourceLabel(detail.source_type)}
                {detail.source_ref ? ` · ${detail.source_ref}` : ''}
              </p>
              {detail.manifest_sha256 ? (
                <p
                  className="settings-row-desc settings-row-desc-mono"
                  title={detail.manifest_sha256}
                >
                  digest {detail.manifest_sha256.slice(0, 16)}…
                </p>
              ) : null}
            </div>
            {detail.built_in !== true && onTogglePlugin ? (
              <Switch
                checked={detail.enabled}
                disabled={busy}
                onCheckedChange={(next) =>
                  setPendingToggle({
                    name: detail.name,
                    displayName: detail.display_name,
                    enabled: next,
                  })
                }
                ariaLabel={detail.display_name}
              />
            ) : null}
          </div>
          {detail.built_in === true ? (
            <p className="settings-footnote">{copy.settings.plugins.builtinReadOnlyNote}</p>
          ) : null}
          {(detail.components ?? []).length === 0 ? (
            <div className="settings-empty">{copy.settings.plugins.noComponentsYet}</div>
          ) : (
            <ul className="settings-list settings-plugin-components">
              {(detail.components ?? []).map((comp) => renderComponentCard(detail, comp))}
            </ul>
          )}
          {detail.built_in !== true && onDeletePlugin ? (
            <div className="settings-form-actions">
              <button
                type="button"
                className="settings-link-danger"
                disabled={busy}
                onClick={() => setPendingDelete(detail.name)}
              >
                <Trash2 size={16} aria-hidden="true" className="ailora-sig sig-trash" />
                <span>{copy.settings.plugins.removePluginBtn}</span>
              </button>
            </div>
          ) : null}
        </section>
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
            void runAction(async () => {
              await onDeletePlugin(name);
              setDetailName(null);
            }, copy.settings.plugins.pluginRemovedToast);
          }}
        />
        <ConfirmDialog
          open={pendingComponentAction !== null}
          title={
            pendingComponentAction?.action === 'approve'
              ? formatSettingsCopy(copy.settings.plugins.approveComponentTitleTemplate, {
                  name: pendingComponentAction.componentDisplay,
                })
              : pendingComponentAction?.action === 'revoke'
                ? formatSettingsCopy(copy.settings.plugins.revokeComponentTitleTemplate, {
                    name: pendingComponentAction.componentDisplay,
                  })
                : pendingComponentAction?.action === 'disable'
                  ? formatSettingsCopy(copy.settings.plugins.disableComponentTitleTemplate, {
                      name: pendingComponentAction.componentDisplay,
                    })
                  : formatSettingsCopy(copy.settings.plugins.enableComponentTitleTemplate, {
                      name: pendingComponentAction?.componentDisplay ?? '',
                    })
          }
          body={
            pendingComponentAction?.action === 'approve'
              ? copy.settings.plugins.approveComponentBody
              : pendingComponentAction?.action === 'revoke'
                ? copy.settings.plugins.revokeComponentBody
                : pendingComponentAction?.action === 'disable'
                  ? copy.settings.plugins.disableComponentBody
                  : copy.settings.plugins.enableComponentBody
          }
          confirmLabel={
            pendingComponentAction?.action === 'approve'
              ? copy.settings.plugins.confirmApproveBtn
              : pendingComponentAction?.action === 'revoke'
                ? copy.settings.plugins.confirmRevokeBtn
                : pendingComponentAction?.action === 'disable'
                  ? copy.settings.plugins.confirmDisableBtn
                  : copy.settings.plugins.confirmEnableBtn
          }
          cancelLabel={copy.settings.plugins.cancelBtn}
          onCancel={() => setPendingComponentAction(null)}
          onConfirm={() => {
            const target = pendingComponentAction;
            setPendingComponentAction(null);
            if (!target || !onPluginComponentAction) return;
            void runAction(
              () => onPluginComponentAction(target.name, target.type, target.key, target.action),
              target.action === 'approve'
                ? copy.settings.plugins.componentApprovedToast
                : target.action === 'revoke'
                  ? copy.settings.plugins.componentRevokedToast
                  : target.action === 'disable'
                    ? copy.settings.plugins.componentDisabledToast
                    : copy.settings.plugins.componentEnabledToast,
            );
          }}
        />
        <ConfirmDialog
          open={pendingPatch !== null}
          title={copy.settings.plugins.changeToolSettingsTitle}
          body={copy.settings.plugins.changeToolSettingsBody}
          confirmLabel={copy.settings.plugins.confirmSaveBtn}
          cancelLabel={copy.settings.plugins.cancelBtn}
          onCancel={() => setPendingPatch(null)}
          onConfirm={() => {
            const target = pendingPatch;
            setPendingPatch(null);
            if (!target || !onPatchPluginComponent) return;
            void runAction(
              () => onPatchPluginComponent(target.name, target.componentKey, target.patch),
              copy.settings.plugins.policySavedToast,
            );
          }}
        />
      </div>
    );
  }

  return (
    <div className="settings-pane">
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
            {onImportPlugin ? (
              <button
                type="button"
                className="settings-btn settings-btn-primary"
                onClick={() => setAddOpen((v) => !v)}
              >
                <Plus size={16} aria-hidden="true" className="ailora-sig sig-plus" />
                <span>
                  {addOpen ? copy.settings.plugins.closeBtn : copy.settings.plugins.addPluginBtn}
                </span>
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

        {addOpen ? (
          <form
            aria-busy={busy}
            onSubmit={(e) => void handlePreviewImport(e)}
            className="settings-form settings-inline-form"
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
              <button type="submit" disabled={busy} className="settings-btn settings-btn-primary">
                {busy
                  ? copy.settings.plugins.checkingBtn
                  : copy.settings.plugins.validatePreviewBtn}
              </button>
            </div>
          </form>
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
                    onClick={() => setDetailName(plugin.name)}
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
                    onClick={() => setDetailName(plugin.name)}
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
    </div>
  );
}

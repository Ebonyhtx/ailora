import { useState } from 'react';
import {
  AnimatedArrowLeft as ArrowLeft,
  AnimatedTrash as Trash2,
} from '../../motion/icons/index.js';
import { Select } from '../../ui/Select.js';
import { Switch } from '../../ui/Switch.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { formatLocalizedError } from '../../../lib/errors.js';
import { getSettingsCopy } from '../../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../../lib/copy/settings.js';
import type {
  LocaleCode,
  PluginComponentRecord,
  PluginComponentType,
  PluginRecord,
} from '../../../lib/types.js';

export interface PluginDetailViewProps {
  readonly locale: LocaleCode;
  readonly detail: PluginRecord;
  readonly onBack: () => void;
  readonly onTogglePlugin?: ((name: string, enabled: boolean) => Promise<void>) | undefined;
  readonly onDeletePlugin?: ((name: string) => Promise<void>) | undefined;
  readonly onPluginComponentAction?:
    | ((
        name: string,
        type: PluginComponentType,
        key: string,
        action: 'approve' | 'revoke' | 'enable' | 'disable' | 'rollback' | 'restore',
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
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

function readString(rec: Readonly<Record<string, unknown>>, key: string): string {
  const value = rec[key];
  return typeof value === 'string' ? value : '';
}

export function PluginDetailView({
  locale,
  detail,
  onBack,
  onTogglePlugin,
  onDeletePlugin,
  onPluginComponentAction,
  onPatchPluginComponent,
  onNotify,
}: PluginDetailViewProps) {
  const copy = getSettingsCopy(locale);
  const [busy, setBusy] = useState(false);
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
    readonly action: 'approve' | 'revoke' | 'enable' | 'disable' | 'rollback' | 'restore';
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

  const renderComponentActions = (plugin: PluginRecord, comp: PluginComponentRecord) => {
    if (plugin.built_in === true || !onPluginComponentAction) return null;
    const canApprove =
      comp.status !== 'invalid' &&
      comp.status !== 'unsupported' &&
      comp.status !== 'quarantined' &&
      comp.approval_state !== 'approved' &&
      !(comp.approval_state === 'not_required' && comp.status === 'ready');
    const canRevoke = comp.approval_state === 'approved' || comp.approval_state === 'pending';
    const canRollback = comp.rollback_available === true;
    const canRestore =
      comp.status === 'quarantined' &&
      comp.quarantine_reason === 'consecutive_failures_3' &&
      comp.vetting_status !== 'untrusted_quarantined';
    return (
      <div className="settings-row-actions">
        {canRollback ? (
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
                action: 'rollback',
              })
            }
          >
            {copy.settings.plugins.rollbackBtn}
          </button>
        ) : null}
        {canRestore ? (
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
                action: 'restore',
              })
            }
          >
            {copy.settings.plugins.restoreBtn}
          </button>
        ) : null}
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
      </div>
    );
  };

  const renderComponentCard = (plugin: PluginRecord, comp: PluginComponentRecord) => {
    const config = comp.config;
    const transport = readString(config, 'transport');
    const isStdioSandbox = transport === 'stdio_sandbox';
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
            {(comp.consecutive_failures ?? 0) > 0 ? (
              <div className="settings-row-desc" data-testid="plugin-component-failures">
                {formatSettingsCopy(copy.settings.plugins.consecutiveFailuresTemplate, {
                  count: comp.consecutive_failures ?? 0,
                })}
              </div>
            ) : null}
            {comp.quarantine_reason ? (
              <div className="settings-row-desc settings-plugin-error">
                {copy.settings.plugins.quarantinePrefix}
                {comp.quarantine_reason === 'consecutive_failures_3'
                  ? copy.settings.plugins.quarantineConsecutiveFailures
                  : comp.quarantine_reason}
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
                {isStdioSandbox ? (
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

  return (
    <div className="settings-pane">
      <div className="settings-form-head">
        <button type="button" onClick={onBack} className="settings-back-btn">
          <ArrowLeft size={16} aria-hidden="true" />
          <span>{copy.settings.plugins.backToPlugins}</span>
        </button>
        <span className="settings-form-name">{copy.settings.plugins.pluginDetailsTitle}</span>
      </div>
      <section className="settings-card">
        <div className="settings-card-head settings-card-head-row">
          <div>
            <h4 className="settings-card-title">
              {detail.display_name}{' '}
              <span className={`settings-plugin-status is-${detail.status}`}>
                {statusLabel(detail.status)}
              </span>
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
            onBack();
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
              : pendingComponentAction?.action === 'rollback'
                ? formatSettingsCopy(copy.settings.plugins.rollbackComponentTitleTemplate, {
                    name: pendingComponentAction.componentDisplay,
                  })
                : pendingComponentAction?.action === 'restore'
                  ? formatSettingsCopy(copy.settings.plugins.restoreComponentTitleTemplate, {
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
              : pendingComponentAction?.action === 'rollback'
                ? copy.settings.plugins.rollbackComponentBody
                : pendingComponentAction?.action === 'restore'
                  ? copy.settings.plugins.restoreComponentBody
                  : pendingComponentAction?.action === 'disable'
                    ? copy.settings.plugins.disableComponentBody
                    : copy.settings.plugins.enableComponentBody
        }
        confirmLabel={
          pendingComponentAction?.action === 'approve'
            ? copy.settings.plugins.confirmApproveBtn
            : pendingComponentAction?.action === 'revoke'
              ? copy.settings.plugins.confirmRevokeBtn
              : pendingComponentAction?.action === 'rollback'
                ? copy.settings.plugins.confirmRollbackBtn
                : pendingComponentAction?.action === 'restore'
                  ? copy.settings.plugins.confirmRestoreBtn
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
                : target.action === 'rollback'
                  ? copy.settings.plugins.componentRolledBackToast
                  : target.action === 'restore'
                    ? copy.settings.plugins.componentRestoredToast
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

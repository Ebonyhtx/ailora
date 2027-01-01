import { useState } from 'react';
import {
  AnimatedChevronRight as ChevronRight,
  AnimatedBlocks as Plug,
  AnimatedShieldCheck as ShieldCheck,
  AnimatedTrash as Trash2,
  AnimatedBadgeAlert as WarningCircle,
} from '../../motion/icons/index.js';
import { Switch } from '../../ui/Switch.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { formatLocalizedError } from '../../../lib/errors.js';
import { getSettingsCopy } from '../../../lib/copy/settings-bundle.js';
import { formatSettingsCopy } from '../../../lib/copy/settings.js';
import type {
  LocaleCode,
  McpServerRecord,
  PluginAuditResult,
  PluginComponentType,
  PluginRecord,
} from '../../../lib/types.js';
import type { PatchDirectMcpInput } from './McpServersCard.js';

export interface UnifiedPluginEntry {
  readonly plugin: PluginRecord;
  readonly mcpServers: readonly McpServerRecord[];
  readonly directMcpOnly: boolean;
}

export interface PluginsListCardProps {
  readonly locale: LocaleCode;
  readonly entries: readonly UnifiedPluginEntry[];
  readonly onSelectDetail: (pluginName: string) => void;
  readonly onTogglePlugin?: ((name: string, enabled: boolean) => Promise<void>) | undefined;
  readonly onDeletePlugin?: ((name: string) => Promise<void>) | undefined;
  readonly onPatchMcpServer?:
    ((id: string, patch: PatchDirectMcpInput) => Promise<McpServerRecord>) | undefined;
  readonly onDeleteMcpServer?: ((id: string) => Promise<void>) | undefined;
  readonly onAuditPlugins?: (() => Promise<PluginAuditResult>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

const CAPABILITY_ORDER: readonly PluginComponentType[] = ['skill', 'mcp', 'agent', 'hook'];
const RAW_DIRECT_MCP_DESC_RE = /^Direct MCP server\s*\([^)]+\)$/i;

function formatPluginSubtitle(
  plugin: PluginRecord,
  sourceLabel: (source: string) => string,
  directMcpSourceLabel: string,
): string {
  const rawDesc = (plugin.description || '').trim();
  const isRawDirectDesc = RAW_DIRECT_MCP_DESC_RE.test(rawDesc);
  const cleanDesc = isRawDirectDesc ? '' : rawDesc;
  const source = sourceLabel(plugin.source_type);
  if (!cleanDesc) {
    return plugin.source_type === 'direct_mcp'
      ? directMcpSourceLabel
      : `${plugin.name} · ${source}`;
  }
  return `${cleanDesc} · ${source}`;
}

function getCapabilityTypes(entry: UnifiedPluginEntry): readonly PluginComponentType[] {
  const present = new Set<PluginComponentType>();
  for (const comp of entry.plugin.components ?? []) {
    if (
      comp.component_type === 'skill' ||
      comp.component_type === 'mcp' ||
      comp.component_type === 'agent' ||
      comp.component_type === 'hook'
    ) {
      present.add(comp.component_type);
    }
  }
  if (entry.mcpServers.length > 0 || entry.plugin.source_type === 'direct_mcp') {
    present.add('mcp');
  }
  return CAPABILITY_ORDER.filter((type) => present.has(type));
}

function hasHostCommandIsolatedHook(plugin: PluginRecord): boolean {
  if ((plugin.hook_isolation_notices ?? []).some((n) => n.host_command_disabled)) return true;
  return (plugin.components ?? []).some(
    (comp) =>
      comp.component_type === 'hook' &&
      (comp.host_command_disabled === true ||
        comp.hook_isolation_status === 'host_command_disabled' ||
        comp.config['host_command_disabled'] === true),
  );
}

export function PluginsListCard({
  locale,
  entries,
  onSelectDetail,
  onTogglePlugin,
  onDeletePlugin,
  onPatchMcpServer,
  onDeleteMcpServer,
  onAuditPlugins,
  onNotify,
}: PluginsListCardProps) {
  const copy = getSettingsCopy(locale);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<UnifiedPluginEntry | null>(null);
  const [pendingToggle, setPendingToggle] = useState<{
    readonly entry: UnifiedPluginEntry;
    readonly enabled: boolean;
  } | null>(null);
  const [audit, setAudit] = useState<PluginAuditResult | null>(null);

  const statusLabel = (status: string): string => copy.settings.plugins.status[status] ?? status;
  const sourceLabel = (source: string): string => copy.settings.plugins.sources[source] ?? source;
  const capabilityLabel = (type: PluginComponentType): string => {
    if (type === 'skill') return copy.settings.plugins.componentTypeSkill;
    if (type === 'mcp') return copy.settings.plugins.componentTypeMcp;
    if (type === 'agent') return copy.settings.plugins.componentTypeAgent;
    if (type === 'hook') return copy.settings.plugins.componentTypeHook;
    return copy.settings.plugins.componentTypeUnsupported;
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

  return (
    <>
      <section className="settings-card" data-testid="unified-plugins-card">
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

        {entries.length === 0 ? (
          <div className="settings-empty" data-testid="plugins-empty-state">
            {copy.settings.plugins.pluginsEmpty}
          </div>
        ) : (
          <ul className="settings-list" data-testid="unified-plugins-list">
            {entries.map((entry) => {
              const { plugin, mcpServers, directMcpOnly } = entry;
              const capabilities = getCapabilityTypes(entry);
              const isolatedHooks = hasHostCommandIsolatedHook(plugin);
              const activeMcpError = mcpServers.find((srv) => srv.runtime_status?.last_error)
                ?.runtime_status?.last_error;
              const effectiveStatus = activeMcpError ? 'error' : plugin.status;
              const canToggle = directMcpOnly
                ? Boolean(onPatchMcpServer && mcpServers[0])
                : Boolean(onTogglePlugin);
              const canDelete = directMcpOnly
                ? Boolean(onDeleteMcpServer && mcpServers[0])
                : Boolean(onDeletePlugin);

              return (
                <li
                  key={plugin.name}
                  className="settings-plugin-item"
                  data-testid={`plugin-item-${plugin.name}`}
                >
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
                          <span>{plugin.display_name}</span>
                          {capabilities.map((cap) => (
                            <span key={cap} className="settings-plugin-tag">
                              {capabilityLabel(cap)}
                            </span>
                          ))}
                          {isolatedHooks ? (
                            <span className="settings-plugin-tag">
                              {copy.settings.plugins.hookIsolatedBadge}
                            </span>
                          ) : null}
                          <span className={`settings-plugin-status is-${effectiveStatus}`}>
                            {statusLabel(effectiveStatus)}
                          </span>
                        </span>
                        <span className="settings-row-desc">
                          {formatPluginSubtitle(
                            plugin,
                            sourceLabel,
                            copy.settings.plugins.sources['direct_mcp'] ??
                              sourceLabel('direct_mcp'),
                          )}
                        </span>
                        {activeMcpError ? (
                          <span className="settings-row-desc settings-plugin-error">
                            {activeMcpError}
                          </span>
                        ) : null}
                      </span>
                      <ChevronRight
                        size={16}
                        style={{ color: 'var(--ailora-text-muted)' }}
                        aria-hidden="true"
                      />
                    </button>
                    <div className="settings-row-actions">
                      {canToggle ? (
                        <Switch
                          checked={plugin.enabled}
                          disabled={busy}
                          ariaLabel={plugin.display_name}
                          onCheckedChange={(next) => setPendingToggle({ entry, enabled: next })}
                        />
                      ) : null}
                      {canDelete ? (
                        <button
                          type="button"
                          aria-label={`${copy.settings.plugins.removePluginAria} ${plugin.display_name}`}
                          disabled={busy}
                          onClick={() => setPendingDelete(entry)}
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
        )}
      </section>

      <ConfirmDialog
        open={pendingToggle !== null}
        title={
          pendingToggle?.enabled
            ? formatSettingsCopy(copy.settings.plugins.enablePluginTitleTemplate, {
                name: pendingToggle.entry.plugin.display_name,
              })
            : formatSettingsCopy(copy.settings.plugins.disablePluginTitleTemplate, {
                name:
                  pendingToggle?.entry.plugin.display_name ??
                  copy.settings.plugins.pluginFallbackName,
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
          if (!target) return;
          const { entry, enabled } = target;
          const primaryMcp = entry.mcpServers[0];
          if (entry.directMcpOnly && primaryMcp && onPatchMcpServer) {
            const needsApproval =
              primaryMcp.approval_state !== undefined && primaryMcp.approval_state !== 'approved';
            void runAction(
              () =>
                onPatchMcpServer(primaryMcp.id, {
                  enabled,
                  ...(enabled && needsApproval ? { confirmed: true } : {}),
                }).then(() => undefined),
              enabled
                ? copy.settings.plugins.pluginEnabledToast
                : copy.settings.plugins.pluginDisabledToast,
            );
            return;
          }
          if (!onTogglePlugin) return;
          void runAction(
            () => onTogglePlugin(entry.plugin.name, enabled),
            enabled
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
          const target = pendingDelete;
          setPendingDelete(null);
          if (!target) return;
          const primaryMcp = target.mcpServers[0];
          if (target.directMcpOnly && primaryMcp && onDeleteMcpServer) {
            void runAction(
              () => onDeleteMcpServer(primaryMcp.id),
              copy.settings.plugins.pluginRemovedToast,
            );
            return;
          }
          if (!onDeletePlugin) return;
          void runAction(
            () => onDeletePlugin(target.plugin.name),
            copy.settings.plugins.pluginRemovedToast,
          );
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

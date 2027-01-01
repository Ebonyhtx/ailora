import { useState } from 'react';
import {
  AnimatedArrowLeft as ArrowLeft,
  AnimatedPlay as Play,
  AnimatedRefreshCw as RefreshCw,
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
  McpInspectPayload,
  McpServerRecord,
  McpToolOverride,
  PluginComponentRecord,
  PluginComponentType,
  PluginHookIsolationNotice,
  PluginRecord,
} from '../../../lib/types.js';
import type { PatchDirectMcpInput } from './McpServersCard.js';

export interface PluginDetailViewProps {
  readonly locale: LocaleCode;
  readonly detail: PluginRecord;
  readonly mcpServers?: readonly McpServerRecord[] | undefined;
  readonly directMcpOnly?: boolean | undefined;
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
  readonly onPatchMcpServer?:
    ((id: string, patch: PatchDirectMcpInput) => Promise<McpServerRecord>) | undefined;
  readonly onDeleteMcpServer?: ((id: string) => Promise<void>) | undefined;
  readonly onTestMcpServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onReconnectMcpServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

function readString(rec: Readonly<Record<string, unknown>>, key: string): string {
  const value = rec[key];
  return typeof value === 'string' ? value : '';
}

function isHookHostCommandBlocked(comp: PluginComponentRecord): boolean {
  if (comp.component_type !== 'hook') return false;
  return (
    comp.host_command_disabled === true ||
    comp.hook_isolation_status === 'host_command_disabled' ||
    comp.hook_isolation_status === 'unsupported_disabled' ||
    comp.config['host_command_disabled'] === true ||
    comp.config['hook_isolation_status'] === 'host_command_disabled' ||
    comp.config['hook_isolation_status'] === 'unsupported_disabled'
  );
}

function collectHookIsolationNotices(
  detail: PluginRecord,
  fallbackNotice: string,
): readonly PluginHookIsolationNotice[] {
  const seen = new Set<string>();
  const notices: PluginHookIsolationNotice[] = [];
  for (const item of detail.hook_isolation_notices ?? []) {
    if (seen.has(item.hook_key)) continue;
    seen.add(item.hook_key);
    notices.push(item);
  }
  for (const comp of detail.components ?? []) {
    if (comp.component_type !== 'hook') continue;
    const blocked = isHookHostCommandBlocked(comp);
    const noticeText =
      comp.isolation_notice ||
      readString(comp.config, 'isolation_notice') ||
      (blocked ? fallbackNotice : '');
    if (!noticeText || seen.has(comp.component_key)) continue;
    seen.add(comp.component_key);
    notices.push({
      hook_key: comp.component_key,
      display_name: comp.display_name,
      status:
        comp.hook_isolation_status ?? (blocked ? 'host_command_disabled' : 'declarative_allowed'),
      host_command_disabled: blocked,
      isolation_notice: noticeText,
    });
  }
  return notices;
}

export function PluginDetailView({
  locale,
  detail,
  mcpServers = [],
  directMcpOnly = false,
  onBack,
  onTogglePlugin,
  onDeletePlugin,
  onPluginComponentAction,
  onPatchPluginComponent,
  onPatchMcpServer,
  onDeleteMcpServer,
  onTestMcpServer,
  onReconnectMcpServer,
  onNotify,
}: PluginDetailViewProps) {
  const copy = getSettingsCopy(locale);
  const mcpCopy = copy.settings.plugins.mcp;
  const [busy, setBusy] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, McpInspectPayload>>({});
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
    readonly directMcpServerId?: string | undefined;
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
    if (type === 'mcp') return copy.settings.plugins.componentTypeMcp;
    if (type === 'agent') return copy.settings.plugins.componentTypeAgent;
    if (type === 'hook') return copy.settings.plugins.componentTypeHook;
    if (type === 'unsupported') return copy.settings.plugins.componentTypeUnsupported;
    return type;
  };

  const hookNotices = collectHookIsolationNotices(
    detail,
    copy.settings.plugins.hookIsolationDefaultNotice,
  );
  const primaryDirectMcp = mcpServers[0];

  const findMatchedMcpServer = (comp: PluginComponentRecord): McpServerRecord | undefined => {
    if (comp.component_type !== 'mcp') return undefined;
    const cfgId = readString(comp.config, 'id');
    return (
      mcpServers.find(
        (srv) =>
          (srv.plugin_name === detail.name && srv.component_key === comp.component_key) ||
          (cfgId !== '' && srv.id === cfgId) ||
          srv.id === comp.component_key,
      ) ?? (mcpServers.length === 1 ? mcpServers[0] : undefined)
    );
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

  const handleTestMcp = async (srv: McpServerRecord, reconnect = false) => {
    const fn = reconnect ? (onReconnectMcpServer ?? onTestMcpServer) : onTestMcpServer;
    if (!fn) return;
    setTestingId(srv.id);
    try {
      const result = await fn(srv.id);
      setTestResults((prev) => ({ ...prev, [srv.id]: result }));
      onNotify(
        formatSettingsCopy(mcpCopy.testOkToastTemplate, {
          count: result.tools.length,
          ms: result.latency_ms ?? 0,
        }),
        'info',
      );
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setTestingId(null);
    }
  };

  const handleToolOverrideChange = async (
    srv: McpServerRecord,
    toolName: string,
    patch: Partial<McpToolOverride>,
  ) => {
    if (!onPatchMcpServer) return;
    const current = srv.tool_overrides?.[toolName] ?? {
      risk_tier: srv.default_risk_tier ?? 'medium',
      disabled: false,
    };
    const nextOverrides: Record<string, McpToolOverride> = {
      ...(srv.tool_overrides ?? {}),
      [toolName]: {
        risk_tier: patch.risk_tier ?? current.risk_tier,
        disabled: patch.disabled ?? current.disabled,
      },
    };
    setBusy(true);
    try {
      await onPatchMcpServer(srv.id, { tool_overrides: nextOverrides });
      onNotify(mcpCopy.updatedToast, 'info');
    } catch (err) {
      onNotify(formatLocalizedError(err, locale), 'error');
    } finally {
      setBusy(false);
    }
  };

  const renderComponentActions = (
    plugin: PluginRecord,
    comp: PluginComponentRecord,
    matchedMcp?: McpServerRecord,
  ) => {
    if (plugin.built_in === true) return null;
    // Fail-closed: host-command hooks can NEVER be approved or enabled in the UI.
    if (isHookHostCommandBlocked(comp)) return null;
    if (directMcpOnly) {
      if (!matchedMcp || !onPatchMcpServer) return null;
      const needsConfirm =
        matchedMcp.approval_state !== undefined && matchedMcp.approval_state !== 'approved';
      return (
        <div className="settings-row-actions">
          {needsConfirm ? (
            <button
              type="button"
              className="settings-btn settings-btn-primary settings-btn-small"
              disabled={busy}
              onClick={() =>
                setPendingComponentAction({
                  name: plugin.name,
                  displayName: plugin.display_name,
                  type: 'mcp',
                  key: comp.component_key,
                  componentDisplay: comp.display_name,
                  action: 'approve',
                  directMcpServerId: matchedMcp.id,
                })
              }
            >
              {copy.settings.plugins.approveBtn}
            </button>
          ) : null}
        </div>
      );
    }
    if (!onPluginComponentAction) return null;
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
    const hookBlocked = isHookHostCommandBlocked(comp);
    const hookNoticeText =
      comp.isolation_notice ||
      readString(config, 'isolation_notice') ||
      (hookBlocked ? copy.settings.plugins.hookIsolationDefaultNotice : '');
    const matchedMcp = findMatchedMcpServer(comp);
    const mcpState = matchedMcp?.runtime_status?.state;
    const mcpNeedsApproval =
      matchedMcp?.approval_state !== undefined && matchedMcp.approval_state !== 'approved';
    const isTestingMcp = matchedMcp ? testingId === matchedMcp.id : false;
    const mcpTestResult = matchedMcp ? testResults[matchedMcp.id] : undefined;

    return (
      <li
        key={`${comp.component_type}:${comp.component_key}`}
        className="settings-plugin-component"
        data-testid={`plugin-component-${comp.component_type}-${comp.component_key}`}
      >
        <div className="settings-list-row">
          <div className="settings-row-copy">
            <div className="settings-row-title">
              {comp.display_name}
              <span className="settings-plugin-tag">{componentTypeLabel(comp.component_type)}</span>
              {hookBlocked ? (
                <span className="settings-plugin-status is-disabled">
                  {copy.settings.plugins.hookHostCommandDisabledTag}
                </span>
              ) : (
                <span className={`settings-plugin-status is-${comp.status}`}>
                  {statusLabel(comp.status)}
                </span>
              )}
              {!hookBlocked && comp.approval_state !== 'not_required' ? (
                <span className="settings-plugin-tag">{statusLabel(comp.approval_state)}</span>
              ) : null}
              {mcpState ? (
                <span className={`settings-plugin-status is-${mcpState}`}>
                  {mcpCopy.statusLabels[mcpState] ?? mcpState}
                </span>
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
            {matchedMcp?.runtime_status?.last_error ? (
              <div className="settings-row-desc settings-plugin-error">
                {matchedMcp.runtime_status.last_error}
              </div>
            ) : null}
            {comp.component_type === 'agent' ? (
              <div className="settings-row-desc">{copy.settings.plugins.agentDepthNotice}</div>
            ) : null}
            {hookNoticeText ? (
              <div
                className="settings-row-desc settings-plugin-error"
                data-testid={`hook-isolation-notice-${comp.component_key}`}
              >
                {hookNoticeText}
              </div>
            ) : null}
            {comp.egress_domains.length > 0 ? (
              <div className="settings-row-desc">
                {copy.settings.plugins.allowedSitesPrefix}
                {comp.egress_domains.join(', ')}
              </div>
            ) : null}
            {!hookBlocked ? (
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
            ) : null}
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
            {matchedMcp && (onTestMcpServer || onReconnectMcpServer) ? (
              <div className="settings-row-actions">
                {onTestMcpServer ? (
                  <button
                    type="button"
                    className="settings-btn settings-btn-quiet settings-btn-small"
                    disabled={busy || isTestingMcp || !matchedMcp.enabled || mcpNeedsApproval}
                    onClick={() => void handleTestMcp(matchedMcp, false)}
                  >
                    <Play size={14} aria-hidden="true" />
                    <span>{isTestingMcp ? mcpCopy.testingBtn : mcpCopy.testBtn}</span>
                  </button>
                ) : null}
                {matchedMcp.transport === 'stdio' && (onReconnectMcpServer || onTestMcpServer) ? (
                  <button
                    type="button"
                    className="settings-btn settings-btn-quiet settings-btn-small"
                    disabled={busy || isTestingMcp || !matchedMcp.enabled || mcpNeedsApproval}
                    onClick={() => void handleTestMcp(matchedMcp, true)}
                  >
                    <RefreshCw size={14} aria-hidden="true" />
                    <span>{mcpCopy.reconnectBtn}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
            {comp.component_type === 'mcp' &&
            plugin.built_in !== true &&
            !directMcpOnly &&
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
          {renderComponentActions(plugin, comp, matchedMcp)}
        </div>
        {matchedMcp && mcpTestResult ? (
          <div
            className="settings-mcp-tools-panel"
            data-testid={`mcp-tools-panel-${matchedMcp.id}`}
          >
            <div className="settings-row-desc">
              {formatSettingsCopy(mcpCopy.toolListSummaryTemplate, {
                count: mcpTestResult.tools.length,
                ms: mcpTestResult.latency_ms ?? 0,
              })}
            </div>
            {mcpTestResult.tools.length > 0 ? (
              <ul className="settings-mcp-tools-list">
                {mcpTestResult.tools.map((toolItem) => {
                  const override = matchedMcp.tool_overrides?.[toolItem.name];
                  const currentRisk: 'low' | 'medium' | 'high' =
                    override?.risk_tier ??
                    (toolItem.risk_tier === 'low' || toolItem.risk_tier === 'high'
                      ? toolItem.risk_tier
                      : 'medium');
                  const isEnabled = !(override?.disabled ?? toolItem.disabled ?? false);
                  return (
                    <li key={toolItem.name} className="settings-mcp-tool-row">
                      <div className="settings-row-copy">
                        <div className="settings-row-title settings-row-desc-mono">
                          {toolItem.name}
                          {toolItem.read_only_hint ? (
                            <span className="settings-plugin-tag">{mcpCopy.toolReadOnlyTag}</span>
                          ) : null}
                          {toolItem.destructive_hint ? (
                            <span className="settings-plugin-status is-error">
                              {mcpCopy.toolDestructiveTag}
                            </span>
                          ) : null}
                        </div>
                        {toolItem.description ? (
                          <div className="settings-row-desc">{toolItem.description}</div>
                        ) : null}
                      </div>
                      {onPatchMcpServer ? (
                        <div className="settings-mcp-tool-controls">
                          <Select
                            value={currentRisk}
                            disabled={busy}
                            ariaLabel={formatSettingsCopy(mcpCopy.toolPolicyAriaTemplate, {
                              tool: toolItem.name,
                            })}
                            onChange={(next) =>
                              void handleToolOverrideChange(matchedMcp, toolItem.name, {
                                risk_tier: next === 'low' || next === 'high' ? next : 'medium',
                              })
                            }
                            options={[
                              { value: 'low', label: mcpCopy.toolPolicyLow },
                              { value: 'medium', label: mcpCopy.toolPolicyMedium },
                              { value: 'high', label: mcpCopy.toolPolicyHigh },
                            ]}
                          />
                          <Switch
                            checked={isEnabled}
                            disabled={busy}
                            ariaLabel={formatSettingsCopy(mcpCopy.toolEnableAriaTemplate, {
                              tool: toolItem.name,
                            })}
                            onCheckedChange={(next) =>
                              void handleToolOverrideChange(matchedMcp, toolItem.name, {
                                disabled: !next,
                              })
                            }
                          />
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        ) : null}
      </li>
    );
  };

  const canToggleTop = directMcpOnly
    ? Boolean(onPatchMcpServer && primaryDirectMcp)
    : detail.built_in !== true && Boolean(onTogglePlugin);
  const canDeleteTop = directMcpOnly
    ? Boolean(onDeleteMcpServer && primaryDirectMcp)
    : detail.built_in !== true && Boolean(onDeletePlugin);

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
            <p className="settings-card-desc">
              {/^Direct MCP server\s*\([^)]+\)$/i.test((detail.description || '').trim())
                ? sourceLabel('direct_mcp')
                : detail.description || detail.name}
            </p>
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
          {canToggleTop ? (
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
        {hookNotices.length > 0 ? (
          <div
            className="settings-plugin-audit"
            role="note"
            data-testid="plugin-hook-isolation-notice"
          >
            <div className="settings-row-title settings-plugin-error">
              {copy.settings.plugins.hookIsolationTitle}
            </div>
            <ul className="settings-list">
              {hookNotices.map((notice) => (
                <li key={notice.hook_key} className="settings-row-desc">
                  <strong>{notice.display_name}</strong>: {notice.isolation_notice}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {(detail.components ?? []).length === 0 ? (
          <div className="settings-empty">{copy.settings.plugins.noComponentsYet}</div>
        ) : (
          <ul className="settings-list settings-plugin-components">
            {(detail.components ?? []).map((comp) => renderComponentCard(detail, comp))}
          </ul>
        )}
        {canDeleteTop ? (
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
          if (!target) return;
          if (directMcpOnly && primaryDirectMcp && onPatchMcpServer) {
            const needsApproval =
              primaryDirectMcp.approval_state !== undefined &&
              primaryDirectMcp.approval_state !== 'approved';
            void runAction(
              () =>
                onPatchMcpServer(primaryDirectMcp.id, {
                  enabled: target.enabled,
                  ...(target.enabled && needsApproval ? { confirmed: true } : {}),
                }).then(() => undefined),
              target.enabled
                ? copy.settings.plugins.pluginEnabledToast
                : copy.settings.plugins.pluginDisabledToast,
            );
            return;
          }
          if (!onTogglePlugin) return;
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
          if (!name) return;
          if (directMcpOnly && primaryDirectMcp && onDeleteMcpServer) {
            void runAction(async () => {
              await onDeleteMcpServer(primaryDirectMcp.id);
              onBack();
            }, copy.settings.plugins.pluginRemovedToast);
            return;
          }
          if (!onDeletePlugin) return;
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
          if (!target) return;
          if (target.directMcpServerId && onPatchMcpServer) {
            void runAction(
              () =>
                onPatchMcpServer(target.directMcpServerId!, {
                  enabled: true,
                  confirmed: true,
                }).then(() => undefined),
              copy.settings.plugins.componentApprovedToast,
            );
            return;
          }
          if (!onPluginComponentAction) return;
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

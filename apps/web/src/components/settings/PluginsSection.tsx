import { useMemo, useState } from 'react';
import type {
  LocaleCode,
  McpInspectPayload,
  McpServerRecord,
  PluginApprovalState,
  PluginAuditResult,
  PluginComponentType,
  PluginRecord,
  PluginSourceType,
  PluginStagePreview,
} from '../../lib/types.js';
import type { CreateDirectMcpInput, PatchDirectMcpInput } from './plugins/McpServersCard.js';
import { PluginDetailView } from './plugins/PluginDetailView.js';
import { PluginsListCard, type UnifiedPluginEntry } from './plugins/PluginsListCard.js';

export type { CreateDirectMcpInput, PatchDirectMcpInput };

export interface PluginsSectionProps {
  readonly locale: LocaleCode;
  readonly plugins?: readonly PluginRecord[] | undefined;
  readonly mcpServers?: readonly McpServerRecord[] | undefined;
  readonly onCreateMcpServer?:
    ((input: CreateDirectMcpInput) => Promise<McpServerRecord>) | undefined;
  readonly onPatchMcpServer?:
    ((id: string, patch: PatchDirectMcpInput) => Promise<McpServerRecord>) | undefined;
  readonly onDeleteMcpServer?: ((id: string) => Promise<void>) | undefined;
  readonly onTestMcpServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
  readonly onReconnectMcpServer?: ((id: string) => Promise<McpInspectPayload>) | undefined;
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
  readonly onAuditPlugins?: (() => Promise<PluginAuditResult>) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'error') => void;
}

function synthesizeDirectMcpPlugin(srv: McpServerRecord): PluginRecord {
  const needsApproval = srv.approval_state !== undefined && srv.approval_state !== 'approved';
  const runtimeError = srv.runtime_status?.state === 'error';
  const status = needsApproval
    ? 'needs_approval'
    : runtimeError
      ? 'error'
      : srv.enabled
        ? 'ready'
        : 'disabled';
  const componentStatus = needsApproval ? 'needs_approval' : srv.enabled ? 'ready' : 'disabled';
  const approvalState: PluginApprovalState =
    srv.approval_state === 'pending' ||
    srv.approval_state === 'approved' ||
    srv.approval_state === 'revoked' ||
    srv.approval_state === 'not_required'
      ? srv.approval_state
      : 'approved';
  const sourceType: PluginSourceType =
    srv.source_type === 'url' ||
    srv.source_type === 'upload' ||
    srv.source_type === 'directory' ||
    srv.source_type === 'git' ||
    srv.source_type === 'conversation' ||
    srv.source_type === 'direct_mcp' ||
    srv.source_type === 'legacy-mcp' ||
    srv.source_type === 'legacy-skill' ||
    srv.source_type === 'legacy'
      ? srv.source_type
      : 'direct_mcp';
  const commandSummary = [srv.endpoint_or_cmd, ...(srv.args ?? [])].filter(Boolean).join(' ');
  return {
    name: srv.plugin_name || `direct-mcp:${srv.id}`,
    display_name: srv.name,
    description: commandSummary || srv.name,
    version: '1.0.0',
    source_type: sourceType,
    source_ref: srv.endpoint_or_cmd,
    manifest_sha256: srv.manifest_sha256,
    enabled: srv.enabled,
    status,
    installed_at: srv.created_at,
    updated_at: srv.updated_at,
    built_in: false,
    components: [
      {
        plugin_name: srv.plugin_name || `direct-mcp:${srv.id}`,
        component_type: 'mcp',
        component_key: srv.component_key || srv.id,
        source_path: 'direct:mcp',
        display_name: srv.name,
        digest: srv.manifest_sha256,
        enabled: srv.enabled,
        status: componentStatus,
        config: {
          id: srv.id,
          transport: srv.transport,
          command_or_url: srv.endpoint_or_cmd,
          ...(srv.args ? { args: srv.args } : {}),
          ...(srv.default_risk_tier ? { default_risk_tier: srv.default_risk_tier } : {}),
          ...(srv.elicitation_policy ? { elicitation_policy: srv.elicitation_policy } : {}),
        },
        allowed_tools: [],
        egress_domains: srv.allowlist ?? [],
        approval_state: approvalState,
        usage_count: 0,
        success_count: 0,
        failure_count: 0,
        score: 0,
        created_at: srv.created_at,
        updated_at: srv.updated_at,
      },
    ],
  };
}

export function PluginsSection({
  locale,
  plugins = [],
  mcpServers = [],
  onPatchMcpServer,
  onDeleteMcpServer,
  onTestMcpServer,
  onReconnectMcpServer,
  onTogglePlugin,
  onDeletePlugin,
  onPluginComponentAction,
  onPatchPluginComponent,
  onAuditPlugins,
  onNotify,
}: PluginsSectionProps) {
  const [detailName, setDetailName] = useState<string | null>(null);

  const unifiedEntries = useMemo<readonly UnifiedPluginEntry[]>(() => {
    const entries: UnifiedPluginEntry[] = [];
    const matchedMcpIds = new Set<string>();
    const visiblePlugins = plugins.filter(
      (plugin) => plugin.built_in !== true && plugin.name !== 'ailora-builtin',
    );

    for (const plugin of visiblePlugins) {
      const matchedServers = mcpServers.filter((srv) => srv.plugin_name === plugin.name);
      for (const srv of matchedServers) matchedMcpIds.add(srv.id);
      entries.push({
        plugin,
        mcpServers: matchedServers,
        directMcpOnly: false,
      });
    }

    for (const srv of mcpServers) {
      if (matchedMcpIds.has(srv.id)) continue;
      entries.push({
        plugin: synthesizeDirectMcpPlugin(srv),
        mcpServers: [srv],
        directMcpOnly: true,
      });
    }

    return entries;
  }, [plugins, mcpServers]);

  const detailEntry = detailName
    ? (unifiedEntries.find((entry) => entry.plugin.name === detailName) ?? null)
    : null;

  if (detailEntry) {
    return (
      <PluginDetailView
        locale={locale}
        detail={detailEntry.plugin}
        mcpServers={detailEntry.mcpServers}
        directMcpOnly={detailEntry.directMcpOnly}
        onBack={() => setDetailName(null)}
        onTogglePlugin={onTogglePlugin}
        onDeletePlugin={onDeletePlugin}
        onPluginComponentAction={onPluginComponentAction}
        onPatchPluginComponent={onPatchPluginComponent}
        onPatchMcpServer={onPatchMcpServer}
        onDeleteMcpServer={onDeleteMcpServer}
        onTestMcpServer={onTestMcpServer}
        onReconnectMcpServer={onReconnectMcpServer}
        onNotify={onNotify}
      />
    );
  }

  return (
    <div className="settings-pane">
      <PluginsListCard
        locale={locale}
        entries={unifiedEntries}
        onSelectDetail={(name) => setDetailName(name)}
        onTogglePlugin={onTogglePlugin}
        onDeletePlugin={onDeletePlugin}
        onPatchMcpServer={onPatchMcpServer}
        onDeleteMcpServer={onDeleteMcpServer}
        onAuditPlugins={onAuditPlugins}
        onNotify={onNotify}
      />
    </div>
  );
}

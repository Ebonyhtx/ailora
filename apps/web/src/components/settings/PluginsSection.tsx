import { useState } from 'react';
import type {
  LocaleCode,
  McpInspectPayload,
  McpServerRecord,
  PluginAuditResult,
  PluginComponentType,
  PluginRecord,
  PluginStagePreview,
} from '../../lib/types.js';
import {
  McpServersCard,
  type CreateDirectMcpInput,
  type PatchDirectMcpInput,
} from './plugins/McpServersCard.js';
import { PluginDetailView } from './plugins/PluginDetailView.js';
import { PluginsListCard } from './plugins/PluginsListCard.js';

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

export function PluginsSection({
  locale,
  plugins = [],
  mcpServers,
  onCreateMcpServer,
  onPatchMcpServer,
  onDeleteMcpServer,
  onTestMcpServer,
  onReconnectMcpServer,
  onImportPlugin,
  onConfirmPluginImport,
  onTogglePlugin,
  onDeletePlugin,
  onPluginComponentAction,
  onPatchPluginComponent,
  onAuditPlugins,
  onNotify,
}: PluginsSectionProps) {
  const [detailName, setDetailName] = useState<string | null>(null);
  const detail = detailName ? (plugins.find((plugin) => plugin.name === detailName) ?? null) : null;

  if (detail) {
    return (
      <PluginDetailView
        locale={locale}
        detail={detail}
        onBack={() => setDetailName(null)}
        onTogglePlugin={onTogglePlugin}
        onDeletePlugin={onDeletePlugin}
        onPluginComponentAction={onPluginComponentAction}
        onPatchPluginComponent={onPatchPluginComponent}
        onNotify={onNotify}
      />
    );
  }

  return (
    <div className="settings-pane">
      {mcpServers !== undefined || onCreateMcpServer !== undefined ? (
        <McpServersCard
          locale={locale}
          servers={mcpServers ?? []}
          onCreateServer={onCreateMcpServer}
          onPatchServer={onPatchMcpServer}
          onApprovePluginMcp={
            onPluginComponentAction
              ? (pluginName, componentKey) =>
                  onPluginComponentAction(pluginName, 'mcp', componentKey, 'approve')
              : undefined
          }
          onDeleteServer={onDeleteMcpServer}
          onTestServer={onTestMcpServer}
          onReconnectServer={onReconnectMcpServer}
          onNotify={onNotify}
        />
      ) : null}

      <PluginsListCard
        locale={locale}
        plugins={plugins}
        onSelectDetail={(name) => setDetailName(name)}
        onImportPlugin={onImportPlugin}
        onConfirmPluginImport={onConfirmPluginImport}
        onTogglePlugin={onTogglePlugin}
        onDeletePlugin={onDeletePlugin}
        onAuditPlugins={onAuditPlugins}
        onNotify={onNotify}
      />
    </div>
  );
}

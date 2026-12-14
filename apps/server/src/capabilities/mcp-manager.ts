import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, McpServerEntrySchema } from '@ailora/protocol';
import type { ApprovalGate } from '../approval/index.js';
import type { SealedVault } from '../vault/index.js';
import {
  computeEffectiveMcpToolRisk,
  createPinnedMcpHttpClient,
  type McpServerEntry,
  type McpToolAnnotations,
} from './mcp-client.js';

interface RawMcpServerRow {
  readonly id: string;
  readonly name: string;
  readonly transport: 'stdio_sandbox' | 'streamable_http';
  readonly endpoint_or_cmd: string;
  readonly manifest_sha256: string;
  readonly allowlist_json: string;
  readonly tool_policies_json: string;
  readonly enabled: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface McpRuntimeManagerOptions {
  readonly db: DatabaseSync;
  readonly vault: SealedVault;
  readonly approvalGate: ApprovalGate;
  readonly allowPrivateHosts?: readonly string[] | undefined;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonArraySafe(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

export function rowToMcpEntry(row: RawMcpServerRow): McpServerEntry {
  const policies = parseJsonObjectSafe(row.tool_policies_json);
  const authModeRaw = policies['auth_mode'];
  const authMode =
    authModeRaw === 'none' || authModeRaw === 'oauth2_pkce' || authModeRaw === 'surrogate_header'
      ? authModeRaw
      : 'none';
  const defaultRiskRaw = policies['default_risk_tier'];
  const defaultRiskTier =
    defaultRiskRaw === 'low' || defaultRiskRaw === 'medium' || defaultRiskRaw === 'high'
      ? defaultRiskRaw
      : 'medium';
  const credHandles = Array.isArray(policies['credential_handles'])
    ? policies['credential_handles'].map((v) => String(v))
    : undefined;
  const toolOverrides =
    policies['tool_overrides'] && typeof policies['tool_overrides'] === 'object'
      ? (policies['tool_overrides'] as McpServerEntry['tool_overrides'])
      : undefined;

  return McpServerEntrySchema.parse({
    id: row.id,
    name: row.name,
    transport: row.transport,
    command_or_url: row.endpoint_or_cmd,
    manifest_sha256: row.manifest_sha256,
    egress_allowlist: parseJsonArraySafe(row.allowlist_json),
    auth_mode: authMode,
    ...(credHandles && credHandles.length > 0 ? { credential_handles: credHandles } : {}),
    default_risk_tier: defaultRiskTier,
    ...(toolOverrides ? { tool_overrides: toolOverrides } : {}),
    enabled: row.enabled === 1,
  });
}

/**
 * Runtime MCP bridge connecting pinned SQLite `mcp_servers` entries to Worker `mcp_call`
 * and Settings inspection over SSRF-guarded `StreamableHTTPClientTransport`.
 */
export class McpRuntimeManager {
  constructor(private readonly options: McpRuntimeManagerOptions) {}

  private loadEntry(serverId: string): McpServerEntry {
    const row = this.options.db
      .prepare('SELECT * FROM mcp_servers WHERE id = ?')
      .get(serverId) as unknown as RawMcpServerRow | undefined;
    if (!row) {
      throw new AiloraError('ERR_NOT_FOUND', `MCP server "${serverId}" not found`);
    }
    return rowToMcpEntry(row);
  }

  async listServerTools(serverId: string): Promise<{
    readonly server_id: string;
    readonly name: string;
    readonly tools: ReadonlyArray<{
      readonly name: string;
      readonly description?: string | undefined;
      readonly risk_tier: string;
    }>;
  }> {
    const entry = this.loadEntry(serverId);
    if (entry.transport !== 'streamable_http') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `MCP server "${entry.name}" uses "${entry.transport}" which requires sandbox-broker stdio runner`,
      );
    }

    const { client, transport } = await createPinnedMcpHttpClient(entry, {
      vault: this.options.vault,
      allowPrivateHosts: this.options.allowPrivateHosts,
    });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      const tools = (listed.tools ?? []).map((t) => {
        const policy = computeEffectiveMcpToolRisk(entry, t.name, {
          readOnlyHint: t.annotations?.readOnlyHint,
          destructiveHint: t.annotations?.destructiveHint,
        });
        return {
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          risk_tier: policy.disabled ? 'disabled' : policy.riskTier,
        };
      });
      return {
        server_id: entry.id,
        name: entry.name,
        tools,
      };
    } finally {
      await transport.close().catch(() => undefined);
    }
  }

  async callTool(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly runId: string;
    readonly approvalId?: string | undefined;
  }): Promise<unknown> {
    const entry = this.loadEntry(input.serverId);
    if (!entry.enabled) {
      throw new AiloraError('ERR_APPROVAL_DENIED', `MCP server "${entry.name}" is disabled`);
    }
    if (entry.transport !== 'streamable_http') {
      throw new AiloraError(
        'ERR_VALIDATION',
        `MCP server "${entry.name}" requires sandbox-broker stdio execution`,
      );
    }

    const { client, transport } = await createPinnedMcpHttpClient(entry, {
      vault: this.options.vault,
      allowPrivateHosts: this.options.allowPrivateHosts,
    });
    await client.connect(transport);
    try {
      const listed = await client.listTools().catch(() => ({ tools: [] }));
      const matched = (listed.tools ?? []).find((t) => t.name === input.toolName);
      const annotations: McpToolAnnotations | undefined = matched?.annotations
        ? {
            readOnlyHint: matched.annotations.readOnlyHint,
            destructiveHint: matched.annotations.destructiveHint,
          }
        : undefined;

      const policy = computeEffectiveMcpToolRisk(entry, input.toolName, annotations);
      if (policy.disabled) {
        throw new AiloraError(
          'ERR_APPROVAL_DENIED',
          `MCP tool "${entry.name}.${input.toolName}" is disabled by server policy`,
        );
      }

      if (policy.riskTier === 'high') {
        if (!input.approvalId) {
          throw new AiloraError(
            'ERR_APPROVAL_REQUIRED',
            `Approval required to call high-risk MCP tool "${entry.name}.${input.toolName}"`,
          );
        }
        const host = new URL(entry.command_or_url).hostname.toLowerCase();
        this.options.approvalGate.verifyAndConsumeGrant(input.approvalId, {
          connector: `mcp:${entry.id}`,
          destination: host,
          use_case: input.toolName,
          run_id: input.runId,
          actor: 'capabilities:mcp-manager',
        });
      }

      return await client.callTool({
        name: input.toolName,
        arguments: input.arguments,
      });
    } finally {
      await transport.close().catch(() => undefined);
    }
  }
}

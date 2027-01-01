import { randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import {
  AiloraError,
  McpToolInputSchema,
  TOOL_REGISTRY,
  wrapUntrustedExternalContent,
  wrapUntrustedToolResult,
} from '@ailora/protocol';
import { PluginService } from '../../db/plugin-store.js';
import type { WorkerApprovalRequest, WorkerMcpBridge } from '../adapter.js';
import type { WorkerToolsContext } from './context.js';

function isLiveMcpComponentPinnedAndActive(resolvedSrv: {
  readonly plugin: { readonly enabled: number };
  readonly row: {
    readonly enabled: number;
    readonly approval_state: string;
    readonly approved_digest: string | null;
    readonly digest: string;
    readonly status: string;
  };
}): boolean {
  return (
    resolvedSrv.plugin.enabled === 1 &&
    resolvedSrv.row.enabled === 1 &&
    resolvedSrv.row.approval_state === 'approved' &&
    typeof resolvedSrv.row.approved_digest === 'string' &&
    resolvedSrv.row.approved_digest.length > 0 &&
    resolvedSrv.row.approved_digest === resolvedSrv.row.digest &&
    resolvedSrv.row.status === 'ready'
  );
}

interface ExtendedWorkerMcpBridge extends WorkerMcpBridge {
  callTool(input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments: Record<string, unknown>;
    readonly runId: string;
    readonly threadId?: string | undefined;
    readonly approvalId?: string | undefined;
    readonly routineId?: string | undefined;
    readonly permissionMode?: 'auto' | 'ask' | undefined;
    readonly originChannel?: string | undefined;
    readonly readOnlyOnly?: boolean | undefined;
  }): Promise<unknown>;
  listServerTools?(
    serverId: string,
    options?: {
      readonly forceRefresh?: boolean | undefined;
      readonly readOnlyOnly?: boolean | undefined;
    },
  ): Promise<{
    readonly server_id: string;
    readonly name: string;
    readonly tools: ReadonlyArray<{
      readonly name: string;
      readonly description?: string | undefined;
      readonly risk_tier: string;
      readonly disabled?: boolean | undefined;
      readonly read_only_hint?: boolean | undefined;
      readonly destructive_hint?: boolean | undefined;
      readonly input_schema?: Record<string, unknown> | undefined;
    }>;
  }>;
}

export interface CreateMcpToolsOptions {
  readonly readOnlyOnly?: boolean | undefined;
}

export function createMcpTools(
  toolsCtx: WorkerToolsContext,
  options: CreateMcpToolsOptions = {},
): ToolSet {
  const {
    spec,
    ctx,
    toolIdemKey,
    cachedIdempotentResult,
    rememberIdempotentResult,
    startStep,
    endStep,
    handleSpendOrCheckpointError,
    suspendForApproval,
    policyDenialFromCaught,
  } = toolsCtx;

  const readOnlyOnly =
    options.readOnlyOnly === true ||
    spec.metadata?.['read_only'] === true ||
    spec.metadata?.['template'] === 'research';
  const mcpBridge = ctx.mcpManager as ExtendedWorkerMcpBridge | undefined;
  const resolveMcpSnapshotRunId = (): string =>
    spec.metadata?.['caller_role'] === 'main' || spec.runId.startsWith('main_')
      ? `main_mcp_pin_${randomUUID()}`
      : spec.runId;

  const listSingleServer = async (serverName: string) => {
    const pluginService = new PluginService(ctx.db, ctx.dataDir);
    const resolvedSrv = pluginService.lookupMcpComponent({
      serverId: serverName,
      serverName,
    });
    if (!resolvedSrv) {
      return { ok: false, error: `Enabled MCP server "${serverName}" not found.` };
    }
    if (
      !isLiveMcpComponentPinnedAndActive(resolvedSrv) ||
      !pluginService.isRunMcpComponentActive(
        resolveMcpSnapshotRunId(),
        resolvedSrv.ref,
        resolvedSrv.row.digest,
        `${resolvedSrv.row.updated_at}:${resolvedSrv.plugin.updated_at}`,
      )
    ) {
      return {
        ok: false,
        error_code: 'ERR_POLICY_DENIED',
        reason_code: 'mcp_component_not_pinned',
        error: `MCP server "${serverName}" is not enabled and approved for this run. Start a new run after enabling or approving plugin components.`,
      };
    }
    const srv = {
      id: resolvedSrv.entryId,
      name: String(resolvedSrv.config['name'] ?? resolvedSrv.row.display_name ?? serverName),
    };
    const isInboundEmailOrigin =
      ctx.originChannel === 'inbound_email' ||
      spec.metadata?.['origin_channel'] === 'inbound_email';
    if (isInboundEmailOrigin) {
      return {
        ok: false,
        error_code: 'ERR_POLICY_DENIED',
        error:
          'Inbound email runs cannot initiate unconfirmed MCP tool discovery probes or spawn MCP processes.',
      };
    }
    if (!mcpBridge?.listServerTools) {
      return { ok: false, error: 'MCP manager runtime is not attached in this worker.' };
    }
    try {
      const listed = await mcpBridge.listServerTools(
        resolvedSrv.ref,
        readOnlyOnly ? { readOnlyOnly: true } : undefined,
      );
      const filteredTools = readOnlyOnly
        ? listed.tools.filter(
            (t) => t.disabled !== true && t.read_only_hint === true && t.destructive_hint !== true,
          )
        : listed.tools;
      return {
        ok: true,
        server_id: listed.server_id,
        name: wrapUntrustedExternalContent(`mcp://${srv.id}#server-name`, listed.name, {
          maxContentChars: 300,
        }),
        tools: filteredTools.map((toolEntry) => ({
          name: wrapUntrustedExternalContent(
            `mcp://${srv.id}/${toolEntry.name}#name`,
            toolEntry.name,
            { maxContentChars: 200 },
          ),
          risk_tier: toolEntry.risk_tier,
          ...(toolEntry.read_only_hint !== undefined
            ? { read_only_hint: toolEntry.read_only_hint }
            : {}),
          ...(toolEntry.destructive_hint !== undefined
            ? { destructive_hint: toolEntry.destructive_hint }
            : {}),
          ...(toolEntry.description !== undefined
            ? {
                description: wrapUntrustedExternalContent(
                  `mcp://${srv.id}/${toolEntry.name}#description`,
                  toolEntry.description,
                  { maxContentChars: 1200 },
                ),
              }
            : {}),
          ...(toolEntry.input_schema !== undefined
            ? {
                input_schema: wrapUntrustedToolResult(
                  `mcp://${srv.id}/${toolEntry.name}#schema`,
                  toolEntry.input_schema,
                  { maxContentChars: 4000 },
                ),
              }
            : {}),
        })),
      };
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
        const approvalRequest = err.details?.['approval_request'];
        if (approvalRequest && typeof approvalRequest === 'object') {
          return suspendForApproval(approvalRequest as WorkerApprovalRequest);
        }
      }
      const policyDenial = policyDenialFromCaught('mcp', err, { server_name: serverName });
      if (policyDenial) {
        return {
          ...policyDenial,
          error: wrapUntrustedToolResult(
            `mcp://${srv.id}/list#error`,
            String(
              policyDenial['error'] ?? (err instanceof Error ? err.message : 'MCP list failed'),
            ),
            { maxContentChars: 2000 },
          ),
        };
      }
      return {
        ok: false,
        error: wrapUntrustedToolResult(
          `mcp://${srv.id}/list#error`,
          err instanceof Error ? err.message : 'MCP list failed',
          { maxContentChars: 2000 },
        ),
      };
    }
  };

  const callSingleTool = async (input: {
    readonly server_name: string;
    readonly tool_name: string;
    readonly args: Record<string, unknown>;
    readonly approval_id?: string | undefined;
    readonly idempotency_key?: string | undefined;
    readonly toolLabel: 'mcp';
  }) => {
    const { server_name, tool_name, args, approval_id, idempotency_key, toolLabel } = input;
    const pluginService = new PluginService(ctx.db, ctx.dataDir);
    const resolvedSrv = pluginService.lookupMcpComponent({
      serverId: server_name,
      serverName: server_name,
    });
    if (!resolvedSrv) {
      return { ok: false, error: `Enabled MCP server "${server_name}" not found.` };
    }
    if (
      !isLiveMcpComponentPinnedAndActive(resolvedSrv) ||
      !pluginService.isRunMcpComponentActive(
        resolveMcpSnapshotRunId(),
        resolvedSrv.ref,
        resolvedSrv.row.digest,
        `${resolvedSrv.row.updated_at}:${resolvedSrv.plugin.updated_at}`,
      )
    ) {
      return {
        ok: false,
        error_code: 'ERR_POLICY_DENIED',
        reason_code: 'mcp_component_not_pinned',
        error: `MCP server "${server_name}" is not enabled and approved for this run. Start a new run after enabling or approving plugin components.`,
      };
    }
    const srv = {
      id: resolvedSrv.entryId,
      name: String(resolvedSrv.config['name'] ?? resolvedSrv.row.display_name ?? server_name),
    };
    if (!mcpBridge) {
      return { ok: false, error: 'MCP manager runtime is not attached in this worker.' };
    }
    if (readOnlyOnly && mcpBridge.listServerTools) {
      try {
        const listed = await mcpBridge.listServerTools(resolvedSrv.ref);
        const match = listed.tools.find((t) => t.name === tool_name);
        if (
          !match ||
          match.disabled === true ||
          match.read_only_hint !== true ||
          match.destructive_hint === true
        ) {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            reason_code: 'research_mcp_read_only_required',
            error: `Research subagent strictly permits MCP tools declaring readOnlyHint=true and destructiveHint!=true; denied "${resolvedSrv.ref}/${tool_name}".`,
          };
        }
      } catch (err) {
        if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
          const approvalRequest = err.details?.['approval_request'];
          if (approvalRequest && typeof approvalRequest === 'object') {
            return suspendForApproval(approvalRequest as WorkerApprovalRequest);
          }
        }
        const policyDenial = policyDenialFromCaught(toolLabel, err, {
          server_name,
          tool_name,
        });
        if (policyDenial) {
          return {
            ...policyDenial,
            error: wrapUntrustedToolResult(
              `mcp://${srv.id}/${tool_name}#error`,
              String(
                policyDenial['error'] ??
                  (err instanceof Error ? err.message : 'MCP read-only verification failed'),
              ),
              { maxContentChars: 2000 },
            ),
          };
        }
        return {
          ok: false,
          error: wrapUntrustedToolResult(
            `mcp://${srv.id}/${tool_name}#error`,
            err instanceof Error ? err.message : 'MCP read-only verification failed',
            { maxContentChars: 2000 },
          ),
        };
      }
    }
    const idemKey = toolIdemKey(toolLabel, idempotency_key, {
      server_name,
      tool_name,
      args,
    });
    const replayed = cachedIdempotentResult(idemKey);
    if (replayed) return replayed;
    const sid = startStep(
      `正在调用 ${server_name}.${tool_name}`,
      'worker.mcp_call',
      `调用工具：${server_name}.${tool_name}`,
    );
    try {
      const effectiveOriginChannel =
        ctx.originChannel ??
        (typeof spec.metadata?.['origin_channel'] === 'string'
          ? spec.metadata['origin_channel']
          : undefined);
      const out = await mcpBridge.callTool({
        serverId: resolvedSrv.ref,
        toolName: tool_name,
        arguments: args,
        runId: spec.runId,
        threadId: spec.threadId,
        ...(approval_id ? { approvalId: approval_id } : {}),
        ...(ctx.routineId ? { routineId: ctx.routineId } : {}),
        ...(ctx.permissionMode ? { permissionMode: ctx.permissionMode } : {}),
        ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
        ...(readOnlyOnly ? { readOnlyOnly: true } : {}),
      });
      endStep(
        sid,
        `调用 ${server_name}.${tool_name}`,
        'worker.mcp_call',
        true,
        `已完成 \`${server_name}.${tool_name}\` 调用。`,
        { server_name, tool_name },
        { server_name, tool_name },
      );
      const result = {
        ok: true,
        result: wrapUntrustedToolResult(`mcp://${srv.id}/${tool_name}`, out),
      };
      rememberIdempotentResult(idemKey, toolLabel, result);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'MCP call failed';
      const spendSuspended = handleSpendOrCheckpointError(err);
      const approvalRequest =
        err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED'
          ? err.details?.['approval_request']
          : undefined;
      endStep(
        sid,
        `调用 ${server_name}.${tool_name}`,
        'worker.mcp_call',
        false,
        spendSuspended || approvalRequest
          ? '等待你确认后继续调用外部工具'
          : '调用异常，未返回可用结果。',
        { server_name, tool_name },
        { server_name, tool_name },
      );
      if (spendSuspended) return spendSuspended;
      if (approvalRequest && typeof approvalRequest === 'object') {
        return suspendForApproval(approvalRequest as WorkerApprovalRequest);
      }
      const reason =
        err instanceof AiloraError && typeof err.details?.['reason'] === 'string'
          ? err.details['reason']
          : undefined;
      if (reason === 'elicitation_retry_unsupported') {
        return {
          ok: false,
          error: wrapUntrustedToolResult(`mcp://${srv.id}/${tool_name}#error`, msg, {
            maxContentChars: 2000,
          }),
          elicitation_retry_unsupported: true,
          reason: 'elicitation_retry_unsupported',
        };
      }
      if (reason === 'elicitation_unsupported_transport') {
        return {
          ok: false,
          error: wrapUntrustedToolResult(`mcp://${srv.id}/${tool_name}#error`, msg, {
            maxContentChars: 2000,
          }),
          elicitation_unsupported_transport: true,
          reason: 'elicitation_unsupported_transport',
        };
      }
      const policyDenial = policyDenialFromCaught(toolLabel, err, {
        server_name,
        tool_name,
      });
      if (policyDenial) {
        return {
          ...policyDenial,
          error: wrapUntrustedToolResult(
            `mcp://${srv.id}/${tool_name}#error`,
            String(policyDenial['error'] ?? msg),
            { maxContentChars: 2000 },
          ),
        };
      }
      return {
        ok: false,
        error: wrapUntrustedToolResult(`mcp://${srv.id}/${tool_name}#error`, msg, {
          maxContentChars: 2000,
        }),
      };
    }
  };

  return {
    mcp: tool({
      description:
        TOOL_REGISTRY['mcp']?.description ??
        'List or call pinned MCP server tools (action=list|call; server, tool, args).',
      inputSchema: McpToolInputSchema,
      execute: async (input) => {
        if (input.action === 'list') {
          if (input.server) {
            return listSingleServer(input.server);
          }
          const isInboundEmailOrigin =
            ctx.originChannel === 'inbound_email' ||
            spec.metadata?.['origin_channel'] === 'inbound_email';
          if (isInboundEmailOrigin) {
            return {
              ok: false,
              error_code: 'ERR_POLICY_DENIED',
              error:
                'Inbound email runs cannot initiate unconfirmed MCP tool discovery probes or spawn MCP processes.',
            };
          }
          const pluginService = new PluginService(ctx.db, ctx.dataDir);
          const rows = ctx.db
            .prepare(
              `SELECT c.plugin_name, c.component_key, c.display_name, c.config_json
               FROM plugin_components c JOIN plugins p ON p.name = c.plugin_name
               WHERE c.component_type = 'mcp'
                 AND p.enabled = 1 AND c.enabled = 1
                 AND c.status = 'ready'
                 AND c.approval_state = 'approved'
                 AND c.approved_digest IS NOT NULL
                 AND c.approved_digest = c.digest
               ORDER BY p.name ASC, c.component_key ASC`,
            )
            .all() as Array<{
            plugin_name: string;
            component_key: string;
            display_name: string;
            config_json: string;
          }>;
          const servers: Record<string, unknown>[] = [];
          for (const row of rows) {
            const name = row.display_name || row.component_key;
            const resolved = pluginService.lookupMcpComponent({
              serverId: `${row.plugin_name}:${row.component_key}`,
            });
            if (!resolved) continue;
            const res = await listSingleServer(resolved.ref);
            servers.push({
              server: wrapUntrustedExternalContent(`mcp://${resolved.entryId}#server-name`, name, {
                maxContentChars: 300,
              }),
              server_ref: resolved.ref,
              ...res,
            });
          }
          return {
            ok: true,
            action: 'list',
            read_only_only: readOnlyOnly,
            servers,
          };
        }
        return callSingleTool({
          server_name: input.server!,
          tool_name: input.tool!,
          args: input.args ?? {},
          approval_id: input.approval_id,
          idempotency_key: input.idempotency_key,
          toolLabel: 'mcp',
        });
      },
    }),
  };
}

import { tool, type ToolSet } from 'ai';
import {
  ManageSubagentsInputSchema,
  SendMessageInputSchema,
  SpawnSubagentInputSchema,
  TOOL_REGISTRY,
  type AgentMessageDeliverable,
  type AgentMessageKind,
  type ManageSubagentsInput,
  type RunLane,
  type SendMessageInput,
  type SpawnSubagentInput,
  type SubagentInspectSummary,
} from '@ailora/protocol';
import type { ModelMessage } from 'ai';

export interface SpawnSubagentCallContext {
  readonly threadId: string;
  readonly traceId: string;
  readonly originChannel?: string | undefined;
  readonly lane?: RunLane | undefined;
  readonly mainMessages?: readonly ModelMessage[] | undefined;
  readonly parentRunId?: string | null | undefined;
}

/**
 * ADR-0124 WS1: Concise factual async-return note included in every successful `spawn_subagent`
 * tool output so `main` cleanly ends its turn and awaits automatic inbox wakeup without polling.
 */
export const SPAWN_SUBAGENT_ASYNC_NOTE =
  'Subagent runs asynchronously in the background and will automatically wake main via thread_inbox on completion, step checkpoint pause, question, or blocker. Do not poll manage_subagents in the same turn.';

export interface SpawnSubagentOutcome {
  readonly ok: boolean;
  readonly run_id?: string | undefined;
  readonly subagent_name?: string | undefined;
  readonly template?: string | undefined;
  readonly lane?: RunLane | undefined;
  readonly context_mode?: 'fresh' | 'fork' | undefined;
  readonly isolation?: 'shared' | 'git_worktree' | undefined;
  readonly workspace_cwd?: string | undefined;
  readonly runtime_backend?: 'builtin' | 'acp' | 'a2a' | undefined;
  readonly status?: string | undefined;
  readonly async_auto_notify?: boolean | undefined;
  readonly note?: string | undefined;
  readonly error_code?: string | undefined;
  readonly error?: string | undefined;
}

export interface SendMessageOutcome {
  readonly ok: boolean;
  readonly agent_message_id?: string | undefined;
  readonly inbox_item_id?: string | undefined;
  readonly run_id?: string | undefined;
  readonly subagent_name?: string | undefined;
  readonly resumed?: boolean | undefined;
  readonly kind?: AgentMessageKind | undefined;
  readonly error_code?: string | undefined;
  readonly error?: string | undefined;
}

export interface ManageSubagentsOutcome {
  readonly ok: boolean;
  readonly action: ManageSubagentsInput['action'];
  readonly run_id?: string | undefined;
  readonly subagent_name?: string | undefined;
  readonly status?: string | undefined;
  readonly subagents?: readonly Record<string, unknown>[] | undefined;
  readonly summary?: SubagentInspectSummary | undefined;
  readonly recent_messages?: readonly Record<string, unknown>[] | undefined;
  readonly error_code?: string | undefined;
  readonly error?: string | undefined;
}

/**
 * Narrow port consumed by the 3 minimal async subagent tools (`spawn_subagent`,
 * `send_message`, `manage_subagents`) so `server-interaction` and `server-orchestrator`
 * wire cleanly with zero circular dependencies.
 */
export interface SubagentRuntimePort {
  spawnSubagent(
    input: SpawnSubagentInput,
    ctx: SpawnSubagentCallContext,
  ): Promise<SpawnSubagentOutcome>;

  sendMessageFromMain(input: {
    readonly threadId: string;
    readonly to: string;
    readonly kind: AgentMessageKind;
    readonly content: string;
    readonly deliverables?: readonly AgentMessageDeliverable[] | undefined;
    readonly originChannel?: string | undefined;
    readonly mainMessages?: readonly ModelMessage[] | undefined;
  }): Promise<SendMessageOutcome>;

  sendMessageFromSubagent(input: {
    readonly threadId: string;
    readonly runId: string;
    readonly subagentName: string;
    readonly kind: AgentMessageKind;
    readonly content: string;
    readonly deliverables?: readonly AgentMessageDeliverable[] | undefined;
  }): Promise<SendMessageOutcome>;

  manageSubagents(
    input: ManageSubagentsInput,
    ctx: { readonly threadId: string; readonly originChannel?: string | undefined },
  ): Promise<ManageSubagentsOutcome>;
}

/**
 * `spawn_subagent` (`main`-only): launches an async subagent across the 4 built-in specialist
 * templates (`research`/`worker`/`browser`/`email`) or custom `<workspace>/agents/<slug>.md`,
 * supporting `fresh`/`fork`, `shared`/`git_worktree`, `builtin`/`acp`/`a2a`, and isolated
 * Lane 2 (`interactive`, cap 6) vs Lane 3 (`cron`, cap 2) scheduling.
 */
export function createSpawnSubagentTool(
  runtime: SubagentRuntimePort,
  ctx: {
    readonly threadId: string;
    readonly traceId: string;
    readonly originChannel?: string | undefined;
    readonly lane?: RunLane | undefined;
    readonly getMainMessages?: (() => readonly ModelMessage[]) | undefined;
    readonly onToolExecuted?:
      | ((info: {
          readonly name: string;
          readonly summary: string;
          readonly ok: boolean;
          readonly meta?: Readonly<Record<string, unknown>> | undefined;
        }) => void)
      | undefined;
  },
): ToolSet[string] {
  return tool({
    description:
      TOOL_REGISTRY['spawn_subagent']?.description ??
      'Spawn async subagent (research|worker|browser|email or workspace/agents/<slug>.md).',
    inputSchema: SpawnSubagentInputSchema,
    execute: async (input) => {
      const outcome = await runtime.spawnSubagent(input, {
        threadId: ctx.threadId,
        traceId: ctx.traceId,
        originChannel: ctx.originChannel,
        lane: ctx.lane,
        mainMessages: ctx.getMainMessages?.(),
      });
      const normalizedOutcome: SpawnSubagentOutcome = outcome.ok
        ? {
            ...outcome,
            async_auto_notify: outcome.async_auto_notify ?? true,
            note: outcome.note ?? SPAWN_SUBAGENT_ASYNC_NOTE,
          }
        : outcome;
      ctx.onToolExecuted?.({
        name: 'spawn_subagent',
        summary: normalizedOutcome.ok
          ? `已启动子代理 ${normalizedOutcome.subagent_name ?? normalizedOutcome.run_id} (${normalizedOutcome.template})`
          : `启动子代理受阻：${normalizedOutcome.error ?? normalizedOutcome.error_code ?? 'failed'}`,
        ok: normalizedOutcome.ok,
        meta: {
          ...(normalizedOutcome.run_id ? { run_id: normalizedOutcome.run_id } : {}),
          ...(normalizedOutcome.template ? { template: normalizedOutcome.template } : {}),
          ...(normalizedOutcome.lane ? { lane: normalizedOutcome.lane } : {}),
        },
      });
      return normalizedOutcome;
    },
  });
}

/**
 * `send_message` (`main` AND all subagent templates):
 * - Subagent -> `main`: persists into STRICT `agent_messages` AND enqueues a `subagent_message`
 *   into `thread_inbox`, waking the real Main Agent (Sole Presentation Exit: zero direct user bubbles).
 * - `main` -> subagent: persists instruction into STRICT `agent_messages`, delivering at the
 *   subagent's next step boundary or seamlessly resuming `awaiting_user`/`paused`/`interrupted`/
 *   `failed`/recent `completed` subagents!
 */
export function createSendMessageTool(
  runtime: SubagentRuntimePort,
  ctx:
    | {
        readonly callerRole: 'main';
        readonly threadId: string;
        readonly originChannel?: string | undefined;
        readonly getMainMessages?: (() => readonly ModelMessage[]) | undefined;
        readonly onToolExecuted?:
          | ((info: {
              readonly name: string;
              readonly summary: string;
              readonly ok: boolean;
              readonly meta?: Readonly<Record<string, unknown>> | undefined;
            }) => void)
          | undefined;
      }
    | {
        readonly callerRole: 'subagent';
        readonly threadId: string;
        readonly runId: string;
        readonly subagentName: string;
      },
): ToolSet[string] {
  return tool({
    description:
      TOOL_REGISTRY['send_message']?.description ??
      'Message main (progress|question|done|error) or subagent run_id|name (instruction).',
    inputSchema: SendMessageInputSchema,
    execute: async (input: SendMessageInput) => {
      if (ctx.callerRole === 'subagent') {
        if (input.to !== 'main') {
          return {
            ok: false,
            error_code: 'ERR_AUTH_FORBIDDEN',
            error:
              'Subagents may only message to="main" (MAX_SUBAGENT_DEPTH = 1, Sole Presentation Exit).',
          };
        }
        const normalizedKind: AgentMessageKind =
          input.kind === 'instruction' ? 'progress' : input.kind;
        return runtime.sendMessageFromSubagent({
          threadId: ctx.threadId,
          runId: ctx.runId,
          subagentName: ctx.subagentName,
          kind: normalizedKind,
          content: input.content,
          deliverables: input.deliverables,
        });
      }

      if (input.to === 'main') {
        return {
          ok: false,
          error_code: 'ERR_VALIDATION',
          error: 'Main agent must specify a target subagent run_id or subagent_name in "to".',
        };
      }

      const outcome = await runtime.sendMessageFromMain({
        threadId: ctx.threadId,
        to: input.to,
        kind: 'instruction',
        content: input.content,
        deliverables: input.deliverables,
        originChannel: ctx.originChannel,
        mainMessages: ctx.getMainMessages?.(),
      });
      ctx.onToolExecuted?.({
        name: 'send_message',
        summary: outcome.ok
          ? `已向子代理 ${outcome.subagent_name ?? input.to} 发送指引${outcome.resumed ? '（已续跑）' : ''}`
          : `发送子代理消息失败：${outcome.error ?? outcome.error_code ?? 'failed'}`,
        ok: outcome.ok,
        meta: {
          ...(outcome.run_id ? { run_id: outcome.run_id } : {}),
          ...(outcome.resumed ? { resumed: true } : {}),
        },
      });
      return outcome;
    },
  });
}

/**
 * `manage_subagents` (`main`-only): lifecycle control (`list | inspect | pause | resume | stop`)
 * over subagents on the current thread with cascading stop cleanup and inspect summaries.
 */
export function createManageSubagentsTool(
  runtime: SubagentRuntimePort,
  ctx: {
    readonly threadId: string;
    readonly originChannel?: string | undefined;
    readonly onToolExecuted?:
      | ((info: {
          readonly name: string;
          readonly summary: string;
          readonly ok: boolean;
          readonly meta?: Readonly<Record<string, unknown>> | undefined;
        }) => void)
      | undefined;
  },
): ToolSet[string] {
  return tool({
    description:
      TOOL_REGISTRY['manage_subagents']?.description ??
      'Subagents: list|inspect|pause|resume|stop.',
    inputSchema: ManageSubagentsInputSchema,
    execute: async (input: ManageSubagentsInput) => {
      const outcome = await runtime.manageSubagents(input, {
        threadId: ctx.threadId,
        originChannel: ctx.originChannel,
      });
      ctx.onToolExecuted?.({
        name: 'manage_subagents',
        summary: `子代理管理 (${input.action})${outcome.subagent_name ? `: ${outcome.subagent_name}` : ''}`,
        ok: outcome.ok,
        meta: {
          action: input.action,
          ...(outcome.run_id ? { run_id: outcome.run_id } : {}),
          ...(outcome.status ? { status: outcome.status } : {}),
        },
      });
      return outcome;
    },
  });
}

/**
 * Convenience bundle constructing the exact 3 `main`-profile async subagent tools.
 */
export function createMainSubagentToolSet(
  runtime: SubagentRuntimePort,
  ctx: {
    readonly threadId: string;
    readonly traceId: string;
    readonly originChannel?: string | undefined;
    readonly lane?: RunLane | undefined;
    readonly getMainMessages?: (() => readonly ModelMessage[]) | undefined;
    readonly onToolExecuted?:
      | ((info: {
          readonly name: string;
          readonly summary: string;
          readonly ok: boolean;
          readonly meta?: Readonly<Record<string, unknown>> | undefined;
        }) => void)
      | undefined;
  },
): ToolSet {
  return {
    spawn_subagent: createSpawnSubagentTool(runtime, ctx),
    send_message: createSendMessageTool(runtime, {
      callerRole: 'main',
      threadId: ctx.threadId,
      originChannel: ctx.originChannel,
      getMainMessages: ctx.getMainMessages,
      onToolExecuted: ctx.onToolExecuted,
    }),
    manage_subagents: createManageSubagentsTool(runtime, {
      threadId: ctx.threadId,
      originChannel: ctx.originChannel,
      onToolExecuted: ctx.onToolExecuted,
    }),
  };
}

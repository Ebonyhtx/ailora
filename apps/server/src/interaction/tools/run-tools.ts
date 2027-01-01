import { createHash } from 'node:crypto';
import type { ToolSet } from 'ai';
import {
  AiloraError,
  SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT,
  WORKER_ADAPTER_LABELS,
  normalizeEmailRecipientList,
  validateSubagentWorkspaceCwd,
  type ManageSubagentsInput,
  type RunLane,
  type SpawnSubagentInput,
} from '@ailora/protocol';
import { hasBlockedFsSegment } from '../../config/workspace-fs.js';
import { insertAgentMessage, listAgentMessagesByRun } from '../../db/agent-messages-store.js';
import { appendAuditLog, withImmediateTx } from '../../db/index.js';
import { assertSubagentLaneCapacity, resolveRunDispatch } from '../../orchestrator/agent-roles.js';
import { findPendingHumanGateForRun, type RunRow } from '../../orchestrator/checkpointer.js';
import {
  SPAWN_SUBAGENT_ASYNC_NOTE,
  createMainSubagentToolSet,
  type ManageSubagentsOutcome,
  type SendMessageOutcome,
  type SpawnSubagentCallContext,
  type SpawnSubagentOutcome,
  type SubagentRuntimePort,
} from '../../orchestrator/subagent-tools.js';
import { projectModelText } from '../../llm/index.js';
import { deriveDelegatedTitle } from '../tool-helpers.js';
import { resolveDelegateRuntimeSelection } from './delegate-runtime.js';
import type { InteractionToolsContext } from './shared.js';

/**
 * Fallback DB-backed `SubagentRuntimePort` used when `ctx.subagentRuntime` has not yet been
 * injected (e.g., standalone tests or before Integrator wires `SubagentRuntime` into `app.ts`).
 * Enforces the exact same ADR-0123 contracts: `MAX_SUBAGENT_DEPTH = 1`, Lane 2 (6) vs Lane 3 (2)
 * caps, `inbound_email` taint blocks `acp`/`a2a`, and `agent_messages` persistence.
 */
function createDbFallbackSubagentRuntime(ctx: InteractionToolsContext): SubagentRuntimePort {
  const findTargetRun = (threadId: string, target: string): RunRow | undefined => {
    const byId = ctx.db
      .prepare(
        `SELECT * FROM runs
         WHERE id = ? AND thread_id = ?
           AND COALESCE(worker_role, '') <> 'main_approval_anchor'`,
      )
      .get(target, threadId) as RunRow | undefined;
    if (byId) return byId;
    return ctx.db
      .prepare(
        `SELECT * FROM runs
         WHERE subagent_name = ? AND thread_id = ?
           AND COALESCE(worker_role, '') <> 'main_approval_anchor'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(target, threadId) as RunRow | undefined;
  };

  const isTargetRunEmailTainted = (runId: string): boolean => {
    try {
      const row = ctx.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(runId) as { value_json: string } | undefined;
      if (!row) return false;
      const meta = JSON.parse(row.value_json) as Record<string, unknown>;
      return meta['origin_channel'] === 'inbound_email';
    } catch {
      return false;
    }
  };

  return {
    async spawnSubagent(
      input: SpawnSubagentInput,
      callCtx: SpawnSubagentCallContext,
    ): Promise<SpawnSubagentOutcome> {
      const nowIso = new Date().toISOString();
      const lane: RunLane = callCtx.lane === 'cron' ? 'cron' : 'interactive';
      const template = input.template ?? 'worker';
      const contextMode = input.context_mode ?? 'fresh';
      const isolation = input.isolation ?? 'shared';
      const cleanGoal =
        projectModelText(input.goal.trim(), { stripXmlTags: true }).trim() || '完成任务';

      const requestedBackend = input.runtime_backend ?? 'builtin';
      if (callCtx.originChannel === 'inbound_email' && requestedBackend !== 'builtin') {
        return {
          ok: false,
          error_code: 'ERR_POLICY_DENIED',
          error:
            'Inbound email turns can only spawn the sandboxed built-in runtime, not external ACP or A2A runtimes.',
        };
      }

      let resolvedBackend: 'builtin' | 'acp' | 'a2a' = requestedBackend;
      let resolvedTargetAgent = input.target_agent?.trim() || undefined;
      let resolvedRunnerDeviceId: string | undefined;
      let resolvedRunnerProfileId: string | undefined;
      let resolvedRunnerSelection: Record<string, unknown> | undefined;
      if (requestedBackend !== 'builtin' || resolvedTargetAgent) {
        const selection = await resolveDelegateRuntimeSelection(ctx, {
          worker_profile: requestedBackend,
          runtime_backend: requestedBackend,
          ...(resolvedTargetAgent ? { target_agent: resolvedTargetAgent } : {}),
        });
        if (!selection.ok) {
          return {
            ok: false,
            error_code: selection.error_code,
            error: selection.error,
          };
        }
        resolvedBackend = selection.selection.backend;
        resolvedTargetAgent = selection.selection.target_agent ?? undefined;
        resolvedRunnerDeviceId = selection.selection.runner_device_id ?? undefined;
        resolvedRunnerProfileId = selection.selection.profile_id ?? undefined;
        resolvedRunnerSelection = selection.selection as unknown as Record<string, unknown>;
      }

      let validatedWorkspaceCwd: string | undefined;
      if (input.workspace_cwd !== undefined) {
        const cwdCheck = validateSubagentWorkspaceCwd(input.workspace_cwd, {
          inboundEmail: callCtx.originChannel === 'inbound_email',
        });
        if (!cwdCheck.ok || !cwdCheck.canonicalRel || hasBlockedFsSegment(cwdCheck.canonicalRel)) {
          return {
            ok: false,
            error_code: 'ERR_AUTH_FORBIDDEN',
            error: cwdCheck.error ?? `Forbidden workspace_cwd "${input.workspace_cwd}".`,
          };
        }
        validatedWorkspaceCwd = cwdCheck.canonicalRel;
      }

      const expectedRecipients =
        callCtx.originChannel === 'inbound_email'
          ? []
          : normalizeEmailRecipientList([input.expected_recipients]);

      try {
        resolveRunDispatch(ctx.db, {
          parentRunId: callCtx.parentRunId ?? null,
          childRole: 'worker',
          threadId: callCtx.threadId,
        });
        assertSubagentLaneCapacity(ctx.db, lane);
      } catch (err) {
        if (err instanceof AiloraError) {
          return { ok: false, error_code: err.code, error: err.message };
        }
        throw err;
      }

      const title = deriveDelegatedTitle(cleanGoal);
      const idempotencyKey = `spawn:${callCtx.traceId}:${createHash('sha256')
        .update(`${template}:${input.name ?? ''}:${cleanGoal}:${Date.now()}`, 'utf8')
        .digest('hex')
        .slice(0, 16)}`;

      const spawned = ctx.runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: idempotencyKey,
          trace_id: callCtx.traceId,
          thread_id: callCtx.threadId,
          session_key: `ailora:web:${callCtx.threadId}`,
          title,
          intent: cleanGoal,
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: Math.min(
              50,
              Math.max(1, input.max_rounds ?? SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT),
            ),
            max_cost_usd: input.max_cost_usd ?? 1.5,
            timeout_ms: 3_600_000,
            durability: 'async',
          },
          input_refs: [],
          worker_label: WORKER_ADAPTER_LABELS[resolvedBackend],
          worker_role: 'subagent',
          agent_role: 'worker',
          template,
          lane,
          context_mode: contextMode,
          ...(validatedWorkspaceCwd ? { workspace_cwd: validatedWorkspaceCwd } : {}),
          isolation,
          ...(input.name ? { subagent_name: input.name } : {}),
        },
        nowIso,
      );

      const subagentName = input.name ?? `${template}-${spawned.run.id.slice(-6)}`;
      const workspaceCwd = validatedWorkspaceCwd ?? `runs/${spawned.run.id}`;

      withImmediateTx(ctx.db, () => {
        ctx.db
          .prepare(
            `UPDATE runs
             SET worker_adapter = ?, subagent_name = ?, workspace_cwd = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(resolvedBackend, subagentName, workspaceCwd, nowIso, spawned.run.id);

        ctx.db
          .prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES (?, 'task_meta', ?, ?)
             ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          )
          .run(
            spawned.run.id,
            JSON.stringify({
              template,
              lane,
              context_mode: contextMode,
              isolation,
              workspace_cwd: workspaceCwd,
              subagent_name: subagentName,
              runtime_backend: resolvedBackend,
              ...(resolvedTargetAgent ? { target_agent: resolvedTargetAgent } : {}),
              ...(resolvedRunnerDeviceId ? { runner_device_id: resolvedRunnerDeviceId } : {}),
              ...(resolvedRunnerProfileId ? { runner_profile_id: resolvedRunnerProfileId } : {}),
              ...(resolvedRunnerSelection ? { runner_selection: resolvedRunnerSelection } : {}),
              ...(callCtx.originChannel ? { origin_channel: callCtx.originChannel } : {}),
              ...(expectedRecipients.length > 0 ? { expected_recipients: expectedRecipients } : {}),
              constraints: input.constraints ?? [],
              context_refs: [],
            }),
            nowIso,
          );

        appendAuditLog(ctx.db, {
          actor: 'interaction:spawn_subagent',
          plane: 'orchestrator',
          action: 'subagent.spawned',
          targetRef: spawned.run.id,
          metadata: {
            run_id: spawned.run.id,
            template,
            lane,
            context_mode: contextMode,
            isolation,
            runtime_backend: resolvedBackend,
          },
          timestamp: nowIso,
        });
      });

      ctx.onProgress?.({
        threadId: callCtx.threadId,
        runId: spawned.run.id,
        state: 'working',
        reason: 'run_dispatched',
        isRoot: true,
      });
      ctx.flushEvents();
      ctx.onRunSpawned?.();

      return {
        ok: true,
        run_id: spawned.run.id,
        subagent_name: subagentName,
        template,
        lane,
        context_mode: contextMode,
        isolation,
        workspace_cwd: workspaceCwd,
        runtime_backend: resolvedBackend,
        status: spawned.run.status,
        async_auto_notify: true,
        note: SPAWN_SUBAGENT_ASYNC_NOTE,
      };
    },

    async sendMessageFromMain(input): Promise<SendMessageOutcome> {
      const target = findTargetRun(input.threadId, input.to);
      if (!target) {
        return {
          ok: false,
          error_code: 'ERR_NOT_FOUND',
          error: `Subagent "${input.to}" was not found on this thread.`,
        };
      }
      if (input.originChannel === 'inbound_email' && !isTargetRunEmailTainted(target.id)) {
        return {
          ok: false,
          error_code: 'ERR_POLICY_DENIED',
          error: 'Inbound email turns cannot send instructions to untainted interactive subagents.',
        };
      }
      const nowIso = new Date().toISOString();
      const msg = insertAgentMessage(ctx.db, {
        threadId: input.threadId,
        runId: target.id,
        fromRole: 'main',
        fromAgentId: 'main',
        toRole: 'subagent',
        toAgentId: target.id,
        kind: 'instruction',
        content: input.content,
        deliverables: input.deliverables,
        createdAt: nowIso,
      });

      let resumed = false;
      const pendingGate = findPendingHumanGateForRun(ctx.db, target.id);
      if (
        !pendingGate &&
        (target.status === 'paused' ||
          target.status === 'awaiting_user' ||
          target.status === 'interrupted' ||
          target.status === 'failed' ||
          target.status === 'completed')
      ) {
        try {
          ctx.runStore.reopenSubagentRunForResume(target.id, {
            reason: 'send_message_resume',
            nowIso,
          });
          resumed = true;
          ctx.onRunSpawned?.();
        } catch {
          resumed = false;
        }
      }
      ctx.flushEvents();
      return {
        ok: true,
        agent_message_id: msg.id,
        run_id: target.id,
        subagent_name: target.subagent_name ?? target.id,
        resumed,
        kind: 'instruction',
      };
    },

    async sendMessageFromSubagent(): Promise<SendMessageOutcome> {
      return {
        ok: false,
        error_code: 'ERR_AUTH_FORBIDDEN',
        error: 'Fallback interaction runtime only handles main-originated messages.',
      };
    },

    async manageSubagents(
      input: ManageSubagentsInput,
      callCtx: { readonly threadId: string; readonly originChannel?: string | undefined },
    ): Promise<ManageSubagentsOutcome> {
      if (input.action === 'list') {
        const rows = ctx.db
          .prepare(
            `SELECT id, subagent_name, template, lane, status, title, workspace_cwd, isolation, created_at, updated_at
             FROM runs
             WHERE thread_id = ?
               AND COALESCE(worker_role, '') <> 'main_approval_anchor'
             ORDER BY created_at DESC LIMIT 30`,
          )
          .all(callCtx.threadId) as Array<Record<string, unknown>>;
        return { ok: true, action: 'list', subagents: rows };
      }

      const targetRef = input.run_id ?? input.subagent_name;
      if (!targetRef) {
        return {
          ok: false,
          action: input.action,
          error_code: 'ERR_VALIDATION',
          error: `run_id or subagent_name is required for manage_subagents(action="${input.action}").`,
        };
      }
      const target = findTargetRun(callCtx.threadId, targetRef);
      if (!target) {
        return {
          ok: false,
          action: input.action,
          error_code: 'ERR_NOT_FOUND',
          error: `Subagent "${targetRef}" was not found on this thread.`,
        };
      }
      if (
        input.action !== 'inspect' &&
        callCtx.originChannel === 'inbound_email' &&
        !isTargetRunEmailTainted(target.id)
      ) {
        return {
          ok: false,
          action: input.action,
          error_code: 'ERR_POLICY_DENIED',
          error: 'Inbound email turns cannot control untainted interactive subagents.',
        };
      }

      if (input.action === 'inspect') {
        const summary = ctx.runStore.getSubagentInspectSummary(target.id);
        const recent = listAgentMessagesByRun(ctx.db, target.id, { limit: 12 }).map((m) => ({
          id: m.id,
          from_role: m.from_role,
          from_agent_id: m.from_agent_id,
          to_role: m.to_role,
          to_agent_id: m.to_agent_id,
          kind: m.kind,
          content: m.content,
          created_at: m.created_at,
        }));
        return {
          ok: true,
          action: 'inspect',
          run_id: target.id,
          subagent_name: target.subagent_name ?? target.id,
          status: target.status,
          summary,
          recent_messages: recent,
        };
      }

      if (input.action === 'pause') {
        if (ctx.runControl) {
          const res = await ctx.runControl({ runId: target.id, action: 'pause' });
          return {
            ok: res.ok,
            action: 'pause',
            run_id: target.id,
            subagent_name: target.subagent_name ?? target.id,
            status: res.status ?? 'paused',
            ...(res.error ? { error: res.error } : {}),
          };
        }
        ctx.runStore.transitionRun(target.id, 'paused', { reason: input.reason ?? 'main_paused' });
        ctx.flushEvents();
        return {
          ok: true,
          action: 'pause',
          run_id: target.id,
          subagent_name: target.subagent_name ?? target.id,
          status: 'paused',
        };
      }

      if (input.action === 'resume') {
        const pendingGate = findPendingHumanGateForRun(ctx.db, target.id);
        if (pendingGate) {
          return {
            ok: false,
            action: 'resume',
            run_id: target.id,
            subagent_name: target.subagent_name ?? target.id,
            status: target.status,
            error_code: 'ERR_CONFLICT',
            error: pendingGate.message,
          };
        }
        const nowIso = new Date().toISOString();
        if (input.instruction?.trim()) {
          insertAgentMessage(ctx.db, {
            threadId: callCtx.threadId,
            runId: target.id,
            fromRole: 'main',
            fromAgentId: 'main',
            toRole: 'subagent',
            toAgentId: target.id,
            kind: 'instruction',
            content: input.instruction.trim(),
            createdAt: nowIso,
          });
        }
        if (ctx.runControl) {
          const res = await ctx.runControl({
            runId: target.id,
            action: 'resume',
            mode: 'resume',
            ...(input.instruction ? { instruction: input.instruction } : {}),
          });
          return {
            ok: res.ok,
            action: 'resume',
            run_id: target.id,
            subagent_name: target.subagent_name ?? target.id,
            status: res.status ?? 'running',
            ...(res.error ? { error: res.error } : {}),
          };
        }
        try {
          const reopened = ctx.runStore.reopenSubagentRunForResume(target.id, {
            reason: input.reason ?? 'manage_subagents_resume',
            nowIso,
          });
          ctx.onRunSpawned?.();
          ctx.flushEvents();
          return {
            ok: true,
            action: 'resume',
            run_id: target.id,
            subagent_name: target.subagent_name ?? target.id,
            status: reopened.status,
          };
        } catch (err) {
          return {
            ok: false,
            action: 'resume',
            run_id: target.id,
            subagent_name: target.subagent_name ?? target.id,
            status: target.status,
            error_code: err instanceof AiloraError ? err.code : 'ERR_CONFLICT',
            error: err instanceof Error ? err.message : 'Unable to resume subagent',
          };
        }
      }

      // stop
      if (ctx.runControl) {
        const res = await ctx.runControl({ runId: target.id, action: 'cancel' });
        return {
          ok: res.ok,
          action: 'stop',
          run_id: target.id,
          subagent_name: target.subagent_name ?? target.id,
          status: res.status ?? 'cancelled',
          ...(res.error ? { error: res.error } : {}),
        };
      }
      ctx.runStore.requestExplicitStop(target.id);
      ctx.flushEvents();
      return {
        ok: true,
        action: 'stop',
        run_id: target.id,
        subagent_name: target.subagent_name ?? target.id,
        status: 'cancelled',
      };
    },
  };
}

/**
 * ADR-0123 Stage 0.2: Constructs the exact 3 converged `main` subagent orchestration tools
 * (`spawn_subagent`, `send_message`, `manage_subagents`). Used by `createInteractionAgentTools`
 * so active LLM toolsets have ZERO dual-registration.
 */
export function createConvergedSubagentTools(ctx: InteractionToolsContext): {
  readonly spawn_subagent: ToolSet[string];
  readonly send_message: ToolSet[string];
  readonly manage_subagents: ToolSet[string];
} {
  const runtime = ctx.subagentRuntime ?? createDbFallbackSubagentRuntime(ctx);
  const tools = createMainSubagentToolSet(runtime, {
    threadId: ctx.threadId,
    traceId: ctx.traceId,
    originChannel: ctx.originChannel,
    getMainMessages: ctx.getMainMessages,
    onToolExecuted: ctx.onToolExecuted,
  });
  return {
    spawn_subagent: tools['spawn_subagent']!,
    send_message: tools['send_message']!,
    manage_subagents: tools['manage_subagents']!,
  };
}

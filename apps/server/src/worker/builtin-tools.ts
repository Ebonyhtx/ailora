import type { ToolSet } from 'ai';
import {
  SANDBOX_DEPENDENT_WORKER_TOOLS,
  assertToolAllowedForRole,
  toolsForProfileNames,
  type AgentToolProfile,
} from '@ailora/protocol';
import { prepareSandboxWorkspaceDir } from '../config/workspace-fs.js';
import { PluginService } from '../db/plugin-store.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from './adapter.js';
import { loadReadHashes } from './run-state.js';
import { EvaluatorSession } from './evaluator/session.js';
import { createEvaluatorTools } from './evaluator/tools.js';
import {
  applyFuzzyPatchHunk,
  applyUnifiedHunksToContent,
  computeWorkspaceTextStats,
  derivePublishedCollectionTitle,
  parseUnifiedDiff,
  resolveWorkerFile,
} from './builtin-tool-utils.js';
import type {
  ApplyPatchHunk,
  FuzzyMatchResult,
  ParsedUnifiedFile,
  ParsedUnifiedHunk,
  WorkspaceTextStats,
} from './builtin-tool-utils.js';
import { createWorkerToolsContext } from './tools/context.js';
import { createDeliveryTools } from './tools/delivery-tools.js';
import { createExternalTools } from './tools/external-tools.js';
import { createFsTools } from './tools/fs-tools.js';
import { createMcpTools } from './tools/mcp-tools.js';
import { createMediaTools } from './tools/media-tools.js';
import { createSandboxTools } from './tools/sandbox-tools.js';
import {
  SANDBOX_TOOLS_BLOCKED_ON_SCOPE_CLEANUP_FAILURE,
  SCOPE_POSTCHECK_TOOLS,
  SKILL_SCOPE_EXEMPT_TOOLS,
  TOOL_SCOPE_MUTEX_NAMES,
  WORKER_SANDBOX_OUTPUT_BUDGET,
  loadRestoredActiveSkillScope,
  loadSandboxScopeCleanupLatch,
  persistSandboxScopeCleanupLatch,
  sandboxJobScopeDenial,
  shouldExposeWorkerSessionTool,
  skillScopeFingerprint,
  type BuiltinWorkerToolsOptions,
  type PendingCheckpointState,
  type PendingPaymentReconfirmState,
  type WorkerToolsSessionState,
} from './tools/skill-scope.js';
import { createSkillTools } from './tools/skill-tools.js';
import { createVcsTools } from './tools/vcs-tools.js';

export {
  WORKER_SANDBOX_OUTPUT_BUDGET,
  applyFuzzyPatchHunk,
  applyUnifiedHunksToContent,
  computeWorkspaceTextStats,
  derivePublishedCollectionTitle,
  parseUnifiedDiff,
  resolveWorkerFile,
  shouldExposeWorkerSessionTool,
};
export type {
  ApplyPatchHunk,
  BuiltinWorkerToolsOptions,
  FuzzyMatchResult,
  ParsedUnifiedFile,
  ParsedUnifiedHunk,
  PendingCheckpointState,
  PendingPaymentReconfirmState,
  WorkerToolsSessionState,
  WorkspaceTextStats,
};

// Side-effecting tools that do not own an explicit idempotency_key cache still bind to the
// per-session repair ordinal slots so an approval resume/replay cannot repeat their effects.
const REPAIR_REPLAY_TOOL_NAMES = new Set([
  'save_skill',
  'git',
  'workspace_checkpoint',
  'workspace_restore',
  'shell_job_start',
  'shell_job_poll',
  'shell_job_write',
  'shell_job_kill',
  'run_tests',
  'run_build',
  'browser',
  'commit_goal_changes',
  'send_email',
  'update_plan',
  'finish',
]);

/**
 * Constructs Ailora's canonical built-in worker toolset: workspace file tools,
 * structured code tools (unified `git` / `apply_patch` / snapshots), sandbox shell,
 * web/MCP/browser tools, plan/steering coordination and `finish`.
 */
export function createBuiltinWorkerTools(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
  options?: BuiltinWorkerToolsOptions,
): {
  readonly tools: ToolSet;
  readonly state: WorkerToolsSessionState;
  readonly evaluator?: EvaluatorSession | undefined;
} {
  const role: AgentToolProfile = spec.agentRole ?? 'worker';
  const workspaceDir =
    role === 'verifier'
      ? ctx.dataDir
      : prepareSandboxWorkspaceDir(ctx.dataDir, spec.workspaceSubdir);

  const restoredActiveSkillScope =
    role === 'worker' ? loadRestoredActiveSkillScope(ctx.db, spec.runId, ctx.dataDir) : null;
  let restoredScopeCleanupFailed =
    role === 'worker' ? loadSandboxScopeCleanupLatch(ctx.db, spec.runId) : false;
  if (!restoredScopeCleanupFailed && role === 'worker' && restoredActiveSkillScope) {
    try {
      const activeJobs = ctx.db
        .prepare(
          "SELECT id FROM sandbox_jobs WHERE run_id = ? AND status IN ('starting', 'running')",
        )
        .all(spec.runId) as Array<{ id: string }>;
      restoredScopeCleanupFailed = activeJobs.some(
        (job) =>
          sandboxJobScopeDenial(ctx.db, spec.runId, job.id, restoredActiveSkillScope) !== null,
      );
    } catch {
      // Minimal fixtures without sandbox_jobs cannot have mismatched active jobs.
    }
    if (restoredScopeCleanupFailed) {
      persistSandboxScopeCleanupLatch(ctx.db, spec.runId, true);
    }
  }

  const state: WorkerToolsSessionState = {
    readHashes: loadReadHashes(ctx.db, spec.runId),
    writtenPaths: new Set<string>(),
    writtenContentHashes: new Map<string, string>(),
    deliverables: [],
    finishSummary: null,
    finishAccepted: false,
    pendingApproval: null,
    pendingCheckpoint: null,
    pendingPaymentReconfirm: null,
    pendingBrowserTakeover: null,
    activeSkillScope: restoredActiveSkillScope,
    sandboxScopeCleanupFailed: restoredScopeCleanupFailed,
    toolCalls: 0,
    capabilityBlockedEvents: [],
  };

  if (role === 'verifier') {
    const evaluatorRuntime = new EvaluatorSession(spec, ctx);
    const evaluatorTools = createEvaluatorTools(evaluatorRuntime);
    const allowedVerifierTools = new Set(toolsForProfileNames('verifier'));
    const guardedEvaluator: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(evaluatorTools)) {
      if (!shouldExposeWorkerSessionTool(name, allowedVerifierTools)) continue;
      const toolEntry = entry as {
        readonly execute?: (...args: unknown[]) => Promise<unknown>;
      };
      if (typeof toolEntry.execute !== 'function') {
        guardedEvaluator[name] = entry;
        continue;
      }
      const originalExecute = toolEntry.execute.bind(toolEntry);
      guardedEvaluator[name] = {
        ...toolEntry,
        execute: async (...args: unknown[]) => {
          assertToolAllowedForRole('verifier', name);
          state.toolCalls += 1;
          const result = await originalExecute(...args);
          evaluatorRuntime.observeToolCall(name, args[0], result);
          return result;
        },
      };
    }
    return { tools: guardedEvaluator as ToolSet, state, evaluator: evaluatorRuntime };
  }

  const toolsCtx = createWorkerToolsContext({
    spec,
    ctx,
    workspaceDir,
    state,
    ...(options?.audioTranscriber ? { audioTranscriber: options.audioTranscriber } : {}),
  });
  const fsTools = createFsTools(toolsCtx);
  const mediaTools = createMediaTools(toolsCtx);
  const skillTools = createSkillTools(toolsCtx);
  const vcsTools = createVcsTools(toolsCtx);
  const sandboxTools = createSandboxTools(toolsCtx);
  const externalTools = createExternalTools(toolsCtx);
  const mcpTools = createMcpTools(toolsCtx);
  const deliveryTools = createDeliveryTools(toolsCtx);

  const tools: ToolSet = {
    read: fsTools.read,
    read_library: fsTools.read_library,
    ...mediaTools,
    ...skillTools,
    write: fsTools.write,
    edit: fsTools.edit,
    ...vcsTools,
    apply_patch: fsTools.apply_patch,
    glob: fsTools.glob,
    grep: fsTools.grep,
    ...sandboxTools,
    ...externalTools,
    ...mcpTools,
    ...deliveryTools,
  };

  try {
    new PluginService(ctx.db, ctx.dataDir).ensureRunMcpSnapshot(spec.runId);
  } catch {
    // Minimal harnesses without plugin tables fail closed on MCP calls instead.
  }
  const allowedToolNames = new Set(toolsForProfileNames(role));
  const guarded: Record<string, unknown> = {};
  let scopeMutexTail: Promise<void> = Promise.resolve();
  const withScopeMutex = async <T>(run: () => Promise<T>): Promise<T> => {
    const previous = scopeMutexTail;
    let release!: () => void;
    scopeMutexTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  };
  const goalBound = typeof spec.metadata?.['goal_id'] === 'string';
  const isInboundEmailOrigin =
    ctx.originChannel === 'inbound_email' || spec.metadata?.['origin_channel'] === 'inbound_email';
  for (const [name, entry] of Object.entries(tools)) {
    // ADR-0040 structural profile boundary + defense in depth: tools outside the role
    // profile or using main-only inline conversation execution are never exposed here.
    if (!shouldExposeWorkerSessionTool(name, allowedToolNames)) continue;
    // Goal CAS commit is visible only to a Run explicitly bound to a Goal workspace.
    if (name === 'commit_goal_changes' && !goalBound) continue;
    // ADR-0100: inbound-email runs never install persistent custom skill playbooks, execute
    // unsandboxed host git binaries, or initiate unconfirmed MCP discovery probes/spawns.
    if (
      isInboundEmailOrigin &&
      (name === 'save_skill' || name === 'git' || name === 'mcp_list_tools')
    ) {
      continue;
    }
    // ADR-0066: when the runtime probe reports no usable sandbox (no broker/Docker/image),
    // sandbox-dependent tools are hidden so the model is not shown tools guaranteed to fail.
    // Direct calls remain fail-closed through the handlers above.
    if (
      ctx.sandboxAvailable === false &&
      role === 'worker' &&
      (SANDBOX_DEPENDENT_WORKER_TOOLS as readonly string[]).includes(name)
    ) {
      continue;
    }
    const toolEntry = entry as {
      readonly execute?: (...args: unknown[]) => Promise<unknown>;
    };
    if (typeof toolEntry.execute !== 'function') {
      guarded[name] = entry;
      continue;
    }
    const originalExecute = toolEntry.execute.bind(toolEntry);
    const invokeGuarded = async (...args: unknown[]): Promise<unknown> => {
      if (
        state.pendingApproval ||
        state.pendingCheckpoint ||
        state.pendingPaymentReconfirm ||
        state.pendingBrowserTakeover
      ) {
        return {
          ok: false,
          skipped: true,
          ...(state.pendingApproval
            ? { needs_approval: true }
            : state.pendingBrowserTakeover
              ? { needs_takeover: true, session_id: state.pendingBrowserTakeover.session_id }
              : { awaiting_checkpoint: true }),
          error: 'Waiting for the user before continuing.',
        };
      }
      if (
        state.sandboxScopeCleanupFailed &&
        SANDBOX_TOOLS_BLOCKED_ON_SCOPE_CLEANUP_FAILURE.has(name)
      ) {
        return {
          ok: false,
          skill_scope_cleanup_failed: true,
          error:
            'Sandbox tools are blocked until earlier sandbox jobs are confirmed stopped. Retry read_skill (or shell_job_kill) to finish cleanup, or report back to the user.',
        };
      }
      if (!SKILL_SCOPE_EXEMPT_TOOLS.has(name)) {
        const skillDenied = toolsCtx.checkActiveSkill(name);
        if (skillDenied) {
          return {
            ok: false,
            skill_scope_denied: true,
            error: skillDenied,
          };
        }
      }
      const observeCapabilityBlocked = (result: unknown): unknown => {
        if (
          result &&
          typeof result === 'object' &&
          (result as Record<string, unknown>)['capability_blocked'] === true
        ) {
          const obj = result as Record<string, unknown>;
          options?.onCapabilityBlocked?.({
            toolName: name,
            ...(typeof obj['error_code'] === 'string' ? { code: obj['error_code'] } : {}),
            ...(typeof obj['error'] === 'string' ? { detail: obj['error'] } : {}),
          });
        }
        return result;
      };
      const scopeBefore = SCOPE_POSTCHECK_TOOLS.has(name)
        ? skillScopeFingerprint(state.activeSkillScope)
        : null;
      const verifyScopeUnchanged = (result: unknown): unknown => {
        if (scopeBefore !== null && skillScopeFingerprint(state.activeSkillScope) !== scopeBefore) {
          return {
            ok: false,
            skill_scope_changed: true,
            error:
              'The active skill/egress scope changed while this sandbox command was running; the result is rejected. Re-run it under the current scope.',
          };
        }
        return result;
      };
      if (toolsCtx.repairIdempotencyKey && REPAIR_REPLAY_TOOL_NAMES.has(name)) {
        const idemKey = toolsCtx.toolIdemKey(name, undefined, {});
        const replayed = toolsCtx.cachedIdempotentResult(idemKey);
        if (replayed) return observeCapabilityBlocked(replayed);
        const result = verifyScopeUnchanged(await originalExecute(...args));
        if (
          result &&
          typeof result === 'object' &&
          (result as Record<string, unknown>)['ok'] !== false
        ) {
          toolsCtx.rememberIdempotentResult(idemKey, name, result as Record<string, unknown>);
        }
        return observeCapabilityBlocked(result);
      }
      return observeCapabilityBlocked(verifyScopeUnchanged(await originalExecute(...args)));
    };
    guarded[name] = {
      ...toolEntry,
      execute: async (...args: unknown[]) => {
        // Defense in depth: every invocation is authorized against the caller's role profile.
        assertToolAllowedForRole(role, name);
        if (TOOL_SCOPE_MUTEX_NAMES.has(name)) {
          return withScopeMutex(() => invokeGuarded(...args));
        }
        return invokeGuarded(...args);
      },
    };
  }
  return { tools: guarded as ToolSet, state };
}

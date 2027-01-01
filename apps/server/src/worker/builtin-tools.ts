import { join } from 'node:path';
import type { ToolSet } from 'ai';
import {
  AiloraError,
  SHARED_WORKSPACE_ROOT_DIR,
  SUBAGENT_FORBIDDEN_TOOL_NAMES,
  assertToolAllowedForRole,
  isBuiltinSubagentTemplate,
  toolsForSubagentTemplate,
  type AgentToolProfile,
  type SubagentTemplate,
} from '@ailora/protocol';
import { prepareSandboxWorkspaceDir } from '../config/workspace-fs.js';
import { PluginService } from '../db/plugin-store.js';
import type { WorkerExecutionContext, WorkerTaskSpec } from './adapter.js';
import { loadCustomSubagentTemplate } from './custom-agent-templates.js';
import { loadReadHashes } from './run-state.js';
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
  'workspace_snapshot',
  'shell_job',
  'run_tests',
  'run_build',
  'browser',
  'commit_goal_changes',
  'send_email',
  'update_plan',
  'publish',
  'send_message',
]);

function hasEnabledMcpComponentsInDb(db: WorkerExecutionContext['db']): boolean {
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM plugin_components c
         JOIN plugins p ON p.name = c.plugin_name
         WHERE p.enabled = 1
           AND c.component_type = 'mcp'
           AND c.enabled = 1
           AND c.approval_state = 'approved'
           AND c.approved_digest IS NOT NULL
           AND c.approved_digest = c.digest
           AND c.status NOT IN ('invalid', 'unsupported', 'quarantined', 'unavailable', 'needs_approval')`,
      )
      .get() as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * Constructs Ailora's canonical ADR-0123 converged subagent toolset filtered strictly by
 * `toolsForSubagentTemplate(template, ...)` (4 built-in specialist templates `research` 7/8,
 * `worker` 22/23, `browser` 8, `email` 4 + custom `workspace/agents/<slug>.md`).
 * Zero dual-registered legacy tools exist on this surface.
 */
export function createBuiltinWorkerTools(
  spec: WorkerTaskSpec,
  ctx: WorkerExecutionContext,
  options?: BuiltinWorkerToolsOptions,
): {
  readonly tools: ToolSet;
  readonly state: WorkerToolsSessionState;
} {
  const role: AgentToolProfile = spec.agentRole ?? 'worker';
  if (role === 'verifier') {
    throw new AiloraError(
      'ERR_CONFLICT',
      'Clean-Room Verifier role is retired under ADR-0123 and cannot construct tools.',
      { details: { reason: 'legacy_role_retired', run_id: spec.runId } },
    );
  }
  const workspaceDir = prepareSandboxWorkspaceDir(ctx.dataDir, spec.workspaceSubdir);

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

  const template: SubagentTemplate =
    options?.template ??
    (typeof spec.metadata?.['template'] === 'string' && spec.metadata['template'].trim()
      ? (spec.metadata['template'].trim() as SubagentTemplate)
      : 'worker');
  const isInboundEmailOrigin =
    ctx.originChannel === 'inbound_email' || spec.metadata?.['origin_channel'] === 'inbound_email';
  const hasEnabledMcpServers = options?.hasEnabledMcpServers ?? hasEnabledMcpComponentsInDb(ctx.db);
  const sandboxAvailable = ctx.sandboxAvailable ?? Boolean(ctx.sandboxClient);

  let resolvedAllowedTools: string[];
  let effectiveReadOnly =
    options?.readOnly === true || spec.metadata?.['read_only'] === true || template === 'research';
  if (isBuiltinSubagentTemplate(template)) {
    resolvedAllowedTools = toolsForSubagentTemplate(template, {
      hasEnabledMcpServers,
      inboundEmail: isInboundEmailOrigin,
      sandboxAvailable,
    });
  } else if (options?.customTemplateConfig) {
    effectiveReadOnly =
      effectiveReadOnly || options.customTemplateConfig.baseTemplate === 'research';
    resolvedAllowedTools = toolsForSubagentTemplate(template, {
      hasEnabledMcpServers,
      customConfig: options.customTemplateConfig,
      inboundEmail: isInboundEmailOrigin,
      sandboxAvailable,
    });
  } else {
    const customLoaded = loadCustomSubagentTemplate(
      join(ctx.dataDir, SHARED_WORKSPACE_ROOT_DIR),
      template,
      {
        hasEnabledMcpServers,
        inboundEmail: isInboundEmailOrigin,
        sandboxAvailable,
        dataDir: ctx.dataDir,
      },
      ctx.db,
    );
    if (customLoaded) {
      effectiveReadOnly = effectiveReadOnly || customLoaded.baseTemplate === 'research';
      resolvedAllowedTools = [...customLoaded.resolvedTools];
    } else {
      throw new AiloraError(
        'ERR_NOT_FOUND',
        `Unknown subagent template "${template}". Use a built-in template (research, worker, browser, email) or define workspace/agents/${template}.md.`,
        { details: { template, reason: 'unknown_subagent_template' } },
      );
    }
  }

  const toolsCtx = createWorkerToolsContext({
    spec,
    ctx,
    workspaceDir,
    state,
    ...(options?.audioTranscriber ? { audioTranscriber: options.audioTranscriber } : {}),
    ...(options?.apiProtocol ? { apiProtocol: options.apiProtocol } : {}),
    ...(options?.modelCapabilities ? { modelCapabilities: options.modelCapabilities } : {}),
    ...(options?.spillDir ? { spillDir: options.spillDir } : {}),
    ...(options?.mediaScratchDir ? { mediaScratchDir: options.mediaScratchDir } : {}),
    ...(options?.libraryReader ? { libraryReader: options.libraryReader } : {}),
    ...(options?.pdfTextExtractor ? { pdfTextExtractor: options.pdfTextExtractor } : {}),
    ...(options?.localAsrRunner ? { localAsrRunner: options.localAsrRunner } : {}),
    ...(options?.ffprobeRunner ? { ffprobeRunner: options.ffprobeRunner } : {}),
    ...(options?.ffmpegKeyframesRunner
      ? { ffmpegKeyframesRunner: options.ffmpegKeyframesRunner }
      : {}),
    ...(options?.visionFallbackModel ? { visionFallbackModel: options.visionFallbackModel } : {}),
    ...(options?.onPendingVisualObservation
      ? { onPendingVisualObservation: options.onPendingVisualObservation }
      : {}),
  });
  const fsTools = createFsTools(toolsCtx, { readOnly: effectiveReadOnly });
  const skillTools = createSkillTools(toolsCtx);
  const vcsTools = createVcsTools(toolsCtx, { readOnly: effectiveReadOnly });
  const sandboxTools = createSandboxTools(toolsCtx, { readOnly: effectiveReadOnly });
  const externalTools = createExternalTools(toolsCtx);
  const mcpTools = createMcpTools(toolsCtx, { readOnlyOnly: effectiveReadOnly });
  const deliveryTools = createDeliveryTools(toolsCtx);

  const tools: ToolSet = {
    read: fsTools.read,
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
    ...(options?.extraTools ?? {}),
  };

  try {
    new PluginService(ctx.db, ctx.dataDir).ensureRunMcpSnapshot(spec.runId);
  } catch {
    // Minimal harnesses without plugin tables fail closed on MCP calls instead.
  }
  const allowedToolNames = new Set(
    resolvedAllowedTools.filter((name) => !SUBAGENT_FORBIDDEN_TOOL_NAMES.has(name)),
  );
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
  for (const [name, entry] of Object.entries(tools)) {
    // ADR-0040 / ADR-0123 structural profile + template boundary: tools outside the
    // resolved template toolset or forbidden for subagents are never exposed here.
    if (SUBAGENT_FORBIDDEN_TOOL_NAMES.has(name)) continue;
    if (!shouldExposeWorkerSessionTool(name, allowedToolNames)) continue;
    // Goal CAS commit is visible only to a Run explicitly bound to a Goal workspace.
    if (name === 'commit_goal_changes' && !goalBound) continue;
    // ADR-0100: inbound-email runs never install persistent custom skill playbooks, execute
    // unsandboxed host git binaries, or initiate unconfirmed MCP discovery probes/spawns.
    if (isInboundEmailOrigin && (name === 'save_skill' || name === 'git' || name === 'mcp')) {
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
      const shellJobCleanupExempt =
        name === 'shell_job' &&
        args[0] !== null &&
        typeof args[0] === 'object' &&
        ((args[0] as { action?: unknown }).action === 'kill' ||
          (args[0] as { action?: unknown }).action === 'list');
      if (
        state.sandboxScopeCleanupFailed &&
        SANDBOX_TOOLS_BLOCKED_ON_SCOPE_CLEANUP_FAILURE.has(name) &&
        !shellJobCleanupExempt
      ) {
        return {
          ok: false,
          skill_scope_cleanup_failed: true,
          error:
            'Sandbox tools are blocked until earlier sandbox jobs are confirmed stopped. Retry read_skill (or shell_job(action="kill")) to finish cleanup, or report back to the user.',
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

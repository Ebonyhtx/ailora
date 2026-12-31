import type { ToolSet } from 'ai';
import { toolsForMainAgent } from '@ailora/protocol';
import { createInlineMemoryTools } from './inline-memory-tools.js';
import { createCollectionEmailTools } from './tools/collection-email-tools.js';
import { createMemoryGoalTools } from './tools/memory-goal-tools.js';
import { createConvergedSubagentTools } from './tools/run-tools.js';
import { createTurnCardState, type InteractionToolsContext } from './tools/shared.js';
import { createWorkspaceSystemTools } from './tools/workspace-system-tools.js';

export { deriveDelegatedTitle } from './tool-helpers.js';
export type {
  DeferredTurnCard,
  InteractionToolsContext,
  RunControlFn,
  RunControlResult,
} from './tools/shared.js';
export {
  resolveDelegateRuntimeSelection,
  type DelegateRuntimeSelection,
  type DelegateRuntimeSelectionResult,
} from './tools/delegate-runtime.js';

/**
 * ADR-0123 Stage 0.2: Constructs the converged `main`-profile interaction & orchestration
 * toolset with ZERO dual-registration:
 * - `recall` (messages | episodes | runs | all)
 * - `memory` (set_preference | rename | edit_doc | tidy; stripped on `inbound_email`)
 * - `present` (media | question | setup; `setup` fail-closed on `inbound_email`)
 * - `manage_goals` (stripped on `inbound_email`)
 * - `manage_schedules`
 * - `manage_plugins` (stripped on `inbound_email`)
 * - `web_fetch`
 * - `spawn_subagent`, `send_message`, `manage_subagents`
 * Plus optional injected `ctx.mainWorkspaceTools` (`read`, `write`, `edit`, `glob`, `grep`,
 * `shell`, `web_search`, `read_skill`, `publish`, conditional `mcp`) filtered strictly through
 * `toolsForMainAgent()` so the total is exact 19 base / 20 max with deferred `mcp`.
 */
export function createInteractionAgentTools(ctx: InteractionToolsContext): ToolSet {
  const turnCardState = createTurnCardState();
  const workspaceSystemTools = createWorkspaceSystemTools(ctx, turnCardState);
  const collectionEmailTools = createCollectionEmailTools(ctx);
  const runTools = createConvergedSubagentTools(ctx);
  const memoryGoalTools = createMemoryGoalTools(ctx, turnCardState);

  const inboundEmail = ctx.originChannel === 'inbound_email';
  const assembled: ToolSet = {
    ...(ctx.mainWorkspaceTools ?? {}),
    recall: memoryGoalTools.recall,
    ...(inboundEmail ? {} : createInlineMemoryTools(ctx)),
    present: workspaceSystemTools.present,
    ...(memoryGoalTools.manage_goals ? { manage_goals: memoryGoalTools.manage_goals } : {}),
    manage_schedules: memoryGoalTools.manage_schedules,
    ...(workspaceSystemTools.manage_plugins
      ? { manage_plugins: workspaceSystemTools.manage_plugins }
      : {}),
    web_fetch: collectionEmailTools.web_fetch,
    spawn_subagent: runTools.spawn_subagent,
    send_message: runTools.send_message,
    manage_subagents: runTools.manage_subagents,
  };

  const allowed = new Set(
    toolsForMainAgent({
      hasEnabledMcpServers: Boolean(ctx.mainWorkspaceTools && 'mcp' in ctx.mainWorkspaceTools),
      inboundEmail,
      sandboxAvailable: true,
    }),
  );

  const filtered: ToolSet = {};
  for (const [name, definition] of Object.entries(assembled)) {
    if (allowed.has(name)) {
      filtered[name] = definition;
    }
  }
  return filtered;
}

import type { ToolSet } from 'ai';
import { createInlineMemoryTools } from './inline-memory-tools.js';
import { createCollectionEmailTools } from './tools/collection-email-tools.js';
import { createMemoryGoalTools } from './tools/memory-goal-tools.js';
import { createRunTools } from './tools/run-tools.js';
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
 * Constructs the pure conversational, desk-state, and orchestration primitives for the
 * one Agent Core (`present_question`, `present_media`, `manage_watch`, `manage_commitment`,
 * `delegate_worker`, `steer_worker`, `inspect_worker`, inline-memory edits).
 * File editing, HTML/document production, web browsing, and autonomous multi-step tasks
 * execute inside durable Tasks instead of cluttering the conversation with CRUD tools.
 */
export function createInteractionAgentTools(ctx: InteractionToolsContext): ToolSet {
  const turnCardState = createTurnCardState();
  const workspaceSystemTools = createWorkspaceSystemTools(ctx, turnCardState);
  const collectionEmailTools = createCollectionEmailTools(ctx, turnCardState);
  const runTools = createRunTools(ctx);
  const memoryGoalTools = createMemoryGoalTools(ctx, turnCardState);

  return {
    manage_plugin: workspaceSystemTools.manage_plugin,
    present_question: workspaceSystemTools.present_question,
    ...(collectionEmailTools.present_setup_card
      ? { present_setup_card: collectionEmailTools.present_setup_card }
      : {}),
    present_media: workspaceSystemTools.present_media,
    delegate_worker: runTools.delegate_worker,
    ...(ctx.originChannel === 'inbound_email' ? {} : createInlineMemoryTools(ctx)),
    steer_worker: runTools.steer_worker,
    inspect_worker: runTools.inspect_worker,
    read_webpage: collectionEmailTools.read_webpage,
    recall_messages: memoryGoalTools.recall_messages,
    recall_episodes: memoryGoalTools.recall_episodes,
    recall_run_logs: runTools.recall_run_logs,
    manage_collection_trash: collectionEmailTools.manage_collection_trash,
    ...(memoryGoalTools.manage_watch ? { manage_watch: memoryGoalTools.manage_watch } : {}),
    manage_commitment: memoryGoalTools.manage_commitment,
  };
}

import type { AgentToolProfile, ToolMetadata } from '@ailora/protocol';

/**
 * Tool metadata is the executable contract for the Turn profile (`ADR-0021`).
 * A Turn registers only tools whose `profile` contains `conversation`; any tool that
 * writes files, runs commands, or reaches the outside world must be `durable` and can
 * only run inside a Task.
 */
export const CHAT_TOOL_METADATA: Readonly<Record<string, ToolMetadata>> = {
  present_question: {
    name: 'present_question',
    execution: 'inline',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 16_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  present_media: {
    name: 'present_media',
    execution: 'inline',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 32_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  delegate_worker: {
    name: 'delegate_worker',
    execution: 'inline',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 8_000,
    idempotency: 'required',
    profile: ['conversation'],
  },
  steer_worker: {
    name: 'steer_worker',
    execution: 'inline',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 8_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  inspect_worker: {
    name: 'inspect_worker',
    execution: 'inline',
    read_only: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 24_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  read_webpage: {
    name: 'read_webpage',
    execution: 'inline',
    read_only: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 32_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  recall_messages: {
    name: 'recall_messages',
    execution: 'inline',
    read_only: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 24_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  manage_collection_trash: {
    name: 'manage_collection_trash',
    execution: 'inline',
    read_only: false,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
    max_output_bytes: 24_000,
    idempotency: 'required',
    profile: ['conversation'],
  },
  manage_watch: {
    name: 'manage_watch',
    execution: 'inline',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  manage_commitment: {
    name: 'manage_commitment',
    execution: 'inline',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  update_preference: {
    name: 'update_preference',
    execution: 'inline_memory',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 12_000,
    idempotency: 'required',
    profile: ['conversation'],
  },
  update_companion_name: {
    name: 'update_companion_name',
    execution: 'inline_memory',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 8_000,
    idempotency: 'required',
    profile: ['conversation'],
  },
  tidy_memory: {
    name: 'tidy_memory',
    execution: 'inline_memory',
    read_only: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
    profile: ['conversation'],
  },
  propose_personality_edit: {
    name: 'propose_personality_edit',
    execution: 'inline_memory',
    read_only: false,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'memory',
    max_output_bytes: 24_000,
    idempotency: 'required',
    profile: ['conversation'],
  },
};

export function toolMetadataFor(name: string): ToolMetadata | undefined {
  return CHAT_TOOL_METADATA[name];
}

export function toolsForProfile<T extends Record<string, unknown>>(
  tools: T,
  profile: AgentToolProfile,
): T {
  const allowed = new Set(
    Object.values(CHAT_TOOL_METADATA)
      .filter((meta) => meta.profile.includes(profile))
      .map((meta) => meta.name),
  );
  return Object.fromEntries(Object.entries(tools).filter(([name]) => allowed.has(name))) as T;
}

/**
 * A Turn records a lightweight completed Run only when a tool actually touched the local
 * workspace (for example a recycle-bin restore). Memory edits, presentations, delegation,
 * and reads stay pure Turn actions and never fabricate a Run.
 */
export function toolRequiresRecordedRun(name: string): boolean {
  const meta = toolMetadataFor(name);
  if (!meta) return true;
  return ['workspace', 'external', 'payment'].includes(meta.side_effect_scope);
}

export function isInlineMemoryTool(name: string): boolean {
  return toolMetadataFor(name)?.execution === 'inline_memory';
}

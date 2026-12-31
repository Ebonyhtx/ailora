import {
  chatToolMetadata,
  toolsForMainAgent,
  type AgentToolProfile,
  type MainAgentToolsetOptions,
  type ToolMetadata,
} from '@ailora/protocol';

/**
 * Tool metadata is the executable contract for the `main` role profile (`ADR-0021`,
 * `ADR-0034`, `ADR-0040`, converged by `ADR-0123` Stage 0.2). A Main turn mounts ONLY
 * the exact 19/20 tools from `toolsForMainAgent()` (`TOOL_REGISTRY` `main` profile).
 */
export const CHAT_TOOL_METADATA: Readonly<Record<string, ToolMetadata>> =
  Object.freeze(chatToolMetadata());

export function toolMetadataFor(name: string): ToolMetadata | undefined {
  return CHAT_TOOL_METADATA[name];
}

export function toolsForProfile<T extends Record<string, unknown>>(
  tools: T,
  profile: AgentToolProfile,
  options?: MainAgentToolsetOptions | undefined,
): T {
  const allowed = new Set(
    profile === 'main' && options !== undefined
      ? toolsForMainAgent(options)
      : Object.values(CHAT_TOOL_METADATA)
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

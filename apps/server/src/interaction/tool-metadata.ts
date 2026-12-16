import { chatToolMetadata, type AgentToolProfile, type ToolMetadata } from '@ailora/protocol';

/**
 * Tool metadata is the executable contract for the `main` role profile (`ADR-0021`,
 * `ADR-0034`, `ADR-0040`). A Turn registers only tools whose `profile` contains `main`;
 * presentation, dispatch and inline-memory tools belong exclusively to `main`. Worker-layer
 * roles (`coordinator` / `worker` / `verifier`) use their own closed tool profiles. The
 * single source of truth is `@ailora/protocol`'s `TOOL_REGISTRY`; this module exposes the
 * `main`-profile projection.
 */
export const CHAT_TOOL_METADATA: Readonly<Record<string, ToolMetadata>> =
  Object.freeze(chatToolMetadata());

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

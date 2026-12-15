import { createHash } from 'node:crypto';
import type { FocusMode } from '@ailora/protocol';

const MAX_PINNED_MEMORY_CHARS = 16_000;

export interface PromptContextInput {
  readonly systemContract: string;
  readonly characterPersona: string;
  readonly toolSchemasJson: string;
  readonly pinnedCoreMemory: string;
  readonly threadSummary?: string | undefined;
  readonly localDate: string;
  readonly focusMode: FocusMode;
  readonly activeRunDelta?: string | undefined;
  readonly archivalClaims?: readonly string[] | undefined;
  readonly recentTurnsText?: string | undefined;
  /** Line-level deltas for memory/portrait docs changed since the previous turn. */
  readonly memoryUpdate?: string | undefined;
}

export interface ComposedPromptState {
  /** Cache-friendly immutable prefix (`system + persona + tools + pinned core memory`). */
  readonly immutablePrefix: string;
  readonly prefixSha256: string;
  readonly semiStaticAnchor: string;
  /** Per-turn volatile suffix (`date + focusMode + activeRun + archival recall + turns`). */
  readonly dynamicSuffix: string;
}

/**
 * Separates immutable prompt prefix from volatile turn suffix to maximize provider KV prompt caching
 * (`docs/02-architecture.md` Section 2 & `docs/05-tech-stack.md` Section 3).
 */
export function buildPrefixStablePrompt(input: PromptContextInput): ComposedPromptState {
  const cappedMemory =
    input.pinnedCoreMemory.length > MAX_PINNED_MEMORY_CHARS
      ? input.pinnedCoreMemory.slice(0, MAX_PINNED_MEMORY_CHARS)
      : input.pinnedCoreMemory;

  const immutablePrefix = [
    '<system_contract>',
    input.systemContract.trim(),
    '</system_contract>',
    '<character_persona>',
    input.characterPersona.trim(),
    '</character_persona>',
    '<tool_schemas>',
    input.toolSchemasJson.trim(),
    '</tool_schemas>',
    '<pinned_core_memory>',
    cappedMemory.trim(),
    '</pinned_core_memory>',
  ].join('\n');

  const prefixSha256 = createHash('sha256').update(immutablePrefix, 'utf8').digest('hex');

  const semiStaticAnchor = input.threadSummary?.trim()
    ? `<thread_summary>\n${input.threadSummary.trim()}\n</thread_summary>`
    : '';

  const dynamicParts: string[] = [
    `<turn_context date="${input.localDate}" focus_mode="${input.focusMode}" />`,
  ];

  if (input.activeRunDelta?.trim()) {
    dynamicParts.push(`<active_run_delta>\n${input.activeRunDelta.trim()}\n</active_run_delta>`);
  }
  if (input.archivalClaims && input.archivalClaims.length > 0) {
    dynamicParts.push(
      `<recalled_claims>\n${input.archivalClaims.map((c) => `- ${c}`).join('\n')}\n</recalled_claims>`,
    );
  }
  if (input.recentTurnsText?.trim()) {
    dynamicParts.push(`<recent_turns>\n${input.recentTurnsText.trim()}\n</recent_turns>`);
  }
  if (input.memoryUpdate?.trim()) {
    dynamicParts.push(input.memoryUpdate.trim());
  }

  return {
    immutablePrefix,
    prefixSha256,
    semiStaticAnchor,
    dynamicSuffix: dynamicParts.join('\n'),
  };
}

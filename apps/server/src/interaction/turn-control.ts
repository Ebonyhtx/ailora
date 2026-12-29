/**
 * Control-plane fast paths (`ADR-0021`).
 *
 * These are explicit commands and safety controls only. They deliberately do not guess
 * whether a sentence "sounds like" a document, app, or research request: that decision
 * belongs to the one Agent Core and its `delegate_worker` tool.
 */
export type TurnControl =
  | { readonly kind: 'stop' }
  | { readonly kind: 'pause' }
  | { readonly kind: 'run'; readonly intent: string }
  | { readonly kind: 'direct' };

export function resolveTurnControl(text: string, forceDurableRun = false): TurnControl {
  const trimmed = text.trim();
  if (/^\/(?:stop|cancel)(?:\s|$)/i.test(trimmed)) {
    return { kind: 'stop' };
  }
  if (/^\/pause(?:\s|$)/i.test(trimmed)) {
    return { kind: 'pause' };
  }
  if (/^\/run(?:\s|$)/i.test(trimmed)) {
    return { kind: 'run', intent: trimmed.replace(/^\/run\s*/i, '').trim() };
  }
  if (forceDurableRun) {
    return { kind: 'run', intent: trimmed };
  }
  return { kind: 'direct' };
}

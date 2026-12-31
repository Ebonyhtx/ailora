/**
 * Control-plane fast paths (`ADR-0021`, revised by `ADR-0123`).
 *
 * These are explicit stop/pause safety controls only. The legacy `/run` `delegate_worker`
 * shortcut is retired under ADR-0123: the unified `AgentLoop` decides inline execution vs.
 * `spawn_subagent` directly from first principles.
 */
export type TurnControl =
  | { readonly kind: 'stop' }
  | { readonly kind: 'pause' }
  /** @deprecated ADR-0123: retained temporarily until `main-turn-router.ts` drops legacy `/run` checks. */
  | { readonly kind: 'run'; readonly intent: string }
  | { readonly kind: 'direct' };

export function resolveTurnControl(text: string, _forceDurableRun = false): TurnControl {
  void _forceDurableRun;
  const trimmed = text.trim();
  if (/^\/(?:stop|cancel)(?:\s|$)/i.test(trimmed)) {
    return { kind: 'stop' };
  }
  if (/^\/pause(?:\s|$)/i.test(trimmed)) {
    return { kind: 'pause' };
  }
  return { kind: 'direct' };
}

import type { ProgressState } from '@ailora/protocol';

/**
 * Runtime-driven progress event produced by orchestrator/worker runtime events (ADR-0041 §10).
 * It only carries a fixed five-state key and an internal reason tag — never user-visible prose.
 */
export interface RuntimeProgressEvent {
  readonly threadId: string;
  readonly runId: string;
  readonly state: ProgressState;
  readonly reason: string;
  readonly isRoot?: boolean | undefined;
  readonly terminal?: boolean | undefined;
}

export type RuntimeProgressCallback = (event: RuntimeProgressEvent) => void;

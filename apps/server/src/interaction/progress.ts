import type { ProgressState } from '@ailora/protocol';

export interface ProgressNote {
  readonly threadId: string;
  readonly runId: string;
  readonly state: ProgressState;
  readonly reason: string;
  readonly isRoot?: boolean | undefined;
  readonly terminal?: boolean | undefined;
  readonly at?: string | undefined;
}

export interface ProgressSnapshot {
  readonly threadId: string | null;
  readonly state: ProgressState;
  readonly activeRunId: string | null;
  readonly updatedAt: string;
}

export interface ThreadProgressCoordinatorOptions {
  /** Minimum time a displayed state stays visible before a lower-priority state replaces it. */
  readonly minDwellMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly onEmit: (snapshot: ProgressSnapshot) => void;
}

interface ProgressEntry {
  runId: string;
  threadId: string;
  state: ProgressState;
  reason: string;
  isRoot: boolean;
  settled: boolean;
  updatedAt: number;
  updatedAtIso: string;
}

const PROGRESS_PRIORITY: Readonly<Record<ProgressState, number>> = {
  idle: 0,
  working: 1,
  checking: 2,
  awaiting_user: 3,
  needs_attention: 4,
};

function isHigherOrEqual(next: ProgressState, previous: ProgressState): boolean {
  return PROGRESS_PRIORITY[next] >= PROGRESS_PRIORITY[previous];
}

/**
 * Aggregates runtime progress events into the five user-visible system-chrome states
 * (`working | checking | awaiting_user | needs_attention | idle`).
 *
 * Rules (ADR-0041 §10):
 * - priority: needs_attention > awaiting_user > checking > working > idle;
 * - upgrades (including checking and user-attention states) publish immediately;
 * - downgrades wait for the minimum dwell so short checks / transitions do not flicker;
 * - retries/repairs only emit `working`; failures never flash;
 * - terminal `idle` clears a run's entry; settled attention states persist until a new run
 *   starts, the approval/user action resolves, or the run is cleared.
 * No subagent prose ever enters this progress coordinator; only state keys and internal reason tags.
 */
export class ThreadProgressCoordinator {
  private readonly entries = new Map<string, ProgressEntry>();
  private readonly minDwellMs: number;
  private readonly now: () => number;
  private readonly onEmit: (snapshot: ProgressSnapshot) => void;

  private displayed: ProgressSnapshot = {
    threadId: null,
    state: 'idle',
    activeRunId: null,
    updatedAt: new Date().toISOString(),
  };
  private lastEmitAt = 0;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: ThreadProgressCoordinatorOptions) {
    this.minDwellMs = Math.max(0, options.minDwellMs ?? 220);
    this.now = options.now ?? (() => Date.now());
    this.onEmit = options.onEmit;
  }

  note(note: ProgressNote): void {
    const nowMs = note.at ? Date.parse(note.at) : this.now();
    const safeNow = Number.isFinite(nowMs) ? nowMs : this.now();
    const updatedAtIso = new Date(safeNow).toISOString();
    const existing = this.entries.get(note.runId);
    const effectiveRoot = note.isRoot ?? existing?.isRoot ?? true;

    if (note.terminal === true) {
      if (note.state === 'idle' || !effectiveRoot) {
        this.entries.delete(note.runId);
      } else {
        this.entries.set(note.runId, {
          runId: note.runId,
          threadId: note.threadId,
          state: note.state,
          reason: note.reason,
          isRoot: true,
          settled: true,
          updatedAt: safeNow,
          updatedAtIso,
        });
      }
      this.recompute(safeNow);
      return;
    }

    // Defense in depth (ADR-0041 §10): only root runs may surface user-attention states.
    // Child/subagent events can never raise awaiting_user/needs_attention in the chrome.
    if (!effectiveRoot && (note.state === 'needs_attention' || note.state === 'awaiting_user')) {
      return;
    }

    if (note.state === 'working' && note.reason === 'run_started') {
      // Starting a fresh task clears previously settled attention banners in the same thread.
      for (const [runId, entry] of this.entries) {
        if (entry.threadId === note.threadId && entry.settled && runId !== note.runId) {
          this.entries.delete(runId);
        }
      }
    }

    this.entries.set(note.runId, {
      runId: note.runId,
      threadId: note.threadId,
      state: note.state,
      reason: note.reason,
      isRoot: effectiveRoot,
      settled: note.state === 'needs_attention' || note.state === 'awaiting_user',
      updatedAt: safeNow,
      updatedAtIso,
    });
    this.recompute(safeNow);
  }

  getSnapshot(): ProgressSnapshot {
    return this.computeDesired();
  }

  getDisplayedState(): ProgressState {
    return this.displayed.state;
  }

  /**
   * Clears settled `needs_attention` prompts when the user acknowledges them. Active
   * working/checking runs and real awaiting-user gates remain untouched, and the resulting
   * state is published immediately so reconnects do not resurrect the dismissed prompt.
   */
  dismissNeedsAttention(threadId?: string): ProgressSnapshot {
    let removed = false;
    for (const [runId, entry] of this.entries) {
      if (threadId && entry.threadId !== threadId) continue;
      if (entry.state !== 'needs_attention') continue;
      this.entries.delete(runId);
      removed = true;
    }
    if (removed) {
      this.flush();
    }
    return this.computeDesired();
  }

  /** Forces any dwell-deferred transition to publish immediately (tests / shutdown flush). */
  flush(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    const desired = this.computeDesired();
    if (
      desired.state !== this.displayed.state ||
      desired.activeRunId !== this.displayed.activeRunId
    ) {
      this.publish(desired, this.now());
    }
  }

  dispose(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

  private computeDesired(): ProgressSnapshot {
    let winner: ProgressEntry | null = null;
    for (const entry of this.entries.values()) {
      if (!winner) {
        winner = entry;
        continue;
      }
      const entryPriority = PROGRESS_PRIORITY[entry.state];
      const winnerPriority = PROGRESS_PRIORITY[winner.state];
      if (
        entryPriority > winnerPriority ||
        (entryPriority === winnerPriority && entry.updatedAt > winner.updatedAt)
      ) {
        winner = entry;
      }
    }
    if (!winner) {
      return {
        threadId: null,
        state: 'idle',
        activeRunId: null,
        updatedAt:
          this.displayed.state === 'idle'
            ? this.displayed.updatedAt
            : new Date(this.now()).toISOString(),
      };
    }
    return {
      threadId: winner.threadId,
      state: winner.state,
      activeRunId: winner.runId,
      updatedAt: winner.updatedAtIso,
    };
  }

  private recompute(nowMs: number): void {
    const desired = this.computeDesired();
    if (
      desired.state === this.displayed.state &&
      desired.activeRunId === this.displayed.activeRunId
    ) {
      return;
    }
    const elapsed = nowMs - this.lastEmitAt;
    const mustPublishNow =
      this.minDwellMs <= 0 ||
      this.displayed.state === 'idle' ||
      isHigherOrEqual(desired.state, this.displayed.state) ||
      elapsed >= this.minDwellMs;
    if (mustPublishNow) {
      if (this.pendingTimer) {
        clearTimeout(this.pendingTimer);
        this.pendingTimer = null;
      }
      this.publish(desired, nowMs);
      return;
    }
    // Downgrade inside the dwell window: defer until the current state has been visible long enough.
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    const remaining = Math.max(0, this.minDwellMs - elapsed);
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      const current = this.computeDesired();
      if (
        current.state !== this.displayed.state ||
        current.activeRunId !== this.displayed.activeRunId
      ) {
        this.publish(current, this.now());
      }
    }, remaining);
    this.pendingTimer.unref?.();
  }

  private publish(snapshot: ProgressSnapshot, nowMs: number): void {
    this.displayed = snapshot;
    this.lastEmitAt = nowMs;
    this.onEmit(snapshot);
  }
}

import { describe, expect, it, vi } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { RealtimeWsHub, ThreadProgressCoordinator } from '../interaction/index.js';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('apps/server Phase 5 five-state progress coordinator', () => {
  it('publishes working/checking upgrades immediately and defers downgrades by the minimum dwell', async () => {
    const emissions: Array<{ state: string; runId: string | null }> = [];
    const coordinator = new ThreadProgressCoordinator({
      minDwellMs: 35,
      onEmit: (snapshot) => {
        emissions.push({ state: snapshot.state, runId: snapshot.activeRunId });
      },
    });
    try {
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_1',
        state: 'working',
        reason: 'run_dispatched',
        isRoot: true,
      });
      expect(emissions.at(-1)).toEqual({ state: 'working', runId: 'run_1' });

      // Duplicate working events are deduplicated (no flicker/extra frame).
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_1',
        state: 'working',
        reason: 'run_started',
        isRoot: true,
      });
      expect(emissions).toHaveLength(1);

      // Upgrade to checking is visible immediately.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_1',
        state: 'checking',
        reason: 'deterministic_check',
      });
      expect(emissions.at(-1)).toEqual({ state: 'checking', runId: 'run_1' });

      // Retry/repair downgrade waits until checking has been visible for minDwellMs.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_1',
        state: 'working',
        reason: 'repair_retry',
      });
      expect(coordinator.getSnapshot().state).toBe('working');
      expect(coordinator.getDisplayedState()).toBe('checking');
      expect(emissions.at(-1)?.state).toBe('checking');
      await wait(70);
      expect(coordinator.getDisplayedState()).toBe('working');
      expect(emissions.at(-1)?.state).toBe('working');

      // Completion clears the run entry and returns to idle after dwell.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_1',
        state: 'idle',
        reason: 'delivery_complete',
        terminal: true,
      });
      await wait(70);
      expect(coordinator.getDisplayedState()).toBe('idle');
      expect(coordinator.getSnapshot()).toMatchObject({ state: 'idle', activeRunId: null });
    } finally {
      coordinator.dispose();
    }
  });

  it('enforces the default 220ms minimum dwell on downgrades', () => {
    vi.useFakeTimers();
    const emissions: Array<{ state: string; runId: string | null }> = [];
    const coordinator = new ThreadProgressCoordinator({
      onEmit: (snapshot) => {
        emissions.push({ state: snapshot.state, runId: snapshot.activeRunId });
      },
    });
    try {
      vi.setSystemTime(new Date('2026-12-17T09:00:00.000Z'));
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_dwell',
        state: 'working',
        reason: 'run_started',
        isRoot: true,
      });
      expect(emissions.at(-1)?.state).toBe('working');

      vi.advanceTimersByTime(100);
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_dwell',
        state: 'checking',
        reason: 'deterministic_check',
        isRoot: true,
      });
      expect(coordinator.getDisplayedState()).toBe('checking');

      // Downgrade back to working during checks waits for the default 220ms dwell.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_dwell',
        state: 'working',
        reason: 'repair_retry',
        isRoot: true,
      });
      expect(coordinator.getDisplayedState()).toBe('checking');
      vi.advanceTimersByTime(219);
      expect(coordinator.getDisplayedState()).toBe('checking');
      vi.advanceTimersByTime(1);
      expect(coordinator.getDisplayedState()).toBe('working');
      expect(emissions.at(-1)?.state).toBe('working');
    } finally {
      coordinator.dispose();
      vi.useRealTimers();
    }
  });

  it('aggregates concurrent runs by priority and only root runs surface attention states', () => {
    const emissions: Array<{ state: string; runId: string | null }> = [];
    const coordinator = new ThreadProgressCoordinator({
      minDwellMs: 0,
      onEmit: (snapshot) => {
        emissions.push({ state: snapshot.state, runId: snapshot.activeRunId });
      },
    });
    try {
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_w',
        state: 'working',
        reason: 'run_started',
      });
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_v',
        state: 'checking',
        reason: 'verifier',
      });
      expect(coordinator.getSnapshot()).toMatchObject({ state: 'checking', activeRunId: 'run_v' });

      // Child runs can never raise user-attention states in the chrome (defense in depth).
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_child_attention',
        state: 'needs_attention',
        reason: 'billing_pause',
        isRoot: false,
      });
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_child_approval',
        state: 'awaiting_user',
        reason: 'approval_required',
        isRoot: false,
      });
      expect(coordinator.getSnapshot()).toMatchObject({ state: 'checking', activeRunId: 'run_v' });

      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_w',
        state: 'awaiting_user',
        reason: 'approval_required',
        isRoot: true,
      });
      expect(coordinator.getSnapshot()).toMatchObject({
        state: 'awaiting_user',
        activeRunId: 'run_w',
      });

      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_c',
        state: 'needs_attention',
        reason: 'billing_pause',
        isRoot: true,
      });
      expect(coordinator.getSnapshot()).toMatchObject({
        state: 'needs_attention',
        activeRunId: 'run_c',
      });

      // Child terminal idle never clears a root attention banner.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_v',
        state: 'idle',
        reason: 'child_settled',
        terminal: true,
        isRoot: false,
      });
      expect(coordinator.getSnapshot().state).toBe('needs_attention');

      // Approving clears the awaiting entry for that run; needs_attention remains highest.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_w',
        state: 'working',
        reason: 'approval_approved',
        isRoot: true,
      });
      expect(coordinator.getSnapshot().state).toBe('needs_attention');

      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_c',
        state: 'idle',
        reason: 'delivery_complete',
        terminal: true,
        isRoot: true,
      });
      expect(coordinator.getSnapshot()).toMatchObject({ state: 'working', activeRunId: 'run_w' });

      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_w',
        state: 'idle',
        reason: 'delivery_complete',
        terminal: true,
        isRoot: true,
      });
      expect(coordinator.getSnapshot()).toMatchObject({ state: 'idle', activeRunId: null });
      expect(emissions.some((entry) => entry.state === 'needs_attention')).toBe(true);
    } finally {
      coordinator.dispose();
    }
  });

  it('keeps settled attention until a fresh run starts in the same thread, and never emits subagent copy', () => {
    const emissions: Array<{ state: string; activeRunId: string | null }> = [];
    const coordinator = new ThreadProgressCoordinator({
      minDwellMs: 0,
      onEmit: (snapshot) => {
        emissions.push({ state: snapshot.state, activeRunId: snapshot.activeRunId });
      },
    });
    try {
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_a',
        state: 'needs_attention',
        reason: 'verifier_unavailable',
        isRoot: true,
        terminal: true,
      });
      expect(coordinator.getSnapshot().state).toBe('needs_attention');

      // A non-start event on another run does not clear the settled attention banner.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_b',
        state: 'working',
        reason: 'repair_retry',
        isRoot: true,
      });
      expect(coordinator.getSnapshot().state).toBe('needs_attention');

      // Starting a brand-new run clears the old banner and publishes working for the new run.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_b',
        state: 'working',
        reason: 'run_started',
        isRoot: true,
      });
      expect(coordinator.getSnapshot()).toMatchObject({ state: 'working', activeRunId: 'run_b' });
      expect(Object.keys(emissions[0] ?? {})).toEqual(['state', 'activeRunId']);
      coordinator.flush();
      expect(['working', 'checking', 'awaiting_user', 'needs_attention', 'idle']).toContain(
        coordinator.getDisplayedState(),
      );
    } finally {
      coordinator.dispose();
    }
  });

  it('dismisses settled needs_attention prompts on user acknowledgement without clearing active work', () => {
    const emissions: Array<{ state: string; activeRunId: string | null }> = [];
    const coordinator = new ThreadProgressCoordinator({
      minDwellMs: 0,
      onEmit: (snapshot) => {
        emissions.push({ state: snapshot.state, activeRunId: snapshot.activeRunId });
      },
    });
    try {
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_failed_env',
        state: 'needs_attention',
        reason: 'env_unavailable',
        isRoot: true,
        terminal: true,
      });
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_live',
        state: 'working',
        reason: 'repair_retry',
        isRoot: true,
      });
      expect(coordinator.getSnapshot()).toMatchObject({
        state: 'needs_attention',
        activeRunId: 'run_failed_env',
      });

      // Another thread's dismissal never clears this thread's prompt.
      expect(coordinator.dismissNeedsAttention('thread_other')).toMatchObject({
        state: 'needs_attention',
        activeRunId: 'run_failed_env',
      });

      expect(coordinator.dismissNeedsAttention('thread_main')).toMatchObject({
        state: 'working',
        activeRunId: 'run_live',
      });
      expect(emissions.at(-1)).toEqual({ state: 'working', activeRunId: 'run_live' });

      // Dismissal is scoped to needs_attention: real awaiting-user gates stay visible.
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_live',
        state: 'awaiting_user',
        reason: 'approval_required',
        isRoot: true,
      });
      expect(coordinator.dismissNeedsAttention('thread_main')).toMatchObject({
        state: 'awaiting_user',
        activeRunId: 'run_live',
      });

      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_live',
        state: 'idle',
        reason: 'delivery_complete',
        isRoot: true,
        terminal: true,
      });
      expect(coordinator.getSnapshot()).toMatchObject({ state: 'idle', activeRunId: null });
      expect(emissions.at(-1)).toEqual({ state: 'idle', activeRunId: null });
    } finally {
      coordinator.dispose();
    }
  });

  it('publishes dismissal immediately even inside the default 220ms downgrade dwell', () => {
    vi.useFakeTimers();
    const emissions: Array<{ state: string; activeRunId: string | null }> = [];
    const coordinator = new ThreadProgressCoordinator({
      onEmit: (snapshot) => {
        emissions.push({ state: snapshot.state, activeRunId: snapshot.activeRunId });
      },
    });
    try {
      vi.setSystemTime(new Date('2026-12-17T09:00:00.000Z'));
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_failed_env',
        state: 'needs_attention',
        reason: 'env_unavailable',
        isRoot: true,
        terminal: true,
      });
      expect(emissions.at(-1)).toEqual({ state: 'needs_attention', activeRunId: 'run_failed_env' });

      vi.advanceTimersByTime(50);
      coordinator.note({
        threadId: 'thread_main',
        runId: 'run_live',
        state: 'working',
        reason: 'repair_retry',
        isRoot: true,
      });
      // The working downgrade is still queued behind the default dwell.
      expect(coordinator.getDisplayedState()).toBe('needs_attention');
      expect(emissions).toHaveLength(1);

      expect(coordinator.dismissNeedsAttention('thread_main')).toMatchObject({
        state: 'working',
        activeRunId: 'run_live',
      });
      expect(coordinator.getDisplayedState()).toBe('working');
      expect(emissions.at(-1)).toEqual({ state: 'working', activeRunId: 'run_live' });

      // The cancelled dwell timer must not republish or flicker later.
      vi.advanceTimersByTime(220);
      expect(emissions).toHaveLength(2);
    } finally {
      coordinator.dispose();
      vi.useRealTimers();
    }
  });

  it('ws hub broadcasts progress.state frames and exposes the latest progress frame', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    runMigrations(db);
    try {
      const hub = new RealtimeWsHub(db);
      expect(hub.getProgressFrame()).toMatchObject({
        kind: 'progress.state',
        state: 'idle',
        active_run_id: null,
      });
      const sent: string[] = [];
      hub.addClient({
        readyState: 1,
        send(data: string) {
          sent.push(data);
        },
      });
      hub.emitProgress('checking', '2026-12-17T09:00:00.000Z', 'run_1');
      expect(sent).toHaveLength(1);
      expect(JSON.parse(sent[0]!)).toEqual({
        kind: 'progress.state',
        state: 'checking',
        updated_at: '2026-12-17T09:00:00.000Z',
        active_run_id: 'run_1',
      });
      expect(hub.getProgressFrame()).toMatchObject({
        state: 'checking',
        active_run_id: 'run_1',
      });
      hub.emitProgress('needs_attention', '2026-12-17T09:01:00.000Z', 'run_1');
      expect(hub.getProgressFrame().state).toBe('needs_attention');
    } finally {
      db.close();
    }
  });
});

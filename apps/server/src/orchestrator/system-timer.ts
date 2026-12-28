/**
 * Single cooperative timer for system maintenance jobs (ADR-0054 / Phase 3 5.4-C1).
 *
 * Replaces the previous independent setInterval loops (WS ping, routine tick, maintenance,
 * steward housekeeping) with one setTimeout chain. Every job is registered with a fixed
 * interval, executed independently, and errors are isolated so one failing job never blocks
 * or aborts the others. RoutineScheduler keeps its own misfire/timezone/lease semantics; this
 * module only decides when its tick is invoked.
 */
export interface SystemTimerJob {
  readonly name: string;
  readonly intervalMs: number;
  /** Optional first delay (defaults to intervalMs; use 0 for immediate first run). */
  readonly initialDelayMs?: number | undefined;
  /**
   * Optional dynamic schedule for low-frequency jobs (e.g. heartbeat windows/events).
   * Returns the next wake timestamp in epoch milliseconds. Must be > nowMs to avoid hot loops.
   */
  readonly schedule?: ((nowMs: number) => number) | undefined;
  readonly run: (nowMs: number) => void | Promise<void>;
}

export interface SystemTimerLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

interface ScheduledJob {
  readonly job: SystemTimerJob;
  nextDueMs: number;
  inFlight: boolean;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

export class SystemTimerScheduler {
  private readonly jobs = new Map<string, ScheduledJob>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;

  constructor(private readonly logger?: SystemTimerLogger | undefined) {}

  register(job: SystemTimerJob): void {
    if (!Number.isFinite(job.intervalMs) || job.intervalMs <= 0) {
      throw new Error(`System timer job "${job.name}" must have a positive intervalMs`);
    }
    this.jobs.set(job.name, { job, nextDueMs: 0, inFlight: false });
  }

  /** Starts the single timer chain. Safe to call more than once. */
  start(nowMs = Date.now()): void {
    if (this.started) return;
    this.started = true;
    for (const scheduled of this.jobs.values()) {
      if (scheduled.job.schedule) {
        scheduled.nextDueMs = this.nextDueFor(scheduled.job, nowMs);
      } else {
        const delay = scheduled.job.initialDelayMs ?? scheduled.job.intervalMs;
        scheduled.nextDueMs = nowMs + Math.max(0, delay);
      }
    }
    this.scheduleNext(nowMs);
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Runs all jobs due at nowMs (awaits completion for deterministic tests), isolating failures. */
  async tick(nowMs = Date.now()): Promise<void> {
    const due = this.collectDueJobs(nowMs);
    await Promise.all(due.map((scheduled) => this.runJob(scheduled, nowMs, false)));
  }

  private collectDueJobs(nowMs: number): ScheduledJob[] {
    const due: ScheduledJob[] = [];
    for (const scheduled of this.jobs.values()) {
      if (scheduled.nextDueMs <= nowMs && !scheduled.inFlight) due.push(scheduled);
    }
    due.sort((a, b) => a.nextDueMs - b.nextDueMs || a.job.name.localeCompare(b.job.name));
    return due;
  }

  private async runJob(
    scheduled: ScheduledJob,
    nowMs: number,
    rescheduleOnWallClock = true,
  ): Promise<void> {
    // Advance nextDueMs and mark inFlight before running so slow async jobs cannot overlap
    // with themselves or stall fast timers (ws.ping, routine.tick, maintenance) (ADR-0111).
    scheduled.inFlight = true;
    scheduled.nextDueMs = scheduled.job.schedule
      ? this.nextDueFor(scheduled.job, nowMs)
      : nowMs + scheduled.job.intervalMs;
    try {
      await scheduled.job.run(nowMs);
    } catch (err) {
      this.logger?.warn({ err, job: scheduled.job.name }, 'system_timer.job_failed');
    } finally {
      scheduled.inFlight = false;
      if (this.started && rescheduleOnWallClock) {
        const finishedAt = Date.now();
        if (scheduled.job.schedule) {
          scheduled.nextDueMs = this.nextDueFor(scheduled.job, finishedAt);
        } else if (scheduled.nextDueMs <= finishedAt) {
          scheduled.nextDueMs = finishedAt + scheduled.job.intervalMs;
        }
        this.scheduleNext(finishedAt);
      }
    }
  }

  /**
   * Re-evaluates dynamic schedules and restarts the single timer. Used after a state change
   * (e.g. a heartbeat event is queued or heartbeat settings change) without adding a timer.
   */
  wake(nowMs = Date.now()): void {
    if (!this.started) return;
    for (const scheduled of this.jobs.values()) {
      if (scheduled.job.schedule) {
        scheduled.nextDueMs = this.nextDueFor(scheduled.job, nowMs);
      }
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduleNext(nowMs);
  }

  /** Next scheduled wake timestamp across all non-in-flight jobs, or null when stopped/empty. */
  nextWakeAtMs(): number | null {
    if (!this.started || this.jobs.size === 0) return null;
    let earliest = Number.POSITIVE_INFINITY;
    for (const scheduled of this.jobs.values()) {
      if (scheduled.inFlight) continue;
      if (scheduled.nextDueMs < earliest) earliest = scheduled.nextDueMs;
    }
    return Number.isFinite(earliest) ? earliest : null;
  }

  private nextDueFor(job: SystemTimerJob, nowMs: number): number {
    try {
      const next = job.schedule ? job.schedule(nowMs) : nowMs + job.intervalMs;
      if (Number.isFinite(next) && next > nowMs) return next;
    } catch (err) {
      this.logger?.warn({ err, job: job.name }, 'system_timer.schedule_failed');
    }
    return nowMs + Math.max(1, job.intervalMs);
  }

  private scheduleNext(nowMs: number): void {
    if (!this.started) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const next = this.nextWakeAtMs();
    if (next === null) return;
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, next - nowMs));
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.started) return;
      const tickNow = Date.now();
      const due = this.collectDueJobs(tickNow);
      for (const scheduled of due) {
        void this.runJob(scheduled, tickNow);
      }
      if (this.started) this.scheduleNext(Date.now());
    }, delay);
    this.timer.unref?.();
  }
}

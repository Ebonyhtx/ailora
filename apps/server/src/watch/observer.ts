import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { WORKER_STALL_TIMEOUT_MS } from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';

export type WatchConcern = 'liveness' | 'progress' | 'acceptance' | 'cost';
export type WatchSeverity = 'info' | 'warn' | 'critical';

export interface WatchFindingRow {
  readonly id: string;
  readonly run_id: string;
  readonly concern: WatchConcern;
  readonly severity: WatchSeverity;
  readonly fingerprint: string;
  readonly summary: string;
  readonly details_json: string;
  readonly status: 'open' | 'acknowledged' | 'resolved' | 'dismissed';
  readonly created_at: string;
  readonly updated_at: string;
  readonly resolved_at: string | null;
}

export interface WatchObserverOptions {
  readonly stallThresholdMs?: number | undefined;
  readonly maxReopens?: number | undefined;
  readonly dataDir?: string | undefined;
  readonly getLastLiveActivityMs?: ((runId: string) => number | null) | undefined;
}

interface ActiveRunViewRow {
  readonly run_id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly status: string;
  readonly current_round: number;
  readonly max_rounds: number;
  readonly max_cost_usd: number;
  readonly timeout_ms: number;
  readonly acceptance_criteria_json: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly step_count: number;
  readonly last_step_at: string | null;
}

/**
 * Strictly READ-ONLY WATCH Observer (`apps/server/src/watch/`):
 * `inspectAll` records advisory liveness/cost observations for Footprint display; active-run
 * loop/reopen/cost enforcement belongs to `orchestrator/watchdog.ts`. The 8-gate Layer-0
 * carrier floor is excised under ADR-0123.
 */
export class WatchObserver {
  private readonly stallThresholdMs: number;
  private readonly maxReopens: number;
  private readonly getLastLiveActivityMs?: ((runId: string) => number | null) | undefined;

  constructor(
    private readonly db: DatabaseSync,
    options: WatchObserverOptions = {},
  ) {
    this.stallThresholdMs = options.stallThresholdMs ?? WORKER_STALL_TIMEOUT_MS;
    this.maxReopens = options.maxReopens ?? 3;
    this.getLastLiveActivityMs = options.getLastLiveActivityMs;
  }

  resolveLivenessForRun(runId: string, nowIso = new Date().toISOString()): number {
    return withImmediateTx(this.db, () => {
      const result = this.db
        .prepare(
          `UPDATE watch_findings
           SET status = 'resolved', updated_at = ?, resolved_at = ?
           WHERE run_id = ? AND concern = 'liveness' AND status = 'open'`,
        )
        .run(nowIso, nowIso, runId);
      return Number(result.changes ?? 0);
    });
  }

  inspectAll(nowMs = Date.now()): readonly WatchFindingRow[] {
    const nowIso = new Date(nowMs).toISOString();
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE watch_findings
           SET status = 'resolved', updated_at = ?, resolved_at = ?
           WHERE concern = 'liveness' AND status = 'open'
             AND run_id IN (SELECT id FROM runs WHERE status <> 'running')`,
        )
        .run(nowIso, nowIso);
    });

    const activeRuns = this.db
      .prepare('SELECT * FROM v_active_runs ORDER BY created_at ASC')
      .all() as unknown as ActiveRunViewRow[];

    const costStmt = this.db.prepare(
      'SELECT total_cost_usd, total_input_tokens, total_output_tokens FROM v_run_cost WHERE run_id = ?',
    );

    const emitted: WatchFindingRow[] = [];

    for (const run of activeRuns) {
      // Liveness observation (stalled running task); enforcement stays in orchestrator Watchdog.
      if (run.status === 'running') {
        const dbActivityMs = Date.parse(run.last_step_at ?? run.updated_at);
        let liveMs: number | null = null;
        try {
          const candidate = this.getLastLiveActivityMs?.(run.run_id) ?? null;
          if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
            liveMs = candidate;
          }
        } catch {
          liveMs = null;
        }
        const effectiveLastActivityMs = Math.max(
          Number.isFinite(dbActivityMs) ? dbActivityMs : 0,
          liveMs ?? 0,
        );
        if (Number.isFinite(effectiveLastActivityMs) && effectiveLastActivityMs > 0) {
          if (nowMs - effectiveLastActivityMs <= this.stallThresholdMs) {
            this.resolveLivenessForRun(run.run_id, nowIso);
          } else {
            const finding = this.recordFindingOnce({
              runId: run.run_id,
              threadId: run.thread_id,
              concern: 'liveness',
              severity: 'warn',
              fingerprint: `stalled:${run.step_count}`,
              summary: `Run "${run.title}" stalled with no step progress for ${Math.round((nowMs - effectiveLastActivityMs) / 1000)}s.`,
              details: { stall_ms: nowMs - effectiveLastActivityMs, step_count: run.step_count },
              nowIso,
            });
            if (finding) emitted.push(finding);
          }
        }
      }

      // Cost observation (80% soft warn, 100% critical); Watchdog enforces the hard cap.
      const costRow = costStmt.get(run.run_id) as
        | { total_cost_usd: number; total_input_tokens: number; total_output_tokens: number }
        | undefined;
      const spent = costRow?.total_cost_usd ?? 0;
      if (run.max_cost_usd > 0 && spent >= run.max_cost_usd) {
        const finding = this.recordFindingOnce({
          runId: run.run_id,
          threadId: run.thread_id,
          concern: 'cost',
          severity: 'critical',
          fingerprint: 'cost:100pct',
          summary: `Cost budget exceeded ($${spent.toFixed(4)} / $${run.max_cost_usd.toFixed(4)}).`,
          details: { spent_usd: spent, max_cost_usd: run.max_cost_usd },
        });
        if (finding) emitted.push(finding);
      } else if (run.max_cost_usd > 0 && spent >= run.max_cost_usd * 0.8) {
        const finding = this.recordFindingOnce({
          runId: run.run_id,
          threadId: run.thread_id,
          concern: 'cost',
          severity: 'warn',
          fingerprint: 'cost:80pct',
          summary: `Cost budget reached 80% ($${spent.toFixed(4)} / $${run.max_cost_usd.toFixed(4)}).`,
          details: { spent_usd: spent, max_cost_usd: run.max_cost_usd },
        });
        if (finding) emitted.push(finding);
      }
    }

    return emitted;
  }

  listFindingsForRun(runId: string): readonly WatchFindingRow[] {
    return this.db
      .prepare('SELECT * FROM watch_findings WHERE run_id = ? ORDER BY created_at DESC')
      .all(runId) as unknown as WatchFindingRow[];
  }

  private recordFindingOnce(params: {
    readonly runId: string;
    readonly threadId: string;
    readonly concern: WatchConcern;
    readonly severity: WatchSeverity;
    readonly fingerprint: string;
    readonly summary: string;
    readonly details: Record<string, unknown>;
    readonly nowIso?: string | undefined;
  }): WatchFindingRow | null {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const id = `wf_${randomUUID().slice(0, 12)}`;

    return withImmediateTx(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM watch_findings
           WHERE run_id = ? AND concern = ? AND fingerprint = ? AND status = 'open'`,
        )
        .get(params.runId, params.concern, params.fingerprint) as unknown as
        WatchFindingRow | undefined;
      if (existing) {
        return null;
      }

      this.db
        .prepare(
          `INSERT INTO watch_findings (
             id, run_id, concern, severity, fingerprint, summary, details_json, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        )
        .run(
          id,
          params.runId,
          params.concern,
          params.severity,
          params.fingerprint,
          params.summary,
          JSON.stringify(params.details),
          nowIso,
          nowIso,
        );

      // WATCH records findings only; dead `watch.*` router_signals are no longer written.
      return this.db
        .prepare('SELECT * FROM watch_findings WHERE id = ?')
        .get(id) as unknown as WatchFindingRow | null;
    });
  }
}

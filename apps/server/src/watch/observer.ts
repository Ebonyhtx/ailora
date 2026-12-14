import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTx } from '../db/index.js';
import type { ModelGateway } from '../llm/index.js';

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
  readonly maxConsecutiveDuplicateSteps?: number | undefined;
  readonly maxReopens?: number | undefined;
  readonly gateway?: ModelGateway | undefined;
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
 * inspects active runs, step hashes, cost totals, and deliverables across 4 concerns
 * (`liveness`, `progress`, `acceptance`, `cost`), recording structured findings and advisory
 * signals into `watch_findings` and `router_signals` without mutating prompts or user chat.
 */
export class WatchObserver {
  private readonly stallThresholdMs: number;
  private readonly maxConsecutiveDuplicateSteps: number;
  private readonly maxReopens: number;
  private readonly gateway?: ModelGateway | undefined;

  constructor(
    private readonly db: DatabaseSync,
    options: WatchObserverOptions = {},
  ) {
    this.stallThresholdMs = options.stallThresholdMs ?? 180_000;
    this.maxConsecutiveDuplicateSteps = options.maxConsecutiveDuplicateSteps ?? 3;
    this.maxReopens = options.maxReopens ?? 3;
    this.gateway = options.gateway;
  }

  inspectAll(nowMs = Date.now()): readonly WatchFindingRow[] {
    const activeRuns = this.db
      .prepare('SELECT * FROM v_active_runs ORDER BY created_at ASC')
      .all() as unknown as ActiveRunViewRow[];

    const costStmt = this.db.prepare(
      'SELECT total_cost_usd, total_input_tokens, total_output_tokens FROM v_run_cost WHERE run_id = ?',
    );
    const stepsStmt = this.db.prepare(
      `SELECT name, capability, status, error_code
       FROM run_steps
       WHERE run_id = ?
       ORDER BY step_index DESC LIMIT 8`,
    );
    const reopenCountStmt = this.db.prepare(
      `SELECT COUNT(*) AS cnt FROM run_checkpoints
       WHERE run_id = ? AND next_step = 'reopen'`,
    );

    const emitted: WatchFindingRow[] = [];

    for (const run of activeRuns) {
      // 1. Liveness check (stalled running task)
      if (run.status === 'running') {
        const lastActivityMs = Date.parse(run.last_step_at ?? run.updated_at);
        if (Number.isFinite(lastActivityMs) && nowMs - lastActivityMs > this.stallThresholdMs) {
          const finding = this.recordFindingOnce({
            runId: run.run_id,
            threadId: run.thread_id,
            concern: 'liveness',
            severity: 'warn',
            fingerprint: `stalled:${run.step_count}`,
            summary: `Run "${run.title}" stalled with no step progress for ${Math.round((nowMs - lastActivityMs) / 1000)}s.`,
            details: { stall_ms: nowMs - lastActivityMs, step_count: run.step_count },
            signalLane: 'normal',
            signalType: 'watch.stalled',
          });
          if (finding) emitted.push(finding);
        }
      }

      // 2. Progress & loop detection (>= 3 identical consecutive tool/step signatures)
      const recentSteps = stepsStmt.all(run.run_id) as Array<{
        name: string;
        capability: string;
        status: string;
        error_code: string | null;
      }>;
      if (recentSteps.length >= this.maxConsecutiveDuplicateSteps) {
        const sigs = recentSteps.map((s) =>
          s.error_code ? `hash:${s.error_code}` : `${s.capability}:${s.name}`,
        );
        const lead = sigs[0]!;
        let streak = 1;
        for (let i = 1; i < sigs.length; i += 1) {
          if (sigs[i] === lead) streak += 1;
          else break;
        }
        if (streak >= this.maxConsecutiveDuplicateSteps) {
          const finding = this.recordFindingOnce({
            runId: run.run_id,
            threadId: run.thread_id,
            concern: 'progress',
            severity: 'critical',
            fingerprint: `loop:${lead}`,
            summary: `Detected loop in "${run.title}": step "${lead}" repeated ${streak} consecutive times.`,
            details: { repeated_signature: lead, consecutive_count: streak },
            signalLane: 'urgent',
            signalType: 'watch.loop_detected',
          });
          if (finding) emitted.push(finding);
        }
      }

      // 3. Cost gate (80% soft warn, 100% hard critical)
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
          signalLane: 'urgent',
          signalType: 'watch.cost_exceeded',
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
          signalLane: 'normal',
          signalType: 'watch.cost_warning',
        });
        if (finding) emitted.push(finding);
      }

      // 4. Reopen circuit breaker check
      const reopens = (reopenCountStmt.get(run.run_id) as { cnt: number }).cnt;
      if (reopens >= this.maxReopens) {
        const finding = this.recordFindingOnce({
          runId: run.run_id,
          threadId: run.thread_id,
          concern: 'acceptance',
          severity: 'critical',
          fingerprint: `circuit_open:${reopens}`,
          summary: `Run "${run.title}" tripped max_reopens=${this.maxReopens} circuit breaker.`,
          details: { reopens, max_reopens: this.maxReopens },
          signalLane: 'urgent',
          signalType: 'watch.circuit_open',
        });
        if (finding) emitted.push(finding);
      }
    }

    return emitted;
  }

  async inspectAcceptance(
    runId: string,
    traceId: string,
  ): Promise<{ readonly passed: boolean; readonly note: string }> {
    const run = this.db
      .prepare(
        'SELECT id, thread_id, title, summary_md, acceptance_criteria_json, status FROM runs WHERE id = ?',
      )
      .get(runId) as
      | {
          id: string;
          thread_id: string;
          title: string;
          summary_md: string | null;
          acceptance_criteria_json: string;
          status: string;
        }
      | undefined;

    if (!run) return { passed: false, note: 'Run not found.' };

    const reopens = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM run_checkpoints WHERE run_id = ? AND next_step = 'reopen'",
        )
        .get(runId) as { cnt: number }
    ).cnt;
    if (reopens >= this.maxReopens) {
      this.recordFindingOnce({
        runId,
        threadId: run.thread_id,
        concern: 'acceptance',
        severity: 'critical',
        fingerprint: `circuit_open:${reopens}`,
        summary: `Circuit breaker open after ${reopens} reopens.`,
        details: { reopens },
        signalLane: 'urgent',
        signalType: 'watch.circuit_open',
      });
      return { passed: false, note: `Circuit breaker open (${reopens}/${this.maxReopens}).` };
    }

    // Deterministic check first: verify non-empty summary and no failed terminal steps
    const failedSteps = (
      this.db
        .prepare("SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ? AND status = 'failed'")
        .get(runId) as { cnt: number }
    ).cnt;
    const hasSummary = Boolean(run.summary_md && run.summary_md.trim().length > 0);
    if (!hasSummary && run.status === 'completed') {
      const f = this.recordFindingOnce({
        runId,
        threadId: run.thread_id,
        concern: 'acceptance',
        severity: 'warn',
        fingerprint: `missing_summary:${reopens}`,
        summary: `Completed run "${run.title}" is missing summary_md deliverable.`,
        details: { failed_steps: failedSteps },
        signalLane: 'normal',
        signalType: 'watch.acceptance_failed',
      });
      return { passed: false, note: f?.summary ?? 'Missing deliverable summary.' };
    }

    let criteria: string[] = [];
    try {
      const parsed = JSON.parse(run.acceptance_criteria_json);
      if (Array.isArray(parsed)) criteria = parsed.map((c) => String(c));
    } catch {
      criteria = [];
    }

    // Durable workspace-check verdict persisted by the worker (`run_context.acceptance_result`).
    const acceptanceRow = this.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'acceptance_result'")
      .get(runId) as { value_json: string } | undefined;
    if (acceptanceRow) {
      try {
        const persisted = JSON.parse(acceptanceRow.value_json) as {
          passed?: unknown;
          checks_run?: unknown;
          checks?: Array<{ name?: unknown; ok?: unknown }>;
          note?: unknown;
        };
        const checksRun = typeof persisted.checks_run === 'number' ? persisted.checks_run : 0;
        if (checksRun > 0) {
          if (persisted.passed === false) {
            const failedNames = Array.isArray(persisted.checks)
              ? persisted.checks
                  .filter((c) => c && c.ok === false)
                  .map((c) => String(c.name ?? 'check'))
              : [];
            const note =
              typeof persisted.note === 'string' && persisted.note.trim()
                ? persisted.note.trim()
                : `验收检查未通过：${failedNames.join('、') || 'check'}`;
            const finding = this.recordFindingOnce({
              runId,
              threadId: run.thread_id,
              concern: 'acceptance',
              severity: 'warn',
              fingerprint: `acceptance_checks:${reopens}`,
              summary: note,
              details: {
                failed_checks: failedNames,
                checks_run: checksRun,
                criteria,
              },
              signalLane: 'normal',
              signalType: 'watch.acceptance_failed',
            });
            return { passed: false, note: finding?.summary ?? note };
          }
          if (persisted.passed === true) {
            return { passed: true, note: 'OK' };
          }
        }
      } catch {
        // Malformed persisted result falls back to deterministic checks below.
      }
    }

    if (
      criteria.length > 0 &&
      hasSummary &&
      this.gateway &&
      this.gateway.isScenarioReady('watch')
    ) {
      try {
        const evalRes = await this.gateway.generateText({
          tier: 'fast_cheap',
          scenario: 'watch',
          plane: 'orchestrator',
          layer: 'watch',
          traceId,
          runId,
          cacheKey: 'ailora:watch:accept:v1',
          disableReasoning: true,
          maxOutputTokens: 128,
          system:
            'Evaluate strictly whether the run summary satisfies every acceptance criterion. Reply ONLY JSON: {"passed":boolean,"reason":string}.',
          prompt: JSON.stringify({
            title: run.title,
            criteria,
            summary: run.summary_md,
            failed_steps: failedSteps,
          }),
        });
        const cleanJson = evalRes.text.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
        const verdict = JSON.parse(cleanJson) as { passed?: boolean; reason?: string };
        if (verdict.passed === false) {
          this.recordFindingOnce({
            runId,
            threadId: run.thread_id,
            concern: 'acceptance',
            severity: 'warn',
            fingerprint: `llm_reject:${reopens}`,
            summary: verdict.reason || 'Acceptance criteria not satisfied.',
            details: { criteria },
            signalLane: 'normal',
            signalType: 'watch.acceptance_failed',
          });
          return { passed: false, note: verdict.reason ?? 'Acceptance criteria rejected.' };
        }
      } catch {
        // Fallback silently to deterministic result if model is offline
      }
    }

    return { passed: failedSteps === 0, note: failedSteps === 0 ? 'OK' : 'Has failed steps' };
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
    readonly signalLane: 'urgent' | 'normal' | 'background';
    readonly signalType: string;
  }): WatchFindingRow | null {
    const nowIso = new Date().toISOString();
    const id = `wf_${randomUUID().slice(0, 12)}`;
    const sigId = `sig_${randomUUID().slice(0, 12)}`;
    const dedupKey = `watch:${params.runId}:${params.concern}:${params.fingerprint}`;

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

      // Emit deduplicated advisory signal into router_signals (never touches messages or runs)
      const activeSig = this.db
        .prepare(
          `SELECT id FROM router_signals WHERE dedup_key = ? AND status IN ('pending', 'processing')`,
        )
        .get(dedupKey) as { id: string } | undefined;
      if (!activeSig) {
        this.db
          .prepare(
            `INSERT INTO router_signals (
               id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
               payload_json, status, attempts, available_at, created_at, updated_at
             ) VALUES (?, ?, 'watch', ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
          )
          .run(
            sigId,
            params.signalLane,
            params.signalType,
            params.threadId,
            params.runId,
            dedupKey,
            JSON.stringify({
              finding_id: id,
              concern: params.concern,
              severity: params.severity,
              summary: params.summary,
              ...params.details,
            }),
            nowIso,
            nowIso,
            nowIso,
          );
      }

      return this.db
        .prepare('SELECT * FROM watch_findings WHERE id = ?')
        .get(id) as unknown as WatchFindingRow | null;
    });
  }
}

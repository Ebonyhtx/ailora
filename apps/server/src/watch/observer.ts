import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  WORKER_STALL_TIMEOUT_MS,
  inferArtifactKindFromMetadata,
  type BrowserSessionPort,
} from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';
import {
  runCarrierFloor,
  type CarrierCheckTarget,
  type CarrierFloorResult,
} from './carrier-floor.js';

export type WatchConcern = 'liveness' | 'progress' | 'acceptance' | 'cost';
export type WatchSeverity = 'info' | 'warn' | 'critical';

/** Legacy constructor option type retained for wiring compatibility; carrier floor is offline. */
type LinkChecker = (url: string) => Promise<{
  readonly ok?: boolean | undefined;
  readonly status?: number | undefined;
  readonly error?: string | undefined;
  readonly unavailable?: boolean | undefined;
}>;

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

export interface CarrierInspectOptions {
  readonly artifacts?: readonly CarrierCheckTarget[] | undefined;
  readonly expectedArtifactKind?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly browserPort?: Pick<BrowserSessionPort, 'verifyHtml' | 'verifyBundle'> | undefined;
}

export type CarrierInspectionResult = CarrierFloorResult;

export interface WatchObserverOptions {
  readonly stallThresholdMs?: number | undefined;
  readonly maxReopens?: number | undefined;
  readonly dataDir?: string | undefined;
  readonly browserPort?: Pick<BrowserSessionPort, 'verifyHtml' | 'verifyBundle'> | undefined;
  readonly linkChecker?: LinkChecker | undefined;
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

interface AcceptanceRunRow {
  readonly id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly summary_md: string | null;
  readonly acceptance_criteria_json: string;
  readonly status: string;
  readonly verification_route: string | null;
  readonly route_artifact_kind: string | null;
  readonly route_criterion_check_ids_json: string | null;
  readonly verification_brief_json: string | null;
}

function inferCanonicalKind(input: {
  readonly declaredKind?: string | undefined;
  readonly artifactKind?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly title?: string | undefined;
  readonly path?: string | undefined;
}): string {
  return inferArtifactKindFromMetadata({
    artifactKind: input.declaredKind ?? input.artifactKind,
    mimeType: input.mimeType,
    title: input.title,
    path: input.path,
  });
}

/**
 * Strictly READ-ONLY WATCH Observer (`apps/server/src/watch/`):
 * - `inspectAll` records advisory liveness/cost observations for Footprint display; active-run
 *   loop/reopen/cost enforcement belongs to `orchestrator/watchdog.ts`.
 * - `inspectCarrierFloor` is the ADR-0069 Phase 3 Layer 0 carrier floor gate:
 *   fact-only, no LLM calls, no artifact/run mutations, only reports structured evidence.
 */
export class WatchObserver {
  private readonly stallThresholdMs: number;
  private readonly maxReopens: number;
  private readonly dataDir?: string | undefined;
  private readonly browserPort?:
    Pick<BrowserSessionPort, 'verifyHtml' | 'verifyBundle'> | undefined;
  private readonly linkChecker?: LinkChecker | undefined;
  private readonly getLastLiveActivityMs?: ((runId: string) => number | null) | undefined;

  constructor(
    private readonly db: DatabaseSync,
    options: WatchObserverOptions = {},
  ) {
    this.stallThresholdMs = options.stallThresholdMs ?? WORKER_STALL_TIMEOUT_MS;
    this.maxReopens = options.maxReopens ?? 3;
    this.dataDir = options.dataDir;
    this.browserPort = options.browserPort;
    this.linkChecker = options.linkChecker;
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

  /**
   * Layer 0 carrier floor (ADR-0069 Phase 3): read-only, fact-only, no LLM. Checks only whether
   * artifacts are safe to save/preview/download; never repairs, never decides retries, and never
   * turns a carrier failure into a pass. Records advisory findings for failed/unavailable facts.
   */
  async inspectCarrierFloor(
    runId: string,
    _traceId: string,
    options: CarrierInspectOptions = {},
  ): Promise<CarrierInspectionResult> {
    const run = this.db
      .prepare(
        `SELECT id, thread_id, title, summary_md, acceptance_criteria_json, status,
                verification_route, route_artifact_kind, route_criterion_check_ids_json,
                verification_brief_json
         FROM runs WHERE id = ?`,
      )
      .get(runId) as AcceptanceRunRow | undefined;

    if (!run) {
      return {
        passed: false,
        status: 'failed',
        note: 'run_not_found',
        acceptance_evidence: [],
        checks: [],
        failure_class: 'deliverable_defect',
        carrier_floor_used: true,
      };
    }

    let brief: {
      artifact_kind?: string;
      artifact_kinds?: string[];
    } = {};
    try {
      const parsed = JSON.parse(run.verification_brief_json ?? '{}') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        brief = parsed as typeof brief;
      }
    } catch {
      brief = {};
    }

    let targets: CarrierCheckTarget[] = options.artifacts ? [...options.artifacts] : [];
    const expectedKind =
      options.expectedArtifactKind ??
      run.route_artifact_kind ??
      brief.artifact_kind ??
      (Array.isArray(brief.artifact_kinds) && brief.artifact_kinds.length === 1
        ? brief.artifact_kinds[0]
        : undefined);

    if (targets.length === 0 && !options.expectedArtifactKind) {
      const rows = this.db
        .prepare(
          `WITH RECURSIVE run_tree(id) AS (
             SELECT ?
             UNION ALL
             SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
           )
           SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.storage_path, li.presentation_surface, li.bundle_manifest_json
           FROM library_items li
           WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
           ORDER BY li.created_at ASC`,
        )
        .all(runId) as Array<{
        id: string;
        title: string;
        artifact_kind: string;
        mime_type: string;
        storage_path: string;
        presentation_surface?: string;
        bundle_manifest_json?: string;
      }>;
      targets = rows.map((row) => {
        const inferredKind = inferCanonicalKind({
          artifactKind: row.artifact_kind,
          mimeType: row.mime_type,
          title: row.title,
          path: row.storage_path,
        });
        const kind = inferredKind === 'unknown' && expectedKind ? expectedKind : inferredKind;
        return {
          artifactId: row.id,
          title: row.title,
          kind,
          storagePath: row.storage_path,
          mimeType: row.mime_type,
          presentationSurface:
            row.presentation_surface === 'app_bundle' ? 'app_bundle' : 'micro_card',
          bundleManifestJson: row.bundle_manifest_json ?? '{}',
        };
      });
    }

    const outcome = await runCarrierFloor({
      runId,
      dataDir: options.dataDir ?? this.dataDir,
      targets,
      ...(expectedKind ? { expectedArtifactKind: expectedKind } : {}),
    });

    if (outcome.status === 'failed' || outcome.status === 'unavailable') {
      this.recordFindingOnce({
        runId,
        threadId: run.thread_id,
        concern: 'acceptance',
        severity: 'warn',
        fingerprint:
          outcome.failure_class === 'missing_artifact'
            ? `carrier_missing:${outcome.note.slice(0, 80)}`
            : `carrier_${outcome.status}:${outcome.note.slice(0, 80)}`,
        summary: outcome.note,
        details: {
          status: outcome.status,
          failure_class: outcome.failure_class ?? null,
          acceptance_evidence: outcome.acceptance_evidence,
        },
      });
    }

    return outcome;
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

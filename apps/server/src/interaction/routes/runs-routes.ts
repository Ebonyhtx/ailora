import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  formatApprovalDestinationLabel,
  SteerBriefFieldsSchema,
  type RunLiveActivity,
} from '@ailora/protocol';
import {
  CheckpointStore,
  enrichCheckpointRecordForDisplay,
  getRunPermissionSummary,
  projectApprovalActionSummary,
} from '../../approval/index.js';
import {
  getBriefRevisionStatus,
  listAgentMessagesByRun,
  listBriefRevisions,
  parseAcceptanceCriteriaJson,
  withImmediateTx,
} from '../../db/index.js';
import {
  findPendingHumanGateForRun,
  parseRunRecoveryState,
  isProjectableRunStep,
  projectRunFootprint,
  redoInterruptedRun,
  getRootRunId,
  resumeInterruptedRun,
  resumePausedRun,
  updateRunBrief,
} from '../../orchestrator/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

function readLiveActivityForRun(
  deps: InteractionRouteDeps,
  runId: string,
  status: unknown,
): RunLiveActivity | null {
  if (status !== 'running') return null;
  if (deps.getRunLiveActivity) {
    return deps.getRunLiveActivity(runId) ?? null;
  }
  return deps.wsHub?.getRunLiveActivity?.(runId) ?? null;
}

const ERROR_SUMMARY_MAX_CHARS = 400;

function trimErrorSummary(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > ERROR_SUMMARY_MAX_CHARS
    ? `${clean.slice(0, ERROR_SUMMARY_MAX_CHARS - 1)}…`
    : clean;
}

export function deriveRunErrorSummary(input: {
  readonly status: unknown;
  readonly latestErrorMessage?: unknown;
  readonly summaryMd?: unknown;
  readonly failedStepError?: unknown;
}): string | null {
  if (input.status === 'failed' || input.status === 'interrupted' || input.status === 'escalated') {
    return (
      trimErrorSummary(input.latestErrorMessage) ??
      trimErrorSummary(input.summaryMd) ??
      trimErrorSummary(input.failedStepError)
    );
  }
  return null;
}

export function readRunsPayload(deps: InteractionRouteDeps) {
  const rows = deps.db
    .prepare(
      `SELECT r.*,
              COALESCE(
                (SELECT rs.name FROM run_steps rs WHERE rs.run_id = r.id AND rs.status = 'running' ORDER BY rs.step_index DESC LIMIT 1),
                (SELECT rs.name FROM run_steps rs WHERE rs.run_id = r.id ORDER BY rs.step_index DESC LIMIT 1)
              ) AS active_step_name,
              (SELECT COUNT(*) FROM run_steps rs WHERE rs.run_id = r.id) AS step_count,
              (SELECT COUNT(*) FROM runs cr WHERE cr.parent_run_id = r.id AND cr.agent_role <> 'verifier') AS child_run_count,
              (SELECT br.version FROM run_brief_revisions br WHERE br.run_id = r.id ORDER BY br.version DESC LIMIT 1) AS brief_latest_revision_version,
              (SELECT br.acked_at FROM run_brief_revisions br WHERE br.run_id = r.id ORDER BY br.version DESC LIMIT 1) AS brief_latest_acked_at,
              (SELECT am.content FROM agent_messages am WHERE am.run_id = r.id AND am.kind = 'error' ORDER BY am.created_at DESC, am.rowid DESC LIMIT 1) AS latest_error_message,
              (SELECT COALESCE(NULLIF(trim(rs.detail_md), ''), rs.error_code) FROM run_steps rs WHERE rs.run_id = r.id AND rs.status = 'failed' ORDER BY rs.step_index DESC LIMIT 1) AS latest_failed_step_error
       FROM runs r
       WHERE r.parent_run_id IS NULL
         AND r.agent_role <> 'verifier'
         AND COALESCE(r.worker_role, '') <> 'main_approval_anchor'
       ORDER BY r.created_at DESC
       LIMIT 100`,
    )
    .all() as Array<Record<string, unknown> & { id: string }>;
  const items = rows.map((row) => {
    const projection =
      typeof row['id'] === 'string' ? projectRunFootprint(deps.db, row['id']) : null;
    const {
      brief_latest_revision_version: briefLatestRevisionVersion,
      brief_latest_acked_at: briefLatestAckedAt,
      latest_error_message: latestErrorMessage,
      latest_failed_step_error: latestFailedStepError,
      ...rest
    } = row;
    const briefVersion = Number(rest['brief_version'] ?? 1);
    const latestRevisionVersion =
      typeof briefLatestRevisionVersion === 'number' ? briefLatestRevisionVersion : briefVersion;
    const pausedReason = rest['status'] === 'paused' ? 'user_paused' : null;
    const errorSummary = deriveRunErrorSummary({
      status: rest['status'],
      latestErrorMessage,
      summaryMd: rest['summary_md'],
      failedStepError: latestFailedStepError,
    });
    return {
      ...rest,
      brief_version: briefVersion,
      brief_pending_ack:
        latestRevisionVersion > 1 &&
        (briefLatestAckedAt === null || briefLatestAckedAt === undefined),
      has_plan: projection?.has_plan ?? false,
      plan: projection?.plan ?? null,
      worker: projection?.worker ?? null,
      workers: projection?.workers ?? [],
      acceptance_status: projection?.acceptance_status ?? row['acceptance_status'] ?? 'unknown',
      paused_reason: pausedReason,
      error_summary: errorSummary,
      live_activity:
        typeof row['id'] === 'string'
          ? readLiveActivityForRun(deps, row['id'], rest['status'])
          : null,
    };
  });
  return { items };
}

export function registerRunsRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/runs', (c) => {
    return c.json(readRunsPayload(deps));
  });

  app.get('/api/runs/:id', (c) => {
    const run = deps.runStore.requireRun(c.req.param('id'));
    if (run.agent_role === 'verifier' || run.worker_role === 'main_approval_anchor') {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${run.id}" not found`);
    }
    const dedupeRunSteps = (rows: unknown[], runId: string): unknown[] => {
      const chosen = new Map<string, Record<string, unknown>>();
      for (const raw of rows) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Record<string, unknown>;
        if (
          !isProjectableRunStep(
            {
              name: String(row['name'] ?? ''),
              capability: String(row['capability'] ?? ''),
              output_ref:
                typeof row['output_ref'] === 'string' || row['output_ref'] === null
                  ? (row['output_ref'] as string | null)
                  : null,
            },
            runId,
          )
        ) {
          continue;
        }
        const key = `${String(row['step_index'] ?? '')}::${String(row['capability'] ?? '')}`;
        const prev = chosen.get(key);
        if (
          !prev ||
          String(row['started_at'] ?? '').localeCompare(String(prev['started_at'] ?? '')) >= 0
        ) {
          chosen.set(key, row);
        }
      }
      return [...chosen.values()].sort(
        (a, b) =>
          Number(a['step_index'] ?? 0) - Number(b['step_index'] ?? 0) ||
          String(a['started_at'] ?? '').localeCompare(String(b['started_at'] ?? '')),
      );
    };
    // Whitelist projection: never expose raw run_steps columns (meta_json, idempotency keys,
    // internal payloads) or internal bookkeeping steps through the read API.
    const projectedStepSelect = `SELECT id, run_id, step_index, name, capability, status, error_code,
       detail_md, plan_step_id, worker_id, tool_name, approval_state, output_ref,
       started_at, finished_at
       FROM run_steps WHERE run_id = ? ORDER BY step_index ASC, started_at ASC`;
    const steps = dedupeRunSteps(deps.db.prepare(projectedStepSelect).all(run.id), run.id);
    const childRunRows = deps.db
      .prepare(
        `SELECT * FROM runs
       WHERE parent_run_id = ? AND agent_role <> 'verifier'
       ORDER BY created_at ASC`,
      )
      .all(run.id) as Array<{ id: string } & Record<string, unknown>>;
    const childStepsStmt = deps.db.prepare(projectedStepSelect);
    const childRuns = childRunRows.map((cr, idx) => ({
      label:
        (typeof cr['worker_label'] === 'string' && cr['worker_label']) ||
        `子智能体 ${String(idx + 1).padStart(2, '0')}`,
      run: cr,
      steps: dedupeRunSteps(childStepsStmt.all(cr.id), cr.id),
    }));
    const relatedIds = [run.id, ...childRunRows.map((cr) => cr.id)];
    const placeholders = relatedIds.map(() => '?').join(', ');
    const deliverables = deps.db
      .prepare(
        `SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.bytes,
              b.id AS board_id
       FROM library_items li
       LEFT JOIN boards b ON b.entry_library_item_id = li.id
       WHERE li.deleted_at IS NULL AND li.source_run_id IN (${placeholders})
       ORDER BY li.created_at ASC`,
      )
      .all(...relatedIds);
    const checkpoint = deps.runStore.getLatestCheckpoint(run.id);
    const footprint = projectRunFootprint(deps.db, run.id);
    const recoveryState = parseRunRecoveryState(run.recovery_state_json);
    const handoff = deps.db
      .prepare('SELECT * FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(run.id) as Record<string, unknown> | undefined;
    const watchFindings = deps.db
      .prepare(
        `SELECT id, run_id, concern, severity, fingerprint, summary, status, created_at, resolved_at
       FROM watch_findings WHERE run_id = ? ORDER BY created_at DESC LIMIT 20`,
      )
      .all(run.id);
    // Legacy read-only rows: WATCH stopped writing `watch.*` router signals (ADR-0059).
    const watchSignals = deps.db
      .prepare(
        `SELECT id, signal_type, status, created_at FROM router_signals
       WHERE run_id = ? AND signal_type LIKE 'watch.%'
       ORDER BY created_at DESC LIMIT 20`,
      )
      .all(run.id);
    const checkpointStoreForRun = new CheckpointStore(deps.db);
    const checkpoints = checkpointStoreForRun
      .listRowsByRun(run.id)
      .map((row) => enrichCheckpointRecordForDisplay(deps.db, row));
    const pendingCheckpointRow = checkpointStoreForRun.latestPendingForRun(run.id);
    const pendingCheckpoint = pendingCheckpointRow
      ? enrichCheckpointRecordForDisplay(deps.db, pendingCheckpointRow)
      : null;
    const approvalRowsForRun = deps.db
      .prepare(
        `SELECT id, run_id, status, scope, risk_tier, connector, destination, use_case,
              impact_summary, expires_at, decided_at, dismissed_at, dismissed_by_device_id,
              checkpoint_id, spend_fingerprint, reissued_from_approval_id, created_at
       FROM approvals WHERE run_id = ? ORDER BY created_at DESC LIMIT 50`,
      )
      .all(run.id) as Array<Record<string, unknown>>;
    const approvalsForRun = approvalRowsForRun.map((row) => {
      const connector = String(row['connector'] ?? '');
      const destination = String(row['destination'] ?? '');
      const useCase = String(row['use_case'] ?? '');
      const impactSummary = String(row['impact_summary'] ?? '');
      const riskTier: 'low' | 'medium' | 'high' =
        row['risk_tier'] === 'high' || row['risk_tier'] === 'medium' ? row['risk_tier'] : 'low';
      const scope: 'once' | 'run' | 'always' =
        row['scope'] === 'run' || row['scope'] === 'always' ? row['scope'] : 'once';
      const projected = projectApprovalActionSummary({
        connector,
        destination: formatApprovalDestinationLabel(useCase, destination, 'zh'),
        use_case: useCase,
        impact_summary: impactSummary,
        risk_tier: riskTier,
        scope,
        expires_at: (row['expires_at'] as string | null) ?? null,
      });
      return {
        ...row,
        destination: formatApprovalDestinationLabel(useCase, destination, 'zh'),
        action_summary: projected.action_summary,
        risk_reason: projected.risk_reason,
      };
    });
    const briefRevisions = listBriefRevisions(deps.db, run.id, 50).map((revision) => {
      let parsedBrief: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(revision.brief_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedBrief = parsed as Record<string, unknown>;
        }
      } catch {
        parsedBrief = null;
      }
      return {
        id: revision.id,
        version: revision.version,
        cause: revision.cause,
        created_by: revision.created_by,
        created_at: revision.created_at,
        acked_at: revision.acked_at,
        ack_note: revision.ack_note,
        verification_route: revision.verification_route,
        route_rule_id: revision.route_rule_id,
        route_mapping_version: revision.route_mapping_version,
        acceptance_criteria: parseAcceptanceCriteriaJson(revision.acceptance_criteria_json),
        brief: parsedBrief,
      };
    });
    const briefStatus = getBriefRevisionStatus(deps.db, run.id);
    const latestRevision = briefRevisions[0] ?? null;
    const brief = {
      version: Math.max(briefStatus.latest_version, Number(run.brief_version ?? 1)),
      acked_version: briefStatus.acked_version,
      pending_ack:
        Math.max(briefStatus.latest_version, Number(run.brief_version ?? 1)) > 1 &&
        briefStatus.pending,
      latest_acked_at: latestRevision?.acked_at ?? null,
      revision_count: briefRevisions.length,
      revisions: briefRevisions,
    };
    const rootRunId = getRootRunId(deps.db, run.id);
    const checkpointState =
      checkpoint?.state && typeof checkpoint.state === 'object'
        ? (checkpoint.state as Record<string, unknown>)
        : null;
    const pausedReason =
      run.status === 'paused'
        ? typeof checkpointState?.['paused_reason'] === 'string'
          ? checkpointState['paused_reason']
          : 'user_paused'
        : null;
    const costRow = deps.db
      .prepare(
        `WITH RECURSIVE task_tree(id) AS (
           SELECT ?
           UNION
           SELECT r.id FROM runs r JOIN task_tree t ON r.parent_run_id = t.id
         )
         SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM model_usage
         WHERE run_id IN (SELECT id FROM task_tree)`,
      )
      .get(rootRunId) as { cost: number } | undefined;
    const spentCostUsd =
      typeof costRow?.cost === 'number' && Number.isFinite(costRow.cost) ? costRow.cost : 0;
    const agentMessages = listAgentMessagesByRun(deps.db, run.id, { limit: 100 });
    const latestErrorMsgRow = deps.db
      .prepare(
        `SELECT content FROM agent_messages
         WHERE run_id = ? AND kind = 'error'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(run.id) as { content?: string | null } | undefined;
    const latestFailedStepRow = deps.db
      .prepare(
        `SELECT COALESCE(NULLIF(trim(detail_md), ''), error_code) AS err
         FROM run_steps
         WHERE run_id = ? AND status = 'failed'
         ORDER BY step_index DESC LIMIT 1`,
      )
      .get(run.id) as { err?: string | null } | undefined;
    const errorSummary = deriveRunErrorSummary({
      status: run.status,
      latestErrorMessage: latestErrorMsgRow?.content,
      summaryMd: run.summary_md,
      failedStepError: latestFailedStepRow?.err,
    });
    return c.json({
      run: {
        ...run,
        brief_version: Number(run.brief_version ?? 1),
        plan_version: footprint?.plan_version ?? 0,
        acceptance_status: footprint?.acceptance_status ?? 'unknown',
        worker: footprint?.worker ?? null,
        recovery_state: recoveryState,
        paused_reason: pausedReason,
        error_summary: errorSummary,
        spent_cost_usd: spentCostUsd,
      },
      brief,
      brief_revisions: briefRevisions,
      handoff: handoff ?? null,
      steps,
      child_runs: childRuns,
      deliverables,
      latest_checkpoint: checkpoint,
      checkpoints,
      pending_checkpoint: pendingCheckpoint,
      approvals: approvalsForRun,
      permission_summary: getRunPermissionSummary(deps.db, run.id),
      agent_messages: agentMessages,
      footprint,
      plan_projection: footprint,
      live_activity: readLiveActivityForRun(deps, run.id, run.status),
      watch_findings: watchFindings,
      watch_signals: watchSignals,
    });
  });

  app.post('/api/runs/:id/stop', async (c) => {
    const runId = c.req.param('id');
    const targetRun = deps.runStore.requireRun(runId);
    if (targetRun.worker_role === 'main_approval_anchor') {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${runId}" not found`);
    }
    const treeRows = deps.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
         SELECT id FROM runs WHERE parent_run_id = ?
         UNION ALL
         SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
       )
       SELECT id FROM run_tree`,
      )
      .all(runId) as Array<{ id: string }>;
    const stopRun = async (idToStop: string): Promise<void> => {
      if (deps.runControl) {
        try {
          const result = await deps.runControl({ runId: idToStop, action: 'cancel' });
          if (result.ok) return;
        } catch {
          // Fall back to the store-level stop below.
        }
      }
      deps.runStore.requestExplicitStop(idToStop);
      await deps.quiesceRunSandboxJobs?.([idToStop]);
    };
    await stopRun(runId);
    for (const child of treeRows) {
      try {
        await stopRun(child.id);
      } catch {
        // Ignore already-terminal children
      }
      deps.progress?.note({
        threadId: deps.runStore.requireRun(runId).thread_id,
        runId: child.id,
        state: 'idle',
        reason: 'explicit_stop_child',
        terminal: true,
        isRoot: false,
      });
    }
    const stopped = deps.runStore.requireRun(runId);
    deps.progress?.note({
      threadId: stopped.thread_id,
      runId: stopped.id,
      state: 'idle',
      reason: 'explicit_stop',
      terminal: true,
      isRoot: !stopped.parent_run_id,
    });
    deps.wsHub.flushPendingEvents();
    return c.json(stopped);
  });

  app.post('/api/runs/:id/pause', async (c) => {
    const id = c.req.param('id');
    const run = deps.runStore.requireRun(id);
    if (run.worker_role === 'main_approval_anchor') {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${id}" not found`);
    }
    if (run.status === 'paused') {
      return c.json({ ok: true, run });
    }
    if (run.status !== 'running' && run.status !== 'queued') {
      throw new AiloraError('ERR_CONFLICT', `Run "${id}" is ${run.status} and cannot be paused`);
    }
    if (deps.runControl) {
      const res = await deps.runControl({ runId: id, action: 'pause' });
      if (!res.ok) {
        throw new AiloraError('ERR_CONFLICT', res.error ?? `Failed to pause run "${id}"`);
      }
    } else if (run.status === 'queued') {
      deps.runStore.transitionRun(id, 'paused', {
        reason: 'user_paused',
        nextStep: 'resume_worker',
        checkpointState: { paused_reason: 'user_paused', paused_at: new Date().toISOString() },
      });
    } else {
      throw new AiloraError('ERR_CONFLICT', 'Run control service is unavailable');
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, run: deps.runStore.requireRun(id) });
  });

  app.post('/api/runs/:id/resume', async (c) => {
    const id = c.req.param('id');
    const run = deps.runStore.requireRun(id);
    if (run.worker_role === 'main_approval_anchor') {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${id}" not found`);
    }
    const body = await parseJsonRequest(
      c,
      z
        .object({
          mode: z.enum(['resume', 'redo']).default('resume'),
          instruction: z.string().max(2000).optional(),
        })
        .strict(),
    );
    if (run.status === 'running' || run.status === 'queued') {
      return c.json({ ok: true, run, source_run_id: id, mode: 'resume' as const });
    }
    if (
      run.status !== 'paused' &&
      run.status !== 'interrupted' &&
      !(run.status === 'failed' && body.mode === 'redo')
    ) {
      throw new AiloraError('ERR_CONFLICT', `Run "${id}" is ${run.status} and cannot be resumed`);
    }
    if (body.mode !== 'redo') {
      const pendingGate = findPendingHumanGateForRun(deps.db, id);
      if (pendingGate) {
        const reason =
          pendingGate.kind === 'human_checkpoint'
            ? 'pending_checkpoint'
            : pendingGate.kind === 'approval'
              ? 'pending_approval'
              : 'pending_browser_takeover';
        throw new AiloraError('ERR_CONFLICT', pendingGate.message, {
          details: {
            reason,
            gate_kind: pendingGate.kind,
            gate_ref_id: pendingGate.refId,
            run_id: id,
          },
        });
      }
    }
    if (run.status === 'paused' && body.mode === 'redo') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Run "${id}" is paused; only interrupted or failed runs can be redone`,
      );
    }
    const nowIso = new Date().toISOString();
    const instruction = body.instruction?.trim();
    let resolvedRunId = id;
    let effectiveMode: 'resume' | 'redo' = body.mode;
    if (deps.runControl) {
      const res = await deps.runControl({
        runId: id,
        action: 'resume',
        mode: body.mode,
        ...(instruction ? { instruction } : {}),
      });
      if (!res.ok) {
        throw new AiloraError('ERR_CONFLICT', res.error ?? `Failed to resume run "${id}"`);
      }
      resolvedRunId = res.run_id ?? id;
      effectiveMode = res.mode ?? body.mode;
    } else if (run.status === 'interrupted' || (run.status === 'failed' && body.mode === 'redo')) {
      if (body.mode === 'redo') {
        const redone = await redoInterruptedRun({
          db: deps.db,
          store: deps.runStore,
          runId: id,
          dataDir: deps.workspaceDataDir,
          ...(instruction ? { instruction } : {}),
          nowIso,
          ...(deps.quiesceRunSandboxJobs
            ? { quiesceRunSandboxJobs: deps.quiesceRunSandboxJobs }
            : {}),
        });
        resolvedRunId = redone.newRun.id;
        effectiveMode = 'redo';
      } else {
        const resumed = resumeInterruptedRun({
          db: deps.db,
          store: deps.runStore,
          runId: id,
          ...(instruction ? { instruction } : {}),
          nowIso,
        });
        resolvedRunId = resumed.id;
        effectiveMode = 'resume';
      }
    } else {
      withImmediateTx(deps.db, () => {
        resumePausedRun({
          db: deps.db,
          store: deps.runStore,
          runId: id,
          ...(instruction ? { instruction } : {}),
          nowIso,
        });
      });
    }
    deps.wsHub.flushPendingEvents();
    deps.onRunSpawned?.();
    return c.json({
      ok: true,
      run: deps.runStore.requireRun(resolvedRunId),
      source_run_id: id,
      mode: effectiveMode,
    });
  });

  app.post('/api/runs/:id/steer', async (c) => {
    const run = deps.runStore.requireRun(c.req.param('id'));
    if (run.worker_role === 'main_approval_anchor') {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${run.id}" not found`);
    }
    const body = await parseJsonRequest(
      c,
      z
        .object({
          instruction: z.string().min(1).max(2000).optional(),
        })
        .extend(SteerBriefFieldsSchema.shape)
        .strict()
        .refine(
          (value) =>
            Boolean(value.instruction?.trim()) ||
            value.acceptance_criteria !== undefined ||
            value.verification_brief !== undefined,
          {
            message: 'instruction, acceptance_criteria, or verification_brief is required',
            path: ['instruction'],
          },
        ),
    );
    const nowIso = new Date().toISOString();
    const actor = c.get('session')?.deviceId ?? 'user';
    const updated = updateRunBrief({
      db: deps.db,
      runId: run.id,
      cause: 'steer',
      createdBy: actor,
      ...(body.acceptance_criteria !== undefined
        ? { acceptanceCriteria: body.acceptance_criteria }
        : {}),
      ...(body.verification_brief !== undefined
        ? { verificationBrief: body.verification_brief }
        : {}),
      ...(body.instruction?.trim() ? { instruction: body.instruction.trim() } : {}),
      nowIso,
      via: 'api_steer',
      auditActor: actor,
      auditPlane: 'interaction',
      auditAction: 'worker.steer',
    });
    deps.wsHub.flushPendingEvents();
    deps.onRunSpawned?.();
    return c.json({
      ok: true,
      run_id: run.id,
      signal_id: updated.signal_id,
      brief_version: updated.version,
      acknowledged: false,
      pending: true,
      verification_route: updated.routeDecision.route,
      route_rule_id: updated.routeDecision.matched_rule_id,
      ...(updated.route_downgrade_prevented ? { route_downgrade_prevented: true } : {}),
    });
  });
}

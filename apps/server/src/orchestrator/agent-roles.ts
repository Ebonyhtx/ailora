import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  MAX_ACTIVE_CRON_SUBAGENTS,
  MAX_ACTIVE_SUBAGENTS,
  MAX_PAUSED_SUBAGENTS_PER_THREAD,
  RunLaneSchema,
  SubagentRoleSchema,
  assertSubagentDispatchAllowed,
  type AgentRole,
  type RunLane,
  type SubagentRole,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';

/**
 * Normalizes a persisted `runs.agent_role` value. Legacy rows (pre-migration 0016) default
 * to `worker`, which under the ADR-0040 matrix can never dispatch subagents.
 */
export function normalizeRunAgentRole(raw: unknown): SubagentRole {
  const parsed = SubagentRoleSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'worker';
}

export interface ResolvedRunDispatch {
  readonly parentRole: AgentRole;
  readonly parentDepth: number;
  readonly childRole: SubagentRole;
  readonly childDepth: number;
}

/**
 * Validates one Run-creation dispatch against ADR-0040's closed role/depth matrix.
 * Root Runs are children of `main` at depth 1; a Run's depth is its parent-chain length
 * with the root at depth 1. Workers and verifiers cannot dispatch children, so any nested
 * dispatch is rejected before insertion (MAX_SUBAGENT_DEPTH = 1, ADR-0047).
 */
export function resolveRunDispatch(
  db: DatabaseSync,
  input: {
    readonly parentRunId?: string | null | undefined;
    readonly childRole: SubagentRole;
    readonly threadId?: string | undefined;
  },
): ResolvedRunDispatch {
  const childRole = SubagentRoleSchema.parse(input.childRole);
  if (!input.parentRunId) {
    assertSubagentDispatchAllowed({
      parent_role: 'main',
      parent_depth: 0,
      child_role: childRole,
    });
    return { parentRole: 'main', parentDepth: 0, childRole, childDepth: 1 };
  }

  const parentRow = db
    .prepare('SELECT id, thread_id, agent_role, parent_run_id FROM runs WHERE id = ?')
    .get(input.parentRunId) as
    | {
        id: string;
        thread_id: string;
        agent_role: string | null;
        parent_run_id: string | null;
      }
    | undefined;
  if (!parentRow) {
    throw new AiloraError('ERR_NOT_FOUND', `Parent run "${input.parentRunId}" not found`);
  }
  if (input.threadId && parentRow.thread_id !== input.threadId) {
    throw new AiloraError('ERR_VALIDATION', 'Parent run belongs to a different thread', {
      details: { parent_run_id: parentRow.id },
    });
  }

  const parentRole = normalizeRunAgentRole(parentRow.agent_role);
  // A root Run is a child of main (depth 1); each recorded parent adds one level.
  let parentDepth = 1;
  let cursorParentId = parentRow.parent_run_id;
  const seen = new Set<string>([parentRow.id]);
  while (cursorParentId) {
    if (seen.has(cursorParentId)) {
      throw new AiloraError('ERR_TX_INVARIANT', 'Run parent chain contains a cycle');
    }
    seen.add(cursorParentId);
    const ancestor = db
      .prepare('SELECT parent_run_id FROM runs WHERE id = ?')
      .get(cursorParentId) as { parent_run_id: string | null } | undefined;
    if (!ancestor) {
      throw new AiloraError('ERR_TX_INVARIANT', `Run parent "${cursorParentId}" not found`);
    }
    parentDepth += 1;
    cursorParentId = ancestor.parent_run_id;
  }

  const childDepth = assertSubagentDispatchAllowed({
    parent_role: parentRole,
    parent_depth: parentDepth,
    child_role: childRole,
  });
  return { parentRole, parentDepth, childRole, childDepth };
}

/**
 * ADR-0123 Lane 2 vs Lane 3 concurrency cap lookup:
 * - `'interactive'` lane: `MAX_ACTIVE_SUBAGENTS = 6`
 * - `'cron'` lane: reserved `MAX_ACTIVE_CRON_SUBAGENTS = 2` (NEVER competes with interactive 6!)
 */
export function maxActiveSubagentsForLane(lane: RunLane): number {
  return lane === 'cron' ? MAX_ACTIVE_CRON_SUBAGENTS : MAX_ACTIVE_SUBAGENTS;
}

/**
 * Counts currently active subagents in the requested lane using `idx_runs_lane_active`.
 * ADR-0124 WS1: Counts ONLY actively executing runs (`status IN ('queued', 'running')`).
 * Static `'paused'`, `'awaiting_approval'`, `'awaiting_user'`, terminal, and historical
 * `'verifier'` runs NEVER consume active concurrency slots.
 */
export function countActiveSubagentsByLane(
  db: DatabaseSync,
  lane: RunLane,
  threadId?: string | undefined,
): number {
  const parsedLane = RunLaneSchema.parse(lane);
  if (threadId) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM runs
         WHERE lane = ?
           AND thread_id = ?
           AND agent_role <> 'verifier'
           AND COALESCE(worker_role, '') <> 'main_approval_anchor'
           AND status IN ('queued', 'running')`,
      )
      .get(parsedLane, threadId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs
       WHERE lane = ?
         AND agent_role <> 'verifier'
         AND COALESCE(worker_role, '') <> 'main_approval_anchor'
         AND status IN ('queued', 'running')`,
    )
    .get(parsedLane) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

/**
 * Enforces the atomic lane concurrency ceiling (must be called inside `BEGIN IMMEDIATE` before
 * inserting or resuming a subagent run).
 * ADR-0124 WS1: Counts ONLY `status IN ('queued', 'running')` (NEVER static `'paused'`,
 * `'awaiting_approval'`, or `'awaiting_user'`).
 */
export function assertSubagentLaneCapacity(
  db: DatabaseSync,
  lane: RunLane,
  options?: {
    readonly excludeRunId?: string | undefined;
    readonly maxActiveOverride?: number | undefined;
  },
): { readonly activeCount: number; readonly maxActive: number } {
  const parsedLane = RunLaneSchema.parse(lane);
  const maxActive = options?.maxActiveOverride ?? maxActiveSubagentsForLane(parsedLane);
  const row = options?.excludeRunId
    ? (db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM runs
           WHERE lane = ?
             AND id <> ?
             AND agent_role <> 'verifier'
             AND COALESCE(worker_role, '') <> 'main_approval_anchor'
             AND status IN ('queued', 'running')`,
        )
        .get(parsedLane, options.excludeRunId) as { cnt: number } | undefined)
    : (db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM runs
           WHERE lane = ?
             AND agent_role <> 'verifier'
             AND COALESCE(worker_role, '') <> 'main_approval_anchor'
             AND status IN ('queued', 'running')`,
        )
        .get(parsedLane) as { cnt: number } | undefined);
  const activeCount = Number(row?.cnt ?? 0);
  if (activeCount >= maxActive) {
    throw new AiloraError(
      'ERR_CONFLICT',
      `Subagent lane "${parsedLane}" reached concurrency cap (${activeCount}/${maxActive})`,
      {
        details: {
          lane: parsedLane,
          active_count: activeCount,
          max_active: maxActive,
        },
      },
    );
  }
  return { activeCount, maxActive };
}

/**
 * ADR-0124 WS1: Enforces per-thread bounded retention for static `'paused'` subagent checkpoints
 * (`MAX_PAUSED_SUBAGENTS_PER_THREAD = 12`). When exceeded, cleanly expires the oldest unclaimed
 * paused runs (cancelling them with full audit/event trail) while never touching `excludeRunId`.
 */
export function enforcePausedSubagentRetentionCap(
  db: DatabaseSync,
  threadId: string,
  options?: {
    readonly maxPaused?: number | undefined;
    readonly excludeRunId?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): { readonly expiredRunIds: readonly string[] } {
  const maxPaused = Math.max(1, Math.floor(options?.maxPaused ?? MAX_PAUSED_SUBAGENTS_PER_THREAD));
  const nowIso = options?.nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    const pausedRows = db
      .prepare(
        `SELECT id, subagent_name, template, lane, updated_at
         FROM runs
         WHERE thread_id = ?
           AND status = 'paused'
           AND agent_role <> 'verifier'
           AND COALESCE(worker_role, '') <> 'main_approval_anchor'
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(threadId) as Array<{
      id: string;
      subagent_name: string | null;
      template: string | null;
      lane: string | null;
      updated_at: string;
    }>;

    if (pausedRows.length <= maxPaused) {
      return { expiredRunIds: [] };
    }

    const keepIds = new Set<string>();
    if (options?.excludeRunId) {
      keepIds.add(options.excludeRunId);
    }
    for (const row of pausedRows) {
      if (keepIds.size >= maxPaused) break;
      keepIds.add(row.id);
    }

    const overflow = pausedRows.filter((row) => !keepIds.has(row.id));
    const expiredRunIds: string[] = [];
    for (const row of overflow) {
      // Never expire a paused run pinned by a pending human checkpoint or approval.
      try {
        const pinned = db
          .prepare(
            `SELECT 1 FROM approvals WHERE run_id = ? AND status = 'pending'
             UNION ALL
             SELECT 1 FROM human_checkpoints WHERE run_id = ? AND status = 'pending'
             LIMIT 1`,
          )
          .get(row.id, row.id);
        if (pinned) continue;
      } catch {
        // Minimal test DB without approvals/human_checkpoints proceeds cleanly.
      }
      const updated = db
        .prepare(
          `UPDATE runs
           SET status = 'cancelled',
               lease_owner = NULL,
               lease_expires_at = NULL,
               completed_at = COALESCE(completed_at, ?),
               updated_at = ?
           WHERE id = ? AND status = 'paused'`,
        )
        .run(nowIso, nowIso, row.id);
      if (Number(updated.changes) !== 1) continue;
      expiredRunIds.push(row.id);
      appendEventLog(db, {
        eventType: 'run.updated',
        entityType: 'run',
        entityId: row.id,
        payload: {
          run_id: row.id,
          thread_id: threadId,
          status: 'cancelled',
          reason: 'paused_retention_cap_expired',
        },
        createdAt: nowIso,
      });
      appendEventLog(db, {
        eventType: 'subagent.status',
        entityType: 'run',
        entityId: row.id,
        payload: {
          run_id: row.id,
          thread_id: threadId,
          subagent_name: row.subagent_name ?? row.id,
          template: row.template ?? 'worker',
          lane: row.lane ?? 'interactive',
          status: 'cancelled',
          error_summary: `Expired stale paused checkpoint (per-thread cap ${maxPaused}).`,
        },
        createdAt: nowIso,
      });
      appendAuditLog(db, {
        actor: 'system:orchestrator',
        plane: 'orchestrator',
        action: 'subagent.paused_retention_expired',
        targetRef: row.id,
        metadata: {
          thread_id: threadId,
          max_paused: maxPaused,
          previous_updated_at: row.updated_at,
        },
        timestamp: nowIso,
      });
    }
    return { expiredRunIds };
  });
}

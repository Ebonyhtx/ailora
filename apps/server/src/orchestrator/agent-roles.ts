import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  MAX_ACTIVE_CRON_SUBAGENTS,
  MAX_ACTIVE_SUBAGENTS,
  RunLaneSchema,
  SubagentRoleSchema,
  assertSubagentDispatchAllowed,
  type AgentRole,
  type RunLane,
  type SubagentRole,
} from '@ailora/protocol';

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
 * Paused, completed, failed, cancelled, and historical `verifier` runs do not consume active slots.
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
           AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')`,
      )
      .get(parsedLane, threadId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs
       WHERE lane = ?
         AND agent_role <> 'verifier'
         AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')`,
    )
    .get(parsedLane) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

/**
 * Enforces the atomic lane concurrency ceiling (must be called inside `BEGIN IMMEDIATE` before
 * inserting or resuming a subagent run).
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
             AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')`,
        )
        .get(parsedLane, options.excludeRunId) as { cnt: number } | undefined)
    : (db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM runs
           WHERE lane = ?
             AND agent_role <> 'verifier'
             AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')`,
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

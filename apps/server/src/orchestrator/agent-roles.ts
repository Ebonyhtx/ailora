import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  assertSubagentDispatchAllowed,
  SubagentRoleSchema,
  type AgentRole,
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

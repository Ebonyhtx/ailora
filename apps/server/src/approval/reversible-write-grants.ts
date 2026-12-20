import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  isReversibleWriteGrantUseCase,
  parseReversibleWriteGrantDestination,
} from '@ailora/protocol';
import { goalLifecycleReadOnly } from '../db/index.js';

/**
 * Exact destination binding for a future goal-scoped reversible-write grant (ADR-0067
 * E2-1 option A). The raw destination encodes both the goal id and the relative target
 * path, and the resolver must confirm the exact target exists before any grant is
 * created or consumed.
 */
export interface BoundReversibleWriteGrantTarget {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly goal_id: string;
  readonly relative_path: string;
}

export interface ReversibleWriteTargetResolver {
  resolve(input: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
  }): BoundReversibleWriteGrantTarget | null;
}

/**
 * Legacy fail-closed resolver retained for tests/harnesses that explicitly opt out of
 * goal-workspace grants. Production `PreapprovalStore` uses the exact Goal workspace resolver.
 */
export const DENY_ALL_REVERSIBLE_WRITE_TARGETS: ReversibleWriteTargetResolver = Object.freeze({
  resolve: () => null,
});

/**
 * Production C9 resolver (ADR-0072): only exact `goal:<goal-id>:<relative-path>` targets whose
 * Goal exists, is active, owns a bound workspace thread, and has initialized `goal_workspaces`
 * metadata are grantable. Wildcards, absolute paths, traversal, cross-Goal prefixes and
 * unbound Goals fail closed. Payments, hard deletes and external sends never enter this resolver
 * (they are not reversible-write use cases and are rejected by red-line gates first).
 */
export function createGoalReversibleWriteTargetResolver(
  db: DatabaseSync,
): ReversibleWriteTargetResolver {
  return {
    resolve(input) {
      const connector = input.connector.trim().toLowerCase();
      const destination = input.destination.trim();
      const useCase = input.use_case.trim();
      if (connector !== 'sandbox') return null;
      if (!isReversibleWriteGrantUseCase(useCase)) return null;
      const parsed = parseReversibleWriteGrantDestination(destination);
      if (!parsed) return null;
      const goal = db
        .prepare(
          `SELECT g.id, g.status, g.workspace_thread_id, gw.head_rev
           FROM goals g
           JOIN goal_workspaces gw ON gw.goal_id = g.id
           JOIN threads t ON t.id = g.workspace_thread_id AND t.kind = 'workspace'
           WHERE g.id = ? AND t.archived_at IS NULL`,
        )
        .get(parsed.goal_id) as
        { id: string; status: string; workspace_thread_id: string; head_rev: number } | undefined;
      if (!goal) return null;
      if (goal.status !== 'active') return null;
      if (goalLifecycleReadOnly(db, goal.id)) return null;
      if (!Number.isInteger(goal.head_rev) || goal.head_rev < 0) return null;
      if (
        goal.head_rev > 0 &&
        !db
          .prepare('SELECT 1 FROM goal_workspace_revisions WHERE goal_id = ? AND rev = ?')
          .get(goal.id, goal.head_rev)
      ) {
        return null;
      }
      // The parser already rejects wildcards/absolute/traversal/control/backslash/percent; add
      // an explicit canonical segment check so resolver-level guarantees never drift.
      const segments = parsed.relative_path.split('/');
      if (
        segments.length === 0 ||
        segments.some((segment) => !segment || segment === '.' || segment === '..')
      ) {
        return null;
      }
      return {
        connector,
        destination,
        use_case: useCase,
        goal_id: goal.id,
        relative_path: parsed.relative_path,
      };
    },
  };
}

export function tryBindReversibleWriteGrantTarget(
  input: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
  },
  resolver: ReversibleWriteTargetResolver = DENY_ALL_REVERSIBLE_WRITE_TARGETS,
): BoundReversibleWriteGrantTarget | null {
  const connector = input.connector.trim().toLowerCase();
  const destination = input.destination.trim();
  const useCase = input.use_case.trim();
  if (connector !== 'sandbox') return null;
  if (!isReversibleWriteGrantUseCase(useCase)) return null;
  const parsed = parseReversibleWriteGrantDestination(destination);
  if (!parsed) return null;
  let target: BoundReversibleWriteGrantTarget | null = null;
  try {
    target = resolver.resolve({ connector, destination, use_case: useCase });
  } catch {
    return null;
  }
  if (!target) return null;
  if (
    target.connector !== connector ||
    target.destination !== destination ||
    target.use_case !== useCase ||
    target.goal_id !== parsed.goal_id ||
    target.relative_path !== parsed.relative_path
  ) {
    return null;
  }
  return target;
}

export function bindReversibleWriteGrantTarget(
  input: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
  },
  resolver: ReversibleWriteTargetResolver = DENY_ALL_REVERSIBLE_WRITE_TARGETS,
): BoundReversibleWriteGrantTarget {
  const useCase = input.use_case.trim();
  if (!isReversibleWriteGrantUseCase(useCase)) {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'This action is not a grantable reversible-write use case',
    );
  }
  const parsed = parseReversibleWriteGrantDestination(input.destination);
  if (!parsed) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Reversible-write grants require an exact goal workspace destination binding',
    );
  }
  const target = tryBindReversibleWriteGrantTarget(input, resolver);
  if (!target) {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Reversible-write grants require an active Goal workspace target matching the exact destination',
    );
  }
  return target;
}

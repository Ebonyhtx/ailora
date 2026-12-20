import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  isReversibleWriteGrantUseCase,
  parseReversibleWriteGrantDestination,
} from '@ailora/protocol';
import {
  commitGoalChanges,
  validateGoalWorkspacePath,
  type CommitGoalChangesResult,
} from '../db/index.js';
import type { ActionAuthorizer, AuthorizedActionSource } from './authorize.js';
import {
  createGoalReversibleWriteTargetResolver,
  type BoundReversibleWriteGrantTarget,
} from './reversible-write-grants.js';

export interface GoalReversibleWriteAuthorization {
  readonly target: BoundReversibleWriteGrantTarget;
  readonly source: AuthorizedActionSource;
}

export interface AuthorizeGoalReversibleWriteInput {
  readonly db: DatabaseSync;
  readonly authorizer: ActionAuthorizer;
  readonly goalId: string;
  readonly relativePath: string;
  readonly useCase: string;
  readonly runId: string;
  readonly approvalId?: string | undefined;
  readonly routineId?: string | undefined;
  readonly permissionMode?: 'auto' | 'ask' | undefined;
  readonly impactSummary?: string | undefined;
  readonly scriptPreview?: string | undefined;
  readonly actor?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly riskTier?: 'low' | 'medium' | 'high' | undefined;
}

const RED_LINE_USE_CASE_RE =
  /(?:payment|purchase|checkout|hard.?delete|delete|external.?send|send.?mail|email|message)/i;

function assertReversibleUseCase(useCase: string): string {
  const clean = useCase.trim();
  if (RED_LINE_USE_CASE_RE.test(clean) || !isReversibleWriteGrantUseCase(clean)) {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Payments, hard deletes, and external sends can never use reversible-write authorization',
    );
  }
  return clean;
}

function resolveExactTarget(
  db: DatabaseSync,
  input: {
    readonly connector: string;
    readonly destination: string;
    readonly useCase: string;
  },
): BoundReversibleWriteGrantTarget {
  const resolver = createGoalReversibleWriteTargetResolver(db);
  const target = resolver.resolve({
    connector: input.connector,
    destination: input.destination,
    use_case: input.useCase,
  });
  if (!target) {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Reversible-write target is not an active, canonical Goal workspace path',
    );
  }
  return target;
}

function assertAuthorizedTargetMatches(
  source: AuthorizedActionSource,
  target: BoundReversibleWriteGrantTarget,
): void {
  if (source.mode === 'capability_grant') {
    const bound = source.reversible_write_target;
    if (
      !bound ||
      bound.connector !== target.connector ||
      bound.destination !== target.destination ||
      bound.use_case !== target.use_case ||
      bound.goal_id !== target.goal_id ||
      bound.relative_path !== target.relative_path
    ) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'Reversible-write capability grant does not match the exact Goal target',
      );
    }
    return;
  }
  if (source.mode === 'approval') {
    const approval = source.approval;
    if (
      approval.connector.trim().toLowerCase() !== target.connector ||
      approval.destination.trim() !== target.destination ||
      approval.use_case.trim() !== target.use_case
    ) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'Approval does not match the exact Goal reversible-write target',
      );
    }
    return;
  }
  throw new AiloraError(
    'ERR_APPROVAL_HIGH_RISK_SCOPE',
    'Reversible-write Goal commits require an exact approval or bound capability grant',
  );
}

/**
 * Consumes an exact Goal reversible-write authorization (`goal:<goal-id>:<relative-path>`)
 * through `ActionAuthorizer`. Red-line use cases are rejected before any grant/approval lookup;
 * only active canonical Goal workspace targets survive resolution, and any source/target
 * mismatch fails closed. The returned binding is later re-validated at the CAS commit boundary.
 */
export function authorizeGoalReversibleWrite(
  input: AuthorizeGoalReversibleWriteInput,
): GoalReversibleWriteAuthorization {
  const useCase = assertReversibleUseCase(input.useCase);
  const relativePath = validateGoalWorkspacePath(input.relativePath);
  const destination = `goal:${input.goalId}:${relativePath}`;
  const parsed = parseReversibleWriteGrantDestination(destination);
  if (!parsed || parsed.goal_id !== input.goalId || parsed.relative_path !== relativePath) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Reversible-write destination must be an exact canonical goal:<goal-id>:<relative-path> binding',
    );
  }
  const target = resolveExactTarget(input.db, {
    connector: 'sandbox',
    destination,
    useCase,
  });
  const source = input.authorizer.authorize({
    connector: 'sandbox',
    destination,
    use_case: useCase,
    run_id: input.runId,
    risk_tier: input.riskTier ?? 'medium',
    ...(input.approvalId ? { approval_id: input.approvalId } : {}),
    ...(input.routineId ? { routine_id: input.routineId } : {}),
    ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
    ...(input.impactSummary ? { impact_summary: input.impactSummary } : {}),
    ...(input.scriptPreview ? { script_preview: input.scriptPreview } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  assertAuthorizedTargetMatches(source, target);
  return { target, source };
}

export interface CommitGoalReversibleWriteInput {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly authorized: GoalReversibleWriteAuthorization;
  readonly baseRev: number;
  readonly content: string | Buffer;
  readonly messageMd?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly runId?: string | undefined;
  readonly actor?: string | undefined;
  readonly nowIso?: string | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly maxCommitBytes?: number | undefined;
  readonly diskUsedRatioFn?: (() => number) | undefined;
}

/**
 * Real C9 write boundary: re-validates the exact target (Goal still active, workspace revision
 * still present), validates the CAS base revision, and commits only the bound relative path
 * through `commitGoalChanges`. Stale bases return the structured conflict diff without writes.
 */
export function commitGoalReversibleWrite(
  input: CommitGoalReversibleWriteInput,
): CommitGoalChangesResult {
  const { target, source } = input.authorized;
  const useCase = assertReversibleUseCase(target.use_case);
  const relativePath = validateGoalWorkspacePath(target.relative_path);
  const parsed = parseReversibleWriteGrantDestination(target.destination);
  if (
    target.connector !== 'sandbox' ||
    !parsed ||
    parsed.goal_id !== target.goal_id ||
    parsed.relative_path !== relativePath ||
    target.destination !== `goal:${target.goal_id}:${relativePath}`
  ) {
    throw new AiloraError(
      'ERR_APPROVAL_MISMATCH',
      'Reversible-write binding does not match its canonical Goal target',
    );
  }
  const freshTarget = resolveExactTarget(input.db, {
    connector: target.connector,
    destination: target.destination,
    useCase,
  });
  if (
    freshTarget.goal_id !== target.goal_id ||
    freshTarget.relative_path !== relativePath ||
    freshTarget.destination !== target.destination
  ) {
    throw new AiloraError('ERR_APPROVAL_MISMATCH', 'Reversible-write target changed before commit');
  }
  assertAuthorizedTargetMatches(source, freshTarget);
  if (!Number.isInteger(input.baseRev) || input.baseRev < 0) {
    throw new AiloraError('ERR_VALIDATION', 'base_rev must be a non-negative integer');
  }
  if (
    input.baseRev > 0 &&
    !input.db
      .prepare('SELECT 1 FROM goal_workspace_revisions WHERE goal_id = ? AND rev = ?')
      .get(freshTarget.goal_id, input.baseRev)
  ) {
    throw new AiloraError(
      'ERR_NOT_FOUND',
      `Goal revision ${input.baseRev} does not exist for CAS validation`,
    );
  }
  return commitGoalChanges(input.db, input.dataDir, {
    goalId: freshTarget.goal_id,
    baseRev: input.baseRev,
    changes: [{ path: relativePath, op: 'write', content: input.content }],
    ...(input.messageMd !== undefined ? { messageMd: input.messageMd } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
    ...(input.nowIso !== undefined ? { nowIso: input.nowIso } : {}),
    ...(input.maxFileBytes !== undefined ? { maxFileBytes: input.maxFileBytes } : {}),
    ...(input.maxCommitBytes !== undefined ? { maxCommitBytes: input.maxCommitBytes } : {}),
    ...(input.diskUsedRatioFn !== undefined ? { diskUsedRatioFn: input.diskUsedRatioFn } : {}),
  });
}

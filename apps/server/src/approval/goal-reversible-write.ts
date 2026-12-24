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
  /** Internal compound-commit paths; every path must be covered by the consumed project grant. */
  readonly requiredPaths?: readonly string[] | undefined;
}

function assertReversibleUseCase(useCase: string): string {
  const clean = useCase.trim();
  if (!isReversibleWriteGrantUseCase(clean)) {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Only typed reversible Goal workspace actions can use this authorization path',
    );
  }
  return clean;
}

function pathWithinGrant(
  grant: { readonly scope: unknown; readonly constraints: unknown },
  goalId: string,
  relativePath: string,
): boolean {
  const scope = grant.scope as {
    readonly target_kind?: string;
    readonly goal_id?: string;
    readonly base_rel_path?: string;
  };
  if (scope.target_kind !== 'goal_workspace' || scope.goal_id !== goalId) return false;
  if (scope.base_rel_path) {
    if (
      relativePath !== scope.base_rel_path &&
      !relativePath.startsWith(`${scope.base_rel_path}/`)
    ) {
      return false;
    }
  }
  const constraints = grant.constraints as { readonly allowed_subpaths?: readonly string[] };
  if (constraints.allowed_subpaths && constraints.allowed_subpaths.length > 0) {
    return constraints.allowed_subpaths.some(
      (subpath) => relativePath === subpath || relativePath.startsWith(`${subpath}/`),
    );
  }
  return true;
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
  if (source.mode === 'autonomy_grant') {
    if (
      source.grant.kind !== 'project' ||
      !pathWithinGrant(
        { scope: source.grant.scope, constraints: source.grant.constraints },
        target.goal_id,
        target.relative_path,
      )
    ) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'Project handover does not cover the exact Goal target',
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
    'Reversible-write Goal commits require an exact approval or project handover',
  );
}

/**
 * Consumes an exact Goal reversible-write authorization (`goal:<goal-id>:<relative-path>`)
 * through `ActionAuthorizer`. Red-line use cases are rejected before any grant/approval lookup;
 * only active canonical Goal workspace targets survive resolution, and any source/target
 * mismatch fails closed. The returned binding is later re-validated at the CAS commit boundary.
 */
function buildGoalReversibleWriteRequest(
  input: Omit<AuthorizeGoalReversibleWriteInput, 'relativePath'>,
  useCase: string,
  relativePath: string,
  requiredPaths?: readonly string[],
) {
  return {
    connector: 'sandbox',
    destination: `goal:${input.goalId}:${relativePath}`,
    use_case: useCase,
    run_id: input.runId,
    risk_tier: input.riskTier ?? ('medium' as const),
    capability_hint: 'project' as const,
    detail: {
      goal_id: input.goalId,
      relative_path: relativePath,
      ...(requiredPaths && requiredPaths.length > 0 ? { required_paths: requiredPaths } : {}),
    },
    ...(input.approvalId ? { approval_id: input.approvalId } : {}),
    ...(input.routineId ? { routine_id: input.routineId } : {}),
    ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
    ...(input.impactSummary ? { impact_summary: input.impactSummary } : {}),
    ...(input.scriptPreview ? { script_preview: input.scriptPreview } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  };
}

export function authorizeGoalReversibleWrite(
  input: AuthorizeGoalReversibleWriteInput,
): GoalReversibleWriteAuthorization {
  const useCase = assertReversibleUseCase(input.useCase);
  const relativePath = validateGoalWorkspacePath(input.relativePath);
  const requiredPaths = input.requiredPaths?.length
    ? [...new Set(input.requiredPaths.map((path) => validateGoalWorkspacePath(path)))]
    : undefined;
  if (requiredPaths && !requiredPaths.includes(relativePath)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Compound authorization paths must include the primary Goal path',
    );
  }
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
  const source = input.authorizer.authorize(
    buildGoalReversibleWriteRequest(input, useCase, relativePath, requiredPaths),
  );
  assertAuthorizedTargetMatches(source, target);
  return { target, source };
}

export interface GoalWorkspaceCommitChange {
  readonly path: string;
  readonly op: 'write' | 'delete';
  readonly content?: string | undefined;
}

export interface AuthorizeGoalWorkspaceCommitInput extends Omit<
  AuthorizeGoalReversibleWriteInput,
  'relativePath'
> {
  readonly changes: readonly GoalWorkspaceCommitChange[];
}

export interface GoalWorkspaceCommitAuthorization extends GoalReversibleWriteAuthorization {
  readonly relativePaths: readonly string[];
}

/**
 * Authorizes a bound Goal workspace commit (one or many paths) as one action: a project
 * handover must cover every path, while a single exact approval may only cover that exact
 * path. The first path is resolved through the normal PermissionEngine ladder so the approval
 * card carries the project offer when no handover exists yet.
 */
export function authorizeGoalWorkspaceCommit(
  input: AuthorizeGoalWorkspaceCommitInput,
): GoalWorkspaceCommitAuthorization {
  if (input.changes.length === 0) {
    throw new AiloraError('ERR_VALIDATION', 'Goal commit requires at least one change');
  }
  const paths: string[] = [];
  for (const change of input.changes) {
    const clean = validateGoalWorkspacePath(change.path);
    if (!paths.includes(clean)) paths.push(clean);
  }
  const primary = paths[0];
  if (!primary) {
    throw new AiloraError('ERR_VALIDATION', 'Goal commit requires at least one canonical path');
  }
  if (paths.length > 1) {
    const useCase = assertReversibleUseCase(input.useCase);
    const target = resolveExactTarget(input.db, {
      connector: 'sandbox',
      destination: `goal:${input.goalId}:${primary}`,
      useCase,
    });
    // Validate the whole compound commit without consuming any authorization first. A
    // single-path exact approval can never cover multiple paths; the preview lets us reject
    // that mismatch with the approval and any partial grant left untouched. The compound
    // request carries every required path so a narrower grant cannot shadow a wider one.
    const preview = input.authorizer.getEngine().evaluate({
      ...buildGoalReversibleWriteRequest(input, useCase, primary, paths),
      dry_run: true,
    });
    if (preview.outcome === 'allow' && preview.source) {
      if (preview.source.mode === 'autonomy_grant') {
        const grant = preview.source.grant;
        if (
          grant.kind !== 'project' ||
          !paths.every((path) =>
            pathWithinGrant(
              { scope: grant.scope, constraints: grant.constraints },
              target.goal_id,
              path,
            ),
          )
        ) {
          throw new AiloraError(
            'ERR_APPROVAL_MISMATCH',
            'Project handover does not cover every path in this Goal commit',
          );
        }
        const authorized = authorizeGoalReversibleWrite({
          ...input,
          relativePath: primary,
          requiredPaths: paths,
        });
        if (authorized.source.mode !== 'autonomy_grant') {
          throw new AiloraError(
            'ERR_APPROVAL_MISMATCH',
            'A single approval can only cover the exact approved Goal path; pick the project handover for multi-file commits',
          );
        }
        return { ...authorized, relativePaths: paths };
      }
      if (preview.source.mode === 'approval') {
        throw new AiloraError(
          'ERR_APPROVAL_MISMATCH',
          'A single approval can only cover the exact approved Goal path; pick the project handover for multi-file commits',
        );
      }
    }
    if (preview.outcome === 'ask_user') {
      // Distinguish a partial project grant (known scope that does not cover every path)
      // from a genuinely missing grant (which should ask the user with the project offer).
      const basePreview = input.authorizer.getEngine().evaluate({
        ...buildGoalReversibleWriteRequest(input, useCase, primary),
        dry_run: true,
      });
      if (basePreview.outcome === 'allow' && basePreview.source?.mode === 'autonomy_grant') {
        throw new AiloraError(
          'ERR_APPROVAL_MISMATCH',
          'Project handover does not cover every path in this Goal commit',
        );
      }
      if (preview.error) {
        throw preview.error;
      }
    }
    if (preview.outcome === 'deny') {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        preview.agent_feedback ?? 'This Goal commit is not allowed by the current scope',
        {
          details: {
            reason_code: preview.reason_code,
            ...(preview.policy ? { policy: preview.policy } : {}),
            ...(preview.grant_id ? { grant_id: preview.grant_id } : {}),
            agent_feedback: preview.agent_feedback,
            user_summary: preview.user_summary,
          },
        },
      );
    }
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Goal commits require an exact approval or project handover',
    );
  }
  const authorized = authorizeGoalReversibleWrite({
    ...input,
    relativePath: primary,
  });
  if (authorized.source.mode === 'autonomy_grant') {
    for (const path of paths) {
      if (
        authorized.source.grant.kind !== 'project' ||
        !pathWithinGrant(
          {
            scope: authorized.source.grant.scope,
            constraints: authorized.source.grant.constraints,
          },
          authorized.target.goal_id,
          path,
        )
      ) {
        throw new AiloraError(
          'ERR_APPROVAL_MISMATCH',
          'Project handover does not cover every path in this Goal commit',
        );
      }
    }
  } else if (authorized.source.mode === 'approval') {
    if (paths.length !== 1 || paths[0] !== authorized.target.relative_path) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'A single approval can only cover the exact approved Goal path; pick the project handover for multi-file commits',
      );
    }
  } else {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Goal commits require an exact approval or project handover',
    );
  }
  return { ...authorized, relativePaths: paths };
}

export interface CommitGoalWorkspaceChangesInput {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly authorized: GoalWorkspaceCommitAuthorization;
  readonly baseRev: number;
  readonly changes: readonly GoalWorkspaceCommitChange[];
  readonly messageMd?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly runId?: string | undefined;
  readonly actor?: string | undefined;
  readonly nowIso?: string | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly maxCommitBytes?: number | undefined;
  readonly diskUsedRatioFn?: (() => number) | undefined;
}

export function commitGoalWorkspaceChanges(
  input: CommitGoalWorkspaceChangesInput,
): CommitGoalChangesResult {
  const { target, source, relativePaths } = input.authorized;
  const useCase = assertReversibleUseCase(target.use_case);
  const validatedPaths: string[] = [];
  for (const change of input.changes) {
    const clean = validateGoalWorkspacePath(change.path);
    if (!validatedPaths.includes(clean)) validatedPaths.push(clean);
  }
  if (
    validatedPaths.length !== relativePaths.length ||
    validatedPaths.some((path) => !relativePaths.includes(path))
  ) {
    throw new AiloraError(
      'ERR_APPROVAL_MISMATCH',
      'Goal commit changes do not match the authorized paths',
    );
  }
  const freshTarget = resolveExactTarget(input.db, {
    connector: target.connector,
    destination: target.destination,
    useCase,
  });
  if (
    freshTarget.goal_id !== target.goal_id ||
    freshTarget.relative_path !== target.relative_path ||
    freshTarget.destination !== target.destination
  ) {
    throw new AiloraError('ERR_APPROVAL_MISMATCH', 'Reversible-write target changed before commit');
  }
  if (source.mode === 'autonomy_grant') {
    for (const path of relativePaths) {
      if (
        source.grant.kind !== 'project' ||
        !pathWithinGrant(
          { scope: source.grant.scope, constraints: source.grant.constraints },
          freshTarget.goal_id,
          path,
        )
      ) {
        throw new AiloraError(
          'ERR_APPROVAL_MISMATCH',
          'Project handover no longer covers every path in this Goal commit',
        );
      }
    }
  } else if (source.mode === 'approval') {
    if (relativePaths.length !== 1 || relativePaths[0] !== freshTarget.relative_path) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'Approval does not cover every path in this Goal commit',
      );
    }
  } else {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Goal commits require an exact approval or project handover',
    );
  }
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
    changes: input.changes.map((change) => ({
      path: validateGoalWorkspacePath(change.path),
      op: change.op,
      ...(change.content !== undefined ? { content: change.content } : {}),
    })),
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

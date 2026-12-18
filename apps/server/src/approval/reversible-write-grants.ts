import {
  AiloraError,
  isReversibleWriteGrantUseCase,
  parseReversibleWriteGrantDestination,
} from '@ailora/protocol';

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
 * Production default: goal-level workspaces are not designed yet, so there is no
 * grantable target and every reversible-write grant attempt fails closed.
 */
export const DENY_ALL_REVERSIBLE_WRITE_TARGETS: ReversibleWriteTargetResolver = Object.freeze({
  resolve: () => null,
});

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
      'Reversible-write grants are not grantable until goal workspace targets are configured',
    );
  }
  return target;
}

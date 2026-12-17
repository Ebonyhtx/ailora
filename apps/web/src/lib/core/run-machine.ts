import {
  AiloraError,
  MAX_INCIDENT_REOPENS,
  isValidRunTransition,
  shouldEscalateIncident,
  type RunStatus,
} from '@ailora/protocol';
import {
  getThemeColors,
  resolveThemeId,
  toCssVariables,
  type ThemeColorTokens,
  type ThemeId,
  type ThemePreference,
} from '@ailora/design-tokens';

export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (!isValidRunTransition(from, to)) {
    throw new AiloraError(
      'ERR_CONFLICT',
      `Invalid durable run transition from "${from}" to "${to}"`,
      { details: { from, to } },
    );
  }
}

export interface IncidentUpdate {
  readonly key: string;
  readonly reopenCount: number;
  readonly escalated: boolean;
}

/**
 * Tracks repeated incidents per `(runId, category, fingerprint)` to trip the circuit breaker at 3.
 */
export class IncidentCircuitTracker {
  private readonly counts = new Map<string, number>();

  recordIncident(runId: string, category: string, fingerprint: string): IncidentUpdate {
    const key = `${runId}:${category}:${fingerprint}`;
    const nextCount = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, nextCount);
    return {
      key,
      reopenCount: nextCount,
      escalated: shouldEscalateIncident(nextCount),
    };
  }

  get maxReopens(): number {
    return MAX_INCIDENT_REOPENS;
  }
}

export interface ResolvedThemeBundle {
  readonly themeId: ThemeId;
  readonly colors: ThemeColorTokens;
  readonly cssVariables: Readonly<Record<string, string>>;
}

export function resolveClientTheme(
  preference: ThemePreference,
  systemIsDark: boolean,
): ResolvedThemeBundle {
  const themeId = resolveThemeId(preference, systemIsDark);
  return {
    themeId,
    colors: getThemeColors(themeId),
    cssVariables: toCssVariables(themeId),
  };
}

import type { DatabaseSync } from 'node:sqlite';
import type {
  BuildProfileCapability,
  EgressProfileCapability,
  PackageProfileCapability,
} from '../../capabilities/index.js';
import type { WorkerExecutionContext } from '../../worker/index.js';

export const RUN_SANDBOX_AVAILABLE_CONTEXT_KEY = 'worker.sandbox_available.v1';
export const RUN_SANDBOX_EXECUTION_MODE_CONTEXT_KEY = 'worker.sandbox_execution_mode.v1';
export const RUN_BUILD_PROFILE_CONTEXT_KEY = 'worker.build_profile.v1';
export const RUN_EGRESS_PROFILE_CONTEXT_KEY = 'worker.egress_profile.v1';
export const RUN_PACKAGE_PROFILE_CONTEXT_KEY = 'worker.package_profile.v1';

export interface FrozenRunBuildProfile extends BuildProfileCapability {
  readonly frozen_at?: string | undefined;
}

export interface FrozenRunEgressProfile extends EgressProfileCapability {
  readonly frozen_at?: string | undefined;
}

export interface FrozenRunPackageProfile extends PackageProfileCapability {
  readonly frozen_at?: string | undefined;
}

export function combineRunEgressCapability(
  sandboxAvailable: boolean,
  profile: FrozenRunEgressProfile | null,
): Pick<WorkerExecutionContext, 'egressProfileAvailable'> {
  if (!sandboxAvailable) {
    return { egressProfileAvailable: false };
  }
  if (!profile) return {};
  return { egressProfileAvailable: profile.available };
}

export function combineRunBuildCapability(
  sandboxAvailable: boolean,
  profile: FrozenRunBuildProfile | null,
): Pick<WorkerExecutionContext, 'buildProfileAvailable' | 'buildProfileUnavailableCode'> {
  if (!sandboxAvailable) {
    return {
      buildProfileAvailable: false,
      buildProfileUnavailableCode: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  if (!profile) return {};
  return {
    buildProfileAvailable: profile.available,
    ...(profile.unavailable_code ? { buildProfileUnavailableCode: profile.unavailable_code } : {}),
  };
}

/**
 * Combines the frozen sandbox readiness with the frozen package capability. When the sandbox
 * itself is unavailable, package installation must report a broker-unavailable capability
 * block even if a stale profile row said the registry was configured (ADR-0086).
 */
export function combineRunPackageCapability(
  sandboxAvailable: boolean,
  profile: FrozenRunPackageProfile | null,
): Pick<WorkerExecutionContext, 'packageProfileAvailable' | 'packageProfileUnavailableCode'> {
  if (!sandboxAvailable) {
    return {
      packageProfileAvailable: false,
      packageProfileUnavailableCode: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  if (!profile) return {};
  return {
    packageProfileAvailable: profile.available,
    ...(profile.unavailable_code
      ? { packageProfileUnavailableCode: profile.unavailable_code }
      : {}),
  };
}

function readRunContextValue(db: DatabaseSync, runId: string, key: string): string | null {
  try {
    const row = db
      .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
      .get(runId, key) as { value_json?: unknown } | undefined;
    return typeof row?.value_json === 'string' ? row.value_json : null;
  } catch {
    return null;
  }
}

function parseFrozenSandboxFlag(raw: string | null): boolean | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { available?: unknown } | boolean;
    if (typeof parsed === 'boolean') return parsed;
    if (typeof parsed === 'object' && parsed !== null && typeof parsed.available === 'boolean') {
      return parsed.available;
    }
  } catch {
    // Corrupt frozen flag falls through to legacy derivation / live probe.
  }
  return null;
}

function persistFrozenSandboxFlag(db: DatabaseSync, runId: string, available: boolean): void {
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO NOTHING`,
    ).run(
      runId,
      RUN_SANDBOX_AVAILABLE_CONTEXT_KEY,
      JSON.stringify({
        available,
        frozen_at: new Date().toISOString(),
      }),
      new Date().toISOString(),
    );
  } catch {
    // A missing run_context table in early migration tests falls back to the live value.
  }
}

function readFrozenSandboxFlag(db: DatabaseSync, runId: string): boolean | null {
  const stored = parseFrozenSandboxFlag(
    readRunContextValue(db, runId, RUN_SANDBOX_AVAILABLE_CONTEXT_KEY),
  );
  if (stored !== null) return stored;
  // Upgrade compatibility: runs frozen before this flag existed keep the prompt variant they
  // already stored instead of switching schemas mid-run.
  if (readRunContextValue(db, runId, 'worker.frozen_system_prompt.no_sandbox.v1') !== null) {
    persistFrozenSandboxFlag(db, runId, false);
    return false;
  }
  if (readRunContextValue(db, runId, 'worker.frozen_system_prompt.v1') !== null) {
    persistFrozenSandboxFlag(db, runId, true);
    return true;
  }
  return null;
}

/**
 * Freezes a Run's sandbox availability on its first worker execution. Repairs, approval resumes
 * and recovery re-entry reuse the persisted value so the frozen system prompt, cache key and
 * exposed tool schema can never change mid-run when the live broker/Docker probe changes
 * (ADR-0036/ADR-0066). New Runs evaluate the live getter independently.
 */
export function resolveFrozenRunSandboxAvailable(
  db: DatabaseSync,
  runId: string,
  computeLive: () => boolean,
): boolean {
  const frozen = readFrozenSandboxFlag(db, runId);
  if (frozen !== null) return frozen;
  const live = computeLive();
  persistFrozenSandboxFlag(db, runId, live);
  return readFrozenSandboxFlag(db, runId) ?? live;
}

/**
 * Async variant used by execution: resolves a cold-start async readiness decision (waiting for
 * the initial sandbox probe) before freezing the flag so an `unchecked` snapshot cannot become
 * a permanent sandbox-disabled Run.
 */
export async function resolveFrozenRunSandboxAvailableAsync(
  db: DatabaseSync,
  runId: string,
  computeLive: () => boolean | Promise<boolean>,
): Promise<boolean> {
  const frozen = readFrozenSandboxFlag(db, runId);
  if (frozen !== null) return frozen;
  let live = false;
  try {
    live = await computeLive();
  } catch {
    live = false;
  }
  return resolveFrozenRunSandboxAvailable(db, runId, () => live);
}

function parseFrozenPackageProfile(raw: string | null): FrozenRunPackageProfile | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed['available'] !== 'boolean') {
      return null;
    }
    const code =
      typeof parsed['unavailable_code'] === 'string'
        ? (parsed['unavailable_code'] as FrozenRunPackageProfile['unavailable_code'])
        : undefined;
    return {
      available: parsed['available'],
      enabled: parsed['enabled'] === true,
      registry_configured: parsed['registry_configured'] === true,
      cache_configured: parsed['cache_configured'] === true,
      ...(code ? { unavailable_code: code } : {}),
      ...(typeof parsed['frozen_at'] === 'string' ? { frozen_at: parsed['frozen_at'] } : {}),
    };
  } catch {
    return null;
  }
}

function persistFrozenPackageProfile(
  db: DatabaseSync,
  runId: string,
  profile: PackageProfileCapability,
): void {
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO NOTHING`,
    ).run(
      runId,
      RUN_PACKAGE_PROFILE_CONTEXT_KEY,
      JSON.stringify({
        ...profile,
        frozen_at: new Date().toISOString(),
      }),
      new Date().toISOString(),
    );
  } catch {
    // Missing run_context table in minimal migration fixtures falls back to live value.
  }
}

/**
 * Freezes a Run's controlled package-install capability once on first worker execution
 * (ADR-0086). Repairs, resumes, and recovery re-entry reuse the persisted capability so the
 * worker system prompt, cache key, and exposed tool schema stay immutable across rounds.
 */
function parseFrozenBuildProfile(raw: string | null): FrozenRunBuildProfile | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed['available'] !== 'boolean') {
      return null;
    }
    const code =
      typeof parsed['unavailable_code'] === 'string'
        ? (parsed['unavailable_code'] as FrozenRunBuildProfile['unavailable_code'])
        : undefined;
    return {
      available: parsed['available'],
      enabled: parsed['enabled'] === true,
      cache_configured: parsed['cache_configured'] === true,
      ...(code ? { unavailable_code: code } : {}),
      ...(typeof parsed['frozen_at'] === 'string' ? { frozen_at: parsed['frozen_at'] } : {}),
    };
  } catch {
    return null;
  }
}

function persistFrozenBuildProfile(
  db: DatabaseSync,
  runId: string,
  profile: BuildProfileCapability,
): void {
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO NOTHING`,
    ).run(
      runId,
      RUN_BUILD_PROFILE_CONTEXT_KEY,
      JSON.stringify({
        ...profile,
        frozen_at: new Date().toISOString(),
      }),
      new Date().toISOString(),
    );
  } catch {
    // Missing run_context table in minimal migration fixtures falls back to live value.
  }
}

export function readStoredFrozenBuildOrLegacyProfile(
  db: DatabaseSync,
  runId: string,
): FrozenRunBuildProfile | null {
  const storedBuild = parseFrozenBuildProfile(
    readRunContextValue(db, runId, RUN_BUILD_PROFILE_CONTEXT_KEY),
  );
  if (storedBuild !== null) return storedBuild;
  // Historical compatibility: runs frozen under ADR-0086 keep their stored cache decision but
  // fail closed offline for the new generic build network (old package-profile network/registry
  // authorization must not silently widen into public build egress on resume).
  const legacyPkg = parseFrozenPackageProfile(
    readRunContextValue(db, runId, RUN_PACKAGE_PROFILE_CONTEXT_KEY),
  );
  if (legacyPkg !== null) {
    return {
      available: false,
      enabled: false,
      cache_configured: legacyPkg.cache_configured,
      unavailable_code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
      ...(legacyPkg.frozen_at ? { frozen_at: legacyPkg.frozen_at } : {}),
    };
  }
  return null;
}

export function resolveFrozenRunBuildProfile(
  db: DatabaseSync,
  runId: string,
  computeLive: () => BuildProfileCapability,
): FrozenRunBuildProfile {
  const stored = readStoredFrozenBuildOrLegacyProfile(db, runId);
  if (stored !== null) return stored;
  const live = computeLive();
  persistFrozenBuildProfile(db, runId, live);
  return readStoredFrozenBuildOrLegacyProfile(db, runId) ?? live;
}

export async function resolveFrozenRunBuildProfileAsync(
  db: DatabaseSync,
  runId: string,
  computeLive: () => BuildProfileCapability | Promise<BuildProfileCapability>,
): Promise<FrozenRunBuildProfile> {
  const stored = readStoredFrozenBuildOrLegacyProfile(db, runId);
  if (stored !== null) return stored;
  let live: BuildProfileCapability = {
    available: false,
    enabled: false,
    cache_configured: false,
    unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
  };
  try {
    live = await computeLive();
  } catch {
    // keep fail-closed default
  }
  return resolveFrozenRunBuildProfile(db, runId, () => live);
}

export function readStoredFrozenEgressProfile(
  db: DatabaseSync,
  runId: string,
): FrozenRunEgressProfile | null {
  const raw = readRunContextValue(db, runId, RUN_EGRESS_PROFILE_CONTEXT_KEY);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed['available'] !== 'boolean') {
      return null;
    }
    const code =
      parsed['unavailable_code'] === 'ERR_SANDBOX_BROKER_UNAVAILABLE'
        ? ('ERR_SANDBOX_BROKER_UNAVAILABLE' as const)
        : undefined;
    return {
      available: parsed['available'],
      enabled: parsed['enabled'] === true,
      ...(code ? { unavailable_code: code } : {}),
      ...(typeof parsed['frozen_at'] === 'string' ? { frozen_at: parsed['frozen_at'] } : {}),
    };
  } catch {
    return null;
  }
}

export async function resolveFrozenRunEgressProfileAsync(
  db: DatabaseSync,
  runId: string,
  computeLive: () => EgressProfileCapability | Promise<EgressProfileCapability>,
): Promise<FrozenRunEgressProfile> {
  const stored = readStoredFrozenEgressProfile(db, runId);
  if (stored !== null) return stored;
  let live: EgressProfileCapability = {
    available: false,
    enabled: false,
    unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
  };
  try {
    live = await computeLive();
  } catch {
    // keep fail-closed default
  }
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO NOTHING`,
    ).run(
      runId,
      RUN_EGRESS_PROFILE_CONTEXT_KEY,
      JSON.stringify({ ...live, frozen_at: new Date().toISOString() }),
      new Date().toISOString(),
    );
  } catch {
    // Minimal migration fixtures fall back to live value.
  }
  return readStoredFrozenEgressProfile(db, runId) ?? live;
}

export function resolveFrozenRunPackageProfile(
  db: DatabaseSync,
  runId: string,
  computeLive: () => PackageProfileCapability,
): FrozenRunPackageProfile {
  const stored = parseFrozenPackageProfile(
    readRunContextValue(db, runId, RUN_PACKAGE_PROFILE_CONTEXT_KEY),
  );
  if (stored !== null) return stored;
  const live = computeLive();
  persistFrozenPackageProfile(db, runId, live);
  return (
    parseFrozenPackageProfile(readRunContextValue(db, runId, RUN_PACKAGE_PROFILE_CONTEXT_KEY)) ??
    live
  );
}

export async function resolveFrozenRunPackageProfileAsync(
  db: DatabaseSync,
  runId: string,
  computeLive: () => PackageProfileCapability | Promise<PackageProfileCapability>,
): Promise<FrozenRunPackageProfile> {
  const stored = parseFrozenPackageProfile(
    readRunContextValue(db, runId, RUN_PACKAGE_PROFILE_CONTEXT_KEY),
  );
  if (stored !== null) return stored;
  let live: PackageProfileCapability = {
    available: false,
    enabled: false,
    registry_configured: false,
    cache_configured: false,
    unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
  };
  try {
    live = await computeLive();
  } catch {
    // keep fail-closed default
  }
  return resolveFrozenRunPackageProfile(db, runId, () => live);
}

export type FrozenSandboxExecutionMode = 'docker_container' | 'local_process';

function parseFrozenSandboxExecutionMode(raw: string | null): FrozenSandboxExecutionMode | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { mode?: unknown } | string;
    const mode =
      typeof parsed === 'string'
        ? parsed
        : parsed && typeof parsed === 'object'
          ? parsed.mode
          : undefined;
    if (mode === 'docker_container' || mode === 'local_process') return mode;
  } catch {
    // Corrupt frozen mode falls through to live probe.
  }
  return null;
}

function persistFrozenSandboxExecutionMode(
  db: DatabaseSync,
  runId: string,
  mode: FrozenSandboxExecutionMode,
): void {
  try {
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO NOTHING`,
    ).run(
      runId,
      RUN_SANDBOX_EXECUTION_MODE_CONTEXT_KEY,
      JSON.stringify({ mode, frozen_at: new Date().toISOString() }),
      new Date().toISOString(),
    );
  } catch {
    // Run may not exist in lightweight unit fixtures; live mode still applies for this attempt.
  }
}

export function readStoredFrozenSandboxExecutionMode(
  db: DatabaseSync,
  runId: string,
): FrozenSandboxExecutionMode | null {
  return parseFrozenSandboxExecutionMode(
    readRunContextValue(db, runId, RUN_SANDBOX_EXECUTION_MODE_CONTEXT_KEY),
  );
}

export async function resolveFrozenRunSandboxExecutionModeAsync(
  db: DatabaseSync,
  runId: string,
  computeLive: () =>
    | FrozenSandboxExecutionMode
    | null
    | undefined
    | Promise<FrozenSandboxExecutionMode | null | undefined>,
): Promise<FrozenSandboxExecutionMode | null> {
  const stored = readStoredFrozenSandboxExecutionMode(db, runId);
  if (stored !== null) return stored;
  let live: FrozenSandboxExecutionMode | null = null;
  try {
    const resolved = await computeLive();
    if (resolved === 'docker_container' || resolved === 'local_process') {
      live = resolved;
    }
  } catch {
    live = null;
  }
  if (live !== null) {
    persistFrozenSandboxExecutionMode(db, runId, live);
    return readStoredFrozenSandboxExecutionMode(db, runId) ?? live;
  }
  return null;
}

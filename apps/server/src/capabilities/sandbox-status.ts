import type { SandboxRuntimeStatus } from '@ailora/protocol';
import type { SandboxClientLike } from './sandbox-client.js';

export interface SandboxStatusProbeOptions {
  /** Non-blocking startup probe timeout; failures are cached and logged without delaying boot. */
  readonly timeoutMs?: number | undefined;
  /** Periodic refresh interval (default 60s; 0 disables background refresh). */
  readonly intervalMs?: number | undefined;
  readonly onLog?:
    | ((level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void)
    | undefined;
}

export const NOT_CONFIGURED_SANDBOX_STATUS: SandboxRuntimeStatus = {
  configured: false,
  sandbox_ready: false,
  broker_status: 'not_configured',
  docker_ready: null,
  sandbox_image_present: null,
  degraded_reasons: [],
  package_profile: null,
  build_profile: null,
  egress_profile: null,
  last_checked_at: null,
};

export interface EgressProfileCapability {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly unavailable_code?: 'ERR_SANDBOX_BROKER_UNAVAILABLE' | undefined;
}

/**
 * ADR-0124 WS2: Derives custom-skill sandbox egress availability strictly from `egress_profile.enabled`
 * and proxy health, decoupled from `build_profile.enabled`.
 */
export function deriveEgressProfileCapability(
  status: SandboxRuntimeStatus | null | undefined,
): EgressProfileCapability {
  if (!status || !status.sandbox_ready) {
    return {
      available: false,
      enabled: status?.egress_profile?.enabled === true,
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  const egressEnabled = status.egress_profile?.enabled === true;
  if (!egressEnabled) {
    return {
      available: false,
      enabled: false,
    };
  }
  if (status.degraded_reasons.includes('egress_proxy_unavailable')) {
    return {
      available: false,
      enabled: true,
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  return {
    available: true,
    enabled: true,
  };
}

export interface BuildProfileCapability {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly cache_configured: boolean;
  readonly unavailable_code?:
    'ERR_SANDBOX_BROKER_UNAVAILABLE' | 'ERR_SANDBOX_BUILD_NETWORK_DISABLED' | undefined;
}

/**
 * Derives non-secret generic build-sandbox network availability and fail-closed error code
 * from the broker runtime snapshot (ADR-0088). `build_profile` is required: an older broker
 * that only reports `package_profile` does not understand `network_profile: 'build'`, so new
 * core safely keeps build jobs offline during a mixed-version rollout instead of sending an
 * unknown profile the older broker rejects.
 */
export function deriveBuildProfileCapability(
  status: SandboxRuntimeStatus | null | undefined,
): BuildProfileCapability {
  const cacheConfigured = Boolean(
    status?.build_profile?.cache_dir ?? status?.package_profile?.cache_dir,
  );
  if (!status || !status.sandbox_ready) {
    return {
      available: false,
      enabled: status?.build_profile?.enabled === true,
      cache_configured: cacheConfigured,
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  const buildEnabled = status.build_profile?.enabled === true;
  if (!buildEnabled) {
    return {
      available: false,
      enabled: false,
      cache_configured: cacheConfigured,
      unavailable_code: 'ERR_SANDBOX_BUILD_NETWORK_DISABLED',
    };
  }
  if (status.degraded_reasons.includes('egress_proxy_unavailable')) {
    return {
      available: false,
      enabled: true,
      cache_configured: cacheConfigured,
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  return {
    available: true,
    enabled: true,
    cache_configured: cacheConfigured,
  };
}

export interface PackageProfileCapability {
  readonly available: boolean;
  readonly enabled: boolean;
  readonly registry_configured: boolean;
  readonly cache_configured: boolean;
  readonly unavailable_code?:
    | 'ERR_SANDBOX_BROKER_UNAVAILABLE'
    | 'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED'
    | 'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING'
    | 'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID'
    | 'ERR_SANDBOX_PACKAGE_CACHE_MISSING'
    | undefined;
}

/**
 * Derives non-secret package-install availability and exact fail-closed error code from the
 * broker runtime snapshot (ADR-0086). Never exposes registry URLs or secrets.
 */
export function derivePackageProfileCapability(
  status: SandboxRuntimeStatus | null | undefined,
): PackageProfileCapability {
  if (!status || !status.sandbox_ready) {
    return {
      available: false,
      enabled: status?.package_profile?.enabled === true,
      registry_configured: status?.package_profile?.registry_configured === true,
      cache_configured: Boolean(status?.package_profile?.cache_dir),
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  const profile = status.package_profile;
  if (!profile || profile.enabled !== true) {
    return {
      available: false,
      enabled: false,
      registry_configured: profile?.registry_configured === true,
      cache_configured: Boolean(profile?.cache_dir),
      unavailable_code: 'ERR_SANDBOX_PACKAGE_NETWORK_DISABLED',
    };
  }
  if (profile.registry_configured !== true) {
    const invalid = status.degraded_reasons.includes('package_registry_invalid');
    return {
      available: false,
      enabled: true,
      registry_configured: false,
      cache_configured: Boolean(profile.cache_dir),
      unavailable_code: invalid
        ? 'ERR_SANDBOX_PACKAGE_REGISTRY_INVALID'
        : 'ERR_SANDBOX_PACKAGE_REGISTRY_MISSING',
    };
  }
  if (!profile.cache_dir) {
    return {
      available: false,
      enabled: true,
      registry_configured: true,
      cache_configured: false,
      unavailable_code: 'ERR_SANDBOX_PACKAGE_CACHE_MISSING',
    };
  }
  if (status.degraded_reasons.includes('egress_proxy_unavailable')) {
    return {
      available: false,
      enabled: true,
      registry_configured: true,
      cache_configured: true,
      unavailable_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    };
  }
  return {
    available: true,
    enabled: true,
    registry_configured: true,
    cache_configured: true,
  };
}

/**
 * Asynchronously probes sandbox-broker `/v1/health` and caches the result for runtime
 * diagnostics and worker tool availability (ADR-0066/ADR-0086). Never blocks server startup.
 */
export class SandboxStatusProbe {
  private snapshotValue: SandboxRuntimeStatus;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<SandboxRuntimeStatus> | null = null;

  constructor(
    private readonly client: SandboxClientLike | null | undefined,
    private readonly options: SandboxStatusProbeOptions = {},
  ) {
    this.snapshotValue = client
      ? {
          configured: true,
          sandbox_ready: false,
          broker_status: 'unchecked',
          docker_ready: null,
          sandbox_image_present: null,
          degraded_reasons: [],
          package_profile: null,
          build_profile: null,
          egress_profile: null,
          last_checked_at: null,
        }
      : NOT_CONFIGURED_SANDBOX_STATUS;
  }

  get snapshot(): SandboxRuntimeStatus {
    return this.snapshotValue;
  }

  start(): void {
    if (!this.client) return;
    void this.refresh();
    const intervalMs = this.options.intervalMs ?? 60_000;
    if (intervalMs > 0 && this.timer === null) {
      this.timer = setInterval(() => {
        void this.refresh();
      }, intervalMs);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Resolves the full sandbox/package runtime snapshot for a brand-new Run without freezing a
   * cold-start `unchecked` snapshot (ADR-0036/ADR-0066/ADR-0086).
   */
  async awaitStatus(
    options: {
      readonly timeoutMs?: number;
      readonly retryTimeoutMs?: number;
      readonly maxAgeMs?: number;
    } = {},
  ): Promise<SandboxRuntimeStatus> {
    if (!this.client) return this.snapshotValue;
    const timeoutMs = options.timeoutMs ?? 2_500;
    const retryTimeoutMs = options.retryTimeoutMs ?? 1_600;
    const maxAgeMs = options.maxAgeMs ?? 15_000;
    const raced = async (promise: Promise<SandboxRuntimeStatus>, ms: number): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          promise.then(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ms);
            (timer as { unref?: () => void }).unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    if (this.snapshotValue.broker_status === 'unchecked') {
      await raced(this.refreshing ?? this.refresh(), timeoutMs);
    }
    if (this.snapshotValue.broker_status === 'unavailable') {
      // One immediate retry distinguishes a transient startup failure from a real outage.
      await raced(this.refresh(), retryTimeoutMs);
    }
    const lastCheckedMs = this.snapshotValue.last_checked_at
      ? Date.parse(this.snapshotValue.last_checked_at)
      : Number.NaN;
    if (
      this.snapshotValue.broker_status !== 'unchecked' &&
      this.snapshotValue.broker_status !== 'unavailable' &&
      Number.isFinite(lastCheckedMs) &&
      Date.now() - lastCheckedMs > maxAgeMs
    ) {
      // Run freezing needs fresh capability truth; the background interval (60s) is too stale
      // for a broker configuration change to be reflected in a brand-new Run (ADR-0086).
      await raced(this.refresh(), timeoutMs);
    }
    return this.snapshotValue;
  }

  /**
   * Resolves availability for a brand-new Run without freezing a cold-start `unchecked`
   * snapshot: waits for the initial in-flight probe, and retries a transient `unavailable`
   * once so a broker that is still coming up does not permanently lock the Run to the
   * sandbox-less prompt/tool schema (ADR-0036/ADR-0066).
   */
  async awaitDecision(
    options: {
      readonly timeoutMs?: number;
      readonly retryTimeoutMs?: number;
      readonly maxAgeMs?: number;
    } = {},
  ): Promise<boolean> {
    const status = await this.awaitStatus(options);
    return status.sandbox_ready;
  }

  async refresh(): Promise<SandboxRuntimeStatus> {
    const client = this.client;
    if (!client) return this.snapshotValue;
    if (this.refreshing) return this.refreshing;
    const timeoutMs = this.options.timeoutMs ?? 1_500;
    this.refreshing = (async (): Promise<SandboxRuntimeStatus> => {
      try {
        const health = await client.health(AbortSignal.timeout(timeoutMs));
        // Optional network/package degradations only affect network/package jobs; Docker +
        // sandbox image are enough for read-only / `--network=none` sandbox tools, so keep
        // them as surfaced warnings in `degraded_reasons` instead of hiding the whole sandbox
        // (and let `derivePackageProfileCapability` report the exact package error code).
        const OPTIONAL_PACKAGE_OR_EGRESS_DEGRADED = new Set([
          'egress_proxy_unavailable',
          'package_registry_missing',
          'package_registry_invalid',
        ]);
        const blockingReasons = health.degraded_reasons.filter(
          (reason) => !OPTIONAL_PACKAGE_OR_EGRESS_DEGRADED.has(reason),
        );
        const executionMode = health.execution_mode ?? 'docker_container';
        const ready =
          executionMode === 'local_process'
            ? health.status === 'ok' && blockingReasons.length === 0
            : health.docker_ready === true &&
              health.sandbox_image_present === true &&
              blockingReasons.length === 0;
        const next: SandboxRuntimeStatus = {
          configured: true,
          sandbox_ready: ready,
          execution_mode: executionMode,
          ...(health.os_sandbox_active !== undefined
            ? { os_sandbox_active: health.os_sandbox_active }
            : {}),
          ...(health.os_sandbox_reason !== undefined
            ? { os_sandbox_reason: health.os_sandbox_reason }
            : {}),
          ...(health.windows_posix_shell_available !== undefined
            ? { windows_posix_shell_available: health.windows_posix_shell_available }
            : {}),
          ...(health.windows_posix_shell_reason !== undefined
            ? { windows_posix_shell_reason: health.windows_posix_shell_reason }
            : {}),
          broker_status: ready ? 'ready' : 'degraded',
          docker_ready: health.docker_ready,
          sandbox_image_present: health.sandbox_image_present,
          degraded_reasons: [...health.degraded_reasons],
          package_profile: health.package_profile,
          build_profile: health.build_profile ?? null,
          egress_profile: health.egress_profile,
          last_checked_at: new Date().toISOString(),
        };
        this.snapshotValue = next;
        const hasAdvisoryWarning = health.windows_posix_shell_available === false;
        this.options.onLog?.(
          ready && health.degraded_reasons.length === 0 && !hasAdvisoryWarning ? 'info' : 'warn',
          {
            sandbox_ready: ready,
            execution_mode: executionMode,
            ...(health.os_sandbox_active !== undefined
              ? { os_sandbox_active: health.os_sandbox_active }
              : {}),
            ...(health.os_sandbox_reason !== undefined
              ? { os_sandbox_reason: health.os_sandbox_reason }
              : {}),
            ...(health.windows_posix_shell_available !== undefined
              ? { windows_posix_shell_available: health.windows_posix_shell_available }
              : {}),
            ...(health.windows_posix_shell_reason !== undefined
              ? { windows_posix_shell_reason: health.windows_posix_shell_reason }
              : {}),
            docker_ready: health.docker_ready,
            sandbox_image_present: health.sandbox_image_present,
            degraded_reasons: health.degraded_reasons,
          },
          'sandbox.probe_complete',
        );
        return next;
      } catch (err) {
        const next: SandboxRuntimeStatus = {
          configured: true,
          sandbox_ready: false,
          broker_status: 'unavailable',
          docker_ready: null,
          sandbox_image_present: null,
          degraded_reasons: ['broker_unreachable'],
          package_profile: null,
          build_profile: null,
          egress_profile: null,
          last_checked_at: new Date().toISOString(),
        };
        this.snapshotValue = next;
        const errorFields: Record<string, unknown> = {
          error_name: err instanceof Error ? err.name : 'UnknownError',
        };
        const code =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined;
        if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) {
          errorFields['error_code'] = code;
        }
        this.options.onLog?.('warn', errorFields, 'sandbox.probe_failed');
        return next;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }
}

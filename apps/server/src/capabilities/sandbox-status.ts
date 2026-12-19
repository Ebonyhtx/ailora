import type { SandboxRuntimeStatus } from '@ailora/protocol';
import type { SandboxBrokerClient } from './sandbox-client.js';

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
  last_checked_at: null,
};

/**
 * Asynchronously probes sandbox-broker `/v1/health` and caches the result for runtime
 * diagnostics and worker tool availability (ADR-0066). Never blocks server startup.
 */
export class SandboxStatusProbe {
  private snapshotValue: SandboxRuntimeStatus;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<SandboxRuntimeStatus> | null = null;

  constructor(
    private readonly client: SandboxBrokerClient | null | undefined,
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
   * Resolves availability for a brand-new Run without freezing a cold-start `unchecked`
   * snapshot: waits for the initial in-flight probe, and retries a transient `unavailable`
   * once so a broker that is still coming up does not permanently lock the Run to the
   * sandbox-less prompt/tool schema (ADR-0036/ADR-0066).
   */
  async awaitDecision(
    options: { readonly timeoutMs?: number; readonly retryTimeoutMs?: number } = {},
  ): Promise<boolean> {
    if (!this.client) return false;
    const timeoutMs = options.timeoutMs ?? 2_500;
    const retryTimeoutMs = options.retryTimeoutMs ?? 1_600;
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
    return this.snapshotValue.sandbox_ready;
  }

  async refresh(): Promise<SandboxRuntimeStatus> {
    const client = this.client;
    if (!client) return this.snapshotValue;
    if (this.refreshing) return this.refreshing;
    const timeoutMs = this.options.timeoutMs ?? 1_500;
    this.refreshing = (async (): Promise<SandboxRuntimeStatus> => {
      try {
        const health = await client.health(AbortSignal.timeout(timeoutMs));
        // Egress proxy degradation only affects optional network jobs; Docker + sandbox image are
        // enough for read-only / `--network=none` sandbox tools, so keep it as a surfaced warning
        // instead of hiding the whole sandbox (and falling back to a no-sandbox worker prompt).
        const blockingReasons = health.degraded_reasons.filter(
          (reason) => reason !== 'egress_proxy_unavailable',
        );
        const ready =
          health.docker_ready === true &&
          health.sandbox_image_present === true &&
          blockingReasons.length === 0;
        const next: SandboxRuntimeStatus = {
          configured: true,
          sandbox_ready: ready,
          broker_status: ready ? 'ready' : 'degraded',
          docker_ready: health.docker_ready,
          sandbox_image_present: health.sandbox_image_present,
          degraded_reasons: [...health.degraded_reasons],
          package_profile: health.package_profile,
          last_checked_at: new Date().toISOString(),
        };
        this.snapshotValue = next;
        this.options.onLog?.(
          ready && health.degraded_reasons.length === 0 ? 'info' : 'warn',
          {
            sandbox_ready: ready,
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

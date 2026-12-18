import type { LitestreamHealth } from '@ailora/protocol';

export const NOT_CONFIGURED_LITESTREAM: LitestreamHealth = {
  configured: false,
  lag_sec: null,
};

const PROMETHEUS_LAG_PATTERN =
  /^(?:litestream_)?(?:replication_|replica_)?lag_(?:seconds|sec)(?:\{[^}]*\})?\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*$/m;

/**
 * Parses Litestream replication lag from either a small JSON status payload (`{ lag_sec }`) or
 * Prometheus text metrics (`litestream_[replication_|replica_]lag_seconds`). Returns null when
 * the endpoint responds but exposes no recognized lag value (honest unknown, never invented).
 */
export function parseLitestreamLagSec(rawBody: string): number | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      for (const key of ['lag_sec', 'litestream_lag_sec', 'replication_lag_sec']) {
        const value = parsed[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
      }
    } catch {
      return null;
    }
  }
  const match = PROMETHEUS_LAG_PATTERN.exec(trimmed);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export interface LitestreamStatusProbeOptions {
  readonly fetchFn?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly intervalMs?: number | undefined;
  readonly onLog?:
    | ((level: 'info' | 'warn', fields: Record<string, unknown>, message: string) => void)
    | undefined;
}

/**
 * Optional non-blocking probe of `LITESTREAM_METRICS_URL` (ADR-0068). Unset, unreachable or
 * non-2xx endpoints report `{ configured: false, lag_sec: null }`, matching the documented
 * contract for deployments without Litestream backup.
 */
export class LitestreamStatusProbe {
  private snapshotValue: LitestreamHealth = NOT_CONFIGURED_LITESTREAM;
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<LitestreamHealth> | null = null;
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly metricsUrl: string | undefined,
    private readonly options: LitestreamStatusProbeOptions = {},
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  get snapshot(): LitestreamHealth {
    return this.snapshotValue;
  }

  start(): void {
    if (!this.metricsUrl) return;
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

  async refresh(): Promise<LitestreamHealth> {
    if (!this.metricsUrl) {
      this.snapshotValue = NOT_CONFIGURED_LITESTREAM;
      return this.snapshotValue;
    }
    if (this.refreshing) return this.refreshing;
    const url = this.metricsUrl;
    const timeoutMs = this.options.timeoutMs ?? 1_500;
    this.refreshing = (async (): Promise<LitestreamHealth> => {
      try {
        const res = await this.fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) {
          throw new Error(`Litestream metrics returned HTTP ${res.status}`);
        }
        const body = await res.text();
        const lagSec = parseLitestreamLagSec(body);
        const next: LitestreamHealth = { configured: true, lag_sec: lagSec };
        this.snapshotValue = next;
        this.options.onLog?.(
          lagSec === null ? 'warn' : 'info',
          { lag_sec: lagSec, lag_parsed: lagSec !== null },
          'litestream.probe_complete',
        );
        return next;
      } catch (err) {
        const next: LitestreamHealth = NOT_CONFIGURED_LITESTREAM;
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
        // Never log raw fetch errors: they can echo a metrics URL with userinfo/secret params.
        this.options.onLog?.('warn', errorFields, 'litestream.probe_failed');
        return next;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }
}

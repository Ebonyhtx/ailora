import { AiloraError, DEFAULT_MANAGED_BROWSER_CDP_PORT } from '@ailora/protocol';
import { runDockerCommand, type DockerExecFn } from './egress-manager.js';
import type { BrowserLifecycleDriver } from './runtime.js';

export interface DockerBrowserLifecycleOptions {
  readonly containerName?: string | undefined;
  readonly docker?: DockerExecFn | undefined;
  readonly startupTimeoutMs?: number | undefined;
  /** CDP `/json/version` endpoint; defaults to `http://<containerName>:9222/json/version`. */
  readonly readinessUrl?: string | undefined;
  /** Shared control token sent as `x-ailora-browser-token` to the sidecar CDP bridge. */
  readonly readinessToken?: string | undefined;
  readonly readinessFetch?: typeof fetch | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

/**
 * Manages the single fixed browser sidecar (`ailora-browser`). Jobs never spawn per-task browser
 * processes; the broker starts/stops the one provisioned container and fails closed if duplicate
 * managed sidecars exist.
 */
export class DockerBrowserLifecycleDriver implements BrowserLifecycleDriver {
  private readonly containerName: string;
  private readonly docker: DockerExecFn;
  private readonly startupTimeoutMs: number;
  private readonly readinessUrl: string;
  private readonly readinessToken: string | undefined;
  private readonly readinessFetch: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;

  constructor(options: DockerBrowserLifecycleOptions = {}) {
    this.containerName = options.containerName ?? 'ailora-browser';
    this.docker = options.docker ?? runDockerCommand;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
    this.readinessUrl =
      options.readinessUrl ??
      `http://${this.containerName}:${DEFAULT_MANAGED_BROWSER_CDP_PORT}/json/version`;
    this.readinessToken = options.readinessToken;
    this.readinessFetch = options.readinessFetch ?? fetch;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.now = options.now ?? Date.now;
  }

  private async cdpReady(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_000);
    timer.unref?.();
    try {
      const res = await this.readinessFetch(this.readinessUrl, {
        method: 'GET',
        cache: 'no-store',
        ...(this.readinessToken
          ? { headers: { 'x-ailora-browser-token': this.readinessToken } }
          : {}),
        signal: controller.signal,
      });
      if (!res.ok) return false;
      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        return false;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
      const webSocketDebuggerUrl = (payload as Record<string, unknown>)['webSocketDebuggerUrl'];
      return typeof webSocketDebuggerUrl === 'string' && /^wss?:\/\//u.test(webSocketDebuggerUrl);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async managedSidecarIds(): Promise<string[]> {
    const byLabel = await this.docker(
      [
        'ps',
        '-aq',
        '--filter',
        'label=ailora.role=browser',
        '--filter',
        'label=ailora.managed=true',
      ],
      {
        timeoutMs: 10_000,
      },
    );
    if (byLabel.code !== 0) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Unable to inspect managed browser sidecar containers',
      );
    }
    const ids = byLabel.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return ids;
  }

  private async inspect(): Promise<
    | { readonly exists: false }
    | {
        readonly exists: true;
        readonly running: boolean;
        readonly role: string | undefined;
      }
  > {
    const res = await this.docker(['container', 'inspect', this.containerName], {
      timeoutMs: 10_000,
    });
    if (res.code !== 0) return { exists: false };
    try {
      const parsed = JSON.parse(res.stdout) as Array<{
        readonly State?: { readonly Running?: boolean };
        readonly Config?: { readonly Labels?: Record<string, string> | null };
      }>;
      const info = parsed[0];
      if (!info) return { exists: false };
      return {
        exists: true,
        running: info.State?.Running === true,
        role: info.Config?.Labels?.['ailora.role'],
      };
    } catch {
      return { exists: false };
    }
  }

  async start(): Promise<void> {
    const managed = await this.managedSidecarIds();
    if (managed.length > 1) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Multiple managed browser sidecars detected; refusing to start another',
      );
    }
    const state = await this.inspect();
    if (!state.exists) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Browser sidecar "${this.containerName}" is not provisioned`,
      );
    }
    if (state.role !== 'browser') {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Container "${this.containerName}" is not labelled as the managed browser sidecar`,
      );
    }
    if (!state.running) {
      const started = await this.docker(['start', this.containerName], { timeoutMs: 15_000 });
      if (started.code !== 0) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Failed to start the managed browser sidecar',
        );
      }
    }
    const deadline = this.now() + this.startupTimeoutMs;
    while (this.now() < deadline) {
      const next = await this.inspect();
      if (next.exists && next.running && (await this.cdpReady())) return;
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
    throw new AiloraError(
      'ERR_SANDBOX_BROKER_UNAVAILABLE',
      'Browser sidecar did not become ready in time',
    );
  }

  async stop(): Promise<void> {
    const state = await this.inspect();
    if (!state.exists) return;
    if (state.role !== 'browser') {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Container "${this.containerName}" is not labelled as the managed browser sidecar`,
      );
    }
    const stopped = await this.docker(['stop', this.containerName], { timeoutMs: 15_000 });
    if (stopped.code !== 0) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Failed to stop the managed browser sidecar',
      );
    }
  }
}

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createNetServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { AiloraError } from '@ailora/protocol';
import {
  DEFAULT_EGRESS_ALLOWED_PORTS,
  DEFAULT_EGRESS_CONTROL_PORT,
  DEFAULT_EGRESS_PROXY_PORT,
  EGRESS_PROXY_ALIAS,
  type EgressAuditEntry,
  type EgressTokenGrant,
} from './egress-proxy.js';

export interface EgressTokenRequest {
  readonly jobId: string;
  readonly runId: string;
  readonly allowlist: readonly string[];
  readonly allowedPorts?: readonly number[] | undefined;
  readonly ttlMs: number;
}

export interface IssuedEgressToken {
  readonly tokenId: string;
  /** Full proxy URL containing the one-time credential; never log or persist it. */
  readonly proxyUrl: string;
  readonly expiresAtMs: number;
}

export interface EgressProfileHealth {
  readonly enabled: boolean;
  readonly network_name: string | null;
  readonly proxy_container: string | null;
  readonly proxy_running: boolean;
  readonly active_tokens: number;
}

export interface EgressProxyManager {
  readonly enabled: boolean;
  ensureReady(): Promise<void>;
  getNetworkName(): string;
  issueToken(input: EgressTokenRequest): Promise<IssuedEgressToken>;
  revokeToken(tokenId: string): Promise<void>;
  activeTokenCount(): number;
  health(): Promise<EgressProfileHealth>;
  getAudit?(limit?: number): Promise<readonly EgressAuditEntry[]>;
  shutdown(): Promise<void>;
}

export class DisabledEgressManager implements EgressProxyManager {
  readonly enabled = false;

  async ensureReady(): Promise<void> {
    return;
  }

  getNetworkName(): string {
    return '';
  }

  async issueToken(): Promise<IssuedEgressToken> {
    throw new AiloraError(
      'ERR_SANDBOX_BROKER_UNAVAILABLE',
      'Egress proxy is not configured on this broker',
    );
  }

  async revokeToken(): Promise<void> {
    return;
  }

  activeTokenCount(): number {
    return 0;
  }

  async health(): Promise<EgressProfileHealth> {
    return {
      enabled: false,
      network_name: null,
      proxy_container: null,
      proxy_running: false,
      active_tokens: 0,
    };
  }

  async shutdown(): Promise<void> {
    return;
  }
}

export type DockerExecFn = (
  args: readonly string[],
  options?: { readonly timeoutMs?: number | undefined },
) => Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>;

const DOCKER_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
];

function dockerChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of DOCKER_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function runDockerCommand(
  args: readonly string[],
  options: { readonly timeoutMs?: number | undefined } = {},
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'docker',
      [...args],
      {
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: 4 * 1024 * 1024,
        env: dockerChildEnv(),
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === 'number'
            ? ((error as { code: number }).code ?? 1)
            : error
              ? 1
              : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

function parseJsonObject<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function pickControlIp(subnet: string): string {
  const [base, prefixRaw] = subnet.split('/');
  if (!base || !prefixRaw) throw new Error('Invalid Docker subnet');
  const parts = base.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    throw new Error('Invalid Docker subnet');
  }
  const prefix = Number.parseInt(prefixRaw, 10);
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 30) {
    throw new Error('Unsupported Docker subnet prefix');
  }
  const baseInt =
    (((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (baseInt & mask) >>> 0;
  const candidate = (network + 2) >>> 0; // .1 is the Docker gateway
  return `${(candidate >>> 24) & 0xff}.${(candidate >>> 16) & 0xff}.${(candidate >>> 8) & 0xff}.${candidate & 0xff}`;
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate loopback control port'));
      });
    });
  });
}

interface ControlTransport {
  readonly kind: 'unix' | 'tcp';
  readonly socketPath?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
}

interface ControlResponse {
  readonly status: number;
  readonly body: unknown;
}

async function controlRequest(
  transport: ControlTransport,
  secret: string,
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 3000,
): Promise<ControlResponse> {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        ...(transport.kind === 'unix'
          ? { socketPath: transport.socketPath }
          : { host: transport.host, port: transport.port }),
        method,
        path,
        headers: {
          'x-ailora-egress-control-token': secret,
          ...(payload
            ? {
                'content-type': 'application/json',
                'content-length': String(payload.length),
              }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const parsed = parseJsonObject<unknown>(raw);
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.once('timeout', () => {
      req.destroy(new Error('egress control timeout'));
    });
    req.once('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export interface DockerEgressManagerOptions {
  readonly brokerSecret: string;
  readonly proxyImage: string;
  readonly egressNetworkName?: string | undefined;
  readonly controlNetworkName?: string | undefined;
  readonly outboundNetworkName?: string | undefined;
  readonly proxyContainerName?: string | undefined;
  /** Optional broker instance namespace isolating test/E2E proxies from the production singleton. */
  readonly instanceId?: string | undefined;
  readonly controlMode: 'unix' | 'tcp';
  /** Broker-local socket path used in unix mode (e.g. shared Docker volume path). */
  readonly controlSocketPath?: string | undefined;
  /** Docker named volume mounted at /control in the proxy container (unix mode). */
  readonly controlVolumeName?: string | undefined;
  /** Optional DNS servers passed to the proxy process (testing/advanced deployments). */
  readonly dnsServers?: readonly string[] | undefined;
  readonly docker?: DockerExecFn | undefined;
  readonly now?: (() => number) | undefined;
}

const MANAGED_LABEL = 'ailora.managed=true';
const ROLE_LABEL = 'ailora.role';
const INSTANCE_LABEL = 'ailora.instance';
const HEALTH_HEAL_COOLDOWN_MS = 10_000;

export class DockerEgressManager implements EgressProxyManager {
  readonly enabled = true;
  private readonly docker: DockerExecFn;
  private readonly now: () => number;
  private readonly egressNetworkName: string;
  private readonly controlNetworkName: string;
  private readonly outboundNetworkName: string;
  private readonly proxyContainerName: string;
  private readonly instanceId: string | undefined;
  private readonly controlVolumeName: string | undefined;
  private readonly controlSocketPath: string | undefined;
  private readonly dnsServers: readonly string[];
  private readonly controlSecret: string;
  private readonly proxyImage: string;
  private readonly controlMode: 'unix' | 'tcp';
  private transport: ControlTransport | null = null;
  private ready = false;
  private closed = false;
  private ensureInFlight: Promise<void> | null = null;
  private lastHealAttemptMs = 0;
  private ownsProxyContainer = false;
  private ownsEgressNetwork = false;
  private ownsControlNetwork = false;
  private readonly activeTokens = new Map<string, { readonly expiresAtMs: number }>();
  private readonly revokedHint = new Set<string>();

  constructor(private readonly options: DockerEgressManagerOptions) {
    if (!options.brokerSecret || options.brokerSecret.length < 16) {
      throw new AiloraError('ERR_VALIDATION', 'Egress proxy requires the broker secret');
    }
    this.docker = options.docker ?? runDockerCommand;
    this.now = options.now ?? Date.now;
    this.egressNetworkName = options.egressNetworkName ?? 'ailora-egress-net';
    this.controlNetworkName = options.controlNetworkName ?? 'ailora-egress-control';
    this.outboundNetworkName = options.outboundNetworkName ?? 'bridge';
    this.proxyContainerName = options.proxyContainerName ?? EGRESS_PROXY_ALIAS;
    this.instanceId = options.instanceId?.trim() || undefined;
    this.controlVolumeName = options.controlVolumeName ?? 'ailora_egress_control';
    this.controlSocketPath = options.controlSocketPath;
    this.dnsServers = options.dnsServers ?? [];
    // Domain-separate the proxy control credential from the broker HTTP secret so a leak of
    // one does not authenticate the other.
    this.controlSecret = createHash('sha256')
      .update(`ailora-egress-control:v1:${options.brokerSecret}`, 'utf8')
      .digest('hex');
    this.proxyImage = options.proxyImage;
    this.controlMode = options.controlMode;
    if (this.controlMode === 'unix' && !this.controlSocketPath) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Unix egress control mode requires a broker-local control socket path',
      );
    }
  }

  getNetworkName(): string {
    return this.egressNetworkName;
  }

  activeTokenCount(): number {
    this.pruneExpiredTokens();
    return this.activeTokens.size;
  }

  private pruneExpiredTokens(): void {
    const nowMs = this.now();
    for (const [tokenId, meta] of this.activeTokens) {
      if (meta.expiresAtMs <= nowMs) this.activeTokens.delete(tokenId);
    }
  }

  private control(): ControlTransport {
    if (!this.transport) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Egress proxy control channel is not ready',
      );
    }
    return this.transport;
  }

  private async ensureNetwork(
    name: string,
    role: string,
    internal: boolean,
  ): Promise<{ readonly subnet?: string | undefined; readonly created: boolean }> {
    const inspect = await this.docker(['network', 'inspect', name], { timeoutMs: 10_000 });
    if (inspect.code === 0) {
      const parsed = parseJsonObject<
        Array<{
          readonly Name?: string;
          readonly Internal?: boolean;
          readonly Labels?: Record<string, string> | null;
          readonly IPAM?: { readonly Config?: Array<{ readonly Subnet?: string }> };
        }>
      >(inspect.stdout);
      const info = parsed?.[0];
      if (!info) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          `Unable to inspect Docker network "${name}"`,
        );
      }
      const labels = info.Labels ?? {};
      if (labels[ROLE_LABEL] !== role || labels['ailora.managed'] !== 'true') {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          `Docker network "${name}" exists without the expected Ailora label`,
        );
      }
      if (internal && info.Internal !== true) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          `Docker network "${name}" must be an internal network`,
        );
      }
      return { subnet: info.IPAM?.Config?.[0]?.Subnet, created: false };
    }
    const create = await this.docker(
      [
        'network',
        'create',
        ...(internal ? ['--internal'] : []),
        '--label',
        `${ROLE_LABEL}=${role}`,
        '--label',
        MANAGED_LABEL,
        ...(this.instanceId ? ['--label', `${INSTANCE_LABEL}=${this.instanceId}`] : []),
        name,
      ],
      { timeoutMs: 15_000 },
    );
    if (create.code !== 0) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        `Failed to create Docker network "${name}"`,
      );
    }
    const reinspect = await this.docker(['network', 'inspect', name], { timeoutMs: 10_000 });
    const parsed = parseJsonObject<
      Array<{ readonly IPAM?: { readonly Config?: Array<{ readonly Subnet?: string }> } }>
    >(reinspect.stdout);
    return { subnet: parsed?.[0]?.IPAM?.Config?.[0]?.Subnet, created: true };
  }

  private async inspectProxy(): Promise<
    | { readonly exists: false }
    | {
        readonly exists: true;
        readonly id: string;
        readonly running: boolean;
        readonly role: string | undefined;
        readonly managed: boolean;
      }
  > {
    const res = await this.docker(['container', 'inspect', this.proxyContainerName], {
      timeoutMs: 10_000,
    });
    if (res.code !== 0) return { exists: false };
    const parsed = parseJsonObject<
      Array<{
        readonly Id?: string;
        readonly State?: { readonly Running?: boolean };
        readonly Config?: { readonly Labels?: Record<string, string> | null };
      }>
    >(res.stdout);
    const info = parsed?.[0];
    if (!info) return { exists: false };
    return {
      exists: true,
      id: info.Id ?? '',
      running: info.State?.Running === true,
      role: info.Config?.Labels?.[ROLE_LABEL],
      managed: info.Config?.Labels?.['ailora.managed'] === 'true',
    };
  }

  private async controlHealth(timeoutMs = 1500): Promise<boolean> {
    if (!this.transport) return false;
    try {
      const res = await controlRequest(
        this.transport,
        this.controlSecret,
        'GET',
        '/health',
        undefined,
        timeoutMs,
      );
      return res.status === 200 && (res.body as { ok?: boolean } | null)?.ok === true;
    } catch {
      return false;
    }
  }

  /**
   * Removes the fixed-name proxy only when it is still the labelled Ailora-managed singleton.
   * This prevents a racing/replaced container with the same name from being deleted.
   */
  private async removeProxyContainer(): Promise<void> {
    const state = await this.inspectProxy();
    if (!state.exists) {
      this.ownsProxyContainer = false;
      return;
    }
    if (state.role !== 'egress-proxy' || !state.managed) return;
    await this.docker(['rm', '-f', this.proxyContainerName], { timeoutMs: 15_000 });
    this.ownsProxyContainer = false;
  }

  private async removeOwnedNetwork(name: string, role: string): Promise<void> {
    const inspect = await this.docker(['network', 'inspect', name], { timeoutMs: 10_000 });
    if (inspect.code !== 0) return;
    const parsed = parseJsonObject<Array<{ readonly Labels?: Record<string, string> | null }>>(
      inspect.stdout,
    );
    const labels = parsed?.[0]?.Labels ?? {};
    if (labels[ROLE_LABEL] !== role || labels['ailora.managed'] !== 'true') return;
    await this.docker(['network', 'rm', name], { timeoutMs: 10_000 });
  }

  async ensureReady(): Promise<void> {
    if (this.closed) {
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Egress proxy manager is shutting down',
      );
    }
    if (this.ensureInFlight) return this.ensureInFlight;
    const pending = this.ensureReadyInternal().finally(() => {
      if (this.ensureInFlight === pending) this.ensureInFlight = null;
    });
    this.ensureInFlight = pending;
    return pending;
  }

  private async ensureReadyInternal(): Promise<void> {
    try {
      // Enforce singleton ownership within this broker's namespace: isolated test/E2E instances
      // carry `ailora.instance=<id>` and never collide with or delete the production proxy.
      const psArgs = ['ps', '-aq', '--filter', `label=${ROLE_LABEL}=egress-proxy`];
      if (this.instanceId) {
        psArgs.push('--filter', `label=${INSTANCE_LABEL}=${this.instanceId}`);
      }
      const listed = await this.docker(psArgs, { timeoutMs: 10_000 });
      if (listed.code === 0) {
        const ids = listed.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        const scopedPeers: Array<{
          readonly name: string;
          readonly role: string | undefined;
          readonly managed: boolean;
        }> = [];
        for (const id of ids) {
          const labeled = await this.docker(['container', 'inspect', id], {
            timeoutMs: 10_000,
          });
          const inspected = parseJsonObject<
            Array<{
              readonly Name?: string;
              readonly Config?: { readonly Labels?: Record<string, string> | null };
            }>
          >(labeled.stdout);
          const info = labeled.code === 0 ? inspected?.[0] : undefined;
          const labels = info?.Config?.Labels ?? {};
          const containerInstance = labels[INSTANCE_LABEL]?.trim() || undefined;
          // Default (unscoped) production broker ignores isolated instance-labeled proxies.
          if (!this.instanceId && containerInstance) {
            continue;
          }
          scopedPeers.push({
            name: (info?.Name ?? '').replace(/^\//, ''),
            role: labels[ROLE_LABEL],
            managed: labels['ailora.managed'] === 'true',
          });
        }
        if (scopedPeers.length > 1) {
          throw new AiloraError(
            'ERR_SANDBOX_BROKER_UNAVAILABLE',
            'Multiple managed egress proxy containers exist; refusing to start another',
          );
        }
        if (scopedPeers.length === 1) {
          const peer = scopedPeers[0]!;
          if (
            peer.name !== this.proxyContainerName ||
            peer.role !== 'egress-proxy' ||
            !peer.managed
          ) {
            throw new AiloraError(
              'ERR_SANDBOX_BROKER_UNAVAILABLE',
              'A different managed egress proxy container already exists; refusing to start another',
            );
          }
        }
      }

      const existing = await this.inspectProxy();
      if (existing.exists && (existing.role !== 'egress-proxy' || !existing.managed)) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          `Container "${this.proxyContainerName}" exists without the egress-proxy labels`,
        );
      }
      if (
        existing.exists &&
        existing.running &&
        this.transport &&
        (await this.controlHealth(2000))
      ) {
        if (await this.flushRevokedTokens()) {
          this.ready = true;
          return;
        }
      }

      const egressNet = await this.ensureNetwork(this.egressNetworkName, 'egress-net', true);
      this.ownsEgressNetwork = this.ownsEgressNetwork || egressNet.created;

      let controlIp: string | undefined;
      let hostControlPort: number | undefined;
      if (this.controlMode === 'tcp') {
        // Non-internal is required for loopback host-port publishing; only broker/proxy join this network.
        const controlNet = await this.ensureNetwork(
          this.controlNetworkName,
          'egress-control',
          false,
        );
        this.ownsControlNetwork = this.ownsControlNetwork || controlNet.created;
        if (!controlNet.subnet) {
          throw new AiloraError(
            'ERR_SANDBOX_BROKER_UNAVAILABLE',
            'Control network has no IPv4 subnet',
          );
        }
        controlIp = pickControlIp(controlNet.subnet);
        hostControlPort = await allocateLoopbackPort();
        this.transport = { kind: 'tcp', host: '127.0.0.1', port: hostControlPort };
      } else {
        this.transport = { kind: 'unix', socketPath: this.controlSocketPath };
      }

      if (existing.exists) {
        await this.removeProxyContainer();
      }

      // Recreate the singleton proxy with the same security posture as sandbox jobs.
      const args: string[] = [
        'run',
        '-d',
        '--rm',
        '--pull=never',
        '--name',
        this.proxyContainerName,
        '--hostname',
        EGRESS_PROXY_ALIAS,
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges:true',
        '--memory',
        '128m',
        '--cpus',
        '0.25',
        '--pids-limit',
        '64',
        '--tmpfs=/tmp:rw,noexec,nosuid,size=16m',
        '--label',
        `${ROLE_LABEL}=egress-proxy`,
        '--label',
        MANAGED_LABEL,
        ...(this.instanceId ? ['--label', `${INSTANCE_LABEL}=${this.instanceId}`] : []),
        '-e',
        `AILORA_EGRESS_CONTROL_SECRET=${this.controlSecret}`,
        '-e',
        `AILORA_EGRESS_PROXY_PORT=${DEFAULT_EGRESS_PROXY_PORT}`,
      ];
      if (this.dnsServers.length > 0) {
        args.push('-e', `AILORA_EGRESS_DNS_SERVERS=${this.dnsServers.join(',')}`);
      }
      if (this.controlMode === 'unix') {
        args.push(
          '-v',
          `${this.controlVolumeName}:/control`,
          '-e',
          'AILORA_EGRESS_CONTROL_SOCKET=/control/egress.sock',
          '--network',
          this.egressNetworkName,
          '--network-alias',
          EGRESS_PROXY_ALIAS,
        );
      } else {
        args.push(
          '--network',
          this.controlNetworkName,
          '--ip',
          controlIp!,
          '-p',
          `127.0.0.1:${hostControlPort}:${DEFAULT_EGRESS_CONTROL_PORT}`,
          '-e',
          `AILORA_EGRESS_CONTROL_BIND=${controlIp}:${DEFAULT_EGRESS_CONTROL_PORT}`,
        );
      }
      args.push(this.proxyImage, 'dist/egress-proxy-main.js');
      const created = await this.docker(args, { timeoutMs: 20_000 });
      if (created.code !== 0) {
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Failed to start the singleton egress proxy container',
        );
      }
      this.ownsProxyContainer = true;
      if (this.controlMode === 'tcp') {
        const connect = await this.docker(
          [
            'network',
            'connect',
            '--alias',
            EGRESS_PROXY_ALIAS,
            this.egressNetworkName,
            this.proxyContainerName,
          ],
          { timeoutMs: 15_000 },
        );
        if (connect.code !== 0) {
          await this.removeProxyContainer();
          throw new AiloraError(
            'ERR_SANDBOX_BROKER_UNAVAILABLE',
            'Failed to attach egress proxy to the internal egress network',
          );
        }
      }
      if (this.outboundNetworkName && this.outboundNetworkName !== this.egressNetworkName) {
        const outbound = await this.docker(
          ['network', 'connect', this.outboundNetworkName, this.proxyContainerName],
          { timeoutMs: 15_000 },
        );
        if (outbound.code !== 0) {
          await this.removeProxyContainer();
          throw new AiloraError(
            'ERR_SANDBOX_BROKER_UNAVAILABLE',
            'Failed to attach egress proxy to the outbound NAT network',
          );
        }
      }

      const deadline = this.now() + 10_000;
      while (this.now() < deadline) {
        if (this.closed) {
          await this.removeProxyContainer();
          throw new AiloraError(
            'ERR_SANDBOX_BROKER_UNAVAILABLE',
            'Egress proxy manager shut down during startup',
          );
        }
        if (await this.controlHealth(1500)) {
          // A newly started proxy has no prior token state, so clear stale broker-side token counts
          // and pending revocations from any previous container incarnation.
          this.activeTokens.clear();
          this.revokedHint.clear();
          this.ready = true;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      await this.removeProxyContainer();
      throw new AiloraError(
        'ERR_SANDBOX_BROKER_UNAVAILABLE',
        'Egress proxy did not become healthy in time',
      );
    } catch (error) {
      this.ready = false;
      if (error instanceof AiloraError) throw error;
      throw new AiloraError('ERR_SANDBOX_BROKER_UNAVAILABLE', 'Egress proxy is unavailable', {
        cause: error,
      });
    }
  }

  async issueToken(input: EgressTokenRequest): Promise<IssuedEgressToken> {
    if (!this.ready) {
      await this.ensureReady();
    }
    const token = randomBytes(32).toString('hex');
    const tokenId = `egt_${randomBytes(12).toString('hex')}`;
    const tokenSha256 = createHash('sha256').update(token, 'utf8').digest('hex');
    const expiresAtMs = Math.min(
      this.now() + Math.max(1000, input.ttlMs) + 60_000,
      this.now() + 15 * 60_000,
    );
    if (this.revokedHint.size > 0) {
      const flushed = await this.flushRevokedTokens();
      if (!flushed) {
        this.ready = false;
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Egress proxy has pending token revocations; refusing to issue a new token',
        );
      }
    }
    const grant: EgressTokenGrant & { readonly token_sha256: string } = {
      token_id: tokenId,
      token_sha256: tokenSha256,
      job_id: input.jobId,
      run_id: input.runId,
      allowlist: [...input.allowlist],
      allowed_ports:
        input.allowedPorts && input.allowedPorts.length > 0
          ? [...input.allowedPorts]
          : [...DEFAULT_EGRESS_ALLOWED_PORTS],
      expires_at_ms: expiresAtMs,
    };
    const registerToken = async (): Promise<void> => {
      const res = await controlRequest(
        this.control(),
        this.controlSecret,
        'POST',
        '/tokens',
        grant,
      );
      if (res.status !== 201) throw new Error('token registration rejected');
    };
    try {
      await registerToken();
    } catch (firstErr) {
      // Self-heal once if the proxy container died or lost its control channel after startup.
      this.ready = false;
      try {
        await this.ensureReady();
        await registerToken();
      } catch (retryErr) {
        this.ready = false;
        throw new AiloraError(
          'ERR_SANDBOX_BROKER_UNAVAILABLE',
          'Egress proxy rejected job token registration',
          { cause: retryErr ?? firstErr },
        );
      }
    }
    this.activeTokens.set(tokenId, { expiresAtMs });
    this.revokedHint.delete(tokenId);
    return {
      tokenId,
      proxyUrl: `http://${token}:x@${EGRESS_PROXY_ALIAS}:${DEFAULT_EGRESS_PROXY_PORT}`,
      expiresAtMs,
    };
  }

  private async removeRemoteToken(tokenId: string): Promise<boolean> {
    if (!this.transport) return false;
    try {
      const res = await controlRequest(
        this.transport,
        this.controlSecret,
        'DELETE',
        `/tokens/${encodeURIComponent(tokenId)}`,
      );
      return res.status === 200 || res.status === 404;
    } catch {
      return false;
    }
  }

  private async flushRevokedTokens(): Promise<boolean> {
    if (this.revokedHint.size === 0) return true;
    if (!this.transport) return false;
    let allRevoked = true;
    for (const tokenId of [...this.revokedHint]) {
      if (await this.removeRemoteToken(tokenId)) {
        this.revokedHint.delete(tokenId);
      } else {
        allRevoked = false;
      }
    }
    return allRevoked;
  }

  async revokeToken(tokenId: string): Promise<void> {
    this.activeTokens.delete(tokenId);
    if (!this.transport) {
      this.revokedHint.add(tokenId);
      return;
    }
    if (!(await this.removeRemoteToken(tokenId))) {
      this.revokedHint.add(tokenId);
      this.ready = false;
    }
  }

  async health(): Promise<EgressProfileHealth> {
    let channelHealthy = false;
    if (this.transport) {
      channelHealthy = await this.controlHealth(1000);
    }
    if (!channelHealthy) {
      this.ready = false;
      const nowMs = this.now();
      if (!this.ensureInFlight && nowMs - this.lastHealAttemptMs >= HEALTH_HEAL_COOLDOWN_MS) {
        this.lastHealAttemptMs = nowMs;
        try {
          await this.ensureReady();
          channelHealthy = this.transport ? await this.controlHealth(1000) : false;
        } catch {
          channelHealthy = false;
        }
      }
    }
    let running = false;
    if (channelHealthy) {
      const flushed = await this.flushRevokedTokens();
      running = flushed;
      if (!running) this.ready = false;
    }
    return {
      enabled: true,
      network_name: this.egressNetworkName,
      proxy_container: this.proxyContainerName,
      proxy_running: running,
      active_tokens: this.activeTokenCount(),
    };
  }

  async getAudit(limit = 100): Promise<readonly EgressAuditEntry[]> {
    if (!this.transport) return [];
    try {
      const res = await controlRequest(
        this.transport,
        this.controlSecret,
        'GET',
        `/audit?limit=${limit}`,
      );
      if (res.status !== 200) return [];
      const entries = (res.body as { entries?: EgressAuditEntry[] } | null)?.entries;
      return Array.isArray(entries) ? entries : [];
    } catch {
      return [];
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.ready = false;
    if (this.ensureInFlight) {
      await this.ensureInFlight.catch(() => undefined);
    }
    if (this.ownsProxyContainer) {
      await this.removeProxyContainer();
      this.ownsProxyContainer = false;
    }
    if (this.controlMode === 'tcp' && this.ownsControlNetwork) {
      await this.removeOwnedNetwork(this.controlNetworkName, 'egress-control');
      this.ownsControlNetwork = false;
    }
    if (this.ownsEgressNetwork) {
      await this.removeOwnedNetwork(this.egressNetworkName, 'egress-net');
      this.ownsEgressNetwork = false;
    }
    this.transport = null;
    this.activeTokens.clear();
  }
}

import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  ElicitRequestSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AiloraError } from '@ailora/protocol';
import { buildWorkerChildEnv } from '../config/child-env.js';
import { projectMcpElicitation, type ElicitationProjection } from '../config/mcp-elicitation.js';
import { terminateChildProcessTree } from '../config/process-tree.js';
import { SecretRedactor, type SealedVault } from '../vault/index.js';
import type { McpElicitationDecision, McpServerEntry, McpToolAnnotations } from './mcp-client.js';

export type McpStdioRuntimeState = 'connected' | 'idle' | 'disconnected' | 'error';

export interface McpStdioServerStatus {
  readonly state: McpStdioRuntimeState;
  readonly last_error?: string | undefined;
  readonly tool_count?: number | undefined;
  readonly last_used_at?: string | undefined;
  readonly connected_at?: string | undefined;
}

export interface McpDiscoveredTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly annotations?: McpToolAnnotations | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
}

export type McpStdioElicitationHandler = (input: {
  readonly serverId: string;
  readonly message: string;
  readonly mode: ElicitationProjection['mode'];
  readonly url?: string | undefined;
  readonly requestedSchema: ElicitationProjection['requestedSchema'];
  readonly elicitationId?: string | undefined;
  readonly projection: ElicitationProjection;
}) => McpElicitationDecision | Promise<McpElicitationDecision>;

export type TerminateMcpProcessTreeFn = (
  child: ChildProcess | null | undefined,
  options?: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly timeoutMs?: number | undefined;
    readonly hardKillAfterMs?: number | undefined;
  },
) => Promise<void>;

export interface McpStdioPoolOptions {
  readonly vault?: SealedVault | undefined;
  readonly redactor?: SecretRedactor | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly callTimeoutMs?: number | undefined;
  readonly terminateProcessTree?: TerminateMcpProcessTreeFn | undefined;
}

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const MAX_STDERR_BYTES = 8 * 1024;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

interface PooledStdioConnection {
  readonly serverId: string;
  readonly configDigest: string;
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly secretValues: readonly string[];
  readonly connectedAt: string;
  stderrBuffer: string;
  cachedTools: readonly McpDiscoveredTool[] | null;
  lastUsedAt: string;
  activeCalls: number;
  callChain: Promise<void>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeElicitationHandler: McpStdioElicitationHandler | null;
  closed: boolean;
  evicted: boolean;
}

function computePoolConfigDigest(entry: McpServerEntry): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        command: entry.command_or_url,
        args: entry.args ?? [],
        cwd: entry.cwd ?? null,
        env: entry.env ?? {},
        protocol_version: entry.protocol_version ?? null,
      }),
      'utf8',
    )
    .digest('hex');
}

function redactSecretValues(
  text: string,
  secrets: readonly string[],
  redactor: SecretRedactor,
): string {
  let out = redactor.redactString(text);
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    const forms = new Set<string>([secret]);
    try {
      forms.add(encodeURIComponent(secret));
    } catch {
      // ignore invalid surrogate sequences
    }
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped.length >= 4) forms.add(jsonEscaped);
    for (const form of forms) {
      if (out.includes(form)) {
        out = out.split(form).join('[REDACTED]');
      }
    }
  }
  return out;
}

function appendBoundedStderr(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_STDERR_BYTES) return combined;
  return combined.slice(combined.length - MAX_STDERR_BYTES);
}

function buildStdioChildEnv(
  entry: McpServerEntry,
  vault?: SealedVault,
): { readonly env: Record<string, string>; readonly secretValues: readonly string[] } {
  const env: Record<string, string> = buildWorkerChildEnv();
  const secretValues: string[] = [];
  for (const [key, rawValue] of Object.entries(entry.env ?? {})) {
    if (!VALID_ENV_KEY_RE.test(key)) continue;
    const trimmed = rawValue.trim();
    if (trimmed.startsWith('cred://')) {
      if (!vault) {
        throw new AiloraError(
          'ERR_VAULT_LOCKED',
          `Vault is required to resolve credential handle for MCP env "${key}"`,
        );
      }
      const secret = vault.getSecretForNamespaces(trimmed, ['mcp', 'general']);
      env[key] = secret;
      secretValues.push(secret);
    } else {
      env[key] = rawValue;
    }
  }
  return { env, secretValues };
}

function normalizeListedTools(
  rawTools: ReadonlyArray<{
    readonly name: string;
    readonly description?: string | undefined;
    readonly annotations?:
      | {
          readonly readOnlyHint?: boolean | undefined;
          readonly destructiveHint?: boolean | undefined;
        }
      | undefined;
    readonly inputSchema?: unknown;
  }>,
): readonly McpDiscoveredTool[] {
  return rawTools
    .filter((t) => typeof t.name === 'string' && t.name.length > 0)
    .map((t) => {
      const annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } = {};
      if (typeof t.annotations?.readOnlyHint === 'boolean') {
        annotations.readOnlyHint = t.annotations.readOnlyHint;
      }
      if (typeof t.annotations?.destructiveHint === 'boolean') {
        annotations.destructiveHint = t.annotations.destructiveHint;
      }
      const inputSchema =
        t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
          ? (t.inputSchema as Record<string, unknown>)
          : undefined;
      return {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
        ...(inputSchema ? { inputSchema } : {}),
      };
    });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new AiloraError('ERR_SANDBOX_TIMEOUT', `${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Persistent stateful pool for direct local `stdio` MCP servers (ADR-0093).
 *
 * Security & lifecycle invariants:
 * - Always spawns with `shell: false` (via `StdioClientTransport`) and sanitized base env from
 *   `buildWorkerChildEnv()` — never spreads `process.env` or leaks Ailora secrets.
 * - Resolves `cred://` env handles through `SealedVault` and scrubs secret values from stderr.
 * - Single-flight connection establishment, `tools/list` caching invalidated on
 *   `notifications/tools/list_changed`, idle reaper (default 10m), crash eviction, and clean
 *   shutdown via `closeAll()`.
 */
function extractTransportChildProcess(transport: StdioClientTransport): ChildProcess | null {
  const internal = (transport as unknown as { readonly _process?: ChildProcess | undefined })
    ._process;
  return internal ?? null;
}

function createPidOnlyChildProxy(pid: number): ChildProcess {
  const proxy = {
    pid,
    exitCode: null,
    signalCode: null,
    kill(signal?: NodeJS.Signals | number): boolean {
      try {
        process.kill(pid, signal ?? 'SIGTERM');
        return true;
      } catch {
        return false;
      }
    },
    once(): unknown {
      return proxy;
    },
    off(): unknown {
      return proxy;
    },
  };
  return proxy as unknown as ChildProcess;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

export class McpStdioPool {
  private readonly connections = new Map<string, PooledStdioConnection>();
  private readonly inFlight = new Map<
    string,
    { readonly configDigest: string; readonly promise: Promise<PooledStdioConnection> }
  >();
  private readonly lastStatus = new Map<string, McpStdioServerStatus>();
  private readonly closeEpochs = new Map<string, number>();
  private readonly redactor: SecretRedactor;
  private readonly idleTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly terminateProcessTree: TerminateMcpProcessTreeFn;
  private disposed = false;

  constructor(private readonly options: McpStdioPoolOptions = {}) {
    this.redactor = options.redactor ?? new SecretRedactor();
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.connectTimeoutMs = Math.max(1_000, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
    this.callTimeoutMs = Math.max(1_000, options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
    this.terminateProcessTree = options.terminateProcessTree ?? terminateChildProcessTree;
  }

  private async withExclusiveCall<T>(
    conn: PooledStdioConnection,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = conn.callChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    conn.callChain = prev.then(() => gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  getStatus(serverId: string): McpStdioServerStatus {
    const active = this.connections.get(serverId);
    if (active && !active.closed) {
      return {
        state: 'connected',
        ...(active.cachedTools !== null ? { tool_count: active.cachedTools.length } : {}),
        last_used_at: active.lastUsedAt,
        connected_at: active.connectedAt,
      };
    }
    return this.lastStatus.get(serverId) ?? { state: 'disconnected' };
  }

  private clearIdleTimer(conn: PooledStdioConnection): void {
    if (conn.idleTimer !== null) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = null;
    }
  }

  private scheduleIdleReap(conn: PooledStdioConnection): void {
    this.clearIdleTimer(conn);
    if (conn.closed || this.disposed) return;
    conn.idleTimer = setTimeout(() => {
      if (this.connections.get(conn.serverId) !== conn) return;
      if (conn.activeCalls > 0) {
        this.scheduleIdleReap(conn);
        return;
      }
      this.lastStatus.set(conn.serverId, {
        state: 'idle',
        ...(conn.cachedTools !== null ? { tool_count: conn.cachedTools.length } : {}),
        last_used_at: conn.lastUsedAt,
      });
      void this.closeConnection(conn);
    }, this.idleTimeoutMs);
    conn.idleTimer.unref?.();
  }

  /**
   * Captures the child process & PID BEFORE `transport.close()` clears `transport._process`,
   * terminates the entire process tree (preventing orphaned Windows `npx` grandchildren),
   * and finalizes transport cleanup.
   */
  private async closeTransportWithTreeCleanup(transport: StdioClientTransport): Promise<void> {
    const child = extractTransportChildProcess(transport);
    const capturedPid = child?.pid ?? transport.pid ?? null;
    if (child && child.exitCode === null && child.signalCode === null) {
      await this.terminateProcessTree(child, { timeoutMs: 2_000 }).catch(() => undefined);
    } else if (typeof capturedPid === 'number' && capturedPid > 0 && isPidAlive(capturedPid)) {
      await this.terminateProcessTree(createPidOnlyChildProxy(capturedPid), {
        timeoutMs: 1_000,
      }).catch(() => undefined);
    }
    await transport.close().catch(() => undefined);
    // Defense-in-depth: if a captured PID somehow outlived transport.close(), clean its tree again.
    if (!child && typeof capturedPid === 'number' && capturedPid > 0 && isPidAlive(capturedPid)) {
      await this.terminateProcessTree(createPidOnlyChildProxy(capturedPid), {
        timeoutMs: 500,
      }).catch(() => undefined);
    }
  }

  private async closeConnection(conn: PooledStdioConnection, evicted = false): Promise<void> {
    if (evicted) conn.evicted = true;
    if (conn.closed) return;
    conn.closed = true;
    this.clearIdleTimer(conn);
    if (this.connections.get(conn.serverId) === conn) {
      this.connections.delete(conn.serverId);
    }
    await this.closeTransportWithTreeCleanup(conn.transport);
  }

  private async connectEntry(entry: McpServerEntry): Promise<PooledStdioConnection> {
    if (this.disposed) {
      throw new AiloraError('ERR_INTERNAL', 'MCP stdio pool is shut down');
    }
    const configDigest = computePoolConfigDigest(entry);
    while (true) {
      const existing = this.connections.get(entry.id);
      if (existing && !existing.closed && existing.configDigest === configDigest) {
        existing.lastUsedAt = new Date().toISOString();
        this.scheduleIdleReap(existing);
        return existing;
      }
      if (existing) {
        await this.closeConnection(existing, existing.configDigest !== configDigest);
      }

      const pending = this.inFlight.get(entry.id);
      if (pending) {
        if (pending.configDigest === configDigest) {
          const joined = await pending.promise;
          if (!joined.closed && joined.configDigest === configDigest) {
            return joined;
          }
          if (joined.evicted || this.disposed) {
            throw new AiloraError(
              'ERR_INTERNAL',
              `MCP stdio server "${entry.name}" was closed while connecting`,
            );
          }
          continue;
        }
        // Wait for stale in-flight spawn to settle, close it, then spawn fresh config.
        const stale = await pending.promise.catch(() => null);
        if (stale && stale.configDigest !== configDigest) {
          await this.closeConnection(stale, true);
        }
        continue;
      }

      const promise = this.spawnAndConnect(entry, configDigest).finally(() => {
        if (this.inFlight.get(entry.id)?.promise === promise) {
          this.inFlight.delete(entry.id);
        }
      });
      this.inFlight.set(entry.id, { configDigest, promise });
      return promise;
    }
  }

  private async spawnAndConnect(
    entry: McpServerEntry,
    configDigest: string,
  ): Promise<PooledStdioConnection> {
    const connectEpoch = this.getCloseEpoch(entry.id);
    const { env, secretValues } = buildStdioChildEnv(entry, this.options.vault);
    const transport = new StdioClientTransport({
      command: entry.command_or_url,
      ...(entry.args && entry.args.length > 0 ? { args: [...entry.args] } : {}),
      env,
      ...(entry.cwd ? { cwd: entry.cwd } : {}),
      stderr: 'pipe',
    });

    const client = new Client(
      { name: 'ailora-core', version: '0.2.0' },
      { capabilities: { elicitation: {} } },
    );

    const nowIso = new Date().toISOString();
    const conn: PooledStdioConnection = {
      serverId: entry.id,
      configDigest,
      client,
      transport,
      secretValues,
      connectedAt: nowIso,
      stderrBuffer: '',
      cachedTools: null,
      lastUsedAt: nowIso,
      activeCalls: 0,
      callChain: Promise.resolve(),
      idleTimer: null,
      activeElicitationHandler: null,
      closed: false,
      evicted: false,
    };

    const stderrStream = transport.stderr;
    if (stderrStream) {
      stderrStream.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        conn.stderrBuffer = appendBoundedStderr(conn.stderrBuffer, text);
      });
    }

    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      conn.cachedTools = null;
    });

    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      if (!conn.activeElicitationHandler) {
        return { action: 'decline' as const };
      }
      const projection = projectMcpElicitation(request.params);
      const decision = await conn.activeElicitationHandler({
        serverId: entry.id,
        message: projection.message,
        mode: projection.mode,
        ...(projection.url ? { url: projection.url } : {}),
        requestedSchema: projection.requestedSchema,
        ...(projection.elicitation_id ? { elicitationId: projection.elicitation_id } : {}),
        projection,
      });
      if (decision.action === 'accept') {
        return { action: 'accept' as const, content: decision.content ?? {} };
      }
      return { action: decision.action };
    });

    transport.onclose = () => {
      if (this.connections.get(entry.id) !== conn) return;
      conn.closed = true;
      this.clearIdleTimer(conn);
      this.connections.delete(entry.id);
      const existingStatus = this.lastStatus.get(entry.id);
      if (existingStatus?.state !== 'idle' && existingStatus?.state !== 'error') {
        this.lastStatus.set(entry.id, {
          state: 'disconnected',
          last_used_at: conn.lastUsedAt,
        });
      }
    };

    transport.onerror = (err: Error) => {
      if (this.connections.get(entry.id) !== conn) return;
      const safeErr = redactSecretValues(
        err.message || 'stdio_transport_error',
        conn.secretValues,
        this.redactor,
      );
      this.lastStatus.set(entry.id, {
        state: 'error',
        last_error: safeErr.slice(0, 300),
        last_used_at: conn.lastUsedAt,
      });
    };

    try {
      await withTimeout(
        client.connect(transport),
        this.connectTimeoutMs,
        `stdio MCP server "${entry.name}" connect`,
      );
    } catch (err) {
      await this.closeTransportWithTreeCleanup(transport);
      const stderrSummary = redactSecretValues(
        conn.stderrBuffer.trim(),
        conn.secretValues,
        this.redactor,
      ).slice(-400);
      const rawMsg = err instanceof Error ? err.message : 'failed to connect';
      const safeMsg = redactSecretValues(rawMsg, conn.secretValues, this.redactor);
      const detail = stderrSummary ? `${safeMsg} (stderr: ${stderrSummary})` : safeMsg;
      if (!this.disposed && this.getCloseEpoch(entry.id) === connectEpoch) {
        this.lastStatus.set(entry.id, {
          state: 'error',
          last_error: detail.slice(0, 300),
          last_used_at: new Date().toISOString(),
        });
      }
      if (err instanceof AiloraError) throw err;
      throw new AiloraError(
        'ERR_INTERNAL',
        `stdio MCP server "${entry.name}" failed to start: ${detail.slice(0, 400)}`,
      );
    }

    if (this.disposed || this.getCloseEpoch(entry.id) !== connectEpoch) {
      conn.closed = true;
      conn.evicted = true;
      await this.closeTransportWithTreeCleanup(transport);
      throw new AiloraError(
        'ERR_INTERNAL',
        `MCP stdio server "${entry.name}" was closed or reconfigured during connect`,
      );
    }

    this.connections.set(entry.id, conn);
    this.lastStatus.set(entry.id, {
      state: 'connected',
      connected_at: conn.connectedAt,
      last_used_at: conn.lastUsedAt,
    });
    this.scheduleIdleReap(conn);
    return conn;
  }

  private getCloseEpoch(serverId: string): number {
    return this.closeEpochs.get(serverId) ?? 0;
  }

  private bumpCloseEpoch(serverId: string): void {
    this.closeEpochs.set(serverId, this.getCloseEpoch(serverId) + 1);
  }

  async listTools(
    entry: McpServerEntry,
    options?: {
      readonly forceRefresh?: boolean | undefined;
      readonly elicitationHandler?: McpStdioElicitationHandler | undefined;
    },
  ): Promise<readonly McpDiscoveredTool[]> {
    const startEpoch = this.getCloseEpoch(entry.id);
    const conn = await this.connectEntry(entry);
    if (conn.evicted || this.disposed || this.getCloseEpoch(entry.id) !== startEpoch) {
      throw new AiloraError(
        'ERR_INTERNAL',
        `MCP stdio server "${entry.name}" was closed or reconfigured while queued`,
      );
    }
    if (!options?.forceRefresh && !conn.closed && conn.cachedTools !== null) {
      conn.lastUsedAt = new Date().toISOString();
      this.scheduleIdleReap(conn);
      return conn.cachedTools;
    }
    return this.withExclusiveCall(conn, async () => {
      if (conn.evicted || this.disposed || this.getCloseEpoch(entry.id) !== startEpoch) {
        throw new AiloraError(
          'ERR_INTERNAL',
          `MCP stdio server "${entry.name}" was closed or reconfigured while queued`,
        );
      }
      if (conn.closed) {
        return this.listTools(
          entry,
          options?.forceRefresh ? options : { ...options, forceRefresh: true },
        );
      }
      if (!options?.forceRefresh && conn.cachedTools !== null) {
        conn.lastUsedAt = new Date().toISOString();
        this.scheduleIdleReap(conn);
        return conn.cachedTools;
      }
      conn.activeCalls += 1;
      conn.activeElicitationHandler = options?.elicitationHandler ?? null;
      try {
        const listed = await withTimeout(
          conn.client.listTools(),
          this.connectTimeoutMs,
          `stdio MCP server "${entry.name}" tools/list`,
        );
        const normalized = normalizeListedTools(listed.tools ?? []);
        conn.cachedTools = normalized;
        conn.lastUsedAt = new Date().toISOString();
        if (!conn.evicted && !this.disposed && this.getCloseEpoch(entry.id) === startEpoch) {
          this.lastStatus.set(entry.id, {
            state: 'connected',
            tool_count: normalized.length,
            connected_at: conn.connectedAt,
            last_used_at: conn.lastUsedAt,
          });
        }
        return normalized;
      } catch (err) {
        const stderrSummary = redactSecretValues(
          conn.stderrBuffer.trim(),
          conn.secretValues,
          this.redactor,
        ).slice(-300);
        const safeMsg = redactSecretValues(
          err instanceof Error ? err.message : 'tools/list failed',
          conn.secretValues,
          this.redactor,
        );
        if (!conn.evicted && !this.disposed && this.getCloseEpoch(entry.id) === startEpoch) {
          this.lastStatus.set(entry.id, {
            state: 'error',
            last_error: (stderrSummary ? `${safeMsg} (${stderrSummary})` : safeMsg).slice(0, 300),
            last_used_at: new Date().toISOString(),
          });
        }
        await this.closeConnection(conn);
        if (err instanceof AiloraError) throw err;
        throw new AiloraError(
          'ERR_INTERNAL',
          `stdio MCP server "${entry.name}" tools/list failed: ${safeMsg}${stderrSummary ? ` (${stderrSummary})` : ''}`,
        );
      } finally {
        conn.activeElicitationHandler = null;
        conn.activeCalls = Math.max(0, conn.activeCalls - 1);
        if (!conn.closed) this.scheduleIdleReap(conn);
      }
    });
  }

  async callTool(
    entry: McpServerEntry,
    toolName: string,
    args: Record<string, unknown>,
    options?: {
      readonly elicitationHandler?: McpStdioElicitationHandler | undefined;
    },
  ): Promise<unknown> {
    const startEpoch = this.getCloseEpoch(entry.id);
    const conn = await this.connectEntry(entry);
    return this.withExclusiveCall(conn, async () => {
      if (conn.evicted || this.disposed || this.getCloseEpoch(entry.id) !== startEpoch) {
        throw new AiloraError(
          'ERR_INTERNAL',
          `MCP stdio server "${entry.name}" was closed or reconfigured while queued`,
        );
      }
      if (conn.closed) {
        return this.callTool(entry, toolName, args, options);
      }
      conn.activeCalls += 1;
      conn.activeElicitationHandler = options?.elicitationHandler ?? null;
      try {
        const result = await withTimeout(
          conn.client.callTool({
            name: toolName,
            arguments: args,
          }),
          this.callTimeoutMs,
          `stdio MCP server "${entry.name}" tool "${toolName}"`,
        );
        conn.lastUsedAt = new Date().toISOString();
        return result;
      } catch (err) {
        const stderrSummary = redactSecretValues(
          conn.stderrBuffer.trim(),
          conn.secretValues,
          this.redactor,
        ).slice(-300);
        const safeMsg = redactSecretValues(
          err instanceof Error ? err.message : 'tools/call failed',
          conn.secretValues,
          this.redactor,
        );
        const isTimeout = err instanceof AiloraError && err.code === 'ERR_SANDBOX_TIMEOUT';
        const isTransportFailure = isTimeout || conn.closed;
        if (isTransportFailure) {
          if (!conn.evicted && !this.disposed && this.getCloseEpoch(entry.id) === startEpoch) {
            this.lastStatus.set(entry.id, {
              state: 'error',
              last_error: (stderrSummary ? `${safeMsg} (${stderrSummary})` : safeMsg).slice(0, 300),
              last_used_at: new Date().toISOString(),
            });
          }
          await this.closeConnection(conn);
        }
        if (err instanceof AiloraError) throw err;
        throw new AiloraError(
          'ERR_INTERNAL',
          `stdio MCP server "${entry.name}" tool "${toolName}" failed: ${safeMsg}${stderrSummary ? ` (${stderrSummary})` : ''}`,
        );
      } finally {
        conn.activeElicitationHandler = null;
        conn.activeCalls = Math.max(0, conn.activeCalls - 1);
        if (!conn.closed) this.scheduleIdleReap(conn);
      }
    });
  }

  async reconnect(entry: McpServerEntry): Promise<readonly McpDiscoveredTool[]> {
    await this.close(entry.id);
    return this.listTools(entry, { forceRefresh: true });
  }

  async close(serverId: string): Promise<void> {
    this.bumpCloseEpoch(serverId);
    const pending = this.inFlight.get(serverId);
    if (pending) {
      const conn = await pending.promise.catch(() => null);
      if (conn) await this.closeConnection(conn, true);
    }
    const existing = this.connections.get(serverId);
    if (existing) {
      await this.closeConnection(existing, true);
    }
    this.lastStatus.set(serverId, { state: 'disconnected' });
  }

  async closeAllActive(): Promise<void> {
    const serverIds = new Set<string>([
      ...this.connections.keys(),
      ...this.inFlight.keys(),
      ...this.lastStatus.keys(),
    ]);
    for (const serverId of serverIds) {
      this.bumpCloseEpoch(serverId);
    }
    const pendingList = [...this.inFlight.values()].map((p) => p.promise);
    const activeList = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled([
      ...activeList.map((conn) => this.closeConnection(conn, true)),
      ...pendingList.map(async (p) => {
        const conn = await p.catch(() => null);
        if (conn) await this.closeConnection(conn, true);
      }),
    ]);
    for (const serverId of this.lastStatus.keys()) {
      this.lastStatus.set(serverId, { state: 'disconnected' });
    }
  }

  async closeAll(): Promise<void> {
    this.disposed = true;
    await this.closeAllActive();
  }
}

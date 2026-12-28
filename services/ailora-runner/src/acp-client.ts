import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { AiloraError } from '@ailora/protocol';
import type { PermissionDecision } from './permissions.js';
import { killProcessTree, spawnManagedProcess } from './process-tree.js';
import { resolveFsPathInsideWorkspace, type ScanLimits } from './workspace-guard.js';

export interface AcpClientOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maxFileBytes?: number | undefined;
  readonly maxFsReadBytes?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
}

export interface AcpPermissionRequestParams {
  readonly sessionId?: string | undefined;
  readonly toolCall?: {
    readonly toolCallId?: string;
    readonly title?: string;
    readonly kind?: string;
    readonly rawInput?: unknown;
    readonly status?: string;
    readonly locations?: unknown;
  };
  readonly options?: Array<{
    readonly optionId?: string;
    readonly option_id?: string;
    readonly name?: string;
    readonly kind?: string;
  }>;
}

export interface AcpClientCallbacks {
  readonly onUpdate: (params: Record<string, unknown>) => void;
  readonly onPermissionRequest: (
    params: AcpPermissionRequestParams,
    signal: AbortSignal,
  ) => Promise<PermissionDecision>;
  readonly onProcessExit?: (info: { code: number | null; signal: string | null }) => void;
  readonly onStderr?: (chunk: string) => void;
}

interface PendingRpc {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout | null;
}

/**
 * Minimal dependency-free ACP client speaking JSON-RPC 2.0 over newline-delimited stdio.
 * No vendor-specific stdout parsers: framing follows the ACP JSON-RPC contract only.
 */
export class AcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private stdoutBuffer = '';
  private sessionId: string | null = null;
  private closed = false;
  private abortController = new AbortController();
  private readonly maxFsReadBytes: number;
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: AcpClientOptions) {
    this.maxFsReadBytes = options.maxFsReadBytes ?? 1024 * 1024;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  getChildPid(): number | null {
    return this.child?.pid ?? null;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  async start(
    prompt: string,
    callbacks: AcpClientCallbacks,
  ): Promise<{
    readonly stopReason: string;
  }> {
    if (this.child) throw new AiloraError('ERR_CONFLICT', 'ACP client already started');
    this.child = spawnManagedProcess({
      command: this.options.command,
      args: this.options.args,
      cwd: this.options.cwd,
      env: { ...this.options.env },
    });
    const child = this.child;
    // Guard asynchronous EPIPE when the agent exits while a response/cancel write is queued.
    child.stdin.on('error', () => undefined);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdoutChunk(chunk, callbacks));
    let stderrTail = '';
    child.stderr.on('data', (chunk: string) => {
      // Keep only a small in-memory tail for local diagnostics; never upload raw stderr.
      stderrTail = `${stderrTail}${chunk}`.slice(-4096);
      callbacks.onStderr?.(chunk.slice(0, 512));
    });
    child.on('error', (err) => {
      this.failAllPending(
        new AiloraError('ERR_ACP_SPAWN', `Failed to launch ACP agent: ${err.message}`),
      );
    });
    child.on('exit', (code, signal) => {
      this.closed = true;
      this.failAllPending(
        new AiloraError(
          'ERR_ACP_EXITED',
          `ACP agent exited before completing (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        ),
      );
      callbacks.onProcessExit?.({ code, signal });
      void stderrTail;
    });
    await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      },
    });
    const newSession = await this.request('session/new', {
      cwd: this.options.cwd,
      mcpServers: [],
    });
    const sessionId =
      newSession && typeof newSession === 'object'
        ? ((newSession as Record<string, unknown>)['sessionId'] ??
          (newSession as Record<string, unknown>)['session_id'])
        : undefined;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new AiloraError('ERR_ACP_PROTOCOL', 'ACP session/new did not return a sessionId');
    }
    this.sessionId = sessionId;
    const promptResult = await this.request(
      'session/prompt',
      {
        sessionId,
        prompt: [{ type: 'text', text: prompt }],
      },
      null,
    );
    const stopReason =
      promptResult && typeof promptResult === 'object'
        ? String((promptResult as Record<string, unknown>)['stopReason'] ?? 'end_turn')
        : 'end_turn';
    return { stopReason };
  }

  private writeJson(payload: unknown): void {
    if (!this.child || this.closed || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return;
    }
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Exit handler will reject pending requests.
    }
  }

  private request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | null = this.requestTimeoutMs,
  ): Promise<T> {
    if (!this.child) {
      return Promise.reject(new AiloraError('ERR_ACP_NOT_STARTED', 'ACP process is not running'));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              this.pending.delete(id);
              reject(new AiloraError('ERR_TIMEOUT', `ACP ${method} timed out`));
            }, timeoutMs);
      timer?.unref?.();
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.writeJson({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.writeJson({ jsonrpc: '2.0', method, params });
  }

  private respond(id: number | string, result: unknown): void {
    this.writeJson({ jsonrpc: '2.0', id, result });
  }

  private respondError(id: number | string, code: number, message: string): void {
    this.writeJson({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private failAllPending(err: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    this.abortController.abort();
  }

  private onStdoutChunk(chunk: string, callbacks: AcpClientCallbacks): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) this.handleLine(line, callbacks);
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
    // Guard against an agent emitting unbounded non-newline output.
    if (this.stdoutBuffer.length > 2 * 1024 * 1024) {
      this.stdoutBuffer = '';
      this.respondError(-1, -32700, 'Oversized ACP stdout frame');
    }
  }

  private handleLine(line: string, callbacks: AcpClientCallbacks): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const record = msg as Record<string, unknown>;
    const hasId = typeof record['id'] === 'number' || typeof record['id'] === 'string';
    const hasMethod = typeof record['method'] === 'string';
    if (hasId && !hasMethod) {
      const id = record['id'] as number | string;
      const numericId = typeof id === 'number' ? id : Number.parseInt(id, 10);
      const pending = Number.isFinite(numericId) ? this.pending.get(numericId) : undefined;
      if (!pending) return;
      this.pending.delete(numericId);
      if (pending.timer) clearTimeout(pending.timer);
      if (record['error']) {
        const errorObj = record['error'] as Record<string, unknown>;
        pending.reject(
          new AiloraError(
            'ERR_ACP_RPC',
            `ACP ${pending.method} failed: ${String(errorObj['message'] ?? 'error')}`,
          ),
        );
      } else {
        pending.resolve(record['result']);
      }
      return;
    }
    if (hasMethod && !hasId) {
      const method = record['method'] as string;
      const params =
        record['params'] && typeof record['params'] === 'object'
          ? (record['params'] as Record<string, unknown>)
          : {};
      if (method === 'session/update') callbacks.onUpdate(params);
      return;
    }
    if (hasMethod && hasId) {
      void this.handleIncomingRequest(
        record['id'] as number | string,
        record['method'] as string,
        record['params'] && typeof record['params'] === 'object'
          ? (record['params'] as Record<string, unknown>)
          : {},
        callbacks,
      );
    }
  }

  private async handleIncomingRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
    callbacks: AcpClientCallbacks,
  ): Promise<void> {
    if (method === 'session/request_permission') {
      const permissionParams = params as unknown as AcpPermissionRequestParams;
      try {
        const decision = await callbacks.onPermissionRequest(
          permissionParams,
          this.abortController.signal,
        );
        const options = permissionParams.options ?? [];
        const pick = (predicate: (kind: string, optionId: string, name: string) => boolean) =>
          options.find((option) => {
            const optionId = String(option.optionId ?? option.option_id ?? '');
            return predicate(
              String(option.kind ?? '').toLowerCase(),
              optionId.toLowerCase(),
              String(option.name ?? '').toLowerCase(),
            );
          });
        if (decision === 'approved') {
          const allow =
            pick((kind) => kind.startsWith('allow') || kind.includes('approve')) ??
            pick(
              (_kind, optionId, name) =>
                optionId.includes('allow') || name.includes('allow') || name.includes('approve'),
            );
          if (allow) {
            const optionId = String(allow.optionId ?? allow.option_id ?? '');
            this.respond(id, { outcome: { outcome: 'selected', optionId } });
          } else {
            this.respond(id, { outcome: { outcome: 'cancelled' } });
          }
        } else {
          const reject =
            pick((kind) => kind.startsWith('reject') || kind.startsWith('deny')) ??
            pick(
              (_kind, optionId, name) =>
                optionId.includes('reject') || name.includes('reject') || name.includes('deny'),
            );
          if (reject) {
            const optionId = String(reject.optionId ?? reject.option_id ?? '');
            this.respond(id, { outcome: { outcome: 'selected', optionId } });
          } else {
            this.respond(id, { outcome: { outcome: 'cancelled' } });
          }
        }
      } catch {
        this.respond(id, { outcome: { outcome: 'cancelled' } });
      }
      return;
    }
    if (method === 'fs/read_text_file') {
      try {
        const rawPath = typeof params['path'] === 'string' ? params['path'] : '';
        const abs = resolveFsPathInsideWorkspace(this.options.cwd, rawPath);
        const openFlags =
          fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
        const fd = openSync(abs, openFlags);
        let offset = 0;
        let buf = Buffer.alloc(0);
        try {
          const st = fstatSync(fd);
          if (!st.isFile()) {
            throw new AiloraError('ERR_VALIDATION', 'Only regular files can be read');
          }
          const readLen = Math.min(this.maxFsReadBytes, Math.max(0, st.size));
          buf = Buffer.allocUnsafe(readLen);
          while (offset < readLen) {
            const n = readSync(fd, buf, offset, readLen - offset, offset);
            if (n <= 0) break;
            offset += n;
          }
        } finally {
          closeSync(fd);
        }
        const content = buf.subarray(0, offset).toString('utf8');
        this.respond(id, { content });
      } catch (err) {
        this.respondError(id, -32001, err instanceof AiloraError ? err.code : 'ERR_FS_READ');
      }
      return;
    }
    if (method === 'fs/write_text_file') {
      try {
        const rawPath = typeof params['path'] === 'string' ? params['path'] : '';
        const content = typeof params['content'] === 'string' ? params['content'] : '';
        if (Buffer.byteLength(content, 'utf8') > (this.options.maxFileBytes ?? 2 * 1024 * 1024)) {
          throw new AiloraError('ERR_VALIDATION', 'File exceeds max write size');
        }
        const abs = resolveFsPathInsideWorkspace(this.options.cwd, rawPath);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, content, 'utf8');
        this.respond(id, null);
      } catch (err) {
        this.respondError(id, -32001, err instanceof AiloraError ? err.code : 'ERR_FS_WRITE');
      }
      return;
    }
    if (
      method === 'terminal/create' ||
      method === 'terminal/output' ||
      method === 'terminal/wait_for_exit'
    ) {
      this.respondError(id, -32601, 'terminal capability is disabled on this runner');
      return;
    }
    this.respondError(id, -32601, `Unsupported ACP client method: ${method}`);
  }

  cancel(): void {
    if (this.sessionId && this.child && !this.closed) {
      this.notify('session/cancel', { sessionId: this.sessionId });
    }
    this.abortController.abort();
  }

  async kill(): Promise<void> {
    this.abortController.abort();
    if (this.child) {
      await killProcessTree(this.child, { managedJob: process.platform === 'win32' });
    }
  }
}

export type { ScanLimits };

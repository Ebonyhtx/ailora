import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { WorkerAdapterKind } from '@ailora/protocol';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import type {
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';

const execFileAsync = promisify(execFile);

function commandExistsOnPath(cmd: string): boolean {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Isolated CLI external agent adapter (`codex` / `claude_code`), provisioning an isolated
 * workspace child directory under `tasks/<run-id>/worktree/` and adhering strictly to the
 * unified `WorkerAdapter` task and result contract.
 */
export class ExternalCliWorkerAdapter implements WorkerAdapter {
  constructor(
    readonly kind: Extract<WorkerAdapterKind, 'codex' | 'claude_code' | 'acp'>,
    readonly label: string,
    private readonly binaryName: string,
    private readonly buildArgs: (prompt: string) => readonly string[],
  ) {}

  isAvailable(): boolean {
    return commandExistsOnPath(this.binaryName);
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    if (!this.isAvailable()) {
      return {
        status: 'failed',
        summary: `外部执行器 ${this.label} (${this.binaryName}) 当前未安装或不在 PATH 中。`,
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
        errorMessage: `External worker binary "${this.binaryName}" is not available`,
      };
    }

    const worktreeDir = resolveSafeDataPath(
      ctx.dataDir,
      join(spec.workspaceSubdir, 'worktree'),
    ).absPath;
    mkdirSync(worktreeDir, { recursive: true });

    const steers = ctx.drainSteers();
    const fullPrompt = [
      spec.intent,
      ...(spec.acceptanceCriteria.length > 0
        ? ['', 'Acceptance criteria:', ...spec.acceptanceCriteria]
        : []),
      ...(steers.length > 0 ? ['', 'Updates:', ...steers.map((s) => s.instruction)] : []),
    ].join('\n');

    try {
      const { stdout, stderr } = await execFileAsync(
        this.binaryName,
        [...this.buildArgs(fullPrompt)],
        {
          cwd: worktreeDir,
          timeout: Math.min(spec.timeoutMs, 300_000),
          maxBuffer: 4 * 1024 * 1024,
          signal: ctx.abortSignal,
        },
      );
      const outText = (stdout || stderr).trim();
      ctx.onStepProgress?.({
        name: `${this.label} 执行完成`,
        capability: `external.${this.kind}`,
        ok: true,
      });
      return {
        status: 'completed',
        summary: outText ? outText.slice(0, 1500) : `${this.label} 已完成任务「${spec.title}」。`,
        artifacts: [],
        acceptancePassed: true,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : `${this.label} execution failed`;
      ctx.onStepProgress?.({
        name: `${this.label} 执行异常`,
        capability: `external.${this.kind}`,
        ok: false,
      });
      return {
        status: ctx.abortSignal.aborted ? 'cancelled' : 'failed',
        summary: msg.slice(0, 500),
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_WORKER_EXTERNAL',
        errorMessage: msg,
      };
    }
  }
}

/**
 * Remote HTTP webhook / agent endpoint adapter behind unified `WorkerAdapter` parity.
 */
export class HttpAgentWorkerAdapter implements WorkerAdapter {
  readonly kind = 'http_agent' as const;
  readonly label = 'External HTTP Agent';

  constructor(private readonly defaultEndpointUrl?: string | undefined) {}

  isAvailable(): boolean {
    return Boolean(this.defaultEndpointUrl);
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    const endpoint =
      (typeof spec.metadata?.['endpoint_url'] === 'string'
        ? spec.metadata['endpoint_url']
        : undefined) ?? this.defaultEndpointUrl;

    if (!endpoint || !ctx.httpConnector) {
      return {
        status: 'failed',
        summary: '未配置外部 HTTP Agent 地址或出站连接器不可用。',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_LLM_INVALID',
        errorMessage: 'Missing HTTP agent endpoint URL or httpConnector',
      };
    }

    try {
      const res = await ctx.httpConnector.execute({
        url: endpoint,
        method: 'POST',
        runId: spec.runId,
        useCase: 'external_http_agent',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          run_id: spec.runId,
          title: spec.title,
          intent: spec.intent,
          acceptance_criteria: spec.acceptanceCriteria,
          steers: ctx.drainSteers(),
        }),
        abortSignal: ctx.abortSignal,
      });

      const ok = res.status >= 200 && res.status < 300;
      ctx.onStepProgress?.({
        name: ok ? 'HTTP Agent 返回结果' : `HTTP Agent 错误 (${res.status})`,
        capability: 'external.http_agent',
        ok,
      });

      return {
        status: ok ? 'completed' : 'failed',
        summary: ok
          ? res.bodyText.slice(0, 1200) || `已完成「${spec.title}」。`
          : `HTTP Agent 返回 ${res.status}`,
        artifacts: [],
        acceptancePassed: ok,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'HTTP Agent request failed';
      return {
        status: 'failed',
        summary: msg,
        artifacts: [],
        acceptancePassed: false,
        errorMessage: msg,
      };
    }
  }
}

export function createDefaultExternalAdapters(): readonly WorkerAdapter[] {
  return [
    new ExternalCliWorkerAdapter('codex', 'Codex CLI', 'codex', (prompt) => ['exec', prompt]),
    new ExternalCliWorkerAdapter('claude_code', 'Claude Code', 'claude', (prompt) => [
      '-p',
      prompt,
    ]),
    new ExternalCliWorkerAdapter('acp', 'ACP Agent CLI', 'acp', (prompt) => ['--prompt', prompt]),
    new HttpAgentWorkerAdapter(),
  ];
}

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AiloraError, DEFAULT_SANDBOX_IMAGE, type WorkerAdapterKind } from '@ailora/protocol';
import {
  guessMimeType,
  prepareSandboxWorkspaceDir,
  resolveSafeDataPath,
} from '../config/workspace-fs.js';
import {
  findDeclaredWorkspaceChecks,
  runWorkspaceChecks,
  type AcceptanceResultRecord,
} from './acceptance.js';
import { isInternalDeliverablePath } from './deliverable-filter.js';
import type {
  WorkerAdapter,
  WorkerApprovalRequest,
  WorkerDeliverable,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';

const EXCLUDED_SCAN_DIRS = new Set(['.snapshots', 'tool-outputs', 'node_modules', '.git']);
const MAX_SCAN_FILES = 500;
const MAX_ARTIFACTS = 48;

interface ScannedFile {
  readonly rel: string;
  readonly size: number;
  readonly hash: string;
}

function scanWorkspaceFiles(workspaceAbs: string): Map<string, ScannedFile> {
  const out = new Map<string, ScannedFile>();
  if (!existsSync(workspaceAbs)) return out;
  let visited = 0;
  const visit = (absDir: string, relDir: string): void => {
    if (visited >= MAX_SCAN_FILES) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (visited >= MAX_SCAN_FILES) return;
      if (EXCLUDED_SCAN_DIRS.has(ent.name)) continue;
      const abs = join(absDir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        visit(abs, rel);
      } else if (ent.isFile()) {
        visited += 1;
        try {
          const st = statSync(abs);
          if (st.size > 20 * 1024 * 1024) continue;
          const buf = readFileSync(abs);
          out.set(rel, {
            rel,
            size: buf.byteLength,
            hash: createHash('sha256').update(buf).digest('hex'),
          });
        } catch {
          // Ignore unreadable files created by the external agent.
        }
      }
    }
  };
  visit(workspaceAbs, '');
  return out;
}

function artifactKindForPath(relPath: string, mime: string): WorkerDeliverable['artifactKind'] {
  if (mime.includes('html') || relPath.endsWith('.html') || relPath.endsWith('.htm')) {
    return 'html_preview';
  }
  if (mime.includes('markdown') || relPath.endsWith('.md')) return 'markdown';
  if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) {
    return 'media';
  }
  return 'file';
}

function scanChangedArtifacts(
  workspaceAbs: string,
  before: ReadonlyMap<string, ScannedFile>,
): WorkerDeliverable[] {
  const after = scanWorkspaceFiles(workspaceAbs);
  const changed: WorkerDeliverable[] = [];
  for (const [rel, file] of after) {
    if (isInternalDeliverablePath(rel)) continue;
    const prev = before.get(rel);
    if (prev && prev.hash === file.hash) continue;
    const mime = guessMimeType(rel);
    changed.push({
      path: rel,
      title: rel.split('/').at(-1) ?? rel,
      artifactKind: artifactKindForPath(rel, mime),
      mimeType: mime,
      bytes: file.size,
    });
    if (changed.length >= MAX_ARTIFACTS) break;
  }
  return changed;
}

function extractApprovalRequest(err: unknown): WorkerApprovalRequest | null {
  if (!(err instanceof AiloraError) || err.code !== 'ERR_APPROVAL_REQUIRED') return null;
  const raw = err.details?.['approval_request'];
  if (!raw || typeof raw !== 'object') return null;
  return raw as WorkerApprovalRequest;
}

/**
 * External CLI agent adapter (`codex` / `claude_code` / `acp`). Never spawns a binary in the
 * core process: execution happens exclusively inside the pinned `sandbox-broker` container
 * with scrubbed env, no network and workspace-only mount, after `ActionAuthorizer` approval.
 */
export type SandboxBrokerAvailability = boolean | (() => boolean);

export class ExternalCliWorkerAdapter implements WorkerAdapter {
  private readonly resolveSandboxBrokerAvailable: () => boolean;

  constructor(
    readonly kind: Extract<WorkerAdapterKind, 'codex' | 'claude_code' | 'acp'>,
    readonly label: string,
    private readonly binaryName: string,
    private readonly buildArgs: (prompt: string) => readonly string[],
    sandboxBrokerAvailable: SandboxBrokerAvailability = false,
  ) {
    this.resolveSandboxBrokerAvailable =
      typeof sandboxBrokerAvailable === 'function'
        ? sandboxBrokerAvailable
        : () => sandboxBrokerAvailable;
  }

  isAvailable(): boolean {
    // The broker and pinned image decide whether the binary exists; the adapter only
    // advertises availability while the sandbox broker probe reports ready.
    return this.resolveSandboxBrokerAvailable();
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    if (spec.agentRole && spec.agentRole !== 'worker') {
      return {
        status: 'failed',
        summary: 'Only the built-in worker role may use an external executor.',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_AUTH_FORBIDDEN',
        errorMessage: 'External executors are restricted to the worker role',
      };
    }
    if (!ctx.sandboxClient) {
      return {
        status: 'failed',
        summary: `外部执行器 ${this.label} 需要隔离沙箱，但当前案头没有接入 sandbox-broker。`,
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
        errorMessage: 'Sandbox broker unavailable for external CLI worker',
      };
    }
    if (ctx.abortSignal.aborted) {
      return {
        status: 'cancelled',
        summary: '任务在启动前已取消。',
        artifacts: [],
        acceptancePassed: false,
      };
    }

    prepareSandboxWorkspaceDir(ctx.dataDir, spec.workspaceSubdir);
    const workspaceAbs = resolveSafeDataPath(ctx.dataDir, spec.workspaceSubdir).absPath;
    const before = scanWorkspaceFiles(workspaceAbs);
    const steers = ctx.drainSteers();
    const fullPrompt = [
      spec.intent,
      ...(spec.acceptanceCriteria.length > 0
        ? ['', 'Acceptance criteria:', ...spec.acceptanceCriteria]
        : []),
      ...(steers.length > 0 ? ['', 'Updates:', ...steers.map((s) => s.instruction)] : []),
    ].join('\n');

    let exitCode: number | null = null;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let oomKilled = false;
    try {
      const job = await ctx.sandboxClient.execJob(
        {
          job_id: `ext_${spec.runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32)}_${Date.now().toString(36)}`,
          run_id: spec.runId,
          image: ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
          command: [this.binaryName, ...this.buildArgs(fullPrompt)],
          env_safe: { CI: '1' },
          timeout_ms: Math.min(Math.max(spec.timeoutMs, 10_000), 300_000),
          memory_mb: 512,
          cpus: 1,
          pids_limit: 128,
          workspace_subdir: spec.workspaceSubdir,
        },
        {
          use_case: 'worker_external_agent',
          ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
          ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
          risk_tier: 'high',
          impact_summary: `在隔离沙箱中运行外部 CLI 代理 ${this.label}，处理「${spec.title}」`,
          script_preview: `${this.binaryName} ${this.buildArgs(fullPrompt).join(' ').slice(0, 700)}`,
          actor: 'worker:external-cli',
        },
        ctx.abortSignal,
      );
      exitCode = job.exit_code;
      stdout = job.stdout;
      stderr = job.stderr;
      timedOut = job.timed_out;
      oomKilled = job.oom_killed;
    } catch (err) {
      const approvalRequest = extractApprovalRequest(err);
      if (approvalRequest) {
        return {
          status: 'interrupted',
          summary: `外部执行器 ${this.label} 等待你确认后继续：${approvalRequest.impact_summary}`,
          artifacts: [],
          acceptancePassed: false,
          interruption: { awaiting: 'approval', approval_request: approvalRequest },
        };
      }
      const msg = err instanceof Error ? err.message : `${this.label} execution failed`;
      ctx.onStepProgress?.({
        name: `${this.label} 执行异常`,
        capability: `external.${this.kind}`,
        ok: false,
      });
      // A missing binary inside the sandbox exits non-zero or fails launch.
      const missingBinary = /executable file not found|not found|ENOENT/i.test(msg);
      return {
        status: ctx.abortSignal.aborted ? 'cancelled' : 'failed',
        summary: missingBinary
          ? `隔离沙箱中没有找到外部执行器 ${this.label} (${this.binaryName})。`
          : msg.slice(0, 500),
        artifacts: [],
        acceptancePassed: false,
        errorCode: missingBinary ? 'ERR_SANDBOX_BROKER_UNAVAILABLE' : 'ERR_WORKER_EXTERNAL',
        errorMessage: msg,
      };
    }

    const jobOk = exitCode === 0 && !timedOut && !oomKilled;
    ctx.onStepProgress?.({
      name: `${this.label} 沙箱执行${jobOk ? '完成' : '失败'}`,
      capability: `external.${this.kind}`,
      ok: jobOk,
    });

    const artifacts = scanChangedArtifacts(workspaceAbs, before);
    const checks = findDeclaredWorkspaceChecks(workspaceAbs);
    let acceptance: AcceptanceResultRecord | null = null;
    if (checks.length > 0 && jobOk) {
      try {
        acceptance = await runWorkspaceChecks({
          dataDir: ctx.dataDir,
          workspaceSubdir: spec.workspaceSubdir,
          runId: spec.runId,
          checks,
          sandboxClient: ctx.sandboxClient,
          sandboxAvailable: ctx.sandboxAvailable,
          sandboxImage: ctx.sandboxImage,
          routineId: ctx.routineId,
          permissionMode: ctx.permissionMode,
          mode: spec.acceptanceCriteria.length > 0 ? 'hard' : 'advisory',
          abortSignal: ctx.abortSignal,
        });
      } catch (err) {
        const approvalRequest = extractApprovalRequest(err);
        if (approvalRequest) {
          return {
            status: 'interrupted',
            summary: `外部执行器 ${this.label} 的验收检查等待你确认：${approvalRequest.impact_summary}`,
            artifacts,
            acceptancePassed: false,
            interruption: { awaiting: 'approval', approval_request: approvalRequest },
          };
        }
        throw err;
      }
    }

    const acceptancePassed = jobOk && (acceptance ? acceptance.passed : true);
    const outText = (stdout || stderr).trim();
    if (!jobOk) {
      const reason = timedOut
        ? '执行超时'
        : oomKilled
          ? '内存超限被终止'
          : `退出码 ${exitCode ?? 'n/a'}`;
      return {
        status: ctx.abortSignal.aborted ? 'cancelled' : 'failed',
        summary: `${this.label} 在隔离沙箱中未完成（${reason}）。${outText ? ` ${outText.slice(0, 300)}` : ''}`,
        artifacts,
        acceptancePassed: false,
        errorCode: timedOut ? 'ERR_SANDBOX_TIMEOUT' : 'ERR_WORKER_EXTERNAL',
        errorMessage: outText.slice(0, 500) || reason,
      };
    }
    const summaryNote =
      outText && outText.length > 0
        ? outText.slice(0, 1500)
        : `${this.label} 已完成任务「${spec.title}」。`;
    return {
      status: 'completed',
      summary: summaryNote,
      artifacts,
      acceptancePassed,
      ...(acceptance && !acceptance.passed
        ? { errorMessage: acceptance.note, errorCode: 'ERR_ACCEPTANCE_FAILED' }
        : {}),
    };
  }
}

/**
 * Remote HTTP webhook / agent endpoint adapter behind the unified `WorkerAdapter` contract.
 * Requests route through `HostHttpConnector` (SSRF guard + approval gate); approval-required
 * interruptions propagate as durable `interrupted` results instead of raw errors.
 */
export class HttpAgentWorkerAdapter implements WorkerAdapter {
  readonly kind = 'http_agent' as const;
  readonly label = 'External HTTP Agent';

  constructor(private readonly defaultEndpointUrl?: string | undefined) {}

  isAvailable(): boolean {
    return Boolean(this.defaultEndpointUrl);
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    if (spec.agentRole && spec.agentRole !== 'worker') {
      return {
        status: 'failed',
        summary: 'Only the built-in worker role may use an external executor.',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_AUTH_FORBIDDEN',
        errorMessage: 'External executors are restricted to the worker role',
      };
    }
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
        routineId: ctx.routineId,
        permissionMode: ctx.permissionMode,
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
        ...(ok ? {} : { errorCode: 'ERR_WORKER_EXTERNAL', errorMessage: `HTTP ${res.status}` }),
      };
    } catch (err) {
      const approvalRequest = extractApprovalRequest(err);
      if (approvalRequest) {
        return {
          status: 'interrupted',
          summary: `外部 HTTP Agent 等待你确认后继续：${approvalRequest.impact_summary}`,
          artifacts: [],
          acceptancePassed: false,
          interruption: { awaiting: 'approval', approval_request: approvalRequest },
        };
      }
      const msg = err instanceof Error ? err.message : 'HTTP Agent request failed';
      return {
        status: 'failed',
        summary: msg,
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_WORKER_EXTERNAL',
        errorMessage: msg,
      };
    }
  }
}

export interface DefaultExternalAdapterOptions {
  readonly sandboxBrokerAvailable?: SandboxBrokerAvailability | undefined;
  readonly httpAgentEndpointUrl?: string | undefined;
}

export function createDefaultExternalAdapters(
  options: DefaultExternalAdapterOptions = {},
): readonly WorkerAdapter[] {
  const cliAvailable = options.sandboxBrokerAvailable ?? false;
  return [
    new ExternalCliWorkerAdapter(
      'codex',
      'Codex CLI',
      'codex',
      (prompt) => ['exec', prompt],
      cliAvailable,
    ),
    new ExternalCliWorkerAdapter(
      'claude_code',
      'Claude Code',
      'claude',
      (prompt) => ['-p', prompt],
      cliAvailable,
    ),
    new ExternalCliWorkerAdapter(
      'acp',
      'ACP Agent CLI',
      'acp',
      (prompt) => ['--prompt', prompt],
      cliAvailable,
    ),
    new HttpAgentWorkerAdapter(options.httpAgentEndpointUrl),
  ];
}

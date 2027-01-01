import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
  isValidEgressDomain,
  wrapUntrustedExternalContent,
} from '@ailora/protocol';
import { sandboxShellCommand } from '../../config/workspace-fs.js';
import { detectWorkspaceToolchain } from '../lib/toolchain.js';
import type { WorkerApprovalRequest } from '../adapter.js';
import { resolveWorkerFile } from '../builtin-tool-utils.js';
import { getWorkspaceVersion } from '../run-state.js';
import { spillLargeToolOutput } from '../tool-contracts.js';
import type { WorkerToolsContext } from './context.js';
import { createShellJobTool } from './shell-job-tool.js';
import {
  NON_RETRYABLE_SANDBOX_CAPABILITY_ERROR_CODES,
  WORKER_SANDBOX_OUTPUT_BUDGET,
  friendlySandboxError,
  resolveCanonicalHostSkillsStore,
  sandboxCapabilityFeedback,
} from './skill-scope.js';

export interface CreateSandboxToolsOptions {
  readonly readOnly?: boolean | undefined;
}

/**
 * Constructs the canonical `ExecSandboxApprovalContext` shared across `shell`, `run_tests`,
 * `run_build`, and `shell_job` so `origin_channel` (inbound-email taint) and
 * `read_only_workspace` (`--ro-bind` kernel defense-in-depth) are never dropped.
 */
export function buildSandboxExecAuth(input: {
  readonly use_case: string;
  readonly impact_summary: string;
  readonly script_preview: string;
  readonly approval_id?: string | undefined;
  readonly approval_destination?: string | undefined;
  readonly package_resolved?: boolean | undefined;
  readonly routine_id?: string | undefined;
  readonly permission_mode?: 'auto' | 'ask' | undefined;
  readonly origin_channel?: string | undefined;
  readonly read_only_workspace: boolean;
  readonly actor?: string | undefined;
}) {
  return {
    use_case: input.use_case,
    ...(input.approval_id ? { approval_id: input.approval_id } : {}),
    ...(input.approval_destination ? { approval_destination: input.approval_destination } : {}),
    ...(input.package_resolved !== undefined ? { package_resolved: input.package_resolved } : {}),
    ...(input.routine_id ? { routine_id: input.routine_id } : {}),
    ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
    ...(input.origin_channel ? { origin_channel: input.origin_channel } : {}),
    read_only_workspace: input.read_only_workspace,
    risk_tier: 'medium' as const,
    impact_summary: input.impact_summary,
    script_preview: input.script_preview,
    actor: input.actor ?? 'worker:builtin',
  };
}

export function createSandboxTools(
  toolsCtx: WorkerToolsContext,
  options: CreateSandboxToolsOptions = {},
): ToolSet {
  const {
    spec,
    ctx,
    workspaceDir,
    state,
    ensurePreMutationSnapshot,
    localPolicyDenial,
    localPathPolicyDenial,
    policyDenialFromCaught,
    suspendForApproval,
    toolIdemKey,
    cachedIdempotentResult,
    rememberIdempotentResult,
    startStep,
    endStep,
  } = toolsCtx;

  const isReadOnlyMode =
    options.readOnly === true ||
    spec.metadata?.['read_only'] === true ||
    spec.metadata?.['template'] === 'research';
  const effectiveOriginChannel =
    ctx.originChannel ??
    (typeof spec.metadata?.['origin_channel'] === 'string' && spec.metadata['origin_channel'].trim()
      ? spec.metadata['origin_channel'].trim()
      : undefined);

  const resolveSkillMounts = () => {
    const mounts = resolveCanonicalHostSkillsStore({ dataDir: ctx.dataDir, db: ctx.db }).mounts;
    const activeSlug = state.activeSkillScope?.slug;
    if (!activeSlug || mounts.length <= 1) return mounts;
    // Place the active skill's mount first so `$CLAUDE_PLUGIN_ROOT` resolves to its plugin root.
    const idx = mounts.findIndex((m) => m.skill_key === activeSlug || m.mount_name === activeSlug);
    if (idx <= 0) return mounts;
    return [mounts[idx]!, ...mounts.slice(0, idx), ...mounts.slice(idx + 1)];
  };

  const runSandboxToolCommand = async (input: {
    readonly toolName: string;
    readonly capability: string;
    readonly use_case: string;
    readonly command: string;
    readonly timeoutMs: number;
    readonly impactSummary: string;
    readonly stepName: string;
    readonly approval_id?: string | undefined;
    readonly approval_destination?: string | undefined;
    readonly package_resolved?: boolean | undefined;
    readonly env_safe?: Record<string, string> | undefined;
    readonly network_profile?: 'none' | 'build' | 'egress' | 'package' | undefined;
    readonly egress_allowlist?: readonly string[] | undefined;
    readonly package_cache?: boolean | undefined;
    readonly memoryMb?: number | undefined;
    readonly sandboxProfile?: 'light' | 'build' | undefined;
  }): Promise<Record<string, unknown>> => {
    if (!ctx.sandboxClient) {
      return {
        ok: false,
        unavailable: true,
        error:
          'No isolated sandbox is attached on this desk. shell and all shell_job_*/run_tests/run_build tools are unavailable; do not retry any sandbox tool. Continue with read/write/edit/glob/grep directly; read returns chars, cjk_chars, lines, and paragraphs stats.',
      };
    }
    const sid = startStep(
      input.stepName,
      input.capability,
      `正在隔离沙箱中执行：\`${input.command.slice(0, 240)}\``,
      { command: input.command },
    );
    try {
      ensurePreMutationSnapshot();
      const useBuildProfile = input.sandboxProfile === 'build';
      const skillMounts = resolveSkillMounts();
      const job = await ctx.sandboxClient.execJob(
        {
          job_id: `${input.toolName.slice(0, 8)}_${randomUUID().slice(0, 12)}`,
          run_id: spec.runId,
          image: ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
          command: sandboxShellCommand(input.command),
          env_safe: input.env_safe ?? {},
          timeout_ms: input.timeoutMs,
          ...(useBuildProfile
            ? { sandbox_profile: 'build' as const }
            : { memory_mb: input.memoryMb ?? 512, cpus: 1, pids_limit: 128 }),
          workspace_subdir: spec.workspaceSubdir,
          ...(input.network_profile ? { network_profile: input.network_profile } : {}),
          ...(input.egress_allowlist && input.egress_allowlist.length > 0
            ? { egress_allowlist: [...input.egress_allowlist] }
            : {}),
          ...(input.package_cache ? { package_cache: true } : {}),
          ...(skillMounts.length > 0 ? { skill_mounts: [...skillMounts] } : {}),
        },
        buildSandboxExecAuth({
          use_case: input.use_case,
          approval_id: input.approval_id,
          approval_destination: input.approval_destination,
          package_resolved: input.package_resolved,
          routine_id: ctx.routineId,
          permission_mode: ctx.permissionMode,
          origin_channel: effectiveOriginChannel,
          read_only_workspace: isReadOnlyMode,
          impact_summary: input.impactSummary,
          script_preview: input.command.slice(0, 900),
          actor: 'worker:builtin',
        }),
        ctx.abortSignal,
      );
      const combined = [job.stdout, job.stderr].filter(Boolean).join('\n');
      const budgeted = spillLargeToolOutput({
        dataDir: ctx.dataDir,
        runId: spec.runId,
        toolName: input.toolName,
        content: combined,
        budget: WORKER_SANDBOX_OUTPUT_BUDGET,
      });
      const ok = job.exit_code === 0 && !job.timed_out && !job.oom_killed;
      endStep(
        sid,
        input.stepName,
        input.capability,
        ok,
        `退出码：${job.exit_code}${job.timed_out ? '（超时）' : ''}${job.oom_killed ? '（内存超限）' : ''}\n\n\`\`\`\n${budgeted.text.slice(0, 1400)}\n\`\`\``,
        { exitCode: job.exit_code, timedOut: job.timed_out, oomKilled: job.oom_killed },
        { command: input.command.slice(0, 120) },
      );
      return {
        ok,
        exit_code: job.exit_code,
        timed_out: job.timed_out,
        oom_killed: job.oom_killed,
        output: budgeted.text
          ? wrapUntrustedExternalContent(`sandbox://${spec.runId}/${input.toolName}`, budgeted.text)
          : '',
        ...(budgeted.workspaceRelPath ? { spill_path: budgeted.workspaceRelPath } : {}),
        duration_ms: job.duration_ms,
      };
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
        const approvalRequest = err.details?.['approval_request'];
        if (approvalRequest && typeof approvalRequest === 'object') {
          endStep(
            sid,
            `等待确认：${input.stepName}`,
            input.capability,
            false,
            '等待你确认后继续在隔离沙箱中执行。',
            { approval_state: 'pending' },
            { command: input.command.slice(0, 120) },
          );
          return suspendForApproval(approvalRequest as WorkerApprovalRequest);
        }
      }
      const denial = policyDenialFromCaught(input.toolName, err, {
        use_case: input.use_case,
        ...(input.approval_destination ? { destination: input.approval_destination } : {}),
      });
      if (denial) {
        endStep(
          sid,
          `${input.stepName} 被权限边界拦下`,
          input.capability,
          false,
          String(denial['agent_feedback'] ?? denial['error'] ?? ''),
          { policy_denied: true, reason_code: denial['reason_code'] },
          { command: input.command.slice(0, 120) },
        );
        return denial;
      }
      const msg = friendlySandboxError(err);
      const capabilityBlocked =
        err instanceof AiloraError && NON_RETRYABLE_SANDBOX_CAPABILITY_ERROR_CODES.has(err.code);
      if (capabilityBlocked) {
        state.capabilityBlockedEvents.push({ code: err.code, detail: msg });
      }
      endStep(
        sid,
        input.stepName,
        input.capability,
        false,
        `执行异常：${msg}`,
        capabilityBlocked ? { capability_blocked: true, error_code: err.code } : {},
        {},
      );
      return {
        ok: false,
        ...(err instanceof AiloraError ? { error_code: err.code } : {}),
        ...(capabilityBlocked
          ? {
              unavailable: true,
              retryable: false,
              capability_blocked: true,
              agent_feedback: sandboxCapabilityFeedback(err.code),
            }
          : {}),
        error: msg,
      };
    }
  };

  const resolvedBuildFlag =
    ctx.buildProfileAvailable !== undefined
      ? ctx.buildProfileAvailable
      : ctx.packageProfileAvailable;
  const buildNetworkAvailable =
    (ctx.sandboxAvailable ?? Boolean(ctx.sandboxClient)) && resolvedBuildFlag !== false;
  // ADR-0124 WS2: Custom skill approved egress is gated strictly by `egress_profile.enabled`
  // (`ctx.egressProfileAvailable`), decoupled from `buildNetworkAvailable`.
  const egressNetworkAvailable =
    (ctx.sandboxAvailable ?? Boolean(ctx.sandboxClient)) && ctx.egressProfileAvailable !== false;

  const expandSkillDomainsToEgressAllowlist = (domains: readonly string[]): string[] => {
    const out = new Set<string>();
    for (const raw of domains) {
      const normalized = raw.trim().toLowerCase().replace(/\.+$/, '');
      if (!normalized || !isValidEgressDomain(normalized)) continue;
      out.add(normalized);
      if (normalized.length <= 251) {
        out.add(`*.${normalized}`);
      }
    }
    return out.size <= 64 ? [...out] : [];
  };

  const isInboundEmailOrigin =
    ctx.originChannel === 'inbound_email' || spec.metadata?.['origin_channel'] === 'inbound_email';

  const resolveSandboxNetworkOptions = (): {
    readonly network_profile: 'none' | 'build' | 'egress';
    readonly egress_allowlist?: readonly string[] | undefined;
  } => {
    // Inbound-email-originated sandbox commands never receive ambient network egress (ADR-0100).
    if (isInboundEmailOrigin) {
      return { network_profile: 'none' };
    }
    const scope = state.activeSkillScope;
    if (scope?.custom) {
      if (!egressNetworkAvailable || scope.egress_domains.length === 0) {
        return { network_profile: 'none' };
      }
      const allowlist = expandSkillDomainsToEgressAllowlist(scope.egress_domains);
      if (allowlist.length === 0) {
        return { network_profile: 'none' };
      }
      return {
        network_profile: 'egress',
        egress_allowlist: allowlist,
      };
    }
    return {
      network_profile: buildNetworkAvailable ? 'build' : 'none',
    };
  };

  const resolveWorkspaceSubdirForToolchain = (
    toolName: 'run_tests' | 'run_build',
    rawPath: string | undefined,
  ):
    | { readonly ok: true; readonly workspaceRel: string; readonly targetDir: string }
    | { readonly ok: false; readonly denial: Record<string, unknown> } => {
    const normalized = (rawPath ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '')
      .replace(/\/+$/, '');
    const workspaceRel = normalized === '.' ? '' : normalized;
    if (!workspaceRel) {
      return { ok: true, workspaceRel: '', targetDir: workspaceDir };
    }
    if (
      workspaceRel.includes('..') ||
      workspaceRel.startsWith('/') ||
      !/^[A-Za-z0-9_./-]+$/.test(workspaceRel)
    ) {
      return {
        ok: false,
        denial: localPolicyDenial(toolName, 'workspace_path_outside', {
          path: workspaceRel,
          message: 'workspace_path must be a clean workspace-relative path.',
        }),
      };
    }
    let targetDir: string;
    try {
      const resolvedTarget = resolveWorkerFile(ctx.dataDir, spec.workspaceSubdir, workspaceRel);
      targetDir = resolvedTarget.absPath;
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_AUTH_FORBIDDEN') {
        return { ok: false, denial: localPathPolicyDenial(toolName, err, workspaceRel) };
      }
      return {
        ok: false,
        denial: localPolicyDenial(toolName, 'workspace_path_outside', {
          path: workspaceRel,
          message: 'workspace_path must stay inside the current task workspace.',
        }),
      };
    }
    try {
      const stat = lstatSync(targetDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return {
          ok: false,
          denial: localPolicyDenial(toolName, 'workspace_path_outside', {
            path: workspaceRel,
            message: 'workspace_path must be a non-symlink directory inside the task workspace.',
          }),
        };
      }
    } catch {
      return {
        ok: false,
        denial: localPolicyDenial(toolName, 'workspace_path_outside', {
          path: workspaceRel,
          message: 'workspace_path directory does not exist inside the task workspace.',
        }),
      };
    }
    return { ok: true, workspaceRel, targetDir };
  };

  return {
    shell: tool({
      description:
        'Execute a non-interactive shell command inside the isolated task workspace via sandbox-broker. Reversible commands inside the run’s own tasks/<run-id>/ workspace are allowed by default without an approval card. Reports unavailable when no isolated sandbox is attached.',
      inputSchema: z.object({
        command: z.string().min(1).max(4000),
        timeout_sec: z.number().int().min(1).max(120).default(30),
        approval_id: z.string().optional(),
        idempotency_key: z.string().min(1).max(128).optional(),
      }),
      execute: async ({ command, timeout_sec, approval_id, idempotency_key }) => {
        if (isReadOnlyMode) {
          return localPolicyDenial('shell', 'read_only_workspace', {
            metadata: { command: command.slice(0, 160) },
          });
        }
        const idemKey = toolIdemKey('shell', idempotency_key, {
          command,
          timeout_sec,
          workspace_version: getWorkspaceVersion(ctx.db, spec.runId),
        });
        const replayed = cachedIdempotentResult(idemKey);
        if (replayed) return replayed;
        if (!ctx.sandboxClient) {
          // Untrusted compute runs only in the isolated sandbox-broker. Do not record a failed
          // step for an unavailable tool: models may otherwise turn a harmless "can I run
          // Python?" probe into a terminal acceptance failure. File tools + read.stats cover
          // text/count checks.
          return {
            ok: false,
            unavailable: true,
            error:
              'No isolated sandbox is attached on this desk. shell and all shell_job_*/run_tests/run_build/package tools are unavailable; do not retry any sandbox tool. Continue with read/write/edit/glob/grep directly; read returns chars, cjk_chars, lines, and paragraphs stats.',
          };
        }
        const sid = startStep(
          '正在运行命令',
          'worker.shell',
          `\`\`\`sh\n${command.slice(0, 300)}\n\`\`\``,
          { command },
        );
        try {
          ensurePreMutationSnapshot();
          const appBuildProfile = spec.metadata?.['task_kind'] === 'interactive_app';
          const netOpts = resolveSandboxNetworkOptions();
          const skillMounts = resolveSkillMounts();
          const job = await ctx.sandboxClient.execJob(
            {
              job_id: `job_${randomUUID().slice(0, 12)}`,
              run_id: spec.runId,
              image: ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
              command: sandboxShellCommand(command),
              env_safe: {},
              timeout_ms: timeout_sec * 1000,
              ...(appBuildProfile
                ? { sandbox_profile: 'build' as const }
                : { memory_mb: 512, cpus: 1, pids_limit: 64 }),
              workspace_subdir: spec.workspaceSubdir,
              network_profile: netOpts.network_profile,
              ...(netOpts.egress_allowlist && netOpts.egress_allowlist.length > 0
                ? { egress_allowlist: [...netOpts.egress_allowlist] }
                : {}),
              ...(skillMounts.length > 0 ? { skill_mounts: [...skillMounts] } : {}),
            },
            buildSandboxExecAuth({
              use_case: 'worker_shell_exec',
              approval_id,
              routine_id: ctx.routineId,
              permission_mode: ctx.permissionMode,
              origin_channel: effectiveOriginChannel,
              read_only_workspace: isReadOnlyMode,
              impact_summary: `在隔离的任务工作区运行命令：${command.slice(0, 140)}`,
              script_preview: command.slice(0, 800),
              actor: 'worker:builtin',
            }),
            ctx.abortSignal,
          );
          const combined = [job.stdout, job.stderr].filter(Boolean).join('\n');
          const budgeted = spillLargeToolOutput({
            dataDir: ctx.dataDir,
            runId: spec.runId,
            toolName: 'shell',
            content: combined,
            budget: WORKER_SANDBOX_OUTPUT_BUDGET,
          });
          const ok = job.exit_code === 0 && !job.timed_out && !job.oom_killed;
          endStep(
            sid,
            `运行命令`,
            'worker.shell',
            ok,
            `退出码：${job.exit_code}\n\n\`\`\`\n${budgeted.text.slice(0, 1600)}\n\`\`\``,
            { command, exitCode: job.exit_code },
            { command },
          );
          const result = {
            ok,
            exit_code: job.exit_code,
            output: budgeted.text
              ? wrapUntrustedExternalContent(`sandbox://${spec.runId}/shell`, budgeted.text)
              : '',
            ...(budgeted.workspaceRelPath ? { spill_path: budgeted.workspaceRelPath } : {}),
          };
          if (ok) rememberIdempotentResult(idemKey, 'shell', result);
          return result;
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
            const approvalRequest = err.details?.['approval_request'];
            if (approvalRequest && typeof approvalRequest === 'object') {
              endStep(
                sid,
                '等待确认执行命令',
                'worker.shell',
                false,
                '等待你确认后继续在隔离沙箱里执行命令。',
                { command, approval_state: 'pending' },
                { command },
              );
              return suspendForApproval(approvalRequest as WorkerApprovalRequest);
            }
          }
          const denial = policyDenialFromCaught('shell', err, {
            command: command.slice(0, 400),
          });
          if (denial) {
            endStep(
              sid,
              '运行命令被权限边界拦下',
              'worker.shell',
              false,
              String(denial['agent_feedback'] ?? denial['error'] ?? ''),
              { policy_denied: true, reason_code: denial['reason_code'] },
              { command },
            );
            return denial;
          }
          const msg = friendlySandboxError(err);
          const capabilityBlocked =
            err instanceof AiloraError &&
            NON_RETRYABLE_SANDBOX_CAPABILITY_ERROR_CODES.has(err.code);
          if (capabilityBlocked) {
            state.capabilityBlockedEvents.push({ code: err.code, detail: msg });
          }
          endStep(
            sid,
            `运行命令`,
            'worker.shell',
            false,
            `执行异常：${msg}`,
            capabilityBlocked
              ? { command, capability_blocked: true, error_code: err.code }
              : { command },
            { command },
          );
          return {
            ok: false,
            ...(err instanceof AiloraError ? { error_code: err.code } : {}),
            ...(capabilityBlocked
              ? {
                  unavailable: true,
                  retryable: false,
                  capability_blocked: true,
                  agent_feedback: sandboxCapabilityFeedback(err.code),
                }
              : {}),
            error: msg,
          };
        }
      },
    }),

    shell_job: createShellJobTool(toolsCtx, options),

    run_tests: tool({
      description:
        'Run project tests inside the isolated task sandbox using an explicit `command` (any language or test runner, e.g. `pytest`, `cargo test`, `go test ./...`, `node --test`) or, when `command` is omitted, the workspace `package.json` `test` script convenience; supports optional test filter and sub-workspace path and returns structured exit code/output/timeout fields.',
      inputSchema: z.object({
        command: z.string().min(1).max(2000).optional(),
        filter: z.string().max(160).optional(),
        workspace_path: z.string().max(200).optional(),
        timeout_sec: z.number().int().min(5).max(300).default(90),
        approval_id: z.string().optional(),
      }),
      execute: async ({ command, filter, workspace_path, timeout_sec, approval_id }) => {
        if (isReadOnlyMode) {
          return localPolicyDenial('run_tests', 'read_only_workspace', {
            metadata: { command: command?.slice(0, 160) },
          });
        }
        const resolvedSubdir = resolveWorkspaceSubdirForToolchain('run_tests', workspace_path);
        if (!resolvedSubdir.ok) return resolvedSubdir.denial;
        const { workspaceRel, targetDir } = resolvedSubdir;
        const cleanFilter = filter?.trim();
        if (cleanFilter && !/^[A-Za-z0-9_.@/:=-]+(?: [A-Za-z0-9_.@/:=-]+)*$/.test(cleanFilter)) {
          return {
            ok: false,
            error: 'filter contains unsupported shell characters or whitespace patterns.',
          };
        }
        const explicitCommand = command?.trim();
        const tc = detectWorkspaceToolchain(targetDir);
        let cmd: string;
        let stepLabel: string;
        if (explicitCommand) {
          cmd = `${explicitCommand}${cleanFilter ? ` ${cleanFilter}` : ''}`;
          stepLabel = explicitCommand.slice(0, 60);
        } else {
          if (!tc.package_manager) {
            return {
              ok: false,
              error:
                'No package.json detected in workspace; pass an explicit `command` (e.g. `pytest`, `python3 -m unittest`, `cargo test`, `go test ./...`, `node --test`).',
              toolchain: tc,
            };
          }
          if (!tc.has_test_script) {
            return {
              ok: false,
              error:
                'No "test" script declared in package.json. Pass an explicit `command` to `run_tests` or add a "test" script.',
              toolchain: tc,
            };
          }
          const runPrefix =
            tc.package_manager === 'pnpm'
              ? 'pnpm run --silent test'
              : tc.package_manager === 'yarn'
                ? 'yarn run --silent test'
                : tc.package_manager === 'bun'
                  ? 'bun run test'
                  : 'npm run --silent test';
          cmd = `${runPrefix}${cleanFilter ? ` -- ${cleanFilter}` : ''}`;
          stepLabel = tc.package_manager;
        }
        const fullCmd = `${workspaceRel ? `cd ${workspaceRel} && ` : ''}${cmd}`;
        const netOpts = resolveSandboxNetworkOptions();
        const res = await runSandboxToolCommand({
          toolName: 'run_tests',
          capability: 'worker.run_tests',
          use_case: 'worker_test_run',
          command: fullCmd,
          timeoutMs: timeout_sec * 1000,
          impactSummary: `运行项目测试：${cmd.slice(0, 140)}`,
          stepName: `运行测试：${stepLabel}`,
          ...(approval_id ? { approval_id } : {}),
          env_safe: { CI: '1' },
          network_profile: netOpts.network_profile,
          ...(netOpts.egress_allowlist ? { egress_allowlist: netOpts.egress_allowlist } : {}),
          sandboxProfile: 'build',
        });
        return { ...res, command: fullCmd, toolchain: tc };
      },
    }),

    run_build: tool({
      description:
        'Run the project build inside the isolated task sandbox using an explicit `command` (any language or build tool, e.g. `npx vite build --base=./`, `python3 build.py`, `cargo build`, `make`) or, when `command` is omitted, the workspace `package.json` `build` script convenience; supports optional sub-workspace path and timeout and returns structured exit code/output/timeout fields.',
      inputSchema: z.object({
        command: z.string().min(1).max(2000).optional(),
        workspace_path: z.string().max(200).optional(),
        timeout_sec: z.number().int().min(5).max(600).default(600),
        approval_id: z.string().optional(),
      }),
      execute: async ({ command, workspace_path, timeout_sec, approval_id }) => {
        if (isReadOnlyMode) {
          return localPolicyDenial('run_build', 'read_only_workspace', {
            metadata: { command: command?.slice(0, 160) },
          });
        }
        const resolvedSubdir = resolveWorkspaceSubdirForToolchain('run_build', workspace_path);
        if (!resolvedSubdir.ok) return resolvedSubdir.denial;
        const { workspaceRel, targetDir } = resolvedSubdir;
        const explicitCommand = command?.trim();
        const tc = detectWorkspaceToolchain(targetDir);
        let cmd: string;
        let stepLabel: string;
        if (explicitCommand) {
          cmd = explicitCommand;
          stepLabel = explicitCommand.slice(0, 60);
        } else {
          if (!tc.package_manager) {
            return {
              ok: false,
              error:
                'No package.json detected in workspace; pass an explicit `command` (e.g. `npx vite build --base=./`, `python3 build.py`, `cargo build`, `make`).',
              toolchain: tc,
            };
          }
          if (!tc.has_build_script) {
            return {
              ok: false,
              error:
                'No "build" script declared in package.json. Pass an explicit `command` to `run_build` or add a "build" script.',
              toolchain: tc,
            };
          }
          cmd =
            tc.package_manager === 'pnpm'
              ? 'pnpm run --silent build'
              : tc.package_manager === 'yarn'
                ? 'yarn run --silent build'
                : tc.package_manager === 'bun'
                  ? 'bun run build'
                  : 'npm run --silent build';
          stepLabel = tc.package_manager;
        }
        const fullCmd = `${workspaceRel ? `cd ${workspaceRel} && ` : ''}${cmd}`;
        const netOpts = resolveSandboxNetworkOptions();
        const res = await runSandboxToolCommand({
          toolName: 'run_build',
          capability: 'worker.run_build',
          use_case: 'worker_build_run',
          command: fullCmd,
          timeoutMs: timeout_sec * 1000,
          impactSummary: `运行项目构建：${cmd.slice(0, 140)}`,
          stepName: `构建项目：${stepLabel}`,
          ...(approval_id ? { approval_id } : {}),
          env_safe: { CI: '1' },
          network_profile: netOpts.network_profile,
          ...(netOpts.egress_allowlist ? { egress_allowlist: netOpts.egress_allowlist } : {}),
          sandboxProfile: 'build',
        });
        return { ...res, command: fullCmd, toolchain: tc };
      },
    }),
  };
}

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
import { withImmediateTx } from '../../db/index.js';
import { detectWorkspaceToolchain } from '../lib/toolchain.js';
import type { WorkerApprovalRequest } from '../adapter.js';
import { resolveWorkerFile } from '../builtin-tool-utils.js';
import { getWorkspaceVersion } from '../run-state.js';
import { isSandboxJobNotFoundError, reconcileMissingSandboxJob } from '../sandbox-jobs.js';
import { resolveEnabledSkillMountsForWorker } from '../skill-catalog.js';
import { spillLargeToolOutput } from '../tool-contracts.js';
import type { WorkerToolsContext } from './context.js';
import {
  NON_RETRYABLE_SANDBOX_CAPABILITY_ERROR_CODES,
  SANDBOX_PRE_START_REJECTION_CODES,
  WORKER_SANDBOX_OUTPUT_BUDGET,
  friendlySandboxError,
  persistSandboxJobScope,
  persistSandboxScopeCleanupLatch,
  sandboxCapabilityFeedback,
  sandboxJobScopeDenial,
  skillScopeFingerprint,
} from './skill-scope.js';

export function createSandboxTools(toolsCtx: WorkerToolsContext): ToolSet {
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

  const resolveSkillMounts = () => resolveEnabledSkillMountsForWorker(ctx.dataDir, ctx.db);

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
        {
          use_case: input.use_case,
          ...(input.approval_id ? { approval_id: input.approval_id } : {}),
          ...(input.approval_destination
            ? { approval_destination: input.approval_destination }
            : {}),
          ...(input.package_resolved !== undefined
            ? { package_resolved: input.package_resolved }
            : {}),
          ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
          ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
          risk_tier: 'medium',
          impact_summary: input.impactSummary,
          script_preview: input.command.slice(0, 900),
          actor: 'worker:builtin',
        },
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
      if (!buildNetworkAvailable || scope.egress_domains.length === 0) {
        return { network_profile: 'none' };
      }
      const allowlist = expandSkillDomainsToEgressAllowlist(scope.egress_domains);
      if (allowlist.length === 0) {
        return { network_profile: 'none' };
      }
      return {
        network_profile: 'build',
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
            {
              use_case: 'worker_shell_exec',
              ...(approval_id ? { approval_id } : {}),
              ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
              ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
              risk_tier: 'medium',
              impact_summary: `在隔离的任务工作区运行命令：${command.slice(0, 140)}`,
              script_preview: command.slice(0, 800),
              actor: 'worker:builtin',
            },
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

    shell_job_start: tool({
      description:
        'Start a persistent background shell job inside an isolated hardened sandbox container (survives multiple tool calls, supports stdin, log polling and port detection). Authorized with worker_shell_job.',
      inputSchema: z.object({
        command: z.string().max(4000).default(''),
        ttl_sec: z.number().int().min(10).max(600).default(600),
      }),
      execute: async ({ command, ttl_sec }) => {
        if (!ctx.sandboxClient) {
          return {
            ok: false,
            unavailable: true,
            error:
              'No isolated sandbox is attached on this desk. shell and all shell_job_*/run_tests/run_build/package tools are unavailable; do not retry any sandbox tool. Continue with read/write/edit/glob/grep directly; read returns chars, cjk_chars, lines, and paragraphs stats.',
          };
        }
        const brokerJobId = `sj_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const sandbox = ctx.sandboxClient;
        if (typeof sandbox.authorizeSandboxAction !== 'function') {
          return {
            ok: false,
            unavailable: true,
            error: 'Sandbox client does not support persistent jobs.',
          };
        }
        let receipt: ReturnType<typeof sandbox.authorizeSandboxAction>;
        try {
          receipt = sandbox.authorizeSandboxAction({
            run_id: spec.runId,
            workspace_subdir: spec.workspaceSubdir,
            use_case: 'worker_shell_job',
            ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
            ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
            risk_tier: 'medium',
            impact_summary: `启动持续运行的终端任务：${(command || '交互终端').slice(0, 140)}`,
            script_preview: command.slice(0, 700),
            actor: 'worker:builtin',
          });
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
            const approvalRequest = err.details?.['approval_request'];
            if (approvalRequest && typeof approvalRequest === 'object') {
              return suspendForApproval(approvalRequest as WorkerApprovalRequest);
            }
          }
          const denial = policyDenialFromCaught('shell_job_start', err, {
            ...(command ? { command: command.slice(0, 400) } : {}),
          });
          if (denial) return denial;
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Job authorization failed',
          };
        }
        const sid = startStep(
          '正在启动后台进程',
          'worker.shell_job',
          `持久沙箱作业 \`${brokerJobId}\`${command ? `：${command.slice(0, 200)}` : ''}`,
          { command },
        );
        const coreId = `sbj_${randomUUID().slice(0, 12)}`;
        const jobScopeFingerprint = skillScopeFingerprint(state.activeSkillScope);
        const markJobTerminal = (status: string): void => {
          try {
            const nowIso = new Date().toISOString();
            withImmediateTx(ctx.db, () => {
              ctx.db
                .prepare(
                  `UPDATE sandbox_jobs
                   SET status = ?, ended_at = COALESCE(ended_at, ?), last_polled_at = ?
                   WHERE id = ? AND run_id = ?`,
                )
                .run(status, nowIso, nowIso, coreId, spec.runId);
            });
          } catch {
            // The pre-start row may not exist if its transactional insert failed.
          }
        };
        const stopStartedBrokerJob = async (): Promise<{ stopped: boolean; status?: string }> => {
          try {
            const res = await sandbox.killPersistentJob(
              {
                job_id: brokerJobId,
                run_id: spec.runId,
                use_case: receipt.use_case,
                approval_id: receipt.approval_id,
              },
              AbortSignal.timeout(5_000),
            );
            markJobTerminal(res.status);
            return { stopped: true, status: res.status };
          } catch (error) {
            if (isSandboxJobNotFoundError(error)) {
              markJobTerminal('exited');
              return { stopped: true, status: 'exited' };
            }
            state.sandboxScopeCleanupFailed = true;
            persistSandboxScopeCleanupLatch(ctx.db, spec.runId, true);
            return { stopped: false };
          }
        };
        const scopeChangedDuringStart = (): boolean =>
          skillScopeFingerprint(state.activeSkillScope) !== jobScopeFingerprint;
        const lateScopeFailure = async (): Promise<Record<string, unknown>> => {
          const cleanup = await stopStartedBrokerJob();
          const message =
            'The active skill/egress scope changed while the sandbox job was starting, so the job was stopped before it could be used.';
          endStep(
            sid,
            '启动后台进程时范围发生变化',
            'worker.shell_job',
            false,
            message,
            { skill_scope_changed: true },
            { command },
          );
          return {
            ok: false,
            skill_scope_changed: true,
            error: cleanup.stopped
              ? message
              : `${message} The started job could not be stopped; all sandbox tools are blocked until cleanup succeeds.`,
            ...(cleanup.stopped ? {} : { skill_scope_cleanup_failed: true, job_cleanup_failed: 1 }),
          };
        };
        let startAttempted = false;
        try {
          const nowIso = new Date().toISOString();
          // Persist the durable row before contacting the broker so a failed kill after a
          // partial start (or an insert/scope-persist failure) can never leave an untracked
          // live broker job outside cleanup and seeding guards.
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `INSERT INTO sandbox_jobs (
                   id, run_id, thread_id, broker_job_id, container_name, command_json, workspace_subdir,
                   approval_id, status, exit_code, output, output_bytes, output_truncated, ports_json,
                   started_at, last_polled_at, ended_at, expires_at
                 ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'starting', NULL, '', 0, 0, '[]', ?, ?, NULL, NULL)`,
              )
              .run(
                coreId,
                spec.runId,
                spec.threadId,
                brokerJobId,
                JSON.stringify([command]),
                spec.workspaceSubdir,
                receipt.approval_id,
                nowIso,
                nowIso,
              );
            persistSandboxJobScope(ctx.db, spec.runId, coreId, jobScopeFingerprint);
          });
          startAttempted = true;
          const netOpts = resolveSandboxNetworkOptions();
          const skillMounts = resolveSkillMounts();
          const started = await sandbox.startJobWithReceipt(
            {
              job_id: brokerJobId,
              run_id: spec.runId,
              image: ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
              command: ['sh'],
              env_safe: {},
              memory_mb: 512,
              cpus: 1,
              pids_limit: 128,
              workspace_subdir: spec.workspaceSubdir,
              ttl_ms: ttl_sec * 1000,
              network_profile: netOpts.network_profile,
              ...(netOpts.egress_allowlist && netOpts.egress_allowlist.length > 0
                ? { egress_allowlist: [...netOpts.egress_allowlist] }
                : {}),
              ...(skillMounts.length > 0 ? { skill_mounts: [...skillMounts] } : {}),
            },
            receipt,
            ctx.abortSignal,
          );
          if (scopeChangedDuringStart()) return await lateScopeFailure();
          if (command.trim()) {
            await sandbox.writeJob({
              job_id: brokerJobId,
              run_id: spec.runId,
              use_case: receipt.use_case,
              approval_id: receipt.approval_id,
              input_text: `${command}\n`,
            });
          }
          if (scopeChangedDuringStart()) return await lateScopeFailure();
          const runningNow = new Date().toISOString();
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `UPDATE sandbox_jobs
                 SET status = 'running', started_at = ?, last_polled_at = ?, expires_at = ?
                 WHERE id = ? AND run_id = ?`,
              )
              .run(started.started_at, runningNow, started.expires_at, coreId, spec.runId);
          });
          endStep(
            sid,
            '已启动后台进程',
            'worker.shell_job',
            true,
            `后台作业 \`${coreId}\` 已启动（${brokerJobId}）。`,
            { job_id: coreId, broker_job_id: brokerJobId },
            { job_id: coreId },
          );
          return {
            ok: true,
            job_id: coreId,
            broker_job_id: brokerJobId,
            status: started.status,
            started_at: started.started_at,
            expires_at: started.expires_at,
          };
        } catch (err) {
          let cleanupFailed = false;
          if (startAttempted) {
            const preStartRejected =
              err instanceof AiloraError && SANDBOX_PRE_START_REJECTION_CODES.has(err.code);
            if (preStartRejected) {
              markJobTerminal('failed');
            } else {
              const cleanup = await stopStartedBrokerJob();
              cleanupFailed = !cleanup.stopped;
            }
          }
          const denial = policyDenialFromCaught('shell_job_start', err, {
            ...(command ? { command: command.slice(0, 400) } : {}),
          });
          if (denial) {
            endStep(
              sid,
              '启动后台进程被权限边界拦下',
              'worker.shell_job',
              false,
              String(denial['agent_feedback'] ?? denial['error'] ?? ''),
              { policy_denied: true, reason_code: denial['reason_code'] },
              { command },
            );
            return cleanupFailed
              ? { ...denial, skill_scope_cleanup_failed: true, job_cleanup_failed: 1 }
              : denial;
          }
          const baseMsg = err instanceof Error ? err.message : 'Failed to start sandbox job';
          const msg = cleanupFailed
            ? `${baseMsg} The started job could not be stopped; all sandbox tools are blocked until cleanup succeeds.`
            : baseMsg;
          endStep(sid, '启动后台进程失败', 'worker.shell_job', false, msg, {}, {});
          return {
            ok: false,
            error: msg,
            ...(cleanupFailed ? { skill_scope_cleanup_failed: true, job_cleanup_failed: 1 } : {}),
          };
        }
      },
    }),

    shell_job_poll: tool({
      description:
        'Poll a persistent sandbox job: status, exit_code, bounded log tail, total output bytes, detected ports and expiry.',
      inputSchema: z.object({
        job_id: z.string().min(1),
        tail_chars: z.number().int().min(200).max(16_000).default(4000),
      }),
      execute: async ({ job_id, tail_chars }) => {
        type JobRow = {
          id: string;
          broker_job_id: string;
          approval_id: string;
          status: string;
          exit_code: number | null;
          output: string;
          output_bytes: number;
          output_truncated: number;
          ports_json: string;
          started_at: string;
          ended_at: string | null;
          expires_at: string | null;
        };
        const row = ctx.db
          .prepare(
            `SELECT id, broker_job_id, approval_id, status, exit_code, output, output_bytes,
                    output_truncated, ports_json, started_at, ended_at, expires_at
             FROM sandbox_jobs WHERE id = ? AND run_id = ?`,
          )
          .get(job_id, spec.runId) as JobRow | undefined;
        if (!row) return { ok: false, error: `Sandbox job "${job_id}" not found.` };
        const scopeDenial = sandboxJobScopeDenial(
          ctx.db,
          spec.runId,
          row.id,
          state.activeSkillScope,
        );
        if (scopeDenial) return { ...scopeDenial, job_id: row.id };
        const wrapJobTail = (raw: string): string =>
          raw
            ? wrapUntrustedExternalContent(`sandbox://${spec.runId}/shell_job/${row.id}`, raw)
            : '';
        if (!ctx.sandboxClient) {
          return {
            ok: false,
            unavailable: true,
            error:
              'No isolated sandbox is attached on this desk. shell and all shell_job_*/run_tests/run_build/package tools are unavailable; do not retry any sandbox tool. Continue with read/write/edit/glob/grep directly; read returns chars, cjk_chars, lines, and paragraphs stats.',
            status: row.status,
            output_tail: wrapJobTail(row.output.slice(-tail_chars)),
          };
        }
        try {
          const polled = await ctx.sandboxClient.pollJob({
            job_id: row.broker_job_id,
            run_id: spec.runId,
            use_case: 'worker_shell_job',
            approval_id: row.approval_id,
          });
          const nowIso = new Date().toISOString();
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `UPDATE sandbox_jobs
                 SET status = ?, exit_code = ?, output = ?, output_bytes = ?, output_truncated = ?,
                     ports_json = ?, last_polled_at = ?, ended_at = ?, expires_at = ?
                 WHERE id = ?`,
              )
              .run(
                polled.status,
                polled.exit_code,
                polled.output,
                polled.output_bytes,
                polled.output_truncated ? 1 : 0,
                JSON.stringify(polled.ports),
                nowIso,
                polled.ended_at,
                polled.expires_at,
                row.id,
              );
          });
          return {
            ok: true,
            job_id: row.id,
            broker_job_id: row.broker_job_id,
            status: polled.status,
            exit_code: polled.exit_code,
            output_tail: wrapJobTail(polled.output.slice(-tail_chars)),
            output_bytes: polled.output_bytes,
            output_truncated: polled.output_truncated,
            ports: polled.ports,
            started_at: polled.started_at,
            ended_at: polled.ended_at,
            expires_at: polled.expires_at,
          };
        } catch (err) {
          if (isSandboxJobNotFoundError(err)) {
            reconcileMissingSandboxJob(ctx.db, spec.runId, row.id);
            return {
              ok: false,
              job_missing: true,
              job_id: row.id,
              status: 'exited',
              error: `Sandbox job "${row.id}" is no longer tracked by the sandbox broker (expired or broker restarted); it is no longer running.`,
            };
          }
          const denial = policyDenialFromCaught('shell_job_poll', err, { job_id: row.id });
          if (denial) {
            return {
              ...denial,
              job_id: row.id,
              status: row.status,
              exit_code: row.exit_code,
              output_tail: wrapJobTail(row.output.slice(-tail_chars)),
            };
          }
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Sandbox job poll failed',
            job_id: row.id,
            status: row.status,
            exit_code: row.exit_code,
            output_tail: wrapJobTail(row.output.slice(-tail_chars)),
          };
        }
      },
    }),

    shell_job_write: tool({
      description:
        'Write stdin text to a running persistent sandbox job (for example a command line or input).',
      inputSchema: z.object({
        job_id: z.string().min(1),
        input_text: z.string().min(1).max(16_384),
      }),
      execute: async ({ job_id, input_text }) => {
        const row = ctx.db
          .prepare(
            'SELECT id, broker_job_id, approval_id, status FROM sandbox_jobs WHERE id = ? AND run_id = ?',
          )
          .get(job_id, spec.runId) as
          { id: string; broker_job_id: string; approval_id: string; status: string } | undefined;
        if (!row) return { ok: false, error: `Sandbox job "${job_id}" not found.` };
        const scopeDenial = sandboxJobScopeDenial(
          ctx.db,
          spec.runId,
          row.id,
          state.activeSkillScope,
        );
        if (scopeDenial) return { ...scopeDenial, job_id: row.id };
        if (!['starting', 'running'].includes(row.status)) {
          return {
            ok: false,
            job_not_running: true,
            job_id: row.id,
            status: row.status,
            error: `Sandbox job "${row.id}" is not running (status: ${row.status}); start a new job instead.`,
          };
        }
        if (!ctx.sandboxClient) {
          return {
            ok: false,
            unavailable: true,
            error:
              'No isolated sandbox is attached on this desk. shell and all shell_job_*/run_tests/run_build/package tools are unavailable; do not retry any sandbox tool. Continue with read/write/edit/glob/grep directly; read returns chars, cjk_chars, lines, and paragraphs stats.',
          };
        }
        try {
          const res = await ctx.sandboxClient.writeJob({
            job_id: row.broker_job_id,
            run_id: spec.runId,
            use_case: 'worker_shell_job',
            approval_id: row.approval_id,
            input_text,
          });
          return { ok: true, job_id: row.id, written_bytes: res.written_bytes };
        } catch (err) {
          if (isSandboxJobNotFoundError(err)) {
            reconcileMissingSandboxJob(ctx.db, spec.runId, row.id);
            return {
              ok: false,
              job_missing: true,
              job_id: row.id,
              status: 'exited',
              error: `Sandbox job "${row.id}" is no longer tracked by the sandbox broker (expired or broker restarted); it is no longer running.`,
            };
          }
          const denial = policyDenialFromCaught('shell_job_write', err, { job_id: row.id });
          if (denial) return denial;
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Sandbox job write failed',
          };
        }
      },
    }),

    shell_job_kill: tool({
      description: 'Terminate a persistent sandbox job and release its container resources.',
      inputSchema: z.object({
        job_id: z.string().min(1),
      }),
      execute: async ({ job_id }) => {
        const row = ctx.db
          .prepare(
            'SELECT id, broker_job_id, approval_id, status FROM sandbox_jobs WHERE id = ? AND run_id = ?',
          )
          .get(job_id, spec.runId) as
          { id: string; broker_job_id: string; approval_id: string; status: string } | undefined;
        if (!row) return { ok: false, error: `Sandbox job "${job_id}" not found.` };
        if (!ctx.sandboxClient) {
          return {
            ok: false,
            unavailable: true,
            error:
              'No isolated sandbox is attached on this desk. shell and all shell_job_*/run_tests/run_build/package tools are unavailable; do not retry any sandbox tool. Continue with read/write/edit/glob/grep directly; read returns chars, cjk_chars, lines, and paragraphs stats.',
          };
        }
        try {
          const res = await ctx.sandboxClient.killPersistentJob({
            job_id: row.broker_job_id,
            run_id: spec.runId,
            use_case: 'worker_shell_job',
            approval_id: row.approval_id,
          });
          const nowIso = new Date().toISOString();
          withImmediateTx(ctx.db, () => {
            ctx.db
              .prepare(
                `UPDATE sandbox_jobs SET status = ?, ended_at = COALESCE(ended_at, ?), last_polled_at = ?
                 WHERE id = ?`,
              )
              .run(res.status, nowIso, nowIso, row.id);
          });
          if (state.sandboxScopeCleanupFailed) {
            const active = ctx.db
              .prepare(
                `SELECT COUNT(*) AS count FROM sandbox_jobs
                 WHERE run_id = ? AND status IN ('starting', 'running')`,
              )
              .get(spec.runId) as { count: number };
            if (!active.count) {
              state.sandboxScopeCleanupFailed = false;
              persistSandboxScopeCleanupLatch(ctx.db, spec.runId, false);
            }
          }
          return { ok: true, job_id: row.id, killed: res.killed, status: res.status };
        } catch (err) {
          if (isSandboxJobNotFoundError(err)) {
            reconcileMissingSandboxJob(ctx.db, spec.runId, row.id);
            if (state.sandboxScopeCleanupFailed) {
              const active = ctx.db
                .prepare(
                  `SELECT COUNT(*) AS count FROM sandbox_jobs
                   WHERE run_id = ? AND status IN ('starting', 'running')`,
                )
                .get(spec.runId) as { count: number };
              if (!active.count) {
                state.sandboxScopeCleanupFailed = false;
                persistSandboxScopeCleanupLatch(ctx.db, spec.runId, false);
              }
            }
            return {
              ok: true,
              job_id: row.id,
              killed: false,
              status: 'exited',
              reconciled: true,
            };
          }
          const denial = policyDenialFromCaught('shell_job_kill', err, { job_id: row.id });
          if (denial) return denial;
          return {
            ok: false,
            error: err instanceof Error ? err.message : 'Sandbox job kill failed',
          };
        }
      },
    }),

    shell_job_list: tool({
      description:
        'List persistent sandbox jobs for this task with durable status metadata (survives restart).',
      inputSchema: z.object({
        active_only: z.boolean().default(false),
      }),
      execute: async ({ active_only }) => {
        const rows = ctx.db
          .prepare(
            `SELECT id, broker_job_id, status, exit_code, command_json, started_at, ended_at, expires_at
             FROM sandbox_jobs WHERE run_id = ?
             ORDER BY started_at DESC LIMIT 50`,
          )
          .all(spec.runId) as Array<{
          id: string;
          broker_job_id: string;
          status: string;
          exit_code: number | null;
          command_json: string;
          started_at: string;
          ended_at: string | null;
          expires_at: string | null;
        }>;
        const jobs = rows
          .filter((r) => (active_only ? ['starting', 'running'].includes(r.status) : true))
          .map((r) => ({
            job_id: r.id,
            broker_job_id: r.broker_job_id,
            status: r.status,
            exit_code: r.exit_code,
            command: (() => {
              try {
                const parsed = JSON.parse(r.command_json) as unknown;
                return Array.isArray(parsed) ? parsed.join(' ') : '';
              } catch {
                return '';
              }
            })(),
            started_at: r.started_at,
            ended_at: r.ended_at,
            expires_at: r.expires_at,
          }));
        return { ok: true, count: jobs.length, jobs };
      },
    }),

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

import { randomUUID } from 'node:crypto';
import { tool, type ToolSet } from 'ai';
import {
  AiloraError,
  DEFAULT_SANDBOX_IMAGE,
  ShellJobInputSchema,
  TOOL_REGISTRY,
  isValidEgressDomain,
  wrapUntrustedExternalContent,
  type ShellJobInput,
} from '@ailora/protocol';
import { withImmediateTx } from '../../db/index.js';
import type { WorkerApprovalRequest } from '../adapter.js';
import { isSandboxJobNotFoundError, reconcileMissingSandboxJob } from '../sandbox-jobs.js';
import type { WorkerToolsContext } from './context.js';
import {
  SANDBOX_PRE_START_REJECTION_CODES,
  persistSandboxJobScope,
  persistSandboxScopeCleanupLatch,
  resolveCanonicalHostSkillsStore,
  sandboxJobScopeDenial,
  skillScopeFingerprint,
} from './skill-scope.js';

export interface CreateShellJobToolOptions {
  readonly readOnly?: boolean | undefined;
}

const UNAVAILABLE_SANDBOX_ERROR =
  'No isolated sandbox is attached on this desk. shell and shell_job are unavailable; do not retry any sandbox tool. Continue with read/write/edit/glob/grep directly.';

function expandSkillDomainsToEgressAllowlist(domains: readonly string[]): string[] {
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
}

/**
 * ADR-0123 Revision 1: Unified persistent background shell job tool consolidating
 * `shell_job_start`, `shell_job_poll`, `shell_job_write`, `shell_job_kill`, and `shell_job_list`
 * behind `ShellJobInputSchema` (`action: 'start' | 'poll' | 'write' | 'kill' | 'list'`).
 */
export function createShellJobTool(
  toolsCtx: WorkerToolsContext,
  options: CreateShellJobToolOptions = {},
): NonNullable<ToolSet[string]> {
  const {
    spec,
    ctx,
    state,
    localPolicyDenial,
    policyDenialFromCaught,
    suspendForApproval,
    startStep,
    endStep,
  } = toolsCtx;

  const isReadOnlyMode =
    options.readOnly === true ||
    spec.metadata?.['read_only'] === true ||
    spec.metadata?.['template'] === 'research';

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
  const effectiveOriginChannel =
    ctx.originChannel ??
    (typeof spec.metadata?.['origin_channel'] === 'string' && spec.metadata['origin_channel'].trim()
      ? spec.metadata['origin_channel'].trim()
      : undefined);
  const isInboundEmailOrigin = effectiveOriginChannel === 'inbound_email';

  const resolveSandboxNetworkOptions = (): {
    readonly network_profile: 'none' | 'build' | 'egress';
    readonly egress_allowlist?: readonly string[] | undefined;
  } => {
    if (isInboundEmailOrigin) return { network_profile: 'none' };
    const scope = state.activeSkillScope;
    if (scope?.custom) {
      if (!egressNetworkAvailable || scope.egress_domains.length === 0) {
        return { network_profile: 'none' };
      }
      const allowlist = expandSkillDomainsToEgressAllowlist(scope.egress_domains);
      if (allowlist.length === 0) return { network_profile: 'none' };
      return { network_profile: 'egress', egress_allowlist: allowlist };
    }
    return { network_profile: buildNetworkAvailable ? 'build' : 'none' };
  };

  const resolveSkillMounts = () => {
    const mounts = resolveCanonicalHostSkillsStore({ dataDir: ctx.dataDir, db: ctx.db }).mounts;
    const activeSlug = state.activeSkillScope?.slug;
    if (!activeSlug || mounts.length <= 1) return mounts;
    const idx = mounts.findIndex((m) => m.skill_key === activeSlug || m.mount_name === activeSlug);
    if (idx <= 0) return mounts;
    return [mounts[idx]!, ...mounts.slice(0, idx), ...mounts.slice(idx + 1)];
  };

  return tool({
    description:
      TOOL_REGISTRY['shell_job']?.description ??
      'Manage persistent background sandbox shell jobs (action=start|poll|write|kill|list).',
    inputSchema: ShellJobInputSchema,
    execute: async (rawInput: ShellJobInput) => {
      const input = ShellJobInputSchema.parse(rawInput);

      if (
        state.sandboxScopeCleanupFailed &&
        (input.action === 'start' || input.action === 'poll' || input.action === 'write')
      ) {
        return {
          ok: false,
          skill_scope_changed: true,
          skill_scope_cleanup_failed: true,
          error:
            'A previous sandbox job could not be stopped when the skill scope changed; kill active jobs before starting or polling sandbox jobs.',
        };
      }

      switch (input.action) {
        case 'list': {
          const activeOnly = input.active_only === true;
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
            .filter((row) => !activeOnly || row.status === 'starting' || row.status === 'running')
            .map((row) => {
              let command = '';
              try {
                const parsed = JSON.parse(row.command_json) as unknown;
                if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
                  command = parsed[0];
                }
              } catch {
                // Ignore malformed command_json
              }
              return {
                job_id: row.id,
                broker_job_id: row.broker_job_id,
                status: row.status,
                exit_code: row.exit_code,
                command: command.slice(0, 200),
                started_at: row.started_at,
                ended_at: row.ended_at,
                expires_at: row.expires_at,
              };
            });
          return {
            ok: true,
            action: 'list',
            count: jobs.length,
            jobs,
          };
        }

        case 'start': {
          if (isReadOnlyMode) {
            return localPolicyDenial('shell_job', 'read_only_workspace', {
              metadata: { action: 'start' },
            });
          }
          if (!ctx.sandboxClient) {
            return { ok: false, unavailable: true, error: UNAVAILABLE_SANDBOX_ERROR };
          }
          const sandbox = ctx.sandboxClient;
          if (typeof sandbox.authorizeSandboxAction !== 'function') {
            return {
              ok: false,
              unavailable: true,
              error: 'Sandbox client does not support persistent jobs.',
            };
          }
          const command = input.command ?? '';
          const ttlSec = input.ttl_sec ?? 600;
          const brokerJobId = `sj_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
          let receipt: ReturnType<typeof sandbox.authorizeSandboxAction>;
          try {
            receipt = sandbox.authorizeSandboxAction({
              run_id: spec.runId,
              workspace_subdir: spec.workspaceSubdir,
              use_case: 'worker_shell_job',
              ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
              ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
              ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
              read_only_workspace: isReadOnlyMode,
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
            const denial = policyDenialFromCaught('shell_job', err, {
              action: 'start',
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
              // Pre-start row may not exist.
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
              ...(cleanup.stopped
                ? {}
                : { skill_scope_cleanup_failed: true, job_cleanup_failed: 1 }),
            };
          };

          let startAttempted = false;
          try {
            const nowIso = new Date().toISOString();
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
                ttl_ms: ttlSec * 1000,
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
              action: 'start',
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
            const denial = policyDenialFromCaught('shell_job', err, {
              action: 'start',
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
        }

        case 'poll': {
          const jobId = input.job_id!;
          const tailChars = input.tail_chars ?? 4000;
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
            .get(jobId, spec.runId) as JobRow | undefined;
          if (!row) return { ok: false, error: `Sandbox job "${jobId}" not found.` };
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
              error: UNAVAILABLE_SANDBOX_ERROR,
              status: row.status,
              output_tail: wrapJobTail(row.output.slice(-tailChars)),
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
              action: 'poll',
              job_id: row.id,
              broker_job_id: row.broker_job_id,
              status: polled.status,
              exit_code: polled.exit_code,
              output_tail: wrapJobTail(polled.output.slice(-tailChars)),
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
            const denial = policyDenialFromCaught('shell_job', err, {
              action: 'poll',
              job_id: row.id,
            });
            if (denial) {
              return {
                ...denial,
                job_id: row.id,
                status: row.status,
                exit_code: row.exit_code,
                output_tail: wrapJobTail(row.output.slice(-tailChars)),
              };
            }
            return {
              ok: false,
              error: err instanceof Error ? err.message : 'Sandbox job poll failed',
              job_id: row.id,
              status: row.status,
              exit_code: row.exit_code,
              output_tail: wrapJobTail(row.output.slice(-tailChars)),
            };
          }
        }

        case 'write': {
          if (isReadOnlyMode) {
            return localPolicyDenial('shell_job', 'read_only_workspace', {
              metadata: { action: 'write', job_id: input.job_id },
            });
          }
          const jobId = input.job_id!;
          const row = ctx.db
            .prepare(
              'SELECT id, broker_job_id, approval_id, status FROM sandbox_jobs WHERE id = ? AND run_id = ?',
            )
            .get(jobId, spec.runId) as
            { id: string; broker_job_id: string; approval_id: string; status: string } | undefined;
          if (!row) return { ok: false, error: `Sandbox job "${jobId}" not found.` };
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
            return { ok: false, unavailable: true, error: UNAVAILABLE_SANDBOX_ERROR };
          }
          try {
            const res = await ctx.sandboxClient.writeJob({
              job_id: row.broker_job_id,
              run_id: spec.runId,
              use_case: 'worker_shell_job',
              approval_id: row.approval_id,
              input_text: input.input_text!,
            });
            return { ok: true, action: 'write', job_id: row.id, written_bytes: res.written_bytes };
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
            const denial = policyDenialFromCaught('shell_job', err, {
              action: 'write',
              job_id: row.id,
            });
            if (denial) return denial;
            return {
              ok: false,
              error: err instanceof Error ? err.message : 'Sandbox job write failed',
            };
          }
        }

        case 'kill': {
          const jobId = input.job_id!;
          const row = ctx.db
            .prepare(
              'SELECT id, broker_job_id, approval_id, status FROM sandbox_jobs WHERE id = ? AND run_id = ?',
            )
            .get(jobId, spec.runId) as
            { id: string; broker_job_id: string; approval_id: string; status: string } | undefined;
          if (!row) return { ok: false, error: `Sandbox job "${jobId}" not found.` };
          if (!ctx.sandboxClient) {
            return { ok: false, unavailable: true, error: UNAVAILABLE_SANDBOX_ERROR };
          }
          const clearScopeLatchIfIdle = (): void => {
            if (!state.sandboxScopeCleanupFailed) return;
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
          };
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
            clearScopeLatchIfIdle();
            return {
              ok: true,
              action: 'kill',
              job_id: row.id,
              killed: res.killed,
              status: res.status,
            };
          } catch (err) {
            if (isSandboxJobNotFoundError(err)) {
              reconcileMissingSandboxJob(ctx.db, spec.runId, row.id);
              clearScopeLatchIfIdle();
              return {
                ok: true,
                action: 'kill',
                job_id: row.id,
                killed: false,
                status: 'exited',
                reconciled: true,
              };
            }
            const denial = policyDenialFromCaught('shell_job', err, {
              action: 'kill',
              job_id: row.id,
            });
            if (denial) return denial;
            return {
              ok: false,
              error: err instanceof Error ? err.message : 'Sandbox job kill failed',
            };
          }
        }
      }
    },
  });
}

export function createUnifiedShellJobTools(
  toolsCtx: WorkerToolsContext,
  options: CreateShellJobToolOptions = {},
): ToolSet {
  return {
    shell_job: createShellJobTool(toolsCtx, options),
  };
}

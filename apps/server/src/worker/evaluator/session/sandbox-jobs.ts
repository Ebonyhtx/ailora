import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  DEFAULT_SANDBOX_IMAGE,
  wrapUntrustedArtifact,
  type BrokerJobStartInput,
} from '@ailora/protocol';
import {
  assertSafeDirectoryChain,
  safeReadUnderRootIfExists,
  safeWriteEvidence,
} from './fs-guard.js';
import {
  buildShellArgExpression,
  buildShellCwdExpression,
  evaluatorWorkspaceSubdir,
  sandboxJobRequestLimits,
  sandboxUnavailable,
  writeEvidenceScript,
} from './sandbox-exec.js';
import {
  MAX_EVIDENCE_LOG_READ_BYTES,
  sha256Buffer,
  shellQuote,
  validateContainerCwd,
  type EvaluatorToolContext,
  type JobState,
} from './types.js';

function activeJobCount(jobs: Map<string, JobState>): number {
  let count = 0;
  for (const job of jobs.values()) if (job.status === 'running') count += 1;
  return count;
}

function mapBrokerJobStatus(status: string): 'running' | 'exited' | 'killed' | 'failed' {
  if (status === 'exited') return 'exited';
  if (status === 'killed') return 'killed';
  if (status === 'failed') return 'failed';
  return 'running';
}

function readJobBuffers(
  evidenceDirAbs: string,
  job: JobState,
  brokerOutput: string,
): {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
} {
  const stdout = safeReadUnderRootIfExists(
    evidenceDirAbs,
    job.stdoutPath,
    MAX_EVIDENCE_LOG_READ_BYTES,
  );
  const stderr = safeReadUnderRootIfExists(
    evidenceDirAbs,
    job.stderrPath,
    MAX_EVIDENCE_LOG_READ_BYTES,
  );
  if (stdout === null && stderr === null) {
    return { stdout: Buffer.from(brokerOutput, 'utf8'), stderr: Buffer.alloc(0) };
  }
  return { stdout: stdout ?? Buffer.alloc(0), stderr: stderr ?? Buffer.alloc(0) };
}

export async function executeVerifyJobStart(
  session: EvaluatorToolContext,
  input: {
    readonly argv: readonly string[];
    readonly cwd?: string | undefined;
    readonly label?: string | undefined;
    readonly timeout_ms?: number | undefined;
    readonly stdin?: string | undefined;
  },
): Promise<Record<string, unknown>> {
  if (!session.ctx.sandboxClient || session.ctx.sandboxAvailable === false) {
    return sandboxUnavailable(
      'Clean-room sandbox broker is unavailable; verify_job_start cannot run.',
    );
  }
  if (activeJobCount(session.jobs) >= 8) {
    return {
      ok: false,
      error_code: 'ERR_JOB_LIMIT',
      error: 'At most 8 concurrent verify_job tasks may run in one evaluator session.',
    };
  }
  const cwdCheck = validateContainerCwd(input.cwd);
  if (!cwdCheck.ok) {
    return { ok: false, error_code: 'ERR_VALIDATION', error: cwdCheck.error };
  }
  const timeoutMs = Math.min(Math.max(input.timeout_ms ?? 180_000, 1000), 900_000);
  const jobId = `vj_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const jobEvidenceDir = join(session.evidenceDirAbs, 'jobs', jobId);
  const cmd = input.argv.map((arg) => buildShellArgExpression(arg)).join(' ');
  const stdinRel =
    input.stdin !== undefined && !input.stdin.includes('\0')
      ? `jobs/${jobId}/stdin.txt`
      : undefined;
  const stdinExpr = stdinRel ? `"$e"/${shellQuote(stdinRel)}` : '/dev/null';
  const cwdExpr = buildShellCwdExpression(cwdCheck.cwd);
  const script = [
    '#!/bin/sh',
    'set +e',
    'umask 007',
    's="${AILORA_SCRATCH_DIR:-/scratch}"',
    'e="${AILORA_EVIDENCE_DIR:-/evidence}"',
    'a="${AILORA_ARTIFACT_DIR:-/artifact}"',
    `mkdir -p "$e/jobs/${jobId}" "$s/jobs" || exit 96`,
    `ln -sfn "$e/jobs/${jobId}" "$s/jobs/${jobId}" 2>/dev/null || true`,
    `cd ${cwdExpr} || { printf 'cwd_unavailable\\n' > "$e/jobs/${jobId}/stderr.log"; printf '95\\n' > "$e/jobs/${jobId}/exit_code"; exit 95; }`,
    `${cmd} < ${stdinExpr} > "$e/jobs/${jobId}/stdout.log" 2> "$e/jobs/${jobId}/stderr.log"`,
    'rc=$?',
    `printf '%s\\n' "$rc" > "$e/jobs/${jobId}/exit_code"`,
    'exit "$rc"',
    '',
  ].join('\n');
  let scriptPath: string;
  try {
    assertSafeDirectoryChain(session.evidenceDirAbs, `jobs/${jobId}`, true);
    if (stdinRel) {
      safeWriteEvidence(session.evidenceDirAbs, stdinRel, input.stdin ?? '', 0o660);
    }
    scriptPath = writeEvidenceScript(session.evidenceDirAbs, `${jobId}.sh`, script);
  } catch {
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: 'Evaluator evidence job path is not safe to write.',
    };
  }
  const workspaceSubdir = evaluatorWorkspaceSubdir(session.runId);
  const limits = sandboxJobRequestLimits(
    session.snapshot.artifactSubdir,
    session.evidenceSubdir,
    timeoutMs,
  );
  try {
    const receipt = session.ctx.sandboxClient.authorizeSandboxAction({
      run_id: session.runId,
      workspace_subdir: workspaceSubdir,
      use_case: 'worker_acceptance_check',
      risk_tier: 'low',
      impact_summary: `Clean-room evaluator verify_job_start: ${input.label ?? input.argv[0] ?? 'job'}`,
      script_preview: input.argv.join(' ').slice(0, 900),
      actor: 'evaluator:clean-room',
    });
    const startInput: Omit<BrokerJobStartInput, 'use_case'> = {
      job_id: jobId,
      run_id: session.runId,
      image: session.ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
      command: ['/bin/sh', scriptPath],
      env_safe: {},
      ttl_ms: timeoutMs,
      workspace_subdir: workspaceSubdir,
      mounts: {
        artifact_subdir: session.snapshot.artifactSubdir,
        evidence_subdir: session.evidenceSubdir,
      },
      network_profile: 'none',
      clean_room: true,
      ...(limits as object),
    };
    const started = await session.ctx.sandboxClient.startJobWithReceipt(
      startInput,
      receipt,
      session.ctx.abortSignal,
    );
    const nowIso = new Date().toISOString();
    const stdoutRel = `jobs/${jobId}/stdout.log`;
    const stderrRel = `jobs/${jobId}/stderr.log`;
    const job: JobState = {
      jobId,
      approvalId: receipt.approval_id,
      stdoutPath: join(jobEvidenceDir, 'stdout.log'),
      stderrPath: join(jobEvidenceDir, 'stderr.log'),
      createdAtMs: Date.now(),
      status: 'running',
      exitCode: null,
      outputBytes: 0,
      endedAt: null,
    };
    session.jobs.set(jobId, job);
    const logPaths = {
      stdout: `/scratch/jobs/${jobId}/stdout.log`,
      stderr: `/scratch/jobs/${jobId}/stderr.log`,
      evidence_stdout: stdoutRel,
      evidence_stderr: stderrRel,
    };
    const payload = {
      job_id: jobId,
      status: 'running',
      started_at: started.started_at ?? nowIso,
      label: input.label ?? null,
      log_paths: logPaths,
    };
    const entry = session.addEvidence({
      kind: 'verify_job',
      toolName: 'verify_job_start',
      result: payload,
      storagePath: `${session.evidenceSubdir}/jobs/${jobId}`,
      ok: false,
      failureFlags: ['job_not_finished'],
      countsAsProgress: false,
    });
    return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      const code = String((error as { code?: unknown }).code ?? '');
      if (
        code === 'ERR_SANDBOX_BROKER_UNAVAILABLE' ||
        code === 'ERR_APPROVAL_REQUIRED' ||
        code === 'ERR_SANDBOX_IMAGE_MISSING'
      ) {
        return sandboxUnavailable(error.message);
      }
      return { ok: false, error_code: code || 'ERR_JOB_START', error: error.message };
    }
    return sandboxUnavailable(
      error instanceof Error ? error.message : 'Clean-room sandbox job start failed.',
    );
  }
}

export async function executeVerifyJobPoll(
  session: EvaluatorToolContext,
  input: {
    readonly job_id: string;
    readonly cursor?: number | undefined;
    readonly wait_ms?: number | undefined;
    readonly max_chars?: number | undefined;
  },
): Promise<Record<string, unknown>> {
  const job = session.jobs.get(input.job_id);
  if (!job || !session.ctx.sandboxClient) {
    return {
      ok: false,
      error_code: 'ERR_UNKNOWN_JOB',
      error: `Unknown verify_job id "${input.job_id}" in this evaluator session.`,
    };
  }
  const maxChars = Math.min(Math.max(input.max_chars ?? 8_000, 200), 16_000);
  const waitMs = Math.min(Math.max(input.wait_ms ?? 0, 0), 30_000);
  const deadline = Date.now() + waitMs;
  let polled;
  try {
    for (;;) {
      polled = await session.ctx.sandboxClient.pollJob(
        {
          job_id: job.jobId,
          run_id: session.runId,
          use_case: 'worker_acceptance_check',
          approval_id: job.approvalId,
        },
        session.ctx.abortSignal,
      );
      const mapped = mapBrokerJobStatus(polled.status);
      if (mapped !== 'running' || Date.now() >= deadline || session.ctx.abortSignal.aborted) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(200, Math.max(1, deadline - Date.now()))),
      );
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      const code = String((error as { code?: unknown }).code ?? '');
      if (code === 'ERR_SANDBOX_BROKER_UNAVAILABLE') {
        return sandboxUnavailable(error.message);
      }
      return { ok: false, error_code: code || 'ERR_JOB_POLL', error: error.message };
    }
    return sandboxUnavailable(
      error instanceof Error ? error.message : 'Clean-room sandbox job poll failed.',
    );
  }
  if (!polled) {
    return sandboxUnavailable('Clean-room sandbox job poll returned no response.');
  }
  const mappedStatus = mapBrokerJobStatus(polled.status);
  const buffers = readJobBuffers(session.evidenceDirAbs, job, polled.output ?? '');
  const inputCursor = Math.max(0, Math.floor(input.cursor ?? 0));
  const cursorKey = `${job.jobId}:${inputCursor}`;
  const state = session.cursorStates.get(cursorKey) ?? { stdout: 0, stderr: 0, broker: 0 };
  const stdoutSlice = buffers.stdout.subarray(Math.min(state.stdout, buffers.stdout.length));
  const stderrSlice = buffers.stderr.subarray(Math.min(state.stderr, buffers.stderr.length));
  const stdoutText = stdoutSlice.toString('utf8');
  const stderrText = stderrSlice.toString('utf8');
  const stdoutDelta =
    stdoutText.length > 0
      ? wrapUntrustedArtifact(
          `evidence://${session.runId}/jobs/${job.jobId}/stdout.log`,
          stdoutText,
          { maxContentChars: maxChars },
        )
      : '';
  const stderrDelta =
    stderrText.length > 0
      ? wrapUntrustedArtifact(
          `evidence://${session.runId}/jobs/${job.jobId}/stderr.log`,
          stderrText,
          { maxContentChars: maxChars },
        )
      : '';
  const newStdoutOffset = buffers.stdout.length;
  const newStderrOffset = buffers.stderr.length;
  const nextCursor =
    inputCursor +
    Math.max(0, newStdoutOffset - state.stdout) +
    Math.max(0, newStderrOffset - state.stderr);
  if (session.cursorStates.size > 256) {
    const oldest = session.cursorStates.keys().next().value;
    if (oldest !== undefined) session.cursorStates.delete(oldest);
  }
  session.cursorStates.set(`${job.jobId}:${nextCursor}`, {
    stdout: newStdoutOffset,
    stderr: newStderrOffset,
    broker: 0,
  });
  const outputBytes = buffers.stdout.length + buffers.stderr.length;
  const grew = outputBytes > job.outputBytes;
  job.outputBytes = outputBytes;
  job.status = mappedStatus;
  job.exitCode = polled.exit_code ?? job.exitCode;
  if (mappedStatus !== 'running' && !job.endedAt) {
    job.endedAt = polled.ended_at ?? new Date().toISOString();
  }
  if (grew) session.markCompactionProgress();
  const logPaths = {
    stdout: `/scratch/jobs/${job.jobId}/stdout.log`,
    stderr: `/scratch/jobs/${job.jobId}/stderr.log`,
    evidence_stdout: `jobs/${job.jobId}/stdout.log`,
    evidence_stderr: `jobs/${job.jobId}/stderr.log`,
  };
  const payload = {
    job_id: job.jobId,
    status: mappedStatus,
    ...(polled.exit_code !== null && polled.exit_code !== undefined
      ? { exit_code: polled.exit_code }
      : {}),
    stdout_delta: stdoutDelta,
    stderr_delta: stderrDelta,
    next_cursor: nextCursor,
    output_bytes: outputBytes,
    log_paths: logPaths,
  };
  const polledExitCode = typeof polled.exit_code === 'number' ? polled.exit_code : undefined;
  const jobExitedOk = mappedStatus === 'exited' && polledExitCode === 0;
  const jobFailureFlags = [
    ...(mappedStatus === 'running' ? ['job_running'] : []),
    ...(mappedStatus === 'killed' ? ['job_killed'] : []),
    ...(mappedStatus === 'failed' ? ['job_failed'] : []),
    ...(mappedStatus === 'exited' && polledExitCode !== 0 ? ['nonzero_exit'] : []),
    ...(mappedStatus === 'exited' && polledExitCode === undefined ? ['job_incomplete'] : []),
  ];
  const entry = session.addEvidence({
    kind: 'verify_job',
    toolName: 'verify_job_poll',
    result: {
      ...payload,
      ...(polledExitCode !== undefined ? { exit_code: polledExitCode } : {}),
      stdout_sha256: sha256Buffer(buffers.stdout),
      stderr_sha256: sha256Buffer(buffers.stderr),
    },
    storagePath: `${session.evidenceSubdir}/jobs/${job.jobId}`,
    ok: jobExitedOk,
    ...(polledExitCode !== undefined ? { exitCode: polledExitCode } : {}),
    failureFlags: jobFailureFlags,
    countsAsProgress: grew,
  });
  return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
}

export async function executeVerifyJobKill(
  session: EvaluatorToolContext,
  input: {
    readonly job_id: string;
    readonly signal?: 'SIGTERM' | 'SIGKILL' | undefined;
  },
): Promise<Record<string, unknown>> {
  const job = session.jobs.get(input.job_id);
  if (!job || !session.ctx.sandboxClient) {
    return {
      ok: false,
      error_code: 'ERR_UNKNOWN_JOB',
      error: `Unknown verify_job id "${input.job_id}" in this evaluator session.`,
    };
  }
  try {
    if (job.status === 'running') {
      const killed = await session.ctx.sandboxClient.killPersistentJob(
        {
          job_id: job.jobId,
          run_id: session.runId,
          use_case: 'worker_acceptance_check',
          approval_id: job.approvalId,
        },
        session.ctx.abortSignal,
      );
      job.status = mapBrokerJobStatus(killed.status);
      if (job.status === 'running') job.status = 'killed';
      job.endedAt = new Date().toISOString();
    }
    const payload = {
      job_id: job.jobId,
      status: job.status,
      exited_at: job.endedAt ?? new Date().toISOString(),
      signal: input.signal ?? 'SIGTERM',
    };
    const entry = session.addEvidence({
      kind: 'verify_job',
      toolName: 'verify_job_kill',
      result: payload,
      storagePath: `${session.evidenceSubdir}/jobs/${job.jobId}`,
      ok: false,
      failureFlags: ['job_killed'],
      countsAsProgress: false,
    });
    return { ok: true, ...payload, evidence_ref: entry.evidence_ref };
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      const code = String((error as { code?: unknown }).code ?? '');
      if (code === 'ERR_SANDBOX_BROKER_UNAVAILABLE') {
        return sandboxUnavailable(error.message);
      }
      return { ok: false, error_code: code || 'ERR_JOB_KILL', error: error.message };
    }
    return sandboxUnavailable(
      error instanceof Error ? error.message : 'Clean-room sandbox job kill failed.',
    );
  }
}

export async function cleanupVerifyJobs(session: EvaluatorToolContext): Promise<void> {
  if (!session.ctx.sandboxClient) return;
  for (const job of session.jobs.values()) {
    if (job.status !== 'running') continue;
    try {
      await session.ctx.sandboxClient.killPersistentJob(
        {
          job_id: job.jobId,
          run_id: session.runId,
          use_case: 'worker_acceptance_check',
          approval_id: job.approvalId,
        },
        undefined,
      );
      job.status = 'killed';
      job.endedAt = new Date().toISOString();
    } catch {
      // Best-effort cleanup; the broker TTL will expire orphaned jobs.
    }
  }
}

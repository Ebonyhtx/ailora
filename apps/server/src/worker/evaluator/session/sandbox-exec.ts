import { randomUUID } from 'node:crypto';
import { DEFAULT_SANDBOX_IMAGE, wrapUntrustedArtifact } from '@ailora/protocol';
import { safeReadEvidenceIfExists, safeWriteEvidence } from './fs-guard.js';
import {
  evidencePathViolation,
  MAX_EVIDENCE_LOG_READ_BYTES,
  sha256Buffer,
  shellQuote,
  validateContainerCwd,
  type EvaluatorToolContext,
} from './types.js';

export function sandboxUnavailable(error: string): Record<string, unknown> {
  return {
    ok: false,
    unavailable: true,
    error_code: 'ERR_SANDBOX_BROKER_UNAVAILABLE',
    error,
  };
}

export function evaluatorWorkspaceSubdir(runId: string): string {
  return `tasks/${runId}`;
}

export function sandboxExecRequestLimits(timeoutMs: number): Record<string, unknown> {
  if (timeoutMs <= 60_000) {
    return { sandbox_profile: 'light' as const };
  }
  return { sandbox_profile: 'build' as const };
}

export function sandboxJobRequestLimits(
  artifactSubdir: string,
  evidenceSubdir: string,
  timeoutMs: number,
): Record<string, unknown> {
  if (timeoutMs <= 60_000) return { sandbox_profile: 'light' as const };
  if (timeoutMs <= 600_000) return { sandbox_profile: 'build' as const };
  // Legacy explicit limits for jobs beyond the build profile's 600s cap (broker TTL allows
  // up to 3600s); memory/cpus/pids stay within documented legacy caps.
  return {
    memory_mb: 1024,
    cpus: 2,
    pids_limit: 256,
    mounts: {
      artifact_subdir: artifactSubdir,
      evidence_subdir: evidenceSubdir,
      scratch_mb: 1024,
    },
  };
}

export function writeEvidenceScript(evidenceDirAbs: string, name: string, content: string): string {
  if (
    name.length === 0 ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    name === '.' ||
    name === '..'
  ) {
    throw evidencePathViolation('Evaluator script name is invalid');
  }
  safeWriteEvidence(evidenceDirAbs, `scripts/${name}`, content, 0o660);
  return `/evidence/scripts/${name}`;
}

export function buildShellMountPathExpression(rawPath: string): string | null {
  if (rawPath === '/artifact') return '"$a"';
  if (rawPath.startsWith('/artifact/')) {
    return `"$a"/${shellQuote(rawPath.slice('/artifact/'.length))}`;
  }
  if (rawPath === '/scratch') return '"$s"';
  if (rawPath.startsWith('/scratch/')) {
    return `"$s"/${shellQuote(rawPath.slice('/scratch/'.length))}`;
  }
  if (rawPath === '/evidence') return '"$e"';
  if (rawPath.startsWith('/evidence/')) {
    return `"$e"/${shellQuote(rawPath.slice('/evidence/'.length))}`;
  }
  return null;
}

export function buildShellCwdExpression(containerCwd: string): string {
  return buildShellMountPathExpression(containerCwd) ?? shellQuote(containerCwd);
}

export function buildShellArgExpression(arg: string): string {
  const direct = buildShellMountPathExpression(arg);
  if (direct) return direct;
  const eqIdx = arg.indexOf('=');
  if (eqIdx > 0 && arg.startsWith('-')) {
    const rhsExpr = buildShellMountPathExpression(arg.slice(eqIdx + 1));
    if (rhsExpr) {
      return `${shellQuote(arg.slice(0, eqIdx + 1))}${rhsExpr}`;
    }
  }
  return shellQuote(arg);
}

function buildExecScript(input: {
  readonly id: string;
  readonly argv: readonly string[];
  readonly cwd: string;
}): string {
  const cmd = input.argv.map((arg) => buildShellArgExpression(arg)).join(' ');
  const cwdExpr = buildShellCwdExpression(input.cwd);
  return [
    '#!/bin/sh',
    'set +e',
    'umask 007',
    `id=${shellQuote(input.id)}`,
    's="${AILORA_SCRATCH_DIR:-/scratch}"',
    'e="${AILORA_EVIDENCE_DIR:-/evidence}"',
    'a="${AILORA_ARTIFACT_DIR:-/artifact}"',
    'd="$s/logs"',
    'mkdir -p "$d" || exit 96',
    'el="$e/logs"',
    'mkdir -p "$el" || exit 96',
    `cd ${cwdExpr} || { printf 'cwd_unavailable\\n' > "$el/$id.stderr.log"; printf '95\\n' > "$el/$id.exit_code"; exit 95; }`,
    `${cmd} >"$d/$id.stdout.log" 2>"$d/$id.stderr.log"`,
    'rc=$?',
    'cp "$d/$id.stdout.log" "$el/$id.stdout.log" 2>/dev/null || true',
    'cp "$d/$id.stderr.log" "$el/$id.stderr.log" 2>/dev/null || true',
    'printf \'%s\\n\' "$rc" > "$el/$id.exit_code"',
    'printf \'%s\\n\' "$rc"',
    'exit "$rc"',
    '',
  ].join('\n');
}

export async function executeVerifyExec(
  session: EvaluatorToolContext,
  input: {
    readonly argv: readonly string[];
    readonly cwd?: string | undefined;
    readonly timeout_ms?: number | undefined;
    readonly max_output_chars?: number | undefined;
    readonly stdin?: string | undefined;
  },
): Promise<Record<string, unknown>> {
  if (!session.ctx.sandboxClient || session.ctx.sandboxAvailable === false) {
    return sandboxUnavailable(
      'Clean-room sandbox broker is unavailable; verify_exec cannot run (do not retry sandbox tools).',
    );
  }
  const cwdCheck = validateContainerCwd(input.cwd);
  if (!cwdCheck.ok) {
    return { ok: false, error_code: 'ERR_VALIDATION', error: cwdCheck.error };
  }
  if (input.argv.length === 0) {
    return { ok: false, error_code: 'ERR_VALIDATION', error: 'argv must not be empty' };
  }
  const timeoutMs = Math.min(Math.max(input.timeout_ms ?? 120_000, 1000), 600_000);
  const maxChars = Math.min(Math.max(input.max_output_chars ?? 400, 200), 16_000);
  const id = `xe_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const scriptName = `${id}.sh`;
  let scriptPath: string;
  try {
    scriptPath = writeEvidenceScript(
      session.evidenceDirAbs,
      scriptName,
      buildExecScript({ id, argv: input.argv, cwd: cwdCheck.cwd }),
    );
  } catch {
    return {
      ok: false,
      error_code: 'ERR_PATH_VIOLATION',
      error: 'Evaluator evidence script path is not safe to write.',
    };
  }
  const workspaceSubdir = evaluatorWorkspaceSubdir(session.runId);
  const limits = sandboxExecRequestLimits(timeoutMs);
  try {
    const response = await session.ctx.sandboxClient.execJob(
      {
        job_id: id,
        run_id: session.runId,
        image: session.ctx.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
        command: ['/bin/sh', scriptPath],
        env_safe: {},
        timeout_ms: timeoutMs,
        workspace_subdir: workspaceSubdir,
        mounts: {
          artifact_subdir: session.snapshot.artifactSubdir,
          evidence_subdir: session.evidenceSubdir,
        },
        network_profile: 'none',
        clean_room: true,
        ...(input.stdin !== undefined && !input.stdin.includes('\0')
          ? { stdin_text: input.stdin }
          : {}),
        ...(limits as object),
      },
      {
        use_case: 'worker_acceptance_check',
        risk_tier: 'low',
        impact_summary: `Clean-room evaluator verify_exec: ${input.argv[0] ?? 'command'}`,
        script_preview: input.argv.join(' ').slice(0, 900),
        actor: 'evaluator:clean-room',
      },
      session.ctx.abortSignal,
    );
    const stdoutBuf =
      safeReadEvidenceIfExists(
        session.evidenceDirAbs,
        `logs/${id}.stdout.log`,
        MAX_EVIDENCE_LOG_READ_BYTES,
      ) ?? Buffer.from(response.stdout ?? '', 'utf8');
    const stderrBuf =
      safeReadEvidenceIfExists(
        session.evidenceDirAbs,
        `logs/${id}.stderr.log`,
        MAX_EVIDENCE_LOG_READ_BYTES,
      ) ?? Buffer.from(response.stderr ?? '', 'utf8');
    const exitCode = response.exit_code ?? (response.timed_out ? 124 : 1);
    const stdoutText = stdoutBuf.toString('utf8');
    const stderrText = stderrBuf.toString('utf8');
    const logTruncated = stdoutText.length > maxChars || stderrText.length > maxChars;
    const result = {
      exit_code: exitCode,
      timed_out: response.timed_out,
      oom_killed: response.oom_killed,
      duration_ms: response.duration_ms,
      stdout_excerpt: wrapUntrustedArtifact(
        `evidence://${session.runId}/logs/${id}.stdout.log`,
        stdoutText,
        { maxContentChars: maxChars },
      ),
      stderr_excerpt: wrapUntrustedArtifact(
        `evidence://${session.runId}/logs/${id}.stderr.log`,
        stderrText,
        { maxContentChars: maxChars },
      ),
      stdout_bytes: stdoutBuf.byteLength,
      stderr_bytes: stderrBuf.byteLength,
      log_paths: {
        stdout: `/scratch/logs/${id}.stdout.log`,
        stderr: `/scratch/logs/${id}.stderr.log`,
        evidence_stdout: `logs/${id}.stdout.log`,
        evidence_stderr: `logs/${id}.stderr.log`,
      },
      log_sha256: {
        stdout: sha256Buffer(stdoutBuf),
        stderr: sha256Buffer(stderrBuf),
      },
    };
    const execOk = exitCode === 0 && !response.timed_out && !response.oom_killed;
    const execFailureFlags = [
      ...(exitCode !== 0 ? ['nonzero_exit'] : []),
      ...(response.timed_out ? ['timed_out'] : []),
      ...(response.oom_killed ? ['oom_killed'] : []),
    ];
    const entry = session.addEvidence({
      kind: 'verify_exec',
      toolName: 'verify_exec',
      result,
      storagePath: `${session.evidenceSubdir}/logs/${id}.stdout.log`,
      ok: execOk,
      exitCode,
      failureFlags: execFailureFlags,
    });
    // Keep the model-facing tool result lean for multi-turn prompt-cache reuse: false
    // timeout/OOM flags, zero stderr and byte counts for unclipped output add no information
    // (the same fields stay in the evidence ledger result). Clipped logs retain paths/hashes.
    return {
      ok: execOk,
      exit_code: result.exit_code,
      ...(result.timed_out ? { timed_out: true } : {}),
      ...(result.oom_killed ? { oom_killed: true } : {}),
      stdout_excerpt: result.stdout_excerpt,
      ...(stderrBuf.byteLength > 0 ? { stderr_excerpt: result.stderr_excerpt } : {}),
      ...(logTruncated
        ? {
            stdout_bytes: result.stdout_bytes,
            ...(stderrBuf.byteLength > 0 ? { stderr_bytes: result.stderr_bytes } : {}),
            log_paths: {
              stdout: result.log_paths.stdout,
              ...(stderrBuf.byteLength > 0 ? { stderr: result.log_paths.stderr } : {}),
            },
            log_sha256: {
              stdout: result.log_sha256.stdout,
              ...(stderrBuf.byteLength > 0 ? { stderr: result.log_sha256.stderr } : {}),
            },
          }
        : {}),
      evidence_ref: entry.evidence_ref,
    };
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      const code = String((error as { code?: unknown }).code ?? '');
      if (code === 'ERR_EVIDENCE_PATH_VIOLATION' || code === 'ERR_FILE_TOO_LARGE') {
        return {
          ok: false,
          error_code: code === 'ERR_FILE_TOO_LARGE' ? 'ERR_FILE_TOO_LARGE' : 'ERR_PATH_VIOLATION',
          error: 'Evaluator evidence log path is not safe to read.',
        };
      }
      if (code === 'ERR_SANDBOX_TIMEOUT' || code === 'ERR_SANDBOX_OOM') {
        let stdoutBuf: Buffer;
        let stderrBuf: Buffer;
        try {
          stdoutBuf =
            safeReadEvidenceIfExists(
              session.evidenceDirAbs,
              `logs/${id}.stdout.log`,
              MAX_EVIDENCE_LOG_READ_BYTES,
            ) ?? Buffer.alloc(0);
          stderrBuf =
            safeReadEvidenceIfExists(
              session.evidenceDirAbs,
              `logs/${id}.stderr.log`,
              MAX_EVIDENCE_LOG_READ_BYTES,
            ) ?? Buffer.alloc(0);
        } catch (readError) {
          const readCode = (readError as NodeJS.ErrnoException).code;
          return {
            ok: false,
            error_code:
              readCode === 'ERR_FILE_TOO_LARGE' ? 'ERR_FILE_TOO_LARGE' : 'ERR_PATH_VIOLATION',
            error: 'Evidence log could not be read safely.',
          };
        }
        const stdoutText = stdoutBuf.toString('utf8');
        const stderrText = stderrBuf.toString('utf8');
        const logTruncated = stdoutText.length > maxChars || stderrText.length > maxChars;
        const result = {
          exit_code: code === 'ERR_SANDBOX_TIMEOUT' ? 124 : 137,
          timed_out: code === 'ERR_SANDBOX_TIMEOUT',
          oom_killed: code === 'ERR_SANDBOX_OOM',
          duration_ms: timeoutMs,
          stdout_excerpt: wrapUntrustedArtifact(
            `evidence://${session.runId}/logs/${id}.stdout.log`,
            stdoutText,
            { maxContentChars: maxChars },
          ),
          stderr_excerpt: wrapUntrustedArtifact(
            `evidence://${session.runId}/logs/${id}.stderr.log`,
            stderrText,
            { maxContentChars: maxChars },
          ),
          stdout_bytes: stdoutBuf.byteLength,
          stderr_bytes: stderrBuf.byteLength,
          log_paths: {
            stdout: `/scratch/logs/${id}.stdout.log`,
            stderr: `/scratch/logs/${id}.stderr.log`,
            evidence_stdout: `logs/${id}.stdout.log`,
            evidence_stderr: `logs/${id}.stderr.log`,
          },
          log_sha256: {
            stdout: sha256Buffer(stdoutBuf),
            stderr: sha256Buffer(stderrBuf),
          },
        };
        const entry = session.addEvidence({
          kind: 'verify_exec',
          toolName: 'verify_exec',
          result,
          storagePath: `${session.evidenceSubdir}/logs/${id}.stdout.log`,
          ok: false,
          exitCode: code === 'ERR_SANDBOX_TIMEOUT' ? 124 : 137,
          failureFlags: [
            'nonzero_exit',
            ...(code === 'ERR_SANDBOX_TIMEOUT' ? ['timed_out'] : []),
            ...(code === 'ERR_SANDBOX_OOM' ? ['oom_killed'] : []),
          ],
        });
        return {
          ok: false,
          exit_code: result.exit_code,
          ...(result.timed_out ? { timed_out: true } : {}),
          ...(result.oom_killed ? { oom_killed: true } : {}),
          stdout_excerpt: result.stdout_excerpt,
          ...(stderrBuf.byteLength > 0 ? { stderr_excerpt: result.stderr_excerpt } : {}),
          ...(logTruncated
            ? {
                stdout_bytes: result.stdout_bytes,
                ...(stderrBuf.byteLength > 0 ? { stderr_bytes: result.stderr_bytes } : {}),
                log_paths: {
                  stdout: result.log_paths.stdout,
                  ...(stderrBuf.byteLength > 0 ? { stderr: result.log_paths.stderr } : {}),
                },
                log_sha256: {
                  stdout: result.log_sha256.stdout,
                  ...(stderrBuf.byteLength > 0 ? { stderr: result.log_sha256.stderr } : {}),
                },
              }
            : {}),
          evidence_ref: entry.evidence_ref,
        };
      }
    }
    return sandboxUnavailable(
      error instanceof Error ? error.message : 'Clean-room sandbox execution failed.',
    );
  }
}

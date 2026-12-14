import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';
import type { SandboxBrokerClient } from '../capabilities/index.js';
import { prepareSandboxWorkspaceDir, sandboxShellCommand } from '../config/workspace-fs.js';
import { readRunContextJson, writeRunContextJson } from './run-state.js';
import { spillLargeToolOutput } from './tool-contracts.js';

export type DeclaredCheckName = 'test' | 'typecheck' | 'lint';

export interface DeclaredWorkspaceCheck {
  readonly name: DeclaredCheckName;
  readonly script: string;
  readonly command: string;
  readonly source: string;
}

export interface AcceptanceCheckResult {
  readonly name: DeclaredCheckName;
  readonly command: string;
  readonly ok: boolean;
  readonly exit_code: number | null;
  readonly timed_out: boolean;
  readonly oom_killed: boolean;
  readonly output: string;
  readonly output_ref?: string | undefined;
  readonly duration_ms: number;
  readonly error?: string | undefined;
}

export interface AcceptanceResultRecord {
  readonly mode: 'hard' | 'advisory';
  readonly passed: boolean;
  readonly checks_run: number;
  readonly checks: readonly AcceptanceCheckResult[];
  readonly note: string;
  readonly recorded_at: string;
}

const CHECK_ORDER: readonly DeclaredCheckName[] = ['test', 'typecheck', 'lint'];
const MAX_RECORDED_OUTPUT_CHARS = 4_000;

/**
 * Reads declared project checks from the workspace root `package.json` scripts.
 * Only canonical script names (`test`, `typecheck`, `lint`) are executed.
 */
export function findDeclaredWorkspaceChecks(workspaceAbs: string): DeclaredWorkspaceCheck[] {
  const pkgPath = join(workspaceAbs, 'package.json');
  if (!existsSync(pkgPath)) return [];
  let scripts: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: unknown };
    if (!parsed.scripts || typeof parsed.scripts !== 'object' || Array.isArray(parsed.scripts)) {
      return [];
    }
    scripts = parsed.scripts as Record<string, unknown>;
  } catch {
    return [];
  }
  const checks: DeclaredWorkspaceCheck[] = [];
  for (const name of CHECK_ORDER) {
    const script = scripts[name];
    if (typeof script !== 'string' || !script.trim()) continue;
    checks.push({
      name,
      script: script.trim(),
      command: `npm run --silent ${name}`,
      source: 'package.json',
    });
  }
  return checks;
}

function compactSingleLine(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > maxChars ? `${single.slice(0, maxChars)}…` : single;
}

/**
 * Runs declared project checks inside the broker sandbox using the authoritative sandbox image.
 * Fails closed when checks are declared but no sandbox client is attached.
 */
export async function runWorkspaceChecks(params: {
  readonly dataDir: string;
  readonly workspaceSubdir: string;
  readonly runId: string;
  readonly checks: readonly DeclaredWorkspaceCheck[];
  readonly sandboxClient?: SandboxBrokerClient | undefined;
  readonly sandboxImage?: string | undefined;
  readonly timeoutMsPerCheck?: number | undefined;
  readonly mode: 'hard' | 'advisory';
}): Promise<AcceptanceResultRecord> {
  const recordedAt = new Date().toISOString();
  if (params.checks.length === 0) {
    return {
      mode: params.mode,
      passed: true,
      checks_run: 0,
      checks: [],
      note: 'No declared test/typecheck/lint scripts in package.json.',
      recorded_at: recordedAt,
    };
  }

  if (!params.sandboxClient) {
    const failedChecks: AcceptanceCheckResult[] = params.checks.map((check) => ({
      name: check.name,
      command: check.command,
      ok: false,
      exit_code: null,
      timed_out: false,
      oom_killed: false,
      output: '',
      duration_ms: 0,
      error: 'Sandbox broker unavailable; cannot run declared project checks.',
    }));
    return {
      mode: params.mode,
      passed: false,
      checks_run: failedChecks.length,
      checks: failedChecks,
      note: `沙箱不可用，无法运行项目检查：${params.checks.map((c) => c.name).join('、')}。`,
      recorded_at: recordedAt,
    };
  }

  const image = params.sandboxImage ?? DEFAULT_SANDBOX_IMAGE;
  const timeoutMs = Math.max(5_000, Math.min(params.timeoutMsPerCheck ?? 45_000, 180_000));
  const results: AcceptanceCheckResult[] = [];
  prepareSandboxWorkspaceDir(params.dataDir, params.workspaceSubdir);
  for (const check of params.checks) {
    const startedAt = Date.now();
    try {
      const job = await params.sandboxClient.execJob({
        job_id: `chk_${randomUUID().slice(0, 12)}`,
        run_id: params.runId,
        image,
        command: sandboxShellCommand(check.command),
        env_safe: { CI: '1' },
        timeout_ms: timeoutMs,
        memory_mb: 512,
        cpus: 1,
        pids_limit: 64,
        workspace_subdir: params.workspaceSubdir,
      });
      const combined = [job.stdout, job.stderr].filter(Boolean).join('\n');
      const budgeted = spillLargeToolOutput({
        dataDir: params.dataDir,
        runId: params.runId,
        toolName: `acceptance-${check.name}`,
        content: combined,
      });
      const ok = job.exit_code === 0 && !job.timed_out && !job.oom_killed;
      results.push({
        name: check.name,
        command: check.command,
        ok,
        exit_code: job.exit_code,
        timed_out: job.timed_out,
        oom_killed: job.oom_killed,
        output: budgeted.text.slice(0, MAX_RECORDED_OUTPUT_CHARS),
        ...(budgeted.spillRelPath ? { output_ref: budgeted.spillRelPath } : {}),
        duration_ms: Math.max(0, Date.now() - startedAt),
      });
    } catch (err) {
      results.push({
        name: check.name,
        command: check.command,
        ok: false,
        exit_code: null,
        timed_out: false,
        oom_killed: false,
        output: '',
        duration_ms: Math.max(0, Date.now() - startedAt),
        error: err instanceof Error ? err.message : 'Sandbox exec failed',
      });
    }
  }

  const failed = results.filter((r) => !r.ok);
  const passed = failed.length === 0;
  const firstFailure = failed[0];
  const failureHint = firstFailure
    ? compactSingleLine(firstFailure.error ?? firstFailure.output, 220)
    : '';
  const note = passed
    ? '项目检查全部通过。'
    : `检查未通过：${failed.map((c) => c.name).join('、')}${failureHint ? `（${failureHint}）` : ''}`;
  return {
    mode: params.mode,
    passed,
    checks_run: results.length,
    checks: results,
    note,
    recorded_at: recordedAt,
  };
}

export function persistAcceptanceResult(
  db: DatabaseSync,
  runId: string,
  record: AcceptanceResultRecord,
): void {
  writeRunContextJson(db, runId, 'acceptance_result', record);
}

export function loadAcceptanceResult(
  db: DatabaseSync,
  runId: string,
): AcceptanceResultRecord | null {
  const parsed = readRunContextJson<Partial<AcceptanceResultRecord>>(
    db,
    runId,
    'acceptance_result',
  );
  if (!parsed) return null;
  if (typeof parsed.passed !== 'boolean' || typeof parsed.checks_run !== 'number') return null;
  return {
    mode: parsed.mode === 'advisory' ? 'advisory' : 'hard',
    passed: parsed.passed,
    checks_run: parsed.checks_run,
    checks: Array.isArray(parsed.checks) ? parsed.checks : [],
    note: typeof parsed.note === 'string' ? parsed.note : '',
    recorded_at: typeof parsed.recorded_at === 'string' ? parsed.recorded_at : '',
  };
}

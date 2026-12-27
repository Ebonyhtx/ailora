import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SANDBOX_IMAGE } from '@ailora/protocol';
import type { SandboxClientLike, SandboxAuthorizationReceipt } from '../capabilities/index.js';
import { prepareSandboxWorkspaceDir, sandboxShellCommand } from '../config/workspace-fs.js';
import { writeRunContextJson } from './run-state.js';
import { spillLargeToolOutput } from './tool-contracts.js';

export type DeclaredCheckName = 'test' | 'typecheck' | 'lint' | 'build' | 'custom';

/**
 * Convenience helper for optional zero-config `package.json` script lookup (`test`, `typecheck`,
 * `lint`, `build`). Non-Node projects omit `package.json` and run arbitrary commands via
 * `shell`, `run_tests({ command })`, and `run_build({ command })` (ADR-0088).
 */
export type WorkspacePackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface WorkspaceToolchain {
  /** Null means no package.json manifest/toolchain was recognized at all. */
  readonly package_manager: WorkspacePackageManager | null;
  readonly package_manager_declared: boolean;
  readonly language: 'node' | 'unknown';
  readonly has_test_script: boolean;
  readonly has_build_script: boolean;
  readonly lockfile: string | null;
}

const NODE_MANAGERS: readonly WorkspacePackageManager[] = ['npm', 'pnpm', 'yarn', 'bun'];

function isSafeNonSymlinkDir(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Opens a direct regular file inside `workspaceAbs` with O_NOFOLLOW, using a stable directory
 * descriptor (`/proc/self/fd/<rootFd>/<filename>`) on Linux and then verifying that the opened
 * descriptor's identity still matches the workspace root and candidate path entries. This closes
 * symlink traversal and the lstat/realpath-then-read TOCTOU race for a concurrent persistent shell
 * job during optional package.json script lookup. Fails closed on any mismatch or unverifiable
 * platform state.
 */
function openSafeWorkspaceRegularFile(workspaceAbs: string, filename: string): number | null {
  let rootFd: number | null = null;
  let fd: number | null = null;
  try {
    if (!filename || filename !== basename(filename)) return null;
    const rootFlags =
      fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
    rootFd = openSync(workspaceAbs, rootFlags);
    const rootFdStat = fstatSync(rootFd);
    if (!rootFdStat.isDirectory()) return null;
    const candidate = join(workspaceAbs, filename);
    const openPath =
      process.platform === 'linux' ? `/proc/self/fd/${rootFd}/${filename}` : candidate;
    fd = openSync(openPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) return null;
    // Verify the path entries still refer to the exact opened directory/file identities so a
    // concurrent rename/replace cannot redirect the read outside the intended workspace.
    const rootPathStat = lstatSync(workspaceAbs);
    if (
      rootPathStat.isSymbolicLink() ||
      !rootPathStat.isDirectory() ||
      rootPathStat.ino !== rootFdStat.ino ||
      rootPathStat.dev !== rootFdStat.dev
    ) {
      return null;
    }
    const candidatePathStat = lstatSync(candidate);
    if (
      candidatePathStat.isSymbolicLink() ||
      !candidatePathStat.isFile() ||
      candidatePathStat.ino !== fdStat.ino ||
      candidatePathStat.dev !== fdStat.dev
    ) {
      return null;
    }
    const expectedReal = join(realpathSync(workspaceAbs), filename);
    const openedReal =
      process.platform === 'linux' ? realpathSync(`/proc/self/fd/${fd}`) : realpathSync(candidate);
    if (openedReal !== expectedReal) return null;
    const openedFd = fd;
    fd = null;
    return openedFd;
  } catch {
    return null;
  } finally {
    closeSafeFd(fd);
    closeSafeFd(rootFd);
  }
}

function closeSafeFd(fd: number | null): void {
  if (fd === null) return;
  try {
    closeSync(fd);
  } catch {
    // best-effort close of a safe probe descriptor
  }
}

interface SafeWorkspaceFileRead {
  /** Null when the regular file exists safely but could not be read (fail-closed). */
  readonly content: string | null;
}

function readSafeWorkspaceRegularFile(
  workspaceAbs: string,
  filename: string,
): SafeWorkspaceFileRead | null {
  const fd = openSafeWorkspaceRegularFile(workspaceAbs, filename);
  if (fd === null) return null;
  try {
    return { content: readFileSync(fd, 'utf8') };
  } catch {
    return { content: null };
  } finally {
    closeSafeFd(fd);
  }
}

function hasSafeRegularFile(workspaceAbs: string, filename: string): boolean {
  const fd = openSafeWorkspaceRegularFile(workspaceAbs, filename);
  if (fd === null) return false;
  closeSafeFd(fd);
  return true;
}

const NPM_INIT_PLACEHOLDER_TEST_RE =
  /^echo\s+["']?Error:\s*no test specified["']?\s*&&\s*exit\s+1$/i;

function isPlaceholderTestScript(script: string): boolean {
  return NPM_INIT_PLACEHOLDER_TEST_RE.test(script.trim());
}

/** Detects the Node project package manager from package.json declarations and lockfiles. */
export function detectWorkspaceToolchain(workspaceAbs: string): WorkspaceToolchain {
  if (!isSafeNonSymlinkDir(workspaceAbs)) {
    return {
      package_manager: null,
      package_manager_declared: false,
      language: 'unknown',
      has_test_script: false,
      has_build_script: false,
      lockfile: null,
    };
  }
  const pkgFile = readSafeWorkspaceRegularFile(workspaceAbs, 'package.json');
  if (!pkgFile) {
    return {
      package_manager: null,
      package_manager_declared: false,
      language: 'unknown',
      has_test_script: false,
      has_build_script: false,
      lockfile: null,
    };
  }
  let packageManagerField: string | undefined;
  let scripts: Record<string, unknown> = {};
  let validManifest = false;
  if (pkgFile.content !== null) {
    try {
      const parsed = JSON.parse(pkgFile.content) as {
        packageManager?: unknown;
        scripts?: unknown;
      };
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) validManifest = true;
      if (typeof parsed.packageManager === 'string') packageManagerField = parsed.packageManager;
      if (parsed.scripts && typeof parsed.scripts === 'object' && !Array.isArray(parsed.scripts)) {
        scripts = parsed.scripts as Record<string, unknown>;
      }
    } catch {
      validManifest = false;
    }
  }
  if (!validManifest) {
    return {
      package_manager: null,
      package_manager_declared: false,
      language: 'node',
      has_test_script: false,
      has_build_script: false,
      lockfile: null,
    };
  }
  const lockCandidates: Array<{ readonly file: string; readonly pm: WorkspacePackageManager }> = [
    { file: 'pnpm-lock.yaml', pm: 'pnpm' },
    { file: 'yarn.lock', pm: 'yarn' },
    { file: 'bun.lockb', pm: 'bun' },
    { file: 'bun.lock', pm: 'bun' },
    { file: 'package-lock.json', pm: 'npm' },
  ];
  const lock = lockCandidates.find((candidate) => hasSafeRegularFile(workspaceAbs, candidate.file));
  const fieldName = packageManagerField?.split('@')[0];
  let pm: WorkspacePackageManager | null;
  let declared = false;
  if (fieldName !== undefined) {
    if (NODE_MANAGERS.includes(fieldName as WorkspacePackageManager)) {
      pm = fieldName as WorkspacePackageManager;
      declared = true;
    } else {
      pm = null;
    }
  } else if (lock) {
    pm = lock.pm;
    declared = true;
  } else {
    // Script execution keeps the historical npm convenience fallback, but this is not a
    // declared ecosystem identity: package installation rejects it fail-closed (D15).
    pm = 'npm';
  }
  return {
    package_manager: pm,
    package_manager_declared: declared,
    language: 'node',
    has_test_script:
      typeof scripts['test'] === 'string' &&
      Boolean(String(scripts['test']).trim()) &&
      !isPlaceholderTestScript(String(scripts['test'])),
    has_build_script:
      typeof scripts['build'] === 'string' && Boolean(String(scripts['build']).trim()),
    lockfile: lock?.file ?? null,
  };
}

function packageScriptCommand(pm: WorkspacePackageManager, scriptName: string): string {
  switch (pm) {
    case 'pnpm':
      return `pnpm run --silent ${scriptName}`;
    case 'yarn':
      return `yarn run --silent ${scriptName}`;
    case 'bun':
      return `bun run ${scriptName}`;
    default:
      return `npm run --silent ${scriptName}`;
  }
}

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

const CHECK_ORDER: readonly DeclaredCheckName[] = ['test', 'typecheck', 'lint', 'build'];
const MAX_RECORDED_OUTPUT_CHARS = 4_000;
const MIN_CHECK_TIMEOUT_MS = 5_000;
const MAX_CHECK_TIMEOUT_MS = 180_000;
const DEFAULT_CHECK_TIMEOUT_MS = 45_000;
// Builds routinely take longer than test/typecheck/lint; give them an independent default
// aligned with `run_build`'s 120 s expectation (still bounded by the 5..180 s sandbox range).
const BUILD_CHECK_TIMEOUT_MS = 120_000;

function resolveCheckTimeoutMs(
  checkName: DeclaredCheckName,
  overrideMs: number | undefined,
): number {
  const base =
    overrideMs ?? (checkName === 'build' ? BUILD_CHECK_TIMEOUT_MS : DEFAULT_CHECK_TIMEOUT_MS);
  return Math.max(MIN_CHECK_TIMEOUT_MS, Math.min(base, MAX_CHECK_TIMEOUT_MS));
}

/**
 * Reads declared project checks from the workspace root `package.json` scripts.
 * Only canonical script names (`test`, `typecheck`, `lint`, `build`) are executed.
 */
export function findDeclaredWorkspaceChecks(workspaceAbs: string): DeclaredWorkspaceCheck[] {
  const pkgFile = readSafeWorkspaceRegularFile(workspaceAbs, 'package.json');
  if (!pkgFile || pkgFile.content === null) return [];
  let scripts: Record<string, unknown>;
  try {
    const parsed = JSON.parse(pkgFile.content) as { scripts?: unknown };
    if (!parsed.scripts || typeof parsed.scripts !== 'object' || Array.isArray(parsed.scripts)) {
      return [];
    }
    scripts = parsed.scripts as Record<string, unknown>;
  } catch {
    return [];
  }
  const checks: DeclaredWorkspaceCheck[] = [];
  const pm = detectWorkspaceToolchain(workspaceAbs).package_manager;
  if (!pm) return [];
  for (const name of CHECK_ORDER) {
    const script = scripts[name];
    if (typeof script !== 'string' || !script.trim()) continue;
    if (name === 'test' && isPlaceholderTestScript(script)) continue;
    checks.push({
      name,
      script: script.trim(),
      command: packageScriptCommand(pm, name),
      source: `package.json:${pm}`,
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
  readonly sandboxClient?: SandboxClientLike | undefined;
  readonly sandboxAvailable?: boolean | undefined;
  readonly sandboxImage?: string | undefined;
  readonly timeoutMsPerCheck?: number | undefined;
  readonly mode: 'hard' | 'advisory';
  readonly routineId?: string | undefined;
  readonly permissionMode?: 'auto' | 'ask' | undefined;
  readonly approvalId?: string | undefined;
  readonly impactSummary?: string | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}): Promise<AcceptanceResultRecord> {
  const recordedAt = new Date().toISOString();
  if (params.checks.length === 0) {
    return {
      mode: params.mode,
      passed: true,
      checks_run: 0,
      checks: [],
      note: 'No declared test/typecheck/lint/build scripts in package.json.',
      recorded_at: recordedAt,
    };
  }

  if (!params.sandboxClient || params.sandboxAvailable === false) {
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
  const results: AcceptanceCheckResult[] = [];
  prepareSandboxWorkspaceDir(params.dataDir, params.workspaceSubdir);
  let receipt: SandboxAuthorizationReceipt | undefined;
  const sandbox = params.sandboxClient;
  if (typeof sandbox.authorizeSandboxAction === 'function') {
    // One batch approval covers all project checks in this acceptance run. Approval-required
    // errors propagate to the caller so the run suspends cleanly instead of failing checks.
    receipt = sandbox.authorizeSandboxAction({
      run_id: params.runId,
      workspace_subdir: params.workspaceSubdir,
      use_case: 'worker_acceptance_check',
      ...(params.approvalId ? { approval_id: params.approvalId } : {}),
      ...(params.routineId ? { routine_id: params.routineId } : {}),
      ...(params.permissionMode ? { permission_mode: params.permissionMode } : {}),
      risk_tier: 'medium',
      impact_summary:
        params.impactSummary ??
        `运行 ${params.checks.length} 项项目检查：${params.checks.map((c) => c.name).join('、')}`,
      actor: 'worker:acceptance',
    });
  }
  for (const check of params.checks) {
    const startedAt = Date.now();
    const timeoutMs = resolveCheckTimeoutMs(check.name, params.timeoutMsPerCheck);
    try {
      const request = {
        job_id: `chk_${randomUUID().slice(0, 12)}`,
        run_id: params.runId,
        image,
        command: sandboxShellCommand(check.command),
        env_safe: { CI: '1' },
        timeout_ms: timeoutMs,
        ...(check.name === 'build'
          ? { sandbox_profile: 'build' as const }
          : { memory_mb: 512, cpus: 1, pids_limit: 64 }),
        workspace_subdir: params.workspaceSubdir,
      };
      const job =
        receipt && typeof sandbox.execJobWithReceipt === 'function'
          ? await sandbox.execJobWithReceipt(request, receipt, params.abortSignal)
          : await sandbox.execJob(
              request,
              {
                use_case: 'worker_acceptance_check',
                ...(params.approvalId ? { approval_id: params.approvalId } : {}),
                ...(params.routineId ? { routine_id: params.routineId } : {}),
                ...(params.permissionMode ? { permission_mode: params.permissionMode } : {}),
                risk_tier: 'medium',
                impact_summary: params.impactSummary ?? `运行项目检查：${check.name}`,
                actor: 'worker:acceptance',
              },
              params.abortSignal,
            );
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

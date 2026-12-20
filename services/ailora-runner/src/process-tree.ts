import {
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';

export interface KillProcessTreeOptions {
  readonly graceMs?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /** True when the child was launched through `spawnManagedProcess` on Windows. */
  readonly managedJob?: boolean | undefined;
}

export interface ManagedProcessOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly platform?: NodeJS.Platform | undefined;
}

const WINDOWS_JOB_COMMAND_ENV = 'AILORA_RUNNER_JOB_CMD';
const WINDOWS_JOB_ARGS_ENV = 'AILORA_RUNNER_JOB_ARGS';

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface WindowsProcessEntry {
  readonly pid: number;
  readonly parentPid: number;
}

function listWindowsProcesses(): WindowsProcessEntry[] {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 20_000 },
      );
      if (result.status !== 0 || typeof result.stdout !== 'string') continue;
      const out: WindowsProcessEntry[] = [];
      for (const line of result.stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (!match) continue;
        out.push({
          pid: Number.parseInt(match[1]!, 10),
          parentPid: Number.parseInt(match[2]!, 10),
        });
      }
      if (out.length > 0) return out;
    } catch {
      // Retry once: PowerShell can be delayed under heavy machine load.
    }
  }
  return [];
}

/**
 * Collects live descendants of `rootPid`, even when the original leader has already exited
 * (Windows keeps the original ParentProcessId on orphaned children). This is a best-effort
 * fallback for children launched outside the managed Windows Job Object.
 */
function collectWindowsTree(rootPid: number): number[] {
  const entries = listWindowsProcesses();
  if (entries.length === 0) return isProcessAlive(rootPid) ? [rootPid] : [];
  const childrenByParent = new Map<number, number[]>();
  for (const entry of entries) {
    const list = childrenByParent.get(entry.parentPid) ?? [];
    list.push(entry.pid);
    childrenByParent.set(entry.parentPid, list);
  }
  const ordered: number[] = [];
  const seen = new Set<number>();
  const queue: number[] = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    ordered.push(current);
    for (const child of childrenByParent.get(current) ?? []) {
      if (!seen.has(child)) queue.push(child);
    }
  }
  // Only include the root when it is actually alive; the parent may have exited while
  // grandchildren are still referenced via ParentProcessId.
  return ordered.filter((pid) => (pid === rootPid ? isProcessAlive(pid) : true));
}

const WINDOWS_JOB_WRAPPER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$source = @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class AiloraJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr GetCurrentProcess();

  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  private const int JobObjectExtendedLimitInformation = 9;
  private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

  public static IntPtr CreateKillOnCloseJob() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Exception("CreateJobObject failed");
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, buffer, false);
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buffer, (uint)size)) {
        throw new Exception("SetInformationJobObject failed");
      }
    } finally {
      Marshal.FreeHGlobal(buffer);
    }
    if (!AssignProcessToJobObject(job, GetCurrentProcess())) {
      throw new Exception("AssignProcessToJobObject failed");
    }
    return job;
  }

  private static string QuoteArgument(string arg) {
    if (arg.Length == 0) return "\"\"";
    bool needsQuotes = false;
    for (int i = 0; i < arg.Length; i++) {
      char c = arg[i];
      if (c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\"') {
        needsQuotes = true;
        break;
      }
    }
    if (!needsQuotes) return arg;
    var sb = new StringBuilder();
    sb.Append('"');
    for (int i = 0; i < arg.Length; i++) {
      int backslashes = 0;
      while (i < arg.Length && arg[i] == '\\') {
        backslashes++;
        i++;
      }
      if (i == arg.Length) {
        sb.Append('\\', backslashes * 2);
        break;
      }
      if (arg[i] == '\"') {
        sb.Append('\\', backslashes * 2 + 1);
        sb.Append('\"');
      } else {
        sb.Append('\\', backslashes);
        sb.Append(arg[i]);
      }
    }
    sb.Append('"');
    return sb.ToString();
  }

  public static int Run(string command, string[] args) {
    var psi = new ProcessStartInfo();
    psi.FileName = command;
    var parts = new string[args.Length];
    for (int i = 0; i < args.Length; i++) parts[i] = QuoteArgument(args[i]);
    psi.Arguments = string.Join(" ", parts);
    psi.UseShellExecute = false;
    using (Process child = Process.Start(psi)) {
      if (child == null) throw new Exception("Process.Start failed");
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
'@
Add-Type -TypeDefinition $source
$job = [AiloraJob]::CreateKillOnCloseJob()
$cmd = $env:AILORA_RUNNER_JOB_CMD
$argJson = $env:AILORA_RUNNER_JOB_ARGS
Remove-Item Env:\AILORA_RUNNER_JOB_CMD -ErrorAction SilentlyContinue
Remove-Item Env:\AILORA_RUNNER_JOB_ARGS -ErrorAction SilentlyContinue
$argList = @()
if ($argJson) {
  $parsed = ConvertFrom-Json -InputObject $argJson
  if ($null -ne $parsed) { $argList = [string[]]@($parsed) }
}
$code = [AiloraJob]::Run($cmd, $argList)
exit $code
`;

/**
 * Launches a child process inside an OS-managed containment group:
 * - Windows: a tiny PowerShell wrapper creates a Job Object with KILL_ON_JOB_CLOSE and assigns
 *   itself before spawning the real child. Every descendant inherits the job, so terminating the
 *   wrapper kills even detached grandchildren whose intermediate parent already exited (a live
 *   ParentProcessId chain no longer exists in that case, so taskkill/tree enumeration alone
 *   cannot find them).
 * - POSIX: spawns the child as a detached process-group leader.
 * The wrapper forwards stdin/stdout/stderr handles unchanged and strips its internal env vars
 * before launching the real child so no runner secrets or wrapper metadata leak.
 */
export function spawnManagedProcess(
  options: ManagedProcessOptions,
): ChildProcessWithoutNullStreams {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const wrappedEnv: Record<string, string> = {
      ...options.env,
      [WINDOWS_JOB_COMMAND_ENV]: options.command,
      [WINDOWS_JOB_ARGS_ENV]: JSON.stringify(options.args),
    };
    const encoded = Buffer.from(WINDOWS_JOB_WRAPPER_SCRIPT, 'utf16le').toString('base64');
    return spawn(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encoded,
      ],
      {
        cwd: options.cwd,
        env: wrappedEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: false,
      },
    );
  }
  return spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: { ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    detached: true,
  });
}

/**
 * Cross-platform process-tree termination:
 * - POSIX: signal the saved process group (`-pid`) even if the leader has already exited, so
 *   orphaned grandchildren are killed. SIGTERM then SIGKILL with a bounded grace.
 * - Windows managed job: terminating the wrapper closes the Job Object handle, which makes the
 *   OS kill every process in the job (including detached descendants). No enumeration needed.
 * - Windows plain child fallback: `taskkill /T /F` plus ParentProcessId tree enumeration.
 */
export async function killProcessTree(
  child: ChildProcess,
  options: KillProcessTreeOptions = {},
): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? 1200;
  if (platform === 'win32') {
    if (options.managedJob) {
      if (!isProcessAlive(pid)) return;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      const deadline = Date.now() + 2000;
      while (isProcessAlive(pid) && Date.now() < deadline) await delay(30);
      if (isProcessAlive(pid)) {
        try {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 10_000,
          });
        } catch {
          // Fall back to explicit tree enumeration below.
        }
        const tree = collectWindowsTree(pid);
        for (const target of [...tree].reverse()) {
          try {
            process.kill(target, 'SIGKILL');
          } catch {
            // Process already exited or access denied.
          }
        }
      }
      // Give the OS a brief moment to release the Job Object and terminate its processes.
      await delay(80);
      return;
    }
    if (isProcessAlive(pid)) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 10_000,
        });
      } catch {
        // Fall through to explicit tree enumeration below.
      }
    }
    const tree = collectWindowsTree(pid);
    for (const target of [...tree].reverse()) {
      try {
        process.kill(target, 'SIGKILL');
      } catch {
        // Process already exited or access denied.
      }
    }
    if (isProcessAlive(pid)) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 10_000,
        });
      } catch {
        // Fall back to direct kill below.
      }
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    return;
  }
  const signalGroup = (signal: NodeJS.Signals): void => {
    let delivered = false;
    try {
      process.kill(-pid, signal);
      delivered = true;
    } catch {
      // No process group (non-detached child); fall back to the leader only.
    }
    if (!delivered && isProcessAlive(pid)) {
      try {
        process.kill(pid, signal);
      } catch {
        // Already exited.
      }
    }
  };
  if (!isProcessGroupAlive(pid) && !isProcessAlive(pid)) return;
  signalGroup('SIGTERM');
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid) && !isProcessAlive(pid)) return;
    await delay(40);
  }
  signalGroup('SIGKILL');
  // Give the OS a brief moment to reap the group.
  for (let i = 0; i < 12; i += 1) {
    if (!isProcessGroupAlive(pid) && !isProcessAlive(pid)) return;
    await delay(30);
  }
}

export function processIsAlive(pid: number): boolean {
  return isProcessAlive(pid);
}

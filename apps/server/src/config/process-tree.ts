import { execFile, type ChildProcess } from 'node:child_process';

/**
 * Terminates a child process and its descendant process tree cleanly across Windows and POSIX
 * (ADR-0115 unified server helper).
 *
 * - On Windows: runs `taskkill /PID <pid> /T /F` (hidden console) plus `child.kill()`.
 * - On POSIX: signals the process group (`-pid`, falling back to `child.kill`) with `SIGTERM`,
 *   escalating to `SIGKILL` after `hardKillAfterMs` (default 500 ms) unless the child exits first.
 */
export function killProcessTree(
  child: ChildProcess | null | undefined,
  options: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly hardKillAfterMs?: number | undefined;
  } = {},
): void {
  if (!child) return;
  const pid = child.pid;
  const platform = options.platform ?? process.platform;
  const hardKillAfterMs = Math.max(50, options.hardKillAfterMs ?? 500);

  if (platform === 'win32') {
    if (pid) {
      try {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
          // best-effort tree cleanup
        });
      } catch {
        // ignore
      }
    }
    try {
      child.kill('SIGTERM');
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  } else if (pid) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  // Note: Node.js sets `child.killed = true` synchronously when SIGTERM is sent, so check
  // `exitCode === null && signalCode === null` rather than `!child.killed`.
  if (child.exitCode === null && child.signalCode === null) {
    const hardTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (pid && platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGKILL');
          return;
        } catch {
          // fall through to direct child kill
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }, hardKillAfterMs);
    hardTimer.unref?.();
    child.once?.('exit', () => clearTimeout(hardTimer));
  }
}

/**
 * Waits for a child process to exit/close, resolving after `timeoutMs` even if the child stalls.
 */
export function waitForChildExit(
  child: ChildProcess | null | undefined,
  timeoutMs = 1_500,
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolveExit) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', finish);
      child.off('close', finish);
      resolveExit();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once('exit', finish);
    child.once('close', finish);
  });
}

/**
 * Sends a tree-wide termination signal and awaits child exit up to `timeoutMs`.
 */
export async function terminateChildProcessTree(
  child: ChildProcess | null | undefined,
  options: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly timeoutMs?: number | undefined;
    readonly hardKillAfterMs?: number | undefined;
  } = {},
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const wait = waitForChildExit(child, options.timeoutMs ?? 2_000);
  killProcessTree(child, {
    platform: options.platform,
    hardKillAfterMs: options.hardKillAfterMs,
  });
  await wait;
}

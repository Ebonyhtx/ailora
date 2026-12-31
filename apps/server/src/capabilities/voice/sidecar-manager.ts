import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  AiloraError,
  VOICE_MAX_PCM_FRAME_BYTES,
  VOICE_MAX_UTTERANCE_SECONDS,
  VOICE_SAMPLE_RATE,
  type VoiceErrorCode,
} from '@ailora/protocol';
import { buildWorkerChildEnv } from '../../config/child-env.js';
import { killProcessTree } from '../../config/process-tree.js';

const STARTUP_TIMEOUT_MS = 30_000;
const SESSION_START_TIMEOUT_MS = 10_000;
const STDERR_RING_LIMIT = 4_096;
const PROBE_TTL_MS = 30_000;
const MAX_STDIN_BUFFER_BYTES = 2 * 1024 * 1024;

export interface VoiceRuntimeProbe {
  readonly pythonAvailable: boolean;
  readonly sherpaAvailable: boolean;
  readonly pythonBin: string | null;
  readonly customSidecarConfigured: boolean;
  readonly detail: string | null;
}

export interface VoiceSidecarSessionCallbacks {
  readonly onReady?: (info: { readonly pass1: boolean; readonly pass2: boolean }) => void;
  readonly onVad?: (speaking: boolean) => void;
  readonly onPartial?: (utteranceId: string, text: string) => void;
  readonly onFinal?: (utteranceId: string, text: string) => void;
  readonly onEnded?: (reason: 'stopped' | 'cancelled' | 'timeout' | 'idle') => void;
  readonly onError?: (code: VoiceErrorCode, message: string, recoverable: boolean) => void;
}

/**
 * Transport-agnostic streaming ASR session handle (ADR-0095).
 * `/ws/voice` adapts browser WebSocket audio to this interface; future real-time voice calls
 * (e.g. LiveKit audio tracks) plug into the exact same session boundary.
 */
export interface VoiceAsrSession {
  readonly sessionId: string;
  pushPcm16(chunk: Buffer): void;
  stop(): void;
  cancel(): void;
}

export type VoiceProbeExecFn = (
  bin: string,
  args: readonly string[],
) => Promise<{ readonly ok: boolean; readonly stdout: string }>;

export interface VoiceSidecarManagerOptions {
  readonly modelsDir: string;
  readonly maxSessions: number;
  readonly getIdleUnloadMs: () => number;
  readonly pythonBin?: string | undefined;
  readonly customSidecarCmd?: string | undefined;
  readonly customSidecarArgs?: readonly string[] | undefined;
  readonly sidecarScriptPath?: string | undefined;
  readonly probeRuntimeOverride?: (() => VoiceRuntimeProbe) | undefined;
  readonly probeExecOverride?: VoiceProbeExecFn | undefined;
  readonly onLifecycleChange?: (() => void) | undefined;
}

function defaultSidecarScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Handles packaged dist/scripts, monorepo dist/capabilities/voice, and src layouts cleanly.
  const candidates = [
    resolve(here, '../../scripts/voice-sidecar.py'),
    resolve(here, '../../../scripts/voice-sidecar.py'),
    resolve(here, '../../../../scripts/voice-sidecar.py'),
    resolve(process.cwd(), 'apps/server/scripts/voice-sidecar.py'),
    resolve(process.cwd(), 'scripts/voice-sidecar.py'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

function execFileProbe(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  return new Promise((resolveProbe) => {
    execFile(
      bin,
      [...args],
      { env, timeout: timeoutMs, encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolveProbe({ ok: false, stdout: '' });
          return;
        }
        resolveProbe({ ok: true, stdout: typeof stdout === 'string' ? stdout : '' });
      },
    );
  });
}

/**
 * Detects Windows Store App Execution Alias fake stubs (`...\Microsoft\WindowsApps\...`) so
 * local Python probing never triggers a Microsoft Store popup or treats a stub as real Python.
 */
export function isWindowsStoreAppAliasPath(candidatePath: string): boolean {
  const normalized = candidatePath.trim().replaceAll('/', '\\').toLowerCase();
  return normalized.includes('\\microsoft\\windowsapps\\');
}

function isPyLauncherBin(bin: string): boolean {
  const base = bin.trim().replaceAll('\\', '/').split('/').pop()?.toLowerCase() ?? '';
  return base === 'py' || base === 'py.exe';
}

export async function resolveWindowsPythonCandidates(
  bin: string,
  env: NodeJS.ProcessEnv,
  options?: {
    readonly runWhere?:
      ((command: string) => Promise<{ readonly ok: boolean; readonly stdout: string }>) | undefined;
    readonly pathExists?: ((candidatePath: string) => boolean) | undefined;
  },
): Promise<readonly string[]> {
  const trimmed = bin.trim();
  if (!trimmed) return [];
  const checkExists = options?.pathExists ?? existsSync;
  // Explicit path (venv or user-configured path): reject WindowsApps stubs immediately.
  if (trimmed.includes('\\') || trimmed.includes('/') || trimmed.includes(':')) {
    return isWindowsStoreAppAliasPath(trimmed) ? [] : [trimmed];
  }

  const resolved: string[] = [];
  const seen = new Set<string>();
  let sawWindowsStoreAlias = false;
  const addCandidate = (rawPath: string): void => {
    const clean = rawPath.trim().replace(/^"+|"+$/g, '');
    if (!clean) return;
    if (isWindowsStoreAppAliasPath(clean)) {
      sawWindowsStoreAlias = true;
      return;
    }
    const key = clean.replaceAll('/', '\\').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    resolved.push(clean);
  };

  // Scan PATH directly first so Windows Store App Execution Alias entries are skipped without spawning.
  const rawPath = env['PATH'] ?? env['Path'] ?? '';
  const hasExt = /\.[a-z0-9]+$/i.test(trimmed);
  const exts = hasExt ? [''] : ['.exe', '.cmd', '.bat'];
  for (const rawDir of rawPath.split(';')) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '');
    if (!dir) continue;
    for (const ext of exts) {
      const fullPath = join(dir, `${trimmed}${ext}`);
      if (isWindowsStoreAppAliasPath(fullPath)) {
        if (checkExists(fullPath)) {
          sawWindowsStoreAlias = true;
        }
        continue;
      }
      if (checkExists(fullPath)) {
        addCandidate(fullPath);
        break;
      }
    }
  }

  if (options?.runWhere) {
    const whereRes = await options.runWhere(trimmed);
    if (whereRes.ok && whereRes.stdout.trim()) {
      for (const line of whereRes.stdout.split(/\r?\n/)) {
        addCandidate(line);
      }
    }
  }

  if (resolved.length > 0) return resolved;
  // Never fall back to spawning a bare command when only a Windows Store stub exists or where found nothing.
  if (sawWindowsStoreAlias || options?.runWhere) return [];
  return [];
}

export interface ProbePythonAndSherpaOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly runWhere?:
    ((command: string) => Promise<{ readonly ok: boolean; readonly stdout: string }>) | undefined;
  readonly pathExists?: ((candidatePath: string) => boolean) | undefined;
}

export async function probePythonAndSherpaAsync(
  explicitPython?: string,
  execOverride?: VoiceProbeExecFn,
  modelsDir?: string,
  probeOptions?: ProbePythonAndSherpaOptions,
): Promise<VoiceRuntimeProbe> {
  const platform = probeOptions?.platform ?? process.platform;
  const env = {
    ...(probeOptions?.env ?? buildWorkerChildEnv()),
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
  const checkExists = probeOptions?.pathExists ?? existsSync;
  const venvCandidates: string[] = [];
  if (!explicitPython && modelsDir) {
    const voiceRoot = dirname(modelsDir);
    const venvBin =
      platform === 'win32'
        ? resolve(voiceRoot, 'venv', 'Scripts', 'python.exe')
        : resolve(voiceRoot, 'venv', 'bin', 'python');
    if (checkExists(venvBin)) {
      venvCandidates.push(venvBin);
    }
  }
  const rawCandidates = explicitPython
    ? [explicitPython]
    : [...venvCandidates, ...(platform === 'win32' ? ['python', 'py'] : ['python3', 'python'])];

  const runProbe = (bin: string, args: readonly string[], timeoutMs: number) =>
    execOverride ? execOverride(bin, args) : execFileProbe(bin, args, env, timeoutMs);

  const candidates: string[] = [];
  if (platform === 'win32') {
    // Resolve bare Windows commands through PATH/where before spawning so Microsoft Store
    // App Execution Alias stubs under `\Microsoft\WindowsApps\` are skipped without triggering popups.
    // When a test supplies `execOverride` without custom Windows PATH/where resolution, keep bare
    // command names working while still filtering any explicit WindowsApps stub paths.
    const shouldResolveWindowsPaths =
      !execOverride ||
      probeOptions?.env !== undefined ||
      probeOptions?.runWhere !== undefined ||
      probeOptions?.pathExists !== undefined;
    const whereRunner =
      probeOptions?.runWhere ??
      (!execOverride ? (cmd: string) => execFileProbe('where', [cmd], env, 3_000) : undefined);
    const seenWin = new Set<string>();
    for (const rawBin of rawCandidates) {
      if (isWindowsStoreAppAliasPath(rawBin)) continue;
      if (!shouldResolveWindowsPaths) {
        candidates.push(rawBin);
        continue;
      }
      const resolvedBins = await resolveWindowsPythonCandidates(rawBin, env, {
        ...(whereRunner ? { runWhere: whereRunner } : {}),
        ...(probeOptions?.pathExists ? { pathExists: probeOptions.pathExists } : {}),
      });
      for (const resolvedBin of resolvedBins) {
        const key = resolvedBin.replaceAll('/', '\\').toLowerCase();
        if (seenWin.has(key)) continue;
        seenWin.add(key);
        candidates.push(resolvedBin);
      }
    }
  } else {
    candidates.push(...rawCandidates);
  }

  let firstPythonWithoutSherpa: string | null = null;
  for (const bin of candidates) {
    const pyLauncher = isPyLauncherBin(bin);
    const args = pyLauncher
      ? ['-3', '-c', 'import sherpa_onnx; print("ok")']
      : ['-c', 'import sherpa_onnx; print("ok")'];
    const versionArgs = pyLauncher ? ['-3', '--version'] : ['--version'];
    const ver = await runProbe(bin, versionArgs, 4_000);
    if (!ver.ok) continue;
    const sherpa = await runProbe(bin, args, 6_000);
    if (sherpa.ok && sherpa.stdout.includes('ok')) {
      return {
        pythonAvailable: true,
        sherpaAvailable: true,
        pythonBin: bin,
        customSidecarConfigured: false,
        detail: null,
      };
    }
    firstPythonWithoutSherpa ??= bin;
  }
  if (firstPythonWithoutSherpa) {
    return {
      pythonAvailable: true,
      sherpaAvailable: false,
      pythonBin: firstPythonWithoutSherpa,
      customSidecarConfigured: false,
      detail:
        'Install sherpa-onnx in Python (`pip install sherpa-onnx`) to run local voice recognition.',
    };
  }
  return {
    pythonAvailable: false,
    sherpaAvailable: false,
    pythonBin: null,
    customSidecarConfigured: false,
    detail:
      'Python 3 + sherpa-onnx not found on host; configure Python or AILORA_VOICE_SIDECAR_CMD.',
  };
}

interface ActiveSessionState {
  readonly internalId: string;
  readonly clientSessionId: string;
  readonly callbacks: VoiceSidecarSessionCallbacks;
  bytesReceived: number;
  stopping: boolean;
  closed: boolean;
  readyResolve?: ((info: { readonly pass1: boolean; readonly pass2: boolean }) => void) | undefined;
  readyReject?: ((err: Error) => void) | undefined;
}

/**
 * Supervises the local voice ASR sidecar child process over stdin/stdout NDJSON (ADR-0095).
 * Features: single-flight spawn, `buildWorkerChildEnv()` isolation, bounded concurrent sessions,
 * per-frame & per-utterance byte limits, idle auto-unload timer, and clean crash recovery.
 */
export class VoiceSidecarManager {
  private child: ChildProcess | null = null;
  private rl: ReadlineInterface | null = null;
  private startingPromise: Promise<void> | null = null;
  private readyInfo: { pass1: boolean; pass2: boolean; vad: boolean } | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stderrTail = '';
  private disposed = false;
  private cachedProbe: { readonly value: VoiceRuntimeProbe; readonly at: number } | null = null;
  private probeInFlight: Promise<VoiceRuntimeProbe> | null = null;
  private pendingOpens = 0;
  private readonly sessions = new Map<string, ActiveSessionState>();
  private readonly maxUtteranceBytes = VOICE_MAX_UTTERANCE_SECONDS * VOICE_SAMPLE_RATE * 2;

  constructor(private readonly options: VoiceSidecarManagerOptions) {}

  private static sameProbe(a: VoiceRuntimeProbe, b: VoiceRuntimeProbe): boolean {
    return (
      a.pythonAvailable === b.pythonAvailable &&
      a.sherpaAvailable === b.sherpaAvailable &&
      a.pythonBin === b.pythonBin &&
      a.customSidecarConfigured === b.customSidecarConfigured &&
      a.detail === b.detail
    );
  }

  /**
   * Non-blocking probe read for synchronous status endpoints (never blocks the Node event loop).
   * Kicks off a single-flight async probe refresh when empty or stale.
   */
  getCachedProbe(): VoiceRuntimeProbe {
    if (this.options.probeRuntimeOverride) {
      return this.options.probeRuntimeOverride();
    }
    if (this.options.customSidecarCmd) {
      return {
        pythonAvailable: true,
        sherpaAvailable: true,
        pythonBin: null,
        customSidecarConfigured: true,
        detail: null,
      };
    }
    const now = Date.now();
    if (this.cachedProbe) {
      if (now - this.cachedProbe.at >= PROBE_TTL_MS && !this.disposed) {
        void this.probeRuntimeAsync(true);
      }
      return this.cachedProbe.value;
    }
    if (!this.disposed) {
      void this.probeRuntimeAsync(false);
    }
    return {
      pythonAvailable: false,
      sherpaAvailable: false,
      pythonBin: null,
      customSidecarConfigured: false,
      detail: 'Checking local Python + sherpa-onnx runtime...',
    };
  }

  /** Async, single-flight runtime probe used before starting the sidecar or opening a session. */
  async probeRuntimeAsync(force = false): Promise<VoiceRuntimeProbe> {
    if (this.options.probeRuntimeOverride) {
      return this.options.probeRuntimeOverride();
    }
    if (this.options.customSidecarCmd) {
      return {
        pythonAvailable: true,
        sherpaAvailable: true,
        pythonBin: null,
        customSidecarConfigured: true,
        detail: null,
      };
    }
    const now = Date.now();
    if (!force && this.cachedProbe && now - this.cachedProbe.at < PROBE_TTL_MS) {
      return this.cachedProbe.value;
    }
    if (this.probeInFlight) {
      return this.probeInFlight;
    }
    const run = probePythonAndSherpaAsync(
      this.options.pythonBin,
      this.options.probeExecOverride,
      this.options.modelsDir,
    )
      .then((value) => {
        const prev = this.cachedProbe?.value ?? null;
        this.cachedProbe = { value, at: Date.now() };
        if (!this.disposed && (!prev || !VoiceSidecarManager.sameProbe(prev, value))) {
          this.options.onLifecycleChange?.();
        }
        return value;
      })
      .finally(() => {
        if (this.probeInFlight === run) {
          this.probeInFlight = null;
        }
      });
    this.probeInFlight = run;
    return run;
  }

  isAlive(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  areModelsLoaded(): boolean {
    return this.isAlive() && this.readyInfo !== null;
  }

  get activeSessionCount(): number {
    return this.sessions.size + this.pendingOpens;
  }

  get maxSessions(): number {
    return this.options.maxSessions;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer();
    if (!this.isAlive() || this.sessions.size > 0 || this.pendingOpens > 0 || this.disposed) return;
    const delayMs = Math.max(1_000, this.options.getIdleUnloadMs());
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.sessions.size === 0 && this.pendingOpens === 0) {
        void this.unload();
      }
    }, delayMs);
    this.idleTimer.unref?.();
  }

  /** Re-arms idle timer after `idle_unload_minutes` config change when sidecar is warm & idle. */
  refreshIdleTimer(): void {
    if (this.isAlive() && this.sessions.size === 0 && this.pendingOpens === 0) {
      this.scheduleIdleUnload();
    }
  }

  private sendCmd(payload: Record<string, unknown>): void {
    if (
      !this.child ||
      !this.child.stdin ||
      this.child.stdin.destroyed ||
      !this.child.stdin.writable
    ) {
      throw new AiloraError('ERR_INTERNAL', 'Voice sidecar stdin is not writable');
    }
    if (this.child.stdin.writableLength > MAX_STDIN_BUFFER_BYTES) {
      throw new AiloraError('ERR_INTERNAL', 'Voice sidecar stdin backpressure limit exceeded');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new AiloraError('ERR_INTERNAL', 'Voice sidecar manager has shut down');
    }
    if (this.isAlive() && this.readyInfo) {
      this.clearIdleTimer();
      return;
    }
    if (this.startingPromise) {
      await this.startingPromise;
      if (this.disposed || !this.isAlive() || !this.readyInfo) {
        throw new AiloraError('ERR_INTERNAL', 'Local voice sidecar did not remain ready');
      }
      this.clearIdleTimer();
      return;
    }
    const probe = await this.probeRuntimeAsync();
    if (!probe.customSidecarConfigured && (!probe.pythonAvailable || !probe.sherpaAvailable)) {
      throw new AiloraError(
        'ERR_INTERNAL',
        probe.detail ?? 'Local voice sidecar runtime is unavailable',
      );
    }

    const startPromise = this.spawnSidecar(probe);
    this.startingPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.startingPromise === startPromise) {
        this.startingPromise = null;
      }
    }
  }

  private async spawnSidecar(probe: VoiceRuntimeProbe): Promise<void> {
    this.clearIdleTimer();
    this.stderrTail = '';
    this.readyInfo = null;

    let command: string;
    let args: string[];
    if (this.options.customSidecarCmd) {
      command = this.options.customSidecarCmd;
      args = [...(this.options.customSidecarArgs ?? []), this.options.modelsDir];
    } else {
      const scriptPath = this.options.sidecarScriptPath ?? defaultSidecarScriptPath();
      if (!existsSync(scriptPath)) {
        throw new AiloraError('ERR_INTERNAL', `Voice sidecar script missing: ${scriptPath}`);
      }
      const pyBin = probe.pythonBin ?? 'python3';
      command = pyBin;
      args = isPyLauncherBin(pyBin)
        ? ['-3', scriptPath, this.options.modelsDir]
        : [scriptPath, this.options.modelsDir];
    }

    const env = {
      ...buildWorkerChildEnv(),
      PYTHONUNBUFFERED: '1',
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      AILORA_VOICE_MODELS_DIR: this.options.modelsDir,
    };

    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      windowsHide: true,
    });
    this.child = child;
    // Prevent unhandled EPIPE error events from crashing the host when the sidecar exits mid-write.
    child.stdin?.on('error', () => undefined);

    child.stderr?.on('data', (chunk: Buffer) => {
      const next = this.stderrTail + chunk.toString('utf8');
      this.stderrTail = next.slice(-STDERR_RING_LIMIT);
    });

    await new Promise<void>((resolveStart, rejectStart) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.forceKillChild(child);
        rejectStart(new AiloraError('ERR_INTERNAL', 'Local voice sidecar startup timed out'));
      }, STARTUP_TIMEOUT_MS);
      timer.unref?.();

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectStart(err);
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveStart();
      };

      const rl = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      this.rl = rl;

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const ev = String(msg['event'] ?? '');
        if (ev === 'ready') {
          this.readyInfo = {
            pass1: msg['pass1'] === true,
            pass2: msg['pass2'] === true,
            vad: msg['vad'] === true,
          };
          this.options.onLifecycleChange?.();
          finishResolve();
          return;
        }
        if (ev === 'fatal') {
          const message = String(msg['message'] ?? 'Voice sidecar failed to start');
          finishReject(new AiloraError('ERR_INTERNAL', message));
          return;
        }
        this.handleSidecarEvent(msg);
      });

      child.once('error', (err) => {
        finishReject(
          new AiloraError('ERR_INTERNAL', `Failed to spawn voice sidecar: ${err.message}`),
        );
        this.handleChildExit(child, `Voice sidecar spawn error: ${err.message}`);
      });

      child.once('exit', (code, signal) => {
        const detail = this.stderrTail.trim();
        const reason = `Voice sidecar exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail ? `: ${detail.slice(-240)}` : ''}`;
        finishReject(new AiloraError('ERR_INTERNAL', reason));
        this.handleChildExit(child, reason);
      });
    });
  }

  private handleSidecarEvent(msg: Record<string, unknown>): void {
    const ev = String(msg['event'] ?? '');
    const internalId = typeof msg['session_id'] === 'string' ? msg['session_id'] : '';
    const session = internalId ? this.sessions.get(internalId) : undefined;
    if (!session || session.closed) return;

    const mapUtteranceId = (raw: unknown): string => {
      if (typeof raw !== 'string' || !raw) {
        return `${session.clientSessionId}:u1`;
      }
      const prefix = `${session.internalId}:`;
      return raw.startsWith(prefix)
        ? `${session.clientSessionId}:${raw.slice(prefix.length)}`
        : raw;
    };

    if (ev === 'session.ready') {
      const info = { pass1: msg['pass1'] === true, pass2: msg['pass2'] === true };
      session.readyResolve?.(info);
      session.readyResolve = undefined;
      session.readyReject = undefined;
      session.callbacks.onReady?.(info);
      return;
    }
    if (ev === 'vad') {
      session.callbacks.onVad?.(msg['speaking'] === true);
      return;
    }
    if (ev === 'partial') {
      const utteranceId = mapUtteranceId(msg['utterance_id']);
      const text = String(msg['text'] ?? '');
      session.callbacks.onPartial?.(utteranceId, text);
      return;
    }
    if (ev === 'final') {
      const utteranceId = mapUtteranceId(msg['utterance_id']);
      const text = String(msg['text'] ?? '');
      session.callbacks.onFinal?.(utteranceId, text);
      return;
    }
    if (ev === 'session.ended') {
      const rawReason = String(msg['reason'] ?? 'stopped');
      const reason =
        rawReason === 'cancelled' || rawReason === 'timeout' || rawReason === 'idle'
          ? rawReason
          : 'stopped';
      session.closed = true;
      this.sessions.delete(internalId);
      session.callbacks.onEnded?.(reason);
      this.scheduleIdleUnload();
      this.options.onLifecycleChange?.();
      return;
    }
    if (ev === 'error') {
      const errMsg = String(msg['message'] ?? 'Voice recognition error');
      session.readyReject?.(new AiloraError('ERR_INTERNAL', errMsg));
      session.readyResolve = undefined;
      session.readyReject = undefined;
      session.callbacks.onError?.('VOICE_SIDECAR_ERROR', errMsg, true);
    }
  }

  private handleChildExit(child: ChildProcess, reason: string): void {
    if (this.child !== child) return;
    this.child = null;
    this.readyInfo = null;
    this.clearIdleTimer();
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    this.rl = null;
    const active = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of active) {
      if (session.closed) continue;
      session.closed = true;
      session.readyReject?.(new AiloraError('ERR_INTERNAL', reason));
      session.callbacks.onError?.('VOICE_SIDECAR_ERROR', reason, true);
      session.callbacks.onEnded?.('stopped');
    }
    this.options.onLifecycleChange?.();
  }

  private forceKillChild(child: ChildProcess): void {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    // Escalate to SIGKILL if a Python/ONNX inference thread ignores SIGTERM (ADR-0111 / ADR-0115).
    killProcessTree(child, { hardKillAfterMs: 1_500 });
  }

  async openSession(input: {
    readonly sessionId: string;
    readonly lang?: string | undefined;
    readonly hotwords?: readonly string[] | undefined;
    readonly callbacks: VoiceSidecarSessionCallbacks;
  }): Promise<VoiceAsrSession> {
    if (this.disposed) {
      throw new AiloraError('ERR_INTERNAL', 'Voice sidecar manager has shut down');
    }
    if (this.sessions.size + this.pendingOpens >= this.options.maxSessions) {
      throw new AiloraError(
        'ERR_RATE_LIMITED',
        'Local voice recognizer is busy with another active session',
        { details: { voice_code: 'VOICE_BUSY' } },
      );
    }

    // Reserve a session slot synchronously BEFORE awaiting sidecar startup (prevents TOCTOU burst).
    this.pendingOpens += 1;
    let state: ActiveSessionState;
    try {
      await this.ensureStarted();
      if (this.disposed || !this.isAlive() || !this.readyInfo) {
        throw new AiloraError('ERR_INTERNAL', 'Local voice sidecar is not ready');
      }
      this.clearIdleTimer();

      const internalId = randomUUID();
      state = {
        internalId,
        clientSessionId: input.sessionId,
        callbacks: input.callbacks,
        bytesReceived: 0,
        stopping: false,
        closed: false,
      };
      this.sessions.set(internalId, state);
    } finally {
      this.pendingOpens = Math.max(0, this.pendingOpens - 1);
    }
    this.options.onLifecycleChange?.();

    const readyPromise = new Promise<{ readonly pass1: boolean; readonly pass2: boolean }>(
      (res, rej) => {
        const timer = setTimeout(() => {
          rej(new AiloraError('ERR_INTERNAL', 'Voice session start timed out'));
        }, SESSION_START_TIMEOUT_MS);
        timer.unref?.();
        state.readyResolve = (info) => {
          clearTimeout(timer);
          res(info);
        };
        state.readyReject = (err) => {
          clearTimeout(timer);
          rej(err);
        };
      },
    );

    try {
      this.sendCmd({
        cmd: 'session.start',
        session_id: state.internalId,
        lang: input.lang ?? 'auto',
        hotwords: [...(input.hotwords ?? [])],
      });
      await readyPromise;
    } catch (err) {
      state.closed = true;
      this.sessions.delete(state.internalId);
      this.scheduleIdleUnload();
      this.options.onLifecycleChange?.();
      throw err;
    }

    return {
      sessionId: input.sessionId,
      pushPcm16: (chunk: Buffer) => {
        if (state.closed || state.stopping) return;
        if (chunk.byteLength === 0) return;
        if (chunk.byteLength > VOICE_MAX_PCM_FRAME_BYTES) {
          state.callbacks.onError?.(
            'VOICE_FRAME_TOO_LARGE',
            `Audio frame exceeds ${VOICE_MAX_PCM_FRAME_BYTES} bytes`,
            true,
          );
          return;
        }
        state.bytesReceived += chunk.byteLength;
        if (state.bytesReceived > this.maxUtteranceBytes) {
          state.stopping = true;
          state.callbacks.onError?.(
            'VOICE_DURATION_LIMIT',
            `Maximum dictation duration (${VOICE_MAX_UTTERANCE_SECONDS}s) reached`,
            true,
          );
          try {
            this.sendCmd({ cmd: 'session.stop', session_id: state.internalId });
          } catch {
            // ignore
          }
          return;
        }
        try {
          this.sendCmd({
            cmd: 'audio.chunk',
            session_id: state.internalId,
            pcm_b64: chunk.toString('base64'),
          });
        } catch (err) {
          state.callbacks.onError?.(
            'VOICE_SIDECAR_ERROR',
            err instanceof Error ? err.message : 'Failed to stream audio chunk',
            true,
          );
        }
      },
      stop: () => {
        if (state.closed || state.stopping) return;
        state.stopping = true;
        try {
          this.sendCmd({ cmd: 'session.stop', session_id: state.internalId });
        } catch {
          state.closed = true;
          this.sessions.delete(state.internalId);
          state.callbacks.onEnded?.('stopped');
          this.scheduleIdleUnload();
          this.options.onLifecycleChange?.();
        }
      },
      cancel: () => {
        if (state.closed) return;
        state.closed = true;
        state.stopping = true;
        this.sessions.delete(state.internalId);
        try {
          this.sendCmd({ cmd: 'session.cancel', session_id: state.internalId });
        } catch {
          // ignore
        }
        state.callbacks.onEnded?.('cancelled');
        this.scheduleIdleUnload();
        this.options.onLifecycleChange?.();
      },
    };
  }

  /** Stops the local sidecar process cleanly so idle RAM drops back to 0 MB. */
  async unload(): Promise<boolean> {
    this.clearIdleTimer();
    const child = this.child;
    if (!child) return false;
    try {
      this.sendCmd({ cmd: 'shutdown' });
    } catch {
      // fall through to kill
    }
    await new Promise<void>((resolveExit) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolveExit();
      };
      let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
      const termTimer = setTimeout(() => {
        this.forceKillChild(child);
        hardKillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          finish();
        }, 1_500);
        hardKillTimer.unref?.();
      }, 1_500);
      termTimer.unref?.();
      child.once('exit', () => {
        clearTimeout(termTimer);
        if (hardKillTimer) clearTimeout(hardKillTimer);
        finish();
      });
    });
    return true;
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    await this.unload();
  }
}

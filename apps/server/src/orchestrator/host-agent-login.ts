import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  AiloraError,
  HostAgentLoginSessionSchema,
  type HostAgentCredentialEnvVar,
  type HostAgentLoginMode,
  type HostAgentLoginSession,
} from '@ailora/protocol';
import { buildWorkerChildEnv } from '../config/child-env.js';
import { resolveHostExecutableOnPath, stripAnsiAndControlChars } from './host-agent-detect.js';
import {
  buildHostAgentPathEnv,
  findKnownExternalAgentSpec,
  hostAgentVaultHandle,
  terminateChildProcessTree,
  type HostAgentVaultCredentialsPort,
} from './host-agent-paths.js';

const LOGIN_SESSION_TTL_MS = 10 * 60 * 1000;
const INITIAL_DISCOVERY_WAIT_MS = 3500;
const SUBMIT_COMPLETION_WAIT_MS = 12_000;
const API_KEY_STDIN_TIMEOUT_MS = 15_000;

export interface HostAgentLoginSpawnInput {
  readonly agentId: string;
  readonly mode: HostAgentLoginMode;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface HostAgentLoginManagerOptions {
  readonly dataDir: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly sessionTtlMs?: number | undefined;
  readonly initialWaitMs?: number | undefined;
  readonly vaultCredentials?: HostAgentVaultCredentialsPort | undefined;
  readonly onCompleted?: ((agentId: string) => void) | undefined;
  readonly spawnLogin?: ((input: HostAgentLoginSpawnInput) => ChildProcess) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

interface InternalLoginSession {
  sessionId: string;
  agentId: string;
  mode: HostAgentLoginMode;
  status: HostAgentLoginSession['status'];
  authUrl: string | null;
  userCode: string | null;
  message: string | null;
  startedAt: string;
  finishedAt: string | null;
  expiresAt: string;
  expectedCallbackPort: number | null;
  expectedCallbackPath: string | null;
  expectedCallbackState: string | null;
  child: ChildProcess | null;
  ttlTimer: NodeJS.Timeout | null;
  detachListeners: (() => void) | null;
  outputBuffer: string;
  discoveryWaiters: Array<() => void>;
  exitWaiters: Array<() => void>;
}

function toPublicSession(session: InternalLoginSession): HostAgentLoginSession {
  return HostAgentLoginSessionSchema.parse({
    session_id: session.sessionId,
    agent_id: session.agentId,
    mode: session.mode,
    status: session.status,
    auth_url: session.authUrl,
    user_code: session.userCode,
    message: session.message,
    started_at: session.startedAt,
    finished_at: session.finishedAt,
    expires_at: session.expiresAt,
  });
}

function extractAllHttpsUrls(text: string, requireTerminator = true): string[] {
  const re = requireTerminator
    ? /https:\/\/[^\s"'<>)\]]+(?=[\s"'<>)\]])/g
    : /https:\/\/[^\s"'<>)\]]+/g;
  const matches = text.match(re);
  if (!matches) return [];
  const out: string[] = [];
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;:!?]+$/, '');
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' && parsed.hostname) {
        out.push(parsed.toString());
      }
    } catch {
      // keep scanning
    }
  }
  return out;
}

const LIKELY_OAUTH_URL_RE =
  /(?:accounts\.google\.com|auth\.openai\.com|claude\.ai|console\.anthropic\.com|\/oauth|\/auth|\/login|\/device|redirect_uri=)/i;

function pickPreferredAuthUrl(urls: readonly string[]): string | null {
  if (urls.length === 0) return null;
  for (const url of urls) {
    if (LIKELY_OAUTH_URL_RE.test(url)) return url;
  }
  return urls[0] ?? null;
}

function extractDeviceUserCode(text: string, requireTerminator = true): string | null {
  // Match RFC 8628 / Codex style short uppercase codes like ABCD-12345 or WXYZ-5678.
  // Keep the code capture strictly uppercase (do NOT apply /i globally) so lowercase English
  // hyphenated words like "Enter one-time code:" never mis-capture "ONE-TIME".
  const labeledRe = requireTerminator
    ? /(?:[Cc][Oo][Dd][Ee]|[Ee][Nn][Tt][Ee][Rr])[:\s]+([A-Z0-9]{3,6}-[A-Z0-9]{3,6})(?=[\s"'<>)\],.;:!?])/
    : /(?:[Cc][Oo][Dd][Ee]|[Ee][Nn][Tt][Ee][Rr])[:\s]+([A-Z0-9]{3,6}-[A-Z0-9]{3,6})\b/;
  const labeled = labeledRe.exec(text);
  if (labeled?.[1]) return labeled[1];
  const bareRe = requireTerminator
    ? /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})(?=[\s"'<>)\],.;:!?])/
    : /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/;
  const bare = bareRe.exec(text);
  return bare?.[1] ?? null;
}

function extractLoopbackRedirectExpectation(authUrl: string): {
  readonly port: number;
  readonly pathname: string;
  readonly state: string | null;
} | null {
  try {
    const outer = new URL(authUrl);
    const redirectRaw = outer.searchParams.get('redirect_uri');
    if (!redirectRaw) return null;
    const redirect = new URL(redirectRaw);
    if (redirect.protocol !== 'http:') return null;
    const host = redirect.hostname.toLowerCase();
    if (host !== 'localhost' && host !== '127.0.0.1') return null;
    const port = Number.parseInt(redirect.port, 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    const pathname = redirect.pathname || '/oauth2callback';
    const state = outer.searchParams.get('state')?.trim() || null;
    return { port, pathname, state };
  } catch {
    return null;
  }
}

function validateSafeSingleLineSecret(value: string, label: string, maxLen: number): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new AiloraError('ERR_VALIDATION', `${label} must be 1..${maxLen} characters`);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new AiloraError('ERR_VALIDATION', `${label} must not contain line breaks or NUL bytes`);
  }
  return trimmed;
}

/**
 * ADR-0102 in-app headless login manager for host coding CLIs.
 * Supports device-code (`codex`), OAuth code-paste (`agy`, `claude-code`), SSRF-locked loopback
 * OAuth callback replay (`gemini`), and Vault/stdin API-key onboarding without exposing raw secrets.
 */
export class HostAgentLoginManager {
  private readonly dataDir: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly sessionTtlMs: number;
  private readonly initialWaitMs: number;
  private readonly vaultCredentials: HostAgentVaultCredentialsPort | undefined;
  private readonly onCompleted: ((agentId: string) => void) | undefined;
  private readonly spawnLogin: ((input: HostAgentLoginSpawnInput) => ChildProcess) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly sessions = new Map<string, InternalLoginSession>();
  private readonly opLocks = new Map<string, Promise<unknown>>();
  private readonly ephemeralChildren = new Set<ChildProcess>();

  constructor(options: HostAgentLoginManagerOptions) {
    this.dataDir = options.dataDir;
    this.baseEnv = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.sessionTtlMs = Math.max(
      10_000,
      Math.min(15 * 60_000, options.sessionTtlMs ?? LOGIN_SESSION_TTL_MS),
    );
    this.initialWaitMs = Math.max(
      200,
      Math.min(8_000, options.initialWaitMs ?? INITIAL_DISCOVERY_WAIT_MS),
    );
    this.vaultCredentials = options.vaultCredentials;
    this.onCompleted = options.onCompleted;
    this.spawnLogin = options.spawnLogin;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getStatus(agentId: string): HostAgentLoginSession | null {
    const session = this.sessions.get(agentId.trim().toLowerCase());
    return session ? toPublicSession(session) : null;
  }

  private isActive(session: InternalLoginSession | undefined): boolean {
    if (!session) return false;
    return (
      session.status === 'starting' ||
      session.status === 'awaiting_browser' ||
      session.status === 'awaiting_code' ||
      session.status === 'awaiting_callback'
    );
  }

  private buildCliEnv(): Record<string, string> {
    const withTools = buildHostAgentPathEnv(this.baseEnv, this.dataDir, this.platform);
    const sanitized = buildWorkerChildEnv(withTools);
    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'http_proxy',
      'https_proxy',
      'no_proxy',
    ]) {
      const val = this.baseEnv[key];
      if (typeof val === 'string' && val.trim().length > 0) sanitized[key] = val;
    }
    sanitized['NO_COLOR'] = '1';
    sanitized['BROWSER'] = 'false';
    sanitized['NO_BROWSER'] = 'true';
    return sanitized;
  }

  private resolveBaseCli(baseCommand: string): {
    readonly execCommand: string;
    readonly execPrefixArgs: readonly string[];
  } {
    if (this.spawnLogin) {
      return { execCommand: baseCommand, execPrefixArgs: [] };
    }
    const envWithTools = buildHostAgentPathEnv(this.baseEnv, this.dataDir, this.platform);
    const resolved = resolveHostExecutableOnPath(baseCommand, envWithTools, this.platform);
    if (!resolved) {
      throw new AiloraError(
        'ERR_AGENT_NOT_FOUND',
        `CLI "${baseCommand}" is not installed on this host yet`,
        { httpStatus: 404, retryable: false },
      );
    }
    return { execCommand: resolved.execCommand, execPrefixArgs: resolved.execPrefixArgs };
  }

  private finishSession(
    session: InternalLoginSession,
    status: 'completed' | 'failed' | 'cancelled',
    message: string | null,
  ): void {
    if (!this.isActive(session)) return;
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = null;
    }
    session.status = status;
    session.finishedAt = new Date().toISOString();
    session.message = message ? message.slice(0, 400) : null;
    session.detachListeners?.();
    session.detachListeners = null;
    session.outputBuffer = '';
    session.child = null;
    for (const wake of session.discoveryWaiters.splice(0)) wake();
    for (const wake of session.exitWaiters.splice(0)) wake();
    if (status === 'completed') {
      this.onCompleted?.(session.agentId);
    }
  }

  private enqueueAgent<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.opLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.opLocks.set(key, settled);
    void settled.finally(() => {
      if (this.opLocks.get(key) === settled) {
        this.opLocks.delete(key);
      }
    });
    return next;
  }

  private async cancelActiveForKey(key: string): Promise<InternalLoginSession | null> {
    const session = this.sessions.get(key);
    if (!session) return null;
    const child = session.child;
    this.finishSession(session, 'cancelled', 'Cancelled by user');
    await terminateChildProcessTree(child, this.platform);
    return session;
  }

  async startLogin(
    agentId: string,
    input: { readonly mode: HostAgentLoginMode },
  ): Promise<HostAgentLoginSession> {
    const spec = findKnownExternalAgentSpec(agentId);
    if (!spec) {
      throw new AiloraError('ERR_NOT_FOUND', `Unknown external agent "${agentId}"`);
    }
    if (!spec.login_modes.includes(input.mode)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `${spec.display_name} does not support login mode "${input.mode}"`,
      );
    }

    const key = spec.id.toLowerCase();
    return this.enqueueAgent(key, async () => {
      const prior = this.sessions.get(key);
      if (this.isActive(prior)) {
        await this.cancelActiveForKey(key);
      }

      if (input.mode === 'api_key') {
        const nowMs = Date.now();
        const session: InternalLoginSession = {
          sessionId: `lgn_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          agentId: spec.id,
          mode: input.mode,
          status: 'awaiting_code',
          authUrl: null,
          userCode: null,
          message: null,
          startedAt: new Date(nowMs).toISOString(),
          finishedAt: null,
          expiresAt: new Date(nowMs + this.sessionTtlMs).toISOString(),
          expectedCallbackPort: null,
          expectedCallbackPath: null,
          expectedCallbackState: null,
          child: null,
          ttlTimer: null,
          detachListeners: null,
          outputBuffer: '',
          discoveryWaiters: [],
          exitWaiters: [],
        };
        session.ttlTimer = setTimeout(() => {
          this.finishSession(session, 'failed', 'Login session expired before completion');
        }, this.sessionTtlMs);
        session.ttlTimer.unref?.();
        this.sessions.set(key, session);
        return toPublicSession(session);
      }

      // Resolve CLI, build args, and spawn BEFORE inserting into this.sessions so missing-CLI
      // or synchronous spawn errors never leave a permanent unexpirable ghost session.
      const cli = this.resolveBaseCli(spec.base_command);
      let cliArgs: string[];
      if (spec.id === 'codex' && input.mode === 'device_code') {
        cliArgs = [...cli.execPrefixArgs, 'login', '--device-auth'];
      } else if (spec.id === 'agy' && input.mode === 'oauth_code_paste') {
        cliArgs = [...cli.execPrefixArgs, 'login', '--no-browser'];
      } else if (spec.id === 'claude-code' && input.mode === 'oauth_code_paste') {
        cliArgs = [...cli.execPrefixArgs, 'auth', 'login'];
      } else if (spec.id === 'gemini' && input.mode === 'oauth_callback_replay') {
        cliArgs = [...cli.execPrefixArgs, '--debug'];
      } else {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Unsupported headless login combination (${spec.id} / ${input.mode})`,
        );
      }

      const env = this.buildCliEnv();
      const child = this.spawnLogin
        ? this.spawnLogin({
            agentId: spec.id,
            mode: input.mode,
            command: cli.execCommand,
            args: cliArgs,
            env,
          })
        : spawn(cli.execCommand, cliArgs, {
            env,
            shell: false,
            windowsHide: true,
            detached: this.platform !== 'win32',
            stdio: ['pipe', 'pipe', 'pipe'],
          });
      child.stdin?.on('error', () => undefined);

      const nowMs = Date.now();
      const session: InternalLoginSession = {
        sessionId: `lgn_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        agentId: spec.id,
        mode: input.mode,
        status: 'starting',
        authUrl: null,
        userCode: null,
        message: null,
        startedAt: new Date(nowMs).toISOString(),
        finishedAt: null,
        expiresAt: new Date(nowMs + this.sessionTtlMs).toISOString(),
        expectedCallbackPort: null,
        expectedCallbackPath: null,
        expectedCallbackState: null,
        child,
        ttlTimer: null,
        detachListeners: null,
        outputBuffer: '',
        discoveryWaiters: [],
        exitWaiters: [],
      };
      this.sessions.set(key, session);

      session.ttlTimer = setTimeout(() => {
        void terminateChildProcessTree(child, this.platform);
        this.finishSession(session, 'failed', 'Login session expired before completion');
      }, this.sessionTtlMs);
      session.ttlTimer.unref?.();

      const applyDiscoveredOutput = (allowUnterminated: boolean): void => {
        const urls = extractAllHttpsUrls(session.outputBuffer, !allowUnterminated);
        if (session.mode === 'oauth_callback_replay') {
          for (const candidate of urls) {
            const expected = extractLoopbackRedirectExpectation(candidate);
            if (!expected) continue;
            const shouldLatchOrUpgrade =
              !session.expectedCallbackPort ||
              (session.authUrl !== null &&
                candidate.length > session.authUrl.length &&
                candidate.startsWith(session.authUrl)) ||
              (expected.state !== null && session.expectedCallbackState === null);
            if (shouldLatchOrUpgrade) {
              session.authUrl = candidate;
              session.expectedCallbackPort = expected.port;
              session.expectedCallbackPath = expected.pathname;
              session.expectedCallbackState = expected.state;
            }
            break;
          }
        } else {
          const preferred = pickPreferredAuthUrl(urls);
          if (
            preferred &&
            (!session.authUrl ||
              (!LIKELY_OAUTH_URL_RE.test(session.authUrl) && LIKELY_OAUTH_URL_RE.test(preferred)) ||
              (preferred.length > session.authUrl.length && preferred.startsWith(session.authUrl)))
          ) {
            session.authUrl = preferred;
          }
        }
        if (session.mode === 'device_code') {
          const nextCode = extractDeviceUserCode(session.outputBuffer, !allowUnterminated);
          if (
            nextCode &&
            (!session.userCode ||
              (nextCode.length > session.userCode.length && nextCode.startsWith(session.userCode)))
          ) {
            session.userCode = nextCode;
          }
        }
        const ready =
          (session.mode === 'device_code' && Boolean(session.authUrl && session.userCode)) ||
          (session.mode === 'oauth_code_paste' && Boolean(session.authUrl)) ||
          (session.mode === 'oauth_callback_replay' &&
            Boolean(
              session.authUrl && session.expectedCallbackPort && session.expectedCallbackPath,
            ));
        if (ready && this.isActive(session)) {
          session.status =
            session.mode === 'device_code'
              ? 'awaiting_browser'
              : session.mode === 'oauth_callback_replay'
                ? 'awaiting_callback'
                : 'awaiting_code';
          for (const wake of session.discoveryWaiters.splice(0)) wake();
        }
      };

      const inspectOutput = (chunk: Buffer | string): void => {
        if (!this.isActive(session)) return;
        const cleaned = stripAnsiAndControlChars(
          typeof chunk === 'string' ? chunk : chunk.toString('utf8'),
        );
        // Append without injecting synthetic newlines that can split long OAuth URLs across chunks.
        session.outputBuffer = `${session.outputBuffer}${cleaned}`.slice(-16_384);
        applyDiscoveredOutput(false);
      };
      child.stdout?.on('data', inspectOutput);
      child.stderr?.on('data', inspectOutput);
      session.detachListeners = () => {
        child.stdout?.off('data', inspectOutput);
        child.stderr?.off('data', inspectOutput);
      };

      child.once('error', (err) => {
        this.finishSession(session, 'failed', err.message || 'Failed to launch CLI login');
      });
      child.once('exit', (code, signal) => {
        if (code === 0) {
          this.finishSession(session, 'completed', null);
        } else {
          this.finishSession(
            session,
            'failed',
            `CLI login exited with code=${code ?? 'null'} signal=${signal ?? 'null'}`,
          );
        }
      });

      await new Promise<void>((resolveWait) => {
        if (!this.isActive(session) || session.status !== 'starting') {
          resolveWait();
          return;
        }
        const timer = setTimeout(() => {
          resolveWait();
        }, this.initialWaitMs);
        timer.unref?.();
        session.discoveryWaiters.push(() => {
          clearTimeout(timer);
          resolveWait();
        });
      });

      if (this.isActive(session) && session.status === 'starting') {
        // Fallback pass in case the CLI printed a URL without a trailing newline and paused.
        applyDiscoveredOutput(true);
      }
      if (this.isActive(session) && session.status === 'starting' && session.authUrl) {
        if (session.mode === 'oauth_callback_replay') {
          if (session.expectedCallbackPort && session.expectedCallbackPath) {
            session.status = 'awaiting_callback';
          }
        } else {
          session.status = session.mode === 'device_code' ? 'awaiting_browser' : 'awaiting_code';
        }
      }
      return toPublicSession(session);
    });
  }

  async submitLogin(
    agentId: string,
    input: {
      readonly session_id?: string | undefined;
      readonly mode?: HostAgentLoginMode | undefined;
      readonly code?: string | undefined;
      readonly callback_url?: string | undefined;
      readonly api_key?: string | undefined;
      readonly env_var?: HostAgentCredentialEnvVar | undefined;
    },
  ): Promise<HostAgentLoginSession> {
    const spec = findKnownExternalAgentSpec(agentId);
    if (!spec) {
      throw new AiloraError('ERR_NOT_FOUND', `Unknown external agent "${agentId}"`);
    }
    const key = spec.id.toLowerCase();

    return this.enqueueAgent(key, async () => {
      // 1. Direct API-Key / OAuth-Token submission (Vault-backed or Codex stdin).
      if (input.api_key !== undefined || input.mode === 'api_key') {
        if (!spec.login_modes.includes('api_key') || spec.credential_env_options.length === 0) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `${spec.display_name} does not support API key login`,
          );
        }
        const apiKey = validateSafeSingleLineSecret(input.api_key ?? '', 'api_key', 4096);
        const selectedOption = input.env_var
          ? spec.credential_env_options.find((opt) => opt.env_var === input.env_var)
          : spec.credential_env_options[0];
        if (!selectedOption) {
          throw new AiloraError(
            'ERR_VALIDATION',
            `Credential variable "${input.env_var ?? ''}" is not allowed for ${spec.display_name}`,
          );
        }

        // Validate backend readiness (Codex CLI or unlocked Vault) BEFORE cancelling any active
        // OAuth/device-code session so failed prerequisites do not disrupt an in-progress flow.
        const codexCli = spec.id === 'codex' ? this.resolveBaseCli(spec.base_command) : null;
        if (spec.id !== 'codex') {
          if (!this.vaultCredentials || !this.vaultCredentials.isUnlocked()) {
            throw new AiloraError(
              'ERR_VAULT_LOCKED',
              'Unlock Vault before saving an external agent credential',
              { httpStatus: 423 },
            );
          }
        }

        // Cleanly cancel any in-flight OAuth/device-code child before replacing the session.
        if (this.isActive(this.sessions.get(key))) {
          await this.cancelActiveForKey(key);
        }

        const nowIso = new Date().toISOString();
        if (spec.id === 'codex' && codexCli) {
          const env = this.buildCliEnv();
          const cliArgs = [...codexCli.execPrefixArgs, 'login', '--with-api-key'];
          const child = this.spawnLogin
            ? this.spawnLogin({
                agentId: spec.id,
                mode: 'api_key',
                command: codexCli.execCommand,
                args: cliArgs,
                env,
              })
            : spawn(codexCli.execCommand, cliArgs, {
                env,
                shell: false,
                windowsHide: true,
                detached: this.platform !== 'win32',
                stdio: ['pipe', 'ignore', 'ignore'],
              });
          this.ephemeralChildren.add(child);
          child.stdin?.on('error', () => undefined);
          let exitCode: number | null;
          try {
            exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
              const timer = setTimeout(() => {
                void terminateChildProcessTree(child, this.platform);
                rejectExit(new AiloraError('ERR_TIMEOUT', 'codex API key login timed out'));
              }, API_KEY_STDIN_TIMEOUT_MS);
              timer.unref?.();
              child.once('error', (err) => {
                clearTimeout(timer);
                rejectExit(new AiloraError('ERR_ACP_FAILED', err.message));
              });
              child.once('exit', (code) => {
                clearTimeout(timer);
                resolveExit(code);
              });
              child.stdin?.write(`${apiKey}\n`);
              child.stdin?.end();
            });
          } finally {
            this.ephemeralChildren.delete(child);
          }
          if (exitCode !== 0) {
            throw new AiloraError('ERR_ACP_FAILED', 'Codex rejected the API key login');
          }
        } else {
          if (!this.vaultCredentials || !this.vaultCredentials.isUnlocked()) {
            throw new AiloraError(
              'ERR_VAULT_LOCKED',
              'Vault must be unlocked to store external agent credentials',
              { httpStatus: 423, retryable: false },
            );
          }
          const handle = hostAgentVaultHandle(spec.id, selectedOption.env_var);
          this.vaultCredentials.setSecret(handle, apiKey);
        }

        const completedSession: InternalLoginSession = {
          sessionId: `lgn_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          agentId: spec.id,
          mode: 'api_key',
          status: 'completed',
          authUrl: null,
          userCode: null,
          message: null,
          startedAt: nowIso,
          finishedAt: nowIso,
          expiresAt: nowIso,
          expectedCallbackPort: null,
          expectedCallbackPath: null,
          expectedCallbackState: null,
          child: null,
          ttlTimer: null,
          detachListeners: null,
          outputBuffer: '',
          discoveryWaiters: [],
          exitWaiters: [],
        };
        this.sessions.set(key, completedSession);
        this.onCompleted?.(spec.id);
        return toPublicSession(completedSession);
      }

      // 2. Interactive session continuation (`oauth_code_paste` or `oauth_callback_replay`).
      const session = this.sessions.get(key);
      if (!session || !this.isActive(session) || !session.child) {
        throw new AiloraError('ERR_CONFLICT', 'No active login session for this external agent', {
          httpStatus: 409,
        });
      }
      if (input.session_id && input.session_id !== session.sessionId) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Login session id does not match the active session',
          {
            httpStatus: 409,
          },
        );
      }

      if (session.mode === 'oauth_code_paste') {
        const code = validateSafeSingleLineSecret(input.code ?? '', 'code', 2048);
        if (
          !session.child.stdin ||
          session.child.stdin.destroyed ||
          !session.child.stdin.writable
        ) {
          throw new AiloraError('ERR_CONFLICT', 'Login process stdin is closed', {
            httpStatus: 409,
          });
        }
        session.child.stdin.write(`${code}\n`);
        await this.waitForExitOrTimeout(session, SUBMIT_COMPLETION_WAIT_MS);
        return toPublicSession(session);
      }

      if (session.mode === 'oauth_callback_replay') {
        const rawCallback = validateSafeSingleLineSecret(
          input.callback_url ?? '',
          'callback_url',
          4096,
        );
        if (!session.expectedCallbackPort || !session.expectedCallbackPath) {
          throw new AiloraError(
            'ERR_CONFLICT',
            'OAuth loopback callback port has not been captured from CLI output yet',
            { httpStatus: 409 },
          );
        }
        let parsedCallback: URL;
        try {
          parsedCallback = new URL(rawCallback);
        } catch {
          throw new AiloraError('ERR_VALIDATION', 'callback_url must be a valid URL');
        }
        if (parsedCallback.protocol !== 'http:') {
          throw new AiloraError('ERR_VALIDATION', 'callback_url must use http:// loopback');
        }
        const host = parsedCallback.hostname.toLowerCase();
        if (host !== 'localhost' && host !== '127.0.0.1') {
          throw new AiloraError(
            'ERR_VALIDATION',
            'callback_url host must be localhost or 127.0.0.1',
          );
        }
        const parsedPort = Number.parseInt(parsedCallback.port, 10);
        if (parsedPort !== session.expectedCallbackPort) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'callback_url port does not match the active OAuth session listener',
          );
        }
        if (parsedCallback.pathname !== session.expectedCallbackPath) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'callback_url path does not match the active OAuth callback path',
          );
        }
        if (!parsedCallback.searchParams.get('code')?.trim()) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'callback_url must contain an authorization code',
          );
        }
        if (
          session.expectedCallbackState &&
          parsedCallback.searchParams.get('state') !== session.expectedCallbackState
        ) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'callback_url state does not match the active OAuth session',
          );
        }

        const replayUrl = `http://127.0.0.1:${session.expectedCallbackPort}${session.expectedCallbackPath}${parsedCallback.search}`;
        try {
          const res = await this.fetchImpl(replayUrl, {
            method: 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(8_000),
          });
          await res.body?.cancel().catch(() => undefined);
        } catch {
          throw new AiloraError(
            'ERR_ACP_FAILED',
            'Failed to deliver OAuth callback to local CLI listener',
            { httpStatus: 502 },
          );
        }
        await this.waitForExitOrTimeout(session, SUBMIT_COMPLETION_WAIT_MS);
        return toPublicSession(session);
      }

      throw new AiloraError(
        'ERR_VALIDATION',
        `Login mode "${session.mode}" does not accept manual submission`,
      );
    });
  }

  private waitForExitOrTimeout(session: InternalLoginSession, timeoutMs: number): Promise<void> {
    if (!this.isActive(session)) return Promise.resolve();
    return new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, timeoutMs);
      timer.unref?.();
      session.exitWaiters.push(() => {
        clearTimeout(timer);
        resolveWait();
      });
    });
  }

  async cancelLogin(
    agentId: string,
    sessionId?: string | undefined,
  ): Promise<HostAgentLoginSession | null> {
    const key = agentId.trim().toLowerCase();
    return this.enqueueAgent(key, async () => {
      const existing = this.sessions.get(key);
      if (sessionId && existing && existing.sessionId !== sessionId) {
        return toPublicSession(existing);
      }
      const session = await this.cancelActiveForKey(key);
      return session ? toPublicSession(session) : null;
    });
  }

  async shutdown(): Promise<void> {
    const active = [...this.sessions.values()].filter((s) => this.isActive(s));
    const ephemeral = [...this.ephemeralChildren];
    this.ephemeralChildren.clear();
    await Promise.all([
      ...active.map(async (session) => {
        const child = session.child;
        this.finishSession(session, 'cancelled', 'Server shut down');
        await terminateChildProcessTree(child, this.platform);
      }),
      ...ephemeral.map((child) => terminateChildProcessTree(child, this.platform)),
    ]);
  }
}

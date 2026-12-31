import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  A2A_DEFAULT_POLL_INTERVAL_MS,
  A2A_MAX_ARTIFACTS,
  A2A_MAX_RESPONSE_BYTES,
  A2A_REQUEST_TIMEOUT_MS,
  AiloraError,
  A2aAgentCardSchema,
  A2aJsonRpcResponseSchema,
  A2aMessageSchema,
  A2aTaskSchema,
  HumanCheckpointRequestSchema,
  isA2aEndpointAllowed,
  normalizeA2aEndpoint,
  normalizeRunnerArtifactPath,
  wrapUntrustedExternalContent,
  type A2aAgentCard,
  type A2aArtifact,
  type A2aTask,
  type AgentProfileCard,
  type HumanCheckpointRequest,
} from '@ailora/protocol';
import type { OutboundHttpGuard } from '../capabilities/outbound-guard.js';
import { prepareSandboxWorkspaceDir, resolveSafeDataPath } from '../config/workspace-fs.js';
import { insertAgentMessage } from '../db/agent-messages-store.js';
import { enqueueInboxItem } from '../db/thread-inbox-store.js';
import { appendAuditLog, withImmediateTxIfNeeded } from '../db/index.js';
import { projectModelText } from '../llm/projection.js';
import type {
  WorkerDeliverable,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';
import type { WorkerRuntimeBackend } from './runtime.js';
import { assertNoWorkspaceSymlinkPath } from './workspace-safety.js';

export interface A2aWorkerBackendOptions {
  readonly guard: OutboundHttpGuard;
  /** Explicit HTTPS allowlist; empty disables the backend completely. */
  readonly endpoints: readonly string[];
  readonly pollIntervalMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly cardCacheTtlMs?: number | undefined;
}

interface A2aRunState {
  readonly endpoint: string;
  readonly taskId: string;
  readonly awaitingCheckpointKey?: string | undefined;
  readonly inputRound?: number | undefined;
  readonly checkpointRequest?: HumanCheckpointRequest | undefined;
}

function a2aInputCheckpointKey(taskId: string, inputRound: number): string {
  const key = `a2a_input:${taskId}:${inputRound}`;
  if (key.length <= 80) return key;
  const digest = createHash('sha256').update(taskId).digest('hex').slice(0, 16);
  return `a2a_input:${taskId.slice(0, 32)}:${digest}:${inputRound}`;
}

function stripControlChars(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) out += ch;
    else out += ' ';
  }
  return out;
}

function cleanText(raw: string, max: number): string {
  return stripControlChars(projectModelText(raw)).replace(/\s+/g, ' ').trim().slice(0, max);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new AiloraError('ERR_CANCELLED', 'A2A task was cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AiloraError('ERR_CANCELLED', 'A2A task was cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function taskMessageText(task: A2aTask): string {
  const message = task.status.message;
  if (!message) return '';
  return message.parts
    .map((part) => (part.type === 'text' ? part.text : part.name))
    .join('\n')
    .slice(0, 4000);
}

function artifactMimeType(artifact: A2aArtifact): string {
  const filePart = artifact.parts.find((part) => part.type === 'file');
  if (filePart && filePart.type === 'file') return filePart.mime_type;
  return 'text/markdown';
}

function artifactKindFor(mime: string, name: string): WorkerDeliverable['artifactKind'] {
  if (mime.includes('html') || name.toLowerCase().endsWith('.html')) return 'html_preview';
  if (mime.includes('markdown') || name.toLowerCase().endsWith('.md')) return 'markdown';
  if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) {
    return 'media';
  }
  return 'file';
}

function safeArtifactFilename(rawName: string | undefined, index: number, mime: string): string {
  const fallbackExt = mime.includes('markdown') || mime.startsWith('text/') ? 'md' : 'bin';
  const cleaned = (rawName ?? '')
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80)
    .replace(/[. ]+$/g, '');
  const base = cleaned || `a2a-artifact-${index + 1}`;
  const candidate = base.includes('.') ? base : `${base}.${fallbackExt}`;
  // Reuse the shared ACP/runner canonicalizer so Windows reserved devices (CON.md, NUL, COM1…),
  // trailing dots/spaces, ADS colons and path tricks are rejected identically on both runtimes.
  const canonical = normalizeRunnerArtifactPath(candidate);
  if (canonical && canonical === candidate) return canonical;
  return `a2a-artifact-${index + 1}.${fallbackExt}`;
}

function persistA2aState(db: DatabaseSync, runId: string, state: A2aRunState | null): void {
  withImmediateTxIfNeeded(db, () => {
    if (!state) {
      db.prepare("DELETE FROM run_context WHERE run_id = ? AND key = 'a2a_state'").run(runId);
      return;
    }
    db.prepare(
      `INSERT INTO run_context (run_id, key, value_json, updated_at)
       VALUES (?, 'a2a_state', ?, ?)
       ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(runId, JSON.stringify(state), new Date().toISOString());
  });
}

function loadA2aState(db: DatabaseSync, runId: string): A2aRunState | null {
  const row = db
    .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'a2a_state'")
    .get(runId) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj['endpoint'] !== 'string' || typeof obj['taskId'] !== 'string') return null;
    return {
      endpoint: obj['endpoint'],
      taskId: obj['taskId'],
      ...(typeof obj['awaitingCheckpointKey'] === 'string'
        ? { awaitingCheckpointKey: obj['awaitingCheckpointKey'] }
        : {}),
      ...(typeof obj['inputRound'] === 'number' ? { inputRound: obj['inputRound'] } : {}),
      ...(() => {
        const parsedCheckpoint = HumanCheckpointRequestSchema.safeParse(obj['checkpointRequest']);
        return parsedCheckpoint.success ? { checkpointRequest: parsedCheckpoint.data } : {};
      })(),
    };
  } catch {
    return null;
  }
}

function recordExternalUnmetered(
  ctx: Pick<WorkerExecutionContext, 'db'>,
  input: {
    readonly runId: string;
    readonly endpoint: string;
    readonly taskId: string;
    readonly provider: string;
  },
): void {
  const value = JSON.stringify({
    mode: 'external_unmetered',
    backend: 'a2a',
    endpoint: input.endpoint,
    task_id: input.taskId,
    provider: input.provider,
    recorded_at: new Date().toISOString(),
  });
  withImmediateTxIfNeeded(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, 'runtime_billing', ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(input.runId, value, new Date().toISOString());
    appendAuditLog(ctx.db, {
      actor: 'system:worker-runtime',
      plane: 'orchestrator',
      action: 'worker.runtime.external_unmetered',
      targetRef: input.runId,
      metadata: {
        backend: 'a2a',
        endpoint: input.endpoint,
        task_id: input.taskId,
        provider: input.provider,
        billing: 'external_unmetered',
      },
      timestamp: new Date().toISOString(),
    });
  });
}

/**
 * ADR-0084 controlled delegation audit: binds a remote task to the exactly resolved
 * preconfigured endpoint and records that metadata never widened the delegation scope.
 */
function recordA2aDelegated(
  ctx: Pick<WorkerExecutionContext, 'db'>,
  input: {
    readonly runId: string;
    readonly taskId: string;
    readonly endpoint: string;
    readonly provider: string;
    readonly mode: 'new_task' | 'resume_input' | 'resume_poll';
    readonly targetAgent?: string | undefined;
  },
): void {
  appendAuditLog(ctx.db, {
    actor: 'system:worker-runtime',
    plane: 'orchestrator',
    action: 'worker.runtime.a2a.delegated',
    targetRef: input.runId,
    metadata: {
      backend: 'a2a',
      run_id: input.runId,
      task_id: input.taskId,
      endpoint: input.endpoint,
      provider: input.provider,
      billing: 'external_unmetered',
      delegation_mode: input.mode,
      ...(input.targetAgent ? { target_agent: input.targetAgent } : {}),
    },
    timestamp: new Date().toISOString(),
  });
}

/**
 * ADR-0071 `A2aWorkerBackend`: explicit allowlisted HTTPS Agent-to-Agent tasks. All
 * remote content is treated as untrusted data; permitted operations never bypass the
 * approval/human-checkpoint red lines and costs are honestly marked `external_unmetered`.
 */
export class A2aWorkerBackend implements WorkerRuntimeBackend {
  readonly kind = 'a2a' as const;
  readonly runtimeKind = 'a2a' as const;
  readonly label = 'A2A Agent';
  private readonly endpoints: readonly string[];
  private readonly cardCache = new Map<string, { card: A2aAgentCard; expiresAtMs: number }>();

  constructor(private readonly options: A2aWorkerBackendOptions) {
    const normalized: string[] = [];
    for (const raw of options.endpoints) {
      const endpoint = normalizeA2aEndpoint(raw);
      if (!endpoint) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'A2A endpoints must be explicit https URLs without credentials/query',
        );
      }
      if (!normalized.includes(endpoint)) normalized.push(endpoint);
    }
    this.endpoints = normalized;
  }

  isAvailable(): boolean {
    return this.endpoints.length > 0;
  }

  async describeCapabilities(): Promise<AgentProfileCard[]> {
    if (this.endpoints.length === 0) return [];
    const cards: AgentProfileCard[] = [];
    for (const endpoint of this.endpoints) {
      try {
        const card = await this.discoverCard(endpoint, {
          signal: new AbortController().signal,
        });
        cards.push({
          id: this.profileIdFor(endpoint, card),
          display_name: card.name,
          runtime_kind: 'a2a',
          capabilities: card.skills
            .flatMap((skill) => [skill.id, ...(skill.tags ?? [])])
            .slice(0, 32),
          tool_families: ['a2a'],
          workspace_requirements: [],
          online: true,
          local_only: false,
          allowed_workspaces: [],
          ...(card.version ? { version: card.version } : {}),
        });
      } catch {
        // Unreachable/invalid endpoint contributes no selectable profile (no silent fallback).
      }
    }
    return cards;
  }

  private profileIdFor(endpoint: string, card?: A2aAgentCard): string {
    if (card) {
      const slug = card.name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48);
      if (slug) return `a2a:${slug}`;
    }
    return `a2a:${createHash('sha256').update(endpoint).digest('hex').slice(0, 12)}`;
  }

  private async guardedFetch(
    request: Parameters<OutboundHttpGuard['fetch']>[0],
  ): ReturnType<OutboundHttpGuard['fetch']> {
    if (!isA2aEndpointAllowed(request.url, this.endpoints).ok) {
      throw new AiloraError('ERR_A2A_ENDPOINT_FORBIDDEN', 'A2A endpoint is not allowlisted');
    }
    // Every request (including discovery URLs under the endpoint path) must remain under the
    // exactly allowlisted endpoint origin/path root.
    return this.options.guard.fetch({
      ...request,
      maxBytes: request.maxBytes ?? this.options.maxResponseBytes ?? A2A_MAX_RESPONSE_BYTES,
      timeoutMs: request.timeoutMs ?? this.options.requestTimeoutMs ?? A2A_REQUEST_TIMEOUT_MS,
    });
  }

  private async discoverCard(
    endpoint: string,
    ctx: { signal: AbortSignal },
  ): Promise<A2aAgentCard> {
    const cache = this.cardCache.get(endpoint);
    const now = Date.now();
    if (cache && cache.expiresAtMs > now) return cache.card;
    const normalizedEndpoint = normalizeA2aEndpoint(endpoint);
    if (!normalizedEndpoint || !isA2aEndpointAllowed(normalizedEndpoint, this.endpoints).ok) {
      throw new AiloraError('ERR_A2A_ENDPOINT_FORBIDDEN', 'A2A endpoint is not allowlisted');
    }
    const baseUrl = normalizedEndpoint.endsWith('/')
      ? normalizedEndpoint.slice(0, -1)
      : normalizedEndpoint;
    const cardUrl = `${baseUrl}/.well-known/agent-card.json`;
    if (!cardUrl.startsWith(normalizedEndpoint)) {
      throw new AiloraError('ERR_A2A_ENDPOINT_FORBIDDEN', 'Invalid Agent Card discovery URL');
    }
    // Discovery fetches a fixed well-known path under the allowlisted endpoint origin; the
    // guard validates HTTPS, DNS/private IP, redirects and response byte caps.
    const response = await this.options.guard.fetch({
      url: cardUrl,
      method: 'GET',
      headers: { accept: 'application/json' },
      maxBytes: this.options.maxResponseBytes ?? A2A_MAX_RESPONSE_BYTES,
      timeoutMs: this.options.requestTimeoutMs ?? A2A_REQUEST_TIMEOUT_MS,
      signal: ctx.signal,
    });
    if (response.status !== 200) {
      throw new AiloraError(
        'ERR_A2A_DISCOVERY',
        `A2A Agent Card request failed with status ${response.status}`,
      );
    }
    if (response.truncated) {
      throw new AiloraError('ERR_A2A_RESPONSE_TOO_LARGE', 'A2A Agent Card exceeds response cap');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(response.bodyText) as unknown;
    } catch {
      throw new AiloraError('ERR_A2A_DISCOVERY', 'A2A Agent Card is not valid JSON');
    }
    const parsed = A2aAgentCardSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AiloraError('ERR_A2A_DISCOVERY', 'A2A Agent Card failed schema validation');
    }
    const card = parsed.data;
    const normalizedCardUrl = normalizeA2aEndpoint(card.url);
    if (!normalizedCardUrl) {
      throw new AiloraError('ERR_A2A_DISCOVERY', 'A2A Agent Card URL must be HTTPS');
    }
    if (!isA2aEndpointAllowed(normalizedCardUrl, this.endpoints).ok) {
      throw new AiloraError(
        'ERR_A2A_ENDPOINT_FORBIDDEN',
        'A2A Agent Card advertises an endpoint outside the allowlist',
      );
    }
    if (normalizedCardUrl !== endpoint) {
      throw new AiloraError(
        'ERR_A2A_ENDPOINT_FORBIDDEN',
        'A2A Agent Card URL must match the configured endpoint',
      );
    }
    this.cardCache.set(endpoint, {
      card,
      expiresAtMs: now + (this.options.cardCacheTtlMs ?? 5 * 60 * 1000),
    });
    return card;
  }

  private async resolveEndpointAndCard(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext,
    signal: AbortSignal,
  ): Promise<{ endpoint: string; card: A2aAgentCard }> {
    if (this.endpoints.length === 0) {
      throw new AiloraError(
        'ERR_A2A_DISABLED',
        'A2A backend is disabled (no allowlisted endpoints)',
      );
    }
    const metadata = spec.metadata ?? {};
    const runtimeBackend =
      typeof metadata['runtime_backend'] === 'string' ? metadata['runtime_backend'] : undefined;
    if (runtimeBackend && runtimeBackend !== 'a2a') {
      throw new AiloraError(
        'ERR_RUNTIME_BACKEND_MISMATCH',
        `Task requested runtime_backend="${runtimeBackend}" but ran through the A2A backend`,
      );
    }
    const explicit =
      typeof metadata['a2a_endpoint'] === 'string' ? metadata['a2a_endpoint'].trim() : undefined;
    const targetAgent =
      typeof metadata['target_agent'] === 'string' && metadata['target_agent'].trim()
        ? metadata['target_agent'].trim()
        : undefined;
    let endpoint: string | undefined;
    if (explicit) {
      const allowed = isA2aEndpointAllowed(explicit, this.endpoints);
      if (!allowed.ok || !allowed.endpoint) {
        throw new AiloraError(
          'ERR_A2A_ENDPOINT_FORBIDDEN',
          'Requested A2A endpoint is not HTTPS or not in the explicit allowlist',
        );
      }
      endpoint = allowed.endpoint;
    } else if (this.endpoints.length === 1) {
      endpoint = this.endpoints[0]!;
    }
    if (!endpoint) {
      // Try matching a configured endpoint's Agent Card name/id when user named an agent.
      if (targetAgent) {
        for (const candidate of this.endpoints) {
          try {
            const card = await this.discoverCard(candidate, { signal });
            const id = this.profileIdFor(candidate, card);
            if (
              id === targetAgent ||
              card.name.toLowerCase() === targetAgent.toLowerCase() ||
              id.toLowerCase() === targetAgent.toLowerCase()
            ) {
              endpoint = candidate;
              break;
            }
          } catch {
            // Skip unreachable candidates; no fallback to a non-matching endpoint.
          }
        }
      }
      if (!endpoint) {
        throw new AiloraError(
          'ERR_A2A_ENDPOINT_REQUIRED',
          'A2A task must name an allowlisted endpoint or target agent when multiple endpoints exist',
        );
      }
    }
    const card = await this.discoverCard(endpoint, { signal });
    if (targetAgent) {
      const id = this.profileIdFor(endpoint, card);
      const matches =
        id === targetAgent ||
        card.name.toLowerCase() === targetAgent.toLowerCase() ||
        id.toLowerCase() === targetAgent.toLowerCase();
      if (!matches) {
        throw new AiloraError(
          'ERR_AGENT_NOT_FOUND',
          `A2A agent "${targetAgent}" does not match the configured endpoint`,
        );
      }
    }
    return { endpoint, card };
  }

  private async postRpc(
    endpoint: string,
    method: string,
    params: Record<string, unknown>,
    opts: {
      readonly signal: AbortSignal;
    },
  ): Promise<A2aTask> {
    const response = await this.guardedFetch({
      url: endpoint,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `req_${randomUUID()}`,
        method,
        params,
      }),
      maxBytes: this.options.maxResponseBytes ?? A2A_MAX_RESPONSE_BYTES,
      timeoutMs: this.options.requestTimeoutMs ?? A2A_REQUEST_TIMEOUT_MS,
      signal: opts.signal,
    });
    if (response.status !== 200) {
      throw new AiloraError('ERR_A2A_HTTP', `A2A endpoint returned HTTP ${response.status}`);
    }
    if (response.truncated) {
      throw new AiloraError('ERR_A2A_RESPONSE_TOO_LARGE', 'A2A response exceeds byte cap');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(response.bodyText) as unknown;
    } catch {
      throw new AiloraError('ERR_A2A_PROTOCOL', 'A2A response is not valid JSON');
    }
    const envelope = A2aJsonRpcResponseSchema.safeParse(raw);
    if (!envelope.success) {
      throw new AiloraError('ERR_A2A_PROTOCOL', 'A2A JSON-RPC envelope is invalid');
    }
    if (envelope.data.error) {
      throw new AiloraError(
        'ERR_A2A_RPC',
        `A2A ${method} failed (${envelope.data.error.code}): ${cleanText(envelope.data.error.message, 300)}`,
      );
    }
    const task = A2aTaskSchema.safeParse(envelope.data.result);
    if (!task.success) {
      throw new AiloraError('ERR_A2A_PROTOCOL', 'A2A task payload failed schema validation');
    }
    return task.data;
  }

  private async cancelRemoteTask(endpoint: string, taskId: string): Promise<void> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      timer.unref?.();
      await this.postRpc(endpoint, 'tasks/cancel', { id: taskId }, { signal: controller.signal });
      clearTimeout(timer);
    } catch {
      // Cancel is best-effort; fail-closed result still propagates to the run.
    }
  }

  async execute(spec: WorkerTaskSpec, ctx: WorkerExecutionContext): Promise<WorkerRunResult> {
    if (spec.agentRole && spec.agentRole !== 'worker') {
      return {
        status: 'failed',
        summary: '仅工作角色可以使用远端 A2A 执行器。',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_AUTH_FORBIDDEN',
        errorMessage: 'External A2A executors are restricted to the worker role',
      };
    }
    if (
      ctx.originChannel === 'inbound_email' ||
      spec.metadata?.['origin_channel'] === 'inbound_email'
    ) {
      return {
        status: 'failed',
        summary: '来自外部邮件的任务不能直接派发到远端 A2A 执行器，请在应用内确认后发起。',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_POLICY_DENIED',
        errorMessage:
          'External A2A executors cannot run inbound-email-originated tasks without direct in-app delegation',
      };
    }
    const controller = new AbortController();
    let localTimedOut = false;
    const onAbort = (): void => controller.abort();
    if (ctx.abortSignal.aborted) controller.abort();
    else ctx.abortSignal.addEventListener('abort', onAbort, { once: true });
    const deadlineMs = Date.now() + Math.max(1000, Math.min(spec.timeoutMs, 3_600_000));
    const timeoutTimer = setTimeout(
      () => {
        localTimedOut = true;
        controller.abort();
      },
      Math.max(1000, spec.timeoutMs),
    );
    timeoutTimer.unref?.();
    let endpointForCancel: string | null = null;
    let cardForBilling: A2aAgentCard | null = null;
    let taskIdForCancel: string | null = null;
    let knownTaskIdForBilling: string | null = null;
    let delegationMode: 'new_task' | 'resume_input' | 'resume_poll' = 'new_task';
    const targetAgentMeta =
      typeof spec.metadata?.['target_agent'] === 'string' && spec.metadata['target_agent'].trim()
        ? spec.metadata['target_agent'].trim()
        : undefined;
    try {
      const { endpoint, card } = await this.resolveEndpointAndCard(spec, ctx, controller.signal);
      endpointForCancel = endpoint;
      cardForBilling = card;
      const state = loadA2aState(ctx.db, spec.runId);
      if (state?.taskId) knownTaskIdForBilling = state.taskId;
      const resumedCheckpoints = ctx.resumedCheckpoints ?? [];
      const resumedA2aCheckpoint = resumedCheckpoints.find((cp) =>
        cp.checkpoint_key?.startsWith('a2a_input:'),
      );
      if (resumedA2aCheckpoint) {
        if (!state) {
          throw new AiloraError(
            'ERR_A2A_STATE_MISSING',
            'A2A input-required checkpoint resume is missing durable task state',
          );
        }
        if (
          !state.awaitingCheckpointKey ||
          state.awaitingCheckpointKey !== resumedA2aCheckpoint.checkpoint_key
        ) {
          throw new AiloraError(
            'ERR_A2A_STATE_MISMATCH',
            'A2A input-required checkpoint does not match durable task state',
          );
        }
      }
      let task: A2aTask;
      if (state?.awaitingCheckpointKey) {
        if (state.endpoint !== endpoint) {
          throw new AiloraError(
            'ERR_A2A_STATE_MISMATCH',
            'A2A task state belongs to a different endpoint',
          );
        }
        taskIdForCancel = state.taskId;
        delegationMode = 'resume_input';
        const resumed = resumedCheckpoints.find(
          (cp) => cp.checkpoint_key === state.awaitingCheckpointKey,
        );
        if (!resumed) {
          // Re-surface the durable input-required checkpoint without duplicating the task.
          if (state.checkpointRequest) {
            return {
              status: 'interrupted',
              summary: `远端代理需要你的确认：${state.checkpointRequest.title}`,
              artifacts: [],
              acceptancePassed: false,
              interruption: { awaiting: 'checkpoint', checkpoint_request: state.checkpointRequest },
            };
          }
          return this.inputRequiredInterruption();
        }
        ctx.markCheckpointInjected?.([resumed.id]);
        const inputText =
          resumed.decision_comment?.trim() ||
          (resumed.status === 'approved' ? '用户已确认，请继续。' : '请按你的判断继续。');
        persistA2aState(ctx.db, spec.runId, {
          endpoint,
          taskId: state.taskId,
        });
        task = await this.postRpc(
          endpoint,
          'tasks/send',
          {
            id: state.taskId,
            message: A2aMessageSchema.parse({
              role: 'user',
              messageId: `msg_${randomUUID()}`,
              taskId: state.taskId,
              parts: [{ type: 'text', text: inputText.slice(0, 4000) }],
            }),
          },
          { signal: controller.signal },
        );
      } else if (state?.taskId) {
        if (state.endpoint !== endpoint) {
          throw new AiloraError(
            'ERR_A2A_STATE_MISMATCH',
            'A2A task state belongs to a different endpoint',
          );
        }
        // Resume polling an existing remote task instead of creating a second remote task.
        taskIdForCancel = state.taskId;
        delegationMode = 'resume_poll';
        task = await this.postRpc(
          endpoint,
          'tasks/get',
          { id: state.taskId },
          { signal: controller.signal },
        );
        persistA2aState(ctx.db, spec.runId, {
          endpoint,
          taskId: state.taskId,
        });
      } else {
        const promptText = [
          spec.intent,
          ...(spec.acceptanceCriteria.length > 0
            ? ['', 'Acceptance criteria:', ...spec.acceptanceCriteria.map((c) => `- ${c}`)]
            : []),
        ].join('\n');
        const sent = await this.postRpc(
          endpoint,
          'tasks/send',
          {
            message: A2aMessageSchema.parse({
              role: 'user',
              messageId: `msg_${randomUUID()}`,
              parts: [{ type: 'text', text: promptText.slice(0, 30_000) }],
            }),
            metadata: { run_id: spec.runId, title: spec.title },
          },
          { signal: controller.signal },
        );
        task = sent;
        taskIdForCancel = task.id;
        persistA2aState(ctx.db, spec.runId, {
          endpoint,
          taskId: task.id,
        });
      }

      recordA2aDelegated(ctx, {
        runId: spec.runId,
        taskId: task.id,
        endpoint,
        provider: card.name,
        mode: delegationMode,
        ...(targetAgentMeta ? { targetAgent: targetAgentMeta } : {}),
      });

      let inputRound = state?.inputRound ?? 0;
      let polls = 0;
      while (true) {
        if (controller.signal.aborted) {
          if (taskIdForCancel) await this.cancelRemoteTask(endpoint, taskIdForCancel);
          persistA2aState(ctx.db, spec.runId, null);
          recordExternalUnmetered(ctx, {
            runId: spec.runId,
            endpoint,
            taskId: taskIdForCancel ?? task.id,
            provider: card.name,
          });
          if (ctx.abortSignal.aborted) {
            return {
              status: 'cancelled',
              summary: '远端 A2A 任务已取消。',
              artifacts: [],
              acceptancePassed: false,
            };
          }
          return {
            status: 'failed',
            summary: '远端 A2A 任务超时。',
            artifacts: [],
            acceptancePassed: false,
            errorCode: 'ERR_TIMEOUT',
            errorMessage: 'A2A task timed out',
          };
        }
        if (Date.now() > deadlineMs) {
          await this.cancelRemoteTask(endpoint, task.id);
          persistA2aState(ctx.db, spec.runId, null);
          recordExternalUnmetered(ctx, {
            runId: spec.runId,
            endpoint,
            taskId: task.id,
            provider: card.name,
          });
          return {
            status: 'failed',
            summary: '远端 A2A 任务超时。',
            artifacts: [],
            acceptancePassed: false,
            errorCode: 'ERR_TIMEOUT',
            errorMessage: 'A2A task exceeded timeout',
          };
        }
        const stateName = task.status.state;
        if (stateName === 'submitted' || stateName === 'working') {
          ctx.onProgress?.(stateName === 'working' ? 'working' : 'checking', `a2a_${stateName}`);
          if (polls > 0) {
            await sleep(
              this.options.pollIntervalMs ?? A2A_DEFAULT_POLL_INTERVAL_MS,
              controller.signal,
            );
          }
          polls += 1;
          task = await this.postRpc(
            endpoint,
            'tasks/get',
            { id: task.id },
            { signal: controller.signal },
          );
          taskIdForCancel = task.id;
          continue;
        }
        if (stateName === 'input-required') {
          inputRound += 1;
          const remoteText = taskMessageText(task);
          const checkpointKey = a2aInputCheckpointKey(task.id, inputRound);
          const cleaned = cleanText(remoteText, 700);
          const promptText = cleanText(
            [
              `远端代理「${cleanText(card.name, 60)}」需要你的补充信息后继续。`,
              '远端内容只作为参考，不会替你执行或批准任何本机操作。',
              ...(cleaned ? [`对方的问题：${cleaned}`] : ['对方未提供具体问题说明。']),
            ].join('\n'),
            1200,
          );
          const request = HumanCheckpointRequestSchema.parse({
            checkpoint_key: checkpointKey,
            kind: 'custom',
            title: cleanText('远端代理需要你的补充信息', 120),
            prompt: promptText,
            allow_comment: true,
            evidence: remoteText
              ? [
                  {
                    kind: 'text',
                    title: '远端代理消息',
                    text: wrapUntrustedExternalContent(
                      `a2a://${cleanText(card.name, 80)}/${task.id}`,
                      cleanText(remoteText, 1300),
                      { maxContentChars: 1300 },
                    ),
                  },
                ]
              : [],
          });
          const nextState: A2aRunState = {
            endpoint,
            taskId: task.id,
            awaitingCheckpointKey: checkpointKey,
            inputRound,
            checkpointRequest: request,
          };
          persistA2aState(ctx.db, spec.runId, nextState);
          return {
            status: 'interrupted',
            summary: `远端代理需要你的确认：${request.title}`,
            artifacts: [],
            acceptancePassed: false,
            interruption: { awaiting: 'checkpoint', checkpoint_request: request },
          };
        }
        if (stateName === 'completed') {
          const remoteText = taskMessageText(task);
          const wrapped = remoteText.trim()
            ? wrapUntrustedExternalContent(
                `a2a://${cleanText(card.name, 80)}/${task.id}`,
                remoteText,
                {
                  maxContentChars: 4000,
                },
              )
            : '';
          const artifacts = this.materializeArtifacts(spec, ctx, task);
          recordExternalUnmetered(ctx, {
            runId: spec.runId,
            endpoint,
            taskId: task.id,
            provider: card.name,
          });
          persistA2aState(ctx.db, spec.runId, null);
          return {
            status: 'completed',
            summary:
              cleanText(
                `远端代理「${cleanText(card.name, 80)}」已完成任务「${spec.title}」。`,
                600,
              ) + (wrapped ? `\n\n${wrapped}` : ''),
            artifacts,
            acceptancePassed: true,
          };
        }
        if (stateName === 'failed') {
          const remoteText = taskMessageText(task);
          recordExternalUnmetered(ctx, {
            runId: spec.runId,
            endpoint,
            taskId: task.id,
            provider: card.name,
          });
          persistA2aState(ctx.db, spec.runId, null);
          return {
            status: 'failed',
            summary: cleanText(`远端代理未完成任务（${cleanText(card.name, 60)}）。`, 300),
            artifacts: [],
            acceptancePassed: false,
            errorCode: 'ERR_A2A_TASK_FAILED',
            errorMessage: cleanText(remoteText || 'Remote A2A task failed', 500),
          };
        }
        // cancelled
        recordExternalUnmetered(ctx, {
          runId: spec.runId,
          endpoint,
          taskId: task.id,
          provider: card.name,
        });
        persistA2aState(ctx.db, spec.runId, null);
        return {
          status: 'cancelled',
          summary: '远端 A2A 任务已取消。',
          artifacts: [],
          acceptancePassed: false,
        };
      }
    } catch (err) {
      if (endpointForCancel && taskIdForCancel) {
        await this.cancelRemoteTask(endpointForCancel, taskIdForCancel);
      }
      if (endpointForCancel && cardForBilling) {
        recordExternalUnmetered(ctx, {
          runId: spec.runId,
          endpoint: endpointForCancel,
          taskId: taskIdForCancel ?? knownTaskIdForBilling ?? 'unsubmitted',
          provider: cardForBilling.name,
        });
      }
      persistA2aState(ctx.db, spec.runId, null);
      if (ctx.abortSignal.aborted) {
        return {
          status: 'cancelled',
          summary: '远端 A2A 任务已取消。',
          artifacts: [],
          acceptancePassed: false,
        };
      }
      const code = err instanceof AiloraError ? err.code : 'ERR_WORKER_EXTERNAL';
      const message = err instanceof Error ? err.message : 'A2A task failed';
      if (localTimedOut || Date.now() > deadlineMs || code === 'ERR_TIMEOUT') {
        return {
          status: 'failed',
          summary: '远端 A2A 任务超时。',
          artifacts: [],
          acceptancePassed: false,
          errorCode: 'ERR_TIMEOUT',
          errorMessage: message.slice(0, 500) || 'A2A task timed out',
        };
      }
      return {
        status: 'failed',
        summary: `远端 A2A 任务未完成（${code}）。`,
        artifacts: [],
        acceptancePassed: false,
        errorCode: code,
        errorMessage: message.slice(0, 500),
      };
    } finally {
      clearTimeout(timeoutTimer);
      ctx.abortSignal.removeEventListener('abort', onAbort);
    }
  }

  private inputRequiredInterruption(): WorkerRunResult {
    return {
      status: 'failed',
      summary: '远端代理的补充信息请求已失效，请重新交办任务。',
      artifacts: [],
      acceptancePassed: false,
      errorCode: 'ERR_A2A_STATE_MISSING',
      errorMessage: 'A2A input-required state is missing after resume',
    };
  }

  /**
   * Cancels a pending remote A2A task after checkpoint rejection / explicit run stop and clears
   * its durable `a2a_state`. Only endpoints already allowlisted for this backend are contacted.
   */
  async cancelPendingRun(input: {
    readonly db: DatabaseSync;
    readonly runId: string;
  }): Promise<boolean> {
    const state = loadA2aState(input.db, input.runId);
    if (!state) return false;
    const normalized = normalizeA2aEndpoint(state.endpoint);
    if (normalized && this.endpoints.includes(normalized)) {
      await this.cancelRemoteTask(normalized, state.taskId);
    }
    recordExternalUnmetered(
      { db: input.db },
      {
        runId: input.runId,
        endpoint: normalized ?? state.endpoint,
        taskId: state.taskId,
        provider: this.cardCache.get(state.endpoint)?.card.name ?? 'a2a',
      },
    );
    persistA2aState(input.db, input.runId, null);
    return true;
  }

  private materializeArtifacts(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext,
    task: A2aTask,
  ): WorkerDeliverable[] {
    const artifacts = task.artifacts ?? [];
    if (artifacts.length === 0) return [];
    if (artifacts.length > A2A_MAX_ARTIFACTS) {
      throw new AiloraError('ERR_A2A_ARTIFACT_LIMIT', 'A2A task returned too many artifacts');
    }
    prepareSandboxWorkspaceDir(ctx.dataDir, spec.workspaceSubdir);
    const workspaceRoot = resolveSafeDataPath(ctx.dataDir, spec.workspaceSubdir, {
      symlinkErrorCode: 'ERR_A2A_WORKSPACE_UNSAFE',
    }).absPath;
    const deliverables: WorkerDeliverable[] = [];
    const usedNames = new Set<string>();
    artifacts.forEach((artifact, index) => {
      const mime = artifactMimeType(artifact);
      const baseName = safeArtifactFilename(artifact.name, index, mime);
      let filename = baseName;
      let suffix = 1;
      while (usedNames.has(filename.toLowerCase())) {
        filename = `${suffix}-${baseName}`;
        suffix += 1;
      }
      usedNames.add(filename.toLowerCase());
      const chunks: Buffer[] = [];
      for (const part of artifact.parts) {
        if (part.type === 'text') {
          chunks.push(Buffer.from(part.text, 'utf8'));
        } else {
          const decoded = Buffer.from(part.data_b64, 'base64');
          if (decoded.byteLength > 200 * 1024) {
            throw new AiloraError('ERR_A2A_ARTIFACT_LIMIT', 'A2A artifact exceeds size cap');
          }
          chunks.push(decoded);
        }
      }
      const bytes = Buffer.concat(chunks);
      if (bytes.byteLength === 0) return;
      const rel = filename;
      const dest = resolveSafeDataPath(ctx.dataDir, `${spec.workspaceSubdir}/${rel}`, {
        symlinkErrorCode: 'ERR_A2A_WORKSPACE_UNSAFE',
      });
      assertNoWorkspaceSymlinkPath(workspaceRoot, dest.absPath, 'ERR_A2A_WORKSPACE_UNSAFE');
      mkdirSync(dirname(dest.absPath), { recursive: true });
      assertNoWorkspaceSymlinkPath(workspaceRoot, dest.absPath, 'ERR_A2A_WORKSPACE_UNSAFE');
      if (existsSync(dest.absPath)) {
        const stat = lstatSync(dest.absPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new AiloraError(
            'ERR_A2A_WORKSPACE_UNSAFE',
            'A2A artifact destination is not a regular file',
          );
        }
      }
      writeFileSync(dest.absPath, bytes);
      assertNoWorkspaceSymlinkPath(workspaceRoot, dest.absPath, 'ERR_A2A_WORKSPACE_UNSAFE');
      deliverables.push({
        path: rel,
        title: cleanText(artifact.name ?? filename, 240) || filename,
        artifactKind: artifactKindFor(mime, filename),
        mimeType: mime,
        bytes: bytes.byteLength,
      });
    });
    return deliverables;
  }
}

/**
 * ADR-0123: Routes an external A2A subagent result directly through STRICT `agent_messages`
 * and `thread_inbox` (`subagent_message`) so the real Main Agent wakes with full context
 * without any legacy acceptance pipeline.
 */
export function routeA2aResultToMainInbox(input: {
  readonly db: DatabaseSync;
  readonly spec: Pick<WorkerTaskSpec, 'runId' | 'threadId' | 'title'>;
  readonly result: WorkerRunResult;
  readonly subagentName?: string | undefined;
  readonly nowIso?: string | undefined;
}): { readonly agentMessageId: string; readonly inboxItemId: string } {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const kind =
    input.result.status === 'completed'
      ? 'done'
      : input.result.status === 'interrupted'
        ? 'question'
        : 'error';
  const content =
    input.result.summary.trim() ||
    input.result.errorMessage ||
    `A2A subagent "${input.spec.title}" ended with status ${input.result.status}.`;
  const deliverables = input.result.artifacts.slice(0, 32).map((art) => ({
    kind: (art.isBoard ? 'board' : art.libraryItemId ? 'library_item' : 'file') as
      | 'file'
      | 'board'
      | 'media'
      | 'library_item',
    title: art.title.slice(0, 200),
    path: art.path.slice(0, 512),
    ...(art.libraryItemId ? { library_item_id: art.libraryItemId } : {}),
    ...(art.boardId ? { board_id: art.boardId } : {}),
    ...(art.mimeType ? { mime_type: art.mimeType } : {}),
  }));
  const agentMsg = insertAgentMessage(input.db, {
    threadId: input.spec.threadId,
    runId: input.spec.runId,
    fromRole: 'subagent',
    fromAgentId: input.subagentName ?? input.spec.runId,
    toRole: 'main',
    toAgentId: 'main',
    kind,
    content,
    deliverables,
    metadata: {
      runtime_backend: 'a2a',
      status: input.result.status,
      ...(input.result.errorCode ? { error_code: input.result.errorCode } : {}),
    },
    createdAt: nowIso,
  });
  const enqueued = enqueueInboxItem(input.db, {
    threadId: input.spec.threadId,
    kind: 'subagent_message',
    senderRole: 'subagent',
    senderId: input.subagentName ?? input.spec.runId,
    sourceRunId: input.spec.runId,
    dedupeKey: `a2a_result:${input.spec.runId}:${agentMsg.id}`,
    payload: {
      agent_message_id: agentMsg.id,
      run_id: input.spec.runId,
      subagent_name: input.subagentName ?? input.spec.runId,
      runtime_backend: 'a2a',
      kind,
      content,
      deliverables,
      status: input.result.status,
      ...(input.result.errorCode ? { error_code: input.result.errorCode } : {}),
    },
    nowIso,
  });
  return { agentMessageId: agentMsg.id, inboxItemId: enqueued.item.id };
}

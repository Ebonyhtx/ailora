import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parsePartialJson, type ModelMessage } from 'ai';
import {
  AiloraError,
  MainTurnResponseSchema,
  WORKER_ADAPTER_LABELS,
  type ContentBlock,
  type DeliveryIntent,
  type SandboxRuntimeStatus,
  type SystemNotice,
  type TurnErrorState,
  type WorkerAdapterKind,
} from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../db/index.js';
import { type ModelGateway } from '../llm/index.js';
import { projectModelText, requestMentionsReplacementChar } from '../llm/projection.js';
import { enqueueSteer, type RunRow, type RunStore } from '../orchestrator/index.js';
import {
  ThreadCompactor,
  loadCharacterState,
  type IdentityAndMarkdownProjector,
  type MemorySteward,
} from '../steward/index.js';
import {
  AILORA_DIRECT_TURN_RESPONSE_CONTRACT,
  buildQuotedMessageBlock,
  buildUserContentParts,
  loadTurnAgentContext,
  type ComposerContextRef,
  type MessageAttachmentRef,
  type MessageQuote,
} from './agent-core.js';
import {
  ActionReceiptLedger,
  isNoEffectToolCall,
  wrapToolsWithActionReceipts,
} from './action-receipts.js';
import {
  buildStructuredTurnCorrectionPrompt,
  validateMainTurnResponse,
} from './receipt-invariants.js';
import {
  createReplyTextProjector,
  normalizeReplyWhitespace,
  projectReplyText,
} from './reply-projection.js';
import { toolMetadataFor, toolRequiresRecordedRun, toolsForProfile } from './tool-metadata.js';
import { serializeToolDefinitionsForBudget } from './tool-budget.js';
import { createInteractionAgentTools, type DeferredTurnCard, type RunControlFn } from './tools.js';
import type { QuiesceRunSandboxJobsFn } from '../orchestrator/index.js';
import type { AgentProfileCard } from '@ailora/protocol';
import type { ThreadProgressCoordinator } from './progress.js';
import { resolveTurnControl } from './turn-control.js';
import type { CapabilityBridge } from './workspace-tools.js';
import type { RealtimeWsHub } from './ws-hub.js';

export type { ComposerContextRef, MessageAttachmentRef, MessageQuote } from './agent-core.js';

export interface MessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly role: 'user' | 'ailora' | 'card';
  readonly content_json: string;
  readonly client_mutation_id: string | null;
  readonly run_id: string | null;
  readonly unread: number;
  readonly created_at: string;
}

export interface HandleTurnInput {
  readonly threadId: string;
  readonly text: string;
  readonly attachments?: readonly { readonly library_item_id: string }[] | undefined;
  readonly refs?: readonly ComposerContextRef[] | undefined;
  readonly quote?: MessageQuote | undefined;
  readonly clientMutationId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly forceDurableRun?: boolean | undefined;
  readonly deliveryIntent?: DeliveryIntent | undefined;
}

export interface HandleTurnOutcome {
  readonly deduplicated: boolean;
  readonly kind: 'durable_run' | 'direct_reply' | 'system_notice' | 'turn_error';
  readonly userMessage: MessageRow;
  readonly replyMessage?: MessageRow | undefined;
  readonly run?: RunRow | undefined;
  readonly streamId?: string | undefined;
  /** ADR-0061 structured control-status notice (never an assistant prose bubble). */
  readonly notice?: SystemNotice | undefined;
  /** ADR-0061 structured turn failure state; no assistant message row is written. */
  readonly error?: TurnErrorState | undefined;
}

type ClaimsFirstPrefixState = 'pending' | 'pure' | 'blocked';

/**
 * Structurally verifies the streaming envelope prefix before any reply text may be emitted.
 * Pure-chat streaming is allowed only once the object starts with the closed empty claim list
 * followed by the reply key: `{"action_claims":[],"reply_text":`. Reply-first, non-empty, or
 * otherwise non-compliant envelopes fail closed to full buffering.
 */
function classifyClaimsFirstPrefix(raw: string): ClaimsFirstPrefixState {
  const source = raw.trimStart();
  if (!source) return 'pending';
  if (!source.startsWith('{')) return 'blocked';
  let index = 1;
  const skipWhitespace = () => {
    while (index < source.length && /\s/.test(source[index]!)) index += 1;
  };
  const consumeLiteral = (literal: string): 'ok' | 'partial' | 'mismatch' => {
    for (let offset = 0; offset < literal.length; offset += 1) {
      if (index + offset >= source.length) return 'partial';
      if (source[index + offset] !== literal[offset]) return 'mismatch';
    }
    index += literal.length;
    return 'ok';
  };
  for (const token of ['"action_claims"', ':', '[', ']', ',', '"reply_text"', ':']) {
    skipWhitespace();
    const result = consumeLiteral(token);
    if (result === 'partial') return 'pending';
    if (result === 'mismatch') return 'blocked';
  }
  return 'pure';
}

interface PartialTurnEnvelope {
  readonly replyText: string;
  readonly prefixState: ClaimsFirstPrefixState;
}

/**
 * Extracts partial `reply_text` only after the claims-first pure-chat prefix is structurally
 * closed and empty. Any reply-first or claim-bearing envelope never publishes partial text.
 */
async function inspectPartialTurnEnvelope(raw: string): Promise<PartialTurnEnvelope> {
  const prefixState = classifyClaimsFirstPrefix(raw);
  if (prefixState !== 'pure') return { replyText: '', prefixState };
  try {
    const parsed = await parsePartialJson(raw.trimStart());
    const value = parsed.value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const claims = record['action_claims'];
      const isEmptyArray = Array.isArray(claims) && claims.length === 0;
      const reply = record['reply_text'];
      if (!isEmptyArray) {
        return { replyText: '', prefixState: 'blocked' };
      }
      return {
        replyText: typeof reply === 'string' ? reply : '',
        prefixState,
      };
    }
  } catch {
    // Partial JSON may be temporarily unparseable across chunk boundaries; wait for more text.
  }
  return { replyText: '', prefixState };
}

/**
 * The wire contract has no `chat.delta.replace`, so when final validated text diverges from
 * already-streamed pure-chat text we reconcile by appending only the delta after the longest
 * suffix/prefix overlap (or a new paragraph for unrelated fallback/retry corrections). The
 * caller then persists exactly what the user saw.
 */
function reconcileStreamedReplyDelta(emittedRaw: string, validatedReplyRaw: string): string {
  const emitted = normalizeReplyWhitespace(emittedRaw).trim();
  const validated = normalizeReplyWhitespace(validatedReplyRaw).trim();
  if (!validated || validated === emitted) return '';
  if (validated.startsWith(emitted)) return validated.slice(emitted.length);
  const maxOverlap = Math.min(emitted.length, validated.length);
  // Require a real overlap (>=2 chars, or a whitespace/punctuation boundary) so a single
  // unrelated shared character cannot splice two different sentences together. A strict
  // suffix (validated already contained in emitted) yields '' — no retraction is allowed.
  for (let length = maxOverlap; length >= 2; length -= 1) {
    if (emitted.endsWith(validated.slice(0, length))) {
      return validated.slice(length);
    }
  }
  if (
    maxOverlap >= 1 &&
    /[\s，。,.!?;:！？；：、…]/.test(emitted.slice(-1)) &&
    emitted.endsWith(validated.slice(0, 1))
  ) {
    return validated.slice(1);
  }
  return `\n\n${validatedReplyRaw}`;
}

function dismissPendingNonBlockingCards(
  db: DatabaseSync,
  threadId: string,
  nowIso: string,
): number {
  const pendingCards = db
    .prepare(
      `SELECT id, message_id FROM interaction_cards
       WHERE thread_id = ? AND status = 'pending' AND blocks_presence = 0`,
    )
    .all(threadId) as Array<{ id: string; message_id: string }>;

  const legacyPendingMsgs = db
    .prepare(
      `SELECT m.id, m.content_json
       FROM messages m
       LEFT JOIN approvals a ON a.card_message_id = m.id
       LEFT JOIN interaction_cards c ON c.message_id = m.id
       WHERE m.thread_id = ? AND m.role = 'card' AND a.id IS NULL AND c.id IS NULL`,
    )
    .all(threadId) as Array<{ id: string; content_json: string }>;

  const toDismissLegacy: Array<{ id: string; content: Record<string, unknown> }> = [];
  for (const row of legacyPendingMsgs) {
    try {
      const parsed = JSON.parse(row.content_json) as Record<string, unknown>;
      const status = typeof parsed['status'] === 'string' ? parsed['status'] : 'pending';
      if (status === 'pending' && parsed['kind'] !== 'approval') {
        toDismissLegacy.push({ id: row.id, content: parsed });
      }
    } catch {
      // ignore malformed
    }
  }

  if (pendingCards.length === 0 && toDismissLegacy.length === 0) return 0;

  withImmediateTx(db, () => {
    for (const card of pendingCards) {
      db.prepare(
        `UPDATE interaction_cards
         SET status = 'dismissed', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
         WHERE id = ?`,
      ).run(nowIso, nowIso, card.id);
      const msgRow = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(card.message_id) as { content_json: string } | undefined;
      if (msgRow) {
        try {
          const obj = JSON.parse(msgRow.content_json) as Record<string, unknown>;
          obj['status'] = 'dismissed';
          obj['resolved_at'] = nowIso;
          db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
            JSON.stringify(obj),
            card.message_id,
          );
        } catch {
          // ignore
        }
      }
      appendEventLog(db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: card.id,
        payload: {
          card_id: card.id,
          message_id: card.message_id,
          thread_id: threadId,
          status: 'dismissed',
        },
        createdAt: nowIso,
      });
    }

    for (const leg of toDismissLegacy) {
      leg.content['status'] = 'dismissed';
      leg.content['resolved_at'] = nowIso;
      db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
        JSON.stringify(leg.content),
        leg.id,
      );
      appendEventLog(db, {
        eventType: 'card.updated',
        entityType: 'message',
        entityId: leg.id,
        payload: { card_id: leg.id, thread_id: threadId, status: 'dismissed' },
        createdAt: nowIso,
      });
    }
  });
  return pendingCards.length + toDismissLegacy.length;
}

function nextCausalIso(afterIso: string): string {
  const afterMs = Date.parse(afterIso);
  const nowMs = Date.now();
  const safeMs = Number.isFinite(afterMs) ? Math.max(nowMs, afterMs + 2) : nowMs;
  return new Date(safeMs).toISOString();
}

function isConversationalPauseIntent(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return /^(?:先停(?:一下|下)?|停一下|暂停(?:任务)?|先暂停(?:任务)?|等一下?)(?:吧|啦|啊|了)?[。！!.?？]*$/i.test(
    t,
  );
}

function isConversationalStopIntent(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return /^(?:停|停下|停止|别做了|先别做了|不用做了|先这样|取消(?:这个|当前)?任务|stop|cancel)(?:吧|啦|啊|了)?[。！!.?？]*$/i.test(
    t,
  );
}

function deriveConciseBranchTitle(seedText: string): string {
  const clean = seedText
    .replace(/^(?:我想让你帮我关注[:：\s]*|请帮我|帮我|Ailora[，,\s]*)/i, '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!clean) return '新对话';
  return clean.length > 14 ? `${clean.slice(0, 14)}…` : clean;
}

function isPlaceholderBranchTitle(title: string): boolean {
  const t = title.trim();
  return (
    t.length === 0 || t === '新支线' || t === '新对话' || t === 'New Branch' || t === 'Untitled'
  );
}

function resolveAttachmentMetaList(
  db: DatabaseSync,
  attachments: readonly { readonly library_item_id: string }[] | undefined,
): MessageAttachmentRef[] {
  if (!attachments || attachments.length === 0) return [];
  const results: MessageAttachmentRef[] = [];
  for (const ref of attachments) {
    const row = db
      .prepare(
        'SELECT id, title, mime_type, artifact_kind, bytes FROM library_items WHERE id = ? AND deleted_at IS NULL',
      )
      .get(ref.library_item_id) as
      | { id: string; title: string; mime_type: string; artifact_kind: string; bytes: number }
      | undefined;
    if (!row) continue;
    results.push({
      library_item_id: row.id,
      title: row.title,
      mime_type: row.mime_type,
      artifact_kind: row.artifact_kind,
      bytes: row.bytes,
    });
  }
  return results;
}

function turnErrorForCode(errorCode: string): TurnErrorState {
  if (
    errorCode === 'ERR_LLM_AUTH' ||
    errorCode === 'ERR_LLM_RATE_LIMIT' ||
    errorCode === 'ERR_LLM_TIMEOUT' ||
    errorCode === 'ERR_LLM_INVALID' ||
    errorCode === 'ERR_LLM_UNCONFIGURED' ||
    errorCode.startsWith('ERR_LLM_')
  ) {
    return {
      code: 'model_unavailable',
      retryable: errorCode !== 'ERR_LLM_AUTH' && errorCode !== 'ERR_LLM_UNCONFIGURED',
    };
  }
  return { code: 'internal_error', retryable: true };
}

/**
 * Main conversation turn router (ADR-0021/ADR-0040): one Agent Core handles every direct turn,
 * routes explicit controls, and hands execution to workers only through `delegate_worker`.
 */
export class MainTurnRouter {
  private readonly activeThreadAbort = new Map<
    string,
    { readonly streamId: string; readonly abortController: AbortController }
  >();
  private readonly activeStreamBuffers = new Map<
    string,
    { readonly streamId: string; text: string; readonly startedAt: string }
  >();
  private readonly threadTurnLocks = new Map<string, Promise<void>>();
  private runtimeDataDir: string;
  private runtimeProjector?: IdentityAndMarkdownProjector | undefined;
  private capabilityBridge?: CapabilityBridge | undefined;
  private readonly pluginFetchArchive?:
    ((input: { readonly url: string; readonly sha256: string }) => Promise<Buffer>) | undefined;
  private readonly runControl?: RunControlFn | undefined;
  private readonly quiesceRunSandboxJobs?: QuiesceRunSandboxJobsFn | undefined;
  private readonly progress?: ThreadProgressCoordinator | undefined;
  private readonly runtimeProfiles?:
    (() => Promise<readonly AgentProfileCard[]> | readonly AgentProfileCard[]) | undefined;
  private readonly sandboxStatus?:
    | (() =>
        SandboxRuntimeStatus | null | undefined | Promise<SandboxRuntimeStatus | null | undefined>)
    | undefined;
  private readonly compactor: ThreadCompactor;
  private donePresenceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly runStore: RunStore,
    private readonly steward: MemorySteward,
    private readonly gateway: ModelGateway,
    private readonly wsHub?: RealtimeWsHub | undefined,
    private readonly onRunSpawned?: (() => void) | undefined,
    options?: {
      readonly dataDir?: string | undefined;
      readonly projector?: IdentityAndMarkdownProjector | undefined;
      readonly capabilityBridge?: CapabilityBridge | undefined;
      readonly compactor?: ThreadCompactor | undefined;
      readonly runControl?: RunControlFn | undefined;
      readonly quiesceRunSandboxJobs?: QuiesceRunSandboxJobsFn | undefined;
      readonly progress?: ThreadProgressCoordinator | undefined;
      readonly pluginFetchArchive?:
        ((input: { readonly url: string; readonly sha256: string }) => Promise<Buffer>) | undefined;
      readonly runtimeProfiles?:
        (() => Promise<readonly AgentProfileCard[]> | readonly AgentProfileCard[]) | undefined;
      readonly sandboxStatus?:
        | (() =>
            | SandboxRuntimeStatus
            | null
            | undefined
            | Promise<SandboxRuntimeStatus | null | undefined>)
        | undefined;
    },
  ) {
    this.runtimeDataDir = options?.dataDir ?? mkdtempSync(join(tmpdir(), 'ailora-router-data-'));
    this.runtimeProjector = options?.projector;
    this.capabilityBridge = options?.capabilityBridge;
    this.runControl = options?.runControl;
    this.quiesceRunSandboxJobs = options?.quiesceRunSandboxJobs;
    this.progress = options?.progress;
    this.pluginFetchArchive = options?.pluginFetchArchive;
    this.runtimeProfiles = options?.runtimeProfiles;
    this.sandboxStatus = options?.sandboxStatus;
    this.compactor = options?.compactor ?? new ThreadCompactor(db, gateway);
  }

  setRuntimeContext(ctx: {
    readonly dataDir?: string | undefined;
    readonly projector?: IdentityAndMarkdownProjector | undefined;
    readonly capabilityBridge?: CapabilityBridge | undefined;
  }): void {
    if (ctx.dataDir) this.runtimeDataDir = ctx.dataDir;
    if (ctx.projector) this.runtimeProjector = ctx.projector;
    if (ctx.capabilityBridge) this.capabilityBridge = ctx.capabilityBridge;
  }

  getActiveStreamSnapshot(threadId: string): {
    readonly stream_id: string;
    readonly text: string;
    readonly started_at: string;
  } | null {
    const active = this.activeStreamBuffers.get(threadId);
    if (!active) return null;
    return {
      stream_id: active.streamId,
      text: active.text,
      started_at: active.startedAt,
    };
  }

  stopThreadGeneration(
    threadId: string,
    nowIso = new Date().toISOString(),
  ): {
    readonly stopped: boolean;
    readonly streamId: string | null;
  } {
    const active = this.activeThreadAbort.get(threadId);
    if (!active) {
      return { stopped: false, streamId: null };
    }
    active.abortController.abort();
    this.activeThreadAbort.delete(threadId);

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE active_streams
           SET status = 'stopped', abort_requested_at = ?, updated_at = ?
           WHERE stream_id = ? AND status = 'streaming'`,
        )
        .run(nowIso, nowIso, active.streamId);
    });
    this.wsHub?.emitPresence('idle', nowIso);
    return { stopped: true, streamId: active.streamId };
  }

  private systemNoticeOutcome(
    userMessage: MessageRow,
    threadId: string,
    notice: SystemNotice,
    nowIso: string,
  ): HandleTurnOutcome {
    this.wsHub?.broadcastFrame({
      kind: 'system.notice',
      thread_id: threadId,
      ...notice,
    });
    this.wsHub?.flushPendingEvents();
    void nowIso;
    return {
      deduplicated: false,
      kind: 'system_notice',
      userMessage,
      notice,
    };
  }

  private chatErrorOutcome(
    userMessage: MessageRow,
    threadId: string,
    streamId: string,
    error: TurnErrorState,
  ): HandleTurnOutcome {
    this.wsHub?.broadcastFrame({
      kind: 'chat.error',
      thread_id: threadId,
      stream_id: streamId,
      error,
    });
    this.wsHub?.flushPendingEvents();
    return {
      deduplicated: false,
      kind: 'turn_error',
      userMessage,
      streamId,
      error,
    };
  }

  async handleUserTurn(input: HandleTurnInput): Promise<HandleTurnOutcome> {
    const cleanText = input.text.trim();
    const resolvedAttachments = resolveAttachmentMetaList(this.db, input.attachments);
    const resolvedRefs = Array.isArray(input.refs) ? input.refs.slice(0, 12) : [];
    if (!cleanText && resolvedAttachments.length === 0 && resolvedRefs.length === 0) {
      throw new AiloraError('ERR_VALIDATION', 'Message text, reference, or attachment is required');
    }

    const threadRow = this.db
      .prepare('SELECT id, kind, title FROM threads WHERE id = ?')
      .get(input.threadId) as { id: string; kind: 'main' | 'branch'; title: string } | undefined;
    if (!threadRow) {
      throw new AiloraError('ERR_NOT_FOUND', `Thread "${input.threadId}" not found`);
    }

    if (input.clientMutationId) {
      const duplicate = this.db
        .prepare('SELECT * FROM messages WHERE client_mutation_id = ?')
        .get(input.clientMutationId) as MessageRow | undefined;
      if (duplicate) {
        return {
          deduplicated: true,
          kind: 'direct_reply',
          userMessage: duplicate,
        };
      }
    }

    const userCreatedAt = new Date().toISOString();
    const traceId = input.traceId ?? `tr_${randomUUID()}`;
    const displayFallbackText =
      cleanText ||
      [
        ...resolvedRefs.map((r) => `[${r.title}]`),
        ...resolvedAttachments.map((a) => `[${a.title}]`),
      ].join(' ');

    const quoteBlock = buildQuotedMessageBlock(this.db, input.threadId, input.quote);
    const userMsg = this.insertMessage(
      input.threadId,
      'user',
      {
        text: cleanText,
        ...(input.quote ? { quote: input.quote } : {}),
        ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        ...(resolvedRefs.length > 0 ? { refs: resolvedRefs } : {}),
      },
      {
        clientMutationId: input.clientMutationId,
        nowIso: userCreatedAt,
      },
    );

    // Auto-dismiss any lingering non-approval interactive slips once the user keeps chatting
    dismissPendingNonBlockingCards(this.db, input.threadId, userCreatedAt);

    // Check active runs or active stream for natural conversational interruption/stop
    const activeRuns = this.db
      .prepare(
        `SELECT id, title, status FROM runs
         WHERE thread_id = ? AND parent_run_id IS NULL
           AND agent_role <> 'verifier'
           AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused')
         ORDER BY updated_at DESC LIMIT 6`,
      )
      .all(input.threadId) as Array<{ id: string; title: string; status: string }>;

    const control = resolveTurnControl(
      cleanText || displayFallbackText,
      input.forceDurableRun === true,
    );

    if (
      (control.kind === 'stop' || isConversationalStopIntent(cleanText)) &&
      activeRuns.length === 0 &&
      this.activeThreadAbort.has(input.threadId)
    ) {
      this.stopThreadGeneration(input.threadId, userCreatedAt);
      const stopIso = nextCausalIso(userCreatedAt);
      this.wsHub?.emitPresence('idle', stopIso);
      return this.systemNoticeOutcome(userMsg, input.threadId, { notice: 'turn_stopped' }, stopIso);
    }

    const wantsPause = isConversationalPauseIntent(cleanText);
    if (
      (wantsPause || control.kind === 'stop' || isConversationalStopIntent(cleanText)) &&
      activeRuns.length > 0
    ) {
      const isExplicitSlashStop = control.kind === 'stop';
      if (wantsPause) {
        const pauseIso = nextCausalIso(userCreatedAt);
        if (activeRuns.length > 1) {
          this.wsHub?.emitPresence('idle', pauseIso);
          return this.systemNoticeOutcome(
            userMsg,
            input.threadId,
            {
              notice: 'need_run_choice',
              run_titles: activeRuns.map((r) => r.title),
            },
            pauseIso,
          );
        }
        const target = activeRuns[0]!;
        if (target.status === 'paused') {
          this.wsHub?.emitPresence('idle', pauseIso);
          return this.systemNoticeOutcome(
            userMsg,
            input.threadId,
            { notice: 'run_already_paused' },
            pauseIso,
          );
        }
        let pausedOk = false;
        if (this.runControl) {
          const res = await this.runControl({ runId: target.id, action: 'pause' });
          pausedOk = res.ok;
        } else if (target.status === 'queued') {
          try {
            this.runStore.transitionRun(target.id, 'paused', {
              reason: 'user_paused',
              nextStep: 'resume_worker',
              checkpointState: { paused_reason: 'user_paused', paused_at: pauseIso },
              nowIso: pauseIso,
            });
            pausedOk = true;
          } catch {
            pausedOk = false;
          }
        }
        this.wsHub?.emitPresence('idle', pauseIso);
        return this.systemNoticeOutcome(
          userMsg,
          input.threadId,
          { notice: pausedOk ? 'run_paused' : 'run_pause_blocked' },
          pauseIso,
        );
      }

      if (
        !isExplicitSlashStop &&
        activeRuns.length > 1 &&
        this.activeThreadAbort.has(input.threadId)
      ) {
        // Reply stream can be stopped immediately, but ambiguous task cancellation asks first.
        this.stopThreadGeneration(input.threadId, userCreatedAt);
      }
      if (!isExplicitSlashStop && activeRuns.length > 1) {
        const stopIso = nextCausalIso(userCreatedAt);
        this.wsHub?.emitPresence('idle', stopIso);
        return this.systemNoticeOutcome(
          userMsg,
          input.threadId,
          {
            notice: 'need_run_choice',
            run_titles: activeRuns.map((r) => r.title),
          },
          stopIso,
        );
      }
      if (this.activeThreadAbort.has(input.threadId)) {
        this.stopThreadGeneration(input.threadId, userCreatedAt);
      }
      const stopRunExplicitly = async (runIdToStop: string): Promise<void> => {
        if (this.runControl) {
          try {
            const result = await this.runControl({ runId: runIdToStop, action: 'cancel' });
            if (result.ok) return;
          } catch {
            // Fall back to the store-level stop below.
          }
        }
        this.runStore.requestExplicitStop(runIdToStop);
        await this.quiesceRunSandboxJobs?.([runIdToStop]);
      };
      for (const ar of activeRuns) {
        try {
          await stopRunExplicitly(ar.id);
        } catch {
          // Run may have finished concurrently
        }
        const descendantRuns = this.db
          .prepare(
            `WITH RECURSIVE run_tree(id) AS (
               SELECT id FROM runs WHERE parent_run_id = ?
               UNION ALL
               SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
             )
             SELECT id FROM run_tree`,
          )
          .all(ar.id) as Array<{ id: string }>;
        for (const cr of descendantRuns) {
          try {
            await stopRunExplicitly(cr.id);
          } catch {
            // ignore already-terminal descendants
          }
        }
      }
      const stopIso = nextCausalIso(userCreatedAt);
      this.wsHub?.emitPresence('idle', stopIso);
      return this.systemNoticeOutcome(userMsg, input.threadId, { notice: 'run_stopped' }, stopIso);
    }

    // Interrupt active in-flight stream immediately when the user sends a new message freely
    if (this.activeThreadAbort.has(input.threadId)) {
      this.stopThreadGeneration(input.threadId, userCreatedAt);
    }

    // Explicit steer delivery intent (if supplied) steers the latest active thread Worker
    if (input.deliveryIntent === 'steer') {
      const activeRun = activeRuns[0];
      if (activeRun && cleanText) {
        enqueueSteer(this.db, {
          runId: activeRun.id,
          threadId: input.threadId,
          instruction: cleanText,
          nowIso: nextCausalIso(userCreatedAt),
        });
      }
    }
    if (threadRow.kind === 'branch' && isPlaceholderBranchTitle(threadRow.title)) {
      const quickTitle = deriveConciseBranchTitle(displayFallbackText);
      const titleIso = nextCausalIso(userCreatedAt);
      withImmediateTx(this.db, () => {
        this.db
          .prepare('UPDATE threads SET title = ?, updated_at = ? WHERE id = ?')
          .run(quickTitle, titleIso, input.threadId);
        appendEventLog(this.db, {
          eventType: 'settings.updated',
          entityType: 'thread',
          entityId: input.threadId,
          payload: { thread_id: input.threadId, title: quickTitle },
          createdAt: titleIso,
        });
      });
      this.wsHub?.flushPendingEvents();

      if (this.gateway.isTierReady('fast_cheap') || this.gateway.isTierReady('balanced')) {
        void this.refineBranchTitleAsync(input.threadId, displayFallbackText, traceId);
      }
    }

    if (control.kind === 'stop') {
      const replyIso = nextCausalIso(userCreatedAt);
      return this.systemNoticeOutcome(
        userMsg,
        input.threadId,
        { notice: 'no_active_turn' },
        replyIso,
      );
    }

    const durableIntent: {
      readonly intent: string;
      readonly title?: string | undefined;
      readonly sopId?: string | undefined;
      readonly adapter: WorkerAdapterKind;
      readonly stage: 'control_run';
    } | null =
      control.kind === 'run'
        ? {
            intent: control.intent || displayFallbackText,
            adapter: 'builtin',
            stage: 'control_run',
          }
        : null;

    if (durableIntent) {
      const cleanIntent = durableIntent.intent.trim();
      const isBoardIntent =
        /^(?:我要创建一个应用|创建一个应用|帮我(?:加|建|做|新建|创建)一个?(?:画板|应用)|Help me create (?:a board|an app))/i.test(
          cleanIntent,
        );
      const isDocumentRequest =
        /(?:文档|文件|文章|报告|笔记|散文|手册|\.md\b|\bmd\b|markdown)/i.test(cleanIntent);
      const fullIntent = cleanIntent;
      const replyIso = nextCausalIso(userCreatedAt);
      const spawned = this.runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: input.clientMutationId ?? `turn:${userMsg.id}`,
          trace_id: traceId,
          thread_id: input.threadId,
          session_key: `ailora:web:${input.threadId}`,
          title:
            durableIntent.title?.trim() ||
            (isBoardIntent ? `新建应用 · ${cleanIntent.slice(0, 24)}` : cleanIntent.slice(0, 64)),
          intent: fullIntent,
          acceptance_criteria: [],
          mode: durableIntent.sopId ? 'sop' : 'react',
          ...(durableIntent.sopId ? { sop_id: durableIntent.sopId } : {}),
          credential_scope: [],
          constraints: {
            max_rounds: 12,
            max_cost_usd: 1.0,
            timeout_ms: 3_600_000,
            durability: 'async',
          },
          input_refs: [],
          worker_label: WORKER_ADAPTER_LABELS[durableIntent.adapter],
          worker_role: durableIntent.sopId ? 'sop' : 'lead',
        },
        replyIso,
      );

      withImmediateTx(this.db, () => {
        if (durableIntent.adapter !== 'builtin') {
          this.db
            .prepare('UPDATE runs SET worker_adapter = ?, updated_at = ? WHERE id = ?')
            .run(durableIntent.adapter, replyIso, spawned.run.id);
        }
        this.db
          .prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES (?, 'task_meta', ?, ?)
             ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          )
          .run(
            spawned.run.id,
            JSON.stringify({
              task_kind: isBoardIntent
                ? 'interactive_app'
                : isDocumentRequest
                  ? 'document'
                  : 'general',
              route_stage: durableIntent.stage,
              intent: fullIntent,
            }),
            replyIso,
          );
      });

      const notice: SystemNotice = {
        notice: 'run_started',
        run_id: spawned.run.id,
        run_kind: isBoardIntent ? 'app' : isDocumentRequest ? 'document' : 'general',
      };
      this.wsHub?.broadcastFrame({
        kind: 'system.notice',
        thread_id: input.threadId,
        ...notice,
      });
      this.wsHub?.flushPendingEvents();
      this.onRunSpawned?.();
      return {
        deduplicated: false,
        kind: 'durable_run',
        userMessage: userMsg,
        run: spawned.run,
        notice,
      };
    }

    if (!this.gateway.isTierReady('balanced')) {
      return this.chatErrorOutcome(userMsg, input.threadId, `stream_${randomUUID()}`, {
        code: 'model_unavailable',
        retryable: false,
      });
    }

    // Flush user message immediately before acquiring turn lock so reloads never lose messages
    this.wsHub?.flushPendingEvents();

    const priorLock = this.threadTurnLocks.get(input.threadId) ?? Promise.resolve();
    let releaseTurnLock!: () => void;
    const currentTurnGate = new Promise<void>((resolve) => {
      releaseTurnLock = resolve;
    });
    const chainedTail = priorLock.then(() => currentTurnGate);
    this.threadTurnLocks.set(input.threadId, chainedTail);
    await priorLock;

    const streamId = `str_${randomUUID()}`;
    const abortController = new AbortController();
    const streamStartIso = nextCausalIso(userCreatedAt);
    this.activeThreadAbort.set(input.threadId, { streamId, abortController });
    this.activeStreamBuffers.set(input.threadId, {
      streamId,
      text: '',
      startedAt: streamStartIso,
    });

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO active_streams (
             stream_id, thread_id, run_id, status, last_seq, created_at, updated_at
           ) VALUES (?, ?, NULL, 'streaming', 0, ?, ?)`,
        )
        .run(streamId, input.threadId, streamStartIso, streamStartIso);
    });

    if (this.donePresenceTimer) {
      clearTimeout(this.donePresenceTimer);
      this.donePresenceTimer = null;
    }
    this.wsHub?.emitPresence('thinking', streamStartIso);
    this.wsHub?.flushPendingEvents();

    const emittedBlocks: ContentBlock[] = [];
    const emittedDeclarativeBlockIds = new Set<string>();
    const executedTools: string[] = [];
    const pendingTurnCards: DeferredTurnCard[] = [];
    let deskStateChanged = false;
    const executedToolDetails: Array<{
      readonly name: string;
      readonly summary: string;
      readonly ok: boolean;
      readonly meta?: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    let actionTurn = false;
    const receiptLedger = new ActionReceiptLedger({
      db: this.db,
      turnId: streamId,
      threadId: input.threadId,
    });

    const mainTools = toolsForProfile(
      createInteractionAgentTools({
        db: this.db,
        runStore: this.runStore,
        threadId: input.threadId,
        traceId,
        sourceText: cleanText || displayFallbackText,
        sourceMessageId: userMsg.id,
        dataDir: this.runtimeDataDir,
        flushEvents: () => this.wsHub?.flushPendingEvents(),
        capabilityBridge: this.capabilityBridge,
        pluginFetchArchive: this.pluginFetchArchive,
        runtimeProfiles: this.runtimeProfiles,
        projector: this.runtimeProjector,
        onRunSpawned: this.onRunSpawned,
        runControl: this.runControl,
        ...(this.quiesceRunSandboxJobs
          ? { quiesceRunSandboxJobs: this.quiesceRunSandboxJobs }
          : {}),
        onProgress: (event) => this.progress?.note(event),
        deferCardPersistence: true,
        onDeferredCard: (card) => {
          pendingTurnCards.push(card);
        },
        onDeskStateChanged: () => {
          deskStateChanged = true;
        },
        onBlocksEmitted: (blocks) => {
          for (const b of blocks) emittedBlocks.push(b);
        },
        emittedDeclarativeBlockIds,
        onToolExecuted: (info) => {
          executedToolDetails.push(info);
        },
      }),
      'main',
    );
    const tools = wrapToolsWithActionReceipts(mainTools, receiptLedger, {
      onSideEffectToolStart: () => {
        actionTurn = true;
      },
    });

    const routeMeta = this.gateway.getPrimaryRouteMeta('dialogue', 'balanced');
    const toolSchemasJson = JSON.stringify(Object.keys(tools));
    const toolDefinitionsText = serializeToolDefinitionsForBudget(tools);
    const currentUserContent = buildUserContentParts(
      this.db,
      this.runtimeDataDir,
      [quoteBlock, cleanText].filter(Boolean).join('\n\n'),
      resolvedAttachments,
      routeMeta.inferred.capabilities,
      resolvedRefs,
    );
    let replyText = '';
    let chunkSeq = 0;
    let turnError: TurnErrorState | undefined;

    try {
      // ADR-0070 Tier 0: assess the full context ledger (frozen prefix, tools, episodes,
      // pinned facts, raw history, recalled claims, memory delta, attachments, current turn),
      // compact at the 75% high-water mark toward the 40% low-water target, then re-check.
      // ADR-0086: resolve fresh async sandbox/package capability truth instead of freezing a
      // stale synchronous probe snapshot into the main Agent prompt.
      let runtimeSandboxStatus: SandboxRuntimeStatus | null | undefined;
      try {
        runtimeSandboxStatus = await this.sandboxStatus?.();
      } catch {
        runtimeSandboxStatus = undefined;
      }
      const loadCurrentContext = () =>
        loadTurnAgentContext(
          this.db,
          this.steward,
          this.runtimeDataDir,
          displayFallbackText,
          input.threadId,
          currentUserContent,
          toolSchemasJson,
          routeMeta.inferred.capabilities,
          userMsg.id,
          routeMeta.inferred.contextWindow,
          toolDefinitionsText,
          runtimeSandboxStatus,
        );
      let context = loadCurrentContext();
      let compactionAttempts = 0;
      while (
        (context.contextBudget.shouldCompactSoft || context.contextBudget.shouldCompactHard) &&
        compactionAttempts < 4
      ) {
        const compacted = await this.compactor.compactThread({
          threadId: input.threadId,
          traceId,
          contextWindow: routeMeta.inferred.contextWindow,
          baseParts: context.baseBudgetParts,
          excludeMessageId: userMsg.id,
        });
        if (!compacted.compacted) break;
        compactionAttempts += 1;
        context = loadCurrentContext();
      }
      if (context.contextBudget.shouldCompactHard) {
        // Fail closed instead of silently streaming an over-hard-limit prompt.
        throw new AiloraError(
          'ERR_INTERNAL',
          'Context hard limit remains exceeded after compaction',
        );
      }
      const systemPrompt = [
        context.promptParts.immutablePrefix,
        AILORA_DIRECT_TURN_RESPONSE_CONTRACT,
        context.promptParts.semiStaticAnchor,
      ]
        .filter(Boolean)
        .join('\n\n');
      const allowReplacementChar = requestMentionsReplacementChar(
        context.modelMessages,
        cleanText || displayFallbackText,
      );

      const handle = await this.gateway.streamText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
        usageScope: 'main_turn',
        traceId,
        cacheKey: `ailora:${input.threadId}:${context.promptParts.prefixSha256.slice(0, 16)}`,
        system: systemPrompt,
        messages: context.modelMessages,
        tools,
        outputSchema: MainTurnResponseSchema,
        maxSteps: 6,
        onStepFinish: ({ toolNames }) => {
          if (toolNames.length > 0) {
            for (const tn of toolNames) executedTools.push(tn);
            this.wsHub?.emitPresence('working', new Date().toISOString());
          }
        },
        onToolExecutionStart: ({ toolName, input }) => {
          const meta = toolMetadataFor(toolName);
          if (meta && !meta.read_only && !isNoEffectToolCall(toolName, input)) {
            actionTurn = true;
          }
        },
        abortSignal: abortController.signal,
      });

      const sanitizer = createReplyTextProjector({ allowReplacementChar });
      const emitVisibleDelta = (delta: string) => {
        if (!delta || abortController.signal.aborted) return;
        if (chunkSeq === 0) {
          this.wsHub?.emitPresence('working', new Date().toISOString());
        }
        replyText += delta;
        const buf = this.activeStreamBuffers.get(input.threadId);
        if (buf && buf.streamId === streamId) {
          buf.text = replyText;
        }
        this.wsHub?.broadcastFrame({
          kind: 'chat.delta',
          stream_id: streamId,
          thread_id: input.threadId,
          chunk_seq: chunkSeq,
          text: delta,
          done: false,
        });
        this.db
          .prepare('UPDATE active_streams SET last_seq = ?, updated_at = ? WHERE stream_id = ?')
          .run(chunkSeq + 1, new Date().toISOString(), streamId);
        chunkSeq += 1;
      };

      // ADR-0041 §7 dual-mode streaming:
      // - Pure chat (no side-effect tool executed): extract partial reply_text from the structured
      //   JSON stream and emit immediately (zero full-envelope buffering).
      // - Action turn (a side-effect tool actually invoked): stop streaming and buffer the final
      //   validated response + runtime confirmation segment until receipts are persisted.
      let rawModelText = '';
      let streamedPartialText = '';
      let streamBlockedByClaims = false;
      let pendingWhitespace = '';
      const emitStreamVisible = (chunk: string) => {
        if (!chunk) return;
        let combined = pendingWhitespace + chunk;
        pendingWhitespace = '';
        const trailing = /\s+$/.exec(combined);
        if (trailing) {
          pendingWhitespace = trailing[0];
          combined = combined.slice(0, trailing.index);
        }
        if (!combined) return;
        combined = normalizeReplyWhitespace(combined);
        if (!replyText) combined = combined.replace(/^\s+/, '');
        if (combined) emitVisibleDelta(combined);
      };
      for await (const delta of handle.textStream) {
        if (abortController.signal.aborted) break;
        rawModelText += delta;
        if (actionTurn) continue;
        const partialEnvelope = await inspectPartialTurnEnvelope(rawModelText);
        if (partialEnvelope.prefixState === 'blocked') streamBlockedByClaims = true;
        if (streamBlockedByClaims || partialEnvelope.prefixState !== 'pure') continue;
        if (
          partialEnvelope.replyText.length > streamedPartialText.length &&
          partialEnvelope.replyText.startsWith(streamedPartialText)
        ) {
          const nextRaw = partialEnvelope.replyText.slice(streamedPartialText.length);
          streamedPartialText = partialEnvelope.replyText;
          emitStreamVisible(sanitizer.push(nextRaw));
        }
      }
      if (!actionTurn && !streamBlockedByClaims) {
        emitStreamVisible(sanitizer.flush());
      }

      if (!abortController.signal.aborted) {
        const finalized = await handle.finalize();
        const preliminaryText = finalized.text.trim() ? finalized.text : rawModelText;
        const receiptContext = {
          turnId: streamId,
          threadId: input.threadId,
        };
        let validation = validateMainTurnResponse(
          preliminaryText,
          receiptLedger.list(),
          receiptContext,
        );
        let validationRetried = false;
        if (!validation.ok) {
          validationRetried = true;
          // A malformed final envelope must not silently strip the tools the model still
          // needs to finish this turn (for example asking the user a structured question).
          // Only recover with tools when nothing was executed or emitted yet: side-effect
          // tools/cards that already ran are referenced by receipts and must never be
          // replayed by a correction retry.
          const canRetryWithTools =
            receiptLedger.list().length === 0 &&
            pendingTurnCards.length === 0 &&
            emittedBlocks.length === 0 &&
            !actionTurn;
          try {
            const correctionMessages: ModelMessage[] = [
              ...context.modelMessages,
              ...(preliminaryText.trim()
                ? [{ role: 'assistant' as const, content: preliminaryText }]
                : []),
              {
                role: 'user' as const,
                content: buildStructuredTurnCorrectionPrompt(
                  validation.issues,
                  receiptLedger.list(),
                  { toolsAvailable: canRetryWithTools },
                ),
              },
            ];
            const retryHandle = await this.gateway.streamText({
              tier: 'balanced',
              scenario: 'dialogue',
              plane: 'interaction',
              usageScope: 'main_turn',
              traceId,
              cacheKey: `ailora:${input.threadId}:${context.promptParts.prefixSha256.slice(0, 16)}`,
              system: systemPrompt,
              messages: correctionMessages,
              outputSchema: MainTurnResponseSchema,
              ...(canRetryWithTools
                ? {
                    tools,
                    maxSteps: 6,
                    onStepFinish: ({ toolNames }) => {
                      if (toolNames.length > 0) {
                        for (const tn of toolNames) executedTools.push(tn);
                        this.wsHub?.emitPresence('working', new Date().toISOString());
                      }
                    },
                    onToolExecutionStart: ({ toolName, input }) => {
                      const meta = toolMetadataFor(toolName);
                      if (meta && !meta.read_only && !isNoEffectToolCall(toolName, input)) {
                        actionTurn = true;
                      }
                    },
                  }
                : { maxSteps: 1 }),
              abortSignal: abortController.signal,
            });
            let retryRawText = '';
            for await (const delta of retryHandle.textStream) {
              if (abortController.signal.aborted) break;
              retryRawText += delta;
            }
            if (!abortController.signal.aborted) {
              const retryFinalized = await retryHandle.finalize();
              validation = validateMainTurnResponse(
                retryRawText.trim() ? retryRawText : retryFinalized.text,
                receiptLedger.list(),
                receiptContext,
              );
            }
          } catch {
            validation = { ok: false, issues: ['correction_retry_failed'] };
          }
        }

        let validatedReply = '';
        if (validation.ok && validation.response) {
          const sanitizedReply = projectReplyText(validation.response.reply_text, {
            allowReplacementChar,
          });
          if (
            !sanitizedReply.trim() &&
            pendingTurnCards.length === 0 &&
            emittedBlocks.length === 0
          ) {
            turnError = { code: 'turn_response_invalid', retryable: true };
          } else {
            // First-pass pure-chat streaming already emitted the canonical text to the user;
            // persist that exact text only when it matches the validated/sanitized response.
            validatedReply =
              !actionTurn &&
              !validationRetried &&
              replyText.trim().length > 0 &&
              normalizeReplyWhitespace(replyText).trim() === sanitizedReply
                ? replyText
                : sanitizedReply;
          }
        } else {
          turnError = { code: 'turn_response_invalid', retryable: true };
        }

        if (!turnError) {
          const comparableEmitted = normalizeReplyWhitespace(replyText).trim();
          if (comparableEmitted) {
            const delta = reconcileStreamedReplyDelta(replyText, validatedReply);
            if (delta) {
              // Append only the reconciled suffix/correction so persisted text stays identical
              // to what was streamed (no chat.delta.replace retraction).
              emitVisibleDelta(delta);
            } else if (validatedReply === comparableEmitted) {
              replyText = validatedReply;
            }
          } else if (validatedReply) {
            emitVisibleDelta(validatedReply);
          }
        }
      }

      if (turnError) {
        this.chatErrorOutcome(userMsg, input.threadId, streamId, turnError);
      } else {
        this.wsHub?.broadcastFrame({
          kind: 'chat.delta',
          stream_id: streamId,
          thread_id: input.threadId,
          chunk_seq: chunkSeq,
          text: '',
          done: true,
        });
      }

      const doneIso = nextCausalIso(userCreatedAt);
      const wasAborted = abortController.signal.aborted;

      const directRunId: string | undefined = undefined;
      const hasNonChatExecution = executedToolDetails.some((entry) =>
        toolRequiresRecordedRun(entry.name),
      );
      let recordedRunId: string | undefined;
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            'UPDATE active_streams SET status = ?, error_code = ?, updated_at = ? WHERE stream_id = ?',
          )
          .run(
            wasAborted ? 'stopped' : turnError ? 'failed' : 'completed',
            turnError ? `ERR_${turnError.code.toUpperCase()}` : null,
            doneIso,
            streamId,
          );

        if (!wasAborted && hasNonChatExecution) {
          const createdRunId = `run_${randomUUID()}`;
          recordedRunId = createdRunId;
          const runTitle = projectModelText(
            executedToolDetails[0]?.summary || displayFallbackText || '案头随手办理',
            { stripXmlTags: true },
          ).slice(0, 64);

          this.db
            .prepare(
              `INSERT INTO runs (
                 id, thread_id, idempotency_key, trace_id, title, mode, sop_id,
                 status, current_round, max_rounds, created_at, updated_at, completed_at
               ) VALUES (?, ?, ?, ?, ?, 'react', NULL, 'completed', 1, 6, ?, ?, ?)`,
            )
            .run(
              createdRunId,
              input.threadId,
              `turn_${traceId}`,
              traceId,
              runTitle,
              streamStartIso,
              doneIso,
              doneIso,
            );

          executedToolDetails.forEach((entry, idx) => {
            this.db
              .prepare(
                `INSERT INTO run_steps (
                   id, run_id, step_index, name, capability, status, idempotency_key, started_at, finished_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                `step_${randomUUID()}`,
                createdRunId,
                idx,
                projectModelText(entry.summary, { stripXmlTags: true }).slice(0, 120),
                `desk.${entry.name}`,
                entry.ok ? 'succeeded' : 'failed',
                `turn_${traceId}_${idx}`,
                streamStartIso,
                doneIso,
              );
          });

          appendEventLog(this.db, {
            eventType: 'run.updated',
            entityType: 'run',
            entityId: createdRunId,
            payload: {
              run_id: recordedRunId,
              status: 'completed',
              thread_id: input.threadId,
              title: runTitle,
            },
            createdAt: doneIso,
          });
        }
      });

      const resolvedDirectRunId = recordedRunId ?? directRunId;

      let replyMsg: MessageRow | undefined;
      const hasVisibleReply = replyText.trim().length > 0 || emittedBlocks.length > 0;
      if (!turnError && hasVisibleReply) {
        replyMsg = this.insertMessage(
          input.threadId,
          'ailora',
          {
            text: replyText,
            ...(emittedBlocks.length > 0 ? { blocks: emittedBlocks } : {}),
          },
          {
            nowIso: doneIso,
            runId: resolvedDirectRunId,
            citedClaimIds: context.recalledClaimIds,
            allowReplacementChar,
          },
        );
      } else if (turnError && emittedBlocks.length > 0) {
        replyMsg = this.insertMessage(
          input.threadId,
          'ailora',
          { text: '', blocks: emittedBlocks },
          {
            nowIso: doneIso,
            runId: resolvedDirectRunId,
            citedClaimIds: context.recalledClaimIds,
            allowReplacementChar,
          },
        );
      }
      // Persist turn-emitted interactive cards strictly AFTER Ailora's prose reply
      // so question/approval slips appear chronologically below her reply instead of jumping above it.
      if (!wasAborted && pendingTurnCards.length > 0) {
        let lastCardIso = doneIso;
        withImmediateTx(this.db, () => {
          for (const card of pendingTurnCards) {
            const cardIso = nextCausalIso(lastCardIso);
            lastCardIso = cardIso;
            this.db
              .prepare(
                `INSERT INTO interaction_cards (
                   id, thread_id, message_id, run_id, approval_id, card_kind, title,
                   questions_json, status, blocks_presence, expires_at, created_at, updated_at
                 ) VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
              )
              .run(
                card.cardId,
                input.threadId,
                card.msgId,
                card.cardKind,
                card.displayTitle,
                JSON.stringify(card.normalizedQuestions),
                card.expiresAt,
                cardIso,
                cardIso,
              );
            this.db
              .prepare(
                `INSERT INTO messages (
                   id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
                 ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
              )
              .run(card.msgId, input.threadId, JSON.stringify(card.contentPayload), cardIso);
            appendEventLog(this.db, {
              eventType: 'card.updated',
              entityType: 'card',
              entityId: card.cardId,
              payload: {
                card_id: card.cardId,
                message_id: card.msgId,
                thread_id: input.threadId,
                status: 'pending',
              },
              createdAt: cardIso,
            });
            appendEventLog(this.db, {
              eventType: 'message.created',
              entityType: 'message',
              entityId: card.msgId,
              payload: {
                message_id: card.msgId,
                thread_id: input.threadId,
                role: 'card',
                content: card.contentPayload,
              },
              createdAt: cardIso,
            });
          }
        });
      }

      if (deskStateChanged && this.runtimeProjector) {
        this.runtimeProjector.syncIdentityDocs(
          { displayName: loadCharacterState(this.db).character.display_name },
          doneIso,
        );
      }

      this.activeStreamBuffers.delete(input.threadId);
      const hasBlockingApproval =
        Number(
          (
            this.db
              .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'pending'")
              .get() as { cnt: number }
          )?.cnt ?? 0,
        ) > 0;
      if (hasBlockingApproval) {
        this.wsHub?.emitPresence('wait', doneIso);
      } else if (!wasAborted && executedTools.length > 0) {
        this.wsHub?.emitPresence('done', doneIso);
        this.donePresenceTimer = setTimeout(() => {
          this.donePresenceTimer = null;
          this.wsHub?.emitPresence('idle', new Date().toISOString());
        }, 3200);
        this.donePresenceTimer.unref?.();
      } else {
        this.wsHub?.emitPresence('idle', doneIso);
      }
      this.wsHub?.flushPendingEvents();

      // A one-shot reminder is a scheduling action, not a durable memory. Do not distill
      // "remind me in five minutes" turns into long-term claims/MEMORY.md.
      const createdOneShotCommitment = executedToolDetails.some(
        (t) => t.name === 'manage_commitment' && t.ok && t.meta?.['one_shot'] === true,
      );
      if (!wasAborted && !createdOneShotCommitment) {
        void this.steward
          .processTurnAsync({
            traceId,
            threadId: input.threadId,
            messageId: userMsg.id,
            userText: displayFallbackText,
            recentContextText: context.historyTextLines.slice(-4).join('\n'),
            nowIso: doneIso,
          })
          .then((res) => {
            if (res.extractedClaims.length > 0) {
              this.runtimeProjector?.syncIdentityDocs(
                { displayName: loadCharacterState(this.db).character.display_name },
                doneIso,
              );
            }
            this.wsHub?.flushPendingEvents();
          })
          .catch(() => undefined);

        void this.compactor
          .maybeCompactThreadAsync({
            threadId: input.threadId,
            traceId,
            contextWindow: routeMeta.inferred.contextWindow,
            baseParts: context.baseBudgetParts,
            excludeMessageId: userMsg.id,
          })
          .catch(() => undefined);
      }

      return {
        deduplicated: false,
        kind: turnError ? 'turn_error' : 'direct_reply',
        userMessage: userMsg,
        ...(replyMsg ? { replyMessage: replyMsg } : {}),
        streamId,
        ...(turnError ? { error: turnError } : {}),
      };
    } catch (error) {
      const failIso = new Date().toISOString();
      const wasAborted = abortController.signal.aborted;
      const errorCode = error instanceof AiloraError ? error.code : 'ERR_INTERNAL';
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            'UPDATE active_streams SET status = ?, error_code = ?, updated_at = ? WHERE stream_id = ?',
          )
          .run(wasAborted ? 'stopped' : 'failed', wasAborted ? null : errorCode, failIso, streamId);
      });
      this.wsHub?.emitPresence('idle', failIso);
      if (wasAborted) {
        throw error;
      }
      const turnError = turnErrorForCode(errorCode);
      return this.chatErrorOutcome(userMsg, input.threadId, streamId, turnError);
    } finally {
      this.activeThreadAbort.delete(input.threadId);
      this.activeStreamBuffers.delete(input.threadId);
      releaseTurnLock();
      if (this.threadTurnLocks.get(input.threadId) === chainedTail) {
        this.threadTurnLocks.delete(input.threadId);
      }
    }
  }

  private async refineBranchTitleAsync(
    threadId: string,
    seedText: string,
    traceId: string,
  ): Promise<void> {
    try {
      const res = await this.gateway.generateText({
        tier: 'fast_cheap',
        scenario: 'quick',
        plane: 'interaction',
        usageScope: 'sidecar',
        traceId,
        maxOutputTokens: 32,
        system:
          'Summarize the user opening message into a concise 4 to 12 character thread title in the same language. Output ONLY the plain title with zero quotes or punctuation.',
        prompt: seedText.slice(0, 400),
      });
      const refined = res.text
        .replace(/^["'「『【]+|["'」』】.。!！?？\n]+$/g, '')
        .trim()
        .slice(0, 24);
      if (refined.length >= 2) {
        const nowIso = new Date().toISOString();
        withImmediateTx(this.db, () => {
          this.db
            .prepare('UPDATE threads SET title = ?, updated_at = ? WHERE id = ?')
            .run(refined, nowIso, threadId);
          appendEventLog(this.db, {
            eventType: 'settings.updated',
            entityType: 'thread',
            entityId: threadId,
            payload: { thread_id: threadId, title: refined },
            createdAt: nowIso,
          });
        });
        this.wsHub?.flushPendingEvents();
      }
    } catch {
      // Deterministic quick title remains in place safely
    }
  }

  private insertMessage(
    threadId: string,
    role: 'user' | 'ailora' | 'card',
    content: Record<string, unknown>,
    options: {
      readonly clientMutationId?: string | undefined;
      readonly runId?: string | undefined;
      readonly nowIso?: string | undefined;
      readonly citedClaimIds?: readonly string[] | undefined;
      readonly allowReplacementChar?: boolean | undefined;
    } = {},
  ): MessageRow {
    const id = `msg_${randomUUID()}`;
    const nowIso = options.nowIso ?? new Date().toISOString();
    // ADR-0041 §8 canonical write boundary: persist already-projected text for new messages.
    const rawText = content['text'];
    const projectedContent =
      role === 'ailora' && typeof rawText === 'string'
        ? (() => {
            const cleaned = projectReplyText(rawText, {
              allowReplacementChar: options.allowReplacementChar === true,
            });
            return cleaned === rawText ? content : { ...content, text: cleaned };
          })()
        : content;
    const bodyText = typeof projectedContent['text'] === 'string' ? projectedContent['text'] : '';

    return withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at,
             cited_claim_ids_json
           ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          id,
          threadId,
          role,
          JSON.stringify(projectedContent),
          options.clientMutationId ?? null,
          options.runId ?? null,
          nowIso,
          JSON.stringify(options.citedClaimIds ?? []),
        );

      if (bodyText) {
        this.db
          .prepare('INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)')
          .run(id, threadId, bodyText);
      }

      this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(nowIso, threadId);

      appendEventLog(this.db, {
        eventType: 'message.created',
        entityType: 'message',
        entityId: id,
        payload: {
          message_id: id,
          thread_id: threadId,
          role,
          content: projectedContent,
          ...(options.runId ? { run_id: options.runId } : {}),
        },
        createdAt: nowIso,
      });

      const created = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as
        MessageRow | undefined;
      if (!created) throw new AiloraError('ERR_TX_INVARIANT', 'Missing message after insert');
      return created;
    });
  }
}

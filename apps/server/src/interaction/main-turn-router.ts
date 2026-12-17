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
  type WorkerAdapterKind,
} from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../db/index.js';
import { type ModelGateway } from '../llm/index.js';
import { projectModelText, requestMentionsReplacementChar } from '../llm/projection.js';
import { type RunRow, type RunStore } from '../orchestrator/index.js';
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
  buildSafeTurnFallback,
  buildStructuredTurnCorrectionPrompt,
  formatFinalTurnReply,
  validateMainTurnResponse,
} from './receipt-invariants.js';
import {
  createReplyTextProjector,
  normalizeReplyWhitespace,
  projectReplyText,
} from './reply-projection.js';
import { toolMetadataFor, toolRequiresRecordedRun, toolsForProfile } from './tool-metadata.js';
import { createInteractionAgentTools, type DeferredTurnCard, type RunControlFn } from './tools.js';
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
  readonly kind: 'spark' | 'durable_run' | 'direct_reply';
  readonly userMessage: MessageRow;
  readonly replyMessage?: MessageRow | undefined;
  readonly run?: RunRow | undefined;
  readonly streamId?: string | undefined;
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
  for (let length = maxOverlap; length > 0; length -= 1) {
    if (emitted.endsWith(validated.slice(0, length))) {
      return validated.slice(length);
    }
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

function buildTurnFailureReply(errorCode: string): string {
  if (errorCode === 'ERR_LLM_AUTH') {
    return '刚才模型密钥没有验证通过，这句话我先收下了。请到右上角「设置 → 模型」更新密钥后，再发我一次好吗？';
  }
  if (errorCode === 'ERR_LLM_RATE_LIMIT') {
    return '模型那边这会儿有些忙，这句话我先收下了，稍等片刻再发我一次好吗？';
  }
  if (errorCode === 'ERR_LLM_TIMEOUT') {
    return '刚才没能连上模型，回复没有生成出来。请检查一下网络或「设置 → 模型」里的配置，再试一次。';
  }
  if (errorCode === 'ERR_LLM_INVALID' || errorCode === 'ERR_LLM_UNCONFIGURED') {
    return '模型配置好像有些不对，回复没能生成。请到「设置 → 模型」检查地址和模型名称后再试。';
  }
  return '刚才生成回复时出了点状况，这句话我已经收到了。稍后再试一次，或检查一下「设置 → 模型」里的配置。';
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
  private readonly runControl?: RunControlFn | undefined;
  private readonly progress?: ThreadProgressCoordinator | undefined;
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
      readonly progress?: ThreadProgressCoordinator | undefined;
    },
  ) {
    this.runtimeDataDir = options?.dataDir ?? mkdtempSync(join(tmpdir(), 'ailora-router-data-'));
    this.runtimeProjector = options?.projector;
    this.capabilityBridge = options?.capabilityBridge;
    this.runControl = options?.runControl;
    this.progress = options?.progress;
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
      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        { text: '好，已经帮你停下来了。' },
        { nowIso: stopIso },
      );
      this.wsHub?.emitPresence('idle', stopIso);
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'direct_reply',
        userMessage: userMsg,
        replyMessage: replyMsg,
      };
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
          const list = activeRuns.map((r, idx) => `${idx + 1}. ${r.title}`).join('\n');
          const replyMsg = this.insertMessage(
            input.threadId,
            'ailora',
            { text: `现在有几件事同时在忙：\n${list}\n你想先停哪一件？` },
            { nowIso: pauseIso },
          );
          this.wsHub?.emitPresence('idle', pauseIso);
          this.wsHub?.flushPendingEvents();
          return {
            deduplicated: false,
            kind: 'direct_reply',
            userMessage: userMsg,
            replyMessage: replyMsg,
          };
        }
        const target = activeRuns[0]!;
        if (target.status === 'paused') {
          const replyMsg = this.insertMessage(
            input.threadId,
            'ailora',
            { text: '这件事已经先停着呢，想接着做时告诉我一声。' },
            { nowIso: pauseIso },
          );
          this.wsHub?.emitPresence('idle', pauseIso);
          this.wsHub?.flushPendingEvents();
          return {
            deduplicated: false,
            kind: 'direct_reply',
            userMessage: userMsg,
            replyMessage: replyMsg,
          };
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
        const replyMsg = this.insertMessage(
          input.threadId,
          'ailora',
          {
            text: pausedOk
              ? '好，先停在这儿；要接着做的时候说一声就行。'
              : target.status === 'awaiting_approval' || target.status === 'awaiting_user'
                ? '这件事正等你确认，暂时没法再暂停；要取消的话告诉我。'
                : '这件事现在没法暂停，你可以说“取消”来停下它。',
          },
          { nowIso: pauseIso },
        );
        this.wsHub?.emitPresence('idle', pauseIso);
        this.wsHub?.flushPendingEvents();
        return {
          deduplicated: false,
          kind: 'direct_reply',
          userMessage: userMsg,
          replyMessage: replyMsg,
        };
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
        const list = activeRuns.map((r, idx) => `${idx + 1}. ${r.title}`).join('\n');
        const replyMsg = this.insertMessage(
          input.threadId,
          'ailora',
          { text: `现在有几件事同时在忙：\n${list}\n你想停哪一件？` },
          { nowIso: stopIso },
        );
        this.wsHub?.emitPresence('idle', stopIso);
        this.wsHub?.flushPendingEvents();
        return {
          deduplicated: false,
          kind: 'direct_reply',
          userMessage: userMsg,
          replyMessage: replyMsg,
        };
      }
      if (this.activeThreadAbort.has(input.threadId)) {
        this.stopThreadGeneration(input.threadId, userCreatedAt);
      }
      for (const ar of activeRuns) {
        try {
          this.runStore.requestExplicitStop(ar.id);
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
            this.runStore.requestExplicitStop(cr.id);
          } catch {
            // ignore already-terminal descendants
          }
        }
      }
      const stopIso = nextCausalIso(userCreatedAt);
      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        { text: '好，已经帮你停下来了。' },
        { nowIso: stopIso },
      );
      this.wsHub?.emitPresence('idle', stopIso);
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'direct_reply',
        userMessage: userMsg,
        replyMessage: replyMsg,
      };
    }

    // Interrupt active in-flight stream immediately when the user sends a new message freely
    if (this.activeThreadAbort.has(input.threadId)) {
      this.stopThreadGeneration(input.threadId, userCreatedAt);
    }

    // Explicit steer delivery intent (if supplied) steers the latest active thread Worker
    if (input.deliveryIntent === 'steer') {
      const activeRun = activeRuns[0];
      if (activeRun && cleanText) {
        const steerIso = nextCausalIso(userCreatedAt);
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `INSERT INTO router_signals (
                 id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
                 payload_json, status, attempts, available_at, created_at, updated_at
               ) VALUES (?, 'urgent', 'chat', 'worker.steer', ?, ?, NULL, ?, 'pending', 0, ?, ?, ?)`,
            )
            .run(
              `sig_${randomUUID().slice(0, 12)}`,
              input.threadId,
              activeRun.id,
              JSON.stringify({ run_id: activeRun.id, action: 'steer', instruction: cleanText }),
              steerIso,
              steerIso,
              steerIso,
            );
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

    if (control.kind === 'spark') {
      const sparkText = control.text || displayFallbackText;
      const replyIso = nextCausalIso(userCreatedAt);
      this.steward.captureSpark({
        content: sparkText,
        sourceThreadId: input.threadId,
        sourceMessageId: userMsg.id,
        nowIso: replyIso,
      });

      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        { text: '好，我把这句话记在手边了，回头慢慢收进记忆里，不打断现在的话题。' },
        { nowIso: replyIso },
      );
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'spark',
        userMessage: userMsg,
        replyMessage: replyMsg,
      };
    }

    if (control.kind === 'stop') {
      const replyIso = nextCausalIso(userCreatedAt);
      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        { text: '现在没有在跑的事情，案头是安静的。' },
        { nowIso: replyIso },
      );
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'direct_reply',
        userMessage: userMsg,
        replyMessage: replyMsg,
      };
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

      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        {
          text: isBoardIntent
            ? '好，我这就去台下把应用做好，稍候放上书签栏。'
            : isDocumentRequest
              ? '好，我这就去写，写完放进收藏里。'
              : '好，这件事我已记下，安安静静在台下替你推进。',
        },
        { runId: spawned.run.id, nowIso: replyIso },
      );
      this.wsHub?.flushPendingEvents();
      this.onRunSpawned?.();
      return {
        deduplicated: false,
        kind: 'durable_run',
        userMessage: userMsg,
        replyMessage: replyMsg,
        run: spawned.run,
      };
    }

    if (!this.gateway.isTierReady('balanced')) {
      const replyIso = nextCausalIso(userCreatedAt);
      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        {
          text: '我收到了。现在还没接上大模型，点开右上角设置里的「模型与能力」，挑一个常用服务并填上密钥，就能立刻开始聊天。',
        },
        { nowIso: replyIso },
      );
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'direct_reply',
        userMessage: userMsg,
        replyMessage: replyMsg,
      };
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
        dataDir: this.runtimeDataDir,
        flushEvents: () => this.wsHub?.flushPendingEvents(),
        capabilityBridge: this.capabilityBridge,
        projector: this.runtimeProjector,
        onRunSpawned: this.onRunSpawned,
        runControl: this.runControl,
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
    const budget = this.compactor.assessThreadBudget(
      input.threadId,
      routeMeta.inferred.contextWindow,
    );
    if (budget.shouldCompactHard) {
      await this.compactor.compactThread({
        threadId: input.threadId,
        traceId,
        contextWindow: routeMeta.inferred.contextWindow,
      });
    }

    const toolSchemasJson = JSON.stringify(Object.keys(tools));
    const currentUserContent = buildUserContentParts(
      this.db,
      this.runtimeDataDir,
      [quoteBlock, cleanText].filter(Boolean).join('\n\n'),
      resolvedAttachments,
      routeMeta.inferred.capabilities,
      resolvedRefs,
    );
    const context = loadTurnAgentContext(
      this.db,
      this.steward,
      this.runtimeDataDir,
      displayFallbackText,
      input.threadId,
      currentUserContent,
      toolSchemasJson,
      routeMeta.inferred.capabilities,
      userMsg.id,
    );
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

    let replyText = '';
    let chunkSeq = 0;

    try {
      const handle = await this.gateway.streamText({
        tier: 'balanced',
        scenario: 'dialogue',
        plane: 'interaction',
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
                ),
              },
            ];
            const retryHandle = await this.gateway.streamText({
              tier: 'balanced',
              scenario: 'dialogue',
              plane: 'interaction',
              traceId,
              cacheKey: `ailora:${input.threadId}:${context.promptParts.prefixSha256.slice(0, 16)}`,
              system: systemPrompt,
              messages: correctionMessages,
              outputSchema: MainTurnResponseSchema,
              maxSteps: 1,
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
          const sanitizedReply = formatFinalTurnReply(
            projectReplyText(validation.response.reply_text, { allowReplacementChar }),
            receiptLedger.list(),
          );
          // First-pass pure-chat streaming already emitted the canonical text to the user;
          // persist that exact text only when it matches the validated/sanitized response.
          validatedReply =
            !actionTurn &&
            !validationRetried &&
            replyText.trim().length > 0 &&
            normalizeReplyWhitespace(replyText).trim() === sanitizedReply
              ? replyText
              : sanitizedReply;
        } else {
          validatedReply = buildSafeTurnFallback(receiptLedger.list());
        }
        if (!validatedReply.trim()) {
          validatedReply = buildSafeTurnFallback(receiptLedger.list());
        }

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
        } else {
          emitVisibleDelta(validatedReply);
        }
      }

      this.wsHub?.broadcastFrame({
        kind: 'chat.delta',
        stream_id: streamId,
        thread_id: input.threadId,
        chunk_seq: chunkSeq,
        text: '',
        done: true,
      });

      const doneIso = nextCausalIso(userCreatedAt);
      const wasAborted = abortController.signal.aborted;

      const directRunId: string | undefined = undefined;
      const hasNonChatExecution = executedToolDetails.some((entry) =>
        toolRequiresRecordedRun(entry.name),
      );
      let recordedRunId: string | undefined;
      withImmediateTx(this.db, () => {
        this.db
          .prepare('UPDATE active_streams SET status = ?, updated_at = ? WHERE stream_id = ?')
          .run(wasAborted ? 'stopped' : 'completed', doneIso, streamId);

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

      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        {
          text: replyText || (wasAborted ? '（已暂停回复）' : ''),
          ...(emittedBlocks.length > 0 ? { blocks: emittedBlocks } : {}),
        },
        {
          nowIso: doneIso,
          runId: resolvedDirectRunId,
          citedClaimIds: context.recalledClaimIds,
          allowReplacementChar,
        },
      );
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
          })
          .catch(() => undefined);
      }

      return {
        deduplicated: false,
        kind: 'direct_reply',
        userMessage: userMsg,
        replyMessage: replyMsg,
        streamId,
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
      this.wsHub?.broadcastFrame({
        kind: 'chat.delta',
        stream_id: streamId,
        thread_id: input.threadId,
        chunk_seq: chunkSeq,
        text: '',
        done: true,
      });
      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        { text: buildTurnFailureReply(errorCode) },
        { nowIso: nextCausalIso(failIso) },
      );
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'direct_reply',
        userMessage: userMsg,
        replyMessage: replyMsg,
        streamId,
      };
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
        traceId,
        maxOutputTokens: 32,
        disableReasoning: true,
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

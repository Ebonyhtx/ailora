import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, safeJsonParse, type FocusMode } from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../db/index.js';
import { buildPrefixStablePrompt, type ModelGateway } from '../llm/index.js';
import type { RunRow, RunStore } from '../orchestrator/index.js';
import {
  inferPresetFromLookPrompt,
  updateCharacterState,
  type IdentityDocRow,
  type MemorySteward,
} from '../steward/index.js';
import type { RealtimeWsHub } from './ws-hub.js';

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
  readonly clientMutationId?: string | undefined;
  readonly traceId?: string | undefined;
  readonly forceDurableRun?: boolean | undefined;
}

export interface HandleTurnOutcome {
  readonly deduplicated: boolean;
  readonly kind: 'spark' | 'durable_run' | 'direct_reply';
  readonly userMessage: MessageRow;
  readonly replyMessage?: MessageRow | undefined;
  readonly run?: RunRow | undefined;
  readonly streamId?: string | undefined;
}

function classifyTurnMode(
  text: string,
  forceDurable?: boolean,
): 'spark' | 'durable_run' | 'persona' | 'direct' {
  if (forceDurable) return 'durable_run';
  const trimmed = text.trim();
  if (/^(?:\/spark\s+|记一下[:：\s]*)/i.test(trimmed)) {
    return 'spark';
  }
  if (
    /^(?:请?把虚拟形象改成|更改虚拟形象[:：\s]*|Change companion (?:persona )?look to)/i.test(
      trimmed,
    )
  ) {
    return 'persona';
  }
  if (
    /^(?:\/run\s+|我要创建一个应用(?:关于)?|创建一个应用|做个应用|帮我(?:定时|每天|每周|在后台|自动|调研并整理|加一个?画板|建一个?画板|做个?画板|新建画板|创建画板|做个?应用|建一个?应用|加一个?应用)|Help me create (?:a board|an app))/i.test(
      trimmed,
    )
  ) {
    return 'durable_run';
  }
  return 'direct';
}

function loadPrefixContextFromDb(
  db: DatabaseSync,
  steward: MemorySteward,
  query: string,
  threadId: string,
) {
  const userState = db.prepare('SELECT focus_mode, locale FROM user_state WHERE id = 1').get() as
    { focus_mode: FocusMode; locale: string } | undefined;
  const focusMode: FocusMode = userState?.focus_mode ?? 'life';

  const identityDocs = db
    .prepare('SELECT doc_key, content_md FROM identity_docs')
    .all() as unknown as Array<Pick<IdentityDocRow, 'doc_key' | 'content_md'>>;
  const soulDoc = identityDocs.find((d) => d.doc_key === 'SOUL.md')?.content_md ?? '';
  const identityDoc = identityDocs.find((d) => d.doc_key === 'IDENTITY.md')?.content_md ?? '';

  const coreClaims = db
    .prepare(
      `SELECT text FROM claims
       WHERE status = 'active' AND tier = 'core'
       ORDER BY salience DESC LIMIT 30`,
    )
    .all() as Array<{ text: string }>;

  const summaryRow = db
    .prepare(
      `SELECT summary_md FROM thread_summaries
       WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(threadId) as { summary_md: string } | undefined;

  const recentMsgs = db
    .prepare(
      `SELECT role, content_json FROM messages
       WHERE thread_id = ? AND role IN ('user', 'ailora')
       ORDER BY created_at DESC LIMIT 8`,
    )
    .all(threadId) as Array<{ role: string; content_json: string }>;

  const recentTurnsText = recentMsgs
    .reverse()
    .map((m) => {
      const parsed = safeJsonParse<{ text?: string }>(m.content_json);
      return `${m.role === 'user' ? 'User' : 'Ailora'}: ${parsed.text ?? ''}`;
    })
    .join('\n');

  const recalled = steward.recallClaims({ query, limit: 6 }).map((item) => item.claim.text);

  return {
    focusMode,
    promptParts: buildPrefixStablePrompt({
      systemContract:
        'You are Ailora, a calm, humane, reliable personal attention steward and companion. Keep prose warm, direct, and free of engineering jargon.',
      characterPersona: `${identityDoc}\n${soulDoc}`.trim() || 'Ailora quiet desk companion.',
      toolSchemasJson: '[]',
      pinnedCoreMemory: coreClaims.map((c) => `- ${c.text}`).join('\n'),
      threadSummary: summaryRow?.summary_md,
      localTimeIso: new Date().toISOString(),
      focusMode,
      archivalClaims: recalled,
      recentTurnsText,
    }),
  };
}

/**
 * Interaction Plane Dual-Mode Turn Router (`docs/02` Plane 1 & `ADR-0014`):
 * handles instant Sparks, non-blocking Durable Run handoffs, and SQLite-backed resumable Direct Turns.
 */
export class DualModeTurnRouter {
  private readonly activeThreadAbort = new Map<
    string,
    { readonly streamId: string; readonly abortController: AbortController }
  >();

  constructor(
    private readonly db: DatabaseSync,
    private readonly runStore: RunStore,
    private readonly steward: MemorySteward,
    private readonly gateway: ModelGateway,
    private readonly wsHub?: RealtimeWsHub | undefined,
    private readonly onRunSpawned?: (() => void) | undefined,
  ) {}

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
    if (!cleanText) {
      throw new AiloraError('ERR_VALIDATION', 'Message text cannot be empty');
    }

    const threadExists = this.db
      .prepare('SELECT id FROM threads WHERE id = ?')
      .get(input.threadId) as { id: string } | undefined;
    if (!threadExists) {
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

    const nowIso = new Date().toISOString();
    const traceId = input.traceId ?? `tr_${randomUUID()}`;

    const userMsg = this.insertMessage(
      input.threadId,
      'user',
      { text: cleanText },
      {
        clientMutationId: input.clientMutationId,
        nowIso,
      },
    );

    const mode = classifyTurnMode(cleanText, input.forceDurableRun);

    if (mode === 'spark') {
      const sparkText =
        cleanText.replace(/^(?:\/spark\s+|记一下[:：\s]*)/i, '').trim() || cleanText;
      this.steward.captureSpark({
        content: sparkText,
        sourceThreadId: input.threadId,
        sourceMessageId: userMsg.id,
        nowIso,
      });

      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        { text: '记好了，我已经收进「惦记」里，不打断现在的话题。' },
        { nowIso },
      );
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'spark',
        userMessage: userMsg,
        replyMessage: replyMsg,
      };
    }

    if (mode === 'persona') {
      const lookDesc =
        cleanText
          .replace(
            /^(?:请?把虚拟形象改成|更改虚拟形象[:：\s]*|Change companion (?:persona )?look to)\s*/i,
            '',
          )
          .trim() || 'quiet minimalist desk companion';
      const inferred = inferPresetFromLookPrompt(lookDesc);
      const updated = updateCharacterState(this.db, {
        preset_id: inferred.preset_id,
        video_companion_enabled: inferred.video_companion_enabled,
        style_note: lookDesc,
        nowIso,
      });

      const presetLabelMap: Readonly<Record<string, string>> = {
        companion: '素笺默认小像',
        orb: '案头微光星环',
        cat: '案头伏案小猫',
        bot: '极简小书童',
        fox: '纸砚小狐',
        moon: '窗边半月',
      };
      const appliedLabel =
        presetLabelMap[updated.character.avatar.preset_id ?? 'companion'] ?? '素笺定制小像';

      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        {
          text: `好，我把桌角小像换成了「${appliedLabel}」（${lookDesc}），这就立在纸面左缘陪着你。`,
        },
        { nowIso },
      );
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'direct_reply',
        userMessage: userMsg,
        replyMessage: replyMsg,
      };
    }

    if (mode === 'durable_run') {
      const isBoardIntent =
        /^(?:我要创建一个应用|创建一个应用|做个应用|帮我(?:加|建|做|新建|创建)一个?(?:画板|应用)|Help me create (?:a board|an app))/i.test(
          cleanText,
        );
      const cleanIntent = cleanText.replace(/^\/run\s+/i, '');
      const spawned = this.runStore.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: input.clientMutationId ?? `turn:${userMsg.id}`,
          trace_id: traceId,
          thread_id: input.threadId,
          session_key: `ailora:web:${input.threadId}`,
          title: isBoardIntent
            ? `新建应用 · ${cleanIntent.slice(0, 24)}`
            : cleanIntent.slice(0, 64),
          intent: cleanIntent,
          acceptance_criteria: [],
          mode: 'react',
          credential_scope: [],
          constraints: {
            max_rounds: 12,
            max_cost_usd: 1.0,
            timeout_ms: 3_600_000,
            durability: 'async',
          },
          input_refs: [],
        },
        nowIso,
      );

      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        {
          text: isBoardIntent
            ? '好，我这就去台下把应用做好，稍候放上书签栏。'
            : '好，这件事我已记下，安安静静在台下替你推进。',
        },
        { runId: spawned.run.id, nowIso },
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
      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        {
          text: '我收到了。现在还没接上大模型，点开右上角设置里的「模型」，挑一个常用服务并填上密钥，就能立刻开始聊天。',
        },
        { nowIso },
      );
      this.wsHub?.flushPendingEvents();
      return {
        deduplicated: false,
        kind: 'direct_reply',
        userMessage: userMsg,
        replyMessage: replyMsg,
      };
    }

    // Direct Turn: stream via ModelGateway, persist deltas in active_streams, zero Run noise.
    const streamId = `str_${randomUUID()}`;
    const abortController = new AbortController();
    this.activeThreadAbort.set(input.threadId, { streamId, abortController });

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO active_streams (
             stream_id, thread_id, run_id, status, last_seq, created_at, updated_at
           ) VALUES (?, ?, NULL, 'streaming', 0, ?, ?)`,
        )
        .run(streamId, input.threadId, nowIso, nowIso);
    });

    this.wsHub?.emitPresence('listening', nowIso);
    this.wsHub?.flushPendingEvents();

    const context = loadPrefixContextFromDb(this.db, this.steward, cleanText, input.threadId);
    const systemPrompt = [context.promptParts.immutablePrefix, context.promptParts.semiStaticAnchor]
      .filter(Boolean)
      .join('\n\n');
    const promptBody = `${context.promptParts.dynamicSuffix}\n\n<current_user_message>\n${cleanText}\n</current_user_message>`;

    let replyText = '';
    let chunkSeq = 0;

    try {
      const handle = await this.gateway.streamText({
        tier: 'balanced',
        plane: 'interaction',
        traceId,
        system: systemPrompt,
        prompt: promptBody,
        abortSignal: abortController.signal,
      });

      for await (const delta of handle.textStream) {
        if (abortController.signal.aborted) break;
        replyText += delta;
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
      }

      if (!abortController.signal.aborted) {
        const finalized = await handle.finalize();
        if (!replyText && finalized.text) {
          replyText = finalized.text;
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

      const doneIso = new Date().toISOString();
      const wasAborted = abortController.signal.aborted;

      withImmediateTx(this.db, () => {
        this.db
          .prepare('UPDATE active_streams SET status = ?, updated_at = ? WHERE stream_id = ?')
          .run(wasAborted ? 'stopped' : 'completed', doneIso, streamId);
      });

      const replyMsg = this.insertMessage(
        input.threadId,
        'ailora',
        { text: replyText || (wasAborted ? '（已暂停回复）' : '') },
        { nowIso: doneIso },
      );

      this.wsHub?.emitPresence('idle', doneIso);
      this.wsHub?.flushPendingEvents();

      if (!wasAborted) {
        // Non-blocking background Steward post-turn capture (errors swallowed safely into audit/no-op).
        void this.steward
          .processTurnAsync({
            traceId,
            threadId: input.threadId,
            messageId: userMsg.id,
            userText: cleanText,
            nowIso: doneIso,
          })
          .then(() => {
            this.wsHub?.flushPendingEvents();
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
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            "UPDATE active_streams SET status = 'failed', error_code = ?, updated_at = ? WHERE stream_id = ?",
          )
          .run(error instanceof AiloraError ? error.code : 'ERR_INTERNAL', failIso, streamId);
      });
      this.wsHub?.emitPresence('idle', failIso);
      throw error;
    } finally {
      this.activeThreadAbort.delete(input.threadId);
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
    } = {},
  ): MessageRow {
    const id = `msg_${randomUUID()}`;
    const nowIso = options.nowIso ?? new Date().toISOString();
    const bodyText = typeof content['text'] === 'string' ? content['text'] : '';

    return withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          id,
          threadId,
          role,
          JSON.stringify(content),
          options.clientMutationId ?? null,
          options.runId ?? null,
          nowIso,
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
          content,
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

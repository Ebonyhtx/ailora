import { z } from 'zod';
import { AgentMessageKindSchema, AgentMessageRoleSchema, SubagentTemplateSchema } from './agent.js';
import { RunLaneSchema, RunStatusSchema, SubagentPausedReasonSchema } from './runs.js';

export const PresenceStateSchema = z.enum([
  'idle',
  'listening',
  'thinking',
  'working',
  'wait',
  'quiet',
  'done',
]);

export type PresenceState = z.infer<typeof PresenceStateSchema>;

/**
 * Five runtime-driven progress states (ADR-0043): system chrome only, never subagent copy.
 * Distinct from the seven visual presence states; the web maps them onto companion/panel visuals.
 */
export const ProgressStateSchema = z.enum([
  'working',
  'checking',
  'awaiting_user',
  'needs_attention',
  'idle',
]);

export type ProgressState = z.infer<typeof ProgressStateSchema>;

/**
 * Transient, read-only live execution activity phase for an active run (ADR-0116).
 * Carries strictly structured enum state/metrics and never any subagent prose or thinking text.
 */
export const RunActivityPhaseSchema = z.enum([
  'thinking',
  'writing_tool',
  'executing_tool',
  'verifying',
]);

export type RunActivityPhase = z.infer<typeof RunActivityPhaseSchema>;

export interface LlmStreamActivityEvent {
  readonly phase: 'thinking' | 'writing_tool';
  readonly stepIndex: number;
  readonly toolName?: string | undefined;
  readonly streamedChars: number;
  readonly streamedBytes: number;
  readonly elapsedMs: number;
}

export const RunLiveActivitySchema = z
  .object({
    run_id: z.string().min(1).max(128),
    thread_id: z.string().min(1).max(128),
    phase: RunActivityPhaseSchema,
    step_index: z.number().int().nonnegative().optional(),
    tool_name: z.string().min(1).max(80).optional(),
    streamed_bytes: z.number().int().nonnegative(),
    elapsed_ms: z.number().int().nonnegative(),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();

export type RunLiveActivity = z.infer<typeof RunLiveActivitySchema>;

export const EventTypeSchema = z.enum([
  'message.created',
  'message.updated',
  'card.updated',
  'capsule.updated',
  'routine.updated',
  'run.updated',
  'run.step.updated',
  'brief.acked',
  'goal.updated',
  'library.updated',
  'board.updated',
  'identity.updated',
  'claim.updated',
  'settings.updated',
  'device.revoked',
  'handoff.created',
  'skill.updated',
  'browser.session.updated',
  'browser.bridge.updated',
  'model_request_queued',
  'model_request_admitted',
  'model_request_telemetry',
  'approval.dismissed',
  'checkpoint.decided',
  'checkpoint.rejected',
  'inbox.enqueued',
  'inbox.updated',
  'subagent.message',
  'subagent.status',
]);

export type EventType = z.infer<typeof EventTypeSchema>;

export const EventLogEntrySchema = z
  .object({
    seq: z.number().int().positive(),
    event_type: EventTypeSchema,
    entity_type: z.string().min(1).max(64),
    entity_id: z.string().min(1).max(128),
    payload: z.record(z.unknown()),
    is_tombstone: z.boolean().default(false),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict();

export type EventLogEntry = z.infer<typeof EventLogEntrySchema>;

export const OutboxMutationSchema = z
  .object({
    client_mutation_id: z.string().min(8).max(128),
    entity_type: z.enum(['message', 'card', 'goal', 'board', 'identity_doc']),
    op: z.enum(['create', 'update', 'delete', 'interact']),
    target_id: z.string().min(1).max(128).optional(),
    payload: z.record(z.unknown()),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict();

export type OutboxMutation = z.infer<typeof OutboxMutationSchema>;

export const CursorPageQuerySchema = z
  .object({
    cursor: z.string().min(1).max(256).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export type CursorPageQuery = z.infer<typeof CursorPageQuerySchema>;

export function createCursorPageSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z
    .object({
      items: z.array(itemSchema),
      next_cursor: z.string().nullable(),
    })
    .strict();
}

/**
 * Structured turn error state (ADR-0061). Runtime failures never become assistant prose
 * bubbles; the client renders a localized system status notice from this fixed code.
 */
export const TurnErrorCodeSchema = z.enum([
  'turn_response_invalid',
  'model_unavailable',
  'model_auth_failed',
  'model_rate_limited',
  'model_timeout',
  'model_unconfigured',
  'model_context_overflow',
  'presentation_unavailable',
  'internal_error',
]);
export type TurnErrorCode = z.infer<typeof TurnErrorCodeSchema>;

export const TurnErrorStateSchema = z
  .object({
    code: TurnErrorCodeSchema,
    retryable: z.boolean(),
  })
  .strict();
export type TurnErrorState = z.infer<typeof TurnErrorStateSchema>;

/**
 * Deterministic control-state notices (ADR-0061 / ADR-0067). These are system chrome states,
 * not Ailora chat bubbles and never persisted as assistant messages.
 */
export const SystemNoticeCodeSchema = z.enum([
  'turn_stopped',
  'run_stopped',
  'no_active_turn',
  'run_paused',
  'run_already_paused',
  'run_pause_blocked',
  'need_run_choice',
  'run_started',
]);
export type SystemNoticeCode = z.infer<typeof SystemNoticeCodeSchema>;

export const SystemNoticeSchema = z
  .object({
    notice: SystemNoticeCodeSchema,
    run_titles: z.array(z.string().min(1).max(120)).max(8).optional(),
    run_id: z.string().min(1).max(128).optional(),
    run_kind: z.enum(['app', 'document', 'general']).optional(),
  })
  .strict();
export type SystemNotice = z.infer<typeof SystemNoticeSchema>;

/** ADR-0122: Direct WS client heartbeat defaults for mobile/proxy liveness detection. */
export const WS_CLIENT_PING_INTERVAL_MS = 25_000;
export const WS_CLIENT_PONG_TIMEOUT_MS = 10_000;

/** Client -> Server frames on `/ws` (heartbeat ping). */
export const WsClientFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('ping'),
      ts: z.number().int().nonnegative().optional(),
    })
    .strict(),
]);
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

/** ADR-0123 Pillar E: Durable `thread_inbox` item kinds, statuses, and sender roles. */
export const THREAD_INBOX_KINDS = ['user_message', 'subagent_message', 'routine_event'] as const;
export const ThreadInboxKindSchema = z.enum(THREAD_INBOX_KINDS);
export type ThreadInboxKind = z.infer<typeof ThreadInboxKindSchema>;

export const THREAD_INBOX_STATUSES = ['pending', 'processing', 'processed', 'failed'] as const;
export const ThreadInboxStatusSchema = z.enum(THREAD_INBOX_STATUSES);
export type ThreadInboxStatus = z.infer<typeof ThreadInboxStatusSchema>;

export const THREAD_INBOX_SENDER_ROLES = ['user', 'subagent', 'routine', 'system'] as const;
export const ThreadInboxSenderRoleSchema = z.enum(THREAD_INBOX_SENDER_ROLES);
export type ThreadInboxSenderRole = z.infer<typeof ThreadInboxSenderRoleSchema>;

/** Canonical `thread_inbox` row contract (`0010_unified_agent_inbox_and_subagents.sql`). */
export const ThreadInboxItemSchema = z
  .object({
    id: z.string().min(1).max(128),
    thread_id: z.string().min(1).max(128),
    kind: ThreadInboxKindSchema,
    status: ThreadInboxStatusSchema,
    sender_role: ThreadInboxSenderRoleSchema,
    sender_id: z.string().min(1).max(128).nullable().default(null),
    source_run_id: z.string().min(1).max(128).nullable().default(null),
    source_message_id: z.string().min(1).max(128).nullable().default(null),
    dedupe_key: z.string().min(1).max(200).nullable().default(null),
    client_message_id: z.string().min(1).max(128).nullable().default(null),
    payload: z.record(z.unknown()),
    priority: z.number().int().default(0),
    attempt_count: z.number().int().nonnegative().default(0),
    claimed_by: z.string().min(1).max(128).nullable().default(null),
    claimed_at: z.string().datetime({ offset: true }).nullable().default(null),
    created_at: z.string().datetime({ offset: true }),
    processed_at: z.string().datetime({ offset: true }).nullable().default(null),
    error: z.string().nullable().default(null),
  })
  .strict();
export type ThreadInboxItem = z.infer<typeof ThreadInboxItemSchema>;

/**
 * ADR-0123 Pillar E: Async `POST /api/threads/:id/messages` response contract.
 * Fresh enqueue returns HTTP 202 Accepted (`deduplicated: false`); idempotent replay on
 * `client_mutation_id` / `client_message_id` returns HTTP 200 OK (`deduplicated: true`).
 */
export const PostThreadMessageAcceptedSchema = z
  .object({
    accepted: z.literal(true),
    deduplicated: z.boolean(),
    thread_id: z.string().min(1).max(128),
    message_id: z.string().min(1).max(128),
    inbox_item_id: z.string().min(1).max(128),
    inbox_status: ThreadInboxStatusSchema,
    queued_ahead: z.number().int().nonnegative().default(0),
    active_turn: z.boolean().default(false),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type PostThreadMessageAccepted = z.infer<typeof PostThreadMessageAcceptedSchema>;

/** ADR-0122: Explicit terminal close reason for a `chat.delta` (`done: true`) stream frame. */
export const ChatStreamCloseReasonSchema = z.enum(['completed', 'stopped', 'superseded', 'error']);
export type ChatStreamCloseReason = z.infer<typeof ChatStreamCloseReasonSchema>;

export const WsServerFrameSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('presence.state'),
      state: PresenceStateSchema,
      updated_at: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      kind: z.literal('progress.state'),
      state: ProgressStateSchema,
      updated_at: z.string().datetime({ offset: true }),
      active_run_id: z.string().min(1).nullable().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('run.activity'),
      activity: RunLiveActivitySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('inbox.updated'),
      thread_id: z.string().min(1).max(128),
      inbox_item_id: z.string().min(1).max(128),
      inbox_kind: ThreadInboxKindSchema,
      status: ThreadInboxStatusSchema,
      pending_count: z.number().int().nonnegative(),
      updated_at: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      kind: z.literal('subagent.message'),
      thread_id: z.string().min(1).max(128),
      run_id: z.string().min(1).max(128),
      message_id: z.string().min(1).max(128),
      subagent_name: z.string().min(1).max(64).nullable().optional(),
      from_role: AgentMessageRoleSchema,
      to_role: AgentMessageRoleSchema,
      message_kind: AgentMessageKindSchema,
      summary_preview: z.string().max(400).optional(),
      created_at: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      kind: z.literal('subagent.status'),
      thread_id: z.string().min(1).max(128),
      run_id: z.string().min(1).max(128),
      subagent_name: z.string().min(1).max(64).nullable().optional(),
      template: SubagentTemplateSchema.nullable().optional(),
      lane: RunLaneSchema.optional(),
      status: RunStatusSchema,
      paused_reason: SubagentPausedReasonSchema.nullable().optional(),
      cumulative_steps: z.number().int().nonnegative().optional(),
      resume_segments: z.number().int().nonnegative().optional(),
      step_budget_segment: z.number().int().positive().optional(),
      active_count: z.number().int().nonnegative(),
      error_summary: z.string().max(400).optional(),
      updated_at: z.string().datetime({ offset: true }),
    })
    .strict(),
  z
    .object({
      kind: z.literal('chat.delta'),
      stream_id: z.string().min(1),
      thread_id: z.string().min(1),
      chunk_seq: z.number().int().nonnegative(),
      text: z.string(),
      done: z.boolean(),
      reason: ChatStreamCloseReasonSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('chat.error'),
      thread_id: z.string().min(1),
      stream_id: z.string().min(1),
      error: TurnErrorStateSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('system.notice'),
      thread_id: z.string().min(1),
      notice: SystemNoticeCodeSchema,
      run_titles: z.array(z.string().min(1).max(120)).max(8).optional(),
      run_id: z.string().min(1).max(128).optional(),
      run_kind: z.enum(['app', 'document', 'general']).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('event'),
      event: EventLogEntrySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('pong'),
      ts: z.number().int().positive(),
    })
    .strict(),
]);

export type WsServerFrame = z.infer<typeof WsServerFrameSchema>;

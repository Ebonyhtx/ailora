import { z } from 'zod';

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

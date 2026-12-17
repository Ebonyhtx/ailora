import { z } from 'zod';

export const FocusModeSchema = z.enum(['deep_focus', 'work', 'life', 'quiet']);
export type FocusMode = z.infer<typeof FocusModeSchema>;

/**
 * Minimum attention urgency score required before Ailora surfaces a Digest/Notification to clients.
 */
export const FOCUS_MIN_URGENCY: Readonly<Record<FocusMode, number>> = {
  deep_focus: 0.9,
  work: 0.65,
  life: 0.4,
  quiet: 1.0,
};

export function shouldSurfaceAttention(
  focusMode: FocusMode,
  urgencyScore: number,
  requiresExplicitApproval: boolean,
): boolean {
  // High-urgency safety/approval requests bypass passive quiet suppression unless completely invalid.
  if (requiresExplicitApproval && focusMode !== 'deep_focus') {
    return true;
  }
  if (requiresExplicitApproval && urgencyScore >= 0.8) {
    return true;
  }
  return urgencyScore >= FOCUS_MIN_URGENCY[focusMode];
}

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

export const EventTypeSchema = z.enum([
  'message.created',
  'card.updated',
  'capsule.updated',
  'spark.updated',
  'routine.updated',
  'run.updated',
  'run.step.updated',
  'brief.acked',
  'goal.updated',
  'library.updated',
  'board.updated',
  'identity.updated',
  'claim.updated',
  'focus.updated',
  'settings.updated',
  'device.revoked',
  'handoff.created',
  'skill.updated',
  'evolution.updated',
  'browser.session.updated',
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
    entity_type: z.enum(['message', 'spark', 'card', 'goal', 'board', 'identity_doc']),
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
      kind: z.literal('chat.delta'),
      stream_id: z.string().min(1),
      thread_id: z.string().min(1),
      chunk_seq: z.number().int().nonnegative(),
      text: z.string(),
      done: z.boolean(),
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

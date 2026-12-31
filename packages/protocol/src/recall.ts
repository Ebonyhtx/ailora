import { z } from 'zod';

/** ADR-0123 Stage 0.2: Unified read-only `recall` tool bounds & schemas (replaces `recall_messages`, `recall_episodes`, `recall_run_logs`). */
export const RECALL_DEFAULT_LIMIT = 6;
export const RECALL_MAX_LIMIT = 12;
export const RECALL_MAX_QUERY_CHARS = 200;
export const RECALL_MAX_OUTPUT_BYTES = 24_000;

export const RECALL_SCOPES = ['messages', 'episodes', 'runs', 'all'] as const;
export const RecallScopeSchema = z.enum(RECALL_SCOPES);
export type RecallScope = z.infer<typeof RecallScopeSchema>;

export const RECALL_THREAD_SCOPES = ['thread', 'all'] as const;
export const RecallThreadScopeSchema = z.enum(RECALL_THREAD_SCOPES);
export type RecallThreadScope = z.infer<typeof RecallThreadScopeSchema>;

/** ADR-0078: bounded read-only run-log status filter (reused by unified `recall`). */
export const RECALL_RUN_LOGS_DEFAULT_LIMIT = 5;
export const RECALL_RUN_LOGS_MAX_LIMIT = 8;
export const RECALL_RUN_LOGS_MAX_QUERY_CHARS = 200;
export const RECALL_RUN_LOGS_MAX_OUTPUT_BYTES = 24_000;

export const RecallRunLogsStatusSchema = z.enum([
  'pending',
  'running',
  'succeeded',
  'failed',
  'interrupted',
]);

export type RecallRunLogsStatus = z.infer<typeof RecallRunLogsStatusSchema>;

/**
 * ADR-0123 Stage 0.2: Unified read-only `recall` tool input schema consolidating
 * `recall_messages`, `recall_episodes`, and `recall_run_logs`. Preserves hidden `workspace`
 * thread isolation, redaction, truncation, `<external_data trust="untrusted">` wrapping, and
 * `RECALL_MAX_OUTPUT_BYTES` (24 KiB) byte cap.
 */
const RECALL_ISO_DATETIME_SCHEMA = z.string().datetime({ offset: true });
const RECALL_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export const RecallInputSchema = z
  .object({
    scope: RecallScopeSchema.default('all'),
    query: z.string().optional(),
    message_id: z.string().optional(),
    run_id: z.string().optional(),
    status: RecallRunLogsStatusSchema.optional(),
    after: z.string().optional(),
    before: z.string().optional(),
    before_seq: z.number().int().optional(),
    limit: z.number().int().default(RECALL_DEFAULT_LIMIT),
    thread_scope: RecallThreadScopeSchema.default('thread'),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.query !== undefined &&
      (val.query.length < 1 || val.query.length > RECALL_MAX_QUERY_CHARS)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query'],
        message: `query must be 1-${RECALL_MAX_QUERY_CHARS} chars`,
      });
    }
    if (
      val.message_id !== undefined &&
      (val.message_id.length < 1 || val.message_id.length > 128)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['message_id'],
        message: 'message_id must be 1-128 chars',
      });
    }
    if (
      val.run_id !== undefined &&
      (val.run_id.length < 1 || val.run_id.length > 128 || !RECALL_RUN_ID_RE.test(val.run_id))
    ) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['run_id'], message: 'Invalid run_id' });
    }
    if (val.after !== undefined && !RECALL_ISO_DATETIME_SCHEMA.safeParse(val.after).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['after'],
        message: 'after must be an ISO datetime with offset',
      });
    }
    if (val.before !== undefined && !RECALL_ISO_DATETIME_SCHEMA.safeParse(val.before).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['before'],
        message: 'before must be an ISO datetime with offset',
      });
    }
    if (val.before_seq !== undefined && val.before_seq <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['before_seq'],
        message: 'before_seq must be positive',
      });
    }
    if (val.limit < 1 || val.limit > RECALL_MAX_LIMIT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['limit'],
        message: `limit must be 1-${RECALL_MAX_LIMIT}`,
      });
    }
  });

export type RecallInput = z.infer<typeof RecallInputSchema>;

/**
 * @deprecated ADR-0123 Stage 0.2: replaced by `RecallInputSchema` (`recall` with `scope: 'runs'`).
 * Kept temporarily for `apps/server/src/interaction/tools/run-tools.ts` until Stage 1 WS-B.
 */
export const RecallRunLogsInputSchema = z
  .object({
    run_id: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)
      .optional(),
    query: z.string().min(1).max(RECALL_RUN_LOGS_MAX_QUERY_CHARS).optional(),
    status: RecallRunLogsStatusSchema.optional(),
    after: z.string().datetime({ offset: true }).optional(),
    before: z.string().datetime({ offset: true }).optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(RECALL_RUN_LOGS_MAX_LIMIT)
      .default(RECALL_RUN_LOGS_DEFAULT_LIMIT),
    scope: z.enum(['thread', 'all']).default('thread'),
  })
  .strict();

export type RecallRunLogsInput = z.infer<typeof RecallRunLogsInputSchema>;

/** ADR-0120: bounded read-only `recall_episodes` input contract. */
export const RECALL_EPISODES_DEFAULT_LIMIT = 4;
export const RECALL_EPISODES_MAX_LIMIT = 6;
export const RECALL_EPISODES_MAX_QUERY_CHARS = 200;
export const RECALL_EPISODES_MAX_OUTPUT_BYTES = 16_000;

/**
 * @deprecated ADR-0123 Stage 0.2: replaced by `RecallInputSchema` (`recall` with `scope: 'episodes'`).
 * Kept temporarily for `apps/server/src/interaction/tools/memory-goal-tools.ts` until Stage 1 WS-B.
 */
export const RecallEpisodesInputSchema = z
  .object({
    query: z.string().min(1).max(RECALL_EPISODES_MAX_QUERY_CHARS).optional(),
    before_seq: z.number().int().positive().optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(RECALL_EPISODES_MAX_LIMIT)
      .default(RECALL_EPISODES_DEFAULT_LIMIT),
    scope: z.enum(['thread', 'all']).default('thread'),
  })
  .strict();

export type RecallEpisodesInput = z.infer<typeof RecallEpisodesInputSchema>;

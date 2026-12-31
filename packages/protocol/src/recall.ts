import { z } from 'zod';

/** ADR-0078: bounded read-only `recall_run_logs` input contract. */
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

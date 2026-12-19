import { z } from 'zod';
import { CredentialHandleSchema } from './runs.js';

export const DECISION_PORT_META_KEY = 'decision_port_v1';
export const DECISION_PORT_MODES = ['off', 'compatible_http'] as const;

export const DecisionPortConfigSchema = z
  .object({
    mode: z.enum(DECISION_PORT_MODES).default('off'),
    base_url: z.string().url().max(2048).optional(),
    model: z.string().min(1).max(200).optional(),
    api_key_ref: CredentialHandleSchema.optional(),
    timeout_ms: z.number().int().min(500).max(30_000).default(5000),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.mode !== 'compatible_http') return;
    if (!value.base_url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['base_url'],
        message: 'base_url is required for compatible_http',
      });
    } else {
      try {
        if (new URL(value.base_url).protocol !== 'https:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['base_url'],
            message: 'base_url must use https://',
          });
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['base_url'],
          message: 'base_url must be a valid URL',
        });
      }
    }
    if (!value.model) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['model'],
        message: 'model is required for compatible_http',
      });
    }
  });

export type DecisionPortConfig = z.infer<typeof DecisionPortConfigSchema>;

export interface DecisionPortCandidate {
  readonly id: string;
  readonly label: string;
}

export interface DecisionPortSelectionInput {
  readonly task_sentence: string;
  readonly candidates: readonly DecisionPortCandidate[];
}

export interface DecisionPortSelection {
  readonly selected_id: string | null;
}

export interface DecisionPort {
  select(input: DecisionPortSelectionInput): Promise<DecisionPortSelection>;
}

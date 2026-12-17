import { z } from 'zod';

/**
 * Human checkpoints (ADR-0050): durable, non-expiring "wait for a human nod" requests
 * raised by a worker (or by the runtime spend hard gate) and decided out-of-band.
 * Cards are rendered by main's presentation exit; worker prose never reaches the user.
 */
export const CHECKPOINT_KINDS = [
  'plan',
  'direction',
  'aesthetic',
  'spend',
  'delivery',
  'custom',
] as const;
export const CheckpointKindSchema = z.enum(CHECKPOINT_KINDS);
export type CheckpointKind = z.infer<typeof CheckpointKindSchema>;

export const CHECKPOINT_EVIDENCE_KINDS = [
  'file',
  'image',
  'video',
  'audio',
  'pdf',
  'document',
  'link',
  'text',
] as const;
export const CheckpointEvidenceKindSchema = z.enum(CHECKPOINT_EVIDENCE_KINDS);
export type CheckpointEvidenceKind = z.infer<typeof CheckpointEvidenceKindSchema>;

export const MAX_CHECKPOINT_EVIDENCE_ITEMS = 12;
export const MAX_CHECKPOINT_TEXT_EVIDENCE_CHARS = 2000;

export const CheckpointEvidenceRefSchema = z
  .object({
    kind: CheckpointEvidenceKindSchema,
    title: z.string().min(1).max(240),
    library_item_id: z.string().min(1).max(120).optional(),
    /** Workspace-relative path under `tasks/<run-id>/`, or an http(s) URL for `link`. */
    path_ref: z.string().min(1).max(500).optional(),
    mime_type: z.string().min(1).max(160).optional(),
    bytes: z.number().int().nonnegative().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    duration_ms: z.number().int().nonnegative().optional(),
    note: z.string().max(1000).optional(),
    text: z.string().max(MAX_CHECKPOINT_TEXT_EVIDENCE_CHARS).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.kind === 'link' && !val.path_ref) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path_ref'],
        message: 'link evidence requires path_ref to hold an http(s) URL',
      });
    }
    if (val.kind === 'text' && (!val.text || !val.text.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['text'],
        message: 'text evidence requires non-empty text',
      });
    }
  });
export type CheckpointEvidenceRef = z.infer<typeof CheckpointEvidenceRefSchema>;

export const CheckpointSpendSchema = z
  .object({
    amount: z.number().positive().optional(),
    currency: z.string().min(1).max(8).optional(),
    /** Display-only text copied from the page/source, never treated as system fact. */
    balance_text: z.string().max(120).optional(),
    quote_ref: z.string().max(240).optional(),
    target: z.string().max(240).optional(),
  })
  .strict();
export type CheckpointSpend = z.infer<typeof CheckpointSpendSchema>;

export const HumanCheckpointRequestSchema = z
  .object({
    checkpoint_key: z.string().min(1).max(80).optional(),
    kind: CheckpointKindSchema,
    title: z.string().min(1).max(120),
    prompt: z.string().min(1).max(1200),
    evidence: z.array(CheckpointEvidenceRefSchema).max(MAX_CHECKPOINT_EVIDENCE_ITEMS).default([]),
    allow_comment: z.boolean().default(true),
    spend: CheckpointSpendSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.spend && val.kind !== 'spend') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['spend'],
        message: 'spend details are only valid for kind="spend" checkpoints',
      });
    }
  });
export type HumanCheckpointRequest = z.infer<typeof HumanCheckpointRequestSchema>;

export const HUMAN_CHECKPOINT_STATUSES = [
  'pending',
  'approved',
  'changes_requested',
  'rejected',
  'cancelled',
] as const;
export const CheckpointStatusSchema = z.enum(HUMAN_CHECKPOINT_STATUSES);
export type CheckpointStatus = z.infer<typeof CheckpointStatusSchema>;

export const HumanCheckpointDecisionSchema = z.enum(['approved', 'changes_requested', 'rejected']);
export type HumanCheckpointDecision = z.infer<typeof HumanCheckpointDecisionSchema>;

export const CheckpointDecisionRequestSchema = z
  .object({
    decision: HumanCheckpointDecisionSchema,
    comment: z.string().max(4000).optional(),
  })
  .strict();
export type CheckpointDecisionRequest = z.infer<typeof CheckpointDecisionRequestSchema>;

export const HumanCheckpointRecordSchema = z
  .object({
    id: z.string().min(1).max(120),
    run_id: z.string().min(1).max(120),
    thread_id: z.string().min(1).max(120),
    checkpoint_key: z.string().min(1).max(80).nullable(),
    kind: CheckpointKindSchema,
    title: z.string().min(1).max(120),
    prompt: z.string().min(1).max(1200),
    evidence: z.array(CheckpointEvidenceRefSchema).max(MAX_CHECKPOINT_EVIDENCE_ITEMS),
    allow_comment: z.boolean(),
    status: CheckpointStatusSchema,
    decision_comment: z.string().max(4000).nullable().optional(),
    decided_by_device_id: z.string().max(128).nullable().optional(),
    decided_at: z.string().nullable().optional(),
    consumed_at: z.string().nullable().optional(),
    spend: CheckpointSpendSchema.optional(),
    spend_fingerprint: z.string().max(160).nullable().optional(),
    linked_approval_id: z.string().max(120).nullable().optional(),
    injected_at: z.string().nullable().optional(),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
  })
  .strict();
export type HumanCheckpointRecord = z.infer<typeof HumanCheckpointRecordSchema>;

/**
 * Server-computed spend fingerprint. Missing fields are normalized to null so the
 * checkpoint decision and the runtime action must describe the exact same facts.
 */
export function canonicalSpendFingerprint(input: {
  readonly amount?: number | null | undefined;
  readonly currency?: string | null | undefined;
  readonly target?: string | null | undefined;
  readonly quote_ref?: string | null | undefined;
}): string {
  const canonical = {
    amount:
      typeof input.amount === 'number' && Number.isFinite(input.amount)
        ? Math.round(input.amount * 1_000_000) / 1_000_000
        : null,
    currency: input.currency?.trim().toUpperCase() || null,
    target: input.target?.trim().toLowerCase() || null,
    quote_ref: input.quote_ref?.trim() || null,
  };
  return JSON.stringify(canonical);
}

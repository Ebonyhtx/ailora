import { z } from 'zod';

/**
 * Declarative App actions (ADR-0072): an App may only declare bounded actions that Ailora
 * materializes as normal `routines`/Runs. Declarations never grant arbitrary script, shell or
 * egress execution and never pre-approve external sends, payments or hard deletes.
 */
export const AppActionKindSchema = z.enum(['refresh', 'task', 'external']);
export type AppActionKind = z.infer<typeof AppActionKindSchema>;

export const AppActionTriggerSchema = z.enum(['click', 'schedule']);
export type AppActionTrigger = z.infer<typeof AppActionTriggerSchema>;

export const AppActionApprovalClassSchema = z.enum(['none', 'confirm', 'approval_required']);
export type AppActionApprovalClass = z.infer<typeof AppActionApprovalClassSchema>;

export const AppActionRoutineSchema = z
  .object({
    title: z.string().min(1).max(120).optional(),
    cron_expr: z.string().min(1).max(64).optional(),
    intent: z.string().min(1).max(4000),
    permission_mode: z.enum(['auto', 'ask']).default('ask'),
    one_shot: z.boolean().optional(),
    max_cost_usd: z.number().min(0.01).max(10).default(0.5),
    timeout_ms: z.number().int().min(1000).max(600_000).optional(),
  })
  .strict();

export const AppDeclaredActionSchema = z
  .object({
    id: z
      .string()
      .min(2)
      .max(48)
      .regex(/^[a-z][a-z0-9_-]*$/),
    label: z.string().min(1).max(80),
    kind: AppActionKindSchema.default('task'),
    trigger: AppActionTriggerSchema.default('click'),
    routine: AppActionRoutineSchema.optional(),
    required_approval_class: AppActionApprovalClassSchema.default('approval_required'),
  })
  .strict()
  .superRefine((action, ctx) => {
    if (action.trigger === 'schedule' && !action.routine?.cron_expr) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['routine', 'cron_expr'],
        message: 'Scheduled App actions require routine.cron_expr',
      });
    }
    if (action.kind === 'external' && action.required_approval_class === 'none') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['required_approval_class'],
        message: 'External App actions cannot skip approval',
      });
    }
    if (action.required_approval_class !== 'none' && action.routine?.permission_mode === 'auto') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['routine', 'permission_mode'],
        message: 'Actions requiring confirmation or approval cannot run in auto permission mode',
      });
    }
  });

export type AppDeclaredAction = z.infer<typeof AppDeclaredActionSchema>;

export const AppDeclaredActionsSchema = z
  .array(AppDeclaredActionSchema)
  .max(16)
  .superRefine((actions, ctx) => {
    const seen = new Set<string>();
    actions.forEach((action, index) => {
      if (seen.has(action.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'id'],
          message: `Duplicate App action id "${action.id}"`,
        });
      }
      seen.add(action.id);
    });
  });
export type AppDeclaredActions = z.infer<typeof AppDeclaredActionsSchema>;

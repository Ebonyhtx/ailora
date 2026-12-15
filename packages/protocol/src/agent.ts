import { z } from 'zod';

/**
 * One Agent Core execution contracts (`docs/adr/0021-one-agent-core-turn-task.md`):
 * the conversational Turn and the durable Task share one identity, one tool registry,
 * and one set of metadata; only their execution contract differs.
 */
export const ToolExecutionSchema = z.enum(['inline', 'inline_memory', 'durable']);
export type ToolExecution = z.infer<typeof ToolExecutionSchema>;

export const ToolSideEffectScopeSchema = z.enum([
  'none',
  'memory',
  'workspace',
  'external',
  'payment',
]);
export type ToolSideEffectScope = z.infer<typeof ToolSideEffectScopeSchema>;

export const ToolRiskTierSchema = z.enum(['low', 'medium', 'high']);
export type ToolRiskTier = z.infer<typeof ToolRiskTierSchema>;

export const ToolIdempotencySchema = z.enum(['required', 'optional']);
export type ToolIdempotency = z.infer<typeof ToolIdempotencySchema>;

export const AgentToolProfileSchema = z.enum(['conversation', 'durable']);
export type AgentToolProfile = z.infer<typeof AgentToolProfileSchema>;

export const ToolMetadataSchema = z
  .object({
    name: z.string().min(1).max(64),
    execution: ToolExecutionSchema,
    read_only: z.boolean(),
    requires_approval: z.boolean(),
    risk_tier: ToolRiskTierSchema,
    side_effect_scope: ToolSideEffectScopeSchema,
    max_output_bytes: z.number().int().positive(),
    idempotency: ToolIdempotencySchema,
    profile: z.array(AgentToolProfileSchema).min(1),
  })
  .strict();
export type ToolMetadata = z.infer<typeof ToolMetadataSchema>;

/**
 * A Turn may only edit these standing documents inline. Arbitrary paths are never writable
 * from the conversational loop; `SOUL.md` edits always become a proposal that needs an
 * authenticated out-of-band decision.
 */
export const IDENTITY_DOC_KEYS = ['IDENTITY.md', 'SOUL.md', 'USER.md', 'MEMORY.md'] as const;
export type IdentityDocumentKey = (typeof IDENTITY_DOC_KEYS)[number];

export const INLINE_MEMORY_DOCUMENTS = ['PROACTIVE_PREFERENCES.md', 'USER.md'] as const;
export type InlineMemoryDocument = (typeof INLINE_MEMORY_DOCUMENTS)[number];

export const PERSONALITY_PROPOSAL_DOCUMENTS = ['IDENTITY.md', 'SOUL.md', 'USER.md'] as const;
export type PersonalityProposalDocument = (typeof PERSONALITY_PROPOSAL_DOCUMENTS)[number];

export const DelegateDeliverableSchema = z
  .object({
    kind: z.enum(['file', 'app', 'report', 'patch']),
    description: z
      .string()
      .min(1)
      .max(300)
      .describe(
        'The finished artifact the user will receive. Describe only the requested content, never meta additions such as word-count lines, self-reviews, or process notes.',
      ),
    path_hint: z.string().min(1).max(240).optional(),
  })
  .strict();
export type DelegateDeliverable = z.infer<typeof DelegateDeliverableSchema>;

export const ProjectAppSpecSchema = z
  .object({
    key: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)
      .describe('Stable deliverable key for this app (unique within the batch).'),
    title: z.string().min(1).max(60),
    goal: z.string().min(1).max(2000),
    acceptance_criteria: z.array(z.string().min(1).max(300)).max(8).optional(),
  })
  .strict();
export type ProjectAppSpec = z.infer<typeof ProjectAppSpecSchema>;

/**
 * `delegate_worker` is a self-contained task brief. A Task never silently inherits the
 * whole conversation: goal + constraints + references + acceptance must stand on their own.
 * `project_apps[]` lets Turn fan out N independent app Tasks (one durable run + workspace
 * per app) through the Orchestrator without generating any HTML itself.
 */
export const DelegateWorkerInputSchema = z
  .object({
    goal: z.string().min(1).max(4000),
    project_apps: z.array(ProjectAppSpecSchema).min(1).max(8).optional(),
    constraints: z
      .array(z.string().min(1).max(300))
      .max(12)
      .optional()
      .describe(
        'Only constraints the user explicitly stated or objective requirements. Never invent numeric word/character limits from vague wording such as "a few hundred words".',
      ),
    acceptance_criteria: z
      .array(z.string().min(1).max(300))
      .max(8)
      .optional()
      .describe(
        'Objective completion checks only. Include only requirements the user stated or that are inherent to the requested artifact; never invent fixed numeric length ranges (for example 400-600 words) when the user was vague or gave no limit.',
      ),
    deliverables: z.array(DelegateDeliverableSchema).max(12).optional(),
    context_refs: z.array(z.string().min(1).max(200)).max(12).optional(),
    worker_profile: z
      .enum(['builtin', 'codex', 'claude_code', 'acp', 'http_agent'])
      .default('builtin'),
    parent_run_id: z.string().min(1).max(80).optional(),
  })
  .strict();
export type DelegateWorkerInput = z.infer<typeof DelegateWorkerInputSchema>;

/**
 * The three dispositions a Turn can produce. They are observations for the ledger and
 * validator, not a user-visible "task mode".
 */
export const TurnDispositionSchema = z.enum(['answer', 'task_control', 'memory_update']);
export type TurnDisposition = z.infer<typeof TurnDispositionSchema>;

export const MAX_TASK_NESTING_DEPTH = 2;

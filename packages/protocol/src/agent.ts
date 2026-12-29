import { z } from 'zod';
import { CheckpointKindSchema } from './checkpoints.js';
import { AiloraError } from './errors.js';
import {
  KnownArtifactKindSchema,
  RouteBriefFlagsSchema,
  VerifyDepthSchema,
} from './verification.js';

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

/**
 * Two-layer agent role taxonomy (ADR-0040 amended by ADR-0047): `main` is the sole
 * user-facing role and presentation exit; `worker` / `verifier` are subagent roles.
 * Tool profiles use the same closed set so role and tool authorization cannot drift.
 */
export const AgentRoleSchema = z.enum(['main', 'worker', 'verifier']);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentToolProfileSchema = AgentRoleSchema;
export type AgentToolProfile = AgentRole;

/** Roles that a durable Run may hold (subagents only; `main` is the Turn, never a Run). */
export const SubagentRoleSchema = z.enum(['worker', 'verifier']);
export type SubagentRole = z.infer<typeof SubagentRoleSchema>;

/** Two-layer subagent cap (ADR-0040 amended by ADR-0047): main=0, main children=1; workers/verifiers cannot spawn. */
export const MAX_SUBAGENT_DEPTH = 1;

/** Closed dispatch-edge matrix (ADR-0040 amended by ADR-0047). Any edge not listed is forbidden. */
export const SUBAGENT_DISPATCH_MATRIX: Readonly<Record<AgentRole, readonly SubagentRole[]>> =
  Object.freeze({
    main: ['worker', 'verifier'],
    worker: [],
    verifier: [],
  });

export function isSubagentDispatchAllowed(
  parentRole: AgentRole,
  parentDepth: number,
  childRole: SubagentRole,
): boolean {
  if (!Number.isInteger(parentDepth) || parentDepth < 0) return false;
  if (!SUBAGENT_DISPATCH_MATRIX[parentRole].includes(childRole)) return false;
  if (parentRole === 'main' && parentDepth !== 0) return false;
  return parentDepth + 1 <= MAX_SUBAGENT_DEPTH;
}

export const SubagentDispatchSchema = z
  .object({
    parent_role: AgentRoleSchema,
    parent_depth: z.number().int().min(0).max(MAX_SUBAGENT_DEPTH),
    child_role: SubagentRoleSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!isSubagentDispatchAllowed(val.parent_role, val.parent_depth, val.child_role)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['child_role'],
        message: `Subagent dispatch denied: ${val.parent_role}@depth${val.parent_depth} may not dispatch ${val.child_role} (max depth ${MAX_SUBAGENT_DEPTH})`,
      });
    }
  });
export type SubagentDispatch = z.infer<typeof SubagentDispatchSchema>;

export function assertSubagentDispatchAllowed(dispatch: {
  readonly parent_role: AgentRole;
  readonly parent_depth: number;
  readonly child_role: SubagentRole;
}): number {
  const parsed = SubagentDispatchSchema.safeParse(dispatch);
  if (!parsed.success) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      parsed.error.issues[0]?.message ?? 'Subagent dispatch denied by role/depth boundary',
      { details: { dispatch, issues: parsed.error.issues } },
    );
  }
  return parsed.data.parent_depth + 1;
}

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
    description: z.string().min(1).max(300),
    path_hint: z.string().min(1).max(240).optional(),
    artifact_kind: KnownArtifactKindSchema.optional(),
  })
  .strict();
export type DelegateDeliverable = z.infer<typeof DelegateDeliverableSchema>;

export const ProjectAppSpecSchema = z
  .object({
    key: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/),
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
    constraints: z.array(z.string().min(1).max(300)).max(12).optional(),
    acceptance_criteria: z.array(z.string().min(1).max(300)).max(8).optional(),
    deliverables: z.array(DelegateDeliverableSchema).max(12).optional(),
    artifact_kind: KnownArtifactKindSchema.optional(),
    artifact_kinds: z.array(KnownArtifactKindSchema).max(24).optional(),
    style_notes: z.array(z.string().min(1).max(500)).max(12).optional(),
    external_commitment: z.boolean().optional(),
    verify_depth: VerifyDepthSchema.optional().describe(
      "Default 'auto' (Layer-0 + headless Chromium check). Set 'deep' ONLY for multi-file codebases/bundles or explicit user audit requests; omit/'auto' for single-file apps or docs.",
    ),
    route_flags: RouteBriefFlagsSchema.optional().describe(
      'Set ONLY for multi-deliverable cross_artifact_consistency or external_fact_check; omit for single-file apps/docs.',
    ),
    human_judgment_criteria: z.array(z.string().min(1).max(500)).max(24).optional(),
    human_checkpoints: z
      .array(
        z
          .object({
            id: z.string().min(1).max(80),
            kind: CheckpointKindSchema,
            title: z.string().min(1).max(120),
            prompt: z.string().min(1).max(1200).optional(),
            required: z.boolean().optional(),
          })
          .strict(),
      )
      .max(8)
      .optional(),
    expected_recipients: z.array(z.string().min(3).max(254)).max(50).optional(),
    expected_sites: z.array(z.string().min(1).max(253)).max(50).optional(),
    context_refs: z.array(z.string().min(1).max(200)).max(12).optional(),
    worker_profile: z
      .enum(['builtin', 'codex', 'claude_code', 'acp', 'http_agent', 'a2a'])
      .default('builtin'),
    target_agent: z.string().min(1).max(120).optional(),
    runtime_backend: z.enum(['builtin', 'acp', 'a2a']).optional(),
    agent_role: z.literal('worker').optional(),
    parent_run_id: z.string().min(1).max(80).optional(),
    retry_of_run_id: z.string().min(1).max(128).optional(),
  })
  .strict();
export type DelegateWorkerInput = z.infer<typeof DelegateWorkerInputSchema>;

/**
 * The three dispositions a Turn can produce. They are observations for the ledger and
 * validator, not a user-visible "task mode".
 */
export const TurnDispositionSchema = z.enum(['answer', 'task_control', 'memory_update']);
export type TurnDisposition = z.infer<typeof TurnDispositionSchema>;

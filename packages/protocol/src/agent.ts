import { z } from 'zod';
import { CheckpointKindSchema } from './checkpoints.js';
import { AiloraError } from './errors.js';
import {
  DeliveryModeSchema,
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

/** Two-layer subagent cap (ADR-0040 amended by ADR-0047/0123): main=0, subagents=1; subagents cannot spawn. */
export const MAX_SUBAGENT_DEPTH = 1;

/** ADR-0123 Pillar C / Lane 2: Hard concurrency cap on active interactive subagents. */
export const MAX_ACTIVE_SUBAGENTS = 6;

/**
 * ADR-0123 Lane 3: Dedicated reserved concurrency cap for scheduled Cron subagents.
 * NEVER competes with the interactive Lane 2 cap (`MAX_ACTIVE_SUBAGENTS = 6`).
 */
export const MAX_ACTIVE_CRON_SUBAGENTS = 2;

/** ADR-0123 Lane 3: Zero-deferral inbox priority for explicit user reminders. */
export const REMINDER_INBOX_PRIORITY = 100;

/** ADR-0123 Lane 4: Maximum deferral ceiling for scheduled Steward heartbeat windows (5 min). */
export const HEARTBEAT_WINDOW_MAX_DEFER_MS = 5 * 60_000;

/** ADR-0123 Lane 4: Maximum deferral ceiling for Steward quiet reflection (30 min). */
export const HEARTBEAT_REFLECTION_MAX_DEFER_MS = 30 * 60_000;

/** ADR-0123 Revision 1: Fixed prefix token budget (`sysTok + toolsTok`) for lean `main` turns. */
export const MAIN_FIXED_PREFIX_TOKEN_BUDGET = 6_000;

/** ADR-0123 Pillar C: Max UTF-16 character length for persistent `agent_messages.content`. */
export const AGENT_MESSAGE_MAX_CONTENT_CHARS = 32_000;

/**
 * ADR-0123 Revision 1: Four built-in async subagent specialist templates:
 * - `'research'`: read-only tools + `mcp_call` (`readOnlyHint && !destructiveHint`) + OS sandbox `--ro-bind`.
 * - `'worker'`: full engineering/workspace/shell/git/MCP/media/publish tools; no `browser`/`send_email`/spawn/presentation/memory writes.
 * - `'browser'`: browser automation + screenshot inspection + file/fetch/collection delivery.
 * - `'email'`: least-privilege email sending (`send_email`, `read`, `read_library`, `request_human_checkpoint`, `send_message`); strictly NO `shell`, `write`, `browser`, `mcp_call`, or `mcp_list_tools`.
 */
export const BUILTIN_SUBAGENT_TEMPLATES = ['research', 'worker', 'browser', 'email'] as const;
export const BuiltinSubagentTemplateSchema = z.enum(BUILTIN_SUBAGENT_TEMPLATES);
export type BuiltinSubagentTemplate = z.infer<typeof BuiltinSubagentTemplateSchema>;

/** Alias for `BUILTIN_SUBAGENT_TEMPLATES`. */
export const SUBAGENT_TEMPLATES = BUILTIN_SUBAGENT_TEMPLATES;

/** Reserved system/retired role names that cannot be shadowed by custom workspace subagent templates. */
export const RESERVED_SUBAGENT_TEMPLATE_SLUGS: ReadonlySet<string> = new Set([
  'main',
  'verifier',
  'coordinator',
]);

/**
 * Slug for a custom workspace subagent template stored at `<dataDir>/workspace/agents/<slug>.md`.
 */
export const CustomSubagentTemplateSlugSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,47}$/,
    'Custom subagent template slug must be 1-48 lowercase alphanumeric, hyphen, or underscore characters',
  )
  .refine(
    (slug) => !RESERVED_SUBAGENT_TEMPLATE_SLUGS.has(slug),
    'Reserved system role name cannot be used as a subagent template slug',
  );
export type CustomSubagentTemplateSlug = z.infer<typeof CustomSubagentTemplateSlugSchema>;

/** Built-in specialist template OR custom `<dataDir>/workspace/agents/<slug>.md` template slug. */
export const SubagentTemplateSchema = z.union([
  BuiltinSubagentTemplateSchema,
  CustomSubagentTemplateSlugSchema,
]);
export type SubagentTemplate = z.infer<typeof SubagentTemplateSchema>;

export function isBuiltinSubagentTemplate(value: string): value is BuiltinSubagentTemplate {
  return (BUILTIN_SUBAGENT_TEMPLATES as readonly string[]).includes(value);
}

/** ADR-0123 Pillar C: Subagent context initialization mode (`'fresh'` default vs `'fork'`). */
export const SUBAGENT_CONTEXT_MODES = ['fresh', 'fork'] as const;
export const SubagentContextModeSchema = z.enum(SUBAGENT_CONTEXT_MODES);
export type SubagentContextMode = z.infer<typeof SubagentContextModeSchema>;

/** ADR-0123 Pillar C & D: Workspace concurrency isolation mode (`'shared'` default vs `'git_worktree'`). */
export const SUBAGENT_ISOLATION_MODES = ['shared', 'git_worktree'] as const;
export const SubagentIsolationSchema = z.enum(SUBAGENT_ISOLATION_MODES);
export type SubagentIsolation = z.infer<typeof SubagentIsolationSchema>;

/** Canonical lowercase slug for subagent identity and `workspace/runs/<slug>-<shortId>/` paths. */
export const SubagentNameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,47}$/,
    'Subagent name must be 1-48 lowercase alphanumeric, hyphen, or underscore characters',
  );
export type SubagentName = z.infer<typeof SubagentNameSchema>;

/** ADR-0123 Pillar C & E: Persistent bidirectional `agent_messages` party role. */
export const AGENT_MESSAGE_ROLES = ['main', 'subagent'] as const;
export const AgentMessageRoleSchema = z.enum(AGENT_MESSAGE_ROLES);
export type AgentMessageRole = z.infer<typeof AgentMessageRoleSchema>;

/** ADR-0123 Pillar C & E: Persistent bidirectional `agent_messages` message kind. */
export const AGENT_MESSAGE_KINDS = [
  'instruction',
  'progress',
  'question',
  'done',
  'error',
] as const;
export const AgentMessageKindSchema = z.enum(AGENT_MESSAGE_KINDS);
export type AgentMessageKind = z.infer<typeof AgentMessageKindSchema>;

/** Structured deliverable reference carried on `agent_messages.deliverables_json`. */
export const AgentMessageDeliverableSchema = z
  .object({
    kind: z.enum(['file', 'board', 'media', 'library_item']),
    title: z.string().min(1).max(200).optional(),
    path: z.string().min(1).max(512).optional(),
    library_item_id: z.string().min(1).max(128).optional(),
    board_id: z.string().min(1).max(128).optional(),
    mime_type: z.string().min(3).max(120).optional(),
  })
  .strict();
export type AgentMessageDeliverable = z.infer<typeof AgentMessageDeliverableSchema>;

/** Canonical persisted `agent_messages` row contract (`0010_unified_agent_inbox_and_subagents.sql`). */
export const AgentMessageSchema = z
  .object({
    id: z.string().min(1).max(128),
    thread_id: z.string().min(1).max(128),
    run_id: z.string().min(1).max(128),
    from_role: AgentMessageRoleSchema,
    from_agent_id: z.string().min(1).max(128),
    to_role: AgentMessageRoleSchema,
    to_agent_id: z.string().min(1).max(128),
    kind: AgentMessageKindSchema,
    content: z.string().min(1).max(AGENT_MESSAGE_MAX_CONTENT_CHARS),
    deliverables: z.array(AgentMessageDeliverableSchema).max(32).default([]),
    metadata: z.record(z.unknown()).optional(),
    created_at: z.string().datetime({ offset: true }),
    delivered_at: z.string().datetime({ offset: true }).nullable().default(null),
  })
  .strict();
export type AgentMessage = z.infer<typeof AgentMessageSchema>;

/** ADR-0123 Pillar C: Minimal `spawn_subagent` (`main`-only) tool input contract. */
export const SpawnSubagentInputSchema = z
  .object({
    name: SubagentNameSchema.optional(),
    goal: z.string().min(1).max(8_000),
    template: SubagentTemplateSchema.default('worker'),
    context_mode: SubagentContextModeSchema.default('fresh'),
    isolation: SubagentIsolationSchema.default('shared'),
    workspace_cwd: z.string().min(1).max(400).optional(),
    constraints: z.array(z.string().min(1).max(400)).max(12).optional(),
    expected_recipients: z.array(z.string().min(1).max(254)).max(20).optional(),
    expected_sites: z.array(z.string().min(1).max(253)).max(50).optional(),
    runtime_backend: z.enum(['builtin', 'acp', 'a2a']).optional(),
    target_agent: z.string().min(1).max(120).optional(),
    max_rounds: z.number().int().min(1).max(100).optional(),
    max_cost_usd: z.number().min(0.01).max(25.0).optional(),
    goal_id: z.string().min(1).max(128).optional(),
  })
  .strict();
export type SpawnSubagentInput = z.infer<typeof SpawnSubagentInputSchema>;

/** ADR-0123 Pillar C: Persistent bidirectional `send_message` (`main <-> subagent`) tool input. */
export const SendMessageInputSchema = z
  .object({
    to: z.string().min(1).max(128),
    kind: AgentMessageKindSchema.default('instruction'),
    content: z.string().min(1).max(AGENT_MESSAGE_MAX_CONTENT_CHARS),
    deliverables: z.array(AgentMessageDeliverableSchema).max(32).optional(),
  })
  .strict();
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

/** ADR-0123 Pillar C / Revision 1: Minimal `manage_subagents` (`main`-only) lifecycle control tool input. */
export const ManageSubagentsActionSchema = z.enum(['list', 'inspect', 'pause', 'resume', 'stop']);
export type ManageSubagentsAction = z.infer<typeof ManageSubagentsActionSchema>;

export const ManageSubagentsInputSchema = z
  .object({
    action: ManageSubagentsActionSchema.default('list'),
    run_id: z.string().min(1).max(128).optional(),
    subagent_name: SubagentNameSchema.optional(),
    instruction: z.string().min(1).max(4_000).optional(),
    reason: z.string().min(1).max(1_000).optional(),
    include_recent: z.boolean().default(false),
  })
  .strict();
export type ManageSubagentsInput = z.infer<typeof ManageSubagentsInputSchema>;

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
 * @deprecated ADR-0123: replaced by `SpawnSubagentInputSchema` (`spawn_subagent`). Kept in Stage 0
 * so existing callers compile cleanly until Stage 1 WS-B removes legacy `delegate_worker`.
 *
 * `delegate_worker` is a self-contained task brief. A Task never silently inherits the
 * whole conversation: goal + constraints + references + acceptance must stand on their own.
 * `project_apps[]` lets Turn fan out N independent app Tasks (one durable run + workspace
 * per app) through the Orchestrator without generating any HTML itself.
 */
export const DelegateWorkerInputSchema = z
  .object({
    goal: z.string().min(1).max(4000),
    delivery_mode: DeliveryModeSchema.optional(),
    project_apps: z.array(ProjectAppSpecSchema).min(1).max(8).optional(),
    constraints: z.array(z.string().min(1).max(300)).max(12).optional(),
    acceptance_criteria: z.array(z.string().min(1).max(300)).max(8).optional(),
    deliverables: z.array(DelegateDeliverableSchema).max(12).optional(),
    artifact_kind: KnownArtifactKindSchema.optional(),
    artifact_kinds: z.array(KnownArtifactKindSchema).max(24).optional(),
    style_notes: z.array(z.string().min(1).max(500)).max(12).optional(),
    external_commitment: z.boolean().optional(),
    verify_depth: VerifyDepthSchema.optional().describe("'auto'|'deep'"),
    route_flags: RouteBriefFlagsSchema.optional().describe(
      'cross_artifact_consistency|external_fact_check',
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

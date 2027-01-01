import { z } from 'zod';
import {
  SubagentContextModeSchema,
  SubagentIsolationSchema,
  SubagentNameSchema,
  SubagentRoleSchema,
  SubagentTemplateSchema,
} from './agent.js';
import { HumanCheckpointRequestSchema } from './checkpoints.js';
import { VerificationBriefSchema } from './verification.js';
import { ApprovalActionDetailSchema } from './autonomy.js';

/**
 * Durable Run lifecycle states (`docs/03-protocols-and-contracts.md` Section 2).
 */
export const RunStatusSchema = z.enum([
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_user',
  'interrupted',
  'completed',
  'failed',
  'escalated',
  'cancelled',
  'paused',
]);

export type RunStatus = z.infer<typeof RunStatusSchema>;

/**
 * ADR-0123 Revision 2: Dedicated execution lanes so Cron scheduled runs (`lane = 'cron'`,
 * `MAX_ACTIVE_CRON_SUBAGENTS = 2`) NEVER compete with interactive subagents
 * (`lane = 'interactive'`, `MAX_ACTIVE_SUBAGENTS = 6`).
 */
export const RUN_LANES = ['interactive', 'cron'] as const;
export const RunLaneSchema = z.enum(RUN_LANES);
export type RunLane = z.infer<typeof RunLaneSchema>;

/**
 * ADR-0123 Revision 3: Full subagent lifecycle states supporting pause, resume,
 * diagnosable failure, cascading stop, and startup `interrupted` recovery.
 */
export const SUBAGENT_LIFECYCLE_STATES = [
  'queued',
  'running',
  'paused',
  'awaiting_approval',
  'awaiting_user',
  'interrupted',
  'completed',
  'failed',
  'cancelled',
] as const;
export const SubagentLifecycleStateSchema = z.enum(SUBAGENT_LIFECYCLE_STATES);
export type SubagentLifecycleState = z.infer<typeof SubagentLifecycleStateSchema>;

/** Abort reason attached by the run pool when a user pauses a run. */
export const USER_PAUSE_ABORT_REASON = 'ailora:user_paused' as const;

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'completed',
  'escalated',
  'cancelled',
]);

/** Statuses that may be swept by startup recovery (`runStartupRecovery`). */
export const RECOVERABLE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_user',
  'paused',
]);

export const RunRecoveryReasonSchema = z.enum([
  'startup_restart',
  'legacy_upgrade',
  'redo_requested',
]);

export type RunRecoveryReason = z.infer<typeof RunRecoveryReasonSchema>;

/**
 * ADR-0124 WS1: Canonical pause reasons for resumable subagent runs (replacing hard `maxSteps=30`
 * terminal failures with soft step checkpoints and generalized stagnation pauses).
 */
export const SUBAGENT_PAUSED_REASONS = [
  'user_paused',
  'step_checkpoint',
  'stagnation',
  'approval_required',
  'human_checkpoint',
  'browser_takeover',
  'budget_checkpoint',
] as const;
export const SubagentPausedReasonSchema = z.enum(SUBAGENT_PAUSED_REASONS);
export type SubagentPausedReason = z.infer<typeof SubagentPausedReasonSchema>;

/** ADR-0124 WS1: Generalized stagnation classes detected by `AgentLoop`. */
export const SUBAGENT_STAGNATION_KINDS = [
  'repeat_call',
  'period2_cycle',
  'consecutive_errors',
] as const;
export const SubagentStagnationKindSchema = z.enum(SUBAGENT_STAGNATION_KINDS);
export type SubagentStagnationKind = z.infer<typeof SubagentStagnationKindSchema>;

/** ADR-0124 WS1: Structured soft-checkpoint progress metadata for resumable subagent runs. */
export const SubagentCheckpointMetadataSchema = z
  .object({
    paused_reason: SubagentPausedReasonSchema.optional(),
    cumulative_steps: z.number().int().nonnegative().optional(),
    resume_segments: z.number().int().nonnegative().optional(),
    step_budget_segment: z.number().int().positive().optional(),
    stagnation_kind: SubagentStagnationKindSchema.optional(),
    paused_at: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export type SubagentCheckpointMetadata = z.infer<typeof SubagentCheckpointMetadataSchema>;

/**
 * Persisted in `runs.recovery_state_json`; runtime-only and never written by a model.
 * `previous_status` records the pre-interruption state so the UI can explain what stopped.
 */
export const RunRecoveryStateSchema = z
  .object({
    previous_status: RunStatusSchema.optional(),
    reason: RunRecoveryReasonSchema.optional(),
    legacy_protocol: z.boolean().optional(),
    interrupted_at: z.string().datetime({ offset: true }).optional(),
    resumed_at: z.string().datetime({ offset: true }).optional(),
    resume_instruction: z.string().max(4000).optional(),
    redo_of_run_id: z.string().min(1).max(80).optional(),
    redone_as_run_id: z.string().min(1).max(80).optional(),
    /** ADR-0124 WS1: Soft step checkpoint & generalized stagnation pause telemetry. */
    paused_reason: SubagentPausedReasonSchema.optional(),
    cumulative_steps: z.number().int().nonnegative().optional(),
    resume_segments: z.number().int().nonnegative().optional(),
    step_budget_segment: z.number().int().positive().optional(),
    stagnation_kind: SubagentStagnationKindSchema.optional(),
    paused_at: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

export type RunRecoveryState = z.infer<typeof RunRecoveryStateSchema>;

export const ALLOWED_RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ['running', 'cancelled', 'paused', 'interrupted'],
  running: [
    'awaiting_approval',
    'awaiting_user',
    'completed',
    'failed',
    'escalated',
    'cancelled',
    'paused',
    'interrupted',
  ],
  awaiting_approval: ['running', 'cancelled', 'escalated', 'interrupted'],
  awaiting_user: ['running', 'cancelled', 'interrupted'],
  interrupted: ['running', 'cancelled'],
  failed: ['running', 'escalated', 'cancelled'],
  paused: ['running', 'cancelled', 'interrupted'],
  completed: [],
  escalated: [],
  cancelled: [],
};

export function isValidRunTransition(from: RunStatus, to: RunStatus): boolean {
  return ALLOWED_RUN_TRANSITIONS[from].includes(to);
}

/**
 * Incident circuit breaker threshold (`AGENTS.md` Section 2.2: `max_reopens = 3`).
 */
export const MAX_INCIDENT_REOPENS = 3;

/** Single request-level safety limit (characters) for user-authored request/source text. */
export const MAX_USER_REQUEST_CHARS = 32_000;

export function shouldEscalateIncident(reopenCount: number): boolean {
  return reopenCount >= MAX_INCIDENT_REOPENS;
}

export const RiskTierSchema = z.enum(['low', 'medium', 'high']);
export type RiskTier = z.infer<typeof RiskTierSchema>;

export const ApprovalScopeSchema = z.enum(['once', 'run', 'always']);
export type ApprovalScope = z.infer<typeof ApprovalScopeSchema>;

export const CredentialHandleSchema = z.string().regex(/^cred:\/\/[a-z0-9._-]+$/);

export const SpawnRunCommandSchema = z
  .object({
    schema_version: z.literal('1.0'),
    idempotency_key: z.string().min(1).max(160),
    trace_id: z.string().min(1).max(128),
    thread_id: z.string().min(1).max(128),
    session_key: z.string().min(3).max(200),
    title: z.string().min(1).max(120),
    intent: z.string().min(1).max(MAX_USER_REQUEST_CHARS),
    acceptance_criteria: z.array(z.string().min(1).max(500)).max(24),
    mode: z.enum(['sop', 'react']),
    sop_id: z.string().min(1).optional(),
    credential_scope: z.array(CredentialHandleSchema),
    constraints: z
      .object({
        max_rounds: z.number().int().min(1).max(50).default(12),
        max_cost_usd: z.number().min(0.01).max(25.0),
        timeout_ms: z.number().int().min(1000).max(3_600_000).default(3_600_000),
        durability: z.enum(['async', 'exit', 'sync']),
      })
      .strict(),
    input_refs: z.array(z.string().min(1)),
    worker_id: z.string().min(1).max(120).optional(),
    worker_label: z.string().min(1).max(120).optional(),
    worker_role: z.enum(['lead', 'subagent', 'scheduled', 'sop']).optional(),
    /** ADR-0040 role profile for this Run (subagents only; `main` is the Turn, not a Run). */
    agent_role: SubagentRoleSchema.optional(),
    /** Parent Run when this Run is dispatched as a subagent; depth/edges are validated by run creation. */
    parent_run_id: z.string().min(1).max(80).optional(),
    /** ADR-0123 Pillar C/D: Built-in specialist template or custom `workspace/agents/<slug>.md` slug. */
    template: SubagentTemplateSchema.optional(),
    /** ADR-0123 Revision 2: Execution lane (`'interactive'` cap 6 vs reserved `'cron'` cap 2). */
    lane: RunLaneSchema.optional(),
    /** ADR-0123 Pillar C: Context initialization mode (`'fresh' | 'fork'`). */
    context_mode: SubagentContextModeSchema.optional(),
    /** ADR-0123 Pillar D: Shared-workspace relative cwd (`runs/<slug>-<shortId>/` default). */
    workspace_cwd: z.string().min(1).max(400).optional(),
    /** ADR-0123 Pillar C/D: Concurrency isolation mode (`'shared' | 'git_worktree'`). */
    isolation: SubagentIsolationSchema.optional(),
    /** ADR-0123 Pillar C: Optional short lowercase slug for subagent identity. */
    subagent_name: SubagentNameSchema.optional(),
    /** ADR-0123 Revision 3: Optional runtime backend (`builtin` | `acp` | `a2a`). */
    runtime_backend: z.enum(['builtin', 'acp', 'a2a']).optional(),
    /** Optional external agent target id when `runtime_backend` is `acp` or `a2a`. */
    target_agent: z.string().min(1).max(120).optional(),
    /** ADR-0123 Revision 1: Least-privilege exact recipients for `email` specialist subagents. */
    expected_recipients: z.array(z.string().min(1).max(254)).max(20).optional(),
    /** Structured ADR-0041 brief used by the server to derive and persist RouteDecision. */
    verification_brief: VerificationBriefSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === 'sop' && !val.sop_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sop_id'],
        message: 'sop_id is required when mode is "sop"',
      });
    }
    if (val.mode === 'sop' && val.agent_role && val.agent_role !== 'worker') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['agent_role'],
        message: 'Built-in SOP runs are worker-role only; verifier cannot run SOP paths',
      });
    }
    if (val.mode === 'sop' && val.parent_run_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['parent_run_id'],
        message: 'Built-in SOP runs are root worker runs only; child runs cannot run SOP paths',
      });
    }
  });

export type SpawnRunCommand = z.infer<typeof SpawnRunCommandSchema>;

export const InterruptApprovalRequestSchema = z
  .object({
    connector: z.string().min(1).max(80),
    destination: z.string().min(1).max(256),
    use_case: z.string().min(1).max(120),
    impact_summary: z.string().min(1).max(500),
    script_preview: z.string().max(16_000).optional(),
    risk_tier: RiskTierSchema,
    allowed_scopes: z.array(ApprovalScopeSchema).min(1),
    /** Structured action detail (no raw bodies/secrets) used for server-side offers/cards. */
    detail: ApprovalActionDetailSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.risk_tier === 'high') {
      const hasDisallowedScope = val.allowed_scopes.some((scope) => scope !== 'once');
      if (hasDisallowedScope || !val.allowed_scopes.includes('once')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['allowed_scopes'],
          message: 'High-risk approvals strictly permit ["once"] scope only',
        });
      }
    }
  });

export const InterruptChoiceRequestSchema = z
  .object({
    multi: z.boolean(),
    prompt: z.string().min(1).max(500),
    options: z
      .array(
        z
          .object({
            id: z.string().min(1).max(80),
            label: z.string().min(1).max(200),
            meta: z.string().max(240).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(12),
  })
  .strict();

export const InterruptSpecSchema = z
  .object({
    awaiting: z.enum(['approval', 'choice', 'browser_takeover', 'clarification', 'checkpoint']),
    expires_at: z.string().datetime({ offset: true }).nullable(),
    approval_request: InterruptApprovalRequestSchema.optional(),
    choice_request: InterruptChoiceRequestSchema.optional(),
    checkpoint_request: HumanCheckpointRequestSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.awaiting === 'approval' && !val.approval_request) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['approval_request'],
        message: 'approval_request is required when awaiting is "approval"',
      });
    }
    if (val.awaiting === 'choice' && !val.choice_request) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['choice_request'],
        message: 'choice_request is required when awaiting is "choice"',
      });
    }
    if (val.awaiting === 'checkpoint' && !val.checkpoint_request) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['checkpoint_request'],
        message: 'checkpoint_request is required when awaiting is "checkpoint"',
      });
    }
  });

export type InterruptSpec = z.infer<typeof InterruptSpecSchema>;

export const StepArtifactSchema = z
  .object({
    relative_path: z
      .string()
      .min(1)
      .refine((p) => !p.includes('..') && !p.startsWith('/') && !p.includes('\\'), {
        message: 'Artifact relative_path must stay inside tasks/<run-id>/',
      }),
    kind: z.enum(['markdown', 'table', 'code_diff', 'mermaid', 'html_preview', 'media', 'file']),
    mime_type: z.string().min(3).max(120),
    bytes: z.number().int().nonnegative(),
    title: z.string().min(1).max(160),
  })
  .strict();

export const StepExecutionResultSchema = z
  .object({
    step_id: z.string().min(1).max(80),
    attempt: z.number().int().min(1),
    status: z.enum(['succeeded', 'failed', 'interrupted']),
    summary: z.string().max(500),
    outputs: z.record(z.unknown()),
    artifacts: z.array(StepArtifactSchema),
    error: z
      .object({
        code: z.string().min(1),
        retryable: z.boolean(),
        message: z.string().min(1),
      })
      .strict()
      .optional(),
    interrupt: InterruptSpecSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.status === 'failed' && !val.error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['error'],
        message: 'error details are required when step status is "failed"',
      });
    }
    if (val.status === 'interrupted' && !val.interrupt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['interrupt'],
        message: 'interrupt spec is required when step status is "interrupted"',
      });
    }
  });

export type StepExecutionResult = z.infer<typeof StepExecutionResultSchema>;

/**
 * ADR-0123 Pillar C/D & Revision 2: Subagent metadata columns stored on `runs`
 * (`0010_unified_agent_inbox_and_subagents.sql`). Legacy runs have nullable metadata `null`
 * and `lane = 'interactive'`.
 */
export const SubagentRunMetadataSchema = z
  .object({
    template: SubagentTemplateSchema.nullable().default(null),
    lane: RunLaneSchema.default('interactive'),
    context_mode: SubagentContextModeSchema.nullable().default(null),
    workspace_cwd: z.string().min(1).max(400).nullable().default(null),
    isolation: SubagentIsolationSchema.nullable().default(null),
    subagent_name: z.string().min(1).max(64).nullable().default(null),
  })
  .strict();
export type SubagentRunMetadata = z.infer<typeof SubagentRunMetadataSchema>;

/**
 * ADR-0123 Pillar E: Clean subagent status projection for APIs and UI chrome
 * (zero obsolete `verifier`, `env_unavailable`, or `budget_checkpoint` labels).
 */
export const SubagentRunSummarySchema = z
  .object({
    run_id: z.string().min(1).max(128),
    thread_id: z.string().min(1).max(128),
    subagent_name: z.string().min(1).max(64).nullable().optional(),
    title: z.string().min(1).max(160),
    template: SubagentTemplateSchema.nullable().optional(),
    lane: RunLaneSchema.optional(),
    context_mode: SubagentContextModeSchema.nullable().optional(),
    isolation: SubagentIsolationSchema.nullable().optional(),
    workspace_cwd: z.string().max(400).nullable().optional(),
    status: RunStatusSchema,
    paused_reason: SubagentPausedReasonSchema.nullable().optional(),
    current_round: z.number().int().nonnegative(),
    max_rounds: z.number().int().positive(),
    cumulative_steps: z.number().int().nonnegative().optional(),
    resume_segments: z.number().int().nonnegative().optional(),
    step_budget_segment: z.number().int().positive().optional(),
    summary_md: z.string().nullable().optional(),
    error_summary: z.string().max(400).nullable().optional(),
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
    completed_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();
export type SubagentRunSummary = z.infer<typeof SubagentRunSummarySchema>;

/**
 * ADR-0123 Revision 1: Concise payload returned by `manage_subagents(action='inspect')`
 * summarizing steps completed, elapsed duration, written files, and any diagnosable error.
 */
export const SubagentInspectSummarySchema = z
  .object({
    run_id: z.string().min(1).max(128),
    subagent_name: z.string().min(1).max(64).nullable().optional(),
    template: SubagentTemplateSchema.nullable().optional(),
    lane: RunLaneSchema.default('interactive'),
    status: SubagentLifecycleStateSchema,
    paused_reason: SubagentPausedReasonSchema.nullable().optional(),
    steps_completed: z.number().int().nonnegative(),
    max_rounds: z.number().int().positive(),
    cumulative_steps: z.number().int().nonnegative().optional(),
    resume_segments: z.number().int().nonnegative().optional(),
    step_budget_segment: z.number().int().positive().optional(),
    elapsed_ms: z.number().int().nonnegative(),
    workspace_cwd: z.string().max(400).nullable().optional(),
    written_files: z.array(z.string().min(1).max(512)).max(64).default([]),
    last_error: z.string().max(400).nullable().optional(),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type SubagentInspectSummary = z.infer<typeof SubagentInspectSummarySchema>;

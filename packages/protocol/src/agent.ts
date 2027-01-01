import { z } from 'zod';
import { AiloraError } from './errors.js';
import { KnownArtifactKindSchema } from './verification.js';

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

/**
 * ADR-0124 WS3: Low inbox priority for non-urgent Steward heartbeat wakeups so explicit
 * user messages (`0`) and user reminders (`REMINDER_INBOX_PRIORITY = 100`) always preempt.
 */
export const HEARTBEAT_INBOX_PRIORITY = -10;

/** ADR-0124 WS1: Default per-segment step budget for Main `AgentLoop` turns. */
export const MAIN_STEP_BUDGET_SEGMENT_DEFAULT = 24;

/** ADR-0124 WS1: Default per-segment step budget for Subagent `AgentLoop` runs before soft checkpoint pause. */
export const SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT = 30;

/** ADR-0124 WS1: Safety ceiling on resumable soft-checkpoint segments per subagent run. */
export const SUBAGENT_MAX_RESUME_SEGMENTS = 10;

/** ADR-0124 WS1: Bounded per-thread retention cap for static `'paused'` subagents (decoupled from Lane 2 active cap). */
export const MAX_PAUSED_SUBAGENTS_PER_THREAD = 12;

/** ADR-0124 WS1: Steward housekeeping TTL (24h) for unclaimed paused checkpoint subagents. */
export const PAUSED_SUBAGENT_TTL_MS = 24 * 60 * 60 * 1000;

/** ADR-0124 WS1: Consecutive all-error steps before generalized stagnation fuse triggers. */
export const STAGNATION_CONSECUTIVE_ERROR_STEPS = 4;

/** ADR-0124 WS1: Minimum full period-2 alternating cycles (`A->B->A->B`) before stagnation fuse triggers. */
export const STAGNATION_PERIOD2_MIN_CYCLES = 2;

/** ADR-0123 Lane 4: Maximum deferral ceiling for scheduled Steward heartbeat windows (5 min). */
export const HEARTBEAT_WINDOW_MAX_DEFER_MS = 5 * 60_000;

/** ADR-0123 Lane 4: Maximum deferral ceiling for Steward quiet reflection (30 min). */
export const HEARTBEAT_REFLECTION_MAX_DEFER_MS = 30 * 60_000;

/** ADR-0123 Stage 0.2: Fixed prefix token budget (`sysTok + toolsTok`) for lean 19/20-tool `main` turns. */
export const MAIN_FIXED_PREFIX_TOKEN_BUDGET = 5_000;

/**
 * ADR-0123 Stage 0.2: Upper token ceiling for lean subagent system templates (target ~600-1,000 tokens).
 * Subagent prefixes strictly exclude `SOUL.md`, `IDENTITY.md`, `USER.md`, `MEMORY.md`, and `<self_manifest>`.
 */
export const SUBAGENT_PREFIX_TARGET_MAX_TOKENS = 1_200;

/** ADR-0123 Stage 0.2: Maximum recent main-thread messages copied into a `context_mode: 'fork'` subagent snapshot. */
export const SUBAGENT_FORK_MAX_MESSAGES = 16;

/** ADR-0123 Stage 0.2: Maximum token budget for a `context_mode: 'fork'` subagent history snapshot. */
export const SUBAGENT_FORK_MAX_TOKENS = 24_000;

/** ADR-0123 Stage 0.2: Maximum byte size (10 MiB) for native PDF attachment pass-through in unified `read`. */
export const READ_NATIVE_PDF_MAX_BYTES = 10 * 1024 * 1024;

/** ADR-0123 Pillar C: Max UTF-16 character length for persistent `agent_messages.content`. */
export const AGENT_MESSAGE_MAX_CONTENT_CHARS = 32_000;

/**
 * ADR-0123 Stage 0.2: Four built-in async subagent specialist templates:
 * - `'research'`: 7 core read-only tools + conditional `mcp` (`readOnlyHint && !destructiveHint`) + OS sandbox `--ro-bind`.
 * - `'worker'`: 22 core engineering/workspace/shell/git/publish tools + conditional `mcp`; no `browser`/`send_email`/spawn/presentation/memory/recall.
 * - `'browser'`: 8 tools — browser automation + unified `read`/`write`/`web_fetch`/`publish`/coordination.
 * - `'email'`: 4 least-privilege tools (`send_email`, `read`, `request_human_checkpoint`, `send_message`); strictly NO `shell`, `write`, `edit`, `apply_patch`, `browser`, or `mcp`.
 */
export const BUILTIN_SUBAGENT_TEMPLATES = ['research', 'worker', 'browser', 'email'] as const;
export const BuiltinSubagentTemplateSchema = z.enum(BUILTIN_SUBAGENT_TEMPLATES);
export type BuiltinSubagentTemplate = z.infer<typeof BuiltinSubagentTemplateSchema>;

/** Alias for `BUILTIN_SUBAGENT_TEMPLATES`. */
export const SUBAGENT_TEMPLATES = BUILTIN_SUBAGENT_TEMPLATES;

/** Reserved system/retired role names and built-in template names that cannot be shadowed by custom or plugin subagent templates. */
export const RESERVED_SUBAGENT_TEMPLATE_SLUGS: ReadonlySet<string> = new Set([
  'main',
  'verifier',
  'coordinator',
  ...BUILTIN_SUBAGENT_TEMPLATES,
]);

/**
 * Slug for a custom workspace/plugin subagent template stored at `<dataDir>/workspace/agents/<slug>.md`
 * or plugin `agents/<slug>.md`. Built-in templates (`research`, `worker`, `browser`, `email`) and
 * reserved system roles (`main`, `verifier`, `coordinator`) are rejected so plugins/custom templates
 * can never shadow built-in templates.
 */
export const CustomSubagentTemplateSlugSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,47}$/,
    'Custom subagent template slug must be 1-48 lowercase alphanumeric, hyphen, or underscore characters',
  )
  .refine(
    (slug) => !RESERVED_SUBAGENT_TEMPLATE_SLUGS.has(slug),
    'Reserved system role or built-in template name cannot be used as a custom subagent template slug',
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

const SUBAGENT_FORBIDDEN_CWD_ROOT_SEGMENTS = new Set(['plugins', 'plugin-data']);
const INBOUND_EMAIL_FORBIDDEN_CWD_ROOT_SEGMENTS = new Set([
  'tools',
  'agents',
  'plugins',
  'plugin-data',
]);

export interface ValidateSubagentWorkspaceCwdResult {
  readonly ok: boolean;
  readonly canonicalRel?: string | undefined;
  readonly error?: string | undefined;
}

/**
 * Returns true if a single path segment refers to Git internals (`.git`),
 * case-insensitively and tolerating Windows trailing spaces/dots (e.g. `.git.`).
 * Legitimate entries such as `.gitignore`, `.github`, `.gitkeep`, or `wt` return false.
 */
export function isGitInternalPathSegment(segment: string): boolean {
  return (
    segment
      .trim()
      .toLowerCase()
      .replace(/[\s.]+$/, '') === '.git'
  );
}

/**
 * Normalizes a subagent `workspace_cwd` relative path into a clean POSIX path relative
 * to `<dataDir>/workspace/` (returning `''` for workspace root).
 * Strips ONLY standalone `.` / leading `./` prefixes and whole leading `workspace`
 * segments (case-insensitively), NEVER stripping a leading `.` from dot-prefixed
 * directory names such as `.workspace`, `.tools`, `.agents`, `.plugins`, or `.scratch`.
 */
export function normalizeSubagentWorkspaceRelativePath(workspaceCwd?: string | null): string {
  const raw = (workspaceCwd ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!raw) return '';
  const withoutDotSlash = raw === '.' ? '' : raw.replace(/^(?:\.\/)+/, '');
  if (!withoutDotSlash) return '';
  let segments = withoutDotSlash
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.');
  while (segments[0]?.toLowerCase() === 'workspace') {
    segments = segments.slice(1);
  }
  return segments.join('/');
}

/**
 * Converts a subagent `workspace_cwd` into the canonical `<dataDir>`-relative
 * `workspaceSubdir` (`'workspace'` or `'workspace/<rel>'`).
 */
export function toSubagentWorkspaceSubdir(workspaceCwd?: string | null): string {
  const rel = normalizeSubagentWorkspaceRelativePath(workspaceCwd);
  return rel ? `workspace/${rel}` : 'workspace';
}

/**
 * Validates and canonicalizes a caller-supplied subagent `workspace_cwd` relative path.
 * Rejects null bytes, absolute paths, Windows drive letters/colons, any `..` traversal segment,
 * any `.git` internals segment, and protected `plugins` / `plugin-data` trees (plus workspace
 * root / `tools` / `agents` when `inboundEmail` is true).
 */
export function validateSubagentWorkspaceCwd(
  rawInput: string,
  options?: { readonly inboundEmail?: boolean | undefined },
): ValidateSubagentWorkspaceCwdResult {
  const trimmed = rawInput.trim();
  if (trimmed.length < 1 || trimmed.length > 400) {
    return { ok: false, error: 'workspace_cwd must be 1-400 chars' };
  }
  if (trimmed.includes('\0')) {
    return { ok: false, error: 'workspace_cwd must not contain null bytes' };
  }
  if (/^[\\/]/.test(trimmed)) {
    return { ok: false, error: 'workspace_cwd must be a relative path inside workspace/' };
  }
  if (trimmed.includes(':')) {
    return { ok: false, error: 'workspace_cwd must not contain drive letters or colons' };
  }
  const rawSegments = trimmed.split(/[\\/]+/).map((seg) => seg.trim());
  if (rawSegments.some((seg) => seg === '..')) {
    return { ok: false, error: 'workspace_cwd must not contain ".." path traversal segments' };
  }
  let segments = rawSegments.filter((seg) => seg.length > 0 && seg !== '.');
  while (segments[0]?.toLowerCase() === 'workspace') {
    segments = segments.slice(1);
  }
  if (segments.some((seg) => isGitInternalPathSegment(seg))) {
    return {
      ok: false,
      error: 'workspace_cwd cannot target .git internals',
    };
  }
  const firstLower = segments[0]?.toLowerCase();
  if (firstLower && SUBAGENT_FORBIDDEN_CWD_ROOT_SEGMENTS.has(firstLower)) {
    return {
      ok: false,
      error: `workspace_cwd cannot target protected directory "${segments[0]}"`,
    };
  }
  const canonicalRel = segments.length === 0 ? '.' : segments.join('/');
  if (options?.inboundEmail) {
    if (
      segments.length === 0 ||
      canonicalRel === '.' ||
      (firstLower !== undefined && INBOUND_EMAIL_FORBIDDEN_CWD_ROOT_SEGMENTS.has(firstLower))
    ) {
      return {
        ok: false,
        error: `Inbound email subagents cannot target workspace_cwd "${trimmed}"`,
      };
    }
  }
  return { ok: true, canonicalRel };
}

/** ADR-0123 Pillar C: Minimal `spawn_subagent` (`main`-only) tool input contract. */
export const SpawnSubagentInputSchema = z
  .object({
    name: z.string().optional(),
    goal: z.string(),
    template: z.string().default('worker'),
    context_mode: SubagentContextModeSchema.default('fresh'),
    isolation: SubagentIsolationSchema.default('shared'),
    workspace_cwd: z.string().optional(),
    constraints: z.array(z.string()).optional(),
    expected_recipients: z.array(z.string()).optional(),
    expected_sites: z.array(z.string()).optional(),
    runtime_backend: z.enum(['builtin', 'acp', 'a2a']).optional(),
    target_agent: z.string().optional(),
    max_rounds: z.number().int().optional(),
    max_cost_usd: z.number().optional(),
    goal_id: z.string().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.name !== undefined && !SubagentNameSchema.safeParse(val.name).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['name'],
        message: 'Invalid subagent name slug',
      });
    }
    if (val.goal.length < 1 || val.goal.length > 8_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['goal'],
        message: 'goal must be 1-8000 chars',
      });
    }
    if (!SubagentTemplateSchema.safeParse(val.template).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['template'],
        message: 'Invalid subagent template',
      });
    }
    if (val.workspace_cwd !== undefined) {
      const cwdCheck = validateSubagentWorkspaceCwd(val.workspace_cwd);
      if (!cwdCheck.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['workspace_cwd'],
          message: cwdCheck.error ?? 'Invalid workspace_cwd',
        });
      }
    }
    if (
      val.constraints !== undefined &&
      (val.constraints.length > 12 || val.constraints.some((c) => c.length < 1 || c.length > 400))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['constraints'],
        message: 'constraints allows up to 12 items of 1-400 chars',
      });
    }
    if (
      val.expected_recipients !== undefined &&
      (val.expected_recipients.length > 20 ||
        val.expected_recipients.some((r) => r.length < 1 || r.length > 254))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expected_recipients'],
        message: 'expected_recipients allows up to 20 items of 1-254 chars',
      });
    }
    if (
      val.expected_sites !== undefined &&
      (val.expected_sites.length > 50 ||
        val.expected_sites.some((s) => s.length < 1 || s.length > 253))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expected_sites'],
        message: 'expected_sites allows up to 50 items of 1-253 chars',
      });
    }
    if (
      val.target_agent !== undefined &&
      (val.target_agent.length < 1 || val.target_agent.length > 120)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target_agent'],
        message: 'target_agent must be 1-120 chars',
      });
    }
    if (val.max_rounds !== undefined && (val.max_rounds < 1 || val.max_rounds > 100)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['max_rounds'],
        message: 'max_rounds must be 1-100',
      });
    }
    if (val.max_cost_usd !== undefined && (val.max_cost_usd < 0.01 || val.max_cost_usd > 25.0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['max_cost_usd'],
        message: 'max_cost_usd must be 0.01-25.0',
      });
    }
    if (val.goal_id !== undefined && (val.goal_id.length < 1 || val.goal_id.length > 128)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['goal_id'],
        message: 'goal_id must be 1-128 chars',
      });
    }
  });
export type SpawnSubagentInput = z.infer<typeof SpawnSubagentInputSchema>;

/** ADR-0123 Pillar C: Persistent bidirectional `send_message` (`main <-> subagent`) tool input. */
export const SendMessageInputSchema = z
  .object({
    to: z.string(),
    kind: AgentMessageKindSchema.default('instruction'),
    content: z.string(),
    deliverables: z
      .array(
        z
          .object({
            kind: z.enum(['file', 'board', 'media', 'library_item']),
            title: z.string().optional(),
            path: z.string().optional(),
            library_item_id: z.string().optional(),
            board_id: z.string().optional(),
            mime_type: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.to.length < 1 || val.to.length > 128) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'to must be 1-128 chars',
      });
    }
    if (val.content.length < 1 || val.content.length > AGENT_MESSAGE_MAX_CONTENT_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: `content must be 1-${AGENT_MESSAGE_MAX_CONTENT_CHARS} chars`,
      });
    }
    if (val.deliverables !== undefined) {
      if (val.deliverables.length > 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['deliverables'],
          message: 'deliverables allows at most 32 items',
        });
      }
      for (let i = 0; i < val.deliverables.length; i++) {
        const res = AgentMessageDeliverableSchema.safeParse(val.deliverables[i]);
        if (!res.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['deliverables', i],
            message: res.error.issues[0]?.message ?? 'Invalid deliverable item',
          });
        }
      }
    }
  });
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

/** ADR-0123 Pillar C / Revision 1: Minimal `manage_subagents` (`main`-only) lifecycle control tool input. */
export const ManageSubagentsActionSchema = z.enum(['list', 'inspect', 'pause', 'resume', 'stop']);
export type ManageSubagentsAction = z.infer<typeof ManageSubagentsActionSchema>;

export const ManageSubagentsInputSchema = z
  .object({
    action: ManageSubagentsActionSchema.default('list'),
    run_id: z.string().optional(),
    subagent_name: z.string().optional(),
    instruction: z.string().optional(),
    reason: z.string().optional(),
    include_recent: z.boolean().default(false),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.run_id !== undefined && (val.run_id.length < 1 || val.run_id.length > 128)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['run_id'],
        message: 'run_id 1-128 chars',
      });
    }
    if (
      val.subagent_name !== undefined &&
      !SubagentNameSchema.safeParse(val.subagent_name).success
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['subagent_name'],
        message: 'Invalid subagent_name slug',
      });
    }
    if (
      val.instruction !== undefined &&
      (val.instruction.length < 1 || val.instruction.length > 4_000)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['instruction'],
        message: 'instruction 1-4000 chars',
      });
    }
    if (val.reason !== undefined && (val.reason.length < 1 || val.reason.length > 1_000)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: 'reason 1-1000 chars',
      });
    }
  });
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

/** ADR-0124 WS4: Canonical 7 presence states supported by `memory(action="set_avatar")`. */
export const AVATAR_PRESENCE_STATES = [
  'idle',
  'listening',
  'thinking',
  'working',
  'wait',
  'done',
  'quiet',
] as const;
export type AvatarPresenceState = (typeof AVATAR_PRESENCE_STATES)[number];

/** ADR-0124 WS4: Optional per-state workspace-relative media paths for `memory(action="set_avatar")`. */
export const MemoryAvatarStatesInputSchema = z
  .object({
    idle: z.string().optional(),
    listening: z.string().optional(),
    thinking: z.string().optional(),
    working: z.string().optional(),
    wait: z.string().optional(),
    done: z.string().optional(),
    quiet: z.string().optional(),
  })
  .strict();
export type MemoryAvatarStatesInput = z.infer<typeof MemoryAvatarStatesInputSchema>;

/** ADR-0123 Stage 0.2 + ADR-0124 WS4: Consolidated `memory` tool actions including headless `set_avatar`. */
export const MEMORY_TOOL_ACTIONS = [
  'set_preference',
  'rename',
  'edit_doc',
  'tidy',
  'set_avatar',
] as const;
export const MemoryToolActionSchema = z.enum(MEMORY_TOOL_ACTIONS);
export type MemoryToolAction = z.infer<typeof MemoryToolActionSchema>;

/**
 * ADR-0123 Stage 0.2 + ADR-0124 WS4: Unified `memory` tool contract consolidating
 * `set_preference`, `rename`, `edit_doc`, `tidy`, and vendor-neutral headless `set_avatar`.
 * Preserves the 4 standing persona/user docs (`IDENTITY.md`, `SOUL.md`, `USER.md`, `MEMORY.md`),
 * `PROACTIVE_PREFERENCES.md` isolation (via `set_preference` only), and out-of-band `proposal` cards.
 */
export const MemoryToolInputSchema = z
  .object({
    action: MemoryToolActionSchema,
    key: z.string().optional(),
    value: z.string().optional(),
    note: z.string().optional(),
    display_name: z.string().optional(),
    doc_key: z.enum(IDENTITY_DOC_KEYS).optional(),
    content_md: z.string().optional(),
    reason: z.string().optional(),
    dry_run: z.boolean().optional(),
    path: z.string().optional(),
    states: MemoryAvatarStatesInputSchema.optional(),
    style_note: z.string().optional(),
    restore_default: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.key !== undefined && (val.key.length < 1 || val.key.length > 80)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['key'],
        message: 'key must be 1-80 chars',
      });
    }
    if (val.value !== undefined && (val.value.length < 1 || val.value.length > 2000)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: 'value must be 1-2000 chars',
      });
    }
    if (val.note !== undefined && val.note.length > 500) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'note max 500 chars' });
    }
    if (
      val.display_name !== undefined &&
      (val.display_name.length < 1 || val.display_name.length > 40)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['display_name'],
        message: 'display_name must be 1-40 chars',
      });
    }
    if (
      val.content_md !== undefined &&
      (val.content_md.length < 1 || val.content_md.length > 20_000)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content_md'],
        message: 'content_md must be 1-20000 chars',
      });
    }
    if (val.reason !== undefined && val.reason.length > 1000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reason'],
        message: 'reason max 1000 chars',
      });
    }
    if (
      val.path !== undefined &&
      (val.path.length < 1 || val.path.length > 512 || val.path.includes('\0'))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path'],
        message: 'path must be 1-512 chars without null bytes',
      });
    }
    if (val.style_note !== undefined && val.style_note.length > 200) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['style_note'],
        message: 'style_note max 200 chars',
      });
    }
    let hasStatePaths = false;
    if (val.states !== undefined) {
      for (const stateKey of AVATAR_PRESENCE_STATES) {
        const entry = val.states[stateKey];
        if (entry === undefined) continue;
        hasStatePaths = true;
        if (entry.length < 1 || entry.length > 512 || entry.includes('\0')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['states', stateKey],
            message: `${stateKey} path must be 1-512 chars without null bytes`,
          });
        }
      }
    }
    if (val.action === 'set_preference') {
      if (!val.key) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['key'],
          message: 'key is required when action is "set_preference"',
        });
      }
      if (!val.value) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['value'],
          message: 'value is required when action is "set_preference"',
        });
      }
    }
    if (val.action === 'rename' && !val.display_name) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['display_name'],
        message: 'display_name is required when action is "rename"',
      });
    }
    if (val.action === 'edit_doc' && !val.content_md) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content_md'],
        message: 'content_md is required when action is "edit_doc"',
      });
    }
    if (val.action === 'set_avatar') {
      if (val.restore_default === true) {
        if (val.path !== undefined || hasStatePaths) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['restore_default'],
            message: 'restore_default cannot be combined with path or states',
          });
        }
      } else if (val.path === undefined && !hasStatePaths) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['path'],
          message: 'set_avatar requires path, states, or restore_default=true',
        });
      }
    }
  });
export type MemoryToolInput = z.infer<typeof MemoryToolInputSchema>;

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
 * The three dispositions a Turn can produce. They are observations for the ledger and
 * validator, not a user-visible "task mode".
 */
export const TurnDispositionSchema = z.enum(['answer', 'task_control', 'memory_update']);
export type TurnDisposition = z.infer<typeof TurnDispositionSchema>;

import { z } from 'zod';
import {
  type AgentToolProfile,
  AgentToolProfileSchema,
  type BuiltinSubagentTemplate,
  isBuiltinSubagentTemplate,
  ManageSubagentsInputSchema,
  MemoryToolInputSchema,
  SendMessageInputSchema,
  SpawnSubagentInputSchema,
  type SubagentTemplate,
  SubagentTemplateSchema,
  type ToolMetadata,
  type ToolSideEffectScope,
} from './agent.js';
import { CheckpointKindSchema } from './checkpoints.js';
import { EmailSendInputSchema, PlainEmailAddressSchema } from './email.js';
import { AiloraError } from './errors.js';
import { ManagePluginActionSchema, PluginNameSchema } from './plugins.js';
import { PresentInputSchema, PublishInputSchema } from './presentation.js';
import { RECALL_MAX_OUTPUT_BYTES, RecallInputSchema } from './recall.js';
import { MAX_USER_REQUEST_CHARS } from './runs.js';
import { WorkerRuntimeKindSchema } from './worker-runtime.js';
import { GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS, ReadInputSchema } from './workspace.js';

/**
 * Unified tool registry (`docs/adr/0034`, `docs/adr/0040`, converged by `docs/adr/0123` Stage 0.2):
 * the single source of truth for every active LLM-visible tool's schema, description, metadata,
 * approval policy, result budget, role profile (`main` / `worker`), and specialist template.
 *
 * ZERO dual-registration: only the 33 converged active tools exist here (19 main base + 1 deferred
 * `mcp` = 20 max on `main`; 13 worker-only specialist tools; 0 retired `verifier` tools).
 */

export interface RegistryApprovalPolicy {
  readonly connector: string;
  readonly use_case?: string | undefined;
  readonly conditional?: 'policy' | 'risk' | 'payment' | 'external' | undefined;
  readonly risk_tier: 'low' | 'medium' | 'high';
}

export interface RegistryResultBudget {
  readonly max_lines: number;
  readonly max_bytes: number;
}

export interface RegistryToolDefinition {
  readonly metadata: ToolMetadata;
  readonly description: string;
  readonly inputSchema: z.ZodTypeAny;
  readonly mutating: boolean;
  readonly side_effect_scope: ToolSideEffectScope;
  readonly approval?: RegistryApprovalPolicy | undefined;
  readonly result_budget: RegistryResultBudget;
  readonly result_budget_bytes: number;
  readonly idempotency: 'required' | 'optional';
  readonly deprecated?: boolean | undefined;
}

export interface WorkerToolResultBudget {
  readonly maxLines: number;
  readonly maxBytes: number;
}

export interface WorkerToolContract {
  readonly name: string;
  readonly mutating: boolean;
  readonly requiresApproval: boolean;
  readonly idempotent: boolean;
  readonly resultBudget: WorkerToolResultBudget;
}

const WORKER_MAX_OUTPUT_BYTES = 51_200;

/** ADR-0122: Worker sandbox inline stdout/stderr budget (full output spills to `.scratch/tool-outputs/`). */
export const WORKER_SANDBOX_INLINE_MAX_LINES = 200;
export const WORKER_SANDBOX_INLINE_MAX_BYTES = 12_288;
export const WORKER_SANDBOX_INLINE_BUDGET: RegistryResultBudget = Object.freeze({
  max_lines: WORKER_SANDBOX_INLINE_MAX_LINES,
  max_bytes: WORKER_SANDBOX_INLINE_MAX_BYTES,
});

/**
 * @deprecated ADR-0123 Stage 0.2: subagents report completion via `send_message(kind='done')`.
 * Kept temporarily for `apps/server/src/worker/tools/delivery-tools.ts` until Stage 1 WS-B deletes `finish`.
 */
export const WORKER_FINISH_SUMMARY_MAX_CHARS = 24_000;
/**
 * @deprecated ADR-0123 Stage 0.2: subagents report completion via `send_message(kind='done')`.
 * Kept temporarily for `apps/server/src/worker/tools/delivery-tools.ts` until Stage 1 WS-B deletes `finish`.
 */
export const WORKER_FINISH_INTERNAL_FINDINGS_MAX_CHARS = 24_000;

const DEFAULT_RESULT_BUDGET: RegistryResultBudget = {
  max_lines: 2000,
  max_bytes: 51_200,
};

const DEFAULT_RESULT_BUDGET_BYTES = 51_200;

function defineTool(input: {
  readonly metadata: ToolMetadata;
  readonly description: string;
  readonly inputSchema: z.ZodTypeAny;
  readonly mutating: boolean;
  readonly approval?: RegistryApprovalPolicy | undefined;
  readonly deprecated?: boolean | undefined;
}): RegistryToolDefinition {
  return {
    metadata: input.metadata,
    description: input.description,
    inputSchema: input.inputSchema,
    mutating: input.mutating,
    side_effect_scope: input.metadata.side_effect_scope,
    ...(input.approval !== undefined ? { approval: input.approval } : {}),
    result_budget: DEFAULT_RESULT_BUDGET,
    result_budget_bytes: DEFAULT_RESULT_BUDGET_BYTES,
    idempotency: input.metadata.idempotency,
    ...(input.deprecated !== undefined ? { deprecated: input.deprecated } : {}),
  };
}

function conversationTool(input: {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodTypeAny;
  readonly execution: 'inline' | 'inline_memory';
  readonly read_only: boolean;
  readonly mutating: boolean;
  readonly requires_approval: boolean;
  readonly risk_tier: ToolMetadata['risk_tier'];
  readonly side_effect_scope: ToolSideEffectScope;
  readonly max_output_bytes: number;
  readonly idempotency: ToolMetadata['idempotency'];
}): RegistryToolDefinition {
  return defineTool({
    metadata: {
      name: input.name,
      execution: input.execution,
      read_only: input.read_only,
      requires_approval: input.requires_approval,
      risk_tier: input.risk_tier,
      side_effect_scope: input.side_effect_scope,
      max_output_bytes: input.max_output_bytes,
      idempotency: input.idempotency,
      profile: ['main'],
    },
    description: input.description,
    inputSchema: input.inputSchema,
    mutating: input.mutating,
  });
}

function workerTool(input: {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodTypeAny;
  readonly read_only: boolean;
  readonly mutating: boolean;
  readonly requires_approval: boolean;
  readonly risk_tier: ToolMetadata['risk_tier'];
  readonly side_effect_scope: ToolSideEffectScope;
  readonly idempotency?: ToolMetadata['idempotency'] | undefined;
  readonly approval?: RegistryApprovalPolicy | undefined;
  readonly profiles?: readonly AgentToolProfile[] | undefined;
}): RegistryToolDefinition {
  return defineTool({
    metadata: {
      name: input.name,
      execution: 'durable',
      read_only: input.read_only,
      requires_approval: input.requires_approval,
      risk_tier: input.risk_tier,
      side_effect_scope: input.side_effect_scope,
      max_output_bytes: WORKER_MAX_OUTPUT_BYTES,
      idempotency: input.idempotency ?? 'optional',
      profile: [...(input.profiles ?? ['worker'])],
    },
    description: input.description,
    inputSchema: input.inputSchema,
    mutating: input.mutating,
    ...(input.approval !== undefined ? { approval: input.approval } : {}),
  });
}

/** ADR-0123 Stage 0.2: Unified MCP tool schema consolidating `mcp_list_tools` + `mcp_call`. */
export const MCP_TOOL_ACTIONS = ['list', 'call'] as const;
export const McpToolActionSchema = z.enum(MCP_TOOL_ACTIONS);
export type McpToolAction = z.infer<typeof McpToolActionSchema>;

export const McpToolInputSchema = z
  .object({
    action: McpToolActionSchema,
    server: z.string().optional(),
    tool: z.string().optional(),
    args: z.record(z.unknown()).optional(),
    approval_id: z.string().optional(),
    idempotency_key: z.string().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.server !== undefined && (val.server.length < 1 || val.server.length > 120)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['server'],
        message: 'server 1-120 chars',
      });
    }
    if (val.tool !== undefined && (val.tool.length < 1 || val.tool.length > 120)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['tool'], message: 'tool 1-120 chars' });
    }
    if (
      val.approval_id !== undefined &&
      (val.approval_id.length < 1 || val.approval_id.length > 128)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['approval_id'],
        message: 'approval_id 1-128 chars',
      });
    }
    if (
      val.idempotency_key !== undefined &&
      (val.idempotency_key.length < 1 || val.idempotency_key.length > 128)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['idempotency_key'],
        message: 'idempotency_key 1-128 chars',
      });
    }
    if (val.action === 'call') {
      if (!val.server) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['server'],
          message: 'server is required when action is "call"',
        });
      }
      if (!val.tool) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tool'],
          message: 'tool is required when action is "call"',
        });
      }
    }
  });
export type McpToolInput = z.infer<typeof McpToolInputSchema>;

const ISO_DATETIME_SCHEMA = z.string().datetime({ offset: true });

/** ADR-0123 Stage 0.2: Semantic desk tool schema for `manage_goals` (renamed from `manage_watch`). */
export const ManageGoalsInputSchema = z
  .object({
    action: z.enum(['create', 'add_subgoal', 'update', 'complete', 'reopen']).default('create'),
    kind: z.enum(['goal', 'tracker']).optional(),
    goal_id: z.string().optional(),
    parent_id: z.string().optional(),
    routine_id: z.string().optional(),
    title: z.string().optional(),
    subtitle: z.string().nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.goal_id !== undefined && val.goal_id.length < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['goal_id'],
        message: 'goal_id non-empty',
      });
    }
    if (val.parent_id !== undefined && val.parent_id.length < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['parent_id'],
        message: 'parent_id non-empty',
      });
    }
    if (val.routine_id !== undefined && val.routine_id.length < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['routine_id'],
        message: 'routine_id non-empty',
      });
    }
    if (val.title !== undefined && (val.title.length < 1 || val.title.length > 160)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['title'], message: 'title 1-160 chars' });
    }
    if (val.subtitle !== undefined && val.subtitle !== null && val.subtitle.length > 300) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['subtitle'],
        message: 'subtitle max 300 chars',
      });
    }
  });
export type ManageGoalsInput = z.infer<typeof ManageGoalsInputSchema>;

/** ADR-0123 Stage 0.2: Semantic desk tool schema for `manage_schedules` (renamed from `manage_commitment`). */
export const ManageSchedulesInputSchema = z
  .object({
    action: z.enum(['create_once', 'create_recurring', 'pause', 'resume']).default('create_once'),
    kind: z.enum(['reminder', 'agent']).default('reminder'),
    permission_mode: z.enum(['auto', 'ask']).default('auto'),
    runtime_backend: WorkerRuntimeKindSchema.optional(),
    target_agent: z.string().optional(),
    title: z.string().optional(),
    reminder_text: z.string().optional(),
    delay_minutes: z.number().optional(),
    run_at_iso: z.string().optional(),
    cron_expr: z.string().optional(),
    goal_id: z.string().optional(),
    routine_id: z.string().optional(),
    track_in_watch: z.boolean().optional(),
    goal_title: z.string().optional(),
    goal_subtitle: z.string().optional(),
    expected_recipients: z.array(z.string()).optional(),
    expected_sites: z.array(z.string()).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.target_agent !== undefined &&
      (val.target_agent.length < 1 || val.target_agent.length > 160)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target_agent'],
        message: 'target_agent 1-160 chars',
      });
    }
    if (val.title !== undefined && (val.title.length < 1 || val.title.length > 100)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['title'], message: 'title 1-100 chars' });
    }
    if (val.reminder_text !== undefined && val.reminder_text.length > MAX_USER_REQUEST_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['reminder_text'],
        message: `reminder_text max ${MAX_USER_REQUEST_CHARS} chars`,
      });
    }
    if (
      val.delay_minutes !== undefined &&
      (val.delay_minutes < 0.25 || val.delay_minutes > 10_080)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['delay_minutes'],
        message: 'delay_minutes must be 0.25-10080',
      });
    }
    if (val.run_at_iso !== undefined && !ISO_DATETIME_SCHEMA.safeParse(val.run_at_iso).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['run_at_iso'],
        message: 'run_at_iso must be an ISO datetime with offset',
      });
    }
    if (val.cron_expr !== undefined && (val.cron_expr.length < 3 || val.cron_expr.length > 64)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cron_expr'],
        message: 'cron_expr 3-64 chars',
      });
    }
    if (val.goal_id !== undefined && val.goal_id.length < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['goal_id'],
        message: 'goal_id non-empty',
      });
    }
    if (val.routine_id !== undefined && val.routine_id.length < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['routine_id'],
        message: 'routine_id non-empty',
      });
    }
    if (
      val.goal_title !== undefined &&
      (val.goal_title.length < 1 || val.goal_title.length > 160)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['goal_title'],
        message: 'goal_title 1-160 chars',
      });
    }
    if (val.goal_subtitle !== undefined && val.goal_subtitle.length > 300) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['goal_subtitle'],
        message: 'goal_subtitle max 300 chars',
      });
    }
    if (val.expected_recipients !== undefined) {
      if (val.expected_recipients.length > 50) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expected_recipients'],
          message: 'expected_recipients max 50 items',
        });
      }
      for (let i = 0; i < val.expected_recipients.length; i++) {
        if (!PlainEmailAddressSchema.safeParse(val.expected_recipients[i]).success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['expected_recipients', i],
            message: 'Invalid email address',
          });
        }
      }
    }
    if (
      val.expected_sites !== undefined &&
      (val.expected_sites.length > 20 ||
        val.expected_sites.some((s) => s.length < 1 || s.length > 253))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expected_sites'],
        message: 'expected_sites max 20 items (1-253 chars)',
      });
    }
  });
export type ManageSchedulesInput = z.infer<typeof ManageSchedulesInputSchema>;

/** ADR-0123 Stage 0.2: Compact LLM schema for `manage_plugins` (renamed from `manage_plugin`; runtime validates full `ManagePluginInputSchema`). */
export const ManagePluginsToolInputSchema = z
  .object({
    action: ManagePluginActionSchema,
    plugin_name: z.string().optional(),
    component_type: z.enum(['skill', 'mcp']).optional(),
    component_key: z.string().optional(),
    enabled: z.boolean().optional(),
    source: z.record(z.unknown()).optional(),
    skill_source: z.record(z.unknown()).optional(),
    direct_mcp: z.record(z.unknown()).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.plugin_name !== undefined && !PluginNameSchema.safeParse(val.plugin_name).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['plugin_name'],
        message: 'Invalid plugin_name',
      });
    }
    if (
      val.component_key !== undefined &&
      (val.component_key.length < 1 || val.component_key.length > 120)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['component_key'],
        message: 'component_key 1-120 chars',
      });
    }
  });
export type ManagePluginsToolInput = z.infer<typeof ManagePluginsToolInputSchema>;

/** ADR-0123 Revision 1: Unified persistent background shell job tool schema (merges 5 `shell_job_*` tools). */
export const ShellJobActionSchema = z.enum(['start', 'poll', 'write', 'kill', 'list']);
export type ShellJobAction = z.infer<typeof ShellJobActionSchema>;

export const ShellJobInputSchema = z
  .object({
    action: ShellJobActionSchema,
    command: z.string().max(4000).optional(),
    ttl_sec: z.number().int().min(10).max(600).optional(),
    job_id: z.string().min(1).max(128).optional(),
    tail_chars: z.number().int().min(200).max(16_000).optional(),
    input_text: z.string().min(1).max(16_384).optional(),
    active_only: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.action === 'poll' || val.action === 'write' || val.action === 'kill') && !val.job_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['job_id'],
        message: `job_id is required when action is "${val.action}"`,
      });
    }
    if (val.action === 'write' && !val.input_text) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['input_text'],
        message: 'input_text is required when action is "write"',
      });
    }
  });
export type ShellJobInput = z.infer<typeof ShellJobInputSchema>;

/** ADR-0123 Revision 1: Unified workspace snapshot tool schema (merges `workspace_checkpoint`/`restore`/`diff`). */
export const WorkspaceSnapshotActionSchema = z.enum(['save', 'restore', 'diff']);
export type WorkspaceSnapshotAction = z.infer<typeof WorkspaceSnapshotActionSchema>;

export const WorkspaceSnapshotInputSchema = z
  .object({
    action: WorkspaceSnapshotActionSchema,
    label: z.string().min(1).max(80).optional(),
    snapshot_id: z.string().min(1).max(80).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.action === 'restore' || val.action === 'diff') && !val.snapshot_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['snapshot_id'],
        message: `snapshot_id is required when action is "${val.action}"`,
      });
    }
  });
export type WorkspaceSnapshotInput = z.infer<typeof WorkspaceSnapshotInputSchema>;

export const TOOL_REGISTRY: Readonly<Record<string, RegistryToolDefinition>> = {
  // ---------------------------------------------------------------------------
  // Core hands & perception (`main` + `worker`)
  // ---------------------------------------------------------------------------
  read: workerTool({
    name: 'read',
    description:
      'Read workspace file or library://<id> (adaptive text/Office/PDF/image/audio/video; lines, pages, start_sec/end_sec, or question).',
    inputSchema: ReadInputSchema,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  write: workerTool({
    name: 'write',
    description: 'Atomic workspace file write (SHA-256 lock).',
    inputSchema: z.object({
      path: z.string().min(1),
      content: z.string(),
      expected_hash: z.string().optional(),
      overwrite: z.boolean().optional(),
      idempotency_key: z.string().optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  edit: workerTool({
    name: 'edit',
    description: 'Multi-hunk atomic file edit (SHA-256 lock; optional fuzzy).',
    inputSchema: z.object({
      path: z.string().min(1),
      expected_hash: z.string().optional(),
      fuzzy: z.boolean().default(false),
      idempotency_key: z.string().optional(),
      hunks: z
        .array(
          z.object({
            target: z.string().min(1),
            replacement: z.string(),
          }),
        )
        .min(1)
        .max(24),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  glob: workerTool({
    name: 'glob',
    description: 'List workspace files by glob.',
    inputSchema: z.object({
      pattern: z.string().default('*'),
      scope: z.enum(['task', 'library', 'all']).default('task'),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  grep: workerTool({
    name: 'grep',
    description: 'Search workspace files (literal default; is_regex=true).',
    inputSchema: z.object({
      query: z.string().min(1),
      is_regex: z.boolean().default(false),
      scope: z.enum(['task', 'library', 'all']).default('task'),
      include: z.array(z.string()).optional(),
      exclude: z.array(z.string()).optional(),
      context_lines: z.number().int().default(0),
      multiline: z.boolean().default(false),
      case_sensitive: z.boolean().default(false),
      max_hits: z.number().int().default(120),
      symbols_only: z.boolean().default(false),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  shell: workerTool({
    name: 'shell',
    description: 'Run command in sandboxed workspace.',
    inputSchema: z.object({
      command: z.string().min(1),
      timeout_sec: z.number().int().default(30),
      approval_id: z.string().optional(),
      idempotency_key: z.string().optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: true,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
    approval: {
      connector: 'sandbox',
      use_case: 'worker_shell_exec',
      risk_tier: 'medium',
    },
  }),

  web_search: workerTool({
    name: 'web_search',
    description: 'Search public web (untrusted).',
    inputSchema: z.object({
      query: z.string().min(1),
      limit: z.number().int().default(5),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'external',
    profiles: ['main', 'worker'],
    approval: {
      connector: 'http',
      use_case: 'worker_web_search',
      conditional: 'policy',
      risk_tier: 'low',
    },
  }),

  web_fetch: workerTool({
    name: 'web_fetch',
    description:
      'Fetch public web page (untrusted, max 50,000 chars; not a workspace file/package downloader).',
    inputSchema: z.object({
      url: z.string().url(),
      max_chars: z.number().int().default(12_000),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'external',
    profiles: ['main', 'worker'],
    approval: {
      connector: 'http',
      use_case: 'worker_web_fetch',
      conditional: 'policy',
      risk_tier: 'low',
    },
  }),

  read_skill: workerTool({
    name: 'read_skill',
    description: 'Read & activate skill (SKILL.md).',
    inputSchema: z.object({
      slug: z.string().min(2),
      activate: z.boolean().default(true),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  // ---------------------------------------------------------------------------
  // Main-only converged companion, presentation, recall, desk & subagent tools
  // ---------------------------------------------------------------------------
  recall: conversationTool({
    name: 'recall',
    description: 'Recall messages, episodes, or run logs (untrusted, redacted; thread or all).',
    inputSchema: RecallInputSchema,
    execution: 'inline',
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: RECALL_MAX_OUTPUT_BYTES,
    idempotency: 'optional',
  }),

  memory: conversationTool({
    name: 'memory',
    description: 'Memory & persona: set_preference, rename, edit_doc (4 standing docs), or tidy.',
    inputSchema: MemoryToolInputSchema,
    execution: 'inline_memory',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'memory',
    max_output_bytes: 24_000,
    idempotency: 'required',
  }),

  present: conversationTool({
    name: 'present',
    description:
      'Present media/Collection/avatars/widgets (kind=media), question slip (kind=question), or zero-secret setup card (kind=setup).',
    inputSchema: PresentInputSchema,
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 32_000,
    idempotency: 'optional',
  }),

  publish: workerTool({
    name: 'publish',
    description:
      'Publish deliverable to Collection (kind=file, path) or verified HTML app/bundle (kind=app, html_path|bundle_dir).',
    inputSchema: PublishInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'required',
    profiles: ['main', 'worker'],
  }),

  manage_goals: conversationTool({
    name: 'manage_goals',
    description: 'Manage Watch goals & trackers (create|add_subgoal|update|complete|reopen).',
    inputSchema: ManageGoalsInputSchema,
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  manage_schedules: conversationTool({
    name: 'manage_schedules',
    description:
      'Manage reminders & recurring routines (create_once|create_recurring|pause|resume).',
    inputSchema: ManageSchedulesInputSchema,
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  manage_plugins: conversationTool({
    name: 'manage_plugins',
    description: 'Manage skills, plugins & MCP servers (writes stage confirmation card).',
    inputSchema: ManagePluginsToolInputSchema,
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  spawn_subagent: conversationTool({
    name: 'spawn_subagent',
    description:
      'Spawn async subagent (research|worker|browser|email or workspace/agents/<slug>.md; fresh|fork; shared|git_worktree; builtin|acp|a2a).',
    inputSchema: SpawnSubagentInputSchema,
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 8_000,
    idempotency: 'required',
  }),

  send_message: workerTool({
    name: 'send_message',
    description:
      'Message main (progress|question|done|error) or subagent run_id|name (instruction).',
    inputSchema: SendMessageInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    idempotency: 'optional',
    profiles: ['main', 'worker'],
  }),

  manage_subagents: conversationTool({
    name: 'manage_subagents',
    description: 'Subagents: list|inspect|pause|resume|stop.',
    inputSchema: ManageSubagentsInputSchema,
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  // ---------------------------------------------------------------------------
  // Deferred MCP tool (`main` + `worker`, mounted ONLY when enabled & untainted)
  // ---------------------------------------------------------------------------
  mcp: workerTool({
    name: 'mcp',
    description: 'List or call pinned MCP server tools (action=list|call; server, tool, args).',
    inputSchema: McpToolInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: true,
    risk_tier: 'high',
    side_effect_scope: 'external',
    profiles: ['main', 'worker'],
    approval: {
      connector: 'mcp',
      use_case: 'dynamic',
      conditional: 'risk',
      risk_tier: 'high',
    },
  }),

  // ---------------------------------------------------------------------------
  // Worker-only specialist tools (strictly excluded from `main`)
  // ---------------------------------------------------------------------------
  apply_patch: workerTool({
    name: 'apply_patch',
    description:
      'Apply a unified diff patch to workspace files with read-hash guard, atomic multi-file write/rollback, and optional dry_run preview.',
    inputSchema: z.object({
      patch: z.string().min(1).max(200_000),
      dry_run: z.boolean().default(false),
      expected_hashes: z.record(z.string()).optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
  }),

  git: workerTool({
    name: 'git',
    description:
      'Run workspace-scoped Git commands (status, diff, init, add, commit, branch, checkout, merge, log, show, worktree).',
    inputSchema: z.object({
      action: z.enum([
        'status',
        'diff',
        'init',
        'add',
        'commit',
        'branch',
        'checkout',
        'merge',
        'log',
        'show',
        'worktree',
      ]),
      path: z.string().max(240).optional(),
      paths: z.array(z.string().min(1).max(240)).max(100).optional(),
      message: z.string().max(2000).optional(),
      staged: z.boolean().optional(),
      branch: z.string().max(120).optional(),
      ref: z.string().max(120).optional(),
      limit: z.number().int().min(1).max(100).default(20),
      worktree_path: z.string().max(200).optional(),
      no_ff: z.boolean().optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
  }),

  github: workerTool({
    name: 'github',
    description:
      'Run approved GitHub repository operations through the typed host connector (create_branch, create_pull_request, push_files). Always requires high-risk github approval.',
    inputSchema: z.object({
      action: z.enum(['create_branch', 'create_pull_request', 'push_files']),
      owner: z.string().min(1).max(100),
      repo: z.string().min(1).max(100),
      credential_handle: z.string().min(1).max(200),
      approval_id: z.string().optional(),
      branch: z.string().max(200).optional(),
      from_branch: z.string().max(200).optional(),
      from_sha: z.string().max(40).optional(),
      base_branch: z.string().max(200).optional(),
      create_branch_if_missing: z.boolean().optional(),
      title: z.string().max(256).optional(),
      head: z.string().max(200).optional(),
      base: z.string().max(200).optional(),
      body: z.string().max(65536).optional(),
      draft: z.boolean().optional(),
      message: z.string().max(2000).optional(),
      files: z
        .array(
          z.object({
            path: z.string().min(1).max(500),
            content: z.string().max(3_000_000),
            encoding: z.enum(['utf8', 'base64']).optional(),
          }),
        )
        .max(100)
        .optional(),
      delete_paths: z.array(z.string().min(1).max(500)).max(100).optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: true,
    risk_tier: 'high',
    side_effect_scope: 'external',
    approval: {
      connector: 'github',
      use_case: 'github_write',
      risk_tier: 'high',
    },
  }),

  workspace_snapshot: workerTool({
    name: 'workspace_snapshot',
    description: 'Manage lightweight workspace snapshots (save, restore, diff).',
    inputSchema: WorkspaceSnapshotInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
  }),

  commit_goal_changes: workerTool({
    name: 'commit_goal_changes',
    description:
      'Commit file changes to a Goal versioned workspace via atomic compare-and-swap (returns structured diff on conflict).',
    inputSchema: z.object({
      goal_id: z.string().min(1).max(128),
      base_rev: z.number().int().min(0),
      message_md: z.string().max(4000).optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
      changes: z
        .array(
          z
            .object({
              path: z.string().min(1).max(400),
              op: z.enum(['write', 'delete']).default('write'),
              content: z.string().max(GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(128),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'required',
  }),

  shell_job: workerTool({
    name: 'shell_job',
    description:
      'Manage persistent background sandbox shell jobs (start, poll, write, kill, list).',
    inputSchema: ShellJobInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: true,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
    approval: {
      connector: 'sandbox',
      use_case: 'worker_shell_job',
      risk_tier: 'medium',
    },
  }),

  run_tests: workerTool({
    name: 'run_tests',
    description:
      'Run project tests inside the sandbox (explicit command or package.json test script; reversible own-workspace checks default-allow).',
    inputSchema: z.object({
      command: z.string().min(1).max(2000).optional(),
      filter: z.string().max(160).optional(),
      workspace_path: z.string().max(200).optional(),
      timeout_sec: z.number().int().min(5).max(300).default(90),
      approval_id: z.string().optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
  }),

  run_build: workerTool({
    name: 'run_build',
    description:
      'Run project build inside the sandbox (explicit command or package.json build script; reversible own-workspace builds default-allow).',
    inputSchema: z.object({
      command: z.string().min(1).max(2000).optional(),
      workspace_path: z.string().max(200).optional(),
      timeout_sec: z.number().int().min(5).max(600).default(600),
      approval_id: z.string().optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
  }),

  save_skill: workerTool({
    name: 'save_skill',
    description:
      'Persist a reusable vetted skill playbook with explicit non-wildcard allowed_tools and optional egress_domains.',
    inputSchema: z.object({
      slug: z.string().min(2).max(48),
      name: z.string().min(1).max(80),
      description: z.string().min(1).max(300),
      instructions_md: z.string().min(1).max(100_000),
      allowed_tools: z.array(z.string().min(1).max(64)).min(1).max(64).optional(),
      egress_domains: z.array(z.string().min(1).max(255)).max(32).optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
  }),

  browser: workerTool({
    name: 'browser',
    description:
      'Browse public pages via managed Chrome or granted extension tabs (navigate/snapshot/click/type/press_key/select_option/hover/scroll/back/wait/tabs/screenshot/takeover/handback/close/list_extension_tabs/list_credentials/fill_credential/smoke_test_html).',
    inputSchema: z.object({
      action: z.enum([
        'inspect_url',
        'smoke_test_html',
        'navigate',
        'snapshot',
        'click',
        'type',
        'press_key',
        'select_option',
        'hover',
        'list_credentials',
        'fill_credential',
        'list_extension_tabs',
        'scroll',
        'back',
        'wait',
        'tabs',
        'screenshot',
        'takeover',
        'handback',
        'close',
      ]),
      url: z.string().url().optional(),
      html_path: z.string().optional(),
      session_id: z.string().optional(),
      provider: z.enum(['server-headless', 'extension-tab']).optional(),
      tab_id: z.string().max(128).optional(),
      credential_item_id: z.string().max(128).optional(),
      origin: z.string().max(256).optional(),
      ref: z.string().max(64).optional(),
      selector: z.string().max(500).optional(),
      text: z.string().max(4000).optional(),
      key: z.string().max(64).optional(),
      value: z.string().max(500).optional(),
      submit: z.boolean().optional(),
      wait_ms: z.number().int().min(100).max(10_000).optional(),
      tab_action: z.enum(['list', 'switch', 'close', 'new']).optional(),
      tab_index: z.number().int().min(0).max(64).optional(),
      direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
      approval_id: z.string().optional(),
      preapproval_id: z.string().optional(),
    }),
    read_only: false,
    mutating: false,
    requires_approval: true,
    risk_tier: 'medium',
    side_effect_scope: 'external',
    approval: {
      connector: 'browser',
      use_case: 'browser_policy',
      conditional: 'policy',
      risk_tier: 'medium',
    },
  }),

  send_email: workerTool({
    name: 'send_email',
    description:
      'Send plain-text email from configured sender account to exact recipients (within handed-over scope or user-approved; never pass secrets or cred:// handles).',
    inputSchema: EmailSendInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: true,
    risk_tier: 'medium',
    side_effect_scope: 'external',
    approval: {
      connector: 'email',
      use_case: 'email_send',
      conditional: 'policy',
      risk_tier: 'medium',
    },
  }),

  update_plan: workerTool({
    name: 'update_plan',
    description:
      'Maintain the user-facing todo checklist shown in Footprint (steps, add_steps, update_steps, remove_steps, advance_to, complete_current).',
    inputSchema: z.object({
      steps: z
        .array(
          z.object({
            id: z.string().min(1).max(80).optional(),
            title: z.string().min(1).max(160),
            summary: z.string().max(1000).optional(),
            acceptance_criterion: z.string().max(500).optional(),
            status: z
              .enum(['pending', 'running', 'done', 'failed', 'blocked', 'skipped'])
              .optional(),
            depends_on: z.array(z.string().min(1).max(160)).max(20).optional(),
            parallel_group: z.string().max(80).optional(),
            artifact_refs: z.array(z.string().min(1).max(300)).max(20).optional(),
            owner_run_id: z.string().min(1).max(80).optional(),
          }),
        )
        .min(1)
        .max(100)
        .optional(),
      add_steps: z
        .array(
          z.object({
            title: z.string().min(1).max(160),
            summary: z.string().max(1000).optional(),
            acceptance_criterion: z.string().max(500).optional(),
            after: z.string().min(1).max(160).optional(),
            depends_on: z.array(z.string().min(1).max(160)).max(20).optional(),
            parallel_group: z.string().max(80).optional(),
            artifact_refs: z.array(z.string().min(1).max(300)).max(20).optional(),
            owner_run_id: z.string().min(1).max(80).optional(),
          }),
        )
        .min(1)
        .max(100)
        .optional(),
      update_steps: z
        .array(
          z.object({
            step: z.string().min(1).max(160),
            title: z.string().min(1).max(160).optional(),
            summary: z.string().max(1000).optional(),
            acceptance_criterion: z.string().max(500).optional(),
            status: z
              .enum(['pending', 'running', 'done', 'failed', 'blocked', 'skipped'])
              .optional(),
            depends_on: z.array(z.string().min(1).max(160)).max(20).optional(),
            parallel_group: z.string().max(80).optional(),
            artifact_refs: z.array(z.string().min(1).max(300)).max(20).optional(),
            owner_run_id: z.string().min(1).max(80).optional(),
          }),
        )
        .min(1)
        .max(100)
        .optional(),
      remove_steps: z.array(z.string().min(1).max(160)).min(1).max(100).optional(),
      advance_to: z.string().min(1).max(160).optional(),
      complete_current: z.boolean().optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
  }),

  request_human_checkpoint: workerTool({
    name: 'request_human_checkpoint',
    description:
      'Pause task and request an out-of-band user decision (plan, direction, aesthetic, delivery, or spend intent) with evidence.',
    inputSchema: z.object({
      checkpoint_key: z.string().min(1).max(80).optional(),
      kind: CheckpointKindSchema,
      title: z.string().min(1).max(120),
      prompt: z.string().min(1).max(1200),
      evidence: z
        .array(
          z.object({
            kind: z.enum(['file', 'image', 'video', 'audio', 'pdf', 'document', 'link', 'text']),
            title: z.string().min(1).max(240),
            library_item_id: z.string().min(1).max(120).optional(),
            path_ref: z.string().min(1).max(500).optional(),
            mime_type: z.string().min(1).max(160).optional(),
            bytes: z.number().int().nonnegative().optional(),
            width: z.number().int().positive().optional(),
            height: z.number().int().positive().optional(),
            duration_ms: z.number().int().nonnegative().optional(),
            note: z.string().max(1000).optional(),
            text: z.string().max(4000).optional(),
          }),
        )
        .max(12)
        .optional(),
      allow_comment: z.boolean().optional(),
      spend: z
        .object({
          amount: z.number().positive().optional(),
          currency: z.string().max(8).optional(),
          balance_text: z.string().max(240).optional(),
          quote_ref: z.string().max(240).optional(),
          target: z.string().max(240).optional(),
        })
        .optional(),
    }),
    read_only: false,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    idempotency: 'optional',
  }),
};

/**
 * Worker tools that require the isolated sandbox-broker / local OS sandbox.
 * When no sandbox is available, these are hidden from toolsets while direct calls fail closed.
 */
export const SANDBOX_DEPENDENT_WORKER_TOOLS = [
  'shell',
  'shell_job',
  'run_tests',
  'run_build',
] as const;

export function getToolDefinition(name: string): RegistryToolDefinition | undefined {
  return TOOL_REGISTRY[name];
}

export function allToolDefinitions(): RegistryToolDefinition[] {
  return Object.values(TOOL_REGISTRY);
}

export function chatToolMetadata(): Record<string, ToolMetadata> {
  const out: Record<string, ToolMetadata> = {};
  for (const definition of allToolDefinitions()) {
    if (definition.metadata.profile.includes('main')) {
      out[definition.metadata.name] = definition.metadata;
    }
  }
  return out;
}

export function workerToolContracts(): Record<string, WorkerToolContract> {
  const out: Record<string, WorkerToolContract> = {};
  for (const definition of allToolDefinitions()) {
    if (!definition.metadata.profile.includes('worker')) continue;
    out[definition.metadata.name] = {
      name: definition.metadata.name,
      mutating: definition.mutating,
      requiresApproval: definition.metadata.requires_approval,
      idempotent: definition.metadata.read_only || definition.metadata.idempotency === 'required',
      resultBudget: {
        maxLines: definition.result_budget.max_lines,
        maxBytes: definition.result_budget.max_bytes,
      },
    };
  }
  return out;
}

export function workerToolDescriptions(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const definition of allToolDefinitions()) {
    if (definition.metadata.profile.includes('worker')) {
      out[definition.metadata.name] = definition.description;
    }
  }
  return out;
}

export function workerToolInputSchemas(): Record<string, z.ZodTypeAny> {
  const out: Record<string, z.ZodTypeAny> = {};
  for (const definition of allToolDefinitions()) {
    if (definition.metadata.profile.includes('worker')) {
      out[definition.metadata.name] = definition.inputSchema;
    }
  }
  return out;
}

export function toolsForProfileNames(profile: AgentToolProfile): string[] {
  return allToolDefinitions()
    .filter((definition) => definition.metadata.profile.includes(profile))
    .map((definition) => definition.metadata.name);
}

export function isToolAllowedForRole(role: AgentToolProfile, toolName: string): boolean {
  const definition = getToolDefinition(toolName);
  return Boolean(definition && definition.metadata.profile.includes(role));
}

/**
 * Authorizes one tool call against the caller's role profile. Calling a tool outside the
 * profile fails with a structured protocol error (`ERR_AUTH_FORBIDDEN`), never silently.
 */
export function assertToolAllowedForRole(role: AgentToolProfile, toolName: string): void {
  const parsedRole = AgentToolProfileSchema.safeParse(role);
  if (!parsedRole.success) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', `Unknown agent role profile`, {
      details: { role, tool: toolName },
    });
  }
  const definition = getToolDefinition(toolName);
  if (!definition) {
    throw new AiloraError('ERR_NOT_FOUND', `Unknown tool "${toolName}"`, {
      details: { role, tool: toolName },
    });
  }
  if (!definition.metadata.profile.includes(parsedRole.data)) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      `Tool "${toolName}" is not permitted for role "${parsedRole.data}"`,
      {
        details: {
          role: parsedRole.data,
          tool: toolName,
          allowed_profiles: definition.metadata.profile,
        },
      },
    );
  }
}

/**
 * ADR-0123 Stage 0.2: Declarative composable tool groups so ONE `AgentLoop` engine composes
 * exact role/template toolsets with ZERO dual-registration and lean `<= 5,000` token main prefix.
 */
export const TOOL_GROUPS = Object.freeze({
  core_hands: Object.freeze(['read', 'write', 'edit', 'glob', 'grep', 'shell'] as const),
  light_perception: Object.freeze(['web_search', 'web_fetch', 'read_skill'] as const),
  main_recall: Object.freeze(['recall'] as const),
  main_memory: Object.freeze(['memory'] as const),
  main_presentation: Object.freeze(['present'] as const),
  delivery_exits: Object.freeze(['publish'] as const),
  main_desk: Object.freeze(['manage_goals', 'manage_schedules', 'manage_plugins'] as const),
  main_subagents: Object.freeze(['spawn_subagent', 'send_message', 'manage_subagents'] as const),
  deferred_mcp: Object.freeze(['mcp'] as const),
  worker_engineering: Object.freeze([
    'apply_patch',
    'git',
    'github',
    'workspace_snapshot',
    'commit_goal_changes',
    'shell_job',
    'run_tests',
    'run_build',
    'save_skill',
  ] as const),
  browser_control: Object.freeze(['browser'] as const),
  email_send: Object.freeze(['send_email'] as const),
  subagent_coordination: Object.freeze([
    'update_plan',
    'request_human_checkpoint',
    'send_message',
  ] as const),
} as const);
export type ToolGroupName = keyof typeof TOOL_GROUPS;

/**
 * ADR-0123 Stage 0.2: Core workspace + perception + explicit delivery tools mounted directly on `main` (10 tools).
 */
export const MAIN_CORE_WORKSPACE_TOOL_NAMES: readonly string[] = Object.freeze([
  ...TOOL_GROUPS.core_hands,
  ...TOOL_GROUPS.light_perception,
  ...TOOL_GROUPS.delivery_exits,
]);

/**
 * ADR-0123 Stage 0.2: Deferred MCP tool (`['mcp']`, 1 tool) mounted on `main` ONLY when
 * `>= 1` enabled MCP server exists and NOT `inbound_email` tainted.
 */
export const MAIN_DEFERRED_MCP_TOOL_NAMES: readonly string[] = Object.freeze([
  ...TOOL_GROUPS.deferred_mcp,
]);

/**
 * ADR-0123 Stage 0.2: Specialist tools (13) strictly EXCLUDED from `main` so `main` stays lean
 * (19 base / 20 max tools, `sysTok + toolsTok <= MAIN_FIXED_PREFIX_TOKEN_BUDGET = 5_000`).
 */
export const MAIN_EXCLUDED_SPECIALIST_TOOL_NAMES: readonly string[] = Object.freeze([
  'browser',
  'send_email',
  'github',
  'git',
  'apply_patch',
  'shell_job',
  'run_tests',
  'run_build',
  'workspace_snapshot',
  'save_skill',
  'commit_goal_changes',
  'update_plan',
  'request_human_checkpoint',
]);

/**
 * ADR-0123 Stage 0.2: Exact 19-tool lean `main` base toolset composed declaratively from `TOOL_GROUPS`.
 * Conditional deferred `mcp` (`MAIN_DEFERRED_MCP_TOOL_NAMES`) brings the maximum to 20 tools.
 */
export const MAIN_BASE_TOOL_NAMES: readonly string[] = Object.freeze([
  ...TOOL_GROUPS.core_hands,
  ...TOOL_GROUPS.light_perception,
  ...TOOL_GROUPS.main_recall,
  ...TOOL_GROUPS.main_memory,
  ...TOOL_GROUPS.main_presentation,
  ...TOOL_GROUPS.delivery_exits,
  ...TOOL_GROUPS.main_desk,
  ...TOOL_GROUPS.main_subagents,
]);

const INBOUND_EMAIL_STRIPPED_MAIN_TOOLS: ReadonlySet<string> = new Set([
  'memory',
  'manage_goals',
  'manage_plugins',
  'mcp',
]);

const INBOUND_EMAIL_STRIPPED_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'mcp',
  'save_skill',
  'git',
]);

const SANDBOX_TOOL_SET: ReadonlySet<string> = new Set(SANDBOX_DEPENDENT_WORKER_TOOLS);

export interface MainAgentToolsetOptions {
  readonly hasEnabledMcpServers?: boolean | undefined;
  readonly inboundEmail?: boolean | undefined;
  readonly sandboxAvailable?: boolean | undefined;
}

/**
 * Composes the exact converged `main` toolset (19 base / 20 max with deferred `mcp`),
 * honoring fail-closed `inbound_email` taint stripping (runtime also blocks `present(kind='setup')`)
 * and hiding `shell` when `sandboxAvailable === false`.
 */
export function toolsForMainAgent(options: MainAgentToolsetOptions = {}): string[] {
  const result: string[] = [...MAIN_BASE_TOOL_NAMES];
  if (options.hasEnabledMcpServers && !options.inboundEmail) {
    result.push(...MAIN_DEFERRED_MCP_TOOL_NAMES);
  }
  return result.filter((name) => {
    if (options.inboundEmail && INBOUND_EMAIL_STRIPPED_MAIN_TOOLS.has(name)) return false;
    if (options.sandboxAvailable === false && name === 'shell') return false;
    return true;
  });
}

/**
 * ADR-0123 Stage 0.2: Read-only toolset for the built-in `'research'` subagent template
 * (7 core + conditional `mcp` = 8 max; `mcp` strictly enforces `readOnlyHint === true &&
 * destructiveHint !== true`, paired with Linux `bwrap --ro-bind`).
 */
export const RESEARCH_SUBAGENT_TOOL_NAMES: readonly string[] = Object.freeze([
  'read',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'read_skill',
  'mcp',
  'send_message',
]);

/**
 * ADR-0123 Stage 0.2: Engineering/execution toolset for the built-in `'worker'` subagent template
 * (22 core + conditional `mcp` = 23 max).
 */
export const WORKER_SUBAGENT_TOOL_NAMES: readonly string[] = Object.freeze([
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'git',
  'github',
  'workspace_snapshot',
  'commit_goal_changes',
  'shell',
  'shell_job',
  'run_tests',
  'run_build',
  'web_search',
  'web_fetch',
  'read_skill',
  'save_skill',
  'mcp',
  'publish',
  'update_plan',
  'request_human_checkpoint',
  'send_message',
]);

/**
 * ADR-0123 Stage 0.2: Isolated browser automation toolset for the built-in `'browser'` template (8 tools).
 */
export const BROWSER_SUBAGENT_TOOL_NAMES: readonly string[] = Object.freeze([
  'browser',
  'read',
  'write',
  'web_fetch',
  'publish',
  'update_plan',
  'request_human_checkpoint',
  'send_message',
]);

/**
 * ADR-0123 Stage 0.2: Least-privilege toolset for the built-in `'email'` specialist template (4 tools).
 * STRICTLY excludes `shell`, `shell_job`, `write`, `edit`, `apply_patch`, `browser`, `mcp`, `git`, `github`.
 */
export const EMAIL_SUBAGENT_TOOL_NAMES: readonly string[] = Object.freeze([
  'send_email',
  'read',
  'request_human_checkpoint',
  'send_message',
]);

/** ADR-0123 Stage 0.2: Canonical map of the 4 built-in specialist subagent template toolsets. */
export const SUBAGENT_TEMPLATE_TOOLS: Readonly<Record<BuiltinSubagentTemplate, readonly string[]>> =
  Object.freeze({
    research: RESEARCH_SUBAGENT_TOOL_NAMES,
    worker: WORKER_SUBAGENT_TOOL_NAMES,
    browser: BROWSER_SUBAGENT_TOOL_NAMES,
    email: EMAIL_SUBAGENT_TOOL_NAMES,
  });

/**
 * ADR-0123 Stage 0.2: Tools strictly forbidden to ANY subagent (built-in OR custom
 * `workspace/agents/<slug>.md`), structurally enforcing `MAX_SUBAGENT_DEPTH = 1`, Sole
 * Presentation Exit, and `main`-only desk/memory/persona/recall mutations. Includes legacy
 * aliases so custom `<slug>.md` templates can NEVER escalate.
 */
export const SUBAGENT_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Active main-only tools
  'spawn_subagent',
  'manage_subagents',
  'present',
  'memory',
  'recall',
  'manage_goals',
  'manage_schedules',
  'manage_plugins',
  // Legacy aliases (prevent escalation from stored or hand-authored custom templates)
  'delegate_worker',
  'steer_worker',
  'inspect_worker',
  'read_webpage',
  'present_media',
  'present_question',
  'present_setup_card',
  'update_preference',
  'update_companion_name',
  'tidy_memory',
  'propose_personality_edit',
  'manage_watch',
  'manage_commitment',
  'manage_plugin',
  'manage_collection_trash',
  'recall_messages',
  'recall_episodes',
  'recall_run_logs',
]);

export interface CustomSubagentToolConfig {
  readonly baseTemplate?: BuiltinSubagentTemplate | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly toolGroups?: readonly ToolGroupName[] | undefined;
  readonly denyTools?: readonly string[] | undefined;
}

export interface SubagentToolsetOptions {
  readonly hasEnabledMcpServers?: boolean | undefined;
  readonly customConfig?: readonly string[] | CustomSubagentToolConfig | undefined;
  readonly inboundEmail?: boolean | undefined;
  readonly sandboxAvailable?: boolean | undefined;
}

function isToolGroupName(name: string): name is ToolGroupName {
  return Object.prototype.hasOwnProperty.call(TOOL_GROUPS, name);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value);
}

/**
 * ADR-0123 Stage 0.2: Resolves the effective tool list for a custom workspace subagent template
 * (`<dataDir>/workspace/agents/<slug>.md`). Expands group names and canonical active tool names,
 * ALWAYS subtracts `SUBAGENT_FORBIDDEN_TOOL_NAMES`, and guarantees `send_message`.
 */
export function resolveCustomSubagentTools(
  baseTemplate: BuiltinSubagentTemplate,
  requestedToolsOrGroups?: readonly string[] | CustomSubagentToolConfig,
): string[] {
  const seen = new Set<string>();
  const addTool = (candidate: string) => {
    const def = getToolDefinition(candidate);
    if (!def || def.deprecated) return;
    if (SUBAGENT_FORBIDDEN_TOOL_NAMES.has(candidate)) return;
    seen.add(candidate);
  };
  const addToolOrGroup = (entry: string) => {
    if (isToolGroupName(entry)) {
      for (const toolName of TOOL_GROUPS[entry]) addTool(toolName);
      return;
    }
    addTool(entry);
  };

  if (isStringArray(requestedToolsOrGroups)) {
    if (requestedToolsOrGroups.length === 0) {
      for (const toolName of SUBAGENT_TEMPLATE_TOOLS[baseTemplate]) addTool(toolName);
    } else {
      for (const entry of requestedToolsOrGroups) addToolOrGroup(entry);
    }
  } else if (requestedToolsOrGroups) {
    const cfg = requestedToolsOrGroups;
    const hasExplicitSelection =
      (cfg.tools && cfg.tools.length > 0) || (cfg.toolGroups && cfg.toolGroups.length > 0);
    if (hasExplicitSelection) {
      for (const group of cfg.toolGroups ?? []) addToolOrGroup(group);
      for (const entry of cfg.tools ?? []) addToolOrGroup(entry);
    } else {
      for (const toolName of SUBAGENT_TEMPLATE_TOOLS[cfg.baseTemplate ?? baseTemplate]) {
        addTool(toolName);
      }
    }
    for (const denied of cfg.denyTools ?? []) {
      seen.delete(denied);
    }
  } else {
    for (const toolName of SUBAGENT_TEMPLATE_TOOLS[baseTemplate]) addTool(toolName);
  }

  for (const forbidden of SUBAGENT_FORBIDDEN_TOOL_NAMES) {
    seen.delete(forbidden);
  }
  seen.add('send_message');
  return [...seen];
}

/**
 * ADR-0123 Stage 0.2: Composes the exact active toolset for a built-in or custom subagent template.
 * - Excludes `mcp` whenever `!opts?.hasEnabledMcpServers` or `opts?.inboundEmail`.
 * - Guarantees `research` is 7 without MCP / 8 with MCP, `worker` is 22 without MCP / 23 with MCP,
 *   `browser` is ALWAYS 8, and `email` is ALWAYS 4.
 * - Strips `save_skill` / `git` / `mcp` on `inboundEmail` and sandbox tools when `!sandboxAvailable`.
 */
export function toolsForSubagentTemplate(
  template: SubagentTemplate,
  opts?: SubagentToolsetOptions,
): string[] {
  const parsed = SubagentTemplateSchema.parse(template);
  const customConfig = opts?.customConfig;
  let tools: string[];

  if (isBuiltinSubagentTemplate(parsed)) {
    tools =
      customConfig === undefined
        ? [...SUBAGENT_TEMPLATE_TOOLS[parsed]]
        : resolveCustomSubagentTools(parsed, customConfig);
  } else {
    const base: BuiltinSubagentTemplate =
      customConfig && !isStringArray(customConfig) && customConfig.baseTemplate
        ? customConfig.baseTemplate
        : 'worker';
    tools = resolveCustomSubagentTools(base, customConfig);
  }

  const allowMcp = Boolean(opts?.hasEnabledMcpServers) && !opts?.inboundEmail;
  return tools.filter((name) => {
    if (SUBAGENT_FORBIDDEN_TOOL_NAMES.has(name)) return false;
    if (name === 'mcp' && !allowMcp) return false;
    if (opts?.inboundEmail && INBOUND_EMAIL_STRIPPED_SUBAGENT_TOOLS.has(name)) return false;
    if (opts?.sandboxAvailable === false && SANDBOX_TOOL_SET.has(name)) return false;
    return true;
  });
}

export function isToolAllowedForSubagentTemplate(
  template: SubagentTemplate,
  toolName: string,
  opts?: SubagentToolsetOptions,
): boolean {
  if (SUBAGENT_FORBIDDEN_TOOL_NAMES.has(toolName)) return false;
  const parsed = SubagentTemplateSchema.safeParse(template);
  if (!parsed.success) return false;
  return toolsForSubagentTemplate(parsed.data, opts).includes(toolName);
}

export function assertToolAllowedForSubagentTemplate(
  template: SubagentTemplate,
  toolName: string,
  opts?: SubagentToolsetOptions,
): void {
  const parsed = SubagentTemplateSchema.safeParse(template);
  if (!parsed.success) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', `Unknown subagent template`, {
      details: { template, tool: toolName },
    });
  }
  const definition = getToolDefinition(toolName);
  if (!definition) {
    throw new AiloraError('ERR_NOT_FOUND', `Unknown tool "${toolName}"`, {
      details: { template: parsed.data, tool: toolName },
    });
  }
  if (!isToolAllowedForSubagentTemplate(parsed.data, toolName, opts)) {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      `Tool "${toolName}" is not permitted for subagent template "${parsed.data}"`,
      {
        details: {
          template: parsed.data,
          tool: toolName,
        },
      },
    );
  }
}

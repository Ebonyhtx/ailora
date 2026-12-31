import { z } from 'zod';
import {
  type AgentToolProfile,
  AgentToolProfileSchema,
  type BuiltinSubagentTemplate,
  DelegateWorkerInputSchema,
  isBuiltinSubagentTemplate,
  ManageSubagentsInputSchema,
  SendMessageInputSchema,
  SpawnSubagentInputSchema,
  type SubagentTemplate,
  SubagentTemplateSchema,
  type ToolMetadata,
  type ToolSideEffectScope,
} from './agent.js';
import { CheckpointKindSchema } from './checkpoints.js';
import { EVALUATOR_TOOL_DESCRIPTIONS, EVALUATOR_TOOL_INPUT_SCHEMAS } from './evaluator.js';
import { AiloraError } from './errors.js';
import { MAX_USER_REQUEST_CHARS } from './runs.js';
import {
  InteractionQuestionSchema,
  PresentMediaBlockSchema,
  PresentSetupCardInputSchema,
} from './content.js';
import { ToolAppIconSpecSchema } from './manifests.js';
import { SteerVerificationBriefSchema } from './verification.js';
import { ManagePluginActionSchema, PluginNameSchema } from './plugins.js';
import {
  GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS,
  READ_LIBRARY_TOOL_DESCRIPTION,
  ReadLibraryInputSchema,
} from './workspace.js';
import {
  RECALL_EPISODES_MAX_OUTPUT_BYTES,
  RECALL_RUN_LOGS_MAX_OUTPUT_BYTES,
  RecallEpisodesInputSchema,
  RecallRunLogsInputSchema,
} from './recall.js';
import { EmailSendInputSchema, PlainEmailAddressSchema } from './email.js';
import { formatAppDeliveryContractForMain } from './board-html.js';
import { WorkerRuntimeKindSchema } from './worker-runtime.js';
import { InspectImageToolInputSchema, TranscribeAudioInputSchema } from './media.js';

/**
 * Unified tool registry (`docs/adr/0034-toolchain-hardening-unified-registry-and-long-horizon-runtime.md`
 * section 5, role profiles frozen by ADR-0040): the single source of truth for every tool's
 * schema, description, metadata, approval policy, result budget and role profile
 * (`main` / `worker` / `verifier`).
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

/** ADR-0122: Worker sandbox inline stdout/stderr budget (full output still spills to `tool-outputs/*`). */
export const WORKER_SANDBOX_INLINE_MAX_LINES = 200;
export const WORKER_SANDBOX_INLINE_MAX_BYTES = 12_288;
export const WORKER_SANDBOX_INLINE_BUDGET: RegistryResultBudget = Object.freeze({
  max_lines: WORKER_SANDBOX_INLINE_MAX_LINES,
  max_bytes: WORKER_SANDBOX_INLINE_MAX_BYTES,
});

/** ADR-0122: Worker `finish` structured internal findings caps for main-thread presentation takeover. */
export const WORKER_FINISH_SUMMARY_MAX_CHARS = 24_000;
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
  readonly deprecated?: boolean | undefined;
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
    ...(input.deprecated !== undefined ? { deprecated: input.deprecated } : {}),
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
  readonly deprecated?: boolean | undefined;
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
    ...(input.deprecated !== undefined ? { deprecated: input.deprecated } : {}),
  });
}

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

/** ADR-0123 Pillar D: Explicit delivery boundary tool schema for publishing a workspace file into Collection. */
export const PublishToCollectionInputSchema = z
  .object({
    path: z.string().min(1).max(512),
    title: z.string().min(1).max(160).optional(),
    mime_type: z.string().min(3).max(120).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
  })
  .strict();
export type PublishToCollectionInput = z.infer<typeof PublishToCollectionInputSchema>;

/** ADR-0123 Pillar D: Explicit delivery boundary tool schema for verifying and publishing an interactive HTML app or bundle. */
export const PublishBoardInputSchema = z
  .object({
    deliverable_key: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)
      .optional(),
    html_path: z.string().min(1).max(512).optional(),
    bundle_dir: z.string().min(1).max(512).optional(),
    title: z.string().min(1).max(60),
    summary: z.string().max(300),
    app_mode: z.enum(['static', 'interactive']).default('interactive'),
    app_icon: ToolAppIconSpecSchema.optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine((value) => Number(Boolean(value.html_path)) + Number(Boolean(value.bundle_dir)) === 1, {
    message:
      'publish_board requires exactly one of html_path (micro_card) or bundle_dir (app_bundle)',
  });
export type PublishBoardInput = z.infer<typeof PublishBoardInputSchema>;

const publishBoardTargetSchema = z
  .object({
    deliverable_key: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/)
      .optional(),
    html_path: z.string().min(1).optional(),
    bundle_dir: z.string().min(1).optional(),
    title: z.string().min(1).max(60),
    summary: z.string().max(300),
    app_mode: z.enum(['static', 'interactive']).default('interactive'),
    app_icon: ToolAppIconSpecSchema.optional(),
  })
  .refine((value) => Number(Boolean(value.html_path)) + Number(Boolean(value.bundle_dir)) === 1, {
    message:
      'publish_boards items require exactly one of html_path (micro_card) or bundle_dir (app_bundle)',
  });

export const TOOL_REGISTRY: Readonly<Record<string, RegistryToolDefinition>> = {
  // ---------------------------------------------------------------------------
  // Conversation profile (`conversation`) — Turn inline / inline memory tools.
  // Metadata mirrors `apps/server/src/interaction/tool-metadata.ts` exactly.
  // ---------------------------------------------------------------------------
  present_question: conversationTool({
    name: 'present_question',
    description: '1 slip (1-4 Qs, >=2 opts).',
    inputSchema: z.object({
      card_kind: z.enum(['question', 'form', 'theme']).default('question'),
      title: z.string().min(1).max(120).optional(),
      questions: z.array(InteractionQuestionSchema).min(1).max(4).optional(),
      prompt: z.string().max(300).optional(),
      options: z
        .array(
          z.object({
            id: z.string().min(1).max(80),
            label: z.string().min(1).max(160),
            meta: z.string().max(200).optional(),
          }),
        )
        .max(12)
        .optional(),
    }),
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  present_setup_card: conversationTool({
    name: 'present_setup_card',
    description: 'Show `email_setup`/`external_agent_setup` card.',
    inputSchema: PresentSetupCardInputSchema,
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 8_000,
    idempotency: 'optional',
  }),

  present_media: conversationTool({
    name: 'present_media',
    description:
      'Render avatars (asset_ids), Collection files (library_item_ids; HTML apps need explicit file/board_preview; bundles use board_preview only), or blocks[]. Never invent URLs.',
    inputSchema: z.object({
      title: z.string().max(160).optional(),
      blocks: z.array(PresentMediaBlockSchema).min(1).max(12).optional(),
      library_item_ids: z.array(z.string().min(1).max(128)).min(1).max(12).optional(),
      asset_ids: z.array(z.string().min(1).max(128)).min(1).max(12).optional(),
      asset_paths: z.array(z.string().min(1).max(300)).min(1).max(12).optional(),
    }),
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 32_000,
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

  publish_to_collection: workerTool({
    name: 'publish_to_collection',
    description: 'Publish workspace file to Collection.',
    inputSchema: PublishToCollectionInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'required',
    profiles: ['main', 'worker'],
  }),

  publish_board: workerTool({
    name: 'publish_board',
    description: 'Verify & publish HTML app (html_path) or bundle (bundle_dir).',
    inputSchema: PublishBoardInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'required',
    profiles: ['main', 'worker'],
  }),

  delegate_worker: conversationTool({
    name: 'delegate_worker',
    description:
      'Delegate Task (docs/apps/research/code/browser). Multi-app: `project_apps[]`; worker tools only. ' +
      formatAppDeliveryContractForMain(),
    inputSchema: DelegateWorkerInputSchema,
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 8_000,
    idempotency: 'required',
    deprecated: true,
  }),

  steer_worker: conversationTool({
    name: 'steer_worker',
    description: 'Task: steer/pause/resume(paused|interrupted)/redo/cancel.',
    inputSchema: z.object({
      run_id: z.string().min(1).optional(),
      action: z.enum(['steer', 'cancel', 'pause', 'resume', 'redo']).default('steer'),
      instruction: z.string().max(2000).optional(),
      acceptance_criteria: z.array(z.string().min(1).max(500)).max(24).optional(),
      verification_brief: SteerVerificationBriefSchema.optional(),
    }),
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 8_000,
    idempotency: 'optional',
    deprecated: true,
  }),

  inspect_worker: conversationTool({
    name: 'inspect_worker',
    description: 'Inspect tasks/Watch/Commitments/Desk.',
    inputSchema: z.object({
      scope: z.enum(['runs', 'desk', 'all']).default('all'),
      run_id: z.string().optional(),
    }),
    execution: 'inline',
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 24_000,
    idempotency: 'optional',
    deprecated: true,
  }),

  read_webpage: conversationTool({
    name: 'read_webpage',
    description: 'Read public http(s) URL (untrusted). Deprecated: merged into `web_fetch`.',
    inputSchema: z.object({
      url: z.string().url(),
      max_chars: z.number().int().min(500).max(24_000).default(10_000),
    }),
    execution: 'inline',
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 32_000,
    idempotency: 'optional',
    deprecated: true,
  }),

  recall_messages: conversationTool({
    name: 'recall_messages',
    description: 'Recall earlier messages.',
    inputSchema: z.object({
      query: z.string().min(1).max(200).optional(),
      message_id: z.string().min(1).max(128).optional(),
      after: z.string().datetime({ offset: true }).optional(),
      before: z.string().datetime({ offset: true }).optional(),
      limit: z.number().int().min(1).max(12).default(6),
      scope: z.enum(['thread', 'all']).default('thread'),
    }),
    execution: 'inline',
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: 24_000,
    idempotency: 'optional',
  }),

  recall_episodes: conversationTool({
    name: 'recall_episodes',
    description: 'Recall older thread episodes (untrusted).',
    inputSchema: RecallEpisodesInputSchema,
    execution: 'inline',
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: RECALL_EPISODES_MAX_OUTPUT_BYTES,
    idempotency: 'optional',
  }),

  recall_run_logs: conversationTool({
    name: 'recall_run_logs',
    description: 'Recall task step logs (untrusted).',
    inputSchema: RecallRunLogsInputSchema,
    execution: 'inline',
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    max_output_bytes: RECALL_RUN_LOGS_MAX_OUTPUT_BYTES,
    idempotency: 'optional',
  }),

  manage_collection_trash: conversationTool({
    name: 'manage_collection_trash',
    description: 'List/restore trash.',
    inputSchema: z.object({
      action: z.enum(['list', 'restore']).default('list'),
      query: z.string().max(120).optional(),
      item_id: z.string().max(128).optional(),
      board_id: z.string().max(128).optional(),
    }),
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
    max_output_bytes: 24_000,
    idempotency: 'required',
  }),

  manage_watch: conversationTool({
    name: 'manage_watch',
    description: 'Manage Watch goals/routines.',
    inputSchema: z.object({
      action: z.enum(['create', 'add_subgoal', 'update', 'complete', 'reopen']).default('create'),
      kind: z.enum(['goal', 'tracker']).optional(),
      goal_id: z.string().min(1).optional(),
      parent_id: z.string().min(1).optional(),
      routine_id: z.string().min(1).optional(),
      title: z.string().min(1).max(160).optional(),
      subtitle: z.string().max(300).nullable().optional(),
    }),
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  manage_commitment: conversationTool({
    name: 'manage_commitment',
    description: 'Reminders/routines (`auto` asks; `track_in_watch` if asked).',
    inputSchema: z.object({
      action: z.enum(['create_once', 'create_recurring', 'pause', 'resume']).default('create_once'),
      kind: z.enum(['reminder', 'agent']).default('reminder'),
      permission_mode: z.enum(['auto', 'ask']).default('auto'),
      runtime_backend: WorkerRuntimeKindSchema.optional(),
      target_agent: z.string().min(1).max(160).optional(),
      title: z.string().min(1).max(100).optional(),
      reminder_text: z.string().max(MAX_USER_REQUEST_CHARS).optional(),
      delay_minutes: z.number().min(0.25).max(10_080).optional(),
      run_at_iso: z.string().datetime({ offset: true }).optional(),
      cron_expr: z.string().min(3).max(64).optional(),
      goal_id: z.string().min(1).optional(),
      routine_id: z.string().min(1).optional(),
      track_in_watch: z.boolean().optional(),
      goal_title: z.string().min(1).max(160).optional(),
      goal_subtitle: z.string().max(300).nullable().optional(),
      expected_recipients: z.array(PlainEmailAddressSchema).max(50).optional(),
      expected_sites: z.array(z.string().min(1).max(253)).max(20).optional(),
    }),
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  manage_plugin: conversationTool({
    name: 'manage_plugin',
    description: 'Manage skills/plugins/MCP (writes ask).',
    inputSchema: z.object({
      action: ManagePluginActionSchema,
      plugin_name: PluginNameSchema.optional(),
      component_type: z.enum(['skill', 'mcp']).optional(),
      component_key: z.string().min(1).max(120).optional(),
      enabled: z.boolean().optional(),
      source: z.record(z.unknown()).optional(),
      skill_source: z.record(z.unknown()).optional(),
      direct_mcp: z.record(z.unknown()).optional(),
    }),
    execution: 'inline',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  update_preference: conversationTool({
    name: 'update_preference',
    description: 'Update user preferences.',
    inputSchema: z.object({
      key: z.string().min(1).max(80),
      value: z.string().min(1).max(2000),
      note: z.string().max(500).optional(),
    }),
    execution: 'inline_memory',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 12_000,
    idempotency: 'required',
  }),

  update_companion_name: conversationTool({
    name: 'update_companion_name',
    description: 'Rename companion.',
    inputSchema: z.object({
      display_name: z.string().min(1).max(40),
    }),
    execution: 'inline_memory',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 8_000,
    idempotency: 'required',
  }),

  tidy_memory: conversationTool({
    name: 'tidy_memory',
    description: 'Tidy duplicate memories.',
    inputSchema: z.object({
      dry_run: z.boolean().optional(),
    }),
    execution: 'inline_memory',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'memory',
    max_output_bytes: 16_000,
    idempotency: 'optional',
  }),

  propose_personality_edit: conversationTool({
    name: 'propose_personality_edit',
    description: 'Edit IDENTITY/SOUL/USER.md.',
    inputSchema: z.object({
      doc_key: z.enum(['IDENTITY.md', 'SOUL.md', 'USER.md']).default('SOUL.md'),
      proposed_content_md: z.string().min(1).max(20_000),
      reason: z.string().max(1000).optional(),
    }),
    execution: 'inline_memory',
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'memory',
    max_output_bytes: 24_000,
    idempotency: 'required',
  }),

  // ---------------------------------------------------------------------------
  // Worker profile (`durable`) — file / search tools.
  // ---------------------------------------------------------------------------
  read: workerTool({
    name: 'read',
    description: 'Read workspace file (line range + stats).',
    inputSchema: z.object({
      path: z.string().min(1),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  read_library: workerTool({
    name: 'read_library',
    description: READ_LIBRARY_TOOL_DESCRIPTION,
    inputSchema: ReadLibraryInputSchema,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker', 'verifier'],
  }),

  read_skill: workerTool({
    name: 'read_skill',
    description: 'Read & activate skill (SKILL.md).',
    inputSchema: z.object({
      slug: z.string().min(2).max(48),
      activate: z.boolean().default(true),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  save_skill: workerTool({
    name: 'save_skill',
    description:
      'Persist a reusable workflow as a custom skill playbook. Static vetting runs before saving: explicit allowed_tools (no wildcards) and optional egress_domains are pinned in manifest.json and enforced when the skill is activated.',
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

  write: workerTool({
    name: 'write',
    description: 'Atomic file write (SHA-256 lock).',
    inputSchema: z.object({
      path: z.string().min(1),
      content: z.string(),
      artifact_title: z.string().max(160).optional(),
      publish_to_collection: z.boolean().optional(),
      expected_hash: z.string().optional(),
      overwrite: z.boolean().optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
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
      idempotency_key: z.string().min(1).max(128).optional(),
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

  apply_patch: workerTool({
    name: 'apply_patch',
    description:
      'Apply a unified diff patch to files inside the task workspace. Exact/line-level context matching, read-hash guard, atomic multi-file write with rollback, optional dry_run preview.',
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
      query: z.string().min(1).max(400),
      is_regex: z.boolean().default(false),
      scope: z.enum(['task', 'library', 'all']).default('task'),
      include: z.array(z.string().min(1).max(160)).max(20).optional(),
      exclude: z.array(z.string().min(1).max(160)).max(20).optional(),
      context_lines: z.number().int().min(0).max(8).default(0),
      multiline: z.boolean().default(false),
      case_sensitive: z.boolean().default(false),
      max_hits: z.number().int().min(1).max(500).default(120),
      symbols_only: z.boolean().default(false),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['main', 'worker'],
  }),

  commit_goal_changes: workerTool({
    name: 'commit_goal_changes',
    description:
      'Commit file changes to the owning Goal versioned workspace through the atomic compare-and-swap boundary. Only available when this Run is bound to a Goal workspace. Commits to the bound Goal use its snapshot base_rev and require an active project handover or an exact approval for the target path; multi-file commits require a project handover covering every path. Committing to another active Goal requires a single write plus an exact approval or project handover covering `goal:<goal-id>:<relative-path>`; payments, hard deletes, and external sends are never allowed. On conflict no files are overwritten and a structured diff is returned.',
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
    profiles: ['worker'],
  }),

  // ---------------------------------------------------------------------------
  // @deprecated ADR-0123 WS-A removes these 9 verifier-only entries when deleting
  // `packages/protocol/src/evaluator.ts`, `worker/evaluator/**`, and `orchestrator/acceptance/**`.
  // ---------------------------------------------------------------------------
  artifact_read: workerTool({
    name: 'artifact_read',
    description: EVALUATOR_TOOL_DESCRIPTIONS.artifact_read,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.artifact_read,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['verifier'],
    deprecated: true,
  }),

  artifact_glob: workerTool({
    name: 'artifact_glob',
    description: EVALUATOR_TOOL_DESCRIPTIONS.artifact_glob,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.artifact_glob,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['verifier'],
    deprecated: true,
  }),

  artifact_grep: workerTool({
    name: 'artifact_grep',
    description: EVALUATOR_TOOL_DESCRIPTIONS.artifact_grep,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.artifact_grep,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['verifier'],
    deprecated: true,
  }),

  verify_exec: workerTool({
    name: 'verify_exec',
    description: EVALUATOR_TOOL_DESCRIPTIONS.verify_exec,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_exec,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['verifier'],
    deprecated: true,
  }),

  verify_job_start: workerTool({
    name: 'verify_job_start',
    description: EVALUATOR_TOOL_DESCRIPTIONS.verify_job_start,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_job_start,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['verifier'],
    deprecated: true,
  }),

  verify_job_poll: workerTool({
    name: 'verify_job_poll',
    description: EVALUATOR_TOOL_DESCRIPTIONS.verify_job_poll,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_job_poll,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['verifier'],
    deprecated: true,
  }),

  verify_job_kill: workerTool({
    name: 'verify_job_kill',
    description: EVALUATOR_TOOL_DESCRIPTIONS.verify_job_kill,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_job_kill,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['verifier'],
    deprecated: true,
  }),

  verify_browser: workerTool({
    name: 'verify_browser',
    description: EVALUATOR_TOOL_DESCRIPTIONS.verify_browser,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.verify_browser,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['verifier'],
    deprecated: true,
  }),

  inspect_image: workerTool({
    name: 'inspect_image',
    description: 'Inspect image ({ path, question? }).',
    inputSchema: InspectImageToolInputSchema,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['main', 'worker', 'verifier'],
  }),

  transcribe_audio: workerTool({
    name: 'transcribe_audio',
    description:
      'Transcribe a workspace audio or video file locally using host `ffmpeg` and local `sherpa-onnx` ASR into timestamped segments (zero silent cloud fallback). Optionally writes the full transcript to `output_path` inside the workspace. Returns honest `unavailable` when local `ffmpeg` or ASR models are missing.',
    inputSchema: TranscribeAudioInputSchema,
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'optional',
    profiles: ['worker'],
  }),

  submit_verdict: workerTool({
    name: 'submit_verdict',
    description: EVALUATOR_TOOL_DESCRIPTIONS.submit_verdict,
    inputSchema: EVALUATOR_TOOL_INPUT_SCHEMAS.submit_verdict,
    read_only: false,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'none',
    idempotency: 'required',
    profiles: ['verifier'],
    deprecated: true,
  }),

  // ---------------------------------------------------------------------------
  // Worker profile (`durable`) — git and workspace snapshot tools.
  // ---------------------------------------------------------------------------
  github: workerTool({
    name: 'github',
    description:
      'Run approved GitHub repository operations through the typed host connector: create_branch, create_pull_request, or push_files (multi-file commit via Git Data API). Always requires an explicit high-risk github approval grant.',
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

  git: workerTool({
    name: 'git',
    description:
      'Run workspace-scoped Git commands through one unified tool (status, diff, init, add, commit, branch, checkout, merge, log, show, worktree).',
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

  workspace_snapshot: workerTool({
    name: 'workspace_snapshot',
    description:
      'Manage lightweight workspace snapshots (`save` with optional `label`, `restore` or `diff` by `snapshot_id`).',
    inputSchema: WorkspaceSnapshotInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
    profiles: ['worker'],
  }),

  workspace_checkpoint: workerTool({
    name: 'workspace_checkpoint',
    description:
      'Create a named lightweight workspace snapshot before risky or broad changes so it can be restored later. Deprecated: merged into `workspace_snapshot(action="save")`.',
    inputSchema: z.object({
      label: z.string().min(1).max(80).default('manual'),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    deprecated: true,
  }),

  workspace_restore: workerTool({
    name: 'workspace_restore',
    description:
      'Restore the task workspace to a previously created snapshot id. Deprecated: merged into `workspace_snapshot(action="restore")`.',
    inputSchema: z.object({
      snapshot_id: z.string().min(1).max(80),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
    deprecated: true,
  }),

  workspace_diff: workerTool({
    name: 'workspace_diff',
    description:
      'Show the difference between the current task workspace and a previously created snapshot id. Deprecated: merged into `workspace_snapshot(action="diff")`.',
    inputSchema: z.object({
      snapshot_id: z.string().min(1),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    profiles: ['worker'],
    deprecated: true,
  }),

  // ---------------------------------------------------------------------------
  // Worker profile (`durable`) — sandbox, package and project check tools.
  // ---------------------------------------------------------------------------
  shell: workerTool({
    name: 'shell',
    description: 'Run command in sandboxed workspace.',
    inputSchema: z.object({
      command: z.string().min(1).max(4000),
      timeout_sec: z.number().int().min(1).max(120).default(30),
      approval_id: z.string().optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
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

  shell_job: workerTool({
    name: 'shell_job',
    description:
      'Manage persistent background sandbox shell jobs (`start`, `poll`, `write`, `kill`, `list`). Authorized with `worker_shell_job`.',
    inputSchema: ShellJobInputSchema,
    read_only: false,
    mutating: true,
    requires_approval: true,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
    profiles: ['worker'],
    approval: {
      connector: 'sandbox',
      use_case: 'worker_shell_job',
      risk_tier: 'medium',
    },
  }),

  shell_job_start: workerTool({
    name: 'shell_job_start',
    description:
      'Start a persistent background shell job inside an isolated hardened sandbox container. Deprecated: merged into `shell_job(action="start")`.',
    inputSchema: z.object({
      command: z.string().max(4000).default(''),
      ttl_sec: z.number().int().min(10).max(600).default(600),
    }),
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
    deprecated: true,
  }),

  shell_job_poll: workerTool({
    name: 'shell_job_poll',
    description:
      'Poll a persistent sandbox job. Deprecated: merged into `shell_job(action="poll")`.',
    inputSchema: z.object({
      job_id: z.string().min(1),
      tail_chars: z.number().int().min(200).max(16_000).default(4000),
    }),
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
    deprecated: true,
  }),

  shell_job_write: workerTool({
    name: 'shell_job_write',
    description:
      'Write stdin text to a running persistent sandbox job. Deprecated: merged into `shell_job(action="write")`.',
    inputSchema: z.object({
      job_id: z.string().min(1),
      input_text: z.string().min(1).max(16_384),
    }),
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
    deprecated: true,
  }),

  shell_job_kill: workerTool({
    name: 'shell_job_kill',
    description:
      'Terminate a persistent sandbox job. Deprecated: merged into `shell_job(action="kill")`.',
    inputSchema: z.object({
      job_id: z.string().min(1),
    }),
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
    deprecated: true,
  }),

  shell_job_list: workerTool({
    name: 'shell_job_list',
    description:
      'List persistent sandbox jobs. Deprecated: merged into `shell_job(action="list")`.',
    inputSchema: z.object({
      active_only: z.boolean().default(false),
    }),
    read_only: true,
    mutating: false,
    requires_approval: true,
    risk_tier: 'medium',
    side_effect_scope: 'workspace',
    approval: {
      connector: 'sandbox',
      use_case: 'worker_shell_job',
      risk_tier: 'medium',
    },
    deprecated: true,
  }),

  run_tests: workerTool({
    name: 'run_tests',
    description:
      'Run project tests inside the isolated sandbox using an explicit `command` (any language or test runner, e.g. `pytest`, `cargo test`, `go test ./...`, `node --test`) or, when `command` is omitted, the workspace `package.json` `test` script convenience; supports optional filter and sub-workspace path and returns structured exit code/output/timeout fields. Reversible test runs inside the task workspace are allowed by default without an approval card.',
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
      'Run the project build inside the isolated sandbox using an explicit `command` (any language or build system, e.g. `npx vite build --base=./`, `python3 build.py`, `cargo build --release`, `make`) or, when `command` is omitted, the workspace `package.json` `build` script convenience; supports optional sub-workspace path and timeout and returns structured exit code/output/timeout fields. Reversible builds inside the task workspace are allowed by default without an approval card.',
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

  // ---------------------------------------------------------------------------
  // Worker profile (`durable`) — external web, browser and MCP tools.
  // ---------------------------------------------------------------------------
  web_fetch: workerTool({
    name: 'web_fetch',
    description:
      'Fetch public web page (untrusted, max 50,000 chars; not a workspace file or package downloader).',
    inputSchema: z.object({
      url: z.string().url(),
      max_chars: z.number().int().min(500).max(50_000).default(12_000),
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

  web_search: workerTool({
    name: 'web_search',
    description: 'Search public web (untrusted).',
    inputSchema: z.object({
      query: z.string().min(1).max(240),
      limit: z.number().int().min(1).max(10).default(5),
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

  browser: workerTool({
    name: 'browser',
    description:
      'Browse public web pages via the managed native Chrome BrowserSessionManager (navigate/snapshot/click/type/press_key/select_option/hover/scroll/back/wait/tabs/screenshot/takeover/handback/close), inspect granted local Chrome extension tabs (list_extension_tabs, or open with provider="extension-tab" and tab_id), list/fill saved personal credentials on exact-origin managed pages (list_credentials/fill_credential — never pass secrets), or verify a local HTML deliverable (smoke_test_html).',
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
      'Send a plain-text email from a configured sender account to exact recipients (to, optional cc/bcc, subject, body_text). Attachments and HTML are not supported. Recipients must stay within the handed-over scope or the user will be asked; never put credentials, tokens, or cred:// handles in the subject or body.',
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

  mcp_call: workerTool({
    name: 'mcp_call',
    description: 'Invoke a pinned MCP server tool configured on the desk.',
    inputSchema: z.object({
      server_name: z.string().min(1),
      tool_name: z.string().min(1),
      args: z.record(z.unknown()).default({}),
      approval_id: z.string().optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
    }),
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

  mcp_list_tools: workerTool({
    name: 'mcp_list_tools',
    description:
      'List tools exposed by an enabled MCP server with their schemas and descriptions before calling `mcp_call`.',
    inputSchema: z.object({
      server_name: z.string().min(1),
    }),
    read_only: true,
    mutating: false,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'external',
    profiles: ['main', 'worker'],
  }),

  update_plan: workerTool({
    name: 'update_plan',
    description:
      'Maintain the user-facing todo checklist for this task, shown in Footprint. Create it near the start with concrete outcome steps (3-7 for simple work; as many phases/steps as needed for complex or long-running projects, up to 100), then keep it living as reality changes: revise the full ordered list with `steps` (preserve existing `id`s when possible), insert with `add_steps` (`after` accepts a step id/index/title), patch title/summary/status with `update_steps`, or drop obsolete steps with `remove_steps`. Use `complete_current` / `advance_to` while working; statuses support pending, running, done, blocked, failed, skipped (at most one running step). Never put internal cleanup or self-review in the plan; step titles describe what the user will receive.',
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
    profiles: ['worker'],
  }),

  request_human_checkpoint: workerTool({
    name: 'request_human_checkpoint',
    description:
      'Pause this task and ask the user for a genuine decision (plan, direction, aesthetic choice, delivery approval, or spend intent) with concrete evidence. Returns awaiting_checkpoint and suspends the run in awaiting_user until the user decides out-of-band; never use it for routine confirmations, approvals, or to chat directly with the user. Spend checkpoints raised by the runtime hard gate do not need this tool.',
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
    profiles: ['worker'],
  }),

  finish: workerTool({
    name: 'finish',
    description:
      'Finalize task execution and hand thorough, evidence-backed private internal findings back to the main companion (never shown raw to the user). Put complete conclusions, verified facts, key figures, citations/URLs, and caveats in `summary` (or `internal_findings`). Pass `deliverable_paths` ONLY for explicit user-requested deliverable files to publish into Collection (omit for conclusion-only research/analysis; never include scratch scripts, intermediate JSON, logs, or raw downloaded source media); pass `publish_boards` ONLY for verified interactive HTML apps.',
    inputSchema: z.object({
      summary: z
        .string()
        .min(1)
        .max(WORKER_FINISH_SUMMARY_MAX_CHARS)
        .describe(
          'Thorough, evidence-backed private internal findings and conclusions for the main companion to synthesize naturally for the user.',
        ),
      internal_findings: z
        .string()
        .min(1)
        .max(WORKER_FINISH_INTERNAL_FINDINGS_MAX_CHARS)
        .optional()
        .describe(
          'Optional extended structured findings, citations, data tables, or caveats handed privately to the main companion.',
        ),
      deliverable_paths: z
        .array(z.string().min(1))
        .max(24)
        .optional()
        .describe(
          'Workspace-relative paths of final user-requested deliverable files for Collection; omit when no files were requested and never include scratch scripts, temp JSON, or raw downloads.',
        ),
      publish_boards: z.array(publishBoardTargetSchema).min(1).max(8).optional(),
    }),
    read_only: false,
    mutating: true,
    requires_approval: false,
    risk_tier: 'low',
    side_effect_scope: 'workspace',
    idempotency: 'required',
    profiles: ['worker'],
  }),
};

/**
 * Worker tools that require the isolated sandbox-broker (shell/jobs/package/tests/build).
 * When no sandbox is available, ADR-0066 / ADR-0040 hide these from the worker session and
 * prompt while direct calls still fail closed with `unavailable`.
 */
export const SANDBOX_DEPENDENT_WORKER_TOOLS = [
  'shell',
  'shell_job',
  'shell_job_start',
  'shell_job_poll',
  'shell_job_write',
  'shell_job_kill',
  'shell_job_list',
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
 * ADR-0123 Revision 1: Declarative composable tool groups so ONE `AgentLoop` engine composes
 * exact role/template toolsets without flat dumping or specialist bloat on `main`.
 */
export const TOOL_GROUPS = Object.freeze({
  core_hands: Object.freeze(['read', 'write', 'edit', 'glob', 'grep', 'shell'] as const),
  light_perception: Object.freeze([
    'web_search',
    'web_fetch',
    'read_library',
    'read_skill',
    'inspect_image',
  ] as const),
  main_recall: Object.freeze(['recall_messages', 'recall_episodes', 'recall_run_logs'] as const),
  main_presentation: Object.freeze([
    'present_media',
    'present_question',
    'present_setup_card',
  ] as const),
  main_desk: Object.freeze([
    'manage_plugin',
    'manage_watch',
    'manage_commitment',
    'manage_collection_trash',
  ] as const),
  main_memory: Object.freeze([
    'update_preference',
    'update_companion_name',
    'tidy_memory',
    'propose_personality_edit',
  ] as const),
  main_subagents: Object.freeze(['spawn_subagent', 'send_message', 'manage_subagents'] as const),
  delivery_exits: Object.freeze(['publish_to_collection', 'publish_board'] as const),
  deferred_mcp: Object.freeze(['mcp_list_tools', 'mcp_call'] as const),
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
  media_audio: Object.freeze(['transcribe_audio'] as const),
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
 * ADR-0123 Revision 1: Lean core workspace + perception + delivery tools mounted directly on
 * `main` (replaces the bloated 35-tool `UNIFIED_MAIN_WORKSPACE_TOOL_NAMES` list).
 */
export const MAIN_CORE_WORKSPACE_TOOL_NAMES: readonly string[] = Object.freeze([
  ...TOOL_GROUPS.core_hands,
  ...TOOL_GROUPS.light_perception,
  ...TOOL_GROUPS.delivery_exits,
]);

/**
 * ADR-0123 Revision 1: Deferred MCP tools mounted on `main` ONLY when `>= 1` enabled MCP server
 * exists (and never on `inbound_email` tainted turns).
 */
export const MAIN_DEFERRED_MCP_TOOL_NAMES: readonly string[] = Object.freeze([
  ...TOOL_GROUPS.deferred_mcp,
]);

/**
 * ADR-0123 Revision 1: Specialist tools explicitly EXCLUDED from `main` so `main` stays lean
 * (`sysTok + toolsTok <= MAIN_FIXED_PREFIX_TOKEN_BUDGET = 6_000`) and offloads heavy/specialized
 * work via `spawn_subagent`.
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
  'transcribe_audio',
  'save_skill',
  'commit_goal_changes',
  'update_plan',
  'request_human_checkpoint',
]);

/**
 * ADR-0123 Revision 1: Lean `main` base toolset composed declaratively from `TOOL_GROUPS`.
 * Conditional deferred MCP tools (`MAIN_DEFERRED_MCP_TOOL_NAMES`) are mounted only when
 * `hasEnabledMcpServers: true`.
 */
export const MAIN_BASE_TOOL_NAMES: readonly string[] = Object.freeze([
  ...TOOL_GROUPS.core_hands,
  ...TOOL_GROUPS.light_perception,
  ...TOOL_GROUPS.main_recall,
  ...TOOL_GROUPS.main_presentation,
  ...TOOL_GROUPS.main_desk,
  ...TOOL_GROUPS.main_memory,
  ...TOOL_GROUPS.main_subagents,
  ...TOOL_GROUPS.delivery_exits,
]);

const INBOUND_EMAIL_STRIPPED_MAIN_TOOLS: ReadonlySet<string> = new Set([
  'present_setup_card',
  'manage_watch',
  'manage_plugin',
  ...TOOL_GROUPS.main_memory,
  ...TOOL_GROUPS.deferred_mcp,
]);

export interface MainAgentToolsetOptions {
  readonly hasEnabledMcpServers?: boolean | undefined;
  readonly inboundEmail?: boolean | undefined;
  readonly sandboxAvailable?: boolean | undefined;
}

/**
 * Composes the exact lean `main` toolset from `TOOL_GROUPS`, honoring deferred MCP mounting,
 * fail-closed `inbound_email` taint stripping, and sandbox availability.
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
 * ADR-0123 Revision 1: Read-only toolset for the built-in `'research'` subagent template
 * (paired with Linux `bwrap` `--ro-bind` and runtime `mcp_call` filter allowing ONLY
 * `readOnlyHint === true && destructiveHint !== true`).
 */
export const RESEARCH_SUBAGENT_TOOL_NAMES: readonly string[] = Object.freeze([
  'read',
  'glob',
  'grep',
  'read_library',
  'read_skill',
  'web_search',
  'web_fetch',
  'inspect_image',
  'transcribe_audio',
  'mcp_list_tools',
  'mcp_call',
  'send_message',
]);

/**
 * ADR-0123 Revision 1: Engineering/execution toolset for the built-in `'worker'` subagent template.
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
  'inspect_image',
  'transcribe_audio',
  'web_search',
  'web_fetch',
  'read_library',
  'read_skill',
  'save_skill',
  'mcp_list_tools',
  'mcp_call',
  'publish_to_collection',
  'publish_board',
  'update_plan',
  'request_human_checkpoint',
  'send_message',
]);

/**
 * ADR-0123 Revision 1: Isolated browser automation toolset for the built-in `'browser'` template.
 */
export const BROWSER_SUBAGENT_TOOL_NAMES: readonly string[] = Object.freeze([
  'browser',
  'inspect_image',
  'read',
  'write',
  'web_fetch',
  'publish_to_collection',
  'update_plan',
  'request_human_checkpoint',
  'send_message',
]);

/**
 * ADR-0123 Revision 1: Least-privilege toolset for the built-in `'email'` specialist template.
 * STRICTLY excludes `shell`, `write`, `edit`, `apply_patch`, `browser`, `mcp_call`, `mcp_list_tools`.
 */
export const EMAIL_SUBAGENT_TOOL_NAMES: readonly string[] = Object.freeze([
  'send_email',
  'read',
  'read_library',
  'request_human_checkpoint',
  'send_message',
]);

/** ADR-0123 Revision 1: Canonical map of the 4 built-in specialist subagent template toolsets. */
export const SUBAGENT_TEMPLATE_TOOLS: Readonly<Record<BuiltinSubagentTemplate, readonly string[]>> =
  Object.freeze({
    research: RESEARCH_SUBAGENT_TOOL_NAMES,
    worker: WORKER_SUBAGENT_TOOL_NAMES,
    browser: BROWSER_SUBAGENT_TOOL_NAMES,
    email: EMAIL_SUBAGENT_TOOL_NAMES,
  });

/**
 * ADR-0123 Pillar C & Revision 1: Tools strictly forbidden to ANY subagent (built-in OR custom
 * `workspace/agents/<slug>.md`), structurally enforcing `MAX_SUBAGENT_DEPTH = 1`, Sole
 * Presentation Exit, and `main`-only desk/memory/persona/recall mutations.
 */
export const SUBAGENT_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'spawn_subagent',
  'manage_subagents',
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

function isToolGroupName(name: string): name is ToolGroupName {
  return Object.prototype.hasOwnProperty.call(TOOL_GROUPS, name);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value);
}

/**
 * ADR-0123 Revision 1: Resolves the effective tool list for a custom workspace subagent template
 * (`<dataDir>/workspace/agents/<slug>.md`). Expands group names and canonical non-deprecated tool
 * names, ALWAYS subtracts `SUBAGENT_FORBIDDEN_TOOL_NAMES`, and guarantees `send_message`.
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
    if (candidate === 'finish') return;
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

export function toolsForSubagentTemplate(
  template: SubagentTemplate,
  customConfig?: readonly string[] | CustomSubagentToolConfig,
): string[] {
  const parsed = SubagentTemplateSchema.parse(template);
  if (isBuiltinSubagentTemplate(parsed)) {
    if (customConfig === undefined) {
      return [...SUBAGENT_TEMPLATE_TOOLS[parsed]];
    }
    return resolveCustomSubagentTools(parsed, customConfig);
  }
  const base: BuiltinSubagentTemplate =
    customConfig && !isStringArray(customConfig) && customConfig.baseTemplate
      ? customConfig.baseTemplate
      : 'worker';
  return resolveCustomSubagentTools(base, customConfig);
}

export function isToolAllowedForSubagentTemplate(
  template: SubagentTemplate,
  toolName: string,
  customConfig?: readonly string[] | CustomSubagentToolConfig,
): boolean {
  if (SUBAGENT_FORBIDDEN_TOOL_NAMES.has(toolName)) return false;
  const parsed = SubagentTemplateSchema.safeParse(template);
  if (!parsed.success) return false;
  return toolsForSubagentTemplate(parsed.data, customConfig).includes(toolName);
}

export function assertToolAllowedForSubagentTemplate(
  template: SubagentTemplate,
  toolName: string,
  customConfig?: readonly string[] | CustomSubagentToolConfig,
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
  if (!isToolAllowedForSubagentTemplate(parsed.data, toolName, customConfig)) {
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

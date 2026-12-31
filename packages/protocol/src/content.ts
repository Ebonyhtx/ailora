import { z } from 'zod';
import { DeclarativeUiComponentSchema } from './declarative-ui.js';

/**
 * Rich multi-modal content blocks rendered natively inside the dialogue stream
 * without cluttering message bubbles with chrome buttons or raw engineering logs.
 */
/** Maximum self-contained HTML size accepted for a published interactive app. */
export const MAX_BOARD_HTML_BYTES = 1_048_576;

const CoreContentBlockSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('text'),
      text: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal('image'),
      url: z.string().min(1),
      alt: z.string().max(240).optional(),
      caption: z.string().max(320).optional(),
      library_item_id: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('gallery'),
      title: z.string().max(160).optional(),
      images: z
        .array(
          z
            .object({
              url: z.string().min(1),
              video_url: z.string().min(1).optional(),
              label: z.string().max(80).optional(),
              caption: z.string().max(240).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(12),
    })
    .strict(),
  z
    .object({
      type: z.literal('video'),
      url: z.string().min(1),
      poster_url: z.string().min(1).optional(),
      caption: z.string().max(320).optional(),
      library_item_id: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('audio'),
      url: z.string().min(1),
      title: z.string().max(160).optional(),
      duration_sec: z.number().nonnegative().optional(),
      library_item_id: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('file'),
      title: z.string().min(1).max(200),
      mime_type: z.string().min(1).max(120),
      bytes: z.number().int().nonnegative().optional(),
      library_item_id: z.string().min(1).optional(),
      url: z.string().min(1).optional(),
      summary: z.string().max(320).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('table'),
      title: z.string().max(160).optional(),
      headers: z.array(z.string().max(120)).min(1).max(16),
      rows: z.array(z.array(z.string().max(400))).max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal('chart'),
      title: z.string().min(1).max(160),
      chart_kind: z.enum(['bar', 'line', 'donut']).default('bar'),
      series: z
        .array(
          z
            .object({
              label: z.string().min(1).max(80),
              value: z.number(),
            })
            .strict(),
        )
        .min(1)
        .max(24),
    })
    .strict(),
  z
    .object({
      type: z.literal('board_preview'),
      board_id: z.string().min(1),
      slug: z.string().min(1),
      title: z.string().min(1).max(120),
      summary: z.string().max(320).optional(),
      library_item_id: z.string().min(1).max(128).optional(),
      presentation_surface: z.enum(['micro_card', 'app_bundle']).optional(),
      // Honest delivery state when the card is shown even though automatic verification did
      // not complete (for example `env_unavailable`). Never used to claim `verified_pass`.
      acceptance_status: z
        .enum(['verified_pass', 'surface_only_unverified', 'failed', 'env_unavailable'])
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('citation'),
      title: z.string().min(1).max(200),
      source_uri: z.string().min(1).max(500),
      snippet: z.string().max(400).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('delivery_group'),
      group_id: z.string().min(1).max(128),
      run_id: z.string().min(1).max(128),
      items: z
        .array(
          z
            .object({
              library_item_id: z.string().min(1).max(128),
              board_id: z.string().min(1).max(128).optional(),
              title: z.string().min(1).max(200),
              kind: z.string().min(1).max(80),
              mime_type: z.string().max(120).optional(),
              bytes: z.number().int().nonnegative().optional(),
              worker_label: z.string().max(120).optional(),
            })
            .strict(),
        )
        .min(1)
        .max(100),
      acceptance_status: z
        .enum(['verified_pass', 'surface_only_unverified', 'failed', 'env_unavailable'])
        .optional(),
    })
    .strict(),
]);

export const ContentBlockSchema = z.union([CoreContentBlockSchema, DeclarativeUiComponentSchema]);

export type ContentBlock = z.infer<typeof ContentBlockSchema>;

/**
 * Compact LLM tool-calling schema for `present_media.blocks[]` (ADR-0089).
 * Excludes server-only `delivery_group` and avoids duplicating the 14-branch discriminated union
 * JSON schema on every direct turn; the runtime still enforces full `ContentBlockSchema` and
 * `DeclarativeUiComponentSchema` validation atomically before emitting any block.
 */
export const PresentMediaBlockSchema = z
  .object({
    type: z.enum([
      'text',
      'image',
      'gallery',
      'video',
      'audio',
      'file',
      'table',
      'chart',
      'board_preview',
      'citation',
      'comparison_table',
      'slider',
      'rating',
    ]),
  })
  .passthrough();
export type PresentMediaBlock = z.infer<typeof PresentMediaBlockSchema>;

export const InteractionQuestionOptionSchema = z
  .object({
    id: z.string().min(1).max(80),
    label: z.string().min(1).max(200),
    meta: z.string().max(240).optional(),
    preview_color: z.string().max(32).optional(),
  })
  .strict();

export const InteractionQuestionSchema = z
  .object({
    id: z.string().min(1).max(64),
    prompt: z.string().min(1).max(400),
    kind: z.enum(['single_select', 'multi_select', 'text', 'theme']),
    required: z.boolean().default(true),
    placeholder: z.string().max(200).optional(),
    options: z.array(InteractionQuestionOptionSchema).max(12).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      (val.kind === 'single_select' || val.kind === 'multi_select' || val.kind === 'theme') &&
      (!val.options || val.options.length < 2)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['options'],
        message: `Question kind "${val.kind}" requires at least 2 concrete options`,
      });
    }
  });

export type InteractionQuestion = z.infer<typeof InteractionQuestionSchema>;

export const InteractionCardKindSchema = z.enum([
  'question',
  'form',
  'approval',
  'theme',
  'reminder',
  'browser_session',
  'proposal',
  'routine_setup',
  'plugin_setup',
  'plugin_component_approval',
  'email_setup',
  'external_agent_setup',
]);
export type InteractionCardKind = z.infer<typeof InteractionCardKindSchema>;

/**
 * Non-secret conversational prefill for an inline `email_setup` card (ADR-0103).
 * Secrets (`auth_code`, `webhook_secret`) are structurally absent and rejected by `.strict()`.
 */
export const EmailSetupPrefillSchema = z
  .object({
    provider: z.enum(['resend', 'agentmail', 'smtp']).default('resend'),
    address: z.string().trim().max(254).optional(),
    display_name: z.string().trim().max(120).optional(),
    bound_owner_emails: z.array(z.string().trim().min(3).max(254)).max(5).optional(),
    inbound_enabled: z.boolean().optional(),
  })
  .strict();

export type EmailSetupPrefill = z.infer<typeof EmailSetupPrefillSchema>;

export const SetupExternalAgentIdSchema = z.enum([
  'claude-code',
  'codex',
  'gemini',
  'agy',
  'opencode',
]);
export type SetupExternalAgentId = z.infer<typeof SetupExternalAgentIdSchema>;

/**
 * @deprecated ADR-0123 Stage 0.2: superseded by `PresentInputSchema` (`present` with `kind: 'setup'`).
 * Kept temporarily for `apps/server/src/interaction/tools/collection-email-tools.ts` until Stage 1 WS-B.
 */
export const PresentSetupCardInputSchema = z
  .object({
    setup_kind: z.enum(['email_setup', 'external_agent_setup']),
    title: z.string().trim().min(1).max(120).optional(),
    note: z.string().trim().max(280).optional(),
    email_prefill: EmailSetupPrefillSchema.optional(),
    agent_id: SetupExternalAgentIdSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.setup_kind === 'email_setup' && val.agent_id !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['agent_id'],
        message: 'agent_id is only valid for external_agent_setup',
      });
    }
    if (val.setup_kind === 'external_agent_setup' && val.email_prefill !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['email_prefill'],
        message: 'email_prefill is only valid for email_setup',
      });
    }
    if (
      val.setup_kind === 'email_setup' &&
      val.email_prefill?.provider === 'smtp' &&
      val.email_prefill.inbound_enabled === true
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['email_prefill', 'inbound_enabled'],
        message: 'SMTP accounts do not support inbound webhook reception',
      });
    }
  });

export type PresentSetupCardInput = z.infer<typeof PresentSetupCardInputSchema>;

export const InteractionCardStatusSchema = z.enum(['pending', 'answered', 'dismissed', 'expired']);
export type InteractionCardStatus = z.infer<typeof InteractionCardStatusSchema>;

export const InteractionCardPayloadSchema = z
  .object({
    card_id: z.string().min(1).max(128),
    card_kind: InteractionCardKindSchema,
    title: z.string().max(160).optional(),
    questions: z.array(InteractionQuestionSchema).min(1).max(4),
    blocks_presence: z.boolean().default(false),
    expires_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();

export type InteractionCardPayload = z.infer<typeof InteractionCardPayloadSchema>;

export const DeliveryIntentSchema = z.enum(['auto', 'steer', 'queue']);
export type DeliveryIntent = z.infer<typeof DeliveryIntentSchema>;

export const WorkerAdapterKindSchema = z.enum([
  'builtin',
  'codex',
  'claude_code',
  'acp',
  'http_agent',
  'a2a',
]);
export type WorkerAdapterKind = z.infer<typeof WorkerAdapterKindSchema>;

export const WORKER_ADAPTER_LABELS: Readonly<Record<WorkerAdapterKind, string>> = {
  builtin: 'Ailora',
  codex: 'Codex',
  claude_code: 'Claude Code',
  acp: 'ACP Agent',
  http_agent: 'HTTP Agent',
  a2a: 'A2A Agent',
};

export const PersonalVaultItemSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(120),
    site_url: z.string().max(500),
    /** Canonical scheme + host + port used for exact-origin managed autofill matching. */
    origin: z.string().min(1).max(256).nullable(),
    username: z.string().max(200),
    masked_username: z.string().max(200),
    credential_handle: z.string().min(1).max(200),
    notes: z.string().max(500).nullable().optional(),
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();

export type PersonalVaultItem = z.infer<typeof PersonalVaultItemSchema>;

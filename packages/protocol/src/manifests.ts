import { z } from 'zod';
import { CredentialHandleSchema, RiskTierSchema } from './runs.js';

const LibraryMediaImageRegex = /^(?:library|assets)\/[a-zA-Z0-9._/-]+\.(?:png|jpg|jpeg|webp|svg)$/;
const LibraryMediaVideoRegex = /^(?:library|assets)\/[a-zA-Z0-9._/-]+\.(?:mp4|webm)$/;
const LibraryAnimatedWebpRegex = /^(?:library|assets)\/[a-zA-Z0-9._/-]+\.webp$/;

export const AvatarStateMediaSchema = z
  .object({
    poster_image: z.string().regex(LibraryMediaImageRegex),
    loop_video: z.string().regex(LibraryMediaVideoRegex).optional(),
    animated_webp: z.string().regex(LibraryAnimatedWebpRegex).optional(),
  })
  .strict();

export const CharacterConfigSchema = z
  .object({
    schema_version: z.literal('1.0'),
    display_name: z.string().min(1).max(40).default('Ailora'),
    avatar: z
      .object({
        kind: z.enum(['preset', 'custom_file']),
        preset_id: z.enum(['companion', 'orb', 'cat', 'bot', 'fox', 'moon']).optional(),
        video_companion_enabled: z.boolean().default(false),
        file_path: z
          .string()
          .regex(/^library\/[a-zA-Z0-9._/-]+$/)
          .optional(),
        states: z
          .object({
            idle: AvatarStateMediaSchema.optional(),
            listening: AvatarStateMediaSchema.optional(),
            thinking: AvatarStateMediaSchema.optional(),
            working: AvatarStateMediaSchema.optional(),
            wait: AvatarStateMediaSchema.optional(),
            quiet: AvatarStateMediaSchema.optional(),
            done: AvatarStateMediaSchema.optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .superRefine((val, ctx) => {
        if (val.kind === 'preset' && !val.preset_id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['preset_id'],
            message: 'preset_id is required when avatar.kind is "preset"',
          });
        }
        if (val.kind === 'custom_file' && !val.file_path) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['file_path'],
            message: 'file_path is required when avatar.kind is "custom_file"',
          });
        }
      }),
    tone: z
      .object({
        verbosity: z.enum(['concise', 'balanced', 'detailed']).default('balanced'),
        warmth: z.enum(['calm', 'companion', 'crisp']).default('companion'),
        directness: z.enum(['gentle', 'direct']).default('direct'),
      })
      .strict(),
    stream_visibility: z
      .object({
        show_thinking: z.boolean().default(false),
        show_tools: z.boolean().default(false),
        show_details: z.boolean().default(false),
      })
      .strict(),
    locale: z.enum(['zh-CN', 'en-US']).default('zh-CN'),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();

export type CharacterConfig = z.infer<typeof CharacterConfigSchema>;

export const McpServerEntrySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
    name: z.string().min(1).max(80),
    transport: z.enum(['stdio_sandbox', 'streamable_http']),
    protocol_version: z
      .string()
      .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
      .optional(),
    stateless: z.boolean().default(true),
    auth_mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).default('surrogate_header'),
    oauth: z
      .object({
        resource_indicator: z.string().url(),
        protected_resource_metadata_url: z.string().url().optional(),
        scopes: z.array(z.string().min(1)),
        pkce_s256: z.literal(true),
      })
      .strict()
      .optional(),
    elicitation_policy: z.enum(['deny', 'approval_gated']).default('approval_gated'),
    command_or_url: z.string().min(1),
    args: z.array(z.string()).optional(),
    manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    credential_handles: z.array(CredentialHandleSchema).optional(),
    egress_allowlist: z.array(z.string().min(1)),
    default_risk_tier: RiskTierSchema,
    tool_overrides: z
      .record(
        z
          .object({
            risk_tier: RiskTierSchema,
            disabled: z.boolean().default(false),
            read_only_hint: z.boolean().optional(),
            destructive_hint: z.boolean().optional(),
          })
          .strict(),
      )
      .optional(),
    enabled: z.boolean(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.auth_mode === 'oauth2_pkce' && !val.oauth) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['oauth'],
        message: 'oauth config with pkce_s256=true is required for oauth2_pkce mode',
      });
    }
  });

export const McpServerRegistrySchema = z
  .object({
    schema_version: z.literal('1.0'),
    servers: z.array(McpServerEntrySchema),
  })
  .strict();

export type McpServerRegistry = z.infer<typeof McpServerRegistrySchema>;

export const SkillManifestSchema = z
  .object({
    schema_version: z.literal('1.0'),
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
    description: z.string().min(4).max(400),
    version: z.string().min(1).max(40),
    license: z.string().max(64).optional(),
    author: z.string().max(120).optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    allowed_tools: z.array(
      z
        .string()
        .min(2)
        .max(96)
        .regex(/^(?!\*$)[a-zA-Z0-9._:/()-]+$/),
    ),
    egress_domains: z
      .array(
        z
          .string()
          .min(3)
          .max(253)
          .regex(/^(?!\*$)([a-z0-9-]+\.)+[a-z]{2,}$/),
      )
      .default([]),
    requires_approval_tiers: z.array(RiskTierSchema).optional(),
    vetting_status: z.enum(['verified', 'untrusted_quarantined']),
    vetted_at: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

export type SkillManifest = z.infer<typeof SkillManifestSchema>;

export const SopSpecSchema = z
  .object({
    schema_version: z.literal('1.0'),
    sop_id: z.string().regex(/^sop\.[a-z0-9_]+(\.[a-z0-9_]+)+$/),
    title: z.string().min(1).max(120),
    description: z.string().min(1),
    constraints: z
      .object({
        max_cost_usd: z.number().min(0.01).max(25.0),
        timeout_ms: z.number().int().min(1000).max(3_600_000),
        durability: z.enum(['async', 'exit', 'sync']),
      })
      .strict(),
    steps: z
      .array(
        z
          .object({
            step_id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
            name: z.string().min(1),
            capability: z.string().min(1),
            depends_on: z.array(z.string()),
            idempotency_key_template: z.string().min(3),
            human_gate: z
              .object({
                required: z.boolean(),
                risk_tier: RiskTierSchema,
                use_case: z.string().min(1),
              })
              .strict()
              .optional(),
            fallback_to_bounded_react: z.boolean().default(false),
            retry_policy: z
              .object({
                max_attempts: z.number().int().min(1).max(5),
                backoff_ms: z.number().int().min(100).max(60_000),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type SopSpec = z.infer<typeof SopSpecSchema>;

export const BoardActionSchema = z.enum([
  'quote_to_chat',
  'update_board_state',
  'kv_set',
  'kv_delete',
  'kv_clear',
  'propose_goal',
  'request_approval',
]);

export const BoardManifestSchema = z
  .object({
    schema_version: z.literal('1.0'),
    id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
    slug: z.string().regex(/^[a-z0-9-]{2,48}$/),
    title: z.string().min(1).max(48),
    icon: z.string().min(1).max(32),
    kind: z.enum(['html_app', 'gallery', 'collection', 'dashboard', 'note']),
    pinned_to_rail: z.boolean().default(true),
    entry_path: z.string().regex(/^library\/[a-zA-Z0-9._/-]+$/),
    data_bindings: z.array(
      z
        .object({
          key: z.string().min(1),
          source: z.enum(['goals', 'library', 'memories', 'runs', 'board_state']),
          readonly: z.boolean().default(true),
        })
        .strict(),
    ),
    allowed_actions: z.array(BoardActionSchema),
  })
  .strict();

export type BoardManifest = z.infer<typeof BoardManifestSchema>;

/**
 * Validated `BoardBridge` envelope crossing null-origin `<iframe sandbox="allow-scripts">`.
 */
export const BoardBridgeEnvelopeSchema = z
  .object({
    channel: z.literal('ailora-board-v1'),
    board_id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
    action: BoardActionSchema,
    request_id: z.string().min(1).max(80),
    payload: z.record(z.unknown()),
  })
  .strict();

export type BoardBridgeEnvelope = z.infer<typeof BoardBridgeEnvelopeSchema>;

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
        video_companion_enabled: z
          .boolean()
          .default(false)
          .describe(
            'Opt-in subtle muted loop video playback in Desk Portrait and Folio (falls back to crisp static poster when disabled, hidden, or prefers-reduced-motion).',
          ),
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
      .describe('Pinned MCP specification date version (e.g. 2025-11-25 or 2026-07-28).')
      .optional(),
    stateless: z
      .boolean()
      .default(true)
      .describe(
        'Enforce stateless per-request Streamable HTTP transport without session affinity.',
      ),
    auth_mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).default('surrogate_header'),
    oauth: z
      .object({
        resource_indicator: z
          .string()
          .url()
          .describe('RFC 8707 Resource Indicator binding tokens exclusively to this MCP endpoint.'),
        protected_resource_metadata_url: z
          .string()
          .url()
          .describe('RFC 9728 Protected Resource Metadata endpoint URL.')
          .optional(),
        scopes: z.array(z.string().min(1)),
        pkce_s256: z.literal(true).describe('OAuth 2.1 mandatory S256 PKCE code challenge.'),
      })
      .strict()
      .optional(),
    elicitation_policy: z
      .enum(['deny', 'approval_gated'])
      .default('approval_gated')
      .describe(
        'Server-initiated interactive elicitation is either denied or gated via Ailora approval/.',
      ),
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
            read_only_hint: z
              .boolean()
              .optional()
              .describe(
                'Advisory MCP annotation only; NEVER lowers Ailora approval/ policy risk_tier.',
              ),
            destructive_hint: z
              .boolean()
              .optional()
              .describe('Advisory MCP annotation only; NEVER bypasses Ailora approval/ gates.'),
          })
          .strict(),
      )
      .optional(),
    /** ADR-0062 plugin provenance and plugin-root-relative execution metadata. */
    plugin_name: z.string().min(1).max(64).optional(),
    component_key: z.string().min(1).max(120).optional(),
    plugin_version: z.string().min(1).max(64).optional(),
    server_key: z.string().min(1).max(120).optional(),
    plugin_stdio: z.boolean().optional(),
    cwd: z.string().min(1).max(1024).optional(),
    env: z.record(z.string().min(1).max(120), z.string().max(4096)).optional(),
    headers: z.record(z.string().min(1).max(120), z.string().max(4096)).optional(),
    legacy: z.boolean().optional(),
    legacy_server_id: z.string().min(1).max(120).optional(),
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
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .describe('Pinned SHA-256 digest of SKILL.md plus bundled scripts/references.'),
    allowed_tools: z
      .array(
        z
          .string()
          .min(2)
          .max(96)
          .regex(/^(?!\*$)[a-zA-Z0-9._:/()-]+$/),
      )
      .describe("Explicit least-privilege tool scopes; bare '*' wildcards are forbidden."),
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

export const APP_ICON_GLYPHS = [
  'book',
  'scroll',
  'pen',
  'feather',
  'spark',
  'calc',
  'chart',
  'calendar',
  'clock',
  'check',
  'compass',
  'map',
  'globe',
  'sun',
  'moon',
  'cloud',
  'coffee',
  'tea',
  'leaf',
  'flower',
  'mountain',
  'music',
  'headphones',
  'camera',
  'film',
  'palette',
  'wallet',
  'coin',
  'flame',
  'heart',
  'code',
  'terminal',
  'layers',
  'trophy',
  'bag',
  'bell',
  'shield',
  'key',
  'home',
  'lamp',
  'mail',
  'note',
  'puzzle',
  'cube',
  'flag',
  'gift',
  'boat',
  'star',
  // Kitchen & Food
  'pot',
  'pan',
  'bowl',
  'bread',
  'croissant',
  'cake',
  'icecream',
  'apple',
  'lemon',
  // Drinks & Home Living
  'water',
  'bottle',
  'wine',
  'teapot',
  'candle',
  'sofa',
  'bed',
  'bathtub',
  'window',
  // Plants, Animals & Nature
  'plant',
  'cactus',
  'pine',
  'bamboo',
  'mushroom',
  'cat',
  'paw',
  'bird',
  'fish',
  // Weather & Cosmos
  'umbrella',
  'raindrop',
  'snowflake',
  'rainbow',
  'wind',
  'thermometer',
  'lightning',
  'planet',
  'rocket',
  // Travel & Commute
  'plane',
  'train',
  'car',
  'bike',
  'bus',
  'luggage',
  'tent',
  'passport',
  'anchor',
  // Productivity & Desk
  'folder',
  'clipboard',
  'archive',
  'notebook',
  'diary',
  'bookmark',
  'paperclip',
  'pin',
  'tag',
  // Time, Search & Logic
  'timer',
  'hourglass',
  'alarm',
  'search',
  'filter',
  'scale',
  'magnet',
  'abacus',
  'ruler',
  // Tools, Craft & Build
  'wrench',
  'hammer',
  'scissors',
  'brush',
  'pencil',
  'eraser',
  'gear',
  'bolt',
  'tape',
  // Health & Wellness
  'med',
  'pill',
  'bandaid',
  'stethoscope',
  'dumbbell',
  'sneaker',
  'lotus',
  'mat',
  'sleepmask',
  // Finance & Commerce
  'receipt',
  'card',
  'bank',
  'piggy',
  'vault',
  'diamond',
  'percent',
  'briefcase',
  'cart',
  // Tech & Data
  'laptop',
  'phone',
  'tablet',
  'server',
  'database',
  'cpu',
  'wifi',
  'battery',
  'usb',
  // Audio, Media & Play
  'mic',
  'radio',
  'speaker',
  'piano',
  'guitar',
  'ticket',
  'gamepad',
  'dice',
  'chess',
  // Communication & Social
  'chat',
  'mailbox',
  'megaphone',
  'users',
  'handshake',
  'glasses',
  'crown',
  'medal',
  'balloon',
  // Fashion & Personal
  'shirt',
  'hat',
  'scarf',
  'boot',
  'wristwatch',
  'ring',
  'mirror',
  'comb',
  'perfume',
  // Study & Science
  'grad',
  'flask',
  'microscope',
  'telescope',
  'atom',
  'dna',
  'bookshelf',
  'dictionary',
  'newspaper',
  // Scenic & Calm Desk
  'lighthouse',
  'bridge',
  'torii',
  'castle',
  'windmill',
  'shell',
  'pebble',
  'inkpot',
  'lantern',
] as const;

export const APP_ICON_TONES = [
  'vermilion',
  'celadon',
  'ochre',
  'cobalt',
  'plum',
  'slate',
  'forest',
  'espresso',
] as const;

export const APP_ICON_FINISHES = ['gloss', 'matte', 'paper'] as const;

export const APP_ICON_ASSET_ID_REGEX = /^lib_[a-zA-Z0-9_-]{2,96}$/;

export type AppIconGlyph = (typeof APP_ICON_GLYPHS)[number];
export type AppIconTone = (typeof APP_ICON_TONES)[number];
export type AppIconFinish = (typeof APP_ICON_FINISHES)[number];

/**
 * Optional squircle identity for custom apps stored under `boards.config_json.app_icon`.
 * `asset_id` is a local library item id only (resolved through `/api/library/:id/raw`), never a
 * remote URL or raw SVG payload.
 */
export const AppIconSpecSchema = z
  .object({
    glyph: z.enum(APP_ICON_GLYPHS),
    tone: z.enum(APP_ICON_TONES),
    finish: z.enum(APP_ICON_FINISHES),
    asset_id: z.string().regex(APP_ICON_ASSET_ID_REGEX).optional(),
  })
  .strict();

export type AppIconSpec = z.infer<typeof AppIconSpecSchema>;

export const BoardActionSchema = z.enum([
  'quote_to_chat',
  'update_board_state',
  'kv_set',
  'kv_delete',
  'kv_clear',
  'propose_goal',
  'request_approval',
  'app_action',
  'report_height',
]);

export const BOARD_BRIDGE_MAX_REPORTED_HEIGHT = 24_000;

export const BoardManifestSchema = z
  .object({
    schema_version: z.literal('1.0'),
    id: z.string().regex(/^[a-z0-9_-]{2,48}$/),
    slug: z.string().regex(/^[a-z0-9-]{2,48}$/),
    title: z.string().min(1).max(48),
    icon: z.string().min(1).max(32),
    app_icon: AppIconSpecSchema.optional(),
    kind: z.literal('html_app'),
    pinned_to_rail: z.boolean().default(true),
    entry_path: z.string().regex(/^(?:library|bundles)\/[a-zA-Z0-9._/-]+$/),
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
  .strict()
  .superRefine((envelope, ctx) => {
    if (envelope.action === 'report_height') {
      const keys = Object.keys(envelope.payload);
      const height = envelope.payload['height'];
      if (
        keys.length !== 1 ||
        typeof height !== 'number' ||
        !Number.isFinite(height) ||
        !Number.isInteger(height) ||
        height < 0 ||
        height > BOARD_BRIDGE_MAX_REPORTED_HEIGHT
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['payload', 'height'],
          message: 'report_height payload must be exactly { height: integer 0..24000 }',
        });
      }
      return;
    }
    if (envelope.action !== 'app_action') return;
    const actionId = envelope.payload['action_id'];
    if (typeof actionId !== 'string' || !/^[a-z][a-z0-9_-]{1,47}$/.test(actionId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['payload', 'action_id'],
        message: 'app_action payload requires a declared action_id',
      });
    }
  });

export type BoardBridgeEnvelope = z.infer<typeof BoardBridgeEnvelopeSchema>;

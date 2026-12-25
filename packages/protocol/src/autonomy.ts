import { z } from 'zod';
import { BrowserStructuredEffectSchema } from './browser.js';

/**
 * Scoped autonomy ledger contracts (ADR-0083). Kinds are a closed capability ontology;
 * paths, recipients, origins, sources and package identities are user-chosen data, never
 * code allowlists.
 */
export const AUTONOMY_GRANT_KINDS = [
  'project',
  'email_recipient',
  'site',
  'read_source',
  'package_set',
  'mcp_tool',
] as const;
export const AutonomyGrantKindSchema = z.enum(AUTONOMY_GRANT_KINDS);
export type AutonomyGrantKind = z.infer<typeof AutonomyGrantKindSchema>;

export const AUTONOMY_GRANT_SOURCE_KINDS = [
  'routine_setup',
  'approval_remember',
  'legacy_migration',
] as const;
export const AutonomyGrantSourceKindSchema = z.enum(AUTONOMY_GRANT_SOURCE_KINDS);
export type AutonomyGrantSourceKind = z.infer<typeof AutonomyGrantSourceKindSchema>;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const WINDOWS_RESERVED_SEGMENT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Shared strict segment canonicalization for workspace-relative paths and artifacts. */
export function isCanonicalRelativeSegment(segment: string): boolean {
  if (
    !segment ||
    segment === '.' ||
    segment === '..' ||
    segment.includes(':') ||
    hasControlChars(segment) ||
    segment.endsWith('.') ||
    segment.endsWith(' ')
  ) {
    return false;
  }
  const base = (segment.split('.')[0] ?? '').replace(/ +$/g, '');
  return !WINDOWS_RESERVED_SEGMENT_RE.test(base);
}

/**
 * ADR-0084: strict canonical workspace-relative path used by runner permission context,
 * project grants and Goal workspace subpaths. Rejects absolute/drive paths, backslashes,
 * control chars, wildcards, empty/`.`/`..` segments, Windows alternate streams, trailing
 * dots/spaces and reserved Windows device names.
 */
export function isCanonicalWorkspaceRelativePath(raw: string, maxLength = 400): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > maxLength) return false;
  if (raw.includes('\\') || raw.startsWith('/') || raw.endsWith('/') || hasControlChars(raw)) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(raw) || raw.includes('*') || raw.includes('?')) return false;
  return raw.split('/').every(isCanonicalRelativeSegment);
}

function isCleanRelativePath(value: string): boolean {
  if (!value) return true;
  return isCanonicalWorkspaceRelativePath(value, 400);
}

/**
 * ADR-0084: runner-reported workspace roots are canonical absolute paths (POSIX absolute,
 * Windows drive absolute or UNC share), with no control/wildcard characters, trailing
 * separators, empty segments, or `.`/`..` traversal segments.
 */
export function isCanonicalRunnerWorkspacePath(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value || value.length > 1000 || value !== raw) return false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || ch === '*' || ch === '?') return false;
  }
  const drive = /^[A-Za-z]:[\\/]/.test(value);
  const unc = /^\\\\[^\\/]+\\[^\\/]+/.test(value);
  const posix = value.startsWith('/') && !value.startsWith('//');
  if (!posix && !drive && !unc) return false;
  const hasBackslash = value.includes('\\');
  const hasSlash = value.includes('/');
  if (hasBackslash && hasSlash) return false;
  if (posix && hasBackslash) return false;
  if (value.length > 1 && /[\\/]$/.test(value)) return false;
  if (posix && value === '/') return false;
  if (drive && (value.length < 4 || value[2] === value[3])) return false;
  const body = drive ? value.slice(3) : posix ? value.slice(1) : value.slice(2);
  if (!body || body.includes(':')) return false;
  const segments = body.split(/[\\/]/);
  if (segments.length === 0) return false;
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export const GoalWorkspaceTargetSchema = z
  .object({
    target_kind: z.literal('goal_workspace'),
    goal_id: z.string().min(1).max(128),
    base_rel_path: z.string().max(400).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.base_rel_path !== undefined && !isCleanRelativePath(value.base_rel_path)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['base_rel_path'],
        message: 'base_rel_path must be a clean workspace-relative path',
      });
    }
  });

export const RunnerWorkspaceTargetSchema = z
  .object({
    target_kind: z.literal('runner_workspace'),
    runner_device_id: z.string().min(1).max(128),
    workspace_path: z.string().min(1).max(1000),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!isCanonicalRunnerWorkspacePath(value.workspace_path)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workspace_path'],
        message: 'workspace_path must be a canonical absolute directory path',
      });
    }
  });

export const ProjectScopeSchema = z.union([GoalWorkspaceTargetSchema, RunnerWorkspaceTargetSchema]);
export type ProjectScope = z.infer<typeof ProjectScopeSchema>;

export const EmailRecipientScopeSchema = z
  .object({
    connector: z.literal('email'),
    account_id: z.string().min(1).max(128),
    recipients: z
      .array(
        z
          .string()
          .min(3)
          .max(254)
          .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, 'recipient must be a plain email address'),
      )
      .min(1)
      .max(50),
  })
  .strict()
  .superRefine((value, ctx) => {
    const normalized = value.recipients.map((recipient) => recipient.toLowerCase());
    if (new Set(normalized).size !== normalized.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recipients'],
        message: 'recipients must be unique',
      });
    }
    if (value.recipients.some((recipient) => /[*?]/.test(recipient))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['recipients'],
        message: 'recipient wildcards are not allowed',
      });
    }
  });

export const SiteScopeSchema = z
  .object({
    connector: z.literal('browser'),
    origin: z.string().min(1).max(300),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.origin.includes('*') || /\s/.test(value.origin)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['origin'],
        message: 'origin must be exact without wildcards',
      });
      return;
    }
    try {
      const parsed = new URL(value.origin);
      if (
        (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
        parsed.origin !== value.origin.replace(/\/$/, '')
      ) {
        throw new Error('not an origin');
      }
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['origin'],
        message: 'origin must be an exact http(s) origin',
      });
    }
  });

export const READS_DESTINATION_MAX = 256;

export const ReadSourceScopeSchema = z
  .object({
    connector: z.enum(['http', 'web', 'mcp']),
    destinations: z.array(z.string().min(1).max(READS_DESTINATION_MAX)).min(1).max(50),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.destinations.some(
        (destination) =>
          destination.includes('*') || /\s/.test(destination) || hasControlChars(destination),
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['destinations'],
        message: 'destinations must be exact without wildcards or whitespace',
      });
    }
  });

export const PackageIdentitySchema = z
  .string()
  .regex(
    /^package:[a-z0-9.+-]+:[A-Za-z0-9._-]+@[0-9a-f]{16,64}$/,
    'expected a deterministic package:<manager>:<name>@<digest> identity',
  );

export const PackageSetScopeSchema = z
  .object({
    project_key: z.string().max(256),
    package_identity: PackageIdentitySchema,
  })
  .strict();

export const McpToolScopeSchema = z
  .object({
    connector: z.literal('mcp'),
    server_id: z.string().regex(/^[a-z0-9_-]{2,64}$/, 'server_id must be a valid MCP server id'),
    tool_name: z
      .string()
      .min(1)
      .max(160)
      .refine(
        (value) => !value.includes('*') && !/\s/.test(value) && !hasControlChars(value),
        'tool_name must be exact without wildcards or whitespace',
      ),
  })
  .strict();
export type McpToolScope = z.infer<typeof McpToolScopeSchema>;

export const ProjectConstraintsSchema = z
  .object({
    task_id: z.string().min(1).max(128).optional(),
    routine_id: z.string().min(1).max(128).optional(),
    allowed_subpaths: z.array(z.string().max(400)).max(32).optional(),
    /** Optional dependency-set baseline captured when the handover was created. */
    package_identity: PackageIdentitySchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.allowed_subpaths?.some(
        (path) =>
          path.trim() !== path || (path.length > 0 && !isCleanRelativePath(path)) || path === '',
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowed_subpaths'],
        message: 'allowed_subpaths must be clean relative paths',
      });
    }
  });

export const EmailRecipientConstraintsSchema = z
  .object({
    task_id: z.string().min(1).max(128).optional(),
    routine_id: z.string().min(1).max(128).optional(),
    allow_attachments: z.literal(false).optional(),
    allow_cc_bcc_expansion: z.literal(false).optional(),
    subject_max_bytes: z.number().int().min(1).max(100_000).optional(),
    max_body_bytes: z.number().int().min(1).max(10_000_000).optional(),
  })
  .strict();

export const SiteConstraintsSchema = z
  .object({
    run_id: z.string().min(1).max(128).optional(),
    task_id: z.string().min(1).max(128).optional(),
    routine_id: z.string().min(1).max(128).optional(),
    /** Legacy migrated browser_session_grants action class; new grants do not set this. */
    legacy_action_class: z.enum(['click', 'type']).optional(),
    /**
     * Explicit task/routine-scoped permission for structured external-change browser effects
     * (form submission, upload, download, non-safe HTTP methods). Absent = read-only browsing.
     */
    allow_external_change: z.literal(true).optional(),
  })
  .strict();

export const ReadSourceConstraintsSchema = z
  .object({
    routine_id: z.string().min(1).max(128).optional(),
    task_id: z.string().min(1).max(128).optional(),
  })
  .strict();

export const PackageSetConstraintsSchema = z.object({}).strict();

export const McpToolConstraintsSchema = z
  .object({
    run_id: z.string().min(1).max(128).optional(),
    task_id: z.string().min(1).max(128).optional(),
    routine_id: z.string().min(1).max(128).optional(),
  })
  .strict();
export type McpToolConstraints = z.infer<typeof McpToolConstraintsSchema>;

export const ProjectGrantSpecSchema = z
  .object({
    kind: z.literal('project'),
    scope: ProjectScopeSchema,
    constraints: ProjectConstraintsSchema.default({}),
  })
  .strict();
export const EmailRecipientGrantSpecSchema = z
  .object({
    kind: z.literal('email_recipient'),
    scope: EmailRecipientScopeSchema,
    constraints: EmailRecipientConstraintsSchema.default({}),
  })
  .strict();
export const SiteGrantSpecSchema = z
  .object({
    kind: z.literal('site'),
    scope: SiteScopeSchema,
    constraints: SiteConstraintsSchema.default({}),
  })
  .strict();
export const ReadSourceGrantSpecSchema = z
  .object({
    kind: z.literal('read_source'),
    scope: ReadSourceScopeSchema,
    constraints: ReadSourceConstraintsSchema.default({}),
  })
  .strict();
export const PackageSetGrantSpecSchema = z
  .object({
    kind: z.literal('package_set'),
    scope: PackageSetScopeSchema,
    constraints: PackageSetConstraintsSchema.default({}),
  })
  .strict();
export const McpToolGrantSpecSchema = z
  .object({
    kind: z.literal('mcp_tool'),
    scope: McpToolScopeSchema,
    constraints: McpToolConstraintsSchema.default({}),
  })
  .strict();

export const AutonomyGrantSpecSchema = z.discriminatedUnion('kind', [
  ProjectGrantSpecSchema,
  EmailRecipientGrantSpecSchema,
  SiteGrantSpecSchema,
  ReadSourceGrantSpecSchema,
  PackageSetGrantSpecSchema,
  McpToolGrantSpecSchema,
]);
export type AutonomyGrantSpec = z.infer<typeof AutonomyGrantSpecSchema>;

const AutonomyScopeSchema = z.union([
  ProjectScopeSchema,
  EmailRecipientScopeSchema,
  SiteScopeSchema,
  ReadSourceScopeSchema,
  PackageSetScopeSchema,
  McpToolScopeSchema,
]);

const AutonomyConstraintsSchema = z.union([
  ProjectConstraintsSchema,
  EmailRecipientConstraintsSchema,
  SiteConstraintsSchema,
  ReadSourceConstraintsSchema,
  PackageSetConstraintsSchema,
  McpToolConstraintsSchema,
]);

export const AutonomyGrantSchema = z
  .object({
    id: z.string().min(1).max(128),
    kind: AutonomyGrantKindSchema,
    scope: AutonomyScopeSchema,
    constraints: AutonomyConstraintsSchema,
    source_kind: AutonomyGrantSourceKindSchema,
    source_ref: z.string().min(1).max(180).nullable(),
    created_by_device_id: z.string().min(1).max(128).nullable(),
    created_at: z.string().datetime({ offset: true }),
    expires_at: z.string().datetime({ offset: true }).nullable(),
    max_actions: z.number().int().positive().nullable(),
    used_count: z.number().int().nonnegative(),
    last_used_at: z.string().datetime({ offset: true }).nullable(),
    revoked_at: z.string().datetime({ offset: true }).nullable(),
    revoked_by_device_id: z.string().min(1).max(128).nullable(),
  })
  .strict();
export type AutonomyGrant = z.infer<typeof AutonomyGrantSchema>;

export const AutonomyOfferSchema = z
  .object({
    offer_id: z.string().min(8).max(128),
    kind: AutonomyGrantKindSchema,
    title_zh: z.string().min(1).max(160),
    title_en: z.string().min(1).max(200),
    description_zh: z.string().min(1).max(600),
    description_en: z.string().min(1).max(800),
    details_zh: z.array(z.string().min(1).max(300)).max(8).default([]),
    details_en: z.array(z.string().min(1).max(400)).max(8).default([]),
    risk_note_zh: z.string().max(400).optional(),
    risk_note_en: z.string().max(500).optional(),
    grant: AutonomyGrantSpecSchema,
    expires_at: z.string().datetime({ offset: true }).nullable(),
    max_actions: z.number().int().positive().nullable(),
  })
  .strict();
export type AutonomyOffer = z.infer<typeof AutonomyOfferSchema>;

/**
 * Safe structured detail attached to approval requests/cards (no raw email bodies or
 * credentials). Server-side offer generation and plain-language cards read this data only.
 */
export const ApprovalActionDetailSchema = z
  .object({
    goal_id: z.string().min(1).max(128).optional(),
    relative_path: z.string().max(400).optional(),
    required_paths: z.array(z.string().max(400)).max(64).optional(),
    package_identity: z.string().max(400).optional(),
    package_resolved: z.boolean().optional(),
    project_key: z.string().max(256).optional(),
    recipients: z.array(z.string().min(3).max(254)).max(150).optional(),
    to: z.array(z.string().min(3).max(254)).max(50).optional(),
    cc: z.array(z.string().min(3).max(254)).max(50).optional(),
    bcc: z.array(z.string().min(3).max(254)).max(50).optional(),
    account_id: z.string().min(1).max(128).optional(),
    attachments: z.boolean().optional(),
    subject: z.string().max(500).optional(),
    body_bytes: z.number().int().nonnegative().optional(),
    body_source: z.string().max(120).optional(),
    external_recipients: z.array(z.string().min(3).max(254)).max(150).optional(),
    origin: z.string().max(300).optional(),
    action_class: z.enum(['click', 'type']).optional(),
    action: z.enum(['click', 'type']).optional(),
    effects: z.array(BrowserStructuredEffectSchema).max(8).optional(),
    destinations: z.array(z.string().max(256)).max(50).optional(),
    runner_device_id: z.string().max(128).optional(),
    runner_profile_id: z.string().min(1).max(120).optional(),
    runner_dispatch_id: z.string().min(1).max(128).optional(),
    runner_permission_request_id: z.string().min(1).max(256).optional(),
    workspace_path: z.string().max(1000).optional(),
    allow_default_read: z.boolean().optional(),
    mcp_server_id: z.string().min(1).max(120).optional(),
    mcp_server_name: z.string().min(1).max(160).optional(),
    mcp_tool_name: z.string().min(1).max(160).optional(),
  })
  .strict();
export type ApprovalActionDetail = z.infer<typeof ApprovalActionDetailSchema>;

export const ApprovalContextSchema = z
  .object({
    schema_version: z.literal(1).default(1),
    autonomy_offers: z.array(AutonomyOfferSchema).max(4).default([]),
    action_context: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type ApprovalContext = z.infer<typeof ApprovalContextSchema>;

export const AutonomyGrantViewSchema = z
  .object({
    id: z.string().min(1).max(128),
    kind: AutonomyGrantKindSchema,
    title_zh: z.string().min(1).max(240),
    title_en: z.string().min(1).max(280),
    detail_zh: z.string().max(600),
    detail_en: z.string().max(700),
    scope: AutonomyScopeSchema,
    constraints: AutonomyConstraintsSchema,
    expires_at: z.string().datetime({ offset: true }).nullable(),
    max_actions: z.number().int().positive().nullable(),
    used_count: z.number().int().nonnegative(),
    remaining_actions: z.number().int().nonnegative().nullable(),
    routine_id: z.string().min(1).max(128).nullable(),
    task_id: z.string().min(1).max(128).nullable(),
    run_id: z.string().min(1).max(128).nullable(),
    created_at: z.string().datetime({ offset: true }),
    last_used_at: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();
export type AutonomyGrantView = z.infer<typeof AutonomyGrantViewSchema>;

export const PermissionActivityViewSchema = z
  .object({
    id: z.string().min(1).max(160),
    event_kind: z.enum(['auto', 'asked', 'granted']),
    summary_zh: z.string().min(1).max(300),
    summary_en: z.string().min(1).max(400),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type PermissionActivityView = z.infer<typeof PermissionActivityViewSchema>;

export function isAutonomyGrantKind(value: string): value is AutonomyGrantKind {
  return (AUTONOMY_GRANT_KINDS as readonly string[]).includes(value);
}

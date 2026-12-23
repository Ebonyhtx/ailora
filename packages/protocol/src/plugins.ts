import { z } from 'zod';
import { CredentialHandleSchema, RiskTierSchema } from './runs.js';

export const PLUGIN_CONSECUTIVE_FAILURE_QUARANTINE_THRESHOLD = 3;

export const AGENT_PLUGIN_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const AGENT_PLUGIN_MCP_SCHEMA_URL =
  'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

/** Agent Plugins 1.0.0 plugin name: 1–64 chars, a-z0-9-., alnum ends, no `--` / `..`. */
export const PLUGIN_NAME_PATTERN =
  /^(?=.{1,64}$)(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

/**
 * JSON-Schema-safe shape for model-facing tool schemas. Several OpenAI-compatible inference
 * servers compile tool-schema `pattern` values into regex grammars that reject lookaheads, so
 * the `--` / `..` exclusion stays in a runtime refinement while the wire pattern stays plain.
 */
const PLUGIN_NAME_WIRE_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;

const PLUGIN_NAME_ERROR_MESSAGE =
  'Plugin name must be 1-64 lowercase letters/digits/-/. with alphanumeric ends and no -- or ..';

export const PluginNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(PLUGIN_NAME_WIRE_PATTERN, PLUGIN_NAME_ERROR_MESSAGE)
  .refine(
    (value) => !PLUGIN_NAME_WIRE_PATTERN.test(value) || PLUGIN_NAME_PATTERN.test(value),
    PLUGIN_NAME_ERROR_MESSAGE,
  );

export const AgentPluginManifestSchema = z
  .object({
    $schema: z.literal(AGENT_PLUGIN_SCHEMA_URL),
    name: PluginNameSchema,
    version: z.string().min(1).max(64).optional(),
    description: z.string().max(4000).optional(),
    displayName: z.string().min(1).max(120).optional(),
    author: z
      .union([
        z.string().min(1).max(200),
        z
          .object({
            name: z.string().min(1).max(120),
            email: z.string().email().max(200).optional(),
            url: z.string().url().max(500).optional(),
          })
          .strict(),
      ])
      .optional(),
    homepage: z.string().url().max(500).optional(),
    repository: z.string().max(500).optional(),
    license: z.string().max(120).optional(),
    keywords: z.array(z.string().min(1).max(64)).max(32).optional(),
    assets: z.array(z.string().min(1).max(500)).max(64).optional(),
    extensions: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export type AgentPluginManifest = z.infer<typeof AgentPluginManifestSchema>;

export const AgentPluginManifestKnownKeys: ReadonlySet<string> = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'displayName',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'assets',
  'extensions',
]);

function looksLikePlaintextSecret(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('cred://')) return false;
  if (
    /^(?:Bearer\s+\S|Basic\s+\S|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]+)/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  return false;
}

const SensitiveHeaderNamePattern =
  /^(?:authorization|cookie|proxy-authorization|x-api-key|api-key|apikey|access-token|token)$/i;
const SensitiveEnvNamePattern = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|AUTH)/i;

function isSafeHeaderValue(key: string, value: string): boolean {
  if (value.includes('\r') || value.includes('\n')) return false;
  if (SensitiveHeaderNamePattern.test(key)) {
    return value.trim().startsWith('cred://');
  }
  return !looksLikePlaintextSecret(value);
}

function isSafeEnvValue(key: string, value: string): boolean {
  if (value.includes('\0')) return false;
  if (SensitiveEnvNamePattern.test(key)) {
    return value.trim().startsWith('cred://');
  }
  return !looksLikePlaintextSecret(value);
}

/**
 * MCP server entry inside a plugin `mcp.json`. Supports stdio (mapped to sandbox-broker)
 * and Streamable HTTP. Credentials never appear in plaintext: only `cred://` handles or OAuth.
 */
export const PluginMcpServerConfigSchema = z
  .object({
    type: z.enum(['stdio', 'streamable-http', 'streamable_http', 'http', 'sse']).optional(),
    transport: z.enum(['stdio', 'streamable-http', 'streamable_http', 'http', 'sse']).optional(),
    command: z.string().min(1).max(1024).optional(),
    args: z.array(z.string().max(4096)).max(64).optional(),
    env: z
      .record(z.string().min(1).max(120), z.string().max(4096))
      .optional()
      .refine(
        (env) => !env || Object.entries(env).every(([key, value]) => isSafeEnvValue(key, value)),
        { message: 'MCP env may contain only non-secret values or cred:// credential handles' },
      ),
    cwd: z.string().min(1).max(1024).optional(),
    url: z.string().min(1).max(2048).optional(),
    headers: z
      .record(z.string().min(1).max(120), z.string().max(4096))
      .optional()
      .refine(
        (headers) =>
          !headers ||
          Object.entries(headers).every(([key, value]) => isSafeHeaderValue(key, value)),
        { message: 'MCP headers may contain only non-secret values or cred:// credential handles' },
      ),
    credential_handles: z.array(CredentialHandleSchema).max(8).optional(),
    auth_mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).optional(),
    oauth: z
      .object({
        resource_indicator: z.string().url(),
        protected_resource_metadata_url: z.string().url().optional(),
        scopes: z.array(z.string().min(1).max(120)).max(32),
        pkce_s256: z.literal(true),
      })
      .strict()
      .optional(),
    allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
    default_risk_tier: RiskTierSchema.optional(),
    enabled: z.boolean().optional(),
    elicitation_policy: z.enum(['deny', 'approval_gated']).optional(),
    protocol_version: z
      .string()
      .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
      .optional(),
    stateless: z.boolean().optional(),
    description: z.string().max(400).optional(),
    disabled: z.boolean().optional(),
  })
  .strict();

export type PluginMcpServerConfig = z.infer<typeof PluginMcpServerConfigSchema>;

export const AgentPluginMcpFileSchema = z
  .object({
    $schema: z.string().min(1).max(500).optional(),
    mcpServers: z.record(z.string().min(1).max(64), PluginMcpServerConfigSchema),
  })
  .strict();

export type AgentPluginMcpFile = z.infer<typeof AgentPluginMcpFileSchema>;

export const PluginSourceTypeSchema = z.enum([
  'builtin',
  'url',
  'upload',
  'directory',
  'conversation',
  'legacy-mcp',
  'legacy-skill',
  'legacy',
]);
export type PluginSourceType = z.infer<typeof PluginSourceTypeSchema>;

export const PluginStatusSchema = z.enum([
  'ready',
  'needs_approval',
  'disabled',
  'invalid',
  'unsupported',
  'quarantined',
  'unavailable',
  'error',
]);
export type PluginStatus = z.infer<typeof PluginStatusSchema>;

export const PluginComponentTypeSchema = z.enum(['skill', 'mcp', 'unsupported']);
export type PluginComponentType = z.infer<typeof PluginComponentTypeSchema>;

export const PluginComponentStatusSchema = z.enum([
  'ready',
  'needs_approval',
  'disabled',
  'invalid',
  'unsupported',
  'quarantined',
  'unavailable',
]);
export type PluginComponentStatus = z.infer<typeof PluginComponentStatusSchema>;

export const PluginApprovalStateSchema = z.enum(['not_required', 'pending', 'approved', 'revoked']);
export type PluginApprovalState = z.infer<typeof PluginApprovalStateSchema>;

export const PluginComponentRecordSchema = z
  .object({
    plugin_name: PluginNameSchema,
    component_type: PluginComponentTypeSchema,
    component_key: z.string().min(1).max(120),
    source_path: z.string().min(1).max(500),
    display_name: z.string().min(1).max(160),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    enabled: z.boolean(),
    status: PluginComponentStatusSchema,
    config: z.record(z.unknown()),
    allowed_tools: z.array(z.string()).default([]),
    egress_domains: z.array(z.string()).default([]),
    vetting_status: z.enum(['verified', 'untrusted_quarantined']).nullable().optional(),
    quarantine_reason: z.string().nullable().optional(),
    approval_state: PluginApprovalStateSchema,
    approved_digest: z.string().nullable().optional(),
    approval_id: z.string().nullable().optional(),
    approved_at: z.string().nullable().optional(),
    previous_approved_digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    previous_approved_at: z.string().nullable().optional(),
    trial_status: z.enum(['pending', 'passed', 'failed', 'unavailable']).nullable().optional(),
    trial_result: z.record(z.unknown()).optional(),
    consecutive_failures: z.number().int().nonnegative().default(0),
    rollback_available: z.boolean().optional(),
    error: z.record(z.unknown()).nullable().optional(),
    usage_count: z.number().int().nonnegative().default(0),
    success_count: z.number().int().nonnegative().default(0),
    failure_count: z.number().int().nonnegative().default(0),
    score: z.number().default(1),
    last_used_at: z.string().nullable().optional(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type PluginComponentRecord = z.infer<typeof PluginComponentRecordSchema>;

export const PluginRecordSchema = z
  .object({
    name: PluginNameSchema,
    display_name: z.string().min(1).max(160),
    description: z.string().max(4000),
    version: z.string().min(1).max(64),
    source_type: PluginSourceTypeSchema,
    source_ref: z.string().nullable().optional(),
    archive_sha256: z.string().nullable().optional(),
    manifest_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    enabled: z.boolean(),
    status: PluginStatusSchema,
    error: z.record(z.unknown()).nullable().optional(),
    installed_at: z.string(),
    updated_at: z.string(),
    built_in: z.boolean().optional(),
    components: z.array(PluginComponentRecordSchema).optional(),
  })
  .strict();
export type PluginRecord = z.infer<typeof PluginRecordSchema>;

export const PluginDetailSchema = PluginRecordSchema.extend({
  components: z.array(PluginComponentRecordSchema),
}).strict();
export type PluginDetail = z.infer<typeof PluginDetailSchema>;

export const PluginImportRequestSchema = z
  .object({
    source: z.enum(['url', 'upload', 'directory']),
    url: z.string().url().max(2048).optional(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    filename: z.string().min(1).max(255).optional(),
    archive_base64: z.string().min(1).optional(),
    directory_path: z.string().min(1).max(2048).optional(),
  })
  .strict();
export type PluginImportRequest = z.infer<typeof PluginImportRequestSchema>;

export const PluginConfirmRequestSchema = z
  .object({
    ticket_id: z.string().min(1).max(128),
    decision: z.enum(['confirm', 'cancel']).default('confirm'),
  })
  .strict();

export const PluginComponentPatchSchema = z
  .object({
    elicitation_policy: z.enum(['deny', 'approval_gated']).optional(),
    default_risk_tier: RiskTierSchema.optional(),
  })
  .strict();

export const PluginComponentActionSchema = z.enum([
  'approve',
  'revoke',
  'enable',
  'disable',
  'rollback',
  'restore',
]);
export type PluginComponentAction = z.infer<typeof PluginComponentActionSchema>;

export const PluginDryRunSampleSchema = z
  .object({
    id: z.string().min(1).max(64),
    input: z.string().min(1).max(2000),
    expected: z.string().max(1000).optional(),
  })
  .strict();
export type PluginDryRunSample = z.infer<typeof PluginDryRunSampleSchema>;

export const PluginDryRunRequestSchema = z
  .object({
    samples: z.array(PluginDryRunSampleSchema).min(1).max(3),
    max_cost_usd: z.number().positive().finite().max(100).optional(),
  })
  .strict();
export type PluginDryRunRequest = z.infer<typeof PluginDryRunRequestSchema>;

export const PluginAuditResultSchema = z
  .object({
    ok: z.boolean(),
    plugins: z.number().int().nonnegative(),
    components: z.number().int().nonnegative(),
    quarantined: z.array(z.string()),
    invalid: z.array(z.string()),
    unavailable: z.array(z.string()),
  })
  .strict();
export type PluginAuditResult = z.infer<typeof PluginAuditResultSchema>;

/** Conversation-created skill draft (ADR-0062 §2.8): defaults minimal read-only, rejects `*`. */
export const PluginConversationSkillDraftSchema = z
  .object({
    slug: z.string().min(2).max(48),
    name: z.string().min(1).max(80),
    description: z.string().min(1).max(300),
    instructions_md: z.string().min(1).max(100000),
    allowed_tools: z.array(z.string().min(2).max(80)).min(1).max(32).optional(),
    egress_domains: z.array(z.string().min(1).max(253)).max(16).optional(),
  })
  .strict();
export type PluginConversationSkillDraft = z.infer<typeof PluginConversationSkillDraftSchema>;

export const PluginInstallSourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('url'),
      url: z
        .string()
        .url()
        .max(2048)
        .refine((value) => value.startsWith('https://'), 'Plugin URL must use HTTPS'),
      sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/, 'URL install requires a pinned lowercase sha256 digest'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('conversation'),
      draft: PluginConversationSkillDraftSchema,
    })
    .strict(),
]);
export type PluginInstallSource = z.infer<typeof PluginInstallSourceSchema>;

export const ManagePluginActionSchema = z.enum([
  'list',
  'inspect',
  'request_install',
  'set_enabled',
  'remove',
  'request_component_approval',
  'revoke_component_approval',
  'audit',
]);
export type ManagePluginAction = z.infer<typeof ManagePluginActionSchema>;

export const ManagePluginInputSchema = z
  .object({
    action: ManagePluginActionSchema,
    plugin_name: PluginNameSchema.optional(),
    component_type: z.enum(['skill', 'mcp']).optional(),
    component_key: z.string().min(1).max(120).optional(),
    enabled: z.boolean().optional(),
    source: PluginInstallSourceSchema.optional(),
  })
  .strict();
export type ManagePluginInput = z.infer<typeof ManagePluginInputSchema>;

export const PluginCardDecideSchema = z
  .object({
    decision: z.enum(['confirm', 'cancel']),
  })
  .strict();
export type PluginCardDecide = z.infer<typeof PluginCardDecideSchema>;

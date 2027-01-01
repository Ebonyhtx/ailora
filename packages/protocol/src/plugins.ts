import { z } from 'zod';
import { CredentialHandleSchema, RiskTierSchema } from './runs.js';
import { isValidEgressDomain, MAX_SKILL_EGRESS_DOMAINS } from './skill-vetting.js';

export const PLUGIN_CONSECUTIVE_FAILURE_QUARANTINE_THRESHOLD = 3;

export const AGENT_PLUGIN_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const AGENT_PLUGIN_MCP_SCHEMA_URL =
  'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

/** ADR-0124 WS2: Standard manifest relative path and sandbox env var for `.claude-plugin` packages. */
export const CLAUDE_PLUGIN_MANIFEST_REL_PATH = '.claude-plugin/plugin.json' as const;
export const CLAUDE_PLUGIN_ROOT_ENV_VAR = 'CLAUDE_PLUGIN_ROOT' as const;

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

export function isSafeMcpHeaderValue(key: string, value: string): boolean {
  if (value.includes('\r') || value.includes('\n')) return false;
  if (SensitiveHeaderNamePattern.test(key)) {
    return value.trim().startsWith('cred://');
  }
  return !looksLikePlaintextSecret(value);
}

export function isSafeMcpEnvValue(key: string, value: string): boolean {
  if (value.includes('\0')) return false;
  if (SensitiveEnvNamePattern.test(key)) {
    return value.trim().startsWith('cred://');
  }
  return !looksLikePlaintextSecret(value);
}

/**
 * MCP server entry inside a plugin `mcp.json`. Supports stdio, Streamable HTTP, and SSE.
 * Credentials never appear in plaintext: only `cred://` handles or OAuth.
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
        (env) => !env || Object.entries(env).every(([key, value]) => isSafeMcpEnvValue(key, value)),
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
          Object.entries(headers).every(([key, value]) => isSafeMcpHeaderValue(key, value)),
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

export const PluginPackageFormatSchema = z.enum([
  'agent_plugin_v1',
  'agentskills_dir_v1',
  'claude_plugin_v1',
]);
export type PluginPackageFormat = z.infer<typeof PluginPackageFormatSchema>;

/**
 * ADR-0124 WS2: Standard 2026 `.claude-plugin/plugin.json` manifest contract unifying
 * `skills/<name>/SKILL.md`, `.mcp.json`, `agents/`, and `hooks/` inside one plugin package.
 * Unknown community metadata keys are preserved via `.passthrough()`.
 */
export const ClaudePluginManifestSchema = z
  .object({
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
    skills: z
      .union([z.string().min(1).max(500), z.array(z.string().min(1).max(500)).max(64)])
      .optional(),
    agents: z
      .union([z.string().min(1).max(500), z.array(z.string().min(1).max(500)).max(64)])
      .optional(),
    hooks: z
      .union([
        z.string().min(1).max(500),
        z.array(z.string().min(1).max(500)).max(32),
        z.record(z.string(), z.unknown()),
      ])
      .optional(),
    mcpServers: z
      .union([
        z.string().min(1).max(500),
        z.array(z.string().min(1).max(500)).max(32),
        z.record(z.string().min(1).max(64), PluginMcpServerConfigSchema),
      ])
      .optional(),
  })
  .passthrough();
export type ClaudePluginManifest = z.infer<typeof ClaudePluginManifestSchema>;

/**
 * ADR-0124 WS2: Fail-closed security isolation state for plugin `hooks/`.
 * Host shell commands in third-party plugin hooks are NEVER executed on the host and NEVER
 * silently dropped: they are recorded as `host_command_disabled` with an explicit notice
 * shown in approval cards and plugin detail views.
 */
export const PluginHookIsolationStatusSchema = z.enum([
  'declarative_allowed',
  'host_command_disabled',
  'unsupported_disabled',
]);
export type PluginHookIsolationStatus = z.infer<typeof PluginHookIsolationStatusSchema>;

export const PluginHookIsolationNoticeSchema = z
  .object({
    hook_key: z.string().min(1).max(120),
    event: z.string().min(1).max(80).optional(),
    status: PluginHookIsolationStatusSchema,
    host_command_disabled: z.boolean(),
    isolation_notice: z.string().min(1).max(500),
  })
  .strict();
export type PluginHookIsolationNotice = z.infer<typeof PluginHookIsolationNoticeSchema>;

/**
 * ADR-0124 WS2: Structured static permission suggestion surfaced on the single out-of-band
 * plugin confirmation card (scripts -> `sandbox_shell`, explicit non-wildcard hostnames ->
 * `egress_domains`). Never auto-granted by the model.
 */
export const PluginSuggestedPermissionsSchema = z
  .object({
    sandbox_shell: z.boolean().default(false),
    egress_domains: z
      .array(
        z
          .string()
          .min(3)
          .max(253)
          .refine(
            (domain) => isValidEgressDomain(domain),
            'Suggested egress domains must be explicit non-wildcard hostnames',
          ),
      )
      .max(MAX_SKILL_EGRESS_DOMAINS)
      .default([]),
    reasons: z.array(z.string().min(1).max(240)).max(24).default([]),
  })
  .strict();
export type PluginSuggestedPermissions = z.infer<typeof PluginSuggestedPermissionsSchema>;

/**
 * Open-standard `agentskills.io` `SKILL.md` YAML frontmatter contract (ADR-0122).
 * Structural safety (directory-tree SHA-256, non-wildcard allowed tools, explicit egress domains)
 * is enforced by the host vetting pipeline on top of this schema.
 */
export const AgentSkillFrontmatterSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(1024),
    license: z.string().trim().min(1).max(120).optional(),
    compatibility: z.string().trim().min(1).max(500).optional(),
    metadata: z.record(z.string().min(1).max(80), z.string().max(500)).optional(),
    'allowed-tools': z
      .union([z.string().trim().min(1).max(2000), z.array(z.string().min(1).max(80)).max(64)])
      .optional(),
    allowed_tools: z.array(z.string().min(1).max(80)).max(64).optional(),
    'egress-domains': z.array(z.string().min(1).max(253)).max(32).optional(),
    egress_domains: z.array(z.string().min(1).max(253)).max(32).optional(),
  })
  .passthrough();
export type AgentSkillFrontmatter = z.infer<typeof AgentSkillFrontmatterSchema>;

export const PluginSourceTypeSchema = z.enum([
  'builtin',
  'url',
  'upload',
  'directory',
  'git',
  'conversation',
  'direct_mcp',
  'legacy-mcp',
  'legacy-skill',
  'legacy',
]);
export type PluginSourceType = z.infer<typeof PluginSourceTypeSchema>;

export const DirectMcpTransportSchema = z.enum([
  'stdio',
  'stdio_sandbox',
  'streamable_http',
  'sse',
]);
export type DirectMcpTransport = z.infer<typeof DirectMcpTransportSchema>;

export const DirectMcpToolOverrideSchema = z
  .object({
    risk_tier: RiskTierSchema,
    disabled: z.boolean().default(false),
  })
  .strict();
export type DirectMcpToolOverride = z.infer<typeof DirectMcpToolOverrideSchema>;

const DirectMcpOAuthSchema = z
  .object({
    resource_indicator: z.string().url(),
    protected_resource_metadata_url: z.string().url().optional(),
    scopes: z.array(z.string().min(1).max(120)).max(32),
    pkce_s256: z.literal(true),
  })
  .strict();

const DirectMcpEnvKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);

const DirectMcpEnvSchema = z
  .record(DirectMcpEnvKeySchema, z.string().max(4096))
  .refine((env) => Object.entries(env).every(([key, value]) => isSafeMcpEnvValue(key, value)), {
    message: 'MCP env may contain only non-secret values or cred:// credential handles',
  });

const DirectMcpHeadersSchema = z
  .record(z.string().min(1).max(120), z.string().max(4096))
  .refine(
    (headers) => Object.entries(headers).every(([key, value]) => isSafeMcpHeaderValue(key, value)),
    { message: 'MCP headers may contain only non-secret values or cred:// credential handles' },
  );

/** Lookahead-free server name pattern safe for model-facing tool JSON schemas. */
const DIRECT_MCP_PROPOSAL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,79}$/;

export const DirectMcpProposalNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(
    DIRECT_MCP_PROPOSAL_NAME_PATTERN,
    'MCP server name must start with a letter or digit and contain only letters, digits, spaces, ., _, or -',
  );

const SHELL_METACHAR_RE = /[;&|`$<>]/;

const DirectMcpCommandSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    (value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n'),
    'MCP command must not contain NUL or newline characters',
  )
  .refine(
    (value) => !SHELL_METACHAR_RE.test(value),
    'MCP stdio command must be an executable path/name without shell metacharacters (shell: false)',
  );

const DirectMcpRemoteUrlSchema = z
  .string()
  .url()
  .max(2048)
  .refine(
    (value) => value.startsWith('https://') || value.startsWith('http://'),
    'MCP remote URL must use http:// or https://',
  );

const DirectMcpProposalAuthSchema = z
  .object({
    mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).default('none'),
    credential_handle: CredentialHandleSchema.optional(),
    oauth: DirectMcpOAuthSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === 'oauth2_pkce' && !val.oauth) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['oauth'],
        message: 'oauth config with pkce_s256=true is required when auth.mode is oauth2_pkce',
      });
    }
  });

export const DirectMcpStdioProposalSchema = z
  .object({
    transport: z.literal('stdio'),
    name: DirectMcpProposalNameSchema,
    command: DirectMcpCommandSchema,
    args: z.array(z.string().max(4096)).max(64).default([]),
    cwd: z
      .string()
      .min(1)
      .max(1024)
      .refine((v) => !v.includes('\0'), 'Invalid cwd')
      .optional(),
    env: DirectMcpEnvSchema.optional(),
    env_handles: z.record(DirectMcpEnvKeySchema, CredentialHandleSchema).optional(),
    default_risk_tier: RiskTierSchema.default('medium'),
    elicitation_policy: z.enum(['deny', 'approval_gated']).default('approval_gated'),
  })
  .strict();
export type DirectMcpStdioProposal = z.infer<typeof DirectMcpStdioProposalSchema>;

export const DirectMcpStreamableHttpProposalSchema = z
  .object({
    transport: z.literal('streamable_http'),
    name: DirectMcpProposalNameSchema,
    url: DirectMcpRemoteUrlSchema,
    headers: DirectMcpHeadersSchema.optional(),
    headers_handles: z.record(z.string().min(1).max(120), CredentialHandleSchema).optional(),
    auth: DirectMcpProposalAuthSchema.optional(),
    allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
    protocol_version: z
      .string()
      .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
      .optional(),
    stateless: z.boolean().optional(),
    default_risk_tier: RiskTierSchema.default('medium'),
    elicitation_policy: z.enum(['deny', 'approval_gated']).default('approval_gated'),
  })
  .strict();
export type DirectMcpStreamableHttpProposal = z.infer<typeof DirectMcpStreamableHttpProposalSchema>;

export const DirectMcpSseProposalSchema = z
  .object({
    transport: z.literal('sse'),
    name: DirectMcpProposalNameSchema,
    url: DirectMcpRemoteUrlSchema,
    headers: DirectMcpHeadersSchema.optional(),
    headers_handles: z.record(z.string().min(1).max(120), CredentialHandleSchema).optional(),
    auth: DirectMcpProposalAuthSchema.optional(),
    allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
    protocol_version: z
      .string()
      .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
      .optional(),
    default_risk_tier: RiskTierSchema.default('medium'),
    elicitation_policy: z.enum(['deny', 'approval_gated']).default('approval_gated'),
  })
  .strict();
export type DirectMcpSseProposal = z.infer<typeof DirectMcpSseProposalSchema>;

/**
 * ADR-0122 strict chat proposal contract for registering a direct MCP server via a single
 * out-of-band confirmation card (`manage_plugin(action="register_mcp")`). Raw secrets are
 * structurally rejected: sensitive credentials may only be referenced via `cred://` handles.
 */
export const DirectMcpProposalSchema = z.discriminatedUnion('transport', [
  DirectMcpStdioProposalSchema,
  DirectMcpStreamableHttpProposalSchema,
  DirectMcpSseProposalSchema,
]);
export type DirectMcpProposal = z.infer<typeof DirectMcpProposalSchema>;

/**
 * Direct user-configured MCP server create payload (ADR-0093).
 * Local host-spawned `stdio` servers require explicit `confirmed: true`.
 */
export const DirectMcpServerCreateSchema = z
  .object({
    name: z.string().min(1).max(80),
    transport: DirectMcpTransportSchema.default('streamable_http'),
    endpoint_or_cmd: z.string().min(1).max(1024),
    protocol_version: z
      .string()
      .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
      .optional(),
    stateless: z.boolean().optional(),
    args: z.array(z.string().max(4096)).max(64).optional(),
    cwd: z.string().min(1).max(1024).optional(),
    env: DirectMcpEnvSchema.optional(),
    headers: DirectMcpHeadersSchema.optional(),
    allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
    auth_mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).default('none'),
    oauth: DirectMcpOAuthSchema.optional(),
    elicitation_policy: z.enum(['deny', 'approval_gated']).default('approval_gated'),
    credential_handle: CredentialHandleSchema.optional(),
    credential_handles: z.array(CredentialHandleSchema).max(8).optional(),
    default_risk_tier: RiskTierSchema.default('medium'),
    tool_overrides: z.record(z.string().min(1).max(160), DirectMcpToolOverrideSchema).optional(),
    manifest_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    confirmed: z.boolean().optional(),
  })
  .strict();
export type DirectMcpServerCreate = z.infer<typeof DirectMcpServerCreateSchema>;

/**
 * Direct MCP server patch payload (ADR-0093).
 * Changing transport to `stdio` or editing `stdio` command/args/env/cwd requires `confirmed: true`.
 */
export const DirectMcpServerPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    name: z.string().min(1).max(80).optional(),
    transport: DirectMcpTransportSchema.optional(),
    endpoint_or_cmd: z.string().min(1).max(1024).optional(),
    args: z.array(z.string().max(4096)).max(64).optional(),
    cwd: z.string().min(1).max(1024).nullable().optional(),
    env: DirectMcpEnvSchema.optional(),
    headers: DirectMcpHeadersSchema.optional(),
    allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
    auth_mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).optional(),
    oauth: DirectMcpOAuthSchema.nullable().optional(),
    credential_handle: CredentialHandleSchema.nullable().optional(),
    credential_handles: z.array(CredentialHandleSchema).max(8).optional(),
    elicitation_policy: z.enum(['deny', 'approval_gated']).optional(),
    default_risk_tier: RiskTierSchema.optional(),
    tool_overrides: z.record(z.string().min(1).max(160), DirectMcpToolOverrideSchema).optional(),
    protocol_version: z
      .string()
      .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
      .nullable()
      .optional(),
    stateless: z.boolean().optional(),
    confirmed: z.boolean().optional(),
  })
  .strict();
export type DirectMcpServerPatch = z.infer<typeof DirectMcpServerPatchSchema>;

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

export const PluginComponentTypeSchema = z.enum(['skill', 'mcp', 'agent', 'hook', 'unsupported']);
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
    hook_isolation_status: PluginHookIsolationStatusSchema.nullable().optional(),
    host_command_disabled: z.boolean().optional(),
    isolation_notice: z.string().max(500).nullable().optional(),
    suggested_permissions: PluginSuggestedPermissionsSchema.optional(),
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
    package_format: PluginPackageFormatSchema.optional(),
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
    hook_isolation_notices: z.array(PluginHookIsolationNoticeSchema).max(64).optional(),
    suggested_permissions: PluginSuggestedPermissionsSchema.optional(),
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
    source: z.enum(['url', 'upload', 'directory', 'git']),
    package_format: PluginPackageFormatSchema.optional(),
    url: z.string().url().max(2048).optional(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    filename: z.string().min(1).max(255).optional(),
    archive_base64: z.string().min(1).optional(),
    directory_path: z.string().min(1).max(2048).optional(),
    git_url: z
      .string()
      .url()
      .max(2048)
      .refine((value) => value.startsWith('https://'), 'Git import URL must use HTTPS')
      .optional(),
    git_ref: z.string().min(1).max(200).optional(),
    git_subpath: z
      .string()
      .min(1)
      .max(500)
      .refine(
        (value) =>
          !value.startsWith('/') &&
          !value.includes('\\') &&
          !value.includes('\0') &&
          !value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'),
        'git_subpath must be a clean relative path',
      )
      .optional(),
    commit_sha: z
      .string()
      .regex(/^[a-f0-9]{7,40}$/)
      .optional(),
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

/**
 * ADR-0122 single-card chat install source for open-standard `agentskills.io` directory skills
 * (local directory, HTTPS git repository, or HTTPS skill archive/SKILL.md URL).
 */
export const SkillInstallSourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('directory'),
      local_path: z
        .string()
        .min(1)
        .max(2048)
        .refine((v) => !v.includes('\0'), 'Invalid local_path'),
      skill_name: PluginNameSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('git'),
      git_url: z
        .string()
        .url()
        .max(2048)
        .refine((value) => value.startsWith('https://'), 'Git skill URL must use HTTPS'),
      ref: z.string().min(1).max(200).optional(),
      subpath: z
        .string()
        .min(1)
        .max(500)
        .refine(
          (value) =>
            !value.startsWith('/') &&
            !value.includes('\\') &&
            !value.includes('\0') &&
            !value.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'),
          'subpath must be a clean relative path',
        )
        .optional(),
      commit_sha: z
        .string()
        .regex(/^[a-f0-9]{7,40}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('https_skill'),
      url: z
        .string()
        .url()
        .max(2048)
        .refine((value) => value.startsWith('https://'), 'Skill URL must use HTTPS'),
      sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      skill_name: PluginNameSchema.optional(),
    })
    .strict(),
]);
export type SkillInstallSource = z.infer<typeof SkillInstallSourceSchema>;

export const ManagePluginActionSchema = z.enum([
  'list',
  'inspect',
  'request_install',
  'install_skill',
  'register_mcp',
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
    component_type: z.enum(['skill', 'mcp', 'agent', 'hook']).optional(),
    component_key: z.string().min(1).max(120).optional(),
    enabled: z.boolean().optional(),
    source: PluginInstallSourceSchema.optional(),
    skill_source: SkillInstallSourceSchema.optional(),
    direct_mcp: DirectMcpProposalSchema.optional(),
  })
  .strict();
export type ManagePluginInput = z.infer<typeof ManagePluginInputSchema>;

export const PluginCardDecideSchema = z
  .object({
    decision: z.enum(['confirm', 'cancel']),
    /** ADR-0124 WS2: Explicit out-of-band user confirmation choices for suggested plugin permissions. */
    approve_sandbox_shell: z.boolean().optional(),
    approved_egress_domains: z
      .array(
        z
          .string()
          .min(3)
          .max(253)
          .refine(
            (domain) => isValidEgressDomain(domain),
            'Approved egress domains must be explicit non-wildcard hostnames',
          ),
      )
      .max(MAX_SKILL_EGRESS_DOMAINS)
      .optional(),
  })
  .strict();
export type PluginCardDecide = z.infer<typeof PluginCardDecideSchema>;

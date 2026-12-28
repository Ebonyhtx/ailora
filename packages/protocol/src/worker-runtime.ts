import { z } from 'zod';
import {
  isCanonicalRelativeSegment,
  isCanonicalRunnerWorkspacePath,
  isCanonicalWorkspaceRelativePath,
} from './autonomy.js';

/**
 * ADR-0071 standardized external Worker runtime + outbound runner contracts.
 * Pure schemas only (no Node/server imports) shared by server, runner and tests.
 */
export const RUNNER_PROTOCOL_VERSION = '1.0' as const;
export const RUNNER_MAX_FRAME_BYTES = 3 * 1024 * 1024;
export const RUNNER_MAX_PROFILES = 32;
export const RUNNER_MAX_ARTIFACTS = 32;
export const RUNNER_MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
export const RUNNER_MAX_TOTAL_ARTIFACT_BYTES = 12 * 1024 * 1024;
export const RUNNER_MAX_TEXT_CHARS = 200_000;
export const RUNNER_MAX_RESPONSE_BYTES = 512 * 1024;
export const RUNNER_PAIRING_CODE_TTL_SECONDS = 300;
export const RUNNER_MAX_PAIRING_CODE_TTL_SECONDS = 900;
export const RUNNER_HEARTBEAT_INTERVAL_MS = 15_000;
export const RUNNER_HEARTBEAT_TIMEOUT_MS = 45_000;

function hasControlChar(input: string): boolean {
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Strict canonical relative artifact path:
 * - no absolute paths, drive prefixes, backslashes, NUL/control chars, empty/`.`/`..` segments
 * - no Windows alternate data streams (`:`), trailing dots/spaces or reserved device names
 * - no trailing slash or oversized path
 */
export function normalizeRunnerArtifactPath(raw: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 500) return null;
  if (raw.includes('\\') || raw.startsWith('/') || hasControlChar(raw)) return null;
  if (/^[a-zA-Z]:/.test(raw)) return null;
  if (raw.endsWith('/')) return null;
  const segments = raw.split('/');
  if (!segments.every(isCanonicalRelativeSegment)) return null;
  return segments.join('/');
}

export const WorkerRuntimeKindSchema = z.enum(['builtin', 'acp', 'a2a']);
export type WorkerRuntimeKind = z.infer<typeof WorkerRuntimeKindSchema>;

const ProfileIdSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-zA-Z0-9._:-]+$/, 'profile id contains unsupported characters');

const WorkspaceHintSchema = z.string().min(1).max(1000);

/** Thin capability card for deterministic runtime/profile selection and audit. */
export const AgentProfileCardSchema = z
  .object({
    id: ProfileIdSchema,
    display_name: z.string().min(1).max(160),
    runtime_kind: WorkerRuntimeKindSchema,
    capabilities: z.array(z.string().min(1).max(64)).max(32).default([]),
    tool_families: z.array(z.string().min(1).max(64)).max(32).default([]),
    workspace_requirements: z.array(z.string().min(1).max(120)).max(16).default([]),
    online: z.boolean().default(false),
    local_only: z.boolean().default(true),
    /** Display/routing hint only; the runner's local config is the real security boundary. */
    allowed_workspaces: z.array(WorkspaceHintSchema).max(32).default([]),
    default_workspace: WorkspaceHintSchema.optional(),
    version: z.string().max(80).optional(),
    health: z.enum(['online', 'offline', 'degraded']).optional(),
    /** Server-authoritative runner device id enrichment (never accepted from runner payloads). */
    runner_device_id: z.string().min(1).max(120).optional(),
    runner_device_name: z.string().min(1).max(200).optional(),
  })
  .strict();
export type AgentProfileCard = z.infer<typeof AgentProfileCardSchema>;

export const WorkerRuntimeEventSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('progress'),
      message: z.string().min(1).max(2000),
      state: z.enum(['working', 'checking']).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('update'),
      message: z.string().min(1).max(4000),
    })
    .strict(),
  z
    .object({
      kind: z.literal('artifact_manifest'),
      artifacts: z
        .array(
          z
            .object({
              path: z.string().min(1).max(500),
              sha256: z.string().regex(/^[a-f0-9]{64}$/),
              size: z.number().int().nonnegative().max(RUNNER_MAX_ARTIFACT_BYTES),
            })
            .strict(),
        )
        .max(RUNNER_MAX_ARTIFACTS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('permission_request'),
      request_id: z.string().min(1).max(120),
      title: z.string().min(1).max(200),
      prompt: z.string().min(1).max(2000),
      tool_kind: z.string().min(1).max(80),
      tool_name: z.string().max(200).optional(),
      risk_tier: z.enum(['low', 'medium', 'high']),
      red_line: z.boolean().default(false),
      red_line_reasons: z.array(z.string().min(1).max(80)).max(8).default([]),
      command_preview: z.string().max(2000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('completed'),
      summary: z.string().max(4000),
    })
    .strict(),
  z
    .object({
      kind: z.literal('failed'),
      code: z.string().min(1).max(80),
      message: z.string().max(2000),
    })
    .strict(),
  z
    .object({
      kind: z.literal('cancelled'),
      reason: z.string().max(500).optional(),
    })
    .strict(),
]);
export type WorkerRuntimeEvent = z.infer<typeof WorkerRuntimeEventSchema>;

/** One uploaded artifact payload; bounded and verified again server-side. */
export const RunnerArtifactSchema = z
  .object({
    path: z.string().min(1).max(500),
    title: z.string().min(1).max(240).optional(),
    artifact_kind: z
      .enum(['markdown', 'table', 'code_diff', 'mermaid', 'html_preview', 'media', 'file'])
      .default('file'),
    mime_type: z.string().min(1).max(160),
    size: z.number().int().nonnegative().max(RUNNER_MAX_ARTIFACT_BYTES),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    data_b64: z.string().max(Math.ceil((RUNNER_MAX_ARTIFACT_BYTES * 4) / 3) + 16),
  })
  .strict();
export type RunnerArtifact = z.infer<typeof RunnerArtifactSchema>;

export const RunnerArtifactManifestEntrySchema = RunnerArtifactSchema.omit({
  data_b64: true,
}).strict();
export type RunnerArtifactManifestEntry = z.infer<typeof RunnerArtifactManifestEntrySchema>;

/**
 * ADR-0084: structured runner permission context. Capability classes and typed target
 * metadata come from ACP tool metadata/structured input fields, never from command/title
 * keyword regexes. `paths` are canonical workspace-relative paths; `outside_workspace`
 * marks an explicit attempt to reach outside the runner's canonical workspace root.
 */
export const RUNNER_PERMISSION_CAPABILITIES = [
  'file_read',
  'file_write',
  'command',
  'network',
  'remote',
  'credential',
  'payment',
  'hard_delete',
  'external_send',
  'unknown',
] as const;
export const RunnerPermissionCapabilitySchema = z.enum(RUNNER_PERMISSION_CAPABILITIES);
export type RunnerPermissionCapability = z.infer<typeof RunnerPermissionCapabilitySchema>;

function isCleanRunnerPermissionPath(path: string): boolean {
  return isCanonicalWorkspaceRelativePath(path, 400);
}

export const RunnerPermissionContextSchema = z
  .object({
    workspace_path: z.string().min(1).max(1000),
    // Validated below as a canonical absolute runner workspace root.
    capability: RunnerPermissionCapabilitySchema,
    target_summary: z.string().min(1).max(400),
    paths: z
      .array(
        z
          .string()
          .min(1)
          .max(400)
          .refine(isCleanRunnerPermissionPath, 'path must be a clean workspace-relative path'),
      )
      .max(32)
      .default([]),
    outside_workspace: z.boolean().default(false),
    network: z
      .object({
        hosts: z.array(z.string().min(1).max(253)).min(1).max(16),
      })
      .strict()
      .optional(),
    remote: z
      .object({
        provider: z.enum(['git', 'github', 'other']),
        operation: z.enum(['read', 'write', 'commit', 'push', 'publish', 'delete']),
        branch: z.string().min(1).max(200).optional(),
        protected_branch: z.boolean().default(false),
        destination: z.string().min(1).max(300).optional(),
      })
      .strict()
      .optional(),
    credential: z
      .object({
        operation: z.enum(['read', 'write', 'export', 'inject']),
        provider: z.string().min(1).max(120).optional(),
      })
      .strict()
      .optional(),
    payment: z
      .object({
        operation: z.enum(['purchase', 'transfer', 'other']),
        summary: z.string().min(1).max(300).optional(),
      })
      .strict()
      .optional(),
    external_send: z
      .object({
        channel: z.enum(['email', 'message', 'publish', 'webhook', 'other']),
        target: z.string().min(1).max(300).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!isCanonicalRunnerWorkspacePath(value.workspace_path)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['workspace_path'],
        message: 'workspace_path must be a canonical absolute runner workspace root',
      });
    }
    const projectCapability =
      value.capability === 'file_read' ||
      value.capability === 'file_write' ||
      value.capability === 'command';
    const protectedMetadata = [
      value.payment ? 'payment' : null,
      value.external_send ? 'external_send' : null,
      value.credential ? 'credential' : null,
      value.remote ? 'remote' : null,
      value.network ? 'network' : null,
    ].filter((field): field is string => field !== null);
    if (projectCapability && protectedMetadata.length > 0) {
      for (const field of protectedMetadata) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} metadata requires a protected capability, not ${value.capability}`,
        });
      }
    }
  });
export type RunnerPermissionContext = z.infer<typeof RunnerPermissionContextSchema>;

export const RunnerPermissionRequestSchema = z
  .object({
    request_id: z.string().min(1).max(120),
    dispatch_id: z.string().min(1).max(160),
    title: z.string().min(1).max(200),
    prompt: z.string().min(1).max(2000),
    tool_kind: z.string().min(1).max(80),
    tool_name: z.string().max(200).optional(),
    risk_tier: z.enum(['low', 'medium', 'high']),
    red_line: z.boolean().default(false),
    red_line_reasons: z.array(z.string().min(1).max(80)).max(8).default([]),
    command_preview: z.string().max(2000).optional(),
    /** ADR-0084 structured context; absent for legacy/unclassified requests. */
    context: RunnerPermissionContextSchema.optional(),
    options: z
      .array(
        z
          .object({
            option_id: z.string().min(1).max(120),
            name: z.string().min(1).max(160),
            kind: z.string().min(1).max(80),
          })
          .strict(),
      )
      .max(16)
      .default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const highRisk = value.risk_tier === 'high';
    const hasReasons = value.red_line_reasons.length > 0;
    if (value.red_line !== highRisk) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['red_line'],
        message: 'red_line must match risk_tier high',
      });
    }
    if (value.red_line !== hasReasons) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['red_line_reasons'],
        message: 'red_line_reasons must be present exactly for red-line requests',
      });
    }
  });
export type RunnerPermissionRequest = z.infer<typeof RunnerPermissionRequestSchema>;

const ProtocolVersionSchema = z.literal(RUNNER_PROTOCOL_VERSION);

export const RunnerRegisterMessageSchema = z
  .object({
    type: z.literal('register'),
    protocol_version: ProtocolVersionSchema,
    runner_version: z.string().min(1).max(80),
    profiles: z.array(AgentProfileCardSchema).max(RUNNER_MAX_PROFILES),
    allowed_workspaces_hint: z.array(WorkspaceHintSchema).max(32).default([]),
    capabilities: z.record(z.unknown()).default({}),
    active_dispatches: z.array(z.string().min(1).max(160)).max(64).default([]),
  })
  .strict();

export const RunnerRegisterAckMessageSchema = z
  .object({
    type: z.literal('register_ack'),
    protocol_version: ProtocolVersionSchema,
    device_id: z.string().min(1).max(120),
    server_time: z.string().min(1).max(64),
  })
  .strict();

export const RunnerHeartbeatMessageSchema = z
  .object({
    type: z.literal('heartbeat'),
    protocol_version: ProtocolVersionSchema,
    ts_ms: z.number().int().nonnegative(),
    active_dispatches: z.array(z.string().min(1).max(160)).max(64).default([]),
  })
  .strict();

export const RunnerHeartbeatAckMessageSchema = z
  .object({
    type: z.literal('heartbeat_ack'),
    protocol_version: ProtocolVersionSchema,
    server_time: z.string().min(1).max(64),
  })
  .strict();

export const RunnerDispatchMessageSchema = z
  .object({
    type: z.literal('dispatch'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    run_id: z.string().min(1).max(120),
    profile_id: ProfileIdSchema,
    title: z.string().min(1).max(200),
    intent: z.string().min(1).max(RUNNER_MAX_TEXT_CHARS),
    acceptance_criteria: z.array(z.string().min(1).max(500)).max(24).default([]),
    timeout_ms: z.number().int().min(1000).max(3_600_000),
    max_cost_usd: z.number().min(0).max(100).optional(),
    brief_version: z.number().int().min(1).optional(),
    /** Optional local path hint; runner MUST re-validate against its own allowlist. */
    workspace: WorkspaceHintSchema.optional(),
  })
  .strict();
export type RunnerDispatchMessage = z.infer<typeof RunnerDispatchMessageSchema>;

export const RunnerDispatchAckMessageSchema = z
  .object({
    type: z.literal('dispatch_ack'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    accepted: z.boolean(),
    code: z.string().min(1).max(80).optional(),
    reason: z.string().max(1000).optional(),
  })
  .strict();

export const RunnerEventMessageSchema = z
  .object({
    type: z.literal('event'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    event: WorkerRuntimeEventSchema,
  })
  .strict();

export const RunnerPermissionRequestMessageSchema = z
  .object({
    type: z.literal('permission_request'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    request: RunnerPermissionRequestSchema,
  })
  .strict();

export const RunnerPermissionDecisionMessageSchema = z
  .object({
    type: z.literal('permission_decision'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    request_id: z.string().min(1).max(120),
    decision: z.enum(['approved', 'rejected', 'changes_requested']),
    /** ADR-0084: `grant` marks server grant auto-approval; omitted for user decisions (old runners reject unknown fields). */
    decision_source: z.enum(['user', 'grant']).optional(),
    comment: z.string().max(4000).optional(),
  })
  .strict();
export type RunnerPermissionDecisionMessage = z.infer<typeof RunnerPermissionDecisionMessageSchema>;

export const RunnerArtifactUploadMessageSchema = z
  .object({
    type: z.literal('artifact_upload'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    artifact: RunnerArtifactSchema,
  })
  .strict();

export const RunnerResultMessageSchema = z
  .object({
    type: z.literal('result'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    status: z.enum(['completed', 'failed', 'cancelled']),
    summary: z.string().max(4000),
    error_code: z.string().min(1).max(80).optional(),
    error_message: z.string().max(2000).optional(),
    artifacts: z.array(RunnerArtifactManifestEntrySchema).max(RUNNER_MAX_ARTIFACTS).default([]),
  })
  .strict();

export type RunnerResultMessage = z.infer<typeof RunnerResultMessageSchema>;

export const RunnerCancelMessageSchema = z
  .object({
    type: z.literal('cancel'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    reason: z.string().max(500).optional(),
  })
  .strict();

export const RunnerKillMessageSchema = z
  .object({
    type: z.literal('kill'),
    protocol_version: ProtocolVersionSchema,
    dispatch_id: z.string().min(1).max(160),
    reason: z.string().max(500).optional(),
  })
  .strict();

export const RunnerRevokedMessageSchema = z
  .object({
    type: z.literal('revoked'),
    protocol_version: ProtocolVersionSchema,
    reason: z.string().max(500).optional(),
  })
  .strict();

export const RunnerProtocolErrorMessageSchema = z
  .object({
    type: z.literal('protocol_error'),
    protocol_version: ProtocolVersionSchema,
    code: z.string().min(1).max(80),
    message: z.string().max(1000),
  })
  .strict();

export type RunnerProtocolErrorMessage = z.infer<typeof RunnerProtocolErrorMessageSchema>;

export const RunnerToServerMessageSchema = z.discriminatedUnion('type', [
  RunnerRegisterMessageSchema,
  RunnerHeartbeatMessageSchema,
  RunnerDispatchAckMessageSchema,
  RunnerEventMessageSchema,
  RunnerPermissionRequestMessageSchema,
  RunnerArtifactUploadMessageSchema,
  RunnerResultMessageSchema,
  RunnerProtocolErrorMessageSchema,
]);
export type RunnerToServerMessage = z.infer<typeof RunnerToServerMessageSchema>;

export const ServerToRunnerMessageSchema = z.discriminatedUnion('type', [
  RunnerRegisterAckMessageSchema,
  RunnerHeartbeatAckMessageSchema,
  RunnerDispatchMessageSchema,
  RunnerPermissionDecisionMessageSchema,
  RunnerCancelMessageSchema,
  RunnerKillMessageSchema,
  RunnerRevokedMessageSchema,
  RunnerProtocolErrorMessageSchema,
]);
export type ServerToRunnerMessage = z.infer<typeof ServerToRunnerMessageSchema>;

export const RunnerProtocolMessageSchema = z.union([
  RunnerToServerMessageSchema,
  ServerToRunnerMessageSchema,
]);

/** Public pairing/device API contracts (server-interaction <-> runner). */
export const RunnerPairingRedeemRequestSchema = z
  .object({
    pairing_code: z.string().min(32).max(256),
    display_name: z.string().min(1).max(200),
    profiles: z.array(AgentProfileCardSchema).max(RUNNER_MAX_PROFILES).default([]),
    allowed_workspaces: z.array(WorkspaceHintSchema).max(32).default([]),
    capabilities: z.record(z.unknown()).default({}),
  })
  .strict();
export type RunnerPairingRedeemRequest = z.infer<typeof RunnerPairingRedeemRequestSchema>;

export const RunnerPairingRedeemResponseSchema = z
  .object({
    device_id: z.string().min(1).max(120),
    device_token: z.string().min(32).max(256),
    paired_at: z.string().min(1).max(64),
    server_protocol_version: z.literal(RUNNER_PROTOCOL_VERSION),
  })
  .strict();
export type RunnerPairingRedeemResponse = z.infer<typeof RunnerPairingRedeemResponseSchema>;

export const RunnerPairingCodeCreateSchema = z
  .object({
    ttl_seconds: z.number().int().min(30).max(RUNNER_MAX_PAIRING_CODE_TTL_SECONDS).optional(),
  })
  .strict();

export const RunnerPairingCodeCreatedSchema = z
  .object({
    pairing_code: z.string().min(32).max(256),
    expires_at: z.string().min(1).max(64),
    created_at: z.string().min(1).max(64),
  })
  .strict();

export const RunnerDevicePublicSchema = z
  .object({
    id: z.string().min(1).max(120),
    display_name: z.string().min(1).max(200),
    profiles: z.array(AgentProfileCardSchema).max(RUNNER_MAX_PROFILES),
    allowed_workspaces: z.array(WorkspaceHintSchema).max(32),
    capabilities: z.record(z.unknown()),
    paired_at: z.string().min(1),
    last_seen_at: z.string().nullable(),
    revoked_at: z.string().nullable(),
    created_at: z.string().min(1),
    online: z.boolean(),
  })
  .strict();
export type RunnerDevicePublic = z.infer<typeof RunnerDevicePublicSchema>;

export const HostAgentLoginModeSchema = z.enum([
  'device_code',
  'oauth_code_paste',
  'oauth_callback_replay',
  'api_key',
]);
export type HostAgentLoginMode = z.infer<typeof HostAgentLoginModeSchema>;

export const HostAgentAuthStatusSchema = z.enum(['signed_in', 'signed_out', 'unknown']);
export type HostAgentAuthStatus = z.infer<typeof HostAgentAuthStatusSchema>;

export const HostAgentCredentialEnvVarSchema = z.enum([
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
]);
export type HostAgentCredentialEnvVar = z.infer<typeof HostAgentCredentialEnvVarSchema>;

export interface HostAgentCredentialOption {
  readonly env_var: HostAgentCredentialEnvVar;
  readonly label: string;
}

/**
 * ADR-0099 / ADR-0102 canonical catalog of ACP-capable external coding CLIs for credential-free
 * discovery, 1-click official package install, and in-app headless login.
 */
export interface KnownExternalAgentCliSpec {
  readonly id: string;
  readonly display_name: string;
  /** Ordered ACP executable candidates (first found on PATH wins). */
  readonly acp_commands: readonly string[];
  /** Default arguments appended when invoking the ACP executable over stdio. */
  readonly acp_args: readonly string[];
  /** Base interactive CLI executable checked when the ACP bridge is separate. */
  readonly base_command: string;
  /** Official CLI install guidance shown to users when not installed. */
  readonly install_command: string;
  /** Official ACP bridge install command when base CLI exists without an ACP adapter. */
  readonly bridge_install_command: string | null;
  /** Closed official npm packages installed by 1-click host installer (empty if non-npm). */
  readonly npm_packages: readonly string[];
  /** Closed official npm packages installed when base CLI exists without ACP bridge. */
  readonly bridge_npm_packages: readonly string[];
  /** Official 1-click installer strategy (closed catalog only). */
  readonly install_kind: 'npm' | 'agy_release';
  /** Whether Ailora can install this CLI directly into its user-writable managed tool prefix. */
  readonly auto_installable: boolean;
  /** Supported in-app headless login flows (order = UI preference). */
  readonly login_modes: readonly HostAgentLoginMode[];
  /** Closed allowlist of env vars accepted by `api_key` login mode for this CLI. */
  readonly credential_env_options: readonly HostAgentCredentialOption[];
  /** Local terminal sign-in command (Ailora never reads or uploads raw token files). */
  readonly login_command: string;
  readonly capabilities: readonly string[];
  readonly tool_families: readonly string[];
}

export const KNOWN_EXTERNAL_AGENT_CLIS: readonly KnownExternalAgentCliSpec[] = [
  {
    id: 'claude-code',
    display_name: 'Claude Code',
    acp_commands: ['claude-agent-acp', 'claude-code-acp'],
    acp_args: [],
    base_command: 'claude',
    install_command: 'npm install -g @anthropic-ai/claude-code',
    bridge_install_command: 'npm install -g @agentclientprotocol/claude-agent-acp',
    npm_packages: ['@anthropic-ai/claude-code', '@agentclientprotocol/claude-agent-acp'],
    bridge_npm_packages: ['@agentclientprotocol/claude-agent-acp'],
    install_kind: 'npm',
    auto_installable: true,
    login_modes: ['oauth_code_paste', 'api_key'],
    credential_env_options: [
      { env_var: 'CLAUDE_CODE_OAUTH_TOKEN', label: 'Claude Pro/Max OAuth Token (setup-token)' },
      { env_var: 'ANTHROPIC_API_KEY', label: 'Anthropic API Key' },
    ],
    login_command: 'claude auth login',
    capabilities: ['code', 'files', 'documents', 'research'],
    tool_families: ['files', 'shell'],
  },
  {
    id: 'codex',
    display_name: 'Codex CLI',
    acp_commands: ['codex-acp'],
    acp_args: [],
    base_command: 'codex',
    install_command: 'npm install -g @openai/codex',
    bridge_install_command: 'npm install -g @zed-industries/codex-acp',
    npm_packages: ['@openai/codex', '@zed-industries/codex-acp'],
    bridge_npm_packages: ['@zed-industries/codex-acp'],
    install_kind: 'npm',
    auto_installable: true,
    login_modes: ['device_code', 'api_key'],
    credential_env_options: [{ env_var: 'OPENAI_API_KEY', label: 'OpenAI API Key' }],
    login_command: 'codex login --device-auth',
    capabilities: ['code', 'files', 'documents'],
    tool_families: ['files', 'shell'],
  },
  {
    id: 'gemini',
    display_name: 'Gemini CLI',
    acp_commands: ['gemini'],
    acp_args: ['--experimental-acp'],
    base_command: 'gemini',
    install_command: 'npm install -g @google/gemini-cli',
    bridge_install_command: null,
    npm_packages: ['@google/gemini-cli'],
    bridge_npm_packages: [],
    install_kind: 'npm',
    auto_installable: true,
    login_modes: ['oauth_callback_replay', 'api_key'],
    credential_env_options: [{ env_var: 'GEMINI_API_KEY', label: 'Gemini API Key' }],
    login_command: 'gemini',
    capabilities: ['code', 'files', 'documents', 'research'],
    tool_families: ['files', 'shell'],
  },
  {
    id: 'opencode',
    display_name: 'OpenCode',
    acp_commands: ['opencode'],
    acp_args: ['acp'],
    base_command: 'opencode',
    install_command: 'npm install -g opencode-ai',
    bridge_install_command: null,
    npm_packages: ['opencode-ai'],
    bridge_npm_packages: [],
    install_kind: 'npm',
    auto_installable: true,
    login_modes: ['api_key'],
    credential_env_options: [
      { env_var: 'ANTHROPIC_API_KEY', label: 'Anthropic API Key' },
      { env_var: 'OPENAI_API_KEY', label: 'OpenAI API Key' },
    ],
    login_command: 'opencode auth login',
    capabilities: ['code', 'files', 'documents'],
    tool_families: ['files', 'shell'],
  },
  {
    id: 'agy',
    display_name: 'AGY CLI',
    acp_commands: ['agy'],
    acp_args: ['acp'],
    base_command: 'agy',
    install_command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    bridge_install_command: null,
    npm_packages: [],
    bridge_npm_packages: [],
    install_kind: 'agy_release',
    auto_installable: true,
    login_modes: ['oauth_code_paste'],
    credential_env_options: [],
    login_command: 'agy login --no-browser',
    capabilities: ['code', 'files', 'documents', 'research'],
    tool_families: ['files', 'shell'],
  },
] as const;

export function resolveExternalAgentInstallCommand(
  spec: KnownExternalAgentCliSpec,
  platform: string = process.platform,
): string {
  if (spec.id === 'agy' && platform === 'win32') {
    return 'irm https://antigravity.google/cli/install.ps1 | iex';
  }
  return spec.install_command;
}

export const DetectedExternalAgentStatusSchema = z.enum(['ready', 'needs_bridge', 'not_installed']);
export type DetectedExternalAgentStatus = z.infer<typeof DetectedExternalAgentStatusSchema>;

export const DetectedExternalAgentSchema = z
  .object({
    id: ProfileIdSchema,
    display_name: z.string().min(1).max(160),
    status: DetectedExternalAgentStatusSchema,
    acp_command: z.string().min(1).max(160).nullable(),
    acp_args: z.array(z.string().max(160)).max(16).default([]),
    base_command: z.string().min(1).max(160),
    base_installed: z.boolean(),
    version: z.string().max(120).nullable(),
    install_command: z.string().min(1).max(300),
    bridge_install_command: z.string().min(1).max(300).nullable(),
    login_command: z.string().min(1).max(200),
    auto_installable: z.boolean().default(false),
    managed_install: z.boolean().default(false),
    login_modes: z.array(HostAgentLoginModeSchema).max(6).default([]),
    auth_status: HostAgentAuthStatusSchema.default('unknown'),
    credential_env_options: z
      .array(
        z
          .object({
            env_var: HostAgentCredentialEnvVarSchema,
            label: z.string().min(1).max(120),
          })
          .strict(),
      )
      .max(6)
      .default([]),
    capabilities: z.array(z.string().min(1).max(64)).max(32).default([]),
    tool_families: z.array(z.string().min(1).max(64)).max(32).default([]),
  })
  .strict();
export type DetectedExternalAgent = z.infer<typeof DetectedExternalAgentSchema>;

export const HostExternalAgentsResponseSchema = z
  .object({
    detected_at: z.string().min(1).max(64),
    items: z.array(DetectedExternalAgentSchema).max(32),
  })
  .strict();
export type HostExternalAgentsResponse = z.infer<typeof HostExternalAgentsResponseSchema>;

export const HostAgentInstallRequestSchema = z
  .object({
    confirmed: z.literal(true),
    bridge_only: z.boolean().default(false),
  })
  .strict();
export type HostAgentInstallRequest = z.infer<typeof HostAgentInstallRequestSchema>;

export const HostAgentInstallJobSchema = z
  .object({
    job_id: z.string().min(1).max(120),
    agent_id: ProfileIdSchema,
    status: z.enum(['running', 'completed', 'failed']),
    packages: z.array(z.string().min(1).max(160)).max(8),
    started_at: z.string().min(1).max(64),
    finished_at: z.string().min(1).max(64).nullable(),
    error_code: z.string().min(1).max(80).nullable(),
    error_message: z.string().max(400).nullable(),
    log_tail: z.string().max(4000),
  })
  .strict();
export type HostAgentInstallJob = z.infer<typeof HostAgentInstallJobSchema>;

export const HostAgentLoginStartRequestSchema = z
  .object({
    mode: HostAgentLoginModeSchema,
  })
  .strict();
export type HostAgentLoginStartRequest = z.infer<typeof HostAgentLoginStartRequestSchema>;

export const HostAgentLoginSubmitRequestSchema = z
  .object({
    session_id: z.string().min(1).max(120).optional(),
    mode: HostAgentLoginModeSchema.optional(),
    code: z.string().min(1).max(2048).optional(),
    callback_url: z.string().min(1).max(4096).optional(),
    api_key: z.string().min(1).max(4096).optional(),
    env_var: HostAgentCredentialEnvVarSchema.optional(),
  })
  .strict();
export type HostAgentLoginSubmitRequest = z.infer<typeof HostAgentLoginSubmitRequestSchema>;

export const HostAgentLoginSessionSchema = z
  .object({
    session_id: z.string().min(1).max(120),
    agent_id: ProfileIdSchema,
    mode: HostAgentLoginModeSchema,
    status: z.enum([
      'starting',
      'awaiting_browser',
      'awaiting_code',
      'awaiting_callback',
      'completed',
      'failed',
      'cancelled',
    ]),
    auth_url: z.string().max(4096).nullable(),
    user_code: z.string().max(64).nullable(),
    message: z.string().max(400).nullable(),
    started_at: z.string().min(1).max(64),
    finished_at: z.string().min(1).max(64).nullable(),
    expires_at: z.string().min(1).max(64),
  })
  .strict();
export type HostAgentLoginSession = z.infer<typeof HostAgentLoginSessionSchema>;

export const LocalHostRunnerEnableRequestSchema = z
  .object({
    workspaces: z.array(z.string().min(1).max(1000)).max(16).optional(),
    agents: z.array(ProfileIdSchema).max(16).optional(),
    display_name: z.string().min(1).max(200).optional(),
  })
  .strict();
export type LocalHostRunnerEnableRequest = z.infer<typeof LocalHostRunnerEnableRequestSchema>;

export const LocalHostRunnerStatusSchema = z
  .object({
    enabled: z.boolean(),
    running: z.boolean(),
    online: z.boolean(),
    device_id: z.string().min(1).max(120).nullable(),
    display_name: z.string().min(1).max(200).nullable(),
    workspaces: z.array(z.string().min(1).max(1000)).max(16),
    default_workspace: z.string().min(1).max(1000),
    profile_ids: z.array(ProfileIdSchema).max(32),
    last_error: z.string().max(400).nullable(),
    started_at: z.string().min(1).max(64).nullable(),
  })
  .strict();
export type LocalHostRunnerStatus = z.infer<typeof LocalHostRunnerStatusSchema>;

function stripShellControlChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code === 127) continue;
    out += ch;
  }
  return out;
}

function escapeDoubleQuotedShellArg(value: string): string {
  const cleaned = stripShellControlChars(value).trim();
  // Strip trailing backslashes so the closing double quote can never be escaped on POSIX/Windows.
  const withoutTrailingSlash = cleaned.replace(/\\+$/, '');
  return withoutTrailingSlash
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
}

/**
 * Formats a ready-to-run `ailora-runner pair` command for Settings UI copy.
 * Converts http(s) origins to ws(s) cleanly, double-quotes arguments to protect IPv6
 * literals (`[::1]`) and workspace paths across shells, strips control characters, and
 * adds `--allow-insecure-loopback` only for explicit loopback HTTP deployments.
 */
export function buildRunnerPairCommand(input: {
  readonly publicOrigin: string;
  readonly pairingCode: string;
  readonly allowInsecureLoopback?: boolean | undefined;
  readonly workspacePlaceholder?: string | undefined;
}): string {
  const rawOrigin = stripShellControlChars(input.publicOrigin).trim().replace(/\/+$/, '');
  const code = stripShellControlChars(input.pairingCode).trim();
  const workspace =
    stripShellControlChars(input.workspacePlaceholder ?? '<workspace-root>').trim() ||
    '<workspace-root>';
  let serverArg = 'wss://ailora.example';
  let needsLoopbackFlag = false;
  try {
    const parsed = new URL(rawOrigin);
    if (!parsed.username && !parsed.password) {
      if (parsed.protocol === 'https:') {
        serverArg = `wss://${parsed.host}`;
      } else if (parsed.protocol === 'http:') {
        serverArg = `ws://${parsed.host}`;
        needsLoopbackFlag = input.allowInsecureLoopback === true;
      } else if (parsed.protocol === 'ws:') {
        serverArg = `ws://${parsed.host}`;
        needsLoopbackFlag = input.allowInsecureLoopback === true;
      } else if (parsed.protocol === 'wss:') {
        serverArg = `wss://${parsed.host}`;
      }
    }
  } catch {
    // Unparseable origins fall back to safe placeholder instead of injecting raw text.
  }
  const parts = [
    'ailora-runner pair',
    `--server "${escapeDoubleQuotedShellArg(serverArg)}"`,
    `--code "${escapeDoubleQuotedShellArg(code)}"`,
    `--workspace "${escapeDoubleQuotedShellArg(workspace)}"`,
  ];
  if (needsLoopbackFlag) {
    parts.push('--allow-insecure-loopback');
  }
  return parts.join(' ');
}

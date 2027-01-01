import { z } from 'zod';

/** Single source of truth for the sandbox image; broker allowlists remain the execution authority. */
export const DEFAULT_SANDBOX_IMAGE = 'ghcr.io/ebonyhtx/ailora-sandbox:latest';

/** Managed browser sidecar image and the CDP HTTP endpoint exposed on the internal network. */
export const DEFAULT_MANAGED_BROWSER_IMAGE = 'mcr.microsoft.com/playwright:v1.66.0-noble';
export const DEFAULT_MANAGED_BROWSER_CDP_PORT = 9222;

/** Default TTL for approval-bound sandbox execution tokens (also capped in broker). */
export const SANDBOX_APPROVAL_TOKEN_TTL_MS = 60_000;
export const SANDBOX_APPROVAL_TOKEN_MAX_TTL_MS = 10 * 60 * 1000;

const FORBIDDEN_SANDBOX_ENV_KEYS = new Set([
  'AILORA_MASTER_KEY',
  'AILORA_BROKER_SECRET',
  'AILORA_BACKUP_PASSPHRASE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'DOCKER_HOST',
]);

export const WorkspaceSubdirSchema = z
  .string()
  .regex(/^tasks\/[a-zA-Z0-9_-]+$/)
  .refine((value) => !value.includes('..') && !value.includes('\0'), {
    message: 'workspace_subdir must stay cleanly under tasks/<run-id>',
  });

/** ADR-0069 Phase 2 clean-room sandbox profiles (starting values; Probe B calibrates). */
export const SandboxProfileSchema = z.enum(['light', 'build', 'browser']);
export type SandboxProfile = z.infer<typeof SandboxProfileSchema>;

export const BrokerNetworkProfileSchema = z.enum(['none', 'build', 'package', 'egress']);
export type BrokerNetworkProfile = z.infer<typeof BrokerNetworkProfileSchema>;

export const SANDBOX_PROFILE_PRESETS = {
  light: { memory_mb: 256, cpus: 1.0, pids_limit: 64, scratch_mb: 64, timeout_ms: 60_000 },
  // A 2 GiB cgroup can OOM when a Node writer fills a near-1 GiB tmpfs while Vite/esbuild runs.
  build: { memory_mb: 3072, cpus: 2.0, pids_limit: 256, scratch_mb: 1024, timeout_ms: 600_000 },
  browser: { memory_mb: 1024, cpus: 1.5, pids_limit: 192, scratch_mb: 256, timeout_ms: 300_000 },
} as const satisfies Record<
  SandboxProfile,
  {
    readonly memory_mb: number;
    readonly cpus: number;
    readonly pids_limit: number;
    readonly scratch_mb: number;
    readonly timeout_ms: number;
  }
>;

const SandboxMountSubdirSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^(?:tasks\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)?|artifacts\/[a-zA-Z0-9_-]+)$/)
  .refine((value) => !value.includes('..') && !value.includes('\0'), {
    message: 'Sandbox mount subdir must stay cleanly under tasks/... or artifacts/...',
  });

const SandboxEvidenceSubdirSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^tasks\/[a-zA-Z0-9_-]+-evidence$/)
  .refine((value) => !value.includes('..') && !value.includes('\0'), {
    message: 'evidence_subdir must stay cleanly under tasks/<run-id>-evidence',
  });

export const SandboxMountsSchema = z
  .object({
    artifact_subdir: SandboxMountSubdirSchema.optional(),
    scratch_mb: z.number().int().min(16).max(4096).optional(),
    evidence_subdir: SandboxEvidenceSubdirSchema.optional(),
  })
  .strict();
export type SandboxMounts = z.infer<typeof SandboxMountsSchema>;

const EgressHostSchema = z
  .string()
  .min(1)
  .max(253)
  .refine(
    (value) =>
      value === '*' ||
      (/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
        value,
      ) &&
        !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value.replace(/^\*\./, '')) &&
        !value.includes(':') &&
        !value.endsWith('.')),
    'egress_allowlist entries must be "*" or normalized lowercase hostnames (no IP literals)',
  );

export const EgressAllowlistSchema = z.array(EgressHostSchema).min(1).max(64);

/** ADR-0062: controlled plugin snapshot read-only mount + persistent plugin-data mount. */
export const PluginMountSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(64)
      .regex(
        /^(?=.{1,64}$)(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/,
        'Invalid plugin name',
      ),
    cwd: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => {
        const clean = value.replace(/\\/g, '/');
        return (
          !clean.startsWith('/') &&
          !clean.includes('\0') &&
          !clean.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
        );
      }, 'Plugin mount cwd must be a clean relative path inside the plugin root')
      .optional(),
    data_quota_mb: z.number().int().min(1).max(512).optional(),
  })
  .strict();
export type PluginMount = z.infer<typeof PluginMountSchema>;

/** ADR-0122 + ADR-0124 WS2: Canonical read-only skill/plugin mount roots and env vars inside sandboxes. */
export const SANDBOX_SKILLS_MOUNT_ROOT = '/skills' as const;
export const SANDBOX_SKILLS_ENV_VAR = 'AILORA_SKILLS_DIR' as const;
export const SANDBOX_CLAUDE_PLUGIN_ROOT_ENV_VAR = 'CLAUDE_PLUGIN_ROOT' as const;

const SKILL_MOUNT_KEY_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

/**
 * ADR-0122: Cross-run persistent read-only skill asset mount descriptor.
 * Mounted read-only (`--ro-bind` / Docker `:ro`) under `/skills/<mount_name>` (or safe read-only
 * `AILORA_SKILLS_DIR` mapping on non-bwrap hosts) without ever exposing vault, DB, or other runs.
 */
export const SkillMountSchema = z
  .object({
    plugin_name: z
      .string()
      .min(1)
      .max(64)
      .regex(
        /^(?=.{1,64}$)(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/,
        'Invalid plugin name',
      ),
    skill_key: z
      .string()
      .min(1)
      .max(64)
      .regex(SKILL_MOUNT_KEY_PATTERN, 'Invalid skill key')
      .refine((v) => !v.includes('..'), 'Invalid skill key'),
    mount_name: z
      .string()
      .min(1)
      .max(64)
      .regex(SKILL_MOUNT_KEY_PATTERN, 'Invalid mount name')
      .refine((v) => !v.includes('..'), 'Invalid mount name')
      .optional(),
    read_only: z.literal(true).default(true),
  })
  .strict();
export type SkillMount = z.infer<typeof SkillMountSchema>;

export const SandboxUseCaseSchema = z.string().regex(/^[a-z][a-z0-9_]{2,63}$/);

export const SafeSandboxEnvSchema = z.record(
  z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]{0,63}$/)
    .refine((key) => !FORBIDDEN_SANDBOX_ENV_KEYS.has(key), {
      message: 'Privileged host secret environment variable cannot enter sandbox',
    }),
  z.string().max(4096),
);

/** Mandatory broker authorization metadata signed by core after ActionAuthorizer succeeds. */
export const BrokerApprovalEnvelopeSchema = z
  .object({
    use_case: SandboxUseCaseSchema,
    approval_id: z.string().min(1).max(160),
    approval_expires_at_ms: z.number().int().positive(),
    approval_token: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export type BrokerApprovalEnvelope = z.infer<typeof BrokerApprovalEnvelopeSchema>;

export const BrokerExecRequestSchema = z
  .object({
    job_id: z.string().regex(/^[a-zA-Z0-9_-]{3,64}$/),
    run_id: z.string().regex(/^[a-zA-Z0-9_-]{3,64}$/),
    image: z.string().min(1).max(200),
    command: z.array(z.string().min(1).max(4096)).min(1).max(64),
    env_safe: SafeSandboxEnvSchema.default({}),
    timeout_ms: z.number().int().min(1000).max(600_000).optional(),
    memory_mb: z.number().int().min(64).max(4096).optional(),
    cpus: z.number().min(0.25).max(4.0).optional(),
    pids_limit: z.number().int().min(16).max(512).optional(),
    workspace_subdir: WorkspaceSubdirSchema,
    stdin_text: z
      .string()
      .max(512 * 1024)
      .optional(),
    sandbox_profile: SandboxProfileSchema.optional(),
    mounts: SandboxMountsSchema.optional(),
    network_profile: BrokerNetworkProfileSchema.optional(),
    egress_allowlist: EgressAllowlistSchema.optional(),
    package_cache: z.boolean().optional(),
    plugin_mount: PluginMountSchema.optional(),
    /** ADR-0122: Persistent read-only mounted skill directories shared across worker runs. */
    skill_mounts: z.array(SkillMountSchema).max(32).optional(),
    /** ADR-0069 Phase 3: no /workspace:rw mount; only /artifact:ro, /scratch, /evidence + network none. */
    clean_room: z.boolean().optional(),
    ...BrokerApprovalEnvelopeSchema.shape,
  })
  .strict();

export type BrokerExecRequest = z.infer<typeof BrokerExecRequestSchema>;

export type ResolvedSandboxLimits = {
  readonly memory_mb: number;
  readonly cpus: number;
  readonly pids_limit: number;
  readonly timeout_ms: number;
  readonly scratch_mb: number;
  readonly network_profile: BrokerNetworkProfile;
  readonly egress_allowlist?: readonly string[];
};

const LEGACY_EXEC_LIMITS = {
  memory_mb: 256,
  cpus: 1.0,
  pids_limit: 64,
  timeout_ms: 60_000,
  scratch_mb: 64,
} as const;
const LEGACY_JOB_LIMITS = {
  memory_mb: 512,
  cpus: 1.0,
  pids_limit: 128,
  timeout_ms: 600_000,
  scratch_mb: 64,
} as const;

function resolveSandboxLimits(
  req: {
    readonly sandbox_profile?: SandboxProfile | undefined;
    readonly memory_mb?: number | undefined;
    readonly cpus?: number | undefined;
    readonly pids_limit?: number | undefined;
    readonly timeout_ms?: number | undefined;
    readonly mounts?: SandboxMounts | undefined;
    readonly network_profile?: BrokerNetworkProfile | undefined;
    readonly egress_allowlist?: readonly string[] | undefined;
  },
  legacy: typeof LEGACY_EXEC_LIMITS | typeof LEGACY_JOB_LIMITS,
): ResolvedSandboxLimits {
  const preset = req.sandbox_profile ? SANDBOX_PROFILE_PRESETS[req.sandbox_profile] : undefined;
  return {
    memory_mb: req.memory_mb ?? preset?.memory_mb ?? legacy.memory_mb,
    cpus: req.cpus ?? preset?.cpus ?? legacy.cpus,
    pids_limit: req.pids_limit ?? preset?.pids_limit ?? legacy.pids_limit,
    timeout_ms: req.timeout_ms ?? preset?.timeout_ms ?? legacy.timeout_ms,
    scratch_mb: req.mounts?.scratch_mb ?? preset?.scratch_mb ?? legacy.scratch_mb,
    network_profile: req.network_profile ?? 'none',
    ...(req.egress_allowlist ? { egress_allowlist: [...req.egress_allowlist] } : {}),
  };
}

export type ResolvedBrokerExecRequest = Omit<
  BrokerExecRequest,
  'memory_mb' | 'cpus' | 'pids_limit' | 'timeout_ms' | 'network_profile' | 'mounts'
> & {
  readonly memory_mb: number;
  readonly cpus: number;
  readonly pids_limit: number;
  readonly timeout_ms: number;
  readonly network_profile: BrokerNetworkProfile;
  readonly mounts: SandboxMounts & { readonly scratch_mb: number };
};

/** Resolves profile/legacy defaults and always materializes the tmpfs scratch quota. */
export function resolveBrokerExecRequest(
  req: Omit<BrokerExecRequest, 'approval_token'> | BrokerExecRequest,
): ResolvedBrokerExecRequest {
  const limits = resolveSandboxLimits(req, LEGACY_EXEC_LIMITS);
  return {
    ...req,
    memory_mb: limits.memory_mb,
    cpus: limits.cpus,
    pids_limit: limits.pids_limit,
    timeout_ms: limits.timeout_ms,
    network_profile: limits.network_profile,
    ...(limits.egress_allowlist ? { egress_allowlist: limits.egress_allowlist } : {}),
    mounts: {
      ...(req.mounts ?? {}),
      scratch_mb: limits.scratch_mb,
    },
  } as ResolvedBrokerExecRequest;
}

export const BrokerExecInputSchema = BrokerExecRequestSchema.omit({
  use_case: true,
  approval_id: true,
  approval_expires_at_ms: true,
  approval_token: true,
});
export type BrokerExecInput = z.infer<typeof BrokerExecInputSchema>;

/**
 * Canonical signing payload for exec requests. Field order and env key order are fixed so
 * core and broker compute identical bytes without depending on object insertion order.
 * The token itself is excluded; every immutable execution field is included.
 */
export function buildBrokerExecApprovalPayload(
  req: Omit<BrokerExecRequest, 'approval_token'>,
): string {
  const envSafe: Record<string, string> = {};
  for (const key of Object.keys(req.env_safe).sort()) {
    envSafe[key] = req.env_safe[key]!;
  }
  const resolved = resolveBrokerExecRequest(req);
  return JSON.stringify({
    v: 1,
    operation: 'exec',
    job_id: resolved.job_id,
    run_id: resolved.run_id,
    image: resolved.image,
    command: resolved.command,
    env_safe: envSafe,
    timeout_ms: resolved.timeout_ms,
    memory_mb: resolved.memory_mb,
    cpus: resolved.cpus,
    pids_limit: resolved.pids_limit,
    workspace_subdir: resolved.workspace_subdir,
    stdin_text: resolved.stdin_text ?? null,
    sandbox_profile: resolved.sandbox_profile ?? null,
    mounts: {
      artifact_subdir: resolved.mounts.artifact_subdir ?? null,
      scratch_mb: resolved.mounts.scratch_mb,
      evidence_subdir: resolved.mounts.evidence_subdir ?? null,
    },
    network_profile: resolved.network_profile,
    egress_allowlist: resolved.egress_allowlist
      ? [...new Set(resolved.egress_allowlist)].sort()
      : null,
    package_cache: resolved.package_cache === true,
    plugin_mount: resolved.plugin_mount
      ? {
          name: resolved.plugin_mount.name,
          cwd: resolved.plugin_mount.cwd ?? null,
          data_quota_mb: resolved.plugin_mount.data_quota_mb ?? null,
        }
      : null,
    ...(resolved.skill_mounts && resolved.skill_mounts.length > 0
      ? {
          skill_mounts: [...resolved.skill_mounts]
            .map((mount) => ({
              plugin_name: mount.plugin_name,
              skill_key: mount.skill_key,
              mount_name: mount.mount_name ?? mount.skill_key,
              read_only: true as const,
            }))
            .sort((a, b) =>
              `${a.plugin_name}/${a.skill_key}`.localeCompare(`${b.plugin_name}/${b.skill_key}`),
            ),
        }
      : {}),
    ...(resolved.clean_room === true ? { clean_room: true } : {}),
    use_case: resolved.use_case,
    approval_id: resolved.approval_id,
    approval_expires_at_ms: resolved.approval_expires_at_ms,
  });
}

export const BrokerExecResponseSchema = z
  .object({
    job_id: z.string(),
    exit_code: z.number().int().nullable(),
    timed_out: z.boolean(),
    oom_killed: z.boolean(),
    stdout: z.string(),
    stderr: z.string(),
    truncated: z.boolean(),
    duration_ms: z.number().int().nonnegative(),
  })
  .strict();

export type BrokerExecResponse = z.infer<typeof BrokerExecResponseSchema>;

/** Persistent sandbox shell job start request (`ADR-0034`). */
export const BrokerJobStartRequestSchema = z
  .object({
    job_id: z.string().regex(/^[a-zA-Z0-9_-]{3,64}$/),
    run_id: z.string().regex(/^[a-zA-Z0-9_-]{3,64}$/),
    image: z.string().min(1).max(200),
    command: z.array(z.string().min(1).max(4096)).min(1).max(64).default(['sh']),
    env_safe: SafeSandboxEnvSchema.default({}),
    memory_mb: z.number().int().min(64).max(4096).optional(),
    cpus: z.number().min(0.25).max(4.0).optional(),
    pids_limit: z.number().int().min(16).max(512).optional(),
    workspace_subdir: WorkspaceSubdirSchema,
    ttl_ms: z.number().int().min(1000).max(3_600_000).optional(),
    sandbox_profile: SandboxProfileSchema.optional(),
    mounts: SandboxMountsSchema.optional(),
    network_profile: BrokerNetworkProfileSchema.optional(),
    egress_allowlist: EgressAllowlistSchema.optional(),
    package_cache: z.boolean().optional(),
    plugin_mount: PluginMountSchema.optional(),
    /** ADR-0122: Persistent read-only mounted skill directories shared across worker runs. */
    skill_mounts: z.array(SkillMountSchema).max(32).optional(),
    /** ADR-0069 Phase 3: no /workspace:rw mount; only /artifact:ro, /scratch, /evidence + network none. */
    clean_room: z.boolean().optional(),
    ...BrokerApprovalEnvelopeSchema.shape,
  })
  .strict();
export type BrokerJobStartRequest = z.infer<typeof BrokerJobStartRequestSchema>;

export type ResolvedBrokerJobStartRequest = Omit<
  BrokerJobStartRequest,
  'memory_mb' | 'cpus' | 'pids_limit' | 'ttl_ms' | 'network_profile' | 'mounts'
> & {
  readonly memory_mb: number;
  readonly cpus: number;
  readonly pids_limit: number;
  readonly ttl_ms: number;
  readonly network_profile: BrokerNetworkProfile;
  readonly mounts: SandboxMounts & { readonly scratch_mb: number };
};

export function resolveBrokerJobStartRequest(
  req: Omit<BrokerJobStartRequest, 'approval_token'> | BrokerJobStartRequest,
): ResolvedBrokerJobStartRequest {
  const limits = resolveSandboxLimits(req, LEGACY_JOB_LIMITS);
  return {
    ...req,
    memory_mb: limits.memory_mb,
    cpus: limits.cpus,
    pids_limit: limits.pids_limit,
    ttl_ms: req.ttl_ms ?? limits.timeout_ms,
    network_profile: limits.network_profile,
    ...(limits.egress_allowlist ? { egress_allowlist: limits.egress_allowlist } : {}),
    mounts: {
      ...(req.mounts ?? {}),
      scratch_mb: limits.scratch_mb,
    },
  } as ResolvedBrokerJobStartRequest;
}

export const BrokerJobStartInputSchema = BrokerJobStartRequestSchema.omit({
  use_case: true,
  approval_id: true,
  approval_expires_at_ms: true,
  approval_token: true,
});
export type BrokerJobStartInput = z.infer<typeof BrokerJobStartInputSchema>;

export function buildBrokerJobStartApprovalPayload(
  req: Omit<BrokerJobStartRequest, 'approval_token'>,
): string {
  const envSafe: Record<string, string> = {};
  for (const key of Object.keys(req.env_safe).sort()) {
    envSafe[key] = req.env_safe[key]!;
  }
  const resolved = resolveBrokerJobStartRequest(req);
  return JSON.stringify({
    v: 1,
    operation: 'job_start',
    job_id: resolved.job_id,
    run_id: resolved.run_id,
    image: resolved.image,
    command: resolved.command,
    env_safe: envSafe,
    memory_mb: resolved.memory_mb,
    cpus: resolved.cpus,
    pids_limit: resolved.pids_limit,
    workspace_subdir: resolved.workspace_subdir,
    ttl_ms: resolved.ttl_ms,
    sandbox_profile: resolved.sandbox_profile ?? null,
    mounts: {
      artifact_subdir: resolved.mounts.artifact_subdir ?? null,
      scratch_mb: resolved.mounts.scratch_mb,
      evidence_subdir: resolved.mounts.evidence_subdir ?? null,
    },
    network_profile: resolved.network_profile,
    egress_allowlist: resolved.egress_allowlist
      ? [...new Set(resolved.egress_allowlist)].sort()
      : null,
    package_cache: resolved.package_cache === true,
    plugin_mount: resolved.plugin_mount
      ? {
          name: resolved.plugin_mount.name,
          cwd: resolved.plugin_mount.cwd ?? null,
          data_quota_mb: resolved.plugin_mount.data_quota_mb ?? null,
        }
      : null,
    ...(resolved.skill_mounts && resolved.skill_mounts.length > 0
      ? {
          skill_mounts: [...resolved.skill_mounts]
            .map((mount) => ({
              plugin_name: mount.plugin_name,
              skill_key: mount.skill_key,
              mount_name: mount.mount_name ?? mount.skill_key,
              read_only: true as const,
            }))
            .sort((a, b) =>
              `${a.plugin_name}/${a.skill_key}`.localeCompare(`${b.plugin_name}/${b.skill_key}`),
            ),
        }
      : {}),
    ...(resolved.clean_room === true ? { clean_room: true } : {}),
    use_case: resolved.use_case,
    approval_id: resolved.approval_id,
    approval_expires_at_ms: resolved.approval_expires_at_ms,
  });
}

export const BrokerJobControlRequestSchema = z
  .object({
    job_id: z.string().regex(/^[a-zA-Z0-9_-]{3,64}$/),
    run_id: z.string().regex(/^[a-zA-Z0-9_-]{3,64}$/),
    ...BrokerApprovalEnvelopeSchema.shape,
    input_text: z
      .string()
      .max(64 * 1024)
      .optional(),
    timeout_ms: z.number().int().min(100).max(120_000).optional(),
  })
  .strict();
export type BrokerJobControlRequest = z.infer<typeof BrokerJobControlRequestSchema>;

export function buildBrokerJobControlApprovalPayload(
  operation: 'job_poll' | 'job_write' | 'job_kill' | 'job_list',
  req: Omit<BrokerJobControlRequest, 'approval_token'>,
): string {
  return JSON.stringify({
    v: 1,
    operation,
    job_id: req.job_id,
    run_id: req.run_id,
    use_case: req.use_case,
    approval_id: req.approval_id,
    approval_expires_at_ms: req.approval_expires_at_ms,
    input_text: req.input_text ?? null,
    timeout_ms: req.timeout_ms ?? null,
  });
}

export const BrokerJobStatusSchema = z.enum(['starting', 'running', 'exited', 'killed', 'failed']);
export type BrokerJobStatus = z.infer<typeof BrokerJobStatusSchema>;

export const BrokerJobStartResponseSchema = z
  .object({
    job_id: z.string(),
    status: BrokerJobStatusSchema,
    started_at: z.string(),
    expires_at: z.string(),
  })
  .strict();
export type BrokerJobStartResponse = z.infer<typeof BrokerJobStartResponseSchema>;

export const BrokerJobPollResponseSchema = z
  .object({
    job_id: z.string(),
    status: BrokerJobStatusSchema,
    exit_code: z.number().int().nullable(),
    output: z.string(),
    output_bytes: z.number().int().nonnegative(),
    output_truncated: z.boolean(),
    ports: z.array(z.number().int().min(1).max(65535)),
    started_at: z.string(),
    ended_at: z.string().nullable(),
    expires_at: z.string(),
  })
  .strict();
export type BrokerJobPollResponse = z.infer<typeof BrokerJobPollResponseSchema>;

export const BrokerJobWriteResponseSchema = z
  .object({
    job_id: z.string(),
    written_bytes: z.number().int().nonnegative(),
  })
  .strict();
export type BrokerJobWriteResponse = z.infer<typeof BrokerJobWriteResponseSchema>;

export const BrokerJobKillResponseSchema = z
  .object({
    job_id: z.string(),
    killed: z.boolean(),
    status: BrokerJobStatusSchema,
  })
  .strict();
export type BrokerJobKillResponse = z.infer<typeof BrokerJobKillResponseSchema>;

export const BrokerJobListResponseSchema = z
  .object({
    jobs: z.array(
      z
        .object({
          job_id: z.string(),
          run_id: z.string(),
          workspace_subdir: z.string(),
          status: BrokerJobStatusSchema,
          started_at: z.string(),
          expires_at: z.string(),
        })
        .strict(),
    ),
  })
  .strict();
export type BrokerJobListResponse = z.infer<typeof BrokerJobListResponseSchema>;

export const BrokerBrowserAcquireRequestSchema = z
  .object({
    lease_owner: z.string().min(1).max(128),
  })
  .strict();

export const BrokerBrowserStateResponseSchema = z
  .object({
    active: z.boolean(),
    refs: z.number().int().nonnegative(),
    max_sessions: z.number().int().positive(),
    idle_reap_ms: z.number().int().positive(),
  })
  .strict();

export type BrokerBrowserStateResponse = z.infer<typeof BrokerBrowserStateResponseSchema>;

export const BrokerDegradedReasonSchema = z.enum([
  'docker_unavailable',
  'sandbox_image_missing',
  'build_egress_invalid',
  'package_registry_missing',
  'package_registry_invalid',
  'egress_proxy_unavailable',
]);
export type BrokerDegradedReason = z.infer<typeof BrokerDegradedReasonSchema>;

export const BrokerBuildProfileSchema = z
  .object({
    enabled: z.boolean(),
    mode: z.enum(['public', 'allowlist', 'disabled']),
    cache_dir: z.string().nullable(),
  })
  .strict();
export type BrokerBuildProfile = z.infer<typeof BrokerBuildProfileSchema>;

export const BrokerPackageProfileSchema = z
  .object({
    enabled: z.boolean(),
    registry_configured: z.boolean(),
    cache_dir: z.string().nullable(),
  })
  .strict();
export type BrokerPackageProfile = z.infer<typeof BrokerPackageProfileSchema>;

export const BrokerBrowserProfileSchema = z
  .object({
    enabled: z.boolean(),
    active: z.boolean(),
    refs: z.number().int().nonnegative(),
    max_sessions: z.number().int().positive(),
    idle_reap_ms: z.number().int().positive(),
  })
  .strict();
export type BrokerBrowserProfile = z.infer<typeof BrokerBrowserProfileSchema>;

export const BrokerEgressProfileSchema = z
  .object({
    enabled: z.boolean(),
    network_name: z.string().nullable(),
    proxy_container: z.string().nullable(),
    proxy_running: z.boolean(),
    active_tokens: z.number().int().nonnegative(),
  })
  .strict();
export type BrokerEgressProfile = z.infer<typeof BrokerEgressProfileSchema>;

export const SandboxExecutionModeSchema = z.enum(['docker_container', 'local_process']);
export type SandboxExecutionMode = z.infer<typeof SandboxExecutionModeSchema>;

export const BrokerHealthResponseSchema = z
  .object({
    status: z.enum(['ok', 'degraded']),
    execution_mode: SandboxExecutionModeSchema.optional(),
    os_sandbox_active: z.boolean().optional(),
    os_sandbox_reason: z.string().optional(),
    windows_posix_shell_available: z.boolean().optional(),
    windows_posix_shell_reason: z.string().optional(),
    active_jobs: z.number().int().nonnegative(),
    max_concurrent_jobs: z.number().int().positive(),
    browser_active: z.boolean(),
    docker_ready: z.boolean(),
    sandbox_image_present: z.boolean(),
    degraded_reasons: z.array(BrokerDegradedReasonSchema),
    build_profile: BrokerBuildProfileSchema.optional(),
    package_profile: BrokerPackageProfileSchema,
    browser_profile: BrokerBrowserProfileSchema,
    egress_profile: BrokerEgressProfileSchema,
  })
  .strict();

export type BrokerHealthResponse = z.infer<typeof BrokerHealthResponseSchema>;

/** Core-side cached readiness/last-probe diagnostics exposed as `runtime` on `GET /api/settings`. */
export const SandboxBrokerStatusSchema = z.enum([
  'not_configured',
  'unchecked',
  'ready',
  'degraded',
  'unavailable',
]);
export type SandboxBrokerStatus = z.infer<typeof SandboxBrokerStatusSchema>;

export const SandboxRuntimeStatusSchema = z
  .object({
    configured: z.boolean(),
    sandbox_ready: z.boolean(),
    execution_mode: SandboxExecutionModeSchema.optional(),
    os_sandbox_active: z.boolean().optional(),
    os_sandbox_reason: z.string().optional(),
    windows_posix_shell_available: z.boolean().optional(),
    windows_posix_shell_reason: z.string().optional(),
    broker_status: SandboxBrokerStatusSchema,
    docker_ready: z.boolean().nullable(),
    sandbox_image_present: z.boolean().nullable(),
    degraded_reasons: z.array(z.string()),
    build_profile: BrokerBuildProfileSchema.nullable().optional(),
    egress_profile: BrokerEgressProfileSchema.nullable().optional(),
    package_profile: BrokerPackageProfileSchema.nullable(),
    last_checked_at: z.string().nullable(),
  })
  .strict();
export type SandboxRuntimeStatus = z.infer<typeof SandboxRuntimeStatusSchema>;

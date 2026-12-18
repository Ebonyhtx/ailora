import { z } from 'zod';

/** Single source of truth for the sandbox image; broker allowlists remain the execution authority. */
export const DEFAULT_SANDBOX_IMAGE = 'ghcr.io/ebonyhtx/ailora-sandbox:latest';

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
    timeout_ms: z.number().int().min(1000).max(600_000).default(60_000),
    memory_mb: z.number().int().min(64).max(1024).default(256),
    cpus: z.number().min(0.25).max(2.0).default(1.0),
    pids_limit: z.number().int().min(16).max(256).default(64),
    workspace_subdir: WorkspaceSubdirSchema,
    stdin_text: z
      .string()
      .max(512 * 1024)
      .optional(),
    network_profile: z.enum(['none', 'package']).optional(),
    package_cache: z.boolean().optional(),
    plugin_mount: PluginMountSchema.optional(),
    ...BrokerApprovalEnvelopeSchema.shape,
  })
  .strict();

export type BrokerExecRequest = z.infer<typeof BrokerExecRequestSchema>;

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
  return JSON.stringify({
    v: 1,
    operation: 'exec',
    job_id: req.job_id,
    run_id: req.run_id,
    image: req.image,
    command: req.command,
    env_safe: envSafe,
    timeout_ms: req.timeout_ms,
    memory_mb: req.memory_mb,
    cpus: req.cpus,
    pids_limit: req.pids_limit,
    workspace_subdir: req.workspace_subdir,
    stdin_text: req.stdin_text ?? null,
    network_profile: req.network_profile ?? 'none',
    package_cache: req.package_cache === true,
    plugin_mount: req.plugin_mount
      ? {
          name: req.plugin_mount.name,
          cwd: req.plugin_mount.cwd ?? null,
          data_quota_mb: req.plugin_mount.data_quota_mb ?? null,
        }
      : null,
    use_case: req.use_case,
    approval_id: req.approval_id,
    approval_expires_at_ms: req.approval_expires_at_ms,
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
    memory_mb: z.number().int().min(64).max(1024).default(512),
    cpus: z.number().min(0.25).max(2.0).default(1.0),
    pids_limit: z.number().int().min(16).max(256).default(128),
    workspace_subdir: WorkspaceSubdirSchema,
    ttl_ms: z.number().int().min(1000).max(3_600_000).default(600_000),
    ...BrokerApprovalEnvelopeSchema.shape,
  })
  .strict();
export type BrokerJobStartRequest = z.infer<typeof BrokerJobStartRequestSchema>;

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
  return JSON.stringify({
    v: 1,
    operation: 'job_start',
    job_id: req.job_id,
    run_id: req.run_id,
    image: req.image,
    command: req.command,
    env_safe: envSafe,
    memory_mb: req.memory_mb,
    cpus: req.cpus,
    pids_limit: req.pids_limit,
    workspace_subdir: req.workspace_subdir,
    ttl_ms: req.ttl_ms,
    use_case: req.use_case,
    approval_id: req.approval_id,
    approval_expires_at_ms: req.approval_expires_at_ms,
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
    idle_reap_ms: z.number().int().positive(),
  })
  .strict();

export type BrokerBrowserStateResponse = z.infer<typeof BrokerBrowserStateResponseSchema>;

export const BrokerDegradedReasonSchema = z.enum([
  'docker_unavailable',
  'sandbox_image_missing',
  'package_registry_missing',
  'package_registry_invalid',
]);
export type BrokerDegradedReason = z.infer<typeof BrokerDegradedReasonSchema>;

export const BrokerPackageProfileSchema = z
  .object({
    enabled: z.boolean(),
    registry_configured: z.boolean(),
    cache_dir: z.string().nullable(),
  })
  .strict();
export type BrokerPackageProfile = z.infer<typeof BrokerPackageProfileSchema>;

export const BrokerHealthResponseSchema = z
  .object({
    status: z.enum(['ok', 'degraded']),
    active_jobs: z.number().int().nonnegative(),
    max_concurrent_jobs: z.number().int().positive(),
    browser_active: z.boolean(),
    docker_ready: z.boolean(),
    sandbox_image_present: z.boolean(),
    degraded_reasons: z.array(BrokerDegradedReasonSchema),
    package_profile: BrokerPackageProfileSchema,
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
    broker_status: SandboxBrokerStatusSchema,
    docker_ready: z.boolean().nullable(),
    sandbox_image_present: z.boolean().nullable(),
    degraded_reasons: z.array(z.string()),
    package_profile: BrokerPackageProfileSchema.nullable(),
    last_checked_at: z.string().nullable(),
  })
  .strict();
export type SandboxRuntimeStatus = z.infer<typeof SandboxRuntimeStatusSchema>;

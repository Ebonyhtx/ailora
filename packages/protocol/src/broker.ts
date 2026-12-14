import { z } from 'zod';

/** Single source of truth for the sandbox image; broker allowlists remain the execution authority. */
export const DEFAULT_SANDBOX_IMAGE = 'ghcr.io/ebonyhtx/ailora-sandbox:latest';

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

export const SafeSandboxEnvSchema = z.record(
  z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]{0,63}$/)
    .refine((key) => !FORBIDDEN_SANDBOX_ENV_KEYS.has(key), {
      message: 'Privileged host secret environment variable cannot enter sandbox',
    }),
  z.string().max(4096),
);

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
  })
  .strict();

export type BrokerExecRequest = z.infer<typeof BrokerExecRequestSchema>;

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

export const BrokerHealthResponseSchema = z
  .object({
    status: z.literal('ok'),
    active_jobs: z.number().int().nonnegative(),
    max_concurrent_jobs: z.number().int().positive(),
    browser_active: z.boolean(),
  })
  .strict();

export type BrokerHealthResponse = z.infer<typeof BrokerHealthResponseSchema>;

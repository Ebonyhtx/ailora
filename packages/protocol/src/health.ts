import { z } from 'zod';

/** Single disk-pressure threshold source shared by housekeeping and health diagnostics (ADR-0068). */
export const DISK_WARN_PCT = 80;
export const DISK_CRIT_PCT = 90;

export const DiskStateSchema = z.enum(['ok', 'warn', 'crit', 'unknown']);
export type DiskState = z.infer<typeof DiskStateSchema>;

export const DiskHealthSchema = z
  .object({
    usage_pct: z.number().min(0).max(100).nullable(),
    warn_pct: z.number().min(0).max(100),
    crit_pct: z.number().min(0).max(100),
    state: DiskStateSchema,
  })
  .strict();
export type DiskHealth = z.infer<typeof DiskHealthSchema>;

export const LitestreamHealthSchema = z
  .object({
    configured: z.boolean(),
    lag_sec: z.number().nonnegative().nullable(),
  })
  .strict();
export type LitestreamHealth = z.infer<typeof LitestreamHealthSchema>;

export const SqliteHealthSchema = z
  .object({
    database_bytes: z.number().int().nonnegative(),
    wal_bytes: z.number().int().nonnegative(),
  })
  .strict();
export type SqliteHealth = z.infer<typeof SqliteHealthSchema>;

/**
 * Authenticated operational diagnostics (`GET /api/system/health`). Public `/healthz` intentionally
 * exposes only lightweight state (`disk_state`, `litestream_configured`, `sandbox_ready`).
 */
export const ModelConfigHealthSchema = z
  .object({
    ok: z.boolean(),
    error_code: z.enum(['ERR_MODEL_CONFIG_CORRUPT']).nullable(),
  })
  .strict();
export type ModelConfigHealth = z.infer<typeof ModelConfigHealthSchema>;

export const OpsHealthResponseSchema = z
  .object({
    ok: z.literal(true),
    brain: z.literal('ok'),
    journal_mode: z.string(),
    active_runs: z.number().int().nonnegative(),
    disk: DiskHealthSchema,
    litestream: LitestreamHealthSchema,
    sqlite: SqliteHealthSchema,
    sandbox_ready: z.boolean(),
    model_config: ModelConfigHealthSchema,
  })
  .strict();
export type OpsHealthResponse = z.infer<typeof OpsHealthResponseSchema>;

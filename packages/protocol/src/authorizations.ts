import { z } from 'zod';
import { AutonomyGrantViewSchema, PermissionActivityViewSchema } from './autonomy.js';

/**
 * Unified authorization list (ADR-0053 amended by ADR-0083). The only active long-lived
 * authorization ledger is `autonomy_grants`; payment range pre-approvals are managed by the
 * payment flow and are not user-facing capability entries.
 */
export const AuthorizationEntrySchema = AutonomyGrantViewSchema;
export type AuthorizationEntry = z.infer<typeof AuthorizationEntrySchema>;

export const AuthorizationListSchema = z
  .object({
    items: z.array(AuthorizationEntrySchema).max(500),
    recent_activity: z.array(PermissionActivityViewSchema).max(20).default([]),
  })
  .strict();
export type AuthorizationList = z.infer<typeof AuthorizationListSchema>;

export const AuthorizationRevokeResultSchema = z
  .object({
    ok: z.literal(true),
    id: z.string().min(1).max(128),
    kind: z.literal('autonomy_grant'),
    revoked_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type AuthorizationRevokeResult = z.infer<typeof AuthorizationRevokeResultSchema>;

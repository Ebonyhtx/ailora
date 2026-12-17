import { z } from 'zod';

/**
 * ADR-0053 unified authorization view (5.1-2). Read-only projection over the underlying
 * capability_grants / approval_preapprovals / browser_session_grants tables. Settings renders
 * this single list directly instead of unioning source tables on the client.
 */
export const AUTHORIZATION_KINDS = [
  'capability_grant',
  'preapproval',
  'browser_session_grant',
] as const;
export const AuthorizationKindSchema = z.enum(AUTHORIZATION_KINDS);
export type AuthorizationKind = z.infer<typeof AuthorizationKindSchema>;

export const AuthorizationEntrySchema = z
  .object({
    id: z.string().min(1).max(128),
    kind: AuthorizationKindSchema,
    connector: z.string().min(1).max(80),
    destination: z.string().min(1).max(256),
    destination_label_zh: z.string().min(1).max(256),
    destination_label_en: z.string().min(1).max(256),
    use_case: z.string().min(1).max(120),
    expires_at: z.string().datetime({ offset: true }).nullable(),
    max_actions: z.number().int().nonnegative().nullable(),
    used_count: z.number().int().nonnegative().nullable(),
    remaining_actions: z.number().int().nonnegative().nullable(),
    routine_id: z.string().min(1).max(128).nullable(),
    run_id: z.string().min(1).max(128).nullable(),
    site: z.string().min(1).max(256).nullable(),
    action_class: z.enum(['click', 'type']).nullable(),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type AuthorizationEntry = z.infer<typeof AuthorizationEntrySchema>;

export const AuthorizationListSchema = z
  .object({
    items: z.array(AuthorizationEntrySchema).max(500),
  })
  .strict();
export type AuthorizationList = z.infer<typeof AuthorizationListSchema>;

export const AuthorizationRevokeResultSchema = z
  .object({
    ok: z.literal(true),
    id: z.string().min(1).max(128),
    kind: AuthorizationKindSchema,
    revoked_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type AuthorizationRevokeResult = z.infer<typeof AuthorizationRevokeResultSchema>;

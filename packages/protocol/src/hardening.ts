import { z } from 'zod';

export const ConnectorPolicyModeSchema = z.enum(['allow', 'ask', 'deny']);
export type ConnectorPolicyMode = z.infer<typeof ConnectorPolicyModeSchema>;

export const ConnectorPolicySchema = z
  .object({
    connector: z.string().min(1).max(80),
    mode: ConnectorPolicyModeSchema,
    updated_by: z.string().min(1).max(128),
    updated_at: z.string(),
  })
  .strict();
export type ConnectorPolicy = z.infer<typeof ConnectorPolicySchema>;

export const ConnectorPolicyUpsertSchema = z
  .object({
    mode: ConnectorPolicyModeSchema,
  })
  .strict();
export type ConnectorPolicyUpsert = z.infer<typeof ConnectorPolicyUpsertSchema>;

export const ApprovalPreapprovalSchema = z
  .object({
    id: z.string().min(1).max(128),
    connector: z.string().min(1).max(80),
    destination: z.string().min(1).max(256),
    use_case: z.string().min(1).max(120),
    merchant: z.string().max(160).nullable(),
    max_amount_usd: z.number().positive().nullable(),
    currency: z.string().min(3).max(8),
    constraints: z.record(z.unknown()),
    expires_at: z.string(),
    granted_by_device_id: z.string().nullable(),
    revoked_at: z.string().nullable(),
    created_at: z.string(),
    routine_id: z.string().min(1).max(128).nullable().optional(),
    max_actions: z.number().int().positive().nullable().optional(),
    used_count: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ApprovalPreapproval = z.infer<typeof ApprovalPreapprovalSchema>;

export const ApprovalPreapprovalCreateSchema = z
  .object({
    connector: z.string().min(1).max(80),
    destination: z.string().min(1).max(256),
    use_case: z.string().min(1).max(120),
    merchant: z.string().min(1).max(160).optional(),
    max_amount_usd: z.number().positive().optional(),
    currency: z.string().min(3).max(8).default('USD'),
    constraints: z.record(z.unknown()).default({}),
    expires_at: z.string().datetime({ offset: true }),
    routine_id: z.string().min(1).max(128).optional(),
    max_actions: z.number().int().min(1).max(5000).optional(),
  })
  .strict();
export type ApprovalPreapprovalCreate = z.infer<typeof ApprovalPreapprovalCreateSchema>;

export const ReceiptClaimSchema = z
  .object({
    claim_id: z.string(),
    topic: z.string(),
    text: z.string(),
    source_quote: z.string(),
    source_uri: z.string().nullable(),
    source_message_id: z.string().nullable(),
    status: z.string(),
    version: z.number().int(),
  })
  .strict();

export const MessageReceiptSchema = z
  .object({
    message_id: z.string(),
    thread_id: z.string(),
    role: z.string(),
    created_at: z.string(),
    text: z.string(),
    cited_claim_ids: z.array(z.string()),
    cited_claims: z.array(ReceiptClaimSchema),
    provenance: z
      .object({
        run_id: z.string().nullable(),
        run_status: z.string().nullable(),
        steps_total: z.number().int().nonnegative(),
        sources: z.array(z.string()),
        attachments: z.array(z.record(z.unknown())),
        approval_ids: z.array(z.string()),
      })
      .strict(),
    note: z.string(),
  })
  .strict();
export type MessageReceipt = z.infer<typeof MessageReceiptSchema>;

export const CapabilityDescriptorSchema = z
  .object({
    id: z.string().min(1).max(120),
    kind: z.enum(['connector', 'browser', 'mcp', 'skill', 'tool']),
    name: z.string().min(1).max(120),
    summary: z.string().min(1).max(400),
    status: z.enum(['ready', 'needs_auth', 'disabled', 'planned']),
    policy: ConnectorPolicyModeSchema.optional(),
    schema_version: z.string().optional(),
  })
  .strict();
export type CapabilityDescriptor = z.infer<typeof CapabilityDescriptorSchema>;

export const CapabilityDetailSchema = CapabilityDescriptorSchema.extend({
  docs_md: z.string(),
  tool_schema: z.record(z.unknown()).nullable(),
  actions: z.array(z.string()),
}).strict();
export type CapabilityDetail = z.infer<typeof CapabilityDetailSchema>;

export const DrainStatusSchema = z
  .object({
    draining: z.boolean(),
    checkpointed: z.boolean().optional(),
    active_runs: z.number().int().nonnegative().optional(),
    note: z.string().optional(),
  })
  .strict();
export type DrainStatus = z.infer<typeof DrainStatusSchema>;

export const McpOAuthStartSchema = z
  .object({
    redirect_uri: z.string().url(),
  })
  .strict();

export const McpOAuthStartResponseSchema = z
  .object({
    session_id: z.string(),
    authorization_url: z.string().url(),
    state: z.string(),
    code_challenge: z.string(),
    code_challenge_method: z.literal('S256'),
    resource_indicator: z.string().url(),
    expires_at: z.string(),
  })
  .strict();
export type McpOAuthStartResponse = z.infer<typeof McpOAuthStartResponseSchema>;

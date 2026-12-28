import { z } from 'zod';

/**
 * Controlled email capability contracts (ADR-0083 Phase 2, extended by ADR-0100).
 * Outbound mail is plain text only: attachments and HTML bodies are rejected at the
 * strict schema boundary. Multi-provider accounts support traditional SMTP alongside
 * no-card bidirectional agent mail channels (Resend, AgentMail) with cryptographic
 * webhook signature + SPF/DKIM/DMARC verification for owner-bound email routing.
 */

const PLAIN_EMAIL_RE = /^[^@\s<>()",;:]+@[^@\s<>()",;:]+\.[^@\s<>()",;:]+$/;
const SVIX_WEBHOOK_SECRET_RE = /^whsec_[A-Za-z0-9+/=_-]{16,512}$/;

/** Hard wire-byte limit enforced before parsing public inbound email webhooks (ADR-0100). */
export const INBOUND_EMAIL_MAX_WEBHOOK_BYTES = 1024 * 1024;

export function containsControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function normalizeEmailAddress(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length < 3 || trimmed.length > 254) return null;
  if (trimmed.includes('*') || trimmed.includes('?') || trimmed.includes('://')) return null;
  if (containsControlCharacters(trimmed)) return null;
  if (!PLAIN_EMAIL_RE.test(trimmed)) return null;
  const [local, domain] = trimmed.split('@');
  if (!local || !domain || local.length > 64) return null;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return null;
  return trimmed;
}

export function isValidSvixWebhookSecret(raw: string): boolean {
  const trimmed = raw.trim();
  if (containsControlCharacters(trimmed)) return false;
  return SVIX_WEBHOOK_SECRET_RE.test(trimmed);
}

export const EmailProviderSchema = z.enum(['smtp', 'resend', 'agentmail']);
export type EmailProvider = z.infer<typeof EmailProviderSchema>;

export const EmailInboundTrustSchema = z.enum([
  'owner_verified',
  'owner_unverified',
  'external_untrusted',
]);
export type EmailInboundTrust = z.infer<typeof EmailInboundTrustSchema>;

export const EmailInboundDispositionSchema = z.enum([
  'routed_branch',
  'routed_main',
  'digest_only',
  'ignored',
]);
export type EmailInboundDisposition = z.infer<typeof EmailInboundDispositionSchema>;

export const EmailAuthVerdictSchema = z.enum([
  'pass',
  'fail',
  'softfail',
  'neutral',
  'none',
  'temperror',
  'permerror',
  'unknown',
]);
export type EmailAuthVerdict = z.infer<typeof EmailAuthVerdictSchema>;

export const EMAIL_PROVIDER_ENDPOINT_DEFAULTS: Readonly<
  Record<
    Exclude<EmailProvider, 'smtp'>,
    { readonly host: string; readonly port: number; readonly secure: true }
  >
> = {
  resend: { host: 'api.resend.com', port: 443, secure: true },
  agentmail: { host: 'api.agentmail.to', port: 443, secure: true },
};

export function resolveEmailProviderEndpoint(
  provider: EmailProvider,
): { readonly host: string; readonly port: number; readonly secure: true } | null {
  if (provider === 'smtp') return null;
  return EMAIL_PROVIDER_ENDPOINT_DEFAULTS[provider];
}

export const PlainEmailAddressSchema = z
  .string()
  .min(3)
  .max(254)
  .transform((value, ctx) => {
    const normalized = normalizeEmailAddress(value);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'recipient must be a plain email address',
      });
      return z.NEVER;
    }
    return normalized;
  });

const WebhookSecretInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(isValidSvixWebhookSecret, {
    message: 'webhook_secret must be a valid whsec_ signing secret',
  });

export const EmailSendInputSchema = z
  .object({
    account_id: z.string().min(1).max(128).optional(),
    to: z.array(PlainEmailAddressSchema).min(1).max(50),
    cc: z.array(PlainEmailAddressSchema).max(50).optional(),
    bcc: z.array(PlainEmailAddressSchema).max(50).optional(),
    subject: z.string().trim().min(1).max(500),
    body_text: z.string().min(1).max(100_000),
  })
  .strict();
export type EmailSendInput = z.infer<typeof EmailSendInputSchema>;

export const EmailAccountCreateSchema = z
  .object({
    provider: EmailProviderSchema.default('smtp'),
    address: PlainEmailAddressSchema,
    display_name: z.string().trim().max(120).default(''),
    smtp_host: z.string().trim().min(1).max(253).optional(),
    smtp_port: z.number().int().min(1).max(65_535).optional(),
    secure: z.boolean().default(true),
    username: z.string().trim().max(254).default(''),
    auth_code: z.string().min(1).max(2048),
    inbound_enabled: z.boolean().default(false),
    webhook_secret: WebhookSecretInputSchema.optional(),
    bound_owner_emails: z.array(PlainEmailAddressSchema).max(5).default([]),
    owner_auto_route: z.boolean().default(true),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.provider === 'smtp') {
      if (!data.smtp_host) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['smtp_host'],
          message: 'smtp_host is required for smtp accounts',
        });
      }
      if (data.smtp_port === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['smtp_port'],
          message: 'smtp_port is required for smtp accounts',
        });
      }
      if (data.inbound_enabled) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['inbound_enabled'],
          message: 'inbound webhook receiving is only available for Resend or AgentMail accounts',
        });
      }
      if (data.webhook_secret !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['webhook_secret'],
          message: 'webhook_secret is only supported for Resend or AgentMail accounts',
        });
      }
    }
    if (data.bound_owner_emails.includes(data.address)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bound_owner_emails'],
        message: 'bound_owner_emails cannot include the agent account address itself',
      });
    }
  });
export type EmailAccountCreateInput = z.input<typeof EmailAccountCreateSchema>;

export const EmailAccountUpdateSchema = z
  .object({
    provider: EmailProviderSchema.optional(),
    address: PlainEmailAddressSchema.optional(),
    display_name: z.string().trim().max(120).optional(),
    smtp_host: z.string().trim().min(1).max(253).optional(),
    smtp_port: z.number().int().min(1).max(65_535).optional(),
    secure: z.boolean().optional(),
    username: z.string().trim().max(254).optional(),
    auth_code: z.string().min(1).max(2048).optional(),
    inbound_enabled: z.boolean().optional(),
    webhook_secret: WebhookSecretInputSchema.optional(),
    clear_webhook_secret: z.boolean().optional(),
    bound_owner_emails: z.array(PlainEmailAddressSchema).max(5).optional(),
    owner_auto_route: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.webhook_secret !== undefined && data.clear_webhook_secret === true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['clear_webhook_secret'],
        message: 'Cannot set webhook_secret and clear_webhook_secret in the same update',
      });
    }
  });
export type EmailAccountUpdateInput = z.infer<typeof EmailAccountUpdateSchema>;

export const EmailTestConnectionInputSchema = z
  .object({
    provider: EmailProviderSchema.optional(),
    account_id: z.string().min(1).max(128).optional(),
    address: PlainEmailAddressSchema.optional(),
    display_name: z.string().trim().max(120).optional(),
    smtp_host: z.string().trim().min(1).max(253).optional(),
    smtp_port: z.number().int().min(1).max(65_535).optional(),
    secure: z.boolean().optional(),
    username: z.string().trim().max(254).optional(),
    auth_code: z.string().min(1).max(2048).optional(),
  })
  .strict();
export type EmailTestConnectionInput = z.infer<typeof EmailTestConnectionInputSchema>;

export const EmailAccountViewSchema = z
  .object({
    id: z.string().min(1).max(128),
    provider: EmailProviderSchema,
    address: z.string().min(3).max(254),
    display_name: z.string().max(120),
    smtp_host: z.string().min(1).max(253),
    smtp_port: z.number().int().min(1).max(65_535),
    secure: z.boolean(),
    username: z.string().max(254),
    credential_configured: z.boolean(),
    inbound_enabled: z.boolean(),
    webhook_secret_configured: z.boolean(),
    webhook_url: z.string().max(512).nullable(),
    bound_owner_emails: z.array(z.string().min(3).max(254)).max(5),
    owner_auto_route: z.boolean(),
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type EmailAccountView = z.infer<typeof EmailAccountViewSchema>;

export const EmailAccountPayloadSchema = z
  .object({
    vault_unlocked: z.boolean(),
    public_origin: z.string().max(512).optional(),
    items: z.array(EmailAccountViewSchema),
  })
  .strict();
export type EmailAccountPayload = z.infer<typeof EmailAccountPayloadSchema>;

export const EmailTestConnectionResultSchema = z
  .object({
    ok: z.boolean(),
    code: z.string().max(80).optional(),
    message: z.string().min(1).max(500),
  })
  .strict();
export type EmailTestConnectionResult = z.infer<typeof EmailTestConnectionResultSchema>;

export const InboundEmailAttachmentViewSchema = z
  .object({
    filename: z.string().max(260),
    content_type: z.string().max(120),
    size: z.number().int().nonnegative(),
  })
  .strict();
export type InboundEmailAttachmentView = z.infer<typeof InboundEmailAttachmentViewSchema>;

export const InboundEmailViewSchema = z
  .object({
    id: z.string().min(1).max(128),
    account_id: z.string().min(1).max(128),
    provider: z.enum(['resend', 'agentmail']),
    email_message_id: z.string().max(320).nullable().optional(),
    in_reply_to: z.string().max(320).nullable().optional(),
    from_address: z.string().min(1).max(254),
    to_addresses: z.array(z.string().min(1).max(254)).max(50),
    subject: z.string().max(500),
    snippet: z.string().max(300),
    body_text: z.string().max(16_000).optional(),
    forwarded_excerpt: z.string().max(16_000).optional(),
    attachments: z.array(InboundEmailAttachmentViewSchema).max(25).optional(),
    auth_spf: EmailAuthVerdictSchema,
    auth_dkim: EmailAuthVerdictSchema,
    auth_dmarc: EmailAuthVerdictSchema,
    sender_trust: EmailInboundTrustSchema,
    disposition: EmailInboundDispositionSchema,
    routed_thread_id: z.string().max(128).nullable().optional(),
    routed_message_id: z.string().max(128).nullable(),
    received_at: z.string().datetime({ offset: true }),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type InboundEmailView = z.infer<typeof InboundEmailViewSchema>;

export const InboundEmailListPayloadSchema = z
  .object({
    items: z.array(InboundEmailViewSchema),
  })
  .strict();
export type InboundEmailListPayload = z.infer<typeof InboundEmailListPayloadSchema>;

export const OutboundEmailViewSchema = z
  .object({
    id: z.string().min(1).max(128),
    account_id: z.string().max(128).nullable(),
    provider: EmailProviderSchema,
    provider_message_id: z.string().max(320).nullable(),
    from_address: z.string().min(1).max(254),
    to_addresses: z.array(z.string().min(1).max(254)).max(50),
    cc_addresses: z.array(z.string().min(1).max(254)).max(50),
    bcc_addresses: z.array(z.string().min(1).max(254)).max(50),
    subject: z.string().max(500),
    body_preview: z.string().max(2000),
    thread_id: z.string().max(128).nullable(),
    run_id: z.string().max(128).nullable(),
    in_reply_to: z.string().max(320).nullable(),
    sent_at: z.string().datetime({ offset: true }),
    created_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type OutboundEmailView = z.infer<typeof OutboundEmailViewSchema>;

export const MailboxPayloadSchema = z
  .object({
    vault_unlocked: z.boolean(),
    public_origin: z.string().max(512).optional(),
    accounts: z.array(EmailAccountViewSchema),
    inbound: z.array(InboundEmailViewSchema),
    outbound: z.array(OutboundEmailViewSchema),
    summary: z
      .object({
        active_address: z.string().max(254).nullable(),
        inbound_count: z.number().int().nonnegative(),
        outbound_count: z.number().int().nonnegative(),
        unhandled_count: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type MailboxPayload = z.infer<typeof MailboxPayloadSchema>;

export const MailboxBatchDeleteSchema = z
  .object({
    ids: z.array(z.string().trim().min(1).max(128)).min(1).max(200),
  })
  .strict();
export type MailboxBatchDeleteInput = z.infer<typeof MailboxBatchDeleteSchema>;

export const MailboxDeleteResultSchema = z
  .object({
    ok: z.literal(true),
    deleted_count: z.number().int().nonnegative(),
    deleted_ids: z.array(z.string().min(1).max(128)),
  })
  .strict();
export type MailboxDeleteResult = z.infer<typeof MailboxDeleteResultSchema>;

const SAFE_EMAIL_MESSAGE_ID_RE = /^[!-;=?-~]{1,320}$/;

/**
 * Normalizes an RFC 5322 Message-ID / In-Reply-To token while preserving original wire casing
 * (RFC 5322 §3.6.4 id-left is case-sensitive). Strips a single surrounding `<...>` pair and
 * rejects stray `<`/`>`, whitespace, control characters, and non-ASCII bytes.
 */
export function normalizeEmailMessageId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('<') && cleaned.endsWith('>')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned || !SAFE_EMAIL_MESSAGE_ID_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/** Case-insensitive lookup key for matching RFC 5322 Message-IDs across chains. */
export function emailMessageIdKey(raw: unknown): string | null {
  const normalized = normalizeEmailMessageId(raw);
  return normalized ? normalized.toLowerCase() : null;
}

/** Normalizes a deliverable recipient list without wildcards, preserving order and uniqueness. */
export function normalizeEmailRecipientList(
  lists: ReadonlyArray<readonly string[] | undefined>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const address = normalizeEmailAddress(raw);
      if (!address || seen.has(address)) continue;
      seen.add(address);
      out.push(address);
    }
  }
  return out;
}

/** Normalizes up to 5 exact bound owner addresses, preserving order and uniqueness. */
export function normalizeBoundOwnerEmails(raw: readonly string[] | undefined): string[] {
  return normalizeEmailRecipientList([raw]).slice(0, 5);
}

/** Builds the canonical inbound webhook path/URL for a Resend or AgentMail account. */
export function buildEmailWebhookUrl(accountId: string, publicOrigin?: string | undefined): string {
  const cleanOrigin = (publicOrigin ?? '').trim().replace(/\/+$/, '');
  const path = `/api/webhooks/email/${encodeURIComponent(accountId)}`;
  return cleanOrigin ? `${cleanOrigin}${path}` : path;
}

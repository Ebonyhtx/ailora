import { z } from 'zod';

/**
 * Controlled email capability contracts (ADR-0083 Phase 2). Outbound mail is plain text
 * only: attachments and HTML bodies are rejected at the strict schema boundary.
 */

const PLAIN_EMAIL_RE = /^[^@\s<>()",;:]+@[^@\s<>()",;:]+\.[^@\s<>()",;:]+$/;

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
    address: PlainEmailAddressSchema,
    display_name: z.string().trim().max(120).default(''),
    smtp_host: z.string().trim().min(1).max(253),
    smtp_port: z.number().int().min(1).max(65_535),
    secure: z.boolean().default(true),
    username: z.string().trim().max(254).default(''),
    auth_code: z.string().min(1).max(2048),
  })
  .strict();
export type EmailAccountCreateInput = z.input<typeof EmailAccountCreateSchema>;

export const EmailAccountUpdateSchema = z
  .object({
    address: PlainEmailAddressSchema.optional(),
    display_name: z.string().trim().max(120).optional(),
    smtp_host: z.string().trim().min(1).max(253).optional(),
    smtp_port: z.number().int().min(1).max(65_535).optional(),
    secure: z.boolean().optional(),
    username: z.string().trim().max(254).optional(),
    auth_code: z.string().min(1).max(2048).optional(),
  })
  .strict();
export type EmailAccountUpdateInput = z.infer<typeof EmailAccountUpdateSchema>;

export const EmailTestConnectionInputSchema = z
  .object({
    account_id: z.string().min(1).max(128).optional(),
    address: PlainEmailAddressSchema.optional(),
    display_name: z.string().trim().max(120).optional(),
    smtp_host: z.string().trim().min(1).max(253),
    smtp_port: z.number().int().min(1).max(65_535),
    secure: z.boolean(),
    username: z.string().trim().max(254).optional(),
    auth_code: z.string().min(1).max(2048).optional(),
  })
  .strict();
export type EmailTestConnectionInput = z.infer<typeof EmailTestConnectionInputSchema>;

export const EmailAccountViewSchema = z
  .object({
    id: z.string().min(1).max(128),
    address: z.string().min(3).max(254),
    display_name: z.string().max(120),
    smtp_host: z.string().min(1).max(253),
    smtp_port: z.number().int().min(1).max(65_535),
    secure: z.boolean(),
    username: z.string().max(254),
    credential_configured: z.boolean(),
    created_at: z.string().datetime({ offset: true }),
    updated_at: z.string().datetime({ offset: true }),
  })
  .strict();
export type EmailAccountView = z.infer<typeof EmailAccountViewSchema>;

export const EmailAccountPayloadSchema = z
  .object({
    vault_unlocked: z.boolean(),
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

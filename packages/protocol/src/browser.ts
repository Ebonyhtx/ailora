import { z } from 'zod';

export const BrowserProviderSchema = z.enum([
  'server-headless',
  'extension-tab',
  'mobile-viewer',
  'local-headed',
]);
export type BrowserProvider = z.infer<typeof BrowserProviderSchema>;

export const BrowserSessionStateSchema = z.enum([
  'starting',
  'agent_control',
  'user_takeover',
  'paused',
  'closed',
]);
export type BrowserSessionState = z.infer<typeof BrowserSessionStateSchema>;

export const BrowserActionNameSchema = z.enum([
  'navigate',
  'snapshot',
  'click',
  'type',
  'scroll',
  'screenshot',
  'takeover',
  'handback',
  'close',
]);
export type BrowserActionName = z.infer<typeof BrowserActionNameSchema>;

export const BrowserActionRequestSchema = z
  .object({
    session_id: z.string().min(1).max(128),
    action: BrowserActionNameSchema,
    url: z.string().url().optional(),
    selector: z.string().min(1).max(500).optional(),
    text: z.string().max(4000).optional(),
    direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
    approval_id: z.string().min(1).max(128).optional(),
    preapproval_id: z.string().min(1).max(128).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
    routine_id: z.string().min(1).max(128).optional(),
    permission_mode: z.enum(['auto', 'ask']).optional(),
  })
  .strict();
export type BrowserActionRequest = z.infer<typeof BrowserActionRequestSchema>;

/**
 * Managed-CDP-only credential autofill request (ADR-0064). The caller supplies only the
 * target origin and personal-vault item id; the host resolves the secret and fills forms
 * directly. This action is intentionally separate from BrowserActionNameSchema so the
 * extension bridge can never dispatch it or receive secrets.
 */
export const BrowserFillCredentialRequestSchema = z
  .object({
    session_id: z.string().min(1).max(128),
    credential_item_id: z.string().min(1).max(128),
    origin: z.string().min(1).max(256),
    approval_id: z.string().min(1).max(128).optional(),
    routine_id: z.string().min(1).max(128).optional(),
    permission_mode: z.enum(['auto', 'ask']).optional(),
  })
  .strict();
export type BrowserFillCredentialRequest = z.infer<typeof BrowserFillCredentialRequestSchema>;

export const BrowserSnapshotSchema = z
  .object({
    url: z.string(),
    title: z.string(),
    text: z.string(),
    is_login_page: z.boolean().default(false),
    has_captcha: z.boolean().default(false),
    looks_like_payment: z.boolean().default(false),
    payment_merchant: z.string().max(160).optional(),
    payment_amount_usd: z.number().nonnegative().optional(),
  })
  .strict();
export type BrowserSnapshot = z.infer<typeof BrowserSnapshotSchema>;

/**
 * Removes a credential value from every user/model-visible snapshot field before storage,
 * event emission, card projection or tool return (ADR-0064). Handles raw, component-encoded,
 * form-encoded (`+` for space), double-encoded, and percent-hex-case variants because a page
 * script may reflect input into its title or URL query; URLs whose decoded components still
 * contain the secret are collapsed to their origin plus a redacted marker.
 */
export function redactBrowserSnapshotSecret(
  snapshot: BrowserSnapshot,
  secret: string,
): BrowserSnapshot {
  if (!secret) return snapshot;
  const formEncode = (value: string): string =>
    new URLSearchParams({ v: value }).toString().slice(2);
  const encoders: readonly ((value: string) => string)[] = [
    (value) => encodeURIComponent(value),
    formEncode,
    (value) => encodeURI(value),
  ];
  const variants = new Set<string>([secret]);
  let frontier = new Set<string>([secret]);
  // Close over component/URLSearchParams/URI encoders up to depth two so double-encoded
  // reflections (including form(component(secret)) and form(form(secret))) are covered.
  for (let depth = 0; depth < 2; depth += 1) {
    const next = new Set<string>();
    for (const value of frontier) {
      for (const encode of encoders) {
        try {
          const encoded = encode(value);
          if (encoded && encoded !== value) {
            variants.add(encoded);
            next.add(encoded);
          }
        } catch {
          // Ignore encoding errors for unusual inputs.
        }
      }
    }
    frontier = next;
  }
  const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const variantToRegexSource = (value: string): string => {
    let source = '';
    let index = 0;
    while (index < value.length) {
      const triplet = value.slice(index, index + 3);
      if (/^%[0-9a-fA-F]{2}$/.test(triplet)) {
        source += '%[0-9a-fA-F]{2}';
        index += 3;
      } else {
        source += escapeRegex(value.charAt(index));
        index += 1;
      }
    }
    return source;
  };
  const patterns = [...variants]
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)
    .map((variant) => new RegExp(variantToRegexSource(variant), 'g'));
  const scrub = (value: string): string => {
    let next = value;
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      next = next.replace(pattern, '[redacted]');
    }
    return next;
  };
  const scrubText = (value: string): string => {
    const redacted = scrub(value);
    if (redacted !== value) return redacted;
    try {
      const decoded = decodeURIComponent(value.replace(/\+/g, ' '));
      if (decoded !== value && scrub(decoded) !== decoded) {
        return '[redacted]';
      }
    } catch {
      // Malformed percent sequence: the variant scrub above still applied.
    }
    return redacted;
  };
  const scrubUrl = (value: string): string => {
    const redacted = scrub(value);
    try {
      const parsed = new URL(value);
      const decodedCandidates: string[] = [];
      try {
        decodedCandidates.push(decodeURIComponent(value));
        decodedCandidates.push(decodeURIComponent(value.replace(/\+/g, ' ')));
      } catch {
        // Malformed percent sequence: the raw string scrub above still applied.
      }
      for (const segment of parsed.pathname.split('/')) {
        try {
          decodedCandidates.push(decodeURIComponent(segment.replace(/\+/g, ' ')));
        } catch {
          // Ignore malformed segment.
        }
      }
      for (const [key, paramValue] of parsed.searchParams.entries()) {
        decodedCandidates.push(key, paramValue);
      }
      if (decodedCandidates.some((candidate) => scrub(candidate) !== candidate)) {
        return `${parsed.origin}/[redacted]`;
      }
    } catch {
      // Relative/malformed URL: fall back to the scrubbed string.
    }
    return redacted;
  };
  return {
    ...snapshot,
    url: scrubUrl(snapshot.url),
    title: scrubText(snapshot.title),
    text: scrubText(snapshot.text),
    ...(snapshot.payment_merchant !== undefined
      ? { payment_merchant: scrubText(snapshot.payment_merchant) }
      : {}),
  };
}

export const BrowserDownloadSchema = z
  .object({
    filename: z.string().min(1).max(240),
    mime_type: z.string().min(1).max(120),
    bytes: z.number().int().nonnegative(),
    quarantine_path: z.string().min(1),
  })
  .strict();
export type BrowserDownload = z.infer<typeof BrowserDownloadSchema>;

export const BrowserSessionRecordSchema = z
  .object({
    id: z.string().min(1).max(128),
    run_id: z.string().nullable(),
    thread_id: z.string().nullable(),
    provider: BrowserProviderSchema,
    state: BrowserSessionStateSchema,
    pause_reason: z.string().nullable(),
    url: z.string(),
    title: z.string(),
    site: z.string(),
    allowed_domains: z.array(z.string()),
    profile_key: z.string().nullable(),
    control_actor: z.enum(['agent', 'user']),
    tab_id: z.string().nullable(),
    card_id: z.string().nullable(),
    card_message_id: z.string().nullable(),
    last_screenshot_path: z.string().nullable(),
    created_at: z.string(),
    last_activity_at: z.string(),
    ended_at: z.string().nullable(),
    end_reason: z.string().nullable(),
    updated_at: z.string(),
  })
  .strict();
export type BrowserSessionRecord = z.infer<typeof BrowserSessionRecordSchema>;

export interface BrowserActionResult {
  readonly ok: boolean;
  readonly session: BrowserSessionRecord;
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly screenshot_b64?: string | undefined;
  readonly screenshot_path?: string | undefined;
  readonly needs_takeover?: boolean | undefined;
  readonly needs_approval?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly error?: string | undefined;
  readonly downloads?: readonly BrowserDownload[] | undefined;
  readonly hard_stop?: boolean | undefined;
}

export interface BrowserSessionOpenInput {
  readonly runId: string;
  readonly threadId?: string | undefined;
  readonly provider?: BrowserProvider | undefined;
  readonly allowedDomains?: readonly string[] | undefined;
  readonly profileKey?: string | undefined;
  readonly tabId?: string | undefined;
  readonly url?: string | undefined;
}

export const BrowserHtmlVerificationResultSchema = z
  .object({
    ok: z.boolean(),
    verifiable: z.boolean(),
    errors: z.array(z.string()),
    warnings: z.array(z.string()),
    smoke_tested_in_browser: z.boolean(),
    interactive_count: z.number().int().nonnegative().optional(),
  })
  .strict();
export type BrowserHtmlVerificationResult = z.infer<typeof BrowserHtmlVerificationResultSchema>;

export interface BrowserHtmlVerificationInput {
  readonly runId: string;
  readonly html: string;
}

/**
 * Structural bridge injected into the Worker runtime; implemented by the orchestrator's
 * `BrowserSessionManager` so the worker layer never imports orchestrator internals.
 */
export interface BrowserSessionPort {
  openSession(input: BrowserSessionOpenInput): Promise<BrowserSessionRecord>;
  performAction(
    input: BrowserActionRequest & { readonly actor?: 'agent' | 'user' | undefined },
  ): Promise<BrowserActionResult>;
  closeSession(sessionId: string, reason?: string): Promise<BrowserSessionRecord>;
  verifyHtml?(input: BrowserHtmlVerificationInput): Promise<BrowserHtmlVerificationResult>;
  fillCredential?(input: BrowserFillCredentialRequest): Promise<BrowserActionResult>;
}

export const BrowserBridgePairResponseSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    token: z.string(),
    expires_at: z.string(),
    ws_path: z.literal('/browser-bridge'),
  })
  .strict();
export type BrowserBridgePairResponse = z.infer<typeof BrowserBridgePairResponseSchema>;

export const BrowserBridgeHelloSchema = z
  .object({
    type: z.literal('hello'),
    token: z.string().min(16).max(256),
    extension_version: z.string().max(40).optional(),
  })
  .strict();

export const BrowserBridgeGrantTabSchema = z
  .object({
    type: z.literal('grant_tab'),
    tab_id: z.string().min(1).max(128),
    origin: z.string().min(1).max(512),
    title: z.string().max(300).optional(),
  })
  .strict();

export const BrowserBridgeRevokeTabSchema = z
  .object({
    type: z.literal('revoke_tab'),
    tab_id: z.string().min(1).max(128),
  })
  .strict();

export const BrowserBridgeRevokeTokenSchema = z
  .object({
    type: z.literal('revoke_token'),
  })
  .strict();

export const BrowserBridgeClientFrameSchema = z.discriminatedUnion('type', [
  BrowserBridgeHelloSchema,
  BrowserBridgeGrantTabSchema,
  BrowserBridgeRevokeTabSchema,
  BrowserBridgeRevokeTokenSchema,
  z
    .object({
      type: z.literal('action_result'),
      request_id: z.string().min(1).max(128),
      ok: z.boolean(),
      result: z.record(z.unknown()).optional(),
      error: z.string().max(500).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('heartbeat'),
      ts: z.number().int().positive().optional(),
    })
    .strict(),
]);
export type BrowserBridgeClientFrame = z.infer<typeof BrowserBridgeClientFrameSchema>;

export const BrowserBridgeServerFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('hello_ack'),
      token_id: z.string().min(1),
      ws_path: z.literal('/browser-bridge'),
    })
    .strict(),
  z
    .object({
      type: z.literal('token_revoked'),
    })
    .strict(),
  z
    .object({
      type: z.literal('action'),
      request_id: z.string().min(1).max(128),
      action: BrowserActionNameSchema,
      tab_id: z.string().min(1).max(128),
      url: z.string().optional(),
      selector: z.string().optional(),
      text: z.string().optional(),
      direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      code: z.string().min(1),
      message: z.string().min(1).max(500),
    })
    .strict(),
  z
    .object({
      type: z.literal('pong'),
      ts: z.number().int().positive(),
    })
    .strict(),
]);
export type BrowserBridgeServerFrame = z.infer<typeof BrowserBridgeServerFrameSchema>;

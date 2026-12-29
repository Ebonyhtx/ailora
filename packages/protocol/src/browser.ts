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
  'press_key',
  'select_option',
  'hover',
  'scroll',
  'back',
  'wait',
  'tabs',
  'screenshot',
  'takeover',
  'handback',
  'close',
]);
export type BrowserActionName = z.infer<typeof BrowserActionNameSchema>;

export const BrowserTabInfoSchema = z
  .object({
    index: z.number().int().nonnegative(),
    url: z.string(),
    title: z.string(),
    active: z.boolean(),
  })
  .strict();
export type BrowserTabInfo = z.infer<typeof BrowserTabInfoSchema>;

/**
 * Structured browser effects reported by the managed engine for a click/type action
 * (ADR-0083 Phase 2). This is a closed capability ontology from host instrumentation, never
 * a classification of button text, selectors, or page keywords.
 */
export const BrowserStructuredEffectSchema = z.enum([
  'read_only',
  'form_submit',
  'upload',
  'download',
  'unsafe_http_method',
  'delete',
  'external_send',
  'password_field',
  'unknown',
]);
export type BrowserStructuredEffect = z.infer<typeof BrowserStructuredEffectSchema>;

export const BrowserActionEffectReportSchema = z
  .object({
    effects: z.array(BrowserStructuredEffectSchema).min(1).max(8),
    blocked: z.boolean().default(false),
  })
  .strict();
export type BrowserActionEffectReport = z.infer<typeof BrowserActionEffectReportSchema>;

export const BrowserActionRequestSchema = z
  .object({
    session_id: z.string().min(1).max(128),
    action: BrowserActionNameSchema,
    url: z.string().url().optional(),
    ref: z.string().min(1).max(64).optional(),
    selector: z.string().min(1).max(500).optional(),
    text: z.string().max(4000).optional(),
    key: z.string().min(1).max(64).optional(),
    value: z.string().max(500).optional(),
    submit: z.boolean().optional(),
    wait_ms: z.number().int().min(100).max(10_000).optional(),
    tab_action: z.enum(['list', 'switch', 'close', 'new']).optional(),
    tab_index: z.number().int().min(0).max(64).optional(),
    remember_login: z.boolean().optional(),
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
    aria_snapshot: z.string().optional(),
    tabs: z.array(BrowserTabInfoSchema).max(64).optional(),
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
  const hasSecret = (value: string): boolean =>
    patterns.some((pattern) => {
      pattern.lastIndex = 0;
      return pattern.test(value);
    });
  const decodeUtf8Bytes = (bytes: readonly number[]): string => {
    let decoded = '';
    let index = 0;
    while (index < bytes.length) {
      const first = bytes[index] ?? 0;
      if (first <= 0x7f) {
        decoded += String.fromCharCode(first);
        index += 1;
        continue;
      }
      let needed = 0;
      let codePoint = 0;
      if (first >= 0xc2 && first <= 0xdf) {
        needed = 1;
        codePoint = first & 0x1f;
      } else if (first >= 0xe0 && first <= 0xef) {
        needed = 2;
        codePoint = first & 0x0f;
      } else if (first >= 0xf0 && first <= 0xf4) {
        needed = 3;
        codePoint = first & 0x07;
      } else {
        decoded += '\uFFFD';
        index += 1;
        continue;
      }
      let valid = true;
      for (let offset = 1; offset <= needed; offset += 1) {
        const next = bytes[index + offset];
        if (next === undefined || (next & 0xc0) !== 0x80) {
          valid = false;
          break;
        }
        codePoint = (codePoint << 6) | (next & 0x3f);
      }
      const invalidScalar =
        (needed === 1 && codePoint < 0x80) ||
        (needed === 2 && (codePoint < 0x800 || (codePoint >= 0xd800 && codePoint <= 0xdfff))) ||
        (needed === 3 && (codePoint < 0x10000 || codePoint > 0x10ffff));
      if (!valid || invalidScalar) {
        decoded += '\uFFFD';
        index += 1;
        continue;
      }
      decoded += String.fromCodePoint(codePoint);
      index += needed + 1;
    }
    return decoded;
  };
  const tolerantPercentDecode = (value: string): string =>
    value.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      const bytes: number[] = [];
      for (let index = 1; index < run.length; index += 3) {
        bytes.push(Number.parseInt(run.slice(index, index + 2), 16));
      }
      return decodeUtf8Bytes(bytes);
    });
  // Tolerant multi-layer decoding catches arbitrary percent forms (e.g. %70 for p), nested
  // percent encodings, form-style '+' spaces, and mixed encoded/direct leakage in one field
  // without letting a stray literal '%' abort the rest of the field.
  const containsSecretAfterDecoding = (value: string): boolean => {
    if (hasSecret(value)) return true;
    const seen = new Set<string>([value]);
    let frontier = new Set<string>([value]);
    for (let depth = 0; depth < 5; depth += 1) {
      const next = new Set<string>();
      for (const candidate of frontier) {
        for (const decoded of [
          tolerantPercentDecode(candidate),
          tolerantPercentDecode(candidate.replace(/\+/g, ' ')),
        ]) {
          if (decoded !== candidate && !seen.has(decoded)) {
            seen.add(decoded);
            next.add(decoded);
          }
        }
      }
      if (next.size === 0) break;
      frontier = next;
    }
    return [...seen].some(hasSecret);
  };
  const scrubText = (value: string): string => {
    const redacted = scrub(value);
    // If direct scrubbing left another encoded reflection (or the field used arbitrary
    // percent forms), collapse the whole field; never return a partially scrubbed string.
    if (containsSecretAfterDecoding(redacted)) return '[redacted]';
    return redacted;
  };
  const scrubUrl = (value: string): string => {
    const redacted = scrub(value);
    if (redacted !== value || containsSecretAfterDecoding(redacted)) {
      try {
        const origin = new URL(value).origin;
        if (hasSecret(origin) || containsSecretAfterDecoding(origin)) return '[redacted]';
        return `${origin}/[redacted]`;
      } catch {
        return '[redacted]';
      }
    }
    return redacted;
  };
  return {
    ...snapshot,
    url: scrubUrl(snapshot.url),
    title: scrubText(snapshot.title),
    text: scrubText(snapshot.text),
    ...(snapshot.aria_snapshot !== undefined
      ? { aria_snapshot: scrubText(snapshot.aria_snapshot) }
      : {}),
    ...(snapshot.tabs !== undefined
      ? {
          tabs: snapshot.tabs.map((tab) => ({
            ...tab,
            url: scrubUrl(tab.url),
            title: scrubText(tab.title),
          })),
        }
      : {}),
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
  readonly aria_snapshot?: string | undefined;
  readonly tabs?: readonly BrowserTabInfo[] | undefined;
  readonly saved_login_origin?: string | undefined;
  readonly save_login_error?: string | undefined;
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
  readonly runId?: string | null | undefined;
  readonly threadId?: string | undefined;
  readonly provider?: BrowserProvider | undefined;
  readonly allowedDomains?: readonly string[] | undefined;
  readonly profileKey?: string | undefined;
  readonly tabId?: string | undefined;
  /** Owning extension bridge pairing token id to disambiguate multi-browser tab IDs (ADR-0112). */
  readonly tokenId?: string | undefined;
  readonly url?: string | undefined;
  readonly routineId?: string | undefined;
  readonly permissionMode?: 'auto' | 'ask' | undefined;
  /** Structural origin channel (e.g. `inbound_email`) propagated from tainted runs (ADR-0100). */
  readonly originChannel?: string | undefined;
  /** UI/user-initiated open navigates as the human; agent worker opens stay agent-scoped. */
  readonly actor?: 'agent' | 'user' | undefined;
}

export const BrowserSiteStateRecordSchema = z
  .object({
    id: z.string().min(1).max(128),
    origin: z.string().min(1).max(256),
    site_label: z.string().min(1).max(160),
    cookie_count: z.number().int().nonnegative(),
    expires_at: z.string().nullable(),
    last_used_at: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .strict();
export type BrowserSiteStateRecord = z.infer<typeof BrowserSiteStateRecordSchema>;

export const BrowserLiveClientFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('mouse'),
      event: z.enum(['move', 'down', 'up', 'click', 'dblclick']),
      x: z.number().finite().min(0).max(4096),
      y: z.number().finite().min(0).max(4096),
      button: z.enum(['left', 'middle', 'right']).optional(),
      modifiers: z.number().int().min(0).max(15).optional(),
      click_count: z.number().int().min(1).max(3).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('wheel'),
      x: z.number().finite().min(0).max(4096),
      y: z.number().finite().min(0).max(4096),
      delta_x: z.number().finite().min(-5000).max(5000),
      delta_y: z.number().finite().min(-5000).max(5000),
      modifiers: z.number().int().min(0).max(15).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('key'),
      event: z.enum(['down', 'up', 'press']),
      key: z.string().min(1).max(64),
      code: z.string().max(64).optional(),
      text: z.string().max(64).optional(),
      modifiers: z.number().int().min(0).max(15).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('insert_text'),
      text: z.string().min(1).max(4000),
    })
    .strict(),
  z
    .object({
      type: z.literal('nav'),
      action: z.enum(['goto', 'back', 'forward', 'reload']),
      url: z.string().max(2048).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('tab'),
      action: z.enum(['switch', 'close', 'new']),
      index: z.number().int().min(0).max(64).optional(),
      url: z.string().max(2048).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('frame_ack'),
      seq: z.number().int().min(0).max(0xffff_ffff),
    })
    .strict(),
  z
    .object({
      type: z.literal('resize'),
      width: z.number().int().min(320).max(1920),
      height: z.number().int().min(360).max(1200),
    })
    .strict(),
  z
    .object({
      type: z.literal('ping'),
    })
    .strict(),
]);
export type BrowserLiveClientFrame = z.infer<typeof BrowserLiveClientFrameSchema>;

export const BrowserLiveServerFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('state'),
      session: BrowserSessionRecordSchema,
      tabs: z.array(BrowserTabInfoSchema).max(64),
      viewport: z
        .object({
          width: z.number().int().positive(),
          height: z.number().int().positive(),
        })
        .strict(),
      has_saved_login: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('frame'),
      data_b64: z.string().min(1),
      mime_type: z.enum(['image/jpeg', 'image/png']),
      viewport_width: z.number().int().positive(),
      viewport_height: z.number().int().positive(),
      ts: z.number().int().nonnegative(),
      seq: z.number().int().min(0).max(0xffff_ffff).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      code: z.string().min(1).max(128),
      message: z.string().min(1).max(500),
    })
    .strict(),
  z
    .object({
      type: z.literal('pong'),
      ts: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type BrowserLiveServerFrame = z.infer<typeof BrowserLiveServerFrameSchema>;

/** Magic bytes `ALBF` (`0x414C4246`) for ADR-0106 binary live screencast frames. */
export const BROWSER_LIVE_BINARY_MAGIC = 0x414c_4246;
export const BROWSER_LIVE_BINARY_VERSION = 1;
export const BROWSER_LIVE_BINARY_HEADER_BYTES = 16;

export interface DecodedBrowserLiveBinaryFrame {
  readonly mimeType: 'image/jpeg' | 'image/png';
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly seq: number;
  readonly payload: Uint8Array;
}

/**
 * Encodes a raw JPEG/PNG screencast frame into the compact 16-byte big-endian `ALBF` binary
 * envelope for zero-base64 `/ws/browser/:id` delivery (ADR-0106).
 */
export function encodeBrowserLiveBinaryFrame(input: {
  readonly data: Uint8Array;
  readonly mimeType: 'image/jpeg' | 'image/png';
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly seq: number;
}): Uint8Array {
  const rawWidth = Number.isFinite(input.viewportWidth) ? input.viewportWidth : 1;
  const rawHeight = Number.isFinite(input.viewportHeight) ? input.viewportHeight : 1;
  const width = Math.min(4096, Math.max(1, Math.round(rawWidth)));
  const height = Math.min(4096, Math.max(1, Math.round(rawHeight)));
  const seq = input.seq >>> 0;
  const out = new Uint8Array(BROWSER_LIVE_BINARY_HEADER_BYTES + input.data.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, BROWSER_LIVE_BINARY_HEADER_BYTES);
  view.setUint32(0, BROWSER_LIVE_BINARY_MAGIC, false);
  view.setUint8(4, BROWSER_LIVE_BINARY_VERSION);
  view.setUint8(5, input.mimeType === 'image/png' ? 2 : 1);
  view.setUint16(6, width, false);
  view.setUint16(8, height, false);
  view.setUint16(10, 0, false);
  view.setUint32(12, seq, false);
  out.set(input.data, BROWSER_LIVE_BINARY_HEADER_BYTES);
  return out;
}

/**
 * Decodes and validates an `ALBF` binary frame received on `/ws/browser/:id`.
 * Returns `null` for malformed, truncated, unsupported-version, or empty-payload packets.
 */
export function decodeBrowserLiveBinaryFrame(
  input: ArrayBufferLike | Uint8Array,
): DecodedBrowserLiveBinaryFrame | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength <= BROWSER_LIVE_BINARY_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, BROWSER_LIVE_BINARY_HEADER_BYTES);
  if (view.getUint32(0, false) !== BROWSER_LIVE_BINARY_MAGIC) return null;
  if (view.getUint8(4) !== BROWSER_LIVE_BINARY_VERSION) return null;
  const mimeCode = view.getUint8(5);
  if (mimeCode !== 1 && mimeCode !== 2) return null;
  const viewportWidth = view.getUint16(6, false);
  const viewportHeight = view.getUint16(8, false);
  if (viewportWidth < 1 || viewportWidth > 4096 || viewportHeight < 1 || viewportHeight > 4096) {
    return null;
  }
  const seq = view.getUint32(12, false);
  const payload = bytes.subarray(BROWSER_LIVE_BINARY_HEADER_BYTES);
  if (payload.byteLength === 0) return null;
  return {
    mimeType: mimeCode === 2 ? 'image/png' : 'image/jpeg',
    viewportWidth,
    viewportHeight,
    seq,
    payload,
  };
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

export interface BrowserBundleVerificationFile {
  readonly path: string;
  readonly mime_type: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export interface BrowserBundleVerificationInput {
  readonly runId: string;
  readonly bundleId: string;
  readonly entry: string;
  readonly files: readonly BrowserBundleVerificationFile[];
}

export const BrowserArtifactStepSchema = z
  .object({
    action: z.enum([
      'wait_for',
      'click',
      'fill',
      'press',
      'screenshot',
      'reload',
      'assert_visible',
      'assert_hidden',
      'assert_text',
      'assert_not_text',
    ]),
    selector: z.string().min(1).max(500).optional(),
    text: z.string().max(4000).optional(),
    timeout_ms: z.number().int().min(1).max(30_000).optional(),
  })
  .strict();
export type BrowserArtifactStep = z.infer<typeof BrowserArtifactStepSchema>;

export interface BrowserArtifactVerificationInput {
  readonly runId: string;
  readonly bundleId: string;
  readonly entry: string;
  readonly files: readonly BrowserBundleVerificationFile[];
  /** Selects the preview CSP: inline-script micro-card vs multi-file bundle CSP. */
  readonly presentation_surface?: 'micro_card' | 'app_bundle' | undefined;
  readonly steps?: readonly BrowserArtifactStep[] | undefined;
  readonly viewport?: { readonly width: number; readonly height: number } | undefined;
  readonly full_page?: boolean | undefined;
  readonly timeout_ms?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
}

export interface BrowserArtifactScreenshot {
  readonly data: Uint8Array;
  readonly mime_type: string;
}

export interface BrowserArtifactVerificationResult {
  readonly ok: boolean;
  readonly verifiable: boolean;
  readonly url: string;
  readonly title: string;
  readonly console_errors: readonly string[];
  readonly page_errors: readonly string[];
  readonly failed_requests: readonly {
    readonly url: string;
    readonly status?: number | undefined;
  }[];
  readonly screenshots: readonly BrowserArtifactScreenshot[];
  readonly findings: readonly string[];
  /** Deterministic results for assertion steps (failed assertions make the browser check fail). */
  readonly step_results?:
    | readonly {
        readonly step: number;
        readonly action: string;
        readonly ok: boolean;
        readonly detail: string;
      }[]
    | undefined;
  /** Bounded visible page text after steps for functional checks without screenshots. */
  readonly page_excerpt?: string | undefined;
  /** Deterministic viewport/scroll metrics measured after visual settle for layout checks. */
  readonly layout?:
    | {
        readonly viewport_width: number;
        readonly viewport_height: number;
        readonly scroll_width: number;
        readonly scroll_height: number;
        readonly horizontal_overflow: boolean;
        readonly overflow_x: number;
      }
    | undefined;
  readonly unavailable_reason?: string | undefined;
  readonly error?: string | undefined;
  /**
   * Honest browser-environment WebGL probe result (ADR-0086). When false, 3D/WebGL apps
   * cannot be rendered by this verification browser and evaluators must report an environment
   * limitation rather than misclassifying it as an app defect.
   */
  readonly webgl_available?: boolean | undefined;
}

/**
 * Secret-free live browser capability snapshot shared across orchestrator, main-turn router,
 * and worker prompts so the model always knows truthfully whether browser control is available,
 * which origins have remembered encrypted logins (origins only), active sessions, and any
 * connected local Chrome extension tabs (titles treated as untrusted web data).
 */
export interface BrowserRuntimeStatus {
  /** True when a managed browser engine (local native Chrome or remote CDP) is enabled and wired. */
  readonly managed_available: boolean;
  /** Managed browser backend mode. */
  readonly managed_mode: 'local_native' | 'remote_cdp' | 'disabled' | 'unconfigured';
  /** Connector policy mode for `browser` (`allow` | `ask` | `deny`). */
  readonly policy_mode: 'allow' | 'ask' | 'deny';
  /** Active non-expired origins with saved encrypted site login states (normalized origins only). */
  readonly saved_login_origins: readonly string[];
  /** Currently connected local Chrome extension granted tabs (metadata only; titles untrusted). */
  readonly granted_extension_tabs: readonly {
    readonly tab_id: string;
    readonly origin: string;
    readonly title: string;
  }[];
  /** Currently open browser sessions (normalized metadata only). */
  readonly active_sessions: readonly {
    readonly id: string;
    readonly run_id?: string | null | undefined;
    readonly state: BrowserSessionRecord['state'];
    readonly site: string;
    readonly provider: BrowserProvider;
  }[];
}

/**
 * Structural bridge injected into the Worker runtime; implemented by the orchestrator's
 * `BrowserSessionManager` so the worker layer never imports orchestrator internals.
 */
export interface BrowserSessionPort {
  openSession(input: BrowserSessionOpenInput): Promise<BrowserSessionRecord>;
  performAction(
    input: BrowserActionRequest & {
      readonly actor?: 'agent' | 'user' | undefined;
      readonly caller_run_id?: string | undefined;
      readonly origin_channel?: string | undefined;
    },
  ): Promise<BrowserActionResult>;
  closeSession(sessionId: string, reason?: string): Promise<BrowserSessionRecord>;
  closeSessionsForRun?(runId: string, reason?: string): Promise<number>;
  verifyHtml?(input: BrowserHtmlVerificationInput): Promise<BrowserHtmlVerificationResult>;
  verifyBundle?(input: BrowserBundleVerificationInput): Promise<BrowserHtmlVerificationResult>;
  verifyArtifact?(
    input: BrowserArtifactVerificationInput,
  ): Promise<BrowserArtifactVerificationResult>;
  fillCredential?(
    input: BrowserFillCredentialRequest & {
      readonly caller_run_id?: string | undefined;
      readonly origin_channel?: string | undefined;
    },
  ): Promise<BrowserActionResult>;
  listExtensionTabs?(): ReadonlyArray<{
    readonly tab_id: string;
    readonly origin: string;
    readonly title: string;
    readonly token_id: string;
    readonly connected: boolean;
  }>;
  getRuntimeStatus?(): BrowserRuntimeStatus;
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
    token: z.string().min(32).max(256),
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
  z
    .object({
      type: z.literal('chat_sync'),
      thread_id: z.string().min(1).max(128).optional(),
      limit: z.number().int().min(1).max(60).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('chat_send'),
      request_id: z.string().min(1).max(128).optional(),
      thread_id: z.string().min(1).max(128).optional(),
      text: z.string().min(1).max(16_000),
      active_tab_id: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('chat_stop'),
      thread_id: z.string().min(1).max(128).optional(),
    })
    .strict(),
]);
export type BrowserBridgeClientFrame = z.infer<typeof BrowserBridgeClientFrameSchema>;

export const BrowserBridgeChatAttachmentSchema = z
  .object({
    title: z.string().min(1).max(200),
    kind: z.string().min(1).max(64),
    library_item_id: z.string().min(1).max(128).optional(),
    board_id: z.string().min(1).max(128).optional(),
  })
  .strict();

export const BrowserBridgeChatMessageSchema = z
  .object({
    id: z.string().min(1),
    role: z.enum(['user', 'ailora', 'system']),
    text: z.string(),
    created_at: z.string(),
    attachments: z.array(BrowserBridgeChatAttachmentSchema).max(12).optional(),
  })
  .strict();

export const BrowserBridgePendingApprovalSchema = z
  .object({
    id: z.string().min(1),
    summary: z.string(),
    kind: z.string(),
  })
  .strict();

export const BrowserBridgePendingCheckpointSchema = z
  .object({
    id: z.string().min(1),
    run_id: z.string().min(1),
    title: z.string(),
    kind: z.string(),
  })
  .strict();

export const BrowserBridgeThreadSummarySchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    kind: z.enum(['main', 'branch']),
    updated_at: z.string(),
  })
  .strict();

export const BrowserBridgeProgressSchema = z
  .object({
    state: z.string().min(1),
    label: z.string().max(160).optional(),
  })
  .strict();

export const BrowserBridgeServerFrameSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('hello_ack'),
      token_id: z.string().min(1),
      ws_path: z.literal('/browser-bridge'),
      theme: z.string().max(40).optional(),
      locale: z.string().max(24).optional(),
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
      ref: z.string().optional(),
      selector: z.string().optional(),
      text: z.string().optional(),
      key: z.string().optional(),
      value: z.string().optional(),
      submit: z.boolean().optional(),
      wait_ms: z.number().int().min(100).max(10_000).optional(),
      tab_action: z.enum(['list', 'switch', 'close', 'new']).optional(),
      tab_index: z.number().int().min(0).max(64).optional(),
      direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
      /** Explicit post-approval bypass for host-guarded red-line DOM effects (ADR-0112). */
      allow_red_line: z.boolean().optional(),
      /** Read-only red-line DOM inspection without dispatching input (ADR-0112). */
      preflight_only: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('error'),
      request_id: z.string().min(1).max(128).optional(),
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
  z
    .object({
      type: z.literal('chat_history'),
      thread_id: z.string().min(1),
      messages: z.array(BrowserBridgeChatMessageSchema),
      pending_approvals: z.array(BrowserBridgePendingApprovalSchema),
      pending_checkpoints: z.array(BrowserBridgePendingCheckpointSchema).optional(),
      threads: z.array(BrowserBridgeThreadSummarySchema).optional(),
      progress: BrowserBridgeProgressSchema.optional(),
      theme: z.string().max(40).optional(),
      locale: z.string().max(24).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('chat_ack'),
      request_id: z.string().min(1).max(128).optional(),
      thread_id: z.string().min(1),
      user_message_id: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('chat_event'),
      frame: z.record(z.unknown()),
    })
    .strict(),
]);
export type BrowserBridgeServerFrame = z.infer<typeof BrowserBridgeServerFrameSchema>;

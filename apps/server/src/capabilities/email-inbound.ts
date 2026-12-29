import { timingSafeEqual } from 'node:crypto';
import emailAddresses from 'email-addresses';
import { Webhook } from 'standardwebhooks';
import {
  AiloraError,
  INBOUND_EMAIL_MAX_WEBHOOK_BYTES,
  normalizeEmailAddress,
  normalizeEmailMessageId,
  normalizeEmailRecipientList,
  safeJsonParse,
  type EmailAuthVerdict,
} from '@ailora/protocol';
import type { OutboundHttpGuard } from './outbound-guard.js';

export { INBOUND_EMAIL_MAX_WEBHOOK_BYTES };
export const SVIX_DEFAULT_TOLERANCE_SEC = 300;
export const EMAIL_API_USER_AGENT = 'Ailora/0.2';

const RESEND_EMAIL_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

const TRUSTED_AUTHSERV_SUFFIXES: Readonly<Record<'resend' | 'agentmail', readonly string[]>> = {
  resend: ['resend.com', 'amazonses.com'],
  agentmail: ['agentmail.to', 'agentmail.eu', 'amazonses.com'],
};
const ALL_TRUSTED_AUTHSERV_SUFFIXES: readonly string[] = [
  'resend.com',
  'amazonses.com',
  'agentmail.to',
  'agentmail.eu',
];
const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface SvixVerificationResult {
  readonly ok: boolean;
  readonly svixId?: string | undefined;
  readonly timestampSec?: number | undefined;
  readonly reason?: string | undefined;
}

export interface InboundEmailAuthEvaluation {
  readonly spf: EmailAuthVerdict;
  readonly dkim: EmailAuthVerdict;
  readonly dmarc: EmailAuthVerdict;
  readonly allPass: boolean;
}

export interface InboundEmailAttachmentMeta {
  readonly filename: string;
  readonly content_type: string;
  readonly size: number;
}

export interface ParsedInboundEmail {
  readonly provider: 'resend' | 'agentmail';
  readonly providerEventId: string;
  readonly svixId: string;
  readonly emailMessageId: string | null;
  readonly inReplyTo: string | null;
  readonly references: readonly string[];
  readonly fromAddress: string;
  readonly toAddresses: readonly string[];
  readonly ccAddresses: readonly string[];
  readonly subject: string;
  readonly textBody: string;
  readonly ownerNote: string;
  readonly forwardedContent: string;
  readonly snippet: string;
  readonly attachments: readonly InboundEmailAttachmentMeta[];
  readonly auth: InboundEmailAuthEvaluation;
  readonly autoSubmitted: boolean;
  readonly receivedAt: string;
}

function readCaseInsensitiveHeader(
  headersObj: Readonly<Record<string, unknown>> | null,
  targetName: string,
): unknown {
  if (!headersObj) return undefined;
  const want = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headersObj)) {
    if (key.trim().toLowerCase() === want) return value;
  }
  return undefined;
}

function parseReferencesTokens(raw: unknown): string[] {
  const out: string[] = [];
  const seenKeys = new Set<string>();
  const pushFromText = (text: string) => {
    for (const token of text.split(/\s+/)) {
      const normalized = normalizeEmailMessageId(token);
      const key = normalized?.toLowerCase();
      if (!normalized || !key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push(normalized);
      if (out.length >= 200) return;
    }
  };
  if (typeof raw === 'string') {
    pushFromText(raw);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') pushFromText(item);
      if (out.length >= 200) break;
    }
  }
  // RFC 5322 References orders oldest ancestor first and newest parent last: keep the latest 20.
  return out.slice(-20);
}

function extractThreadingHeaders(
  headersObj: Readonly<Record<string, unknown>> | null,
  payloadObj: Readonly<Record<string, unknown>> | null,
): {
  readonly emailMessageId: string | null;
  readonly inReplyTo: string | null;
  readonly references: readonly string[];
} {
  const rawMessageId =
    payloadObj?.['message_id'] ??
    readCaseInsensitiveHeader(headersObj, 'message-id') ??
    payloadObj?.['messageId'];
  const rawInReplyTo =
    payloadObj?.['in_reply_to'] ??
    readCaseInsensitiveHeader(headersObj, 'in-reply-to') ??
    payloadObj?.['inReplyTo'];
  const rawReferences =
    payloadObj?.['references'] ?? readCaseInsensitiveHeader(headersObj, 'references');
  return {
    emailMessageId: normalizeEmailMessageId(
      Array.isArray(rawMessageId) ? rawMessageId[0] : rawMessageId,
    ),
    inReplyTo: normalizeEmailMessageId(
      Array.isArray(rawInReplyTo) ? rawInReplyTo[0] : rawInReplyTo,
    ),
    references: parseReferencesTokens(rawReferences),
  };
}

export type ParseInboundWebhookOutcome =
  | { readonly kind: 'ignored'; readonly reason: string }
  | { readonly kind: 'email'; readonly email: ParsedInboundEmail };

function collectHeaderEntries(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  names: readonly string[],
): string[] {
  const lowerWanted = new Set(names.map((n) => n.toLowerCase()));
  const out: string[] = [];
  for (const [key, val] of Object.entries(headers)) {
    if (!lowerWanted.has(key.trim().toLowerCase())) continue;
    if (typeof val === 'string') {
      if (val.trim().length > 0) out.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim().length > 0) out.push(item.trim());
      }
    }
  }
  return out;
}

function readSingleHeaderValue(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  names: readonly string[],
): { readonly value: string; readonly conflict: boolean } {
  const entries = collectHeaderEntries(headers, names);
  if (entries.length === 0) return { value: '', conflict: false };
  const parts: string[] = [];
  for (const entry of entries) {
    for (const piece of entry.split(',')) {
      const trimmed = piece.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  if (parts.length === 0) return { value: '', conflict: false };
  const unique = new Set(parts);
  if (unique.size > 1) return { value: '', conflict: true };
  return { value: parts[0]!, conflict: false };
}

function readSignatureHeader(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  names: readonly string[],
): string {
  return collectHeaderEntries(headers, names).join(' ');
}

function normalizeSvixSecret(secret: string): string | null {
  const trimmed = secret.trim();
  if (!trimmed.startsWith('whsec_')) return null;
  const raw = trimmed.slice('whsec_'.length);
  if (raw.length < 16 || raw.length > 512) return null;
  // Normalize base64url to canonical padded base64 for `standardwebhooks` (`@scure/base`).
  const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) return null;
  try {
    const decoded = Buffer.from(b64, 'base64');
    return decoded.length >= 12 ? `whsec_${decoded.toString('base64')}` : null;
  } catch {
    return null;
  }
}

/**
 * Cryptographic Svix / Standard Webhooks HMAC-SHA256 verification powered by `standardwebhooks`
 * (ADR-0100 / ADR-0115). Used identically by Resend (`email.received`) and AgentMail
 * (`message.received`). Fail-closed on missing/conflicting headers, invalid timestamp, expired
 * replay window (>5 min), malformed `whsec_` key, or constant-time signature mismatch.
 */
export function verifySvixWebhookSignature(input: {
  readonly rawBody: string | Uint8Array;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly secret: string;
  readonly nowMs?: number | undefined;
  readonly toleranceSec?: number | undefined;
}): SvixVerificationResult {
  const idHeader = readSingleHeaderValue(input.headers, ['svix-id', 'webhook-id']);
  const tsHeader = readSingleHeaderValue(input.headers, ['svix-timestamp', 'webhook-timestamp']);
  if (idHeader.conflict || tsHeader.conflict) {
    return { ok: false, reason: 'conflicting_signature_headers' };
  }
  const svixId = idHeader.value;
  const svixTimestamp = tsHeader.value;
  const svixSignature = readSignatureHeader(input.headers, ['svix-signature', 'webhook-signature']);
  if (!svixId || !svixTimestamp || !svixSignature) {
    return { ok: false, reason: 'missing_signature_headers' };
  }
  if (!/^\d{9,12}$/.test(svixTimestamp)) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  const timestampSec = Number.parseInt(svixTimestamp, 10);
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const tolerance = input.toleranceSec ?? SVIX_DEFAULT_TOLERANCE_SEC;
  if (!Number.isFinite(timestampSec) || Math.abs(nowSec - timestampSec) > tolerance) {
    return { ok: false, reason: 'timestamp_out_of_window' };
  }
  const normalizedSecret = normalizeSvixSecret(input.secret);
  if (!normalizedSecret) {
    return { ok: false, reason: 'invalid_signing_secret' };
  }

  // Support whitespace-separated signatures as well as RFC 9110 bare-comma or `, `-joined proxies.
  const normalizedEntries = svixSignature
    .split(/\s+|,(?=v\d+,)/)
    .map((entry) => entry.replace(/^,+|,+$/g, ''))
    .filter(Boolean);

  let webhook: Webhook;
  try {
    webhook = new Webhook(normalizedSecret);
  } catch {
    return { ok: false, reason: 'invalid_signing_secret' };
  }

  const bodyPayload =
    typeof input.rawBody === 'string'
      ? input.rawBody
      : Buffer.from(input.rawBody.buffer, input.rawBody.byteOffset, input.rawBody.byteLength);

  if (input.nowMs === undefined && input.toleranceSec === undefined) {
    try {
      webhook.verify(
        bodyPayload,
        {
          'webhook-id': svixId,
          'webhook-timestamp': svixTimestamp,
          'webhook-signature': normalizedEntries.join(' '),
        },
        { jsonParse: false },
      );
      return { ok: true, svixId, timestampSec };
    } catch (err) {
      if (err instanceof Error && /timestamp/i.test(err.message)) {
        return { ok: false, reason: 'timestamp_out_of_window' };
      }
      return { ok: false, reason: 'signature_mismatch' };
    }
  }

  const expectedSigned = webhook.sign(svixId, new Date(timestampSec * 1000), bodyPayload);
  const expectedSig = expectedSigned.startsWith('v1,') ? expectedSigned.slice(3) : expectedSigned;
  const expectedBuf = Buffer.from(expectedSig, 'utf8');

  for (const entry of normalizedEntries) {
    const commaIdx = entry.indexOf(',');
    if (commaIdx <= 0) continue;
    const version = entry.slice(0, commaIdx);
    const sig = entry.slice(commaIdx + 1);
    if (version !== 'v1' || !sig) continue;
    const sigBuf = Buffer.from(sig, 'utf8');
    if (sigBuf.length !== expectedBuf.length) continue;
    if (timingSafeEqual(sigBuf, expectedBuf)) {
      return { ok: true, svixId, timestampSec };
    }
  }
  return { ok: false, reason: 'signature_mismatch' };
}

/**
 * Extracts exactly one plain email address from an RFC 5322 `From:` header via `email-addresses`.
 * Defends against display-name spoofing (`"owner@example.com" <attacker@evil.example>` resolves to
 * `attacker@evil.example`) and fails closed (`null`) on multi-address, group, or malformed headers.
 */
export function extractSingleEmailAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (trimmed.includes('\r') || trimmed.includes('\n')) return null;

  const parsed = emailAddresses.parseOneAddress({
    input: trimmed,
    rfc6532: true,
    rejectTLD: true,
  });
  if (!parsed || parsed.type !== 'mailbox' || !parsed.address) {
    return null;
  }
  return normalizeEmailAddress(parsed.address);
}

function normalizeEmailListFromUnknown(raw: unknown): string[] {
  const candidates: string[] = [];
  const collectFromString = (value: string) => {
    const single = extractSingleEmailAddress(value);
    if (single) {
      candidates.push(single);
      return;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 4096 || trimmed.includes('\r') || trimmed.includes('\n')) {
      return;
    }
    const parsedList = emailAddresses.parseAddressList({
      input: trimmed,
      rfc6532: true,
      rejectTLD: true,
    });
    if (!parsedList) return;
    for (const entry of parsedList) {
      if (entry.type === 'mailbox' && entry.address) {
        const normalized = normalizeEmailAddress(entry.address);
        if (normalized) candidates.push(normalized);
      }
    }
  };

  if (typeof raw === 'string') {
    collectFromString(raw);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') collectFromString(item);
    }
  }
  return normalizeEmailRecipientList([candidates]);
}

function normalizeAuthVerdictString(raw: string): EmailAuthVerdict | null {
  const lower = raw.trim().toLowerCase();
  if (
    lower === 'pass' ||
    lower === 'fail' ||
    lower === 'softfail' ||
    lower === 'neutral' ||
    lower === 'none' ||
    lower === 'temperror' ||
    lower === 'permerror'
  ) {
    return lower;
  }
  if (lower === 'gray') return 'neutral';
  if (lower === 'processing_failed') return 'temperror';
  return null;
}

function normalizeAuthVerdict(raw: unknown): EmailAuthVerdict | null {
  if (typeof raw === 'string') {
    return normalizeAuthVerdictString(raw);
  }
  if (Array.isArray(raw)) {
    let merged: EmailAuthVerdict = 'unknown';
    let sawAny = false;
    for (const item of raw) {
      const verdict = normalizeAuthVerdict(item);
      if (!verdict) continue;
      sawAny = true;
      merged = mergeVerdict(merged, verdict);
    }
    return sawAny ? merged : null;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const key of ['verdict', 'status', 'result'] as const) {
      if (typeof obj[key] === 'string') {
        return normalizeAuthVerdictString(obj[key]);
      }
    }
  }
  return null;
}

/**
 * Strips RFC 8601 parenthesized comments `(...)` and blanks quoted strings `"..."` in a single
 * pass so neither comments nor quoted parameter values (e.g. `smtp.mailfrom="dmarc=pass"@evil`)
 * can inject `;` or `,` delimiters or spoof mechanism verdicts. Fails closed (`null`) on
 * unclosed comments or quotes so malformed headers can never truncate trailing `fail` verdicts.
 */
function sanitizeRfc8601Header(headerValue: string): string | null {
  let out = '';
  let commentDepth = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < headerValue.length; i += 1) {
    const ch = headerValue[i]!;
    if (commentDepth > 0) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '(') {
        commentDepth += 1;
        continue;
      }
      if (ch === ')') {
        commentDepth -= 1;
        if (commentDepth === 0) out += ' ';
        continue;
      }
      continue;
    }
    if (inQuotes) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
        out += '"';
      }
      continue;
    }
    if (ch === '(') {
      commentDepth = 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      out += '"';
      continue;
    }
    out += ch;
  }
  if (commentDepth > 0 || inQuotes) return null;
  return out;
}

function mergeVerdict(
  current: EmailAuthVerdict,
  incoming: EmailAuthVerdict | null,
): EmailAuthVerdict {
  if (!incoming) return current;
  // Fail-closed precedence: any explicit non-pass verdict overrides pass/unknown.
  if (current !== 'unknown' && current !== 'pass') return current;
  if (incoming !== 'pass') return incoming;
  return 'pass';
}

function mergeDowngradeOnly(
  current: EmailAuthVerdict,
  incoming: EmailAuthVerdict | null,
): EmailAuthVerdict {
  if (!incoming || incoming === 'pass' || incoming === 'unknown') return current;
  return mergeVerdict(current, incoming);
}

function isTrustedProviderAuthservId(
  authservId: string,
  provider?: 'resend' | 'agentmail' | undefined,
): boolean {
  const clean = authservId.trim().toLowerCase().replace(/\.$/, '');
  if (!clean || !HOSTNAME_RE.test(clean)) return false;
  const suffixes = provider ? TRUSTED_AUTHSERV_SUFFIXES[provider] : ALL_TRUSTED_AUTHSERV_SUFFIXES;
  return suffixes.some((suffix) => clean === suffix || clean.endsWith(`.${suffix}`));
}

const RFC8601_CLAUSE_VERDICT_RE = /^\s*(spf|dkim|dmarc)\s*=\s*([a-z]+)(?=$|\s)/i;

interface ParsedAuthResultsSegment {
  readonly authservId: string;
  readonly spf: EmailAuthVerdict;
  readonly dkim: EmailAuthVerdict;
  readonly dmarc: EmailAuthVerdict;
}

function parseAuthenticationResultsHeader(rawHeader: string): {
  readonly malformed: boolean;
  readonly segments: readonly ParsedAuthResultsSegment[];
} {
  const sanitized = sanitizeRfc8601Header(rawHeader);
  if (sanitized === null) {
    return { malformed: true, segments: [] };
  }
  // Per RFC 8601 §2.2, unquoted non-comment commas are invalid inside a single header and indicate
  // flattened duplicate headers (e.g. `trusted.com; spf=pass, attacker.example; dmarc=pass`).
  const rawSegments = sanitized.split(',');
  const segments: ParsedAuthResultsSegment[] = [];
  for (const segment of rawSegments) {
    const clauses = segment.split(';');
    if (clauses.length < 2) {
      segments.push({ authservId: '', spf: 'unknown', dkim: 'unknown', dmarc: 'unknown' });
      continue;
    }
    // Clause 0 is `authserv-id [CFWS authres-version]` per RFC 8601 §2.2.
    const authservId = clauses[0]!.trim().split(/\s+/)[0]?.toLowerCase().replace(/\.$/, '') ?? '';
    let spf: EmailAuthVerdict = 'unknown';
    let dkim: EmailAuthVerdict = 'unknown';
    let dmarc: EmailAuthVerdict = 'unknown';
    for (const clause of clauses.slice(1)) {
      const match = RFC8601_CLAUSE_VERDICT_RE.exec(clause);
      if (!match) continue;
      const mech = match[1]?.toLowerCase();
      const verdict = normalizeAuthVerdictString(match[2] ?? '');
      if (!mech || !verdict) continue;
      if (mech === 'spf') spf = mergeVerdict(spf, verdict);
      else if (mech === 'dkim') dkim = mergeVerdict(dkim, verdict);
      else if (mech === 'dmarc') dmarc = mergeVerdict(dmarc, verdict);
    }
    segments.push({ authservId, spf, dkim, dmarc });
  }
  return { malformed: false, segments };
}

/**
 * Evaluates SPF, DKIM, and DMARC verdicts fail-closed across structured provider fields
 * and strict RFC 8601 `Authentication-Results` clauses (ADR-0100).
 * - When structured provider verdicts are present, they are the sole source permitted to
 *   produce `'pass'`; raw `Authentication-Results` headers may only fail-closed downgrade.
 * - When structured verdicts are absent, only the topmost comma-delimited segment of the
 *   topmost `Authentication-Results` header bearing a trusted provider `authserv-id` may
 *   produce `'pass'`; untrusted, lower, or comma-joined segments may only downgrade.
 * - Any malformed header with unclosed comments or quotes fails closed immediately.
 */
export function evaluateInboundEmailAuth(input: {
  readonly provider?: 'resend' | 'agentmail' | undefined;
  readonly structured?: Readonly<Record<string, unknown>> | null | undefined;
  readonly headers?: Readonly<Record<string, unknown>> | null | undefined;
  readonly forceUnauthenticated?: boolean | undefined;
}): InboundEmailAuthEvaluation {
  if (input.forceUnauthenticated) {
    return { spf: 'fail', dkim: 'fail', dmarc: 'fail', allPass: false };
  }
  let spf: EmailAuthVerdict = 'unknown';
  let dkim: EmailAuthVerdict = 'unknown';
  let dmarc: EmailAuthVerdict = 'unknown';
  let hasStructuredAuth = false;

  if (input.structured && typeof input.structured === 'object') {
    const obj = input.structured;
    if ('spf' in obj || 'dkim' in obj || 'dmarc' in obj) {
      hasStructuredAuth = true;
    }
    const sSpf = normalizeAuthVerdict(obj['spf']);
    const sDkim = normalizeAuthVerdict(obj['dkim']);
    const sDmarc = normalizeAuthVerdict(obj['dmarc']);
    if (sSpf || sDkim || sDmarc) hasStructuredAuth = true;
    spf = mergeVerdict(spf, sSpf);
    dkim = mergeVerdict(dkim, sDkim);
    dmarc = mergeVerdict(dmarc, sDmarc);
  }

  if (input.headers && typeof input.headers === 'object') {
    let sawTopSegment = false;
    for (const [key, value] of Object.entries(input.headers)) {
      if (key.trim().toLowerCase() !== 'authentication-results') continue;
      const values = Array.isArray(value)
        ? value.filter((v): v is string => typeof v === 'string')
        : typeof value === 'string'
          ? [value]
          : [];
      for (const headerVal of values) {
        const parsed = parseAuthenticationResultsHeader(headerVal);
        if (parsed.malformed) {
          sawTopSegment = true;
          spf = mergeDowngradeOnly(spf, 'permerror');
          dkim = mergeDowngradeOnly(dkim, 'permerror');
          dmarc = mergeDowngradeOnly(dmarc, 'permerror');
          continue;
        }
        for (const segment of parsed.segments) {
          const isTop = !sawTopSegment;
          sawTopSegment = true;
          const allowPassFromHeader =
            !hasStructuredAuth &&
            isTop &&
            isTrustedProviderAuthservId(segment.authservId, input.provider);
          const combine = allowPassFromHeader ? mergeVerdict : mergeDowngradeOnly;
          spf = combine(spf, segment.spf === 'unknown' ? null : segment.spf);
          dkim = combine(dkim, segment.dkim === 'unknown' ? null : segment.dkim);
          dmarc = combine(dmarc, segment.dmarc === 'unknown' ? null : segment.dmarc);
        }
      }
    }
  }

  return {
    spf,
    dkim,
    dmarc,
    allPass: spf === 'pass' && dkim === 'pass' && dmarc === 'pass',
  };
}

export function isAutoSubmittedHeaders(
  headers: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!headers || typeof headers !== 'object') return false;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim().toLowerCase();
    const val = (
      Array.isArray(rawVal)
        ? rawVal.filter((v): v is string => typeof v === 'string').join(' ')
        : typeof rawVal === 'string'
          ? rawVal
          : ''
    )
      .trim()
      .toLowerCase();
    if (!val) continue;
    if (key === 'auto-submitted' && val !== 'no') return true;
    if (key === 'precedence' && /\b(?:auto_reply|bulk|junk)\b/.test(val)) return true;
    if (key === 'x-autoreply' && val !== 'no' && val !== '0' && val !== 'false') return true;
    if (key === 'x-auto-response-suppress' && /\b(?:all|auto_reply)\b/.test(val)) return true;
  }
  return false;
}

/** Deterministic HTML-to-plain-text fallback for HTML-only emails (zero execution). */
export function extractPlainTextFromHtml(html: string, maxChars = 20_000): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\s*(script|style|noscript|head)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/\s*(?:p|div|li|tr|h[1-6]|blockquote|section|article)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const decoded = withoutBlocks
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);/gi, "'");
  return decoded
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .slice(0, maxChars);
}

const FORWARD_BOUNDARY_PATTERNS: readonly RegExp[] = [
  /^-{3,}\s*(?:forwarded message|original message|原始邮件|转发邮件|转发的邮件)\s*-{3,}\s*$/i,
  /^begin forwarded message:\s*$/i,
  /^on .{5,180}\bwrote:\s*$/i,
  /^在 .{5,180}写道[:：]\s*$/,
  /^发件人[:：]\s*.+$/,
  /^from:\s*.+@.+$/i,
];

/**
 * Structurally separates top-level owner prose from forwarded or quoted third-party text
 * so forwarded content is always isolated inside `<external_data trust="untrusted">`.
 */
export function splitInboundEmailBody(rawText: string): {
  readonly ownerNote: string;
  readonly forwardedContent: string;
} {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return { ownerNote: '', forwardedContent: '' };
  const lines = normalized.split('\n');
  let splitIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('>')) {
      splitIdx = i;
      break;
    }
    if (FORWARD_BOUNDARY_PATTERNS.some((re) => re.test(trimmed))) {
      splitIdx = i;
      break;
    }
  }
  if (splitIdx === -1) {
    return {
      ownerNote: normalized.slice(0, 8_000),
      forwardedContent: '',
    };
  }
  const ownerNote = lines.slice(0, splitIdx).join('\n').trim().slice(0, 8_000);
  const forwardedContent = lines.slice(splitIdx).join('\n').trim().slice(0, 16_000);
  return { ownerNote, forwardedContent };
}

function parseAttachmentsMeta(raw: unknown): InboundEmailAttachmentMeta[] {
  if (!Array.isArray(raw)) return [];
  const out: InboundEmailAttachmentMeta[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const filename =
      typeof obj['filename'] === 'string' && obj['filename'].trim()
        ? obj['filename'].trim().slice(0, 200)
        : typeof obj['name'] === 'string' && obj['name'].trim()
          ? obj['name'].trim().slice(0, 200)
          : 'attachment';
    const contentType =
      typeof obj['content_type'] === 'string'
        ? obj['content_type'].trim().slice(0, 120)
        : typeof obj['contentType'] === 'string'
          ? obj['contentType'].trim().slice(0, 120)
          : 'application/octet-stream';
    const size =
      typeof obj['size'] === 'number' && Number.isFinite(obj['size']) && obj['size'] >= 0
        ? Math.trunc(obj['size'])
        : 0;
    out.push({ filename, content_type: contentType, size });
  }
  return out;
}

function normalizeIsoTimestamp(raw: unknown, fallbackNowMs: number): string {
  if (typeof raw === 'string' && raw.trim() && !Number.isNaN(Date.parse(raw))) {
    return new Date(Date.parse(raw)).toISOString();
  }
  return new Date(fallbackNowMs).toISOString();
}

function makeSnippet(text: string, subject: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const base = clean || subject.trim();
  return base.slice(0, 220);
}

function hasExplicitValue(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'string') return raw.trim().length > 0;
  return true;
}

/**
 * Verifies any `From` entries inside `headers` agree with the parsed `fromAddress`.
 * Rejects duplicate `From` headers or mismatched/unparseable values fail-closed.
 */
function headersFromMatches(
  headers: Readonly<Record<string, unknown>> | null,
  fromAddress: string,
): boolean {
  if (!headers) return true;
  let sawFromHeader = false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.trim().toLowerCase() !== 'from') continue;
    if (sawFromHeader) return false;
    sawFromHeader = true;
    if (Array.isArray(value)) {
      if (value.length !== 1) return false;
      const parsed = extractSingleEmailAddress(value[0]);
      if (!parsed || parsed !== fromAddress) return false;
    } else {
      const parsed = extractSingleEmailAddress(value);
      if (!parsed || parsed !== fromAddress) return false;
    }
  }
  return true;
}

/**
 * Parses a verified Resend or AgentMail webhook payload (fetching full email details for
 * Resend via `OutboundHttpGuard`) into a normalized `ParsedInboundEmail`.
 */
export async function parseAndFetchInboundWebhook(input: {
  readonly provider: 'resend' | 'agentmail';
  readonly rawBody: string;
  readonly svixId: string;
  readonly apiKeyHandle: string;
  readonly httpGuard: OutboundHttpGuard;
  readonly accountAddress?: string | undefined;
  readonly nowMs?: number | undefined;
}): Promise<ParseInboundWebhookOutcome> {
  const nowMs = input.nowMs ?? Date.now();
  const expectedAccount = input.accountAddress ? normalizeEmailAddress(input.accountAddress) : null;
  const parsed = safeJsonParse<unknown>(input.rawBody);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AiloraError('ERR_VALIDATION', 'Inbound email webhook body is not valid JSON');
  }
  const event = parsed as Record<string, unknown>;

  if (input.provider === 'resend') {
    const eventType = typeof event['type'] === 'string' ? event['type'].trim() : '';
    if (eventType !== 'email.received') {
      return { kind: 'ignored', reason: `unsupported_event:${eventType || 'unknown'}` };
    }
    const data =
      event['data'] && typeof event['data'] === 'object' && !Array.isArray(event['data'])
        ? (event['data'] as Record<string, unknown>)
        : null;
    const emailId = typeof data?.['email_id'] === 'string' ? data['email_id'].trim() : '';
    if (!RESEND_EMAIL_ID_RE.test(emailId)) {
      throw new AiloraError('ERR_VALIDATION', 'Resend webhook missing valid email_id');
    }
    const res = await input.httpGuard.fetch({
      url: `https://api.resend.com/emails/receiving/${encodeURIComponent(emailId)}`,
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': EMAIL_API_USER_AGENT,
      },
      credentialHandle: input.apiKeyHandle,
      credentialHeader: 'authorization',
      credentialPrefix: 'Bearer ',
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 15_000,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new AiloraError(
        'ERR_EMAIL_DELIVERY_FAILED',
        `Resend receiving lookup failed with status ${res.status}`,
      );
    }
    const fetched = safeJsonParse<unknown>(res.bodyText);
    if (!fetched || typeof fetched !== 'object' || Array.isArray(fetched)) {
      throw new AiloraError('ERR_EMAIL_DELIVERY_FAILED', 'Resend receiving payload was invalid');
    }
    const detail = fetched as Record<string, unknown>;
    const headersObj =
      detail['headers'] &&
      typeof detail['headers'] === 'object' &&
      !Array.isArray(detail['headers'])
        ? (detail['headers'] as Record<string, unknown>)
        : null;
    // Fail closed if `detail.from` is present but malformed/multi-address; never fall back to `data.from`.
    const fromAddress = hasExplicitValue(detail['from'])
      ? extractSingleEmailAddress(detail['from'])
      : extractSingleEmailAddress(data?.['from']);
    if (!fromAddress) {
      return { kind: 'ignored', reason: 'unparseable_from_address' };
    }
    if (!headersFromMatches(headersObj, fromAddress)) {
      return { kind: 'ignored', reason: 'from_header_mismatch' };
    }
    const toAddresses = normalizeEmailListFromUnknown(detail['to'] ?? data?.['to']);
    const ccAddresses = normalizeEmailListFromUnknown(detail['cc'] ?? data?.['cc']);
    const bccAddresses = normalizeEmailListFromUnknown(detail['bcc'] ?? data?.['bcc']);
    const receivedFor = normalizeEmailListFromUnknown(
      detail['received_for'] ?? data?.['received_for'],
    );
    if (expectedAccount) {
      const targetMatch =
        receivedFor.length > 0
          ? receivedFor.includes(expectedAccount)
          : toAddresses.includes(expectedAccount) ||
            ccAddresses.includes(expectedAccount) ||
            bccAddresses.includes(expectedAccount);
      if (!targetMatch) {
        return { kind: 'ignored', reason: 'recipient_mismatch' };
      }
    }
    const subject =
      typeof detail['subject'] === 'string'
        ? detail['subject'].trim().slice(0, 500)
        : typeof data?.['subject'] === 'string'
          ? data['subject'].trim().slice(0, 500)
          : '';
    const plainText =
      typeof detail['text'] === 'string' && detail['text'].trim().length > 0
        ? detail['text'].slice(0, 20_000)
        : typeof detail['html'] === 'string' && detail['html'].trim().length > 0
          ? extractPlainTextFromHtml(detail['html'])
          : '';
    const authObj =
      detail['authentication'] &&
      typeof detail['authentication'] === 'object' &&
      !Array.isArray(detail['authentication'])
        ? (detail['authentication'] as Record<string, unknown>)
        : null;
    const auth = evaluateInboundEmailAuth({
      provider: 'resend',
      structured: authObj,
      headers: headersObj,
    });
    const { ownerNote, forwardedContent } = splitInboundEmailBody(plainText);
    const threading = extractThreadingHeaders(headersObj, detail);
    return {
      kind: 'email',
      email: {
        provider: 'resend',
        providerEventId: emailId,
        svixId: input.svixId,
        emailMessageId: threading.emailMessageId ?? normalizeEmailMessageId(emailId),
        inReplyTo: threading.inReplyTo,
        references: threading.references,
        fromAddress,
        toAddresses,
        ccAddresses,
        subject,
        textBody: plainText,
        ownerNote,
        forwardedContent,
        snippet: makeSnippet(ownerNote || plainText, subject),
        attachments: parseAttachmentsMeta(detail['attachments'] ?? data?.['attachments']),
        auth,
        autoSubmitted: isAutoSubmittedHeaders(headersObj),
        receivedAt: normalizeIsoTimestamp(detail['created_at'] ?? event['created_at'], nowMs),
      },
    };
  }

  // AgentMail webhook payload (`message.received` or `message.received.unauthenticated`)
  const eventType =
    typeof event['event_type'] === 'string'
      ? event['event_type'].trim()
      : typeof event['type'] === 'string'
        ? event['type'].trim()
        : '';
  if (eventType !== 'message.received' && eventType !== 'message.received.unauthenticated') {
    return { kind: 'ignored', reason: `unsupported_event:${eventType || 'unknown'}` };
  }
  const msg =
    event['message'] && typeof event['message'] === 'object' && !Array.isArray(event['message'])
      ? (event['message'] as Record<string, unknown>)
      : event['data'] && typeof event['data'] === 'object' && !Array.isArray(event['data'])
        ? (event['data'] as Record<string, unknown>)
        : null;
  if (!msg) {
    throw new AiloraError('ERR_VALIDATION', 'AgentMail webhook missing message payload');
  }
  const messageId =
    typeof msg['message_id'] === 'string' && msg['message_id'].trim()
      ? msg['message_id'].trim()
      : typeof msg['id'] === 'string' && msg['id'].trim()
        ? msg['id'].trim()
        : input.svixId;
  const headersObj =
    msg['headers'] && typeof msg['headers'] === 'object' && !Array.isArray(msg['headers'])
      ? (msg['headers'] as Record<string, unknown>)
      : null;
  const fromAddress = extractSingleEmailAddress(msg['from']);
  if (!fromAddress) {
    return { kind: 'ignored', reason: 'unparseable_from_address' };
  }
  if (!headersFromMatches(headersObj, fromAddress)) {
    return { kind: 'ignored', reason: 'from_header_mismatch' };
  }
  const toAddresses = normalizeEmailListFromUnknown(msg['to']);
  const ccAddresses = normalizeEmailListFromUnknown(msg['cc']);
  const bccAddresses = normalizeEmailListFromUnknown(msg['bcc']);
  if (expectedAccount) {
    const rawInboxId = msg['inbox_id'];
    if (hasExplicitValue(rawInboxId)) {
      const normalizedInbox = extractSingleEmailAddress(rawInboxId);
      if (!normalizedInbox || normalizedInbox !== expectedAccount) {
        return { kind: 'ignored', reason: 'inbox_mismatch' };
      }
    } else if (
      !toAddresses.includes(expectedAccount) &&
      !ccAddresses.includes(expectedAccount) &&
      !bccAddresses.includes(expectedAccount)
    ) {
      return { kind: 'ignored', reason: 'inbox_mismatch' };
    }
  }
  const subject = typeof msg['subject'] === 'string' ? msg['subject'].trim().slice(0, 500) : '';
  const plainText =
    typeof msg['text'] === 'string' && msg['text'].trim().length > 0
      ? msg['text'].slice(0, 20_000)
      : typeof msg['extracted_text'] === 'string' && msg['extracted_text'].trim().length > 0
        ? msg['extracted_text'].slice(0, 20_000)
        : typeof msg['html'] === 'string' && msg['html'].trim().length > 0
          ? extractPlainTextFromHtml(msg['html'])
          : '';
  const authObj =
    msg['authentication_results'] &&
    typeof msg['authentication_results'] === 'object' &&
    !Array.isArray(msg['authentication_results'])
      ? (msg['authentication_results'] as Record<string, unknown>)
      : msg['authentication'] &&
          typeof msg['authentication'] === 'object' &&
          !Array.isArray(msg['authentication'])
        ? (msg['authentication'] as Record<string, unknown>)
        : null;
  const auth = evaluateInboundEmailAuth({
    provider: 'agentmail',
    structured: authObj,
    headers: headersObj,
    forceUnauthenticated: eventType === 'message.received.unauthenticated',
  });
  const { ownerNote, forwardedContent } = splitInboundEmailBody(plainText);
  const threading = extractThreadingHeaders(headersObj, msg);
  return {
    kind: 'email',
    email: {
      provider: 'agentmail',
      providerEventId: messageId,
      svixId: input.svixId,
      emailMessageId: threading.emailMessageId ?? normalizeEmailMessageId(messageId),
      inReplyTo: threading.inReplyTo,
      references: threading.references,
      fromAddress,
      toAddresses,
      ccAddresses,
      subject,
      textBody: plainText,
      ownerNote,
      forwardedContent,
      snippet: makeSnippet(ownerNote || plainText, subject),
      attachments: parseAttachmentsMeta(msg['attachments']),
      auth,
      autoSubmitted: isAutoSubmittedHeaders(headersObj),
      receivedAt: normalizeIsoTimestamp(
        msg['received_timestamp'] ?? msg['timestamp'] ?? msg['created_at'],
        nowMs,
      ),
    },
  };
}

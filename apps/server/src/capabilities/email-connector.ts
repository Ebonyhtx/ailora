import { connect as netConnect, isIP, type Socket } from 'node:net';
import nodemailer from 'nodemailer';
import {
  AiloraError,
  EmailAccountCreateSchema,
  EmailSendInputSchema,
  EmailTestConnectionResultSchema,
  normalizeEmailAddress,
  normalizeEmailMessageId,
  normalizeEmailRecipientList,
  resolveEmailProviderEndpoint,
  safeJsonParse,
  type EmailProvider,
  type EmailSendInput,
  type EmailTestConnectionResult,
} from '@ailora/protocol';
import {
  EmailAccountStore,
  OutboundEmailStore,
  normalizeSmtpHost,
  parseBoundOwnerEmailsJson,
  type EmailAccountRow,
} from '../approval/index.js';
import { SecretRedactor, isBlockedIpAddress, type DnsLookupFn } from '../vault/index.js';
import {
  EMAIL_API_USER_AGENT,
  parseAndFetchInboundWebhook,
  verifySvixWebhookSignature,
  type ParsedInboundEmail,
} from './email-inbound.js';
import {
  createOutboundHttpGuard,
  type OutboundGuardTransport,
  type OutboundHttpGuard,
} from './outbound-guard.js';

const SAFE_DEFAULT_TIMEOUT_MS = 20_000;
const HOST_LOOKUP_TIMEOUT_MS = 5_000;
const CREDENTIAL_HANDLE_RE = /cred:\/\/[a-z0-9._-]+/i;
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal'];

export interface EmailAccountConfig {
  readonly id: string;
  readonly provider: EmailProvider;
  readonly address: string;
  readonly display_name: string;
  readonly smtp_host: string;
  readonly smtp_port: number;
  readonly secure: boolean;
  readonly username: string;
  readonly vault_handle: string;
  readonly inbound_enabled: boolean;
  readonly webhook_secret_handle: string | null;
  readonly bound_owner_emails: readonly string[];
  readonly owner_auto_route: boolean;
}

export interface EmailTransportMessage {
  readonly account: EmailAccountConfig;
  readonly secret: string;
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
}

export interface EmailSendMetadata {
  readonly threadId?: string | undefined;
  readonly runId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
}

export interface EmailTransportSendResult {
  readonly messageId: string;
  readonly accepted?: readonly string[];
  readonly rejected?: readonly string[];
}

/**
 * Transport seam: production uses nodemailer over a validated, DNS-pinned socket; tests
 * inject a deterministic fake so no external mail is ever sent in CI.
 */
export interface EmailTransport {
  send(message: EmailTransportMessage): Promise<EmailTransportSendResult>;
  verify(account: EmailAccountConfig, secret: string): Promise<void>;
}

export interface EmailConnectorOptions {
  readonly accounts: EmailAccountStore;
  readonly resolveSecret: (handle: string) => string | null;
  readonly redactor?: SecretRedactor | undefined;
  readonly transport?: EmailTransport | undefined;
  /** Test-only deterministic transport seam for guarded Resend/AgentMail HTTPS requests. */
  readonly apiTransport?: OutboundGuardTransport | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
}

export interface EmailSendResult {
  readonly ok: true;
  readonly account_id: string;
  readonly from: string;
  readonly recipients: readonly string[];
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc: readonly string[];
  readonly subject: string;
  readonly body_bytes: number;
  readonly message_id: string;
}

export interface EmailTestConnectionInput {
  readonly provider?: EmailProvider | undefined;
  readonly account_id?: string | undefined;
  readonly address?: string | undefined;
  readonly display_name?: string | undefined;
  readonly smtp_host?: string | undefined;
  readonly smtp_port?: number | undefined;
  readonly secure?: boolean | undefined;
  readonly username?: string | undefined;
  readonly auth_code?: string | undefined;
}

export type InboundWebhookVerificationResult =
  | {
      readonly ok: false;
      readonly httpStatus: 400 | 401 | 404 | 502;
      readonly reason: string;
    }
  | {
      readonly ok: true;
      readonly ignored: true;
      readonly reason: string;
      readonly account: EmailAccountConfig;
    }
  | {
      readonly ok: true;
      readonly ignored: false;
      readonly account: EmailAccountConfig;
      readonly email: ParsedInboundEmail;
    };

function toConfig(row: EmailAccountRow): EmailAccountConfig {
  const provider: EmailProvider =
    row.provider === 'resend' || row.provider === 'agentmail' ? row.provider : 'smtp';
  return {
    id: row.id,
    provider,
    address: row.address,
    display_name: row.display_name,
    smtp_host: row.smtp_host,
    smtp_port: row.smtp_port,
    secure: row.secure === 1,
    username: row.username,
    vault_handle: row.vault_handle,
    inbound_enabled: provider !== 'smtp' && row.inbound_enabled === 1,
    webhook_secret_handle: row.webhook_secret_handle ?? null,
    bound_owner_emails: parseBoundOwnerEmailsJson(row.bound_owner_emails_json),
    owner_auto_route: row.owner_auto_route === 1,
  };
}

function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host;
}

async function defaultDnsLookup(
  hostname: string,
): Promise<readonly { address: string; family: 4 | 6 }[]> {
  const { lookup } = await import('node:dns/promises');
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new AiloraError('ERR_EMAIL_DELIVERY_FAILED', message));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function resolvePinnedSmtpTarget(
  rawHost: string,
  options: {
    readonly allowPrivateHosts?: readonly string[] | undefined;
    readonly dnsLookup?: DnsLookupFn | undefined;
  } = {},
): Promise<{ readonly address: string; readonly family: 4 | 6; readonly host: string }> {
  const host = normalizeHost(rawHost);
  if (!host) throw new AiloraError('ERR_SSRF_BLOCKED', 'Empty outgoing mail server host');
  const allow = new Set((options.allowPrivateHosts ?? []).map((item) => normalizeHost(item)));
  const explicitlyAllowed = allow.has(host);
  if (isIP(host) !== 0) {
    if (!explicitlyAllowed && isBlockedIpAddress(host)) {
      throw new AiloraError(
        'ERR_SSRF_BLOCKED',
        'Outgoing mail server resolves to a blocked address',
      );
    }
    return { address: host, family: isIP(host) === 6 ? 6 : 4, host };
  }
  if (
    !explicitlyAllowed &&
    (host === 'localhost' || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix)))
  ) {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Outgoing mail server cannot be a local hostname');
  }
  let records: readonly { address: string; family: 4 | 6 }[];
  try {
    records = await withTimeout(
      (options.dnsLookup ?? defaultDnsLookup)(host),
      HOST_LOOKUP_TIMEOUT_MS,
      'Looking up the outgoing mail server timed out',
    );
  } catch (error) {
    if (error instanceof AiloraError) throw error;
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Outgoing mail server DNS lookup failed');
  }
  if (records.length === 0) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      'Outgoing mail server DNS lookup returned no address',
    );
  }
  if (!explicitlyAllowed && records.some((record) => isBlockedIpAddress(record.address))) {
    throw new AiloraError('ERR_SSRF_BLOCKED', 'Outgoing mail server resolves to a blocked address');
  }
  const primary = records[0]!;
  return { address: primary.address, family: primary.family, host };
}

export async function openPinnedSmtpSocket(input: {
  readonly address: string;
  readonly family: 4 | 6;
  readonly port: number;
  readonly timeoutMs?: number | undefined;
}): Promise<Socket> {
  const timeoutMs = input.timeoutMs ?? SAFE_DEFAULT_TIMEOUT_MS;
  return await new Promise<Socket>((resolve, reject) => {
    const socket = netConnect({ host: input.address, port: input.port, family: input.family });
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(
        new AiloraError('ERR_EMAIL_DELIVERY_FAILED', 'Connecting to the mail server timed out'),
      );
    }, timeoutMs);
    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(new AiloraError('ERR_EMAIL_DELIVERY_FAILED', 'Connecting to the mail server failed'));
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

function mapTransportError(error: unknown, phase: 'send' | 'verify'): AiloraError {
  if (error instanceof AiloraError) return error;
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code.toUpperCase()
      : '';
  if (code === 'EAUTH') {
    return new AiloraError(
      'ERR_EMAIL_AUTH_FAILED',
      phase === 'verify'
        ? 'Mail server authentication failed'
        : 'Mail server authentication failed; the message was not delivered',
    );
  }
  if (code === 'ETLS' || code.includes('CERT') || code.includes('SELF_SIGNED')) {
    return new AiloraError('ERR_EMAIL_TLS_FAILED', 'Secure connection to the mail server failed');
  }
  if (code === 'EENVELOPE') {
    return new AiloraError('ERR_EMAIL_RECIPIENT_REJECTED', 'The mail server rejected a recipient');
  }
  return new AiloraError(
    'ERR_EMAIL_DELIVERY_FAILED',
    phase === 'verify'
      ? 'Could not reach the mail server'
      : 'Sending the message failed; it was not delivered',
  );
}

function mapHttpApiStatusError(status: number, phase: 'send' | 'verify'): AiloraError {
  if (status === 401 || status === 403) {
    return new AiloraError(
      'ERR_EMAIL_AUTH_FAILED',
      phase === 'verify'
        ? 'Mail service rejected the API key'
        : 'Mail service rejected the API key; the message was not delivered',
    );
  }
  if (status === 404 || status === 422) {
    return new AiloraError(
      'ERR_EMAIL_RECIPIENT_REJECTED',
      phase === 'verify'
        ? 'The mail service did not recognize this address or inbox'
        : 'The mail service rejected the sender or recipient address',
    );
  }
  return new AiloraError(
    'ERR_EMAIL_DELIVERY_FAILED',
    phase === 'verify'
      ? 'Could not verify connection with the mail service'
      : 'Sending the message failed; it was not delivered',
  );
}

function formatFromHeader(account: EmailAccountConfig): string {
  const safeName = account.display_name.replace(/[\r\n"<>]/g, '').trim();
  return safeName ? `"${safeName}" <${account.address}>` : account.address;
}

/**
 * Nodemailer-backed SMTP transport (ADR-0083 Phase 2). Every connection first resolves and
 * validates the SMTP hostname, then opens a socket pinned to the validated IP address so a
 * second DNS lookup cannot rebind the target. Credentials are passed only to nodemailer and
 * never logged; plain text bodies are used without HTML, file access, or URL access.
 */
export class NodemailerEmailTransport implements EmailTransport {
  private readonly createTransportImpl: typeof nodemailer.createTransport;

  constructor(
    private readonly options: {
      readonly allowPrivateHosts?: readonly string[] | undefined;
      readonly dnsLookup?: DnsLookupFn | undefined;
      readonly timeoutMs?: number | undefined;
      readonly createTransportImpl?: typeof nodemailer.createTransport | undefined;
    } = {},
  ) {
    this.createTransportImpl = options.createTransportImpl ?? nodemailer.createTransport;
  }

  private async buildTransport(
    account: EmailAccountConfig,
    secret: string,
  ): Promise<ReturnType<typeof nodemailer.createTransport>> {
    const target = await resolvePinnedSmtpTarget(account.smtp_host, {
      ...(this.options.allowPrivateHosts !== undefined
        ? { allowPrivateHosts: this.options.allowPrivateHosts }
        : {}),
      ...(this.options.dnsLookup ? { dnsLookup: this.options.dnsLookup } : {}),
    });
    const socket = await openPinnedSmtpSocket({
      address: target.address,
      family: target.family,
      port: account.smtp_port,
      timeoutMs: this.options.timeoutMs ?? SAFE_DEFAULT_TIMEOUT_MS,
    });
    return this.createTransportImpl({
      host: account.smtp_host,
      port: account.smtp_port,
      secure: account.secure,
      requireTLS: !account.secure,
      auth: account.username ? { user: account.username, pass: secret } : undefined,
      connection: socket,
      tls: { servername: account.smtp_host, rejectUnauthorized: true },
      logger: false,
      debug: false,
      disableFileAccess: true,
      disableUrlAccess: true,
      connectionTimeout: this.options.timeoutMs ?? SAFE_DEFAULT_TIMEOUT_MS,
      greetingTimeout: this.options.timeoutMs ?? SAFE_DEFAULT_TIMEOUT_MS,
      socketTimeout: this.options.timeoutMs ?? SAFE_DEFAULT_TIMEOUT_MS,
    });
  }

  async send(message: EmailTransportMessage): Promise<EmailTransportSendResult> {
    try {
      const transport = await this.buildTransport(message.account, message.secret);
      try {
        const info = (await transport.sendMail({
          from: {
            ...(message.account.display_name ? { name: message.account.display_name } : {}),
            address: message.account.address,
          },
          to: [...message.to],
          ...(message.cc.length > 0 ? { cc: [...message.cc] } : {}),
          ...(message.bcc.length > 0 ? { bcc: [...message.bcc] } : {}),
          subject: message.subject,
          text: message.text,
          ...(message.inReplyTo ? { inReplyTo: `<${message.inReplyTo}>` } : {}),
          ...(message.references && message.references.length > 0
            ? { references: message.references.map((ref) => `<${ref}>`).join(' ') }
            : {}),
        })) as {
          messageId?: string;
          accepted?: unknown;
          rejected?: unknown;
        };
        const accepted = Array.isArray(info.accepted)
          ? info.accepted.filter((item): item is string => typeof item === 'string')
          : undefined;
        const rejected = Array.isArray(info.rejected)
          ? info.rejected.filter((item): item is string => typeof item === 'string')
          : undefined;
        if (accepted && accepted.length === 0) {
          throw new AiloraError(
            'ERR_EMAIL_RECIPIENT_REJECTED',
            'The mail server accepted no recipients',
          );
        }
        return {
          messageId: typeof info.messageId === 'string' ? info.messageId : '',
          ...(accepted ? { accepted } : {}),
          ...(rejected ? { rejected } : {}),
        };
      } finally {
        transport.close();
      }
    } catch (error) {
      throw mapTransportError(error, 'send');
    }
  }

  async verify(account: EmailAccountConfig, secret: string): Promise<void> {
    try {
      const transport = await this.buildTransport(account, secret);
      try {
        await transport.verify();
      } finally {
        transport.close();
      }
    } catch (error) {
      throw mapTransportError(error, 'verify');
    }
  }
}

export class EmailConnector {
  private readonly transport: EmailTransport;
  private readonly redactor: SecretRedactor | undefined;

  constructor(private readonly options: EmailConnectorOptions) {
    this.transport =
      options.transport ??
      new NodemailerEmailTransport({
        ...(options.allowPrivateHosts !== undefined
          ? { allowPrivateHosts: options.allowPrivateHosts }
          : {}),
        ...(options.dnsLookup ? { dnsLookup: options.dnsLookup } : {}),
      });
    this.redactor = options.redactor;
  }

  private buildApiHttpGuard(
    overrideSecret?: { readonly handle: string; readonly secret: string } | undefined,
  ): OutboundHttpGuard {
    return createOutboundHttpGuard({
      resolveSecret: (handle) => {
        if (overrideSecret && handle === overrideSecret.handle) {
          return overrideSecret.secret;
        }
        try {
          return this.options.resolveSecret(handle);
        } catch {
          return null;
        }
      },
      ...(this.redactor ? { redactor: this.redactor } : {}),
      ...(this.options.allowPrivateHosts !== undefined
        ? { allowPrivateHosts: this.options.allowPrivateHosts }
        : {}),
      ...(this.options.dnsLookup ? { dnsLookup: this.options.dnsLookup } : {}),
      ...(this.options.apiTransport ? { transport: this.options.apiTransport } : {}),
      defaultTimeoutMs: SAFE_DEFAULT_TIMEOUT_MS,
    });
  }

  listAccounts(): readonly EmailAccountRow[] {
    return this.options.accounts.listRows();
  }

  getAccount(accountId?: string): EmailAccountConfig {
    const row = accountId
      ? this.options.accounts.getRow(accountId)
      : this.options.accounts.getDefaultRow();
    if (!row) {
      throw new AiloraError(
        'ERR_EMAIL_NOT_CONFIGURED',
        accountId
          ? 'The requested sender email account is not configured'
          : 'No sender email account is configured',
      );
    }
    return toConfig(row);
  }

  private resolveAccountSecret(account: EmailAccountConfig): string {
    let secret: string | null = null;
    try {
      secret = this.options.resolveSecret(account.vault_handle);
    } catch {
      secret = null;
    }
    if (!secret) {
      throw new AiloraError(
        'ERR_EMAIL_NOT_CONFIGURED',
        'The sender email credential is unavailable; unlock the vault and re-save the account',
      );
    }
    this.redactor?.registerSecret(secret);
    return secret;
  }

  private assertSafeContent(subject: string, bodyText: string, secret: string): void {
    const inspect = `${subject}\n${bodyText}`;
    const handleMatch = CREDENTIAL_HANDLE_RE.test(inspect);
    const redacted = this.redactor ? this.redactor.redactString(inspect) !== inspect : false;
    const includesSecret = secret.length > 0 && inspect.includes(secret);
    if (handleMatch || redacted || includesSecret) {
      throw new AiloraError(
        'ERR_EMAIL_SECRET_BLOCKED',
        'Email subject or body appears to contain a credential or token; remove it before sending',
      );
    }
  }

  /**
   * Outbound-content boundary shared by the pre-authorization worker path and the final
   * transport call. Running it before building approval details/cards guarantees a secret or
   * `cred://` handle never enters approvals.context_json, impact summaries, or audit payloads.
   */
  assertOutboundContentSafe(input: {
    readonly account_id?: string | undefined;
    readonly subject: string;
    readonly body_text: string;
  }): void {
    const account = this.getAccount(input.account_id);
    const secret = this.resolveAccountSecret(account);
    this.assertSafeContent(input.subject, input.body_text, secret);
  }

  private async sendViaResend(message: EmailTransportMessage): Promise<EmailTransportSendResult> {
    const guard = this.buildApiHttpGuard();
    const replyHeaders: Record<string, string> = {};
    if (message.inReplyTo) replyHeaders['In-Reply-To'] = `<${message.inReplyTo}>`;
    if (message.references && message.references.length > 0) {
      replyHeaders['References'] = message.references.map((ref) => `<${ref}>`).join(' ');
    }
    const res = await guard.fetch({
      url: 'https://api.resend.com/emails',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': EMAIL_API_USER_AGENT,
      },
      body: JSON.stringify({
        from: formatFromHeader(message.account),
        to: [...message.to],
        ...(message.cc.length > 0 ? { cc: [...message.cc] } : {}),
        ...(message.bcc.length > 0 ? { bcc: [...message.bcc] } : {}),
        subject: message.subject,
        text: message.text,
        ...(Object.keys(replyHeaders).length > 0 ? { headers: replyHeaders } : {}),
      }),
      credentialHandle: message.account.vault_handle,
      credentialHeader: 'authorization',
      credentialPrefix: 'Bearer ',
      timeoutMs: SAFE_DEFAULT_TIMEOUT_MS,
    });
    if (res.status < 200 || res.status >= 300) {
      throw mapHttpApiStatusError(res.status, 'send');
    }
    const parsed = safeJsonParse<unknown>(res.bodyText);
    const id =
      parsed && typeof parsed === 'object' && typeof (parsed as { id?: unknown }).id === 'string'
        ? (parsed as { id: string }).id
        : '';
    return { messageId: id };
  }

  private async sendViaAgentMail(
    message: EmailTransportMessage,
  ): Promise<EmailTransportSendResult> {
    const guard = this.buildApiHttpGuard();
    const replyHeaders: Record<string, string> = {};
    if (message.inReplyTo) replyHeaders['In-Reply-To'] = `<${message.inReplyTo}>`;
    if (message.references && message.references.length > 0) {
      replyHeaders['References'] = message.references.map((ref) => `<${ref}>`).join(' ');
    }
    const res = await guard.fetch({
      url: `https://api.agentmail.to/v0/inboxes/${encodeURIComponent(message.account.address)}/messages/send`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': EMAIL_API_USER_AGENT,
      },
      body: JSON.stringify({
        to: [...message.to],
        ...(message.cc.length > 0 ? { cc: [...message.cc] } : {}),
        ...(message.bcc.length > 0 ? { bcc: [...message.bcc] } : {}),
        subject: message.subject,
        text: message.text,
        ...(Object.keys(replyHeaders).length > 0 ? { headers: replyHeaders } : {}),
      }),
      credentialHandle: message.account.vault_handle,
      credentialHeader: 'authorization',
      credentialPrefix: 'Bearer ',
      timeoutMs: SAFE_DEFAULT_TIMEOUT_MS,
    });
    if (res.status < 200 || res.status >= 300) {
      throw mapHttpApiStatusError(res.status, 'send');
    }
    const parsed = safeJsonParse<unknown>(res.bodyText);
    const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    const id =
      typeof obj?.['message_id'] === 'string'
        ? obj['message_id']
        : typeof obj?.['id'] === 'string'
          ? obj['id']
          : '';
    return { messageId: id };
  }

  private async verifyApiAccount(account: EmailAccountConfig, secret: string): Promise<void> {
    const handle = account.vault_handle;
    const guard = this.buildApiHttpGuard({ handle, secret });
    const url =
      account.provider === 'resend'
        ? 'https://api.resend.com/domains?limit=1'
        : `https://api.agentmail.to/v0/inboxes/${encodeURIComponent(account.address)}`;
    const res = await guard.fetch({
      url,
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': EMAIL_API_USER_AGENT,
      },
      credentialHandle: handle,
      credentialHeader: 'authorization',
      credentialPrefix: 'Bearer ',
      timeoutMs: SAFE_DEFAULT_TIMEOUT_MS,
    });
    if (res.status < 200 || res.status >= 300) {
      throw mapHttpApiStatusError(res.status, 'verify');
    }
  }

  async send(input: EmailSendInput, meta?: EmailSendMetadata): Promise<EmailSendResult> {
    const parsed = EmailSendInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid email payload', {
        details: { issues: parsed.error.issues },
      });
    }
    const data = parsed.data;
    const to = normalizeEmailRecipientList([data.to]);
    const cc = normalizeEmailRecipientList([data.cc]);
    const bcc = normalizeEmailRecipientList([data.bcc]);
    if (to.length === 0) {
      throw new AiloraError('ERR_VALIDATION', 'At least one recipient is required');
    }
    const account = this.getAccount(data.account_id);
    const secret = this.resolveAccountSecret(account);
    this.assertSafeContent(data.subject, data.body_text, secret);
    const allRecipients = normalizeEmailRecipientList([to, cc, bcc]);
    const effectiveTo = to.length > 0 ? to : allRecipients.slice(0, 1);
    const normalizedInReplyTo = normalizeEmailMessageId(meta?.inReplyTo);
    const normalizedRefs = (meta?.references ?? [])
      .map((item) => normalizeEmailMessageId(item))
      .filter((item): item is string => item !== null)
      .slice(0, 20);
    const message: EmailTransportMessage = {
      account,
      secret,
      to: effectiveTo,
      cc,
      bcc,
      subject: data.subject,
      text: data.body_text,
      ...(normalizedInReplyTo ? { inReplyTo: normalizedInReplyTo } : {}),
      ...(normalizedRefs.length > 0 ? { references: normalizedRefs } : {}),
    };
    let outcome: EmailTransportSendResult;
    try {
      if (account.provider === 'resend') {
        outcome = await this.sendViaResend(message);
      } else if (account.provider === 'agentmail') {
        outcome = await this.sendViaAgentMail(message);
      } else {
        outcome = await this.transport.send(message);
      }
    } catch (error) {
      throw mapTransportError(error, 'send');
    }
    if (outcome.rejected && outcome.rejected.length > 0) {
      throw new AiloraError(
        'ERR_EMAIL_RECIPIENT_REJECTED',
        'The mail server rejected one or more recipients; the message was not delivered to everyone',
      );
    }
    try {
      const previewText = this.redactor
        ? this.redactor.redactString(data.body_text.slice(0, 2000))
        : data.body_text.slice(0, 2000);
      new OutboundEmailStore(this.options.accounts.getDatabase()).recordSent({
        accountId: account.id,
        provider: account.provider,
        providerMessageId: outcome.messageId || null,
        fromAddress: account.address,
        toAddresses: effectiveTo,
        ccAddresses: cc,
        bccAddresses: bcc,
        subject: data.subject,
        bodyPreview: previewText,
        threadId: meta?.threadId ?? null,
        runId: meta?.runId ?? null,
        inReplyTo: normalizedInReplyTo,
      });
    } catch {
      // Minimal test DB harnesses without outbound_emails table remain functional.
    }
    return {
      ok: true,
      account_id: account.id,
      from: account.address,
      recipients: allRecipients,
      to: effectiveTo,
      cc,
      bcc,
      subject: data.subject,
      body_bytes: Buffer.byteLength(data.body_text, 'utf8'),
      message_id: outcome.messageId,
    };
  }

  async testConnection(input: EmailTestConnectionInput): Promise<EmailTestConnectionResult> {
    try {
      let saved: EmailAccountRow | null = null;
      if (input.account_id) {
        saved = this.options.accounts.getRow(input.account_id);
        if (!saved) {
          return EmailTestConnectionResultSchema.parse({
            ok: false,
            code: 'ERR_EMAIL_NOT_CONFIGURED',
            message: 'The sender email account was not found.',
          });
        }
      }
      const provider: EmailProvider = input.provider ?? saved?.provider ?? 'smtp';
      const addressRaw = input.address ?? saved?.address;
      if (!addressRaw || !normalizeEmailAddress(addressRaw)) {
        return EmailTestConnectionResultSchema.parse({
          ok: false,
          code: 'ERR_VALIDATION',
          message: 'Enter a valid sender email address.',
        });
      }
      const endpoint = resolveEmailProviderEndpoint(provider);
      const createFields = {
        provider,
        address: addressRaw,
        display_name: input.display_name ?? saved?.display_name ?? '',
        smtp_host: endpoint ? endpoint.host : (input.smtp_host ?? saved?.smtp_host),
        smtp_port: endpoint ? endpoint.port : (input.smtp_port ?? saved?.smtp_port),
        secure: endpoint ? endpoint.secure : (input.secure ?? (saved ? saved.secure === 1 : true)),
        username: endpoint ? addressRaw : (input.username ?? saved?.username ?? ''),
        auth_code: input.auth_code ?? 'placeholder',
      };
      const parsed = EmailAccountCreateSchema.safeParse(createFields);
      if (!parsed.success) {
        return EmailTestConnectionResultSchema.parse({
          ok: false,
          code: 'ERR_VALIDATION',
          message: 'The sender settings are incomplete.',
        });
      }
      const desiredHost = endpoint ? endpoint.host : normalizeSmtpHost(parsed.data.smtp_host!);
      const desiredPort = endpoint ? endpoint.port : parsed.data.smtp_port!;
      const desiredSecure = endpoint ? endpoint.secure : parsed.data.secure;
      const desiredUsername = endpoint
        ? parsed.data.address
        : parsed.data.username || parsed.data.address;
      if (
        saved &&
        !input.auth_code &&
        (provider !== saved.provider ||
          parsed.data.address !== saved.address ||
          desiredHost !== saved.smtp_host ||
          desiredPort !== saved.smtp_port ||
          desiredSecure !== (saved.secure === 1) ||
          desiredUsername !== saved.username)
      ) {
        // Never present a stored authorization code or API key to a different provider/host.
        return EmailTestConnectionResultSchema.parse({
          ok: false,
          code: 'ERR_EMAIL_AUTH_REQUIRED',
          message:
            'Enter the credential again to test a changed provider, sender address, or mail server.',
        });
      }
      let secret = input.auth_code;
      if (!secret && saved) {
        try {
          secret = this.options.resolveSecret(saved.vault_handle) ?? undefined;
        } catch {
          secret = undefined;
        }
      }
      if (!secret) {
        return EmailTestConnectionResultSchema.parse({
          ok: false,
          code: 'ERR_EMAIL_NOT_CONFIGURED',
          message: 'Enter the credential before testing the connection.',
        });
      }
      this.redactor?.registerSecret(secret);
      const account: EmailAccountConfig = {
        id: saved?.id ?? 'unsaved',
        provider,
        address: parsed.data.address,
        display_name: parsed.data.display_name,
        smtp_host: desiredHost,
        smtp_port: desiredPort,
        secure: desiredSecure,
        username: desiredUsername,
        vault_handle: saved?.vault_handle ?? 'cred://email_unsaved',
        inbound_enabled: false,
        webhook_secret_handle: null,
        bound_owner_emails: [],
        owner_auto_route: true,
      };
      if (provider === 'resend' || provider === 'agentmail') {
        await this.verifyApiAccount(account, secret);
      } else {
        await this.transport.verify(account, secret);
      }
      return EmailTestConnectionResultSchema.parse({
        ok: true,
        message: 'Connection succeeded.',
      });
    } catch (error) {
      const mapped = mapTransportError(error, 'verify');
      return EmailTestConnectionResultSchema.parse({
        ok: false,
        code: mapped.code,
        message: mapped.message,
      });
    }
  }

  /**
   * Cryptographically verifies an inbound Resend/AgentMail Svix webhook for `accountId`,
   * fetches full message headers/auth results when needed via `OutboundHttpGuard`, and
   * returns redacted, normalized email data. Fails closed on any auth/config/vault issue.
   */
  async verifyAndParseInboundWebhook(input: {
    readonly accountId: string;
    readonly rawBody: string | Uint8Array;
    readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
    readonly nowMs?: number | undefined;
  }): Promise<InboundWebhookVerificationResult> {
    const row = this.options.accounts.getRow(input.accountId);
    if (!row) {
      return { ok: false, httpStatus: 404, reason: 'account_not_found' };
    }
    const account = toConfig(row);
    if (account.provider === 'smtp' || !account.inbound_enabled) {
      return { ok: false, httpStatus: 404, reason: 'inbound_not_enabled' };
    }
    if (!account.webhook_secret_handle) {
      return { ok: false, httpStatus: 401, reason: 'webhook_secret_missing' };
    }
    let webhookSecret: string | null = null;
    try {
      webhookSecret = this.options.resolveSecret(account.webhook_secret_handle);
    } catch {
      webhookSecret = null;
    }
    if (!webhookSecret) {
      return { ok: false, httpStatus: 401, reason: 'webhook_secret_unavailable' };
    }
    this.redactor?.registerSecret(webhookSecret);

    const verification = verifySvixWebhookSignature({
      rawBody: input.rawBody,
      headers: input.headers,
      secret: webhookSecret,
      nowMs: input.nowMs,
    });
    if (!verification.ok || !verification.svixId) {
      return {
        ok: false,
        httpStatus: 401,
        reason: verification.reason ?? 'signature_invalid',
      };
    }

    const decodedBody =
      typeof input.rawBody === 'string'
        ? input.rawBody
        : Buffer.from(
            input.rawBody.buffer,
            input.rawBody.byteOffset,
            input.rawBody.byteLength,
          ).toString('utf8');

    try {
      const outcome = await parseAndFetchInboundWebhook({
        provider: account.provider,
        rawBody: decodedBody,
        svixId: verification.svixId,
        apiKeyHandle: account.vault_handle,
        httpGuard: this.buildApiHttpGuard(),
        accountAddress: account.address,
        nowMs: input.nowMs,
      });
      if (outcome.kind === 'ignored') {
        return { ok: true, ignored: true, reason: outcome.reason, account };
      }
      const redact = (value: string): string => this.redactor?.redactString(value) ?? value;
      const sanitizedEmail: ParsedInboundEmail = {
        ...outcome.email,
        subject: redact(outcome.email.subject),
        textBody: redact(outcome.email.textBody),
        ownerNote: redact(outcome.email.ownerNote),
        forwardedContent: redact(outcome.email.forwardedContent),
        snippet: redact(outcome.email.snippet),
        attachments: outcome.email.attachments.map((att) => ({
          ...att,
          filename: redact(att.filename),
          content_type: redact(att.content_type),
        })),
      };
      return {
        ok: true,
        ignored: false,
        account,
        email: sanitizedEmail,
      };
    } catch (error) {
      if (error instanceof AiloraError && error.code === 'ERR_VALIDATION') {
        return { ok: false, httpStatus: 400, reason: 'invalid_payload' };
      }
      return { ok: false, httpStatus: 502, reason: 'upstream_fetch_failed' };
    }
  }
}

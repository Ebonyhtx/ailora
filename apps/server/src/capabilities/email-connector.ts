import { connect as netConnect, isIP, type Socket } from 'node:net';
import nodemailer from 'nodemailer';
import {
  AiloraError,
  EmailAccountCreateSchema,
  EmailSendInputSchema,
  EmailTestConnectionResultSchema,
  normalizeEmailAddress,
  normalizeEmailRecipientList,
  type EmailSendInput,
  type EmailTestConnectionResult,
} from '@ailora/protocol';
import { EmailAccountStore, normalizeSmtpHost, type EmailAccountRow } from '../approval/index.js';
import { SecretRedactor, isBlockedIpAddress, type DnsLookupFn } from '../vault/index.js';

const SAFE_DEFAULT_TIMEOUT_MS = 20_000;
const HOST_LOOKUP_TIMEOUT_MS = 5_000;
const CREDENTIAL_HANDLE_RE = /cred:\/\/[a-z0-9._-]+/i;
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal'];

export interface EmailAccountConfig {
  readonly id: string;
  readonly address: string;
  readonly display_name: string;
  readonly smtp_host: string;
  readonly smtp_port: number;
  readonly secure: boolean;
  readonly username: string;
  readonly vault_handle: string;
}

export interface EmailTransportMessage {
  readonly account: EmailAccountConfig;
  readonly secret: string;
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc: readonly string[];
  readonly subject: string;
  readonly text: string;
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
  readonly account_id?: string | undefined;
  readonly address?: string | undefined;
  readonly display_name?: string | undefined;
  readonly smtp_host: string;
  readonly smtp_port: number;
  readonly secure: boolean;
  readonly username?: string | undefined;
  readonly auth_code?: string | undefined;
}

function toConfig(row: EmailAccountRow): EmailAccountConfig {
  return {
    id: row.id,
    address: row.address,
    display_name: row.display_name,
    smtp_host: row.smtp_host,
    smtp_port: row.smtp_port,
    secure: row.secure === 1,
    username: row.username,
    vault_handle: row.vault_handle,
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

  async send(input: EmailSendInput): Promise<EmailSendResult> {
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
    let outcome;
    try {
      outcome = await this.transport.send({
        account,
        secret,
        to: effectiveTo,
        cc,
        bcc,
        subject: data.subject,
        text: data.body_text,
      });
    } catch (error) {
      throw mapTransportError(error, 'send');
    }
    if (outcome.rejected && outcome.rejected.length > 0) {
      throw new AiloraError(
        'ERR_EMAIL_RECIPIENT_REJECTED',
        'The mail server rejected one or more recipients; the message was not delivered to everyone',
      );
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
      const addressRaw = input.address ?? saved?.address;
      if (!addressRaw || !normalizeEmailAddress(addressRaw)) {
        return EmailTestConnectionResultSchema.parse({
          ok: false,
          code: 'ERR_VALIDATION',
          message: 'Enter a valid sender email address.',
        });
      }
      const createFields = {
        address: addressRaw,
        display_name: input.display_name ?? saved?.display_name ?? '',
        smtp_host: input.smtp_host,
        smtp_port: input.smtp_port,
        secure: input.secure,
        username: input.username ?? saved?.username ?? '',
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
      const desiredHost = normalizeSmtpHost(parsed.data.smtp_host);
      const desiredUsername = parsed.data.username || parsed.data.address;
      if (
        saved &&
        !input.auth_code &&
        (parsed.data.address !== saved.address ||
          desiredHost !== saved.smtp_host ||
          parsed.data.smtp_port !== saved.smtp_port ||
          parsed.data.secure !== (saved.secure === 1) ||
          desiredUsername !== saved.username)
      ) {
        // Never present a stored authorization code to a request-supplied different host,
        // port, account address or SMTP username; a changed connection needs a fresh code.
        return EmailTestConnectionResultSchema.parse({
          ok: false,
          code: 'ERR_EMAIL_AUTH_REQUIRED',
          message:
            'Enter the authorization code again to test a changed sender address or mail server.',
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
          message: 'Enter the authorization code before testing the connection.',
        });
      }
      this.redactor?.registerSecret(secret);
      const account: EmailAccountConfig = {
        id: saved?.id ?? 'unsaved',
        address: parsed.data.address,
        display_name: parsed.data.display_name,
        smtp_host: desiredHost,
        smtp_port: parsed.data.smtp_port,
        secure: parsed.data.secure,
        username: desiredUsername,
        vault_handle: saved?.vault_handle ?? 'cred://email_unsaved',
      };
      await this.transport.verify(account, secret);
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
}

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  EmailAccountCreateSchema,
  EmailAccountUpdateSchema,
  EmailAccountViewSchema,
  buildEmailWebhookUrl,
  containsControlCharacters,
  normalizeBoundOwnerEmails,
  normalizeEmailAddress,
  resolveEmailProviderEndpoint,
  safeJsonParse,
  type EmailAccountCreateInput,
  type EmailAccountUpdateInput,
  type EmailAccountView,
  type EmailProvider,
} from '@ailora/protocol';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  withImmediateTxIfNeeded,
} from '../db/index.js';

export interface EmailAccountRow {
  readonly id: string;
  readonly provider: EmailProvider;
  readonly address: string;
  readonly display_name: string;
  readonly smtp_host: string;
  readonly smtp_port: number;
  readonly secure: number;
  readonly username: string;
  readonly vault_handle: string;
  readonly inbound_enabled: number;
  readonly webhook_secret_handle: string | null;
  readonly bound_owner_emails_json: string;
  readonly owner_auto_route: number;
  readonly created_at: string;
  readonly updated_at: string;
}

const EMAIL_CREDENTIAL_HANDLE_RE = /^cred:\/\/email_(?!wh_)[A-Za-z0-9._-]{1,120}$/;
const EMAIL_WEBHOOK_SECRET_HANDLE_RE = /^cred:\/\/email_wh_[A-Za-z0-9._-]{1,100}$/;

export function normalizeSmtpHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, '');
  if (
    !trimmed ||
    trimmed.length > 253 ||
    trimmed.includes('/') ||
    trimmed.includes('@') ||
    trimmed.includes('*') ||
    trimmed.includes('?') ||
    /\s/.test(trimmed) ||
    containsControlCharacters(trimmed)
  ) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid outgoing mail server hostname');
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(trimmed)) {
    throw new AiloraError('ERR_VALIDATION', 'Outgoing mail server must be a bare hostname');
  }
  return trimmed;
}

export function parseBoundOwnerEmailsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const parsed = safeJsonParse<unknown>(raw);
  if (!Array.isArray(parsed)) return [];
  return normalizeBoundOwnerEmails(
    parsed.filter((item): item is string => typeof item === 'string'),
  );
}

function rowToView(
  row: EmailAccountRow,
  configuredHandles: ReadonlySet<string>,
  publicOrigin?: string | undefined,
): EmailAccountView {
  const provider: EmailProvider =
    row.provider === 'resend' || row.provider === 'agentmail' ? row.provider : 'smtp';
  return EmailAccountViewSchema.parse({
    id: row.id,
    provider,
    address: row.address,
    display_name: row.display_name,
    smtp_host: row.smtp_host,
    smtp_port: row.smtp_port,
    secure: row.secure === 1,
    username: row.username,
    credential_configured: configuredHandles.has(row.vault_handle),
    inbound_enabled: provider !== 'smtp' && row.inbound_enabled === 1,
    webhook_secret_configured: Boolean(
      row.webhook_secret_handle && configuredHandles.has(row.webhook_secret_handle),
    ),
    webhook_url: provider !== 'smtp' ? buildEmailWebhookUrl(row.id, publicOrigin) : null,
    bound_owner_emails: parseBoundOwnerEmailsJson(row.bound_owner_emails_json),
    owner_auto_route: row.owner_auto_route === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

/**
 * Non-sensitive sender & agent email channel metadata store (ADR-0083 Phase 2 + ADR-0100).
 * Authorization codes, API keys, and Svix webhook signing secrets live exclusively in the
 * encrypted vault behind opaque `cred://email_*` and `cred://email_wh_*` handles.
 */
export class EmailAccountStore {
  constructor(private readonly db: DatabaseSync) {}

  getDatabase(): DatabaseSync {
    return this.db;
  }

  listRows(): readonly EmailAccountRow[] {
    return this.db
      .prepare('SELECT * FROM email_accounts ORDER BY created_at ASC, id ASC LIMIT 100')
      .all() as unknown as EmailAccountRow[];
  }

  listViews(
    configuredHandles: ReadonlySet<string>,
    publicOrigin?: string | undefined,
  ): readonly EmailAccountView[] {
    return this.listRows().map((row) => rowToView(row, configuredHandles, publicOrigin));
  }

  getRow(id: string): EmailAccountRow | null {
    const row = this.db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(id) as
      EmailAccountRow | undefined;
    return row ?? null;
  }

  findByAddress(rawAddress: string): EmailAccountRow | null {
    const normalized = normalizeEmailAddress(rawAddress);
    if (!normalized) return null;
    const row = this.db
      .prepare('SELECT * FROM email_accounts WHERE LOWER(address) = ? LIMIT 1')
      .get(normalized) as EmailAccountRow | undefined;
    return row ?? null;
  }

  getDefaultRow(): EmailAccountRow | null {
    const row = this.db
      .prepare('SELECT * FROM email_accounts ORDER BY created_at ASC, id ASC LIMIT 1')
      .get() as EmailAccountRow | undefined;
    return row ?? null;
  }

  getView(
    id: string,
    configuredHandles: ReadonlySet<string>,
    publicOrigin?: string | undefined,
  ): EmailAccountView | null {
    const row = this.getRow(id);
    return row ? rowToView(row, configuredHandles, publicOrigin) : null;
  }

  create(
    input: EmailAccountCreateInput & {
      readonly vaultHandle: string;
      readonly webhookSecretHandle?: string | null | undefined;
      readonly actor: string;
    },
    nowMs = Date.now(),
  ): EmailAccountRow {
    const parsed = EmailAccountCreateSchema.parse({
      provider: input.provider ?? 'smtp',
      address: input.address,
      display_name: input.display_name ?? '',
      ...(input.smtp_host !== undefined ? { smtp_host: input.smtp_host } : {}),
      ...(input.smtp_port !== undefined ? { smtp_port: input.smtp_port } : {}),
      secure: input.secure ?? true,
      username: input.username ?? '',
      auth_code: input.auth_code,
      inbound_enabled: input.inbound_enabled ?? false,
      ...(input.webhook_secret !== undefined ? { webhook_secret: input.webhook_secret } : {}),
      bound_owner_emails: input.bound_owner_emails ?? [],
      owner_auto_route: input.owner_auto_route ?? true,
    });
    const endpoint = resolveEmailProviderEndpoint(parsed.provider);
    const smtpHost = endpoint ? endpoint.host : normalizeSmtpHost(parsed.smtp_host!);
    const smtpPort = endpoint ? endpoint.port : parsed.smtp_port!;
    const secure = endpoint ? endpoint.secure : parsed.secure;
    const username = endpoint ? parsed.address : parsed.username || parsed.address;
    const inboundEnabled = parsed.provider !== 'smtp' && parsed.inbound_enabled;
    const boundOwnerEmails = normalizeBoundOwnerEmails(parsed.bound_owner_emails);
    if (boundOwnerEmails.includes(parsed.address)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Bound owner emails cannot include the agent account address itself',
      );
    }
    if (!EMAIL_CREDENTIAL_HANDLE_RE.test(input.vaultHandle)) {
      throw new AiloraError('ERR_VALIDATION', 'Email accounts require an email vault handle');
    }
    const webhookSecretHandle = input.webhookSecretHandle ?? null;
    if (webhookSecretHandle !== null) {
      if (parsed.provider === 'smtp') {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Webhook secrets are only supported for Resend or AgentMail accounts',
        );
      }
      if (!EMAIL_WEBHOOK_SECRET_HANDLE_RE.test(webhookSecretHandle)) {
        throw new AiloraError('ERR_VALIDATION', 'Invalid email webhook secret handle');
      }
    }
    const nowIso = new Date(nowMs).toISOString();
    const id = `eml_${randomUUID().slice(0, 12)}`;
    return withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO email_accounts (
             id, provider, address, display_name, smtp_host, smtp_port, secure, username,
             vault_handle, inbound_enabled, webhook_secret_handle, bound_owner_emails_json,
             owner_auto_route, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          parsed.provider,
          parsed.address,
          parsed.display_name,
          smtpHost,
          smtpPort,
          secure ? 1 : 0,
          username,
          input.vaultHandle,
          inboundEnabled ? 1 : 0,
          webhookSecretHandle,
          JSON.stringify(boundOwnerEmails),
          parsed.owner_auto_route ? 1 : 0,
          nowIso,
          nowIso,
        );
      appendAuditLog(this.db, {
        actor: input.actor,
        plane: 'vault',
        action: 'email_account.created',
        targetRef: id,
        metadata: {
          provider: parsed.provider,
          address: parsed.address,
          smtp_host: smtpHost,
          smtp_port: smtpPort,
          secure,
          inbound_enabled: inboundEnabled,
          bound_owner_count: boundOwnerEmails.length,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'email_account',
        entityId: id,
        payload: { email_account_id: id, action: 'created' },
        createdAt: nowIso,
      });
      const row = this.getRow(id);
      if (!row) throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload email account');
      return row;
    });
  }

  update(
    id: string,
    input: EmailAccountUpdateInput & {
      readonly actor: string;
      readonly rotatedSecret?: boolean;
      readonly newVaultHandle?: string | undefined;
      readonly newWebhookSecretHandle?: string | undefined;
      /** Runs inside the same write transaction before audit rows are written (legacy path). */
      readonly rotateSecret?: (() => void) | undefined;
      /** Runs inside the same write transaction before audit rows are written (legacy path). */
      readonly rotateWebhookSecret?: (() => void) | undefined;
      /** Runs only after transaction commit when an old primary credential handle is abandoned. */
      readonly deleteAbandonedVaultHandle?: ((handle: string) => void) | undefined;
      /** Runs only after transaction commit when an old webhook secret handle is abandoned. */
      readonly deleteAbandonedWebhookSecret?: ((handle: string) => void) | undefined;
    },
    nowMs = Date.now(),
  ): EmailAccountRow {
    const existing = this.getRow(id);
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Email account "${id}" not found`);
    const parsed = EmailAccountUpdateSchema.parse({
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.address !== undefined ? { address: input.address } : {}),
      ...(input.display_name !== undefined ? { display_name: input.display_name } : {}),
      ...(input.smtp_host !== undefined ? { smtp_host: input.smtp_host } : {}),
      ...(input.smtp_port !== undefined ? { smtp_port: input.smtp_port } : {}),
      ...(input.secure !== undefined ? { secure: input.secure } : {}),
      ...(input.username !== undefined ? { username: input.username } : {}),
      ...(input.auth_code !== undefined ? { auth_code: input.auth_code } : {}),
      ...(input.inbound_enabled !== undefined ? { inbound_enabled: input.inbound_enabled } : {}),
      ...(input.webhook_secret !== undefined ? { webhook_secret: input.webhook_secret } : {}),
      ...(input.clear_webhook_secret !== undefined
        ? { clear_webhook_secret: input.clear_webhook_secret }
        : {}),
      ...(input.bound_owner_emails !== undefined
        ? { bound_owner_emails: input.bound_owner_emails }
        : {}),
      ...(input.owner_auto_route !== undefined ? { owner_auto_route: input.owner_auto_route } : {}),
    });
    const provider = parsed.provider ?? existing.provider;
    const providerChanged = provider !== existing.provider;
    const address = parsed.address ?? existing.address;
    const displayName = parsed.display_name ?? existing.display_name;
    const endpoint = resolveEmailProviderEndpoint(provider);
    if (provider === 'smtp' && providerChanged) {
      if (!parsed.smtp_host || parsed.smtp_port === undefined) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Switching to traditional mail requires outgoing server host and port',
        );
      }
    }
    const smtpHost = endpoint
      ? endpoint.host
      : parsed.smtp_host !== undefined
        ? normalizeSmtpHost(parsed.smtp_host)
        : existing.smtp_host;
    const smtpPort = endpoint ? endpoint.port : (parsed.smtp_port ?? existing.smtp_port);
    const secure = endpoint
      ? endpoint.secure
      : parsed.secure !== undefined
        ? parsed.secure
        : existing.secure === 1;
    let username = endpoint ? address : (parsed.username ?? existing.username);
    if (
      !endpoint &&
      (parsed.username === '' || (parsed.address !== undefined && username === existing.address))
    ) {
      username = address;
    }

    if (provider === 'smtp') {
      if (parsed.inbound_enabled === true || parsed.webhook_secret !== undefined) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Inbound webhooks are only supported for Resend or AgentMail accounts',
        );
      }
    }
    const inboundEnabled =
      provider === 'smtp' ? false : (parsed.inbound_enabled ?? existing.inbound_enabled === 1);
    const boundOwnerEmails =
      parsed.bound_owner_emails !== undefined
        ? normalizeBoundOwnerEmails(parsed.bound_owner_emails)
        : parseBoundOwnerEmailsJson(existing.bound_owner_emails_json);
    if (boundOwnerEmails.includes(address)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Bound owner emails cannot include the agent account address itself',
      );
    }
    const ownerAutoRoute =
      parsed.owner_auto_route !== undefined
        ? parsed.owner_auto_route
        : existing.owner_auto_route === 1;

    const connectionChanged =
      providerChanged ||
      address !== existing.address ||
      smtpHost !== existing.smtp_host ||
      smtpPort !== existing.smtp_port ||
      secure !== (existing.secure === 1) ||
      username !== existing.username;
    const rotatedSecret = input.rotatedSecret === true || input.newVaultHandle !== undefined;
    // A saved authorization code or API key stays bound to its exact provider, address, and host.
    if (connectionChanged && !rotatedSecret) {
      throw new AiloraError(
        'ERR_EMAIL_AUTH_REQUIRED',
        'Re-enter the authorization code or API key to change the provider, sender address, or mail server',
      );
    }

    let nextVaultHandle = existing.vault_handle;
    let abandonedVaultHandle: string | null = null;
    if (input.newVaultHandle !== undefined) {
      if (!EMAIL_CREDENTIAL_HANDLE_RE.test(input.newVaultHandle)) {
        throw new AiloraError('ERR_VALIDATION', 'Email accounts require an email vault handle');
      }
      if (input.newVaultHandle !== existing.vault_handle) {
        abandonedVaultHandle = existing.vault_handle;
      }
      nextVaultHandle = input.newVaultHandle;
    }

    let nextWebhookHandle: string | null = existing.webhook_secret_handle;
    let abandonedWebhookHandle: string | null = null;
    if (provider === 'smtp' || parsed.clear_webhook_secret === true) {
      if (existing.webhook_secret_handle) {
        abandonedWebhookHandle = existing.webhook_secret_handle;
      }
      nextWebhookHandle = null;
    } else if (input.newWebhookSecretHandle !== undefined) {
      if (!EMAIL_WEBHOOK_SECRET_HANDLE_RE.test(input.newWebhookSecretHandle)) {
        throw new AiloraError('ERR_VALIDATION', 'Invalid email webhook secret handle');
      }
      if (
        existing.webhook_secret_handle &&
        existing.webhook_secret_handle !== input.newWebhookSecretHandle
      ) {
        abandonedWebhookHandle = existing.webhook_secret_handle;
      }
      nextWebhookHandle = input.newWebhookSecretHandle;
    } else if (connectionChanged && existing.webhook_secret_handle) {
      // Never reuse a webhook signing secret across provider or connection identity changes.
      abandonedWebhookHandle = existing.webhook_secret_handle;
      nextWebhookHandle = null;
    }

    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          `UPDATE email_accounts
           SET provider = ?, address = ?, display_name = ?, smtp_host = ?, smtp_port = ?,
               secure = ?, username = ?, vault_handle = ?, inbound_enabled = ?,
               webhook_secret_handle = ?, bound_owner_emails_json = ?, owner_auto_route = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          provider,
          address,
          displayName,
          smtpHost,
          smtpPort,
          secure ? 1 : 0,
          username,
          nextVaultHandle,
          inboundEnabled ? 1 : 0,
          nextWebhookHandle,
          JSON.stringify(boundOwnerEmails),
          ownerAutoRoute ? 1 : 0,
          nowIso,
          id,
        );
      // Legacy in-place rotation hooks remain supported for direct store tests.
      input.rotateSecret?.();
      input.rotateWebhookSecret?.();
      appendAuditLog(this.db, {
        actor: input.actor,
        plane: 'vault',
        action: 'email_account.updated',
        targetRef: id,
        metadata: {
          provider,
          address,
          smtp_host: smtpHost,
          smtp_port: smtpPort,
          secure,
          inbound_enabled: inboundEnabled,
          bound_owner_count: boundOwnerEmails.length,
          rotated_secret: rotatedSecret,
          rotated_webhook_secret:
            input.newWebhookSecretHandle !== undefined || input.rotateWebhookSecret !== undefined,
          cleared_webhook_secret: abandonedWebhookHandle !== null && nextWebhookHandle === null,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'email_account',
        entityId: id,
        payload: { email_account_id: id, action: 'updated' },
        createdAt: nowIso,
      });
      if (abandonedVaultHandle && input.deleteAbandonedVaultHandle) {
        const handleToRemove = abandonedVaultHandle;
        const removeFn = input.deleteAbandonedVaultHandle;
        onImmediateTxCommit(this.db, () => {
          removeFn(handleToRemove);
        });
      }
      if (abandonedWebhookHandle && input.deleteAbandonedWebhookSecret) {
        const handleToRemove = abandonedWebhookHandle;
        const removeFn = input.deleteAbandonedWebhookSecret;
        onImmediateTxCommit(this.db, () => {
          removeFn(handleToRemove);
        });
      }
      const row = this.getRow(id);
      if (!row) throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload email account');
      return row;
    });
  }

  delete(id: string, actor: string, nowMs = Date.now()): EmailAccountRow {
    const existing = this.getRow(id);
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Email account "${id}" not found`);
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      this.db.prepare('DELETE FROM email_accounts WHERE id = ?').run(id);
      appendAuditLog(this.db, {
        actor,
        plane: 'vault',
        action: 'email_account.deleted',
        targetRef: id,
        metadata: {
          provider: existing.provider,
          address: existing.address,
          smtp_host: existing.smtp_host,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'email_account',
        entityId: id,
        payload: { email_account_id: id, action: 'deleted' },
        createdAt: nowIso,
      });
      return existing;
    });
  }
}

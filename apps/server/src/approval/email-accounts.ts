import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  EmailAccountCreateSchema,
  EmailAccountUpdateSchema,
  EmailAccountViewSchema,
  containsControlCharacters,
  type EmailAccountCreateInput,
  type EmailAccountUpdateInput,
  type EmailAccountView,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';

export interface EmailAccountRow {
  readonly id: string;
  readonly address: string;
  readonly display_name: string;
  readonly smtp_host: string;
  readonly smtp_port: number;
  readonly secure: number;
  readonly username: string;
  readonly vault_handle: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const EMAIL_CREDENTIAL_HANDLE_RE = /^cred:\/\/email_[A-Za-z0-9._-]{1,120}$/;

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

function rowToView(row: EmailAccountRow, configuredHandles: ReadonlySet<string>): EmailAccountView {
  return EmailAccountViewSchema.parse({
    id: row.id,
    address: row.address,
    display_name: row.display_name,
    smtp_host: row.smtp_host,
    smtp_port: row.smtp_port,
    secure: row.secure === 1,
    username: row.username,
    credential_configured: configuredHandles.has(row.vault_handle),
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

/**
 * Non-sensitive sender account metadata store (ADR-0083 Phase 2). Authorization codes live
 * only in the encrypted vault behind opaque `cred://` handles; callers pass configured
 * handles for display so this module never touches plaintext credentials.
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

  listViews(configuredHandles: ReadonlySet<string>): readonly EmailAccountView[] {
    return this.listRows().map((row) => rowToView(row, configuredHandles));
  }

  getRow(id: string): EmailAccountRow | null {
    const row = this.db.prepare('SELECT * FROM email_accounts WHERE id = ?').get(id) as
      EmailAccountRow | undefined;
    return row ?? null;
  }

  getDefaultRow(): EmailAccountRow | null {
    const row = this.db
      .prepare('SELECT * FROM email_accounts ORDER BY created_at ASC, id ASC LIMIT 1')
      .get() as EmailAccountRow | undefined;
    return row ?? null;
  }

  getView(id: string, configuredHandles: ReadonlySet<string>): EmailAccountView | null {
    const row = this.getRow(id);
    return row ? rowToView(row, configuredHandles) : null;
  }

  create(
    input: EmailAccountCreateInput & { readonly vaultHandle: string; readonly actor: string },
    nowMs = Date.now(),
  ): EmailAccountRow {
    const parsed = EmailAccountCreateSchema.parse({
      address: input.address,
      display_name: input.display_name ?? '',
      smtp_host: input.smtp_host,
      smtp_port: input.smtp_port,
      secure: input.secure ?? true,
      username: input.username ?? '',
      auth_code: input.auth_code,
    });
    const smtpHost = normalizeSmtpHost(parsed.smtp_host);
    const username = parsed.username || parsed.address;
    if (!EMAIL_CREDENTIAL_HANDLE_RE.test(input.vaultHandle)) {
      throw new AiloraError('ERR_VALIDATION', 'Email accounts require an email vault handle');
    }
    const nowIso = new Date(nowMs).toISOString();
    const id = `eml_${randomUUID().slice(0, 12)}`;
    return withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO email_accounts (
             id, address, display_name, smtp_host, smtp_port, secure, username,
             vault_handle, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          parsed.address,
          parsed.display_name,
          smtpHost,
          parsed.smtp_port,
          parsed.secure ? 1 : 0,
          username,
          input.vaultHandle,
          nowIso,
          nowIso,
        );
      appendAuditLog(this.db, {
        actor: input.actor,
        plane: 'vault',
        action: 'email_account.created',
        targetRef: id,
        metadata: {
          address: parsed.address,
          smtp_host: smtpHost,
          smtp_port: parsed.smtp_port,
          secure: parsed.secure,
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
      /** Runs inside the same write transaction before audit rows are written. */
      readonly rotateSecret?: (() => void) | undefined;
    },
    nowMs = Date.now(),
  ): EmailAccountRow {
    const existing = this.getRow(id);
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Email account "${id}" not found`);
    const parsed = EmailAccountUpdateSchema.parse({
      ...(input.address !== undefined ? { address: input.address } : {}),
      ...(input.display_name !== undefined ? { display_name: input.display_name } : {}),
      ...(input.smtp_host !== undefined ? { smtp_host: input.smtp_host } : {}),
      ...(input.smtp_port !== undefined ? { smtp_port: input.smtp_port } : {}),
      ...(input.secure !== undefined ? { secure: input.secure } : {}),
      ...(input.username !== undefined ? { username: input.username } : {}),
      ...(input.auth_code !== undefined ? { auth_code: input.auth_code } : {}),
    });
    const address = parsed.address ?? existing.address;
    const displayName = parsed.display_name ?? existing.display_name;
    const smtpHost =
      parsed.smtp_host !== undefined ? normalizeSmtpHost(parsed.smtp_host) : existing.smtp_host;
    const smtpPort = parsed.smtp_port ?? existing.smtp_port;
    const secure = parsed.secure !== undefined ? parsed.secure : existing.secure === 1;
    let username = parsed.username ?? existing.username;
    if (parsed.username === '' || (parsed.address !== undefined && username === existing.address)) {
      username = address;
    }
    const connectionChanged =
      address !== existing.address ||
      smtpHost !== existing.smtp_host ||
      smtpPort !== existing.smtp_port ||
      secure !== (existing.secure === 1) ||
      username !== existing.username;
    // A saved authorization code stays bound to its exact address and mail server. Any
    // change to the connection identity must rotate the vault secret first, otherwise a
    // stored code could be redirected to a different SMTP host.
    if (connectionChanged && input.rotatedSecret !== true) {
      throw new AiloraError(
        'ERR_EMAIL_AUTH_REQUIRED',
        'Re-enter the authorization code to change the sender address or mail server',
      );
    }
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          `UPDATE email_accounts
           SET address = ?, display_name = ?, smtp_host = ?, smtp_port = ?, secure = ?,
               username = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(address, displayName, smtpHost, smtpPort, secure ? 1 : 0, username, nowIso, id);
      // Rotate the vault secret before writing audit rows; a vault failure rolls the metadata
      // update and audit back together so `rotated_secret` is never reported falsely.
      input.rotateSecret?.();
      appendAuditLog(this.db, {
        actor: input.actor,
        plane: 'vault',
        action: 'email_account.updated',
        targetRef: id,
        metadata: {
          address,
          smtp_host: smtpHost,
          smtp_port: smtpPort,
          secure,
          rotated_secret: input.rotatedSecret === true,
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
        metadata: { address: existing.address, smtp_host: existing.smtp_host },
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

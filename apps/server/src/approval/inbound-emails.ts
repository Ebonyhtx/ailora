import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  EmailAuthVerdictSchema,
  InboundEmailViewSchema,
  safeJsonParse,
  type EmailAuthVerdict,
  type EmailInboundDisposition,
  type EmailInboundTrust,
  type InboundEmailView,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';

export interface InboundEmailRow {
  readonly id: string;
  readonly account_id: string;
  readonly provider: 'resend' | 'agentmail';
  readonly provider_event_id: string;
  readonly svix_id: string | null;
  readonly from_address: string;
  readonly to_addresses_json: string;
  readonly subject: string;
  readonly snippet: string;
  readonly auth_spf: string;
  readonly auth_dkim: string;
  readonly auth_dmarc: string;
  readonly sender_trust: EmailInboundTrust;
  readonly disposition: EmailInboundDisposition;
  readonly routed_message_id: string | null;
  readonly received_at: string;
  readonly created_at: string;
}

export interface RecordInboundEmailInput {
  readonly accountId: string;
  readonly provider: 'resend' | 'agentmail';
  readonly providerEventId: string;
  readonly svixId?: string | null | undefined;
  readonly fromAddress: string;
  readonly toAddresses: readonly string[];
  readonly subject: string;
  readonly snippet: string;
  readonly authSpf: EmailAuthVerdict;
  readonly authDkim: EmailAuthVerdict;
  readonly authDmarc: EmailAuthVerdict;
  readonly senderTrust: EmailInboundTrust;
  readonly disposition: EmailInboundDisposition;
  readonly receivedAt: string;
}

function safeVerdict(raw: string): EmailAuthVerdict {
  const parsed = EmailAuthVerdictSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'unknown';
}

function rowToView(row: InboundEmailRow): InboundEmailView {
  const parsedTo = safeJsonParse<unknown>(row.to_addresses_json);
  const toAddresses = Array.isArray(parsedTo)
    ? parsedTo.filter((item): item is string => typeof item === 'string').slice(0, 50)
    : [];
  return InboundEmailViewSchema.parse({
    id: row.id,
    account_id: row.account_id,
    provider: row.provider,
    from_address: row.from_address,
    to_addresses: toAddresses,
    subject: row.subject.slice(0, 500),
    snippet: row.snippet.slice(0, 300),
    auth_spf: safeVerdict(row.auth_spf),
    auth_dkim: safeVerdict(row.auth_dkim),
    auth_dmarc: safeVerdict(row.auth_dmarc),
    sender_trust: row.sender_trust,
    disposition: row.disposition,
    routed_message_id: row.routed_message_id,
    received_at: row.received_at,
    created_at: row.created_at,
  });
}

/**
 * Deduplicated ledger of inbound emails received by configured Resend/AgentMail channels
 * (ADR-0100). Stores only bounded non-sensitive metadata and cryptographic auth verdicts.
 */
export class InboundEmailStore {
  constructor(private readonly db: DatabaseSync) {}

  getRow(id: string): InboundEmailRow | null {
    const row = this.db.prepare('SELECT * FROM inbound_emails WHERE id = ?').get(id) as
      InboundEmailRow | undefined;
    return row ?? null;
  }

  findDuplicate(
    accountId: string,
    providerEventId: string,
    svixId?: string | null | undefined,
  ): InboundEmailRow | null {
    const byEvent = this.db
      .prepare(
        'SELECT * FROM inbound_emails WHERE account_id = ? AND provider_event_id = ? LIMIT 1',
      )
      .get(accountId, providerEventId) as InboundEmailRow | undefined;
    if (byEvent) return byEvent;
    if (svixId) {
      const bySvix = this.db
        .prepare('SELECT * FROM inbound_emails WHERE account_id = ? AND svix_id = ? LIMIT 1')
        .get(accountId, svixId) as InboundEmailRow | undefined;
      if (bySvix) return bySvix;
    }
    return null;
  }

  countRecentRoutedForAccount(accountId: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM inbound_emails
         WHERE account_id = ? AND disposition = 'routed_main' AND created_at >= ?`,
      )
      .get(accountId, sinceIso) as { cnt: number };
    return Number(row.cnt);
  }

  recordIfNew(
    input: RecordInboundEmailInput,
    nowMs = Date.now(),
  ): { readonly inserted: boolean; readonly row: InboundEmailRow } {
    const nowIso = new Date(nowMs).toISOString();
    const svixId = input.svixId?.trim() ? input.svixId.trim().slice(0, 200) : null;
    const providerEventId = input.providerEventId.trim().slice(0, 200);
    if (!providerEventId) {
      throw new AiloraError('ERR_VALIDATION', 'Inbound email requires a provider event id');
    }
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = this.findDuplicate(input.accountId, providerEventId, svixId);
      if (existing) {
        return { inserted: false, row: existing };
      }
      const id = `inb_${randomUUID().slice(0, 12)}`;
      const cleanSubject = input.subject.trim().slice(0, 500);
      const cleanSnippet = input.snippet.trim().slice(0, 240);
      this.db
        .prepare(
          `INSERT INTO inbound_emails (
             id, account_id, provider, provider_event_id, svix_id, from_address,
             to_addresses_json, subject, snippet, auth_spf, auth_dkim, auth_dmarc,
             sender_trust, disposition, routed_message_id, received_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          id,
          input.accountId,
          input.provider,
          providerEventId,
          svixId,
          input.fromAddress.slice(0, 254),
          JSON.stringify(input.toAddresses.slice(0, 50)),
          cleanSubject,
          cleanSnippet,
          input.authSpf,
          input.authDkim,
          input.authDmarc,
          input.senderTrust,
          input.disposition,
          input.receivedAt,
          nowIso,
        );
      appendAuditLog(this.db, {
        actor: `webhook:${input.provider}`,
        plane: 'capabilities',
        action:
          input.senderTrust === 'owner_unverified'
            ? 'email.inbound.owner_auth_failed'
            : 'email.inbound.received',
        targetRef: id,
        metadata: {
          account_id: input.accountId,
          provider: input.provider,
          from_address: input.fromAddress,
          sender_trust: input.senderTrust,
          disposition: input.disposition,
          auth_spf: input.authSpf,
          auth_dkim: input.authDkim,
          auth_dmarc: input.authDmarc,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'inbound_email',
        entityId: id,
        payload: {
          inbound_email_id: id,
          account_id: input.accountId,
          sender_trust: input.senderTrust,
          disposition: input.disposition,
        },
        createdAt: nowIso,
      });
      const row = this.getRow(id);
      if (!row) throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload inbound email row');
      return { inserted: true, row };
    });
  }

  setRoutedMessageId(id: string, messageId: string): void {
    this.db
      .prepare('UPDATE inbound_emails SET routed_message_id = ? WHERE id = ?')
      .run(messageId, id);
  }

  updateDisposition(id: string, disposition: EmailInboundDisposition): void {
    this.db.prepare('UPDATE inbound_emails SET disposition = ? WHERE id = ?').run(disposition, id);
  }

  listRecent(
    options: { readonly accountId?: string | undefined; readonly limit?: number | undefined } = {},
  ): readonly InboundEmailView[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100);
    const rows = (options.accountId
      ? this.db
          .prepare(
            `SELECT * FROM inbound_emails
               WHERE account_id = ?
               ORDER BY received_at DESC, created_at DESC, id DESC
               LIMIT ?`,
          )
          .all(options.accountId, limit)
      : this.db
          .prepare(
            `SELECT * FROM inbound_emails
               ORDER BY received_at DESC, created_at DESC, id DESC
               LIMIT ?`,
          )
          .all(limit)) as unknown as InboundEmailRow[];
    return rows.map(rowToView);
  }
}

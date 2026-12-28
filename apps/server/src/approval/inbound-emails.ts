import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  EmailAuthVerdictSchema,
  InboundEmailViewSchema,
  OutboundEmailViewSchema,
  emailMessageIdKey,
  normalizeEmailAddress,
  normalizeEmailMessageId,
  safeJsonParse,
  type EmailAuthVerdict,
  type EmailInboundDisposition,
  type EmailInboundTrust,
  type EmailProvider,
  type InboundEmailAttachmentView,
  type InboundEmailView,
  type OutboundEmailView,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';

export interface InboundEmailRow {
  readonly id: string;
  readonly account_id: string;
  readonly provider: 'resend' | 'agentmail';
  readonly provider_event_id: string;
  readonly svix_id: string | null;
  readonly email_message_id: string | null;
  readonly in_reply_to: string | null;
  readonly references_json: string;
  readonly from_address: string;
  readonly to_addresses_json: string;
  readonly subject: string;
  readonly snippet: string;
  readonly body_text: string;
  readonly forwarded_excerpt: string;
  readonly attachments_json: string;
  readonly auth_spf: string;
  readonly auth_dkim: string;
  readonly auth_dmarc: string;
  readonly sender_trust: EmailInboundTrust;
  readonly disposition: EmailInboundDisposition;
  readonly routed_thread_id: string | null;
  readonly routed_message_id: string | null;
  readonly received_at: string;
  readonly created_at: string;
}

export interface RecordInboundEmailInput {
  readonly accountId: string;
  readonly provider: 'resend' | 'agentmail';
  readonly providerEventId: string;
  readonly svixId?: string | null | undefined;
  readonly emailMessageId?: string | null | undefined;
  readonly inReplyTo?: string | null | undefined;
  readonly references?: readonly string[] | undefined;
  readonly fromAddress: string;
  readonly toAddresses: readonly string[];
  readonly subject: string;
  readonly snippet: string;
  readonly bodyText?: string | undefined;
  readonly forwardedExcerpt?: string | undefined;
  readonly attachments?: readonly InboundEmailAttachmentView[] | undefined;
  readonly authSpf: EmailAuthVerdict;
  readonly authDkim: EmailAuthVerdict;
  readonly authDmarc: EmailAuthVerdict;
  readonly senderTrust: EmailInboundTrust;
  readonly disposition: EmailInboundDisposition;
  readonly receivedAt: string;
}

export interface OutboundEmailRow {
  readonly id: string;
  readonly account_id: string | null;
  readonly provider: EmailProvider;
  readonly provider_message_id: string | null;
  readonly from_address: string;
  readonly to_addresses_json: string;
  readonly cc_addresses_json: string;
  readonly bcc_addresses_json: string;
  readonly subject: string;
  readonly body_preview: string;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly in_reply_to: string | null;
  readonly sent_at: string;
  readonly created_at: string;
}

export interface RecordOutboundEmailInput {
  readonly accountId?: string | null | undefined;
  readonly provider: EmailProvider;
  readonly providerMessageId?: string | null | undefined;
  readonly fromAddress: string;
  readonly toAddresses: readonly string[];
  readonly ccAddresses?: readonly string[] | undefined;
  readonly bccAddresses?: readonly string[] | undefined;
  readonly subject: string;
  readonly bodyPreview: string;
  readonly threadId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly inReplyTo?: string | null | undefined;
  readonly sentAt?: string | undefined;
}

function safeVerdict(raw: string): EmailAuthVerdict {
  const parsed = EmailAuthVerdictSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'unknown';
}

function parseAddressListJson(raw: string | null | undefined): string[] {
  const parsed = safeJsonParse<unknown>(raw ?? '[]');
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === 'string').slice(0, 50)
    : [];
}

function parseAttachmentsJson(raw: string | null | undefined): InboundEmailAttachmentView[] {
  const parsed = safeJsonParse<unknown>(raw ?? '[]');
  if (!Array.isArray(parsed)) return [];
  const out: InboundEmailAttachmentView[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const filename = typeof obj['filename'] === 'string' ? obj['filename'].slice(0, 260) : '';
    const contentType =
      typeof obj['content_type'] === 'string'
        ? obj['content_type'].slice(0, 120)
        : 'application/octet-stream';
    const size =
      typeof obj['size'] === 'number' && Number.isFinite(obj['size']) && obj['size'] >= 0
        ? Math.trunc(obj['size'])
        : 0;
    if (filename) {
      out.push({ filename, content_type: contentType, size });
    }
    if (out.length >= 25) break;
  }
  return out;
}

function rowToView(row: InboundEmailRow): InboundEmailView {
  return InboundEmailViewSchema.parse({
    id: row.id,
    account_id: row.account_id,
    provider: row.provider,
    email_message_id: row.email_message_id ?? null,
    in_reply_to: row.in_reply_to ?? null,
    from_address: row.from_address,
    to_addresses: parseAddressListJson(row.to_addresses_json),
    subject: row.subject.slice(0, 500),
    snippet: row.snippet.slice(0, 300),
    body_text: (row.body_text ?? '').slice(0, 16_000),
    forwarded_excerpt: (row.forwarded_excerpt ?? '').slice(0, 16_000),
    attachments: parseAttachmentsJson(row.attachments_json),
    auth_spf: safeVerdict(row.auth_spf),
    auth_dkim: safeVerdict(row.auth_dkim),
    auth_dmarc: safeVerdict(row.auth_dmarc),
    sender_trust: row.sender_trust,
    disposition: row.disposition,
    routed_thread_id: row.routed_thread_id ?? null,
    routed_message_id: row.routed_message_id,
    received_at: row.received_at,
    created_at: row.created_at,
  });
}

function outboundRowToView(row: OutboundEmailRow): OutboundEmailView {
  return OutboundEmailViewSchema.parse({
    id: row.id,
    account_id: row.account_id,
    provider: row.provider,
    provider_message_id: row.provider_message_id,
    from_address: row.from_address,
    to_addresses: parseAddressListJson(row.to_addresses_json),
    cc_addresses: parseAddressListJson(row.cc_addresses_json),
    bcc_addresses: parseAddressListJson(row.bcc_addresses_json),
    subject: row.subject.slice(0, 500),
    body_preview: row.body_preview.slice(0, 2000),
    thread_id: row.thread_id,
    run_id: row.run_id,
    in_reply_to: row.in_reply_to,
    sent_at: row.sent_at,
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
    const row = this.db
      .prepare('SELECT * FROM inbound_emails WHERE id = ? AND deleted_at IS NULL')
      .get(id) as InboundEmailRow | undefined;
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
         WHERE account_id = ? AND disposition IN ('routed_branch', 'routed_main') AND created_at >= ?`,
      )
      .get(accountId, sinceIso) as { cnt: number };
    return Number(row.cnt);
  }

  /**
   * Resolves an existing active (non-archived) email branch thread matching RFC 5322
   * In-Reply-To / References message IDs across prior verified-owner inbound and
   * agent-sent outbound emails for the same account. Never matches `thread_main`,
   * `workspace` threads, or unverified/stranger inbound rows (ADR-0101).
   */
  findBranchThreadForChain(
    accountId: string,
    candidateMessageIds: readonly (string | null | undefined)[],
  ): string | null {
    const normalizedKeys: string[] = [];
    const seen = new Set<string>();
    for (const raw of candidateMessageIds) {
      const key = emailMessageIdKey(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      normalizedKeys.push(key);
      if (normalizedKeys.length >= 25) break;
    }
    if (normalizedKeys.length === 0) return null;

    const inboundStmt = this.db.prepare(
      `SELECT ie.routed_thread_id AS thread_id
       FROM inbound_emails ie
       JOIN threads t ON t.id = ie.routed_thread_id
       WHERE ie.account_id = ?
         AND ie.deleted_at IS NULL
         AND ie.email_message_id IS NOT NULL
         AND LOWER(ie.email_message_id) = ?
         AND ie.sender_trust = 'owner_verified'
         AND ie.routed_thread_id IS NOT NULL
         AND t.kind = 'branch'
         AND t.archived_at IS NULL
       ORDER BY +ie.received_at DESC, ie.id DESC
       LIMIT 1`,
    );
    const outboundStmt = this.db.prepare(
      `SELECT oe.thread_id AS thread_id
       FROM outbound_emails oe
       JOIN threads t ON t.id = oe.thread_id
       WHERE oe.account_id = ?
         AND oe.provider_message_id IS NOT NULL
         AND LOWER(oe.provider_message_id) = ?
         AND oe.thread_id IS NOT NULL
         AND t.kind = 'branch'
         AND t.archived_at IS NULL
       ORDER BY +oe.sent_at DESC, oe.id DESC
       LIMIT 1`,
    );
    for (const msgKey of normalizedKeys) {
      const hitIn = inboundStmt.get(accountId, msgKey) as { thread_id?: string } | undefined;
      if (hitIn?.thread_id) return hitIn.thread_id;
      const hitOut = outboundStmt.get(accountId, msgKey) as { thread_id?: string } | undefined;
      if (hitOut?.thread_id) return hitOut.thread_id;
    }
    return null;
  }

  /**
   * Returns RFC 5322 `In-Reply-To` and `References` headers ONLY when the outbound
   * recipients intersect the participants of an inbound email routed to `threadId`
   * (excluding the agent's own mailbox address), preventing Message-ID leaks to
   * unrelated third-party recipients (ADR-0101).
   */
  findReplyChainForThread(
    threadId: string,
    accountId: string,
    accountAddress: string,
    outboundRecipients: readonly string[],
  ): { readonly inReplyTo: string; readonly references: readonly string[] } | null {
    const targetSet = new Set(
      outboundRecipients
        .map((addr) => normalizeEmailAddress(addr))
        .filter((addr): addr is string => addr !== null),
    );
    if (targetSet.size === 0) return null;
    const selfAddress = normalizeEmailAddress(accountAddress);
    const rows = this.db
      .prepare(
        `SELECT email_message_id, references_json, from_address, to_addresses_json
         FROM inbound_emails
         WHERE routed_thread_id = ? AND account_id = ? AND deleted_at IS NULL AND email_message_id IS NOT NULL
         ORDER BY received_at DESC, id DESC
         LIMIT 10`,
      )
      .all(threadId, accountId) as Array<{
      email_message_id: string | null;
      references_json: string;
      from_address: string;
      to_addresses_json: string;
    }>;
    for (const row of rows) {
      const msgId = normalizeEmailMessageId(row.email_message_id);
      if (!msgId) continue;
      const participants = new Set<string>();
      const fromNorm = normalizeEmailAddress(row.from_address);
      if (fromNorm && fromNorm !== selfAddress) participants.add(fromNorm);
      for (const addr of parseAddressListJson(row.to_addresses_json)) {
        const norm = normalizeEmailAddress(addr);
        if (norm && norm !== selfAddress) participants.add(norm);
      }
      let overlaps = false;
      for (const recipient of targetSet) {
        if (participants.has(recipient)) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) continue;
      const priorRefs = safeJsonParse<unknown>(row.references_json ?? '[]');
      const refs: string[] = [];
      const seenKeys = new Set<string>();
      if (Array.isArray(priorRefs)) {
        for (const item of priorRefs) {
          const norm = normalizeEmailMessageId(item);
          const key = norm?.toLowerCase();
          if (!norm || !key || seenKeys.has(key)) continue;
          seenKeys.add(key);
          refs.push(norm);
        }
      }
      if (!seenKeys.has(msgId.toLowerCase())) {
        refs.push(msgId);
      }
      return {
        inReplyTo: msgId,
        references: refs.slice(-20),
      };
    }
    return null;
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
    const emailMessageId = normalizeEmailMessageId(input.emailMessageId);
    const inReplyTo = normalizeEmailMessageId(input.inReplyTo);
    const cleanReferences: string[] = [];
    const seenRefKeys = new Set<string>();
    for (const raw of input.references ?? []) {
      const norm = normalizeEmailMessageId(raw);
      const key = norm?.toLowerCase();
      if (!norm || !key || seenRefKeys.has(key)) continue;
      seenRefKeys.add(key);
      cleanReferences.push(norm);
    }
    const boundedReferences = cleanReferences.slice(-20);
    const cleanAttachments = (input.attachments ?? []).slice(0, 25).map((att) => ({
      filename: att.filename.slice(0, 260),
      content_type: att.content_type.slice(0, 120),
      size: Math.max(0, Math.trunc(att.size)),
    }));
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = this.findDuplicate(input.accountId, providerEventId, svixId);
      if (existing) {
        return { inserted: false, row: existing };
      }
      const id = `inb_${randomUUID().slice(0, 12)}`;
      const cleanSubject = input.subject.trim().slice(0, 500);
      const cleanSnippet = input.snippet.trim().slice(0, 240);
      const cleanBodyText = (input.bodyText ?? '').slice(0, 16_000);
      const cleanForwarded = (input.forwardedExcerpt ?? '').slice(0, 16_000);
      this.db
        .prepare(
          `INSERT INTO inbound_emails (
             id, account_id, provider, provider_event_id, svix_id,
             email_message_id, in_reply_to, references_json,
             from_address, to_addresses_json, subject, snippet,
             body_text, forwarded_excerpt, attachments_json,
             auth_spf, auth_dkim, auth_dmarc,
             sender_trust, disposition, routed_thread_id, routed_message_id, received_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          input.accountId,
          input.provider,
          providerEventId,
          svixId,
          emailMessageId,
          inReplyTo,
          JSON.stringify(boundedReferences),
          input.fromAddress.slice(0, 254),
          JSON.stringify(input.toAddresses.slice(0, 50)),
          cleanSubject,
          cleanSnippet,
          cleanBodyText,
          cleanForwarded,
          JSON.stringify(cleanAttachments),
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
      .prepare(
        'UPDATE inbound_emails SET routed_message_id = ? WHERE id = ? AND deleted_at IS NULL',
      )
      .run(messageId, id);
  }

  setRoutedTarget(
    id: string,
    threadId: string,
    messageId: string,
    expectedThreadId?: string | undefined,
  ): boolean {
    const res = expectedThreadId
      ? this.db
          .prepare(
            `UPDATE inbound_emails
             SET routed_thread_id = ?, routed_message_id = ?, disposition = 'routed_branch'
             WHERE id = ? AND routed_thread_id = ? AND deleted_at IS NULL`,
          )
          .run(threadId, messageId, id, expectedThreadId)
      : this.db
          .prepare(
            `UPDATE inbound_emails
             SET routed_thread_id = ?, routed_message_id = ?, disposition = 'routed_branch'
             WHERE id = ? AND deleted_at IS NULL`,
          )
          .run(threadId, messageId, id);
    return Number(res.changes) > 0;
  }

  claimBranchRoute(id: string, threadId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE inbound_emails
         SET routed_thread_id = ?, disposition = 'routed_branch'
         WHERE id = ? AND routed_thread_id IS NULL AND deleted_at IS NULL`,
      )
      .run(threadId, id);
    return Number(res.changes) > 0;
  }

  rollbackBranchRoute(
    id: string,
    prior?: {
      readonly disposition?: EmailInboundDisposition | undefined;
      readonly routedThreadId?: string | null | undefined;
      readonly routedMessageId?: string | null | undefined;
    },
    expectedThreadId?: string | undefined,
  ): boolean {
    const nowIso = new Date().toISOString();
    const safePriorThreadId =
      prior?.routedThreadId &&
      Boolean(this.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(prior.routedThreadId))
        ? prior.routedThreadId
        : null;
    const nextDisposition =
      prior?.disposition === 'routed_branch' && !safePriorThreadId
        ? 'digest_only'
        : (prior?.disposition ?? 'digest_only');
    const res = expectedThreadId
      ? this.db
          .prepare(
            `UPDATE inbound_emails
             SET disposition = ?, routed_thread_id = ?, routed_message_id = ?
             WHERE id = ? AND routed_thread_id = ? AND deleted_at IS NULL`,
          )
          .run(
            nextDisposition,
            safePriorThreadId,
            safePriorThreadId ? (prior?.routedMessageId ?? null) : null,
            id,
            expectedThreadId,
          )
      : this.db
          .prepare(
            `UPDATE inbound_emails
             SET disposition = ?, routed_thread_id = ?, routed_message_id = ?
             WHERE id = ? AND deleted_at IS NULL`,
          )
          .run(
            nextDisposition,
            safePriorThreadId,
            safePriorThreadId ? (prior?.routedMessageId ?? null) : null,
            id,
          );
    if (Number(res.changes) <= 0) {
      return false;
    }
    appendEventLog(this.db, {
      eventType: 'settings.updated',
      entityType: 'inbound_email',
      entityId: id,
      payload: {
        inbound_email_id: id,
        routed_thread_id: safePriorThreadId,
        disposition: nextDisposition,
      },
      createdAt: nowIso,
    });
    return true;
  }

  updateDisposition(id: string, disposition: EmailInboundDisposition): void {
    this.db
      .prepare('UPDATE inbound_emails SET disposition = ? WHERE id = ? AND deleted_at IS NULL')
      .run(disposition, id);
  }

  countUnhandled(accountId?: string | undefined): number {
    const row = (
      accountId
        ? this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM inbound_emails
               WHERE account_id = ? AND deleted_at IS NULL AND disposition = 'digest_only' AND routed_thread_id IS NULL`,
            )
            .get(accountId)
        : this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM inbound_emails
               WHERE deleted_at IS NULL AND disposition = 'digest_only' AND routed_thread_id IS NULL`,
            )
            .get()
    ) as { cnt: number };
    return Number(row.cnt);
  }

  countAll(accountId?: string | undefined): number {
    const row = (
      accountId
        ? this.db
            .prepare(
              'SELECT COUNT(*) AS cnt FROM inbound_emails WHERE account_id = ? AND deleted_at IS NULL',
            )
            .get(accountId)
        : this.db
            .prepare('SELECT COUNT(*) AS cnt FROM inbound_emails WHERE deleted_at IS NULL')
            .get()
    ) as {
      cnt: number;
    };
    return Number(row.cnt);
  }

  listRecent(
    options: { readonly accountId?: string | undefined; readonly limit?: number | undefined } = {},
  ): readonly InboundEmailView[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100);
    const selectCols = `
      ie.id, ie.account_id, ie.provider, ie.provider_event_id, ie.svix_id,
      ie.email_message_id, ie.in_reply_to, ie.references_json,
      ie.from_address, ie.to_addresses_json, ie.subject, ie.snippet,
      ie.body_text, ie.forwarded_excerpt, ie.attachments_json,
      ie.auth_spf, ie.auth_dkim, ie.auth_dmarc, ie.sender_trust, ie.disposition,
      CASE
        WHEN t.id IS NOT NULL AND (t.kind <> 'branch' OR t.archived_at IS NULL)
          THEN ie.routed_thread_id
        ELSE NULL
      END AS routed_thread_id,
      ie.routed_message_id, ie.received_at, ie.created_at
    `;
    const rows = (options.accountId
      ? this.db
          .prepare(
            `SELECT ${selectCols}
             FROM inbound_emails ie
             LEFT JOIN threads t ON t.id = ie.routed_thread_id
             WHERE ie.account_id = ? AND ie.deleted_at IS NULL
             ORDER BY ie.received_at DESC, ie.created_at DESC, ie.id DESC
             LIMIT ?`,
          )
          .all(options.accountId, limit)
      : this.db
          .prepare(
            `SELECT ${selectCols}
             FROM inbound_emails ie
             LEFT JOIN threads t ON t.id = ie.routed_thread_id
             WHERE ie.deleted_at IS NULL
             ORDER BY ie.received_at DESC, ie.created_at DESC, ie.id DESC
             LIMIT ?`,
          )
          .all(limit)) as unknown as InboundEmailRow[];
    return rows.map(rowToView);
  }

  deleteByIds(ids: readonly string[], nowMs = Date.now()): readonly string[] {
    const uniqueIds = Array.from(
      new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0 && id.length <= 128)),
    ).slice(0, 200);
    if (uniqueIds.length === 0) return [];
    const nowIso = new Date(nowMs).toISOString();
    const placeholders = uniqueIds.map(() => '?').join(', ');
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = (
        this.db
          .prepare(
            `SELECT id FROM inbound_emails WHERE deleted_at IS NULL AND id IN (${placeholders})`,
          )
          .all(...uniqueIds) as Array<{ id: string }>
      ).map((r) => r.id);
      if (existing.length === 0) return [];
      const existingPlaceholders = existing.map(() => '?').join(', ');
      // ADR-0110: Scrub PII/body content while preserving replay-dedupe keys (`provider_event_id`,
      // `svix_id`) and rolling rate-limit disposition so Svix retries cannot resurrect deleted mail.
      this.db
        .prepare(
          `UPDATE inbound_emails
           SET deleted_at = ?,
               subject = '',
               snippet = '',
               body_text = '',
               forwarded_excerpt = '',
               attachments_json = '[]',
               email_message_id = NULL,
               in_reply_to = NULL,
               references_json = '[]',
               routed_thread_id = NULL,
               routed_message_id = NULL
           WHERE deleted_at IS NULL AND id IN (${existingPlaceholders})`,
        )
        .run(nowIso, ...existing);
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'inbound_email',
        entityId: existing[0]!,
        payload: {
          action: 'deleted',
          deleted_ids: existing,
        },
        createdAt: nowIso,
      });
      return existing;
    });
  }
}

/**
 * Non-secret ledger of emails sent through Ailora's email accounts (ADR-0101).
 * Powers the Mailbox Sent tab and RFC 5322 reply-chain linking back to originating branch threads.
 */
export class OutboundEmailStore {
  constructor(private readonly db: DatabaseSync) {}

  recordSent(input: RecordOutboundEmailInput, nowMs = Date.now()): OutboundEmailView {
    const nowIso = new Date(nowMs).toISOString();
    const sentAt = input.sentAt ?? nowIso;
    const id = `out_${randomUUID().slice(0, 12)}`;
    const providerMessageId = normalizeEmailMessageId(input.providerMessageId);
    const inReplyTo = normalizeEmailMessageId(input.inReplyTo);
    const cleanSubject = input.subject.trim().slice(0, 500);
    const cleanPreview = input.bodyPreview.slice(0, 2000);
    return withImmediateTxIfNeeded(this.db, () => {
      const validThreadId =
        input.threadId &&
        Boolean(this.db.prepare('SELECT id FROM threads WHERE id = ?').get(input.threadId))
          ? input.threadId
          : null;
      const validRunId =
        input.runId && Boolean(this.db.prepare('SELECT id FROM runs WHERE id = ?').get(input.runId))
          ? input.runId
          : null;
      const validAccountId =
        input.accountId &&
        Boolean(this.db.prepare('SELECT id FROM email_accounts WHERE id = ?').get(input.accountId))
          ? input.accountId
          : null;
      this.db
        .prepare(
          `INSERT INTO outbound_emails (
             id, account_id, provider, provider_message_id, from_address,
             to_addresses_json, cc_addresses_json, bcc_addresses_json,
             subject, body_preview, thread_id, run_id, in_reply_to, sent_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          validAccountId,
          input.provider,
          providerMessageId,
          input.fromAddress.slice(0, 254),
          JSON.stringify(input.toAddresses.slice(0, 50)),
          JSON.stringify((input.ccAddresses ?? []).slice(0, 50)),
          JSON.stringify((input.bccAddresses ?? []).slice(0, 50)),
          cleanSubject,
          cleanPreview,
          validThreadId,
          validRunId,
          inReplyTo,
          sentAt,
          nowIso,
        );
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'outbound_email',
        entityId: id,
        payload: {
          outbound_email_id: id,
          account_id: validAccountId,
          thread_id: validThreadId,
        },
        createdAt: nowIso,
      });
      const row = this.db.prepare('SELECT * FROM outbound_emails WHERE id = ?').get(id) as
        OutboundEmailRow | undefined;
      if (!row) throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload outbound email row');
      return outboundRowToView(row);
    });
  }

  countAll(accountId?: string | undefined): number {
    const row = (
      accountId
        ? this.db
            .prepare('SELECT COUNT(*) AS cnt FROM outbound_emails WHERE account_id = ?')
            .get(accountId)
        : this.db.prepare('SELECT COUNT(*) AS cnt FROM outbound_emails').get()
    ) as {
      cnt: number;
    };
    return Number(row.cnt);
  }

  listRecent(
    options: { readonly accountId?: string | undefined; readonly limit?: number | undefined } = {},
  ): readonly OutboundEmailView[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 30), 1), 100);
    const selectCols = `
      oe.id, oe.account_id, oe.provider, oe.provider_message_id, oe.from_address,
      oe.to_addresses_json, oe.cc_addresses_json, oe.bcc_addresses_json,
      oe.subject, oe.body_preview,
      CASE
        WHEN t.id IS NOT NULL AND (t.kind <> 'branch' OR t.archived_at IS NULL)
          THEN oe.thread_id
        ELSE NULL
      END AS thread_id,
      oe.run_id, oe.in_reply_to, oe.sent_at, oe.created_at
    `;
    const rows = (options.accountId
      ? this.db
          .prepare(
            `SELECT ${selectCols}
             FROM outbound_emails oe
             LEFT JOIN threads t ON t.id = oe.thread_id
             WHERE oe.account_id = ?
             ORDER BY oe.sent_at DESC, oe.created_at DESC, oe.id DESC
             LIMIT ?`,
          )
          .all(options.accountId, limit)
      : this.db
          .prepare(
            `SELECT ${selectCols}
             FROM outbound_emails oe
             LEFT JOIN threads t ON t.id = oe.thread_id
             ORDER BY oe.sent_at DESC, oe.created_at DESC, oe.id DESC
             LIMIT ?`,
          )
          .all(limit)) as unknown as OutboundEmailRow[];
    return rows.map(outboundRowToView);
  }

  deleteByIds(ids: readonly string[], nowMs = Date.now()): readonly string[] {
    const uniqueIds = Array.from(
      new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0 && id.length <= 128)),
    ).slice(0, 200);
    if (uniqueIds.length === 0) return [];
    const nowIso = new Date(nowMs).toISOString();
    const placeholders = uniqueIds.map(() => '?').join(', ');
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = (
        this.db
          .prepare(`SELECT id FROM outbound_emails WHERE id IN (${placeholders})`)
          .all(...uniqueIds) as Array<{ id: string }>
      ).map((r) => r.id);
      if (existing.length === 0) return [];
      const existingPlaceholders = existing.map(() => '?').join(', ');
      this.db
        .prepare(`DELETE FROM outbound_emails WHERE id IN (${existingPlaceholders})`)
        .run(...existing);
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'outbound_email',
        entityId: existing[0]!,
        payload: {
          action: 'deleted',
          deleted_ids: existing,
        },
        createdAt: nowIso,
      });
      return existing;
    });
  }
}

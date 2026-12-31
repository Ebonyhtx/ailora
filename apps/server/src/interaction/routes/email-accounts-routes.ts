import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import {
  AiloraError,
  EmailAccountCreateSchema,
  EmailAccountUpdateSchema,
  EmailTestConnectionInputSchema,
  EmailTestConnectionResultSchema,
  INBOUND_EMAIL_MAX_WEBHOOK_BYTES,
  MailboxBatchDeleteSchema,
  type EmailInboundDisposition,
  type EmailInboundTrust,
} from '@ailora/protocol';
import {
  AutonomyGrantStore,
  EmailAccountStore,
  InboundEmailStore,
  OutboundEmailStore,
} from '../../approval/index.js';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  withImmediateTx,
} from '../../db/index.js';
import type { InboundEmailTurnSource } from '../agent-core.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const ACCOUNT_ID_RE = /^eml_[A-Za-z0-9_-]{1,120}$/;
const MAX_OWNER_AUTO_ROUTES_PER_HOUR = 20;
const REJECT_AUDIT_COOLDOWN_MS = 10_000;
const REJECT_AUDIT_MAX_ENTRIES = 256;

/**
 * Reads exact raw wire bytes from a Request stream, cancelling immediately if cumulative
 * bytes exceed `maxBytes` so unauthenticated chunked requests cannot exhaust RAM (ADR-0100).
 */
async function readBoundedRequestBody(req: Request, maxBytes: number): Promise<Buffer | null> {
  const contentLengthRaw = req.headers.get('content-length');
  if (contentLengthRaw) {
    const declaredBytes = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      return null;
    }
  }
  const stream = req.body;
  if (!stream) {
    return Buffer.alloc(0);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

function viewPayload(deps: InteractionRouteDeps, store: EmailAccountStore) {
  const status = deps.gateway.getVaultStatus();
  const configured = new Set(status.configured_handles);
  return {
    vault_unlocked: status.vault_unlocked,
    ...(deps.publicOrigin ? { public_origin: deps.publicOrigin } : {}),
    items: store.listViews(configured, deps.publicOrigin),
  };
}

function collectRequestHeaders(reqHeaders: Headers): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  reqHeaders.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function buildEmailBranchTitle(subject: string, fromAddress: string): string {
  const cleanSubject = subject
    .trim()
    .replace(/^(?:(?:re|fwd?|回复|转发)\s*[:：]\s*)+/i, '')
    .trim();
  const base = cleanSubject || fromAddress.trim() || '来信';
  return `邮件 · ${base}`.slice(0, 88);
}

function createEmailBranchThread(
  deps: InteractionRouteDeps,
  title: string,
  nowIso: string,
): string {
  const threadId = `thr_mail_${randomUUID().slice(0, 12)}`;
  deps.db
    .prepare(
      `INSERT INTO threads (
         id, kind, title, parent_thread_id, parent_message_id, pinned, created_at, updated_at
       ) VALUES (?, 'branch', ?, 'thread_main', NULL, 0, ?, ?)`,
    )
    .run(threadId, title.slice(0, 120), nowIso, nowIso);
  appendEventLog(deps.db, {
    eventType: 'settings.updated',
    entityType: 'thread',
    entityId: threadId,
    payload: { thread_id: threadId, kind: 'branch', title: title.slice(0, 120) },
    createdAt: nowIso,
  });
  return threadId;
}

function formatOwnerEmailTurnText(
  subject: string,
  ownerNote: string,
  hasForwarded = false,
): string {
  const cleanSubject = subject.trim().slice(0, 200);
  const cleanNote = ownerNote.trim();
  if (cleanNote) {
    return cleanSubject ? `[邮件 · ${cleanSubject}]\n${cleanNote}` : `[邮件]\n${cleanNote}`;
  }
  if (hasForwarded) {
    return cleanSubject ? `[转发邮件 · ${cleanSubject}]` : '[转发邮件]';
  }
  return cleanSubject ? `[邮件 · ${cleanSubject}]` : '[邮件]';
}

function cleanupOrphanedEmailBranch(
  deps: InteractionRouteDeps,
  threadId: string,
  nowIso: string,
): void {
  const msgCount = (
    deps.db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE thread_id = ?').get(threadId) as {
      cnt: number;
    }
  ).cnt;
  if (Number(msgCount) > 0) return;
  const del = deps.db.prepare("DELETE FROM threads WHERE id = ? AND kind = 'branch'").run(threadId);
  if (Number(del.changes) > 0) {
    appendEventLog(deps.db, {
      eventType: 'settings.updated',
      entityType: 'thread',
      entityId: threadId,
      payload: { thread_id: threadId, deleted: true },
      createdAt: nowIso,
    });
  }
}

function buildInboundDigestTitle(
  senderTrust: EmailInboundTrust,
  fromAddress: string,
  subject: string,
): string {
  const cleanSubject = subject.trim().slice(0, 80) || '无主题';
  if (senderTrust === 'owner_unverified') {
    return `来自 ${fromAddress} 的邮件未通过发件身份校验，已仅保留摘要：《${cleanSubject}》`;
  }
  if (senderTrust === 'owner_verified') {
    return `收到你绑定邮箱的来信：《${cleanSubject}》`;
  }
  return `收到外部邮件（${fromAddress}）：《${cleanSubject}》`;
}

/**
 * Public cryptographically-signed webhook endpoint for Resend / AgentMail inbound mail
 * (ADR-0100). Registered before session auth middleware; fails closed without a valid
 * Svix HMAC-SHA256 signature against the account's vault-stored `whsec_` secret.
 */
export function registerPublicEmailWebhookRoutes(
  app: Hono<HonoEnv>,
  deps: InteractionRouteDeps,
  drainState: { readonly draining: boolean },
): void {
  const store = new EmailAccountStore(deps.db);
  const inboundStore = new InboundEmailStore(deps.db);
  const lastRejectAuditByAccount = new Map<string, number>();

  const shouldAuditRejection = (accountId: string, nowMs: number): boolean => {
    const prev = lastRejectAuditByAccount.get(accountId);
    if (prev !== undefined && nowMs - prev < REJECT_AUDIT_COOLDOWN_MS) {
      return false;
    }
    if (
      !lastRejectAuditByAccount.has(accountId) &&
      lastRejectAuditByAccount.size >= REJECT_AUDIT_MAX_ENTRIES
    ) {
      const oldestKey = lastRejectAuditByAccount.keys().next().value;
      if (oldestKey !== undefined) lastRejectAuditByAccount.delete(oldestKey);
    }
    lastRejectAuditByAccount.set(accountId, nowMs);
    return true;
  };

  app.post('/api/webhooks/email/:accountId', async (c) => {
    c.header('Cache-Control', 'no-store');
    const accountId = c.req.param('accountId');
    if (!ACCOUNT_ID_RE.test(accountId)) {
      return c.json({ ok: false, error: 'account_not_found' }, 404);
    }
    // Fail closed before reading request bytes or writing any audit rows for unknown/disabled accounts.
    const accountRow = store.getRow(accountId);
    if (!accountRow) {
      return c.json({ ok: false, error: 'account_not_found' }, 404);
    }
    if (accountRow.provider === 'smtp' || accountRow.inbound_enabled !== 1) {
      return c.json({ ok: false, error: 'inbound_not_enabled' }, 404);
    }
    if (!deps.emailConnector?.verifyAndParseInboundWebhook) {
      return c.json({ ok: false, error: 'inbound_unavailable' }, 503);
    }
    const rawBody = await readBoundedRequestBody(c.req.raw, INBOUND_EMAIL_MAX_WEBHOOK_BYTES);
    if (!rawBody) {
      return c.json({ ok: false, error: 'payload_too_large' }, 413);
    }

    const nowMs = Date.now();
    const verified = await deps.emailConnector.verifyAndParseInboundWebhook({
      accountId,
      rawBody,
      headers: collectRequestHeaders(c.req.raw.headers),
      nowMs,
    });
    if (!verified.ok) {
      const status = verified.httpStatus ?? 401;
      if (status !== 404 && shouldAuditRejection(accountId, nowMs)) {
        appendAuditLog(deps.db, {
          actor: 'webhook:email',
          plane: 'capabilities',
          action: 'email.inbound.rejected',
          targetRef: accountId,
          metadata: {
            reason: verified.reason ?? 'rejected',
            status,
          },
          timestamp: new Date(nowMs).toISOString(),
        });
      }
      return c.json({ ok: false, error: verified.reason ?? 'unauthorized' }, status);
    }
    if (verified.ignored || !verified.email || !verified.account) {
      return c.json({ ok: true, ignored: true, reason: verified.reason ?? 'ignored' }, 200);
    }

    const { email, account } = verified;
    const isSelfLoop = store.findByAddress(email.fromAddress) !== null;
    const isBoundOwner = account.bound_owner_emails.includes(email.fromAddress);

    let senderTrust: EmailInboundTrust;
    if (isBoundOwner && email.auth.allPass) {
      senderTrust = 'owner_verified';
    } else if (isBoundOwner) {
      senderTrust = 'owner_unverified';
    } else {
      senderTrust = 'external_untrusted';
    }

    let disposition: EmailInboundDisposition;
    let rateLimited = false;
    if (isSelfLoop || email.autoSubmitted) {
      disposition = 'ignored';
    } else if (
      senderTrust === 'owner_verified' &&
      account.owner_auto_route &&
      !drainState.draining
    ) {
      const oneHourAgoIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
      const recentCount = inboundStore.countRecentRoutedForAccount(account.id, oneHourAgoIso);
      if (recentCount < MAX_OWNER_AUTO_ROUTES_PER_HOUR) {
        disposition = 'routed_branch';
      } else {
        disposition = 'digest_only';
        rateLimited = true;
      }
    } else {
      disposition = 'digest_only';
    }

    const recorded = inboundStore.recordIfNew(
      {
        accountId: account.id,
        provider: email.provider,
        providerEventId: email.providerEventId,
        svixId: email.svixId,
        emailMessageId: email.emailMessageId,
        inReplyTo: email.inReplyTo,
        references: email.references,
        fromAddress: email.fromAddress,
        toAddresses: email.toAddresses,
        subject: email.subject,
        snippet: email.snippet,
        bodyText: email.textBody,
        forwardedExcerpt: email.forwardedContent,
        attachments: email.attachments,
        authSpf: email.auth.spf,
        authDkim: email.auth.dkim,
        authDmarc: email.auth.dmarc,
        senderTrust,
        disposition,
        receivedAt: email.receivedAt,
      },
      nowMs,
    );
    if (!recorded.inserted) {
      return c.json({ ok: true, deduplicated: true, id: recorded.row.id }, 200);
    }

    const row = recorded.row;
    let routedThreadId: string | null = null;
    if (disposition === 'routed_branch') {
      const nowIso = new Date(nowMs).toISOString();
      const routePlan = withImmediateTx(deps.db, () => {
        const existingBranch = inboundStore.findBranchThreadForChain(account.id, [
          email.inReplyTo,
          ...[...email.references].reverse(),
        ]);
        const createdFresh = !existingBranch;
        const targetId =
          existingBranch ??
          createEmailBranchThread(
            deps,
            buildEmailBranchTitle(email.subject, email.fromAddress),
            nowIso,
          );
        inboundStore.claimBranchRoute(row.id, targetId);
        return { targetId, createdFresh };
      });
      routedThreadId = routePlan.targetId;
      const targetThreadId = routePlan.targetId;
      const emailSource: InboundEmailTurnSource = {
        inbound_id: row.id,
        account_address: account.address,
        from: email.fromAddress,
        subject: email.subject,
        verified_owner: true,
        ...(email.textBody.trim().length > 0 ? { body_text: email.textBody.slice(0, 16_000) } : {}),
        ...(email.forwardedContent ? { forwarded_excerpt: email.forwardedContent } : {}),
        ...(email.attachments.length > 0
          ? {
              attachment_names: email.attachments.map(
                (att) => `${att.filename} (${att.content_type}, ${att.size}B)`,
              ),
            }
          : {}),
      };
      const turnText = formatOwnerEmailTurnText(
        email.subject,
        email.ownerNote,
        Boolean(email.forwardedContent),
      );
      const mutationId = `inbound_email:${row.id}:${targetThreadId}`;
      const handleWebhookRouteFailure = (errorCode: string, turnErrorAudited?: boolean): void => {
        const rollbackIso = new Date().toISOString();
        const result = withImmediateTx(deps.db, () => {
          const persistedMsg = deps.db
            .prepare('SELECT id FROM messages WHERE client_mutation_id = ? LIMIT 1')
            .get(mutationId) as { id?: string } | undefined;
          if (persistedMsg?.id) {
            // The email turn already landed in the branch (e.g. model unavailable or user
            // stopped/interrupted the initial reply stream); keep the live branch linked instead
            // of rolling it back so reply threading stays intact.
            inboundStore.setRoutedTarget(row.id, targetThreadId, persistedMsg.id, targetThreadId);
            return { rolledBack: false, preservedMessageId: persistedMsg.id };
          }
          const rolled = inboundStore.rollbackBranchRoute(row.id, undefined, targetThreadId);
          if (rolled && routePlan.createdFresh) {
            cleanupOrphanedEmailBranch(deps, targetThreadId, rollbackIso);
          }
          return { rolledBack: rolled, preservedMessageId: null };
        });
        if (result.rolledBack) {
          appendAuditLog(deps.db, {
            actor: `webhook:${email.provider}`,
            plane: 'interaction',
            action: 'email.inbound.route_failed',
            targetRef: row.id,
            metadata: {
              account_id: account.id,
              error_code: errorCode,
            },
          });
          deps.attentionGate.evaluateAndEnqueue({
            kind: 'digest',
            refId: row.id,
            title: buildInboundDigestTitle('owner_verified', email.fromAddress, email.subject),
            urgency: 0.5,
            actionability: 0.5,
            preferredSurface: 'digest',
            dedupeKey: `inbound_email:${row.id}`,
          });
        } else if (turnErrorAudited && result.preservedMessageId) {
          appendAuditLog(deps.db, {
            actor: `webhook:${email.provider}`,
            plane: 'interaction',
            action: 'email.inbound.turn_failed',
            targetRef: row.id,
            metadata: {
              account_id: account.id,
              thread_id: targetThreadId,
              message_id: result.preservedMessageId,
              error_code: errorCode,
            },
          });
        }
        deps.wsHub.flushPendingEvents();
      };
      const routePromise = deps.router
        .handleUserTurn({
          threadId: targetThreadId,
          text: turnText,
          emailSource,
          clientMutationId: mutationId,
        })
        .then((outcome) => {
          // ADR-0089: turn failures resolve with `kind === 'turn_error'` instead of rejecting.
          // Route through the same failure handler as `.catch()` so unpersisted turns roll back
          // while persisted owner emails preserve branch threading and audit `turn_failed`.
          if (outcome.kind === 'turn_error') {
            handleWebhookRouteFailure(outcome.error?.code ?? 'turn_error', true);
            return;
          }
          inboundStore.setRoutedTarget(
            row.id,
            targetThreadId,
            outcome.userMessage.id,
            targetThreadId,
          );
          deps.wsHub.flushPendingEvents();
        })
        .catch((err) => {
          handleWebhookRouteFailure(err instanceof AiloraError ? err.code : 'unknown');
        });
      deps.onInboundEmailRouted?.(routePromise);
    } else if (disposition === 'digest_only') {
      deps.attentionGate.evaluateAndEnqueue({
        kind: 'digest',
        refId: row.id,
        title: buildInboundDigestTitle(senderTrust, email.fromAddress, email.subject),
        urgency: senderTrust === 'owner_unverified' ? 0.6 : 0.3,
        actionability: 0.4,
        preferredSurface: 'digest',
        dedupeKey: `inbound_email:${row.id}`,
      });
    }

    deps.wsHub.flushPendingEvents();
    return c.json(
      {
        ok: true,
        id: row.id,
        sender_trust: senderTrust,
        disposition,
        ...(routedThreadId ? { routed_thread_id: routedThreadId } : {}),
        ...(rateLimited ? { rate_limited: true } : {}),
      },
      200,
    );
  });
}

export function registerEmailAccountRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const store = new EmailAccountStore(deps.db);
  const inboundStore = new InboundEmailStore(deps.db);
  const outboundStore = new OutboundEmailStore(deps.db);

  const ensureVaultUnlocked = () => {
    if (deps.gateway.getVaultStatus().vault_unlocked) return;
    if (!deps.ensureVaultMasterKey) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Vault is locked; set AILORA_MASTER_KEY or AILORA_SEAL_KEY_PATH and restart',
      );
    }
    deps.gateway.unlockOrInitializeVault(deps.ensureVaultMasterKey());
  };

  app.get('/api/mailbox', (c) => {
    c.header('Cache-Control', 'no-store');
    const accountIdRaw = c.req.query('account_id')?.trim();
    const limitRaw = c.req.query('limit');
    const limit =
      limitRaw && Number.isFinite(Number.parseInt(limitRaw, 10))
        ? Number.parseInt(limitRaw, 10)
        : 40;
    const status = deps.gateway.getVaultStatus();
    const configured = new Set(status.configured_handles);
    const accounts = store.listViews(configured, deps.publicOrigin);
    const inbound = inboundStore.listRecent({
      ...(accountIdRaw ? { accountId: accountIdRaw } : {}),
      limit,
    });
    const outbound = outboundStore.listRecent({
      ...(accountIdRaw ? { accountId: accountIdRaw } : {}),
      limit,
    });
    const activeAccount = accounts.find((acc) => acc.inbound_enabled) ?? accounts[0] ?? null;
    return c.json({
      vault_unlocked: status.vault_unlocked,
      ...(deps.publicOrigin ? { public_origin: deps.publicOrigin } : {}),
      accounts,
      inbound,
      outbound,
      summary: {
        active_address: activeAccount?.address ?? null,
        inbound_count: inboundStore.countAll(accountIdRaw),
        outbound_count: outboundStore.countAll(accountIdRaw),
        unhandled_count: inboundStore.countUnhandled(accountIdRaw),
      },
    });
  });

  app.post('/api/mailbox/inbound/:id/open-branch', (c) => {
    const id = c.req.param('id').trim();
    const nowIso = new Date().toISOString();

    const resolution = withImmediateTx(deps.db, () => {
      const fresh = inboundStore.getRow(id);
      if (!fresh) {
        throw new AiloraError('ERR_NOT_FOUND', `Inbound email "${id}" not found`);
      }
      const account = store.getRow(fresh.account_id);
      if (!account) {
        throw new AiloraError('ERR_NOT_FOUND', `Email account "${fresh.account_id}" not found`);
      }
      if (fresh.routed_thread_id) {
        const liveThread = deps.db
          .prepare('SELECT id, kind, archived_at FROM threads WHERE id = ?')
          .get(fresh.routed_thread_id) as
          { id: string; kind: string; archived_at: string | null } | undefined;
        if (liveThread && liveThread.kind === 'branch' && liveThread.archived_at === null) {
          return {
            threadId: liveThread.id,
            created: false,
            row: fresh,
            accountAddress: account.address,
            prior: {
              disposition: fresh.disposition,
              routedThreadId: fresh.routed_thread_id,
              routedMessageId: fresh.routed_message_id,
            },
          };
        }
      }
      const prior = {
        disposition: fresh.disposition,
        routedThreadId: fresh.routed_thread_id,
        routedMessageId: fresh.routed_message_id,
      };
      const threadId = createEmailBranchThread(
        deps,
        buildEmailBranchTitle(fresh.subject, fresh.from_address),
        nowIso,
      );
      deps.db
        .prepare(
          `UPDATE inbound_emails
           SET routed_thread_id = ?, disposition = 'routed_branch'
           WHERE id = ?`,
        )
        .run(threadId, fresh.id);
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'inbound_email',
        entityId: fresh.id,
        payload: {
          inbound_email_id: fresh.id,
          account_id: fresh.account_id,
          routed_thread_id: threadId,
          disposition: 'routed_branch',
        },
        createdAt: nowIso,
      });
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'email.inbound.branch_opened',
        targetRef: fresh.id,
        metadata: {
          account_id: fresh.account_id,
          thread_id: threadId,
          sender_trust: fresh.sender_trust,
        },
        timestamp: nowIso,
      });
      return {
        threadId,
        created: true,
        row: fresh,
        accountAddress: account.address,
        prior,
      };
    });

    try {
      deps.attentionGate.resolveAttention(
        { dedupeKey: `inbound_email:${resolution.row.id}` },
        nowIso,
      );
    } catch {
      // Best-effort digest dismissal when no pending digest row exists.
    }

    deps.wsHub.flushPendingEvents();
    if (!resolution.created) {
      return c.json({ ok: true, thread_id: resolution.threadId, created: false }, 200);
    }

    const storedRow = resolution.row;
    const rawAttachments = (() => {
      try {
        const parsed = JSON.parse(storedRow.attachments_json) as unknown;
        return Array.isArray(parsed)
          ? parsed.filter(
              (item): item is { filename: string; content_type: string; size: number } =>
                Boolean(
                  item &&
                  typeof item === 'object' &&
                  typeof (item as { filename?: unknown }).filename === 'string',
                ),
            )
          : [];
      } catch {
        return [];
      }
    })();
    const fallbackTo = (() => {
      try {
        const parsed = JSON.parse(storedRow.to_addresses_json) as unknown;
        return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : '';
      } catch {
        return '';
      }
    })();
    const emailSource: InboundEmailTurnSource = {
      inbound_id: storedRow.id,
      account_address: resolution.accountAddress || fallbackTo || '(unknown mailbox)',
      from: storedRow.from_address,
      subject: storedRow.subject,
      verified_owner: storedRow.sender_trust === 'owner_verified',
      ...(storedRow.body_text.trim().length > 0
        ? { body_text: storedRow.body_text.slice(0, 16_000) }
        : storedRow.snippet.trim().length > 0
          ? { body_text: storedRow.snippet }
          : {}),
      ...(storedRow.forwarded_excerpt.trim().length > 0
        ? { forwarded_excerpt: storedRow.forwarded_excerpt.slice(0, 16_000) }
        : {}),
      ...(rawAttachments.length > 0
        ? {
            attachment_names: rawAttachments.map(
              (att) => `${att.filename} (${att.content_type}, ${att.size}B)`,
            ),
          }
        : {}),
    };
    const turnText = formatOwnerEmailTurnText(
      storedRow.subject,
      '',
      storedRow.forwarded_excerpt.trim().length > 0,
    );
    const mutationId = `inbound_email:${storedRow.id}:${resolution.threadId}`;
    const handleOpenBranchFailure = (errorCode: string, turnErrorAudited?: boolean): void => {
      const rollbackIso = new Date().toISOString();
      const result = withImmediateTx(deps.db, () => {
        const persistedMsg = deps.db
          .prepare('SELECT id FROM messages WHERE client_mutation_id = ? LIMIT 1')
          .get(mutationId) as { id?: string } | undefined;
        if (persistedMsg?.id) {
          // The email turn already persisted in the branch (e.g. model unavailable or user
          // stopped/sent a follow-up while streaming); preserve the live branch link.
          inboundStore.setRoutedTarget(
            storedRow.id,
            resolution.threadId,
            persistedMsg.id,
            resolution.threadId,
          );
          return { rolledBack: false, preservedMessageId: persistedMsg.id };
        }
        const rolled = inboundStore.rollbackBranchRoute(
          storedRow.id,
          resolution.prior,
          resolution.threadId,
        );
        if (rolled) {
          cleanupOrphanedEmailBranch(deps, resolution.threadId, rollbackIso);
        }
        return { rolledBack: rolled, preservedMessageId: null };
      });
      if (result.rolledBack) {
        appendAuditLog(deps.db, {
          actor: c.get('session')?.deviceId ?? 'user',
          plane: 'interaction',
          action: 'email.inbound.branch_turn_failed',
          targetRef: storedRow.id,
          metadata: {
            thread_id: resolution.threadId,
            error_code: errorCode,
          },
        });
      } else if (turnErrorAudited && result.preservedMessageId) {
        appendAuditLog(deps.db, {
          actor: c.get('session')?.deviceId ?? 'user',
          plane: 'interaction',
          action: 'email.inbound.turn_failed',
          targetRef: storedRow.id,
          metadata: {
            thread_id: resolution.threadId,
            message_id: result.preservedMessageId,
            error_code: errorCode,
          },
        });
      }
      deps.wsHub.flushPendingEvents();
    };
    const routePromise = deps.router
      .handleUserTurn({
        threadId: resolution.threadId,
        text: turnText,
        emailSource,
        clientMutationId: mutationId,
      })
      .then((outcome) => {
        if (outcome.kind === 'turn_error') {
          handleOpenBranchFailure(outcome.error?.code ?? 'turn_error', true);
          return;
        }
        inboundStore.setRoutedTarget(
          storedRow.id,
          resolution.threadId,
          outcome.userMessage.id,
          resolution.threadId,
        );
        deps.wsHub.flushPendingEvents();
      })
      .catch((err) => {
        handleOpenBranchFailure(err instanceof AiloraError ? err.code : 'unknown');
      });
    deps.onInboundEmailRouted?.(routePromise);
    return c.json({ ok: true, thread_id: resolution.threadId, created: true }, 201);
  });

  const deleteInboundEmails = (
    ids: readonly string[],
    actor: string,
    requireFound: boolean,
  ): { ok: true; deleted_count: number; deleted_ids: readonly string[] } => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const deletedIds = withImmediateTx(deps.db, () => {
      const removed = inboundStore.deleteByIds(ids, nowMs);
      if (requireFound && removed.length === 0) {
        throw new AiloraError('ERR_NOT_FOUND', `Inbound email "${ids[0] ?? ''}" not found`);
      }
      if (removed.length > 0) {
        deps.attentionGate.resolveAttentionByDedupeKeys(
          removed.map((deletedId) => `inbound_email:${deletedId}`),
          nowIso,
        );
        appendAuditLog(deps.db, {
          actor,
          plane: 'interaction',
          action: 'mailbox.inbound.deleted',
          targetRef: removed[0]!,
          metadata: { deleted_count: removed.length, deleted_ids: removed },
          timestamp: nowIso,
        });
      }
      return removed;
    });
    if (deletedIds.length > 0) {
      deps.wsHub.flushPendingEvents();
    }
    return { ok: true, deleted_count: deletedIds.length, deleted_ids: deletedIds };
  };

  const deleteOutboundEmails = (
    ids: readonly string[],
    actor: string,
    requireFound: boolean,
  ): { ok: true; deleted_count: number; deleted_ids: readonly string[] } => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const deletedIds = withImmediateTx(deps.db, () => {
      const removed = outboundStore.deleteByIds(ids, nowMs);
      if (requireFound && removed.length === 0) {
        throw new AiloraError('ERR_NOT_FOUND', `Outbound email "${ids[0] ?? ''}" not found`);
      }
      if (removed.length > 0) {
        appendAuditLog(deps.db, {
          actor,
          plane: 'interaction',
          action: 'mailbox.outbound.deleted',
          targetRef: removed[0]!,
          metadata: { deleted_count: removed.length, deleted_ids: removed },
          timestamp: nowIso,
        });
      }
      return removed;
    });
    if (deletedIds.length > 0) {
      deps.wsHub.flushPendingEvents();
    }
    return { ok: true, deleted_count: deletedIds.length, deleted_ids: deletedIds };
  };

  app.delete('/api/mailbox/inbound/:id', (c) => {
    c.header('Cache-Control', 'no-store');
    const id = c.req.param('id').trim();
    if (!id) throw new AiloraError('ERR_VALIDATION', 'Inbound email id is required');
    return c.json(deleteInboundEmails([id], c.get('session')?.deviceId ?? 'user', true));
  });

  app.post('/api/mailbox/inbound/batch-delete', async (c) => {
    c.header('Cache-Control', 'no-store');
    const body = await parseJsonRequest(c, MailboxBatchDeleteSchema);
    return c.json(deleteInboundEmails(body.ids, c.get('session')?.deviceId ?? 'user', false));
  });

  app.delete('/api/mailbox/outbound/:id', (c) => {
    c.header('Cache-Control', 'no-store');
    const id = c.req.param('id').trim();
    if (!id) throw new AiloraError('ERR_VALIDATION', 'Outbound email id is required');
    return c.json(deleteOutboundEmails([id], c.get('session')?.deviceId ?? 'user', true));
  });

  app.post('/api/mailbox/outbound/batch-delete', async (c) => {
    c.header('Cache-Control', 'no-store');
    const body = await parseJsonRequest(c, MailboxBatchDeleteSchema);
    return c.json(deleteOutboundEmails(body.ids, c.get('session')?.deviceId ?? 'user', false));
  });

  app.get('/api/email-accounts', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(viewPayload(deps, store));
  });

  app.get('/api/email-accounts/inbound', (c) => {
    c.header('Cache-Control', 'no-store');
    const accountIdRaw = c.req.query('account_id')?.trim();
    const limitRaw = c.req.query('limit');
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 20;
    return c.json({
      items: inboundStore.listRecent({
        ...(accountIdRaw ? { accountId: accountIdRaw } : {}),
        limit: Number.isFinite(limit) ? limit : 20,
      }),
    });
  });

  app.post('/api/email-accounts', async (c) => {
    const body = await parseJsonRequest(c, EmailAccountCreateSchema);
    ensureVaultUnlocked();
    const handle = `cred://email_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const webhookHandle =
      body.webhook_secret !== undefined
        ? `cred://email_wh_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        : null;
    deps.gateway.setCredential(handle, body.auth_code, { namespace: 'email' });
    if (webhookHandle && body.webhook_secret !== undefined) {
      try {
        deps.gateway.setCredential(webhookHandle, body.webhook_secret, { namespace: 'email' });
      } catch (err) {
        try {
          deps.gateway.deleteCredential(handle);
        } catch {
          // Best-effort cleanup on partial vault write failure.
        }
        throw err;
      }
    }
    let row;
    try {
      row = store.create({
        ...body,
        vaultHandle: handle,
        webhookSecretHandle: webhookHandle,
        actor: c.get('session')?.deviceId ?? 'user',
      });
    } catch (error) {
      try {
        deps.gateway.deleteCredential(handle);
      } catch {
        // Best-effort cleanup; the account row was never stored.
      }
      if (webhookHandle) {
        try {
          deps.gateway.deleteCredential(webhookHandle);
        } catch {
          // Best-effort cleanup.
        }
      }
      throw error;
    }
    const configured = new Set(deps.gateway.getVaultStatus().configured_handles);
    const item = store.getView(row.id, configured, deps.publicOrigin);
    deps.wsHub.flushPendingEvents();
    return c.json({ item }, 201);
  });

  app.patch('/api/email-accounts/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, EmailAccountUpdateSchema);
    const existing = store.getRow(id);
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Email account "${id}" not found`);
    const authCode = body.auth_code;
    const webhookSecret = body.webhook_secret;
    const targetProvider = body.provider ?? existing.provider;
    const connectionMayChange =
      targetProvider !== existing.provider ||
      (body.address !== undefined && body.address !== existing.address) ||
      (body.smtp_host !== undefined && body.smtp_host !== existing.smtp_host) ||
      (body.smtp_port !== undefined && body.smtp_port !== existing.smtp_port) ||
      (body.secure !== undefined && body.secure !== (existing.secure === 1)) ||
      (body.username !== undefined && body.username !== existing.username);
    const willModifyWebhookSecret =
      webhookSecret !== undefined ||
      body.clear_webhook_secret === true ||
      (existing.webhook_secret_handle !== null &&
        (targetProvider === 'smtp' || connectionMayChange));
    if (authCode !== undefined || willModifyWebhookSecret) ensureVaultUnlocked();

    // Allocate fresh handles before the DB transaction so failed updates never corrupt live vault entries.
    const newVaultHandle =
      authCode !== undefined
        ? `cred://email_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        : undefined;
    const newWebhookHandle =
      webhookSecret !== undefined
        ? `cred://email_wh_${randomUUID().replace(/-/g, '').slice(0, 16)}`
        : undefined;

    if (newVaultHandle !== undefined && authCode !== undefined) {
      deps.gateway.setCredential(newVaultHandle, authCode, { namespace: 'email' });
    }
    if (newWebhookHandle !== undefined && webhookSecret !== undefined) {
      try {
        deps.gateway.setCredential(newWebhookHandle, webhookSecret, { namespace: 'email' });
      } catch (err) {
        if (newVaultHandle !== undefined) {
          try {
            deps.gateway.deleteCredential(newVaultHandle);
          } catch {
            // Best-effort cleanup on partial vault write failure.
          }
        }
        throw err;
      }
    }

    let row;
    try {
      row = store.update(id, {
        ...body,
        actor: c.get('session')?.deviceId ?? 'user',
        rotatedSecret: authCode !== undefined,
        ...(newVaultHandle !== undefined ? { newVaultHandle } : {}),
        ...(newWebhookHandle !== undefined ? { newWebhookSecretHandle: newWebhookHandle } : {}),
        deleteAbandonedVaultHandle: (abandonedHandle) => {
          try {
            deps.gateway.deleteCredential(abandonedHandle);
          } catch {
            // Best-effort cleanup after commit; vault maintenance handles missing keys.
          }
        },
        deleteAbandonedWebhookSecret: (abandonedHandle) => {
          try {
            deps.gateway.deleteCredential(abandonedHandle);
          } catch {
            // Best-effort cleanup after commit; vault maintenance handles missing keys.
          }
        },
      });
    } catch (error) {
      if (newVaultHandle !== undefined) {
        try {
          deps.gateway.deleteCredential(newVaultHandle);
        } catch {
          // Best-effort rollback cleanup; old handle remains intact.
        }
      }
      if (newWebhookHandle !== undefined) {
        try {
          deps.gateway.deleteCredential(newWebhookHandle);
        } catch {
          // Best-effort rollback cleanup; old handle remains intact.
        }
      }
      throw error;
    }
    const configured = new Set(deps.gateway.getVaultStatus().configured_handles);
    const item = store.getView(row.id, configured, deps.publicOrigin);
    deps.wsHub.flushPendingEvents();
    return c.json({ item });
  });

  app.delete('/api/email-accounts/:id', (c) => {
    const id = c.req.param('id');
    const existing = store.getRow(id);
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Email account "${id}" not found`);
    ensureVaultUnlocked();
    const actor = c.get('session')?.deviceId ?? 'user';
    withImmediateTx(deps.db, () => {
      new AutonomyGrantStore(deps.db).revokeForEmailAccount(
        id,
        actor,
        Date.now(),
        'email_account_deleted',
      );
      store.delete(id, actor);
      onImmediateTxCommit(deps.db, () => {
        try {
          deps.gateway.deleteCredential(existing.vault_handle);
        } catch {
          // Already absent or cleaned up.
        }
        if (existing.webhook_secret_handle) {
          try {
            deps.gateway.deleteCredential(existing.webhook_secret_handle);
          } catch {
            // Already absent or cleaned up.
          }
        }
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, id });
  });

  app.post('/api/email-accounts/test', async (c) => {
    const body = await parseJsonRequest(c, EmailTestConnectionInputSchema);
    const actor = c.get('session')?.deviceId ?? 'user';
    if (!deps.emailConnector) {
      return c.json(
        EmailTestConnectionResultSchema.parse({
          ok: false,
          code: 'ERR_EMAIL_NOT_CONFIGURED',
          message: 'Email runtime is not available on this desk.',
        }),
      );
    }
    const result = await deps.emailConnector.testConnection(body);
    appendAuditLog(deps.db, {
      actor,
      plane: 'capabilities',
      action: 'email_account.tested',
      targetRef: body.account_id ?? 'unsaved',
      metadata: {
        ok: result.ok,
        ...(result.code ? { code: result.code } : {}),
        ...(body.account_id ? { account_id: body.account_id } : {}),
      },
    });
    return c.json(result);
  });
}

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import {
  AiloraError,
  EmailAccountCreateSchema,
  EmailAccountUpdateSchema,
  EmailTestConnectionInputSchema,
  EmailTestConnectionResultSchema,
  INBOUND_EMAIL_MAX_WEBHOOK_BYTES,
  type EmailInboundDisposition,
  type EmailInboundTrust,
} from '@ailora/protocol';
import { AutonomyGrantStore, EmailAccountStore, InboundEmailStore } from '../../approval/index.js';
import { appendAuditLog, onImmediateTxCommit, withImmediateTx } from '../../db/index.js';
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

function formatOwnerEmailTurnText(subject: string, ownerNote: string): string {
  const cleanSubject = subject.trim().slice(0, 200);
  const cleanNote = ownerNote.trim();
  if (cleanNote) {
    return cleanSubject ? `[邮件 · ${cleanSubject}]\n${cleanNote}` : `[邮件]\n${cleanNote}`;
  }
  return cleanSubject ? `[转发邮件 · ${cleanSubject}]` : '[转发邮件]';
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
        disposition = 'routed_main';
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
        fromAddress: email.fromAddress,
        toAddresses: email.toAddresses,
        subject: email.subject,
        snippet: email.snippet,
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
    if (disposition === 'routed_main') {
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
      const turnText = formatOwnerEmailTurnText(email.subject, email.ownerNote);
      const routePromise = deps.router
        .handleUserTurn({
          threadId: 'thread_main',
          text: turnText,
          emailSource,
          clientMutationId: `inbound_email:${row.id}`,
        })
        .then((outcome) => {
          inboundStore.setRoutedMessageId(row.id, outcome.userMessage.id);
          deps.wsHub.flushPendingEvents();
        })
        .catch((err) => {
          inboundStore.updateDisposition(row.id, 'digest_only');
          appendAuditLog(deps.db, {
            actor: `webhook:${email.provider}`,
            plane: 'interaction',
            action: 'email.inbound.route_failed',
            targetRef: row.id,
            metadata: {
              account_id: account.id,
              error_code: err instanceof AiloraError ? err.code : 'unknown',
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
          deps.wsHub.flushPendingEvents();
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
        ...(rateLimited ? { rate_limited: true } : {}),
      },
      200,
    );
  });
}

export function registerEmailAccountRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const store = new EmailAccountStore(deps.db);
  const inboundStore = new InboundEmailStore(deps.db);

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

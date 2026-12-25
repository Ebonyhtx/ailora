import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import {
  AiloraError,
  EmailAccountCreateSchema,
  EmailAccountUpdateSchema,
  EmailTestConnectionInputSchema,
  EmailTestConnectionResultSchema,
} from '@ailora/protocol';
import { AutonomyGrantStore, EmailAccountStore } from '../../approval/index.js';
import { appendAuditLog, withImmediateTx } from '../../db/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

function viewPayload(deps: InteractionRouteDeps, store: EmailAccountStore) {
  const status = deps.gateway.getVaultStatus();
  const configured = new Set(status.configured_handles);
  return {
    vault_unlocked: status.vault_unlocked,
    items: store.listViews(configured),
  };
}

export function registerEmailAccountRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const store = new EmailAccountStore(deps.db);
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

  app.get('/api/email-accounts', (c) => c.json(viewPayload(deps, store)));

  app.post('/api/email-accounts', async (c) => {
    const body = await parseJsonRequest(c, EmailAccountCreateSchema);
    ensureVaultUnlocked();
    const handle = `cred://email_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    deps.gateway.setCredential(handle, body.auth_code, { namespace: 'email' });
    let row;
    try {
      row = store.create({
        ...body,
        vaultHandle: handle,
        actor: c.get('session')?.deviceId ?? 'user',
      });
    } catch (error) {
      try {
        deps.gateway.deleteCredential(handle);
      } catch {
        // Rollout cleanup is best-effort; the account row was never stored.
      }
      throw error;
    }
    const configured = new Set(deps.gateway.getVaultStatus().configured_handles);
    const item = store.getView(row.id, configured);
    return c.json({ item }, 201);
  });

  app.patch('/api/email-accounts/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, EmailAccountUpdateSchema);
    const existing = store.getRow(id);
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Email account "${id}" not found`);
    const authCode = body.auth_code;
    if (authCode !== undefined) ensureVaultUnlocked();
    const row = store.update(id, {
      ...body,
      actor: c.get('session')?.deviceId ?? 'user',
      rotatedSecret: authCode !== undefined,
      ...(authCode !== undefined
        ? {
            rotateSecret: () => {
              deps.gateway.setCredential(existing.vault_handle, authCode, { namespace: 'email' });
            },
          }
        : {}),
    });
    const configured = new Set(deps.gateway.getVaultStatus().configured_handles);
    const item = store.getView(row.id, configured);
    return c.json({ item });
  });

  app.delete('/api/email-accounts/:id', (c) => {
    const id = c.req.param('id');
    const existing = store.getRow(id);
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Email account "${id}" not found`);
    ensureVaultUnlocked();
    const actor = c.get('session')?.deviceId ?? 'user';
    deps.gateway.deleteCredential(existing.vault_handle);
    withImmediateTx(deps.db, () => {
      new AutonomyGrantStore(deps.db).revokeForEmailAccount(
        id,
        actor,
        Date.now(),
        'email_account_deleted',
      );
      store.delete(id, actor);
    });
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

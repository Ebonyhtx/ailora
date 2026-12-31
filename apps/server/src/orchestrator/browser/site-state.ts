import { randomUUID } from 'node:crypto';
import { AiloraError, originFromUrl, type BrowserSiteStateRecord } from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../../db/index.js';
import {
  filterStorageStateForOrigin,
  isPrivateOrLocalUrl,
  normalizeAllowedOrigin,
  rowToSiteState,
} from './helpers.js';
import { requireSessionRow } from './store.js';
import {
  MAX_SITE_STORAGE_STATE_BYTES,
  SITE_STATE_DEFAULT_TTL_MS,
  type BrowserManagerContext,
  type BrowserSiteStateRow,
} from './types.js';

/** Lists non-secret metadata for active Vault-encrypted site login states (ADR-0065 / ADR-0104). */
export function listSiteStates(
  ctx: BrowserManagerContext,
  nowMs = ctx.nowMs(),
): readonly BrowserSiteStateRecord[] {
  const nowIso = new Date(nowMs).toISOString();
  const rows = ctx.options.db
    .prepare(
      `SELECT * FROM browser_site_states
       WHERE expires_at IS NULL OR expires_at > ?
       ORDER BY COALESCE(last_used_at, updated_at) DESC, id DESC`,
    )
    .all(nowIso) as unknown as BrowserSiteStateRow[];
  return rows.map(rowToSiteState);
}

export function hasSavedSiteState(
  ctx: BrowserManagerContext,
  origin: string,
  nowMs = ctx.nowMs(),
): boolean {
  const normalized = normalizeAllowedOrigin(origin);
  if (!normalized) return false;
  const nowIso = new Date(nowMs).toISOString();
  const row = ctx.options.db
    .prepare(
      `SELECT id FROM browser_site_states
       WHERE origin = ? AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(normalized, nowIso) as { id: string } | undefined;
  return Boolean(row);
}

export function loadSiteStorageStateForOrigin(
  ctx: BrowserManagerContext,
  origin: string,
  nowMs: number,
): { readonly id: string; readonly state: unknown } | undefined {
  if (!ctx.options.loadBrowserSiteSecret) return undefined;
  const normalized = normalizeAllowedOrigin(origin);
  if (!normalized) return undefined;
  const nowIso = new Date(nowMs).toISOString();
  const row = ctx.options.db
    .prepare(
      `SELECT * FROM browser_site_states
       WHERE origin = ? AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .get(normalized, nowIso) as BrowserSiteStateRow | undefined;
  if (!row) return undefined;
  try {
    const serialized = ctx.options.loadBrowserSiteSecret(row.vault_handle);
    if (!serialized) return undefined;
    return { id: row.id, state: JSON.parse(serialized) as unknown };
  } catch {
    return undefined;
  }
}

export function touchSiteStateLastUsed(
  ctx: BrowserManagerContext,
  id: string,
  nowIso: string,
): void {
  try {
    ctx.options.db
      .prepare('UPDATE browser_site_states SET last_used_at = ?, updated_at = ? WHERE id = ?')
      .run(nowIso, nowIso, id);
  } catch {
    // Best-effort metadata timestamp update.
  }
}

/**
 * Explicitly persists the current managed session's origin-filtered Playwright `storageState`
 * inside SealedVault under the isolated `browser` namespace (ADR-0065 / ADR-0104).
 * Extension tabs and agent-initiated calls are strictly rejected.
 */
export async function saveSiteLoginState(
  ctx: BrowserManagerContext,
  sessionId: string,
  actor: 'user' = 'user',
  ttlMs = SITE_STATE_DEFAULT_TTL_MS,
): Promise<BrowserSiteStateRecord> {
  if (actor !== 'user') {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Only explicit user action can save site login state',
    );
  }
  if (!ctx.options.saveBrowserSiteSecret) {
    throw new AiloraError(
      'ERR_VAULT_LOCKED',
      'Vault is not configured to store encrypted browser login states',
    );
  }
  const row = requireSessionRow(ctx, sessionId);
  if (row.provider === 'extension-tab') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Extension tabs never export cookies or storageState (ADR-0065)',
    );
  }
  if (row.state === 'closed') {
    throw new AiloraError('ERR_CONFLICT', `Browser session "${sessionId}" is already closed`);
  }
  const liveSnap = await ctx.engine.snapshot(sessionId);
  const targetOrigin = originFromUrl(liveSnap.url);
  if (!targetOrigin || isPrivateOrLocalUrl(liveSnap.url)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Navigate to a public https:// or http:// website before saving login state',
    );
  }
  if (typeof ctx.engine.exportStorageState !== 'function') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'This browser runtime does not support storageState export',
    );
  }
  const rawState = await ctx.engine.exportStorageState(sessionId, targetOrigin);
  const filtered = filterStorageStateForOrigin(rawState, targetOrigin);
  const localStorageItems = filtered.state.origins.reduce<number>((acc, entry) => {
    const list = (entry as { readonly localStorage?: unknown }).localStorage;
    return acc + (Array.isArray(list) ? list.length : 0);
  }, 0);
  if (filtered.cookieCount === 0 && localStorageItems === 0) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'No sign-in cookies or site storage were found on this page yet; sign in first before saving',
    );
  }
  const serialized = JSON.stringify(filtered.state);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SITE_STORAGE_STATE_BYTES) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Site login state exceeds the 512 KiB encrypted storage limit',
    );
  }
  const nowMs = ctx.nowMs();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(
    nowMs + Math.max(60_000, Math.min(ttlMs, 90 * 86_400_000)),
  ).toISOString();
  const existing = ctx.options.db
    .prepare('SELECT * FROM browser_site_states WHERE origin = ?')
    .get(targetOrigin) as BrowserSiteStateRow | undefined;
  const id = existing?.id ?? `bstate_${randomUUID().slice(0, 12)}`;
  const vaultHandle = existing?.vault_handle ?? `cred://browser_state_${id}`;
  const siteLabel = new URL(targetOrigin).hostname;
  ctx.authenticatedSessions.add(sessionId);
  ctx.options.saveBrowserSiteSecret(vaultHandle, serialized);
  withImmediateTx(ctx.options.db, () => {
    if (existing) {
      ctx.options.db
        .prepare(
          `UPDATE browser_site_states
           SET site_label = ?, cookie_count = ?, expires_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(siteLabel, filtered.cookieCount, expiresAt, nowIso, id);
    } else {
      ctx.options.db
        .prepare(
          `INSERT INTO browser_site_states (
             id, origin, site_label, vault_handle, cookie_count, expires_at, last_used_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          id,
          targetOrigin,
          siteLabel,
          vaultHandle,
          filtered.cookieCount,
          expiresAt,
          nowIso,
          nowIso,
        );
    }
    appendAuditLog(ctx.options.db, {
      actor: 'browser:user',
      plane: 'orchestrator',
      action: 'browser.site_state.saved',
      targetRef: id,
      metadata: {
        origin: targetOrigin,
        cookie_count: filtered.cookieCount,
        expires_at: expiresAt,
      },
      timestamp: nowIso,
    });
  });
  const savedRow = ctx.options.db
    .prepare('SELECT * FROM browser_site_states WHERE id = ?')
    .get(id) as unknown as BrowserSiteStateRow;
  return rowToSiteState(savedRow);
}

export function deleteSiteState(ctx: BrowserManagerContext, id: string, actor = 'user'): boolean {
  const existing = ctx.options.db
    .prepare('SELECT * FROM browser_site_states WHERE id = ?')
    .get(id) as BrowserSiteStateRow | undefined;
  if (!existing) return false;
  const nowIso = new Date(ctx.nowMs()).toISOString();
  withImmediateTx(ctx.options.db, () => {
    ctx.options.db.prepare('DELETE FROM browser_site_states WHERE id = ?').run(id);
    appendAuditLog(ctx.options.db, {
      actor,
      plane: 'orchestrator',
      action: 'browser.site_state.revoked',
      targetRef: id,
      metadata: { origin: existing.origin },
      timestamp: nowIso,
    });
  });
  try {
    ctx.options.deleteBrowserSiteSecret?.(existing.vault_handle);
  } catch {
    // Best-effort vault cleanup after DB row commit.
  }
  return true;
}

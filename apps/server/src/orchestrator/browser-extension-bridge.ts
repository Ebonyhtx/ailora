import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  BrowserBridgeClientFrameSchema,
  BrowserBridgePairResponseSchema,
  type BrowserActionName,
  type BrowserBridgePairResponse,
  type BrowserBridgeServerFrame,
} from '@ailora/protocol';
import { appendAuditLog, withImmediateTx } from '../db/index.js';

const PAIRING_TTL_MS = 24 * 60 * 60 * 1000;

interface BridgeTokenRow {
  id: string;
  label: string;
  token_hash: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface TabGrantRow {
  id: string;
  token_id: string;
  tab_id: string;
  origin: string;
  title: string;
  granted_at: string;
  revoked_at: string | null;
}

interface PendingRequest {
  resolve(value: Record<string, unknown>): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface BridgeConnection {
  tokenId: string;
  send(frame: BrowserBridgeServerFrame): void;
  close?: ((reason?: string, code?: number) => void) | undefined;
  expiresAtMs: number;
  expiryTimer?: ReturnType<typeof setTimeout> | undefined;
  pending: Map<string, PendingRequest>;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export type BrowserExtensionBridgeChangeListener = (
  reason:
    | 'token_created'
    | 'token_revoked'
    | 'connected'
    | 'disconnected'
    | 'tab_granted'
    | 'tab_revoked',
  tokenId?: string,
) => void;

/**
 * Local/remote extension bridge transport (`ADR-0023`): pairing tokens are hashed at rest,
 * tabs are granted explicitly one at a time, and every dispatched action is acknowledged
 * by `request_id` with a bounded timeout. No cookie export or all-tabs control exists here.
 */
export class BrowserExtensionBridge {
  private readonly connections = new Map<string, BridgeConnection>();
  private readonly changeListeners = new Set<BrowserExtensionBridgeChangeListener>();

  constructor(private readonly db: DatabaseSync) {}

  addChangeListener(listener: BrowserExtensionBridgeChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChanged(
    reason: Parameters<BrowserExtensionBridgeChangeListener>[0],
    tokenId?: string,
  ): void {
    for (const listener of this.changeListeners) {
      try {
        listener(reason, tokenId);
      } catch {
        // Isolate observer failures from bridge operations.
      }
    }
  }

  createPairingToken(
    label: string,
    actor = 'user',
    nowMs = Date.now(),
    ttlMs = PAIRING_TTL_MS,
  ): BrowserBridgePairResponse {
    const cleanLabel = label.trim().slice(0, 80) || 'Browser Extension';
    const rawToken = `brg_${randomBytes(24).toString('base64url')}`;
    const id = `btok_${randomUUID().slice(0, 12)}`;
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(
      nowMs + Math.min(Math.max(ttlMs, 60_000), PAIRING_TTL_MS),
    ).toISOString();
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO browser_bridge_tokens (id, label, token_hash, expires_at, last_used_at, revoked_at, created_at)
           VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
        )
        .run(id, cleanLabel, sha256Hex(rawToken), expiresAt, nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'orchestrator',
        action: 'browser.bridge.token.created',
        targetRef: id,
        metadata: { label: cleanLabel, expires_at: expiresAt },
        timestamp: nowIso,
      });
    });
    const response = BrowserBridgePairResponseSchema.parse({
      id,
      label: cleanLabel,
      token: rawToken,
      expires_at: expiresAt,
      ws_path: '/browser-bridge',
    });
    this.notifyChanged('token_created', id);
    return response;
  }

  verifyToken(rawToken: string, nowMs = Date.now()): string | null {
    if (!rawToken) return null;
    const row = this.db
      .prepare('SELECT * FROM browser_bridge_tokens WHERE token_hash = ?')
      .get(sha256Hex(rawToken)) as BridgeTokenRow | undefined;
    if (!row || row.revoked_at || Date.parse(row.expires_at) <= nowMs) return null;
    const nowIso = new Date(nowMs).toISOString();
    this.db
      .prepare('UPDATE browser_bridge_tokens SET last_used_at = ? WHERE id = ?')
      .run(nowIso, row.id);
    return row.id;
  }

  revokeToken(tokenId: string, actor = 'user', nowMs = Date.now()): void {
    const nowIso = new Date(nowMs).toISOString();
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          'UPDATE browser_bridge_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
        )
        .run(nowIso, tokenId);
      this.db
        .prepare(
          'UPDATE browser_tab_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE token_id = ?',
        )
        .run(nowIso, tokenId);
      appendAuditLog(this.db, {
        actor,
        plane: 'orchestrator',
        action: 'browser.bridge.token.revoked',
        targetRef: tokenId,
        metadata: {},
        timestamp: nowIso,
      });
    });
    const connection = this.connections.get(tokenId);
    if (connection) {
      try {
        connection.send({ type: 'token_revoked' });
      } catch {
        // The socket may already be closing; the token is still revoked and closed below.
      }
    }
    this.detachConnectionInternal(tokenId, undefined, false);
    connection?.close?.();
    this.notifyChanged('token_revoked', tokenId);
  }

  grantTab(
    tokenId: string,
    input: { readonly tabId: string; readonly origin: string; readonly title?: string | undefined },
    nowIso = new Date().toISOString(),
  ): {
    readonly id: string;
    readonly tabId: string;
    readonly origin: string;
    readonly title: string;
  } {
    let originUrl: URL;
    try {
      originUrl = new URL(input.origin);
    } catch {
      throw new AiloraError('ERR_VALIDATION', `Invalid tab origin "${input.origin}"`);
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
      throw new AiloraError('ERR_VALIDATION', 'Only http/https tabs can be granted to Ailora');
    }
    const id = `btab_${randomUUID().slice(0, 12)}`;
    const title = (input.title ?? originUrl.hostname).slice(0, 200);
    const granted = withImmediateTx(this.db, () => {
      const activeRows = this.db
        .prepare(
          `SELECT id, origin FROM browser_tab_grants
           WHERE token_id = ? AND tab_id = ? AND revoked_at IS NULL
           ORDER BY granted_at DESC`,
        )
        .all(tokenId, input.tabId) as unknown as Array<{
        readonly id: string;
        readonly origin: string;
      }>;
      const matching = activeRows.find((r) => r.origin === originUrl.origin);
      if (matching) {
        this.db
          .prepare(`UPDATE browser_tab_grants SET title = ?, granted_at = ? WHERE id = ?`)
          .run(title, nowIso, matching.id);
        if (activeRows.length > 1) {
          this.db
            .prepare(
              `UPDATE browser_tab_grants SET revoked_at = COALESCE(revoked_at, ?)
               WHERE token_id = ? AND tab_id = ? AND revoked_at IS NULL AND id <> ?`,
            )
            .run(nowIso, tokenId, input.tabId, matching.id);
        }
        return { id: matching.id, tabId: input.tabId, origin: originUrl.origin, title };
      }
      if (activeRows.length > 0) {
        this.db
          .prepare(
            `UPDATE browser_tab_grants SET revoked_at = COALESCE(revoked_at, ?)
             WHERE token_id = ? AND tab_id = ? AND revoked_at IS NULL`,
          )
          .run(nowIso, tokenId, input.tabId);
      }
      this.db
        .prepare(
          `INSERT INTO browser_tab_grants (id, token_id, tab_id, origin, title, granted_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(id, tokenId, input.tabId, originUrl.origin, title, nowIso);
      appendAuditLog(this.db, {
        actor: `extension:${tokenId}`,
        plane: 'orchestrator',
        action: 'browser.bridge.tab.granted',
        targetRef: id,
        metadata: { tab_id: input.tabId, origin: originUrl.origin },
        timestamp: nowIso,
      });
      return { id, tabId: input.tabId, origin: originUrl.origin, title };
    });
    this.notifyChanged('tab_granted', tokenId);
    return granted;
  }

  /** Promotes an already-granted tab owned by `tokenId` to most-recently-active without mutating grants. */
  touchActiveGrant(tokenId: string, tabId: string, nowIso = new Date().toISOString()): boolean {
    const result = this.db
      .prepare(
        `UPDATE browser_tab_grants
         SET granted_at = ?
         WHERE token_id = ? AND tab_id = ? AND revoked_at IS NULL`,
      )
      .run(nowIso, tokenId, tabId);
    return Number(result.changes ?? 0) > 0;
  }

  revokeTab(tokenId: string, tabId: string, nowIso = new Date().toISOString()): void {
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE browser_tab_grants SET revoked_at = COALESCE(revoked_at, ?)
           WHERE token_id = ? AND tab_id = ? AND revoked_at IS NULL`,
        )
        .run(nowIso, tokenId, tabId);
      appendAuditLog(this.db, {
        actor: `extension:${tokenId}`,
        plane: 'orchestrator',
        action: 'browser.bridge.tab.revoked',
        targetRef: tabId,
        metadata: {},
        timestamp: nowIso,
      });
    });
    this.notifyChanged('tab_revoked', tokenId);
  }

  listActiveGrants(tokenId?: string): readonly TabGrantRow[] {
    const nowIso = new Date().toISOString();
    if (tokenId) {
      return this.db
        .prepare(
          `SELECT g.* FROM browser_tab_grants g
           JOIN browser_bridge_tokens t ON t.id = g.token_id
           WHERE g.token_id = ? AND g.revoked_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > ?
           ORDER BY g.granted_at DESC`,
        )
        .all(tokenId, nowIso) as unknown as TabGrantRow[];
    }
    return this.db
      .prepare(
        `SELECT g.* FROM browser_tab_grants g
         JOIN browser_bridge_tokens t ON t.id = g.token_id
         WHERE g.revoked_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > ?
         ORDER BY g.granted_at DESC`,
      )
      .all(nowIso) as unknown as TabGrantRow[];
  }

  listActiveTokens(nowMs = Date.now()): readonly {
    readonly id: string;
    readonly label: string;
    readonly expires_at: string;
    readonly last_used_at: string | null;
    readonly created_at: string;
    readonly connected: boolean;
  }[] {
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT id, label, expires_at, last_used_at, created_at
         FROM browser_bridge_tokens
         WHERE revoked_at IS NULL AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(nowIso) as unknown as Array<{
      id: string;
      label: string;
      expires_at: string;
      last_used_at: string | null;
      created_at: string;
    }>;
    return rows.map((row) => ({ ...row, connected: this.connections.has(row.id) }));
  }

  attachConnection(
    tokenId: string,
    send: (frame: BrowserBridgeServerFrame) => void,
    close?: (reason?: string, code?: number) => void,
    nowMs = Date.now(),
    helloMeta?: { readonly theme?: string | undefined; readonly locale?: string | undefined },
  ): unknown {
    const tokenRow = this.db
      .prepare('SELECT expires_at, revoked_at FROM browser_bridge_tokens WHERE id = ?')
      .get(tokenId) as { expires_at: string; revoked_at: string | null } | undefined;
    const expiresAtMs = tokenRow && !tokenRow.revoked_at ? Date.parse(tokenRow.expires_at) : 0;
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      try {
        send({
          type: 'error',
          code: 'ERR_AUTH_UNAUTHENTICATED',
          message: 'Pairing token expired',
        });
      } catch {
        // Ignore send errors on closing socket.
      }
      try {
        close?.('Pairing token expired', 1008);
      } catch {
        // Ignore close errors.
      }
      return null;
    }

    const previous = this.connections.get(tokenId);
    const connection: BridgeConnection = {
      tokenId,
      send,
      ...(close ? { close } : {}),
      expiresAtMs,
      pending: new Map(),
    };
    this.connections.set(tokenId, connection);
    const remainingMs = Math.max(0, expiresAtMs - nowMs);
    const timer = setTimeout(
      () => {
        this.expireConnection(tokenId, connection);
      },
      Math.min(remainingMs, 0x7fff_ffff),
    );
    if (typeof timer.unref === 'function') timer.unref();
    connection.expiryTimer = timer;
    if (previous) {
      if (previous.expiryTimer) {
        clearTimeout(previous.expiryTimer);
        previous.expiryTimer = undefined;
      }
      this.rejectAll(previous, 'Extension reconnected');
      try {
        previous.close?.('Replaced by newer connection', 1000);
      } catch {
        // Ignore close errors on superseded socket.
      }
    }
    send({
      type: 'hello_ack',
      token_id: tokenId,
      ws_path: '/browser-bridge',
      ...(helloMeta?.theme ? { theme: helloMeta.theme } : {}),
      ...(helloMeta?.locale ? { locale: helloMeta.locale } : {}),
    });
    this.notifyChanged('connected', tokenId);
    return connection;
  }

  private expireConnection(tokenId: string, expectedConnection: BridgeConnection): void {
    const current = this.connections.get(tokenId);
    if (!current || current !== expectedConnection) return;
    this.detachConnectionInternal(tokenId, expectedConnection, true);
    try {
      expectedConnection.send({
        type: 'error',
        code: 'ERR_AUTH_UNAUTHENTICATED',
        message: 'Pairing token expired',
      });
    } catch {
      // Socket may already be closing.
    }
    try {
      expectedConnection.close?.('Pairing token expired', 1008);
    } catch {
      // Ignore close errors on expired socket.
    }
  }

  detachConnection(tokenId: string, expectedConnection?: unknown): void {
    this.detachConnectionInternal(tokenId, expectedConnection, true);
  }

  private detachConnectionInternal(
    tokenId: string,
    expectedConnection: unknown,
    notify: boolean,
  ): void {
    const connection = this.connections.get(tokenId);
    if (!connection) return;
    if (expectedConnection !== undefined && connection !== expectedConnection) {
      return;
    }
    if (connection.expiryTimer) {
      clearTimeout(connection.expiryTimer);
      connection.expiryTimer = undefined;
    }
    this.rejectAll(connection, 'Extension disconnected');
    this.connections.delete(tokenId);
    if (notify) {
      this.notifyChanged('disconnected', tokenId);
    }
  }

  isActiveConnection(tokenId: string, expectedConnection?: unknown, nowMs = Date.now()): boolean {
    const connection = this.connections.get(tokenId);
    if (!connection) return false;
    if (expectedConnection !== undefined && connection !== expectedConnection) return false;
    if (nowMs >= connection.expiresAtMs) {
      this.expireConnection(tokenId, connection);
      return false;
    }
    return true;
  }

  isConnected(tokenId: string, nowMs = Date.now()): boolean {
    return this.isActiveConnection(tokenId, undefined, nowMs);
  }

  /**
   * Sends a schema-valid async `chat_ack` frame acknowledging `202` message enqueue ONLY.
   * Under ADR-0123 Pillar E, `chat_ack` never signals stream/turn completion; completion is
   * delivered strictly via `chat_event` carrying `chat.delta(done: true)` / `chat.error` /
   * `system.notice`.
   */
  sendChatAcceptedAck(
    tokenId: string,
    input: {
      readonly threadId: string;
      readonly requestId?: string | undefined;
      readonly userMessageId?: string | undefined;
    },
    expectedConnection?: unknown,
  ): boolean {
    if (!this.isActiveConnection(tokenId, expectedConnection)) return false;
    const connection = this.connections.get(tokenId);
    if (!connection) return false;
    connection.send({
      type: 'chat_ack',
      thread_id: input.threadId,
      ...(input.requestId ? { request_id: input.requestId } : {}),
      ...(input.userMessageId ? { user_message_id: input.userMessageId } : {}),
    });
    return true;
  }

  /** Sends a live `chat_event` frame (e.g. `chat.delta`, `chat.error`, `inbox.updated`, `subagent.status`). */
  sendChatEvent(
    tokenId: string,
    frame: Record<string, unknown>,
    expectedConnection?: unknown,
  ): boolean {
    if (!this.isActiveConnection(tokenId, expectedConnection)) return false;
    const connection = this.connections.get(tokenId);
    if (!connection) return false;
    connection.send({
      type: 'chat_event',
      frame,
    });
    return true;
  }

  handleClientFrame(tokenId: string, rawFrame: unknown, expectedConnection?: unknown): void {
    if (!this.isActiveConnection(tokenId, expectedConnection)) return;
    const parsed = BrowserBridgeClientFrameSchema.safeParse(rawFrame);
    if (!parsed.success) return;
    const frame = parsed.data;
    if (frame.type === 'action_result') {
      const connection = this.connections.get(tokenId);
      const pending = connection?.pending.get(frame.request_id);
      if (!pending) return;
      clearTimeout(pending.timer);
      connection?.pending.delete(frame.request_id);
      if (frame.ok) {
        pending.resolve(frame.result ?? {});
      } else {
        pending.reject(
          new AiloraError(
            frame.error?.includes('429')
              ? 'ERR_CONNECTOR_RATE_LIMITED'
              : 'ERR_BROWSER_BRIDGE_UNAVAILABLE',
            frame.error || 'Browser extension action failed',
            { retryable: false },
          ),
        );
      }
      return;
    }
    if (frame.type === 'grant_tab') {
      this.grantTab(tokenId, {
        tabId: frame.tab_id,
        origin: frame.origin,
        ...(frame.title ? { title: frame.title } : {}),
      });
      return;
    }
    if (frame.type === 'revoke_tab') {
      this.revokeTab(tokenId, frame.tab_id);
      return;
    }
    if (frame.type === 'revoke_token') {
      this.revokeToken(tokenId, `extension:${tokenId}`);
      return;
    }
    if (frame.type === 'heartbeat') {
      const connection = this.connections.get(tokenId);
      connection?.send({ type: 'pong', ts: frame.ts ?? Date.now() });
    }
  }

  listConnectedGrants(): readonly {
    readonly id: string;
    readonly token_id: string;
    readonly tab_id: string;
    readonly origin: string;
    readonly title: string;
    readonly granted_at: string;
    readonly connected: boolean;
  }[] {
    return this.listActiveGrants().map((grant) => ({
      id: grant.id,
      token_id: grant.token_id,
      tab_id: grant.tab_id,
      origin: grant.origin,
      title: grant.title,
      granted_at: grant.granted_at,
      connected: this.connections.has(grant.token_id),
    }));
  }

  async dispatchAction(input: {
    readonly tokenId?: string | undefined;
    readonly tabId: string;
    readonly action: BrowserActionName;
    readonly url?: string | undefined;
    readonly ref?: string | undefined;
    readonly selector?: string | undefined;
    readonly text?: string | undefined;
    readonly key?: string | undefined;
    readonly value?: string | undefined;
    readonly submit?: boolean | undefined;
    readonly wait_ms?: number | undefined;
    readonly tab_action?: 'list' | 'switch' | 'close' | 'new' | undefined;
    readonly tab_index?: number | undefined;
    readonly direction?: 'up' | 'down' | 'top' | 'bottom' | undefined;
    readonly allow_red_line?: boolean | undefined;
    readonly preflight_only?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<Record<string, unknown>> {
    // ADR-0112 (B6): strictly bind extension dispatch by (token_id, tab_id) when tokenId is
    // provided so identical numeric Chrome tab IDs across multiple paired browsers never collide.
    const candidates = input.tokenId
      ? this.listActiveGrants(input.tokenId)
      : this.listActiveGrants();
    const grant =
      candidates.find((g) => g.tab_id === input.tabId && this.connections.has(g.token_id)) ??
      candidates.find((g) => g.tab_id === input.tabId);
    if (!grant) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        `No active extension tab grant for tab "${input.tabId}"`,
      );
    }
    const connection = this.connections.get(grant.token_id);
    if (!connection) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        `Browser extension for tab "${input.tabId}" is not connected`,
      );
    }
    const requestId = `breq_${randomUUID().slice(0, 12)}`;
    const timeoutMs = input.timeoutMs ?? 20_000;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(requestId);
        reject(
          new AiloraError(
            'ERR_BROWSER_BRIDGE_UNAVAILABLE',
            `Browser extension action "${input.action}" timed out`,
          ),
        );
      }, timeoutMs);
      connection.pending.set(requestId, { resolve, reject, timer });
      connection.send({
        type: 'action',
        request_id: requestId,
        action: input.action,
        tab_id: input.tabId,
        ...(input.url ? { url: input.url } : {}),
        ...(input.ref ? { ref: input.ref } : {}),
        ...(input.selector ? { selector: input.selector } : {}),
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.key ? { key: input.key } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.submit !== undefined ? { submit: input.submit } : {}),
        ...(input.wait_ms !== undefined ? { wait_ms: input.wait_ms } : {}),
        ...(input.tab_action ? { tab_action: input.tab_action } : {}),
        ...(input.tab_index !== undefined ? { tab_index: input.tab_index } : {}),
        ...(input.direction ? { direction: input.direction } : {}),
        ...(input.allow_red_line === true ? { allow_red_line: true } : {}),
        ...(input.preflight_only === true ? { preflight_only: true } : {}),
      });
    });
  }

  private rejectAll(connection: BridgeConnection, message: string): void {
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AiloraError('ERR_BROWSER_BRIDGE_UNAVAILABLE', message));
    }
    connection.pending.clear();
  }
}

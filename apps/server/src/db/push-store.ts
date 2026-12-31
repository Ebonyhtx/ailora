import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import {
  SYSTEM_META_KEYS,
  deleteSystemMeta,
  readSystemMeta,
  writeSystemMeta,
} from '../config/system-meta.js';
import { withImmediateTxIfNeeded } from './tx.js';

export interface PushSubscriptionRow {
  readonly id: string;
  readonly device_id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly user_agent: string;
  readonly enabled: number;
  readonly last_error_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface UpsertPushSubscriptionInput {
  readonly deviceId: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly userAgent?: string | undefined;
  readonly nowIso?: string | undefined;
}

/**
 * Persistence store for device-bound PWA Web Push subscriptions and the public VAPID key
 * (ADR-0120). Private VAPID keys never enter SQLite; they live solely in `SealedVault`
 * under the isolated `'push'` namespace (`cred://web_push_vapid_private`).
 */
export class PushSubscriptionStore {
  constructor(private readonly db: DatabaseSync) {}

  getVapidPublicKey(): string | null {
    return readSystemMeta(this.db, SYSTEM_META_KEYS.webPushVapidPublicKey);
  }

  setVapidPublicKey(publicKey: string, nowIso = new Date().toISOString()): void {
    withImmediateTxIfNeeded(this.db, () => {
      writeSystemMeta(this.db, SYSTEM_META_KEYS.webPushVapidPublicKey, publicKey, nowIso);
    });
  }

  deleteVapidPublicKey(): void {
    withImmediateTxIfNeeded(this.db, () => {
      deleteSystemMeta(this.db, SYSTEM_META_KEYS.webPushVapidPublicKey);
    });
  }

  upsertSubscription(input: UpsertPushSubscriptionInput): PushSubscriptionRow {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const userAgent = (input.userAgent ?? '').trim().slice(0, 300);
    return withImmediateTxIfNeeded(this.db, () => {
      const id = `psub_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO push_subscriptions (
             id, device_id, endpoint, p256dh, auth, user_agent,
             enabled, last_error_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)
           ON CONFLICT(endpoint) DO UPDATE SET
             device_id = excluded.device_id,
             p256dh = excluded.p256dh,
             auth = excluded.auth,
             user_agent = excluded.user_agent,
             enabled = 1,
             last_error_at = NULL,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          input.deviceId,
          input.endpoint,
          input.p256dh,
          input.auth,
          userAgent,
          nowIso,
          nowIso,
        );
      const row = this.db
        .prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?')
        .get(input.endpoint) as PushSubscriptionRow | undefined;
      if (!row) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Missing push_subscriptions row after upsert');
      }
      return row;
    });
  }

  deleteSubscription(deviceId: string, endpoint?: string | undefined): number {
    return withImmediateTxIfNeeded(this.db, () => {
      if (endpoint && endpoint.trim().length > 0) {
        const res = this.db
          .prepare('DELETE FROM push_subscriptions WHERE device_id = ? AND endpoint = ?')
          .run(deviceId, endpoint.trim());
        return Number(res.changes ?? 0);
      }
      const res = this.db
        .prepare('DELETE FROM push_subscriptions WHERE device_id = ?')
        .run(deviceId);
      return Number(res.changes ?? 0);
    });
  }

  deleteByEndpoint(endpoint: string): number {
    return withImmediateTxIfNeeded(this.db, () => {
      const res = this.db
        .prepare('DELETE FROM push_subscriptions WHERE endpoint = ?')
        .run(endpoint);
      return Number(res.changes ?? 0);
    });
  }

  deleteForDevice(deviceId: string): number {
    return this.deleteSubscription(deviceId);
  }

  deleteAll(): number {
    return withImmediateTxIfNeeded(this.db, () => {
      const res = this.db.prepare('DELETE FROM push_subscriptions').run();
      return Number(res.changes ?? 0);
    });
  }

  listActiveSubscriptions(
    filter: { readonly deviceId?: string | undefined; readonly endpoint?: string | undefined } = {},
  ): readonly PushSubscriptionRow[] {
    const clauses = ['ps.enabled = 1', 'd.revoked_at IS NULL'];
    const params: string[] = [];
    if (filter.deviceId) {
      clauses.push('ps.device_id = ?');
      params.push(filter.deviceId);
    }
    if (filter.endpoint) {
      clauses.push('ps.endpoint = ?');
      params.push(filter.endpoint);
    }
    return this.db
      .prepare(
        `SELECT ps.*
         FROM push_subscriptions ps
         JOIN devices d ON d.id = ps.device_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY ps.updated_at DESC`,
      )
      .all(...params) as unknown as PushSubscriptionRow[];
  }

  countForDevice(deviceId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM push_subscriptions ps
         JOIN devices d ON d.id = ps.device_id
         WHERE ps.device_id = ? AND ps.enabled = 1 AND d.revoked_at IS NULL`,
      )
      .get(deviceId) as { cnt: number };
    return row.cnt;
  }

  hasSubscription(deviceId: string, endpoint?: string | undefined): boolean {
    if (endpoint && endpoint.trim().length > 0) {
      const row = this.db
        .prepare(
          `SELECT 1 AS hit
           FROM push_subscriptions ps
           JOIN devices d ON d.id = ps.device_id
           WHERE ps.device_id = ? AND ps.endpoint = ? AND ps.enabled = 1 AND d.revoked_at IS NULL
           LIMIT 1`,
        )
        .get(deviceId, endpoint.trim()) as { hit?: number } | undefined;
      return Boolean(row?.hit);
    }
    return this.countForDevice(deviceId) > 0;
  }

  markDeliveryError(endpoint: string, nowIso = new Date().toISOString()): void {
    withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          'UPDATE push_subscriptions SET last_error_at = ?, updated_at = ? WHERE endpoint = ?',
        )
        .run(nowIso, nowIso, endpoint);
    });
  }

  clearDeliveryError(endpoint: string, nowIso = new Date().toISOString()): void {
    withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare(
          'UPDATE push_subscriptions SET last_error_at = NULL, updated_at = ? WHERE endpoint = ?',
        )
        .run(nowIso, endpoint);
    });
  }
}

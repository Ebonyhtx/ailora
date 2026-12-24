import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AgentProfileCardSchema,
  RUNNER_PAIRING_CODE_TTL_SECONDS,
  type AgentProfileCard,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from './tx.js';

const RUNNER_TOKEN_PREFIX = 'arn_';
const RUNNER_TOKEN_DOMAIN = 'ailora-runner-device-token-v1:';
const RUNNER_PAIRING_DOMAIN = 'ailora-runner-pairing-code-v1:';

export interface RunnerDeviceRow {
  readonly id: string;
  readonly display_name: string;
  readonly token_hash: string;
  readonly profiles_json: string;
  readonly allowed_workspaces_json: string;
  readonly capabilities_json: string;
  readonly paired_at: string;
  readonly last_seen_at: string | null;
  readonly revoked_at: string | null;
  readonly created_at: string;
}

export interface RunnerDevicePublicRecord {
  readonly id: string;
  readonly display_name: string;
  readonly profiles: AgentProfileCard[];
  readonly allowed_workspaces: string[];
  readonly capabilities: Record<string, unknown>;
  readonly paired_at: string;
  readonly last_seen_at: string | null;
  readonly revoked_at: string | null;
  readonly created_at: string;
}

export interface RunnerPairingCodeRecord {
  readonly pairing_code: string;
  readonly expires_at: string;
  readonly created_at: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashRunnerToken(token: string): string {
  return sha256Hex(`${RUNNER_TOKEN_DOMAIN}${token}`);
}

export function hashRunnerPairingCode(code: string): string {
  return sha256Hex(`${RUNNER_PAIRING_DOMAIN}${code}`);
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function parseRunnerProfiles(raw: string): AgentProfileCard[] {
  const parsed = safeParseJson(raw);
  if (!Array.isArray(parsed)) return [];
  const out: AgentProfileCard[] = [];
  for (const item of parsed) {
    const result = AgentProfileCardSchema.safeParse(item);
    if (result.success) out.push(result.data);
  }
  return out;
}

export function parseRunnerStringArray(raw: string): string[] {
  const parsed = safeParseJson(raw);
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === 'string')
    : [];
}

export function parseRunnerCapabilities(raw: string): Record<string, unknown> {
  const parsed = safeParseJson(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export function rowToRunnerDevicePublic(row: RunnerDeviceRow): RunnerDevicePublicRecord {
  return {
    id: row.id,
    display_name: row.display_name,
    profiles: parseRunnerProfiles(row.profiles_json),
    allowed_workspaces: parseRunnerStringArray(row.allowed_workspaces_json),
    capabilities: parseRunnerCapabilities(row.capabilities_json),
    paired_at: row.paired_at,
    last_seen_at: row.last_seen_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}

function getRunnerDeviceRowById(db: DatabaseSync, id: string): RunnerDeviceRow | undefined {
  return db.prepare('SELECT * FROM runner_devices WHERE id = ?').get(id) as
    RunnerDeviceRow | undefined;
}

/** Creates a high-entropy one-time pairing code; only its SHA-256 hash is persisted. */
export function createRunnerPairingCode(
  db: DatabaseSync,
  input: {
    readonly createdByDeviceId?: string | null | undefined;
    readonly ttlSeconds?: number | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): RunnerPairingCodeRecord {
  const nowMs = input.nowMs ?? Date.now();
  const ttlSeconds = Math.min(
    Math.max(input.ttlSeconds ?? RUNNER_PAIRING_CODE_TTL_SECONDS, 30),
    900,
  );
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
  const pairingCode = randomBytes(32).toString('base64url');
  const codeHash = hashRunnerPairingCode(pairingCode);
  withImmediateTxIfNeeded(db, () => {
    db.prepare(
      `INSERT INTO runner_pairing_codes (code_hash, expires_at, used_at, created_by_device_id, created_at)
       VALUES (?, ?, NULL, ?, ?)`,
    ).run(codeHash, expiresAt, input.createdByDeviceId ?? null, createdAt);
  });
  return { pairing_code: pairingCode, expires_at: expiresAt, created_at: createdAt };
}

/**
 * Atomically redeems a one-time pairing code and issues a 256-bit device token.
 * The conditional UPDATE (`used_at IS NULL AND expires_at > now`) runs inside
 * `BEGIN IMMEDIATE` so concurrent replay attempts can never both succeed.
 */
export function redeemRunnerPairingCode(
  db: DatabaseSync,
  input: {
    readonly pairingCode: string;
    readonly displayName: string;
    readonly profiles: readonly AgentProfileCard[];
    readonly allowedWorkspaces: readonly string[];
    readonly capabilities: Readonly<Record<string, unknown>>;
    readonly nowMs?: number | undefined;
  },
): {
  readonly deviceId: string;
  readonly deviceToken: string;
  readonly pairedAt: string;
} {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const codeHash = hashRunnerPairingCode(input.pairingCode.trim());
  return withImmediateTxIfNeeded(db, () => {
    const consumed = db
      .prepare(
        `UPDATE runner_pairing_codes
         SET used_at = ?
         WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`,
      )
      .run(nowIso, codeHash, nowIso);
    if (Number(consumed.changes) !== 1) {
      throw new AiloraError(
        'ERR_AUTH_UNAUTHENTICATED',
        'Runner pairing code is invalid or expired',
        {
          httpStatus: 401,
        },
      );
    }
    let deviceId = `rnr_${randomUUID()}`;
    let deviceToken = `${RUNNER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    let tokenHash = hashRunnerToken(deviceToken);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const collision = db
        .prepare('SELECT 1 AS present FROM runner_devices WHERE token_hash = ?')
        .get(tokenHash) as { present?: number } | undefined;
      if (!collision) break;
      deviceId = `rnr_${randomUUID()}`;
      deviceToken = `${RUNNER_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      tokenHash = hashRunnerToken(deviceToken);
    }
    db.prepare(
      `INSERT INTO runner_devices (
         id, display_name, token_hash, profiles_json, allowed_workspaces_json,
         capabilities_json, paired_at, last_seen_at, revoked_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    ).run(
      deviceId,
      input.displayName.trim().slice(0, 200) || 'Ailora Runner',
      tokenHash,
      JSON.stringify(input.profiles),
      JSON.stringify(input.allowedWorkspaces),
      JSON.stringify(input.capabilities),
      nowIso,
      nowIso,
    );
    return { deviceId, deviceToken, pairedAt: nowIso };
  });
}

export function authenticateRunnerToken(
  db: DatabaseSync,
  token: string,
): RunnerDevicePublicRecord | null {
  if (!token || !token.startsWith(RUNNER_TOKEN_PREFIX) || token.length > 256) return null;
  const tokenHash = hashRunnerToken(token);
  const row = db
    .prepare('SELECT * FROM runner_devices WHERE token_hash = ? AND revoked_at IS NULL')
    .get(tokenHash) as RunnerDeviceRow | undefined;
  if (!row) return null;
  // Constant-time compare of the stored hash after the indexed lookup (defense-in-depth).
  const stored = Buffer.from(row.token_hash, 'utf8');
  const presented = Buffer.from(tokenHash, 'utf8');
  if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) return null;
  return rowToRunnerDevicePublic(row);
}

export function listRunnerDevices(db: DatabaseSync): RunnerDevicePublicRecord[] {
  const rows = db
    .prepare('SELECT * FROM runner_devices ORDER BY created_at DESC, id ASC')
    .all() as unknown as RunnerDeviceRow[];
  return rows.map(rowToRunnerDevicePublic);
}

export function getRunnerDeviceById(db: DatabaseSync, id: string): RunnerDevicePublicRecord | null {
  const row = getRunnerDeviceRowById(db, id);
  return row ? rowToRunnerDevicePublic(row) : null;
}

export function updateRunnerDevicePresence(
  db: DatabaseSync,
  input: {
    readonly deviceId: string;
    readonly profiles?: readonly AgentProfileCard[] | undefined;
    readonly allowedWorkspaces?: readonly string[] | undefined;
    readonly capabilities?: Readonly<Record<string, unknown>> | undefined;
    readonly nowIso?: string | undefined;
  },
): RunnerDevicePublicRecord | null {
  const nowIso = input.nowIso ?? new Date().toISOString();
  withImmediateTxIfNeeded(db, () => {
    const existing = getRunnerDeviceRowById(db, input.deviceId);
    if (!existing || existing.revoked_at) return;
    db.prepare(
      `UPDATE runner_devices
       SET profiles_json = ?, allowed_workspaces_json = ?, capabilities_json = ?, last_seen_at = ?
       WHERE id = ? AND revoked_at IS NULL`,
    ).run(
      input.profiles ? JSON.stringify(input.profiles) : existing.profiles_json,
      input.allowedWorkspaces
        ? JSON.stringify(input.allowedWorkspaces)
        : existing.allowed_workspaces_json,
      input.capabilities ? JSON.stringify(input.capabilities) : existing.capabilities_json,
      nowIso,
      input.deviceId,
    );
  });
  return getRunnerDeviceById(db, input.deviceId);
}

export function touchRunnerDeviceLastSeen(
  db: DatabaseSync,
  deviceId: string,
  nowIso = new Date().toISOString(),
): void {
  withImmediateTxIfNeeded(db, () => {
    db.prepare(
      'UPDATE runner_devices SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL',
    ).run(nowIso, deviceId);
  });
}

function expirePendingRunnerApprovalsForDevice(
  db: DatabaseSync,
  deviceId: string,
  nowIso: string,
): void {
  const rows = db
    .prepare(
      `SELECT id, run_id, card_message_id, destination, context_json FROM approvals
       WHERE status = 'pending'
         AND use_case IN ('runner_file_read', 'runner_file_write', 'runner_command')`,
    )
    .all() as Array<{
    id: string;
    run_id: string;
    card_message_id: string;
    destination: string;
    context_json: string | null;
  }>;
  const bound = rows.filter((row) => {
    if (row.destination.startsWith(`runner:${deviceId}:`)) return true;
    const parsed = safeParseJson(row.context_json ?? '');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const action = (parsed as Record<string, unknown>)['action_context'];
    if (!action || typeof action !== 'object' || Array.isArray(action)) return false;
    return (action as Record<string, unknown>)['runner_device_id'] === deviceId;
  });
  for (const row of bound) {
    const updated = db
      .prepare(
        `UPDATE approvals SET status = 'expired', decided_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(nowIso, row.id);
    if (Number(updated.changes) !== 1) continue;
    try {
      const cardRow = db
        .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
        .get(row.card_message_id) as { content_json: string } | undefined;
      if (cardRow) {
        const parsedCard = safeParseJson(cardRow.content_json);
        if (
          parsedCard &&
          typeof parsedCard === 'object' &&
          !Array.isArray(parsedCard) &&
          (parsedCard as Record<string, unknown>)['kind'] === 'approval'
        ) {
          const next = {
            ...(parsedCard as Record<string, unknown>),
            status: 'expired',
            approval_status: 'expired',
            decided_at: nowIso,
          };
          db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
            JSON.stringify(next),
            row.card_message_id,
          );
          db.prepare(
            `UPDATE interaction_cards
             SET status = 'answered', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
             WHERE message_id = ? AND card_kind = 'approval'`,
          ).run(nowIso, nowIso, row.card_message_id);
        }
      }
    } catch {
      // Malformed legacy card payloads are left untouched.
    }
    appendAuditLog(db, {
      actor: 'system:runner-revocation',
      plane: 'approval',
      action: 'approval.expired',
      targetRef: row.id,
      metadata: {
        run_id: row.run_id,
        reason: 'runner_device_revoked',
        runner_device_id: deviceId,
      },
      timestamp: nowIso,
    });
    appendEventLog(db, {
      eventType: 'card.updated',
      entityType: 'message',
      entityId: row.card_message_id,
      payload: { state: 'resolved', approval_status: 'expired', approval_id: row.id },
      createdAt: nowIso,
    });
    appendEventLog(db, {
      eventType: 'capsule.updated',
      entityType: 'approval',
      entityId: row.id,
      payload: { approval_id: row.id, status: 'expired' },
      createdAt: nowIso,
    });
  }
}

export function revokeRunnerDevice(
  db: DatabaseSync,
  deviceId: string,
  nowIso = new Date().toISOString(),
): boolean {
  return withImmediateTxIfNeeded(db, () => {
    const result = db
      .prepare('UPDATE runner_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(nowIso, deviceId);
    // Revoking a paired runner invalidates active project grants bound to its workspace in the
    // same transaction so Settings never lists an authorization for a removed device.
    const boundGrants = db
      .prepare(
        `SELECT id, kind FROM autonomy_grants
         WHERE revoked_at IS NULL
           AND kind = 'project'
           AND json_valid(scope_json) = 1
           AND json_extract(scope_json, '$.target_kind') = 'runner_workspace'
           AND json_extract(scope_json, '$.runner_device_id') = ?`,
      )
      .all(deviceId) as Array<{ id: string; kind: string }>;
    for (const grant of boundGrants) {
      db.prepare(
        `UPDATE autonomy_grants
         SET revoked_at = ?, revoked_by_device_id = NULL
         WHERE id = ? AND revoked_at IS NULL`,
      ).run(nowIso, grant.id);
      appendAuditLog(db, {
        actor: 'system:runner-revocation',
        plane: 'approval',
        action: 'autonomy_grant.revoked',
        targetRef: grant.id,
        metadata: {
          grant_id: grant.id,
          kind: grant.kind,
          reason: 'runner_device_revoked',
          runner_device_id: deviceId,
        },
        timestamp: nowIso,
      });
      appendEventLog(db, {
        eventType: 'settings.updated',
        entityType: 'autonomy_grant',
        entityId: grant.id,
        payload: { grant_id: grant.id, revoked: true, reason: 'runner_device_revoked' },
        createdAt: nowIso,
      });
    }
    expirePendingRunnerApprovalsForDevice(db, deviceId, nowIso);
    return Number(result.changes) === 1;
  });
}

export function markRunRunnerDevice(
  db: DatabaseSync,
  runId: string,
  runnerDeviceId: string | null,
): void {
  db.prepare('UPDATE runs SET runner_device_id = ?, updated_at = ? WHERE id = ?').run(
    runnerDeviceId,
    new Date().toISOString(),
    runId,
  );
}

/**
 * Backup restore / Day-0 contract: explicitly clear `runs.runner_device_id` before deleting
 * runner devices and pairing codes (even though the FK is ON DELETE SET NULL), so historical
 * runs remain readable and all old device tokens are invalidated.
 */
export function clearRunnerDevicesAndPairingCodes(
  db: DatabaseSync,
  input: { readonly nowIso?: string | undefined } = {},
): {
  readonly clearedRunLinks: number;
  readonly clearedDevices: number;
  readonly clearedCodes: number;
} {
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(db, () => {
    const links = db
      .prepare(
        'UPDATE runs SET runner_device_id = NULL, updated_at = ? WHERE runner_device_id IS NOT NULL',
      )
      .run(nowIso);
    const codes = db.prepare('DELETE FROM runner_pairing_codes').run();
    const devices = db.prepare('DELETE FROM runner_devices').run();
    return {
      clearedRunLinks: Number(links.changes),
      clearedDevices: Number(devices.changes),
      clearedCodes: Number(codes.changes),
    };
  });
}

export function pruneExpiredRunnerPairingCodes(
  db: DatabaseSync,
  nowIso = new Date().toISOString(),
): number {
  return withImmediateTxIfNeeded(db, () => {
    // Keep recent used/expired rows briefly for audit; prune clearly stale codes only.
    const cutoff = new Date(Date.parse(nowIso) - 24 * 60 * 60 * 1000).toISOString();
    const result = db.prepare('DELETE FROM runner_pairing_codes WHERE expires_at < ?').run(cutoff);
    return Number(result.changes);
  });
}

export function countActiveRunnerDevices(db: DatabaseSync): number {
  const row = db
    .prepare('SELECT COUNT(*) AS cnt FROM runner_devices WHERE revoked_at IS NULL')
    .get() as { cnt: number };
  return row.cnt;
}

export function stripRunnerTokensForLog(
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (/token|pairing|secret|authorization/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

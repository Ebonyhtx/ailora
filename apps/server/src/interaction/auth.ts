import {
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

export type DevicePlatform = 'web' | 'pwa' | 'ios' | 'android' | 'desktop' | 'cli';

export interface AuthenticatedSession {
  readonly deviceId: string;
  readonly platform: DevicePlatform;
  readonly authKind: 'cookie' | 'bearer' | 'ws_ticket';
}

interface DeviceRow {
  readonly id: string;
  readonly name: string;
  readonly platform: DevicePlatform;
  readonly public_key: string;
  readonly token_hash: string;
  readonly last_seen_at: string;
  readonly active_surface: string | null;
  readonly revoked_at: string | null;
  readonly created_at: string;
}

interface PairingInviteRow {
  readonly id: string;
  readonly secret_hash: string;
  readonly server_x25519_pub: string;
  readonly sas_code: string | null;
  readonly status: 'pending' | 'confirmed' | 'redeemed' | 'expired' | 'revoked';
  readonly attempts: number;
  readonly expires_at: string;
  readonly created_at: string;
  readonly redeemed_at: string | null;
}

interface WebSessionRow {
  readonly id: string;
  readonly device_id: string;
  readonly session_hash: string;
  readonly csrf_token_hash: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
  readonly platform: DevicePlatform;
  readonly device_revoked_at: string | null;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_PAIR_ATTEMPTS_PER_IP = 5;
const MAX_INVALID_INVITE_SECRETS = 3;
const WS_TICKET_TTL_MS = 30_000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function deriveSixDigitSas(sharedSecret: Buffer, inviteId: string): string {
  const derived = Buffer.from(
    hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(inviteId, 'utf8'),
      Buffer.from('ailora-pairing-sas-v1', 'utf8'),
      4,
    ),
  );
  const code = derived.readUInt32BE(0) % 1_000_000;
  return String(code).padStart(6, '0');
}

/**
 * Handles cryptographic device pairing (QR + X25519/SAS), dual-surface authentication
 * (`HttpOnly; SameSite=Strict` Web cookies + hardware-backed Bearer tokens), strict `Origin` checks,
 * anti-brute-force lockouts, and single-use 30s WebSocket tickets (`docs/03` & `docs/08`).
 */
export class AuthAndPairingService {
  private readonly invitePrivateKeys = new Map<string, KeyObject>();
  private readonly ipFailures = new Map<string, number[]>();
  private readonly wsTickets = new Map<
    string,
    { readonly deviceId: string; readonly platform: DevicePlatform; readonly expiresAtMs: number }
  >();

  constructor(private readonly db: DatabaseSync) {}

  /**
   * Registers an initial paired device (for CLI bootstrap or local setup).
   */
  issueDeviceCredentials(input: {
    readonly name: string;
    readonly platform: DevicePlatform;
    readonly publicKey?: string | undefined;
    readonly createWebSession?: boolean | undefined;
    readonly userAgent?: string | undefined;
    readonly lastIp?: string | undefined;
    readonly nowMs?: number | undefined;
  }): {
    readonly deviceId: string;
    readonly deviceToken: string;
    readonly sessionToken?: string | undefined;
    readonly csrfToken?: string | undefined;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const deviceId = `dev_${randomUUID()}`;
    const deviceToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(deviceToken);

    let sessionToken: string | undefined;
    let csrfToken: string | undefined;

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          deviceId,
          input.name,
          input.platform,
          input.publicKey ?? 'local-device',
          tokenHash,
          nowIso,
          nowIso,
        );

      if (input.createWebSession) {
        sessionToken = randomBytes(32).toString('base64url');
        csrfToken = randomBytes(24).toString('base64url');
        const expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();
        this.db
          .prepare(
            `INSERT INTO web_sessions (
               id, device_id, session_hash, csrf_token_hash, user_agent, last_ip, expires_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `wbs_${randomUUID()}`,
            deviceId,
            sha256Hex(sessionToken),
            sha256Hex(csrfToken),
            input.userAgent ?? null,
            input.lastIp ?? null,
            expiresAt,
            nowIso,
          );
      }

      appendAuditLog(this.db, {
        actor: deviceId,
        plane: 'interaction',
        action: 'device.paired',
        targetRef: deviceId,
        metadata: { platform: input.platform, name: input.name },
        timestamp: nowIso,
      });
    });

    return {
      deviceId,
      deviceToken,
      ...(sessionToken !== undefined ? { sessionToken } : {}),
      ...(csrfToken !== undefined ? { csrfToken } : {}),
    };
  }

  createPairingInvite(
    input: {
      readonly ttlSeconds?: number | undefined;
      readonly nowMs?: number | undefined;
    } = {},
  ): {
    readonly invite_id: string;
    readonly one_time_secret: string;
    readonly server_x25519_pub: string;
    readonly expires_at: string;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const ttl = Math.min(300, Math.max(30, input.ttlSeconds ?? 120));
    const inviteId = `inv_${randomUUID()}`;
    const secret = randomBytes(24).toString('base64url');
    const { publicKey, privateKey } = generateKeyPairSync('x25519');
    const pubDerB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const expiresAt = new Date(nowMs + ttl * 1000).toISOString();
    const nowIso = new Date(nowMs).toISOString();

    this.invitePrivateKeys.set(inviteId, privateKey);

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO pairing_invites (
             id, secret_hash, server_x25519_pub, status, attempts, expires_at, created_at
           ) VALUES (?, ?, ?, 'pending', 0, ?, ?)`,
        )
        .run(inviteId, sha256Hex(secret), pubDerB64, expiresAt, nowIso);
    });

    return {
      invite_id: inviteId,
      one_time_secret: secret,
      server_x25519_pub: pubDerB64,
      expires_at: expiresAt,
    };
  }

  /**
   * Redeems a single-use pairing invite with strict anti-brute-force enforcement:
   * max 5 failed attempts per `(invite_id, ip)` / 15m; revokes invite after 3 wrong secrets.
   */
  redeemPairingInvite(input: {
    readonly inviteId: string;
    readonly oneTimeSecret: string;
    readonly clientX25519Pub?: string | undefined;
    readonly deviceName: string;
    readonly platform: DevicePlatform;
    readonly clientIp: string;
    readonly userAgent?: string | undefined;
    readonly createWebSession?: boolean | undefined;
    readonly nowMs?: number | undefined;
  }): {
    readonly deviceId: string;
    readonly sasCode: string;
    readonly deviceToken: string;
    readonly sessionToken?: string | undefined;
    readonly csrfToken?: string | undefined;
  } {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.pruneExpiredIpFailures(nowMs);
    const rateKey = `${input.inviteId}:${input.clientIp}`;
    const inviteRateKey = `${input.inviteId}:*`;
    const recentFails = (this.ipFailures.get(rateKey) ?? []).filter(
      (ts) => nowMs - ts < RATE_WINDOW_MS,
    );
    const recentInviteFails = (this.ipFailures.get(inviteRateKey) ?? []).filter(
      (ts) => nowMs - ts < RATE_WINDOW_MS,
    );
    if (
      recentFails.length >= MAX_PAIR_ATTEMPTS_PER_IP ||
      recentInviteFails.length >= MAX_PAIR_ATTEMPTS_PER_IP * 3
    ) {
      throw new AiloraError(
        'ERR_AUTH_RATE_LIMITED',
        'Too many pairing attempts from this client address',
      );
    }

    const invite = this.db
      .prepare('SELECT * FROM pairing_invites WHERE id = ?')
      .get(input.inviteId) as PairingInviteRow | undefined;

    if (!invite) {
      this.recordIpFailure(input.inviteId, input.clientIp, nowMs);
      throw new AiloraError('ERR_AUTH_INVITE_INVALID', 'Pairing invite not found');
    }

    if (invite.status === 'revoked' || invite.status === 'redeemed') {
      throw new AiloraError('ERR_AUTH_INVITE_REVOKED', `Pairing invite is ${invite.status}`);
    }

    if (nowMs >= Date.parse(invite.expires_at) || invite.status === 'expired') {
      withImmediateTx(this.db, () => {
        this.db
          .prepare("UPDATE pairing_invites SET status = 'expired' WHERE id = ?")
          .run(invite.id);
      });
      throw new AiloraError('ERR_AUTH_INVITE_INVALID', 'Pairing invite has expired');
    }

    const providedHash = sha256Hex(input.oneTimeSecret);
    if (!constantTimeHexEqual(providedHash, invite.secret_hash)) {
      this.recordIpFailure(input.inviteId, input.clientIp, nowMs);
      const nextAttempts = invite.attempts + 1;
      const shouldRevoke = nextAttempts >= MAX_INVALID_INVITE_SECRETS;

      withImmediateTx(this.db, () => {
        this.db
          .prepare('UPDATE pairing_invites SET attempts = ?, status = ? WHERE id = ?')
          .run(nextAttempts, shouldRevoke ? 'revoked' : invite.status, invite.id);
        appendAuditLog(this.db, {
          actor: input.clientIp,
          plane: 'interaction',
          action: shouldRevoke ? 'pairing.revoked_bruteforce' : 'pairing.invalid_secret',
          targetRef: invite.id,
          metadata: { attempts: nextAttempts },
          timestamp: nowIso,
        });
      });

      if (shouldRevoke) {
        this.invitePrivateKeys.delete(invite.id);
        throw new AiloraError(
          'ERR_AUTH_INVITE_REVOKED',
          'Pairing invite revoked after 3 invalid secret attempts',
        );
      }
      throw new AiloraError('ERR_AUTH_INVITE_INVALID', 'Invalid pairing secret');
    }

    let sharedSecret: Buffer;
    const serverPriv = this.invitePrivateKeys.get(invite.id);
    if (serverPriv && input.clientX25519Pub) {
      try {
        const clientPub = createPublicKey({
          key: Buffer.from(input.clientX25519Pub, 'base64'),
          format: 'der',
          type: 'spki',
        });
        sharedSecret = diffieHellman({ privateKey: serverPriv, publicKey: clientPub });
      } catch {
        sharedSecret = Buffer.from(input.oneTimeSecret, 'utf8');
      }
    } else {
      sharedSecret = Buffer.from(input.oneTimeSecret, 'utf8');
    }

    const sasCode = deriveSixDigitSas(sharedSecret, invite.id);
    this.invitePrivateKeys.delete(invite.id);

    const creds = this.issueDeviceCredentials({
      name: input.deviceName,
      platform: input.platform,
      publicKey: input.clientX25519Pub ?? 'qr-sas-redeemed',
      createWebSession: input.createWebSession,
      userAgent: input.userAgent,
      lastIp: input.clientIp,
      nowMs,
    });

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE pairing_invites
           SET status = 'redeemed', sas_code = ?, redeemed_at = ?
           WHERE id = ?`,
        )
        .run(sasCode, nowIso, invite.id);
    });

    return {
      ...creds,
      sasCode,
    };
  }

  listDevices(): readonly Omit<DeviceRow, 'token_hash'>[] {
    const rows = this.db
      .prepare(
        `SELECT id, name, platform, public_key, last_seen_at, active_surface, revoked_at, created_at
         FROM devices ORDER BY created_at DESC`,
      )
      .all() as unknown as Array<Omit<DeviceRow, 'token_hash'>>;
    return rows;
  }

  revokeDevice(deviceId: string, nowIso = new Date().toISOString()): boolean {
    return withImmediateTx(this.db, () => {
      const res = this.db
        .prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(nowIso, deviceId);
      if (res.changes === 0) return false;

      this.db
        .prepare(
          'UPDATE web_sessions SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL',
        )
        .run(nowIso, deviceId);

      appendEventLog(this.db, {
        eventType: 'device.revoked',
        entityType: 'device',
        entityId: deviceId,
        payload: { device_id: deviceId },
        createdAt: nowIso,
      });

      appendAuditLog(this.db, {
        actor: 'user',
        plane: 'interaction',
        action: 'device.revoked',
        targetRef: deviceId,
        timestamp: nowIso,
      });
      return true;
    });
  }

  authenticateHttp(input: {
    readonly method: string;
    readonly bearerToken?: string | undefined;
    readonly cookieSessionToken?: string | undefined;
    readonly originHeader?: string | undefined;
    readonly hostHeader?: string | undefined;
    readonly allowedOrigins?: readonly string[] | undefined;
    readonly nowMs?: number | undefined;
  }): AuthenticatedSession {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (input.bearerToken) {
      const hash = sha256Hex(input.bearerToken);
      const row = this.db
        .prepare('SELECT id, platform FROM devices WHERE token_hash = ? AND revoked_at IS NULL')
        .get(hash) as { id: string; platform: DevicePlatform } | undefined;
      if (!row) {
        throw new AiloraError('ERR_AUTH_UNAUTHENTICATED', 'Invalid or revoked device token');
      }
      this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(nowIso, row.id);
      return { deviceId: row.id, platform: row.platform, authKind: 'bearer' };
    }

    if (input.cookieSessionToken) {
      if (MUTATING_METHODS.has(input.method.toUpperCase())) {
        this.assertOriginAllowed(input.originHeader, input.hostHeader, input.allowedOrigins);
      }

      const hash = sha256Hex(input.cookieSessionToken);
      const row = this.db
        .prepare(
          `SELECT ws.device_id, ws.expires_at, ws.revoked_at, d.platform, d.revoked_at AS device_revoked_at
           FROM web_sessions ws
           JOIN devices d ON d.id = ws.device_id
           WHERE ws.session_hash = ?`,
        )
        .get(hash) as WebSessionRow | undefined;

      if (
        !row ||
        row.revoked_at !== null ||
        row.device_revoked_at !== null ||
        nowMs >= Date.parse(row.expires_at)
      ) {
        throw new AiloraError('ERR_AUTH_UNAUTHENTICATED', 'Invalid or expired web session');
      }
      this.db
        .prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?')
        .run(nowIso, row.device_id);
      return { deviceId: row.device_id, platform: row.platform, authKind: 'cookie' };
    }

    throw new AiloraError('ERR_AUTH_UNAUTHENTICATED', 'Authentication required');
  }

  mintWsTicket(
    session: AuthenticatedSession,
    nowMs = Date.now(),
  ): { readonly ticket: string; readonly expires_at: string } {
    this.pruneExpiredTickets(nowMs);
    const ticket = randomBytes(24).toString('base64url');
    const ticketHash = sha256Hex(ticket);
    const expiresAtMs = nowMs + WS_TICKET_TTL_MS;
    this.wsTickets.set(ticketHash, {
      deviceId: session.deviceId,
      platform: session.platform,
      expiresAtMs,
    });
    return {
      ticket,
      expires_at: new Date(expiresAtMs).toISOString(),
    };
  }

  authenticateWsUpgrade(input: {
    readonly url: URL;
    readonly bearerToken?: string | undefined;
    readonly cookieSessionToken?: string | undefined;
    readonly originHeader?: string | undefined;
    readonly hostHeader?: string | undefined;
    readonly allowedOrigins?: readonly string[] | undefined;
    readonly nowMs?: number | undefined;
  }): AuthenticatedSession {
    if (input.url.searchParams.has('token')) {
      throw new AiloraError(
        'ERR_AUTH_UNAUTHENTICATED',
        'Raw ?token= query parameter is forbidden; use HttpOnly cookie, Bearer header, or ?ticket=',
      );
    }

    const nowMs = input.nowMs ?? Date.now();
    this.pruneExpiredTickets(nowMs);

    const rawTicket = input.url.searchParams.get('ticket');
    if (rawTicket) {
      const hash = sha256Hex(rawTicket);
      const entry = this.wsTickets.get(hash);
      this.wsTickets.delete(hash);
      if (!entry || nowMs >= entry.expiresAtMs) {
        throw new AiloraError('ERR_AUTH_UNAUTHENTICATED', 'Invalid or expired WebSocket ticket');
      }
      const dev = this.db
        .prepare('SELECT id FROM devices WHERE id = ? AND revoked_at IS NULL')
        .get(entry.deviceId) as { id: string } | undefined;
      if (!dev) {
        throw new AiloraError('ERR_AUTH_UNAUTHENTICATED', 'Device has been revoked');
      }
      return { deviceId: entry.deviceId, platform: entry.platform, authKind: 'ws_ticket' };
    }

    // ADR-0112 (B8): Cookie-authenticated WebSocket upgrades ALWAYS require a valid Origin header
    // (fail closed against Cross-Site WebSocket Hijacking when Origin is omitted).
    if (input.cookieSessionToken) {
      this.assertOriginAllowed(input.originHeader, input.hostHeader, input.allowedOrigins);
    }

    return this.authenticateHttp({
      method: 'GET',
      bearerToken: input.bearerToken,
      cookieSessionToken: input.cookieSessionToken,
      originHeader: input.originHeader,
      hostHeader: input.hostHeader,
      allowedOrigins: input.allowedOrigins,
      nowMs,
    });
  }

  private assertOriginAllowed(
    originHeader: string | undefined,
    hostHeader: string | undefined,
    allowedOrigins?: readonly string[],
  ): void {
    if (!originHeader) {
      throw new AiloraError(
        'ERR_AUTH_ORIGIN_MISMATCH',
        'Origin header required on cookie-authenticated mutating requests',
      );
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(originHeader);
    } catch {
      throw new AiloraError('ERR_AUTH_ORIGIN_MISMATCH', 'Malformed Origin header');
    }

    if (allowedOrigins && allowedOrigins.length > 0) {
      if (allowedOrigins.includes(parsedOrigin.origin)) {
        return;
      }
      // If allowedOrigins are explicitly configured, enforce per-hostname scheme matching
      // so configuring `http://localhost:5173` alongside `https://app.example.com` never
      // permits an `http://app.example.com` downgrade on the same host.
      if (hostHeader && parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()) {
        const sameHostnameSchemes = new Set<string>();
        let anyConfiguredForHostname = false;
        let anyConfiguredHttp = false;
        const originHostname = parsedOrigin.hostname.toLowerCase();
        for (const allowed of allowedOrigins) {
          try {
            const parsedAllowed = new URL(allowed);
            if (parsedAllowed.protocol === 'http:') anyConfiguredHttp = true;
            if (parsedAllowed.hostname.toLowerCase() === originHostname) {
              anyConfiguredForHostname = true;
              sameHostnameSchemes.add(parsedAllowed.protocol);
            }
          } catch {
            // ignore malformed configured origin
          }
        }
        const isLoopbackOrigin =
          originHostname === 'localhost' ||
          originHostname === '127.0.0.1' ||
          originHostname === '[::1]' ||
          originHostname === '::1';
        if (anyConfiguredForHostname) {
          if (sameHostnameSchemes.has(parsedOrigin.protocol)) {
            return;
          }
        } else if (isLoopbackOrigin && parsedOrigin.protocol === 'http:' && anyConfiguredHttp) {
          return;
        }
      }
      throw new AiloraError(
        'ERR_AUTH_ORIGIN_MISMATCH',
        `Origin "${parsedOrigin.origin}" does not match allowed origin`,
      );
    }
    if (
      (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') &&
      hostHeader &&
      parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()
    ) {
      return;
    }
    throw new AiloraError(
      'ERR_AUTH_ORIGIN_MISMATCH',
      `Origin "${parsedOrigin.origin}" does not match server host`,
    );
  }

  private pruneExpiredIpFailures(nowMs: number): void {
    for (const [key, timestamps] of this.ipFailures.entries()) {
      const fresh = timestamps.filter((ts) => nowMs - ts < RATE_WINDOW_MS);
      if (fresh.length === 0) {
        this.ipFailures.delete(key);
      } else {
        this.ipFailures.set(key, fresh);
      }
    }
    const MAX_IP_FAILURE_KEYS = 2048;
    while (this.ipFailures.size > MAX_IP_FAILURE_KEYS) {
      const oldest = this.ipFailures.keys().next().value;
      if (oldest === undefined) break;
      this.ipFailures.delete(oldest);
    }
  }

  private recordIpFailure(inviteId: string, clientIp: string, nowMs: number): void {
    this.pruneExpiredIpFailures(nowMs);
    const rateKey = `${inviteId}:${clientIp}`;
    const recent = (this.ipFailures.get(rateKey) ?? []).filter((ts) => nowMs - ts < RATE_WINDOW_MS);
    recent.push(nowMs);
    this.ipFailures.set(rateKey, recent);
    const inviteKey = `${inviteId}:*`;
    const inviteRecent = (this.ipFailures.get(inviteKey) ?? []).filter(
      (ts) => nowMs - ts < RATE_WINDOW_MS,
    );
    inviteRecent.push(nowMs);
    this.ipFailures.set(inviteKey, inviteRecent);
  }

  private pruneExpiredTickets(nowMs: number): void {
    for (const [key, val] of this.wsTickets.entries()) {
      if (nowMs >= val.expiresAtMs) {
        this.wsTickets.delete(key);
      }
    }
  }
}

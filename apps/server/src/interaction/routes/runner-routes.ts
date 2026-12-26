import type { Hono } from 'hono';
import {
  AiloraError,
  AgentProfileCardSchema,
  HostExternalAgentsResponseSchema,
  RUNNER_PROTOCOL_VERSION,
  RunnerDevicePublicSchema,
  RunnerPairingCodeCreatedSchema,
  RunnerPairingCodeCreateSchema,
  RunnerPairingRedeemRequestSchema,
  RunnerPairingRedeemResponseSchema,
  type AgentProfileCard,
  type RunnerDevicePublic,
} from '@ailora/protocol';
import { createCachedHostAgentDetector } from '../../orchestrator/host-agent-detect.js';
import {
  appendAuditLog,
  authenticateRunnerToken,
  createRunnerPairingCode,
  getRunnerDeviceById,
  listRunnerDevices,
  redeemRunnerPairingCode,
  revokeRunnerDevice,
  updateRunnerDevicePresence,
} from '../../db/index.js';
import type { RunnerConnectionSink } from '../../orchestrator/runner-registry.js';
import {
  getBearerToken,
  parseJsonRequest,
  type HonoEnv,
  type InteractionRouteDeps,
} from './shared.js';

type UpgradeWsFn = (
  createEvents: (c: {
    get(key: 'runnerDeviceId'): string;
    req: { header(name: string): string | undefined };
  }) => {
    onOpen?: (evt: unknown, ws: RunnerWsLike) => void;
    onMessage?: (evt: { data: unknown }, ws: RunnerWsLike) => void;
    onClose?: (evt: unknown, ws: RunnerWsLike) => void;
    onError?: (evt: unknown, ws: RunnerWsLike) => void;
  },
) => unknown;

interface RunnerWsLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readyState?: number;
}

function requireRunnerEnabled(deps: InteractionRouteDeps): void {
  if (deps.runnerEnabled !== true) {
    throw new AiloraError(
      'ERR_RUNNER_DISABLED',
      'External runner support is disabled (set AILORA_RUNNER_ENABLED=true to enable)',
      { httpStatus: 503, retryable: false },
    );
  }
}

/**
 * Public one-time pairing redemption. Registered before the authenticated `/api/*` middleware
 * because the runner has no main-app session yet; the high-entropy one-time code is the
 * credential and is atomically consumed in `BEGIN IMMEDIATE` (single use, short TTL).
 */
export function registerPublicRunnerRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  // Rate limiting is keyed by a fixed in-process key; caller-supplied X-Forwarded-For is
  // never trusted (a client could rotate it to bypass the limit). Entries are pruned by TTL
  // and the map is capped to prevent unbounded memory growth.
  const attemptsByKey = new Map<string, { timestamps: number[]; lastSeenMs: number }>();
  const MAX_ATTEMPTS = 12;
  const WINDOW_MS = 15 * 60 * 1000;
  const MAX_TRACKED_KEYS = 1024;
  const pruneAttempts = (now: number): void => {
    for (const [key, bucket] of attemptsByKey) {
      const recent = bucket.timestamps.filter((ts) => now - ts < WINDOW_MS);
      if (recent.length === 0) attemptsByKey.delete(key);
      else bucket.timestamps = recent;
    }
    if (attemptsByKey.size > MAX_TRACKED_KEYS) {
      const oldest = [...attemptsByKey.entries()].sort(
        (a, b) => a[1].lastSeenMs - b[1].lastSeenMs,
      )[0];
      if (oldest) attemptsByKey.delete(oldest[0]);
    }
  };

  app.post('/api/runner/pairing/redeem', async (c) => {
    requireRunnerEnabled(deps);
    const limiterKey = 'in-process-pairing-redeem';
    const now = Date.now();
    pruneAttempts(now);
    const bucket = attemptsByKey.get(limiterKey) ?? { timestamps: [], lastSeenMs: now };
    if (bucket.timestamps.length >= MAX_ATTEMPTS) {
      throw new AiloraError('ERR_RATE_LIMITED', 'Too many runner pairing attempts', {
        httpStatus: 429,
        retryable: false,
      });
    }
    bucket.timestamps.push(now);
    bucket.lastSeenMs = now;
    attemptsByKey.set(limiterKey, bucket);
    const body = await parseJsonRequest(c, RunnerPairingRedeemRequestSchema);
    if (body.profiles.some((profile) => profile.runtime_kind !== 'acp')) {
      throw new AiloraError('ERR_VALIDATION', 'Runner devices may only advertise ACP profiles');
    }
    const redeemed = redeemRunnerPairingCode(deps.db, {
      pairingCode: body.pairing_code,
      displayName: body.display_name,
      profiles: body.profiles.map((profile) => ({
        id: profile.id,
        display_name: profile.display_name,
        runtime_kind: 'acp' as const,
        capabilities: profile.capabilities,
        tool_families: profile.tool_families,
        workspace_requirements: profile.workspace_requirements,
        online: profile.online,
        local_only: true,
        allowed_workspaces: profile.allowed_workspaces,
        ...(profile.default_workspace !== undefined
          ? { default_workspace: profile.default_workspace }
          : {}),
        ...(profile.version !== undefined ? { version: profile.version } : {}),
        ...(profile.health !== undefined ? { health: profile.health } : {}),
      })),
      allowedWorkspaces: body.allowed_workspaces,
      capabilities: body.capabilities,
    });
    appendAuditLog(deps.db, {
      actor: 'runner:pairing',
      plane: 'interaction',
      action: 'runner.paired',
      targetRef: redeemed.deviceId,
      metadata: {
        device_id: redeemed.deviceId,
        display_name: body.display_name.slice(0, 200),
        profile_count: body.profiles.length,
        workspace_count: body.allowed_workspaces.length,
      },
      timestamp: redeemed.pairedAt,
    });
    const response = RunnerPairingRedeemResponseSchema.parse({
      device_id: redeemed.deviceId,
      device_token: redeemed.deviceToken,
      paired_at: redeemed.pairedAt,
      server_protocol_version: RUNNER_PROTOCOL_VERSION,
    });
    c.header('cache-control', 'no-store');
    return c.json(response, 201);
  });
}

export function registerRunnerRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.post('/api/runner/pairing-codes', async (c) => {
    requireRunnerEnabled(deps);
    const body = await parseJsonRequest(c, RunnerPairingCodeCreateSchema);
    const session = c.get('session');
    const created = createRunnerPairingCode(deps.db, {
      createdByDeviceId: session?.deviceId ?? null,
      ...(body.ttl_seconds !== undefined ? { ttlSeconds: body.ttl_seconds } : {}),
    });
    appendAuditLog(deps.db, {
      actor: session?.deviceId ?? 'user',
      plane: 'interaction',
      action: 'runner.pairing_code.created',
      targetRef: 'runner_pairing_codes',
      metadata: {
        created_by_device_id: session?.deviceId ?? null,
        expires_at: created.expires_at,
      },
      timestamp: created.created_at,
    });
    c.header('cache-control', 'no-store');
    return c.json(
      RunnerPairingCodeCreatedSchema.parse({
        pairing_code: created.pairing_code,
        expires_at: created.expires_at,
        created_at: created.created_at,
      }),
      201,
    );
  });

  const defaultDetectHostAgents = createCachedHostAgentDetector();

  app.get('/api/runner/host-agents', async (c) => {
    requireRunnerEnabled(deps);
    const forceRefresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    const detector = deps.detectHostAgents ?? defaultDetectHostAgents;
    const result = await detector({ forceRefresh });
    c.header('cache-control', 'no-store');
    return c.json(HostExternalAgentsResponseSchema.parse(result));
  });

  app.get('/api/runner/devices', async (c) => {
    const registry = deps.runnerRegistry;
    const online = new Set(registry ? registry.onlineDeviceIds() : []);
    const items: RunnerDevicePublic[] = listRunnerDevices(deps.db).map((device) =>
      RunnerDevicePublicSchema.parse({
        ...device,
        online: online.has(device.id),
      }),
    );
    const acpProfiles: AgentProfileCard[] = [];
    for (const device of items) {
      if (device.revoked_at) continue;
      for (const profile of device.profiles) {
        if (profile.runtime_kind !== 'acp') continue;
        acpProfiles.push(
          AgentProfileCardSchema.parse({
            ...profile,
            runner_device_id: device.id,
            runner_device_name: device.display_name,
            online: device.online && profile.online,
            health: device.online ? (profile.health ?? 'online') : 'offline',
            allowed_workspaces: device.allowed_workspaces,
          }),
        );
      }
    }
    const a2aProfiles: AgentProfileCard[] = [];
    if (deps.runtimeProfiles) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const allProfiles = await Promise.race([
          Promise.resolve(deps.runtimeProfiles()),
          new Promise<readonly AgentProfileCard[]>((resolveTimeout) => {
            timer = setTimeout(() => resolveTimeout([]), 2500);
            timer.unref?.();
          }),
        ]);
        for (const profile of allProfiles) {
          if (profile.runtime_kind !== 'a2a') continue;
          a2aProfiles.push(AgentProfileCardSchema.parse(profile));
        }
      } catch {
        // Unreachable A2A endpoints simply contribute no profiles.
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    c.header('cache-control', 'no-store');
    return c.json({
      runner_enabled: deps.runnerEnabled === true,
      protocol_version: RUNNER_PROTOCOL_VERSION,
      public_origin: deps.publicOrigin ?? deps.bundleMainOrigin ?? null,
      allow_insecure_loopback: deps.allowInsecureLoopback === true,
      items,
      external_profiles: [...acpProfiles, ...a2aProfiles],
    });
  });

  app.delete('/api/runner/devices/:id', (c) => {
    requireRunnerEnabled(deps);
    const id = c.req.param('id');
    const existing = getRunnerDeviceById(deps.db, id);
    if (!existing) {
      throw new AiloraError('ERR_NOT_FOUND', `Runner device "${id}" not found`);
    }
    const revoked = revokeRunnerDevice(deps.db, id);
    const registry = deps.runnerRegistry;
    registry?.revokeDevice(id);
    if (revoked) {
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'runner.device.revoked',
        targetRef: id,
        metadata: { device_id: id, display_name: existing.display_name },
        timestamp: new Date().toISOString(),
      });
    }
    try {
      deps.wsHub.flushPendingEvents();
    } catch {
      // best effort
    }
    return c.json({ ok: true, revoked });
  });
}

export function registerRunnerWebSocketRoutes(
  app: Hono<HonoEnv>,
  deps: InteractionRouteDeps,
  upgradeWebSocket: UpgradeWsFn,
): void {
  app.use('/ws/runner', async (c, next) => {
    if (deps.runnerEnabled !== true || !deps.runnerRegistry) {
      throw new AiloraError('ERR_RUNNER_DISABLED', 'External runner support is disabled', {
        httpStatus: 503,
        retryable: false,
      });
    }
    const token = getBearerToken(c.req.header('authorization'));
    if (!token) {
      throw new AiloraError('ERR_AUTH_UNAUTHENTICATED', 'Runner bearer token required', {
        httpStatus: 401,
      });
    }
    const device = authenticateRunnerToken(deps.db, token);
    if (!device) {
      throw new AiloraError('ERR_AUTH_UNAUTHENTICATED', 'Invalid or revoked runner token', {
        httpStatus: 401,
      });
    }
    c.set('runnerDeviceId', device.id);
    updateRunnerDevicePresence(deps.db, {
      deviceId: device.id,
      nowIso: new Date().toISOString(),
    });
    await next();
  });

  app.get(
    '/ws/runner',
    upgradeWebSocket((c) => {
      const deviceId = c.get('runnerDeviceId');
      const registry = deps.runnerRegistry;
      let handle: { handleMessage(raw: string): void; detach(): void } | null = null;
      return {
        onOpen(_evt, ws) {
          if (!registry || !deviceId) {
            ws.close(4401, 'unauthorized');
            return;
          }
          try {
            const sink: RunnerConnectionSink = {
              send(data: string) {
                ws.send(data);
              },
              close(code?: number, reason?: string) {
                ws.close(code ?? 1000, reason ?? '');
              },
            };
            handle = registry.attachConnection(deviceId, sink);
            deps.logger?.info({ device_id: deviceId }, 'runner.connected');
          } catch {
            ws.close(4403, 'forbidden');
          }
        },
        onMessage(evt, ws) {
          if (!handle) return;
          const raw = typeof evt.data === 'string' ? evt.data : String(evt.data);
          handle.handleMessage(raw);
          // A revoked device may be closed synchronously by the registry; ws close hooks
          // still fire and detach below.
          if (ws.readyState === 3) handle.detach();
        },
        onClose() {
          if (handle) {
            handle.detach();
            deps.logger?.info({ device_id: deviceId }, 'runner.disconnected');
            handle = null;
          }
        },
        onError() {
          if (handle) {
            handle.detach();
            handle = null;
          }
        },
      };
    }) as never,
  );
}

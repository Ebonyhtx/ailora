import type { Hono } from 'hono';
import {
  AiloraError,
  DEFAULT_VOICE_CONFIG,
  VOICE_DASHSCOPE_CRED_HANDLE,
  VOICE_MAX_PCM_FRAME_BYTES,
  VOICE_VOLCENGINE_CRED_HANDLE,
  VoiceConfigPatchSchema,
  VoiceConfigSchema,
  VoiceDownloadRequestSchema,
  VoiceWsClientFrameSchema,
  type VoiceConfig,
  type VoiceConfigPatch,
  type VoiceDownloadRequest,
  type VoiceErrorCode,
  type VoiceStatusPayload,
  type VoiceWsServerFrame,
} from '@ailora/protocol';
import { SYSTEM_META_KEYS, readSystemMeta, writeSystemMeta } from '../../config/system-meta.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../../db/index.js';
import {
  getBearerToken,
  parseJsonRequest,
  readSessionCookieToken,
  type HonoEnv,
  type InteractionRouteDeps,
} from './shared.js';

export interface VoiceSessionBridge {
  readonly sessionId: string;
  pushPcm16(chunk: Buffer): void;
  stop(): void;
  cancel(): void;
}

/**
 * Minimal voice service interface consumed by `server-interaction` (ADR-0095).
 * Structurally satisfied by `VoiceService` in `server-capabilities` and wired in `main.ts`
 * so `server-interaction` never imports `server-capabilities`.
 */
export interface VoiceInteractionService {
  getStatus(): VoiceStatusPayload;
  getStatusAsync(): Promise<VoiceStatusPayload>;
  updateConfig(patch: VoiceConfigPatch): VoiceConfig;
  startDownload(req: VoiceDownloadRequest): {
    readonly started: boolean;
    readonly alreadyRunning: boolean;
    readonly status: VoiceStatusPayload;
  };
  cancelDownload(): { readonly cancelled: boolean; readonly status: VoiceStatusPayload };
  unload(): Promise<{ readonly unloaded: boolean; readonly status: VoiceStatusPayload }>;
  openDictationSession(input: {
    readonly sessionId: string;
    readonly lang?: string | undefined;
    readonly threadId?: string | undefined;
    readonly hotwords?: readonly string[] | undefined;
    readonly sendFrame: (frame: VoiceWsServerFrame) => void;
  }): Promise<VoiceSessionBridge>;
  shutdown(): Promise<void>;
}

interface VoiceWsLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState?: number;
}

type UpgradeVoiceWsFn = (
  createEvents: (c: {
    get(key: 'session'): { readonly deviceId: string };
    req: { header(name: string): string | undefined };
  }) => {
    onOpen?: (evt: unknown, ws: VoiceWsLike) => void;
    onMessage?: (evt: { data: unknown }, ws: VoiceWsLike) => void;
    onClose?: (evt: unknown, ws: VoiceWsLike) => void;
    onError?: (evt: unknown, ws: VoiceWsLike) => void;
  },
) => unknown;

function readPersistedVoiceConfig(deps: InteractionRouteDeps): VoiceConfig {
  const raw = readSystemMeta(deps.db, SYSTEM_META_KEYS.voiceConfig);
  if (!raw) return { ...DEFAULT_VOICE_CONFIG };
  try {
    return VoiceConfigSchema.parse(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_VOICE_CONFIG };
  }
}

function sanitizeUnattachedVoiceConfig(config: VoiceConfig): VoiceConfig {
  const volc = config.cloud_volcengine;
  const dash = config.cloud_dashscope;
  const cleanVolc = volc
    ? {
        ...(volc.app_id !== undefined ? { app_id: volc.app_id } : {}),
        ...(volc.resource_id !== undefined ? { resource_id: volc.resource_id } : {}),
        ...(volc.cluster !== undefined ? { cluster: volc.cluster } : {}),
      }
    : undefined;
  const cleanDash = dash
    ? {
        ...(dash.model !== undefined ? { model: dash.model } : {}),
        ...(dash.workspace_id !== undefined ? { workspace_id: dash.workspace_id } : {}),
      }
    : undefined;
  return {
    enabled: config.enabled,
    provider: config.provider,
    mirror: config.mirror,
    idle_unload_minutes: config.idle_unload_minutes,
    post_correction_enabled: config.post_correction_enabled,
    use_builtin_hotwords: config.use_builtin_hotwords,
    auto_context_hotwords: config.auto_context_hotwords,
    hotwords: [...config.hotwords],
    input_mode: config.input_mode,
    ...(cleanVolc && Object.keys(cleanVolc).length > 0 ? { cloud_volcengine: cleanVolc } : {}),
    ...(cleanDash && Object.keys(cleanDash).length > 0 ? { cloud_dashscope: cleanDash } : {}),
  };
}

function unattachedVoiceStatus(deps: InteractionRouteDeps): VoiceStatusPayload {
  const config = readPersistedVoiceConfig(deps);
  return {
    state: config.enabled ? 'runtime_missing' : 'disabled',
    sidecar_alive: false,
    models_loaded: false,
    active_sessions: 0,
    max_sessions: 2,
    python_available: false,
    sherpa_available: false,
    custom_sidecar_configured: false,
    detail: config.enabled ? 'Local voice service is not attached on this host.' : null,
    config: sanitizeUnattachedVoiceConfig(config),
    models: [],
    download: {
      active: false,
      bundle_id: null,
      mirror: null,
      percent: 0,
      bytes_downloaded: 0,
      bytes_total: null,
      error: null,
    },
    cloud: {
      volcengine_asr: {
        configured: false,
        app_id: config.cloud_volcengine?.app_id ?? null,
        resource_id: config.cloud_volcengine?.resource_id ?? 'volc.seedasr.sauc.duration',
      },
      dashscope_asr: {
        configured: false,
        model: config.cloud_dashscope?.model ?? 'qwen3-asr-flash-realtime',
        workspace_id: config.cloud_dashscope?.workspace_id ?? null,
      },
    },
  };
}

function toPcmBuffer(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function extractVoiceErrorCode(err: unknown): VoiceErrorCode {
  if (err instanceof AiloraError && err.details && typeof err.details['voice_code'] === 'string') {
    const code = err.details['voice_code'];
    if (
      code === 'VOICE_DISABLED' ||
      code === 'VOICE_RUNTIME_MISSING' ||
      code === 'VOICE_MODELS_MISSING' ||
      code === 'VOICE_BUSY' ||
      code === 'VOICE_INVALID_FRAME' ||
      code === 'VOICE_FRAME_TOO_LARGE' ||
      code === 'VOICE_DURATION_LIMIT' ||
      code === 'VOICE_SIDECAR_ERROR' ||
      code === 'VOICE_CLOUD_NOT_CONFIGURED' ||
      code === 'VOICE_CLOUD_AUTH_FAILED' ||
      code === 'VOICE_CLOUD_UNAVAILABLE'
    ) {
      return code;
    }
  }
  return 'VOICE_SIDECAR_ERROR';
}

function isNonRecoverableVoiceStartupError(code: VoiceErrorCode): boolean {
  return (
    code === 'VOICE_DISABLED' ||
    code === 'VOICE_CLOUD_NOT_CONFIGURED' ||
    code === 'VOICE_CLOUD_AUTH_FAILED' ||
    code === 'VOICE_RUNTIME_MISSING' ||
    code === 'VOICE_MODELS_MISSING'
  );
}

export function registerVoiceRoutes(
  app: Hono<HonoEnv>,
  deps: InteractionRouteDeps,
  upgradeWebSocket: UpgradeVoiceWsFn,
): void {
  const actorOf = (c: { get(key: 'session'): { readonly deviceId: string } }) =>
    c.get('session').deviceId;

  app.get('/api/voice/status', async (c) => {
    const status = deps.voiceService
      ? await deps.voiceService.getStatusAsync()
      : unattachedVoiceStatus(deps);
    return c.json(status);
  });

  app.patch('/api/voice/config', async (c) => {
    const patch = await parseJsonRequest(c, VoiceConfigPatchSchema);
    const actor = actorOf(c);
    const nowIso = new Date().toISOString();
    let config: VoiceConfig;
    if (deps.voiceService) {
      config = deps.voiceService.updateConfig(patch);
    } else {
      if (
        patch.cloud_volcengine?.access_token?.trim() ||
        patch.cloud_dashscope?.api_key?.trim() ||
        patch.cloud_volcengine?.clear_secret ||
        patch.cloud_dashscope?.clear_secret
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Voice service with Vault is required to manage cloud ASR credentials',
        );
      }
      const prev = readPersistedVoiceConfig(deps);
      let nextVolc = prev.cloud_volcengine ? { ...prev.cloud_volcengine } : undefined;
      if (patch.cloud_volcengine) {
        const vp = patch.cloud_volcengine;
        const working: Record<string, string> = {};
        if (prev.cloud_volcengine?.app_id) working['app_id'] = prev.cloud_volcengine.app_id;
        if (prev.cloud_volcengine?.access_token_cred === VOICE_VOLCENGINE_CRED_HANDLE) {
          working['access_token_cred'] = VOICE_VOLCENGINE_CRED_HANDLE;
        }
        if (prev.cloud_volcengine?.resource_id) {
          working['resource_id'] = prev.cloud_volcengine.resource_id;
        }
        if (prev.cloud_volcengine?.cluster) working['cluster'] = prev.cloud_volcengine.cluster;

        if (vp.app_id !== undefined) {
          const trimmed = vp.app_id.trim();
          if (trimmed) working['app_id'] = trimmed;
          else delete working['app_id'];
        }
        if (vp.resource_id !== undefined) {
          const trimmed = vp.resource_id.trim();
          if (trimmed) working['resource_id'] = trimmed;
          else delete working['resource_id'];
        }
        if (vp.cluster !== undefined) {
          const trimmed = vp.cluster.trim();
          if (trimmed) working['cluster'] = trimmed;
          else delete working['cluster'];
        }
        nextVolc =
          Object.keys(working).length > 0
            ? (working as VoiceConfig['cloud_volcengine'])
            : undefined;
      }

      let nextDash = prev.cloud_dashscope ? { ...prev.cloud_dashscope } : undefined;
      if (patch.cloud_dashscope) {
        const dp = patch.cloud_dashscope;
        const working: Record<string, string> = {};
        if (prev.cloud_dashscope?.api_key_cred === VOICE_DASHSCOPE_CRED_HANDLE) {
          working['api_key_cred'] = VOICE_DASHSCOPE_CRED_HANDLE;
        }
        if (prev.cloud_dashscope?.model) working['model'] = prev.cloud_dashscope.model;
        if (prev.cloud_dashscope?.workspace_id) {
          working['workspace_id'] = prev.cloud_dashscope.workspace_id;
        }

        if (dp.model !== undefined) working['model'] = dp.model;
        if (dp.workspace_id !== undefined) {
          const trimmed = dp.workspace_id.trim();
          if (trimmed) working['workspace_id'] = trimmed;
          else delete working['workspace_id'];
        }
        nextDash =
          Object.keys(working).length > 0 ? (working as VoiceConfig['cloud_dashscope']) : undefined;
      }
      const persisted = VoiceConfigSchema.parse({
        enabled: patch.enabled ?? prev.enabled,
        provider: patch.provider ?? prev.provider,
        mirror: patch.mirror ?? prev.mirror,
        idle_unload_minutes: patch.idle_unload_minutes ?? prev.idle_unload_minutes,
        post_correction_enabled: patch.post_correction_enabled ?? prev.post_correction_enabled,
        use_builtin_hotwords: patch.use_builtin_hotwords ?? prev.use_builtin_hotwords,
        auto_context_hotwords: patch.auto_context_hotwords ?? prev.auto_context_hotwords,
        hotwords:
          patch.hotwords !== undefined
            ? [...new Set(patch.hotwords.map((w) => w.trim()).filter(Boolean))]
            : prev.hotwords,
        input_mode: patch.input_mode ?? prev.input_mode,
        ...(nextVolc && Object.keys(nextVolc).length > 0 ? { cloud_volcengine: nextVolc } : {}),
        ...(nextDash && Object.keys(nextDash).length > 0 ? { cloud_dashscope: nextDash } : {}),
      });
      writeSystemMeta(deps.db, SYSTEM_META_KEYS.voiceConfig, JSON.stringify(persisted), nowIso);
      config = sanitizeUnattachedVoiceConfig(persisted);
    }
    withImmediateTx(deps.db, () => {
      appendAuditLog(deps.db, {
        actor,
        plane: 'interaction',
        action: 'voice.config_updated',
        targetRef: 'voice_config',
        metadata: {
          enabled: config.enabled,
          provider: config.provider,
          mirror: config.mirror,
          idle_unload_minutes: config.idle_unload_minutes,
          post_correction_enabled: config.post_correction_enabled,
          use_builtin_hotwords: config.use_builtin_hotwords,
          auto_context_hotwords: config.auto_context_hotwords,
          hotword_count: config.hotwords.length,
          input_mode: config.input_mode,
        },
        timestamp: nowIso,
      });
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'settings',
        entityId: 'voice',
        payload: { section: 'voice' },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    const status = deps.voiceService ? deps.voiceService.getStatus() : unattachedVoiceStatus(deps);
    return c.json({ ok: true, config, status });
  });

  app.post('/api/voice/download', async (c) => {
    if (!deps.voiceService) {
      throw new AiloraError('ERR_VALIDATION', 'Local voice service is not attached on this host');
    }
    const body = await parseJsonRequest(c, VoiceDownloadRequestSchema);
    const actor = actorOf(c);
    const result = deps.voiceService.startDownload(body);
    withImmediateTx(deps.db, () => {
      appendAuditLog(deps.db, {
        actor,
        plane: 'interaction',
        action: 'voice.download_started',
        targetRef: 'voice_models',
        metadata: {
          mirror: body.mirror ?? result.status.config.mirror,
          started: result.started,
          already_running: result.alreadyRunning,
        },
      });
    });
    return c.json(
      {
        ok: true,
        started: result.started,
        already_running: result.alreadyRunning,
        status: result.status,
      },
      result.started ? 202 : 200,
    );
  });

  app.delete('/api/voice/download', (c) => {
    if (!deps.voiceService) {
      return c.json({ ok: true, cancelled: false, status: unattachedVoiceStatus(deps) });
    }
    const actor = actorOf(c);
    const result = deps.voiceService.cancelDownload();
    withImmediateTx(deps.db, () => {
      appendAuditLog(deps.db, {
        actor,
        plane: 'interaction',
        action: 'voice.download_cancelled',
        targetRef: 'voice_models',
        metadata: { cancelled: result.cancelled },
      });
    });
    return c.json({ ok: true, cancelled: result.cancelled, status: result.status });
  });

  app.post('/api/voice/unload', async (c) => {
    if (!deps.voiceService) {
      return c.json({ ok: true, unloaded: false, status: unattachedVoiceStatus(deps) });
    }
    const actor = actorOf(c);
    const result = await deps.voiceService.unload();
    withImmediateTx(deps.db, () => {
      appendAuditLog(deps.db, {
        actor,
        plane: 'interaction',
        action: 'voice.sidecar_unloaded',
        targetRef: 'voice_sidecar',
        metadata: { unloaded: result.unloaded },
      });
    });
    return c.json({ ok: true, unloaded: result.unloaded, status: result.status });
  });

  // Pre-upgrade WebSocket authentication & Origin CSRF validation (identical to /ws; rejects ?token=).
  app.use('/ws/voice', async (c, next) => {
    const reqUrl = new URL(c.req.url, 'http://localhost');
    const session = deps.auth.authenticateWsUpgrade({
      url: reqUrl,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: readSessionCookieToken(c, deps.secureCookies),
      originHeader: c.req.header('origin'),
      hostHeader: c.req.header('host'),
      allowedOrigins: deps.allowedOrigins,
    });
    c.set('session', session);
    await next();
  });

  // Streaming PCM local voice recognition WebSocket (/ws/voice)
  app.get(
    '/ws/voice',
    upgradeWebSocket(() => {
      let activeSession: VoiceSessionBridge | null = null;
      let openingSessionId: string | null = null;
      let openSeq = 0;
      let socketClosed = false;
      let pendingStopAfterOpen = false;
      let pendingCancelAfterOpen = false;
      const preOpenAudioQueue: Buffer[] = [];
      const MAX_PREOPEN_CHUNKS = 16;
      const VOICE_AUDIO_INACTIVITY_MS = 90_000;
      const VOICE_MAX_SESSION_DURATION_MS = 10 * 60 * 1000;
      const VOICE_TIMEOUT_FORCE_CANCEL_MS = 3_000;
      let audioInactivityTimer: ReturnType<typeof setTimeout> | null = null;
      let sessionWallTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutEscalationTimer: ReturnType<typeof setTimeout> | null = null;

      const clearSessionTimers = () => {
        if (audioInactivityTimer) {
          clearTimeout(audioInactivityTimer);
          audioInactivityTimer = null;
        }
        if (sessionWallTimer) {
          clearTimeout(sessionWallTimer);
          sessionWallTimer = null;
        }
        if (timeoutEscalationTimer) {
          clearTimeout(timeoutEscalationTimer);
          timeoutEscalationTimer = null;
        }
      };

      const sendFrame = (ws: VoiceWsLike, frame: VoiceWsServerFrame) => {
        if (
          frame.kind === 'voice.ended' &&
          activeSession &&
          frame.session_id === activeSession.sessionId
        ) {
          clearSessionTimers();
          activeSession = null;
        }
        if (socketClosed) return;
        try {
          ws.send(JSON.stringify(frame));
        } catch {
          // socket closing
        }
      };

      const stopSessionOnTimeout = (ws: VoiceWsLike, reason: 'idle' | 'timeout') => {
        clearSessionTimers();
        const sessionToStop = activeSession;
        if (sessionToStop) {
          const stoppingId = sessionToStop.sessionId;
          try {
            sessionToStop.stop();
          } catch {
            // fall through to forced cancel escalation
          }
          // Keep activeSession tracked until voice.ended arrives so onClose/cancel can still
          // abort queued Pass-3 LLM calls, and escalate to cancel() if sidecar is hung.
          timeoutEscalationTimer = setTimeout(() => {
            timeoutEscalationTimer = null;
            if (activeSession !== sessionToStop) return;
            activeSession = null;
            openSeq += 1;
            try {
              sessionToStop.cancel();
            } catch {
              // ignore
            }
            sendFrame(ws, { kind: 'voice.ended', session_id: stoppingId, reason });
          }, VOICE_TIMEOUT_FORCE_CANCEL_MS);
          timeoutEscalationTimer.unref?.();
        } else if (openingSessionId) {
          const id = openingSessionId;
          openingSessionId = null;
          pendingCancelAfterOpen = true;
          openSeq += 1;
          sendFrame(ws, { kind: 'voice.ended', session_id: id, reason });
        }
      };

      const touchAudioActivity = (ws: VoiceWsLike) => {
        if (audioInactivityTimer) clearTimeout(audioInactivityTimer);
        audioInactivityTimer = setTimeout(() => {
          stopSessionOnTimeout(ws, 'idle');
        }, VOICE_AUDIO_INACTIVITY_MS);
        audioInactivityTimer.unref?.();
      };

      const armSessionWallClock = (ws: VoiceWsLike) => {
        clearSessionTimers();
        touchAudioActivity(ws);
        sessionWallTimer = setTimeout(() => {
          stopSessionOnTimeout(ws, 'timeout');
        }, VOICE_MAX_SESSION_DURATION_MS);
        sessionWallTimer.unref?.();
      };

      const cleanupActive = () => {
        socketClosed = true;
        clearSessionTimers();
        openSeq += 1;
        openingSessionId = null;
        preOpenAudioQueue.length = 0;
        pendingCancelAfterOpen = true;
        if (activeSession) {
          try {
            activeSession.cancel();
          } catch {
            // ignore
          }
          activeSession = null;
        }
      };

      return {
        onMessage(evt, ws) {
          if (socketClosed) return;
          if (typeof evt.data === 'string') {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(evt.data);
            } catch {
              sendFrame(ws, {
                kind: 'voice.error',
                code: 'VOICE_INVALID_FRAME',
                message: 'Malformed JSON control frame',
                recoverable: true,
              });
              return;
            }
            const parsed = VoiceWsClientFrameSchema.safeParse(parsedJson);
            if (!parsed.success) {
              sendFrame(ws, {
                kind: 'voice.error',
                code: 'VOICE_INVALID_FRAME',
                message: 'Invalid voice control frame payload',
                recoverable: true,
              });
              return;
            }
            const msg = parsed.data;
            if (msg.type === 'ping') {
              sendFrame(ws, { kind: 'voice.pong', ts: msg.ts ?? Date.now() });
              return;
            }
            if (msg.type === 'start') {
              if (!deps.voiceService) {
                sendFrame(ws, {
                  kind: 'voice.error',
                  session_id: msg.session_id,
                  code: 'VOICE_RUNTIME_MISSING',
                  message: 'Local voice service is not attached on this host',
                  recoverable: false,
                });
                return;
              }
              if (activeSession) {
                const previous = activeSession;
                activeSession = null;
                previous.cancel();
              }
              const mySeq = ++openSeq;
              openingSessionId = msg.session_id;
              pendingStopAfterOpen = false;
              pendingCancelAfterOpen = false;
              preOpenAudioQueue.length = 0;
              armSessionWallClock(ws);
              void deps.voiceService
                .openDictationSession({
                  sessionId: msg.session_id,
                  lang: msg.lang,
                  threadId: msg.thread_id,
                  hotwords: msg.hotwords,
                  sendFrame: (frame) => {
                    if (mySeq !== openSeq) return;
                    sendFrame(ws, frame);
                  },
                })
                .then((bridge) => {
                  if (
                    socketClosed ||
                    pendingCancelAfterOpen ||
                    mySeq !== openSeq ||
                    openingSessionId !== msg.session_id
                  ) {
                    bridge.cancel();
                    return;
                  }
                  activeSession = bridge;
                  openingSessionId = null;
                  for (const chunk of preOpenAudioQueue.splice(0)) {
                    bridge.pushPcm16(chunk);
                  }
                  if (pendingStopAfterOpen) {
                    pendingStopAfterOpen = false;
                    bridge.stop();
                  }
                })
                .catch((err) => {
                  if (mySeq !== openSeq) return;
                  clearSessionTimers();
                  if (openingSessionId === msg.session_id) {
                    openingSessionId = null;
                  }
                  preOpenAudioQueue.length = 0;
                  const code = extractVoiceErrorCode(err);
                  sendFrame(ws, {
                    kind: 'voice.error',
                    session_id: msg.session_id,
                    code,
                    message: err instanceof Error ? err.message : 'Failed to start voice session',
                    recoverable: !isNonRecoverableVoiceStartupError(code),
                  });
                });
              return;
            }
            if (msg.type === 'stop') {
              clearSessionTimers();
              if (activeSession && activeSession.sessionId === msg.session_id) {
                activeSession.stop();
              } else if (openingSessionId === msg.session_id) {
                pendingStopAfterOpen = true;
              }
              return;
            }
            if (msg.type === 'cancel') {
              clearSessionTimers();
              if (activeSession && activeSession.sessionId === msg.session_id) {
                const toCancel = activeSession;
                activeSession = null;
                toCancel.cancel();
                openSeq += 1;
              } else if (openingSessionId === msg.session_id) {
                pendingCancelAfterOpen = true;
                openingSessionId = null;
                openSeq += 1;
                preOpenAudioQueue.length = 0;
                sendFrame(ws, {
                  kind: 'voice.ended',
                  session_id: msg.session_id,
                  reason: 'cancelled',
                });
              }
              return;
            }
            return;
          }

          // Binary PCM16LE 16 kHz mono frame
          const pcm = toPcmBuffer(evt.data);
          if (!pcm) return;
          if (pcm.byteLength > VOICE_MAX_PCM_FRAME_BYTES) {
            sendFrame(ws, {
              kind: 'voice.error',
              session_id: activeSession?.sessionId ?? openingSessionId ?? undefined,
              code: 'VOICE_FRAME_TOO_LARGE',
              message: `Audio chunk exceeds ${VOICE_MAX_PCM_FRAME_BYTES} byte limit`,
              recoverable: true,
            });
            return;
          }
          if (activeSession) {
            touchAudioActivity(ws);
            activeSession.pushPcm16(pcm);
          } else if (openingSessionId && preOpenAudioQueue.length < MAX_PREOPEN_CHUNKS) {
            touchAudioActivity(ws);
            preOpenAudioQueue.push(pcm);
          }
        },
        onClose() {
          cleanupActive();
        },
        onError() {
          cleanupActive();
        },
      };
    }) as never,
  );
}

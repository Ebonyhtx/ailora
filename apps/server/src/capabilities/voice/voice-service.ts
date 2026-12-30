import { join } from 'node:path';
import {
  AiloraError,
  DEFAULT_VOICE_CONFIG,
  VOICE_MAX_HOTWORDS,
  VoiceConfigPatchSchema,
  VoiceConfigSchema,
  mergeVoiceHotwords,
  type VoiceCloudProviderStatus,
  type VoiceConfig,
  type VoiceConfigPatch,
  type VoiceDashscopeConfig,
  type VoiceDownloadRequest,
  type VoiceErrorCode,
  type VoiceRuntimeState,
  type VoiceStatusPayload,
  type VoiceVolcengineConfig,
  type VoiceWsServerFrame,
} from '@ailora/protocol';
import {
  DEFAULT_DASHSCOPE_MODEL,
  DEFAULT_VOLCENGINE_RESOURCE_ID,
  VOICE_DASHSCOPE_CRED_HANDLE,
  VOICE_VOLCENGINE_CRED_HANDLE,
  type CloudAsrWebSocketFactory,
} from './cloud-asr-types.js';
import { openDashscopeAsrSession } from './dashscope-asr.js';
import { VoiceModelManager, type VoiceModelBundleSpec } from './model-manager.js';
import {
  runGuardedVoicePostCorrection,
  type VoicePostCorrectionFailureInfo,
  type VoicePostCorrectorFn,
} from './post-correct.js';
import {
  VoiceSidecarManager,
  type VoiceAsrSession,
  type VoiceProbeExecFn,
  type VoiceRuntimeProbe,
  type VoiceSidecarSessionCallbacks,
} from './sidecar-manager.js';
import { openVolcengineAsrSession } from './volcengine-asr.js';
import type { DnsLookupFn, SealedVault, TransportFetchFn } from '../../vault/index.js';

/**
 * Clean dependency-injected handle exposed to `server-interaction` (ADR-0095 / ADR-0117).
 * Keeps `server-interaction` decoupled from `server-capabilities` per `scripts/boundary-matrix.mjs`.
 */
export interface VoiceServiceHandle {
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
  }): Promise<VoiceAsrSession>;
  shutdown(): Promise<void>;
}

export interface VoiceServiceOptions {
  readonly dataDir: string;
  readonly maxSessions: number;
  readonly readConfig: () => VoiceConfig;
  readonly writeConfig: (next: VoiceConfig) => void;
  readonly vault?: SealedVault | undefined;
  readonly pythonBin?: string | undefined;
  readonly customSidecarCmd?: string | undefined;
  readonly customSidecarArgs?: readonly string[] | undefined;
  readonly sidecarScriptPath?: string | undefined;
  readonly bundles?: readonly VoiceModelBundleSpec[] | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly transportFetch?: TransportFetchFn | undefined;
  readonly cloudWsFactory?: CloudAsrWebSocketFactory | undefined;
  readonly probeRuntimeOverride?: (() => VoiceRuntimeProbe) | undefined;
  readonly probeExecOverride?: VoiceProbeExecFn | undefined;
  readonly postCorrector?: VoicePostCorrectorFn | undefined;
  readonly postCorrectTimeoutMs?: number | undefined;
  readonly onPostCorrectionFailed?: ((info: VoicePostCorrectionFailureInfo) => void) | undefined;
  readonly resolveContextHotwords?:
    ((input: { readonly threadId?: string | undefined }) => readonly string[]) | undefined;
  readonly onStatusChange?: ((status: VoiceStatusPayload) => void) | undefined;
}

/**
 * Orchestrates local voice model downloads, supervised two-pass sherpa-onnx sidecar sessions,
 * explicit opt-in cloud streaming ASR (Volcengine Seed-ASR 2.0 & Alibaba Cloud DashScope) with
 * Vault-only credential custody, bounded concurrency, idle auto-unload, and optional guarded
 * Pass-3 post-correction (ADR-0095 / ADR-0117). Zero silent cross-provider fallback.
 */
export class VoiceService implements VoiceServiceHandle {
  readonly modelManager: VoiceModelManager;
  readonly sidecarManager: VoiceSidecarManager;
  private readonly activeCloudSessions = new Set<VoiceAsrSession>();
  private pendingCloudOpens = 0;

  constructor(private readonly options: VoiceServiceOptions) {
    const modelsDir = join(options.dataDir, 'voice', 'models');
    this.modelManager = new VoiceModelManager({
      modelsDir,
      bundles: options.bundles,
      allowPrivateHosts: options.allowPrivateHosts,
      dnsLookup: options.dnsLookup,
      transportFetch: options.transportFetch,
      onProgress: () => {
        this.options.onStatusChange?.(this.getStatus());
      },
    });
    this.sidecarManager = new VoiceSidecarManager({
      modelsDir,
      maxSessions: options.maxSessions,
      getIdleUnloadMs: () => this.readConfigSafe().idle_unload_minutes * 60_000,
      pythonBin: options.pythonBin,
      customSidecarCmd: options.customSidecarCmd,
      customSidecarArgs: options.customSidecarArgs,
      sidecarScriptPath: options.sidecarScriptPath,
      probeRuntimeOverride: options.probeRuntimeOverride,
      probeExecOverride: options.probeExecOverride,
      onLifecycleChange: () => {
        this.options.onStatusChange?.(this.getStatus());
      },
    });
  }

  private readConfigSafe(): VoiceConfig {
    try {
      return VoiceConfigSchema.parse(this.options.readConfig());
    } catch {
      return { ...DEFAULT_VOICE_CONFIG };
    }
  }

  private readCanonicalCloudSecret(
    expectedHandle: typeof VOICE_VOLCENGINE_CRED_HANDLE | typeof VOICE_DASHSCOPE_CRED_HANDLE,
    configuredHandle: string | undefined,
  ): string | null {
    if (
      configuredHandle !== expectedHandle ||
      !this.options.vault ||
      !this.options.vault.isUnlocked
    ) {
      return null;
    }
    try {
      const secret = this.options.vault.getSecretForNamespaces(expectedHandle, ['model']).trim();
      return secret.length > 0 ? secret : null;
    } catch {
      return null;
    }
  }

  private hasCanonicalVaultSecret(
    expectedHandle: typeof VOICE_VOLCENGINE_CRED_HANDLE | typeof VOICE_DASHSCOPE_CRED_HANDLE,
    configuredHandle: string | undefined,
  ): boolean {
    return this.readCanonicalCloudSecret(expectedHandle, configuredHandle) !== null;
  }

  /**
   * Strips Vault credential handles (`access_token_cred`, `api_key_cred`) before exposing
   * `VoiceConfig` to HTTP/WS clients; clients rely on `status.cloud.*.configured` instead.
   */
  private sanitizeConfigForClient(config: VoiceConfig): VoiceConfig {
    const volc = config.cloud_volcengine;
    const dash = config.cloud_dashscope;
    const sanitizedVolc: VoiceVolcengineConfig | undefined = volc
      ? {
          ...(volc.app_id !== undefined ? { app_id: volc.app_id } : {}),
          ...(volc.resource_id !== undefined ? { resource_id: volc.resource_id } : {}),
          ...(volc.cluster !== undefined ? { cluster: volc.cluster } : {}),
        }
      : undefined;
    const sanitizedDash: VoiceDashscopeConfig | undefined = dash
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
      ...(sanitizedVolc && Object.keys(sanitizedVolc).length > 0
        ? { cloud_volcengine: sanitizedVolc }
        : {}),
      ...(sanitizedDash && Object.keys(sanitizedDash).length > 0
        ? { cloud_dashscope: sanitizedDash }
        : {}),
    };
  }

  private buildCloudStatus(config: VoiceConfig): VoiceCloudProviderStatus {
    return {
      volcengine_asr: {
        configured: this.hasCanonicalVaultSecret(
          VOICE_VOLCENGINE_CRED_HANDLE,
          config.cloud_volcengine?.access_token_cred,
        ),
        app_id: config.cloud_volcengine?.app_id ?? null,
        resource_id: config.cloud_volcengine?.resource_id ?? DEFAULT_VOLCENGINE_RESOURCE_ID,
      },
      dashscope_asr: {
        configured: this.hasCanonicalVaultSecret(
          VOICE_DASHSCOPE_CRED_HANDLE,
          config.cloud_dashscope?.api_key_cred,
        ),
        model: config.cloud_dashscope?.model ?? DEFAULT_DASHSCOPE_MODEL,
        workspace_id: config.cloud_dashscope?.workspace_id ?? null,
      },
    };
  }

  private totalActiveSessionCount(): number {
    return (
      this.sidecarManager.activeSessionCount +
      this.activeCloudSessions.size +
      this.pendingCloudOpens
    );
  }

  getStatus(): VoiceStatusPayload {
    const config = this.readConfigSafe();
    const models = this.modelManager.listBundleStatuses();
    const download = this.modelManager.getProgress();
    const probe = this.sidecarManager.getCachedProbe();
    const sidecarAlive = this.sidecarManager.isAlive();
    const modelsLoaded = this.sidecarManager.areModelsLoaded();
    const activeSessions = this.totalActiveSessionCount();
    const requiredInstalled = models.filter((m) => m.required).every((m) => m.installed);
    const runtimeOk =
      probe.customSidecarConfigured || (probe.pythonAvailable && probe.sherpaAvailable);
    const cloud = this.buildCloudStatus(config);

    let state: VoiceRuntimeState;
    let detail: string | null = null;
    if (!config.enabled) {
      state = 'disabled';
    } else if (config.provider === 'volcengine_asr') {
      if (!cloud.volcengine_asr.configured) {
        state = 'error';
        detail = 'Volcengine Seed-ASR credentials are not configured in Vault.';
      } else if (this.activeCloudSessions.size > 0) {
        state = 'running';
      } else {
        state = 'ready';
      }
    } else if (config.provider === 'dashscope_asr') {
      if (!cloud.dashscope_asr.configured) {
        state = 'error';
        detail = 'Alibaba Cloud DashScope ASR API key is not configured in Vault.';
      } else if (this.activeCloudSessions.size > 0) {
        state = 'running';
      } else {
        state = 'ready';
      }
    } else if (download.active) {
      state = 'downloading';
    } else if (!runtimeOk) {
      state = 'runtime_missing';
      detail = probe.detail;
    } else if (!requiredInstalled) {
      state = 'models_missing';
      detail = download.error;
    } else if (download.error) {
      state = 'error';
      detail = download.error;
    } else if (activeSessions > 0 || sidecarAlive) {
      state = 'running';
    } else {
      state = 'ready';
    }

    return {
      state,
      sidecar_alive: sidecarAlive,
      models_loaded: modelsLoaded,
      active_sessions: activeSessions,
      max_sessions: this.sidecarManager.maxSessions,
      python_available: probe.pythonAvailable,
      sherpa_available: probe.sherpaAvailable,
      custom_sidecar_configured: probe.customSidecarConfigured,
      detail,
      config: this.sanitizeConfigForClient(config),
      models: [...models],
      download,
      cloud,
    };
  }

  /**
   * Async status check for HTTP endpoints: awaits the single-flight cached Python/sherpa probe
   * (non-blocking execFile, 30s TTL) when in local mode so cold first visits report the real host
   * runtime state.
   */
  async getStatusAsync(): Promise<VoiceStatusPayload> {
    const config = this.readConfigSafe();
    if (config.provider === 'local') {
      await this.sidecarManager.probeRuntimeAsync();
    }
    return this.getStatus();
  }

  private requireUnlockedVault(action: string): SealedVault {
    if (!this.options.vault || !this.options.vault.isUnlocked) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        `Vault is locked; unlock the vault before ${action}`,
      );
    }
    return this.options.vault;
  }

  updateConfig(rawPatch: VoiceConfigPatch): VoiceConfig {
    const patch = VoiceConfigPatchSchema.parse(rawPatch);
    const prev = this.readConfigSafe();
    const mergedHotwords =
      patch.hotwords !== undefined
        ? [...new Set(patch.hotwords.map((w) => w.trim()).filter(Boolean))]
        : prev.hotwords;

    let nextVolc: VoiceVolcengineConfig | undefined = prev.cloud_volcengine
      ? { ...prev.cloud_volcengine }
      : undefined;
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

      if (vp.clear_secret) {
        const vault = this.requireUnlockedVault('clearing Volcengine ASR credentials');
        try {
          vault.deleteSecretForNamespace(VOICE_VOLCENGINE_CRED_HANDLE, 'model');
        } catch {
          // ignore unbound handle
        }
        delete working['access_token_cred'];
      } else if (vp.access_token !== undefined && vp.access_token.trim().length > 0) {
        const vault = this.requireUnlockedVault('saving Volcengine ASR credentials');
        vault.setSecret(VOICE_VOLCENGINE_CRED_HANDLE, vp.access_token.trim(), {
          namespace: 'model',
        });
        working['access_token_cred'] = VOICE_VOLCENGINE_CRED_HANDLE;
      }

      nextVolc = Object.keys(working).length > 0 ? (working as VoiceVolcengineConfig) : undefined;
    }

    let nextDash: VoiceDashscopeConfig | undefined = prev.cloud_dashscope
      ? { ...prev.cloud_dashscope }
      : undefined;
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

      if (dp.model !== undefined) {
        working['model'] = dp.model;
      }
      if (dp.workspace_id !== undefined) {
        const trimmed = dp.workspace_id.trim();
        if (trimmed) working['workspace_id'] = trimmed;
        else delete working['workspace_id'];
      }

      if (dp.clear_secret) {
        const vault = this.requireUnlockedVault('clearing DashScope ASR credentials');
        try {
          vault.deleteSecretForNamespace(VOICE_DASHSCOPE_CRED_HANDLE, 'model');
        } catch {
          // ignore unbound handle
        }
        delete working['api_key_cred'];
      } else if (dp.api_key !== undefined && dp.api_key.trim().length > 0) {
        const vault = this.requireUnlockedVault('saving DashScope ASR credentials');
        vault.setSecret(VOICE_DASHSCOPE_CRED_HANDLE, dp.api_key.trim(), {
          namespace: 'model',
        });
        working['api_key_cred'] = VOICE_DASHSCOPE_CRED_HANDLE;
      }

      nextDash = Object.keys(working).length > 0 ? (working as VoiceDashscopeConfig) : undefined;
    }

    const next = VoiceConfigSchema.parse({
      enabled: patch.enabled ?? prev.enabled,
      provider: patch.provider ?? prev.provider,
      mirror: patch.mirror ?? prev.mirror,
      idle_unload_minutes: patch.idle_unload_minutes ?? prev.idle_unload_minutes,
      post_correction_enabled: patch.post_correction_enabled ?? prev.post_correction_enabled,
      use_builtin_hotwords: patch.use_builtin_hotwords ?? prev.use_builtin_hotwords,
      auto_context_hotwords: patch.auto_context_hotwords ?? prev.auto_context_hotwords,
      hotwords: mergedHotwords,
      input_mode: patch.input_mode ?? prev.input_mode,
      ...(nextVolc ? { cloud_volcengine: nextVolc } : {}),
      ...(nextDash ? { cloud_dashscope: nextDash } : {}),
    });

    this.options.writeConfig(next);
    if (!next.enabled || next.provider !== 'local') {
      void this.sidecarManager.unload();
    } else {
      this.sidecarManager.refreshIdleTimer();
    }
    this.options.onStatusChange?.(this.getStatus());
    return this.sanitizeConfigForClient(next);
  }

  startDownload(req: VoiceDownloadRequest): {
    readonly started: boolean;
    readonly alreadyRunning: boolean;
    readonly status: VoiceStatusPayload;
  } {
    const config = this.readConfigSafe();
    const mirror = req.mirror ?? config.mirror;
    const existingBundles = this.modelManager.listBundleStatuses();
    const targetBundles = existingBundles.filter((b) =>
      req.bundle_ids && req.bundle_ids.length > 0 ? req.bundle_ids.includes(b.id) : !b.installed,
    );
    const overwritingInstalled = targetBundles.some((b) => b.installed);
    if (overwritingInstalled && this.sidecarManager.activeSessionCount > 0) {
      throw new AiloraError(
        'ERR_RATE_LIMITED',
        'Cannot re-download installed voice models while voice dictation is active',
        { details: { voice_code: 'VOICE_BUSY' satisfies VoiceErrorCode } },
      );
    }
    if (req.mirror && req.mirror !== config.mirror) {
      this.options.writeConfig({ ...config, mirror: req.mirror });
    }
    const res = this.modelManager.startDownload({
      mirror,
      bundleIds: req.bundle_ids,
      beforeWrite: overwritingInstalled
        ? async () => {
            await this.sidecarManager.unload();
          }
        : undefined,
    });
    return { ...res, status: this.getStatus() };
  }

  cancelDownload(): { readonly cancelled: boolean; readonly status: VoiceStatusPayload } {
    const cancelled = this.modelManager.cancelDownload();
    return { cancelled, status: this.getStatus() };
  }

  async unload(): Promise<{ readonly unloaded: boolean; readonly status: VoiceStatusPayload }> {
    const unloaded = await this.sidecarManager.unload();
    return { unloaded, status: this.getStatus() };
  }

  async openDictationSession(input: {
    readonly sessionId: string;
    readonly lang?: string | undefined;
    readonly threadId?: string | undefined;
    readonly hotwords?: readonly string[] | undefined;
    readonly sendFrame: (frame: VoiceWsServerFrame) => void;
  }): Promise<VoiceAsrSession> {
    const config = this.readConfigSafe();
    if (!config.enabled) {
      throw new AiloraError('ERR_VALIDATION', 'Voice input is disabled in Settings', {
        details: { voice_code: 'VOICE_DISABLED' satisfies VoiceErrorCode },
      });
    }

    const canPostCorrect = Boolean(config.post_correction_enabled && this.options.postCorrector);
    let contextHotwords: readonly string[] = [];
    if (config.auto_context_hotwords && this.options.resolveContextHotwords) {
      try {
        contextHotwords = this.options.resolveContextHotwords({ threadId: input.threadId });
      } catch {
        contextHotwords = [];
      }
    }
    const effectiveHotwords = mergeVoiceHotwords({
      personal: config.hotwords,
      session: input.hotwords,
      context: contextHotwords,
      includeBuiltin: config.use_builtin_hotwords,
      maxHotwords: VOICE_MAX_HOTWORDS,
    });

    const sessionAbort = new AbortController();
    let ended = false;
    let pendingCorrections = 0;
    const MAX_CONCURRENT_POST_CORRECTIONS = 2;
    let activePostCorrections = 0;
    const postCorrectionQueue: Array<() => void> = [];
    let deferredEndReason: 'stopped' | 'cancelled' | 'timeout' | 'idle' | null = null;
    let releaseCloudTracking: (() => void) | null = null;

    const drainPostCorrectionQueue = () => {
      while (
        !sessionAbort.signal.aborted &&
        activePostCorrections < MAX_CONCURRENT_POST_CORRECTIONS &&
        postCorrectionQueue.length > 0
      ) {
        const nextTask = postCorrectionQueue.shift();
        nextTask?.();
      }
    };

    const maybeEmitDeferredEnd = () => {
      if (deferredEndReason && pendingCorrections === 0 && !ended) {
        ended = true;
        releaseCloudTracking?.();
        input.sendFrame({
          kind: 'voice.ended',
          session_id: input.sessionId,
          reason: deferredEndReason,
        });
      }
    };

    const callbacks: VoiceSidecarSessionCallbacks = {
      onReady: ({ pass1, pass2 }) => {
        input.sendFrame({
          kind: 'voice.ready',
          session_id: input.sessionId,
          sample_rate: 16_000,
          pass1,
          pass2,
          post_correction: canPostCorrect,
        });
      },
      onVad: (speaking) => {
        if (ended) return;
        input.sendFrame({
          kind: 'voice.vad',
          session_id: input.sessionId,
          speaking,
        });
      },
      onPartial: (utteranceId, text) => {
        if (ended) return;
        input.sendFrame({
          kind: 'voice.partial',
          session_id: input.sessionId,
          utterance_id: utteranceId,
          text,
        });
      },
      onFinal: (utteranceId, text) => {
        if (ended) return;
        const runPolish = canPostCorrect && Array.from(text.trim()).length >= 2;
        input.sendFrame({
          kind: 'voice.final',
          session_id: input.sessionId,
          utterance_id: utteranceId,
          text,
          polishing: runPolish,
        });
        if (!runPolish || !this.options.postCorrector) return;
        const corrector = this.options.postCorrector;
        pendingCorrections += 1;
        const startCorrection = () => {
          if (sessionAbort.signal.aborted) {
            pendingCorrections = Math.max(0, pendingCorrections - 1);
            maybeEmitDeferredEnd();
            return;
          }
          activePostCorrections += 1;
          void runGuardedVoicePostCorrection({
            originalText: text,
            hotwords: effectiveHotwords,
            corrector,
            timeoutMs: this.options.postCorrectTimeoutMs,
            parentSignal: sessionAbort.signal,
            onRejectedOrFailed: this.options.onPostCorrectionFailed,
          })
            .then((res) => {
              if (!sessionAbort.signal.aborted) {
                input.sendFrame({
                  kind: 'voice.corrected',
                  session_id: input.sessionId,
                  utterance_id: utteranceId,
                  text: res.text,
                  applied: res.applied,
                });
              }
            })
            .finally(() => {
              activePostCorrections = Math.max(0, activePostCorrections - 1);
              pendingCorrections = Math.max(0, pendingCorrections - 1);
              drainPostCorrectionQueue();
              maybeEmitDeferredEnd();
            });
        };
        postCorrectionQueue.push(startCorrection);
        drainPostCorrectionQueue();
      },
      onEnded: (reason) => {
        releaseCloudTracking?.();
        if (reason === 'cancelled') {
          postCorrectionQueue.length = 0;
          sessionAbort.abort(new Error('voice_session_cancelled'));
          if (!ended) {
            ended = true;
            input.sendFrame({
              kind: 'voice.ended',
              session_id: input.sessionId,
              reason: 'cancelled',
            });
          }
          return;
        }
        deferredEndReason = reason;
        maybeEmitDeferredEnd();
      },
      onError: (code, message, recoverable) => {
        if (ended) return;
        input.sendFrame({
          kind: 'voice.error',
          session_id: input.sessionId,
          code,
          message,
          recoverable,
        });
      },
    };

    let asrSession: VoiceAsrSession;

    if (config.provider === 'volcengine_asr') {
      const accessToken = this.readCanonicalCloudSecret(
        VOICE_VOLCENGINE_CRED_HANDLE,
        config.cloud_volcengine?.access_token_cred,
      );
      if (!accessToken) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Volcengine Seed-ASR credentials are not configured in Vault',
          { details: { voice_code: 'VOICE_CLOUD_NOT_CONFIGURED' satisfies VoiceErrorCode } },
        );
      }
      if (this.totalActiveSessionCount() >= this.options.maxSessions) {
        throw new AiloraError(
          'ERR_RATE_LIMITED',
          'Voice recognizer is busy with another active session',
          { details: { voice_code: 'VOICE_BUSY' satisfies VoiceErrorCode } },
        );
      }
      this.pendingCloudOpens += 1;
      try {
        asrSession = await openVolcengineAsrSession({
          sessionId: input.sessionId,
          accessToken,
          appId: config.cloud_volcengine?.app_id,
          resourceId: config.cloud_volcengine?.resource_id ?? DEFAULT_VOLCENGINE_RESOURCE_ID,
          cluster: config.cloud_volcengine?.cluster,
          lang: input.lang,
          hotwords: effectiveHotwords,
          wsFactory: this.options.cloudWsFactory,
          callbacks,
        });
      } finally {
        this.pendingCloudOpens = Math.max(0, this.pendingCloudOpens - 1);
      }
      if (!ended) {
        this.activeCloudSessions.add(asrSession);
        releaseCloudTracking = () => {
          if (this.activeCloudSessions.delete(asrSession)) {
            this.options.onStatusChange?.(this.getStatus());
          }
        };
        this.options.onStatusChange?.(this.getStatus());
      }
    } else if (config.provider === 'dashscope_asr') {
      const apiKey = this.readCanonicalCloudSecret(
        VOICE_DASHSCOPE_CRED_HANDLE,
        config.cloud_dashscope?.api_key_cred,
      );
      if (!apiKey) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Alibaba Cloud DashScope ASR API key is not configured in Vault',
          { details: { voice_code: 'VOICE_CLOUD_NOT_CONFIGURED' satisfies VoiceErrorCode } },
        );
      }
      if (this.totalActiveSessionCount() >= this.options.maxSessions) {
        throw new AiloraError(
          'ERR_RATE_LIMITED',
          'Voice recognizer is busy with another active session',
          { details: { voice_code: 'VOICE_BUSY' satisfies VoiceErrorCode } },
        );
      }
      this.pendingCloudOpens += 1;
      try {
        asrSession = await openDashscopeAsrSession({
          sessionId: input.sessionId,
          apiKey,
          model: config.cloud_dashscope?.model ?? DEFAULT_DASHSCOPE_MODEL,
          workspaceId: config.cloud_dashscope?.workspace_id,
          lang: input.lang,
          hotwords: effectiveHotwords,
          wsFactory: this.options.cloudWsFactory,
          callbacks,
        });
      } finally {
        this.pendingCloudOpens = Math.max(0, this.pendingCloudOpens - 1);
      }
      if (!ended) {
        this.activeCloudSessions.add(asrSession);
        releaseCloudTracking = () => {
          if (this.activeCloudSessions.delete(asrSession)) {
            this.options.onStatusChange?.(this.getStatus());
          }
        };
        this.options.onStatusChange?.(this.getStatus());
      }
    } else {
      // Explicit local track — never falls back to cloud ASR.
      const probe = await this.sidecarManager.probeRuntimeAsync();
      if (!probe.customSidecarConfigured && (!probe.pythonAvailable || !probe.sherpaAvailable)) {
        throw new AiloraError(
          'ERR_INTERNAL',
          probe.detail ?? 'Local voice runtime (Python + sherpa-onnx) is not installed',
          { details: { voice_code: 'VOICE_RUNTIME_MISSING' satisfies VoiceErrorCode } },
        );
      }
      if (!this.modelManager.areRequiredModelsInstalled()) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Local voice models are not downloaded yet; open Settings → Models to download them',
          { details: { voice_code: 'VOICE_MODELS_MISSING' satisfies VoiceErrorCode } },
        );
      }
      // Check after the last await so mutual exclusion with startDownload() is TOCTOU-free.
      if (this.modelManager.isDownloading()) {
        throw new AiloraError(
          'ERR_RATE_LIMITED',
          'Local voice models are currently downloading; try again once download finishes',
          { details: { voice_code: 'VOICE_BUSY' satisfies VoiceErrorCode } },
        );
      }
      if (this.totalActiveSessionCount() >= this.options.maxSessions) {
        throw new AiloraError(
          'ERR_RATE_LIMITED',
          'Local voice recognizer is busy with another active session',
          { details: { voice_code: 'VOICE_BUSY' satisfies VoiceErrorCode } },
        );
      }

      asrSession = await this.sidecarManager.openSession({
        sessionId: input.sessionId,
        lang: input.lang,
        hotwords: effectiveHotwords,
        callbacks,
      });
    }

    return {
      sessionId: asrSession.sessionId,
      pushPcm16: (chunk) => asrSession.pushPcm16(chunk),
      stop: () => asrSession.stop(),
      cancel: () => {
        postCorrectionQueue.length = 0;
        sessionAbort.abort(new Error('voice_session_cancelled'));
        releaseCloudTracking?.();
        asrSession.cancel();
        if (!ended) {
          ended = true;
          input.sendFrame({
            kind: 'voice.ended',
            session_id: input.sessionId,
            reason: 'cancelled',
          });
        }
      },
    };
  }

  async shutdown(): Promise<void> {
    for (const cloudSession of [...this.activeCloudSessions]) {
      try {
        cloudSession.cancel();
      } catch {
        // ignore cancel errors during shutdown
      }
    }
    this.activeCloudSessions.clear();
    this.modelManager.cancelDownload();
    await this.sidecarManager.shutdown();
  }
}

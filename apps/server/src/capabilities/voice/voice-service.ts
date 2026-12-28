import { join } from 'node:path';
import {
  AiloraError,
  DEFAULT_VOICE_CONFIG,
  VOICE_MAX_HOTWORDS,
  VoiceConfigPatchSchema,
  VoiceConfigSchema,
  mergeVoiceHotwords,
  type VoiceConfig,
  type VoiceConfigPatch,
  type VoiceDownloadRequest,
  type VoiceErrorCode,
  type VoiceRuntimeState,
  type VoiceStatusPayload,
  type VoiceWsServerFrame,
} from '@ailora/protocol';
import { VoiceModelManager, type VoiceModelBundleSpec } from './model-manager.js';
import { runGuardedVoicePostCorrection, type VoicePostCorrectorFn } from './post-correct.js';
import {
  VoiceSidecarManager,
  type VoiceAsrSession,
  type VoiceProbeExecFn,
  type VoiceRuntimeProbe,
} from './sidecar-manager.js';
import type { DnsLookupFn, TransportFetchFn } from '../../vault/index.js';

/**
 * Clean dependency-injected handle exposed to `server-interaction` (ADR-0095).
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
  readonly pythonBin?: string | undefined;
  readonly customSidecarCmd?: string | undefined;
  readonly customSidecarArgs?: readonly string[] | undefined;
  readonly sidecarScriptPath?: string | undefined;
  readonly bundles?: readonly VoiceModelBundleSpec[] | undefined;
  readonly allowPrivateHosts?: readonly string[] | undefined;
  readonly dnsLookup?: DnsLookupFn | undefined;
  readonly transportFetch?: TransportFetchFn | undefined;
  readonly probeRuntimeOverride?: (() => VoiceRuntimeProbe) | undefined;
  readonly probeExecOverride?: VoiceProbeExecFn | undefined;
  readonly postCorrector?: VoicePostCorrectorFn | undefined;
  readonly postCorrectTimeoutMs?: number | undefined;
  readonly resolveContextHotwords?:
    ((input: { readonly threadId?: string | undefined }) => readonly string[]) | undefined;
  readonly onStatusChange?: ((status: VoiceStatusPayload) => void) | undefined;
}

/**
 * Orchestrates local voice model downloads, supervised two-pass sherpa-onnx sidecar sessions,
 * bounded concurrency, idle auto-unload, and optional guarded Pass-3 post-correction (ADR-0095).
 */
export class VoiceService implements VoiceServiceHandle {
  readonly modelManager: VoiceModelManager;
  readonly sidecarManager: VoiceSidecarManager;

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

  getStatus(): VoiceStatusPayload {
    const config = this.readConfigSafe();
    const models = this.modelManager.listBundleStatuses();
    const download = this.modelManager.getProgress();
    const probe = this.sidecarManager.getCachedProbe();
    const sidecarAlive = this.sidecarManager.isAlive();
    const modelsLoaded = this.sidecarManager.areModelsLoaded();
    const activeSessions = this.sidecarManager.activeSessionCount;
    const requiredInstalled = models.filter((m) => m.required).every((m) => m.installed);
    const runtimeOk =
      probe.customSidecarConfigured || (probe.pythonAvailable && probe.sherpaAvailable);

    let state: VoiceRuntimeState;
    let detail: string | null = null;
    if (!config.enabled) {
      state = 'disabled';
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
      config,
      models: [...models],
      download,
    };
  }

  /**
   * Async status check for HTTP endpoints: awaits the single-flight cached Python/sherpa probe
   * (non-blocking execFile, 30s TTL) so cold first visits report the real host runtime state.
   */
  async getStatusAsync(): Promise<VoiceStatusPayload> {
    await this.sidecarManager.probeRuntimeAsync();
    return this.getStatus();
  }

  updateConfig(rawPatch: VoiceConfigPatch): VoiceConfig {
    const patch = VoiceConfigPatchSchema.parse(rawPatch);
    const prev = this.readConfigSafe();
    const mergedHotwords =
      patch.hotwords !== undefined
        ? [...new Set(patch.hotwords.map((w) => w.trim()).filter(Boolean))]
        : prev.hotwords;
    const next = VoiceConfigSchema.parse({
      ...prev,
      ...patch,
      hotwords: mergedHotwords,
    });
    this.options.writeConfig(next);
    if (!next.enabled) {
      void this.sidecarManager.unload();
    } else {
      this.sidecarManager.refreshIdleTimer();
    }
    this.options.onStatusChange?.(this.getStatus());
    return next;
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
      throw new AiloraError('ERR_VALIDATION', 'Local voice input is disabled in Settings', {
        details: { voice_code: 'VOICE_DISABLED' satisfies VoiceErrorCode },
      });
    }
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

    const canPostCorrect = Boolean(config.post_correction_enabled && this.options.postCorrector);
    let contextHotwords: readonly string[] = [];
    if (canPostCorrect && config.auto_context_hotwords && this.options.resolveContextHotwords) {
      try {
        contextHotwords = this.options.resolveContextHotwords({ threadId: input.threadId });
      } catch {
        contextHotwords = [];
      }
    }
    const effectiveHotwords = canPostCorrect
      ? mergeVoiceHotwords({
          personal: config.hotwords,
          session: input.hotwords,
          context: contextHotwords,
          includeBuiltin: config.use_builtin_hotwords,
          maxHotwords: VOICE_MAX_HOTWORDS,
        })
      : [];
    const sessionAbort = new AbortController();
    let ended = false;
    let pendingCorrections = 0;
    const MAX_CONCURRENT_POST_CORRECTIONS = 2;
    let activePostCorrections = 0;
    const postCorrectionQueue: Array<() => void> = [];
    let deferredEndReason: 'stopped' | 'cancelled' | 'timeout' | 'idle' | null = null;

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
        input.sendFrame({
          kind: 'voice.ended',
          session_id: input.sessionId,
          reason: deferredEndReason,
        });
      }
    };

    const asrSession = await this.sidecarManager.openSession({
      sessionId: input.sessionId,
      lang: input.lang,
      hotwords: effectiveHotwords,
      callbacks: {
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
      },
    });

    return {
      sessionId: asrSession.sessionId,
      pushPcm16: (chunk) => asrSession.pushPcm16(chunk),
      stop: () => asrSession.stop(),
      cancel: () => {
        postCorrectionQueue.length = 0;
        sessionAbort.abort(new Error('voice_session_cancelled'));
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
    this.modelManager.cancelDownload();
    await this.sidecarManager.shutdown();
  }
}

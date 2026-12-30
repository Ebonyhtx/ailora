/**
 * Browser 16 kHz mono Int16LE PCM microphone capture (ADR-0095).
 * Unlocks AudioContext synchronously inside the user gesture (iOS Safari safe),
 * runs same-origin `/voice-pcm-worklet.js` (zero CSP relaxation), falls back to
 * ScriptProcessorNode on older WebViews, and always releases every MediaStreamTrack.
 */

export type VoiceCaptureErrorCode =
  | 'insecure_context'
  | 'mic_unsupported'
  | 'mic_permission_denied'
  | 'mic_not_found'
  | 'audio_capture_failed';

export class VoiceCaptureError extends Error {
  readonly code: VoiceCaptureErrorCode;
  constructor(code: VoiceCaptureErrorCode) {
    super(code);
    this.name = 'VoiceCaptureError';
    this.code = code;
  }
}

export interface VoicePcmCaptureHandle {
  stop(): Promise<void>;
}

/**
 * Lightweight PCM audio envelope frame driving the Fluid Silk Wave canvas without
 * extra microphone permissions or React state churn (ADR-0117).
 */
export interface VoiceAudioLevelFrame {
  readonly level: number;
  readonly bands: readonly [number, number, number];
}

export const EMPTY_VOICE_AUDIO_LEVEL: VoiceAudioLevelFrame = {
  level: 0,
  bands: [0, 0, 0],
};

const TARGET_SAMPLE_RATE = 16_000;
const FALLBACK_CHUNK_SAMPLES = 1_600;
// 1-pole IIR low-pass coefficients at 16 kHz for ~450 Hz (low/mid split) and ~2000 Hz (mid/high split).
const BAND_LP1_ALPHA = 1 - Math.exp((-2 * Math.PI * 450) / TARGET_SAMPLE_RATE);
const BAND_LP2_ALPHA = 1 - Math.exp((-2 * Math.PI * 2000) / TARGET_SAMPLE_RATE);

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function perceptualEnvelope(rms: number, floor: number, ceiling: number): number {
  if (rms <= floor) return 0;
  return clamp01(Math.pow((rms - floor) / ceiling, 0.72));
}

function smoothEnvelope(prev: number, target: number): number {
  const factor = target >= prev ? 0.65 : 0.35;
  const next = prev + (target - prev) * factor;
  return next < 0.002 ? 0 : clamp01(next);
}

/**
 * Stateful time-domain RMS + 3-band envelope analyzer for 16 kHz mono Int16LE PCM frames.
 * Zero per-sample allocations; safe for both AudioWorklet and ScriptProcessor paths.
 */
export function createVoiceAudioLevelAnalyzer(): {
  pushPcm16(pcmBuffer: ArrayBuffer): VoiceAudioLevelFrame;
  reset(): void;
} {
  let lp1 = 0;
  let lp2 = 0;
  let smoothLevel = 0;
  let smoothLow = 0;
  let smoothMid = 0;
  let smoothHigh = 0;

  return {
    pushPcm16(pcmBuffer: ArrayBuffer): VoiceAudioLevelFrame {
      const sampleCount = Math.floor(pcmBuffer.byteLength / 2);
      if (sampleCount <= 0) {
        return {
          level: smoothLevel,
          bands: [smoothLow, smoothMid, smoothHigh],
        };
      }
      const view = new Int16Array(pcmBuffer, 0, sampleCount);
      let totalSq = 0;
      let lowSq = 0;
      let midSq = 0;
      let highSq = 0;

      for (let i = 0; i < sampleCount; i += 1) {
        const s = (view[i] ?? 0) / 32768;
        totalSq += s * s;
        lp1 += BAND_LP1_ALPHA * (s - lp1);
        lp2 += BAND_LP2_ALPHA * (s - lp2);
        const low = lp1;
        const mid = lp2 - lp1;
        const high = s - lp2;
        lowSq += low * low;
        midSq += mid * mid;
        highSq += high * high;
      }

      const rawLevel = perceptualEnvelope(Math.sqrt(totalSq / sampleCount), 0.0025, 0.22);
      const rawLow = perceptualEnvelope(Math.sqrt(lowSq / sampleCount), 0.002, 0.2);
      const rawMid = perceptualEnvelope(Math.sqrt(midSq / sampleCount), 0.002, 0.18);
      const rawHigh = perceptualEnvelope(Math.sqrt(highSq / sampleCount), 0.0018, 0.12);

      smoothLevel = smoothEnvelope(smoothLevel, rawLevel);
      smoothLow = smoothEnvelope(smoothLow, rawLow);
      smoothMid = smoothEnvelope(smoothMid, rawMid);
      smoothHigh = smoothEnvelope(smoothHigh, rawHigh);

      return {
        level: smoothLevel,
        bands: [smoothLow, smoothMid, smoothHigh],
      };
    },
    reset(): void {
      lp1 = 0;
      lp2 = 0;
      smoothLevel = 0;
      smoothLow = 0;
      smoothMid = 0;
      smoothHigh = 0;
    },
  };
}

/**
 * Computes a single-frame RMS + 3-band envelope from a 16 kHz Int16LE PCM buffer.
 * Exported for deterministic unit testing.
 */
export function computePcm16AudioLevel(pcmBuffer: ArrayBuffer): VoiceAudioLevelFrame {
  const analyzer = createVoiceAudioLevelAnalyzer();
  return analyzer.pushPcm16(pcmBuffer);
}

function getAudioContextCtor(): (new (options?: AudioContextOptions) => AudioContext) | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: new (options?: AudioContextOptions) => AudioContext;
    webkitAudioContext?: new (options?: AudioContextOptions) => AudioContext;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function classifyMediaError(err: unknown): VoiceCaptureError {
  if (err instanceof VoiceCaptureError) return err;
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return new VoiceCaptureError('mic_permission_denied');
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return new VoiceCaptureError('mic_not_found');
  }
  return new VoiceCaptureError('audio_capture_failed');
}

/**
 * Downsamples a mono Float32 buffer from `sourceRate` to 16 kHz Int16LE PCM.
 * Exported for deterministic unit testing and ScriptProcessorNode fallback.
 */
export function downsampleFloat32ToPcm16(input: Float32Array, sourceRate: number): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  const ratio = sourceRate / TARGET_SAMPLE_RATE;
  if (Math.abs(ratio - 1) < 0.001) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i]!));
      out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
    return out;
  }
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  if (ratio > 1) {
    for (let i = 0; i < outLen; i += 1) {
      const start = i * ratio;
      const end = Math.min(input.length, (i + 1) * ratio);
      const firstIdx = Math.floor(start);
      const lastIdx = Math.min(input.length - 1, Math.floor(end));
      let acc = 0;
      let weight = 0;
      for (let idx = firstIdx; idx <= lastIdx; idx += 1) {
        const segStart = Math.max(start, idx);
        const segEnd = Math.min(end, idx + 1);
        const w = segEnd - segStart;
        if (w > 0) {
          acc += (input[idx] ?? 0) * w;
          weight += w;
        }
      }
      const avg = weight > 0 ? acc / weight : 0;
      const clamped = Math.max(-1, Math.min(1, avg));
      out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    }
    return out;
  }
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    const interp = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    out[i] = interp < 0 ? Math.round(interp * 32768) : Math.round(interp * 32767);
  }
  return out;
}

/**
 * Starts capturing 16 kHz mono Int16LE PCM frames from the user's microphone.
 * Must be invoked directly inside a user gesture handler so iOS Safari unlocks AudioContext.
 */
export async function startVoicePcmCapture(options: {
  readonly onPcmFrame: (pcmBuffer: ArrayBuffer) => void;
  readonly onAudioLevel?: ((frame: VoiceAudioLevelFrame) => void) | undefined;
  readonly workletUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<VoicePcmCaptureHandle> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    throw new VoiceCaptureError('mic_unsupported');
  }
  if (!window.isSecureContext) {
    throw new VoiceCaptureError('insecure_context');
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    throw new VoiceCaptureError('mic_unsupported');
  }
  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx) {
    throw new VoiceCaptureError('mic_unsupported');
  }
  if (options.signal?.aborted) {
    return { stop: async () => undefined };
  }

  // Synchronously construct and resume AudioContext inside user gesture (critical on iOS Safari).
  const audioCtx = new AudioCtx({ latencyHint: 'interactive' });
  const resumePromise =
    audioCtx.state === 'suspended' ? audioCtx.resume().catch(() => undefined) : Promise.resolve();

  let stream: MediaStream | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let scriptNode: ScriptProcessorNode | null = null;
  let silentGain: GainNode | null = null;
  let stopped = false;
  const levelAnalyzer = options.onAudioLevel ? createVoiceAudioLevelAnalyzer() : null;

  const emitPcmChunk = (pcmBuffer: ArrayBuffer) => {
    options.onPcmFrame(pcmBuffer);
    if (options.onAudioLevel && levelAnalyzer) {
      options.onAudioLevel(levelAnalyzer.pushPcm16(pcmBuffer));
    }
  };

  const releaseResources = async () => {
    stopped = true;
    options.signal?.removeEventListener('abort', onAbort);
    const currentWorklet = workletNode;
    workletNode = null;
    try {
      if (currentWorklet) {
        currentWorklet.port.onmessage = null;
        currentWorklet.disconnect();
      }
    } catch {
      // ignore
    }
    const currentScript = scriptNode;
    scriptNode = null;
    try {
      if (currentScript) {
        currentScript.onaudioprocess = null;
        currentScript.disconnect();
      }
    } catch {
      // ignore
    }
    const currentSource = sourceNode;
    const currentGain = silentGain;
    sourceNode = null;
    silentGain = null;
    try {
      currentSource?.disconnect();
      currentGain?.disconnect();
    } catch {
      // ignore
    }
    const currentStream = stream;
    stream = null;
    if (currentStream) {
      for (const track of currentStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    try {
      if (audioCtx.state !== 'closed') {
        await audioCtx.close();
      }
    } catch {
      // ignore
    }
  };

  const onAbort = () => {
    void releaseResources();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const isAborted = () => stopped || Boolean(options.signal?.aborted);

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    if (isAborted()) {
      await releaseResources();
      return { stop: releaseResources };
    }
    await resumePromise;
    if (isAborted()) {
      await releaseResources();
      return { stop: releaseResources };
    }

    sourceNode = audioCtx.createMediaStreamSource(stream);
    silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;

    if (audioCtx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      await audioCtx.audioWorklet.addModule(options.workletUrl ?? '/voice-pcm-worklet.js');
      if (isAborted()) {
        await releaseResources();
        return { stop: releaseResources };
      }
      workletNode = new AudioWorkletNode(audioCtx, 'voice-pcm-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      workletNode.port.onmessage = (evt: MessageEvent) => {
        if (isAborted()) return;
        if (evt.data instanceof ArrayBuffer && evt.data.byteLength > 0) {
          emitPcmChunk(evt.data);
        }
      };
      sourceNode.connect(workletNode);
      workletNode.connect(silentGain);
      silentGain.connect(audioCtx.destination);
    } else if (typeof audioCtx.createScriptProcessor === 'function') {
      scriptNode = audioCtx.createScriptProcessor(4096, 1, 1);
      let pending = new Int16Array(FALLBACK_CHUNK_SAMPLES);
      let pendingIdx = 0;
      scriptNode.onaudioprocess = (evt: AudioProcessingEvent) => {
        if (isAborted()) return;
        const channel = evt.inputBuffer.getChannelData(0);
        const pcm = downsampleFloat32ToPcm16(channel, audioCtx.sampleRate);
        for (let i = 0; i < pcm.length; i += 1) {
          pending[pendingIdx] = pcm[i]!;
          pendingIdx += 1;
          if (pendingIdx >= FALLBACK_CHUNK_SAMPLES) {
            emitPcmChunk(pending.buffer);
            pending = new Int16Array(FALLBACK_CHUNK_SAMPLES);
            pendingIdx = 0;
          }
        }
      };
      sourceNode.connect(scriptNode);
      scriptNode.connect(silentGain);
      silentGain.connect(audioCtx.destination);
    } else {
      throw new VoiceCaptureError('mic_unsupported');
    }

    if (isAborted()) {
      await releaseResources();
    }
    return { stop: releaseResources };
  } catch (err) {
    await releaseResources();
    if (options.signal?.aborted) {
      return { stop: releaseResources };
    }
    throw classifyMediaError(err);
  }
}

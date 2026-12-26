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

const TARGET_SAMPLE_RATE = 16_000;
const FALLBACK_CHUNK_SAMPLES = 1_600;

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
          options.onPcmFrame(evt.data);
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
            options.onPcmFrame(pending.buffer);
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

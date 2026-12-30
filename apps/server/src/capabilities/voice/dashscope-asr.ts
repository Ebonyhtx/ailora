import { randomUUID } from 'node:crypto';
import {
  AiloraError,
  VOICE_MAX_HOTWORD_LEN,
  VOICE_MAX_HOTWORDS,
  VOICE_MAX_PCM_FRAME_BYTES,
  VOICE_MAX_UTTERANCE_SECONDS,
  VOICE_SAMPLE_RATE,
  hasForbiddenVoiceControlChar,
  type VoiceDashscopeModel,
  type VoiceErrorCode,
} from '@ailora/protocol';
import {
  DEFAULT_DASHSCOPE_MODEL,
  classifyCloudHttpError,
  cloudWsDataToString,
  defaultCloudAsrWebSocketFactory,
  normalizeCloudAsrLang,
  type CloudAsrSessionCallbacks,
  type CloudAsrWebSocketFactory,
  type CloudAsrWebSocketLike,
} from './cloud-asr-types.js';
import type { VoiceAsrSession } from './sidecar-manager.js';

export const DASHSCOPE_REALTIME_WS_URL =
  'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime';
export const DASHSCOPE_INFERENCE_WS_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';

const CONNECT_TIMEOUT_MS = 10_000;
const STOP_FINALIZE_TIMEOUT_MS = 4_000;
const MAX_UTTERANCE_BYTES = VOICE_MAX_UTTERANCE_SECONDS * VOICE_SAMPLE_RATE * 2;

export interface DashscopeAsrSessionOptions {
  readonly sessionId: string;
  readonly apiKey: string;
  readonly model?: VoiceDashscopeModel | undefined;
  readonly workspaceId?: string | undefined;
  readonly lang?: string | undefined;
  readonly hotwords?: readonly string[] | undefined;
  readonly wsUrl?: string | undefined;
  readonly wsFactory?: CloudAsrWebSocketFactory | undefined;
  readonly callbacks: CloudAsrSessionCallbacks;
}

function classifyDashscopeError(codeRaw: string, message: string): VoiceErrorCode {
  const combined = `${codeRaw} ${message}`;
  if (
    /(?:invalid[_ -]?api[_ -]?key|authentication|unauthoriz|forbidden|access[_ -]?denied|invalid[_ -]?token|\b401\b|\b403\b)/i.test(
      combined,
    )
  ) {
    return 'VOICE_CLOUD_AUTH_FAILED';
  }
  return 'VOICE_CLOUD_UNAVAILABLE';
}

function sanitizeHotwords(hotwords?: readonly string[]): string[] {
  return (hotwords ?? [])
    .map((w) => w.trim())
    .filter(
      (w) => w.length > 0 && w.length <= VOICE_MAX_HOTWORD_LEN && !hasForbiddenVoiceControlChar(w),
    )
    .slice(0, VOICE_MAX_HOTWORDS);
}

async function openQwenRealtimeSession(
  options: DashscopeAsrSessionOptions,
): Promise<VoiceAsrSession> {
  const wsFactory = options.wsFactory ?? defaultCloudAsrWebSocketFactory;
  const wsUrl = options.wsUrl ?? DASHSCOPE_REALTIME_WS_URL;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.apiKey}`,
    'OpenAI-Beta': 'realtime=v1',
  };
  if (options.workspaceId?.trim()) {
    headers['X-DashScope-WorkSpace'] = options.workspaceId.trim();
  }

  let ws: CloudAsrWebSocketLike;
  try {
    ws = wsFactory(wsUrl, { headers });
  } catch (err) {
    throw new AiloraError(
      'ERR_INTERNAL',
      err instanceof Error ? err.message : 'Failed to initialize DashScope Realtime WebSocket',
      { details: { voice_code: 'VOICE_CLOUD_UNAVAILABLE' satisfies VoiceErrorCode } },
    );
  }

  const normLang = normalizeCloudAsrLang(options.lang);
  const cleanHotwords = sanitizeHotwords(options.hotwords);

  let closed = false;
  let stopping = false;
  let bytesReceived = 0;
  let utteranceIndex = 1;
  let lastPartial = '';
  let lastFinalText = '';
  let vadSpeaking = false;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;

  const clearStopTimer = () => {
    if (stopTimer !== null) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  const closeSocketQuietly = (terminate = false) => {
    try {
      if (terminate && ws.terminate) ws.terminate();
      else ws.close();
    } catch {
      // ignore close errors
    }
  };

  const finishSession = (reason: 'stopped' | 'cancelled', flushPartial = false) => {
    if (closed) return;
    closed = true;
    clearStopTimer();
    if (flushPartial && lastPartial && lastPartial !== lastFinalText) {
      const uid = `${options.sessionId}:u${utteranceIndex}`;
      utteranceIndex += 1;
      lastFinalText = lastPartial;
      lastPartial = '';
      options.callbacks.onFinal?.(uid, lastFinalText);
    }
    if (vadSpeaking) {
      vadSpeaking = false;
      options.callbacks.onVad?.(false);
    }
    closeSocketQuietly(reason === 'cancelled');
    options.callbacks.onEnded?.(reason);
  };

  await new Promise<void>((resolveOpen, rejectOpen) => {
    let settled = false;
    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      closed = true;
      closeSocketQuietly(true);
      rejectOpen(
        new AiloraError('ERR_INTERNAL', 'DashScope ASR connection timed out', {
          details: { voice_code: 'VOICE_CLOUD_UNAVAILABLE' satisfies VoiceErrorCode },
        }),
      );
    }, CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();

    const failOpen = (code: VoiceErrorCode, message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      closed = true;
      closeSocketQuietly(true);
      rejectOpen(
        new AiloraError(
          code === 'VOICE_CLOUD_AUTH_FAILED' ? 'ERR_AUTH_UNAUTHENTICATED' : 'ERR_INTERNAL',
          message,
          { details: { voice_code: code } },
        ),
      );
    };

    ws.on('unexpected-response', (_req, res) => {
      const code = classifyCloudHttpError(res?.statusCode);
      const message =
        code === 'VOICE_CLOUD_AUTH_FAILED'
          ? `DashScope ASR authentication failed (HTTP ${res?.statusCode ?? 401})`
          : `DashScope ASR handshake rejected (HTTP ${res?.statusCode ?? 'unknown'})`;
      if (!settled) {
        failOpen(code, message);
      } else if (!closed) {
        options.callbacks.onError?.(code, message, code !== 'VOICE_CLOUD_AUTH_FAILED');
        finishSession('stopped', false);
      }
    });

    ws.on('error', (err) => {
      const msg = err instanceof Error ? err.message : 'DashScope ASR WebSocket error';
      const code = classifyDashscopeError('', msg);
      if (!settled) {
        failOpen(code, msg);
      } else if (!closed) {
        options.callbacks.onError?.(code, msg, code !== 'VOICE_CLOUD_AUTH_FAILED');
        finishSession('stopped', false);
      }
    });

    ws.on('open', () => {
      if (settled || closed) return;
      try {
        const transcription: Record<string, unknown> = {};
        if (normLang) transcription['language'] = normLang;
        if (cleanHotwords.length > 0) {
          transcription['corpus'] = { text: cleanHotwords.join(', ') };
        }
        ws.send(
          JSON.stringify({
            event_id: `evt_${randomUUID().slice(0, 12)}`,
            type: 'session.update',
            session: {
              modalities: ['text'],
              input_audio_format: 'pcm',
              sample_rate: VOICE_SAMPLE_RATE,
              input_audio_transcription: transcription,
              turn_detection: {
                type: 'server_vad',
                threshold: 0.2,
                silence_duration_ms: 800,
              },
            },
          }),
        );
      } catch (err) {
        failOpen(
          'VOICE_CLOUD_UNAVAILABLE',
          err instanceof Error ? err.message : 'Failed to initialize DashScope Realtime session',
        );
        return;
      }
      settled = true;
      clearTimeout(connectTimer);
      options.callbacks.onReady?.({ pass1: true, pass2: true });
      resolveOpen();
    });

    ws.on('message', (data) => {
      if (closed) return;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(cloudWsDataToString(data));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const evType = String(msg['type'] ?? '');
      if (evType === 'input_audio_buffer.speech_started') {
        if (!vadSpeaking) {
          vadSpeaking = true;
          options.callbacks.onVad?.(true);
        }
        return;
      }
      if (evType === 'input_audio_buffer.speech_stopped') {
        if (vadSpeaking) {
          vadSpeaking = false;
          options.callbacks.onVad?.(false);
        }
        return;
      }
      if (evType === 'conversation.item.input_audio_transcription.text') {
        const confirmed = typeof msg['text'] === 'string' ? msg['text'] : '';
        const stash = typeof msg['stash'] === 'string' ? msg['stash'] : '';
        const combined = `${confirmed}${stash}`.trim();
        if (combined && combined !== lastPartial) {
          lastPartial = combined;
          options.callbacks.onPartial?.(`${options.sessionId}:u${utteranceIndex}`, combined);
        }
        return;
      }
      if (
        evType === 'conversation.item.input_audio_transcription.delta' ||
        evType === 'conversation.item.input_audio_transcription.text.delta'
      ) {
        const delta = typeof msg['delta'] === 'string' ? msg['delta'] : '';
        if (delta) {
          const nextPartial = `${lastPartial}${delta}`.trim();
          if (nextPartial && nextPartial !== lastPartial) {
            lastPartial = nextPartial;
            options.callbacks.onPartial?.(`${options.sessionId}:u${utteranceIndex}`, nextPartial);
          }
        }
        return;
      }
      if (evType === 'conversation.item.input_audio_transcription.completed') {
        const transcript = String(msg['transcript'] ?? msg['text'] ?? '').trim();
        if (transcript) {
          const uid = `${options.sessionId}:u${utteranceIndex}`;
          utteranceIndex += 1;
          lastFinalText = transcript;
          lastPartial = '';
          options.callbacks.onFinal?.(uid, transcript);
        }
        return;
      }
      if (evType === 'session.finished') {
        finishSession('stopped', true);
        return;
      }
      if (evType === 'error') {
        const errObj =
          msg['error'] && typeof msg['error'] === 'object'
            ? (msg['error'] as Record<string, unknown>)
            : null;
        const errCodeRaw = String(errObj?.['code'] ?? msg['code'] ?? '');
        const errMessage = String(
          errObj?.['message'] ?? msg['message'] ?? 'DashScope ASR session error',
        );
        const code = classifyDashscopeError(errCodeRaw, errMessage);
        if (!settled) {
          failOpen(code, errMessage);
          return;
        }
        options.callbacks.onError?.(code, errMessage, code !== 'VOICE_CLOUD_AUTH_FAILED');
        finishSession('stopped', false);
      }
    });

    ws.on('close', (closeCode) => {
      if (!settled) {
        const code: VoiceErrorCode =
          closeCode === 1008 || closeCode === 4001 || closeCode === 4003
            ? 'VOICE_CLOUD_AUTH_FAILED'
            : 'VOICE_CLOUD_UNAVAILABLE';
        failOpen(code, `DashScope ASR closed before ready (code=${closeCode})`);
        return;
      }
      if (!closed) {
        if (!stopping && closeCode !== 1000 && closeCode !== 1005) {
          options.callbacks.onError?.(
            'VOICE_CLOUD_UNAVAILABLE',
            `DashScope ASR disconnected unexpectedly (code=${closeCode})`,
            true,
          );
        }
        finishSession('stopped', stopping);
      }
    });
  });

  const stop = () => {
    if (closed || stopping) return;
    stopping = true;
    try {
      // Under turn_detection.type = 'server_vad', DashScope treats input_audio_buffer.commit as
      // manual-mode only and responds with an error; send session.finish alone to flush cleanly.
      ws.send(
        JSON.stringify({
          event_id: `evt_${randomUUID().slice(0, 12)}`,
          type: 'session.finish',
        }),
      );
    } catch {
      finishSession('stopped', true);
      return;
    }
    stopTimer = setTimeout(() => {
      stopTimer = null;
      finishSession('stopped', true);
    }, STOP_FINALIZE_TIMEOUT_MS);
    stopTimer.unref?.();
  };

  return {
    sessionId: options.sessionId,
    pushPcm16: (chunk: Buffer) => {
      if (closed || stopping || chunk.byteLength === 0) return;
      if (chunk.byteLength > VOICE_MAX_PCM_FRAME_BYTES) {
        options.callbacks.onError?.(
          'VOICE_FRAME_TOO_LARGE',
          `Audio frame exceeds ${VOICE_MAX_PCM_FRAME_BYTES} bytes`,
          true,
        );
        return;
      }
      bytesReceived += chunk.byteLength;
      if (bytesReceived > MAX_UTTERANCE_BYTES) {
        options.callbacks.onError?.(
          'VOICE_DURATION_LIMIT',
          `Maximum dictation duration (${VOICE_MAX_UTTERANCE_SECONDS}s) reached`,
          true,
        );
        stop();
        return;
      }
      try {
        ws.send(
          JSON.stringify({
            event_id: `evt_${randomUUID().slice(0, 12)}`,
            type: 'input_audio_buffer.append',
            audio: chunk.toString('base64'),
          }),
        );
      } catch (err) {
        options.callbacks.onError?.(
          'VOICE_CLOUD_UNAVAILABLE',
          err instanceof Error ? err.message : 'Failed to stream audio to DashScope ASR',
          true,
        );
        finishSession('stopped', false);
      }
    },
    stop,
    cancel: () => {
      finishSession('cancelled', false);
    },
  };
}

async function openFunAsrRealtimeSession(
  options: DashscopeAsrSessionOptions,
): Promise<VoiceAsrSession> {
  const wsFactory = options.wsFactory ?? defaultCloudAsrWebSocketFactory;
  const wsUrl = options.wsUrl ?? DASHSCOPE_INFERENCE_WS_URL;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.apiKey}`,
  };
  if (options.workspaceId?.trim()) {
    headers['X-DashScope-WorkSpace'] = options.workspaceId.trim();
  }

  let ws: CloudAsrWebSocketLike;
  try {
    ws = wsFactory(wsUrl, { headers });
  } catch (err) {
    throw new AiloraError(
      'ERR_INTERNAL',
      err instanceof Error ? err.message : 'Failed to initialize DashScope Fun-ASR WebSocket',
      { details: { voice_code: 'VOICE_CLOUD_UNAVAILABLE' satisfies VoiceErrorCode } },
    );
  }

  const taskId = randomUUID().replace(/-/g, '');
  const normLang = normalizeCloudAsrLang(options.lang);
  const languageHints = normLang ? [normLang] : ['zh', 'en'];

  let closed = false;
  let stopping = false;
  let bytesReceived = 0;
  let utteranceIndex = 1;
  let lastPartial = '';
  let lastFinalText = '';
  let vadSpeaking = false;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;

  const clearStopTimer = () => {
    if (stopTimer !== null) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
  };

  const closeSocketQuietly = (terminate = false) => {
    try {
      if (terminate && ws.terminate) ws.terminate();
      else ws.close();
    } catch {
      // ignore close errors
    }
  };

  const finishSession = (reason: 'stopped' | 'cancelled', flushPartial = false) => {
    if (closed) return;
    closed = true;
    clearStopTimer();
    if (flushPartial && lastPartial && lastPartial !== lastFinalText) {
      const uid = `${options.sessionId}:u${utteranceIndex}`;
      utteranceIndex += 1;
      lastFinalText = lastPartial;
      lastPartial = '';
      options.callbacks.onFinal?.(uid, lastFinalText);
    }
    if (vadSpeaking) {
      vadSpeaking = false;
      options.callbacks.onVad?.(false);
    }
    closeSocketQuietly(reason === 'cancelled');
    options.callbacks.onEnded?.(reason);
  };

  await new Promise<void>((resolveOpen, rejectOpen) => {
    let settled = false;
    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      closed = true;
      closeSocketQuietly(true);
      rejectOpen(
        new AiloraError('ERR_INTERNAL', 'DashScope Fun-ASR task startup timed out', {
          details: { voice_code: 'VOICE_CLOUD_UNAVAILABLE' satisfies VoiceErrorCode },
        }),
      );
    }, CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();

    const failOpen = (code: VoiceErrorCode, message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      closed = true;
      closeSocketQuietly(true);
      rejectOpen(
        new AiloraError(
          code === 'VOICE_CLOUD_AUTH_FAILED' ? 'ERR_AUTH_UNAUTHENTICATED' : 'ERR_INTERNAL',
          message,
          { details: { voice_code: code } },
        ),
      );
    };

    ws.on('unexpected-response', (_req, res) => {
      const code = classifyCloudHttpError(res?.statusCode);
      const message =
        code === 'VOICE_CLOUD_AUTH_FAILED'
          ? `DashScope Fun-ASR authentication failed (HTTP ${res?.statusCode ?? 401})`
          : `DashScope Fun-ASR handshake rejected (HTTP ${res?.statusCode ?? 'unknown'})`;
      if (!settled) {
        failOpen(code, message);
      } else if (!closed) {
        options.callbacks.onError?.(code, message, code !== 'VOICE_CLOUD_AUTH_FAILED');
        finishSession('stopped', false);
      }
    });

    ws.on('error', (err) => {
      const msg = err instanceof Error ? err.message : 'DashScope Fun-ASR WebSocket error';
      const code = classifyDashscopeError('', msg);
      if (!settled) {
        failOpen(code, msg);
      } else if (!closed) {
        options.callbacks.onError?.(code, msg, code !== 'VOICE_CLOUD_AUTH_FAILED');
        finishSession('stopped', false);
      }
    });

    ws.on('open', () => {
      if (closed) return;
      try {
        ws.send(
          JSON.stringify({
            header: {
              action: 'run-task',
              task_id: taskId,
              streaming: 'duplex',
            },
            payload: {
              task_group: 'audio',
              task: 'asr',
              function: 'recognition',
              model: 'fun-asr-realtime',
              parameters: {
                format: 'pcm',
                sample_rate: VOICE_SAMPLE_RATE,
                language_hints: languageHints,
              },
              // Fun-ASR Realtime requires pre-registered `vocabulary_id` rather than inline hotword
              // strings; `options.hotwords` are applied during Pass-3 post-correction instead.
              input: {},
            },
          }),
        );
      } catch (err) {
        failOpen(
          'VOICE_CLOUD_UNAVAILABLE',
          err instanceof Error ? err.message : 'Failed to send Fun-ASR run-task frame',
        );
      }
    });

    ws.on('message', (data) => {
      if (closed) return;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(cloudWsDataToString(data));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const header =
        msg['header'] && typeof msg['header'] === 'object'
          ? (msg['header'] as Record<string, unknown>)
          : null;
      const event = String(header?.['event'] ?? '');

      if (event === 'task-started') {
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          options.callbacks.onReady?.({ pass1: true, pass2: true });
          resolveOpen();
        }
        return;
      }

      if (event === 'result-generated') {
        const payload =
          msg['payload'] && typeof msg['payload'] === 'object'
            ? (msg['payload'] as Record<string, unknown>)
            : null;
        const output =
          payload?.['output'] && typeof payload['output'] === 'object'
            ? (payload['output'] as Record<string, unknown>)
            : null;
        const sentence =
          output?.['sentence'] && typeof output['sentence'] === 'object'
            ? (output['sentence'] as Record<string, unknown>)
            : null;
        const text = typeof sentence?.['text'] === 'string' ? sentence['text'].trim() : '';
        const sentenceEnd = sentence?.['sentence_end'] === true;

        if (sentenceEnd) {
          if (text) {
            const uid = `${options.sessionId}:u${utteranceIndex}`;
            utteranceIndex += 1;
            lastFinalText = text;
            lastPartial = '';
            options.callbacks.onFinal?.(uid, text);
          }
          if (vadSpeaking) {
            vadSpeaking = false;
            options.callbacks.onVad?.(false);
          }
        } else if (text && text !== lastPartial) {
          if (!vadSpeaking) {
            vadSpeaking = true;
            options.callbacks.onVad?.(true);
          }
          lastPartial = text;
          options.callbacks.onPartial?.(`${options.sessionId}:u${utteranceIndex}`, text);
        }
        return;
      }

      if (event === 'task-finished') {
        finishSession('stopped', true);
        return;
      }

      if (event === 'task-failed') {
        const errCodeRaw = String(header?.['error_code'] ?? '');
        const errMessage = String(header?.['error_message'] ?? 'DashScope Fun-ASR task failed');
        const code = classifyDashscopeError(errCodeRaw, errMessage);
        if (!settled) {
          failOpen(code, errMessage);
          return;
        }
        options.callbacks.onError?.(code, errMessage, code !== 'VOICE_CLOUD_AUTH_FAILED');
        finishSession('stopped', false);
      }
    });

    ws.on('close', (closeCode) => {
      if (!settled) {
        const code: VoiceErrorCode =
          closeCode === 1008 || closeCode === 4001 || closeCode === 4003
            ? 'VOICE_CLOUD_AUTH_FAILED'
            : 'VOICE_CLOUD_UNAVAILABLE';
        failOpen(code, `DashScope Fun-ASR closed before task-started (code=${closeCode})`);
        return;
      }
      if (!closed) {
        if (!stopping && closeCode !== 1000 && closeCode !== 1005) {
          options.callbacks.onError?.(
            'VOICE_CLOUD_UNAVAILABLE',
            `DashScope Fun-ASR disconnected unexpectedly (code=${closeCode})`,
            true,
          );
        }
        finishSession('stopped', stopping);
      }
    });
  });

  const stop = () => {
    if (closed || stopping) return;
    stopping = true;
    try {
      ws.send(
        JSON.stringify({
          header: {
            action: 'finish-task',
            task_id: taskId,
            streaming: 'duplex',
          },
          payload: {
            input: {},
          },
        }),
      );
    } catch {
      finishSession('stopped', true);
      return;
    }
    stopTimer = setTimeout(() => {
      stopTimer = null;
      finishSession('stopped', true);
    }, STOP_FINALIZE_TIMEOUT_MS);
    stopTimer.unref?.();
  };

  return {
    sessionId: options.sessionId,
    pushPcm16: (chunk: Buffer) => {
      if (closed || stopping || chunk.byteLength === 0) return;
      if (chunk.byteLength > VOICE_MAX_PCM_FRAME_BYTES) {
        options.callbacks.onError?.(
          'VOICE_FRAME_TOO_LARGE',
          `Audio frame exceeds ${VOICE_MAX_PCM_FRAME_BYTES} bytes`,
          true,
        );
        return;
      }
      bytesReceived += chunk.byteLength;
      if (bytesReceived > MAX_UTTERANCE_BYTES) {
        options.callbacks.onError?.(
          'VOICE_DURATION_LIMIT',
          `Maximum dictation duration (${VOICE_MAX_UTTERANCE_SECONDS}s) reached`,
          true,
        );
        stop();
        return;
      }
      try {
        ws.send(chunk);
      } catch (err) {
        options.callbacks.onError?.(
          'VOICE_CLOUD_UNAVAILABLE',
          err instanceof Error ? err.message : 'Failed to stream audio to DashScope Fun-ASR',
          true,
        );
        finishSession('stopped', false);
      }
    },
    stop,
    cancel: () => {
      finishSession('cancelled', false);
    },
  };
}

/**
 * Opens an explicit opt-in Alibaba Cloud Bailian DashScope streaming ASR session (ADR-0117).
 * Supports both `qwen3-asr-flash-realtime` (Realtime API) and `fun-asr-realtime` (Inference API).
 */
export async function openDashscopeAsrSession(
  options: DashscopeAsrSessionOptions,
): Promise<VoiceAsrSession> {
  const model = options.model ?? DEFAULT_DASHSCOPE_MODEL;
  if (model === 'fun-asr-realtime') {
    return openFunAsrRealtimeSession(options);
  }
  return openQwenRealtimeSession(options);
}

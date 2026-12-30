import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  AiloraError,
  VOICE_MAX_HOTWORD_LEN,
  VOICE_MAX_HOTWORDS,
  VOICE_MAX_PCM_FRAME_BYTES,
  VOICE_MAX_UTTERANCE_SECONDS,
  VOICE_SAMPLE_RATE,
  hasForbiddenVoiceControlChar,
  type VoiceErrorCode,
} from '@ailora/protocol';
import {
  DEFAULT_VOLCENGINE_RESOURCE_ID,
  classifyCloudHttpError,
  cloudWsDataToBuffer,
  defaultCloudAsrWebSocketFactory,
  normalizeCloudAsrLang,
  type CloudAsrSessionCallbacks,
  type CloudAsrWebSocketFactory,
  type CloudAsrWebSocketLike,
} from './cloud-asr-types.js';
import type { VoiceAsrSession } from './sidecar-manager.js';

export const VOLCENGINE_ASR_WS_URL = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel';

const PROTO_VERSION = 0x1;
const HEADER_SIZE = 0x1;
const MSG_FULL_CLIENT_REQUEST = 0x1;
const MSG_AUDIO_ONLY_REQUEST = 0x2;
const MSG_FULL_SERVER_RESPONSE = 0x9;
const MSG_SERVER_ERROR_RESPONSE = 0xf;

const FLAG_NONE = 0x0;
const FLAG_POS_SEQUENCE = 0x1;
const FLAG_LAST_NO_SEQ = 0x2;
const FLAG_NEG_SEQUENCE = 0x3;

const SER_NONE = 0x0;
const SER_JSON = 0x1;
const COMP_NONE = 0x0;
const COMP_GZIP = 0x1;

const CONNECT_TIMEOUT_MS = 10_000;
const STOP_FINALIZE_TIMEOUT_MS = 4_000;
const MAX_UTTERANCE_BYTES = VOICE_MAX_UTTERANCE_SECONDS * VOICE_SAMPLE_RATE * 2;

export interface VolcengineAsrSessionOptions {
  readonly sessionId: string;
  readonly accessToken: string;
  readonly appId?: string | undefined;
  readonly resourceId?: string | undefined;
  readonly cluster?: string | undefined;
  readonly lang?: string | undefined;
  readonly hotwords?: readonly string[] | undefined;
  readonly wsUrl?: string | undefined;
  readonly wsFactory?: CloudAsrWebSocketFactory | undefined;
  readonly callbacks: CloudAsrSessionCallbacks;
}

export type DecodedVolcengineServerFrame =
  | {
      readonly kind: 'response';
      readonly sequence: number | undefined;
      readonly isLast: boolean;
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly kind: 'error';
      readonly errorCode: number;
      readonly message: string;
    };

function buildVolcengineHeader(
  msgType: number,
  msgFlags: number,
  serialization: number,
  compression: number,
): Buffer {
  return Buffer.from([
    ((PROTO_VERSION & 0x0f) << 4) | (HEADER_SIZE & 0x0f),
    ((msgType & 0x0f) << 4) | (msgFlags & 0x0f),
    ((serialization & 0x0f) << 4) | (compression & 0x0f),
    0x00,
  ]);
}

/**
 * Encodes a Volcengine Seed-ASR 2.0 v3 Full Client Request frame (4-byte header + gzipped JSON).
 */
export function encodeVolcengineFullClientRequest(payload: Record<string, unknown>): Buffer {
  const header = buildVolcengineHeader(MSG_FULL_CLIENT_REQUEST, FLAG_NONE, SER_JSON, COMP_GZIP);
  const body = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, size, body]);
}

/**
 * Encodes a Volcengine Seed-ASR 2.0 v3 Audio-Only Request frame (gzipped PCM16LE).
 * When `isLast` is true, sets `flags = 0x2` (final negative/last packet without sequence).
 */
export function encodeVolcengineAudioRequest(pcm: Buffer, isLast: boolean): Buffer {
  const header = buildVolcengineHeader(
    MSG_AUDIO_ONLY_REQUEST,
    isLast ? FLAG_LAST_NO_SEQ : FLAG_NONE,
    SER_NONE,
    COMP_GZIP,
  );
  const body = gzipSync(pcm);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, size, body]);
}

/**
 * Decodes a Volcengine Seed-ASR 2.0 v3 binary server frame (`0x09` response or `0x0f` error).
 */
export function decodeVolcengineServerFrame(frame: Buffer): DecodedVolcengineServerFrame | null {
  if (frame.length < 4) return null;
  const headerSizeBytes = (frame[0]! & 0x0f) * 4;
  if (headerSizeBytes < 4 || headerSizeBytes > frame.length) return null;
  const msgType = (frame[1]! >> 4) & 0x0f;
  const msgFlags = frame[1]! & 0x0f;
  const serialization = (frame[2]! >> 4) & 0x0f;
  const compression = frame[2]! & 0x0f;

  let offset = headerSizeBytes;

  if (msgType === MSG_SERVER_ERROR_RESPONSE) {
    const errorCode = offset + 4 <= frame.length ? frame.readUInt32BE(offset) : 0;
    offset += 4;
    const msgSize = offset + 4 <= frame.length ? frame.readUInt32BE(offset) : 0;
    offset += 4;
    const rawSlice =
      msgSize > 0 && offset + msgSize <= frame.length
        ? frame.subarray(offset, offset + msgSize)
        : frame.subarray(Math.min(offset, frame.length));
    let decodedBytes = rawSlice;
    if (compression === COMP_GZIP && rawSlice.length > 0) {
      try {
        decodedBytes = gunzipSync(rawSlice);
      } catch {
        decodedBytes = rawSlice;
      }
    }
    let message = decodedBytes.toString('utf8').trim();
    if (message.startsWith('{')) {
      try {
        const parsed = JSON.parse(message) as { message?: unknown; error?: unknown };
        if (typeof parsed.message === 'string' && parsed.message.trim()) {
          message = parsed.message.trim();
        } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
          message = parsed.error.trim();
        }
      } catch {
        // keep raw text
      }
    }
    return {
      kind: 'error',
      errorCode,
      message: message || `Volcengine ASR error (code=${errorCode})`,
    };
  }

  if (msgType === MSG_FULL_SERVER_RESPONSE) {
    let sequence: number | undefined;
    if (msgFlags === FLAG_POS_SEQUENCE || msgFlags === FLAG_NEG_SEQUENCE) {
      if (offset + 4 > frame.length) return null;
      sequence = frame.readInt32BE(offset);
      offset += 4;
    }
    const isLast =
      msgFlags === FLAG_LAST_NO_SEQ ||
      msgFlags === FLAG_NEG_SEQUENCE ||
      (sequence !== undefined && sequence < 0);

    if (offset + 4 > frame.length) {
      return { kind: 'response', sequence, isLast, payload: {} };
    }
    const payloadSize = frame.readUInt32BE(offset);
    offset += 4;
    const rawSlice =
      payloadSize > 0 && offset + payloadSize <= frame.length
        ? frame.subarray(offset, offset + payloadSize)
        : frame.subarray(Math.min(offset, frame.length));
    let payloadBytes = rawSlice;
    if (compression === COMP_GZIP && rawSlice.length > 0) {
      try {
        payloadBytes = gunzipSync(rawSlice);
      } catch {
        return null;
      }
    }
    let payload: Record<string, unknown> = {};
    if ((serialization === SER_JSON || serialization === COMP_NONE) && payloadBytes.length > 0) {
      try {
        const parsed: unknown = JSON.parse(payloadBytes.toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = {};
      }
    }
    return { kind: 'response', sequence, isLast, payload };
  }

  return null;
}

function classifyVolcengineErrorFrame(errorCode: number, message: string): VoiceErrorCode {
  if (
    errorCode === 401 ||
    errorCode === 403 ||
    errorCode === 45000010 ||
    errorCode === 45000011 ||
    errorCode === 45000030 ||
    (errorCode >= 40100000 && errorCode < 40400000) ||
    /(?:auth|unauthoriz|forbidden|token|access[_ -]?key|api[_ -]?key|permission|signature|credential|invalid app)/i.test(
      message,
    )
  ) {
    return 'VOICE_CLOUD_AUTH_FAILED';
  }
  return 'VOICE_CLOUD_UNAVAILABLE';
}

function buildVolcengineHeaders(input: {
  readonly accessToken: string;
  readonly appId?: string | undefined;
  readonly resourceId?: string | undefined;
  readonly connectId: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Api-Resource-Id': input.resourceId?.trim() || DEFAULT_VOLCENGINE_RESOURCE_ID,
    'X-Api-Connect-Id': input.connectId,
  };
  const trimmedAppId = input.appId?.trim();
  if (trimmedAppId) {
    headers['X-Api-App-Key'] = trimmedAppId;
    headers['X-Api-Access-Key'] = input.accessToken;
  } else {
    headers['X-Api-Key'] = input.accessToken;
  }
  return headers;
}

function buildVolcengineStartPayload(input: {
  readonly sessionId: string;
  readonly lang?: string | undefined;
  readonly hotwords?: readonly string[] | undefined;
  readonly cluster?: string | undefined;
}): Record<string, unknown> {
  const normLang = normalizeCloudAsrLang(input.lang);
  const cleanHotwords = (input.hotwords ?? [])
    .map((w) => w.trim())
    .filter(
      (w) => w.length > 0 && w.length <= VOICE_MAX_HOTWORD_LEN && !hasForbiddenVoiceControlChar(w),
    )
    .slice(0, VOICE_MAX_HOTWORDS);

  const requestObj: Record<string, unknown> = {
    model_name: 'bigmodel',
    enable_itn: true,
    enable_punc: true,
    show_utterances: true,
  };
  if (cleanHotwords.length > 0) {
    requestObj['corpus'] = {
      context: JSON.stringify({
        hotwords: cleanHotwords.map((word) => ({ word })),
      }),
    };
  }

  return {
    user: { uid: input.sessionId },
    ...(input.cluster?.trim() ? { app: { cluster: input.cluster.trim() } } : {}),
    audio: {
      format: 'pcm',
      codec: 'raw',
      rate: VOICE_SAMPLE_RATE,
      bits: 16,
      channel: 1,
      ...(normLang ? { language: normLang } : {}),
    },
    request: requestObj,
  };
}

/**
 * Opens an explicit opt-in Volcengine Seed-ASR 2.0 streaming session over v3 binary WebSocket (ADR-0117).
 * Audio stays strictly in memory (zero disk persistence) and failures fail closed with explicit codes.
 */
export async function openVolcengineAsrSession(
  options: VolcengineAsrSessionOptions,
): Promise<VoiceAsrSession> {
  const wsFactory = options.wsFactory ?? defaultCloudAsrWebSocketFactory;
  const connectId = randomUUID();
  const headers = buildVolcengineHeaders({
    accessToken: options.accessToken,
    appId: options.appId,
    resourceId: options.resourceId,
    connectId,
  });
  const wsUrl = options.wsUrl ?? VOLCENGINE_ASR_WS_URL;

  let ws: CloudAsrWebSocketLike;
  try {
    ws = wsFactory(wsUrl, { headers });
  } catch (err) {
    throw new AiloraError(
      'ERR_INTERNAL',
      err instanceof Error ? err.message : 'Failed to initialize Volcengine ASR WebSocket',
      { details: { voice_code: 'VOICE_CLOUD_UNAVAILABLE' satisfies VoiceErrorCode } },
    );
  }

  let closed = false;
  let stopping = false;
  let bytesReceived = 0;
  let utteranceIndex = 1;
  let emittedDefiniteCount = 0;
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
      if (terminate && ws.terminate) {
        ws.terminate();
      } else {
        ws.close();
      }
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

  const handleServerPayload = (payload: Record<string, unknown>, isLast: boolean) => {
    const resultObj =
      payload['result'] && typeof payload['result'] === 'object'
        ? (payload['result'] as Record<string, unknown>)
        : null;
    if (!resultObj) {
      if (isLast) finishSession('stopped', true);
      return;
    }

    const utterancesRaw = Array.isArray(resultObj['utterances'])
      ? (resultObj['utterances'] as Array<Record<string, unknown>>)
      : null;

    if (utterancesRaw && utterancesRaw.length > 0) {
      const definites: string[] = [];
      let latestPending = '';
      for (const item of utterancesRaw) {
        const text = typeof item['text'] === 'string' ? item['text'].trim() : '';
        if (!text) continue;
        if (item['definite'] === true) {
          definites.push(text);
        } else {
          latestPending = text;
        }
      }
      if (definites.length > emittedDefiniteCount) {
        for (let i = emittedDefiniteCount; i < definites.length; i += 1) {
          const text = definites[i]!;
          const uid = `${options.sessionId}:u${utteranceIndex}`;
          utteranceIndex += 1;
          lastFinalText = text;
          lastPartial = '';
          options.callbacks.onFinal?.(uid, text);
        }
        emittedDefiniteCount = definites.length;
      }
      if (latestPending && latestPending !== lastPartial) {
        if (!vadSpeaking) {
          vadSpeaking = true;
          options.callbacks.onVad?.(true);
        }
        lastPartial = latestPending;
        options.callbacks.onPartial?.(`${options.sessionId}:u${utteranceIndex}`, latestPending);
      }
      if (isLast) {
        finishSession('stopped', true);
      }
      return;
    }

    const fullText = typeof resultObj['text'] === 'string' ? resultObj['text'].trim() : '';
    if (isLast) {
      if (fullText && fullText !== lastFinalText) {
        const uid = `${options.sessionId}:u${utteranceIndex}`;
        utteranceIndex += 1;
        lastFinalText = fullText;
        lastPartial = '';
        options.callbacks.onFinal?.(uid, fullText);
      }
      finishSession('stopped', false);
      return;
    }
    if (fullText && fullText !== lastPartial) {
      if (!vadSpeaking) {
        vadSpeaking = true;
        options.callbacks.onVad?.(true);
      }
      lastPartial = fullText;
      options.callbacks.onPartial?.(`${options.sessionId}:u${utteranceIndex}`, fullText);
    }
  };

  await new Promise<void>((resolveOpen, rejectOpen) => {
    let settled = false;
    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      closed = true;
      closeSocketQuietly(true);
      rejectOpen(
        new AiloraError('ERR_INTERNAL', 'Volcengine ASR connection timed out', {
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
          ? `Volcengine ASR authentication failed (HTTP ${res?.statusCode ?? 401})`
          : `Volcengine ASR handshake rejected (HTTP ${res?.statusCode ?? 'unknown'})`;
      if (!settled) {
        failOpen(code, message);
      } else if (!closed) {
        options.callbacks.onError?.(code, message, code !== 'VOICE_CLOUD_AUTH_FAILED');
        finishSession('stopped', false);
      }
    });

    ws.on('error', (err) => {
      const msg = err instanceof Error ? err.message : 'Volcengine ASR WebSocket error';
      const code: VoiceErrorCode = /(?:401|403|unauthoriz|forbidden)/i.test(msg)
        ? 'VOICE_CLOUD_AUTH_FAILED'
        : 'VOICE_CLOUD_UNAVAILABLE';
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
        const startFrame = encodeVolcengineFullClientRequest(
          buildVolcengineStartPayload({
            sessionId: options.sessionId,
            lang: options.lang,
            hotwords: options.hotwords,
            cluster: options.cluster,
          }),
        );
        ws.send(startFrame);
      } catch (err) {
        failOpen(
          'VOICE_CLOUD_UNAVAILABLE',
          err instanceof Error ? err.message : 'Failed to send Volcengine start frame',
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
      const buf = cloudWsDataToBuffer(data);
      const decoded = decodeVolcengineServerFrame(buf);
      if (!decoded) return;
      if (decoded.kind === 'error') {
        const code = classifyVolcengineErrorFrame(decoded.errorCode, decoded.message);
        if (!settled) {
          failOpen(code, decoded.message);
          return;
        }
        options.callbacks.onError?.(code, decoded.message, code !== 'VOICE_CLOUD_AUTH_FAILED');
        finishSession('stopped', false);
        return;
      }
      handleServerPayload(decoded.payload, decoded.isLast);
    });

    ws.on('close', (closeCode) => {
      if (!settled) {
        const code: VoiceErrorCode =
          closeCode === 1008 || closeCode === 4001 || closeCode === 4003
            ? 'VOICE_CLOUD_AUTH_FAILED'
            : 'VOICE_CLOUD_UNAVAILABLE';
        failOpen(code, `Volcengine ASR closed before ready (code=${closeCode})`);
        return;
      }
      if (!closed) {
        if (!stopping && closeCode !== 1000 && closeCode !== 1005) {
          options.callbacks.onError?.(
            'VOICE_CLOUD_UNAVAILABLE',
            `Volcengine ASR disconnected unexpectedly (code=${closeCode})`,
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
      ws.send(encodeVolcengineAudioRequest(Buffer.alloc(0), true));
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
        ws.send(encodeVolcengineAudioRequest(chunk, false));
      } catch (err) {
        options.callbacks.onError?.(
          'VOICE_CLOUD_UNAVAILABLE',
          err instanceof Error ? err.message : 'Failed to stream audio to Volcengine ASR',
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

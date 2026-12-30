import WebSocket from 'ws';
import type { VoiceDashscopeModel, VoiceErrorCode } from '@ailora/protocol';
import type { VoiceSidecarSessionCallbacks } from './sidecar-manager.js';

export const VOICE_VOLCENGINE_CRED_HANDLE = 'cred://model_voice_volcengine';
export const VOICE_DASHSCOPE_CRED_HANDLE = 'cred://model_voice_dashscope';
export const DEFAULT_VOLCENGINE_RESOURCE_ID = 'volc.seedasr.sauc.duration';
export const DEFAULT_DASHSCOPE_MODEL: VoiceDashscopeModel = 'qwen3-asr-flash-realtime';

export type CloudAsrWsRawData = Buffer | ArrayBuffer | readonly Buffer[] | string;

export interface CloudAsrUnexpectedResponse {
  readonly statusCode?: number | undefined;
  readonly statusMessage?: string | undefined;
}

/**
 * Minimal WebSocket surface used by opt-in cloud streaming ASR adapters (ADR-0117).
 * Satisfied directly by `ws` in production and mock sockets in deterministic unit tests.
 */
export interface CloudAsrWebSocketLike {
  readonly readyState: number;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: CloudAsrWsRawData, isBinary?: boolean) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  on(
    event: 'unexpected-response',
    listener: (req: unknown, res: CloudAsrUnexpectedResponse) => void,
  ): this;
}

export type CloudAsrWebSocketFactory = (
  url: string,
  options: { readonly headers: Readonly<Record<string, string>> },
) => CloudAsrWebSocketLike;

export type CloudAsrSessionCallbacks = VoiceSidecarSessionCallbacks;

export function defaultCloudAsrWebSocketFactory(
  url: string,
  options: { readonly headers: Readonly<Record<string, string>> },
): CloudAsrWebSocketLike {
  return new WebSocket(url, {
    headers: { ...options.headers },
  }) as unknown as CloudAsrWebSocketLike;
}

export function cloudWsDataToBuffer(data: CloudAsrWsRawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.alloc(0);
}

export function cloudWsDataToString(data: CloudAsrWsRawData): string {
  if (typeof data === 'string') return data;
  return cloudWsDataToBuffer(data).toString('utf8');
}

export function normalizeCloudAsrLang(lang?: string): string | undefined {
  if (!lang) return undefined;
  const norm = lang.trim().toLowerCase().replace(/_/g, '-');
  if (!norm || norm === 'auto') return undefined;
  if (norm === 'yue' || norm.startsWith('yue-')) return 'yue';
  if (norm === 'zh' || norm.startsWith('zh-')) return 'zh';
  if (norm === 'en' || norm.startsWith('en-')) return 'en';
  if (norm === 'ja' || norm.startsWith('ja-')) return 'ja';
  if (norm === 'ko' || norm.startsWith('ko-')) return 'ko';
  return norm.split('-')[0] || undefined;
}

export function classifyCloudHttpError(statusCode?: number): VoiceErrorCode {
  if (statusCode === 401 || statusCode === 403) {
    return 'VOICE_CLOUD_AUTH_FAILED';
  }
  return 'VOICE_CLOUD_UNAVAILABLE';
}

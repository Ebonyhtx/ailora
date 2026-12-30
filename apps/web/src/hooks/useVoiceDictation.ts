import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  VoiceStatusPayloadSchema,
  VoiceWsServerFrameSchema,
  type VoiceErrorCode,
  type VoiceInputMode,
} from '@ailora/protocol';
import { ailoraApi } from '../lib/api.js';
import {
  EMPTY_VOICE_AUDIO_LEVEL,
  VoiceCaptureError,
  startVoicePcmCapture,
  type VoiceAudioLevelFrame,
  type VoiceCaptureErrorCode,
  type VoicePcmCaptureHandle,
} from '../lib/voice-capture.js';
import type { LocaleCode } from '../lib/types.js';

export const VOICE_CONFIG_UPDATED_EVENT = 'ailora:voice-config-updated';

export function notifyVoiceConfigUpdated(inputMode: VoiceInputMode): void {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ readonly inputMode: VoiceInputMode }>(VOICE_CONFIG_UPDATED_EVENT, {
      detail: { inputMode },
    }),
  );
}

export type VoiceDictationState = 'idle' | 'listening' | 'polishing';

export interface AnchoredDraftRange {
  readonly start: number;
  readonly end: number;
}

export type VoiceDictationErrorKind = VoiceErrorCode | VoiceCaptureErrorCode | 'VOICE_WS_FAILED';

/**
 * Splices a dictation transcript segment into `currentText` at `[range.start, range.end]`,
 * returning the updated text and updated anchored range covering the inserted segment.
 * Adds a separating space only when inserting into non-empty non-whitespace Latin/numeric context.
 */
export function applyAnchoredDraftSegment(
  currentText: string,
  range: AnchoredDraftRange,
  segment: string,
): { readonly text: string; readonly range: AnchoredDraftRange } {
  const safeStart = Math.max(0, Math.min(range.start, currentText.length));
  const safeEnd = Math.max(safeStart, Math.min(range.end, currentText.length));
  const before = currentText.slice(0, safeStart);
  const after = currentText.slice(safeEnd);
  const trimmed = segment.trim();
  if (!trimmed) {
    return {
      text: `${before}${after}`,
      range: { start: safeStart, end: safeStart },
    };
  }
  const needsLeadingSpace =
    before.length > 0 &&
    !/\s$/.test(before) &&
    /[A-Za-z0-9]$/.test(before) &&
    /^[A-Za-z0-9]/.test(trimmed);
  const inserted = needsLeadingSpace ? ` ${trimmed}` : trimmed;
  const nextStart = safeStart + (needsLeadingSpace ? 1 : 0);
  const nextEnd = nextStart + trimmed.length;
  return {
    text: `${before}${inserted}${after}`,
    range: { start: nextStart, end: nextEnd },
  };
}

export interface UseVoiceDictationOptions {
  readonly locale: LocaleCode;
  readonly threadId?: string | undefined;
  readonly onError: (kind: VoiceDictationErrorKind) => void;
  readonly getSelectionAnchor: () => AnchoredDraftRange;
  readonly getCurrentText: () => string;
  readonly setComposerText: (nextText: string) => void;
  /** Optional injection for deterministic unit tests (defaults to browser WebSocket + AudioWorklet). */
  readonly createWebSocket?: ((url: string) => WebSocket) | undefined;
  readonly startCapture?: typeof startVoicePcmCapture | undefined;
  readonly initialInputMode?: VoiceInputMode | undefined;
  readonly fetchVoiceStatus?: (() => Promise<unknown>) | undefined;
}

export interface UseVoiceDictationReturn {
  readonly state: VoiceDictationState;
  readonly recording: boolean;
  readonly polishing: boolean;
  readonly frozenByManualEdit: boolean;
  readonly pausedByManualEdit: boolean;
  readonly inputMode: VoiceInputMode;
  readonly audioLevelRef: MutableRefObject<VoiceAudioLevelFrame>;
  readonly toggle: () => void;
  readonly pressStart: () => void;
  readonly pressEnd: () => void;
  readonly stop: () => void;
  readonly cancel: () => void;
  /** Stops and discards in-flight dictation without rolling back the current draft (used on send/replace). */
  readonly discard: () => void;
  readonly resetAnchor: () => void;
  readonly notifyUserEdit: () => void;
  readonly applyDictationSegment: (segment: string, isFinal: boolean) => void;
}

const POLISHING_FAILSAFE_TIMEOUT_MS = 6_000;

function buildVoiceWsUrl(ticket?: string): string {
  if (typeof window === 'undefined') return 'ws://localhost/ws/voice';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${proto}//${window.location.host}/ws/voice`;
  return ticket ? `${base}?ticket=${encodeURIComponent(ticket)}` : base;
}

function makeVoiceSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `vs_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  return `vs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Local-first streaming voice dictation hook (ADR-0094 / ADR-0095).
 * Streams 16 kHz mono Int16LE PCM over authenticated `/ws/voice` to Ailora's local sidecar,
 * runs the 3-state machine (`idle` -> `listening` -> `polishing`), tracks per-utterance anchored
 * `[start, end]` ranges for live partial -> final -> corrected replacement, freezes immediately
 * on manual user edits, and supports Escape/Cancel rollback. Zero silent cloud fallback.
 */
export function useVoiceDictation({
  locale,
  threadId,
  onError,
  getSelectionAnchor,
  getCurrentText,
  setComposerText,
  createWebSocket,
  startCapture = startVoicePcmCapture,
  initialInputMode = 'toggle',
  fetchVoiceStatus,
}: UseVoiceDictationOptions): UseVoiceDictationReturn {
  const [state, setState] = useState<VoiceDictationState>('idle');
  const [frozenByManualEdit, setFrozenByManualEdit] = useState(false);
  const [inputMode, setInputMode] = useState<VoiceInputMode>(initialInputMode);

  const audioLevelRef = useRef<VoiceAudioLevelFrame>(EMPTY_VOICE_AUDIO_LEVEL);
  const stateRef = useRef<VoiceDictationState>('idle');
  const threadIdRef = useRef<string | undefined>(threadId);
  threadIdRef.current = threadId;
  const fetchVoiceStatusRef = useRef(fetchVoiceStatus);
  fetchVoiceStatusRef.current = fetchVoiceStatus;
  const wsRef = useRef<WebSocket | null>(null);
  const captureRef = useRef<VoicePcmCaptureHandle | null>(null);
  const captureAbortRef = useRef<AbortController | null>(null);
  const polishingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const sessionSeqRef = useRef(0);
  const preSessionTextRef = useRef<string | null>(null);
  const stoppingRef = useRef(false);

  // Per-utterance anchors so Pass-2 final & Pass-3 corrected replace the exact dictated span
  // and shift subsequent utterance anchors whenever an earlier span changes length.
  const activeUtteranceIdRef = useRef<string | null>(null);
  const utteranceAnchorsRef = useRef<Map<string, AnchoredDraftRange>>(new Map());
  const sessionInsertPosRef = useRef<AnchoredDraftRange | null>(null);
  const anchorRangeRef = useRef<AnchoredDraftRange | null>(null);
  const frozenRef = useRef(false);
  const pendingPolishCountRef = useRef(0);

  const updateState = useCallback((next: VoiceDictationState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const clearPolishingTimer = useCallback(() => {
    if (polishingTimerRef.current !== null) {
      clearTimeout(polishingTimerRef.current);
      polishingTimerRef.current = null;
    }
  }, []);

  const resetAnchor = useCallback(() => {
    activeUtteranceIdRef.current = null;
    anchorRangeRef.current = null;
    sessionInsertPosRef.current = null;
    utteranceAnchorsRef.current.clear();
    frozenRef.current = false;
    pendingPolishCountRef.current = 0;
    setFrozenByManualEdit(false);
  }, []);

  const notifyUserEdit = useCallback(() => {
    if (
      (anchorRangeRef.current !== null ||
        utteranceAnchorsRef.current.size > 0 ||
        stateRef.current !== 'idle') &&
      !frozenRef.current
    ) {
      frozenRef.current = true;
      setFrozenByManualEdit(true);
    }
  }, []);

  const applyDictationSegment = useCallback(
    (segment: string, isFinal: boolean) => {
      if (frozenRef.current) {
        if (isFinal) {
          resetAnchor();
        }
        return;
      }
      const prev = getCurrentText();
      const baseRange = anchorRangeRef.current ?? getSelectionAnchor();
      const spliced = applyAnchoredDraftSegment(prev, baseRange, segment);
      anchorRangeRef.current = isFinal ? null : spliced.range;
      setComposerText(spliced.text);
    },
    [getCurrentText, getSelectionAnchor, resetAnchor, setComposerText],
  );

  const applyUtteranceText = useCallback(
    (utteranceId: string, text: string, keepAnchorForPolish: boolean) => {
      if (frozenRef.current) {
        if (!keepAnchorForPolish) {
          utteranceAnchorsRef.current.delete(utteranceId);
          if (activeUtteranceIdRef.current === utteranceId) {
            activeUtteranceIdRef.current = null;
            anchorRangeRef.current = null;
          }
        }
        return;
      }
      const prev = getCurrentText();
      const tracked = utteranceAnchorsRef.current.get(utteranceId);
      const existingRange = tracked ?? sessionInsertPosRef.current ?? getSelectionAnchor();
      const safeStart = Math.max(0, Math.min(existingRange.start, prev.length));
      const safeEnd = Math.max(safeStart, Math.min(existingRange.end, prev.length));
      const spliced = applyAnchoredDraftSegment(prev, existingRange, text);
      const delta = spliced.text.length - prev.length;

      // Shift all other tracked utterance ranges at or after the replaced span so out-of-order
      // Pass-3 corrections never corrupt subsequent VAD utterances in the same draft.
      if (delta !== 0) {
        for (const [otherId, range] of utteranceAnchorsRef.current.entries()) {
          if (otherId === utteranceId) continue;
          if (range.start >= safeEnd) {
            utteranceAnchorsRef.current.set(otherId, {
              start: Math.max(0, range.start + delta),
              end: Math.max(0, range.end + delta),
            });
          }
        }
      }

      if (!tracked) {
        sessionInsertPosRef.current = { start: spliced.range.end, end: spliced.range.end };
      } else if (sessionInsertPosRef.current && sessionInsertPosRef.current.start >= safeEnd) {
        const nextPos = Math.max(0, sessionInsertPosRef.current.start + delta);
        sessionInsertPosRef.current = { start: nextPos, end: nextPos };
      }

      if (keepAnchorForPolish) {
        activeUtteranceIdRef.current = utteranceId;
        utteranceAnchorsRef.current.set(utteranceId, spliced.range);
        anchorRangeRef.current = spliced.range;
      } else {
        utteranceAnchorsRef.current.delete(utteranceId);
        if (activeUtteranceIdRef.current === utteranceId) {
          activeUtteranceIdRef.current = null;
          anchorRangeRef.current = null;
        } else if (activeUtteranceIdRef.current) {
          anchorRangeRef.current =
            utteranceAnchorsRef.current.get(activeUtteranceIdRef.current) ?? null;
        }
      }
      setComposerText(spliced.text);
    },
    [getCurrentText, getSelectionAnchor, setComposerText],
  );

  const stopCaptureOnly = useCallback(() => {
    audioLevelRef.current = EMPTY_VOICE_AUDIO_LEVEL;
    const abort = captureAbortRef.current;
    captureAbortRef.current = null;
    abort?.abort();
    const cap = captureRef.current;
    captureRef.current = null;
    if (cap) {
      void cap.stop();
    }
  }, []);

  const teardownTransport = useCallback(
    (sendCommand: 'cancel' | 'none') => {
      sessionSeqRef.current += 1;
      clearPolishingTimer();
      stopCaptureOnly();
      const ws = wsRef.current;
      const sid = sessionIdRef.current;
      wsRef.current = null;
      sessionIdRef.current = null;
      stoppingRef.current = false;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          if (sendCommand === 'cancel' && sid && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'cancel', session_id: sid }));
          }
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch {
          // ignore close errors
        }
      }
    },
    [clearPolishingTimer, stopCaptureOnly],
  );

  const armPolishingFailsafe = useCallback(() => {
    clearPolishingTimer();
    polishingTimerRef.current = setTimeout(() => {
      polishingTimerRef.current = null;
      teardownTransport('none');
      updateState('idle');
      resetAnchor();
      preSessionTextRef.current = null;
    }, POLISHING_FAILSAFE_TIMEOUT_MS);
  }, [clearPolishingTimer, resetAnchor, teardownTransport, updateState]);

  const stop = useCallback(() => {
    // When idle (no WS/capture), still clean anchor state cheaply so draft replacements stay crisp.
    if (!wsRef.current && !captureRef.current && !captureAbortRef.current) {
      updateState('idle');
      resetAnchor();
      preSessionTextRef.current = null;
      return;
    }
    // If the user already edited the draft manually, any trailing final/polish frames would be
    // discarded; cancel immediately instead of waiting up to 6s in `polishing`.
    if (frozenRef.current) {
      teardownTransport('cancel');
      updateState('idle');
      resetAnchor();
      preSessionTextRef.current = null;
      return;
    }
    stopCaptureOnly();
    const ws = wsRef.current;
    const sid = sessionIdRef.current;
    if (ws && sid && ws.readyState === WebSocket.OPEN && !stoppingRef.current) {
      stoppingRef.current = true;
      try {
        ws.send(JSON.stringify({ type: 'stop', session_id: sid }));
        updateState('polishing');
        armPolishingFailsafe();
        return;
      } catch {
        // fall through to full teardown
      }
    }
    teardownTransport('none');
    updateState('idle');
    resetAnchor();
    preSessionTextRef.current = null;
  }, [armPolishingFailsafe, resetAnchor, stopCaptureOnly, teardownTransport, updateState]);

  const discard = useCallback(() => {
    teardownTransport('cancel');
    updateState('idle');
    resetAnchor();
    preSessionTextRef.current = null;
  }, [resetAnchor, teardownTransport, updateState]);

  const cancel = useCallback(() => {
    const preText = preSessionTextRef.current;
    const wasManual = frozenRef.current;
    teardownTransport('cancel');
    updateState('idle');
    resetAnchor();
    preSessionTextRef.current = null;
    if (preText !== null && !wasManual) {
      setComposerText(preText);
    }
  }, [resetAnchor, setComposerText, teardownTransport, updateState]);

  const start = useCallback(() => {
    if (stateRef.current !== 'idle' || wsRef.current) return;
    if (typeof WebSocket === 'undefined' && !createWebSocket) {
      onError('mic_unsupported');
      return;
    }

    const mySeq = ++sessionSeqRef.current;
    const sessionId = makeVoiceSessionId();
    sessionIdRef.current = sessionId;
    stoppingRef.current = false;
    resetAnchor();
    preSessionTextRef.current = getCurrentText();
    const initialAnchor = getSelectionAnchor();
    anchorRangeRef.current = initialAnchor;
    sessionInsertPosRef.current = initialAnchor;

    let wsReady = false;
    let captureFailed = false;
    const preReadyFrames: ArrayBuffer[] = [];

    updateState('listening');

    const failSession = (kind: VoiceDictationErrorKind) => {
      if (sessionSeqRef.current !== mySeq) return;
      teardownTransport('none');
      updateState('idle');
      resetAnchor();
      preSessionTextRef.current = null;
      onError(kind);
    };

    const attachWebSocket = (ws: WebSocket) => {
      if (sessionSeqRef.current !== mySeq || stoppingRef.current) {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (sessionSeqRef.current !== mySeq || wsRef.current !== ws) return;
        try {
          const activeTid = threadIdRef.current;
          ws.send(
            JSON.stringify({
              type: 'start',
              session_id: sessionId,
              lang: locale,
              sample_rate: 16_000,
              ...(activeTid ? { thread_id: activeTid } : {}),
            }),
          );
        } catch {
          failSession('VOICE_WS_FAILED');
        }
      };

      ws.onmessage = (evt: MessageEvent) => {
        if (sessionSeqRef.current !== mySeq || wsRef.current !== ws) return;
        if (typeof evt.data !== 'string') return;
        let raw: unknown;
        try {
          raw = JSON.parse(evt.data);
        } catch {
          return;
        }
        const parsed = VoiceWsServerFrameSchema.safeParse(raw);
        if (!parsed.success) return;
        const frame = parsed.data;
        if ('session_id' in frame && frame.session_id && frame.session_id !== sessionId) {
          return;
        }

        if (frame.kind === 'voice.ready') {
          wsReady = true;
          for (const chunk of preReadyFrames.splice(0)) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(chunk);
            }
          }
          return;
        }
        if (frame.kind === 'voice.partial') {
          if (!stoppingRef.current && stateRef.current === 'polishing') {
            updateState('listening');
          }
          applyUtteranceText(frame.utterance_id, frame.text, true);
          return;
        }
        if (frame.kind === 'voice.final') {
          if (frame.polishing) {
            pendingPolishCountRef.current += 1;
            applyUtteranceText(frame.utterance_id, frame.text, true);
            updateState('polishing');
            if (stoppingRef.current) {
              armPolishingFailsafe();
            }
          } else {
            applyUtteranceText(frame.utterance_id, frame.text, false);
          }
          return;
        }
        if (frame.kind === 'voice.corrected') {
          pendingPolishCountRef.current = Math.max(0, pendingPolishCountRef.current - 1);
          if (frame.applied) {
            applyUtteranceText(frame.utterance_id, frame.text, false);
          } else {
            utteranceAnchorsRef.current.delete(frame.utterance_id);
            if (activeUtteranceIdRef.current === frame.utterance_id) {
              activeUtteranceIdRef.current = null;
              anchorRangeRef.current = null;
            }
          }
          if (
            pendingPolishCountRef.current === 0 &&
            !stoppingRef.current &&
            stateRef.current === 'polishing'
          ) {
            updateState('listening');
          }
          return;
        }
        if (frame.kind === 'voice.ended') {
          teardownTransport('none');
          updateState('idle');
          resetAnchor();
          preSessionTextRef.current = null;
          return;
        }
        if (frame.kind === 'voice.error') {
          if (!frame.recoverable || !wsReady) {
            failSession(frame.code);
          } else {
            onError(frame.code);
          }
        }
      };

      ws.onerror = () => {
        if (sessionSeqRef.current !== mySeq || wsRef.current !== ws) return;
        failSession('VOICE_WS_FAILED');
      };

      ws.onclose = () => {
        if (sessionSeqRef.current !== mySeq || wsRef.current !== ws) return;
        const hadErrorBeforeReady = !wsReady && !stoppingRef.current && !captureFailed;
        teardownTransport('none');
        updateState('idle');
        resetAnchor();
        preSessionTextRef.current = null;
        if (hadErrorBeforeReady) {
          onError('VOICE_WS_FAILED');
        }
      };
    };

    // Start microphone capture synchronously inside the click gesture so iOS Safari unlocks AudioContext!
    const captureAbort = new AbortController();
    captureAbortRef.current = captureAbort;
    audioLevelRef.current = EMPTY_VOICE_AUDIO_LEVEL;
    void startCapture({
      signal: captureAbort.signal,
      onAudioLevel: (frame) => {
        if (sessionSeqRef.current !== mySeq || stoppingRef.current) return;
        audioLevelRef.current = frame;
      },
      onPcmFrame: (pcmBuffer) => {
        if (sessionSeqRef.current !== mySeq || stoppingRef.current) return;
        const activeWs = wsRef.current;
        if (wsReady && activeWs && activeWs.readyState === WebSocket.OPEN) {
          activeWs.send(pcmBuffer);
        } else if (preReadyFrames.length < 16) {
          preReadyFrames.push(pcmBuffer);
        }
      },
    })
      .then((handle) => {
        if (captureAbort.signal.aborted || sessionSeqRef.current !== mySeq || stoppingRef.current) {
          void handle.stop();
          return;
        }
        captureRef.current = handle;
      })
      .catch((err) => {
        if (captureAbort.signal.aborted || sessionSeqRef.current !== mySeq) return;
        captureFailed = true;
        const code: VoiceDictationErrorKind =
          err instanceof VoiceCaptureError ? err.code : 'audio_capture_failed';
        failSession(code);
      });

    if (createWebSocket) {
      attachWebSocket(createWebSocket(buildVoiceWsUrl()));
    } else if (typeof fetch === 'function') {
      // Request a single-use WS ticket (matching `/ws` in ws-multiplexer) so Bearer/proxy clients work seamlessly.
      void fetch('/api/ws-ticket', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: captureAbort.signal,
      })
        .then(async (res) => {
          if (res.status === 401 || res.status === 403) {
            return { authFailed: true as const, ticket: undefined };
          }
          if (!res.ok) return { authFailed: false as const, ticket: undefined };
          const data = (await res.json()) as { ticket?: string };
          return {
            authFailed: false as const,
            ticket:
              typeof data.ticket === 'string' && data.ticket.length > 0 ? data.ticket : undefined,
          };
        })
        .catch(() => ({ authFailed: false as const, ticket: undefined }))
        .then((result) => {
          if (sessionSeqRef.current !== mySeq || stoppingRef.current) return;
          if (result.authFailed) {
            failSession('VOICE_WS_FAILED');
            return;
          }
          try {
            attachWebSocket(new WebSocket(buildVoiceWsUrl(result.ticket)));
          } catch {
            failSession('VOICE_WS_FAILED');
          }
        });
    } else {
      try {
        attachWebSocket(new WebSocket(buildVoiceWsUrl()));
      } catch {
        failSession('VOICE_WS_FAILED');
      }
    }
  }, [
    applyUtteranceText,
    armPolishingFailsafe,
    createWebSocket,
    getCurrentText,
    getSelectionAnchor,
    locale,
    onError,
    resetAnchor,
    startCapture,
    teardownTransport,
    updateState,
  ]);

  const toggle = useCallback(() => {
    if (stateRef.current === 'polishing' && stoppingRef.current) {
      return;
    }
    if (stateRef.current !== 'idle' || wsRef.current) {
      stop();
      return;
    }
    start();
  }, [start, stop]);

  const pressStart = useCallback(() => {
    if (stateRef.current !== 'idle' || wsRef.current) return;
    start();
  }, [start]);

  const pressEnd = useCallback(() => {
    if (stateRef.current === 'idle' && !wsRef.current && !captureRef.current) return;
    if (stoppingRef.current) return;
    stop();
  }, [stop]);

  useEffect(() => {
    let active = true;
    const loadVoiceMode = async () => {
      try {
        const loader = fetchVoiceStatusRef.current ?? (() => ailoraApi.getVoiceStatus());
        const raw = await loader();
        if (!active) return;
        const parsed = VoiceStatusPayloadSchema.safeParse(raw);
        if (parsed.success) {
          const nextMode = parsed.data.config.input_mode;
          setInputMode((prev) => (prev === nextMode ? prev : nextMode));
        }
      } catch {
        // Keep default 'toggle' mode when voice status endpoint is unavailable.
      }
    };
    void loadVoiceMode();

    const onVoiceConfigUpdated = (evt: Event) => {
      const detail = (evt as CustomEvent<{ readonly inputMode?: VoiceInputMode }>).detail;
      const nextMode = detail?.inputMode;
      if (nextMode === 'toggle' || nextMode === 'hold') {
        setInputMode((prev) => (prev === nextMode ? prev : nextMode));
      } else {
        void loadVoiceMode();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener(VOICE_CONFIG_UPDATED_EVENT, onVoiceConfigUpdated);
    }
    return () => {
      active = false;
      if (typeof window !== 'undefined') {
        window.removeEventListener(VOICE_CONFIG_UPDATED_EVENT, onVoiceConfigUpdated);
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      teardownTransport('cancel');
    };
  }, [teardownTransport]);

  return {
    state,
    recording: state === 'listening',
    polishing: state === 'polishing',
    frozenByManualEdit,
    pausedByManualEdit: frozenByManualEdit,
    inputMode,
    audioLevelRef,
    toggle,
    pressStart,
    pressEnd,
    stop,
    cancel,
    discard,
    resetAnchor,
    notifyUserEdit,
    applyDictationSegment,
  };
}

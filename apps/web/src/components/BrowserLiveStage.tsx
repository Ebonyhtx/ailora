import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookmarkCheck,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Delete,
  Globe,
  KeyRound,
  Keyboard,
  Maximize2,
  Plus,
  RotateCw,
  Square,
  X,
} from 'lucide-react';
import { decodeBrowserLiveBinaryFrame, type DecodedBrowserLiveBinaryFrame } from '@ailora/protocol';
import { AnimatedHand as Hand, AnimatedPlay as Play } from './motion/icons/index.js';
import type { CopyBundle } from '../lib/i18n.js';
import type { BrowserSessionRecord, BrowserTabInfo } from '../lib/types.js';

export interface BrowserLiveStageProps {
  readonly session: BrowserSessionRecord;
  readonly copy: CopyBundle;
  readonly busy?: boolean | undefined;
  readonly savingLogin?: boolean | undefined;
  readonly savedOrigins?: ReadonlySet<string> | undefined;
  readonly compact?: boolean | undefined;
  readonly onAction: (
    sessionId: string,
    action: 'takeover' | 'handback' | 'stop',
    options?: { readonly remember_login?: boolean | undefined },
  ) => void;
  readonly onSaveLogin?: ((sessionId: string) => void) | undefined;
  readonly onOpenWorkspace?: (() => void) | undefined;
}

function buildBrowserLiveWsUrl(sessionId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/browser/${encodeURIComponent(sessionId)}`;
}

const BASE64_FRAME_RE = /^[A-Za-z0-9+/]+=*$/;
const FATAL_WS_CLOSE_CODES = new Set([1008, 1011, 4001, 4003, 4004]);
const MAX_WS_RECONNECT_ATTEMPTS = 6;
const MAX_LIVE_WHEEL_DELTA = 5000;
const HIGH_REFRESH_WHEEL_FLOOR_MS = 24;
const VIEWPORT_RESIZE_DEBOUNCE_MS = 220;

function isValidViewportDim(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 4096;
}

function eventModifiersBitmask(e: {
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
}): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

function mapDomKeyToPlaywrightKey(
  key: string,
  code: string,
  ctrlKey: boolean,
  metaKey: boolean,
  shiftKey: boolean,
  altKey: boolean,
): string | null {
  if (!key || key === 'Process' || key === 'Unidentified' || key === 'Dead') return null;
  if (key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta') return null;
  let normalizedKey = key;
  if (normalizedKey === ' ') {
    normalizedKey = 'Space';
  } else if (normalizedKey === '+') {
    normalizedKey = code === 'NumpadAdd' ? 'NumpadAdd' : 'Equal';
  }
  const hasNonShiftModifier = ctrlKey || metaKey || altKey;
  const mods: string[] = [];
  if (ctrlKey) mods.push('Control');
  if (altKey) mods.push('Alt');
  if (shiftKey && (hasNonShiftModifier || normalizedKey.length > 1)) mods.push('Shift');
  if (metaKey) mods.push('Meta');
  if (mods.length > 0) {
    const keyPart = normalizedKey.length === 1 ? normalizedKey.toLowerCase() : normalizedKey;
    return `${mods.join('+')}+${keyPart}`;
  }
  return normalizedKey;
}

function localizeLiveError(code: string | undefined, bw: CopyBundle['browserWorkspace']): string {
  switch (code) {
    case 'ERR_BROWSER_TAKEOVER_REQUIRED':
      return bw.liveTakeoverError;
    case 'ERR_SSRF_BLOCKED':
      return bw.liveBlockedError;
    case 'ERR_RATE_LIMITED':
      return bw.liveRateLimitError;
    case 'ERR_BROWSER_LIVE_UNAVAILABLE':
    case 'ERR_BROWSER_BRIDGE_UNAVAILABLE':
      return bw.liveDisconnectedError;
    default:
      return bw.liveGenericError;
  }
}

function sessionBadgeLabel(session: BrowserSessionRecord, copy: CopyBundle): string {
  if (session.state === 'closed') return copy.browserEnded;
  if (session.state === 'user_takeover') return copy.browserWorkspace.youControl;
  if (session.state === 'paused') {
    return session.pause_reason === 'rate_limited' ? copy.browserPaused : copy.browserWaiting;
  }
  return copy.browserBrowsing;
}

/**
 * Unified live-view & interactive-takeover stage (ADR-0104).
 * Connects over authenticated `/ws/browser/:id` for on-demand JPEG frames (0 FPS when unmounted),
 * forwards mouse/wheel/keyboard/paste/native CJK IME input strictly while `state === 'user_takeover'`,
 * and keeps an optional collapsible quick-key drawer for touch devices or one-tap special keys.
 */
export function BrowserLiveStage({
  session,
  copy,
  busy = false,
  savingLogin = false,
  savedOrigins,
  compact = false,
  onAction,
  onSaveLogin,
  onOpenWorkspace,
}: BrowserLiveStageProps) {
  const bw = copy.browserWorkspace;
  const isTakeover = session.state === 'user_takeover';
  const isClosed = session.state === 'closed';
  const isManaged = session.provider !== 'extension-tab';
  const isStandalone = session.run_id === null;
  const urlInputId = useId();
  const imeInputId = useId();

  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [hasCanvasFrame, setHasCanvasFrame] = useState(false);
  const [viewport, setViewport] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 800,
  });
  const [tabs, setTabs] = useState<readonly BrowserTabInfo[]>([]);
  const [liveUrl, setLiveUrl] = useState<string | null>(null);
  const [hasSavedLogin, setHasSavedLogin] = useState(false);
  const [liveStatus, setLiveStatus] = useState<'connecting' | 'connected' | 'disconnected'>(
    'connecting',
  );
  const [wsRetrySeq, setWsRetrySeq] = useState(0);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState(session.url === 'about:blank' ? '' : session.url);
  const [textDraft, setTextDraft] = useState('');
  const [quickKeysOpen, setQuickKeysOpen] = useState(false);
  const [rememberLoginOnHandback, setRememberLoginOnHandback] = useState(false);

  const effectiveUrl = liveUrl ?? session.url;
  let sessionOrigin: string | null = null;
  try {
    if (effectiveUrl && effectiveUrl !== 'about:blank') {
      sessionOrigin = new URL(effectiveUrl).origin;
    }
  } catch {
    sessionOrigin = null;
  }
  const isLoginSaved =
    isManaged &&
    (savedOrigins !== undefined
      ? Boolean(sessionOrigin && savedOrigins.has(sessionOrigin))
      : hasSavedLogin);

  const wsRef = useRef<WebSocket | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imeProxyRef = useRef<HTMLTextAreaElement | null>(null);
  const viewportRef = useRef<{ width: number; height: number }>({ width: 1280, height: 800 });
  const lastSentResizeRef = useRef<{ width: number; height: number } | null>(null);
  const isComposingRef = useRef(false);
  const lastCompositionRef = useRef<{ readonly text: string; readonly at: number } | null>(null);
  const lastMoveSentAtRef = useRef(0);
  const lastWheelSentAtRef = useRef(0);
  const pendingFrameRef = useRef<string | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingWheelRef = useRef<{
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
    modifiers: number;
  } | null>(null);
  const wheelRafRef = useRef<number | null>(null);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const urlFocusedRef = useRef(false);
  const prevSessionIdRef = useRef(session.id);
  const activePointerButtonRef = useRef<'left' | 'middle' | 'right' | null>(null);
  const activePointerClickCountRef = useRef(1);
  const clickStreakRef = useRef<{
    readonly button: 'left' | 'middle' | 'right';
    readonly x: number;
    readonly y: number;
    readonly at: number;
    readonly count: number;
  } | null>(null);

  useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== session.id;
    prevSessionIdRef.current = session.id;
    if (sessionChanged) {
      urlFocusedRef.current = false;
    }
    setLiveUrl(null);
    if (sessionChanged || !urlFocusedRef.current) {
      setUrlDraft(session.url === 'about:blank' ? '' : session.url);
    }
  }, [session.id, session.url]);

  useEffect(() => {
    pendingFrameRef.current = null;
    pendingWheelRef.current = null;
    activePointerButtonRef.current = null;
    activePointerClickCountRef.current = 1;
    clickStreakRef.current = null;
    lastWheelSentAtRef.current = 0;
    lastSentResizeRef.current = null;
    viewportRef.current = { width: 1280, height: 800 };
    isComposingRef.current = false;
    lastCompositionRef.current = null;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (wheelRafRef.current !== null) {
      window.cancelAnimationFrame(wheelRafRef.current);
      wheelRafRef.current = null;
    }
    if (wheelTimerRef.current !== null) {
      clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = null;
    }
    const canvas = canvasRef.current;
    if (canvas && (canvas.width > 0 || canvas.height > 0)) {
      canvas.width = 0;
      canvas.height = 0;
    }
    setFrameSrc(null);
    setHasCanvasFrame(false);
    setTabs([]);
    setLiveUrl(null);
    setHasSavedLogin(false);
    setLiveStatus('connecting');
    setViewport({ width: 1280, height: 800 });
    setLiveError(null);
    setTextDraft('');
    setQuickKeysOpen(false);
    setRememberLoginOnHandback(false);
  }, [session.id]);

  useEffect(() => {
    setRememberLoginOnHandback(false);
    if (!isTakeover) {
      setQuickKeysOpen(false);
      isComposingRef.current = false;
      lastCompositionRef.current = null;
    }
  }, [isTakeover, sessionOrigin]);

  useEffect(() => {
    if (isClosed) {
      setLiveStatus('disconnected');
      setLiveError(null);
      setHasCanvasFrame(false);
      return;
    }
    if (!isManaged || typeof WebSocket === 'undefined') {
      setLiveStatus('disconnected');
      return;
    }
    let disposed = false;
    let stoppedFatally = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectAttempts = 0;

    const connect = () => {
      if (disposed) return;
      setLiveStatus('connecting');
      let ws: WebSocket;
      try {
        ws = new WebSocket(buildBrowserLiveWsUrl(session.id));
        ws.binaryType = 'arraybuffer';
      } catch {
        setLiveStatus('disconnected');
        setLiveError(bw.liveDisconnectedError);
        return;
      }
      wsRef.current = ws;
      let paintingBinary = false;
      let queuedBinary: DecodedBrowserLiveBinaryFrame | null = null;

      const sendFrameAck = (seq: number) => {
        if (disposed || wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
        try {
          ws.send(JSON.stringify({ type: 'frame_ack', seq }));
        } catch {
          // ignore closed socket race
        }
      };

      const paintBinaryFrame = async (decoded: DecodedBrowserLiveBinaryFrame): Promise<void> => {
        const vw = decoded.viewportWidth;
        const vh = decoded.viewportHeight;
        if (viewportRef.current.width !== vw || viewportRef.current.height !== vh) {
          viewportRef.current = { width: vw, height: vh };
          setViewport((prev) =>
            prev.width === vw && prev.height === vh ? prev : { width: vw, height: vh },
          );
        }
        const blob = new Blob([decoded.payload.slice()], { type: decoded.mimeType });
        try {
          if (typeof createImageBitmap === 'function') {
            const bitmap = await createImageBitmap(blob);
            try {
              if (disposed || wsRef.current !== ws) return;
              const canvas = canvasRef.current;
              if (canvas) {
                if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
                  canvas.width = bitmap.width;
                  canvas.height = bitmap.height;
                }
                const ctx = canvas.getContext('2d');
                ctx?.drawImage(bitmap, 0, 0);
              }
              setHasCanvasFrame((prev) => (prev ? prev : true));
            } finally {
              bitmap.close?.();
            }
          } else if (typeof URL.createObjectURL === 'function') {
            const url = URL.createObjectURL(blob);
            try {
              await new Promise<void>((resolve) => {
                const img = new Image();
                img.onload = () => {
                  if (!disposed && wsRef.current === ws) {
                    const canvas = canvasRef.current;
                    if (canvas) {
                      const w = img.naturalWidth || vw;
                      const h = img.naturalHeight || vh;
                      if (canvas.width !== w || canvas.height !== h) {
                        canvas.width = w;
                        canvas.height = h;
                      }
                      const ctx = canvas.getContext('2d');
                      ctx?.drawImage(img, 0, 0);
                    }
                    setHasCanvasFrame((prev) => (prev ? prev : true));
                  }
                  resolve();
                };
                img.onerror = () => resolve();
                img.src = url;
              });
            } finally {
              URL.revokeObjectURL(url);
            }
          }
        } catch {
          // Ignore corrupted/aborted frame decode and still ack so the stream stays alive.
        } finally {
          sendFrameAck(decoded.seq);
        }
      };

      const enqueueBinaryPaint = (decoded: DecodedBrowserLiveBinaryFrame) => {
        if (paintingBinary) {
          if (queuedBinary) {
            sendFrameAck(queuedBinary.seq);
          }
          queuedBinary = decoded;
          return;
        }
        paintingBinary = true;
        void (async () => {
          let current: DecodedBrowserLiveBinaryFrame | null = decoded;
          try {
            while (current && !disposed && wsRef.current === ws) {
              await paintBinaryFrame(current);
              current = queuedBinary;
              queuedBinary = null;
            }
          } finally {
            paintingBinary = false;
            queuedBinary = null;
          }
        })();
      };

      ws.addEventListener('open', () => {
        if (disposed) return;
        reconnectAttempts = 0;
        lastSentResizeRef.current = null;
        setLiveStatus('connected');
        setLiveError(null);
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25_000);
      });

      ws.addEventListener('message', (evt) => {
        if (disposed) return;
        if (evt.data instanceof ArrayBuffer || ArrayBuffer.isView(evt.data)) {
          const bytes =
            evt.data instanceof ArrayBuffer
              ? new Uint8Array(evt.data)
              : new Uint8Array(evt.data.buffer, evt.data.byteOffset, evt.data.byteLength);
          const decoded = decodeBrowserLiveBinaryFrame(bytes);
          if (!decoded) return;
          enqueueBinaryPaint(decoded);
          return;
        }
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(evt.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg['type'] === 'frame' && typeof msg['data_b64'] === 'string') {
          const b64 = msg['data_b64'];
          if (!b64 || !BASE64_FRAME_RE.test(b64)) return;
          const mime = msg['mime_type'] === 'image/png' ? 'image/png' : 'image/jpeg';
          const vw = isValidViewportDim(msg['viewport_width']) ? msg['viewport_width'] : 1280;
          const vh = isValidViewportDim(msg['viewport_height']) ? msg['viewport_height'] : 800;
          viewportRef.current = { width: vw, height: vh };
          setViewport((prev) =>
            prev.width === vw && prev.height === vh ? prev : { width: vw, height: vh },
          );
          const seq = typeof msg['seq'] === 'number' ? msg['seq'] : null;
          pendingFrameRef.current = `data:${mime};base64,${b64}`;
          if (rafRef.current === null) {
            rafRef.current = window.requestAnimationFrame(() => {
              rafRef.current = null;
              if (pendingFrameRef.current) {
                setFrameSrc(pendingFrameRef.current);
                pendingFrameRef.current = null;
              }
            });
          }
          if (seq !== null) {
            sendFrameAck(seq);
          }
          return;
        }
        if (msg['type'] === 'state') {
          setLiveError(null);
          if (Array.isArray(msg['tabs'])) {
            setTabs(msg['tabs'] as BrowserTabInfo[]);
          }
          const vp = msg['viewport'] as { width?: unknown; height?: unknown } | undefined;
          if (vp && isValidViewportDim(vp.width) && isValidViewportDim(vp.height)) {
            viewportRef.current = { width: vp.width, height: vp.height };
            setViewport((prev) =>
              prev.width === vp.width && prev.height === vp.height
                ? prev
                : { width: vp.width as number, height: vp.height as number },
            );
          }
          if (typeof msg['has_saved_login'] === 'boolean') {
            setHasSavedLogin(msg['has_saved_login']);
          }
          const liveSess = msg['session'] as { url?: string } | undefined;
          if (liveSess && typeof liveSess.url === 'string') {
            setLiveUrl(liveSess.url);
            if (!urlFocusedRef.current) {
              setUrlDraft(liveSess.url === 'about:blank' ? '' : liveSess.url);
            }
          }
          return;
        }
        if (msg['type'] === 'error') {
          const code = typeof msg['code'] === 'string' ? msg['code'] : undefined;
          setLiveError(localizeLiveError(code, bw));
          if (
            code === 'ERR_BROWSER_LIVE_UNAVAILABLE' ||
            code === 'ERR_BROWSER_BRIDGE_UNAVAILABLE'
          ) {
            stoppedFatally = true;
            if (pingTimer) {
              clearInterval(pingTimer);
              pingTimer = null;
            }
            if (wsRef.current === ws) wsRef.current = null;
            setLiveStatus('disconnected');
            try {
              ws.close();
            } catch {
              // ignore
            }
          }
        }
      });

      ws.addEventListener('close', (evt) => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (wsRef.current === ws) wsRef.current = null;
        if (disposed || stoppedFatally) return;
        const closeCode =
          typeof (evt as CloseEvent)?.code === 'number' ? (evt as CloseEvent).code : 0;
        if (FATAL_WS_CLOSE_CODES.has(closeCode) || reconnectAttempts >= MAX_WS_RECONNECT_ATTEMPTS) {
          setLiveStatus('disconnected');
          setLiveError(bw.liveDisconnectedError);
          return;
        }
        setLiveStatus('connecting');
        const delayMs = Math.min(15_000, 1_000 * 2 ** reconnectAttempts);
        reconnectAttempts += 1;
        reconnectTimer = setTimeout(connect, delayMs);
      });

      ws.addEventListener('error', () => {
        if (disposed) return;
        setLiveStatus((prev) => (prev === 'disconnected' ? prev : 'connecting'));
      });
    };

    connect();

    return () => {
      disposed = true;
      pendingFrameRef.current = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    };
  }, [bw, isClosed, isManaged, session.id, wsRetrySeq]);

  const sendLive = useCallback((frame: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  }, []);

  const sendLiveOrReport = useCallback(
    (frame: Record<string, unknown>) => {
      if (sendLive(frame)) {
        setLiveError(null);
        return true;
      }
      setLiveError(
        liveStatus === 'disconnected' ? bw.liveDisconnectedError : bw.liveReconnectingError,
      );
      return false;
    },
    [bw.liveDisconnectedError, bw.liveReconnectingError, liveStatus, sendLive],
  );

  const toViewportCoords = useCallback(
    (
      clientX: number,
      clientY: number,
      options?: { readonly clamp?: boolean | undefined },
    ): { x: number; y: number } | null => {
      const el = stageRef.current;
      if (!el) return null;
      const vp = viewportRef.current;
      const rect = el.getBoundingClientRect();
      const contentW = el.clientWidth > 0 ? el.clientWidth : rect.width;
      const contentH = el.clientHeight > 0 ? el.clientHeight : rect.height;
      if (contentW <= 0 || contentH <= 0 || vp.width <= 0 || vp.height <= 0) {
        return null;
      }
      const scale = Math.min(contentW / vp.width, contentH / vp.height);
      const renderedW = vp.width * scale;
      const renderedH = vp.height * scale;
      const originX = rect.left + el.clientLeft + (contentW - renderedW) / 2;
      const originY = rect.top + el.clientTop + (contentH - renderedH) / 2;
      const relX = clientX - originX;
      const relY = clientY - originY;
      if (!options?.clamp && (relX < 0 || relX > renderedW || relY < 0 || relY > renderedH)) {
        return null;
      }
      const x = Math.min(vp.width, Math.max(0, Math.round((relX / renderedW) * vp.width)));
      const y = Math.min(vp.height, Math.max(0, Math.round((relY / renderedH) * vp.height)));
      return { x, y };
    },
    [],
  );

  // Sync full-stage viewport dimensions (desktop or portrait mobile >= 320x360) to the remote
  // browser during takeover so the page renders edge-to-edge at native 1:1 sharpness (ADR-0106).
  useEffect(() => {
    if (compact || !isTakeover || !isManaged || isClosed || liveStatus !== 'connected') return;
    const el = stageRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastObservedW = Math.floor(el.clientWidth);
    let lastObservedH = Math.floor(el.clientHeight);
    const scheduleSync = (delayMs: number) => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const w = Math.floor(el.clientWidth);
        const h = Math.floor(el.clientHeight);
        if (w < 320 || h < 360) return;
        const targetW = Math.min(1600, Math.max(320, w)) & ~1;
        const targetH = Math.min(1000, Math.max(360, h)) & ~1;
        const baseline = lastSentResizeRef.current ?? viewportRef.current;
        if (Math.abs(targetW - baseline.width) <= 12 && Math.abs(targetH - baseline.height) <= 12) {
          return;
        }
        if (sendLive({ type: 'resize', width: targetW, height: targetH })) {
          lastSentResizeRef.current = { width: targetW, height: targetH };
        }
      }, delayMs);
    };
    scheduleSync(60);
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (timer !== null) clearTimeout(timer);
      };
    }
    const observer = new ResizeObserver(() => {
      const w = Math.floor(el.clientWidth);
      const h = Math.floor(el.clientHeight);
      if (
        w === lastObservedW &&
        h === lastObservedH &&
        (timer !== null || lastSentResizeRef.current !== null)
      ) {
        return;
      }
      const wasUnmeasured = lastObservedW < 320 || lastObservedH < 360;
      lastObservedW = w;
      lastObservedH = h;
      scheduleSync(wasUnmeasured ? 60 : VIEWPORT_RESIZE_DEBOUNCE_MS);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer !== null) clearTimeout(timer);
    };
  }, [compact, isClosed, isManaged, isTakeover, liveStatus, sendLive, session.id]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || !isTakeover || !isManaged || isClosed) return;
    const clampDelta = (v: number) =>
      Number.isFinite(v)
        ? Math.max(-MAX_LIVE_WHEEL_DELTA, Math.min(MAX_LIVE_WHEEL_DELTA, Math.round(v)))
        : 0;
    const flushWheel = () => {
      wheelRafRef.current = null;
      if (wheelTimerRef.current !== null) {
        clearTimeout(wheelTimerRef.current);
        wheelTimerRef.current = null;
      }
      const pending = pendingWheelRef.current;
      if (!pending) return;
      const now = Date.now();
      const elapsed = now - lastWheelSentAtRef.current;
      if (lastWheelSentAtRef.current > 0 && elapsed >= 0 && elapsed < HIGH_REFRESH_WHEEL_FLOOR_MS) {
        const remaining = HIGH_REFRESH_WHEEL_FLOOR_MS - elapsed;
        wheelTimerRef.current = setTimeout(flushWheel, remaining);
        return;
      }
      pendingWheelRef.current = null;
      lastWheelSentAtRef.current = now;
      sendLive({
        type: 'wheel',
        x: pending.x,
        y: pending.y,
        delta_x: clampDelta(pending.deltaX),
        delta_y: clampDelta(pending.deltaY),
        ...(pending.modifiers > 0 ? { modifiers: pending.modifiers } : {}),
      });
    };
    const onNativeWheel = (e: WheelEvent) => {
      const coords = toViewportCoords(e.clientX, e.clientY);
      if (!coords) return;
      e.preventDefault();
      const factor = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      const modifiers = eventModifiersBitmask(e);
      const prev = pendingWheelRef.current;
      if (prev && prev.modifiers !== modifiers) {
        pendingWheelRef.current = null;
        if (wheelTimerRef.current !== null) {
          clearTimeout(wheelTimerRef.current);
          wheelTimerRef.current = null;
        }
        lastWheelSentAtRef.current = Date.now();
        sendLive({
          type: 'wheel',
          x: prev.x,
          y: prev.y,
          delta_x: clampDelta(prev.deltaX),
          delta_y: clampDelta(prev.deltaY),
          ...(prev.modifiers > 0 ? { modifiers: prev.modifiers } : {}),
        });
      }
      const bucket = pendingWheelRef.current;
      pendingWheelRef.current = {
        x: coords.x,
        y: coords.y,
        deltaX: (bucket?.deltaX ?? 0) + e.deltaX * factor,
        deltaY: (bucket?.deltaY ?? 0) + e.deltaY * factor,
        modifiers,
      };
      if (wheelRafRef.current === null && wheelTimerRef.current === null) {
        let ranSync = false;
        const rafId = window.requestAnimationFrame(() => {
          ranSync = true;
          flushWheel();
        });
        wheelRafRef.current = ranSync ? null : rafId;
      }
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    const onWindowBlur = () => {
      const heldButton = activePointerButtonRef.current;
      if (!heldButton || !isTakeover || !isManaged) return;
      activePointerButtonRef.current = null;
      activePointerClickCountRef.current = 1;
      const vp = viewportRef.current;
      sendLive({
        type: 'mouse',
        event: 'up',
        x: Math.round(vp.width / 2),
        y: Math.round(vp.height / 2),
        button: heldButton,
      });
    };
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('blur', onWindowBlur);
      el.removeEventListener('wheel', onNativeWheel);
      pendingWheelRef.current = null;
      if (wheelRafRef.current !== null) {
        window.cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      if (wheelTimerRef.current !== null) {
        clearTimeout(wheelTimerRef.current);
        wheelTimerRef.current = null;
      }
    };
  }, [isClosed, isManaged, isTakeover, sendLive, toViewportCoords]);

  const touchGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    scrolled: boolean;
    coords: { readonly x: number; readonly y: number };
  } | null>(null);

  const handleStagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isTakeover || !isManaged) return;
      const coords = toViewportCoords(e.clientX, e.clientY);
      if (!coords) return;
      // ADR-0114: On touch devices, suppress auto-focusing the hidden IME input (which pops
      // up the soft keyboard on every tap) and distinguish 1-finger drag scroll vs short tap.
      if (e.pointerType === 'touch') {
        touchGestureRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          lastX: e.clientX,
          lastY: e.clientY,
          scrolled: false,
          coords,
        };
        try {
          e.currentTarget.setPointerCapture?.(e.pointerId);
        } catch {
          // ignore
        }
        return;
      }
      if (imeProxyRef.current) {
        imeProxyRef.current.focus({ preventScroll: true });
      } else {
        stageRef.current?.focus({ preventScroll: true });
      }
      const button: 'left' | 'middle' | 'right' =
        e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
      const now = Date.now();
      const prev = clickStreakRef.current;
      let clickCount =
        e.detail >= 1 && e.detail <= 3
          ? e.detail
          : prev &&
              prev.button === button &&
              now - prev.at < 400 &&
              Math.hypot(coords.x - prev.x, coords.y - prev.y) <= 8
            ? Math.min(3, prev.count + 1)
            : 1;
      clickCount = Math.min(3, Math.max(1, clickCount));
      clickStreakRef.current = { button, x: coords.x, y: coords.y, at: now, count: clickCount };
      const modifiers = eventModifiersBitmask(e);
      if (
        !sendLiveOrReport({
          type: 'mouse',
          event: 'down',
          x: coords.x,
          y: coords.y,
          button,
          ...(clickCount > 1 ? { click_count: clickCount } : {}),
          ...(modifiers > 0 ? { modifiers } : {}),
        })
      ) {
        return;
      }
      activePointerButtonRef.current = button;
      activePointerClickCountRef.current = clickCount;
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore synthetic events without active pointer capture support.
      }
    },
    [isManaged, isTakeover, sendLiveOrReport, toViewportCoords],
  );

  const handleStagePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'touch' && touchGestureRef.current?.pointerId === e.pointerId) {
        const gesture = touchGestureRef.current;
        touchGestureRef.current = null;
        try {
          if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
            e.currentTarget.releasePointerCapture?.(e.pointerId);
          }
        } catch {
          // ignore
        }
        if (!gesture.scrolled && isTakeover && isManaged) {
          sendLiveOrReport({
            type: 'mouse',
            event: 'down',
            x: gesture.coords.x,
            y: gesture.coords.y,
            button: 'left',
          });
          sendLive({
            type: 'mouse',
            event: 'up',
            x: gesture.coords.x,
            y: gesture.coords.y,
            button: 'left',
          });
        }
        return;
      }
      const heldButton = activePointerButtonRef.current;
      const heldClickCount = activePointerClickCountRef.current;
      activePointerButtonRef.current = null;
      activePointerClickCountRef.current = 1;
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        }
      } catch {
        // ignore
      }
      if (!heldButton || !isTakeover || !isManaged) return;
      const vp = viewportRef.current;
      const coords = toViewportCoords(e.clientX, e.clientY, { clamp: true }) ?? {
        x: Math.round(vp.width / 2),
        y: Math.round(vp.height / 2),
      };
      const modifiers = eventModifiersBitmask(e);
      sendLive({
        type: 'mouse',
        event: 'up',
        x: coords.x,
        y: coords.y,
        button: heldButton,
        ...(heldClickCount > 1 ? { click_count: heldClickCount } : {}),
        ...(modifiers > 0 ? { modifiers } : {}),
      });
    },
    [isManaged, isTakeover, sendLive, sendLiveOrReport, toViewportCoords],
  );

  const handleStagePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (touchGestureRef.current?.pointerId === e.pointerId) {
        touchGestureRef.current = null;
      }
      const heldButton = activePointerButtonRef.current;
      activePointerButtonRef.current = null;
      activePointerClickCountRef.current = 1;
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        }
      } catch {
        // ignore
      }
      if (!heldButton || !isTakeover || !isManaged) return;
      const vp = viewportRef.current;
      sendLive({
        type: 'mouse',
        event: 'up',
        x: Math.round(vp.width / 2),
        y: Math.round(vp.height / 2),
        button: heldButton,
      });
    },
    [isManaged, isTakeover, sendLive],
  );

  const handleStagePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isTakeover || !isManaged) return;
      if (e.pointerType === 'touch') {
        const gesture = touchGestureRef.current;
        if (!gesture || gesture.pointerId !== e.pointerId) return;
        const dx = e.clientX - gesture.lastX;
        const dy = e.clientY - gesture.lastY;
        if (
          !gesture.scrolled &&
          Math.hypot(e.clientX - gesture.startX, e.clientY - gesture.startY) >= 8
        ) {
          gesture.scrolled = true;
        }
        if (gesture.scrolled && (Math.abs(dx) >= 2 || Math.abs(dy) >= 2)) {
          const now = Date.now();
          if (now - lastMoveSentAtRef.current < 28) return;
          lastMoveSentAtRef.current = now;
          gesture.lastX = e.clientX;
          gesture.lastY = e.clientY;
          sendLive({
            type: 'wheel',
            x: gesture.coords.x,
            y: gesture.coords.y,
            delta_x: Math.max(-5000, Math.min(5000, Math.round(-dx * 1.4))),
            delta_y: Math.max(-5000, Math.min(5000, Math.round(-dy * 1.4))),
          });
        }
        return;
      }
      const minInterval = activePointerButtonRef.current !== null ? 32 : 50;
      const now = Date.now();
      if (now - lastMoveSentAtRef.current < minInterval) return;
      lastMoveSentAtRef.current = now;
      const coords = toViewportCoords(e.clientX, e.clientY);
      if (!coords) return;
      const modifiers = eventModifiersBitmask(e);
      sendLive({
        type: 'mouse',
        event: 'move',
        x: coords.x,
        y: coords.y,
        ...(modifiers > 0 ? { modifiers } : {}),
      });
    },
    [isManaged, isTakeover, sendLive, toViewportCoords],
  );

  const handleStagePaste = useCallback(
    (e: React.ClipboardEvent<HTMLElement>) => {
      if (!isTakeover || !isManaged || isClosed) return;
      if (e.currentTarget === stageRef.current && e.target === imeProxyRef.current) return;
      const text = e.clipboardData?.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      sendLiveOrReport({ type: 'insert_text', text: text.slice(0, 4000) });
    },
    [isClosed, isManaged, isTakeover, sendLiveOrReport],
  );

  const handleStageKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!isTakeover || !isManaged) return;
      if (e.target === imeProxyRef.current) return;
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || isComposingRef.current) {
        return;
      }
      if (e.key === 'Escape') {
        e.currentTarget.blur();
        return;
      }
      if (e.key === 'Tab') {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'v') {
        return;
      }
      const mapped = mapDomKeyToPlaywrightKey(
        e.key,
        e.code,
        e.ctrlKey,
        e.metaKey,
        e.shiftKey,
        e.altKey,
      );
      if (!mapped) return;
      e.preventDefault();
      if (e.key === ' ') {
        sendLiveOrReport({ type: 'key', event: 'press', key: mapped });
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        sendLiveOrReport({ type: 'insert_text', text: e.key });
      } else {
        sendLiveOrReport({ type: 'key', event: 'press', key: mapped });
      }
    },
    [isManaged, isTakeover, sendLiveOrReport],
  );

  const handleImeProxyKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (!isTakeover || !isManaged) return;
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || isComposingRef.current) {
        return;
      }
      if (e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified') return;
      if (e.key === 'Escape') {
        e.currentTarget.blur();
        stageRef.current?.blur();
        return;
      }
      if (e.key === 'Tab') {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'v') {
        return;
      }
      // Printable single characters without modifiers flow cleanly through `onInput` (or `onCompositionEnd` for IME).
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== ' ') {
        return;
      }
      const mapped = mapDomKeyToPlaywrightKey(
        e.key,
        e.code,
        e.ctrlKey,
        e.metaKey,
        e.shiftKey,
        e.altKey,
      );
      if (!mapped) return;
      e.preventDefault();
      sendLiveOrReport({ type: 'key', event: 'press', key: mapped });
    },
    [isManaged, isTakeover, sendLiveOrReport],
  );

  const handleNavigateSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!isTakeover || !isManaged) return;
      const trimmed = urlDraft.trim();
      if (!trimmed) return;
      setLiveError(null);
      sendLiveOrReport({ type: 'nav', action: 'goto', url: trimmed });
    },
    [isManaged, isTakeover, sendLiveOrReport, urlDraft],
  );

  const handleInsertTextSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (!isTakeover || !isManaged) return;
      if (!textDraft) return;
      if (sendLiveOrReport({ type: 'insert_text', text: textDraft.slice(0, 4000) })) {
        setLiveError(null);
        setTextDraft('');
      }
    },
    [isManaged, isTakeover, sendLiveOrReport, textDraft],
  );

  // ADR-0110: Never mirror local Chrome (`extension-tab`) screenshots inside the cloud stage.
  const fallbackImgUrl =
    isManaged && session.last_screenshot_path
      ? `/api/browser/sessions/${encodeURIComponent(session.id)}/screenshot?t=${encodeURIComponent(session.updated_at)}`
      : null;
  const displaySrc = isManaged ? (frameSrc ?? fallbackImgUrl) : null;

  const statusText = isClosed
    ? bw.liveClosedNote
    : !isManaged
      ? bw.liveExtensionBanner
      : liveStatus === 'disconnected'
        ? bw.liveDisconnectedBanner
        : isTakeover
          ? bw.liveTakeoverBanner
          : session.state === 'paused'
            ? bw.livePauseBanner
            : liveStatus === 'connected'
              ? bw.liveWatchHint
              : bw.liveConnecting;

  const showVisibleStatusStrip =
    isClosed ||
    !isManaged ||
    liveStatus === 'disconnected' ||
    session.state === 'paused' ||
    liveStatus === 'connecting';

  const statusDotColor =
    session.state === 'user_takeover'
      ? 'var(--ailora-accent-seal)'
      : session.state === 'paused'
        ? 'var(--ailora-accent-amber)'
        : session.state === 'closed'
          ? 'var(--ailora-text-muted)'
          : 'var(--ailora-accent-sage)';

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0" data-testid="browser-live-stage">
      {/* Inner multi-tab sub-strip only when the active browser context holds multiple page tabs */}
      {isManaged && !isClosed && tabs.length > 1 ? (
        <div
          className="flex items-center gap-1.5 overflow-x-auto px-3 py-1.5"
          style={{
            background: 'var(--ailora-surface-paper)',
            borderBottom: '1px solid var(--ailora-border-subtle)',
          }}
        >
          <div
            className="flex items-center gap-1 min-w-0"
            role="toolbar"
            aria-label={bw.tabsBarLabel}
          >
            {tabs.map((tab) => {
              const tabLabel = tab.title || tab.url || bw.title;
              return (
                <div
                  key={tab.index}
                  className="inline-flex items-center gap-1 rounded-xl px-2.5 text-xs max-w-[220px] shrink-0"
                  style={{
                    background: tab.active ? 'var(--ailora-surface-elevated)' : 'transparent',
                    border: tab.active
                      ? '1px solid var(--ailora-border-subtle)'
                      : '1px solid transparent',
                    color: tab.active
                      ? 'var(--ailora-text-primary)'
                      : 'var(--ailora-text-secondary)',
                  }}
                >
                  <button
                    type="button"
                    aria-pressed={tab.active}
                    disabled={!isTakeover}
                    onClick={() =>
                      sendLiveOrReport({ type: 'tab', action: 'switch', index: tab.index })
                    }
                    className="min-h-[44px] min-w-[44px] truncate border-0 bg-transparent py-1 px-0.5 text-left text-xs font-medium cursor-pointer disabled:cursor-default"
                    style={{ color: 'inherit' }}
                  >
                    {tabLabel}
                  </button>
                  {isTakeover ? (
                    <button
                      type="button"
                      aria-label={`${bw.closeTabLabel}: ${tabLabel}`}
                      onClick={() =>
                        sendLiveOrReport({ type: 'tab', action: 'close', index: tab.index })
                      }
                      className="ailora-hit inline-flex items-center justify-center rounded-md border-0 bg-transparent p-1 cursor-pointer shrink-0"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
          {isTakeover ? (
            <button
              type="button"
              aria-label={bw.newTabLabel}
              onClick={() => sendLiveOrReport({ type: 'tab', action: 'new' })}
              className="ailora-hit inline-flex items-center justify-center rounded-xl px-2 py-1.5 text-xs border-0 cursor-pointer shrink-0"
              style={{
                background: 'var(--ailora-surface-subtle)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Unified native browser toolbar: nav + omnibox + status & inline actions */}
      <div className="browser-stage-toolbar">
        {isManaged && !isClosed ? (
          <div className="inline-flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              disabled={!isTakeover}
              aria-label={bw.backLabel}
              onClick={() => sendLiveOrReport({ type: 'nav', action: 'back' })}
              className="ailora-hit inline-flex items-center justify-center rounded-full border-0 bg-transparent p-2 cursor-pointer disabled:opacity-35"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              <ArrowLeft size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={!isTakeover}
              aria-label={bw.forwardLabel}
              onClick={() => sendLiveOrReport({ type: 'nav', action: 'forward' })}
              className="ailora-hit inline-flex items-center justify-center rounded-full border-0 bg-transparent p-2 cursor-pointer disabled:opacity-35"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              <ArrowRight size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={!isTakeover}
              aria-label={bw.reloadLabel}
              onClick={() => sendLiveOrReport({ type: 'nav', action: 'reload' })}
              className="ailora-hit inline-flex items-center justify-center rounded-full border-0 bg-transparent p-2 cursor-pointer disabled:opacity-35"
              style={{ color: 'var(--ailora-text-secondary)' }}
            >
              <RotateCw size={15} aria-hidden="true" />
            </button>
          </div>
        ) : null}

        <form onSubmit={handleNavigateSubmit} className="browser-omnibox">
          <Globe
            size={15}
            aria-hidden="true"
            className="shrink-0"
            style={{ color: 'var(--ailora-text-muted)' }}
          />
          <label className="sr-only" htmlFor={urlInputId}>
            {bw.addressLabel}
          </label>
          <input
            id={urlInputId}
            type="text"
            value={urlDraft}
            readOnly={!isTakeover || !isManaged}
            onFocus={() => {
              urlFocusedRef.current = true;
            }}
            onBlur={() => {
              urlFocusedRef.current = false;
            }}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder={bw.urlPlaceholder}
            className="flex-1 min-w-0 min-h-[44px] border-0 bg-transparent px-1 py-1.5 text-xs outline-none"
            style={{ color: 'var(--ailora-text-primary)' }}
          />
          {isLoginSaved ? (
            <span
              data-testid="browser-saved-login-badge"
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium shrink-0"
              style={{
                background: 'color-mix(in srgb, var(--ailora-accent-sage) 14%, transparent)',
                color: 'var(--ailora-accent-sage)',
              }}
            >
              <BookmarkCheck size={13} aria-hidden="true" />
              <span className="hidden sm:inline">{bw.savedLoginBadge}</span>
            </span>
          ) : null}
          {isTakeover && isManaged ? (
            <button
              type="submit"
              className="ailora-hit rounded-full px-3 py-1.5 text-xs font-medium border-0 cursor-pointer shrink-0"
              style={{
                background: 'var(--ailora-surface-elevated)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              {bw.goBtn}
            </button>
          ) : null}
        </form>

        {/* Right single-row status & contextual actions */}
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <span
            className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium"
            style={{
              background: 'var(--ailora-surface-subtle)',
              color: isTakeover ? 'var(--ailora-accent-seal)' : 'var(--ailora-text-secondary)',
            }}
          >
            <span
              aria-hidden="true"
              className="inline-block h-2 w-2 rounded-full shrink-0"
              style={{ background: statusDotColor }}
            />
            <span>{sessionBadgeLabel(session, copy)}</span>
          </span>

          {!isClosed ? (
            <>
              {isTakeover ? (
                isStandalone ? (
                  onSaveLogin && isManaged ? (
                    <button
                      type="button"
                      disabled={savingLogin || busy}
                      onClick={() => onSaveLogin(session.id)}
                      className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium border cursor-pointer disabled:opacity-45"
                      style={{
                        background: isLoginSaved
                          ? 'var(--ailora-surface-subtle)'
                          : 'var(--ailora-accent-seal)',
                        borderColor: isLoginSaved ? 'var(--ailora-border-subtle)' : 'transparent',
                        color: isLoginSaved
                          ? 'var(--ailora-text-primary)'
                          : 'var(--ailora-accent-seal-ink)',
                      }}
                    >
                      <KeyRound size={14} aria-hidden="true" />
                      <span>{isLoginSaved ? bw.updateLoginBtn : bw.saveLoginBtn}</span>
                    </button>
                  ) : null
                ) : (
                  <>
                    {isManaged ? (
                      <label
                        className="inline-flex items-center gap-1.5 min-h-[44px] text-xs cursor-pointer px-2"
                        style={{ color: 'var(--ailora-text-secondary)' }}
                      >
                        <input
                          type="checkbox"
                          checked={rememberLoginOnHandback}
                          onChange={(e) => setRememberLoginOnHandback(e.target.checked)}
                        />
                        <span>{bw.rememberLoginCheckbox}</span>
                      </label>
                    ) : null}
                    <button
                      type="button"
                      disabled={busy}
                      className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium cursor-pointer border-0"
                      style={{
                        background: 'var(--ailora-accent-seal)',
                        color: 'var(--ailora-accent-seal-ink)',
                      }}
                      onClick={() =>
                        onAction(session.id, 'handback', {
                          remember_login: rememberLoginOnHandback,
                        })
                      }
                    >
                      <Play size={14} aria-hidden="true" />
                      <span>{copy.browserHandback}</span>
                    </button>
                  </>
                )
              ) : isManaged ? (
                <button
                  type="button"
                  disabled={busy}
                  className="ailora-hit inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium cursor-pointer border-0"
                  style={{
                    background: 'var(--ailora-accent-seal)',
                    color: 'var(--ailora-accent-seal-ink)',
                  }}
                  onClick={() => onAction(session.id, 'takeover')}
                >
                  <Hand size={14} aria-hidden="true" />
                  <span>{copy.browserTakeover}</span>
                </button>
              ) : null}

              {isTakeover && isManaged ? (
                <button
                  type="button"
                  aria-expanded={quickKeysOpen}
                  aria-label={bw.toggleKeyboardLabel}
                  title={bw.toggleKeyboardLabel}
                  data-testid="browser-toggle-keyboard"
                  onClick={() => {
                    const nextOpen = !quickKeysOpen;
                    setQuickKeysOpen(nextOpen);
                    if (nextOpen) {
                      imeProxyRef.current?.focus({ preventScroll: true });
                    } else {
                      imeProxyRef.current?.blur();
                    }
                  }}
                  className="ailora-hit inline-flex items-center justify-center rounded-full border cursor-pointer p-2"
                  style={{
                    background: quickKeysOpen ? 'var(--ailora-surface-subtle)' : 'transparent',
                    borderColor: quickKeysOpen
                      ? 'var(--ailora-border-strong)'
                      : 'var(--ailora-border-subtle)',
                    color: quickKeysOpen
                      ? 'var(--ailora-text-primary)'
                      : 'var(--ailora-text-secondary)',
                  }}
                >
                  <Keyboard size={15} aria-hidden="true" />
                </button>
              ) : null}

              {onOpenWorkspace ? (
                <button
                  type="button"
                  onClick={onOpenWorkspace}
                  aria-label={bw.openInWorkspaceBtn}
                  title={bw.openInWorkspaceBtn}
                  className="ailora-hit inline-flex items-center justify-center rounded-full border cursor-pointer p-2"
                  style={{
                    background: 'transparent',
                    borderColor: 'var(--ailora-border-subtle)',
                    color: 'var(--ailora-text-secondary)',
                  }}
                >
                  <Maximize2 size={15} aria-hidden="true" />
                </button>
              ) : null}

              <button
                type="button"
                disabled={busy}
                aria-label={isStandalone ? bw.closeBrowserBtn : copy.browserStop}
                title={isStandalone ? bw.closeBrowserBtn : copy.browserStop}
                className="ailora-hit inline-flex items-center justify-center rounded-full border cursor-pointer p-2 disabled:opacity-45"
                style={{
                  background: 'transparent',
                  borderColor: 'var(--ailora-border-subtle)',
                  color: 'var(--ailora-text-secondary)',
                }}
                onClick={() => onAction(session.id, 'stop')}
              >
                <Square size={14} aria-hidden="true" />
              </button>
            </>
          ) : null}
        </div>
      </div>

      {/* Contextual status notice: only visible when paused, connecting, disconnected, extension, or closed */}
      {showVisibleStatusStrip ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs"
          role="status"
          style={{
            background:
              session.state === 'paused'
                ? 'color-mix(in srgb, var(--ailora-accent-amber) 12%, var(--ailora-surface-elevated))'
                : 'var(--ailora-surface-paper)',
            borderBottom: '1px solid var(--ailora-border-subtle)',
            color: 'var(--ailora-text-secondary)',
          }}
        >
          <span>{statusText}</span>
          {isManaged && !isClosed && liveStatus === 'disconnected' ? (
            <button
              type="button"
              onClick={() => {
                setLiveError(null);
                setWsRetrySeq((n) => n + 1);
              }}
              className="ailora-hit rounded-full px-3 py-1 text-xs font-medium border cursor-pointer shrink-0"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-subtle)',
                color: 'var(--ailora-text-primary)',
              }}
            >
              {bw.liveReconnectBtn}
            </button>
          ) : null}
        </div>
      ) : (
        <span role="status" className="sr-only">
          {statusText}
        </span>
      )}

      {liveError ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 px-4 py-2 text-xs"
          style={{
            background:
              'color-mix(in srgb, var(--ailora-accent-seal) 10%, var(--ailora-surface-elevated))',
            borderBottom: '1px solid var(--ailora-border-subtle)',
            color: 'var(--ailora-accent-seal)',
          }}
        >
          <span>{liveError}</span>
          <button
            type="button"
            aria-label={copy.closeLabel}
            onClick={() => setLiveError(null)}
            className="ailora-hit inline-flex items-center justify-center rounded-md border-0 bg-transparent p-1 cursor-pointer shrink-0"
            style={{ color: 'inherit' }}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* Full-bleed spacious live interactive viewport canvas */}
      <div
        ref={stageRef}
        tabIndex={isTakeover && isManaged ? 0 : -1}
        role={isTakeover && isManaged ? 'application' : undefined}
        aria-label={isTakeover && isManaged ? session.title || session.site || bw.title : undefined}
        data-takeover={isTakeover ? 'true' : 'false'}
        data-paused={session.state === 'paused' ? 'true' : 'false'}
        data-compact={compact ? 'true' : 'false'}
        onPointerDown={handleStagePointerDown}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerCancel}
        onLostPointerCapture={handleStagePointerCancel}
        onPointerMove={handleStagePointerMove}
        onMouseDown={(e) => {
          if (isTakeover && isManaged && e.target !== imeProxyRef.current) {
            e.preventDefault();
          }
        }}
        onContextMenu={(e) => {
          if (isTakeover && isManaged) e.preventDefault();
        }}
        onPaste={handleStagePaste}
        onKeyDown={handleStageKeyDown}
        className="browser-canvas-stage"
        style={{
          cursor: isTakeover && isManaged ? 'pointer' : 'default',
          touchAction: isTakeover && isManaged ? 'none' : undefined,
        }}
      >
        {isTakeover && isManaged && !isClosed ? (
          <textarea
            ref={imeProxyRef}
            tabIndex={-1}
            aria-label={bw.imeInputProxyLabel}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="browser-ime-proxy"
            data-testid="browser-ime-proxy"
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              const committed = e.currentTarget.value || e.data;
              e.currentTarget.value = '';
              if (committed) {
                lastCompositionRef.current = { text: committed, at: Date.now() };
                sendLiveOrReport({ type: 'insert_text', text: committed.slice(0, 4000) });
              }
            }}
            onInput={(e) => {
              const nativeEvt = e.nativeEvent as InputEvent;
              if (isComposingRef.current || nativeEvt.isComposing) return;
              const val = e.currentTarget.value;
              e.currentTarget.value = '';
              if (!val) return;
              if (nativeEvt.inputType === 'insertFromComposition') return;
              const recent = lastCompositionRef.current;
              if (recent && recent.text === val && Date.now() - recent.at < 80) {
                lastCompositionRef.current = null;
                return;
              }
              sendLiveOrReport({ type: 'insert_text', text: val.slice(0, 4000) });
            }}
            onBlur={() => {
              isComposingRef.current = false;
              if (imeProxyRef.current) imeProxyRef.current.value = '';
            }}
            onPaste={handleStagePaste}
            onKeyDown={handleImeProxyKeyDown}
          />
        ) : null}

        <canvas
          ref={canvasRef}
          data-testid="browser-live-canvas"
          role={hasCanvasFrame ? 'img' : undefined}
          aria-label={hasCanvasFrame ? session.title || session.site || bw.title : undefined}
          aria-hidden={!hasCanvasFrame}
          className={
            hasCanvasFrame ? 'absolute inset-0 w-full h-full object-contain block' : 'hidden'
          }
        />

        {!hasCanvasFrame && displaySrc ? (
          <img
            src={displaySrc}
            alt={session.title || session.site || bw.title}
            draggable={false}
            className="absolute inset-0 w-full h-full object-contain block"
          />
        ) : !hasCanvasFrame ? (
          !isManaged ? (
            <div className="flex items-center justify-center w-full h-full px-6 py-10">
              <div
                className="w-full max-w-[420px] rounded-2xl p-6 text-center space-y-3"
                style={{
                  background: 'var(--ailora-surface-elevated)',
                  border: '1px solid var(--ailora-border-subtle)',
                  boxShadow: 'var(--ailora-shadow-soft)',
                }}
              >
                <img
                  src="/assets/brand/ailora-icon-256.png"
                  alt="Ailora"
                  width={48}
                  height={48}
                  className="mx-auto rounded-full object-cover"
                  style={{ border: '1px solid var(--ailora-border-strong)' }}
                />
                <div className="space-y-1">
                  <div
                    className="ailora-serif text-base font-medium truncate"
                    style={{ color: 'var(--ailora-text-primary)' }}
                  >
                    {session.title || session.site || bw.providerLocalChrome}
                  </div>
                  {effectiveUrl && effectiveUrl !== 'about:blank' ? (
                    <div
                      className="text-xs font-mono truncate"
                      style={{ color: 'var(--ailora-text-muted)' }}
                    >
                      {effectiveUrl}
                    </div>
                  ) : null}
                </div>
                <p
                  className="m-0 text-xs leading-relaxed"
                  style={{ color: 'var(--ailora-text-secondary)' }}
                >
                  {bw.liveExtensionPlaceholder}
                </p>
              </div>
            </div>
          ) : (
            <div
              className="flex items-center justify-center w-full h-full px-6 py-12 text-xs text-center"
              style={{ color: 'var(--ailora-text-muted)' }}
            >
              {isClosed
                ? bw.liveClosedNote
                : effectiveUrl && effectiveUrl !== 'about:blank'
                  ? bw.liveNoFrameYet
                  : bw.emptyBody}
            </div>
          )
        ) : null}
      </div>

      {/* Optional compact touch / manual quick-key bar (on-demand via toolbar keyboard icon) */}
      {isTakeover && isManaged && !isClosed && quickKeysOpen ? (
        <div
          className="flex flex-wrap items-center gap-2 px-3 py-2"
          style={{
            background: 'var(--ailora-surface-paper)',
            borderTop: '1px solid var(--ailora-border-subtle)',
          }}
          data-testid="browser-quick-keys-bar"
        >
          <form
            onSubmit={handleInsertTextSubmit}
            className="flex flex-1 min-w-[200px] items-center gap-2"
          >
            <label className="sr-only" htmlFor={imeInputId}>
              {bw.sendTextPlaceholder}
            </label>
            <input
              id={imeInputId}
              type="text"
              maxLength={4000}
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              placeholder={bw.sendTextPlaceholder}
              className="flex-1 min-w-0 min-h-[44px] rounded-full px-3.5 py-2 text-xs"
              style={{
                background: 'var(--ailora-surface-elevated)',
                border: '1px solid var(--ailora-border-subtle)',
                color: 'var(--ailora-text-primary)',
              }}
            />
            <button
              type="submit"
              disabled={!textDraft}
              className="ailora-hit rounded-full px-3.5 py-2 text-xs font-medium border-0 cursor-pointer disabled:cursor-not-allowed shrink-0"
              style={{
                background: !textDraft
                  ? 'var(--ailora-surface-subtle)'
                  : 'var(--ailora-accent-seal)',
                color: !textDraft ? 'var(--ailora-text-muted)' : 'var(--ailora-accent-seal-ink)',
              }}
            >
              {bw.sendTextBtn}
            </button>
          </form>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => sendLiveOrReport({ type: 'key', event: 'press', key: 'Enter' })}
              className="ailora-hit inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs border cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-subtle)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              <CornerDownLeft size={14} aria-hidden="true" />
              <span>{bw.keyEnter}</span>
            </button>
            <button
              type="button"
              onClick={() => sendLiveOrReport({ type: 'key', event: 'press', key: 'Backspace' })}
              className="ailora-hit inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs border cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-subtle)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              <Delete size={14} aria-hidden="true" />
              <span>{bw.keyBackspace}</span>
            </button>
            <button
              type="button"
              aria-label={bw.scrollUp}
              onClick={() =>
                sendLiveOrReport({
                  type: 'wheel',
                  x: Math.round(viewport.width / 2),
                  y: Math.round(viewport.height / 2),
                  delta_x: 0,
                  delta_y: -480,
                })
              }
              className="ailora-hit inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs border cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-subtle)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              <ChevronUp size={14} aria-hidden="true" />
              <span>{bw.scrollUp}</span>
            </button>
            <button
              type="button"
              aria-label={bw.scrollDown}
              onClick={() =>
                sendLiveOrReport({
                  type: 'wheel',
                  x: Math.round(viewport.width / 2),
                  y: Math.round(viewport.height / 2),
                  delta_x: 0,
                  delta_y: 480,
                })
              }
              className="ailora-hit inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-xs border cursor-pointer"
              style={{
                background: 'var(--ailora-surface-elevated)',
                borderColor: 'var(--ailora-border-subtle)',
                color: 'var(--ailora-text-secondary)',
              }}
            >
              <ChevronDown size={14} aria-hidden="true" />
              <span>{bw.scrollDown}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

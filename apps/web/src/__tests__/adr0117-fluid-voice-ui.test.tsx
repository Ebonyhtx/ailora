import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceStatusPayload } from '@ailora/protocol';
import { useRef, useState } from 'react';
import { ComposerDock } from '../components/ComposerDock.js';
import { ComposerIsland } from '../components/composer/ComposerIsland.js';
import { FluidSilkWave } from '../components/motion/FluidSilkWave.js';
import { VoiceInputCard } from '../components/settings/VoiceInputCard.js';
import {
  notifyVoiceConfigUpdated,
  useVoiceDictation,
  type VoiceDictationErrorKind,
} from '../hooks/useVoiceDictation.js';
import { ailoraApi } from '../lib/api.js';
import { getCopy } from '../lib/i18n.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';
import {
  computePcm16AudioLevel,
  startVoicePcmCapture,
  type VoiceAudioLevelFrame,
} from '../lib/voice-capture.js';

interface FakeWs {
  readonly url: string;
  binaryType: string;
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((evt: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  readonly sent: unknown[];
  send: (data: unknown) => void;
  close: () => void;
}

function createFakeWsFactory() {
  const sockets: FakeWs[] = [];
  const create = (url: string): WebSocket => {
    const ws: FakeWs = {
      url,
      binaryType: 'blob',
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      sent: [],
      send(data: unknown) {
        this.sent.push(data);
      },
      close() {
        this.readyState = 3;
      },
    };
    sockets.push(ws);
    return ws as unknown as WebSocket;
  };
  return { sockets, create };
}

function synthesizeSinePcm16(freqHz: number, amplitude: number, samples = 1600): ArrayBuffer {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    const sample = amplitude * Math.sin((2 * Math.PI * freqHz * i) / 16_000);
    out[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
  }
  return out.buffer;
}

function makeBaseStatus(overrides: Partial<VoiceStatusPayload> = {}): VoiceStatusPayload {
  return {
    state: 'ready',
    sidecar_alive: false,
    models_loaded: false,
    active_sessions: 0,
    max_sessions: 2,
    python_available: true,
    sherpa_available: true,
    custom_sidecar_configured: false,
    detail: null,
    config: {
      enabled: true,
      provider: 'local',
      mirror: 'modelscope',
      idle_unload_minutes: 10,
      post_correction_enabled: true,
      use_builtin_hotwords: true,
      auto_context_hotwords: true,
      hotwords: [],
      input_mode: 'toggle',
    },
    models: [
      {
        id: 'silero-vad',
        role: 'vad',
        label: 'Silero VAD v5',
        size_mb: 2,
        required: true,
        installed: true,
        installed_sha256: 'a'.repeat(64),
        installed_at: '2026-12-30T00:00:00Z',
      },
    ],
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
        app_id: null,
        resource_id: 'volc.seedasr.sauc.duration',
      },
      dashscope_asr: {
        configured: false,
        model: 'qwen3-asr-flash-realtime',
        workspace_id: null,
      },
    },
    ...overrides,
  };
}

const LEGACY_STREAM_PREFIX = ['.', 'wis', 'pr-stream-'].join('');
const LEGACY_STREAM_SHELL_SELECTOR = `${LEGACY_STREAM_PREFIX}shell`;

function selectOption(option: HTMLElement): void {
  fireEvent.pointerDown(option, { pointerType: 'mouse', button: 0 });
  fireEvent.click(option);
}

describe('ADR-0117 Fluid Silk Voice Wave, Voice 2A UI & Neo Editorial polish', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    document.documentElement.removeAttribute('data-motion');
    window.localStorage.removeItem('ailora_motion_intensity');
  });

  it('computes real PCM RMS + 3-band spectral envelopes and invokes onAudioLevel in startVoicePcmCapture', async () => {
    const silence = computePcm16AudioLevel(new ArrayBuffer(3200));
    expect(silence.level).toBe(0);
    expect(silence.bands).toEqual([0, 0, 0]);

    const lowTone = computePcm16AudioLevel(synthesizeSinePcm16(180, 0.35));
    const midTone = computePcm16AudioLevel(synthesizeSinePcm16(1000, 0.35));
    const highTone = computePcm16AudioLevel(synthesizeSinePcm16(4600, 0.35));

    expect(lowTone.level).toBeGreaterThan(0.2);
    expect(lowTone.bands[0]).toBeGreaterThan(lowTone.bands[1]);
    expect(lowTone.bands[0]).toBeGreaterThan(lowTone.bands[2]);

    expect(midTone.bands[1]).toBeGreaterThan(midTone.bands[0]);
    expect(midTone.bands[1]).toBeGreaterThan(midTone.bands[2]);

    expect(highTone.bands[2]).toBeGreaterThan(highTone.bands[0]);
    expect(highTone.bands[2]).toBeGreaterThan(highTone.bands[1]);

    // Verify startVoicePcmCapture invokes onAudioLevel alongside onPcmFrame on ScriptProcessor fallback.
    const prevSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const prevAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
    const prevMediaDevices = navigator.mediaDevices;
    const processRef: { fn: ((evt: AudioProcessingEvent) => void) | null } = { fn: null };

    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    class MockAudioContext {
      state = 'running';
      sampleRate = 16_000;
      destination = {};
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => {
        this.state = 'closed';
      });
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }));
      createScriptProcessor = vi.fn(() => ({
        set onaudioprocess(fn: ((evt: AudioProcessingEvent) => void) | null) {
          processRef.fn = fn;
        },
        get onaudioprocess() {
          return processRef.fn;
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = MockAudioContext;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      },
    });

    try {
      const pcmFrames: ArrayBuffer[] = [];
      const levelFrames: VoiceAudioLevelFrame[] = [];
      const handle = await startVoicePcmCapture({
        onPcmFrame: (buf) => pcmFrames.push(buf),
        onAudioLevel: (frame) => levelFrames.push(frame),
      });

      const floatSamples = new Float32Array(1600);
      for (let i = 0; i < floatSamples.length; i += 1) {
        floatSamples[i] = 0.28 * Math.sin((2 * Math.PI * 600 * i) / 16_000);
      }
      processRef.fn?.({
        inputBuffer: { getChannelData: () => floatSamples },
      } as unknown as AudioProcessingEvent);

      expect(pcmFrames.length).toBe(1);
      expect(levelFrames.length).toBe(1);
      expect(levelFrames[0]!.level).toBeGreaterThan(0.15);
      expect(levelFrames[0]!.bands[0]).toBeGreaterThanOrEqual(0);
      expect(levelFrames[0]!.bands[1]).toBeGreaterThan(0.1);
      await handle.stop();
    } finally {
      if (prevSecure) Object.defineProperty(window, 'isSecureContext', prevSecure);
      else delete (window as unknown as { isSecureContext?: unknown }).isSecureContext;
      (window as unknown as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: prevMediaDevices,
      });
    }
  });

  it('renders FluidSilkWave with HTML5 canvas, 3 silk strokes, zero <svg>, zero legacy stream bars, and graceful jsdom hairline fallback', () => {
    const levelRef = { current: { level: 0.65, bands: [0.5, 0.7, 0.4] as const } };

    // 1. Default jsdom (getContext('2d') === null): falls back cleanly to static hairline with <canvas> intact and 0 <svg>.
    const fallbackView = render(
      <AiloraMotionProvider intensity="full">
        <FluidSilkWave audioLevelRef={levelRef} state="listening" />
      </AiloraMotionProvider>,
    );
    const waveHost = fallbackView.container.querySelector('[data-testid="fluid-silk-wave"]');
    expect(waveHost?.getAttribute('data-fallback')).toBe('hairline');
    expect(fallbackView.container.querySelector('canvas.fluid-silk-wave-canvas')).not.toBeNull();
    expect(fallbackView.container.querySelector('svg')).toBeNull();
    expect(fallbackView.container.querySelector('.fluid-silk-wave-hairline')).not.toBeNull();
    cleanup();

    // 2. With 2D context available: draws 3 translucent layered sine ribbons in rAF without React re-renders.
    const stroke = vi.fn();
    const beginPath = vi.fn();
    const moveTo = vi.fn();
    const lineTo = vi.fn();
    const clearRect = vi.fn();
    const save = vi.fn();
    const restore = vi.fn();
    const setTransform = vi.fn();
    const ctxMock = {
      stroke,
      beginPath,
      moveTo,
      lineTo,
      clearRect,
      save,
      restore,
      setTransform,
      strokeStyle: '',
      globalAlpha: 1,
      lineWidth: 1,
      lineCap: 'round',
      lineJoin: 'round',
    };
    const ctxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(ctxMock as unknown as CanvasRenderingContext2D);
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const prevDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 603,
      bottom: 26,
      width: 603,
      height: 26,
      toJSON: () => ({}),
    } as DOMRect);

    try {
      const view = render(
        <AiloraMotionProvider intensity="full">
          <FluidSilkWave audioLevelRef={levelRef} state="listening" />
        </AiloraMotionProvider>,
      );
      expect(
        view.container
          .querySelector('[data-testid="fluid-silk-wave"]')
          ?.getAttribute('data-fallback'),
      ).toBe('canvas');
      expect(view.container.querySelector('svg')).toBeNull();
      // Initial mount MUST sync canvas backing store from HTML default 300x150 to host rect * dpr.
      const canvasEl = view.container.querySelector(
        'canvas.fluid-silk-wave-canvas',
      ) as HTMLCanvasElement;
      expect(canvasEl.width).toBe(1206);
      expect(canvasEl.height).toBe(52);
      expect(rafCallbacks.length).toBeGreaterThan(0);
      rafCallbacks.shift()?.(16);
      expect(stroke).toHaveBeenCalledTimes(3);

      // Reduced motion ('off') skips continuous rAF loop, draws a static hairline, and redraws
      // with updated styling whenever `state` changes (listening -> polishing -> paused).
      stroke.mockClear();
      rafCallbacks.length = 0;
      view.rerender(
        <AiloraMotionProvider intensity="off">
          <FluidSilkWave audioLevelRef={levelRef} state="listening" />
        </AiloraMotionProvider>,
      );
      expect(rafCallbacks).toHaveLength(0);
      expect(stroke).toHaveBeenCalledTimes(1);
      const listeningAlpha = ctxMock.globalAlpha;

      view.rerender(
        <AiloraMotionProvider intensity="off">
          <FluidSilkWave audioLevelRef={levelRef} state="polishing" />
        </AiloraMotionProvider>,
      );
      expect(stroke).toHaveBeenCalledTimes(2);

      view.rerender(
        <AiloraMotionProvider intensity="off">
          <FluidSilkWave audioLevelRef={levelRef} state="paused" />
        </AiloraMotionProvider>,
      );
      expect(stroke).toHaveBeenCalledTimes(3);
      expect(ctxMock.globalAlpha).toBeLessThan(listeningAlpha);
    } finally {
      rectSpy.mockRestore();
      if (prevDpr) Object.defineProperty(window, 'devicePixelRatio', prevDpr);
      else delete (window as unknown as { devicePixelRatio?: unknown }).devicePixelRatio;
      ctxSpy.mockRestore();
      rafSpy.mockRestore();
    }
  });

  it('supports press-and-hold mode, holds polishing spinner until voice.ended, and surfaces pausedByManualEdit hint in ComposerDock', async () => {
    const copy = getCopy('zh-CN');
    const wsFactory = createFakeWsFactory();
    const errors: VoiceDictationErrorKind[] = [];
    const startCapture = vi.fn(
      async ({
        onAudioLevel,
      }: {
        readonly onPcmFrame: (buf: ArrayBuffer) => void;
        readonly onAudioLevel?: ((frame: VoiceAudioLevelFrame) => void) | undefined;
        readonly workletUrl?: string | undefined;
        readonly signal?: AbortSignal | undefined;
      }) => {
        onAudioLevel?.({ level: 0.6, bands: [0.5, 0.6, 0.4] });
        return { stop: vi.fn(async () => undefined) };
      },
    );

    function HoldAndPolishHarness() {
      const [text, setText] = useState('');
      const textRef = useRef('');
      const composerRef = useRef<HTMLTextAreaElement | null>(null);
      const uploadRef = useRef<HTMLInputElement | null>(null);
      const setSynced = (next: string) => {
        textRef.current = next;
        setText(next);
      };
      const voice = useVoiceDictation({
        locale: 'zh-CN',
        onError: (k) => errors.push(k),
        getSelectionAnchor: () => ({ start: textRef.current.length, end: textRef.current.length }),
        getCurrentText: () => textRef.current,
        setComposerText: setSynced,
        createWebSocket: wsFactory.create,
        startCapture,
        fetchVoiceStatus: async () =>
          makeBaseStatus({
            config: {
              ...makeBaseStatus().config,
              input_mode: 'hold',
            },
          }),
      });
      return (
        <AiloraMotionProvider intensity="full">
          <ComposerDock
            composerRef={composerRef}
            uploadInputRef={uploadRef}
            copy={copy}
            value={text}
            stagedRefs={[]}
            stagedAttachments={[]}
            transientNote={null}
            recording={voice.recording}
            voiceState={voice.state}
            audioLevelRef={voice.audioLevelRef}
            voiceInputMode={voice.inputMode}
            voicePausedByManualEdit={voice.pausedByManualEdit}
            onChangeText={(next) => {
              voice.notifyUserEdit();
              setSynced(next);
            }}
            onTypingChange={vi.fn()}
            onRemoveRef={vi.fn()}
            onUpdateSnippetRef={vi.fn()}
            onAddSnippetRef={vi.fn()}
            onClearReplyQuote={vi.fn()}
            onStageFiles={vi.fn()}
            onRemoveAttachment={vi.fn()}
            onToggleVoice={voice.toggle}
            onVoicePressStart={voice.pressStart}
            onVoicePressEnd={voice.pressEnd}
            onCancelVoice={voice.cancel}
            onSend={vi.fn()}
            onKeyDown={vi.fn()}
          />
        </AiloraMotionProvider>
      );
    }

    const view = render(<HoldAndPolishHarness />);
    const voiceBtn = screen.getByRole('button', { name: copy.composerVoice });

    // Input mode loads from voice status -> 'hold'.
    await waitFor(() => {
      expect(voiceBtn.getAttribute('data-voice-mode')).toBe('hold');
    });

    // PointerDown starts listening -> renders borderless FluidSilkWave canvas + '听写中' label (zero legacy stream shell).
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerType: 'mouse' });
    expect(voiceBtn.getAttribute('data-voice-state')).toBe('listening');
    expect(view.container.querySelector('.composer-pill')?.getAttribute('data-voice-active')).toBe(
      'true',
    );
    const mainRow = view.container.querySelector('.composer-main-row') as HTMLElement | null;
    expect(mainRow?.getAttribute('data-voice-active')).toBe('true');
    // Keep flex layout in @layer components CSS instead of Tailwind utilities that override mobile rules.
    expect(mainRow?.classList.contains('items-end')).toBe(false);
    expect(mainRow?.classList.contains('gap-1')).toBe(false);
    expect(screen.getByTestId('fluid-silk-wave').querySelector('canvas')).not.toBeNull();
    expect(screen.getByTestId('composer-voice-label').textContent).toBe('听写中');
    expect(view.container.querySelector(LEGACY_STREAM_SHELL_SELECTOR)).toBeNull();

    const ws1 = wsFactory.sockets[0]!;
    await act(async () => {
      ws1.onopen?.();
      await Promise.resolve();
    });
    const sid1 = (JSON.parse(String(ws1.sent[0])) as { session_id: string }).session_id;

    // PointerUp ends capture and enters polishing state -> renders Loader2 spinner (never jumps back to mic!).
    fireEvent.pointerUp(voiceBtn, { button: 0, pointerType: 'mouse' });
    expect(voiceBtn.getAttribute('data-voice-state')).toBe('polishing');
    expect(screen.getByTestId('composer-voice-polishing-icon')).toBeTruthy();

    // Even after voice.final({ polishing: true }) + voice.corrected, stays polishing until voice.ended.
    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.final',
          session_id: sid1,
          utterance_id: 'u1',
          text: '原始句子',
          polishing: true,
        }),
      });
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.corrected',
          session_id: sid1,
          utterance_id: 'u1',
          text: '润色句子',
          applied: true,
        }),
      });
    });
    expect(voiceBtn.getAttribute('data-voice-state')).toBe('polishing');
    expect(screen.getByTestId('composer-voice-polishing-icon')).toBeTruthy();

    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.ended',
          session_id: sid1,
          reason: 'stopped',
        }),
      });
    });
    expect(voiceBtn.getAttribute('data-voice-state')).toBe('idle');
    expect(screen.queryByTestId('composer-voice-strip')).toBeNull();

    // Session 2: Manual edit freezes dictation and stop() cancels immediately without entering polishing.
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerType: 'mouse' });
    expect(voiceBtn.getAttribute('data-voice-state')).toBe('listening');
    const ws2 = wsFactory.sockets[1]!;
    await act(async () => {
      ws2.onopen?.();
      await Promise.resolve();
    });
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '手动输入' } });
    expect(screen.getByTestId('composer-voice-label').textContent).toBe('已手动编辑，语音暂挂');

    fireEvent.pointerUp(voiceBtn, { button: 0, pointerType: 'mouse' });
    expect(voiceBtn.getAttribute('data-voice-state')).toBe('idle');
    expect(screen.queryByTestId('composer-voice-polishing-icon')).toBeNull();
    expect(textarea.value).toBe('手动输入');
    const ws2Commands = ws2.sent.map((raw) => (JSON.parse(String(raw)) as { type?: string }).type);
    expect(ws2Commands).toContain('cancel');
    expect(ws2Commands).not.toContain('stop');

    // Switching back to toggle mode via Settings notification updates button mode live.
    act(() => {
      notifyVoiceConfigUpdated('toggle');
    });
    expect(voiceBtn.getAttribute('data-voice-mode')).toBe('toggle');
    expect(errors).toEqual([]);
  });

  it('hardens hold-to-speak against contextmenu, pointercancel, lostpointercapture, window blur, and visibilitychange', () => {
    const copy = getCopy('zh-CN');
    const onToggleVoice = vi.fn();
    const onVoicePressStart = vi.fn();
    const onVoicePressEnd = vi.fn();

    function HoldGuardHarness({ mode }: { readonly mode: 'hold' | 'toggle' }) {
      const composerRef = useRef<HTMLTextAreaElement | null>(null);
      const uploadRef = useRef<HTMLInputElement | null>(null);
      return (
        <AiloraMotionProvider intensity="off">
          <ComposerDock
            composerRef={composerRef}
            uploadInputRef={uploadRef}
            copy={copy}
            value=""
            stagedRefs={[]}
            stagedAttachments={[]}
            transientNote={null}
            recording={false}
            voiceState="idle"
            voiceInputMode={mode}
            onChangeText={vi.fn()}
            onTypingChange={vi.fn()}
            onRemoveRef={vi.fn()}
            onUpdateSnippetRef={vi.fn()}
            onAddSnippetRef={vi.fn()}
            onClearReplyQuote={vi.fn()}
            onStageFiles={vi.fn()}
            onRemoveAttachment={vi.fn()}
            onToggleVoice={onToggleVoice}
            onVoicePressStart={onVoicePressStart}
            onVoicePressEnd={onVoicePressEnd}
            onSend={vi.fn()}
            onKeyDown={vi.fn()}
          />
        </AiloraMotionProvider>
      );
    }

    const view = render(<HoldGuardHarness mode="hold" />);
    const voiceBtn = screen.getByRole('button', { name: copy.composerVoice });

    // 1. Long-press contextmenu is suppressed in hold mode.
    const ctxEvt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    voiceBtn.dispatchEvent(ctxEvt);
    expect(ctxEvt.defaultPrevented).toBe(true);

    // 2. Normal pointerdown -> pointerup -> lostpointercapture -> trailing click suppresses trailing click.
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerType: 'touch' });
    fireEvent.pointerUp(voiceBtn, { button: 0, pointerType: 'touch' });
    fireEvent.lostPointerCapture(voiceBtn);
    fireEvent.click(voiceBtn);
    expect(onVoicePressStart).toHaveBeenCalledTimes(1);
    expect(onVoicePressEnd).toHaveBeenCalledTimes(1);
    expect(onToggleVoice).toHaveBeenCalledTimes(0);

    // 3. pointercancel ends hold AND clears click suppression so a subsequent keyboard click works.
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerType: 'touch' });
    fireEvent.pointerCancel(voiceBtn);
    expect(onVoicePressStart).toHaveBeenCalledTimes(2);
    expect(onVoicePressEnd).toHaveBeenCalledTimes(2);
    fireEvent.click(voiceBtn);
    expect(onToggleVoice).toHaveBeenCalledTimes(1);

    // 4. window blur while holding ends hold and clears click suppression.
    fireEvent.pointerDown(voiceBtn, { button: 0, pointerType: 'touch' });
    fireEvent.blur(window);
    expect(onVoicePressEnd).toHaveBeenCalledTimes(3);
    fireEvent.click(voiceBtn);
    expect(onToggleVoice).toHaveBeenCalledTimes(2);

    // 5. document visibilitychange -> hidden while holding ends hold cleanly.
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    try {
      fireEvent.pointerDown(voiceBtn, { button: 0, pointerType: 'touch' });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      fireEvent(document, new Event('visibilitychange'));
      expect(onVoicePressEnd).toHaveBeenCalledTimes(4);
    } finally {
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    }

    // 6. Toggle mode does not suppress contextmenu.
    view.rerender(<HoldGuardHarness mode="toggle" />);
    const toggleCtxEvt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    voiceBtn.dispatchEvent(toggleCtxEvt);
    expect(toggleCtxEvt.defaultPrevented).toBe(false);
  });

  it('maps VOICE_CLOUD_* errors to plain-language notices with Settings action in ComposerIsland', async () => {
    const copy = getCopy('zh-CN');
    const onNotifyError = vi.fn();
    const onOpenVoiceSettings = vi.fn();
    const sockets: FakeWs[] = [];

    class MockWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly url: string;
      binaryType = 'blob';
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((evt: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      sent: unknown[] = [];
      send = (d: unknown) => this.sent.push(d);
      close = () => {
        this.readyState = 3;
      };
      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
    }

    const prevWs = globalThis.WebSocket;
    const prevFetch = globalThis.fetch;
    const prevSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const prevAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
    const prevMedia = navigator.mediaDevices;

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
    (globalThis as unknown as { fetch: unknown }).fetch = vi.fn(async (input: unknown) => {
      if (String(input).includes('/api/ws-ticket')) {
        return {
          ok: true,
          json: async () => ({ ticket: 'tkt_cloud' }),
          text: async () => '{"ticket":"tkt_cloud"}',
        };
      }
      return { ok: false, json: async () => ({}), text: async () => '{}' };
    });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    class MockAudioContext {
      state = 'running';
      sampleRate = 16_000;
      destination = {};
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => {
        this.state = 'closed';
      });
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createGain = vi.fn(() => ({ gain: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }));
      createScriptProcessor = vi.fn(() => ({
        onaudioprocess: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = MockAudioContext;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
    });

    try {
      render(
        <AiloraMotionProvider intensity="off">
          <ComposerIsland
            copy={copy}
            locale="zh-CN"
            transientNote={null}
            onNotifyError={onNotifyError}
            onOpenVoiceSettings={onOpenVoiceSettings}
            onSubmitDraft={vi.fn(async () => undefined)}
          />
        </AiloraMotionProvider>,
      );

      const voiceBtn = screen.getByRole('button', { name: copy.composerVoice });
      const cloudCases = [
        ['VOICE_CLOUD_NOT_CONFIGURED', copy.common.voiceCloudNotConfigured],
        ['VOICE_CLOUD_AUTH_FAILED', copy.common.voiceCloudAuthFailed],
        ['VOICE_CLOUD_UNAVAILABLE', copy.common.voiceCloudUnavailable],
      ] as const;

      for (let idx = 0; idx < cloudCases.length; idx += 1) {
        const [code, expectedMsg] = cloudCases[idx]!;
        fireEvent.click(voiceBtn);
        await waitFor(() => expect(sockets).toHaveLength(idx + 1));

        act(() => {
          sockets[idx]!.onmessage?.({
            data: JSON.stringify({
              kind: 'voice.error',
              code,
              message: 'cloud voice failure',
              recoverable: false,
            }),
          });
        });
        expect(onNotifyError).toHaveBeenCalledWith(
          expectedMsg,
          expect.objectContaining({ label: copy.voiceOpenSettings }),
        );
      }
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs;
      (globalThis as unknown as { fetch: unknown }).fetch = prevFetch;
      if (prevSecure) Object.defineProperty(window, 'isSecureContext', prevSecure);
      else delete (window as unknown as { isSecureContext?: unknown }).isSecureContext;
      (window as unknown as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: prevMedia });
    }
  });

  it('switches VoiceInputCard to cloud ASR, shows non-folded L1 missing-key notice, saves masked credentials, and configures input mode in L2', async () => {
    const localStatus = makeBaseStatus();
    const volcUnconfiguredStatus = makeBaseStatus({
      state: 'error',
      config: { ...localStatus.config, provider: 'volcengine_asr' },
    });
    const volcConfiguredStatus = makeBaseStatus({
      state: 'ready',
      config: { ...localStatus.config, provider: 'volcengine_asr' },
      cloud: {
        ...localStatus.cloud,
        volcengine_asr: {
          configured: true,
          app_id: 'app-123',
          resource_id: 'volc.seedasr.sauc.duration',
        },
      },
    });
    const holdModeStatus = makeBaseStatus({
      state: 'ready',
      config: { ...volcConfiguredStatus.config, input_mode: 'hold' },
      cloud: volcConfiguredStatus.cloud,
    });
    const postCorrectOffStatus = makeBaseStatus({
      state: 'ready',
      config: { ...holdModeStatus.config, post_correction_enabled: false },
      cloud: holdModeStatus.cloud,
    });
    const clearedVolcStatus = makeBaseStatus({
      state: 'error',
      config: postCorrectOffStatus.config,
      cloud: localStatus.cloud,
    });

    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(localStatus);
    const patchSpy = vi
      .spyOn(ailoraApi, 'patchVoiceConfig')
      .mockResolvedValueOnce({
        ok: true,
        config: volcUnconfiguredStatus.config,
        status: volcUnconfiguredStatus,
      })
      .mockResolvedValueOnce({
        ok: true,
        config: volcConfiguredStatus.config,
        status: volcConfiguredStatus,
      })
      .mockResolvedValueOnce({
        ok: true,
        config: holdModeStatus.config,
        status: holdModeStatus,
      })
      .mockResolvedValueOnce({
        ok: true,
        config: postCorrectOffStatus.config,
        status: postCorrectOffStatus,
      })
      .mockResolvedValueOnce({
        ok: true,
        config: clearedVolcStatus.config,
        status: clearedVolcStatus,
      });

    render(<VoiceInputCard locale="zh-CN" onNotify={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('settings-voice-card')).toBeTruthy());

    // Switch L1 ASR engine Select to Volcengine Seed-ASR 2.0.
    const engineSelect = screen.getByRole('combobox', { name: '识别引擎' });
    fireEvent.click(engineSelect);
    const volcOption = await screen.findByRole('option', { name: /火山引擎 Seed-ASR 2\.0/ });
    selectOption(volcOption);

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith({ provider: 'volcengine_asr' });
      const callout = screen.getByTestId('settings-voice-cloud-unconfigured');
      expect(callout.textContent).toContain('请展开下方设置区域');
      expect(screen.getByTestId('settings-voice-status').textContent).toBe('待配置密钥');
    });

    // Open L2 disclosure -> L1 notice drops "expand below" instruction and token placeholder stays compact.
    fireEvent.click(screen.getByTestId('settings-voice-advanced-toggle'));
    const appIdInput = (await screen.findByLabelText('App ID')) as HTMLInputElement;
    const tokenInput = screen.getByLabelText('Access Token') as HTMLInputElement;
    expect(tokenInput.type).toBe('password');
    expect(tokenInput.placeholder).toBe('填入服务密钥');
    expect(screen.getByTestId('settings-voice-cloud-unconfigured').textContent).not.toContain(
      '展开下方',
    );
    expect(screen.getByTestId('settings-voice-cloud-unconfigured').textContent).toContain(
      '请在下方填入并保存密钥',
    );

    fireEvent.change(appIdInput, { target: { value: 'app-123' } });
    fireEvent.change(tokenInput, { target: { value: 'tok_secret_value_for_test' } });
    fireEvent.click(screen.getByTestId('settings-voice-cloud-save'));

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith({
        cloud_volcengine: {
          app_id: 'app-123',
          resource_id: 'volc.seedasr.sauc.duration',
          access_token: 'tok_secret_value_for_test',
        },
      });
      expect(tokenInput.value).toBe('');
      expect(tokenInput.placeholder).toBe('已加密保存，输入可更新');
      expect(screen.queryByTestId('settings-voice-cloud-unconfigured')).toBeNull();
      expect(screen.getByTestId('settings-voice-status').textContent).toBe('已就绪');
    });

    // Switch trigger mode in L2 to hold-to-speak.
    const modeSelect = screen.getByRole('combobox', { name: '麦克风触发方式' });
    fireEvent.click(modeSelect);
    selectOption(await screen.findByRole('option', { name: /按住说话/ }));
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith({ input_mode: 'hold' });
    });

    // Toggle post-correction switch in L2.
    const postCorrectSwitch = screen.getByRole('switch', { name: '大模型轻度润色' });
    fireEvent.click(postCorrectSwitch);
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith({ post_correction_enabled: false });
    });

    // Clear saved cloud secret -> sends clear_secret: true and restores L1 unconfigured callout.
    fireEvent.click(screen.getByTestId('settings-voice-cloud-clear'));
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith({ cloud_volcengine: { clear_secret: true } });
      expect(screen.getByTestId('settings-voice-cloud-unconfigured')).toBeTruthy();
    });

    // English VoiceInputCard also swaps L1 notice when L2 opens and uses compact mobile placeholders.
    cleanup();
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(
      makeBaseStatus({
        state: 'error',
        config: { ...localStatus.config, provider: 'dashscope_asr' },
      }),
    );
    render(<VoiceInputCard locale="en-US" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-cloud-unconfigured').textContent).toContain(
        'Open the section below',
      );
    });
    fireEvent.click(screen.getByTestId('settings-voice-advanced-toggle'));
    const dashKeyInput = (await screen.findByLabelText('API Key')) as HTMLInputElement;
    expect(dashKeyInput.placeholder).toBe('Enter service key');
    expect(screen.getByTestId('settings-voice-cloud-unconfigured').textContent).not.toContain(
      'Open the section below',
    );
    expect(screen.getByTestId('settings-voice-cloud-unconfigured').textContent).toContain(
      'Enter and save your credentials below',
    );
  });

  it('keeps Neo Editorial stylesheets free of legacy grain, global-ripple, and stream-bar rules, and preserves mobile voice layout guards', () => {
    const shellCss = readFileSync(resolve(__dirname, '../styles/desk-shell.css'), 'utf8');
    const materialCss = readFileSync(resolve(__dirname, '../styles/desk-material.css'), 'utf8');
    const batch22Css = readFileSync(resolve(__dirname, '../styles/desk-batch22.css'), 'utf8');
    const systemCss = readFileSync(resolve(__dirname, '../styles/desk-system.css'), 'utf8');
    expect(shellCss).toMatch(/\.ailora-grain\s*\{[^}]*display:\s*none;/);
    expect(shellCss).toContain('--chat-scroll-top: 172px;');
    expect(materialCss).not.toContain(LEGACY_STREAM_PREFIX);
    expect(materialCss).toContain('.fluid-silk-wave-canvas');
    expect(materialCss).toContain("[data-voice-mode='hold']");
    expect(materialCss).toMatch(
      /\.composer-main-row\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*flex-end;[^}]*gap:\s*var\(--ailora-space-4\);/,
    );
    expect(materialCss).toContain(".composer-main-row[data-voice-active='true']");
    expect(materialCss).toContain('margin-top: var(--ailora-space-6);');
    expect(batch22Css).toContain('font-weight: 500;');
    expect(systemCss).not.toContain('.ailora-global-ripple');
    expect(existsSync(resolve(__dirname, '../lib/global-ripple.ts'))).toBe(false);
  });
});

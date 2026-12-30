import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceStatusPayload } from '@ailora/protocol';
import { useRef, useState } from 'react';
import { useVoiceDictation, type VoiceDictationErrorKind } from '../hooks/useVoiceDictation.js';
import { downsampleFloat32ToPcm16 } from '../lib/voice-capture.js';
import { VoiceInputCard } from '../components/settings/VoiceInputCard.js';
import { ailoraApi } from '../lib/api.js';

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

describe('Phase 3 (ADR-0095): local voice capture, 3-state anchored dictation & Settings VoiceInputCard', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('downsamples 48 kHz mono Float32 audio cleanly to 16 kHz Int16LE PCM with anti-aliasing and safe clamping', () => {
    const samples48k = new Float32Array(4800);
    // First 3 samples saturated +1.5, next 3 saturated -1.5, rest alternating 24 kHz Nyquist noise.
    samples48k[0] = 1.5;
    samples48k[1] = 1.5;
    samples48k[2] = 1.5;
    samples48k[3] = -1.5;
    samples48k[4] = -1.5;
    samples48k[5] = -1.5;
    for (let i = 6; i < samples48k.length; i += 1) {
      samples48k[i] = i % 2 === 0 ? 0.9 : -0.9;
    }
    const pcm16 = downsampleFloat32ToPcm16(samples48k, 48_000);
    expect(pcm16.length).toBe(1600);
    expect(pcm16[0]).toBe(32767);
    expect(pcm16[1]).toBe(-32768);
    // 24 kHz Nyquist energy is attenuated by 3-sample averaging instead of full-scale aliasing (~0.3 vs 0.9).
    expect(Math.abs(pcm16[2]!)).toBeLessThan(12000);
  });

  it('runs partial -> final -> polishing -> corrected replacement, freezes on manual edit, supports Cancel rollback, and reports honest setup errors', async () => {
    const wsFactory = createFakeWsFactory();
    const errors: VoiceDictationErrorKind[] = [];
    let emitPcm: ((buf: ArrayBuffer) => void) | null = null;
    const captureStop = vi.fn(async () => undefined);
    const startCapture = vi.fn(
      async ({ onPcmFrame }: { onPcmFrame: (buf: ArrayBuffer) => void }) => {
        emitPcm = onPcmFrame;
        return { stop: captureStop };
      },
    );

    function DictationHarness() {
      const [text, setText] = useState('前缀');
      const textRef = useRef(text);
      textRef.current = text;
      const setTextSynced = (next: string) => {
        textRef.current = next;
        setText(next);
      };
      const voice = useVoiceDictation({
        locale: 'zh-CN',
        onError: (kind) => errors.push(kind),
        getSelectionAnchor: () => ({ start: textRef.current.length, end: textRef.current.length }),
        getCurrentText: () => textRef.current,
        setComposerText: setTextSynced,
        createWebSocket: wsFactory.create,
        startCapture,
      });
      return (
        <div>
          <span data-testid="voice-state">{voice.state}</span>
          <textarea
            data-testid="dictation-input"
            value={text}
            onChange={(e) => {
              voice.notifyUserEdit();
              setTextSynced(e.target.value);
            }}
          />
          <button type="button" onClick={voice.toggle}>
            toggle
          </button>
          <button type="button" onClick={voice.cancel}>
            cancel
          </button>
        </div>
      );
    }

    render(<DictationHarness />);
    const input = screen.getByTestId('dictation-input') as HTMLTextAreaElement;
    const stateEl = screen.getByTestId('voice-state');

    // 1. Start session -> open WS -> send binary PCM -> partial -> stop -> final(polishing) -> corrected -> ended
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(stateEl.textContent).toBe('listening');
    const ws1 = wsFactory.sockets[0]!;
    await act(async () => {
      ws1.onopen?.();
      await Promise.resolve();
    });
    const startMsg = JSON.parse(String(ws1.sent[0])) as { type: string; session_id: string };
    expect(startMsg.type).toBe('start');

    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.ready',
          session_id: startMsg.session_id,
          sample_rate: 16_000,
          pass1: true,
          pass2: true,
          post_correction: true,
        }),
      });
      emitPcm?.(new ArrayBuffer(3200));
    });
    expect(
      ws1.sent.some((frame) => frame instanceof ArrayBuffer && frame.byteLength === 3200),
    ).toBe(true);

    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.partial',
          session_id: startMsg.session_id,
          utterance_id: 'u1',
          text: '讨论爱洛拉',
        }),
      });
    });
    expect(input.value).toBe('前缀讨论爱洛拉');

    // Click toggle to stop -> transitions to polishing, stops mic capture
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(stateEl.textContent).toBe('polishing');
    expect(captureStop).toHaveBeenCalledTimes(1);

    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.final',
          session_id: startMsg.session_id,
          utterance_id: 'u1',
          text: '讨论爱洛拉进度',
          polishing: true,
        }),
      });
    });
    expect(input.value).toBe('前缀讨论爱洛拉进度');

    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.corrected',
          session_id: startMsg.session_id,
          utterance_id: 'u1',
          text: '讨论Ailora进度。',
          applied: true,
        }),
      });
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.ended',
          session_id: startMsg.session_id,
          reason: 'stopped',
        }),
      });
    });
    expect(input.value).toBe('前缀讨论Ailora进度。');
    expect(stateEl.textContent).toBe('idle');

    // 2. Manual user edit during polishing freezes replacement so late voice.corrected NEVER overwrites user edit!
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    const ws2 = wsFactory.sockets[1]!;
    await act(async () => {
      ws2.onopen?.();
      await Promise.resolve();
    });
    const start2 = JSON.parse(String(ws2.sent[0])) as { session_id: string };
    act(() => {
      ws2.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.final',
          session_id: start2.session_id,
          utterance_id: 'u2',
          text: '第二句草稿',
          polishing: true,
        }),
      });
    });
    fireEvent.change(input, { target: { value: '用户亲手改过的句子' } });
    act(() => {
      ws2.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.corrected',
          session_id: start2.session_id,
          utterance_id: 'u2',
          text: '绝不能覆盖用户编辑',
          applied: true,
        }),
      });
      ws2.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.ended',
          session_id: start2.session_id,
          reason: 'stopped',
        }),
      });
    });
    expect(input.value).toBe('用户亲手改过的句子');

    // 3. Cancel restores pre-dictation text cleanly.
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    const ws3 = wsFactory.sockets[2]!;
    await act(async () => {
      ws3.onopen?.();
      await Promise.resolve();
    });
    const start3 = JSON.parse(String(ws3.sent[0])) as { session_id: string };
    act(() => {
      ws3.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.partial',
          session_id: start3.session_id,
          utterance_id: 'u3',
          text: '待撤销的话',
        }),
      });
    });
    expect(input.value).toBe('用户亲手改过的句子待撤销的话');
    fireEvent.click(screen.getByRole('button', { name: 'cancel' }));
    expect(input.value).toBe('用户亲手改过的句子');
    expect(stateEl.textContent).toBe('idle');

    // 4. Honest server error (models missing) triggers error callback and returns to idle.
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    const ws4 = wsFactory.sockets[3]!;
    act(() => {
      ws4.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.error',
          code: 'VOICE_MODELS_MISSING',
          message: 'missing models',
          recoverable: false,
        }),
      });
    });
    expect(errors).toContain('VOICE_MODELS_MISSING');
    expect(stateEl.textContent).toBe('idle');
  });

  it('renders Settings VoiceInputCard with honest status, download, hotwords save, and manual memory unload', async () => {
    const baseStatus: VoiceStatusPayload = {
      state: 'models_missing',
      sidecar_alive: true,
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
        hotwords: ['Ailora'],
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
          installed_at: '2026-12-26T00:00:00Z',
        },
        {
          id: 'paraformer-zh-streaming',
          role: 'streaming_draft',
          label: 'Paraformer-zh-streaming (int8)',
          size_mb: 227,
          required: true,
          installed: false,
          installed_sha256: null,
          installed_at: null,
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
    };

    const getStatusSpy = vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(baseStatus);
    const downloadSpy = vi.spyOn(ailoraApi, 'startVoiceDownload').mockResolvedValue({
      ok: true,
      started: true,
      already_running: false,
      status: {
        ...baseStatus,
        state: 'downloading',
        download: {
          active: true,
          bundle_id: 'paraformer-zh-streaming',
          mirror: 'modelscope',
          percent: 42,
          bytes_downloaded: 100,
          bytes_total: 240,
          error: null,
        },
      },
    });
    const patchSpy = vi.spyOn(ailoraApi, 'patchVoiceConfig').mockResolvedValue({
      ok: true,
      config: { ...baseStatus.config, hotwords: ['Ailora', '季度评审'] },
      status: { ...baseStatus, config: { ...baseStatus.config, hotwords: ['Ailora', '季度评审'] } },
    });
    const unloadSpy = vi.spyOn(ailoraApi, 'unloadVoiceRuntime').mockResolvedValue({
      ok: true,
      unloaded: true,
      status: { ...baseStatus, sidecar_alive: false },
    });

    const onNotify = vi.fn();
    render(<VoiceInputCard locale="zh-CN" onNotify={onNotify} />);

    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-card')).toBeTruthy();
    });
    expect(getStatusSpy).toHaveBeenCalled();
    expect(screen.getByTestId('settings-voice-status').textContent).toBe('待下载模型');

    // ADR-0110: L1 stays minimal — internal ASR switches & 3-row bundle table are NOT shown.
    expect(screen.queryByRole('switch', { name: '大模型轻度润色' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '自动结合当前会话与记忆词' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '内置常用科技与 AI 词表' })).toBeNull();
    expect(screen.queryByLabelText('专有词与人名热词表')).toBeNull();

    // Trigger model download -> shows progress bar, friendly bundle label, and Cancel button
    fireEvent.click(screen.getByRole('button', { name: /下载本地语音模型/ }));
    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledWith({ mirror: 'modelscope', bundle_ids: undefined });
      expect(screen.getByRole('progressbar')).toBeTruthy();
      expect(screen.getByText(/正在下载 Paraformer-zh-streaming \(int8\)/)).toBeTruthy();
    });

    // Open collapsed L2 disclosure for custom hotwords & memory unload
    fireEvent.click(screen.getByTestId('settings-voice-advanced-toggle'));

    // Edit & save hotwords (typing must NOT re-trigger getVoiceStatus fetches)
    const callsBeforeType = getStatusSpy.mock.calls.length;
    const hotwordsInput = await screen.findByLabelText('专有词与人名热词表');
    fireEvent.change(hotwordsInput, { target: { value: 'Ailora, 季度评审' } });
    expect(getStatusSpy.mock.calls.length).toBe(callsBeforeType);
    fireEvent.click(screen.getByRole('button', { name: '保存热词表' }));
    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith({ hotwords: ['Ailora', '季度评审'] });
    });

    // Unload memory button inside L2 disclosure
    fireEvent.click(screen.getByRole('button', { name: '立即释放内存' }));
    await waitFor(() => {
      expect(unloadSpy).toHaveBeenCalled();
    });
  });

  it('shifts subsequent VAD utterance anchors on Pass-3 length change, drops late frames on discard(), and passes all bundle_ids on re-download', async () => {
    const wsFactory = createFakeWsFactory();
    const errors: VoiceDictationErrorKind[] = [];
    const startCapture = vi.fn(async () => ({ stop: vi.fn(async () => undefined) }));

    function MultiUtteranceHarness() {
      const [text, setText] = useState('前缀');
      const textRef = useRef(text);
      textRef.current = text;
      const setTextSynced = (next: string) => {
        textRef.current = next;
        setText(next);
      };
      const voice = useVoiceDictation({
        locale: 'zh-CN',
        threadId: 'thr_branch_5',
        onError: (kind) => errors.push(kind),
        getSelectionAnchor: () => ({ start: 2, end: 2 }),
        getCurrentText: () => textRef.current,
        setComposerText: setTextSynced,
        createWebSocket: wsFactory.create,
        startCapture,
      });
      return (
        <div>
          <span data-testid="multi-state">{voice.state}</span>
          <textarea data-testid="multi-input" value={text} readOnly />
          <button type="button" onClick={voice.toggle}>
            toggle
          </button>
          <button
            type="button"
            onClick={() => {
              voice.discard();
              setTextSynced('');
            }}
          >
            send-clear
          </button>
        </div>
      );
    }

    render(<MultiUtteranceHarness />);
    const input = screen.getByTestId('multi-input') as HTMLTextAreaElement;

    // 1. Multi-utterance VAD: u1 polishing + u2 partial + u1 corrected (+7 chars) -> u2 final lands cleanly!
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    const ws1 = wsFactory.sockets[0]!;
    await act(async () => {
      ws1.onopen?.();
      await Promise.resolve();
    });
    const sid1 = (JSON.parse(String(ws1.sent[0])) as { session_id: string }).session_id;
    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.ready',
          session_id: sid1,
          sample_rate: 16_000,
          pass1: true,
          pass2: true,
          post_correction: true,
        }),
      });
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.partial',
          session_id: sid1,
          utterance_id: 'u1',
          text: '你好',
        }),
      });
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.final',
          session_id: sid1,
          utterance_id: 'u1',
          text: '你好。',
          polishing: true,
        }),
      });
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.partial',
          session_id: sid1,
          utterance_id: 'u2',
          text: '再见',
        }),
      });
    });
    expect(input.value).toBe('前缀你好。再见');

    // Out-of-order u1 Pass-3 correction expands u1 by +7 chars -> u2 anchor MUST shift by +7!
    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.corrected',
          session_id: sid1,
          utterance_id: 'u1',
          text: '你好，Ailora。',
          applied: true,
        }),
      });
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.final',
          session_id: sid1,
          utterance_id: 'u2',
          text: '再见！',
          polishing: false,
        }),
      });
    });
    expect(input.value).toBe('前缀你好，Ailora。再见！');

    // 2. Sending/clearing draft invokes discard() so late frames NEVER bleed into cleared composer!
    fireEvent.click(screen.getByRole('button', { name: 'send-clear' }));
    expect(input.value).toBe('');
    expect(screen.getByTestId('multi-state').textContent).toBe('idle');
    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          kind: 'voice.final',
          session_id: sid1,
          utterance_id: 'u3',
          text: '迟到转写不应出现',
          polishing: false,
        }),
      });
    });
    expect(input.value).toBe('');

    // 3. Pre-ready WS close reports VOICE_WS_FAILED even before capture settles.
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    const ws2 = wsFactory.sockets[1]!;
    act(() => {
      ws2.onclose?.();
    });
    expect(errors).toContain('VOICE_WS_FAILED');

    cleanup();

    // 4. VoiceInputCard re-download button passes ALL bundle_ids when all required models are installed.
    const readyStatus: VoiceStatusPayload = {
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
        mirror: 'huggingface',
        idle_unload_minutes: 20,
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
          installed_at: '2026-12-26T00:00:00Z',
        },
        {
          id: 'sensevoice-small',
          role: 'final_asr',
          label: 'SenseVoiceSmall (int8)',
          size_mb: 230,
          required: true,
          installed: true,
          installed_sha256: 'b'.repeat(64),
          installed_at: '2026-12-26T00:00:00Z',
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
    };
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(readyStatus);
    const redownloadSpy = vi.spyOn(ailoraApi, 'startVoiceDownload').mockResolvedValue({
      ok: true,
      started: true,
      already_running: false,
      status: readyStatus,
    });
    render(<VoiceInputCard locale="zh-CN" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-status').textContent).toBe('已就绪');
    });
    // When models are already installed, L1 stays calm (re-download lives inside collapsed L2).
    expect(screen.queryByRole('button', { name: /重新校验并下载/ })).toBeNull();
    fireEvent.click(screen.getByTestId('settings-voice-advanced-toggle'));
    const redownloadBtn = await screen.findByRole('button', { name: /重新校验并下载/ });
    fireEvent.click(redownloadBtn);
    await waitFor(() => {
      expect(redownloadSpy).toHaveBeenCalledWith({
        mirror: 'huggingface',
        bundle_ids: ['silero-vad', 'sensevoice-small'],
      });
    });

    // 5. Verify useVoiceDictation included thread_id in WS start frame
    const firstStartMsg = wsFactory.sockets[0]?.sent
      .filter((m): m is string => typeof m === 'string')
      .map((s) => JSON.parse(s) as { type?: string; thread_id?: string })
      .find((f) => f.type === 'start');
    expect(firstStartMsg?.thread_id).toBe('thr_branch_5');

    // 6. Legacy config with post_correction_enabled: false automatically re-enables Pass-3
    //    when saving non-empty custom hotwords (ADR-0110).
    cleanup();
    const legacyDisabledStatus: VoiceStatusPayload = {
      ...readyStatus,
      config: { ...readyStatus.config, post_correction_enabled: false, hotwords: [] },
    };
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(legacyDisabledStatus);
    const legacyPatchSpy = vi.spyOn(ailoraApi, 'patchVoiceConfig').mockResolvedValue({
      ok: true,
      config: {
        ...legacyDisabledStatus.config,
        hotwords: ['Ailora', '热词恢复'],
        post_correction_enabled: true,
      },
      status: {
        ...legacyDisabledStatus,
        config: {
          ...legacyDisabledStatus.config,
          hotwords: ['Ailora', '热词恢复'],
          post_correction_enabled: true,
        },
      },
    });
    render(<VoiceInputCard locale="zh-CN" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-status').textContent).toBe('已就绪');
    });
    fireEvent.click(screen.getByTestId('settings-voice-advanced-toggle'));
    const legacyInput = await screen.findByLabelText('专有词与人名热词表');
    fireEvent.change(legacyInput, { target: { value: 'Ailora, 热词恢复' } });
    fireEvent.click(screen.getByRole('button', { name: '保存热词表' }));
    await waitFor(() => {
      expect(legacyPatchSpy).toHaveBeenCalledWith({
        hotwords: ['Ailora', '热词恢复'],
        post_correction_enabled: true,
      });
    });
  });
});

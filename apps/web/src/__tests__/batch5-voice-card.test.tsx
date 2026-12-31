import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceStatusPayload } from '@ailora/protocol';
import { VoiceInputCard } from '../components/settings/VoiceInputCard.js';
import { ailoraApi } from '../lib/api.js';

function makeVoiceStatus(overrides: Partial<VoiceStatusPayload> = {}): VoiceStatusPayload {
  return {
    state: 'models_missing',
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
        installed: false,
        installed_sha256: null,
        installed_at: null,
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
    ...overrides,
  };
}

describe('Batch-5 5D: VoiceInputCard truthful hf-mirror label & runtime-missing download guard', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('displays truthful 国内镜像 (hf-mirror) / China Mirror (hf-mirror) labels while preserving modelscope wire value', async () => {
    const status = makeVoiceStatus();
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(status);
    const downloadSpy = vi.spyOn(ailoraApi, 'startVoiceDownload').mockResolvedValue({
      ok: true,
      started: true,
      already_running: false,
      status,
    });

    render(<VoiceInputCard locale="zh-CN" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-card')).toBeTruthy();
    });
    expect(screen.getByText('国内镜像 (hf-mirror)')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /下载本地语音模型/ }));
    await waitFor(() => {
      expect(downloadSpy).toHaveBeenCalledWith({ mirror: 'modelscope', bundle_ids: undefined });
    });

    cleanup();
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(status);
    render(<VoiceInputCard locale="en-US" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-card')).toBeTruthy();
    });
    expect(screen.getByText('China Mirror (hf-mirror)')).toBeTruthy();
  });

  it('hides model download CTA and shows clear missing-environment explanation when python_available is false', async () => {
    const missingPy = makeVoiceStatus({
      state: 'runtime_missing',
      python_available: false,
      sherpa_available: false,
    });
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(missingPy);
    const downloadSpy = vi.spyOn(ailoraApi, 'startVoiceDownload');

    render(<VoiceInputCard locale="zh-CN" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-runtime-missing')).toBeTruthy();
    });
    expect(screen.getByTestId('settings-voice-runtime-missing').textContent).toContain('Python 3');
    expect(screen.queryByRole('button', { name: /下载本地语音模型/ })).toBeNull();
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it('hides L1 download CTA and disables L2 re-download when python is present but sherpa_available is false', async () => {
    const missingSherpa = makeVoiceStatus({
      state: 'models_missing',
      python_available: true,
      sherpa_available: false,
    });
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(missingSherpa);

    render(<VoiceInputCard locale="en-US" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-runtime-missing')).toBeTruthy();
    });
    expect(screen.getByTestId('settings-voice-runtime-missing').textContent).toContain(
      'sherpa-onnx',
    );
    expect(screen.queryByRole('button', { name: /Download local voice models/ })).toBeNull();

    // Even if all models were already on disk, L2 re-download button stays disabled while runtime is missing
    cleanup();
    const installedButMissingSherpa = makeVoiceStatus({
      state: 'runtime_missing',
      python_available: true,
      sherpa_available: false,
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
    });
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(installedButMissingSherpa);
    render(<VoiceInputCard locale="zh-CN" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-runtime-missing')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('settings-voice-advanced-toggle'));
    const redownloadBtn = (await screen.findByRole('button', {
      name: /重新校验并下载/,
    })) as HTMLButtonElement;
    expect(redownloadBtn.disabled).toBe(true);
  });

  it('keeps model download button enabled when python_available and sherpa_available are both true', async () => {
    const readyRuntime = makeVoiceStatus({
      state: 'models_missing',
      python_available: true,
      sherpa_available: true,
    });
    vi.spyOn(ailoraApi, 'getVoiceStatus').mockResolvedValue(readyRuntime);

    render(<VoiceInputCard locale="zh-CN" onNotify={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByTestId('settings-voice-card')).toBeTruthy();
    });
    expect(screen.queryByTestId('settings-voice-runtime-missing')).toBeNull();
    const btn = screen.getByRole('button', { name: /下载本地语音模型/ }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });
});

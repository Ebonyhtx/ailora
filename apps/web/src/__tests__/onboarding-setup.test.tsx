import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../App.js';
import { OnboardingHero } from '../components/OnboardingHero.js';

describe('OnboardingHero Day-0 model setup', () => {
  afterEach(() => {
    cleanup();
  });

  it('sends anthropic_messages protocol for deepseek preset and runs live validation before saving', async () => {
    const onTestModelConnection = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: 'Invalid API key' })
      .mockResolvedValueOnce({ ok: true, latency_ms: 120 });
    const onQuickModelSetup = vi.fn().mockResolvedValue(undefined);
    const onEnterDeskAfterModel = vi.fn();

    render(
      <OnboardingHero
        locale="zh-CN"
        canBootstrap={true}
        initialStep="model"
        errorText={null}
        onBootstrapComplete={vi.fn().mockResolvedValue(true)}
        onRedeemInvite={vi.fn().mockResolvedValue(true)}
        onQuickModelSetup={onQuickModelSetup}
        onTestModelConnection={onTestModelConnection}
        onEnterDeskAfterModel={onEnterDeskAfterModel}
      />,
    );

    const keyInput = screen.getByPlaceholderText('sk-...');
    fireEvent.change(keyInput, { target: { value: 'sk-bad-key' } });
    fireEvent.click(screen.getByRole('button', { name: '填好了，走进桌前' }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Invalid API key');
    });
    expect(onTestModelConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'openai_compatible',
        api_protocol: 'anthropic_messages',
        base_url: 'https://api.deepseek.com/anthropic',
        model_id: 'deepseek-flash',
        api_key: 'sk-bad-key',
      }),
    );
    expect(onQuickModelSetup).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '仍然保存并进入' })).toBeTruthy();

    fireEvent.change(keyInput, { target: { value: 'sk-good-key' } });
    fireEvent.click(screen.getByRole('button', { name: '填好了，走进桌前' }));

    await waitFor(() => {
      expect(onQuickModelSetup).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'openai_compatible',
          api_protocol: 'anthropic_messages',
          base_url: 'https://api.deepseek.com/anthropic',
          model_id: 'deepseek-flash',
          api_key: 'sk-good-key',
        }),
      );
    });
    expect(onEnterDeskAfterModel).toHaveBeenCalled();
  });

  it('does not hijack custom preset when pasting prefixed relay keys, and shows fields immediately for Ollama', () => {
    render(
      <OnboardingHero
        locale="en-US"
        canBootstrap={true}
        initialStep="model"
        errorText={null}
        onBootstrapComplete={vi.fn().mockResolvedValue(true)}
        onRedeemInvite={vi.fn().mockResolvedValue(true)}
        onQuickModelSetup={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Custom provider/i }));
    const modelInput = screen.getByLabelText('Model name') as HTMLInputElement;
    const urlInput = screen.getByLabelText('Endpoint URL') as HTMLInputElement;
    fireEvent.change(modelInput, { target: { value: 'my-relay-model' } });
    fireEvent.change(urlInput, { target: { value: 'https://relay.example/v1' } });
    fireEvent.change(screen.getByPlaceholderText('sk-...'), {
      target: { value: 'sk-ant-relay-key' },
    });

    expect(modelInput.value).toBe('my-relay-model');
    expect(urlInput.value).toBe('https://relay.example/v1');

    fireEvent.click(screen.getByRole('button', { name: /Ollama Local/i }));
    expect((screen.getByLabelText('Model name') as HTMLInputElement).value).toBe('qwen3.8-flash');
    expect((screen.getByLabelText('Endpoint URL') as HTMLInputElement).value).toBe(
      'http://127.0.0.1:11434/v1',
    );
  });

  it('B4: omits stale anthropic_messages protocol when user edits DeepSeek endpoint URL to /v1', async () => {
    const onTestModelConnection = vi.fn().mockResolvedValue({ ok: true, latency_ms: 80 });
    const onQuickModelSetup = vi.fn().mockResolvedValue(undefined);

    render(
      <OnboardingHero
        locale="zh-CN"
        canBootstrap={true}
        initialStep="model"
        errorText={null}
        onBootstrapComplete={vi.fn().mockResolvedValue(true)}
        onRedeemInvite={vi.fn().mockResolvedValue(true)}
        onQuickModelSetup={onQuickModelSetup}
        onTestModelConnection={onTestModelConnection}
      />,
    );

    // Reveal advanced fields on DeepSeek preset and switch URL from /anthropic to /v1.
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    const urlInput = screen.getByLabelText('接口地址') as HTMLInputElement;
    fireEvent.change(urlInput, { target: { value: 'https://api.deepseek.com/v1' } });
    fireEvent.change(screen.getByPlaceholderText('sk-...'), { target: { value: 'sk-v1-key' } });
    fireEvent.click(screen.getByRole('button', { name: '填好了，走进桌前' }));

    await waitFor(() => {
      expect(onQuickModelSetup).toHaveBeenCalledTimes(1);
    });
    const testPayload = onTestModelConnection.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(testPayload['base_url']).toBe('https://api.deepseek.com/v1');
    expect(testPayload['api_protocol']).toBeUndefined();
  });

  it('B4: keeps fresh user on Step 2 onboarding_model when /api/models/config returns default fallback providers with empty configured_handles', async () => {
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'zh-CN' });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    window.sessionStorage.setItem('ailora_onboarding_model_pending', 'dev_1');
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, 'http://localhost').pathname;
      if (path === '/api/auth/session') {
        return json({ paired: true, can_bootstrap: false, device_id: 'dev_1', platform: 'web' });
      }
      if (path === '/api/settings') {
        return json({
          user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
          theme_id: 'cotton-paper',
          runtime: { sandbox_ready: false },
          ui_prefs: {},
        });
      }
      if (path === '/api/models/config') {
        return json({
          vault_unlocked: true,
          configured_handles: [],
          providers_v2: {
            version: 2,
            providers: [
              {
                id: 'prv_openai_default',
                name: 'OpenAI',
                providerKind: 'openai',
                apiProtocol: 'openai_responses',
                credentialHandle: 'cred://openai',
                enabled: true,
                models: [],
              },
              {
                id: 'prv_anthropic_default',
                name: 'Anthropic',
                providerKind: 'anthropic',
                apiProtocol: 'anthropic_messages',
                credentialHandle: 'cred://anthropic',
                enabled: true,
                models: [],
              },
            ],
            assignments: {},
          },
        });
      }
      if (path === '/api/threads') {
        return json({
          items: [{ id: 'thread_main', title: 'Main', updated_at: '2026-12-25T00:00:00Z' }],
        });
      }
      if (path.endsWith('/messages')) return json({ items: [] });
      if (path === '/api/sync/events') return json({ events: [], next_seq: 0 });
      if (path === '/api/approvals') return json({ items: [] });
      if (path === '/api/runs') return json({ items: [] });
      if (path === '/api/routines') return json({ routines: [] });
      if (path === '/api/attention') return json({ capsule_items: [], digest_items: [] });
      if (path === '/api/goals') return json({ items: [] });
      if (path === '/api/boards') return json({ items: [] });
      if (path === '/api/library') return json({ items: [] });
      if (path === '/api/library/trash') return json({ boards: [], items: [] });
      if (path === '/api/identity/files') return json({ items: [] });
      if (path === '/api/devices') return json({ items: [] });
      if (path === '/api/runner/devices') return json({ runner_enabled: false, items: [] });
      if (path === '/api/browser/sessions') return json({ items: [] });
      return json({ items: [] });
    });

    try {
      render(<App />);
      await waitFor(() => {
        expect(screen.getByText('挑一个趁手的大模型')).toBeTruthy();
      });
      // After hydrateDeskData completes, user must STILL be on Step 2 (not kicked into desk).
      await waitFor(() => {
        expect(
          fetchSpy.mock.calls.some(([req]) => String(req).includes('/api/models/config')),
        ).toBe(true);
      });
      expect(screen.getByText('挑一个趁手的大模型')).toBeTruthy();
      expect(window.sessionStorage.getItem('ailora_onboarding_model_pending')).toBe('dev_1');
    } finally {
      fetchSpy.mockRestore();
      window.sessionStorage.clear();
    }
  });

  it('bounds .onboarding-page inside .desk-stage so mobile pairing pages stay scrollable to the bottom CTA', () => {
    const onboardingCss = readFileSync(
      resolve(process.cwd(), 'src/styles/desk-onboarding.css'),
      'utf8',
    );
    const pageRuleMatch = onboardingCss.match(/\.onboarding-page\s*\{([\s\S]*?)\}/);
    const shellRuleMatch = onboardingCss.match(/\.onboarding-shell\s*\{([\s\S]*?)\}/);
    expect(pageRuleMatch).toBeTruthy();
    expect(shellRuleMatch).toBeTruthy();
    const pageRule = pageRuleMatch![1]!;
    const shellRule = shellRuleMatch![1]!;

    // .desk-stage clips overflow at height: 100%; .onboarding-page must stay bounded
    // rather than growing via min-height: 100%, or mobile browsers cannot scroll down.
    expect(pageRule).toMatch(/(?:^|[;\s])height:\s*100%;/);
    expect(pageRule).toContain('max-height: 100%');
    expect(pageRule).not.toContain('min-height: 100%');
    expect(pageRule).toContain('overflow-y: auto');
    expect(pageRule).toContain('overflow-x: hidden');
    expect(pageRule).toContain('overscroll-behavior: contain');

    // Keeping vertical safe-area padding on .onboarding-shell guarantees bottom breathing
    // room is included in scrollHeight across mobile Chromium and WebKit engines.
    expect(shellRule).toContain('min-width: 0');
    expect(shellRule).toContain('margin: auto 0');
    expect(shellRule).toContain('env(safe-area-inset-top)');
    expect(shellRule).toContain('env(safe-area-inset-bottom)');
  });
});

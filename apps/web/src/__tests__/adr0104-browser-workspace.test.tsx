import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { encodeBrowserLiveBinaryFrame } from '@ailora/protocol';
import { BrowserLiveStage } from '../components/BrowserLiveStage.js';
import { BrowserWorkspace } from '../components/BrowserWorkspace.js';
import { BrowserSessionDialog } from '../components/BrowserSessionDialog.js';
import { TopCompanionBar } from '../components/TopCompanionBar.js';
import { SecuritySection } from '../components/settings/SecuritySection.js';
import { getCopy } from '../lib/i18n.js';
import type { BrowserSessionRecord } from '../lib/types.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const copy = getCopy('zh-CN');

function makeSession(overrides: Partial<BrowserSessionRecord> = {}): BrowserSessionRecord {
  return {
    id: 'brs_test_live',
    run_id: null,
    thread_id: null,
    provider: 'server-headless',
    state: 'user_takeover',
    pause_reason: null,
    url: 'https://github.com/Ebonyhtx/ailora',
    title: 'Ailora Repo',
    site: 'https://github.com',
    allowed_domains: [],
    profile_key: null,
    control_actor: 'user',
    tab_id: null,
    card_id: null,
    card_message_id: null,
    last_screenshot_path: null,
    created_at: '2026-12-28T00:00:00.000Z',
    last_activity_at: '2026-12-28T00:00:00.000Z',
    ended_at: null,
    end_reason: null,
    updated_at: '2026-12-28T00:00:00.000Z',
    ...overrides,
  };
}

class MockLiveWebSocket {
  static OPEN = 1;
  static instances: MockLiveWebSocket[] = [];
  readonly url: string;
  binaryType = 'blob';
  readyState = MockLiveWebSocket.OPEN;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private listeners = new Map<string, Set<(evt: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    MockLiveWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (evt: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  emit(type: string, evt: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(evt);
    }
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

describe('ADR-0104 Browser workspace, live takeover stage & saved site logins UI', () => {
  it('renders empty state and launches a standalone cloud Chrome session from URL bar', async () => {
    const onOpenUrl = vi.fn().mockResolvedValue(true);
    render(
      <BrowserWorkspace
        copy={copy}
        locale="zh-CN"
        docked={false}
        sessions={[]}
        selectedSessionId={null}
        siteStates={[]}
        bridgeStatus={{ grants: [], tokens: [] }}
        busy={false}
        onSelectSession={vi.fn()}
        onOpenUrl={onOpenUrl}
        onOpenExtensionTab={vi.fn().mockResolvedValue(true)}
        onSessionAction={vi.fn().mockResolvedValue(undefined)}
        onSaveLogin={vi.fn().mockResolvedValue(undefined)}
        onDeleteSiteState={vi.fn().mockResolvedValue(undefined)}
        onCreateBridgePair={vi.fn().mockResolvedValue(null)}
        onRevokeBridgeToken={vi.fn().mockResolvedValue(undefined)}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByTestId('browser-workspace-empty')).toBeTruthy();
    const input = screen.getByPlaceholderText(copy.browserWorkspace.urlPlaceholder);
    fireEvent.change(input, { target: { value: 'github.com' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(onOpenUrl).toHaveBeenCalledWith('github.com'));

    // Closed-only sessions MUST show the clean Start Page (never a dead empty canvas or recent-history clutter, ADR-0110).
    cleanup();
    const onReopen = vi.fn().mockResolvedValue(true);
    render(
      <BrowserWorkspace
        copy={copy}
        locale="zh-CN"
        docked={false}
        sessions={[makeSession({ id: 'brs_ended_1', state: 'closed', title: 'Old GitHub' })]}
        selectedSessionId="brs_ended_1"
        siteStates={[]}
        bridgeStatus={{ grants: [], tokens: [] }}
        busy={false}
        onSelectSession={vi.fn()}
        onOpenUrl={onReopen}
        onOpenExtensionTab={vi.fn().mockResolvedValue(true)}
        onSessionAction={vi.fn().mockResolvedValue(undefined)}
        onSaveLogin={vi.fn().mockResolvedValue(undefined)}
        onDeleteSiteState={vi.fn().mockResolvedValue(undefined)}
        onCreateBridgePair={vi.fn().mockResolvedValue(null)}
        onRevokeBridgeToken={vi.fn().mockResolvedValue(undefined)}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByTestId('browser-workspace-empty')).toBeTruthy();
    expect(screen.queryByTestId('browser-live-stage')).toBeNull();
    expect(screen.queryByRole('button', { name: copy.browserWorkspace.reopenBtn })).toBeNull();
    expect(screen.queryByText(copy.browserWorkspace.recentSessionsTitle)).toBeNull();

    // Internal auto-fallback selection MUST NOT hijack Local Chrome tab or Start Page,
    // while genuine external selectedSessionId change exits Start Page into the selected session.
    cleanup();
    const s1 = makeSession({
      id: 'brs_sync_1',
      title: 'Session One',
      created_at: '2026-12-28T00:00:00.000Z',
    });
    const s2 = makeSession({
      id: 'brs_sync_2',
      title: 'Session Two',
      created_at: '2026-12-28T00:01:00.000Z',
    });
    const onSelectSync = vi.fn();
    const baseSyncProps = {
      copy,
      locale: 'zh-CN' as const,
      docked: true,
      siteStates: [],
      bridgeStatus: { grants: [], tokens: [] },
      busy: false,
      onSelectSession: onSelectSync,
      onOpenUrl: vi.fn().mockResolvedValue(true),
      onOpenExtensionTab: vi.fn().mockResolvedValue(true),
      onSessionAction: vi.fn().mockResolvedValue(undefined),
      onSaveLogin: vi.fn().mockResolvedValue(undefined),
      onDeleteSiteState: vi.fn().mockResolvedValue(undefined),
      onCreateBridgePair: vi.fn().mockResolvedValue(null),
      onRevokeBridgeToken: vi.fn().mockResolvedValue(undefined),
      onRefresh: vi.fn().mockResolvedValue(undefined),
    };
    const { rerender: rerenderSync } = render(
      <BrowserWorkspace {...baseSyncProps} sessions={[]} selectedSessionId={null} />,
    );
    fireEvent.click(screen.getByTestId('browser-subtab-local'));
    expect(screen.getByTestId('browser-local-chrome-panel')).toBeTruthy();
    // Background run opens s1 -> auto-sync calls onSelectSession('brs_sync_1'), echo MUST NOT yank user out of Local Chrome.
    rerenderSync(<BrowserWorkspace {...baseSyncProps} sessions={[s1]} selectedSessionId={null} />);
    await waitFor(() => expect(onSelectSync).toHaveBeenCalledWith('brs_sync_1'));
    rerenderSync(
      <BrowserWorkspace {...baseSyncProps} sessions={[s1]} selectedSessionId="brs_sync_1" />,
    );
    expect(screen.getByTestId('browser-local-chrome-panel')).toBeTruthy();
    // Switch to sessions -> open Start Page (`+`) -> external selection of s2 exits Start Page cleanly.
    fireEvent.click(screen.getByTestId('browser-subtab-sessions'));
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.newSessionLabel }));
    expect(screen.getByTestId('browser-workspace-empty')).toBeTruthy();
    rerenderSync(
      <BrowserWorkspace {...baseSyncProps} sessions={[s1, s2]} selectedSessionId="brs_sync_2" />,
    );
    expect(screen.getByTestId('browser-live-stage')).toBeTruthy();
  });

  it('switches across live stage, saved site logins, and local Chrome pairing tabs', async () => {
    const onSaveLogin = vi.fn().mockResolvedValue(undefined);
    const onDeleteSiteState = vi.fn().mockResolvedValue(undefined);
    const onCreateBridgePair = vi.fn().mockResolvedValue({
      id: 'btok_1',
      label: 'Local Chrome',
      token: 'brg_sample_one_time_pairing_token_1234',
      expires_at: '2026-12-29T00:00:00.000Z',
      ws_path: '/browser-bridge' as const,
    });
    const onRevokeBridgeToken = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const onOpenExtensionTab = vi.fn().mockResolvedValue(true);

    const onRefresh = vi.fn().mockResolvedValue(undefined);
    render(
      <BrowserWorkspace
        copy={copy}
        locale="zh-CN"
        docked={false}
        sessions={[makeSession()]}
        selectedSessionId="brs_test_live"
        siteStates={[
          {
            id: 'bstate_gh',
            origin: 'https://github.com',
            site_label: 'github.com',
            cookie_count: 5,
            expires_at: '2027-01-27T00:00:00.000Z',
            last_used_at: null,
            created_at: '2026-12-28T00:00:00.000Z',
            updated_at: '2026-12-28T00:00:00.000Z',
          },
        ]}
        bridgeStatus={{
          tokens: [
            {
              id: 'btok_1',
              label: 'Local Chrome',
              expires_at: '2026-12-29T00:00:00.000Z',
              last_used_at: null,
              created_at: '2026-12-28T00:00:00.000Z',
              connected: true,
            },
          ],
          grants: [
            {
              id: 'btab_1',
              token_id: 'btok_1',
              tab_id: '42',
              origin: 'https://mail.example.com',
              title: 'Inbox Tab',
              granted_at: '2026-12-28T00:00:00.000Z',
              connected: true,
            },
          ],
        }}
        busy={false}
        onSelectSession={vi.fn()}
        onOpenUrl={vi.fn().mockResolvedValue(true)}
        onOpenExtensionTab={onOpenExtensionTab}
        onSessionAction={vi.fn().mockResolvedValue(undefined)}
        onSaveLogin={onSaveLogin}
        onDeleteSiteState={onDeleteSiteState}
        onCreateBridgePair={onCreateBridgePair}
        onRevokeBridgeToken={onRevokeBridgeToken}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByTestId('browser-live-stage')).toBeTruthy();
    expect(screen.getByTestId('browser-saved-login-badge')).toBeTruthy();
    // Active session button exposes aria-current="true" inside role="tabpanel".
    const sessionsTab = screen.getByTestId('browser-subtab-sessions');
    const loginsTab = screen.getByTestId('browser-subtab-logins');
    const localTab = screen.getByTestId('browser-subtab-local');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(sessionsTab.id);
    expect(
      screen.getByRole('button', { name: /Ailora Repo.*云端浏览器/ }).getAttribute('aria-current'),
    ).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.updateLoginBtn }));
    await waitFor(() => expect(onSaveLogin).toHaveBeenCalledWith('brs_test_live'));

    // Full tablist keyboard navigation: ArrowRight, End, Home, ArrowLeft + roving focus transfer.
    sessionsTab.focus();
    fireEvent.keyDown(sessionsTab, { key: 'ArrowRight' });
    expect(screen.getByTestId('browser-site-states-panel')).toBeTruthy();
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(loginsTab.id);
    expect(document.activeElement).toBe(loginsTab);
    fireEvent.keyDown(loginsTab, { key: 'End' });
    expect(screen.getByTestId('browser-local-chrome-panel')).toBeTruthy();
    expect(document.activeElement).toBe(localTab);
    fireEvent.keyDown(localTab, { key: 'Home' });
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(sessionsTab.id);
    expect(document.activeElement).toBe(sessionsTab);
    fireEvent.keyDown(sessionsTab, { key: 'ArrowLeft' });
    expect(screen.getByTestId('browser-local-chrome-panel')).toBeTruthy();
    expect(document.activeElement).toBe(localTab);
    fireEvent.keyDown(localTab, { key: 'ArrowLeft' });
    expect(screen.getByTestId('browser-site-states-panel')).toBeTruthy();
    expect(document.activeElement).toBe(loginsTab);
    expect(screen.getByText('github.com')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', {
        name: `${copy.browserWorkspace.loginsForgetBtn}: github.com`,
      }),
    );
    await waitFor(() => expect(onDeleteSiteState).toHaveBeenCalledWith('bstate_gh'));

    fireEvent.click(screen.getByTestId('browser-subtab-local'));
    expect(screen.getByTestId('browser-local-chrome-panel')).toBeTruthy();
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.generatePairBtn }));
    await waitFor(() => expect(screen.getByTestId('browser-pair-bundle-card')).toBeTruthy());
    // Raw pairing fallback inside <details> must be a valid JSON bundle matching sidepanel.js.
    const rawFallback = screen
      .getByTestId('browser-pair-bundle-card')
      .querySelector('details div')?.textContent;
    expect(rawFallback).toBeTruthy();
    const parsedBundle = JSON.parse(rawFallback!) as { ws_url: string; token: string };
    expect(parsedBundle.token).toBe('brg_sample_one_time_pairing_token_1234');
    expect(parsedBundle.ws_url).toMatch(/^wss?:\/\/.+\/browser-bridge$/);
    // Failed revocation (returns false) MUST keep the pairing card visible;
    // stale revocation for btok_1 finishing after generating btok_2 MUST NOT clear btok_2;
    // matching revocation clears it cleanly.
    fireEvent.click(
      screen.getByRole('button', {
        name: `${copy.browserWorkspace.revokeTokenBtn}: Local Chrome`,
      }),
    );
    await waitFor(() => expect(onRevokeBridgeToken).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('browser-pair-bundle-card')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', {
        name: `${copy.browserWorkspace.revokeTokenBtn}: Local Chrome`,
      }),
    );
    await waitFor(() => expect(onRevokeBridgeToken).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('browser-pair-bundle-card')).toBeNull();

    fireEvent.click(
      screen.getByRole('button', {
        name: `${copy.browserWorkspace.useExtensionTabInChatBtn}: Inbox Tab`,
      }),
    );
    await waitFor(() => expect(onOpenExtensionTab).toHaveBeenCalledWith('42'));
  });

  it('handles live WS frames, letterbox coordinate mapping, Shift/Space/Escape keys, session switches & extension-tab copy', async () => {
    MockLiveWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockLiveWebSocket);
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    const { rerender } = render(
      <BrowserLiveStage
        session={makeSession({ id: 'brs_ws_1', state: 'user_takeover' })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );

    const ws = MockLiveWebSocket.instances[0]!;
    ws.emit('open');
    // Invalid base64 is ignored; valid base64 renders cleanly.
    ws.emit('message', {
      data: JSON.stringify({
        type: 'frame',
        data_b64: 'javascript:alert(1)',
        mime_type: 'image/jpeg',
        viewport_width: 1280,
        viewport_height: 800,
      }),
    });
    expect(screen.queryByRole('img')).toBeNull();

    ws.emit('message', {
      data: JSON.stringify({
        type: 'frame',
        data_b64: '/9j/4AAQSkZJRg==',
        mime_type: 'image/jpeg',
        viewport_width: 1280,
        viewport_height: 800,
      }),
    });
    await waitFor(() => {
      const img = screen.getByRole('img') as HTMLImageElement;
      expect(img.src).toContain('data:image/jpeg;base64,/9j/4AAQSkZJRg==');
    });

    // Simulate a wide 760x340 letterboxed stage (rendered 1280x800 frame is 544x340 centered at x offset 108px).
    const stage = screen.getByRole('application');
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 760,
      bottom: 340,
      width: 760,
      height: 340,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 760 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 340 });
    Object.defineProperty(stage, 'clientLeft', { configurable: true, value: 0 });
    Object.defineProperty(stage, 'clientTop', { configurable: true, value: 0 });

    // Click + release inside empty left letterbox gutter (x=40 < 108) must NOT forward ANY mouse event.
    fireEvent.pointerDown(stage, { clientX: 40, clientY: 170, button: 0, pointerId: 1 });
    fireEvent.pointerUp(stage, { clientX: 40, clientY: 170, button: 0, pointerId: 1 });
    expect(ws.sent.filter((m) => m['type'] === 'mouse')).toHaveLength(0);

    // Drag starting at center (640, 400) and releasing outside left edge clamps to x=0 (not center).
    fireEvent.pointerDown(stage, { clientX: 380, clientY: 170, button: 0, pointerId: 2 });
    fireEvent.pointerUp(stage, { clientX: -50, clientY: 170, button: 0, pointerId: 2 });
    const dragMsgs = ws.sent.filter((m) => m['type'] === 'mouse');
    expect(dragMsgs[0]).toMatchObject({ event: 'down', x: 640, y: 400, button: 'left' });
    expect(dragMsgs[1]).toMatchObject({ event: 'up', x: 0, y: 400, button: 'left' });

    // PointerCancel releases held mouse button cleanly.
    fireEvent.pointerDown(stage, { clientX: 380, clientY: 170, button: 0, pointerId: 3 });
    fireEvent.pointerCancel(stage, { pointerId: 3 });
    expect(ws.sent.filter((m) => m['type'] === 'mouse')).toHaveLength(4);

    // Wheel with deltaMode=1 (lines) scales by 40 and clamps to [-5000, 5000].
    stage.dispatchEvent(
      new WheelEvent('wheel', {
        clientX: 380,
        clientY: 170,
        deltaX: -200,
        deltaY: 3,
        deltaMode: 1,
        cancelable: true,
      }),
    );
    expect(ws.sent.filter((m) => m['type'] === 'wheel')).toEqual([
      { type: 'wheel', x: 640, y: 400, delta_x: -5000, delta_y: 120 },
    ]);

    // Ctrl+Shift+Z, Space, Shift+Space preserve modifiers; Escape blurs stage; Tab is not intercepted.
    stage.focus();
    fireEvent.keyDown(stage, { key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(stage, { key: ' ', code: 'Space' });
    fireEvent.keyDown(stage, { key: ' ', code: 'Space', shiftKey: true });
    fireEvent.keyDown(stage, { key: 'Tab', code: 'Tab' });
    fireEvent.keyDown(stage, { key: 'Escape', code: 'Escape' });
    expect(document.activeElement).not.toBe(stage);
    const keyMsgs = ws.sent.filter((m) => m['type'] === 'key');
    expect(keyMsgs).toEqual([
      { type: 'key', event: 'press', key: 'Control+Shift+z' },
      { type: 'key', event: 'press', key: 'Space' },
      { type: 'key', event: 'press', key: 'Shift+Space' },
    ]);

    // WS error localizes into alert banner, clears on state update, and renders toolbar tabs cleanly.
    ws.emit('message', {
      data: JSON.stringify({ type: 'error', code: 'ERR_SSRF_BLOCKED' }),
    });
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        copy.browserWorkspace.liveBlockedError,
      );
    });
    ws.emit('message', {
      data: JSON.stringify({
        type: 'state',
        has_saved_login: true,
        tabs: [
          { index: 0, url: 'https://github.com/Ebonyhtx/ailora', title: 'Ailora', active: true },
          { index: 1, url: 'https://github.com/issues', title: 'Issues', active: false },
        ],
      }),
    });
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByTestId('browser-saved-login-badge')).toBeTruthy();
    });
    expect(screen.getByRole('toolbar', { name: copy.browserWorkspace.tabsBarLabel })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: `${copy.browserWorkspace.closeTabLabel}: Issues` }),
    ).toBeTruthy();

    // Native transparent IME proxy retains focus across pointerDown+mouseDown, forwards CJK
    // compositionend (without post-composition input double-send) & clipboard paste, and suppresses
    // Safari IME Enter keyCode=229; optional quick-keys bar opens on demand via toolbar toggle.
    expect(screen.queryByTestId('browser-quick-keys-bar')).toBeNull();
    const imeProxy = screen.getByTestId('browser-ime-proxy') as HTMLTextAreaElement;
    fireEvent.pointerDown(stage, { clientX: 380, clientY: 170, button: 0, pointerId: 11 });
    const mdEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    stage.dispatchEvent(mdEvt);
    expect(mdEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(imeProxy);
    fireEvent.pointerUp(stage, { clientX: 380, clientY: 170, button: 0, pointerId: 11 });

    const beforeImeCount = ws.sent.filter((m) => m['type'] === 'insert_text').length;
    fireEvent.compositionStart(imeProxy);
    imeProxy.value = '中文输入测试';
    fireEvent.compositionEnd(imeProxy, { data: '中文输入测试' });
    // Simulated WebKit/Safari follow-up input event carrying the same text MUST NOT double-send.
    imeProxy.value = '中文输入测试';
    fireEvent.input(imeProxy);
    expect(
      ws.sent.filter((m) => m['type'] === 'insert_text' && m['text'] === '中文输入测试'),
    ).toHaveLength(1);
    expect(ws.sent.filter((m) => m['type'] === 'insert_text')).toHaveLength(beforeImeCount + 1);
    expect(imeProxy.value).toBe('');
    // Safari IME Enter commit (keyCode=229) MUST NOT leak an Enter key press.
    const keysBefore229 = ws.sent.filter((m) => m['type'] === 'key').length;
    fireEvent.keyDown(imeProxy, { key: 'Enter', code: 'Enter', keyCode: 229 });
    expect(ws.sent.filter((m) => m['type'] === 'key')).toHaveLength(keysBefore229);
    fireEvent.paste(imeProxy, {
      clipboardData: { getData: () => 'pasted-2fa-998877' },
    });
    expect(ws.sent).toContainEqual({ type: 'insert_text', text: 'pasted-2fa-998877' });

    // Toggling quick-keys drawer opens the manual text + quick-key bar; submitting clears draft.
    fireEvent.click(screen.getByTestId('browser-toggle-keyboard'));
    const imeInput = screen.getByPlaceholderText(
      copy.browserWorkspace.sendTextPlaceholder,
    ) as HTMLInputElement;
    fireEvent.change(imeInput, { target: { value: '验证码 654321' } });
    fireEvent.submit(imeInput.closest('form')!);
    expect(ws.sent).toContainEqual({ type: 'insert_text', text: '验证码 654321' });
    expect(imeInput.value).toBe('');
    fireEvent.change(imeInput, { target: { value: 'unsent draft' } });
    const keysBeforeCompose = ws.sent.filter((m) => m['type'] === 'key').length;
    stage.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
        bubbles: true,
      }),
    );
    expect(ws.sent.filter((m) => m['type'] === 'key')).toHaveLength(keysBeforeCompose);

    // Fatal WS close sets disconnected banner + error, stops reconnects, and Reconnect button retries cleanly.
    const countBeforeFatalClose = MockLiveWebSocket.instances.length;
    ws.emit('close', { code: 4004 });
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        copy.browserWorkspace.liveDisconnectedError,
      );
      expect(screen.getByRole('status').textContent).toContain(
        copy.browserWorkspace.liveDisconnectedBanner,
      );
    });
    expect(MockLiveWebSocket.instances.length).toBe(countBeforeFatalClose);
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.liveReconnectBtn }));
    expect(MockLiveWebSocket.instances.length).toBe(countBeforeFatalClose + 1);

    // Switching session.id right after manual Reconnect MUST open only 1 WS (no double connect).
    const countBeforeSwitchAfterRetry = MockLiveWebSocket.instances.length;
    rerender(
      <BrowserLiveStage
        session={makeSession({
          id: 'brs_after_retry_single_ws',
          state: 'agent_control',
        })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );
    expect(MockLiveWebSocket.instances.length).toBe(countBeforeSwitchAfterRetry + 1);
    const liveUnavailWs = MockLiveWebSocket.instances[MockLiveWebSocket.instances.length - 1]!;
    liveUnavailWs.emit('open');
    // ERR_BROWSER_LIVE_UNAVAILABLE on an OPEN WS must flip liveStatus to disconnected + render Reconnect.
    liveUnavailWs.emit('message', {
      data: JSON.stringify({ type: 'error', code: 'ERR_BROWSER_LIVE_UNAVAILABLE' }),
    });
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain(
        copy.browserWorkspace.liveDisconnectedBanner,
      );
      expect(
        screen.getByRole('button', { name: copy.browserWorkspace.liveReconnectBtn }),
      ).toBeTruthy();
    });

    // Watch-mode (`agent_control`) fatal WS close MUST show liveDisconnectedBanner (never stuck liveConnecting).
    rerender(
      <BrowserLiveStage
        session={makeSession({
          id: 'brs_watch_fatal',
          state: 'agent_control',
        })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );
    const watchWs = MockLiveWebSocket.instances[MockLiveWebSocket.instances.length - 1]!;
    watchWs.emit('close', { code: 1011 });
    await waitFor(() => {
      const statusText = screen.getByRole('status').textContent ?? '';
      expect(statusText).toContain(copy.browserWorkspace.liveDisconnectedBanner);
      expect(statusText).not.toContain(copy.browserWorkspace.liveConnecting);
    });

    // Transitioning to `closed` clears any stale liveError alert cleanly.
    rerender(
      <BrowserLiveStage
        session={makeSession({
          id: 'brs_watch_fatal',
          state: 'closed',
        })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );
    expect(screen.queryByRole('alert')).toBeNull();

    // Switching session.id to a session with the SAME URL while address bar is focused/edited still resets urlDraft.
    rerender(
      <BrowserLiveStage
        session={makeSession({
          id: 'brs_same_url_a',
          url: 'https://example.org/shared',
          state: 'user_takeover',
        })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );
    const urlInput = screen.getByPlaceholderText(
      copy.browserWorkspace.urlPlaceholder,
    ) as HTMLInputElement;
    fireEvent.focus(urlInput);
    fireEvent.change(urlInput, { target: { value: 'https://edited-in-progress.example' } });
    rerender(
      <BrowserLiveStage
        session={makeSession({
          id: 'brs_same_url_b',
          url: 'https://example.org/shared',
          state: 'user_takeover',
        })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );
    expect(urlInput.value).toBe('https://example.org/shared');
    const ws2 = MockLiveWebSocket.instances[MockLiveWebSocket.instances.length - 1]!;
    expect(screen.queryByTestId('browser-quick-keys-bar')).toBeNull();
    fireEvent.click(screen.getByTestId('browser-toggle-keyboard'));
    expect(
      (screen.getByPlaceholderText(copy.browserWorkspace.sendTextPlaceholder) as HTMLInputElement)
        .value,
    ).toBe('');

    // Switching to extension-tab closes the managed WS cleanly, renders local copy,
    // NEVER renders savedLoginBadge, NEVER mirrors local screenshots into the cloud stage,
    // and NEVER shows a cloud Takeover button (ADR-0110).
    rerender(
      <BrowserLiveStage
        session={makeSession({
          id: 'brs_ext_2',
          provider: 'extension-tab',
          state: 'agent_control',
          url: 'https://github.com/Ebonyhtx/ailora',
          last_screenshot_path: 'browser-shots/local.png',
        })}
        copy={copy}
        savedOrigins={new Set(['https://github.com'])}
        onAction={vi.fn()}
      />,
    );
    expect(ws2.closed).toBe(true);
    expect(screen.queryByTestId('browser-saved-login-badge')).toBeNull();
    expect(screen.getByText(copy.browserWorkspace.liveExtensionBanner)).toBeTruthy();
    expect(screen.queryByRole('button', { name: copy.browserTakeover })).toBeNull();
    expect(
      document.querySelector('img[src*="/api/browser/sessions/brs_ext_2/screenshot"]'),
    ).toBeNull();

    // Unconditional releasePointerCapture on pointerUp even after isTakeover flips false.
    rerender(
      <BrowserLiveStage
        session={makeSession({
          id: 'brs_cap_test',
          state: 'user_takeover',
        })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );
    const capStage = screen.getByRole('application');
    const releaseSpy = vi.fn();
    Object.defineProperty(capStage, 'hasPointerCapture', {
      configurable: true,
      value: () => true,
    });
    Object.defineProperty(capStage, 'releasePointerCapture', {
      configurable: true,
      value: releaseSpy,
    });
    rerender(
      <BrowserLiveStage
        session={makeSession({
          id: 'brs_cap_test',
          state: 'agent_control',
        })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );
    fireEvent.pointerUp(capStage, { pointerId: 7 });
    expect(releaseSpy).toHaveBeenCalledWith(7);
  });

  it('passes remember_login & savedOrigins inside BrowserSessionDialog, confirms deletion in SecuritySection, and exposes accessible ribbon status', async () => {
    const onAction = vi.fn();
    const onOpenWorkspace = vi.fn();
    const onClose = vi.fn();
    const { rerender: rerenderDialog } = render(
      <BrowserSessionDialog
        session={makeSession({ run_id: 'run_task_1', state: 'user_takeover' })}
        copy={copy}
        savedOrigins={new Set(['https://github.com'])}
        onClose={onClose}
        onAction={onAction}
        onOpenWorkspace={onOpenWorkspace}
      />,
    );

    expect(screen.getByTestId('browser-saved-login-badge')).toBeTruthy();
    const rememberCheckbox = screen.getByLabelText(
      copy.browserWorkspace.rememberLoginCheckbox,
    ) as HTMLInputElement;
    fireEvent.click(rememberCheckbox);
    expect(rememberCheckbox.checked).toBe(true);
    // Navigating to a different origin must reset rememberLoginOnHandback to false.
    rerenderDialog(
      <BrowserSessionDialog
        session={makeSession({
          run_id: 'run_task_1',
          state: 'user_takeover',
          url: 'https://other-site.example/login',
          site: 'https://other-site.example',
        })}
        copy={copy}
        savedOrigins={new Set(['https://github.com'])}
        onClose={onClose}
        onAction={onAction}
        onOpenWorkspace={onOpenWorkspace}
      />,
    );
    expect(
      (screen.getByLabelText(copy.browserWorkspace.rememberLoginCheckbox) as HTMLInputElement)
        .checked,
    ).toBe(false);
    // Toggling isTakeover off and back on also resets rememberLoginOnHandback.
    fireEvent.click(screen.getByLabelText(copy.browserWorkspace.rememberLoginCheckbox));
    expect(
      (screen.getByLabelText(copy.browserWorkspace.rememberLoginCheckbox) as HTMLInputElement)
        .checked,
    ).toBe(true);
    rerenderDialog(
      <BrowserSessionDialog
        session={makeSession({
          run_id: 'run_task_1',
          state: 'agent_control',
          url: 'https://other-site.example/login',
          site: 'https://other-site.example',
        })}
        copy={copy}
        savedOrigins={new Set(['https://github.com'])}
        onClose={onClose}
        onAction={onAction}
        onOpenWorkspace={onOpenWorkspace}
      />,
    );
    rerenderDialog(
      <BrowserSessionDialog
        session={makeSession({
          run_id: 'run_task_1',
          state: 'user_takeover',
          url: 'https://other-site.example/login',
          site: 'https://other-site.example',
        })}
        copy={copy}
        savedOrigins={new Set(['https://github.com'])}
        onClose={onClose}
        onAction={onAction}
        onOpenWorkspace={onOpenWorkspace}
      />,
    );
    expect(
      (screen.getByLabelText(copy.browserWorkspace.rememberLoginCheckbox) as HTMLInputElement)
        .checked,
    ).toBe(false);
    fireEvent.click(screen.getByLabelText(copy.browserWorkspace.rememberLoginCheckbox));
    fireEvent.click(screen.getByRole('button', { name: copy.browserHandback }));
    expect(onAction).toHaveBeenCalledWith('brs_test_live', 'handback', { remember_login: true });
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.openInWorkspaceBtn }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenWorkspace).toHaveBeenCalledWith('brs_test_live');

    // Concurrent deletion of two sites keeps per-ID disabled states independently.
    const resolvers = new Map<string, () => void>();
    const onDeleteSite = vi.fn(
      (id: string) =>
        new Promise<void>((resolve) => {
          resolvers.set(id, resolve);
        }),
    );
    render(
      <SecuritySection
        locale="zh-CN"
        browserSiteStates={[
          {
            id: 'bstate_1',
            origin: 'https://linear.app',
            site_label: 'linear.app',
            cookie_count: 3,
            expires_at: null,
            last_used_at: null,
            created_at: '2026-12-28T00:00:00.000Z',
            updated_at: '2026-12-28T00:00:00.000Z',
          },
          {
            id: 'bstate_2',
            origin: 'https://notion.so',
            site_label: 'notion.so',
            cookie_count: 2,
            expires_at: null,
            last_used_at: null,
            created_at: '2026-12-28T00:00:00.000Z',
            updated_at: '2026-12-28T00:00:00.000Z',
          },
        ]}
        onDeleteBrowserSiteState={onDeleteSite}
        onNotify={vi.fn()}
      />,
    );

    expect(screen.getByTestId('settings-browser-site-states')).toBeTruthy();
    const btn1 = screen.getByRole('button', {
      name: `${copy.browserWorkspace.loginsForgetBtn}: linear.app`,
    }) as HTMLButtonElement;
    const btn2 = screen.getByRole('button', {
      name: `${copy.browserWorkspace.loginsForgetBtn}: notion.so`,
    }) as HTMLButtonElement;
    fireEvent.click(btn1);
    expect(screen.getByText(copy.browserWorkspace.loginsConfirmTitle)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.loginsForgetBtn }));
    expect(btn1.disabled).toBe(true);
    expect(btn2.disabled).toBe(false);

    fireEvent.click(btn2);
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.loginsForgetBtn }));
    expect(btn1.disabled).toBe(true);
    expect(btn2.disabled).toBe(true);

    // Resolving bstate_1 re-enables ONLY btn1 while btn2 remains disabled.
    resolvers.get('bstate_1')?.();
    await waitFor(() => expect(btn1.disabled).toBe(false));
    expect(btn2.disabled).toBe(true);
    resolvers.get('bstate_2')?.();
    await waitFor(() => expect(btn2.disabled).toBe(false));

    // TopCompanionBar exposes browser takeover urgency to assistive tech + en-US copy uses ASCII punctuation & proper singular/plural.
    const enCopy = getCopy('en-US');
    expect(enCopy.browserWorkspace.pairCodeMasked('abcd12')).toContain('...abcd12');
    expect(enCopy.browserWorkspace.loginsCookieCount(1)).toBe('1 saved sign-in item');
    expect(enCopy.browserWorkspace.loginsCookieCount(2)).toBe('2 saved sign-in items');

    render(
      <TopCompanionBar
        copy={copy}
        displayName="Ailora"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        ribbonOpen={true}
        companionPanelOpen={false}
        workspaceView="dialogue"
        activeBoardId={null}
        threads={[]}
        activeThreadId="thread_main"
        pinnedBoards={[]}
        onClickCompanion={vi.fn()}
        onFoldRibbon={vi.fn()}
        onClickDialogueIcon={vi.fn()}
        onOpenWatch={vi.fn()}
        onOpenCollection={vi.fn()}
        onOpenMailbox={vi.fn()}
        onOpenBrowser={vi.fn()}
        browserActiveCount={1}
        browserNeedsTakeover={true}
        onOpenBoard={vi.fn()}
        onWhisperCreateApp={vi.fn()}
        onOpenSearch={vi.fn()}
        onOpenSettings={vi.fn()}
        onSelectThread={vi.fn()}
        onCreateBranch={vi.fn().mockResolvedValue(undefined)}
        onRenameBranch={vi.fn().mockResolvedValue(undefined)}
        onTogglePinBranch={vi.fn().mockResolvedValue(undefined)}
        onToggleArchiveBranch={vi.fn().mockResolvedValue(undefined)}
        onDeleteBranch={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(
      screen.getByRole('button', {
        name: `${copy.ribbonBrowser}${copy.browserWorkspace.ribbonNeedsTakeoverSuffix}`,
      }),
    ).toBeTruthy();

    // Widening viewport within <=639px MUST clear data-overflows via window resize even when ResizeObserver does not fire.
    const track = document.querySelector('.bookmark-ribbon-track') as HTMLElement | null;
    expect(track).toBeTruthy();
    const parent = track!.parentElement as HTMLElement;
    Object.defineProperty(track!, 'scrollWidth', { configurable: true, value: 316 });
    Object.defineProperty(track!, 'clientWidth', { configurable: true, value: 228 });
    parent.style.maxWidth = '252px';
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(track!.getAttribute('data-overflows')).toBe('true'));
    parent.style.maxWidth = '430px';
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(track!.getAttribute('data-overflows')).toBe('false'));
  });

  it('coalesces wheel events per rAF, cancels on unmount, reports sendLiveOrReport errors, and stops after max reconnects', async () => {
    MockLiveWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockLiveWebSocket);

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const cancelSpy = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(cancelSpy);
    const flushRaf = () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(16);
    };

    const { unmount } = render(
      <BrowserLiveStage
        session={makeSession({ id: 'brs_raf_wheel', state: 'user_takeover' })}
        copy={copy}
        onAction={vi.fn()}
      />,
    );

    const ws = MockLiveWebSocket.instances[0]!;
    // While connecting (readyState = 0), sendLiveOrReport surfaces liveReconnectingError;
    // once open, successful send clears the stale liveError.
    ws.readyState = 0;
    fireEvent.click(screen.getByTestId('browser-toggle-keyboard'));
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.keyEnter }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        copy.browserWorkspace.liveReconnectingError,
      );
    });
    ws.readyState = MockLiveWebSocket.OPEN;
    ws.emit('open');
    fireEvent.click(screen.getByRole('button', { name: copy.browserWorkspace.keyEnter }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());

    const stage = screen.getByRole('application');
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 640,
      bottom: 400,
      width: 640,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 640 });
    Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(stage, 'clientLeft', { configurable: true, value: 0 });
    Object.defineProperty(stage, 'clientTop', { configurable: true, value: 0 });

    // Dispatch 3 rapid wheel events -> 0 sent before rAF, 1 coalesced clamped frame after flushRaf().
    stage.dispatchEvent(
      new WheelEvent('wheel', {
        clientX: 320,
        clientY: 200,
        deltaX: 0,
        deltaY: 2,
        deltaMode: 1,
        cancelable: true,
      }),
    );
    stage.dispatchEvent(
      new WheelEvent('wheel', {
        clientX: 320,
        clientY: 200,
        deltaX: -50,
        deltaY: 3,
        deltaMode: 1,
        cancelable: true,
      }),
    );
    stage.dispatchEvent(
      new WheelEvent('wheel', {
        clientX: 320,
        clientY: 200,
        deltaX: -200,
        deltaY: 200,
        deltaMode: 1,
        cancelable: true,
      }),
    );
    expect(ws.sent.filter((m) => m['type'] === 'wheel')).toHaveLength(0);
    flushRaf();
    expect(ws.sent.filter((m) => m['type'] === 'wheel')).toEqual([
      { type: 'wheel', x: 640, y: 400, delta_x: -5000, delta_y: 5000 },
    ]);

    // Queue another wheel and unmount before rAF -> cancelAnimationFrame must cancel it cleanly.
    stage.dispatchEvent(
      new WheelEvent('wheel', {
        clientX: 320,
        clientY: 200,
        deltaX: 0,
        deltaY: 50,
        deltaMode: 0,
        cancelable: true,
      }),
    );
    unmount();
    expect(cancelSpy).toHaveBeenCalled();
    flushRaf();
    expect(ws.sent.filter((m) => m['type'] === 'wheel')).toHaveLength(1);

    // Exhausting MAX_WS_RECONNECT_ATTEMPTS (6) stops reconnecting and surfaces disconnected banner.
    vi.useFakeTimers();
    try {
      MockLiveWebSocket.instances = [];
      render(
        <BrowserLiveStage
          session={makeSession({ id: 'brs_exhaust', state: 'agent_control' })}
          copy={copy}
          onAction={vi.fn()}
        />,
      );
      for (let i = 0; i <= 6; i += 1) {
        const cur = MockLiveWebSocket.instances[MockLiveWebSocket.instances.length - 1]!;
        act(() => {
          cur.emit('close', { code: 1006 });
          vi.runOnlyPendingTimers();
        });
      }
      expect(MockLiveWebSocket.instances).toHaveLength(7);
      expect(screen.getByRole('status').textContent).toContain(
        copy.browserWorkspace.liveDisconnectedBanner,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('downloads the MV3 extension zip from the Local Chrome tab and surfaces errors honestly (ADR-0105)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0x50, 0x4b, 0x05, 0x06]), {
          status: 200,
          headers: {
            'content-type': 'application/zip',
            'content-disposition': 'attachment; filename="ailora-chrome-extension.zip"',
          },
        }),
      )
      .mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURLSpy = vi.fn(() => 'blob:ailora-ext-test');
    const revokeObjectURLSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectURLSpy,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectURLSpy,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);

    try {
      render(
        <BrowserWorkspace
          copy={copy}
          locale="zh-CN"
          docked={false}
          sessions={[]}
          selectedSessionId={null}
          siteStates={[]}
          bridgeStatus={{ grants: [], tokens: [] }}
          busy={false}
          onSelectSession={vi.fn()}
          onOpenUrl={vi.fn()}
          onOpenExtensionTab={vi.fn()}
          onSessionAction={vi.fn()}
          onSaveLogin={vi.fn()}
          onDeleteSiteState={vi.fn()}
          onCreateBridgePair={vi.fn().mockResolvedValue(null)}
          onRevokeBridgeToken={vi.fn()}
          onRefresh={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('tab', { name: copy.browserWorkspace.tabLocalChrome }));
      const dlBtn = screen.getByTestId('browser-download-extension');
      fireEvent.click(dlBtn);

      await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/browser/bridge/extension.zip',
        expect.objectContaining({ method: 'GET', credentials: 'include' }),
      );
      expect(createObjectURLSpy).toHaveBeenCalledTimes(1);

      // Failed download surfaces honest alert.
      fireEvent.click(dlBtn);
      await waitFor(() =>
        expect(screen.getByRole('alert').textContent).toContain(
          copy.browserWorkspace.downloadExtensionFailed,
        ),
      );
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: origCreateObjectURL,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: origRevokeObjectURL,
      });
      clickSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('paints binary ALBF frames to canvas with frame_ack, forwards multi-click/modifiers, and emits debounced resize (ADR-0106)', async () => {
    MockLiveWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockLiveWebSocket);
    const drawImage = vi.fn();
    const closeBitmap = vi.fn();
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 1400, height: 760, close: closeBitmap })),
    );
    const resizeCallbacks: Array<() => void> = [];
    class MockResizeObserver {
      constructor(cb: () => void) {
        resizeCallbacks.push(cb);
      }
      observe(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    try {
      render(
        <BrowserLiveStage
          session={makeSession({ id: 'brs_bin_canvas', state: 'user_takeover' })}
          copy={copy}
          onAction={vi.fn()}
        />,
      );

      const ws = MockLiveWebSocket.instances[0]!;
      expect(ws.binaryType).toBe('arraybuffer');

      const stage = screen.getByRole('application');
      vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        right: 1400,
        bottom: 760,
        width: 1400,
        height: 760,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1400 });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 760 });
      Object.defineProperty(stage, 'clientLeft', { configurable: true, value: 0 });
      Object.defineProperty(stage, 'clientTop', { configurable: true, value: 0 });

      act(() => {
        ws.emit('open');
      });

      // Immediate same-size ResizeObserver fire right after mount MUST preserve the fast 60ms
      // initial sync instead of resetting back to the 220ms debounce window.
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      await new Promise((r) => setTimeout(r, 110));
      expect(ws.sent).toContainEqual({ type: 'resize', width: 1400, height: 760 });

      // Emit binary ALBF frame -> decodes via createImageBitmap, draws to canvas, closes bitmap, sends frame_ack.
      const packet = encodeBrowserLiveBinaryFrame({
        data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        mimeType: 'image/jpeg',
        viewportWidth: 1400,
        viewportHeight: 760,
        seq: 7,
      });
      act(() => {
        ws.emit('message', { data: packet.buffer });
      });

      await waitFor(() => {
        expect(drawImage).toHaveBeenCalledTimes(1);
        expect(closeBitmap).toHaveBeenCalledTimes(1);
        expect(ws.sent).toContainEqual({ type: 'frame_ack', seq: 7 });
      });
      const canvas = screen.getByTestId('browser-live-canvas') as HTMLCanvasElement;
      expect(canvas.width).toBe(1400);
      expect(canvas.height).toBe(760);
      expect(canvas.getAttribute('aria-hidden')).toBe('false');

      // Double-click via real-browser PointerEvent (detail=0 streak detector) with Ctrl modifier
      // forwards click_count=2 and modifiers=2.
      fireEvent.pointerDown(stage, {
        clientX: 700,
        clientY: 380,
        button: 0,
        detail: 0,
        ctrlKey: true,
        pointerId: 5,
      });
      fireEvent.pointerUp(stage, {
        clientX: 700,
        clientY: 380,
        button: 0,
        ctrlKey: true,
        pointerId: 5,
      });
      fireEvent.pointerDown(stage, {
        clientX: 702,
        clientY: 381,
        button: 0,
        detail: 0,
        ctrlKey: true,
        pointerId: 6,
      });
      fireEvent.pointerUp(stage, {
        clientX: 702,
        clientY: 381,
        button: 0,
        ctrlKey: true,
        pointerId: 6,
      });
      expect(ws.sent).toContainEqual({
        type: 'mouse',
        event: 'down',
        x: 702,
        y: 381,
        button: 'left',
        click_count: 2,
        modifiers: 2,
      });
      expect(ws.sent).toContainEqual({
        type: 'mouse',
        event: 'up',
        x: 702,
        y: 381,
        button: 'left',
        click_count: 2,
        modifiers: 2,
      });

      // Back-to-back binary frames (including decode error) still ack every seq without deadlocking.
      let rejectNextDecode = true;
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => {
          if (rejectNextDecode) {
            rejectNextDecode = false;
            throw new Error('corrupt frame');
          }
          return { width: 1400, height: 760, close: closeBitmap };
        }),
      );
      const p8 = encodeBrowserLiveBinaryFrame({
        data: new Uint8Array([1, 2]),
        mimeType: 'image/jpeg',
        viewportWidth: 1400,
        viewportHeight: 760,
        seq: 8,
      });
      const p9 = encodeBrowserLiveBinaryFrame({
        data: new Uint8Array([3, 4]),
        mimeType: 'image/jpeg',
        viewportWidth: 1400,
        viewportHeight: 760,
        seq: 9,
      });
      act(() => {
        ws.emit('message', { data: p8.buffer });
        ws.emit('message', { data: p9.buffer });
      });
      await waitFor(() => {
        expect(ws.sent).toContainEqual({ type: 'frame_ack', seq: 8 });
        expect(ws.sent).toContainEqual({ type: 'frame_ack', seq: 9 });
      });

      // Wheel modifier transition flushes previous bucket separately instead of mixing Ctrl+wheel
      // with plain scroll, and schedules the follow-up via timer (zero rAF recursion).
      const rafCallbacks: FrameRequestCallback[] = [];
      const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
      try {
        stage.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: 700,
            clientY: 380,
            deltaX: 0,
            deltaY: 60,
            ctrlKey: true,
            cancelable: true,
          }),
        );
        stage.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: 700,
            clientY: 380,
            deltaX: 0,
            deltaY: 120,
            ctrlKey: false,
            cancelable: true,
          }),
        );
        expect(ws.sent).toContainEqual({
          type: 'wheel',
          x: 700,
          y: 380,
          delta_x: 0,
          delta_y: 60,
          modifiers: 2,
        });
        // Trigger the pending rAF immediately (<24ms after previous send) -> must defer via timer, not spin rAF.
        const queuedCbs = rafCallbacks.splice(0);
        for (const cb of queuedCbs) cb(16);
        expect(rafCallbacks).toHaveLength(0);
      } finally {
        rafSpy.mockRestore();
      }
      await waitFor(
        () => {
          expect(ws.sent).toContainEqual({
            type: 'wheel',
            x: 700,
            y: 380,
            delta_x: 0,
            delta_y: 120,
          });
        },
        { timeout: 250 },
      );

      // Short-height container (390x243) MUST NOT emit a clamped resize; portrait mobile (358x520) DOES resize cleanly.
      const resizesBeforeShort = ws.sent.filter((m) => m['type'] === 'resize').length;
      Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 390 });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 243 });
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      await new Promise((r) => setTimeout(r, 280));
      expect(ws.sent.filter((m) => m['type'] === 'resize')).toHaveLength(resizesBeforeShort);

      Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 358 });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 520 });
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      await waitFor(
        () => {
          expect(ws.sent).toContainEqual({ type: 'resize', width: 358, height: 520 });
        },
        { timeout: 1000 },
      );

      // Trigger ResizeObserver with new desktop width -> debounced resize frame emitted.
      Object.defineProperty(stage, 'clientWidth', { configurable: true, value: 1480 });
      Object.defineProperty(stage, 'clientHeight', { configurable: true, value: 820 });
      act(() => {
        for (const cb of resizeCallbacks) cb();
      });
      await waitFor(
        () => {
          expect(ws.sent).toContainEqual({ type: 'resize', width: 1480, height: 820 });
        },
        { timeout: 1000 },
      );

      // Backwards wall-clock jump (e.g. NTP adjustment) MUST NOT stall wheel coalescing.
      const baseNow = Date.now();
      const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 5_000);
      const wheelRafs: FrameRequestCallback[] = [];
      const wheelRafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        wheelRafs.push(cb);
        return wheelRafs.length;
      });
      try {
        stage.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: 700,
            clientY: 380,
            deltaX: 0,
            deltaY: 80,
            cancelable: true,
          }),
        );
        for (const cb of wheelRafs.splice(0)) cb(16);
        // Simulate clock jumping backwards by 10 seconds before the next wheel event.
        dateSpy.mockReturnValue(baseNow - 5_000);
        stage.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: 700,
            clientY: 380,
            deltaX: 0,
            deltaY: 95,
            cancelable: true,
          }),
        );
        for (const cb of wheelRafs.splice(0)) cb(32);
        expect(ws.sent).toContainEqual(
          expect.objectContaining({
            type: 'wheel',
            delta_x: 0,
            delta_y: 95,
          }),
        );
      } finally {
        wheelRafSpy.mockRestore();
        dateSpy.mockRestore();
      }
    } finally {
      getContextSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('ADR-0108: surfaces pending browser approvals jump bar and hands off granted local Chrome tabs to chat instead of dead user_takeover sessions', async () => {
    const onJumpToRequest = vi.fn();
    const onUseExtensionTabInChat = vi.fn();
    const onOpenExtensionTab = vi.fn().mockResolvedValue(true);
    const onSelectSession = vi.fn();

    const { rerender } = render(
      <BrowserWorkspace
        copy={copy}
        locale="zh-CN"
        docked={false}
        sessions={[]}
        selectedSessionId={null}
        siteStates={[]}
        bridgeStatus={{
          tokens: [
            {
              id: 'btok_108',
              label: 'Chrome 侧栏助手',
              expires_at: '2026-12-29T00:00:00.000Z',
              last_used_at: null,
              created_at: '2026-12-28T00:00:00.000Z',
              connected: true,
            },
          ],
          grants: [
            {
              id: 'btab_108',
              token_id: 'btok_108',
              tab_id: '777',
              origin: 'https://www.douyin.com',
              title: '抖音-记录美好生活',
              granted_at: '2026-12-28T00:00:00.000Z',
              connected: true,
            },
          ],
        }}
        pendingBrowserRequests={[
          {
            id: 'req_br_1',
            source_kind: 'approval',
            approval_id: 'apr_br_1',
            connector: 'browser',
            action_summary: '在 www.douyin.com 操作网页',
            title: '浏览网页',
            subtitle: '在 www.douyin.com 操作网页',
            status: 'pending',
            thread_id: 'thread_main',
            message_id: 'msg_apr_1',
            expires_at: '2026-12-28T23:59:00.000Z',
            created_at: '2026-12-28T14:30:00.000Z',
          },
        ]}
        busy={false}
        onSelectSession={onSelectSession}
        onOpenUrl={vi.fn().mockResolvedValue(true)}
        onOpenExtensionTab={onOpenExtensionTab}
        onUseExtensionTabInChat={onUseExtensionTabInChat}
        onJumpToRequest={onJumpToRequest}
        onSessionAction={vi.fn().mockResolvedValue(undefined)}
        onSaveLogin={vi.fn().mockResolvedValue(undefined)}
        onDeleteSiteState={vi.fn().mockResolvedValue(undefined)}
        onCreateBridgePair={vi.fn().mockResolvedValue(null)}
        onRevokeBridgeToken={vi.fn().mockResolvedValue(true)}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    // Pending browser approval bar is visible and jumps directly to the approval card in chat.
    expect(screen.getByTestId('browser-pending-approvals-bar')).toBeTruthy();
    fireEvent.click(screen.getByTestId('browser-jump-approvals-btn'));
    expect(onJumpToRequest).toHaveBeenCalledWith('thread_main', 'msg_apr_1');

    // Clicking a connected local Chrome tab hands off to chat instead of creating a dead user_takeover session.
    fireEvent.click(screen.getByTestId('browser-subtab-local'));
    fireEvent.click(
      screen.getByRole('button', {
        name: `${copy.browserWorkspace.useExtensionTabInChatBtn}: 抖音-记录美好生活`,
      }),
    );
    expect(onUseExtensionTabInChat).toHaveBeenCalledWith(
      expect.objectContaining({ tab_id: '777', origin: 'https://www.douyin.com' }),
    );
    expect(onOpenExtensionTab).not.toHaveBeenCalled();

    // ADR-0110: Active extension-tab sessions NEVER leak into the Cloud Browser `浏览会话` tab bar,
    // the idle start page shows zero local-tab chips or recent closed history clutter, and
    // clicking the connected tab in Local Chrome ALWAYS routes to chat instead of a cloud canvas.
    onUseExtensionTabInChat.mockClear();
    rerender(
      <BrowserWorkspace
        copy={copy}
        locale="zh-CN"
        docked={false}
        sessions={[
          makeSession({
            id: 'brs_ext_active_777',
            provider: 'extension-tab',
            state: 'agent_control',
            control_actor: 'agent',
            tab_id: '777',
            url: 'https://www.douyin.com',
            title: '抖音-记录美好生活',
          }),
          makeSession({
            id: 'brs_closed_old_1',
            provider: 'server-headless',
            state: 'closed',
            url: 'https://github.com',
            title: 'GitHub',
          }),
        ]}
        selectedSessionId={null}
        siteStates={[]}
        bridgeStatus={{
          tokens: [],
          grants: [
            {
              id: 'btab_108',
              token_id: 'btok_108',
              tab_id: '777',
              origin: 'https://www.douyin.com',
              title: '抖音-记录美好生活',
              granted_at: '2026-12-28T00:00:00.000Z',
              connected: true,
            },
          ],
        }}
        busy={false}
        onSelectSession={onSelectSession}
        onOpenUrl={vi.fn().mockResolvedValue(true)}
        onUseExtensionTabInChat={onUseExtensionTabInChat}
        onSessionAction={vi.fn().mockResolvedValue(undefined)}
        onSaveLogin={vi.fn().mockResolvedValue(undefined)}
        onDeleteSiteState={vi.fn().mockResolvedValue(undefined)}
        onCreateBridgePair={vi.fn().mockResolvedValue(null)}
        onRevokeBridgeToken={vi.fn().mockResolvedValue(true)}
        onRefresh={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    fireEvent.click(screen.getByTestId('browser-subtab-sessions'));
    expect(screen.getByTestId('browser-workspace-empty')).toBeTruthy();
    expect(screen.queryByText(copy.browserWorkspace.quickLocalTabsTitle)).toBeNull();
    expect(screen.queryByText(copy.browserWorkspace.recentSessionsTitle)).toBeNull();
    expect(onSelectSession).not.toHaveBeenCalledWith('brs_ext_active_777');

    fireEvent.click(screen.getByTestId('browser-subtab-local'));
    fireEvent.click(
      screen.getByRole('button', {
        name: `${copy.browserWorkspace.useExtensionTabInChatBtn}: 抖音-记录美好生活`,
      }),
    );
    expect(onUseExtensionTabInChat).toHaveBeenCalledWith(
      expect.objectContaining({ tab_id: '777', origin: 'https://www.douyin.com' }),
    );
  });
});

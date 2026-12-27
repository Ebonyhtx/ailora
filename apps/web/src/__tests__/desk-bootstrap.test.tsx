import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wsConnectSeqs: number[] = [];
const wsUpdatedSeqs: number[] = [];
let latestWsCallbacks: { onCursorExpired?: () => void } | null = null;

vi.mock('../lib/ws-multiplexer.js', () => ({
  AiloraWsMultiplexer: class MockWsMultiplexer {
    constructor(callbacks: { onCursorExpired?: () => void }) {
      latestWsCallbacks = callbacks;
    }
    connect(sinceSeq: number): void {
      wsConnectSeqs.push(sinceSeq);
    }
    updateSinceSeq(seq: number): void {
      wsUpdatedSeqs.push(seq);
    }
    disconnect(): void {}
  },
}));

import { App } from '../App.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makePairedBootstrap(overrides: Record<string, unknown> = {}) {
  return {
    paired: true,
    can_bootstrap: false,
    device_id: 'dev_boot_1',
    platform: 'web',
    settings: {
      user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
      theme_id: 'cotton-paper',
      ui_prefs: {
        font_scale: 'default',
        motion_intensity: 'full',
        quiet_hours_enabled: false,
        quiet_hours_start: '23:00',
        quiet_hours_end: '08:00',
        proactive_reminders_enabled: true,
        max_proactive_per_day: 3,
        heartbeat_enabled: true,
        heartbeat_checks_per_day: 4,
        auto_approve_personality_edits: true,
        show_receipt_entry: false,
      },
    },
    character: {
      character: {
        display_name: '小萝',
        avatar: {
          preset_id: 'ink-woman',
          video_companion_enabled: false,
          custom_pack_id: null,
        },
      },
    },
    threads: {
      items: [
        {
          id: 'thread_main',
          kind: 'main',
          title: '案头',
          pinned: 0,
          archived_at: null,
          created_at: '2026-12-27T00:00:00.000Z',
          updated_at: '2026-12-27T00:00:00.000Z',
        },
      ],
    },
    active_thread_id: 'thread_main',
    messages: {
      items: [
        {
          id: 'msg_boot_1',
          thread_id: 'thread_main',
          role: 'ailora',
          content_json: JSON.stringify({ text: '单次引导首屏加载成功。' }),
          client_mutation_id: null,
          run_id: null,
          unread: 0,
          created_at: '2026-12-27T00:00:00.000Z',
        },
      ],
      next_cursor: null,
      active_stream: null,
    },
    runs: { items: [] },
    requests: { items: [] },
    attention_capsule: {
      user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
      capsule_items: [],
      digest_items: [],
      look_candidates: [],
      pending_approvals: [],
    },
    model_config: {
      vault_unlocked: true,
      configured_handles: ['cred://openai'],
      providers_v2: {
        version: 2,
        providers: [
          {
            id: 'p1',
            name: 'OpenAI',
            adapter: 'openai',
            credentialHandle: 'cred://openai',
            enabled: true,
            models: [],
          },
        ],
      },
    },
    model_config_error: null,
    browser_sessions: { items: [] },
    sync_next_seq: 248,
    ...overrides,
  };
}

function handleSecondaryPath(path: string): Response | null {
  if (path === '/api/routines') return jsonResponse({ routines: [] });
  if (path === '/api/goals') return jsonResponse({ items: [] });
  if (path === '/api/boards') return jsonResponse({ items: [] });
  if (path === '/api/library') return jsonResponse({ items: [] });
  if (path === '/api/library/trash') return jsonResponse({ boards: [], items: [] });
  if (path === '/api/identity/files') return jsonResponse({ items: [] });
  if (path === '/api/devices') return jsonResponse({ items: [] });
  if (path === '/api/runner/devices') return jsonResponse({ runner_enabled: false, items: [] });
  if (path === '/api/mailbox') {
    return jsonResponse({
      vault_unlocked: true,
      accounts: [],
      inbound: [],
      outbound: [],
      summary: { active_address: null, inbound_count: 0, outbound_count: 0, unhandled_count: 0 },
    });
  }
  return null;
}

describe('ADR-0097: single-RTT desk bootstrap hydration', () => {
  beforeEach(() => {
    wsConnectSeqs.length = 0;
    wsUpdatedSeqs.length = 0;
    latestWsCallbacks = null;
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('hydrates critical Desk state and messages in 1 bootstrap request without legacy critical fan-out', async () => {
    const requestedPaths: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(rawUrl, 'http://localhost:8080').pathname;
      requestedPaths.push(path);

      if (path === '/api/desk/bootstrap') {
        return jsonResponse(makePairedBootstrap());
      }
      return handleSecondaryPath(path) ?? jsonResponse({});
    });

    vi.stubGlobal('fetch', fetchMock);
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('单次引导首屏加载成功。')).toBeTruthy();
    });

    await waitFor(() => {
      expect(wsConnectSeqs).toEqual([248]);
    });

    await waitFor(() => {
      expect(requestedPaths).toContain('/api/routines');
      expect(requestedPaths).toContain('/api/library');
    });

    expect(requestedPaths.filter((p) => p === '/api/desk/bootstrap')).toHaveLength(1);
    for (const consolidatedPath of [
      '/api/auth/session',
      '/api/settings',
      '/api/character',
      '/api/threads',
      '/api/threads/thread_main/messages',
      '/api/runs',
      '/api/requests',
      '/api/attention/capsule',
      '/api/models/config',
      '/api/browser/sessions',
      '/api/sync/events',
    ]) {
      expect(requestedPaths).not.toContain(consolidatedPath);
    }
  });

  it('renders unpaired Day-0 onboarding directly from { paired: false } bootstrap', async () => {
    const requestedPaths: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(rawUrl, 'http://localhost:8080').pathname;
      requestedPaths.push(path);
      if (path === '/api/desk/bootstrap') {
        return jsonResponse({ paired: false, can_bootstrap: true });
      }
      return jsonResponse({});
    });

    vi.stubGlobal('fetch', fetchMock);
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Sit down together|一起坐下|开启/ })).toBeTruthy();
    });
    expect(requestedPaths).toEqual(['/api/desk/bootstrap']);
  });

  it('falls back cleanly to legacy /api/auth/session hydration on 404', async () => {
    const requestedPaths: string[] = [];
    const boot = makePairedBootstrap();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(rawUrl, 'http://localhost:8080').pathname;
      requestedPaths.push(path);

      if (path === '/api/desk/bootstrap') {
        return jsonResponse({ error: { code: 'ERR_NOT_FOUND', message: 'Not Found' } }, 404);
      }
      if (path === '/api/auth/session') {
        return jsonResponse({ paired: true, can_bootstrap: false, device_id: 'dev_legacy' });
      }
      if (path === '/api/settings') return jsonResponse(boot.settings);
      if (path === '/api/character') return jsonResponse(boot.character);
      if (path === '/api/threads') return jsonResponse(boot.threads);
      if (path === '/api/threads/thread_main/messages') return jsonResponse(boot.messages);
      if (path === '/api/runs') return jsonResponse(boot.runs);
      if (path === '/api/requests') return jsonResponse(boot.requests);
      if (path === '/api/attention/capsule') return jsonResponse(boot.attention_capsule);
      if (path === '/api/models/config') return jsonResponse(boot.model_config);
      if (path === '/api/browser/sessions') return jsonResponse(boot.browser_sessions);
      if (path === '/api/sync/events') return jsonResponse({ items: [], next_seq: 91 });
      return handleSecondaryPath(path) ?? jsonResponse({});
    });

    vi.stubGlobal('fetch', fetchMock);
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('单次引导首屏加载成功。')).toBeTruthy();
    });
    expect(requestedPaths).toContain('/api/auth/session');
    expect(wsConnectSeqs).toEqual([91]);
  });

  it('updates live WS multiplexer cursor on cursor_expired resync, handles corrupt model config, preserves thread switch race, and keeps browser timezone', async () => {
    let bootstrapCount = 0;
    let resolveResyncBootstrap: ((res: Response) => void) | null = null;
    const patchedTimezones: string[] = [];

    const threadsWithBranch = {
      items: [
        {
          id: 'thread_main',
          kind: 'main',
          title: '案头',
          pinned: 0,
          archived_at: null,
          created_at: '2026-12-27T00:00:00.000Z',
          updated_at: '2026-12-27T00:00:00.000Z',
        },
        {
          id: 'thr_branch_2',
          kind: 'branch',
          title: '另一页',
          pinned: 0,
          archived_at: null,
          created_at: '2026-12-27T00:01:00.000Z',
          updated_at: '2026-12-27T00:01:00.000Z',
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(rawUrl, 'http://localhost:8080').pathname;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (path === '/api/settings' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { timezone?: string };
        if (body.timezone) patchedTimezones.push(body.timezone);
        return jsonResponse({ ok: true });
      }
      if (path === '/api/desk/bootstrap') {
        bootstrapCount += 1;
        if (bootstrapCount === 1) {
          return jsonResponse(
            makePairedBootstrap({
              settings: {
                ...makePairedBootstrap().settings,
                user_state: { timezone: 'UTC', locale: 'zh-CN', memory_paused: 0 },
              },
              attention_capsule: {
                ...makePairedBootstrap().attention_capsule,
                user_state: { timezone: 'UTC', locale: 'zh-CN', memory_paused: 0 },
              },
              threads: threadsWithBranch,
              model_config: null,
              model_config_error: 'ERR_MODEL_CONFIG_CORRUPT',
              sync_next_seq: 100,
            }),
          );
        }
        return new Promise<Response>((resolve) => {
          resolveResyncBootstrap = resolve;
        });
      }
      if (path === '/api/threads/thr_branch_2/messages') {
        return jsonResponse({
          items: [
            {
              id: 'msg_branch_2',
              thread_id: 'thr_branch_2',
              role: 'ailora',
              content_json: JSON.stringify({ text: '分支对话内容已保住。' }),
              client_mutation_id: null,
              run_id: null,
              unread: 0,
              created_at: '2026-12-27T00:02:00.000Z',
            },
          ],
          next_cursor: null,
          active_stream: null,
        });
      }
      return handleSecondaryPath(path) ?? jsonResponse({});
    });

    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText('单次引导首屏加载成功。')).toBeTruthy();
      expect(wsConnectSeqs).toEqual([100]);
    });

    // Trigger cursor_expired resync while on thread_main -> starts in-flight bootstrap #2
    act(() => {
      latestWsCallbacks?.onCursorExpired?.();
    });
    await waitFor(() => {
      expect(bootstrapCount).toBe(2);
      expect(resolveResyncBootstrap).not.toBeNull();
    });

    // While resync bootstrap #2 (for thread_main) is in flight, switch to branch thread
    const trigger = document.getElementById('topCompanionTrigger') as HTMLButtonElement;
    fireEvent.click(trigger);
    const chatRibbonBtn = await waitFor(() => screen.getByRole('button', { name: '对话' }));
    fireEvent.click(chatRibbonBtn);
    const branchBtn = await waitFor(() => screen.getByRole('button', { name: /另一页/ }));
    fireEvent.click(branchBtn);
    await waitFor(() => {
      expect(screen.getByText('分支对话内容已保住。')).toBeTruthy();
    });

    // Now resolve the stale bootstrap #2 (which carried thread_main + newer sync_next_seq: 350)
    await act(async () => {
      resolveResyncBootstrap?.(
        jsonResponse(
          makePairedBootstrap({
            threads: threadsWithBranch,
            active_thread_id: 'thread_main',
            sync_next_seq: 350,
          }),
        ),
      );
    });

    // Live WS multiplexer cursor is updated to 350 AND user's selected branch thread is preserved
    await waitFor(() => {
      expect(wsUpdatedSeqs).toContain(350);
    });
    expect(screen.getByText('分支对话内容已保住。')).toBeTruthy();
    expect(container.querySelector('#chatScroll')).toBeTruthy();
    // If host timezone is non-UTC, UTC was auto-patched without attention_capsule clobbering
    const hostTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (hostTz && hostTz !== 'UTC') {
      expect(patchedTimezones).toContain(hostTz);
    }
  });
});

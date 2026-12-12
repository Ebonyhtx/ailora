import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../App.js';
import { ChatStream } from '../components/ChatStream.js';
import { PortraitFrame } from '../components/PortraitFrame.js';
import { verifyBoardBridgeMessage } from '../lib/board-bridge.js';
import { getCopy } from '../lib/i18n.js';
import { WebOutboxService, createIndexedDbOutboxAdapter } from '../lib/idb-outbox.js';
import { applyClientTheme } from '../lib/theme.js';
import type { MessageRecord } from '../lib/types.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ChatStream & Living Portrait invariants', () => {
  it('renders pure serif bubbles without per-message avatars, timestamps, or copy buttons', () => {
    const copy = getCopy('zh-CN');
    const messages: MessageRecord[] = [
      {
        id: 'm1',
        thread_id: 'thread_main',
        role: 'ailora',
        content_json: JSON.stringify({ text: '### 每日案头晨报\n- 早，案头的茶已经温好了。' }),
        client_mutation_id: null,
        run_id: null,
        unread: 0,
        created_at: '2026-12-12T08:00:00Z',
      },
      {
        id: 'm2',
        thread_id: 'thread_main',
        role: 'user',
        content_json: JSON.stringify({ text: '帮我收拢一下今天要看的文件。' }),
        client_mutation_id: 'cm_1',
        run_id: null,
        unread: 0,
        created_at: '2026-12-12T08:01:00Z',
      },
    ];

    const { container } = render(
      <ChatStream
        messages={messages}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        chapterDate="2026-12-12T08:00:00Z"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
      />,
    );

    const logEl = container.querySelector('#chatScroll');
    expect(logEl).not.toBeNull();
    expect(logEl?.textContent).toContain('早，案头的茶已经温好了。');
    expect(logEl?.querySelector('h3')?.textContent).toBe('每日案头晨报');
    expect(logEl?.querySelectorAll('li').length).toBe(1);
    expect(logEl?.textContent).toContain('帮我收拢一下今天要看的文件。');
    expect(logEl?.querySelectorAll('img').length).toBe(0);
    expect(logEl?.querySelectorAll('button').length).toBe(0);
    expect(logEl?.textContent).not.toContain('08:00');
  });

  it('dismisses ephemeral choice slips immediately after decision', () => {
    const copy = getCopy('zh-CN');
    const onResolve = vi.fn();
    const slipMsg: MessageRecord = {
      id: 'm_slip',
      thread_id: 'thread_main',
      role: 'card',
      content_json: JSON.stringify({
        kind: 'choice',
        id: 'slip_1',
        title: '今晚想用哪一种节奏？',
        options: [
          { id: 'opt_a', label: '先安静梳理' },
          { id: 'opt_b', label: '直接开工' },
        ],
        status: 'pending',
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-12T08:02:00Z',
    };

    const { queryByText } = render(
      <ChatStream
        messages={[slipMsg]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        chapterDate="2026-12-12T08:00:00Z"
        onResolveChoice={onResolve}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
      />,
    );

    const btn = screen.getByRole('button', { name: '先安静梳理' });
    fireEvent.click(btn);
    expect(onResolve).toHaveBeenCalledWith('m_slip', '先安静梳理', ['opt_a']);
    expect(queryByText('今晚想用哪一种节奏？')).toBeNull();
  });

  it('renders #deskPortrait whisper edit button cleanly', () => {
    const onWhisper = vi.fn();
    const onOpenFolio = vi.fn();

    render(
      <PortraitFrame
        presence="idle"
        statusLabel="在侧静候"
        editWhisperTooltip="把虚拟形象改成 "
        liveVideoEnabled={false}
        onOpenFolio={onOpenFolio}
        onWhisperEdit={onWhisper}
      />,
    );

    const editBtn = screen.getByRole('button', { name: '把虚拟形象改成' });
    fireEvent.click(editBtn);
    expect(onWhisper).toHaveBeenCalledTimes(1);
  });
});

describe('Security, Outbox & Theme infrastructure', () => {
  it('verifies sandboxed BoardBridge events against exact source Window and opaque null origin', () => {
    const trustedWindow = { tag: 'board-frame' } as unknown as Window;
    const spoofWindow = { tag: 'other-frame' } as unknown as Window;

    const accepted = verifyBoardBridgeMessage(
      {
        source: trustedWindow,
        origin: 'null',
        data: {
          channel: 'ailora-board-v1',
          board_id: 'reading-notes',
          action: 'quote_to_chat',
          request_id: 'req_1',
          payload: { text: '摘录一段' },
        },
      },
      trustedWindow,
    );
    expect(accepted?.action).toBe('quote_to_chat');

    // Reject wrong Window source
    expect(
      verifyBoardBridgeMessage(
        {
          source: spoofWindow,
          origin: 'null',
          data: {
            channel: 'ailora-board-v1',
            board_id: 'reading-notes',
            action: 'quote_to_chat',
            request_id: 'req_2',
            payload: {},
          },
        },
        trustedWindow,
      ),
    ).toBeNull();

    // Reject non-opaque origin
    expect(
      verifyBoardBridgeMessage(
        {
          source: trustedWindow,
          origin: 'https://evil.example',
          data: {
            channel: 'ailora-board-v1',
            board_id: 'reading-notes',
            action: 'quote_to_chat',
            request_id: 'req_3',
            payload: {},
          },
        },
        trustedWindow,
      ),
    ).toBeNull();

    // Reject invalid schema payload
    expect(
      verifyBoardBridgeMessage(
        {
          source: trustedWindow,
          origin: 'null',
          data: { channel: 'wrong', action: '' },
        },
        trustedWindow,
      ),
    ).toBeNull();
  });

  it('queues mutations offline and flushes idempotently via OutboxQueue', async () => {
    const outbox = new WebOutboxService(createIndexedDbOutboxAdapter('test_outbox_db'));
    await outbox.enqueue({
      client_mutation_id: 'mut_offline_01',
      entity_type: 'message',
      op: 'create',
      target_id: 'thread_main',
      payload: { thread_id: 'thread_main', text: '离线也记下这一句' },
      created_at: new Date().toISOString(),
    });

    expect((await outbox.list()).length).toBe(1);
    const dispatchedIds: string[] = [];
    const res = await outbox.flush(async (mutation) => {
      dispatchedIds.push(mutation.client_mutation_id);
      return { ok: true };
    });

    expect(res.sentCount).toBe(1);
    expect(dispatchedIds).toEqual(['mut_offline_01']);
    expect((await outbox.list()).length).toBe(0);
  });

  it('applies DTCG theme variables and updates <meta name="color-scheme">', () => {
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#f5f2eb">';
    const resolved = applyClientTheme('midnight-study');
    expect(resolved).toBe('midnight-study');
    expect(document.documentElement.dataset.theme).toBe('midnight-study');
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe(
      'dark',
    );
  });

  it('shows PairingGate on 401 cleanly', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return new Response(JSON.stringify({ paired: true, can_bootstrap: false }), {
          status: 200,
        });
      }
      if (url === '/api/attention/capsule') {
        return new Response(
          JSON.stringify({
            error: { code: 'ERR_AUTH_UNAUTHENTICATED', message: 'Auth needed', retryable: false },
          }),
          { status: 401 },
        );
      }
      return new Response('{}', { status: 401 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('初次同桌 · 设备配对')).toBeTruthy();
    });
  });

  it('renders paired desk with whisper seeds, 3-file identity, memory honesty, and sandboxed board iframe', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/session') {
        return new Response(JSON.stringify({ paired: true, can_bootstrap: false }), {
          status: 200,
        });
      }
      if (url === '/api/attention/capsule') {
        return new Response(
          JSON.stringify({
            user_state: {
              focus_mode: 'life',
              timezone: 'UTC',
              locale: 'zh-CN',
              memory_paused: 0,
              interruption_budget_daily: 12,
              interrupts_today: 0,
            },
            capsule_items: [],
            pending_approvals: [],
            unreviewed_sparks_count: 0,
          }),
          { status: 200 },
        );
      }
      if (url === '/api/settings') {
        return new Response(JSON.stringify({ theme_id: 'cotton-paper', user_state: {} }), {
          status: 200,
        });
      }
      if (url === '/api/threads') {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'thread_main',
                kind: 'main',
                title: 'Main',
                parent_thread_id: null,
                parent_message_id: null,
                pinned: 1,
                created_at: '2026-12-12T00:00:00Z',
                updated_at: '2026-12-12T00:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/threads/thread_main/messages')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'm_greet',
                thread_id: 'thread_main',
                role: 'ailora',
                content_json: JSON.stringify({ text: '早，案头已经拾掇好。' }),
                client_mutation_id: null,
                run_id: null,
                unread: 0,
                created_at: '2026-12-12T08:00:00Z',
              },
            ],
            next_cursor: null,
          }),
          { status: 200 },
        );
      }
      if (url === '/api/boards') {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'board_reading',
                slug: 'reading-notes',
                title: '书案摘记',
                icon: 'book',
                kind: 'html_app',
                pinned_to_rail: 1,
                sort_order: 0,
                config_json: JSON.stringify({ html: '<h2>书摘</h2>' }),
                archived_to_home_at: null,
                updated_at: '2026-12-12T08:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === '/api/identity/files') {
        return new Response(
          JSON.stringify({
            items: [
              {
                doc_key: 'IDENTITY.md',
                content_md: '# Identity',
                version: 1,
                last_edited_by: 'steward',
                updated_at: '2026-12-12T08:00:00Z',
              },
              {
                doc_key: 'SOUL.md',
                content_md: '# Soul',
                version: 1,
                last_edited_by: 'steward',
                updated_at: '2026-12-12T08:00:00Z',
              },
              {
                doc_key: 'MEMORY.md',
                content_md: '# Memory',
                version: 1,
                last_edited_by: 'steward',
                updated_at: '2026-12-12T08:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === '/api/character') {
        return new Response(
          JSON.stringify({
            character: {
              display_name: 'Ailora',
              avatar: { kind: 'preset', preset_id: 'companion', video_companion_enabled: false },
            },
            style_note: '',
          }),
          { status: 200 },
        );
      }
      if (url === '/api/models/config') {
        return new Response(
          JSON.stringify({
            vault_unlocked: false,
            configured_handles: [],
            catalog: {
              balanced: [
                {
                  provider: 'anthropic',
                  modelId: 'claude-sonnet-4-5',
                  credentialHandle: 'cred://anthropic',
                  inputCostPer1M: 3,
                  outputCostPer1M: 15,
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url === '/api/routines') {
        return new Response(
          JSON.stringify({
            built_in_sops: [
              {
                sop_id: 'sop.digest.daily',
                title_zh: '每日案头晨报',
                title_en: 'Daily Desk Digest',
                description: 'Digest',
              },
            ],
            routines: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/sync/events')) {
        return new Response(JSON.stringify({ items: [], next_seq: 0 }), { status: 200 });
      }
      if (url === '/api/ws-ticket') {
        return new Response(
          JSON.stringify({ ticket: 'tkt_1', expires_at: '2099-01-01T00:00:00Z' }),
          {
            status: 200,
          },
        );
      }
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText('早，案头已经拾掇好。')).toBeTruthy();
    });

    // Local-First Voice label & Memory Honesty line
    expect(screen.getAllByText('端侧语音 · 不上传云端').length).toBeGreaterThan(0);
    expect(screen.getAllByText('删掉一段对话，不会抹掉我记住的事').length).toBeGreaterThan(0);

    // Whisper edit-pen seeds composer
    fireEvent.click(screen.getAllByRole('button', { name: '把虚拟形象改成' })[0]!);
    const composer = container.querySelector('#composerInput') as HTMLTextAreaElement;
    expect(composer.value).toContain('把虚拟形象改成 ');

    // Open Left Companion Folio -> Identity 3 files
    fireEvent.click(screen.getAllByRole('button', { name: 'Ailora · 在侧静候' })[0]!);
    fireEvent.click(screen.getByRole('tab', { name: '身份' }));
    expect(screen.getByRole('button', { name: 'IDENTITY.md' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'SOUL.md' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'MEMORY.md' })).toBeTruthy();

    // Open peer custom board in Right Spread -> verifies sandbox="allow-scripts"
    fireEvent.click(screen.getByRole('button', { name: '书案摘记' }));
    const iframe = container.querySelector('iframe[title="书案摘记"]');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');

    // Open Settings -> check Models & Vault tab + Devices & Backup tab cleanly
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('tab', { name: '模型与密钥' }));
    expect(screen.getByText('本地加密保险箱（Vault）')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '设备与备份' }));
    expect(screen.getByRole('button', { name: '导出记忆与工作区 (.json)' })).toBeTruthy();
  });
});

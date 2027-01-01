import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { App } from '../App.js';
import { CollectionWorkspace } from '../components/CollectionWorkspace.js';
import { ChatStream, collectDeliveryItems } from '../components/ChatStream.js';
import { ComposerDock } from '../components/ComposerDock.js';
import { CompanionVisual } from '../components/PortraitFrame.js';
import { WatchWorkspace } from '../components/WatchWorkspace.js';
import { CommitmentDetailDialog } from '../components/CommitmentDetailDialog.js';
import { MICRO_CARD_CSP, MICRO_CARD_SANDBOX } from '@ailora/protocol';
import { buildSandboxedBoardDocument } from '../lib/board-bridge.js';
import { isFinishedOneShot } from '../lib/routine-status.js';
import { getCopy } from '../lib/i18n.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { filterSettingsTabs } from '../components/settings/search-index.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { FootprintDetailDialog } from '../components/FootprintDetailDialog.js';
import { OnboardingHero } from '../components/OnboardingHero.js';
import { SecuritySection } from '../components/settings/SecuritySection.js';
import { PluginsSection } from '../components/settings/PluginsSection.js';
import { RequestDetailDialog } from '../components/RequestDetailDialog.js';
import { useInspectDialogs } from '../hooks/useInspectDialogs.js';
import { ailoraApi } from '../lib/api.js';
import type {
  ComposerContextRef,
  PluginComponentRecord,
  PluginRecord,
  RequestDetailPayload,
  RunDetailPayload,
} from '../lib/types.js';
import { AiloraWsMultiplexer } from '../lib/ws-multiplexer.js';
import { createCoalescedInvalidator } from '../queries/index.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeDefaultApiFixtures() {
  const nowIso = '2026-12-12T08:00:00.000Z';
  const expiredIso = '2026-12-01T08:00:00.000Z';

  return {
    session: { paired: true, can_bootstrap: false, device_id: 'dev_1', platform: 'web' },
    settings: {
      user_state: {
        timezone: 'Asia/Shanghai',
        locale: 'zh-CN',
        memory_paused: 0,
      },
      theme_id: 'cotton-paper',
      runtime: { sandbox_ready: false },
      ui_prefs: {
        font_scale: 'comfortable',
        motion_intensity: 'full',
        quiet_hours_enabled: true,
        quiet_hours_start: '00:00',
        quiet_hours_end: '00:00',
        proactive_reminders_enabled: true,
        max_proactive_per_day: 3,
        heartbeat_enabled: true,
        heartbeat_checks_per_day: 3,
        auto_approve_personality_edits: true,
        show_receipt_entry: false,
      },
    },
    character: {
      character: {
        display_name: '清和',
        avatar: { kind: 'preset', preset_id: 'companion', video_companion_enabled: false },
      },
      style_note: '',
    },
    threads: [
      {
        id: 'thread_main',
        kind: 'main',
        title: '主线',
        parent_thread_id: null,
        parent_message_id: null,
        pinned: 1,
        archived_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      },
      {
        id: 'thread_b1',
        kind: 'branch',
        title: '读书随笔',
        parent_thread_id: 'thread_main',
        parent_message_id: null,
        pinned: 0,
        archived_at: null,
        created_at: nowIso,
        updated_at: nowIso,
      },
    ],
    messagesByThread: {
      thread_main: [
        {
          id: 'msg_1',
          thread_id: 'thread_main',
          role: 'ailora',
          content_json: JSON.stringify({
            text: '# 晨安\n\n昨夜案头归拢妥帖，只留一盏纸灯。\n\n> 慢慢写，我在旁边。',
          }),
          client_mutation_id: null,
          run_id: null,
          unread: 0,
          created_at: nowIso,
        },
        {
          id: 'msg_2',
          thread_id: 'thread_main',
          role: 'user',
          content_json: JSON.stringify({ text: '帮我记着周末买白毫银针。' }),
          client_mutation_id: null,
          run_id: null,
          unread: 0,
          created_at: nowIso,
        },
        {
          id: 'msg_slip_choice',
          thread_id: 'thread_main',
          role: 'card',
          content_json: JSON.stringify({
            kind: 'choice',
            id: 'slip_c1',
            prompt: '茶单按哪种方式整理？',
            options: [
              { id: 'opt_1', label: '按年份归类' },
              { id: 'opt_2', label: '只列常喝的两款' },
            ],
            status: 'pending',
          }),
          client_mutation_id: null,
          run_id: null,
          unread: 0,
          created_at: nowIso,
        },
      ],
    } as Record<string, Array<Record<string, unknown>>>,
    runs: [
      {
        id: 'run_1',
        thread_id: 'thread_main',
        title: '归档书单与茶记',
        mode: 'sop',
        status: 'completed',
        current_round: 1,
        max_rounds: 3,
        created_at: nowIso,
        updated_at: nowIso,
        completed_at: nowIso,
      },
    ],
    routines: [
      {
        id: 'rt_1',
        title: '晨间案头问安',
        cron_expr: '0 8 * * *',
        sop_id: 'sop.digest.daily',
        enabled: 1,
        next_run_at: nowIso,
      },
    ],
    requests: [
      {
        id: 'req_pending',
        source_kind: 'approval',
        title: '外发本周书单邮件',
        subtitle: 'email',
        status: 'pending',
        thread_id: 'thread_main',
        message_id: 'msg_1',
        approval_id: 'apr_1',
        risk_tier: 'medium',
        expires_at: '2099-01-01T00:00:00.000Z',
        created_at: nowIso,
      },
      {
        id: 'req_done',
        source_kind: 'approval',
        title: '保存手记快照',
        subtitle: 'files',
        status: 'approved',
        thread_id: 'thread_main',
        message_id: 'msg_2',
        approval_id: 'apr_2',
        risk_tier: 'low',
        expires_at: null,
        created_at: nowIso,
      },
      {
        id: 'req_expired',
        source_kind: 'approval',
        title: '旧日定时提醒确认',
        subtitle: 'reminder',
        status: 'expired',
        thread_id: 'thread_main',
        message_id: 'msg_2',
        approval_id: 'apr_3',
        risk_tier: 'low',
        expires_at: expiredIso,
        created_at: expiredIso,
      },
    ],
    identityDocs: [
      {
        doc_key: 'IDENTITY.md',
        content_md: '# 自述\n\n_写给初见与久伴的我们_\n\n- 称呼：清和\n- 气息：素净、安稳',
        version: 1,
        last_edited_by: 'steward',
        updated_at: nowIso,
      },
      {
        doc_key: 'SOUL.md',
        content_md: '# 心性\n\n静水流深，不添乱也不抢话。',
        version: 1,
        last_edited_by: 'steward',
        updated_at: nowIso,
      },
      {
        doc_key: 'MEMORY.md',
        content_md: '# 记忆\n\n- 周末喜欢泡白茶看旧书。',
        version: 1,
        last_edited_by: 'steward',
        updated_at: nowIso,
      },
    ],
    goals: [
      {
        id: 'goal_1',
        kind: 'goal',
        parent_id: null,
        title: '追踪新版发布时间',
        subtitle: '留意仓库 Release 页面与更新日志',
        status: 'active',
        updated_at: nowIso,
      },
    ],
    boards: [
      {
        id: 'board_1',
        slug: 'tea-notes',
        title: '茶单小看板',
        icon: '🍵',
        kind: 'html_app',
        pinned_to_rail: 1,
        sort_order: 0,
        config_json: JSON.stringify({
          html: '<main><h1>Tea Journal Board</h1></main>',
          summary: '茶席记录',
          app_mode: 'interactive',
          state: { count: 2 },
        }),
        archived_to_home_at: null,
        updated_at: nowIso,
      },
    ],
    library: [
      {
        id: 'lib_1',
        source_run_id: null,
        title: 'autumn-notes.md',
        artifact_kind: 'markdown',
        mime_type: 'text/markdown',
        bytes: 128,
        created_at: nowIso,
      },
    ],
    devices: [
      {
        id: 'dev_1',
        name: '书房电脑',
        platform: 'web',
        last_seen_at: nowIso,
        revoked_at: null,
        created_at: nowIso,
      },
    ],
    modelConfig: {
      vault_unlocked: true,
      configured_handles: ['cred://custom'],
      providers_v2: {
        version: 2,
        providers: [
          {
            id: 'prv_custom',
            name: 'DeepSeek',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            baseUrl: 'https://api.deepseek.com/v1',
            credentialHandle: 'cred://custom',
            enabled: true,
            models: [
              {
                id: 'prof_1',
                modelId: 'deepseek-chat',
                label: 'DeepSeek 主力',
                kind: 'chat',
                reasoningEffort: 'default',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
        assignments: { primaryModelRef: 'prv_custom:prof_1', dialogue: 'prv_custom:prof_1' },
      },
    },
  };
}

describe('Ailora v9.0 Web App', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, '', '/');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });

    Object.defineProperty(navigator, 'language', {
      configurable: true,
      value: 'zh-CN',
    });

    Object.defineProperty(window, 'matchMedia', {
      writable: true,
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

    if (!('ResizeObserver' in globalThis)) {
      class ResizeObserverStub {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
      (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
    }

    HTMLDialogElement.prototype.showModal = function showModalStub(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function closeStub(this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('enforces pure dialogue defaults, unfolds ribbon on click 1, opens overlay companion panel on click 2, and avoids jargon', async () => {
    const fixtures = makeDefaultApiFixtures();
    const resolvedCardCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const deletedThreadMessageRequests: string[] = [];
    const deletedThreadIds = new Set<string>();
    const wsConnectSeqs: number[] = [];
    const dismissAttentionBodies: unknown[] = [];
    type ReminderFixture = {
      id: string;
      kind: 'run_alert' | 'digest' | 'approval';
      ref_id: string;
      title: string;
      surface_target: string;
      expires_at: null;
    };
    const attentionCapsule: {
      capsule_items: ReminderFixture[];
      digest_items: ReminderFixture[];
    } = {
      capsule_items: [
        {
          id: 'att_run_1',
          kind: 'run_alert',
          ref_id: 'run_1',
          title: '归档已完成提醒',
          surface_target: 'capsule',
          expires_at: null,
        },
        {
          id: 'att_run_dup',
          kind: 'run_alert',
          ref_id: 'run_1',
          title: '归档重复告警',
          surface_target: 'capsule',
          expires_at: null,
        },
        {
          id: 'att_pending_dup',
          kind: 'run_alert',
          ref_id: 'run_other',
          title: '外发本周书单邮件',
          surface_target: 'capsule',
          expires_at: null,
        },
        {
          id: 'att_approval_wait',
          kind: 'approval',
          ref_id: 'apr_wait',
          title: '等待你确认：外发本周书单邮件',
          surface_target: 'capsule',
          expires_at: null,
        },
      ],
      digest_items: [
        {
          id: 'att_pending_ref_dup',
          kind: 'digest',
          ref_id: 'apr_1',
          title: '同一请求的重复提醒',
          surface_target: 'digest',
          expires_at: null,
        },
        {
          id: 'att_title_dup',
          kind: 'digest',
          ref_id: 'digest_title_dup',
          title: '  归档已完成提醒  ',
          surface_target: 'digest',
          expires_at: null,
        },
        {
          id: 'att_digest_1',
          kind: 'digest',
          ref_id: 'digest_1',
          title: '稍后再读的资料',
          surface_target: 'digest',
          expires_at: null,
        },
      ],
    };
    let dismissMode: 'normal' | 'fail' | 'empty' = 'normal';
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation((sinceSeq: number) => {
      wsConnectSeqs.push(sinceSeq);
    });
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url.startsWith('/api/threads/') && method === 'DELETE') {
        const tid = url.split('/api/threads/')[1] ?? '';
        deletedThreadIds.add(tid);
        fixtures.threads = fixtures.threads.filter((t) => t.id !== tid);
        delete fixtures.messagesByThread[tid];
        return jsonResponse({ ok: true });
      }
      if (url.startsWith('/api/cards/') && url.endsWith('/resolve') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        resolvedCardCalls.push({ url, body });
        return jsonResponse({
          ok: true,
          id: 'msg_slip_choice',
          thread_id: 'thread_main',
          status: 'approved',
        });
      }
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url === '/api/threads' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { title?: string };
        const created = {
          id: 'thread_new',
          kind: 'branch',
          title: body.title ?? '新支线',
          parent_thread_id: 'thread_main',
          parent_message_id: null,
          pinned: 0,
          archived_at: null,
          created_at: '2026-12-12T08:05:00.000Z',
          updated_at: '2026-12-12T08:05:00.000Z',
        };
        fixtures.threads.push(created);
        fixtures.messagesByThread.thread_new = [];
        return jsonResponse(created, 201);
      }
      if (url.includes('/messages') && method === 'GET') {
        const tid = url.split('/threads/')[1]?.split('/')[0] ?? 'thread_main';
        if (deletedThreadIds.has(tid)) {
          deletedThreadMessageRequests.push(tid);
          return jsonResponse({ error: { code: 'ERR_NOT_FOUND', message: 'gone' } }, 404);
        }
        return jsonResponse({ items: fixtures.messagesByThread[tid] ?? [], next_cursor: null });
      }
      if (url.includes('/messages') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
        const tid = url.split('/threads/')[1]?.split('/')[0] ?? 'thread_main';
        if (tid === 'thread_main' && body.text === '按年份归类') {
          fixtures.messagesByThread.thread_main = (
            fixtures.messagesByThread.thread_main ?? []
          ).filter((m) => m.id !== 'msg_slip_choice');
        }
        const reply = {
          id: `msg_${Date.now()}`,
          thread_id: tid,
          role: 'user',
          content_json: JSON.stringify({ text: body.text }),
          client_mutation_id: null,
          run_id: null,
          unread: 0,
          created_at: '2026-12-12T08:10:00.000Z',
        };
        fixtures.messagesByThread[tid] = [...(fixtures.messagesByThread[tid] ?? []), reply];
        return jsonResponse({ deduplicated: false, kind: 'direct_reply', userMessage: reply });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/runs/run_1') {
        return jsonResponse({
          run: fixtures.runs[0],
          steps: [
            {
              id: 'step_1',
              run_id: 'run_1',
              step_index: 0,
              name: '整理今日笔记',
              capability: 'files',
              status: 'succeeded',
              error_code: null,
              started_at: '2026-12-12T08:00:00.000Z',
              finished_at: '2026-12-12T08:01:00.000Z',
            },
          ],
          latest_checkpoint: {
            state_json: JSON.stringify({ intent: '把茶记与书单分类整理完毕' }),
            next_step: null,
          },
        });
      }
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/attention/capsule') return jsonResponse(attentionCapsule);
      if (url === '/api/attention/dismiss' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string; all?: boolean };
        dismissAttentionBodies.push(body);
        if (dismissMode === 'fail') {
          dismissMode = 'normal';
          return jsonResponse({ error: { code: 'ERR_INTERNAL', message: 'dismiss failed' } }, 500);
        }
        if (dismissMode === 'empty') {
          dismissMode = 'normal';
          return jsonResponse({ ok: true, dismissed: 0, dismissed_ids: [] });
        }
        const allItems = [...attentionCapsule.capsule_items, ...attentionCapsule.digest_items];
        const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
        let ids: string[];
        if (body.all === true) {
          ids = ['att_run_1', 'att_run_dup', 'att_title_dup', 'att_digest_1'];
          attentionCapsule.capsule_items = attentionCapsule.capsule_items.filter(
            (item) => item.id === 'att_pending_dup',
          );
          attentionCapsule.digest_items = [];
        } else {
          const target = allItems.find((item) => item.id === body.id);
          ids = target
            ? allItems
                .filter(
                  (item) =>
                    item.id === target.id ||
                    (item.kind === target.kind && item.ref_id === target.ref_id) ||
                    normalize(item.title) === normalize(target.title),
                )
                .map((item) => item.id)
            : [];
          attentionCapsule.capsule_items = attentionCapsule.capsule_items.filter(
            (item) => !ids.includes(item.id),
          );
          attentionCapsule.digest_items = attentionCapsule.digest_items.filter(
            (item) => !ids.includes(item.id),
          );
        }
        return jsonResponse({ ok: true, dismissed: ids.length, dismissed_ids: ids });
      }
      if (url === '/api/requests/req_expired') {
        return jsonResponse({
          id: 'req_expired',
          source_kind: 'approval',
          title: '旧日定时提醒确认',
          subtitle: 'reminder · thread_main',
          status: 'expired',
          thread_id: 'thread_main',
          message_id: 'msg_2',
          expires_at: '2026-12-01T08:00:00.000Z',
          created_at: '2026-12-01T08:00:00.000Z',
          decided_at: null,
          questions: [],
          answers: null,
          approval: {
            id: 'apr_3',
            connector: 'reminder',
            destination: 'thread_main',
            use_case: 'daily_check',
            impact_summary: '旧日定时提醒确认',
            script_preview: null,
            scope: 'once',
            risk_tier: 'low',
            status: 'expired',
            expires_at: '2026-12-01T08:00:00.000Z',
            decided_at: null,
            consumed_at: null,
            granted_by_device_id: null,
          },
          proposal: null,
          run: { id: 'run_1', title: '整理今日笔记', status: 'completed' },
          thread: { id: 'thread_main', title: 'Ailora', kind: 'main' },
        });
      }
      if (url === '/api/routines')
        return jsonResponse({ built_in_sops: [], routines: fixtures.routines });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/goals/goal_1/detail') {
        return jsonResponse({
          goal: fixtures.goals[0],
          subgoals: [],
          routines: fixtures.routines,
          activity: [],
        });
      }
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url.startsWith('/api/search')) {
        return jsonResponse({
          claims: [],
          messages: [
            {
              id: 'msg_2',
              thread_id: 'thread_main',
              role: 'user',
              content_json: JSON.stringify({ text: '帮我记着周末买白毫银针。' }),
              created_at: '2026-12-12T08:00:00.000Z',
              snippet: '帮我记着周末买白毫银针。',
              thread_title: '主线',
            },
          ],
          library_items: [
            {
              id: 'lib_1',
              title: 'autumn-notes.md',
              artifact_kind: 'markdown',
              mime_type: 'text/markdown',
              bytes: 128,
              created_at: '2026-12-12T08:00:00.000Z',
              snippet: 'autumn-notes.md',
            },
          ],
          boards: [
            {
              id: 'board_1',
              slug: 'tea-notes',
              title: '茶单小看板',
              kind: 'html_app',
              updated_at: '2026-12-12T08:00:00.000Z',
              snippet: '茶席记录',
            },
          ],
          goals: [
            {
              id: 'goal_1',
              kind: 'goal',
              parent_id: null,
              title: '追踪新版发布时间',
              subtitle: '留意仓库 Release 页面与更新日志',
              status: 'active',
              updated_at: '2026-12-12T08:00:00.000Z',
              snippet: '追踪新版发布时间 · 留意仓库 Release 页面与更新日志',
            },
          ],
          workspace_files: [
            {
              path: '/notes/a.md',
              name: 'a.md',
              size: 10,
              modified_at: '2026-12-12T08:00:00.000Z',
              mime_type: 'text/markdown',
            },
          ],
        });
      }
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') return jsonResponse(fixtures.modelConfig);
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      if (url.startsWith('/api/fs/tree')) {
        return jsonResponse({
          root_label: 'workspace',
          path: '/',
          entries: [
            {
              name: 'notes',
              path: '/notes',
              kind: 'dir',
              size: 0,
              modified_at: '2026-12-12T08:00:00.000Z',
              mime_type: 'inode/directory',
            },
          ],
        });
      }
      if (url === '/api/pairing/invites' && method === 'POST') {
        return jsonResponse(
          {
            invite_id: 'inv_qr_1',
            one_time_secret: 'sec_qr_1',
            server_x25519_pub: 'pub_key',
            expires_at: '2026-12-12T09:00:00.000Z',
          },
          201,
        );
      }

      return jsonResponse({});
    });

    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<App />);

    // Wait for paired desk hydration & markdown literary bubble render
    await waitFor(() => {
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });

    // Zero banned jargon / old labels anywhere on the desk
    for (const forbidden of [
      'Ailora',
      '端侧语音',
      '书案目录',
      '开卷对照',
      '旁聊',
      '深专注',
      'Ailora 要做的事',
      '行迹记录',
      'Ailora 的家',
      '惦记',
      'Ailora 的请求',
      '本地加密保险箱（Vault）',
    ]) {
      expect(document.body.textContent).not.toContain(forbidden);
    }

    // Non-blocking choice slip keeps companion calm ('清和', never frozen in 'wait'); answering it dismisses the slip and persists resolveCard
    const topCaption = container.querySelector('.top-companion-caption') as HTMLElement;
    expect(topCaption.textContent).toBe('清和');
    expect(wsConnectSeqs.length).toBeGreaterThanOrEqual(1);
    expect(wsConnectSeqs[0]).toBe(1);
    fireEvent.click(screen.getByRole('radio', { name: '按年份归类' }));
    await waitFor(() => {
      expect(topCaption.textContent).toBe('清和');
      expect(resolvedCardCalls.some((c) => c.url.includes('msg_slip_choice/resolve'))).toBe(true);
    });
    const ribbon = container.querySelector('.bookmark-ribbon') as HTMLElement;
    expect(ribbon.dataset.open).toBe('false');

    // Click 1 on top-center companion -> unfolds Bookmark Ribbon
    const trigger = document.getElementById('topCompanionTrigger') as HTMLButtonElement;
    fireEvent.click(trigger);
    expect(ribbon.dataset.open).toBe('true');
    expect(ribbon.querySelectorAll('.ribbon-nav-indicator')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '关注' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '收藏' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '新建应用' })).toBeTruthy();

    // Outside pointer click folds ribbon cleanly, then Click 1 reopens it
    fireEvent.mouseDown(document.body);
    expect(ribbon.dataset.open).toBe('false');
    fireEvent.click(trigger);
    expect(ribbon.dataset.open).toBe('true');

    // Ribbon + idempotently seeds '我要创建一个应用关于 ' (twice -> still once)
    const composer = document.getElementById('ailoraComposer') as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('button', { name: '新建应用' }));
    fireEvent.click(screen.getByRole('button', { name: '新建应用' }));
    expect(composer.value).toBe('我要创建一个应用关于 ');

    // Clear composer then Click 2 on companion -> hides centered portrait & opens overlay Companion Panel
    fireEvent.change(composer, { target: { value: '' } });
    fireEvent.click(trigger);

    const topCluster = container.querySelector('.top-portrait-cluster') as HTMLElement;
    expect(topCluster.dataset.hidden).toBe('true');
    const panel = await waitFor(() => {
      const el = container.querySelector('.companion-panel') as HTMLElement | null;
      expect(el).toBeTruthy();
      expect(el?.dataset.open).toBe('true');
      return el as HTMLElement;
    });
    // Main dialogue column remains visible (panel never squeezes/replaces dialogue)
    expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();

    // ADR-0124 WS3: legacy .companion-edit-pen shortcut is removed (avatar edits go through conversation)
    expect(panel.querySelector('.companion-edit-pen')).toBeNull();
    expect(within(panel).queryByRole('button', { name: /请把虚拟形象改成/ })).toBeNull();
    expect(composer.value).toBe('');

    // Panel Tab 1 (足迹): shows 约定 and runs without '行迹记录'
    expect(within(panel).getByText('约定')).toBeTruthy();
    expect(within(panel).getByText('晨间案头问安')).toBeTruthy();
    fireEvent.click(within(panel).getByText('归档书单与茶记'));
    await waitFor(() => {
      expect(screen.getByText('整理今日笔记')).toBeTruthy();
      expect(document.querySelector('dialog[open]')).toBeTruthy();
    });
    // Close footprint detail dialog
    const openDialog = document.querySelector('dialog[open]') as HTMLDialogElement;
    fireEvent.click(within(openDialog).getByRole('button', { name: '收合' }));

    // Panel Tab 2 (请示): merged reminders + ledger; dismissing reminders never touches approvals
    fireEvent.click(within(panel).getByRole('tab', { name: '请示' }));
    expect(within(panel).queryByText('轻声提醒')).toBeNull();
    expect(within(panel).queryByText('稍后回顾')).toBeNull();
    const reminders = () => within(panel).getByTestId('companion-reminders');
    expect(within(reminders()).getByText('提醒')).toBeTruthy();
    expect(within(reminders()).getByText('归档已完成提醒')).toBeTruthy();
    expect(within(reminders()).queryByText('归档重复告警')).toBeNull();
    expect(within(reminders()).queryByText('外发本周书单邮件')).toBeNull();
    expect(within(reminders()).queryByText('等待你确认：外发本周书单邮件')).toBeNull();
    expect(within(reminders()).queryByText('同一请求的重复提醒')).toBeNull();
    expect(within(reminders()).getByText('稍后再读的资料')).toBeTruthy();
    const reminderRow = within(reminders())
      .getByText('归档已完成提醒')
      .closest('li') as HTMLElement;
    const dismissReminderBtn = within(reminderRow).getByRole('button', {
      name: '知道了：划掉提醒「归档已完成提醒」',
    });
    expect(dismissReminderBtn.className).toContain('reminder-dismiss-icon-btn');
    expect(dismissReminderBtn.querySelector('svg')).toBeTruthy();

    // Optimistic removal rolls back both on a failed request and on a protected no-op response.
    dismissMode = 'fail';
    fireEvent.click(dismissReminderBtn);
    await waitFor(() => expect(dismissAttentionBodies).toHaveLength(1));
    await waitFor(() => {
      const row = within(reminders()).getByText('归档已完成提醒').closest('li');
      expect(row?.getAttribute('data-leaving')).not.toBe('true');
    });
    dismissMode = 'empty';
    const noopRow = within(reminders()).getByText('归档已完成提醒').closest('li') as HTMLElement;
    fireEvent.click(
      within(noopRow).getByRole('button', {
        name: '知道了：划掉提醒「归档已完成提醒」',
      }),
    );
    await waitFor(() => expect(dismissAttentionBodies).toHaveLength(2));
    await waitFor(() => {
      const row = within(reminders()).getByText('归档已完成提醒').closest('li');
      expect(row?.getAttribute('data-leaving')).not.toBe('true');
    });

    const successRow = within(reminders()).getByText('归档已完成提醒').closest('li') as HTMLElement;
    fireEvent.click(
      within(successRow).getByRole('button', {
        name: '知道了：划掉提醒「归档已完成提醒」',
      }),
    );
    await waitFor(() => expect(dismissAttentionBodies).toHaveLength(3));
    expect(dismissAttentionBodies[2]).toEqual({ id: 'att_run_1' });
    await waitFor(() => expect(within(reminders()).queryByText('归档已完成提醒')).toBeNull());
    expect(within(reminders()).getByText('稍后再读的资料')).toBeTruthy();
    expect(within(panel).getByText('外发本周书单邮件')).toBeTruthy();

    // Mark-all rolls back when the server reports the rows as protected/no-op.
    dismissMode = 'empty';
    fireEvent.click(within(reminders()).getByRole('button', { name: '全部已读' }));
    await waitFor(() => expect(dismissAttentionBodies).toHaveLength(4));
    await waitFor(() => expect(within(reminders()).getByText('稍后再读的资料')).toBeTruthy());
    await waitFor(() =>
      expect(
        (within(reminders()).getByRole('button', { name: '全部已读' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    fireEvent.click(within(reminders()).getByRole('button', { name: '全部已读' }));
    await waitFor(() => {
      expect(dismissAttentionBodies).toHaveLength(5);
      expect(within(panel).queryByTestId('companion-reminders')).toBeNull();
    });
    expect(dismissAttentionBodies[4]).toEqual({ all: true });
    expect(within(panel).getByText('外发本周书单邮件')).toBeTruthy();
    expect(within(panel).getByText('待定')).toBeTruthy();
    expect(within(panel).getByText('已同意')).toBeTruthy();
    expect(within(panel).getByText('已过期')).toBeTruthy();
    const expiredBtn = within(panel)
      .getByText('旧日定时提醒确认')
      .closest('button') as HTMLButtonElement;
    expect(expiredBtn.disabled).toBe(false);
    fireEvent.click(expiredBtn);
    await waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeTruthy();
      expect(screen.getByText('仅这一次')).toBeTruthy();
      expect(screen.getByText('关联的事情')).toBeTruthy();
    });
    const requestDialog = document.querySelector('dialog[open]') as HTMLDialogElement;
    fireEvent.click(within(requestDialog).getByRole('button', { name: '收合' }));

    // Panel Tab 3 (性格): shows 自述 / 心性 / 记忆, parses _italic_, hides toolbar until Edit
    fireEvent.click(within(panel).getByRole('tab', { name: '性格' }));
    fireEvent.click(within(panel).getByText('自述'));
    await waitFor(() => {
      expect(screen.getByText(/关于这份手稿。它记着你替我取的称呼/)).toBeTruthy();
      const dialog = screen.getByRole('dialog', { name: '自述' });
      expect(dialog.querySelector('em')?.textContent).toBe('写给初见与久伴的我们');
    });
    const docDialog = screen.getByRole('dialog', { name: '自述' }) as HTMLDialogElement;
    expect(docDialog.querySelector('em')?.textContent).toBe('写给初见与久伴的我们');
    expect(within(docDialog).queryByRole('button', { name: '加粗' })).toBeNull();
    fireEvent.click(within(docDialog).getByRole('button', { name: '修改' }));
    expect(within(docDialog).getByRole('button', { name: '加粗' })).toBeTruthy();
    fireEvent.click(within(docDialog).getByRole('button', { name: '取消' }));
    fireEvent.click(within(docDialog).getByRole('button', { name: '收合' }));

    // Close Left Companion Panel so top companion & calm folded state return, then Click 1 reopens ribbon
    fireEvent.click(within(panel).getByRole('button', { name: '收合' }));
    expect(panel.dataset.open).toBe('false');
    expect(ribbon.dataset.open).toBe('false');
    fireEvent.click(trigger);
    expect(ribbon.dataset.open).toBe('true');

    // Dialogue button on ribbon opens Main + Branch popover with 1-click Start New Branch
    fireEvent.click(screen.getByRole('button', { name: '对话' }));
    expect(screen.getByText('主线')).toBeTruthy();
    expect(screen.getByText('读书随笔')).toBeTruthy();
    expect(screen.getByRole('button', { name: '开启新支线' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '开启新支线' }));
    await waitFor(() => {
      expect(fixtures.threads.some((t) => t.id === 'thread_new')).toBe(true);
    });
    // Deleting the active branch falls back directly to main without querying the deleted branch's messages
    fireEvent.click(screen.getByRole('button', { name: '对话' }));
    const delButtons = screen.getAllByRole('button', { name: '删除' });
    fireEvent.click(delButtons.at(-1)!);
    expect(screen.getByText('删掉一段对话，不会抹掉我记住的事')).toBeTruthy();
    const confirmDelBtns = screen.getAllByRole('button', { name: '删除' });
    fireEvent.click(confirmDelBtns.at(-1)!);
    await waitFor(() => {
      expect(fixtures.threads.some((t) => t.id === 'thread_new')).toBe(false);
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });
    expect(deletedThreadMessageRequests).toHaveLength(0);

    // Switch to Watch workspace -> clicking category seeds editable composer directly (no blocking modal/auto-send) -> toggle desktop Split-Dock mode
    fireEvent.click(screen.getByRole('button', { name: '关注' }));
    await waitFor(() => {
      expect(screen.getByText('追踪新版发布时间')).toBeTruthy();
      expect(screen.getByText('健康与作息')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '健康与作息' }));
    await waitFor(() => {
      const activeComposer = document.getElementById('ailoraComposer') as HTMLTextAreaElement;
      expect(activeComposer).toBeTruthy();
      expect(activeComposer.value).toBe('我想让你帮我关注「健康与作息」：');
      expect(document.querySelector('dialog[open]')).toBeNull();
    });
    const activeComposer = document.getElementById('ailoraComposer') as HTMLTextAreaElement;
    fireEvent.change(activeComposer, { target: { value: '' } });

    // Return to Watch via ribbon and test Split-Dock + narrow mobile auto-unsplit
    fireEvent.click(screen.getByRole('button', { name: '关注' }));
    await waitFor(() => {
      expect(screen.getByText('追踪新版发布时间')).toBeTruthy();
    });

    const deskWorkspace = container.querySelector('.desk-workspace') as HTMLElement;
    expect(deskWorkspace.dataset.split).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '并排对照' }));
    expect(deskWorkspace.dataset.split).toBe('true');
    // In split mode, draggable resizer is rendered and chat & watch are side by side
    expect(container.querySelector('.split-resizer')).toBeTruthy();
    expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    expect(screen.getByText('追踪新版发布时间')).toBeTruthy();

    // Narrow mobile viewport disables split mode completely
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    fireEvent(window, new Event('resize'));
    await waitFor(() => {
      expect(deskWorkspace.dataset.split).toBe('false');
    });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    fireEvent(window, new Event('resize'));

    // Verify bundled Noto Serif SC Variable token & elevated surface separation in light theme
    expect(document.documentElement.style.getPropertyValue('--ailora-font-serif')).toContain(
      '"Noto Serif SC Variable"',
    );
    expect(document.documentElement.style.getPropertyValue('--ailora-surface-elevated')).not.toBe(
      document.documentElement.style.getPropertyValue('--ailora-surface-canvas'),
    );

    // Open Device File Tree inside Collection, then switch directly to pinned app from ribbon
    fireEvent.click(screen.getByRole('button', { name: '收藏' }));
    await waitFor(() => {
      expect(screen.getByText('茶单小看板')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '管理收藏' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '设备文件' }));
    await waitFor(() => {
      expect(screen.getByText('notes')).toBeTruthy();
      expect(document.body.textContent).not.toContain('vault');
    });

    // Clicking pinned board in ribbon immediately exits DeviceFileTree into sandboxed iframe
    fireEvent.click(within(ribbon).getByRole('button', { name: '茶单小看板' }));
    const boardIframe = await waitFor(() => {
      const el = document.querySelector('iframe[sandbox="allow-scripts"]');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    expect(boardIframe.getAttribute('srcdoc')).toContain('Tea Journal Board');

    // Exit full-screen immersive app stage via pure circular Back button so top chrome returns
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '设置' })).toBeTruthy();
    });

    // Open Settings -> Appearance, Models (multi-profile + scenario assignment), Memory & Rhythm, Devices
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const settingsDlg = await waitFor(
      () => {
        const dlg = document.querySelector('dialog[open]');
        expect(dlg).toBeTruthy();
        return dlg as HTMLDialogElement;
      },
      { timeout: 5000 },
    );
    // ADR-0124 WS3: Appearance keeps 动态桌面肖像 & skin picker; show_receipt_entry moved to 分寸
    expect(within(settingsDlg).getAllByRole('switch').length).toBe(1);
    expect(within(settingsDlg).getByRole('switch', { name: '动态桌面肖像' })).toBeTruthy();
    expect(within(settingsDlg).getByText('形象画风')).toBeTruthy();
    expect(within(settingsDlg).queryByRole('switch', { name: '显示回复出处入口' })).toBeNull();
    fireEvent.click(within(settingsDlg).getByRole('button', { name: /宽大/ }));
    expect(document.documentElement.dataset.fontScale).toBe('large');
    fireEvent.click(within(settingsDlg).getByRole('button', { name: /舒展/ }));
    fireEvent.click(within(settingsDlg).getByRole('button', { name: /夜读/ }));
    expect(document.documentElement.style.getPropertyValue('--ailora-surface-elevated')).not.toBe(
      document.documentElement.style.getPropertyValue('--ailora-surface-canvas'),
    );
    fireEvent.click(within(settingsDlg).getByRole('button', { name: /棉纸/ }));

    fireEvent.click(within(settingsDlg).getByRole('tab', { name: '模型' }));
    await waitFor(() => {
      expect(within(settingsDlg).getByText('模型提供方与密钥')).toBeTruthy();
      expect(within(settingsDlg).getByRole('button', { name: /添加提供方/ })).toBeTruthy();
    });
    expect(settingsDlg.textContent).not.toMatch(/Vault|cred:\/\/|前缀缓存|换装和定妆/i);

    fireEvent.click(within(settingsDlg).getByRole('tab', { name: '分寸' }));
    expect(within(settingsDlg).queryByText('夜间静谧时段')).toBeNull();
    expect(within(settingsDlg).queryByText('免打扰时段')).toBeNull();
    expect(within(settingsDlg).queryByRole('switch', { name: '让 Ailora 慢慢熟悉你' })).toBeNull();
    expect(within(settingsDlg).queryByRole('switch', { name: '主动提醒' })).toBeNull();
    expect(within(settingsDlg).queryByRole('switch', { name: '主动联系' })).toBeNull();
    expect(
      (
        within(settingsDlg).getByRole('switch', { name: '显示回复出处入口' }) as HTMLElement
      ).getAttribute('aria-checked'),
    ).toBe('false');
    expect(within(settingsDlg).getByRole('switch', { name: '暂缓记下新的日常细节' })).toBeTruthy();

    fireEvent.click(within(settingsDlg).getByRole('tab', { name: '设备与备份' }));
    await waitFor(() => {
      expect(within(settingsDlg).getByText('已连接的设备（1）')).toBeTruthy();
      expect(within(settingsDlg).getByText('当前设备')).toBeTruthy();
      expect(within(settingsDlg).getByRole('button', { name: /配对一台新设备/ })).toBeTruthy();
    });
    fireEvent.click(within(settingsDlg).getByRole('button', { name: /配对一台新设备/ }));
    await waitFor(
      () => {
        const qrImg = within(settingsDlg).getByAltText('设备配对二维码') as HTMLImageElement;
        expect(qrImg.src.startsWith('data:image/')).toBe(true);
      },
      { timeout: 5000 },
    );
    const pairingLink = within(settingsDlg).getByLabelText('配对链接') as HTMLInputElement;
    expect(pairingLink.value).toContain('#pair=inv_qr_1');
    expect(pairingLink.value).toContain('&secret=sec_qr_1');
    fireEvent.click(within(settingsDlg).getByRole('button', { name: '查看配对编号与口令' }));
    expect(within(settingsDlg).getByText('配对编号')).toBeTruthy();
    expect(within(settingsDlg).getByText('一次性口令')).toBeTruthy();

    // Desktop shortcuts: Cmd/Ctrl+K opens unified Search, Ctrl+Shift+P opens quick files,
    // editable targets ignore shortcuts, and Cmd/Ctrl+, opens Settings.
    fireEvent.click(within(settingsDlg).getByRole('button', { name: '收合' }));
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const searchDlg = await waitFor(() => {
      const el = document.querySelector('dialog[aria-label="翻找"][open]');
      expect(el).toBeTruthy();
      return el as HTMLDialogElement;
    });
    expect(within(searchDlg).getByText('在记忆、旧信与收藏里翻找…')).toBeTruthy();
    fireEvent.change(within(searchDlg).getByRole('textbox', { name: '翻找' }), {
      target: { value: '星河' },
    });
    fireEvent.click(within(searchDlg).getByRole('button', { name: '翻找' }));
    await waitFor(() => {
      expect(within(searchDlg).getByText('茶单小看板')).toBeTruthy();
      expect(within(searchDlg).getByText('追踪新版发布时间')).toBeTruthy();
      expect(within(searchDlg).getByText('/notes/a.md')).toBeTruthy();
    });
    fireEvent.click(within(searchDlg).getByText('茶单小看板'));
    await waitFor(() => {
      expect(document.querySelector('dialog[aria-label="翻找"][open]')).toBeNull();
      const iframe = document.querySelector(
        'iframe[sandbox="allow-scripts"]',
      ) as HTMLIFrameElement | null;
      expect(iframe?.getAttribute('srcdoc')).toContain('Tea Journal Board');
    });
    fireEvent.keyDown(window, { key: 'p', ctrlKey: true, shiftKey: true });
    await waitFor(() => {
      expect(screen.getByText('notes')).toBeTruthy();
    });
    const editable = document.createElement('input');
    document.body.appendChild(editable);
    editable.focus();
    fireEvent.keyDown(editable, { key: 'k', ctrlKey: true });
    expect(document.querySelector('dialog[aria-label="翻找"][open]')).toBeNull();
    editable.remove();
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    await waitFor(() => {
      expect(document.querySelector('dialog.ailora-dialog-settings[open]')).toBeTruthy();
    });
  }, 20_000);

  it('maps settings search terms for voice, receipt, model pricing, authorizations, and backup accurately', () => {
    expect(filterSettingsTabs('语音', 'zh-CN').matchedTabs.has('memory')).toBe(true);
    expect(filterSettingsTabs('出处', 'zh-CN').matchedTabs.has('memory')).toBe(true);
    expect(filterSettingsTabs('子智能体', 'zh-CN').matchedTabs.has('models')).toBe(true);
    expect(filterSettingsTabs('自动放行', 'zh-CN').matchedTabs.size).toBe(0);
    expect(filterSettingsTabs('auto approve', 'en-US').matchedTabs.size).toBe(0);
    expect(filterSettingsTabs('计费', 'zh-CN').matchedTabs.has('models')).toBe(true);
    expect(filterSettingsTabs('托付', 'zh-CN').matchedTabs.has('security')).toBe(true);
    expect(filterSettingsTabs('保留模型', 'zh-CN').matchedTabs.has('devices')).toBe(true);
    expect(filterSettingsTabs('handover', 'en-US').matchedTabs.has('security')).toBe(true);
    expect(filterSettingsTabs('插件', 'zh-CN').matchedTabs.has('plugins')).toBe(true);
    expect(filterSettingsTabs('mcp', 'en-US').matchedTabs.has('plugins')).toBe(true);
  });

  it('guides Day-0 unpaired visitors through companion naming into quick model setup', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/auth/session') return jsonResponse({ paired: false, can_bootstrap: true });
      if (url === '/api/pairing/invites' && method === 'POST') {
        return jsonResponse(
          {
            invite_id: 'inv_boot',
            one_time_secret: 'sec_boot',
            server_x25519_pub: 'pub',
            expires_at: '2026-12-12T09:00:00.000Z',
          },
          201,
        );
      }
      if (url === '/api/pairing/redeem' && method === 'POST') {
        return jsonResponse({ device_id: 'dev_boot', sas_code: '123456', auth_mode: 'cookie' });
      }
      if (url === '/api/character' && method === 'PATCH') {
        return jsonResponse({
          character: {
            display_name: '晚晴',
            avatar: { kind: 'preset', preset_id: 'companion', video_companion_enabled: true },
          },
          style_note: '',
        });
      }
      if (url === '/api/threads?include_archived=1') return jsonResponse({ items: [] });
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 0 });
      return jsonResponse({ items: [], routines: [], built_in_sops: [] });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    const nameInput = await waitFor(() => screen.getByDisplayValue('Ailora') as HTMLInputElement);
    fireEvent.change(nameInput, { target: { value: '晚晴' } });
    fireEvent.click(screen.getByRole('button', { name: '开始同桌' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'DeepSeek' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '稍后再配，先看看' })).toBeTruthy();
    });
  });

  it('lets onboarding finish model setup by pasting a single key and auto-detecting its provider', async () => {
    const onBootstrapComplete = vi.fn(async () => true);
    const onQuickModelSetup = vi.fn(async () => undefined);
    const { container } = render(
      <OnboardingHero
        locale="zh-CN"
        canBootstrap
        errorText={null}
        onBootstrapComplete={onBootstrapComplete}
        onRedeemInvite={async () => false}
        onQuickModelSetup={onQuickModelSetup}
        onEnterDeskAfterModel={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '开始同桌' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Claude' })).toBeTruthy());
    const keyInput = container.querySelector(
      'input[name="ailora-onboarding-api-key"]',
    ) as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: 'sk-ant-demo-key' } });
    expect(screen.getByRole('button', { name: 'Claude' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.queryByText('模型名称')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更多设置（模型与接口）' }));
    expect(screen.getByText('模型名称')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '自定义提供商' }));
    expect(screen.queryByRole('button', { name: '更多设置（模型与接口）' })).toBeNull();
    expect(screen.getByText('模型名称')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Claude' }));
    fireEvent.click(screen.getByRole('button', { name: '填好了，走进桌前' }));
    await waitFor(() =>
      expect(onQuickModelSetup).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'anthropic',
          model_id: 'claude-sonnet-5-5',
          api_key: 'sk-ant-demo-key',
        }),
      ),
    );
  });

  it('prefills a pairing link into the new-device HERO and redeems without manual entry', async () => {
    window.history.replaceState({}, '', '/?pair=inv_link_1&secret=sec_link_1');
    const redeemBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/auth/session') {
        return jsonResponse({ paired: false, can_bootstrap: false });
      }
      if (url === '/api/pairing/redeem' && method === 'POST') {
        redeemBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ device_id: 'dev_new', sas_code: '654321', auth_mode: 'cookie' });
      }
      if (url === '/api/settings') {
        return jsonResponse({
          user_state: {
            timezone: 'Asia/Shanghai',
            locale: 'zh-CN',
            memory_paused: 0,
          },
          theme_id: 'cotton-paper',
          runtime: {},
          ui_prefs: {
            font_scale: 'comfortable',
            motion_intensity: 'full',
            quiet_hours_enabled: true,
            quiet_hours_start: '00:00',
            quiet_hours_end: '00:00',
            proactive_reminders_enabled: true,
            max_proactive_per_day: 3,
            heartbeat_enabled: true,
            heartbeat_checks_per_day: 3,
            auto_approve_personality_edits: true,
          },
        });
      }
      if (url === '/api/character') {
        return jsonResponse({
          character: {
            display_name: 'Ailora',
            avatar: { kind: 'preset', preset_id: 'companion' },
          },
          style_note: '',
        });
      }
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: [] });
      if (url === '/api/runs' || url === '/api/requests' || url === '/api/goals') {
        return jsonResponse({ items: [] });
      }
      if (url === '/api/boards' || url === '/api/library') return jsonResponse({ items: [] });
      if (url === '/api/identity/files') return jsonResponse({ items: [] });
      if (url === '/api/devices') return jsonResponse({ items: [] });
      if (url === '/api/routines') {
        return jsonResponse({ items: [], routines: [], built_in_sops: [] });
      }
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 0 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      render(<App />);
      await waitFor(() => {
        expect(screen.getByText('已从链接读取配对编号与口令')).toBeTruthy();
      });
      const confirmBtn = screen.getByRole('button', { name: '确认接入' }) as HTMLButtonElement;
      expect(confirmBtn.disabled).toBe(false);
      fireEvent.click(confirmBtn);
      await waitFor(() => {
        expect(redeemBodies).toHaveLength(1);
      });
      expect(redeemBodies[0]).toMatchObject({
        invite_id: 'inv_link_1',
        one_time_secret: 'sec_link_1',
      });
      expect(window.location.search).toBe('');
    } finally {
      window.history.replaceState({}, '', '/');
    }
  });

  it('exposes sandboxed BoardBridge storage + localStorage shim and persists KV actions without reloading iframe', async () => {
    const htmlDoc = buildSandboxedBoardDocument(
      'board_1',
      '茶单小看板',
      '<div>Interactive Checklist</div>',
      'cotton-paper',
      { streak: 2, unsafe: '</script><script>alert(1)</script>' },
    );
    expect(htmlDoc).toContain('window.ailoraStorage');
    expect(htmlDoc).toContain('window.ailoraBoard');
    expect(htmlDoc).toContain('ailora-board-v1');
    expect(htmlDoc).toContain("'Noto Serif SC Variable'");
    expect(htmlDoc).toContain("'Noto Sans SC Variable'");
    expect(htmlDoc).toContain('\\u003c/script>');
    expect(htmlDoc).not.toContain('</script><script>alert(1)');

    const fixtures = makeDefaultApiFixtures();
    const patchBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url.includes('/messages') && method === 'GET') {
        const tid = url.split('/threads/')[1]?.split('/')[0] ?? 'thread_main';
        return jsonResponse({ items: fixtures.messagesByThread[tid] ?? [], next_cursor: null });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/routines')
        return jsonResponse({ built_in_sops: [], routines: fixtures.routines });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/boards/board_1' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchBodies.push(body);
        const curBoard = fixtures.boards[0]!;
        const cfg = JSON.parse(curBoard.config_json) as Record<string, unknown>;
        const prevState = (cfg.state as Record<string, unknown> | undefined) ?? {};
        const nextState: Record<string, unknown> = body.state_replace ? {} : { ...prevState };
        if (body.state && typeof body.state === 'object') {
          Object.assign(nextState, body.state as Record<string, unknown>);
        }
        if (Array.isArray(body.delete_keys)) {
          for (const k of body.delete_keys) {
            delete nextState[String(k)];
          }
        }
        curBoard.config_json = JSON.stringify({ ...cfg, state: nextState });
        curBoard.updated_at = `2026-12-12T08:00:${String(patchBodies.length).padStart(2, '0')}.000Z`;
        return jsonResponse(curBoard);
      }
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') return jsonResponse(fixtures.modelConfig);
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });

    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });

    // Unfold ribbon and open pinned board_1
    fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
    const ribbon = container.querySelector('.bookmark-ribbon') as HTMLElement;
    fireEvent.click(within(ribbon).getByRole('button', { name: '茶单小看板' }));

    const boardIframe = await waitFor(() => {
      const el = document.querySelector('iframe[sandbox="allow-scripts"]');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    const initialSrcDoc = boardIframe.getAttribute('srcdoc');
    expect(initialSrcDoc).toContain('Tea Journal Board');
    expect(initialSrcDoc).not.toContain('report_height');
    expect(initialSrcDoc).not.toContain('ResizeObserver');
    expect(initialSrcDoc).not.toContain('freezeViewportCoupledBoxes');
    expect(initialSrcDoc).not.toContain('--ailora-vh');
    expect(initialSrcDoc).not.toContain('height: auto !important');

    const dispatchBoardEnvelope = (
      action: string,
      payload: Record<string, unknown>,
      reqId: string,
    ) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: boardIframe.contentWindow,
          data: {
            channel: 'ailora-board-v1',
            board_id: 'board_1',
            action,
            request_id: reqId,
            payload,
          },
        }),
      );
    };

    // The iframe keeps its container-driven real viewport: no dynamic inline height,
    // no data-auto-height marker, and the retired report_height envelope is ignored.
    expect(boardIframe.style.height).toBe('');
    expect(boardIframe.dataset['autoHeight']).toBeUndefined();
    dispatchBoardEnvelope('report_height', { height: 1840 }, 'req_height_ignored');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(boardIframe.style.height).toBe('');
    expect(boardIframe.dataset['autoHeight']).toBeUndefined();

    dispatchBoardEnvelope('kv_set', { key: 'daily_check', value: 'done' }, 'req_kv_1');
    await waitFor(() => {
      expect(patchBodies.length).toBe(1);
    });
    expect(patchBodies[0]).toEqual({ state: { daily_check: 'done' } });
    // Crucial: iframe srcdoc MUST NOT change on live KV writes (zero iframe flash/reload)
    expect(boardIframe.getAttribute('srcdoc')).toBe(initialSrcDoc);

    dispatchBoardEnvelope('kv_delete', { key: 'count' }, 'req_kv_2');
    await waitFor(() => {
      expect(patchBodies.length).toBe(2);
    });
    expect(patchBodies[1]).toEqual({ delete_keys: ['count'] });
    expect(boardIframe.getAttribute('srcdoc')).toBe(initialSrcDoc);

    // Close board via Back button -> reopen -> new srcDoc rehydrates latest persisted KV state
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await waitFor(() => {
      expect(document.querySelector('iframe[sandbox="allow-scripts"]')).toBeNull();
      expect(document.querySelector('.bookmark-ribbon')).toBeTruthy();
    });
    const reopenedRibbon = document.querySelector('.bookmark-ribbon') as HTMLElement;
    fireEvent.click(within(reopenedRibbon).getByRole('button', { name: '茶单小看板' }));
    const reopenedIframe = await waitFor(() => {
      const el = document.querySelector('iframe[sandbox="allow-scripts"]');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    expect(reopenedIframe.getAttribute('srcdoc')).toContain('daily_check');
  });

  it('renders 7-tab SettingsDialog without Timezone UI and shows Security, Usage, Plugins, and Reset flows', async () => {
    const fixtures = makeDefaultApiFixtures();
    fixtures.messagesByThread.thread_main?.push({
      id: 'msg_routine_setup',
      thread_id: 'thread_main',
      role: 'card',
      content_json: JSON.stringify({
        id: 'msg_routine_setup',
        card_id: 'crd_routine_setup',
        kind: 'routine_setup',
        title: '每日晨间简报',
        prompt: '按「每天 08:00」自动办理「每日晨间简报」吗？',
        status: 'pending',
        expires_at: '2099-01-01T00:00:00.000Z',
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-12T08:00:00.000Z',
    });
    const routineSetupBodies: Array<Record<string, unknown>> = [];
    const settingsPatchBodies: Array<Record<string, unknown>> = [];
    let failReceiptPatch = true;
    let failMotionPatch = true;
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.startsWith('/api/routines/setup/') && method === 'POST') {
        routineSetupBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({ ok: true, decision: 'allow_auto', routine_id: 'rt_new' });
      }
      if (url === '/api/authorizations') {
        return jsonResponse({
          items: [
            {
              id: 'ag_1',
              kind: 'read_source',
              title_zh: '只读 · example.com',
              title_en: 'Read-only · example.com',
              detail_zh: '只读取这些来源：example.com',
              detail_en: 'Only reads these sources: example.com',
              scope: { connector: 'http', destinations: ['example.com'] },
              constraints: {},
              expires_at: '2099-01-01T00:00:00.000Z',
              max_actions: 200,
              used_count: 2,
              remaining_actions: 198,
              routine_id: 'rt_1',
              task_id: null,
              run_id: null,
              created_at: '2026-12-12T08:00:00.000Z',
              last_used_at: null,
            },
          ],
          recent_activity: [
            {
              id: 'act_1',
              event_kind: 'auto',
              summary_zh: '自己读取了 example.com',
              summary_en: 'Read example.com on its own',
              created_at: '2026-12-12T08:05:00.000Z',
            },
          ],
        });
      }
      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') {
        if (method === 'PATCH') {
          const patch = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          settingsPatchBodies.push(patch);
          if (patch.show_receipt_entry !== undefined && failReceiptPatch) {
            return jsonResponse(
              { error: { code: 'ERR_TEST_PATCH_FAIL', message: 'save failed' } },
              500,
            );
          }
          if (patch.motion_intensity !== undefined && failMotionPatch) {
            return jsonResponse(
              { error: { code: 'ERR_TEST_PATCH_FAIL', message: 'save failed' } },
              500,
            );
          }
          fixtures.settings.ui_prefs = { ...fixtures.settings.ui_prefs, ...patch } as never;
          return jsonResponse({ ok: true, ui_prefs: fixtures.settings.ui_prefs });
        }
        return jsonResponse(fixtures.settings);
      }
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url.includes('/messages')) {
        return jsonResponse({
          items: fixtures.messagesByThread.thread_main ?? [],
          next_cursor: null,
          active_stream: null,
        });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/routines')
        return jsonResponse({ built_in_sops: [], routines: fixtures.routines });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') return jsonResponse(fixtures.modelConfig);
      if (url === '/api/vault/credentials') {
        return jsonResponse({
          vault_unlocked: true,
          items: [{ handle: 'cred://custom', alias: 'custom', kind: 'model' }],
        });
      }
      if (url === '/api/approval-policy') {
        return jsonResponse({
          web_fetch: 'auto',
          external_message: 'always_ask',
          payment_and_delete: 'always_once',
        });
      }
      if (url === '/api/approvals') return jsonResponse({ items: [] });
      if (url.startsWith('/api/usage/summary')) {
        return jsonResponse({
          range: '30d',
          items: [],
          totals: {
            calls: 4,
            input_tokens: 1200,
            output_tokens: 480,
            cache_read_tokens: 600,
            cache_hit_rate: 0.5,
            cost_usd: 0.0123,
            priced_tokens: 1200,
            unpriced_tokens: 480,
            unpriced_calls: 1,
            pricing_catalog_updated_at: '2026-12-15',
          },
          by_plane: [
            {
              plane: 'interaction',
              calls: 4,
              input_tokens: 1200,
              output_tokens: 480,
              cache_read_tokens: 600,
              cost_usd: 0.0123,
            },
          ],
          by_layer: [
            {
              layer: 'main',
              calls: 4,
              input_tokens: 1200,
              output_tokens: 480,
              cache_read_tokens: 600,
              thinking_tokens: 0,
              cost_usd: 0.0123,
            },
          ],
          daily: [
            {
              date: '2026-12-13',
              calls: 4,
              input_tokens: 1200,
              output_tokens: 480,
              cache_read_tokens: 600,
              cost_usd: 0.0123,
            },
          ],
          by_model: [
            {
              plane: 'capabilities',
              provider: 'acme',
              model: 'mystery-model-9',
              calls: 1,
              inputTokens: 480,
              outputTokens: 0,
              cacheReadTokens: 0,
              costUsd: 0,
              priced: false,
              pricingStatus: 'unknown',
            },
          ],
        });
      }
      if (url === '/api/settings/catalog') {
        return jsonResponse({
          version: 2,
          revision: 1,
          templates: [
            {
              id: 'openai',
              displayName: 'OpenAI',
              provider: 'openai',
              group: 'official',
              defaultProtocol: 'openai_responses',
              baseUrl: 'https://api.openai.com/v1',
              defaultModels: ['gpt-6-astra', 'gpt-4o'],
            },
          ],
          models: [],
        });
      }
      if (url === '/api/personal-vault') {
        return jsonResponse({
          vault_unlocked: true,
          items: [
            {
              id: 'pvi_1',
              name: 'My GitHub Account',
              site_url: 'https://github.com',
              username: 'tester',
              credential_handle: 'cred://pvault_123456',
              notes: 'Work account',
              created_at: '2026-12-13T00:00:00Z',
              updated_at: '2026-12-13T00:00:00Z',
            },
          ],
        });
      }
      if (url === '/api/backup/preview') {
        return jsonResponse({
          total_estimated_bytes: 12288,
          note: 'Encrypted secrets excluded cleanly.',
          scopes: [
            { scope: 'conversations', count: 12, estimated_bytes: 4096 },
            { scope: 'memories', count: 5, estimated_bytes: 2048 },
            { scope: 'library_files', count: 2, estimated_bytes: 4096 },
            { scope: 'boards_apps', count: 1, estimated_bytes: 1024 },
            { scope: 'routines', count: 1, estimated_bytes: 512 },
            { scope: 'settings', count: 4, estimated_bytes: 512 },
          ],
        });
      }
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });
    // Flex flow list ensures zero overlap for <=200 bubbles
    expect(document.querySelector('.chat-flow-list')).toBeTruthy();

    // Creation-time routine authorization slip asks before scheduling automatic runs.
    const allowRoutineButton = await waitFor(() =>
      screen.getByRole('button', { name: '允许并创建' }),
    );
    expect(screen.getByRole('button', { name: '只创建，每次先问我' })).toBeTruthy();
    fireEvent.click(allowRoutineButton);
    await waitFor(() => {
      expect(routineSetupBodies).toHaveLength(1);
      expect(routineSetupBodies[0]).toMatchObject({ decision: 'allow_auto' });
    });

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const dlg = await waitFor(() => {
      const el = document.querySelector('dialog.ailora-dialog-settings') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(dlg);
    });
    expect(dlg.className).toContain('ailora-dialog-settings');
    expect(within(dlg).queryByText('所在时区')).toBeNull();
    expect(dlg.querySelectorAll('.settings-tab-indicator')).toHaveLength(1);

    // Appearance previews reflect real paper palettes instead of black blocks.
    const themePreviews = dlg.querySelectorAll('.settings-theme-preview');
    expect(themePreviews.length).toBe(5);
    const previewBackgrounds = new Set(
      [...themePreviews].map((el) => (el as HTMLElement).style.background),
    );
    expect(previewBackgrounds.size).toBeGreaterThanOrEqual(4);
    for (const bg of previewBackgrounds) {
      expect(bg).not.toMatch(/rgb\(0,\s*0,\s*0\)|#000/);
    }
    // Global five-level text scale lives in Appearance and persists via ui_prefs.
    const fontGroup = within(dlg).getByRole('group', { name: '界面与阅读字号' });
    expect(within(fontGroup).getAllByRole('button')).toHaveLength(5);
    expect(dlg.querySelector('.settings-font-sample')).toBeTruthy();
    fireEvent.click(within(fontGroup).getByRole('button', { name: '特大' }));
    await waitFor(() => {
      expect(settingsPatchBodies.some((p) => p.font_scale === 'xlarge')).toBe(true);
    });
    expect(document.documentElement.dataset.fontScale).toBe('xlarge');

    // Motion intensity defaults to full, rolls back on failed save, and persists full/soft/off.
    const motionGroup = within(dlg).getByRole('group', { name: '动效强度' });
    expect(within(motionGroup).getAllByRole('button')).toHaveLength(3);
    const motionButton = (name: string) => within(motionGroup).getByRole('button', { name });
    expect(motionButton('饱满').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(motionButton('柔和'));
    await waitFor(() => {
      expect(settingsPatchBodies.some((p) => p.motion_intensity === 'soft')).toBe(true);
    });
    await waitFor(() => {
      expect(motionButton('饱满').getAttribute('aria-pressed')).toBe('true');
    });
    expect(document.documentElement.dataset.motion).toBe('full');
    failMotionPatch = false;
    fireEvent.click(motionButton('柔和'));
    await waitFor(() => {
      expect(document.documentElement.dataset.motion).toBe('soft');
      expect((motionButton('关闭') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(motionButton('柔和').getAttribute('aria-pressed')).toBe('true');
    expect(window.localStorage.getItem('ailora_motion_intensity')).toBe('soft');
    fireEvent.click(motionButton('关闭'));
    await waitFor(() => {
      expect(document.documentElement.dataset.motion).toBe('off');
      expect(motionButton('关闭').getAttribute('aria-pressed')).toBe('true');
      expect((motionButton('饱满') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(settingsPatchBodies.some((p) => p.motion_intensity === 'off')).toBe(true);
    fireEvent.click(motionButton('饱满'));
    await waitFor(() => {
      expect(document.documentElement.dataset.motion).toBe('full');
      expect(motionButton('饱满').getAttribute('aria-pressed')).toBe('true');
    });
    try {
      window.localStorage.removeItem('ailora_motion_intensity');
    } catch {
      // ignore
    }
    // Appearance preserves 动态桌面肖像 & skin picker; receipt switch moved to 分寸.
    expect(screen.queryAllByRole('button', { name: '出处' })).toHaveLength(0);
    expect(within(dlg).getByRole('switch', { name: '动态桌面肖像' })).toBeTruthy();
    expect(within(dlg).getByText('形象画风')).toBeTruthy();
    expect(within(dlg).queryByRole('switch', { name: '显示回复出处入口' })).toBeNull();
    // Selected tab icon uses accent seal tone, never a black fill block.
    const activeTab = within(dlg).getByRole('tab', { selected: true });
    expect(activeTab.className).not.toContain('accent-ink');
    expect(dlg.querySelectorAll('select')).toHaveLength(0);
    expect(dlg.querySelectorAll('input[type="checkbox"]:not([aria-hidden="true"])')).toHaveLength(
      0,
    );
    expect(dlg.querySelectorAll('input[type="number"]')).toHaveLength(0);

    // Settings keyword search filters sidebar tabs
    const searchInput = within(dlg).getByRole('searchbox', { name: '搜索设置项' });
    fireEvent.change(searchInput, { target: { value: 'zip' } });
    expect(within(dlg).getAllByRole('tab')).toHaveLength(1);
    fireEvent.change(searchInput, { target: { value: 'zzzz-no-such-setting' } });
    expect(within(dlg).queryAllByRole('tab')).toHaveLength(0);
    expect(within(dlg).getByRole('status').textContent).toContain('没有匹配的设置项');
    expect(dlg.querySelector('.settings-pane-title')?.textContent).toBe('没有匹配的设置项');
    expect(dlg.querySelector('.settings-empty-search')).toBeNull();
    fireEvent.change(searchInput, { target: { value: '' } });

    // Models v2 (ADR-0124 WS3): 2-tier Main + Subagents (Follow Main + collapsed per-template Disclosure)
    fireEvent.click(within(dlg).getByRole('tab', { name: '模型' }));
    await waitFor(() => {
      expect(within(dlg).getByText('模型提供方与密钥')).toBeTruthy();
      expect(within(dlg).getByText(/已加密保存（不可查看明文）/)).toBeTruthy();
    });
    expect(within(dlg).queryByText(/前缀缓存/)).toBeNull();
    expect(within(dlg).queryByText(/换装和定妆/)).toBeNull();
    expect(within(dlg).queryByText(/深度思索/)).toBeNull();
    expect(within(dlg).queryByRole('button', { name: '保存模型配置' })).toBeNull();
    expect(within(dlg).queryByText(/高级分工/)).toBeNull();
    expect(within(dlg).getByText('主智能体')).toBeTruthy();
    expect(within(dlg).getByText('子智能体')).toBeTruthy();
    expect(within(dlg).queryByText('轻快与后台')).toBeNull();
    expect(within(dlg).queryByText('日常与主谈')).toBeNull();
    const tplDisclosure = within(dlg).getByTestId('subagent-template-overrides-trigger');
    expect(tplDisclosure.getAttribute('aria-expanded')).toBe('false');
    // Saved key is sealed cleanly without plaintext eye icon
    expect(within(dlg).queryByRole('button', { name: /显示密钥/ })).toBeNull();

    fireEvent.click(within(dlg).getByRole('button', { name: '添加提供方' }));
    expect(within(dlg).getByText('添加自定义提供商')).toBeTruthy();
    expect(within(dlg).getByText('官方直连')).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: '关闭' }));

    // Memory & Rhythm (ADR-0124 WS3): zero DND UI, zero retired switches; hosts memoryPause + show_receipt_entry + VoiceInputCard + context gauge
    fireEvent.click(within(dlg).getByRole('tab', { name: '分寸' }));
    expect(within(dlg).queryByText('夜间静谧时段')).toBeNull();
    expect(within(dlg).queryByText('免打扰时段')).toBeNull();
    expect(within(dlg).queryByText('每日主动提醒')).toBeNull();
    expect(within(dlg).queryByText('低频巡视')).toBeNull();
    expect(dlg.querySelectorAll('input[type="time"]')).toHaveLength(0);
    expect(within(dlg).queryByLabelText('每日最多主动提醒次数')).toBeNull();
    expect(within(dlg).queryByLabelText('每日低频巡视次数')).toBeNull();
    expect(within(dlg).queryByText('现在轻整理')).toBeNull();
    expect(within(dlg).queryByText('轻整理记忆与文稿')).toBeNull();
    expect(within(dlg).queryByRole('switch', { name: '让 Ailora 慢慢熟悉你' })).toBeNull();
    expect(within(dlg).queryByRole('switch', { name: '主动提醒' })).toBeNull();
    expect(within(dlg).queryByRole('switch', { name: '主动联系' })).toBeNull();
    expect(within(dlg).getByRole('switch', { name: '暂缓记下新的日常细节' })).toBeTruthy();
    // Receipt entry moved to 分寸; defaults off; failed saves roll back and a later save restores it.
    const receiptSwitch = within(dlg).getByRole('switch', { name: '显示回复出处入口' });
    expect(receiptSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(receiptSwitch);
    await waitFor(() => {
      expect(settingsPatchBodies.some((p) => p.show_receipt_entry === true)).toBe(true);
    });
    await waitFor(() => {
      expect(receiptSwitch.getAttribute('aria-checked')).toBe('false');
    });
    expect(screen.queryAllByRole('button', { name: '出处' })).toHaveLength(0);
    failReceiptPatch = false;
    fireEvent.click(receiptSwitch);
    await waitFor(() => {
      expect(receiptSwitch.getAttribute('aria-checked')).toBe('true');
    });
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: '出处' }).length).toBeGreaterThanOrEqual(1);
    });
    expect(
      settingsPatchBodies.some((p) => 'quiet_hours_start' in p || 'max_proactive_per_day' in p),
    ).toBe(false);

    // The old local auto-approve switch is removed; no preference request is sent.
    expect(within(dlg).queryByRole('switch', { name: '自动放行本地确认' })).toBeNull();
    expect(settingsPatchBodies.some((p) => 'auto_approve_local_checkpoints' in p)).toBe(false);

    // Security & isolated Safe Storage list + sub-view (never shows cred://custom model key or retired 自动读网页)
    fireEvent.click(within(dlg).getByRole('tab', { name: '权限与凭据' }));
    await waitFor(() => {
      expect(within(dlg).getByText('安全存储')).toBeTruthy();
      expect(within(dlg).getByText('My GitHub Account')).toBeTruthy();
      expect(within(dlg).getByText('Ailora 自己会做的事')).toBeTruthy();
      expect(within(dlg).getByText(/只读 · example\.com/)).toBeTruthy();
      expect(within(dlg).getAllByText(/已用 2\/200 次 · 剩余 198 次/).length).toBeGreaterThan(0);
      expect(within(dlg).queryByRole('switch', { name: '自动读网页' })).toBeNull();
      // ADR-0110: Settings strictly shows standing grants, not duplicated recent activity logs.
      expect(within(dlg).queryByText('最近自己做过的事')).toBeNull();
      expect(within(dlg).queryByText('长期放行')).toBeNull();
      expect(within(dlg).queryByText('已记住的放行')).toBeNull();
    });
    expect(within(dlg).queryByText('隔离运行')).toBeNull();
    expect(within(dlg).queryByText('cred://custom')).toBeNull();
    fireEvent.click(within(dlg).getByRole('button', { name: '添加' }));
    expect(within(dlg).getByText('返回安全存储')).toBeTruthy();
    const siteInput = within(dlg).getByLabelText('网站地址');
    fireEvent.change(siteInput, { target: { value: 'https://*.example.com' } });
    expect(siteInput.getAttribute('aria-invalid')).toBe('true');
    expect(within(dlg).getByRole('alert').textContent).toContain('不支持通配符');
    fireEvent.change(siteInput, { target: { value: 'https://Exa mple.com/login' } });
    expect(siteInput.getAttribute('aria-invalid')).toBe('true');
    expect(within(dlg).getByRole('alert').textContent).toContain('有效的 http(s) 网址');
    fireEvent.change(siteInput, { target: { value: 'https://Example.com/login' } });
    expect(siteInput.getAttribute('aria-invalid')).toBeNull();
    expect(within(dlg).getByText('仅匹配完全相同的 https://example.com')).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: '返回安全存储' }));

    // Usage SVG trend chart + 5-layer bars
    fireEvent.click(within(dlg).getByRole('tab', { name: '用量' }));
    await waitFor(
      () => {
        expect(within(dlg).getByText('50%')).toBeTruthy();
        expect(within(dlg).getByText('主对话')).toBeTruthy();
        const usageChart = dlg.querySelector(
          '.usage-recharts-wrap[role="img"][data-metric-mode="tokens"]',
        );
        expect(usageChart).toBeTruthy();
        expect(usageChart?.getAttribute('aria-label')).toContain('每日');
        expect(within(dlg).getByRole('button', { name: '查看数据表' })).toBeTruthy();
        expect(
          within(dlg).getByRole('button', { name: '缓存命中' }).getAttribute('aria-pressed'),
        ).toBe('false');
        expect(within(dlg).getByText('未收录价格')).toBeTruthy();
        expect(within(dlg).getByText(/1 次调用未收录价格/)).toBeTruthy();
      },
      { timeout: 8000 },
    );
    // Usage range uses themed segmented buttons, not native controls.
    const rangeButton = within(dlg).getByRole('button', { name: /近 30 天/ });
    expect(rangeButton.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(dlg).getByRole('button', { name: '近 7 天' }));
    await waitFor(() => {
      expect(
        within(dlg).getByRole('button', { name: '近 7 天' }).getAttribute('aria-pressed'),
      ).toBe('true');
    });
    expect(
      dlg.querySelectorAll(
        'select,input[type="checkbox"]:not([aria-hidden="true"]),input[type="number"],input[type="time"]',
      ),
    ).toHaveLength(0);

    // Plugins page (seventh page, ADR-0124 WS2): unified installed list, chat-first empty state, zero manual MCP/import forms.
    fireEvent.click(within(dlg).getByRole('tab', { name: '插件' }));
    await waitFor(() => {
      expect(within(dlg).getByTestId('plugins-empty-state').textContent).toContain('在对话里');
    });
    expect(within(dlg).queryByTestId('plugin-import-disclosure-trigger')).toBeNull();
    expect(within(dlg).queryByTestId('mcp-advanced-disclosure-trigger')).toBeNull();
    expect(within(dlg).queryByTestId('plugin-import-form')).toBeNull();
    expect(within(dlg).queryByTestId('mcp-add-form')).toBeNull();
    expect(within(dlg).queryByText('外部工具 MCP')).toBeNull();

    // Devices, selective .zip scopes & Day-0 reset
    fireEvent.click(within(dlg).getByRole('tab', { name: '设备与备份' }));
    expect(within(dlg).getByText('选择性备份与恢复')).toBeTruthy();
    expect(within(dlg).getByText('重置为初见状态')).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: '准备重置…' }));
    expect(within(dlg).getByRole('button', { name: '先导出一份备份' })).toBeTruthy();
    expect(within(dlg).getByRole('button', { name: '彻底重置' })).toBeTruthy();
  });

  it('renders autonomy grants with plain-language detail, activity fold, revoke confirmation, and reset', async () => {
    const emptyView = render(
      <SecuritySection locale="zh-CN" authorizations={[]} onNotify={() => undefined} />,
    );
    expect(screen.getByText('Ailora 自己会做的事')).toBeTruthy();
    expect(screen.getByText(/还没有长期托付。遇到需要你点头的事，我会先问/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '收回' })).toBeNull();
    expect(screen.queryByText(/还没有额外记住的能力范围/)).toBeNull();
    expect(screen.queryByRole('button', { name: '恢复默认权限' })).toBeNull();
    emptyView.unmount();

    const emptyReset = vi.fn(async () => undefined);
    const emptyResettable = render(
      <SecuritySection
        locale="zh-CN"
        authorizations={[]}
        onResetPermissions={emptyReset}
        onNotify={() => undefined}
      />,
    );
    fireEvent.click(emptyResettable.getByRole('button', { name: '恢复默认权限' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认恢复' }));
    await waitFor(() => expect(emptyReset).toHaveBeenCalledTimes(1));
    emptyResettable.unmount();

    const onResetPermissions = vi.fn(async () => undefined);
    const onRevokeAuthorization = vi.fn(async () => undefined);
    const onNotify = vi.fn();
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    const nowIso = new Date().toISOString();
    render(
      <SecuritySection
        locale="zh-CN"
        authorizations={[
          {
            id: 'ag_read',
            kind: 'read_source',
            title_zh: '只读 · example.com',
            title_en: 'Read-only · example.com',
            detail_zh: '只读取这些来源：example.com',
            detail_en: 'Only reads these sources: example.com',
            scope: { connector: 'http', destinations: ['example.com'] },
            constraints: { routine_id: 'rtn_1' },
            expires_at: expiresAt,
            max_actions: 200,
            used_count: 1,
            remaining_actions: 199,
            routine_id: 'rtn_1',
            task_id: null,
            run_id: null,
            created_at: nowIso,
            last_used_at: null,
          },
          {
            id: 'ag_pkg',
            kind: 'package_set',
            title_zh: '依赖 · 这个项目里声明的包',
            title_en: 'Dependencies · packages declared in this project',
            detail_zh: '只允许安装当前项目声明的依赖；依赖清单变化后会重新问。',
            detail_en:
              'Allows only dependencies declared by this project; changed manifests ask again.',
            scope: {
              project_key: '',
              package_identity: 'package:pnpm:left-pad@0123456789abcdef0123456789abcdef',
            },
            constraints: {},
            expires_at: null,
            max_actions: null,
            used_count: 0,
            remaining_actions: null,
            routine_id: null,
            task_id: null,
            run_id: null,
            created_at: nowIso,
            last_used_at: null,
          },
          {
            id: 'ag_site',
            kind: 'site',
            title_zh: '网站 · shop.example.com（查看页面）',
            title_en: 'Site · shop.example.com (view pages)',
            detail_zh: '只在这次任务里有效',
            detail_en: 'Only for this task',
            scope: { connector: 'browser', origin: 'https://shop.example.com' },
            constraints: { run_id: 'run_1' },
            expires_at: expiresAt,
            max_actions: null,
            used_count: 0,
            remaining_actions: null,
            routine_id: null,
            task_id: null,
            run_id: 'run_1',
            created_at: nowIso,
            last_used_at: null,
          },
          {
            id: 'ag_project',
            kind: 'project',
            title_zh: '项目 · 阅读应用（读写、测试、提交）',
            title_en: 'Project · Reading app (read, edit, test, commit)',
            detail_zh: '项目：阅读应用',
            detail_en: 'Project: Reading app',
            scope: { target_kind: 'goal_workspace', goal_id: 'gol_1' },
            constraints: {},
            expires_at: null,
            max_actions: null,
            used_count: 0,
            remaining_actions: null,
            routine_id: null,
            task_id: null,
            run_id: null,
            created_at: nowIso,
            last_used_at: null,
          },
        ]}
        onRevokeAuthorization={onRevokeAuthorization}
        onResetPermissions={onResetPermissions}
        onNotify={onNotify}
      />,
    );
    const rows = screen.getAllByTestId('autonomy-grant-row');
    // ADR-0086: retired package_set grants are hidden from Settings authorizations even if present in legacy payloads.
    expect(rows).toHaveLength(3);
    expect(rows[0]?.getAttribute('data-grant-kind')).toBe('project');
    expect(screen.getByText('只读 · example.com')).toBeTruthy();
    expect(screen.getByText(/只读取这些来源：example\.com/)).toBeTruthy();
    expect(screen.getAllByText(/已用 1\/200 次 · 剩余 199 次/).length).toBeGreaterThan(0);
    expect(screen.queryByText('依赖 · 这个项目里声明的包')).toBeNull();
    expect(screen.queryByText(/package:pnpm/)).toBeNull();
    expect(screen.getByText('网站 · shop.example.com（查看页面）')).toBeTruthy();
    expect(screen.getByText('项目 · 阅读应用（读写、测试、提交）')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '最近自己做过的事' })).toBeNull();

    const revokeButtons = screen.getAllByRole('button', { name: '收回' });
    expect(revokeButtons).toHaveLength(3);
    fireEvent.click(revokeButtons[0]!);
    expect(onRevokeAuthorization).not.toHaveBeenCalled();
    expect(screen.getByText('不再让 Ailora 自己做这件事？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '先留着' }));
    expect(onRevokeAuthorization).not.toHaveBeenCalled();
    fireEvent.click(revokeButtons[0]!);
    const confirmRevokeButtons = await screen.findAllByRole('button', { name: '收回' });
    fireEvent.click(confirmRevokeButtons[confirmRevokeButtons.length - 1]!);
    await waitFor(() => expect(onRevokeAuthorization).toHaveBeenCalledWith('ag_project'));
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith('已收回。', 'info'));

    const resetBtn = screen.getByRole('button', { name: '恢复默认权限' });
    fireEvent.click(resetBtn);
    const confirmReset = await screen.findByRole('button', { name: '确认恢复' });
    fireEvent.click(confirmReset);
    await waitFor(() => expect(onResetPermissions).toHaveBeenCalledTimes(1));
  });

  it('renders ContentBlock galleries with lightbox, resolves multi-question cards, keeps composer clean & non-blocking, and omits dock/stop clutter', async () => {
    const fixtures = makeDefaultApiFixtures();
    fixtures.messagesByThread.thread_main = [
      {
        id: 'msg_gallery_1',
        thread_id: 'thread_main',
        role: 'ailora',
        content_json: JSON.stringify({
          text: '这是我桌前七态的样子：',
          blocks: [
            {
              type: 'gallery',
              title: '桌前七态原样',
              images: [
                { url: '/assets/companion/ailora-idle-poster.jpg', label: '静候' },
                { url: '/assets/companion/ailora-thinking-poster.jpg', label: '思索' },
              ],
            },
          ],
        }),
        client_mutation_id: null,
        run_id: null,
        unread: 0,
        created_at: '2026-12-12T08:00:00.000Z',
      },
      {
        id: 'msg_form_card',
        thread_id: 'thread_main',
        role: 'card',
        content_json: JSON.stringify({
          kind: 'form',
          id: 'crd_form_1',
          card_id: 'crd_form_1',
          title: '定一下这周节奏',
          blocks_presence: false,
          status: 'pending',
          questions: [
            {
              id: 'q1',
              prompt: '想先看哪块？',
              kind: 'single_select',
              required: true,
              options: [
                { id: 'plan', label: '日程排期' },
                { id: 'notes', label: '读书笔记' },
              ],
            },
            {
              id: 'q2',
              prompt: '还有补充想法吗？',
              kind: 'text',
              required: false,
            },
          ],
        }),
        client_mutation_id: null,
        run_id: null,
        unread: 0,
        created_at: '2026-12-12T08:00:02.000Z',
      },
    ];
    fixtures.runs = [
      {
        id: 'run_live_1',
        thread_id: 'thread_main',
        title: '搭建桌前计算器',
        mode: 'react',
        status: 'running',
        current_round: 1,
        max_rounds: 6,
        created_at: '2026-12-12T08:00:00.000Z',
        updated_at: '2026-12-12T08:00:05.000Z',
        completed_at: null,
      },
    ] as unknown as typeof fixtures.runs;

    const resolvedCardBodies: Array<Record<string, unknown>> = [];
    const postedPayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url.startsWith('/api/threads/thread_main/messages')) {
        if (init?.method === 'POST') {
          postedPayloads.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
          return jsonResponse({ deduplicated: false, kind: 'direct_reply' }, 201);
        }
        return jsonResponse({
          items: fixtures.messagesByThread.thread_main,
          next_cursor: null,
          active_stream: null,
        });
      }
      if (url === '/api/cards/msg_form_card/resolve') {
        resolvedCardBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse({
          ok: true,
          id: 'msg_form_card',
          thread_id: 'thread_main',
          status: 'answered',
        });
      }
      if (url === '/api/runs/run_live_1') {
        return jsonResponse({
          run: fixtures.runs[0],
          steps: [
            {
              id: 'st_1',
              run_id: 'run_live_1',
              step_index: 0,
              name: '已开始',
              capability: 'worker.start',
              status: 'succeeded',
              error_code: null,
              detail_md: '开始搭建计算器。',
              started_at: '2026-12-12T08:00:00.000Z',
              finished_at: '2026-12-12T08:00:01.000Z',
            },
          ],
          child_runs: [
            {
              label: '子智能体 01',
              run: {
                id: 'run_child_1',
                thread_id: 'thread_main',
                title: '核验算式逻辑',
                mode: 'react',
                status: 'running',
                current_round: 1,
                max_rounds: 4,
                created_at: '2026-12-12T08:00:02.000Z',
                updated_at: '2026-12-12T08:00:04.000Z',
                completed_at: null,
              },
              steps: [
                {
                  id: 'st_c1',
                  run_id: 'run_child_1',
                  step_index: 0,
                  name: '正在核验键盘按键',
                  capability: 'worker.browser',
                  status: 'running',
                  error_code: null,
                  detail_md: '正在检查数字与四则按键响应。',
                  started_at: '2026-12-12T08:00:02.000Z',
                  finished_at: null,
                },
              ],
            },
          ],
          deliverables: [],
        });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/requests') return jsonResponse({ items: [] });
      if (url === '/api/routines') return jsonResponse({ built_in_sops: [], routines: [] });
      if (url === '/api/goals') return jsonResponse({ items: [] });
      if (url === '/api/boards') return jsonResponse({ items: [] });
      if (url === '/api/library') return jsonResponse({ items: [] });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') return jsonResponse(fixtures.modelConfig);
      if (url === '/api/vault/credentials') {
        return jsonResponse({ vault_unlocked: true, items: [] });
      }
      if (url === '/api/approval-policy') {
        return jsonResponse({
          web_fetch: 'auto',
          external_message: 'always_ask',
          payment_and_delete: 'always_once',
        });
      }
      if (url === '/api/approvals') return jsonResponse({ items: [] });
      if (url.startsWith('/api/usage/summary')) {
        return jsonResponse({
          range: '30d',
          items: [],
          totals: {
            calls: 0,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_hit_rate: 0,
            cost_usd: 0,
          },
          by_plane: [],
          by_model: [],
        });
      }
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('桌前七态原样')).toBeTruthy();
    });

    // 1. Non-blocking slip does NOT freeze portrait in 'wait'
    const topBtn = document.querySelector('.top-companion-trigger') as HTMLElement;
    expect(topBtn.getAttribute('aria-label')).toContain('正在静心处理');

    // 2. Click gallery tile -> Lightbox opens
    fireEvent.click(screen.getByText('静候').closest('button')!);
    expect(document.querySelector('.content-block-lightbox')).toBeTruthy();
    fireEvent.click(document.querySelector('.content-block-lightbox-close')!);

    // 3. Multi-question card submits structured answers (one question per card)
    fireEvent.click(screen.getByRole('radio', { name: '日程排期' }));
    const formSlip = document.querySelector('[data-slip-kind="form"]') as HTMLElement;
    expect(formSlip.classList.contains('slip-card')).toBe(true);
    expect(formSlip.querySelector('.slip-card-header')).toBeTruthy();
    expect(formSlip.querySelector('.slip-card-footer')).toBeTruthy();
    fireEvent.click(within(formSlip).getByRole('button', { name: '下一题' }));
    const noteInput = await waitFor(() => screen.getByPlaceholderText('写在这里…'));
    fireEvent.change(noteInput, { target: { value: '加上茶会安排' } });
    fireEvent.click(within(formSlip).getByRole('button', { name: '寄出' }));
    await waitFor(() => {
      expect(resolvedCardBodies.length).toBeGreaterThanOrEqual(1);
    });
    expect(resolvedCardBodies[0]?.answers).toEqual({ q1: 'plan', q2: '加上茶会安排' });

    // 4. Composer stays completely free of dock pills, steer/queue pills, and Stop button
    expect(document.querySelector('.worker-dock-pill')).toBeNull();
    expect(screen.queryByText('顺手插话')).toBeNull();
    expect(screen.queryByText('排在后面')).toBeNull();
    expect(screen.queryByRole('button', { name: '停笔' })).toBeNull();

    // 5. Two-column Footprint detail dialog displays running child sub-agent & step Markdown cleanly
    fireEvent.click(topBtn);
    fireEvent.click(topBtn);
    await waitFor(() => {
      expect(screen.getAllByText('搭建桌前计算器').length).toBeGreaterThan(0);
    });
    const historySection = document.querySelector(
      '[data-section="footprint-dates"]',
    ) as HTMLElement;
    fireEvent.click(within(historySection).getByText('搭建桌前计算器').closest('button')!);
    await waitFor(() => {
      expect(screen.getByText('子智能体 01')).toBeTruthy();
      expect(screen.getByText('正在核验键盘按键')).toBeTruthy();
    });
    const fpDialog = document.querySelector('dialog.ailora-dialog-footprint') as HTMLElement;
    fireEvent.click(within(fpDialog).getByRole('button', { name: '收合' }));

    // 6. Composer allows sending conversational stop or adjustment freely while run is active
    const composer = document.querySelector('#ailoraComposer') as HTMLTextAreaElement;
    expect(composer.disabled).toBe(false);
    fireEvent.change(composer, { target: { value: '把色调也换暖一点' } });
    fireEvent.click(screen.getByRole('button', { name: '寄出' }));
    await waitFor(() => {
      expect(postedPayloads.some((p) => p.text === '把色调也换暖一点')).toBe(true);
    });
  });

  it('choreographs dual-buffer CompanionVisual transitions (working -> working-loop -> working-exit -> idle)', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);

    const { container, rerender } = render(
      <CompanionVisual presence="idle" liveVideoEnabled sizePx={116} />,
    );

    const stack = container.querySelector('.portrait-layer-stack') as HTMLElement;
    expect(stack).toBeTruthy();
    expect(stack.dataset.phase).toBe('normal');
    const active0 = container.querySelector('video[data-active="true"]') as HTMLVideoElement;
    expect(active0.getAttribute('src')).toBe('/assets/companion/ailora-idle.mp4');
    expect(active0.loop).toBe(true);

    // idle -> working_enter
    rerender(<CompanionVisual presence="working" liveVideoEnabled sizePx={116} />);
    await waitFor(() => {
      expect(stack.dataset.phase).toBe('working_enter');
      const v = container.querySelector('video[data-active="true"]') as HTMLVideoElement;
      expect(v.getAttribute('src')).toBe('/assets/companion/ailora-working.mp4');
      expect(v.loop).toBe(false);
    });

    // working_enter ends -> working_loop
    fireEvent(container.querySelector('video[data-active="true"]')!, new Event('ended'));
    await waitFor(() => {
      expect(stack.dataset.phase).toBe('working_loop');
      const v = container.querySelector('video[data-active="true"]') as HTMLVideoElement;
      expect(v.getAttribute('src')).toBe('/assets/companion/ailora-working-loop.mp4');
      expect(v.loop).toBe(true);
    });

    // working_loop -> idle triggers working_exit head-lift transition
    rerender(<CompanionVisual presence="idle" liveVideoEnabled sizePx={116} />);
    await waitFor(() => {
      expect(stack.dataset.phase).toBe('working_exit');
      const v = container.querySelector('video[data-active="true"]') as HTMLVideoElement;
      expect(v.getAttribute('src')).toBe('/assets/companion/ailora-working-exit.mp4');
      expect(v.loop).toBe(false);
    });

    // working_exit ends -> idle normal loop
    fireEvent(container.querySelector('video[data-active="true"]')!, new Event('ended'));
    await waitFor(() => {
      expect(stack.dataset.phase).toBe('normal');
      const v = container.querySelector('video[data-active="true"]') as HTMLVideoElement;
      expect(v.getAttribute('src')).toBe('/assets/companion/ailora-idle.mp4');
      expect(v.loop).toBe(true);
    });
  });

  it('renders standalone HTML library items inside a sandboxed preview (never raw CSS/HTML markdown), promotes to ribbon, and edits Markdown tables', async () => {
    const sampleHtml = '<style>* { margin: 0; }</style><main><h2>Phone Preview</h2></main>';
    const sampleMd = '# 阅读手记\n\n| 栏目 | 进度 |\n| --- | --- |\n| 诗选 | 已读 |';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/library/lib_html_1/raw') {
        return new Response(sampleHtml, { status: 200 });
      }
      if (url === '/api/library/lib_md_1/raw') {
        return new Response(sampleMd, { status: 200 });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const onPromote = vi.fn(async () => undefined);
    const onUpdateItem = vi.fn(async () => undefined);

    render(
      <CollectionWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        resolvedTheme="cotton-paper"
        docked={false}
        boards={[]}
        libraryItems={[
          {
            id: 'lib_html_1',
            source_run_id: null,
            title: '手机规格对比页',
            artifact_kind: 'html_preview',
            mime_type: 'text/html',
            bytes: sampleHtml.length,
            created_at: '2026-12-14T00:00:00.000Z',
          },
          {
            id: 'lib_md_1',
            source_run_id: null,
            title: '阅读手记.md',
            artifact_kind: 'markdown',
            mime_type: 'text/markdown',
            bytes: sampleMd.length,
            created_at: '2026-12-14T00:00:00.000Z',
          },
        ]}
        selectedBoardId={null}
        onSelectBoard={vi.fn()}
        onToggleDock={vi.fn()}
        onCiteToChat={vi.fn()}
        onUploadFile={vi.fn(async () => undefined)}
        onUpdateLibraryItem={onUpdateItem}
        onDeleteLibraryItem={vi.fn(async () => undefined)}
        onPatchBoard={vi.fn(async () => undefined)}
        onReorderBoards={vi.fn(async () => undefined)}
        onDeleteBoard={vi.fn(async () => undefined)}
        onPromoteLibraryToBoard={onPromote}
      />,
    );

    // 1. Click standalone HTML item -> live sandboxed iframe (never markdown bullets of <style>)
    fireEvent.click(screen.getByRole('button', { name: '手机规格对比页' }));
    const htmlIframe = await waitFor(() => {
      const el = document.querySelector('iframe[sandbox="allow-scripts"]');
      expect(el).toBeTruthy();
      expect(el?.getAttribute('srcdoc')).toContain('Phone Preview');
      return el as HTMLIFrameElement;
    });
    expect(htmlIframe).toBeTruthy();
    expect(document.body.textContent).not.toContain('<style>');
    expect(htmlIframe.getAttribute('srcdoc')).not.toContain('report_height');
    expect(htmlIframe.style.height).toBe('');
    expect(htmlIframe.dataset['autoHeight']).toBeUndefined();
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'null',
        source: htmlIframe.contentWindow,
        data: {
          channel: 'ailora-board-v1',
          board_id: 'lib_html_1',
          action: 'report_height',
          request_id: 'req_html_height_ignored',
          payload: { height: 1320 },
        },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(htmlIframe.style.height).toBe('');
    expect(htmlIframe.dataset['autoHeight']).toBeUndefined();

    // Toggle Source view via overflow menu (no duplicate top-right button) & Promote to Ribbon
    fireEvent.click(screen.getByRole('button', { name: '管理收藏' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '源码' }));
    expect(document.body.textContent).toContain('margin: 0');
    fireEvent.click(screen.getByRole('button', { name: '放到书签栏' }));
    await waitFor(() => {
      expect(onPromote).toHaveBeenCalledWith('lib_html_1');
    });

    // 2. Back -> click Markdown item -> renders table -> Edit -> Save
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    fireEvent.click(screen.getByRole('button', { name: '阅读手记.md' }));
    await waitFor(() => {
      expect(document.querySelector('table.ailora-md-table')).toBeTruthy();
      expect(screen.getByText('诗选')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const ta = document.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: '# 阅读手记\n\n新补记一句' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => {
      expect(onUpdateItem).toHaveBeenCalledWith('lib_md_1', {
        content_text: '# 阅读手记\n\n新补记一句',
      });
    });
  });

  it('keeps Bookmark Ribbon branch popover unclipped outside nav, auto-saves ModelsSection 3 tiers, clears deleted keys, and preserves ModelEditModal capability edits', async () => {
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const fixtures = makeDefaultApiFixtures();
    let storedProvidersV2 = {
      version: 2,
      providers: [
        {
          id: 'prv_initial',
          name: 'Initial Provider',
          providerKind: 'openai_compatible',
          apiProtocol: 'openai_chat',
          baseUrl: 'https://relay.example.com/v1',
          credentialHandle: 'cred://prv_initial',
          enabled: true,
          models: [
            {
              id: 'm_init_1',
              modelId: 'deepseek-v4.1-flash-1017',
              kind: 'chat',
              smartConfig: true,
              inputCostPer1M: 0,
              outputCostPer1M: 0,
              cacheReadCostPer1M: undefined as number | undefined,
              cacheWriteCostPer1M: undefined as number | undefined,
              enabled: true,
            },
          ],
        },
      ],
      assignments: { primaryModelRef: 'prv_initial:m_init_1' },
    };
    let storedHandles = ['cred://prv_initial'];
    const putPayloads: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url.startsWith('/api/threads/thread_main/messages')) {
        return jsonResponse({ items: fixtures.messagesByThread.thread_main, next_cursor: null });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/routines') return jsonResponse({ routines: fixtures.routines });
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body ?? '{}')) as {
            providers_v2: typeof storedProvidersV2;
            inline_secrets?: Record<string, string>;
          };
          putPayloads.push(body);
          storedProvidersV2 = body.providers_v2;
          const activeHandles = new Set(storedProvidersV2.providers.map((p) => p.credentialHandle));
          const mergedHandles = storedHandles.filter((h) => activeHandles.has(h));
          if (body.inline_secrets) {
            for (const h of Object.keys(body.inline_secrets)) {
              if (!mergedHandles.includes(h)) mergedHandles.push(h);
            }
          }
          storedHandles = mergedHandles;
          return jsonResponse({
            ok: true,
            providers_v2: storedProvidersV2,
            configured_handles: storedHandles,
            vault_unlocked: true,
          });
        }
        return jsonResponse({
          providers_v2: storedProvidersV2,
          configured_handles: storedHandles,
          vault_unlocked: true,
        });
      }
      if (url === '/api/settings/catalog') {
        return jsonResponse({ version: 2, revision: 53, templates: [], models: [] });
      }
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });

    // 1. Open Bookmark Ribbon & click Dialogue -> popover renders OUTSIDE nav.bookmark-ribbon (never clipped)
    fireEvent.click(document.querySelector('#topCompanionTrigger')!);
    fireEvent.click(screen.getByRole('button', { name: '对话' }));
    const popover = document.querySelector('.anchored-popover') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(document.querySelector('nav.bookmark-ribbon .anchored-popover')).toBeNull();
    expect(within(popover).getByText('主线')).toBeTruthy();
    expect(within(popover).getByRole('button', { name: '开启新支线' })).toBeTruthy();

    // 2. Open Settings -> Models: verify Smart Match + lossless manual edit + delete + fresh Custom Provider
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const dlg = document.querySelector('dialog.ailora-dialog-settings') as HTMLElement;
    fireEvent.click(within(dlg).getByRole('tab', { name: '模型' }));
    await waitFor(() => {
      expect(within(dlg).getByText('deepseek-v4.1-flash-1017')).toBeTruthy();
    });
    expect(within(dlg).getByText('官方参考 $0.15 / $0.6 · 1M')).toBeTruthy();

    // Open Edit Model on deepseek-v4.1-flash-1017 -> matched 1000000 / 384000 / 图片 automatically!
    fireEvent.click(within(dlg).getByRole('button', { name: '编辑模型' }));
    const editModal = document.querySelector('[aria-label="编辑模型配置"]') as HTMLElement;
    expect((within(editModal).getByLabelText('上下文窗口') as HTMLInputElement).value).toBe(
      '1000000',
    );
    expect((within(editModal).getByLabelText('最大输出 Token') as HTMLInputElement).value).toBe(
      '384000',
    );
    // Advanced configuration starts collapsed (calmer modal); expanding reveals capabilities.
    expect(
      within(editModal)
        .getByRole('button', { name: /高级配置/ })
        .getAttribute('aria-expanded'),
    ).toBe('false');
    expect(within(editModal).queryByRole('button', { name: '图片' })).toBeNull();
    fireEvent.click(within(editModal).getByRole('button', { name: /高级配置/ }));
    expect(
      within(editModal)
        .getByRole('button', { name: /高级配置/ })
        .getAttribute('aria-expanded'),
    ).toBe('true');
    expect(within(editModal).getByRole('button', { name: '图片' }).dataset.checked).toBe('true');
    expect(within(editModal).getByRole('button', { name: '原生联网搜索' }).dataset.checked).toBe(
      'true',
    );
    // ADR-0116: midConversationSystem is disabled for DeepSeek and non-openai_responses protocols.
    expect(within(editModal).getByRole('button', { name: '对话中系统消息' }).dataset.checked).toBe(
      'false',
    );

    // Official price reference card and custom price overrides are visible in the edit modal.
    expect(within(editModal).getByText('价格估算')).toBeTruthy();
    expect(within(editModal).getByText('官方参考')).toBeTruthy();
    expect(within(editModal).queryByText('未收录')).toBeNull();
    expect(within(editModal).getByText('USD / 1M tokens')).toBeTruthy();
    expect(within(editModal).getAllByText('缓存读取').length).toBeGreaterThan(0);
    expect(within(editModal).getAllByText('缓存写入').length).toBeGreaterThan(0);
    const customInputPrice = within(editModal).getByLabelText('自定义输入价格') as HTMLInputElement;
    const customOutputPrice = within(editModal).getByLabelText(
      '自定义输出价格',
    ) as HTMLInputElement;
    const customCacheReadPrice = within(editModal).getByLabelText(
      '自定义缓存读取价格',
    ) as HTMLInputElement;
    const customCacheWritePrice = within(editModal).getByLabelText(
      '自定义缓存写入价格',
    ) as HTMLInputElement;

    // Model ID suggestions are a compact filtered combobox (capped at 8), never a huge datalist.
    const modelIdInput = within(editModal).getByRole('combobox') as HTMLInputElement;
    fireEvent.change(modelIdInput, { target: { value: 'deepseek' } });
    const suggestionListbox = within(editModal).getByRole('listbox', { name: '模型 ID 建议' });
    const suggestionOptions = within(suggestionListbox).getAllByRole('option');
    expect(suggestionOptions.length).toBeGreaterThan(0);
    expect(suggestionOptions.length).toBeLessThanOrEqual(8);
    fireEvent.change(modelIdInput, { target: { value: 'deepseek-v4.1-flash-1017' } });
    fireEvent.blur(modelIdInput);

    // Smart Config ON still permits direct manual edits without disabling fields, and saves overrides!
    const ctxInput = within(editModal).getByLabelText('上下文窗口') as HTMLInputElement;
    expect(ctxInput.disabled).toBe(false);
    fireEvent.change(ctxInput, { target: { value: '512000' } });
    fireEvent.change(customInputPrice, { target: { value: '1.25' } });
    fireEvent.change(customOutputPrice, { target: { value: '2.5' } });
    fireEvent.change(customCacheReadPrice, { target: { value: '0.25' } });
    fireEvent.change(customCacheWritePrice, { target: { value: '1.5' } });
    fireEvent.click(within(editModal).getByRole('button', { name: '结构化输出' }));
    fireEvent.click(within(editModal).getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(putPayloads.length).toBeGreaterThanOrEqual(1);
    });
    const savedInitialModel = storedProvidersV2.providers[0]?.models[0];
    expect(savedInitialModel?.inputCostPer1M).toBe(1.25);
    expect(savedInitialModel?.outputCostPer1M).toBe(2.5);
    expect(savedInitialModel?.cacheReadCostPer1M).toBe(0.25);
    expect(savedInitialModel?.cacheWriteCostPer1M).toBe(1.5);

    fireEvent.click(within(dlg).getByRole('button', { name: '编辑模型' }));
    const reopenedModal = document.querySelector('[aria-label="编辑模型配置"]') as HTMLElement;
    expect(
      (
        within(reopenedModal).getByRole('switch', { name: '智能配置' }) as HTMLButtonElement
      ).getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      within(reopenedModal)
        .getByRole('button', { name: /高级配置/ })
        .getAttribute('aria-expanded'),
    ).toBe('false');
    expect((within(reopenedModal).getByLabelText('上下文窗口') as HTMLInputElement).value).toBe(
      '512000',
    );
    expect(
      (within(reopenedModal).getByLabelText('自定义缓存读取价格') as HTMLInputElement).value,
    ).toBe('0.25');
    expect(
      (within(reopenedModal).getByLabelText('自定义缓存写入价格') as HTMLInputElement).value,
    ).toBe('1.5');
    fireEvent.click(within(reopenedModal).getByRole('button', { name: /高级配置/ }));
    expect(within(reopenedModal).getByRole('button', { name: '图片' }).dataset.checked).toBe(
      'true',
    );
    expect(within(reopenedModal).getByRole('button', { name: '结构化输出' }).dataset.checked).toBe(
      'true',
    );
    expect(
      within(reopenedModal).getByRole('button', { name: '对话中系统消息' }).dataset.checked,
    ).toBe('false');
    fireEvent.click(within(reopenedModal).getByRole('button', { name: '取消' }));

    // Delete provider -> immediate auto-save + clean empty state + Add Custom Provider with blank empty key input
    const savesBeforeDelete = putPayloads.length;
    fireEvent.click(within(dlg).getByRole('button', { name: '删除提供商' }));
    expect(putPayloads.length).toBe(savesBeforeDelete);
    fireEvent.click(within(dlg).getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(putPayloads.length).toBeGreaterThan(savesBeforeDelete);
      expect(within(dlg).getByText('还没有配置模型提供商')).toBeTruthy();
    });
    expect(storedHandles).not.toContain('cred://prv_initial');

    fireEvent.click(within(dlg).getByRole('button', { name: '添加自定义提供商' }));
    await waitFor(() => {
      expect(within(dlg).getByLabelText('提供商名称')).toBeTruthy();
    });
    const newKeyInput = within(dlg).getByLabelText('API Key') as HTMLInputElement;
    expect(newKeyInput.value).toBe('');
    expect(newKeyInput.type).toBe('password');
    expect(newKeyInput.getAttribute('autocomplete')).toBe('new-password');
  });

  it('shows refined composing indicator immediately on online send with zero stuck Syncing badge and displays one-shot Commitments', async () => {
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const fixtures = makeDefaultApiFixtures();
    fixtures.routines = [
      {
        id: 'rtn_once_1',
        title: '五分钟后喝水提醒',
        cron_expr: '@once',
        sop_id: 'sop.reminder.deliver',
        enabled: 1,
        next_run_at: '2026-12-14T04:26:00.000Z',
      },
      {
        id: 'rtn_done_hidden',
        title: '已完成的一次性提醒',
        cron_expr: '@once',
        sop_id: 'sop.reminder.deliver',
        enabled: 0,
        next_run_at: '2026-12-14T04:00:00.000Z',
        last_run_at: '2026-12-14T04:00:00.000Z',
        last_status: 'completed',
      },
      {
        id: 'rtn_once_paused',
        title: '暂歇的一次性提醒',
        cron_expr: '@once',
        sop_id: 'sop.reminder.deliver',
        enabled: 0,
        next_run_at: '2026-12-14T04:30:00.000Z',
      },
    ] as unknown as typeof fixtures.routines;

    let releasePost = (): void => {};
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url === '/api/threads/thread_main/messages' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          text: string;
          client_mutation_id: string;
        };
        await new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        const userMsg = {
          id: 'msg_live_u1',
          thread_id: 'thread_main',
          role: 'user' as const,
          content_json: JSON.stringify({ text: body.text }),
          client_mutation_id: body.client_mutation_id,
          run_id: null,
          unread: 0,
          created_at: '2026-12-14T04:21:00.000Z',
        };
        const replyMsg = {
          id: 'msg_live_a1',
          thread_id: 'thread_main',
          role: 'ailora' as const,
          content_json: JSON.stringify({ text: '记下了，五分钟后轻声叫你。' }),
          client_mutation_id: null,
          run_id: null,
          unread: 0,
          created_at: '2026-12-14T04:21:02.000Z',
        };
        fixtures.messagesByThread.thread_main?.push(userMsg, replyMsg);
        return jsonResponse({ kind: 'direct_reply', userMessage: userMsg, replyMessage: replyMsg });
      }
      if (url.startsWith('/api/threads/thread_main/messages')) {
        return jsonResponse({
          items: fixtures.messagesByThread.thread_main,
          next_cursor: null,
          active_stream: null,
        });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/routines') return jsonResponse({ routines: fixtures.routines });
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') return jsonResponse(fixtures.modelConfig);
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<App />);
    await waitFor(() => {
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });

    // Check Footprints -> Commitments hides fired @once routines but keeps manually paused ones
    fireEvent.click(document.querySelector('#topCompanionTrigger')!);
    fireEvent.click(document.querySelector('#topCompanionTrigger')!);
    const panel = container.querySelector('.companion-panel') as HTMLElement;
    expect(within(panel).getByText('五分钟后喝水提醒')).toBeTruthy();
    expect(within(panel).getAllByText('仅一次').length).toBeGreaterThanOrEqual(2);
    expect(within(panel).getByText('暂歇的一次性提醒')).toBeTruthy();
    expect(within(panel).getByText('已暂停')).toBeTruthy();
    expect(within(panel).queryByText('已完成的一次性提醒')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: '收合' }));

    // Send a live online message: composing indicator renders immediately and NO "同步中" appears
    const composer = document.getElementById('ailoraComposer') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '五分钟后提醒我喝水' } });
    fireEvent.click(screen.getByRole('button', { name: '寄出' }));

    await waitFor(() => {
      expect(screen.getByText('五分钟后提醒我喝水')).toBeTruthy();
      expect(screen.queryByText('同步中')).toBeNull();
      expect(document.querySelector('.ailora-composing-indicator')).toBeTruthy();
      expect(screen.getByText('凝思落笔中…')).toBeTruthy();
    });

    releasePost();
    await waitFor(() => {
      expect(screen.getByText('记下了，五分钟后轻声叫你。')).toBeTruthy();
      expect(document.querySelector('.ailora-composing-indicator')).toBeNull();
      expect(screen.queryByText('同步中')).toBeNull();
    });
  });

  it('clears a stale turn error once a later assistant delivery arrives', async () => {
    const muxRef: { current: AiloraWsMultiplexer | null } = { current: null };
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(function (
      this: AiloraWsMultiplexer,
    ) {
      muxRef.current = this;
    });
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const fixtures = makeDefaultApiFixtures();
    let messages = [...(fixtures.messagesByThread.thread_main ?? [])];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url.startsWith('/api/threads/thread_main/messages')) {
        return jsonResponse({ items: messages, next_cursor: null, active_stream: null });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/routines') return jsonResponse({ routines: fixtures.routines });
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') return jsonResponse(fixtures.modelConfig);
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });
    const mux = muxRef.current as unknown as { handleWsFrame: (frame: unknown) => void };
    await act(async () => {
      mux.handleWsFrame({
        kind: 'chat.error',
        thread_id: 'thread_main',
        stream_id: 's_err',
        error: { code: 'turn_response_invalid', retryable: true },
      });
    });
    expect(screen.getByTestId('turn-error-state')).toBeTruthy();

    // A card-only assistant message from run dispatch does not prove a usable reply arrived.
    await act(async () => {
      mux.handleWsFrame({
        kind: 'event',
        event: {
          seq: 1,
          event_type: 'message.created',
          entity_type: 'message',
          entity_id: 'msg_card_only',
          payload: {
            message_id: 'msg_card_only',
            thread_id: 'thread_main',
            role: 'ailora',
            content: { text: '', blocks: [] },
          },
          is_tombstone: false,
          created_at: '2026-12-19T10:00:01.000Z',
        },
      });
    });
    expect(screen.getByTestId('turn-error-state')).toBeTruthy();

    messages = [
      ...messages,
      {
        id: 'msg_final',
        thread_id: 'thread_main',
        role: 'ailora',
        content_json: JSON.stringify({ text: '更新好了，可以打开看看。' }),
        client_mutation_id: null,
        run_id: 'run_1',
        unread: 0,
        created_at: '2026-12-19T10:00:02.000Z',
      },
    ];
    await act(async () => {
      mux.handleWsFrame({
        kind: 'event',
        event: {
          seq: 2,
          event_type: 'message.created',
          entity_type: 'message',
          entity_id: 'msg_final',
          payload: {
            message_id: 'msg_final',
            thread_id: 'thread_main',
            role: 'ailora',
            run_id: 'run_1',
          },
          is_tombstone: false,
          created_at: '2026-12-19T10:00:02.000Z',
        },
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('turn-error-state')).toBeNull();
      expect(screen.getByText('更新好了，可以打开看看。')).toBeTruthy();
    });
  });

  it('refreshes the active thread when a declarative block answer emits message.updated', async () => {
    const muxRef: { current: AiloraWsMultiplexer | null } = { current: null };
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(function (
      this: AiloraWsMultiplexer,
    ) {
      muxRef.current = this;
    });
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const fixtures = makeDefaultApiFixtures();
    const declarativeMessage = {
      id: 'msg_decl_refresh',
      thread_id: 'thread_main',
      role: 'ailora',
      content_json: JSON.stringify({
        text: '',
        blocks: [
          {
            type: 'rating',
            schema_version: '1.1',
            id: 'mood',
            title: '感受',
            max: 5,
          },
        ],
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-19T10:00:03.000Z',
    };
    let messages = [...(fixtures.messagesByThread.thread_main ?? []), declarativeMessage];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url.startsWith('/api/threads/thread_main/messages')) {
        return jsonResponse({ items: messages, next_cursor: null, active_stream: null });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/routines') return jsonResponse({ routines: fixtures.routines });
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') return jsonResponse(fixtures.modelConfig);
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('radiogroup', { name: '感受' })).toBeTruthy();
    });
    expect(screen.queryByText('已记下')).toBeNull();
    messages = messages.map((message) =>
      message.id === 'msg_decl_refresh'
        ? {
            ...message,
            content_json: JSON.stringify({
              text: '',
              blocks: [
                {
                  type: 'rating',
                  schema_version: '1.1',
                  id: 'mood',
                  title: '感受',
                  max: 5,
                },
              ],
              block_answers: {
                mood: {
                  schema_version: '1.1',
                  type: 'rating',
                  block_id: 'mood',
                  value: 4,
                  submitted_at: '2026-12-19T10:00:04.000Z',
                  submitted_by_device_id: 'dev_1',
                  receipt_id: 'drc_92345678-1234-1234-1234-123456789abc',
                },
              },
            }),
          }
        : message,
    );
    const mux = muxRef.current as unknown as { handleWsFrame: (frame: unknown) => void };
    await act(async () => {
      mux.handleWsFrame({
        kind: 'event',
        event: {
          seq: 1,
          event_type: 'message.updated',
          entity_type: 'message',
          entity_id: 'msg_decl_refresh',
          payload: { message_id: 'msg_decl_refresh', thread_id: 'thread_main' },
          is_tombstone: false,
          created_at: '2026-12-19T10:00:04.000Z',
        },
      });
    });
    await waitFor(() => {
      expect(screen.getByText('已记下')).toBeTruthy();
      expect(
        (screen.getByRole('radio', { name: '评 4 分（满分 5）' }) as HTMLInputElement).checked,
      ).toBe(true);
    });
  });

  it('merges full HTML docs into buildSandboxedBoardDocument without nesting doctype or layout wrappers', () => {
    const rawFullDoc = [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head><style>html, body { height: 100%; } body { background: radial-gradient(circle, #eee, #ccc); }</style></head>',
      '<body class="essay"><h1>测试页</h1></body>',
      '</html>',
    ].join('\n');

    const built = buildSandboxedBoardDocument(
      'brd_essay_fix',
      '测试页',
      rawFullDoc,
      'cotton-paper',
    );
    const doctypeCount = built.match(/<!doctype html>/gi)?.length ?? 0;
    expect(doctypeCount).toBe(1);
    expect(built).toContain('<h1>测试页</h1>');
    expect(built).not.toContain('<body class="essay"><body>');
    expect(built).not.toContain('padding: 18px');
    // Embedded documents keep the real browser viewport; no auto-height measurement,
    // no forced html/body sizing, and no vh rewriting or bridge height plumbing.
    expect(built).not.toContain('report_height');
    expect(built).not.toContain('ResizeObserver');
    expect(built).not.toContain('MutationObserver');
    expect(built).not.toContain('freezeViewportCoupledBoxes');
    expect(built).not.toContain('height: auto !important');
    expect(built).not.toContain('min-height: 100%');
    expect(built).not.toContain('background-attachment: fixed');
    expect(built).not.toContain('--ailora-vh');
    const builtFragment = buildSandboxedBoardDocument(
      'brd_fragment',
      '片段',
      '<p>片段内容</p>',
      'cotton-paper',
    );
    expect(builtFragment).toContain('padding: 18px');
    expect(builtFragment).not.toContain('report_height');
    expect(builtFragment).not.toContain('--ailora-vh');
  });

  it('preserves native CSS viewport units in embedded documents instead of rewriting them', () => {
    const busyDoc = [
      '<!doctype html><html><head><style>',
      '.hero { padding: 20vh 0 14vh; min-height: 100SVH; height: calc(100dvh - 40px); }',
      '</style></head>',
      '<body style="padding-bottom: 12vh"><main>内容</main></body></html>',
    ].join('\n');

    const full = buildSandboxedBoardDocument('brd_busy', '忙', busyDoc, 'cotton-paper');
    expect(full).toContain('padding: 20vh 0 14vh;');
    expect(full).toContain('min-height: 100SVH;');
    expect(full).toContain('height: calc(100dvh - 40px);');
    expect(full).toContain('padding-bottom: 12vh');
    expect(full).not.toContain('--ailora-vh');
    expect(full).not.toContain('calc(100*var(');

    const preview = buildSandboxedBoardDocument('brd_busy', '忙', busyDoc, 'cotton-paper', {}, [], {
      preview: true,
    });
    expect(preview).toContain('padding: 20vh 0 14vh;');
    expect(preview).not.toContain('--ailora-vh:');
  });

  it('folds Bookmark Ribbon cleanly, opens Commitment detail modal with live actions, and renders redesigned Watch rows', async () => {
    const muxRef: { current: AiloraWsMultiplexer | null } = { current: null };
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(function (
      this: AiloraWsMultiplexer,
    ) {
      muxRef.current = this;
    });
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const fixtures = makeDefaultApiFixtures();
    let routineEnabled = 1;
    let permMode: 'auto' | 'ask' = 'auto';
    let routineDeleted = false;
    let triggerCount = 0;
    let triggerStatus: 'running' | 'completed' = 'running';
    let dismissProgressCalls = 0;
    const dismissProgressBodies: unknown[] = [];

    const customRoutines = [
      {
        id: 'rtn_watch_1',
        title: '每天早上七点早安',
        cron_expr: '0 7 * * *',
        sop_id: null,
        kind: 'agent',
        permission_mode: permMode,
        enabled: routineEnabled,
        next_run_at: '2026-12-14T23:00:00.000Z',
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url.startsWith('/api/threads/thread_main/messages')) {
        return jsonResponse({ items: fixtures.messagesByThread.thread_main, next_cursor: null });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/routines') {
        return jsonResponse({
          routines: routineDeleted
            ? []
            : [{ ...customRoutines[0]!, enabled: routineEnabled, permission_mode: permMode }],
        });
      }
      if (url === '/api/routines/rtn_watch_1/detail') {
        return jsonResponse({
          routine: { ...customRoutines[0]!, enabled: routineEnabled, permission_mode: permMode },
          config: {
            intent: '每天早安并摘要',
            kind: 'agent',
            permission_mode: permMode,
            one_shot: false,
            time_zone: 'Asia/Shanghai',
          },
          history:
            triggerCount > 0
              ? [
                  {
                    id: 'run_rtn_m1',
                    title: '每天早上七点早安',
                    status: triggerStatus,
                    summary_md: '早安',
                    trigger_source: 'manual',
                    created_at: '2026-12-14T00:01:00.000Z',
                    updated_at: '2026-12-14T00:01:05.000Z',
                  },
                ]
              : [],
        });
      }
      if (url === '/api/routines/rtn_watch_1' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as {
          enabled?: boolean;
          permission_mode?: 'auto' | 'ask';
        };
        if (body.enabled !== undefined) routineEnabled = body.enabled ? 1 : 0;
        if (body.permission_mode !== undefined) permMode = body.permission_mode;
        return jsonResponse({
          ...customRoutines[0]!,
          enabled: routineEnabled,
          permission_mode: permMode,
        });
      }
      if (url === '/api/routines/rtn_watch_1/trigger' && init?.method === 'POST') {
        triggerCount += 1;
        return jsonResponse({ run: { id: 'run_rtn_m1', mode: 'react', status: 'queued' } }, 201);
      }
      if (url === '/api/routines/rtn_watch_1' && init?.method === 'DELETE') {
        routineDeleted = true;
        return jsonResponse({ ok: true });
      }
      if (url === '/api/progress/dismiss' && init?.method === 'POST') {
        dismissProgressCalls += 1;
        dismissProgressBodies.push(
          typeof init.body === 'string' && init.body ? JSON.parse(init.body) : init.body,
        );
        return jsonResponse({
          ok: true,
          progress: {
            state: 'idle',
            activeRunId: null,
            threadId: 'thread_main',
            updatedAt: '2026-12-17T09:00:00.000Z',
          },
        });
      }
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') return jsonResponse(fixtures.modelConfig);
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<App />);
    await waitFor(() => {
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });

    // Phase 5 five-state progress chrome: WS-driven data-progress and human captions only.
    const pushProgress = async (state: string, activeRunId: string | null) => {
      const mux = muxRef.current as unknown as { handleWsFrame: (frame: unknown) => void };
      await act(async () => {
        mux.handleWsFrame({
          kind: 'progress.state',
          state,
          updated_at: '2026-12-17T09:00:00.000Z',
          active_run_id: activeRunId,
        });
      });
    };
    const trigger = () => document.querySelector('#topCompanionTrigger') as HTMLElement;
    expect(trigger().getAttribute('data-progress')).toBe('idle');
    await pushProgress('working', 'run_progress');
    expect(trigger().getAttribute('data-progress')).toBe('working');
    expect(document.querySelector('.top-companion-caption')?.textContent).toBe('正在静心处理');
    await pushProgress('checking', 'run_progress');
    expect(trigger().getAttribute('data-progress')).toBe('checking');
    expect(document.querySelector('.top-companion-caption')?.textContent).toBe('正在核对结果');
    await pushProgress('needs_attention', 'run_progress');
    expect(trigger().getAttribute('data-progress')).toBe('needs_attention');
    expect(document.querySelector('.top-companion-caption')?.textContent).toBe('需要你看一下');
    expect(trigger().getAttribute('aria-label')).toContain('需要你看一下');
    await pushProgress('awaiting_user', 'run_progress');
    expect(trigger().getAttribute('data-progress')).toBe('awaiting_user');
    expect(document.querySelector('.top-companion-caption')?.textContent).toBe('等你点个头');
    await pushProgress('idle', null);
    expect(trigger().getAttribute('data-progress')).toBe('idle');

    // 1. Bookmark Ribbon exposes a clean collapse button (收合) that folds the ribbon
    fireEvent.click(document.querySelector('#topCompanionTrigger')!);
    expect(document.querySelector('nav.bookmark-ribbon')?.getAttribute('data-open')).toBe('true');
    const foldBtn = within(document.querySelector('nav.bookmark-ribbon') as HTMLElement).getByRole(
      'button',
      { name: '收合' },
    );
    fireEvent.click(foldBtn);
    expect(document.querySelector('nav.bookmark-ribbon')?.getAttribute('data-open')).toBe('false');

    // 2. Two clicks open CompanionPanel -> click 每天早上七点早安 -> opens CommitmentDetailDialog
    fireEvent.click(document.querySelector('#topCompanionTrigger')!);
    fireEvent.click(document.querySelector('#topCompanionTrigger')!);
    const panel = container.querySelector('.companion-panel') as HTMLElement;
    await pushProgress('needs_attention', 'run_progress');
    const dismissAttentionBtn = within(panel).getByRole('button', {
      name: '知道了：消掉「需要你看一下」提示',
    });
    expect(dismissAttentionBtn.textContent).toBe('知道了');
    fireEvent.click(dismissAttentionBtn);
    await waitFor(() => {
      expect(dismissProgressCalls).toBe(1);
      expect(dismissProgressBodies).toEqual([{}]);
      expect(trigger().getAttribute('data-progress')).toBe('idle');
    });

    const routineBtn = within(panel).getByRole('button', { name: /每天早上七点早安/ });
    expect(within(panel).getByText('每日')).toBeTruthy();
    fireEvent.click(routineBtn);

    const commitDlg = await waitFor(() => {
      const d = document.querySelector('dialog.ailora-dialog-commitment') as HTMLElement;
      expect(d.hasAttribute('open')).toBe(true);
      expect(within(d).getByText('每天早上七点早安')).toBeTruthy();
      return d;
    });

    // Toggle enabled switch & permission selector
    fireEvent.click(within(commitDlg).getByRole('switch', { name: '已启用' }));
    await waitFor(() => {
      expect(routineEnabled).toBe(0);
    });
    fireEvent.click(within(commitDlg).getByRole('button', { name: /按时自动执行/ }));
    await waitFor(() => {
      expect(permMode).toBe('ask');
    });

    // Trigger now -> appears in Run history as running, then refreshes to delivered when
    // the server emits run.updated (never stays stuck on 执行中 after completion).
    fireEvent.click(within(commitDlg).getByRole('button', { name: '立即运行' }));
    await waitFor(() => {
      expect(triggerCount).toBe(1);
      expect(within(commitDlg).getByText(/执行中 · 手动触发/)).toBeTruthy();
    });
    triggerStatus = 'completed';
    expect(muxRef.current).toBeTruthy();
    (muxRef.current as unknown as { handleWsFrame: (frame: unknown) => void }).handleWsFrame({
      kind: 'event',
      event: {
        seq: 1,
        event_type: 'run.updated',
        entity_type: 'run',
        entity_id: 'run_rtn_m1',
        payload: { run_id: 'run_rtn_m1', status: 'completed' },
        is_tombstone: false,
        created_at: '2026-12-14T00:01:05.000Z',
      },
    });
    await waitFor(() => {
      expect(within(commitDlg).getByText(/已送达 · 手动触发/)).toBeTruthy();
    });

    // Delete with inline confirmation
    fireEvent.click(within(commitDlg).getByRole('button', { name: '删除' }));
    fireEvent.click(within(commitDlg).getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(routineDeleted).toBe(true);
    });

    // 3. Redesigned WatchWorkspace renders borderless 追踪 list + ··· overflow menu + stacked starters
    fireEvent.click(within(container).getByRole('button', { name: '关注' }));
    await waitFor(() => {
      expect(screen.getByText('追踪')).toBeTruthy();
      expect(screen.getByText('健康与作息')).toBeTruthy();
    });
    fireEvent.click(screen.getAllByRole('button', { name: '更多操作' })[0]!);
    expect(screen.getByRole('menuitem', { name: '带去对话' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '标为已完成' })).toBeTruthy();
  });

  it('renders WatchWorkspace standalone starter rows with quiet category hints and trailing chevron', () => {
    const onSelect = vi.fn();
    render(
      <WatchWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[]}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={onSelect}
        onCreateGoal={async () => undefined}
        onPatchGoal={async () => undefined}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
      />,
    );
    expect(screen.getByText('睡眠、饮水与散步节奏')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /健康与作息/ }));
    expect(onSelect).toHaveBeenCalledWith('health', '健康与作息');
  });

  it('makes archived goals reachable, shows attention markers, and allows unarchiving', () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const onPatchGoal = vi.fn(async () => undefined);
    render(
      <WatchWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[
          {
            id: 'goal_active_attention',
            kind: 'goal',
            parent_id: null,
            title: '每日简报',
            subtitle: '整理今日重点',
            status: 'active',
            updated_at: nowIso,
            current_state: {
              code: 'needs_action',
              label_zh: '等你点头',
              label_en: 'Waiting on you',
              reason_zh: '最近一次运行停在授权确认上。',
              reason_en: 'Waiting for approval.',
              attention: 'needs_action',
              provenance: { source: 'run', ref_id: 'run_1', at: nowIso },
            },
          },
          {
            id: 'goal_archived',
            kind: 'goal',
            parent_id: null,
            title: '旧书稿计划',
            subtitle: null,
            status: 'archived',
            updated_at: nowIso,
            current_state: {
              code: 'archived',
              label_zh: '已归档',
              label_en: 'Archived',
              reason_zh: '已收进归档，不再自动运行。',
              reason_en: 'Archived.',
              attention: 'none',
              provenance: { source: 'goal', ref_id: 'goal_archived', at: nowIso },
            },
          },
        ]}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={async () => undefined}
        onPatchGoal={onPatchGoal}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
      />,
    );
    expect(screen.getByText('需要你行动')).toBeTruthy();
    expect(screen.queryByText('旧书稿计划')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '已完成与归档 (1)' }));
    expect(screen.getByText('旧书稿计划')).toBeTruthy();
    expect(screen.getByText('已归档')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '更多操作' })[0]!);
    fireEvent.click(screen.getByRole('menuitem', { name: '取消归档' }));
    expect(onPatchGoal).toHaveBeenCalledWith('goal_archived', { status: 'active' });
  });

  it('hides only fired or skipped one-shot routines and keeps paused/manual rows visible', () => {
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 0,
        last_status: 'completed',
        last_run_at: '2026-12-14T04:00:00.000Z',
        next_run_at: '2026-12-14T04:00:00.000Z',
      }),
    ).toBe(true);
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 0,
        last_status: 'skipped_misfire',
        last_run_at: '2026-12-14T04:00:00.000Z',
        next_run_at: '2026-12-14T04:00:00.000Z',
      }),
    ).toBe(true);
    // Legacy fired rows without last_status: scheduler stamped both timestamps together.
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 0,
        last_status: null,
        last_run_at: '2026-12-14T04:00:00.000Z',
        next_run_at: '2026-12-14T04:00:00.000Z',
      }),
    ).toBe(true);
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 1,
        last_status: 'completed',
        last_run_at: '2026-12-14T04:00:00.000Z',
        next_run_at: '2026-12-14T04:00:00.000Z',
      }),
    ).toBe(false);
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 0,
        last_status: null,
        last_run_at: null,
        next_run_at: '2099-01-01T04:00:00.000Z',
      }),
    ).toBe(false);
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 0,
        last_status: 'manual',
        last_run_at: '2026-12-14T04:00:00.000Z',
        next_run_at: '2099-01-01T04:00:00.000Z',
      }),
    ).toBe(false);
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 0,
        last_status: 'invalid_config',
        last_run_at: null,
        next_run_at: '2026-12-14T04:00:00.000Z',
      }),
    ).toBe(false);
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 0,
        last_status: 'dispatch_failed',
        last_run_at: '2026-12-14T04:00:00.000Z',
        next_run_at: '2026-12-14T04:00:00.000Z',
      }),
    ).toBe(false);
    expect(
      isFinishedOneShot({
        cron_expr: '@once',
        enabled: 0,
        last_status: null,
        last_run_at: '2026-12-14T04:05:00.000Z',
        next_run_at: '2099-01-01T04:00:00.000Z',
      }),
    ).toBe(false);
    expect(
      isFinishedOneShot({
        cron_expr: '0 9 * * *',
        enabled: 0,
        last_status: 'completed',
        last_run_at: '2026-12-14T04:00:00.000Z',
        next_run_at: '2026-12-14T04:00:00.000Z',
      }),
    ).toBe(false);
  });

  it('groups completed and archived goals in history and exposes matching lifecycle actions', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const onPatchGoal = vi.fn(async () => undefined);
    const doneGoal = {
      id: 'goal_done',
      kind: 'goal' as const,
      parent_id: null,
      title: '已完成目标',
      subtitle: null,
      status: 'done' as const,
      updated_at: nowIso,
      derived_status: 'done' as const,
    };
    const archivedGoal = {
      id: 'goal_archived',
      kind: 'goal' as const,
      parent_id: null,
      title: '已归档目标',
      subtitle: null,
      status: 'archived' as const,
      updated_at: nowIso,
      derived_status: 'archived' as const,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/goals/goal_done/detail') {
          return jsonResponse({
            goal: doneGoal,
            subgoals: [],
            routines: [],
            activity: [],
            events: [],
            derived_status: 'done',
          });
        }
        if (url === '/api/goals/goal_archived/detail') {
          return jsonResponse({
            goal: archivedGoal,
            subgoals: [],
            routines: [],
            activity: [],
            events: [],
            derived_status: 'archived',
          });
        }
        return jsonResponse({});
      }),
    );
    render(
      <WatchWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[doneGoal, archivedGoal]}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={async () => undefined}
        onPatchGoal={onPatchGoal}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
      />,
    );
    expect(screen.queryByText('已完成目标')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '已完成与归档 (2)' }));
    expect(screen.getByText('已完成 · 1')).toBeTruthy();
    expect(screen.getByText('已归档 · 1')).toBeTruthy();
    expect(screen.queryByText('追踪')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '恢复关注 已完成目标' }));
    expect(onPatchGoal).toHaveBeenCalledWith('goal_done', { status: 'active' });
    onPatchGoal.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '恢复关注 已归档目标' }));
    expect(onPatchGoal).toHaveBeenCalledWith('goal_archived', { status: 'active' });
    onPatchGoal.mockClear();

    const moreButtons = screen.getAllByRole('button', { name: '更多操作' });
    fireEvent.click(moreButtons[0]!);
    expect(screen.queryByRole('menuitem', { name: '归档' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '标为已完成' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '恢复追踪' }));
    expect(onPatchGoal).toHaveBeenCalledWith('goal_done', { status: 'active' });
    onPatchGoal.mockClear();

    fireEvent.click(screen.getAllByRole('button', { name: '更多操作' })[1]!);
    expect(screen.queryByRole('menuitem', { name: '归档' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '标为已完成' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '取消归档' }));
    expect(onPatchGoal).toHaveBeenCalledWith('goal_archived', { status: 'active' });
    onPatchGoal.mockClear();

    fireEvent.click(screen.getByRole('button', { name: /^已完成目标/ }));
    const doneDialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      expect(within(doneDialog).getByText('已完成目标')).toBeTruthy();
    });
    expect(within(doneDialog).getByRole('button', { name: '恢复追踪' })).toBeTruthy();
    expect(within(doneDialog).queryByRole('button', { name: '归档' })).toBeNull();
    expect(within(doneDialog).queryByRole('button', { name: '标为已完成' })).toBeNull();
    fireEvent.click(within(doneDialog).getByRole('button', { name: '恢复追踪' }));
    expect(onPatchGoal).toHaveBeenCalledWith('goal_done', { status: 'active' });
  });

  it('renders Watch goal detail with status, linked routines, clickable activity, and goal-linked scheduling', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const goal = {
      id: 'goal_brief',
      kind: 'goal' as const,
      parent_id: null,
      title: '每日 AI 头条简报',
      subtitle: '每天早上收集全网 AI 头条',
      routine_id: 'rtn_linked_1',
      status: 'active' as const,
      thread_id: 'thread_branch',
      updated_at: nowIso,
      derived_status: 'scheduled' as const,
      next_run_at: '2099-01-01T08:00:00.000Z',
      routine_count: 2,
      active_routine_count: 1,
    };
    const linkedRoutine = {
      id: 'rtn_linked_1',
      title: '采集今日 AI 头条',
      cron_expr: '0 8 * * *',
      sop_id: null,
      enabled: 1,
      next_run_at: '2099-01-01T08:00:00.000Z',
      last_run_at: nowIso,
      last_status: 'completed',
      kind: 'agent' as const,
      permission_mode: 'auto' as const,
      goal_id: 'goal_brief',
    };
    const pausedRoutine = {
      id: 'rtn_linked_2',
      title: '夜间归档',
      cron_expr: '0 22 * * *',
      sop_id: null,
      enabled: 0,
      next_run_at: '2099-01-01T22:00:00.000Z',
      last_run_at: nowIso,
      last_status: 'skipped_misfire',
      kind: 'agent' as const,
      permission_mode: 'ask' as const,
      goal_id: 'goal_brief',
    };
    const detail = {
      goal,
      subgoals: [],
      derived_status: 'scheduled',
      next_run_at: '2099-01-01T08:00:00.000Z',
      routine_count: 2,
      active_routine_count: 1,
      routines: [linkedRoutine, pausedRoutine],
      activity: [
        {
          id: 'run_headline_1',
          run_id: 'run_headline_1',
          kind: 'run',
          title: '采集今日 AI 头条',
          summary: '今日摘要已整理',
          status: 'completed',
          routine_id: 'rtn_linked_1',
          routine_title: '采集今日 AI 头条',
          routine_last_status: 'completed',
          trigger_source: 'scheduled',
          created_at: nowIso,
          updated_at: nowIso,
        },
      ],
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/goals/goal_brief/detail') return jsonResponse(detail);
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const onCreateRoutine = vi.fn(async () => undefined);
    const onCreateGoal = vi.fn(async () => undefined);
    const onPatchGoal = vi.fn(async () => undefined);
    const onInspectRoutine = vi.fn();
    const onInspectRun = vi.fn();
    render(
      <WatchWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[goal]}
        routines={[linkedRoutine, pausedRoutine]}
        runs={[]}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={onCreateGoal}
        onPatchGoal={onPatchGoal}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={onCreateRoutine}
        onInspectRoutine={onInspectRoutine}
        onInspectRun={onInspectRun}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^每日 AI 头条简报/ }));
    const detailDialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      expect(within(detailDialog).getByText('每日 AI 头条简报')).toBeTruthy();
    });
    expect(within(detailDialog).getByText('每天早上收集全网 AI 头条')).toBeTruthy();
    expect(within(detailDialog).getByText('追踪中')).toBeTruthy();
    expect(within(detailDialog).getByText('已排期')).toBeTruthy();
    expect(within(detailDialog).getAllByText(/下次/).length).toBeGreaterThanOrEqual(1);
    expect(within(detailDialog).getAllByText('采集今日 AI 头条').length).toBeGreaterThanOrEqual(2);
    expect(within(detailDialog).getByText('已启用')).toBeTruthy();
    expect(within(detailDialog).getByText(/每日 · 下次 .*上次已完成/)).toBeTruthy();
    expect(within(detailDialog).getByText(/上次已完成/)).toBeTruthy();
    expect(within(detailDialog).getByText('夜间归档')).toBeTruthy();
    expect(within(detailDialog).getByText('已暂停')).toBeTruthy();
    expect(within(detailDialog).getByText(/上次已略过/)).toBeTruthy();
    expect(within(detailDialog).getByText(/已完成 · 按时触发/)).toBeTruthy();

    fireEvent.click(
      within(detailDialog).getByRole('button', { name: '查看约定 采集今日 AI 头条' }),
    );
    expect(onInspectRoutine).toHaveBeenCalledWith('rtn_linked_1');
    fireEvent.click(
      within(detailDialog).getByRole('button', { name: '查看运行 采集今日 AI 头条' }),
    );
    expect(onInspectRun).toHaveBeenCalledWith('run_headline_1');

    fireEvent.change(within(detailDialog).getByPlaceholderText('添一个每日约定…'), {
      target: { value: '晨间推送' },
    });
    fireEvent.click(within(detailDialog).getByRole('button', { name: '提醒时间' }));
    const routineHourWheel = await waitFor(() =>
      within(document.body).getByRole('spinbutton', { name: '时' }),
    );
    let curH = Number(routineHourWheel.getAttribute('aria-valuenow') ?? '0');
    while (curH !== 8) {
      fireEvent.keyDown(routineHourWheel, { key: 'ArrowUp' });
      curH = (curH + 23) % 24;
    }
    const routineMinWheel = within(document.body).getByRole('spinbutton', { name: '分' });
    let curM = Number(routineMinWheel.getAttribute('aria-valuenow') ?? '0');
    while (curM !== 30) {
      fireEvent.keyDown(routineMinWheel, { key: curM < 30 ? 'ArrowDown' : 'ArrowUp' });
      curM = curM < 30 ? (curM + 1) % 60 : (curM + 59) % 60;
    }
    fireEvent.click(within(detailDialog).getByRole('button', { name: '添加定时约定' }));
    await waitFor(() => {
      expect(onCreateRoutine).toHaveBeenCalledWith({
        title: '晨间推送',
        cron_expr: '30 8 * * *',
        goal_id: 'goal_brief',
        thread_id: 'thread_branch',
      });
    });

    fireEvent.change(within(detailDialog).getByPlaceholderText('添一项子目标…'), {
      target: { value: '筛选 5 条核心头条' },
    });
    fireEvent.click(within(detailDialog).getByRole('button', { name: '新增子目标' }));
    await waitFor(() => {
      expect(onCreateGoal).toHaveBeenCalledWith({
        title: '筛选 5 条核心头条',
        parent_id: 'goal_brief',
        thread_id: 'thread_branch',
      });
    });
    expect(within(detailDialog).getByRole('button', { name: '归档' })).toBeTruthy();
    fireEvent.click(within(detailDialog).getByRole('button', { name: '标为已完成' }));
    expect(onPatchGoal).toHaveBeenCalledWith('goal_brief', { status: 'done' });
  });

  it('renders one-level tracker subgoal detail with provenance and non-clickable event timeline', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const currentState = {
      code: 'new_information' as const,
      label_zh: '有新结果',
      label_en: 'New result',
      reason_zh: '刚刚收到归档结果，打开看看即可',
      reason_en: 'A fresh archive result just arrived',
      attention: 'new_information' as const,
      provenance: {
        source: 'handoff' as const,
        ref_id: 'handoff_1',
        at: nowIso,
      },
    };
    const subgoal = {
      id: 'goal_child',
      kind: 'tracker' as const,
      parent_id: 'goal_parent',
      title: '整理胶片归档',
      subtitle: '把旧胶片的拍摄日期补全',
      status: 'active' as const,
      updated_at: nowIso,
      derived_status: 'active' as const,
      current_state: currentState,
    };
    const detail = {
      goal: subgoal,
      subgoals: [],
      routines: [],
      activity: [],
      events: [
        {
          id: 'evt_1',
          kind: 'event',
          title: '目标已更新',
          summary: '目标状态变更为活跃',
          status: 'completed',
          created_at: '2026-12-14T01:00:00.000Z',
        },
      ],
      derived_status: 'active',
      current_state: currentState,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/goals/goal_child/detail') return jsonResponse(detail);
        return jsonResponse({});
      }),
    );
    render(
      <WatchWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[{ ...subgoal, parent_id: null }]}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={async () => undefined}
        onPatchGoal={async () => undefined}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
      />,
    );
    expect(screen.getAllByText('追踪项').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: /^整理胶片归档/ }));
    const detailDialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      expect(within(detailDialog).getByText('整理胶片归档')).toBeTruthy();
    });
    expect(within(detailDialog).getByText('追踪项')).toBeTruthy();
    expect(within(detailDialog).getByText(/来源：结果/)).toBeTruthy();
    expect(
      within(detailDialog).getByText('子目标只有一层，需要新增时请挂到上一级目标下。'),
    ).toBeTruthy();
    expect(within(detailDialog).queryByPlaceholderText('添一项子目标…')).toBeNull();
    expect(within(detailDialog).queryByRole('button', { name: '一起拆子目标' })).toBeNull();
    expect(within(detailDialog).getByText('目标已更新')).toBeTruthy();
    expect(within(detailDialog).getByText(/动态 · 目标状态变更为活跃/)).toBeTruthy();
    expect(within(detailDialog).queryByRole('button', { name: '查看运行 目标已更新' })).toBeNull();
  });

  it('loads goal delete impact before enabling confirmation and lists linked routine names', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const goal = {
      id: 'goal_del',
      kind: 'goal' as const,
      parent_id: null,
      title: '待删除关注',
      subtitle: null,
      status: 'active' as const,
      updated_at: nowIso,
      derived_status: 'active' as const,
    };
    let resolveImpact: ((value: unknown) => void) | undefined;
    const impactPromise = new Promise<unknown>((resolve) => {
      resolveImpact = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/goals/goal_del/delete-impact') {
        const body = await impactPromise;
        return jsonResponse(body);
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const onDeleteGoal = vi.fn(async () => undefined);
    render(
      <WatchWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[goal]}
        routines={[]}
        runs={[]}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={async () => undefined}
        onPatchGoal={async () => undefined}
        onDeleteGoal={onDeleteGoal}
        onCreateRoutine={async () => undefined}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }));
    const confirmDialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(within(confirmDialog).getByText('删除这个关注？')).toBeTruthy();
    expect(within(confirmDialog).getByText('正在查看名下的约定…')).toBeTruthy();
    const disabledConfirm = within(confirmDialog).getByRole('button', {
      name: '确认删除',
    }) as HTMLButtonElement;
    expect(disabledConfirm.disabled).toBe(true);
    await act(async () => {
      resolveImpact?.({
        goal_id: 'goal_del',
        goal_ids: ['goal_del'],
        routine_count: 2,
        routines: [
          { id: 'rtn_a', title: '每日写作提醒', enabled: 1, closed_by_goal: false },
          { id: 'rtn_b', title: '夜间归档', enabled: 0, closed_by_goal: true },
        ],
      });
    });
    await waitFor(() => {
      expect(within(confirmDialog).getByText(/每日写作提醒/)).toBeTruthy();
      expect(within(confirmDialog).getByText(/夜间归档/)).toBeTruthy();
      expect(within(confirmDialog).getByText(/已收入收藏的成品仍会保留/)).toBeTruthy();
    });
    const enabledConfirm = within(confirmDialog).getByRole('button', {
      name: '确认删除',
    }) as HTMLButtonElement;
    expect(enabledConfirm.disabled).toBe(false);
    fireEvent.click(enabledConfirm);
    await waitFor(() => {
      expect(onDeleteGoal).toHaveBeenCalledWith('goal_del');
    });
  });

  it('shows closed routine state and reopens copy without the add-routine form on closed goals', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const closedGoal = {
      id: 'goal_closed',
      kind: 'goal' as const,
      parent_id: null,
      title: '收起的关注',
      subtitle: null,
      status: 'archived' as const,
      updated_at: nowIso,
      derived_status: 'archived' as const,
    };
    const closedRoutine = {
      id: 'rtn_closed',
      title: '随关注收起的约定',
      cron_expr: '0 9 * * *',
      sop_id: null,
      enabled: 0,
      next_run_at: '2099-01-01T09:00:00.000Z',
      kind: 'agent' as const,
      permission_mode: 'auto' as const,
      goal_id: 'goal_closed',
      paused_by: 'goal_lifecycle',
      resume_enabled: 1,
      closed_by_goal: true,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/goals/goal_closed/detail') {
          return jsonResponse({
            goal: closedGoal,
            subgoals: [],
            routines: [closedRoutine],
            activity: [],
            events: [],
            derived_status: 'archived',
          });
        }
        return jsonResponse({});
      }),
    );
    const onPatchGoal = vi.fn(async () => undefined);
    render(
      <WatchWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[closedGoal]}
        routines={[]}
        runs={[]}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={async () => undefined}
        onPatchGoal={onPatchGoal}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /已完成与归档 \(1\)/ }));
    fireEvent.click(screen.getByRole('button', { name: /^收起的关注/ }));
    const detailDialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      expect(within(detailDialog).getByText('随关注收起的约定')).toBeTruthy();
    });
    expect(within(detailDialog).getByText('随关注收起')).toBeTruthy();
    expect(within(detailDialog).getByText('约定已随关注收起，恢复关注后会自动打开。')).toBeTruthy();
    expect(within(detailDialog).queryByPlaceholderText('添一个每日约定…')).toBeNull();
    expect(within(detailDialog).getByRole('button', { name: '取消归档' })).toBeTruthy();
    expect(within(detailDialog).queryByRole('button', { name: '归档' })).toBeNull();
    expect(within(detailDialog).queryByRole('button', { name: '标为已完成' })).toBeNull();
    fireEvent.click(within(detailDialog).getByRole('button', { name: '取消归档' }));
    expect(onPatchGoal).toHaveBeenCalledWith('goal_closed', { status: 'active' });
  });

  it('shows collapsed verbatim commitment source with expand/copy and separates model notes', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const longSource = '请每天早上帮我整理读书笔记'.repeat(20) + ' 原文末尾';
    const detail = {
      routine: {
        id: 'rtn_source_detail',
        title: '晨读提醒',
        cron_expr: '0 9 * * *',
        sop_id: null,
        enabled: 1,
        next_run_at: '2099-01-01T09:00:00.000Z',
        kind: 'reminder' as const,
        permission_mode: 'auto' as const,
        source_text: longSource,
        source_message_id: 'msg_src_ui',
      },
      config: {
        intent: '模型补充：只整理与工作相关的部分',
        kind: 'reminder' as const,
        permission_mode: 'auto' as const,
        one_shot: false,
      },
      history: [],
    };
    const view = render(
      <CommitmentDetailDialog
        open
        detail={detail}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onToggleEnabled={async () => undefined}
        onChangePermission={async () => undefined}
        onEditInChat={() => undefined}
        onTriggerNow={async () => undefined}
        onDelete={async () => undefined}
        onInspectRun={() => undefined}
      />,
    );
    const dialog = view.container.querySelector('dialog') as HTMLElement;
    const sourceBox = within(dialog).getByTestId('commitment-source-text');
    expect(within(sourceBox).getByText(longSource)).toBeTruthy();
    const notesBox = within(dialog).getByTestId('commitment-model-notes');
    expect(within(notesBox).getByText('模型补充：只整理与工作相关的部分')).toBeTruthy();
    fireEvent.click(within(sourceBox).getByRole('button', { name: '展开全文' }));
    expect(within(sourceBox).getByRole('button', { name: '收起原文' })).toBeTruthy();
    fireEvent.click(within(sourceBox).getByRole('button', { name: '复制原文' }));
    expect(writeText).toHaveBeenCalledWith(longSource);
    await waitFor(() => {
      expect(within(sourceBox).getByRole('button', { name: '已复制' })).toBeTruthy();
    });
    view.unmount();

    const legacyDetail = {
      ...detail,
      routine: { ...detail.routine, id: 'rtn_legacy_detail', source_text: undefined },
    };
    const legacyView = render(
      <CommitmentDetailDialog
        open
        detail={legacyDetail}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onToggleEnabled={async () => undefined}
        onChangePermission={async () => undefined}
        onEditInChat={() => undefined}
        onTriggerNow={async () => undefined}
        onDelete={async () => undefined}
        onInspectRun={() => undefined}
      />,
    );
    const legacyDialog = legacyView.container.querySelector('dialog') as HTMLElement;
    expect(
      within(within(legacyDialog).getByTestId('commitment-source-text')).getByText(
        '模型补充：只整理与工作相关的部分',
      ),
    ).toBeTruthy();
    expect(within(legacyDialog).queryByTestId('commitment-model-notes')).toBeNull();
  });

  it('disables enable and run controls for a routine closed with its Watch item', () => {
    const detail = {
      routine: {
        id: 'rtn_closed_detail',
        title: '收起的写作约定',
        cron_expr: '0 9 * * *',
        sop_id: null,
        enabled: 0,
        next_run_at: '2099-01-01T09:00:00.000Z',
        kind: 'agent' as const,
        permission_mode: 'auto' as const,
        goal_id: 'goal_closed',
        paused_by: 'goal_lifecycle',
        resume_enabled: 1,
        closed_by_goal: true,
      },
      config: {
        intent: '每日写作提醒',
        kind: 'agent' as const,
        permission_mode: 'auto' as const,
        one_shot: false,
      },
      history: [],
      hidden_by_goal: true,
    };
    const renderResult = render(
      <CommitmentDetailDialog
        open
        detail={detail}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onToggleEnabled={async () => undefined}
        onChangePermission={async () => undefined}
        onEditInChat={() => undefined}
        onTriggerNow={async () => undefined}
        onDelete={async () => undefined}
        onInspectRun={() => undefined}
      />,
    );
    const dialog = renderResult.container.querySelector('dialog') as HTMLElement;
    expect(within(dialog).getByText('随关注收起')).toBeTruthy();
    expect(within(dialog).getByText('约定已随关注收起，恢复关注后会自动打开。')).toBeTruthy();
    const toggle = within(dialog).getByRole('switch', { name: '已启用' });
    expect(toggle.getAttribute('data-disabled')).not.toBeNull();
    const runNow = within(dialog).getByRole('button', { name: '立即运行' }) as HTMLButtonElement;
    expect(runNow.disabled).toBe(true);
  });

  it('shows quiet Watch detail empty states before the first routine or run', async () => {
    const goal = {
      id: 'goal_empty',
      kind: 'goal' as const,
      parent_id: null,
      title: '新关注',
      subtitle: '还没有安排',
      status: 'active' as const,
      updated_at: '2026-12-14T00:00:00.000Z',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/goals/goal_empty/detail') {
          return jsonResponse({
            goal,
            subgoals: [],
            routines: [],
            activity: [],
            derived_status: 'active',
            next_run_at: null,
          });
        }
        return jsonResponse({});
      }),
    );
    render(
      <WatchWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[goal]}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={async () => undefined}
        onPatchGoal={async () => undefined}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^新关注/ }));
    const detailDialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      expect(within(detailDialog).getByText('还没有挂上的约定。')).toBeTruthy();
      expect(within(detailDialog).getByText('还没有动态，第一次运行后会记在这里。')).toBeTruthy();
    });
  });

  it('auto-links standalone URLs in bubbles, converts long pastes into Composer blocks, and manages Collection Recycle Bin', () => {
    // 1. Standalone URL hyperlink in markdown without leaking trailing punctuation
    const mdNode = renderLiteraryMarkdown('https://ui.shadcn.com/，这个网页你能访问吗？');
    const mdView = render(<div>{mdNode}</div>);
    const link = mdView.container.querySelector('a') as HTMLAnchorElement | null;
    expect(link).toBeTruthy();
    expect(link?.getAttribute('href')).toBe('https://ui.shadcn.com/');
    expect(link?.getAttribute('target')).toBe('_blank');
    cleanup();

    // Metadata/HTML comments must never surface inside user-facing manuscripts or replies.
    const commented = render(
      <div>{renderLiteraryMarkdown('你希望安静。 <!-- inferred; source:clm_hidden -->')}</div>,
    );
    expect(commented.container.textContent).toContain('你希望安静。');
    expect(commented.container.textContent).not.toContain('inferred');
    expect(commented.container.textContent).not.toContain('clm_hidden');
    cleanup();

    // 2. ComposerDock converts >=600 char paste to snippet block & detects inline URL preview
    const onAddSnippetRef = vi.fn();
    const stagedRefs: ComposerContextRef[] = [
      {
        id: 'lib:lib_ref_1',
        kind: 'library',
        title: 'notes.md',
        subtitle: '2.1 KB',
        library_item_id: 'lib_ref_1',
      },
    ];
    const composerRender = render(
      <ComposerDock
        composerRef={{ current: null }}
        uploadInputRef={{ current: null }}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        value="看看 https://ui.shadcn.com/"
        stagedRefs={stagedRefs}
        stagedAttachments={[]}
        replyQuote={null}
        transientNote={null}
        recording={false}
        onChangeText={() => undefined}
        onTypingChange={() => undefined}
        onRemoveRef={() => undefined}
        onUpdateSnippetRef={() => undefined}
        onAddSnippetRef={onAddSnippetRef}
        onClearReplyQuote={() => undefined}
        onStageFiles={() => undefined}
        onRemoveAttachment={() => undefined}
        onToggleVoice={() => undefined}
        onSend={() => undefined}
        onKeyDown={() => undefined}
      />,
    );
    expect(within(composerRender.container).getByText('notes.md')).toBeTruthy();
    expect(within(composerRender.container).queryByText('ui.shadcn.com')).toBeNull();
    expect(composerRender.container.querySelector('.composer-refs-strip')).toBeNull();
    const ta = composerRender.container.querySelector('#ailoraComposer') as HTMLTextAreaElement;
    fireEvent.paste(ta, {
      clipboardData: {
        files: [],
        getData: () => 'A'.repeat(650),
      },
    });
    expect(onAddSnippetRef).toHaveBeenCalledTimes(1);

    // 3. CollectionWorkspace Recycle Bin shows 30-day trashed entries & triggers Restore
    const onRestoreBoard = vi.fn(async () => undefined);
    const colRender = render(
      <CollectionWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        resolvedTheme="cotton-paper"
        docked={false}
        boards={[]}
        libraryItems={[]}
        selectedBoardId={null}
        onSelectBoard={() => undefined}
        onToggleDock={() => undefined}
        onCiteToChat={() => undefined}
        onUploadFile={async () => undefined}
        onUpdateLibraryItem={async () => undefined}
        onDeleteLibraryItem={async () => undefined}
        onPatchBoard={async () => undefined}
        onReorderBoards={async () => undefined}
        onDeleteBoard={async () => undefined}
        trash={{
          retention_days: 30,
          boards: [
            {
              id: 'brd_trash_1',
              slug: 'trash-board',
              title: '旧日画板',
              icon: 'layout-grid',
              kind: 'html_app',
              pinned_to_rail: 0,
              sort_order: 1,
              config_json: '{}',
              archived_to_home_at: null,
              updated_at: '2026-12-12T08:00:00.000Z',
              deleted_at: '2026-12-13T08:00:00.000Z',
              days_remaining: 29,
            },
          ],
          library_items: [],
        }}
        onRestoreBoard={onRestoreBoard}
      />,
    );
    fireEvent.click(within(colRender.container).getByRole('button', { name: '管理收藏' }));
    fireEvent.click(within(colRender.container).getByRole('menuitem', { name: /回收站/ }));
    expect(within(colRender.container).getByText('旧日画板')).toBeTruthy();
    fireEvent.click(within(colRender.container).getByRole('button', { name: '放回收藏' }));
    expect(onRestoreBoard).toHaveBeenCalledWith('brd_trash_1');
  });

  it('keeps long pastes and reply quotes inside the composer and exposes copy/reply on messages', () => {
    const copy = getCopy('zh-CN');
    const onUpdateSnippetRef = vi.fn();
    const onClearReplyQuote = vi.fn();
    const composerRender = render(
      <ComposerDock
        composerRef={{ current: null }}
        uploadInputRef={{ current: null }}
        copy={copy}
        locale="zh-CN"
        value=""
        stagedRefs={[
          {
            id: 'snippet:1',
            kind: 'snippet',
            title: '第一行摘录',
            content: '第一行摘录\n第二行内容',
          },
        ]}
        stagedAttachments={[]}
        replyQuote={{ role: 'ailora', excerpt: '周六有空吗' }}
        transientNote={null}
        recording={false}
        onChangeText={() => undefined}
        onTypingChange={() => undefined}
        onRemoveRef={() => undefined}
        onUpdateSnippetRef={onUpdateSnippetRef}
        onAddSnippetRef={() => undefined}
        onClearReplyQuote={onClearReplyQuote}
        onStageFiles={() => undefined}
        onRemoveAttachment={() => undefined}
        onToggleVoice={() => undefined}
        onSend={() => undefined}
        onKeyDown={() => undefined}
      />,
    );
    const token = composerRender.container.querySelector('.composer-token');
    expect(token).toBeTruthy();
    expect(token?.closest('.composer-pill')).toBeTruthy();
    expect(composerRender.container.querySelector('.composer-quote')?.textContent).toContain(
      '周六有空吗',
    );
    fireEvent.click(composerRender.container.querySelector('.composer-token-main')!);
    const editor = composerRender.container.querySelector(
      '.composer-token-editor-field',
    ) as HTMLTextAreaElement;
    expect(editor).toBeTruthy();
    fireEvent.change(editor, { target: { value: '改过的摘录' } });
    fireEvent.click(within(composerRender.container).getByText('改好了'));
    expect(onUpdateSnippetRef).toHaveBeenCalledWith('snippet:1', '改过的摘录');
    fireEvent.click(
      within(composerRender.container).getByRole('button', { name: copy.composerClearReply }),
    );
    expect(onClearReplyQuote).toHaveBeenCalledTimes(1);

    const onReplyToMessage = vi.fn();
    const message = {
      id: 'msg_1',
      thread_id: 'thread_main',
      role: 'user' as const,
      content_json: JSON.stringify({
        text: '这周六去看展',
        quote: { message_id: 'msg_0', role: 'ailora', excerpt: '周六有空吗' },
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-14T08:00:00.000Z',
    };
    const snippetMessage = {
      id: 'msg_2',
      thread_id: 'thread_main',
      role: 'user' as const,
      content_json: JSON.stringify({
        text: '看这段',
        refs: [
          {
            id: 'snippet:s1',
            kind: 'snippet',
            title: '摘录',
            content: '这是一段很长的摘录内容，用来确认发送后仍以引文块呈现。',
          },
        ],
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-14T08:01:00.000Z',
    };
    const chatRender = render(
      <ChatStream
        threadId="thread_main"
        messages={[message, snippetMessage]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月十四日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
        onReplyToMessage={onReplyToMessage}
      />,
    );
    expect(chatRender.container.querySelector('.bubble-quote')?.textContent).toContain(
      '周六有空吗',
    );
    expect(
      chatRender.container.querySelector('.bubble-refs-strip .bubble-quote')?.textContent,
    ).toContain('这是一段很长的摘录内容');
    // Desktop right-click is NOT hijacked: the native browser menu stays available for
    // cross-bubble selection copy, while copy/reply live on the hover action bar.
    const bubble = chatRender.container.querySelector('.bubble-paper')!;
    const contextEvent = createEvent.contextMenu(bubble, { clientX: 200, clientY: 200 });
    fireEvent(bubble, contextEvent);
    expect(contextEvent.defaultPrevented).toBe(false);
    const firstRow = chatRender.container.querySelector('[data-message-id="msg_1"]') as HTMLElement;
    fireEvent.click(within(firstRow).getByRole('button', { name: '回复' }));
    expect(onReplyToMessage).toHaveBeenCalledWith({
      message_id: 'msg_1',
      role: 'user',
      excerpt: '这周六去看展',
    });
  });

  it('surfaces corrupt model configuration in Settings and recovers after saving a new provider', async () => {
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const fixtures = makeDefaultApiFixtures();
    const settingsCopy = getSettingsCopy('zh-CN');
    let putPayload: { providers_v2: unknown } | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/session') return jsonResponse(fixtures.session);
      if (url === '/api/settings') return jsonResponse(fixtures.settings);
      if (url === '/api/character') return jsonResponse(fixtures.character);
      if (url.startsWith('/api/threads?')) return jsonResponse({ items: fixtures.threads });
      if (url.startsWith('/api/threads/thread_main/messages')) {
        return jsonResponse({
          items: fixtures.messagesByThread.thread_main,
          next_cursor: null,
          active_stream: null,
        });
      }
      if (url === '/api/runs') return jsonResponse({ items: fixtures.runs });
      if (url === '/api/routines') return jsonResponse({ routines: fixtures.routines });
      if (url === '/api/requests') return jsonResponse({ items: fixtures.requests });
      if (url === '/api/goals') return jsonResponse({ items: fixtures.goals });
      if (url === '/api/boards') return jsonResponse({ items: fixtures.boards });
      if (url === '/api/library') return jsonResponse({ items: fixtures.library });
      if (url === '/api/identity/files') return jsonResponse({ items: fixtures.identityDocs });
      if (url === '/api/devices') return jsonResponse({ items: fixtures.devices });
      if (url === '/api/models/config') {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { providers_v2: unknown };
          putPayload = body;
          return jsonResponse({
            ok: true,
            vault_unlocked: true,
            configured_handles: [],
            providers_v2: body.providers_v2,
          });
        }
        return jsonResponse(
          {
            error: {
              code: 'ERR_MODEL_CONFIG_CORRUPT',
              message: 'corrupted model config',
              retryable: false,
              trace_id: 'tr_corrupt_model_config',
            },
          },
          500,
        );
      }
      if (url.startsWith('/api/sync/events')) return jsonResponse({ items: [], next_seq: 1 });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('昨夜案头归拢妥帖，只留一盏纸灯。')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    await waitFor(() => {
      expect(document.querySelector('dialog.ailora-dialog-settings')).toBeTruthy();
    });
    const dlg = document.querySelector('dialog.ailora-dialog-settings') as HTMLElement;
    fireEvent.click(within(dlg).getByRole('tab', { name: '模型' }));
    await waitFor(() => {
      expect(within(dlg).getByText(settingsCopy.models.configLoadErrorTitle)).toBeTruthy();
    });
    expect(within(dlg).getByText(settingsCopy.models.configLoadErrorDesc)).toBeTruthy();

    // Saving a replacement provider overwrites the corrupt config and clears the error banner.
    fireEvent.click(
      within(dlg).getByRole('button', { name: settingsCopy.models.addCustomProvider }),
    );
    await waitFor(() => {
      expect(putPayload).not.toBeNull();
    });
    await waitFor(() => {
      expect(within(dlg).queryByText(settingsCopy.models.configLoadErrorTitle)).toBeNull();
    });
  });
});

describe('Wave 2 UI — delivery groups, plan checklist footprint & request detail', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal = function showModalStub(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function closeStub(this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
    Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(ailoraApi, 'getLibraryPreview').mockRejectedValue(new Error('offline'));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function deliveryItems(count: number, workerLabel?: string) {
    return Array.from({ length: count }, (_, idx) => ({
      library_item_id: `lib_${idx + 1}`,
      title: `文档${idx + 1}.md`,
      kind: 'markdown',
      mime_type: 'text/markdown',
      bytes: 128 + idx,
      ...(workerLabel ? { worker_label: workerLabel } : {}),
    }));
  }

  function renderDeliveryMessage(
    items: ReturnType<typeof deliveryItems>,
    options: {
      readonly onOpenAttachment?: (id: string) => void;
      readonly onReplyToMessage?: (payload: { excerpt: string; role: string }) => void;
    } = {},
  ) {
    const copy = getCopy('zh-CN');
    const message = {
      id: 'msg_delivery',
      thread_id: 'thread_main',
      role: 'ailora' as const,
      content_json: JSON.stringify({
        text: '写好了，都放在下面。',
        // Legacy attachments mirror the same items; UI must not render duplicates.
        attachments: items.map((it) => ({
          library_item_id: it.library_item_id,
          title: it.title,
          mime_type: it.mime_type ?? 'text/markdown',
          artifact_kind: it.kind,
          bytes: it.bytes ?? 0,
        })),
        blocks: [
          {
            type: 'delivery_group',
            group_id: 'dg_test',
            run_id: 'run_1',
            items,
          },
        ],
      }),
      client_mutation_id: null,
      run_id: 'run_1',
      unread: 0,
      created_at: '2026-12-14T08:00:00.000Z',
    };
    return render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月十四日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
        onOpenAttachment={options.onOpenAttachment}
        onReplyToMessage={options.onReplyToMessage}
      />,
    );
  }

  it('renders 1 full card and 2-3 independent cards without duplicating legacy attachments', () => {
    const single = renderDeliveryMessage(deliveryItems(1));
    expect(single.container.querySelectorAll('.deliverable-doc-card')).toHaveLength(1);
    cleanup();

    const pair = deliveryItems(2, 'Ailora');
    const two = renderDeliveryMessage(pair);
    expect(two.container.querySelectorAll('.deliverable-doc-card')).toHaveLength(2);
    expect(two.container.querySelector('.delivery-group-grid')?.getAttribute('data-count')).toBe(
      '2',
    );
    expect(two.container.querySelector('.delivery-group')?.getAttribute('data-total')).toBe('2');
    expect(screen.queryByRole('button', { name: /查看全部/ })).toBeNull();
    cleanup();

    const three = renderDeliveryMessage(deliveryItems(3));
    expect(three.container.querySelectorAll('.deliverable-doc-card')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: /查看全部/ })).toBeNull();
  });

  it('renders standalone HTML file blocks as existing document cards with the existing download menu and original bytes', async () => {
    // Pure helper maps delivery_group items and standalone file blocks without mutating or
    // deduplicating by id (contract correctness guarantees one presentation, not display dedupe).
    expect(
      collectDeliveryItems([
        {
          type: 'delivery_group',
          group_id: 'dg_same',
          run_id: 'run_1',
          items: [{ library_item_id: 'lib_same', title: '同.html', kind: 'html_preview' }],
        },
        {
          type: 'file',
          title: '同.html',
          mime_type: 'text/html',
          library_item_id: 'lib_same',
        },
      ]),
    ).toHaveLength(2);
    expect(
      collectDeliveryItems([{ type: 'file', title: '无附件.html', mime_type: 'text/html' }]),
    ).toHaveLength(0);

    const copy = getCopy('zh-CN');
    const rawA = '<!doctype html><html><body><h1>第一份</h1></body></html>';
    const rawB = '<!doctype html><html><body><h1>第二份</h1></body></html>';
    const rawC = '<!doctype html><html><body><h1>第三份</h1></body></html>';
    const rawById: Record<string, string> = {
      lib_html_a: rawA,
      lib_html_b: rawB,
      lib_html_c: rawC,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      const match = /^\/api\/library\/(lib_html_[abc])\/raw$/.exec(url);
      if (match?.[1] && rawById[match[1]] !== undefined) {
        return new Response(rawById[match[1]], {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(ailoraApi, 'getLibraryPreview').mockResolvedValue(null as never);
    const capturedBlobs: Blob[] = [];
    const downloads: string[] = [];
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        capturedBlobs.push(blob);
        return 'blob:mock-html';
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download);
    });
    const renderFiles = (files: readonly Record<string, unknown>[]) => {
      const message = {
        id: 'msg_html_files',
        thread_id: 'thread_main',
        role: 'ailora' as const,
        content_json: JSON.stringify({
          text: '三份网页文件都在下面。',
          blocks: files,
        }),
        client_mutation_id: null,
        run_id: null,
        unread: 0,
        created_at: '2026-12-14T08:00:00.000Z',
      };
      return render(
        <ChatStream
          threadId="thread_main"
          messages={[message]}
          streamingText={null}
          copy={copy}
          locale="zh-CN"
          timezone="Asia/Shanghai"
          chapterDate="十二月十四日"
          onResolveChoice={() => undefined}
          onApproveSlip={() => undefined}
          onSelectThemeFromSlip={() => undefined}
        />,
      );
    };
    try {
      const fileBlocks = [
        {
          type: 'file',
          title: '一.html',
          mime_type: 'text/html',
          bytes: rawA.length,
          library_item_id: 'lib_html_a',
        },
        {
          type: 'file',
          title: '二.html',
          mime_type: 'text/html',
          bytes: rawB.length,
          library_item_id: 'lib_html_b',
        },
        {
          type: 'file',
          title: '三.html',
          mime_type: 'text/html',
          bytes: rawC.length,
          library_item_id: 'lib_html_c',
        },
      ];
      const rendered = renderFiles(fileBlocks);
      expect(rendered.container.querySelectorAll('.deliverable-doc-card')).toHaveLength(3);
      expect(rendered.container.querySelectorAll('.board-preview-card')).toHaveLength(0);
      const trigger = within(rendered.container).getByRole('button', { name: '下载成果' });
      expect(trigger.className).toContain('bubble-download-trigger');
      fireEvent.click(trigger);
      const menu = screen.getByRole('menu', { name: '下载成果' });
      const labels = within(menu)
        .getAllByRole('menuitem')
        .map((node) => node.textContent);
      expect(labels).toEqual(['打包下载原文件（ZIP）']);
      fireEvent.click(within(menu).getAllByRole('menuitem')[0]!);
      await waitFor(() => {
        expect(downloads).toHaveLength(1);
      });
      const fetchedUrls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(fetchedUrls).toEqual(
        expect.arrayContaining([
          '/api/library/lib_html_a/raw',
          '/api/library/lib_html_b/raw',
          '/api/library/lib_html_c/raw',
        ]),
      );
      cleanup();

      // A single HTML file block offers the existing original-HTML download and preserves
      // the exact raw .html bytes and filename.
      const single = renderFiles([fileBlocks[0]!]);
      expect(single.container.querySelectorAll('.deliverable-doc-card')).toHaveLength(1);
      fireEvent.click(within(single.container).getByRole('button', { name: '下载成果' }));
      const singleMenu = screen.getByRole('menu', { name: '下载成果' });
      const singleItems = within(singleMenu).getAllByRole('menuitem');
      expect(singleItems[0]?.textContent).toBe('下载 HTML 文件');
      fireEvent.click(singleItems[0]!);
      await waitFor(() => {
        expect(capturedBlobs.length).toBeGreaterThan(0);
      });
      const downloaded = capturedBlobs.at(-1)!;
      expect(await downloaded.text()).toBe(rawA);
      expect(downloads.at(-1)).toBe('一.html');
    } finally {
      anchorClick.mockRestore();
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: originalCreate,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: originalRevoke,
      });
      vi.unstubAllGlobals();
    }
  });

  it('removes inline expand controls from delivered documents and opens the reader on card click', async () => {
    const onOpenAttachment = vi.fn();
    vi.spyOn(ailoraApi, 'getLibraryPreview').mockResolvedValue({
      kind: 'text',
      text: '# 留一盏灯\n\n夜里留灯，是给自己的温柔。',
      truncated: false,
    } as never);
    const rendered = renderDeliveryMessage(deliveryItems(2), { onOpenAttachment });
    await waitFor(() => {
      expect(rendered.container.textContent).toContain('夜里留灯');
    });
    expect(screen.queryByRole('button', { name: /展开|收起|预览/ })).toBeNull();
    expect(rendered.container.textContent).not.toContain('展开');
    expect(rendered.container.querySelectorAll('.deliverable-doc-card')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '打开 文档1.md' }));
    expect(onOpenAttachment).toHaveBeenCalledWith('lib_1');
  });

  it('shows three peer actions on delivery-only bubbles with adaptive multi-file ZIP download options', () => {
    const onReplyToMessage = vi.fn();
    const rendered = renderDeliveryMessage(deliveryItems(2), { onReplyToMessage });
    const actions = rendered.container.querySelector('.bubble-actions');
    expect(actions).toBeTruthy();
    const copyBtn = within(actions as HTMLElement).getByRole('button', { name: '复制' });
    const replyBtn = within(actions as HTMLElement).getByRole('button', { name: '回复' });
    const downloadBtn = within(actions as HTMLElement).getByRole('button', { name: '下载成果' });
    expect(copyBtn.className).toContain('bubble-action-btn');
    expect(replyBtn.className).toContain('bubble-action-btn');
    expect(downloadBtn.className).toContain('bubble-download-trigger');
    fireEvent.click(replyBtn);
    expect(onReplyToMessage).toHaveBeenCalledWith(
      expect.objectContaining({ excerpt: '写好了，都放在下面。' }),
    );
    fireEvent.click(downloadBtn);
    const menu = screen.getByRole('menu', { name: '下载成果' });
    const labels = within(menu)
      .getAllByRole('menuitem')
      .map((node) => node.textContent);
    expect(labels).toEqual([
      '打包下载原文件（ZIP）',
      '打包下载为 HTML（ZIP）',
      '打包下载为 PDF（ZIP）',
    ]);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: '下载成果' })).toBeNull();
  });

  it('offers type-specific download formats for a single deliverable', () => {
    cleanup();
    const md = renderDeliveryMessage(deliveryItems(1));
    fireEvent.click(within(md.container).getByRole('button', { name: '下载成果' }));
    expect(
      within(screen.getByRole('menu', { name: '下载成果' }))
        .getAllByRole('menuitem')
        .map((node) => node.textContent),
    ).toEqual(['下载 Markdown 文件', '下载 HTML 文件', '下载 PDF 文件']);
    cleanup();

    const xlsx = renderDeliveryMessage([
      {
        library_item_id: 'lib_sheet',
        title: '账目.xlsx',
        kind: 'table',
        mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        bytes: 2048,
      },
    ]);
    fireEvent.click(within(xlsx.container).getByRole('button', { name: '下载成果' }));
    expect(
      within(screen.getByRole('menu', { name: '下载成果' }))
        .getAllByRole('menuitem')
        .map((node) => node.textContent),
    ).toEqual(['下载 Excel 文件', '下载 CSV 文件', '下载 HTML 文件', '下载 PDF 文件']);
  });

  it('offers only the original source-file download for code deliverables', () => {
    const code = renderDeliveryMessage([
      {
        library_item_id: 'lib_code',
        title: 'reader.mjs',
        kind: 'file',
        mime_type: 'application/octet-stream',
        bytes: 1024,
      },
    ]);
    fireEvent.click(within(code.container).getByRole('button', { name: '下载成果' }));
    expect(
      within(screen.getByRole('menu', { name: '下载成果' }))
        .getAllByRole('menuitem')
        .map((node) => node.textContent),
    ).toEqual(['下载源码文件']);
    cleanup();

    const mixed = renderDeliveryMessage([
      ...deliveryItems(1),
      {
        library_item_id: 'lib_code_mixed',
        title: 'reader.py',
        kind: 'file',
        mime_type: 'text/x-python',
        bytes: 1024,
      },
    ]);
    fireEvent.click(within(mixed.container).getByRole('button', { name: '下载成果' }));
    expect(
      within(screen.getByRole('menu', { name: '下载成果' }))
        .getAllByRole('menuitem')
        .map((node) => node.textContent),
    ).toEqual(['打包下载原文件（ZIP）']);
  });

  it('offers delivery downloads from the touch long-press menu', async () => {
    const rendered = renderDeliveryMessage(deliveryItems(1));
    const bubble = rendered.container.querySelector('.bubble-paper') as HTMLElement;
    const touchDown = createEvent.pointerDown(bubble, { clientX: 12, clientY: 12 });
    Object.defineProperty(touchDown, 'pointerType', { value: 'touch' });
    fireEvent(bubble, touchDown);
    await waitFor(() => {
      expect(screen.getByRole('menu')).toBeTruthy();
    });
    const downloadEntry = within(screen.getByRole('menu')).getByRole('menuitem', {
      name: '下载成果',
    });
    fireEvent.click(downloadEntry);
    expect(
      within(screen.getByRole('menu', { name: '下载成果' }))
        .getAllByRole('menuitem')
        .map((node) => node.textContent),
    ).toEqual(['下载 Markdown 文件', '下载 HTML 文件', '下载 PDF 文件']);
  });

  it('unwraps server restore envelopes so restored library items and boards stay usable', async () => {
    const now = '2026-12-14T00:00:00.000Z';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/library/lib_restore_1/restore') {
        return jsonResponse({
          ok: true,
          item: {
            id: 'lib_restore_1',
            source_run_id: null,
            title: '恢复的文章.md',
            artifact_kind: 'markdown',
            mime_type: 'text/markdown',
            bytes: 128,
            created_at: now,
          },
        });
      }
      if (url === '/api/boards/brd_restore_1/restore') {
        return jsonResponse({
          ok: true,
          board: {
            id: 'brd_restore_1',
            slug: 'restored-board',
            title: '恢复的应用',
            icon: 'layout-grid',
            kind: 'html_app',
            pinned_to_rail: 0,
            sort_order: 0,
            config_json: '{}',
            archived_to_home_at: null,
            updated_at: now,
          },
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const item = await ailoraApi.restoreLibraryItem('lib_restore_1');
      expect(item.id).toBe('lib_restore_1');
      expect(item.title).toBe('恢复的文章.md');
      expect((item as unknown as { item?: unknown }).item).toBeUndefined();
      const board = await ailoraApi.restoreBoard('brd_restore_1');
      expect(board.id).toBe('brd_restore_1');
      expect(board.title).toBe('恢复的应用');
      expect((board as unknown as { board?: unknown }).board).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('collapses 4+ deliverables to the first three cards with a “还有 N 份 · 查看全部” overlay and worker groups', () => {
    const mixed = [
      ...deliveryItems(2, 'Ailora').map((it, i) => ({ ...it, library_item_id: `a_${i}` })),
      ...deliveryItems(6, '子智能体·插画').map((it, i) => ({
        ...it,
        library_item_id: `b_${i}`,
      })),
    ];
    const rendered = renderDeliveryMessage(mixed);
    expect(rendered.container.querySelectorAll('.deliverable-doc-card')).toHaveLength(3);
    const moreBtn = screen.getByRole('button', { name: '还有 5 份 · 查看全部' });
    fireEvent.click(moreBtn);
    const overlay = screen.getByRole('dialog', { name: '全部成果' });
    expect(within(overlay).getAllByText('Ailora').length).toBeGreaterThanOrEqual(1);
    expect(within(overlay).getAllByText('子智能体·插画').length).toBeGreaterThanOrEqual(1);
    expect(overlay.querySelectorAll('.deliverable-doc-card')).toHaveLength(8);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '全部成果' })).toBeNull();
  });

  it('renders board_preview as a live sandboxed app preview labeled 应用, never 画板', async () => {
    const getRawSpy = vi
      .spyOn(ailoraApi, 'getLibraryRawText')
      .mockResolvedValue('<html><body><main id="planner">Calm Planner</main></body></html>');
    const copy = getCopy('zh-CN');
    const message = {
      id: 'msg_board_preview',
      thread_id: 'thread_main',
      role: 'ailora' as const,
      content_json: JSON.stringify({
        text: '应用已经做好了。',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_planner',
            slug: 'planner',
            title: '静心清单',
            library_item_id: 'lib_app_1',
            summary: '可交互应用，点击卡片即可打开使用。',
          },
        ],
      }),
      client_mutation_id: null,
      run_id: 'run_1',
      unread: 0,
      created_at: '2026-12-14T08:00:00.000Z',
    };
    const onOpenBoard = vi.fn();
    const rendered = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月十四日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
        onOpenBoard={onOpenBoard}
      />,
    );
    await waitFor(() => {
      expect(rendered.container.querySelector('iframe.board-preview-frame')).toBeTruthy();
    });
    const iframe = rendered.container.querySelector(
      'iframe.board-preview-frame',
    ) as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe(MICRO_CARD_SANDBOX);
    expect(iframe.getAttribute('srcdoc')).toContain('Calm Planner');
    expect(iframe.getAttribute('srcdoc')).toContain('Content-Security-Policy');
    expect(iframe.getAttribute('srcdoc')).toContain(`content="${MICRO_CARD_CSP}"`);
    expect(getRawSpy).toHaveBeenCalledWith('lib_app_1');
    const card = rendered.container.querySelector('.board-preview-card') as HTMLElement;
    const cardShell = rendered.container.querySelector('.board-preview-3d-shell') as HTMLElement;
    expect(cardShell.textContent).toContain('应用');
    expect(cardShell.textContent).not.toContain('画板');
    expect(card.getAttribute('aria-label')).toContain('打开应用');
    fireEvent.click(card);
    expect(onOpenBoard).toHaveBeenCalledWith('brd_planner');
  });

  it('renders historical env_unavailable board previews and delivery groups gracefully without retired pending-check badges', async () => {
    vi.spyOn(ailoraApi, 'getLibraryRawText').mockResolvedValue(
      '<html><body><main>Pending App</main></body></html>',
    );
    const copy = getCopy('zh-CN');
    const message = {
      id: 'msg_pending_delivery',
      thread_id: 'thread_main',
      role: 'ailora' as const,
      content_json: JSON.stringify({
        text: '应用已经存好。',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_pending',
            slug: 'pending',
            title: '素笺三篇',
            library_item_id: 'lib_pending_app',
            summary: '先打开看看。',
            acceptance_status: 'env_unavailable',
          },
          {
            type: 'delivery_group',
            group_id: 'dg_pending',
            run_id: 'run_pending',
            acceptance_status: 'env_unavailable',
            items: deliveryItems(1),
          },
        ],
      }),
      client_mutation_id: null,
      run_id: 'run_pending',
      unread: 0,
      created_at: '2026-12-14T08:00:00.000Z',
    };
    const rendered = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月十四日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    const card = rendered.container.querySelector('.board-preview-card') as HTMLElement;
    const cardShell = rendered.container.querySelector('.board-preview-3d-shell') as HTMLElement;
    expect(card.getAttribute('aria-label')).toBe(`${copy.chat.openApp} 素笺三篇`);
    expect(cardShell.querySelector('.board-preview-pending')).toBeNull();
    const group = rendered.container.querySelector('.delivery-group') as HTMLElement;
    expect(group.getAttribute('data-acceptance-status')).toBeNull();
    expect(group.querySelector('.delivery-group-pending')).toBeNull();
  });

  it('injects the board bridge bootstrap before user head scripts', () => {
    const html = buildSandboxedBoardDocument(
      'brd_bridge_order',
      'Bridge order',
      '<!doctype html><html><head><script>window.started = true;</script></head><body><main>ok</main></body></html>',
      'cotton-paper',
    );
    const bridgeIndex = html.indexOf('window.__AILORA_BOARD_STATE__');
    const userScriptIndex = html.indexOf('window.started = true;');
    expect(bridgeIndex).toBeGreaterThanOrEqual(0);
    expect(userScriptIndex).toBeGreaterThan(bridgeIndex);
  });

  it('renders the plan checklist with expandable evidence and worker groups, falling back for old runs', () => {
    const copy = getCopy('zh-CN');
    const detail = {
      run: {
        id: 'run_plan',
        thread_id: 'thread_main',
        title: '三份 Markdown 文档：春、夏、秋',
        mode: 'react',
        status: 'running',
        current_round: 1,
        max_rounds: 12,
        created_at: '2026-12-14T08:00:00.000Z',
        updated_at: '2026-12-14T08:05:00.000Z',
        completed_at: null,
      },
      steps: [],
      child_runs: [],
      deliverables: [],
      footprint: {
        run_id: 'run_plan',
        status: 'running',
        has_plan: true,
        plan_version: 1,
        acceptance_status: 'unknown',
        worker: {
          id: 'run_plan',
          label: 'Ailora',
          role: 'lead',
          run_id: 'run_plan',
          status: 'running',
          title: '三份 Markdown 文档',
        },
        plan: {
          total: 5,
          done: 1,
          running: 1,
          failed: 0,
          blocked: 0,
          skipped: 0,
          pending: 3,
          current_step_id: 'ps_2',
          current_step_title: '写完春篇',
          percent: 20,
        },
        steps: [
          {
            id: 'ps_1',
            seq: 0,
            title: '拟出三份文档的题纲',
            summary: '确定春夏秋三篇的角度',
            status: 'done',
            raw_status: 'done',
            acceptance_criterion: null,
            started_at: '2026-12-14T08:00:00.000Z',
            finished_at: '2026-12-14T08:01:00.000Z',
            updated_at: '2026-12-14T08:01:00.000Z',
            worker_id: 'run_plan',
            evidence: [],
          },
          {
            id: 'ps_2',
            seq: 1,
            title: '写完春篇',
            summary: '写出春篇正文',
            status: 'running',
            raw_status: 'running',
            acceptance_criterion: '正文完整并保存',
            started_at: '2026-12-14T08:01:00.000Z',
            finished_at: null,
            updated_at: '2026-12-14T08:02:00.000Z',
            worker_id: 'run_plan',
            evidence: [
              {
                id: 'ev_1',
                step_index: 0,
                name: '写入《春.md》',
                capability: 'worker.write',
                tool_name: 'write',
                status: 'succeeded',
                detail_md: '正文已写入《春.md》并收进收藏。',
                started_at: '2026-12-14T08:01:30.000Z',
                finished_at: '2026-12-14T08:02:00.000Z',
                worker_id: 'run_plan',
                worker_label: 'Ailora',
                approval_state: null,
                output_ref: '春.md',
              },
            ],
          },
          {
            id: 'ps_3',
            seq: 2,
            title: '写完夏篇',
            summary: null,
            status: 'pending',
            raw_status: 'pending',
            acceptance_criterion: null,
            started_at: null,
            finished_at: null,
            updated_at: '2026-12-14T08:00:00.000Z',
            worker_id: 'run_plan',
            evidence: [],
          },
          {
            id: 'ps_4',
            seq: 3,
            title: '写完秋篇',
            summary: null,
            status: 'pending',
            raw_status: 'pending',
            acceptance_criterion: null,
            started_at: null,
            finished_at: null,
            updated_at: '2026-12-14T08:00:00.000Z',
            worker_id: 'run_plan',
            evidence: [],
          },
          {
            id: 'ps_5',
            seq: 4,
            title: '核对并收进收藏',
            summary: null,
            status: 'pending',
            raw_status: 'pending',
            acceptance_criterion: null,
            started_at: null,
            finished_at: null,
            updated_at: '2026-12-14T08:00:00.000Z',
            worker_id: 'run_plan',
            evidence: [],
          },
        ],
        workers: [
          {
            id: 'run_plan',
            label: 'Ailora',
            role: 'lead',
            run_id: 'run_plan',
            status: 'running',
            title: '三份文档',
          },
          {
            id: 'child_1',
            label: '子智能体·校对',
            role: 'subagent',
            run_id: 'child_1',
            status: 'completed',
            title: '校对',
          },
        ],
        child_runs: [
          {
            run_id: 'child_1',
            title: '校对',
            status: 'completed',
            worker: {
              id: 'child_1',
              label: '子智能体·校对',
              role: 'subagent',
              run_id: 'child_1',
              status: 'completed',
              title: '校对',
            },
            plan: {
              total: 1,
              done: 1,
              running: 0,
              failed: 0,
              blocked: 0,
              skipped: 0,
              pending: 0,
              current_step_id: null,
              current_step_title: null,
              percent: 100,
            },
            has_plan: true,
            steps: [
              {
                id: 'cps_1',
                seq: 0,
                title: '核对三份文稿错别字',
                summary: '逐字校对',
                status: 'done',
                raw_status: 'done',
                acceptance_criterion: null,
                started_at: '2026-12-14T08:02:00.000Z',
                finished_at: '2026-12-14T08:03:00.000Z',
                updated_at: '2026-12-14T08:03:00.000Z',
                worker_id: 'child_1',
                evidence: [],
              },
            ],
            evidence: [],
          },
        ],
        legacy_steps: [],
      },
    } as unknown as RunDetailPayload;

    const rendered = render(
      <FootprintDetailDialog
        open
        detail={detail}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onStopRun={() => undefined}
      />,
    );
    const dialog = rendered.container.querySelector('dialog') as HTMLDialogElement;
    for (const title of [
      '拟出三份文档的题纲',
      '写完春篇',
      '写完夏篇',
      '写完秋篇',
      '核对并收进收藏',
    ]) {
      expect(within(dialog).getAllByText(title).length).toBeGreaterThanOrEqual(1);
    }
    expect(within(dialog).getAllByText('子智能体·校对').length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getAllByText('核对三份文稿错别字').length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByText(/正文完整并保存/)).toBeTruthy();
    expect(within(dialog).getByText(/已做好 1\/5 步/)).toBeTruthy();
    expect(within(dialog).getAllByText('正在做').length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).queryByText('未完成')).toBeNull();
    // Evidence collapses by default and expands on click.
    expect(within(dialog).queryByText('正文已写入《春.md》并收进收藏。')).toBeNull();
    fireEvent.click(within(dialog).getByText('写入《春.md》').closest('button')!);
    expect(within(dialog).getByText('正文已写入《春.md》并收进收藏。')).toBeTruthy();
    cleanup();

    const legacyDetail = {
      run: {
        ...detail.run,
        id: 'run_legacy',
        title: '旧任务',
        status: 'completed',
      },
      steps: [
        {
          id: 'old_step_1',
          run_id: 'run_legacy',
          step_index: 0,
          name: '旧的执行步骤',
          capability: 'worker.write',
          status: 'succeeded',
          error_code: null,
          detail_md: '旧任务的原始记录',
          started_at: '2026-12-14T08:00:00.000Z',
          finished_at: '2026-12-14T08:01:00.000Z',
        },
      ],
      child_runs: [],
      deliverables: [],
    } as unknown as RunDetailPayload;
    const legacy = render(
      <FootprintDetailDialog
        open
        detail={legacyDetail}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onStopRun={() => undefined}
      />,
    );
    const legacyDialog = legacy.container.querySelector('dialog') as HTMLDialogElement;
    expect(within(legacyDialog).getByText('执行记录')).toBeTruthy();
    expect(within(legacyDialog).getByText('旧的执行步骤')).toBeTruthy();
  });

  it('renders request detail with chosen answers and proposal approve/reject actions', () => {
    const copy = getCopy('zh-CN');
    const baseDetail = {
      id: 'msg_req_card',
      source_kind: 'card' as const,
      title: '挑一盏灯',
      subtitle: '今晚想用哪盏灯？',
      status: 'answered' as const,
      thread_id: 'thread_main',
      message_id: 'msg_req_card',
      expires_at: null,
      created_at: '2026-12-14T08:00:00.000Z',
      decided_at: '2026-12-14T08:05:00.000Z',
      questions: [
        {
          id: 'q1',
          prompt: '今晚想用哪盏灯？',
          kind: 'single_select' as const,
          required: true,
          options: [
            { id: 'warm', label: '暖黄纸灯' },
            { id: 'white', label: '素白台灯' },
          ],
        },
      ],
      answers: { q1: 'warm' },
      approval: null,
      proposal: null,
      run: { id: 'run_1', title: '整理灯册', status: 'completed' },
      thread: { id: 'thread_main', title: 'Ailora' },
    };
    const qRender = render(
      <RequestDetailDialog
        open
        detail={baseDetail}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
        onOpenRun={() => undefined}
      />,
    );
    const qDialog = qRender.container.querySelector('dialog') as HTMLDialogElement;
    expect(within(qDialog).getAllByText('今晚想用哪盏灯？').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(within(qDialog).getByRole('button', { name: copy.chat.seeOtherOptions }));
    const options = qDialog.querySelectorAll('li[data-selected]');
    expect(options).toHaveLength(2);
    expect(options[0]?.getAttribute('data-selected')).toBe('true');
    expect(options[1]?.getAttribute('data-selected')).toBe('false');
    expect(within(qDialog).getByText(/递出/)).toBeTruthy();
    expect(within(qDialog).getByText(/有了着落/)).toBeTruthy();
    expect(within(qDialog).queryByText(/定于/)).toBeNull();
    expect(within(qDialog).queryByText(/有效至/)).toBeNull();
    expect(within(qDialog).getByText(/你选的是/)).toBeTruthy();
    expect(
      within(qDialog).getByText('暖黄纸灯', { selector: '.request-answer-text' }),
    ).toBeTruthy();
    expect(within(qDialog).getByText('关联的事情')).toBeTruthy();
    cleanup();

    const legacyAnswerRender = render(
      <RequestDetailDialog
        open
        detail={{
          ...baseDetail,
          id: 'msg_legacy_answer',
          questions: [],
          answers: { new_name: '小萝' },
          source_kind: 'card',
        }}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
      />,
    );
    const legacyDialog = legacyAnswerRender.container.querySelector('dialog') as HTMLDialogElement;
    expect(within(legacyDialog).getByText('名字：小萝')).toBeTruthy();
    expect(legacyDialog.textContent ?? '').not.toContain('{"new_name"');
    cleanup();

    const decisionAnswerRender = render(
      <RequestDetailDialog
        open
        detail={{
          ...baseDetail,
          id: 'msg_decision_answer',
          questions: [],
          answers: { decision: 'ask_first' },
          source_kind: 'card',
        }}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
      />,
    );
    const decisionDialog = decisionAnswerRender.container.querySelector(
      'dialog',
    ) as HTMLDialogElement;
    expect(decisionDialog.textContent ?? '').toContain('只创建，每次先问我');
    expect(decisionDialog.textContent ?? '').not.toContain('ask_first');
    cleanup();

    const selectedValueRender = render(
      <RequestDetailDialog
        open
        detail={{
          ...baseDetail,
          id: 'msg_selected_value',
          questions: [],
          answers: null,
          selected_value: 'allow_auto',
          source_kind: 'card',
        }}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
      />,
    );
    const selectedValueDialog = selectedValueRender.container.querySelector(
      'dialog',
    ) as HTMLDialogElement;
    expect(selectedValueDialog.textContent ?? '').toContain('允许并创建');
    expect(selectedValueDialog.textContent ?? '').not.toContain('allow_auto');
    cleanup();

    const selectedLabelRender = render(
      <RequestDetailDialog
        open
        detail={{
          ...baseDetail,
          id: 'msg_selected_label',
          questions: [],
          answers: null,
          selected_label: 'ask_first',
          source_kind: 'card',
        }}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
      />,
    );
    const selectedLabelDialog = selectedLabelRender.container.querySelector(
      'dialog',
    ) as HTMLDialogElement;
    expect(selectedLabelDialog.textContent ?? '').toContain('只创建，每次先问我');
    expect(selectedLabelDialog.textContent ?? '').not.toContain('ask_first');
    cleanup();

    const questionFallbackRender = render(
      <RequestDetailDialog
        open
        detail={{
          ...baseDetail,
          id: 'msg_question_fallback',
          questions: [
            {
              id: 'decision',
              prompt: '要怎样安排？',
              kind: 'single_select',
              required: true,
              options: [],
            },
          ],
          answers: null,
          selected_value: 'allow_auto',
          source_kind: 'card',
        }}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
      />,
    );
    const questionFallbackDialog = questionFallbackRender.container.querySelector(
      'dialog',
    ) as HTMLDialogElement;
    expect(
      within(questionFallbackDialog).getByText('允许并创建', {
        selector: '.request-answer-text',
      }),
    ).toBeTruthy();
    expect(questionFallbackDialog.textContent ?? '').not.toContain('allow_auto');
    cleanup();

    const englishValueRender = render(
      <RequestDetailDialog
        open
        detail={{
          ...baseDetail,
          id: 'msg_english_value',
          questions: [],
          answers: null,
          selected_value: 'allow_auto',
          source_kind: 'card',
        }}
        loading={false}
        locale="en-US"
        timezone="Asia/Shanghai"
        copy={getCopy('en-US')}
        onClose={() => undefined}
      />,
    );
    const englishValueDialog = englishValueRender.container.querySelector(
      'dialog',
    ) as HTMLDialogElement;
    expect(englishValueDialog.textContent ?? '').toContain('Allow and create');
    expect(englishValueDialog.textContent ?? '').not.toContain('allow_auto');
    cleanup();

    const onDecideProposal = vi.fn(async () => undefined);
    const proposalRender = render(
      <RequestDetailDialog
        open
        detail={{
          ...baseDetail,
          id: 'pp_1',
          source_kind: 'proposal',
          title: '关于「心性」的一处修改提议',
          subtitle: '最近聊天里希望我多一点玩笑',
          status: 'pending',
          decided_at: null,
          questions: [],
          answers: null,
          proposal: {
            id: 'pp_1',
            doc_key: 'SOUL.md',
            base_sha256: 'abc',
            proposed_content_md: '# 心性',
            diff_md: '- 静水流深\n+ 静水流深，偶尔也添一点俏皮。',
            reason_md: '最近聊天里希望我多一点玩笑',
            status: 'pending',
            decided_at: null,
          },
        }}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
        onDecideProposal={onDecideProposal}
      />,
    );
    const pDialog = proposalRender.container.querySelector('dialog') as HTMLDialogElement;
    expect(within(pDialog).getByText(/^关于「心性」的修改$/)).toBeTruthy();
    fireEvent.click(within(pDialog).getByRole('button', { name: '同意修改' }));
    expect(onDecideProposal).toHaveBeenCalledWith('pp_1', 'approve');
    fireEvent.click(within(pDialog).getByRole('button', { name: '暂不改动' }));
    expect(onDecideProposal).toHaveBeenCalledWith('pp_1', 'reject');
  });
  it('bulk-selects Collection and Trash items for trash, restore, and confirmed permanent delete', async () => {
    const onBulkTrash = vi.fn(async () => undefined);
    const onBulkRestore = vi.fn(async () => undefined);
    const onBulkPermanentDelete = vi.fn(async () => undefined);
    const nowIso = '2026-12-14T00:00:00.000Z';
    const board = {
      id: 'brd_bulk_1',
      slug: 'bulk-board',
      title: '案头便笺',
      icon: 'layout-grid',
      kind: 'html_app' as const,
      pinned_to_rail: 0,
      sort_order: 0,
      config_json: '{}',
      archived_to_home_at: null,
      updated_at: nowIso,
    };
    const item = {
      id: 'lib_bulk_1',
      source_run_id: null,
      title: '整理稿.md',
      artifact_kind: 'markdown' as const,
      mime_type: 'text/markdown',
      bytes: 128,
      created_at: nowIso,
    };
    const commonProps = {
      copy: getCopy('zh-CN'),
      locale: 'zh-CN' as const,
      timezone: 'Asia/Shanghai',
      resolvedTheme: 'cotton-paper' as const,
      docked: false,
      selectedBoardId: null,
      onSelectBoard: () => undefined,
      onToggleDock: () => undefined,
      onCiteToChat: () => undefined,
      onUploadFile: async () => undefined,
      onUpdateLibraryItem: async () => undefined,
      onDeleteLibraryItem: async () => undefined,
      onPatchBoard: async () => undefined,
      onReorderBoards: async () => undefined,
      onDeleteBoard: async () => undefined,
      onBulkTrash,
      onBulkRestore,
      onBulkPermanentDelete,
    };

    const landing = render(
      <CollectionWorkspace {...commonProps} boards={[board]} libraryItems={[item]} />,
    );
    fireEvent.click(within(landing.container).getByRole('button', { name: '管理收藏' }));
    fireEvent.click(within(landing.container).getByRole('menuitem', { name: '选择' }));
    fireEvent.click(within(landing.container).getByRole('button', { name: '案头便笺' }));
    fireEvent.click(within(landing.container).getByRole('button', { name: '整理稿.md' }));
    expect(within(landing.container).getByText('已选 2')).toBeTruthy();
    const trashBtn = landing.container.querySelector(
      '[data-bulk-action="trash"]',
    ) as HTMLButtonElement;
    expect(trashBtn.disabled).toBe(false);
    fireEvent.click(trashBtn);
    await waitFor(() => {
      expect(onBulkTrash).toHaveBeenCalledWith({
        boardIds: ['brd_bulk_1'],
        libraryItemIds: ['lib_bulk_1'],
      });
    });
    cleanup();

    const onSelectItemSpy = vi.fn();
    const onSelectBoardSpy = vi.fn();
    function FallbackHarness() {
      const [selItem, setSelItem] = useState<string | null>('lib_entry_fb');
      const [selBoard, setSelBoard] = useState<string | null>(null);
      return (
        <CollectionWorkspace
          {...commonProps}
          boards={[{ ...board, entry_library_item_id: 'lib_entry_fb' }]}
          libraryItems={[item]}
          selectedBoardId={selBoard}
          selectedItemId={selItem}
          onSelectBoard={(id) => {
            onSelectBoardSpy(id);
            setSelBoard(id);
          }}
          onSelectItem={(id) => {
            onSelectItemSpy(id);
            setSelItem(id);
          }}
        />
      );
    }
    const fb = render(<FallbackHarness />);
    const fbBackBtn = within(fb.container).getByRole('button', { name: '返回' });
    expect(fbBackBtn.getAttribute('title')).toBe('案头便笺');
    expect(onSelectItemSpy).not.toHaveBeenCalledWith(null);
    fireEvent.click(fbBackBtn);
    expect(onSelectBoardSpy).toHaveBeenCalledWith(null);
    expect(onSelectItemSpy).toHaveBeenCalledWith(null);
    cleanup();

    const trashRender = render(
      <CollectionWorkspace
        {...commonProps}
        boards={[]}
        libraryItems={[item]}
        trash={{
          retention_days: 30,
          boards: [
            {
              ...board,
              deleted_at: '2026-12-13T00:00:00.000Z',
              days_remaining: 29,
            },
          ],
          library_items: [
            {
              ...item,
              deleted_at: '2026-12-13T00:00:00.000Z',
              days_remaining: 29,
            },
          ],
        }}
      />,
    );
    fireEvent.click(within(trashRender.container).getByRole('button', { name: '管理收藏' }));
    fireEvent.click(within(trashRender.container).getByRole('menuitem', { name: /回收站/ }));
    fireEvent.click(within(trashRender.container).getByRole('button', { name: '选择' }));
    fireEvent.click(within(trashRender.container).getByText('案头便笺'));
    fireEvent.click(within(trashRender.container).getByText('整理稿.md'));
    const restoreBtn = trashRender.container.querySelector(
      '[data-bulk-action="restore"]',
    ) as HTMLButtonElement;
    fireEvent.click(restoreBtn);
    await waitFor(() => {
      expect(onBulkRestore).toHaveBeenCalledWith({
        boardIds: ['brd_bulk_1'],
        libraryItemIds: ['lib_bulk_1'],
      });
    });
    // Selection exits after a bulk action; re-enter select mode and confirm permanent delete.
    await waitFor(() => {
      expect(within(trashRender.container).getByRole('button', { name: '选择' })).toBeTruthy();
    });
    fireEvent.click(within(trashRender.container).getByRole('button', { name: '选择' }));
    fireEvent.click(within(trashRender.container).getByText('案头便笺'));
    fireEvent.click(within(trashRender.container).getByText('整理稿.md'));
    fireEvent.click(
      trashRender.container.querySelector(
        '[data-bulk-action="permanent_delete"]',
      ) as HTMLButtonElement,
    );
    expect(
      within(trashRender.container).getByText('彻底删除后无法恢复，确定要清理这些项目吗？'),
    ).toBeTruthy();
    expect(onBulkPermanentDelete).not.toHaveBeenCalled();
    fireEvent.click(
      trashRender.container.querySelector(
        '[data-bulk-action="confirm_delete"]',
      ) as HTMLButtonElement,
    );
    await waitFor(() => {
      expect(onBulkPermanentDelete).toHaveBeenCalledWith({
        boardIds: ['brd_bulk_1'],
        libraryItemIds: ['lib_bulk_1'],
      });
    });
    cleanup();

    const failingTrash = vi.fn(async () => {
      throw new Error('offline');
    });
    const failRender = render(
      <CollectionWorkspace
        {...commonProps}
        boards={[board]}
        libraryItems={[item]}
        onBulkTrash={failingTrash}
      />,
    );
    fireEvent.click(within(failRender.container).getByRole('button', { name: '管理收藏' }));
    fireEvent.click(within(failRender.container).getByRole('menuitem', { name: '选择' }));
    fireEvent.click(within(failRender.container).getByRole('button', { name: '案头便笺' }));
    fireEvent.click(
      failRender.container.querySelector('[data-bulk-action="trash"]') as HTMLButtonElement,
    );
    await waitFor(() => {
      expect(within(failRender.container).getByText('批量操作没有完成，请稍后再试。')).toBeTruthy();
    });
    expect(within(failRender.container).getByText('已选 1')).toBeTruthy();
  });
});

describe('ADR-0037 UI guardrails — scope-grant slip, watch acceptance label, approval copy', () => {
  it('offers server autonomy grants on approval slips and sends only the selected offer id', () => {
    const copy = getCopy('zh-CN');
    const onApproveSlip = vi.fn();
    const nowIso = '2026-12-16T08:00:00.000Z';
    const readOffer = {
      offer_id: 'off_read',
      kind: 'read_source',
      title_zh: '以后读取 example.com',
      title_en: 'Read example.com',
      description_zh: '以后读取 example.com 的页面不再问我；其他网站仍会先问。',
      description_en: 'Reading pages from example.com will not ask again.',
      details_zh: ['来源：example.com', '只读，不会提交或修改内容'],
      details_en: ['Source: example.com', 'Read-only; nothing is submitted or changed'],
      risk_note_zh: '随时可在 设置 → 权限与凭据 收回',
      risk_note_en: 'Withdraw anytime in Settings',
      grant: {
        kind: 'read_source',
        scope: { connector: 'http', destinations: ['example.com'] },
        constraints: {},
      },
      expires_at: null,
      max_actions: null,
    };
    const message = {
      id: 'msg_scope',
      thread_id: 'thread_main',
      role: 'card' as const,
      content_json: JSON.stringify({
        id: 'msg_scope',
        card_id: 'crd_scope',
        kind: 'approval',
        card_kind: 'approval',
        approval_id: 'apr_scope',
        title: '读取 example.com 的页面内容',
        prompt: '读取 example.com 的页面内容',
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        risk_tier: 'medium',
        autonomy_offers: [readOffer],
        status: 'pending',
      }),
      client_mutation_id: null,
      run_id: 'run_scope',
      unread: 0,
      created_at: nowIso,
    };
    const renderCard = (card = message) =>
      render(
        <ChatStream
          threadId="thread_main"
          messages={[card]}
          streamingText={null}
          copy={copy}
          locale="zh-CN"
          timezone="Asia/Shanghai"
          chapterDate="十二月十六日"
          onResolveChoice={() => undefined}
          onApproveSlip={onApproveSlip}
          onSelectThemeFromSlip={() => undefined}
          onReplyToMessage={() => undefined}
        />,
      );

    renderCard();
    expect(
      document.querySelector('.ephemeral-slip')?.getAttribute('data-questionnaire'),
    ).toBeNull();
    expect(document.querySelector('.ephemeral-slip')?.getAttribute('data-offer-slip')).toBe('true');
    const toggle = screen.getByRole('button', { name: copy.chat.approvalOfferToggle });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('以后读取 example.com')).toBeNull();
    fireEvent.click(toggle);
    const radio = screen.getByRole('radio', { name: /以后读取 example\.com/ });
    fireEvent.click(radio);
    expect(screen.getByText('只读，不会提交或修改内容')).toBeTruthy();
    expect(screen.getByText('随时可在 设置 → 权限与凭据 收回')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '这一次准行' }));
    expect(onApproveSlip).toHaveBeenCalledWith('msg_scope', 'apr_scope', 'approved', 'once', {
      rememberOfferId: 'off_read',
    });

    cleanup();
    onApproveSlip.mockClear();
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: '这一次准行' }));
    expect(onApproveSlip).toHaveBeenCalledWith(
      'msg_scope',
      'apr_scope',
      'approved',
      'once',
      undefined,
    );

    cleanup();
    onApproveSlip.mockClear();
    const highRiskMessage = {
      ...message,
      id: 'msg_high',
      content_json: JSON.stringify({
        id: 'msg_high',
        card_id: 'crd_high',
        kind: 'approval',
        card_kind: 'approval',
        approval_id: 'apr_high',
        title: '确认支付 $12.5 给 Bookshop',
        prompt: '确认支付 $12.5 给 Bookshop',
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        risk_tier: 'high',
        payment_reconfirm: true,
        autonomy_offers: [readOffer],
        status: 'pending',
      }),
    };
    renderCard(highRiskMessage);
    expect(
      document.querySelector('.ephemeral-slip')?.getAttribute('data-questionnaire'),
    ).toBeNull();
    expect(document.querySelector('.ephemeral-slip')?.getAttribute('data-offer-slip')).toBeNull();
    expect(screen.queryByRole('button', { name: copy.chat.approvalOfferToggle })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: copy.chat.confirmAndPay }));
    expect(onApproveSlip).toHaveBeenCalledWith(
      'msg_high',
      'apr_high',
      'approved',
      'once',
      undefined,
    );

    cleanup();
    const enCopy = getCopy('en-US');
    render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={enCopy}
        locale="en-US"
        timezone="Asia/Shanghai"
        chapterDate="December 16"
        onResolveChoice={() => undefined}
        onApproveSlip={onApproveSlip}
        onSelectThemeFromSlip={() => undefined}
        onReplyToMessage={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: enCopy.chat.approvalOfferToggle }));
    fireEvent.click(screen.getByRole('radio', { name: /Read example\.com/ }));
    expect(screen.getByText('Read-only; nothing is submitted or changed')).toBeTruthy();
    expect(screen.getByText('Withdraw anytime in Settings')).toBeTruthy();
    expect(screen.queryByText('以后读取 example.com')).toBeNull();
    expect(screen.queryByText('只读，不会提交或修改内容')).toBeNull();
  });

  it('renders the routine setup trust card with project scope details and explicit handover choices', () => {
    const copy = getCopy('zh-CN');
    const onDecideRoutineSetup = vi.fn();
    const message = {
      id: 'msg_trust',
      thread_id: 'thread_main',
      role: 'card' as const,
      content_json: JSON.stringify({
        id: 'msg_trust',
        card_id: 'crd_routine_trust',
        kind: 'routine_setup',
        title: '每日晨间简报',
        prompt: '按「每天 08:00」自动办理「每日晨间简报」吗？',
        risk_tier: 'medium',
        autonomy_offers: [
          {
            offer_id: 'off_project',
            kind: 'project',
            title_zh: '在这个项目里自己来',
            title_en: 'Take care of this project',
            description_zh: '在这个项目里读写、运行测试或提交改动时，不再问我。',
            description_en: 'Read, edit, test, or commit inside this project without asking.',
            details_zh: ['项目：每日晨间简报', '只在这个项目的工作区里'],
            details_en: ['Project: Morning brief', 'Only inside this project workspace'],
            risk_note_zh: '随时可在 设置 → 权限与凭据 收回',
            risk_note_en: 'Withdraw anytime in Settings',
            grant: {
              kind: 'project',
              scope: { target_kind: 'goal_workspace', goal_id: 'gol_brief' },
              constraints: {},
            },
            expires_at: null,
            max_actions: null,
          },
        ],
        status: 'pending',
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: '2026-12-16T08:00:00.000Z',
    };
    const renderCard = () =>
      render(
        <ChatStream
          threadId="thread_main"
          messages={[message]}
          streamingText={null}
          copy={copy}
          locale="zh-CN"
          timezone="Asia/Shanghai"
          chapterDate="十二月十六日"
          onResolveChoice={() => undefined}
          onApproveSlip={vi.fn()}
          onDecideRoutineSetup={onDecideRoutineSetup}
          onSelectThemeFromSlip={() => undefined}
          onReplyToMessage={() => undefined}
        />,
      );
    renderCard();
    expect(
      document.querySelector('.ephemeral-slip')?.getAttribute('data-questionnaire'),
    ).toBeNull();
    expect(document.querySelector('.ephemeral-slip')?.getAttribute('data-offer-slip')).toBe('true');
    expect(screen.getByText(copy.chat.trustEyebrow)).toBeTruthy();
    expect(screen.getByText('要不要把「每日晨间简报」这件事交给 Ailora 自己照看？')).toBeTruthy();
    expect(screen.getByText(copy.chat.trustScopeHeading)).toBeTruthy();
    expect(screen.getByText(copy.chat.trustProjectScope)).toBeTruthy();
    expect(screen.getByText(copy.chat.trustWhatStillAsks)).toBeTruthy();
    const detailsToggle = screen.getByRole('button', { name: copy.chat.trustSeeDetails });
    expect(detailsToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('项目：每日晨间简报')).toBeNull();
    fireEvent.click(detailsToggle);
    expect(screen.getByText('项目：每日晨间简报')).toBeTruthy();
    expect(screen.getAllByText(copy.chat.trustWithdrawHint).length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: copy.chat.trustHandOver }));
    expect(onDecideRoutineSetup).toHaveBeenCalledWith(
      'msg_trust',
      'crd_routine_trust',
      'allow_auto',
    );
    cleanup();
    onDecideRoutineSetup.mockClear();
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: copy.chat.trustAskEveryTime }));
    expect(onDecideRoutineSetup).toHaveBeenCalledWith(
      'msg_trust',
      'crd_routine_trust',
      'ask_first',
    );
  });

  it('labels acceptance watch findings honestly and hides internal sandbox paths in request detail', () => {
    const copy = getCopy('zh-CN');
    const nowIso = '2026-12-16T08:00:00.000Z';
    const detail = {
      run: {
        id: 'run_watch_1',
        thread_id: 'thread_main',
        title: '整理应用',
        status: 'failed',
        updated_at: nowIso,
      },
      steps: [],
      child_runs: [],
      deliverables: [],
      watch_findings: [
        {
          id: 'wf_accept',
          run_id: 'run_watch_1',
          concern: 'acceptance',
          severity: 'warn',
          summary: '验收检查未通过',
          status: 'open',
          created_at: nowIso,
        },
      ],
      watch_signals: [],
    } as unknown as RunDetailPayload;
    const footprint = render(
      <FootprintDetailDialog
        open
        detail={detail}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onStopRun={() => undefined}
      />,
    );
    const footprintDialog = footprint.container.querySelector('dialog') as HTMLDialogElement;
    expect(within(footprintDialog).getByText('需要你复核结果')).toBeTruthy();
    expect(within(footprintDialog).queryByText('验收未通过')).toBeNull();
    expect(within(footprintDialog).queryByText('等待确认时间较长')).toBeNull();
    cleanup();

    const requestDetail = {
      id: 'msg_req_sandbox',
      source_kind: 'approval' as const,
      title: '在任务工作区里执行一步',
      subtitle: '审批',
      status: 'pending' as const,
      thread_id: 'thread_main',
      message_id: 'msg_req_sandbox',
      expires_at: null,
      created_at: nowIso,
      decided_at: null,
      questions: [],
      answers: null,
      approval: {
        id: 'apr_sandbox',
        connector: 'mcp:ext_1',
        destination: 'tasks/run_abc',
        use_case: 'worker_shell_exec',
        impact_summary: '通过外部工具「日历」执行一步操作',
        script_preview: null,
        scope: 'once',
        risk_tier: 'medium',
        status: 'pending',
        expires_at: null,
        decided_at: null,
        consumed_at: null,
        granted_by_device_id: null,
      },
      proposal: null,
      run: null,
      thread: { id: 'thread_main', title: 'Ailora', kind: 'main' },
    };
    const reqRender = render(
      <RequestDetailDialog
        open
        detail={requestDetail}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
        onOpenRun={() => undefined}
      />,
    );
    const reqDialog = reqRender.container.querySelector('dialog') as HTMLDialogElement;
    // Raw connector ids and internal workspace paths never render; human labels do.
    expect(within(reqDialog).queryByText(/mcp:ext_1/)).toBeNull();
    expect(within(reqDialog).queryByText(/tasks\/run_abc/)).toBeNull();
    expect(within(reqDialog).getAllByText(/外部工具/).length).toBeGreaterThanOrEqual(1);
    expect(within(reqDialog).getByText(/这次任务的工作区/)).toBeTruthy();

    reqRender.unmount();
    const packageRequestDetail = {
      ...requestDetail,
      id: 'msg_req_package',
      title: '安装项目依赖',
      approval: {
        ...requestDetail.approval,
        id: 'apr_package',
        connector: 'sandbox',
        destination: 'left-pad · pnpm（依赖集 01234567）',
        destination_label_zh: 'left-pad · pnpm（依赖集 01234567）',
        destination_label_en: 'left-pad · pnpm (deps 01234567)',
        use_case: 'worker_package_install',
        impact_summary: '安装项目依赖（pnpm · left-pad）',
      },
    };
    const pkgRender = render(
      <RequestDetailDialog
        open
        detail={packageRequestDetail}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
        onOpenRun={() => undefined}
      />,
    );
    const pkgDialog = pkgRender.container.querySelector('dialog') as HTMLDialogElement;
    expect(within(pkgDialog).getByText(/left-pad · pnpm（依赖集 01234567）/)).toBeTruthy();
    expect(within(pkgDialog).queryByText(/package:pnpm/)).toBeNull();
  });
});

describe('ADR-0062/0063 Web UI — Plugins page, plugin cards and MCP elicitation forms', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });
  const nowIso = '2026-12-18T08:00:00.000Z';
  const mcpComponent: PluginComponentRecord = {
    plugin_name: 'demo-plugin',
    component_type: 'mcp',
    component_key: 'demo',
    source_path: 'mcp.json#mcpServers.demo',
    display_name: 'demo',
    digest: 'b'.repeat(64),
    enabled: true,
    status: 'needs_approval',
    config: {
      transport: 'streamable_http',
      command_or_url: 'https://mcp.example.com/mcp',
      elicitation_policy: 'approval_gated',
      default_risk_tier: 'medium',
    },
    allowed_tools: [],
    egress_domains: ['mcp.example.com'],
    vetting_status: null,
    quarantine_reason: null,
    approval_state: 'pending',
    approved_digest: null,
    usage_count: 0,
    success_count: 0,
    failure_count: 0,
    score: 0,
    created_at: nowIso,
    updated_at: nowIso,
  };
  const demoPlugin: PluginRecord = {
    name: 'demo-plugin',
    display_name: 'Demo 插件',
    description: '示范插件',
    version: '1.0.0',
    source_type: 'url',
    source_ref: 'https://example.com/demo.zip',
    archive_sha256: 'c'.repeat(64),
    manifest_sha256: 'd'.repeat(64),
    enabled: true,
    status: 'needs_approval',
    installed_at: nowIso,
    updated_at: nowIso,
    built_in: false,
    components: [mcpComponent],
  };
  const builtinPlugin: PluginRecord = {
    name: 'ailora-builtin',
    display_name: 'Ailora 内置技能',
    description: '内置技能',
    version: '1.0.0',
    source_type: 'builtin',
    manifest_sha256: 'e'.repeat(64),
    enabled: true,
    status: 'ready',
    installed_at: nowIso,
    updated_at: nowIso,
    built_in: true,
    components: [],
  };

  it('renders the unified Plugins settings page without ailora-builtin or manual forms, supporting audit, detail approval, and confirmed toggles', async () => {
    const onNotify = vi.fn();
    const onTogglePlugin = vi.fn(async () => undefined);
    const onDeletePlugin = vi.fn(async () => undefined);
    const onPluginComponentAction = vi.fn(async () => undefined);
    const onPatchPluginComponent = vi.fn(async () => undefined);
    const onAuditPlugins = vi.fn(async () => ({
      ok: true,
      plugins: 1,
      components: 1,
      quarantined: [],
      invalid: [],
      unavailable: [],
    }));

    render(
      <PluginsSection
        locale="zh-CN"
        plugins={[demoPlugin, builtinPlugin]}
        onTogglePlugin={onTogglePlugin}
        onDeletePlugin={onDeletePlugin}
        onPluginComponentAction={onPluginComponentAction}
        onPatchPluginComponent={onPatchPluginComponent}
        onAuditPlugins={onAuditPlugins}
        onNotify={onNotify}
      />,
    );

    // ADR-0124 WS2: zero synthetic ailora-builtin clutter and zero manual import/MCP forms.
    expect(screen.queryByText('系统内置')).toBeNull();
    expect(screen.queryByText('Ailora 内置技能')).toBeNull();
    expect(screen.queryByText('ailora-builtin')).toBeNull();
    expect(screen.queryByTestId('plugin-import-disclosure-trigger')).toBeNull();
    expect(screen.queryByTestId('plugin-import-form')).toBeNull();
    expect(screen.queryByTestId('mcp-add-form')).toBeNull();

    const list = screen.getByTestId('unified-plugins-list');
    expect(within(list).getByTestId('plugin-item-demo-plugin')).toBeTruthy();
    expect(within(list).getByText('Demo 插件')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '检查' }));
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toContain('1 个插件、1 个组件');
    });

    // Open plugin detail to approve pending component with explicit second confirmation.
    fireEvent.click(within(screen.getByTestId('plugin-item-demo-plugin')).getByText('Demo 插件'));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    await waitFor(() => {
      expect(screen.getByText('批准组件「demo」？')).toBeTruthy();
    });
    expect(onPluginComponentAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认批准' }));
    await waitFor(() => {
      expect(onPluginComponentAction).toHaveBeenCalledWith('demo-plugin', 'mcp', 'demo', 'approve');
    });

    // Plugin-level behavior change is a switch behind a second confirmation.
    fireEvent.click(screen.getByRole('switch', { name: 'Demo 插件' }));
    await waitFor(() => {
      expect(screen.getByText('禁用「Demo 插件」？')).toBeTruthy();
    });
    expect(onTogglePlugin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认禁用' }));
    await waitFor(() => {
      expect(onTogglePlugin).toHaveBeenCalledWith('demo-plugin', false);
    });
  });

  it('shows component usage stats and marks stdio elicitation policy as unsupported read-only', async () => {
    const stdioComponent: PluginComponentRecord = {
      ...mcpComponent,
      component_key: 'local',
      display_name: 'Local MCP',
      status: 'ready',
      approval_state: 'approved',
      approved_digest: 'b'.repeat(64),
      approved_at: nowIso,
      config: {
        transport: 'stdio_sandbox',
        command_or_url: 'node',
        elicitation_policy: 'deny',
        default_risk_tier: 'medium',
      },
      usage_count: 3,
      success_count: 2,
      failure_count: 1,
      score: 0.67,
      last_used_at: nowIso,
    };
    const plugin: PluginRecord = {
      ...demoPlugin,
      status: 'ready',
      components: [stdioComponent],
    };
    const noop = vi.fn(async () => undefined);
    render(
      <PluginsSection
        locale="zh-CN"
        plugins={[plugin]}
        onTogglePlugin={noop}
        onDeletePlugin={noop}
        onPluginComponentAction={noop}
        onPatchPluginComponent={noop}
        onAuditPlugins={async () => ({
          ok: true,
          plugins: 1,
          components: 1,
          quarantined: [],
          invalid: [],
          unavailable: [],
        })}
        onNotify={() => undefined}
      />,
    );
    fireEvent.click(within(screen.getByTestId('plugin-item-demo-plugin')).getByText('Demo 插件'));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });
    expect(screen.getByTestId('plugin-component-usage').textContent).toContain('使用 3 次');
    expect(screen.getByTestId('plugin-component-usage').textContent).toContain('成功 2');
    expect(screen.queryByLabelText('补充信息策略')).toBeNull();
    expect(screen.getByText('不支持')).toBeTruthy();
    expect(screen.getByText(/本地 stdio 传输不支持补充信息请求/)).toBeTruthy();
  });

  it('asks for confirmation before submitting an elicitation answer in slips and request detail', async () => {
    const copy = getCopy('zh-CN');
    const onApproveSlip = vi.fn();
    const message = {
      id: 'msg_elic',
      thread_id: 'thread_main',
      role: 'card' as const,
      content_json: JSON.stringify({
        id: 'msg_elic',
        card_id: 'crd_elic',
        kind: 'approval',
        card_kind: 'approval',
        approval_id: 'apr_elic',
        title: '外部工具请求补充信息',
        prompt: 'Please provide your email',
        connector: 'mcp:demo',
        destination: 'mcp.example.com',
        use_case: 'mcp_elicitation',
        status: 'pending',
        elicitation: {
          server_id: 'demo',
          server_name: 'Demo HTTP',
          tool_name: 'read_doc',
          mode: 'form',
          message: 'Please provide your email',
          requested_schema: {
            type: 'object',
            properties: { email: { type: 'string', title: 'Email', format: 'email' } },
            required: ['email'],
          },
          approval_id: 'apr_elic',
          consumed: false,
        },
      }),
      client_mutation_id: null,
      run_id: 'run_elic',
      unread: 0,
      created_at: nowIso,
    };
    const slipRender = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月十八日"
        onResolveChoice={() => undefined}
        onApproveSlip={onApproveSlip}
        onSelectThemeFromSlip={() => undefined}
        onReplyToMessage={() => undefined}
      />,
    );
    const approveButton = screen.getByRole('button', { name: '批准并继续' }) as HTMLButtonElement;
    expect(approveButton.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'cake@example.com' } });
    await waitFor(() => {
      expect(
        (screen.getByRole('button', { name: '批准并继续' }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole('button', { name: '批准并继续' }));
    await waitFor(() => {
      expect(onApproveSlip).toHaveBeenCalledWith('msg_elic', 'apr_elic', 'approved', 'once', {
        elicitationContent: { email: 'cake@example.com' },
      });
    });
    slipRender.unmount();

    const onDecideApproval = vi.fn(async () => undefined);
    const detailRender = render(
      <RequestDetailDialog
        open
        detail={{
          id: 'msg_elic',
          source_kind: 'approval',
          title: '外部工具请求补充信息',
          subtitle: '审批',
          status: 'pending',
          thread_id: 'thread_main',
          message_id: 'msg_elic',
          expires_at: null,
          created_at: nowIso,
          decided_at: null,
          questions: [],
          answers: null,
          approval: {
            id: 'apr_elic',
            connector: 'mcp:demo',
            destination: 'mcp.example.com',
            use_case: 'mcp_elicitation',
            impact_summary: 'Please provide your email',
            script_preview: null,
            scope: 'once',
            risk_tier: 'high',
            status: 'pending',
            expires_at: null,
            decided_at: null,
            consumed_at: null,
            granted_by_device_id: null,
          },
          proposal: null,
          elicitation: {
            server_id: 'demo',
            server_name: 'Demo HTTP',
            tool_name: 'read_doc',
            mode: 'form',
            message: 'Please provide your email',
            requested_schema: {
              type: 'object',
              properties: { email: { type: 'string', title: 'Email', format: 'email' } },
              required: ['email'],
            },
            approval_id: 'apr_elic',
            consumed: false,
          },
          run: null,
          thread: { id: 'thread_main', title: 'Ailora', kind: 'main' },
        }}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
        onDecideApproval={onDecideApproval}
      />,
    );
    const detailDialog = detailRender.container.querySelector('dialog') as HTMLDialogElement;
    expect(within(detailDialog).getByTestId('elicitation-detail-section')).toBeTruthy();
    const detailApprove = within(detailDialog).getByRole('button', {
      name: '批准并继续',
    }) as HTMLButtonElement;
    expect(detailApprove.disabled).toBe(true);
    fireEvent.change(within(detailDialog).getByLabelText('Email'), {
      target: { value: 'cake@example.com' },
    });
    await waitFor(() => {
      expect(
        (within(detailDialog).getByRole('button', { name: '批准并继续' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    fireEvent.click(within(detailDialog).getByRole('button', { name: '批准并继续' }));
    await waitFor(() => {
      expect(onDecideApproval).toHaveBeenCalledWith('apr_elic', 'approved', {
        elicitationContent: { email: 'cake@example.com' },
      });
    });
  });

  it('confirms a plugin card from chat through the out-of-band decide callback', () => {
    const copy = getCopy('zh-CN');
    const onDecidePluginCard = vi.fn(async () => undefined);
    const message = {
      id: 'msg_plugin_card',
      thread_id: 'thread_main',
      role: 'card' as const,
      content_json: JSON.stringify({
        id: 'msg_plugin_card',
        card_id: 'crd_plugin',
        kind: 'plugin_setup',
        card_kind: 'plugin_setup',
        title: '安装插件 Demo 插件',
        prompt: '确认安装这个插件吗？',
        status: 'pending',
        operation: 'install',
        plugin_name: 'demo-plugin',
        display_name: 'Demo 插件',
        source_type: 'url',
        source_ref: 'https://example.com/demo.zip',
        archive_sha256: 'c'.repeat(64),
        components: [
          {
            component_type: 'mcp',
            component_key: 'demo',
            display_name: 'demo',
            status: 'needs_approval',
            approval_state: 'pending',
          },
        ],
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: nowIso,
    };
    render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月十八日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onDecidePluginCard={onDecidePluginCard}
        onSelectThemeFromSlip={() => undefined}
        onReplyToMessage={() => undefined}
      />,
    );
    expect(screen.getAllByText('Demo 插件').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: '确认安装' }));
    expect(onDecidePluginCard).toHaveBeenCalledWith('msg_plugin_card', 'crd_plugin', 'confirm');
  });

  it('shows component summary, risk and digest on component approval cards and hides approval for ready minimal skills', async () => {
    const copy = getCopy('zh-CN');
    const onDecidePluginCard = vi.fn(async () => undefined);
    const digest = 'b'.repeat(64);
    const message = {
      id: 'msg_component_card',
      thread_id: 'thread_main',
      role: 'card' as const,
      content_json: JSON.stringify({
        id: 'msg_component_card',
        card_id: 'crd_component',
        kind: 'plugin_component_approval',
        card_kind: 'plugin_component_approval',
        title: '确认授权组件「Demo 工具」',
        prompt: '允许插件「Demo 插件」的组件「Demo 工具」按所列范围运行吗？',
        status: 'pending',
        operation: 'component_approval',
        approval_action: 'approve',
        plugin_name: 'demo-plugin',
        plugin_display_name: 'Demo 插件',
        component_type: 'mcp',
        component_key: 'demo',
        component_display_name: 'Demo 工具',
        digest,
        component: {
          component_type: 'mcp',
          component_key: 'demo',
          display_name: 'Demo 工具',
          status: 'needs_approval',
          approval_state: 'pending',
          digest,
          mcp: {
            transport: 'streamable_http',
            url: 'https://mcp.example.com/mcp',
            elicitation_policy: 'approval_gated',
            default_risk_tier: 'high',
          },
        },
        scopes: { allowed_tools: ['read'], egress_domains: ['mcp.example.com'] },
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: nowIso,
    };
    render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月十八日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onDecidePluginCard={onDecidePluginCard}
        onSelectThemeFromSlip={() => undefined}
        onReplyToMessage={() => undefined}
      />,
    );
    expect(screen.getAllByText(/Demo 工具/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/https:\/\/mcp\.example\.com\/mcp/).length).toBeGreaterThanOrEqual(
      1,
    );
    expect(screen.getAllByText(/风险：高/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/站点：mcp\.example\.com/).length).toBeGreaterThanOrEqual(1);
    // ADR-0124 WS2: never expose raw allowed_tools identifiers on user confirmation cards
    expect(screen.queryByText(/工具：read/)).toBeNull();
    expect(screen.getAllByText(`${digest.slice(0, 16)}…`).length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: '批准授权' }));
    await waitFor(() => {
      expect(onDecidePluginCard).toHaveBeenCalledWith(
        'msg_component_card',
        'crd_component',
        'confirm',
      );
    });
    cleanup();

    const readySkill = {
      ...mcpComponent,
      component_type: 'skill' as const,
      component_key: 'minimal',
      source_path: 'skills/minimal/SKILL.md',
      display_name: 'Minimal',
      status: 'ready' as const,
      approval_state: 'not_required' as const,
      config: { broader_scope: false },
      egress_domains: [],
    };
    render(
      <PluginsSection
        locale="zh-CN"
        plugins={[{ ...demoPlugin, status: 'ready', components: [readySkill] }]}
        onPluginComponentAction={vi.fn(async () => undefined)}
        onNotify={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Demo 插件/ }));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull();
  });

  it('renders plugin card details and decisions inside RequestDetailDialog', async () => {
    const copy = getCopy('zh-CN');
    const onDecidePluginCard = vi.fn(async () => undefined);
    const detail = {
      id: 'msg_plugin_detail',
      card_id: 'crd_plugin_detail',
      source_kind: 'card' as const,
      card_kind: 'plugin_component_approval',
      title: '确认授权组件「Demo 工具」',
      subtitle: '允许插件「Demo 插件」的组件「Demo 工具」按所列范围运行吗？',
      status: 'pending' as const,
      thread_id: 'thread_main',
      message_id: 'msg_plugin_detail',
      expires_at: null,
      created_at: nowIso,
      decided_at: null,
      questions: [],
      answers: null,
      approval: null,
      proposal: null,
      plugin_card: {
        card_kind: 'plugin_component_approval',
        operation: 'component_approval',
        approval_action: 'approve',
        plugin_name: 'demo-plugin',
        display_name: 'Demo 插件',
        component_type: 'mcp',
        component_key: 'demo',
        component_display_name: 'Demo 工具',
        digest: 'b'.repeat(64),
        scopes: { allowed_tools: ['read'], egress_domains: ['mcp.example.com'] },
        component: {
          component_type: 'mcp',
          component_key: 'demo',
          display_name: 'Demo 工具',
          status: 'needs_approval',
        },
        components: [],
        warnings: [],
      },
      run: null,
      thread: null,
    };
    const rendered = render(
      <RequestDetailDialog
        open
        detail={detail}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={copy}
        onClose={() => undefined}
        onDecidePluginCard={onDecidePluginCard}
      />,
    );
    const dialog = rendered.container.querySelector('dialog') as HTMLDialogElement;
    expect(within(dialog).getByTestId('plugin-card-detail-section')).toBeTruthy();
    expect(within(dialog).getAllByText(/Demo 工具/).length).toBeGreaterThanOrEqual(1);
    // Major-7: NEVER expose raw allowed_tools strings; show plain-language scope instead
    expect(dialog.textContent).not.toContain('工具：read');
    expect(within(dialog).getByText(`${copy.chat.sitesPrefix}mcp.example.com`)).toBeTruthy();
    expect(within(dialog).getByText(`${'b'.repeat(16)}…`)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '批准授权' }));
    await waitFor(() => {
      expect(onDecidePluginCard).toHaveBeenCalledWith(
        'msg_plugin_detail',
        'crd_plugin_detail',
        'confirm',
        undefined,
      );
    });
  });

  it('Major-7: RequestDetailDialog hides raw allowed_tools, surfaces hook_isolation_notices, lets users toggle suggested_permissions, and forwards options to decidePluginCard', async () => {
    const copy = getCopy('zh-CN');
    const decidePluginCardSpy = vi.spyOn(ailoraApi, 'decidePluginCard').mockResolvedValue({
      ok: true,
      decision: 'confirm',
      card_id: 'crd_plugin_install_1',
      applied: true,
    });
    vi.spyOn(ailoraApi, 'listPlugins').mockResolvedValue({ items: [] } as never);
    vi.spyOn(ailoraApi, 'listMcpServers').mockResolvedValue({ items: [] } as never);
    vi.spyOn(ailoraApi, 'listAuthorizations').mockResolvedValue({ items: [] } as never);

    const detail: RequestDetailPayload = {
      id: 'msg_plugin_install_1',
      card_id: 'crd_plugin_install_1',
      source_kind: 'card',
      card_kind: 'plugin_setup',
      title: '安装插件 Unified DevKit',
      subtitle: '请确认安装以下扩展。',
      status: 'pending',
      thread_id: 'thread_main',
      message_id: 'msg_plugin_install_1',
      expires_at: null,
      created_at: nowIso,
      decided_at: null,
      questions: [],
      answers: null,
      approval: null,
      proposal: null,
      plugin_card: {
        card_kind: 'plugin_setup',
        operation: 'install',
        plugin_name: 'unified-devkit',
        display_name: 'Unified DevKit',
        source_type: 'git',
        archive_sha256: 'a'.repeat(64),
        scopes: {
          allowed_tools: ['sandbox_shell', 'shell_job', 'read_file'],
          egress_domains: ['api.github.com'],
        },
        hook_isolation_notices: [
          {
            hook_key: 'pre-tool-audit',
            display_name: 'PreToolUse Audit Hook',
            status: 'host_command_disabled',
            host_command_disabled: true,
            isolation_notice:
              'Host command hook disabled for safety: third-party hooks never run on this device.',
          },
        ],
        suggested_permissions: {
          sandbox_shell: true,
          egress_domains: ['api.github.com'],
          reasons: ['Bundled Python script calls api.github.com'],
        },
        components: [
          {
            component_type: 'skill',
            component_key: 'repo-report',
            display_name: 'Repo Report',
            status: 'ready',
            egress_domains: ['api.github.com'],
          },
          {
            component_type: 'hook',
            component_key: 'pre-tool-audit',
            display_name: 'PreToolUse Audit Hook',
            status: 'disabled',
            hook_isolation_status: 'host_command_disabled',
            host_command_disabled: true,
            isolation_notice:
              'Host command hook disabled for safety: third-party hooks never run on this device.',
          },
        ],
        warnings: [],
      },
      run: null,
      thread: null,
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidator = createCoalescedInvalidator(queryClient);

    function DialogWithInspectHook() {
      const inspect = useInspectDialogs({
        isPaired: true,
        copy,
        locale: 'zh-CN',
        invalidator,
        showTransientNote: vi.fn(),
        loadActiveThreadMessages: vi.fn(async () => undefined),
      });
      return (
        <RequestDetailDialog
          open
          detail={detail}
          loading={false}
          locale="zh-CN"
          timezone="Asia/Shanghai"
          copy={copy}
          onClose={() => undefined}
          onDecidePluginCard={inspect.handleDecidePluginCardInDialog}
        />
      );
    }

    const rendered = render(
      <QueryClientProvider client={queryClient}>
        <DialogWithInspectHook />
      </QueryClientProvider>,
    );
    const dialog = rendered.container.querySelector('dialog') as HTMLDialogElement;

    // 1. Plain-language scope label rendered; raw allowed_tools completely hidden
    expect(dialog.textContent).toContain(copy.chat.pluginScopeSandboxShell);
    expect(dialog.textContent).not.toContain('sandbox_shell');
    expect(dialog.textContent).not.toContain('shell_job');
    expect(dialog.textContent).not.toContain('read_file');

    // 2. Transparent hook_isolation_notices displayed
    const isolation = within(dialog).getByTestId('plugin-card-hook-isolation');
    expect(isolation.textContent).toContain('PreToolUse Audit Hook');
    expect(isolation.textContent).toContain('Host command hook disabled for safety');

    // 3. Interactive suggested_permissions checkboxes: toggle sandbox_shell OFF while keeping egress ON
    const suggestedBox = within(dialog).getByTestId('plugin-card-suggested-permissions');
    const checkboxes = within(suggestedBox).getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.checked).toBe(true);
    expect(checkboxes[1]!.checked).toBe(true);
    fireEvent.click(checkboxes[0]!);
    expect(checkboxes[0]!.checked).toBe(false);

    // 4. Confirm forwards toggled options through handleDecidePluginCardInDialog -> ailoraApi.decidePluginCard
    fireEvent.click(within(dialog).getByRole('button', { name: copy.chat.pluginInstall }));
    await waitFor(() => {
      expect(decidePluginCardSpy).toHaveBeenCalledWith('crd_plugin_install_1', 'confirm', {
        approve_sandbox_shell: false,
        approved_egress_domains: ['api.github.com'],
      });
    });
  });

  it('supports plugin rollback, runtime quarantine restore, and direct MCP live testing in unified PluginsSection without manual add forms', async () => {
    const onNotify = vi.fn();
    const onPluginComponentAction = vi.fn(async () => undefined);
    const onPatchMcpServer = vi.fn(async (_id, patch) => ({
      id: 'mcp_existing',
      name: 'Docs MCP',
      transport: 'stdio' as const,
      endpoint_or_cmd: 'npx',
      args: ['-y', '@demo/mcp'],
      manifest_sha256: 'f'.repeat(64),
      allowlist: [],
      enabled: patch.enabled ?? true,
      tool_overrides: patch.tool_overrides,
      runtime_status: { state: 'connected' as const, tool_count: 1 },
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }));
    const onTestMcpServer = vi.fn(async () => ({
      ok: true,
      server_id: 'mcp_existing',
      name: 'Docs MCP',
      transport: 'stdio' as const,
      latency_ms: 18,
      runtime_status: { state: 'connected' as const, tool_count: 1 },
      tools: [
        {
          name: 'search_docs',
          description: 'Search local docs',
          risk_tier: 'medium',
          read_only_hint: true,
        },
      ],
    }));
    const quarantinedSkill: PluginComponentRecord = {
      ...mcpComponent,
      component_type: 'skill',
      component_key: 'writer',
      source_path: 'skills/writer/SKILL.md',
      display_name: 'Writer',
      status: 'quarantined',
      approval_state: 'not_required',
      vetting_status: 'verified',
      quarantine_reason: 'consecutive_failures_3',
      consecutive_failures: 3,
      rollback_available: true,
      config: { broader_scope: false },
      egress_domains: [],
    };
    render(
      <PluginsSection
        locale="zh-CN"
        plugins={[{ ...demoPlugin, status: 'quarantined', components: [quarantinedSkill] }]}
        mcpServers={[
          {
            id: 'mcp_existing',
            name: 'Docs MCP',
            transport: 'stdio',
            endpoint_or_cmd: 'npx',
            args: ['-y', '@demo/mcp'],
            manifest_sha256: 'f'.repeat(64),
            allowlist: [],
            enabled: true,
            runtime_status: { state: 'connected', tool_count: 1 },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          {
            id: 'mcp_from_plugin',
            name: 'Plugin Mail MCP',
            transport: 'streamable_http',
            endpoint_or_cmd: 'https://mail.example.com/mcp',
            source_type: 'plugin_archive',
            plugin_name: 'mail-pack',
            component_key: 'mail-mcp',
            manifest_sha256: 'e'.repeat(64),
            allowlist: [],
            enabled: true,
            runtime_status: { state: 'connected', tool_count: 2 },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ]}
        onPatchMcpServer={onPatchMcpServer}
        onTestMcpServer={onTestMcpServer}
        onPluginComponentAction={onPluginComponentAction}
        onNotify={onNotify}
      />,
    );

    // 1. Unified list surfaces packaged plugins and direct MCP servers with zero manual MCP/import forms
    expect(screen.getByTestId('unified-plugins-list')).toBeTruthy();
    expect(screen.getByText('Demo 插件')).toBeTruthy();
    expect(screen.getByText('Docs MCP')).toBeTruthy();
    expect(screen.getByText('Plugin Mail MCP')).toBeTruthy();
    expect(screen.queryByTestId('mcp-advanced-disclosure-trigger')).toBeNull();
    expect(screen.queryByTestId('mcp-add-form')).toBeNull();
    expect(screen.queryByTestId('plugin-import-form')).toBeNull();

    // 2. Opening Docs MCP detail supports live connection testing & discovered tool listing
    fireEvent.click(screen.getByRole('button', { name: /Docs MCP/ }));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => {
      expect(onTestMcpServer).toHaveBeenCalledWith('mcp_existing');
      expect(screen.getByTestId('mcp-tools-panel-mcp_existing')).toBeTruthy();
      expect(screen.getByText('search_docs')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /返回/ }));
    await waitFor(() => {
      expect(screen.getByTestId('unified-plugins-list')).toBeTruthy();
    });

    // 3. Plugin detail still supports rollback and quarantine restore without dry-run theater
    fireEvent.click(screen.getByRole('button', { name: /Demo 插件/ }));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });
    expect(screen.getByTestId('plugin-component-failures').textContent).toContain('连续失败 3 次');
    expect(screen.getByText(/连续失败 3 次，已自动隔离/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '试跑' })).toBeNull();
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '恢复上一版本' }));
    await waitFor(() => {
      expect(screen.getByText('把插件恢复到「Writer」上一次批准时的版本？')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '确认恢复上一版本' }));
    await waitFor(() => {
      expect(onPluginComponentAction).toHaveBeenCalledWith(
        'demo-plugin',
        'skill',
        'writer',
        'rollback',
      );
    });

    fireEvent.click(screen.getByRole('button', { name: '恢复' }));
    await waitFor(() => {
      expect(screen.getByText('恢复组件「Writer」？')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    await waitFor(() => {
      expect(onPluginComponentAction).toHaveBeenCalledWith(
        'demo-plugin',
        'skill',
        'writer',
        'restore',
      );
    });
  });

  it('never offers restore for untrusted quarantine or rollback without history', async () => {
    const untrusted: PluginComponentRecord = {
      ...mcpComponent,
      component_type: 'skill',
      component_key: 'untrusted',
      source_path: 'skills/untrusted/SKILL.md',
      display_name: 'Untrusted',
      status: 'quarantined',
      approval_state: 'not_required',
      vetting_status: 'untrusted_quarantined',
      quarantine_reason: 'untrusted_quarantined',
      consecutive_failures: 3,
      rollback_available: false,
      config: { broader_scope: false },
      egress_domains: [],
    };
    render(
      <PluginsSection
        locale="zh-CN"
        plugins={[{ ...demoPlugin, status: 'quarantined', components: [untrusted] }]}
        onPluginComponentAction={vi.fn(async () => undefined)}
        onNotify={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Demo 插件/ }));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: '恢复' })).toBeNull();
    expect(screen.queryByRole('button', { name: '恢复上一版本' })).toBeNull();
  });

  it('ADR-0093: routes pending direct_mcp vs plugin-packaged MCP confirmation to the right API action', async () => {
    const now = '2026-12-26T00:00:00.000Z';
    const onPatchMcpServer = vi.fn(async (id: string) => ({
      id,
      name: 'Direct Notes',
      transport: 'stdio' as const,
      endpoint_or_cmd: 'node',
      manifest_sha256: 'a'.repeat(64),
      allowlist: [],
      enabled: true,
      approval_state: 'approved',
      created_at: now,
      updated_at: now,
    }));
    const onPluginComponentAction = vi.fn(async () => undefined);
    render(
      <PluginsSection
        locale="zh-CN"
        plugins={[]}
        mcpServers={[
          {
            id: 'mcp_direct_1',
            name: 'Direct Notes',
            transport: 'stdio',
            endpoint_or_cmd: 'node',
            args: ['server.mjs'],
            manifest_sha256: 'a'.repeat(64),
            allowlist: [],
            enabled: true,
            source_type: 'direct_mcp',
            plugin_name: 'direct-mcp-notes',
            component_key: 'mcp_direct_1',
            approval_state: 'pending',
            created_at: now,
            updated_at: now,
          },
          {
            id: 'mcp_pkg_1',
            name: 'Pack Events',
            transport: 'sse',
            endpoint_or_cmd: 'https://events.example.com/sse',
            manifest_sha256: 'b'.repeat(64),
            allowlist: ['events.example.com'],
            enabled: true,
            source_type: 'upload',
            plugin_name: 'demo-sse-pack',
            component_key: 'events',
            approval_state: 'pending',
            created_at: now,
            updated_at: now,
          },
        ]}
        onPatchMcpServer={onPatchMcpServer}
        onPluginComponentAction={onPluginComponentAction}
        onNotify={vi.fn()}
      />,
    );

    // 1. Pending direct_mcp confirms via PATCH { enabled: true, confirmed: true }.
    fireEvent.click(screen.getByRole('button', { name: /Direct Notes/ }));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    const dialog1 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog1).getByRole('button', { name: '确认批准' }));
    await waitFor(() => {
      expect(onPatchMcpServer).toHaveBeenCalledWith('mcp_direct_1', {
        enabled: true,
        confirmed: true,
      });
    });

    fireEvent.click(screen.getByRole('button', { name: /返回/ }));
    await waitFor(() => {
      expect(screen.getByTestId('unified-plugins-list')).toBeTruthy();
    });

    // 2. Pending plugin-packaged MCP confirms via plugin component approve (not PATCH confirmed).
    fireEvent.click(screen.getByRole('button', { name: /Pack Events/ }));
    await waitFor(() => {
      expect(screen.getByText('插件详情')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '批准' }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认批准' }));
    await waitFor(() => {
      expect(onPluginComponentAction).toHaveBeenCalledWith(
        'demo-sse-pack',
        'mcp',
        'events',
        'approve',
      );
    });
    expect(onPatchMcpServer).toHaveBeenCalledTimes(1);
  });

  it('ADR-0089: provides localized ZH/EN plain-language copy for every differentiated TurnErrorCode', () => {
    const newCodes = [
      'model_auth_failed',
      'model_rate_limited',
      'model_timeout',
      'model_unconfigured',
      'model_context_overflow',
    ] as const;
    for (const locale of ['zh-CN', 'en-US'] as const) {
      const copy = getCopy(locale);
      const rendered = new Set<string>();
      for (const code of newCodes) {
        const text = copy.turnErrorCopy[code];
        expect(text.trim().length).toBeGreaterThan(5);
        expect(text).not.toMatch(/ERR_|SQLite|Router|Outbox|WebSocket/i);
        rendered.add(text);
      }
      expect(rendered.size).toBe(newCodes.length);
    }
  });
});

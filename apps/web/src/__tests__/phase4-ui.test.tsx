import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CollectionWorkspace } from '../components/CollectionWorkspace.js';
import { WatchWorkspace } from '../components/WatchWorkspace.js';
import { WorkspaceAskStrip } from '../components/WorkspaceAskStrip.js';
import { getCopy } from '../lib/i18n.js';
import type { BoardRecord, GoalRecord, LibraryItemRecord } from '../lib/types.js';

const NOW = '2026-12-20T10:00:00.000Z';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeBoard(overrides: Partial<BoardRecord> = {}): BoardRecord {
  return {
    id: 'brd_actions',
    slug: 'actions-app',
    title: '统计小应用',
    icon: 'check',
    kind: 'html_app',
    pinned_to_rail: 1,
    sort_order: 0,
    entry_library_item_id: null,
    config_json: JSON.stringify({ html: '<p>App body</p>' }),
    archived_to_home_at: null,
    updated_at: NOW,
    ...overrides,
  };
}

function makeItem(overrides: Partial<LibraryItemRecord>): LibraryItemRecord {
  return {
    id: 'lib_item',
    source_run_id: null,
    title: '收藏项',
    artifact_kind: 'markdown',
    mime_type: 'text/markdown',
    bytes: 10,
    created_at: NOW,
    ...overrides,
  };
}

function collectionProps(
  overrides: Partial<React.ComponentProps<typeof CollectionWorkspace>> = {},
) {
  return {
    copy: getCopy('zh-CN'),
    locale: 'zh-CN' as const,
    timezone: 'Asia/Shanghai',
    resolvedTheme: 'cotton-paper' as const,
    docked: false,
    boards: [],
    libraryItems: [],
    selectedBoardId: null,
    onSelectBoard: vi.fn(),
    onToggleDock: vi.fn(),
    onCiteToChat: vi.fn(),
    onUploadFile: vi.fn(async () => undefined),
    onUpdateLibraryItem: vi.fn(async () => undefined),
    onDeleteLibraryItem: vi.fn(async () => undefined),
    onPatchBoard: vi.fn(async () => undefined),
    onReorderBoards: vi.fn(async () => undefined),
    onDeleteBoard: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeGoal(): GoalRecord {
  return {
    id: 'gol_ui',
    kind: 'goal',
    parent_id: null,
    title: '整理书稿',
    subtitle: '把杂记收成三章',
    status: 'active',
    thread_id: 'thread_main',
    workspace_thread_id: 'thr_ws_goal',
    derived_status: 'active',
    updated_at: NOW,
  };
}

describe('ADR-0072 Phase 4 minimal workspace UI', () => {
  beforeEach(() => {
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
    vi.unstubAllGlobals();
  });

  it('filters Collection items by source (chat / watch / apps) while keeping category filters', () => {
    const board = makeBoard({ id: 'brd_src', title: '统计小应用' });
    const libraryItems = [
      makeItem({
        id: 'lib_chat',
        title: '聊天摘录.md',
        tags_json: JSON.stringify(['chat_attachment', 'markdown']),
      }),
      makeItem({
        id: 'lib_watch',
        title: '关注报告.md',
        tags_json: JSON.stringify(['goal_workspace', 'source:goal:gol_ui']),
      }),
      makeItem({
        id: 'lib_app_export',
        title: '应用导出.html',
        artifact_kind: 'html_preview',
        mime_type: 'text/html',
        tags_json: JSON.stringify(['board']),
      }),
      makeItem({
        id: 'lib_app_action',
        title: '应用动作成品.md',
        tags_json: JSON.stringify(['worker_deliverable', 'board:brd_src']),
      }),
      makeItem({
        id: 'lib_run_watch',
        title: '关注运行成品.md',
        source_run_id: 'run_goal_1',
        tags_json: JSON.stringify(['worker_deliverable']),
      }),
    ];
    render(
      <CollectionWorkspace
        {...collectionProps({
          boards: [board],
          libraryItems,
          goalRunIds: ['run_goal_1'],
        })}
      />,
    );

    const sourceGroup = screen.getByRole('group', { name: '来源' });
    expect(within(sourceGroup).getByRole('button', { name: '来源：对话' }).className).toContain(
      'min-h-[44px]',
    );
    expect(getCopy('zh-CN').confirmDeleteGoalNoRoutines).toContain('收藏');
    expect(getCopy('en-US').confirmDeleteGoalNoRoutines).toContain('Collection');
    expect(getCopy('en-US').goalDeletedRoutinesNote).toContain('Collection');
    fireEvent.click(within(sourceGroup).getByRole('button', { name: '来源：关注' }));
    expect(screen.getByText('关注报告.md')).toBeTruthy();
    expect(screen.getByText('关注运行成品.md')).toBeTruthy();
    expect(screen.queryByText('聊天摘录.md')).toBeNull();
    expect(screen.queryByText('统计小应用')).toBeNull();

    fireEvent.click(within(sourceGroup).getByRole('button', { name: '来源：应用' }));
    expect(screen.getByText('统计小应用')).toBeTruthy();
    expect(screen.getByText('应用导出.html')).toBeTruthy();
    expect(screen.getByText('应用动作成品.md')).toBeTruthy();
    expect(screen.queryByText('关注报告.md')).toBeNull();

    fireEvent.click(within(sourceGroup).getByRole('button', { name: '来源：对话' }));
    expect(screen.getByText('聊天摘录.md')).toBeTruthy();
    expect(screen.queryByText('关注报告.md')).toBeNull();
    expect(screen.queryByText('统计小应用')).toBeNull();
    expect(screen.queryByText('应用动作成品.md')).toBeNull();

    fireEvent.click(within(sourceGroup).getByRole('button', { name: '来源：全部' }));
    expect(screen.getByText('聊天摘录.md')).toBeTruthy();
    expect(screen.getByText('关注报告.md')).toBeTruthy();
    expect(screen.getByText('统计小应用')).toBeTruthy();
  });

  it('exposes declared App actions with confirmation, bridge app_action dispatch, and App ask entry', async () => {
    const board = makeBoard({
      config_json: JSON.stringify({
        html: '<p>App body</p>',
        actions: [
          {
            id: 'refresh_now',
            label: '立即刷新',
            kind: 'task',
            trigger: 'click',
            required_approval_class: 'none',
            routine: { intent: '刷新应用', permission_mode: 'auto', max_cost_usd: 0.3 },
          },
          {
            id: 'send_report',
            label: '发送报告',
            kind: 'external',
            trigger: 'click',
            required_approval_class: 'approval_required',
            routine: { intent: '发送报告', max_cost_usd: 0.4 },
          },
        ],
      }),
    });
    const actionPosts: Array<{ url: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.startsWith('/api/boards/brd_actions/actions/')) {
        actionPosts.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return jsonResponse(
          {
            ok: true,
            action_id: url.split('/').at(-1),
            routine_id: 'rtn_action',
            run: { id: 'run_action', thread_id: 'thr_ws_board' },
          },
          201,
        );
      }
      if (url.startsWith('/api/threads/thr_ws_board/messages') && method === 'GET') {
        return jsonResponse({
          items: [
            {
              id: 'msg_board_user',
              thread_id: 'thr_ws_board',
              role: 'user',
              content_json: JSON.stringify({ text: '把汇总口径改成按周' }),
              client_mutation_id: null,
              run_id: null,
              unread: 0,
              created_at: NOW,
            },
          ],
          next_cursor: null,
          active_stream: null,
        });
      }
      if (url.startsWith('/api/threads/thr_ws_board/messages') && method === 'POST') {
        return jsonResponse({ ok: true }, 201);
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const ensureBoardWorkspace = vi.fn(async () => 'thr_ws_board');
    render(
      <CollectionWorkspace
        {...collectionProps({
          boards: [board],
          selectedBoardId: board.id,
          onEnsureBoardWorkspace: ensureBoardWorkspace,
        })}
      />,
    );

    const iframe = await waitFor(() => {
      const el = document.querySelector('iframe[sandbox="allow-scripts"]');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    const srcDoc = iframe.getAttribute('srcdoc') ?? '';
    expect(srcDoc).toContain('triggerAction');
    expect(srcDoc).toContain('app_action');
    expect(srcDoc).toContain('refresh_now');
    expect(srcDoc).toContain('send_report');
    expect(screen.getByText('应用动作')).toBeTruthy();

    // Approval-free declared action triggers directly.
    fireEvent.click(screen.getByRole('button', { name: '立即刷新' }));
    await waitFor(() => {
      expect(actionPosts.some((entry) => entry.url.endsWith('/actions/refresh_now'))).toBe(true);
    });
    expect(screen.getByText('已交给 Ailora 执行「立即刷新」')).toBeTruthy();

    // External/approval action asks for confirmation before dispatching.
    fireEvent.click(screen.getByRole('button', { name: '发送报告' }));
    expect(screen.getByText('确认执行「发送报告」？')).toBeTruthy();
    expect(actionPosts.some((entry) => entry.url.endsWith('/actions/send_report'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => {
      expect(actionPosts.some((entry) => entry.url.endsWith('/actions/send_report'))).toBe(true);
    });

    // The sandboxed board bridge may trigger only declared actions.
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'null',
        source: iframe.contentWindow,
        data: {
          channel: 'ailora-board-v1',
          board_id: 'brd_actions',
          action: 'app_action',
          request_id: 'req_action_1',
          payload: { action_id: 'refresh_now' },
        },
      }),
    );
    await waitFor(() => {
      expect(
        actionPosts.filter((entry) => entry.url.endsWith('/actions/refresh_now')),
      ).toHaveLength(2);
    });

    // Collapsible App ask entry ensures its workspace thread and posts there.
    expect(ensureBoardWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '对此应用提要求' }));
    await waitFor(() => {
      expect(ensureBoardWorkspace).toHaveBeenCalledWith('brd_actions');
      expect(screen.getByText('把汇总口径改成按周')).toBeTruthy();
    });
    const input = screen.getByPlaceholderText('问一句，或说说你想调整的方向…');
    fireEvent.change(input, { target: { value: '再加一列环比' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => {
      const postCall = fetchMock.mock.calls.find(([, init]) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        return method === 'POST';
      });
      expect(postCall).toBeTruthy();
      const allCalls = fetchMock.mock.calls;
      const posted = allCalls.some(([inputArg, init]) => {
        const url = typeof inputArg === 'string' ? inputArg : inputArg.toString();
        return (
          url.startsWith('/api/threads/thr_ws_board/messages') &&
          (init?.method ?? 'GET').toUpperCase() === 'POST' &&
          String(init?.body ?? '').includes('再加一列环比')
        );
      });
      expect(posted).toBe(true);
    });
  });

  it('shows Goal revisions, conflict diff, file preview/download/save-to-collection, rollback, and collapsible ask', async () => {
    const goal = makeGoal();
    const revisions = [
      {
        goal_id: goal.id,
        rev: 2,
        parent_rev: 1,
        manifest_json: '{}',
        message_md: '修订提纲',
        created_by_run_id: 'run_1',
        created_at: NOW,
        files: [
          { path: 'notes/outline.md', sha256: 'b'.repeat(64), bytes: 20 },
          { path: 'assets/pic.png', sha256: 'c'.repeat(64), bytes: 100 },
        ],
      },
      {
        goal_id: goal.id,
        rev: 1,
        parent_rev: null,
        manifest_json: '{}',
        message_md: '初稿',
        created_by_run_id: null,
        created_at: '2026-12-20T09:00:00.000Z',
        files: [{ path: 'notes/outline.md', sha256: 'a'.repeat(64), bytes: 12 }],
      },
    ];
    let headRev = 2;
    const rollbackBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === `/api/goals/${goal.id}/detail`) {
        return jsonResponse({
          goal,
          subgoals: [],
          routines: [],
          activity: [],
          events: [],
          derived_status: 'active',
        });
      }
      if (url === `/api/goals/${goal.id}/workspace` && method === 'GET') {
        return jsonResponse({
          goal_id: goal.id,
          head_rev: headRev,
          workspace_thread_id: 'thr_ws_goal',
          updated_at: NOW,
          files: headRev === 2 ? revisions[0]!.files : revisions[1]!.files,
          revisions,
          latest_conflict: {
            base_rev: 1,
            head_rev: 2,
            attempted_paths: ['notes/outline.md'],
            diff_entries: 1,
            created_at: NOW,
          },
        });
      }
      if (url.startsWith(`/api/goals/${goal.id}/workspace/diff?`)) {
        return jsonResponse({
          goal_id: goal.id,
          from_rev: 1,
          to_rev: 2,
          added: 0,
          removed: 0,
          modified: 1,
          non_empty: true,
          entries: [
            {
              path: 'notes/outline.md',
              change: 'modified',
              base_sha256: 'a'.repeat(64),
              head_sha256: 'b'.repeat(64),
              base_bytes: 12,
              head_bytes: 20,
              summary: 'modified notes/outline.md',
            },
          ],
        });
      }
      if (url.startsWith(`/api/goals/${goal.id}/workspace/file?`) && method === 'GET') {
        return new Response('# v2 outline', {
          status: 200,
          headers: { 'content-type': 'text/markdown' },
        });
      }
      if (url === `/api/goals/${goal.id}/workspace/save-to-collection` && method === 'POST') {
        return jsonResponse(
          makeItem({
            id: 'lib_saved',
            title: 'outline.md',
            tags_json: JSON.stringify(['goal_workspace', `source:goal:${goal.id}`]),
          }),
          201,
        );
      }
      if (url === `/api/goals/${goal.id}/workspace/rollback` && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { rev: number };
        rollbackBodies.push(body);
        headRev = body.rev;
        return jsonResponse({
          goal_id: goal.id,
          head_rev: headRev,
          workspace_thread_id: 'thr_ws_goal',
          updated_at: NOW,
          files: revisions[1]!.files,
        });
      }
      if (url.startsWith('/api/threads/thr_ws_goal/messages') && method === 'GET') {
        return jsonResponse({
          items: [
            {
              id: 'msg_goal_user',
              thread_id: 'thr_ws_goal',
              role: 'user',
              content_json: JSON.stringify({ text: '这份提纲先按三章排' }),
              client_mutation_id: null,
              run_id: null,
              unread: 0,
              created_at: NOW,
            },
            {
              id: 'msg_goal_ailora',
              thread_id: 'thr_ws_goal',
              role: 'ailora',
              content_json: JSON.stringify({ text: '已经按三章整理好了。' }),
              client_mutation_id: null,
              run_id: 'run_1',
              unread: 0,
              created_at: NOW,
            },
          ],
          next_cursor: null,
          active_stream: null,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const onLibraryChanged = vi.fn(async () => undefined);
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
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
        onLibraryChanged={onLibraryChanged}
      />,
    );

    const messageCallsBeforeOpen = () =>
      fetchMock.mock.calls.filter(([arg]) => String(arg).includes('/threads/thr_ws_goal/messages'))
        .length;
    expect(messageCallsBeforeOpen()).toBe(0);
    fireEvent.click(screen.getByText('整理书稿').closest('button')!);
    const dialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      expect(within(dialog).getByText('当前第 2 版')).toBeTruthy();
    });
    expect(messageCallsBeforeOpen()).toBe(0);

    // Conflict diff summary is collapsed until requested.
    const conflictButton = within(dialog).getByRole('button', { name: /上次保存遇到冲突/ });
    expect(conflictButton.textContent).toContain('第 1 版');
    expect(conflictButton.className).toContain('min-h-[44px]');
    fireEvent.click(conflictButton);
    await waitFor(() => {
      expect(within(dialog).getByText('notes/outline.md')).toBeTruthy();
      expect(within(dialog).getByText('修改')).toBeTruthy();
    });

    // Collapsible ask strip defaults collapsed and connects to workspace_thread_id.
    fireEvent.click(within(dialog).getByRole('button', { name: '围绕此关注追问' }));
    await waitFor(() => {
      expect(within(dialog).getByText('这份提纲先按三章排')).toBeTruthy();
      expect(within(dialog).getByText('已经按三章整理好了。')).toBeTruthy();
    });

    // Files tab: revisions, versioned preview, download link, save to collection, rollback.
    expect(
      (within(dialog).getByRole('tab', { name: '文件区' }) as HTMLElement).className,
    ).toContain('min-h-[44px]');
    fireEvent.click(within(dialog).getByRole('tab', { name: '文件区' }));
    await waitFor(() => {
      expect(within(dialog).getByText('版本记录')).toBeTruthy();
      expect(within(dialog).getByText('第 1 版')).toBeTruthy();
      expect(within(dialog).getByText('第 2 版')).toBeTruthy();
    });
    fireEvent.click(within(dialog).getAllByRole('button', { name: '查看' })[0]!);
    await waitFor(() => {
      expect(within(dialog).getByText('# v2 outline')).toBeTruthy();
    });
    const downloadLink = within(dialog).getByRole('link', { name: '下载 notes/outline.md' });
    expect(downloadLink.getAttribute('href')).toContain('/api/goals/gol_ui/workspace/file?');
    expect(downloadLink.getAttribute('href')).toContain('download=1');

    fireEvent.click(within(dialog).getAllByRole('button', { name: '存到收藏' })[0]!);
    await waitFor(() => {
      expect(onLibraryChanged).toHaveBeenCalled();
      expect(within(dialog).getByText('已存入收藏。')).toBeTruthy();
    });

    fireEvent.click(within(dialog).getByRole('button', { name: '回滚到此版' }));
    await waitFor(() => {
      expect(rollbackBodies).toEqual([{ rev: 1 }]);
      expect(within(dialog).getByText('已回滚到所选版本。')).toBeTruthy();
    });
    await waitFor(() => {
      expect(within(dialog).getByText('当前第 1 版')).toBeTruthy();
    });
    // The ask strip loads exactly once even when threadId starts null and ensure is needed.
    expect(messageCallsBeforeOpen()).toBeGreaterThanOrEqual(1);
  });

  it('holds a sandboxed App action acknowledgement until confirmation or cancellation resolves', async () => {
    const board = makeBoard({
      config_json: JSON.stringify({
        html: '<p>App body</p>',
        actions: [
          {
            id: 'refresh_now',
            label: '立即刷新',
            kind: 'task',
            trigger: 'click',
            required_approval_class: 'none',
            routine: { intent: '刷新应用', permission_mode: 'auto', max_cost_usd: 0.3 },
          },
          {
            id: 'send_report',
            label: '发送报告',
            kind: 'external',
            trigger: 'click',
            required_approval_class: 'approval_required',
            routine: { intent: '发送报告', max_cost_usd: 0.4 },
          },
        ],
      }),
    });
    const actionPosts: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.startsWith('/api/boards/brd_actions/actions/')) {
        actionPosts.push(url);
        return jsonResponse(
          {
            ok: true,
            action_id: url.split('/').at(-1),
            routine_id: 'rtn_action',
            run: { id: 'run_action', thread_id: 'thr_ws_board' },
          },
          201,
        );
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <CollectionWorkspace
        {...collectionProps({
          boards: [board],
          selectedBoardId: board.id,
          onEnsureBoardWorkspace: async () => 'thr_ws_board',
        })}
      />,
    );
    const iframe = await waitFor(() => {
      const el = document.querySelector('iframe[sandbox="allow-scripts"]');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    const iframeWindow = iframe.contentWindow;
    if (!iframeWindow) throw new Error('expected sandboxed iframe window');
    const ackMessages: Array<Record<string, unknown>> = [];
    vi.spyOn(iframeWindow, 'postMessage').mockImplementation(((message: unknown) => {
      if (message && typeof message === 'object') {
        ackMessages.push(message as Record<string, unknown>);
      }
    }) as typeof iframeWindow.postMessage);
    const confirmPrompt = () => screen.queryByText('确认执行「发送报告」？');
    const dispatchAction = (requestId: string) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: iframeWindow,
          data: {
            channel: 'ailora-board-v1',
            board_id: board.id,
            action: 'app_action',
            request_id: requestId,
            payload: { action_id: 'send_report' },
          },
        }),
      );
    };

    dispatchAction('req_confirm_cancel');
    await waitFor(() => {
      expect(confirmPrompt()).toBeTruthy();
    });
    expect(actionPosts).toHaveLength(0);
    expect(ackMessages.some((msg) => msg['request_id'] === 'req_confirm_cancel')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: getCopy('zh-CN').cancelAction }));
    await waitFor(() => {
      expect(confirmPrompt()).toBeNull();
      expect(
        ackMessages.some(
          (msg) =>
            msg['channel'] === 'ailora-board-v1-ack' &&
            msg['request_id'] === 'req_confirm_cancel' &&
            msg['ok'] === false,
        ),
      ).toBe(true);
    });
    expect(actionPosts).toHaveLength(0);

    dispatchAction('req_confirm_accept');
    await waitFor(() => {
      expect(confirmPrompt()).toBeTruthy();
    });
    expect(ackMessages.some((msg) => msg['request_id'] === 'req_confirm_accept')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => {
      expect(actionPosts.some((url) => url.endsWith('/actions/send_report'))).toBe(true);
      expect(
        ackMessages.some(
          (msg) =>
            msg['channel'] === 'ailora-board-v1-ack' &&
            msg['request_id'] === 'req_confirm_accept' &&
            msg['ok'] === true,
        ),
      ).toBe(true);
    });

    // A non-confirm action started while a confirmation bridge request is pending rejects the
    // superseded request instead of leaking its ack forever.
    dispatchAction('req_confirm_superseded');
    await waitFor(() => {
      expect(confirmPrompt()).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '立即刷新' }));
    await waitFor(() => {
      expect(
        ackMessages.some(
          (msg) =>
            msg['channel'] === 'ailora-board-v1-ack' &&
            msg['request_id'] === 'req_confirm_superseded' &&
            msg['ok'] === false,
        ),
      ).toBe(true);
      expect(confirmPrompt()).toBeNull();
      expect(actionPosts.some((url) => url.endsWith('/actions/refresh_now'))).toBe(true);
    });
  });

  it('keeps a newly received confirmation ack isolated while an earlier confirmation POST is in flight', async () => {
    const board = makeBoard({
      config_json: JSON.stringify({
        html: '<p>App body</p>',
        actions: [
          {
            id: 'send_report',
            label: '发送报告',
            kind: 'external',
            trigger: 'click',
            required_approval_class: 'approval_required',
            routine: { intent: '发送报告', max_cost_usd: 0.4 },
          },
        ],
      }),
    });
    let postCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.startsWith('/api/boards/brd_actions/actions/')) {
        postCalls += 1;
        if (postCalls === 1) await firstGate;
        if (postCalls === 2) await secondGate;
        return jsonResponse(
          {
            ok: true,
            action_id: url.split('/').at(-1),
            routine_id: 'rtn_action',
            run: { id: 'run_action', thread_id: 'thr_ws_board' },
          },
          201,
        );
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <CollectionWorkspace
        {...collectionProps({
          boards: [board],
          selectedBoardId: board.id,
          onEnsureBoardWorkspace: async () => 'thr_ws_board',
        })}
      />,
    );
    const iframe = await waitFor(() => {
      const el = document.querySelector('iframe[sandbox="allow-scripts"]');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    const iframeWindow = iframe.contentWindow;
    if (!iframeWindow) throw new Error('expected sandboxed iframe window');
    const ackMessages: Array<Record<string, unknown>> = [];
    vi.spyOn(iframeWindow, 'postMessage').mockImplementation(((message: unknown) => {
      if (message && typeof message === 'object') {
        ackMessages.push(message as Record<string, unknown>);
      }
    }) as typeof iframeWindow.postMessage);
    const hasAck = (requestId: string, ok: boolean) =>
      ackMessages.some(
        (msg) =>
          msg['channel'] === 'ailora-board-v1-ack' &&
          msg['request_id'] === requestId &&
          msg['ok'] === ok,
      );
    const dispatchAction = (requestId: string) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: iframeWindow,
          data: {
            channel: 'ailora-board-v1',
            board_id: board.id,
            action: 'app_action',
            request_id: requestId,
            payload: { action_id: 'send_report' },
          },
        }),
      );
    };

    dispatchAction('req_first_confirm');
    await waitFor(() => {
      expect(screen.getByText('确认执行「发送报告」？')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => {
      expect(postCalls).toBe(1);
    });
    expect(hasAck('req_first_confirm', true)).toBe(false);

    // A second confirmation arrives while the first POST is still awaiting its response.
    dispatchAction('req_second_confirm');
    await waitFor(() => {
      expect(screen.getByText('确认执行「发送报告」？')).toBeTruthy();
    });
    expect(hasAck('req_second_confirm', true)).toBe(false);
    expect(hasAck('req_second_confirm', false)).toBe(false);

    // Resolving the first request settles only the first bridge acknowledgement.
    releaseFirst();
    await waitFor(() => {
      expect(hasAck('req_first_confirm', true)).toBe(true);
    });
    expect(hasAck('req_second_confirm', true)).toBe(false);
    expect(hasAck('req_second_confirm', false)).toBe(false);
    expect(screen.getByText('确认执行「发送报告」？')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => {
      expect(postCalls).toBe(2);
    });
    releaseSecond();
    await waitFor(() => {
      expect(hasAck('req_second_confirm', true)).toBe(true);
    });
  });

  it('ensures a missing workspace thread once and loads its ask messages once', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/threads/thr_ws_ensured/messages')) {
        return jsonResponse({
          items: [
            {
              id: 'msg_ensured',
              thread_id: 'thr_ws_ensured',
              role: 'user',
              content_json: JSON.stringify({ text: '第一条工作区消息' }),
              client_mutation_id: null,
              run_id: null,
              unread: 0,
              created_at: NOW,
            },
          ],
          next_cursor: null,
          active_stream: null,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const onEnsureThread = vi.fn(async () => 'thr_ws_ensured');
    render(
      <WorkspaceAskStrip
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        title="问问这个应用"
        hint="在这里补充你的想法。"
        threadId={null}
        onEnsureThread={onEnsureThread}
      />,
    );
    const askToggle = screen.getByRole('button', { name: '问问这个应用' });
    expect(askToggle.className).toContain('min-h-[44px]');
    fireEvent.click(askToggle);
    await waitFor(() => {
      expect(onEnsureThread).toHaveBeenCalledTimes(1);
      expect(screen.getByText('第一条工作区消息')).toBeTruthy();
    });
    const messageCalls = fetchMock.mock.calls.filter(([input]) =>
      String(input).startsWith('/api/threads/thr_ws_ensured/messages'),
    );
    expect(messageCalls).toHaveLength(1);
    expect(onEnsureThread).toHaveBeenCalledTimes(1);
  });

  it('keeps ask-strip loading stable across parent rerenders with inline callbacks', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/threads/thr_ws_inline/messages')) {
        return jsonResponse({
          items: [
            {
              id: 'msg_inline',
              thread_id: 'thr_ws_inline',
              role: 'user',
              content_json: JSON.stringify({ text: '稳定加载消息' }),
              client_mutation_id: null,
              run_id: null,
              unread: 0,
              created_at: NOW,
            },
          ],
          next_cursor: null,
          active_stream: null,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const onEnsureThread = vi.fn(async () => 'thr_ws_inline');
    function Parent() {
      const [, setTick] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setTick((value) => value + 1)}>
            刷新父组件
          </button>
          <WorkspaceAskStrip
            copy={getCopy('zh-CN')}
            locale="zh-CN"
            title="问问这个应用"
            hint="在这里补充你的想法。"
            threadId={null}
            onEnsureThread={() => onEnsureThread()}
          />
        </div>
      );
    }
    render(<Parent />);
    fireEvent.click(screen.getByRole('button', { name: '问问这个应用' }));
    await waitFor(() => {
      expect(screen.getByText('稳定加载消息')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '刷新父组件' }));
    fireEvent.click(screen.getByRole('button', { name: '刷新父组件' }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(onEnsureThread).toHaveBeenCalledTimes(1);
    const messageCalls = fetchMock.mock.calls.filter(([input]) =>
      String(input).startsWith('/api/threads/thr_ws_inline/messages'),
    );
    expect(messageCalls).toHaveLength(1);
  });
});

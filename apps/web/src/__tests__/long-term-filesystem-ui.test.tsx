import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CollectionHistoryDialog } from '../components/CollectionHistoryDialog.js';
import {
  CollectionWorkspace,
  isRevisionHistoryEligibleItem,
} from '../components/CollectionWorkspace.js';
import { SearchDialog } from '../components/Dialogs.js';
import { WatchWorkspace } from '../components/WatchWorkspace.js';
import { getCopy } from '../lib/i18n.js';
import type {
  GoalRecord,
  LibraryItemRecord,
  LibraryItemRevisionRecord,
  SearchResultPayload,
} from '../lib/types.js';

const NOW = '2026-12-23T10:00:00.000Z';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string, contentType = 'text/markdown; charset=utf-8'): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': contentType },
  });
}

function makeGoal(overrides: Partial<GoalRecord> = {}): GoalRecord {
  return {
    id: 'gol_lt',
    kind: 'goal',
    parent_id: null,
    title: '京都a行程',
    subtitle: '把路线收进工作区',
    status: 'active',
    thread_id: 'thread_main',
    workspace_thread_id: 'thr_ws_goal',
    derived_status: 'active',
    updated_at: NOW,
    ...overrides,
  };
}

function makeRevision(
  overrides: Partial<LibraryItemRevisionRecord> & { readonly rev: number },
): LibraryItemRevisionRecord {
  return {
    item_id: 'lib_doc',
    title: '读书记.md',
    content_hash: 'a'.repeat(64),
    bytes: 12,
    chars: 12,
    lines: 1,
    created_at: NOW,
    summary: {
      kind: 'updated',
      title_before: '读书记.md',
      title_after: '读书记.md',
      title_changed: false,
      chars_before: 10,
      chars_after: 12,
      chars_delta: 2,
      lines_before: 1,
      lines_after: 1,
      lines_delta: 0,
      added_lines: 0,
      removed_lines: 0,
      added_chars: 2,
      removed_chars: 0,
      excerpt_before: '旧内容',
      excerpt_after: '新内容',
    },
    human_summary: '增加 2 字',
    ...overrides,
  };
}

describe('ADR-0079 long-term filesystem UI', () => {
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

  it('SearchDialog labels Collection / Workspace / Device Files consistently and opens exact locators', async () => {
    const copy = getCopy('zh-CN');
    const en = getCopy('en-US');
    expect(copy.searchLibraryHeading).toBe('收藏');
    expect(copy.searchWorkspaceHeading).toBe('工作区');
    expect(copy.searchFilesHeading).toBe('设备文件');
    expect(en.searchLibraryHeading).toBe('Collection');
    expect(en.searchWorkspaceHeading).toBe('Workspaces');
    expect(en.searchFilesHeading).toBe('Device Files');

    const payload: SearchResultPayload = {
      claims: [],
      messages: [],
      boards: [],
      goals: [],
      library_items: [
        {
          id: 'lib_doc',
          title: '京都手记',
          artifact_kind: 'markdown',
          mime_type: 'text/markdown',
          bytes: 20,
          tags_json: '[]',
          created_at: NOW,
          source: 'collection',
          match_kind: 'content',
          snippet: '这里记录京都a路线',
          open: { kind: 'collection_item', item_id: 'lib_doc' },
        },
      ],
      workspace_documents: [
        {
          goal_id: 'gol_lt',
          goal_title: '京都a行程',
          path: 'docs/京都a.md',
          name: '京都a.md',
          rev: 1,
          source: 'workspace',
          match_kind: 'content',
          snippet: '都a的路线和抹茶地图',
          open: {
            kind: 'workspace_file',
            goal_id: 'gol_lt',
            path: 'docs/京都a.md',
            rev: 1,
          },
        },
      ],
      workspace_files: [
        {
          path: '/device-notes/notes.txt',
          name: 'notes.txt',
          size: 12,
          modified_at: NOW,
          mime_type: 'text/plain',
          source: 'device',
          match_kind: 'content',
          snippet: '都a设备记录',
        },
      ],
    };
    const onRunSearch = vi.fn(async () => payload);
    const onSelectWorkspaceFile = vi.fn();
    const onSelectLibraryItem = vi.fn();
    const onSelectFile = vi.fn();
    const onClose = vi.fn();
    render(
      <SearchDialog
        open
        copy={copy}
        locale="zh-CN"
        onClose={onClose}
        onRunSearch={onRunSearch}
        onSelectThread={() => undefined}
        onSelectLibraryItem={onSelectLibraryItem}
        onSelectWorkspaceFile={onSelectWorkspaceFile}
        onSelectFile={onSelectFile}
      />,
    );

    // Honest empty-query hint before any search.
    expect(screen.getByText(copy.searchEmptyHint)).toBeTruthy();
    const input = screen.getByRole('textbox', { name: copy.navSearch });
    fireEvent.change(input, { target: { value: '都a' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(onRunSearch).toHaveBeenCalledWith('都a'));

    expect(await screen.findByRole('heading', { name: '收藏' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '工作区' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '设备文件' })).toBeTruthy();
    expect(screen.getByText(/这里记录京都a路线/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /docs\/京都a\.md/ }));
    expect(onSelectWorkspaceFile).toHaveBeenCalledWith('gol_lt', 'docs/京都a.md', 1);

    fireEvent.click(screen.getByRole('button', { name: /京都手记/ }));
    expect(onSelectLibraryItem).toHaveBeenCalledWith('lib_doc');

    fireEvent.click(screen.getByRole('button', { name: /notes\.txt/ }));
    expect(onSelectFile).toHaveBeenCalledWith('/device-notes/notes.txt');
  });

  it('SearchDialog shows honest per-section and overall empty states', async () => {
    const copy = getCopy('zh-CN');
    const emptyPayload: SearchResultPayload = {
      claims: [],
      messages: [],
      boards: [],
      goals: [],
      library_items: [],
      workspace_documents: [],
      workspace_files: [],
    };
    render(
      <SearchDialog
        open
        copy={copy}
        locale="zh-CN"
        onClose={() => undefined}
        onRunSearch={async () => emptyPayload}
        onSelectThread={() => undefined}
      />,
    );
    const input = screen.getByRole('textbox', { name: copy.navSearch });
    fireEvent.change(input, { target: { value: '不存在' } });
    fireEvent.submit(input.closest('form')!);
    expect(await screen.findByText(copy.searchNoResults)).toBeTruthy();
    expect(screen.getByText(copy.searchNoLibrary)).toBeTruthy();
    expect(screen.getByText(copy.searchNoWorkspace)).toBeTruthy();
    expect(screen.getByText(copy.searchNoFiles)).toBeTruthy();
  });

  it('Collection detail exposes an in-place edit history dialog with view and restore', async () => {
    const item: LibraryItemRecord = {
      id: 'lib_doc',
      source_run_id: null,
      title: '读书记.md',
      artifact_kind: 'markdown',
      mime_type: 'text/markdown',
      bytes: 12,
      content_hash: 'b'.repeat(64),
      created_at: NOW,
    };
    const rev2 = makeRevision({
      rev: 2,
      content_hash: 'b'.repeat(64),
      summary: { ...makeRevision({ rev: 2 }).summary, added_chars: 2 },
    });
    const rev1 = makeRevision({
      rev: 1,
      summary: {
        ...makeRevision({ rev: 1 }).summary,
        kind: 'created',
        title_before: null,
        title_changed: false,
        chars_before: 0,
        lines_before: 0,
        added_lines: 1,
        added_chars: 10,
        excerpt_before: '',
        excerpt_after: '初稿内容',
      },
      human_summary: '新建「读书记.md」',
    });
    let restoredItem: LibraryItemRecord | null = null;
    const restoredRevs = [rev2, rev1];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/library/lib_doc/raw') return textResponse('第二版正文');
      if (url === '/api/library/lib_doc/revisions' && method === 'GET') {
        return jsonResponse({
          item_id: 'lib_doc',
          revisions: restoredRevs,
          items: restoredRevs,
          count: restoredRevs.length,
          latest_rev: 2,
        });
      }
      if (url === '/api/library/lib_doc/revisions/1' && method === 'GET') {
        return jsonResponse({
          item_id: 'lib_doc',
          revision: { ...rev1, content_text: '初稿内容' },
        });
      }
      if (url === '/api/library/lib_doc/revisions/1/restore' && method === 'POST') {
        restoredItem = { ...item, title: '读书记.md', content_hash: 'c'.repeat(64) };
        return jsonResponse({
          ok: true,
          changed: true,
          unchanged: false,
          item: restoredItem,
          revision: {
            ...rev2,
            rev: 3,
            summary: { ...rev2.summary, kind: 'restored', restored_from_rev: 1 },
          },
          revision_count: 3,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const onLibraryItemSynced = vi.fn();
    render(
      <CollectionWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        resolvedTheme="cotton-paper"
        docked={false}
        boards={[]}
        libraryItems={[item]}
        selectedBoardId={null}
        selectedItemId={item.id}
        onSelectBoard={() => undefined}
        onToggleDock={() => undefined}
        onCiteToChat={() => undefined}
        onUploadFile={async () => undefined}
        onUpdateLibraryItem={async () => undefined}
        onLibraryItemSynced={onLibraryItemSynced}
        onDeleteLibraryItem={async () => undefined}
        onPatchBoard={async () => undefined}
        onReorderBoards={async () => undefined}
        onDeleteBoard={async () => undefined}
      />,
    );
    const historyButtons = await screen.findAllByRole('button', { name: /改动记录/ });
    fireEvent.click(historyButtons[0]!);
    const dialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => expect(within(dialog).getAllByText('第 2 版').length).toBeGreaterThan(0));
    expect(within(dialog).getByText(/增加 2 字/)).toBeTruthy();
    expect(within(dialog).getByText('当前')).toBeTruthy();

    // View an older revision inline.
    const viewButtons = within(dialog).getAllByRole('button', { name: /看内容/ });
    fireEvent.click(viewButtons[viewButtons.length - 1]!);
    await waitFor(() => expect(within(dialog).getByText('初稿内容')).toBeTruthy());

    // Restore requires inline confirmation and reports success.
    const restoreButtons = within(dialog).getAllByRole('button', { name: /恢复这一版/ });
    fireEvent.click(restoreButtons[restoreButtons.length - 1]!);
    expect(within(dialog).getByText(/会生成一条新的改动记录/)).toBeTruthy();
    const confirmButtons = within(dialog).getAllByRole('button', { name: /恢复这一版/ });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).endsWith('/revisions/1/restore')),
      ).toBe(true),
    );
    expect(onLibraryItemSynced).toHaveBeenCalledWith(restoredItem);
    expect(await within(dialog).findByText('已恢复到这一版。')).toBeTruthy();
  });

  it('marks a revision current only when it matches live content hash and title', async () => {
    const copy = getCopy('zh-CN');
    const rev2 = makeRevision({ rev: 2, content_hash: 'a'.repeat(64) });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/library/lib_doc/revisions') {
        return jsonResponse({
          item_id: 'lib_doc',
          revisions: [rev2],
          items: [rev2],
          count: 1,
          latest_rev: 2,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const common = {
      open: true,
      itemId: 'lib_doc',
      itemTitle: '读书记.md',
      copy,
      locale: 'zh-CN' as const,
      timezone: 'Asia/Shanghai',
      onClose: () => undefined,
      onRestored: () => undefined,
    };
    const { rerender } = render(
      <CollectionHistoryDialog {...common} itemContentHash={'b'.repeat(64)} />,
    );
    await waitFor(() => expect(screen.getByText('第 2 版')).toBeTruthy());
    expect(screen.queryByText('当前')).toBeNull();
    expect(screen.getByRole('button', { name: '恢复这一版' })).toBeTruthy();

    rerender(<CollectionHistoryDialog {...common} itemContentHash={'a'.repeat(64)} />);
    await waitFor(() => expect(screen.getByText('当前')).toBeTruthy());

    // Title-only/unversioned edits leave the latest snapshot unmatched rather than mislabeled.
    rerender(
      <CollectionHistoryDialog
        {...common}
        itemTitle="改过标题.md"
        itemContentHash={'a'.repeat(64)}
      />,
    );
    await waitFor(() => expect(screen.queryByText('当前')).toBeNull());
  });

  it('hides revision history for media, PDF, office binaries, and oversized items', () => {
    const base: LibraryItemRecord = {
      id: 'lib_shape',
      source_run_id: null,
      title: '文档.md',
      artifact_kind: 'markdown',
      mime_type: 'text/markdown',
      bytes: 12,
      content_hash: 'a'.repeat(64),
      created_at: NOW,
    };
    expect(isRevisionHistoryEligibleItem(base)).toBe(true);
    expect(isRevisionHistoryEligibleItem({ ...base, title: '表.csv', mime_type: 'text/csv' })).toBe(
      true,
    );
    expect(
      isRevisionHistoryEligibleItem({ ...base, title: '图.png', mime_type: 'image/png' }),
    ).toBe(false);
    expect(
      isRevisionHistoryEligibleItem({
        ...base,
        title: '文档.pdf',
        mime_type: 'application/pdf',
      }),
    ).toBe(false);
    expect(
      isRevisionHistoryEligibleItem({
        ...base,
        title: '表格.xlsx',
        mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
    ).toBe(false);
    expect(
      isRevisionHistoryEligibleItem({
        ...base,
        title: '文档.docx',
        mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    ).toBe(false);
    expect(
      isRevisionHistoryEligibleItem({
        ...base,
        title: '大文件.md',
        bytes: 16 * 1024 * 1024 + 1,
      }),
    ).toBe(false);
    expect(isRevisionHistoryEligibleItem({ ...base, presentation_surface: 'app_bundle' })).toBe(
      false,
    );
  });

  it('Watch workspace shows the managed README badge and opens a focused workspace file from search', async () => {
    const copy = getCopy('zh-CN');
    const goal = makeGoal();
    const workspaceFiles = [
      { path: 'docs/京都a.md', sha256: 'c'.repeat(64), bytes: 20 },
      { path: 'AILORA_README.md', sha256: 'd'.repeat(64), bytes: 60, managed: true },
    ];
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
          head_rev: 1,
          workspace_thread_id: 'thr_ws_goal',
          updated_at: NOW,
          files: workspaceFiles,
          managed_readme: {
            goal_id: goal.id,
            path: 'AILORA_README.md',
            rev: 1,
            content_md: '这份目录自述由 Ailora 自动整理',
            content_sha256: 'd'.repeat(64),
            bytes: 60,
            generated_at: NOW,
            updated_at: NOW,
          },
          revisions: [
            {
              goal_id: goal.id,
              rev: 1,
              parent_rev: null,
              manifest_json: '{}',
              message_md: null,
              created_by_run_id: null,
              created_at: NOW,
              files: [{ path: 'docs/京都a.md', sha256: 'c'.repeat(64), bytes: 20 }],
            },
          ],
          latest_conflict: null,
        });
      }
      if (url.includes(`/api/goals/${goal.id}/workspace/file?`) && method === 'GET') {
        if (url.includes('AILORA_README.md')) {
          return textResponse('这份目录自述由 Ailora 自动整理');
        }
        return textResponse('都a的路线和抹茶地图');
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <WatchWorkspace
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[goal]}
        routines={[]}
        runs={[]}
        focusGoal={{ goalId: goal.id, nonce: 1, filePath: 'docs/京都a.md', rev: 1 }}
        onFocusConsumed={() => undefined}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={async () => undefined}
        onPatchGoal={async () => undefined}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
      />,
    );

    const dialog = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/workspace/file?'))).toBe(
        true,
      );
    });
    expect(await within(dialog).findByText('都a的路线和抹茶地图')).toBeTruthy();
    expect(within(dialog).getByText('自动整理')).toBeTruthy();
    expect(within(dialog).getByText('AILORA_README.md')).toBeTruthy();
  });

  it('resolves a stale managed README search hit against the live workspace head', async () => {
    const copy = getCopy('zh-CN');
    const goal = makeGoal();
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
          head_rev: 2,
          workspace_thread_id: 'thr_ws_goal',
          updated_at: NOW,
          files: [{ path: 'AILORA_README.md', sha256: 'd'.repeat(64), bytes: 60, managed: true }],
          managed_readme: {
            goal_id: goal.id,
            path: 'AILORA_README.md',
            rev: 2,
            content_md: '更新后的目录自述',
            content_sha256: 'd'.repeat(64),
            bytes: 60,
            generated_at: NOW,
            updated_at: NOW,
          },
          revisions: [
            {
              goal_id: goal.id,
              rev: 2,
              parent_rev: 1,
              manifest_json: '{}',
              message_md: null,
              created_by_run_id: null,
              created_at: NOW,
              files: [],
            },
          ],
          latest_conflict: null,
        });
      }
      if (url.includes(`/api/goals/${goal.id}/workspace/file?`) && method === 'GET') {
        return textResponse('更新后的目录自述');
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <WatchWorkspace
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        docked={false}
        goals={[goal]}
        routines={[]}
        runs={[]}
        focusGoal={{
          goalId: goal.id,
          nonce: 1,
          filePath: 'AILORA_README.md',
          rev: 1,
        }}
        onFocusConsumed={() => undefined}
        onToggleDock={() => undefined}
        onDiscussInChat={() => undefined}
        onSelectStarterCategory={() => undefined}
        onCreateGoal={async () => undefined}
        onPatchGoal={async () => undefined}
        onDeleteGoal={async () => undefined}
        onCreateRoutine={async () => undefined}
      />,
    );
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) =>
        String(url).includes('/workspace/file?path=AILORA_README.md'),
      );
      expect(call).toBeTruthy();
      expect(String(call![0])).toContain('rev=2');
    });
    expect(await screen.findByText('更新后的目录自述')).toBeTruthy();
  });

  it('resets history detail state and ignores stale responses when switching items', async () => {
    const copy = getCopy('zh-CN');
    const revFor = (itemId: string): LibraryItemRevisionRecord =>
      makeRevision({
        item_id: itemId,
        rev: 1,
        title: itemId === 'lib_a' ? '甲文档.md' : '乙文档.md',
        summary: {
          ...makeRevision({ rev: 1 }).summary,
          kind: 'created',
          title_before: null,
          title_changed: false,
          chars_before: 0,
          lines_before: 0,
          added_lines: 1,
          added_chars: 4,
          excerpt_before: '',
          excerpt_after: itemId === 'lib_a' ? '甲的旧正文' : '乙的新正文',
        },
      });
    let resolveAlpha!: (value: Response) => void;
    const alphaDetail = new Promise<Response>((resolve) => {
      resolveAlpha = resolve;
    });
    const fetchMock = vi.fn((input: RequestInfo | URL): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/library/lib_a/revisions') {
        return Promise.resolve(
          jsonResponse({
            item_id: 'lib_a',
            revisions: [revFor('lib_a')],
            items: [revFor('lib_a')],
            count: 1,
            latest_rev: 1,
          }),
        );
      }
      if (url === '/api/library/lib_a/revisions/1') return alphaDetail;
      if (url === '/api/library/lib_b/revisions') {
        return Promise.resolve(
          jsonResponse({
            item_id: 'lib_b',
            revisions: [revFor('lib_b')],
            items: [revFor('lib_b')],
            count: 1,
            latest_rev: 1,
          }),
        );
      }
      if (url === '/api/library/lib_b/revisions/1') {
        return Promise.resolve(
          jsonResponse({
            item_id: 'lib_b',
            revision: { ...revFor('lib_b'), content_text: '乙的新正文' },
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);
    const common = {
      open: true,
      copy,
      locale: 'zh-CN' as const,
      timezone: 'Asia/Shanghai',
      onClose: () => undefined,
      onRestored: () => undefined,
    };
    const { rerender } = render(
      <CollectionHistoryDialog {...common} itemId="lib_a" itemTitle="甲文档.md" />,
    );
    const dialogA = await waitFor(() => {
      const el = document.querySelector('dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() =>
      expect(within(dialogA).getByRole('button', { name: /看内容/ })).toBeTruthy(),
    );
    fireEvent.click(within(dialogA).getByRole('button', { name: /看内容/ }));

    // Switch to another item while the first detail request is still in flight.
    rerender(<CollectionHistoryDialog {...common} itemId="lib_b" itemTitle="乙文档.md" />);
    await act(async () => {
      resolveAlpha(
        jsonResponse({
          item_id: 'lib_a',
          revision: { ...revFor('lib_a'), content_text: '甲的旧正文' },
        }),
      );
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(within(dialogA).getByRole('button', { name: /看内容/ })).toBeTruthy(),
    );
    expect(within(dialogA).queryByText('甲的旧正文')).toBeNull();
    fireEvent.click(within(dialogA).getByRole('button', { name: /看内容/ }));
    expect(await within(dialogA).findByText('乙的新正文')).toBeTruthy();
    expect(within(dialogA).queryByText('甲的旧正文')).toBeNull();
  });
});

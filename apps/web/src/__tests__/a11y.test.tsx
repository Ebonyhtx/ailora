import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CollectionWorkspace } from '../components/CollectionWorkspace.js';
import { CommitmentDetailDialog } from '../components/CommitmentDetailDialog.js';
import { FootprintDetailDialog } from '../components/FootprintDetailDialog.js';
import { WatchWorkspace } from '../components/WatchWorkspace.js';
import {
  ModelsSection,
  scrubReasoningLevelForChoices,
} from '../components/settings/ModelsSection.js';
import { NumberField } from '../components/ui/NumberField.js';
import { TimeField } from '../components/ui/TimeField.js';
import { useAiloraDialog } from '../components/ui/useAiloraDialog.js';
import { getCopy } from '../lib/i18n.js';
import type { ModelConfigState } from '../lib/types.js';

describe('W2 accessibility primitives and safety', () => {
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

  it('supports keyboard stepping and roving active option in TimeField', async () => {
    const onChange = vi.fn();
    render(
      <TimeField
        value="09:30"
        onChange={onChange}
        ariaLabel="夜间静谧开始时间"
        hourLabel="时"
        minuteLabel="分"
        nowLabel="此刻"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '夜间静谧开始时间' }));
    const hourWheel = await waitFor(() => screen.getByRole('spinbutton', { name: '时' }));
    expect(hourWheel.getAttribute('aria-valuenow')).toBe('9');
    fireEvent.keyDown(hourWheel, { key: 'ArrowDown' });
    expect(onChange).toHaveBeenCalledWith('10:30');
    await waitFor(() => {
      expect(hourWheel.getAttribute('aria-valuenow')).toBe('10');
    });
    const minuteWheel = screen.getByRole('spinbutton', { name: '分' });
    fireEvent.keyDown(minuteWheel, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenCalledWith('10:29');
    fireEvent.keyDown(minuteWheel, { key: 'End' });
    expect(onChange).toHaveBeenCalledWith('10:59');
    fireEvent.keyDown(minuteWheel, { key: 'Home' });
    expect(onChange).toHaveBeenCalledWith('10:00');
    fireEvent.keyDown(minuteWheel, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('spinbutton', { name: '时' })).toBeNull();
    });
  });

  it('localizes NumberField step button labels', () => {
    render(
      <NumberField
        value="3"
        onChange={() => undefined}
        ariaLabel="每日上限"
        decreaseLabel="减少"
        increaseLabel="增加"
        min={0}
        max={999}
      />,
    );
    expect(screen.getByRole('button', { name: '减少' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '增加' })).toBeTruthy();
  });

  it('requires confirmation before deleting a collection board or item', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const board = {
      id: 'brd_confirm_1',
      slug: 'confirm-board',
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
      id: 'lib_confirm_1',
      source_run_id: null,
      title: '整理稿.md',
      artifact_kind: 'markdown' as const,
      mime_type: 'text/markdown',
      bytes: 128,
      created_at: nowIso,
    };
    const onDeleteBoard = vi.fn(async () => undefined);
    const onDeleteLibraryItem = vi.fn(async () => undefined);
    const copy = getCopy('zh-CN');
    const view = render(
      <CollectionWorkspace
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        resolvedTheme="cotton-paper"
        docked={false}
        boards={[board]}
        libraryItems={[item]}
        selectedBoardId={null}
        onSelectBoard={() => undefined}
        onToggleDock={() => undefined}
        onCiteToChat={() => undefined}
        onUploadFile={async () => undefined}
        onUpdateLibraryItem={async () => undefined}
        onDeleteLibraryItem={onDeleteLibraryItem}
        onPatchBoard={async () => undefined}
        onReorderBoards={async () => undefined}
        onDeleteBoard={onDeleteBoard}
      />,
    );

    fireEvent.click(within(view.container).getByRole('button', { name: /按来源筛选/ }));
    fireEvent.click(
      within(view.container).getByRole('button', { name: copy.collection.listViewLabel }),
    );
    fireEvent.click(within(view.container).getByRole('button', { name: /按来源筛选/ }));
    const deleteButtons = within(view.container).getAllByRole('button', { name: '删除' });
    expect(deleteButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(deleteButtons[0]!);
    expect(within(view.container).getByText('移入回收站？')).toBeTruthy();
    expect(onDeleteBoard).not.toHaveBeenCalled();
    expect(onDeleteLibraryItem).not.toHaveBeenCalled();
    fireEvent.click(within(view.container).getByRole('button', { name: '取消' }));
    expect(onDeleteBoard).not.toHaveBeenCalled();

    fireEvent.click(deleteButtons[0]!);
    fireEvent.click(within(view.container).getByRole('button', { name: '移入回收站' }));
    await waitFor(() => {
      expect(onDeleteBoard).toHaveBeenCalledWith('brd_confirm_1');
    });
    expect(onDeleteLibraryItem).not.toHaveBeenCalled();

    const itemDeleteButtons = within(view.container).getAllByRole('button', { name: '删除' });
    fireEvent.click(itemDeleteButtons[itemDeleteButtons.length - 1]!);
    fireEvent.click(within(view.container).getByRole('button', { name: '移入回收站' }));
    await waitFor(() => {
      expect(onDeleteLibraryItem).toHaveBeenCalledWith('lib_confirm_1');
    });
  });

  it('confirms permanent trash deletion and surfaces restore failures', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const copy = getCopy('zh-CN');
    const onPermanentDeleteBoard = vi.fn(async () => undefined);
    const onRestoreBoard = vi.fn(async () => {
      throw new Error('restore failed');
    });
    const view = render(
      <CollectionWorkspace
        copy={copy}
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
              id: 'brd_trash_confirm',
              slug: 'trash-board',
              title: '旧日画板',
              icon: 'layout-grid',
              kind: 'html_app',
              pinned_to_rail: 0,
              sort_order: 1,
              config_json: '{}',
              archived_to_home_at: null,
              updated_at: nowIso,
              deleted_at: nowIso,
              days_remaining: 29,
            },
          ],
          library_items: [],
        }}
        onRestoreBoard={onRestoreBoard}
        onPermanentDeleteBoard={onPermanentDeleteBoard}
      />,
    );

    fireEvent.click(within(view.container).getByRole('button', { name: '管理收藏' }));
    fireEvent.click(within(view.container).getByRole('menuitem', { name: /回收站/ }));
    fireEvent.click(within(view.container).getByRole('button', { name: '彻底删掉' }));
    expect(onPermanentDeleteBoard).not.toHaveBeenCalled();
    expect(within(view.container).getByText('确认删除？')).toBeTruthy();
    fireEvent.click(within(view.container).getByRole('button', { name: '确认删除' }));
    // Permanent deletion enters the SwipeToast undo grace window before invoking the API.
    expect(onPermanentDeleteBoard).not.toHaveBeenCalled();
    const toast = within(view.container).getByRole('status');
    expect(toast.textContent).toContain('即将彻底删除：旧日画板');
    expect(within(toast).getByRole('button', { name: '撤销' })).toBeTruthy();
    fireEvent.click(within(toast).getByRole('button', { name: '关闭' }));
    await waitFor(() => {
      expect(onPermanentDeleteBoard).toHaveBeenCalledWith('brd_trash_confirm');
    });

    fireEvent.click(within(view.container).getByRole('button', { name: '放回收藏' }));
    await waitFor(() => {
      expect(within(view.container).getByRole('alert').textContent).toContain(
        copy.collectionActionFailed,
      );
    });
  });

  it('shows loading and retry states when goal detail fails to load', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const goal = {
      id: 'goal_retry',
      kind: 'goal' as const,
      parent_id: null,
      title: '加载失败目标',
      subtitle: null,
      routine_id: null,
      status: 'active' as const,
      updated_at: nowIso,
    };
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url === '/api/goals/goal_retry/detail') {
          attempts += 1;
          if (attempts === 1) throw new Error('network down');
          return new Response(
            JSON.stringify({
              goal,
              subgoals: [],
              routines: [],
              activity: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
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
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^加载失败目标/ }));
    const dialog = await waitFor(() => {
      const el = document.querySelector('dialog.ailora-dialog[open]') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      expect(within(dialog).getByRole('alert').textContent).toContain(
        getCopy('zh-CN').detailLoadError,
      );
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(within(dialog).getByText('加载失败目标')).toBeTruthy();
    });
  });

  it('renders loading and error states with retry in run and routine detail dialogs', async () => {
    const copy = getCopy('zh-CN');
    const onRetry = vi.fn();
    const footprint = render(
      <FootprintDetailDialog
        open
        detail={null}
        loading
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onStopRun={() => undefined}
      />,
    );
    expect(screen.getByText(copy.detailLoadingLabel)).toBeTruthy();
    footprint.rerender(
      <FootprintDetailDialog
        open
        detail={null}
        loading={false}
        error={copy.detailLoadError}
        onRetry={onRetry}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onStopRun={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: copy.retryAction }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    footprint.unmount();

    const commitment = render(
      <CommitmentDetailDialog
        open
        detail={null}
        loading
        copy={copy}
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
    expect(screen.getByText(copy.detailLoadingLabel)).toBeTruthy();
    commitment.rerender(
      <CommitmentDetailDialog
        open
        detail={null}
        loading={false}
        error={copy.detailLoadError}
        onRetry={onRetry}
        copy={copy}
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
    fireEvent.click(screen.getByRole('button', { name: copy.retryAction }));
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('keeps the recycle-bin confirm open and shows an alert when emptying trash fails', async () => {
    const nowIso = '2026-12-14T00:00:00.000Z';
    const copy = getCopy('zh-CN');
    const onEmptyTrash = vi.fn(async () => {
      throw new Error('empty failed');
    });
    const view = render(
      <CollectionWorkspace
        copy={copy}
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
              id: 'brd_trash_empty',
              slug: 'trash-board',
              title: '旧日画板',
              icon: 'layout-grid',
              kind: 'html_app',
              pinned_to_rail: 0,
              sort_order: 1,
              config_json: '{}',
              archived_to_home_at: null,
              updated_at: nowIso,
              deleted_at: nowIso,
              days_remaining: 29,
            },
          ],
          library_items: [],
        }}
        onEmptyTrash={onEmptyTrash}
      />,
    );

    fireEvent.click(within(view.container).getByRole('button', { name: '管理收藏' }));
    fireEvent.click(within(view.container).getByRole('menuitem', { name: /回收站/ }));
    fireEvent.click(within(view.container).getByRole('button', { name: '清空回收站' }));
    fireEvent.click(within(view.container).getByRole('button', { name: '确认清空' }));
    await waitFor(() => {
      expect(onEmptyTrash).toHaveBeenCalledTimes(1);
      expect(within(view.container).getByRole('alert').textContent).toContain(
        copy.collectionActionFailed,
      );
    });
    expect(within(view.container).getByRole('button', { name: '确认清空' })).toBeTruthy();
  });

  it('does not close a dialog when a drag starts inside content and releases outside', () => {
    const onClose = vi.fn();
    function Harness({ open }: { readonly open: boolean }) {
      const { ref, onCancel, onClickBackdrop, dialogProps } = useAiloraDialog(open, onClose);
      if (!open) return null;
      return (
        <dialog ref={ref} onCancel={onCancel} onClick={onClickBackdrop} {...dialogProps}>
          <input aria-label="模型名称" defaultValue="gpt-test" />
        </dialog>
      );
    }
    const view = render(<Harness open={false} />);
    expect(document.querySelector('dialog')).toBeNull();
    view.rerender(<Harness open />);
    const dialog = document.querySelector('dialog') as HTMLDialogElement;
    const input = screen.getByLabelText('模型名称');

    fireEvent.mouseDown(input);
    fireEvent.click(dialog, { clientX: 500, clientY: 500 });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.mouseDown(dialog);
    fireEvent.click(dialog, { clientX: 500, clientY: 500 });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('restores focus to the trigger when a lazily mounted dialog unmounts while open', () => {
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = '打开翻找';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    function Harness() {
      const { ref, onCancel, onClickBackdrop, dialogProps } = useAiloraDialog(
        true,
        () => undefined,
      );
      return (
        <dialog ref={ref} onCancel={onCancel} onClick={onClickBackdrop} {...dialogProps}>
          <input aria-label="主动作" />
        </dialog>
      );
    }

    const view = render(<Harness />);
    const input = screen.getByLabelText('主动作');
    input.focus();
    expect(document.activeElement).toBe(input);

    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('rolls back optimistic model changes when saving fails', async () => {
    const modelConfig: ModelConfigState = {
      vault_unlocked: true,
      configured_handles: ['cred://prv_test'],
      providers_v2: {
        version: 2,
        assignments: { primaryModelRef: 'prv_test::gpt-test' },
        providers: [
          {
            id: 'prv_test',
            name: 'Test Provider',
            providerKind: 'openai_compatible',
            apiProtocol: 'openai_chat',
            credentialHandle: 'cred://prv_test',
            enabled: true,
            models: [
              {
                id: 'mod_test',
                modelId: 'gpt-test',
                kind: 'chat',
                inputCostPer1M: 0,
                outputCostPer1M: 0,
                enabled: true,
              },
            ],
          },
        ],
      },
    };
    const onNotify = vi.fn();
    const onSaveModelConfig = vi.fn(async () => {
      throw new Error('save failed');
    });
    const { container } = render(
      <ModelsSection
        locale="zh-CN"
        modelConfig={modelConfig}
        catalog={null}
        onSaveModelConfig={onSaveModelConfig}
        onTestModel={vi.fn(async () => ({ ok: true }))}
        onNotify={onNotify}
      />,
    );

    const toggle = within(container).getByRole('switch', { name: '开关 gpt-test' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(onSaveModelConfig).toHaveBeenCalled();
      expect(onNotify).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(
        within(container)
          .getByRole('switch', { name: '开关 gpt-test' })
          .getAttribute('aria-checked'),
      ).toBe('true');
    });
  });

  it('scrubs explicit tier reasoning when switching to a model without declared levels', () => {
    expect(scrubReasoningLevelForChoices('high', ['off', 'low', 'high'])).toBe('high');
    expect(scrubReasoningLevelForChoices('high', ['off', 'low'])).toBe('default');
    expect(scrubReasoningLevelForChoices('high', [])).toBe('default');
    expect(scrubReasoningLevelForChoices('default', [])).toBe('default');
    expect(scrubReasoningLevelForChoices(undefined, [])).toBeUndefined();
  });
});

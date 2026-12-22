import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ChatStream } from '../components/ChatStream.js';
import { MemoryRhythmSection } from '../components/settings/MemoryRhythmSection.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { getCopy } from '../lib/i18n.js';
import type { MessageRecord, UiPrefs } from '../lib/types.js';

function makePrefs(overrides: Partial<UiPrefs> = {}): UiPrefs {
  return {
    font_scale: 'comfortable',
    motion_intensity: 'full',
    quiet_hours_enabled: true,
    quiet_hours_start: '23:00',
    quiet_hours_end: '07:30',
    proactive_reminders_enabled: true,
    max_proactive_per_day: 3,
    heartbeat_enabled: true,
    heartbeat_checks_per_day: 3,
    auto_approve_personality_edits: true,
    auto_approve_local_checkpoints: false,
    show_receipt_entry: false,
    ...overrides,
  };
}

describe('memory autonomy settings and proposal slips', () => {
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
  });

  it('requires a second confirmation before toggling familiarity or memory pause', () => {
    const onPatchUiPrefs = vi.fn();
    const onToggleMemoryPaused = vi.fn();
    const copy = getSettingsCopy('zh-CN');
    render(
      <MemoryRhythmSection
        copy={copy}
        locale="zh-CN"
        memoryPaused={false}
        onToggleMemoryPaused={onToggleMemoryPaused}
        uiPrefs={makePrefs()}
        onPatchUiPrefs={onPatchUiPrefs}
        onNotify={vi.fn()}
      />,
    );

    const familiarSwitch = screen.getByRole('switch', { name: '让 Ailora 慢慢熟悉你' });
    expect(familiarSwitch.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(familiarSwitch);
    expect(onPatchUiPrefs).not.toHaveBeenCalled();
    expect(screen.getByText(/关闭后，改动「关于你」「心性」或「自述」前会先递卡片/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onPatchUiPrefs).not.toHaveBeenCalled();

    fireEvent.click(familiarSwitch);
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }));
    expect(onPatchUiPrefs).toHaveBeenCalledWith({ auto_approve_personality_edits: false });

    const pauseSwitch = screen.getByRole('switch', { name: '暂缓记下新的日常细节' });
    fireEvent.click(pauseSwitch);
    expect(onToggleMemoryPaused).not.toHaveBeenCalled();
    expect(screen.getByText(/开启后，新的日常细节先不记录/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    expect(onToggleMemoryPaused).toHaveBeenCalledWith(true);

    expect(document.body.textContent).not.toMatch(/SQLite|Vault|prompt cache/i);
  });

  it('requires a second confirmation for proactive reminders and check-ins in both directions', () => {
    const onPatchUiPrefs = vi.fn();
    const copy = getSettingsCopy('zh-CN');
    const renderSection = (prefs: UiPrefs) => (
      <MemoryRhythmSection
        copy={copy}
        locale="zh-CN"
        memoryPaused={false}
        onToggleMemoryPaused={vi.fn()}
        uiPrefs={prefs}
        onPatchUiPrefs={onPatchUiPrefs}
        onNotify={vi.fn()}
      />
    );
    const { rerender } = render(renderSection(makePrefs()));

    const reminders = screen.getByRole('switch', { name: '主动提醒' });
    fireEvent.click(reminders);
    expect(onPatchUiPrefs).not.toHaveBeenCalled();
    expect(
      screen.getByText(/普通的主动提醒、定时任务结果和到期提示不再主动递到对话里/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onPatchUiPrefs).not.toHaveBeenCalled();
    fireEvent.click(reminders);
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }));
    expect(onPatchUiPrefs).toHaveBeenCalledWith({ proactive_reminders_enabled: false });
    onPatchUiPrefs.mockClear();

    rerender(
      renderSection(makePrefs({ proactive_reminders_enabled: false, heartbeat_enabled: false })),
    );
    fireEvent.click(screen.getByRole('switch', { name: '主动提醒' }));
    expect(onPatchUiPrefs).not.toHaveBeenCalled();
    expect(screen.getByText(/审批和等你确认的卡片本来就会照常出现/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    expect(onPatchUiPrefs).toHaveBeenCalledWith({ proactive_reminders_enabled: true });
    onPatchUiPrefs.mockClear();

    rerender(
      renderSection(makePrefs({ proactive_reminders_enabled: true, heartbeat_enabled: false })),
    );
    fireEvent.click(screen.getByRole('switch', { name: '主动联系' }));
    expect(onPatchUiPrefs).not.toHaveBeenCalled();
    expect(screen.getByText(/每天早、中、晚三个时段会安静看一眼/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    expect(onPatchUiPrefs).toHaveBeenCalledWith({ heartbeat_enabled: true });
    onPatchUiPrefs.mockClear();

    rerender(
      renderSection(makePrefs({ proactive_reminders_enabled: true, heartbeat_enabled: true })),
    );
    fireEvent.click(screen.getByRole('switch', { name: '主动联系' }));
    expect(onPatchUiPrefs).not.toHaveBeenCalled();
    expect(screen.getByText(/不再定时巡视或回望/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }));
    expect(onPatchUiPrefs).toHaveBeenCalledWith({ heartbeat_enabled: false });
  });

  it('requires a second confirmation for auto-approve local checks in both directions', () => {
    const onPatchUiPrefs = vi.fn();
    const copy = getSettingsCopy('zh-CN');
    const renderSection = (prefs: UiPrefs) => (
      <MemoryRhythmSection
        copy={copy}
        locale="zh-CN"
        memoryPaused={false}
        onToggleMemoryPaused={vi.fn()}
        uiPrefs={prefs}
        onPatchUiPrefs={onPatchUiPrefs}
        onNotify={vi.fn()}
      />
    );
    const { rerender } = render(renderSection(makePrefs()));

    const autoCheck = screen.getByRole('switch', { name: '自动放行本地确认' });
    expect(autoCheck.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(autoCheck);
    expect(onPatchUiPrefs).not.toHaveBeenCalled();
    expect(screen.getByText(/没有外部影响的计划、观感与本地交付确认会直接继续/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onPatchUiPrefs).not.toHaveBeenCalled();

    fireEvent.click(autoCheck);
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    expect(onPatchUiPrefs).toHaveBeenCalledWith({ auto_approve_local_checkpoints: true });
    onPatchUiPrefs.mockClear();

    rerender(renderSection(makePrefs({ auto_approve_local_checkpoints: true })));
    fireEvent.click(screen.getByRole('switch', { name: '自动放行本地确认' }));
    expect(onPatchUiPrefs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }));
    expect(onPatchUiPrefs).toHaveBeenCalledWith({ auto_approve_local_checkpoints: false });
  });

  it('renders an inline proposal slip and reports approve/reject from the card', () => {
    const onDecideProposalSlip = vi.fn();
    const proposalMessage: MessageRecord = {
      id: 'msg_prop_card',
      thread_id: 'thread_main',
      role: 'card',
      content_json: JSON.stringify({
        id: 'msg_prop_card',
        card_id: 'crd_prop_1',
        kind: 'proposal',
        proposal_id: 'pp_1',
        doc_key: 'USER.md',
        doc_label: '关于你',
        title: '关于「关于你」的一处修改',
        prompt: '用户第一次告诉我称呼是 cake，想记进关于你的手稿里。',
        diff_md: '```diff\n-- （还在慢慢认识你）\n+- 称呼：cake\n```',
        blocks_presence: false,
        status: 'pending',
      }),
      client_mutation_id: null,
      run_id: null,
      unread: 1,
      created_at: '2026-12-14T14:41:00.000Z',
    };

    render(
      <ChatStream
        threadId="thread_main"
        messages={[proposalMessage]}
        streamingText={null}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="2026-12-14"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
        onDecideProposalSlip={onDecideProposalSlip}
      />,
    );

    const slip = document.querySelector('[data-slip-kind="proposal"]') as HTMLElement;
    expect(slip).toBeTruthy();
    expect(slip.classList.contains('slip-card')).toBe(true);
    expect(slip.querySelector('.slip-card-header')).toBeTruthy();
    expect(slip.querySelector('.slip-card-body')).toBeTruthy();
    expect(slip.querySelector('.slip-card-body-shell .soft-scroll')).toBeTruthy();
    expect(slip.querySelector('.slip-card-footer')).toBeTruthy();
    expect(within(slip).getByText('关于「关于你」的一处修改')).toBeTruthy();
    expect(within(slip).getByText('看看改动')).toBeTruthy();
    fireEvent.click(within(slip).getByRole('button', { name: '写进去吧' }));
    expect(onDecideProposalSlip).toHaveBeenCalledWith('msg_prop_card', 'pp_1', 'approve');

    cleanup();
    const reject = vi.fn();
    render(
      <ChatStream
        threadId="thread_main"
        messages={[proposalMessage]}
        streamingText={null}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="2026-12-14"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
        onDecideProposalSlip={reject}
      />,
    );
    const slip2 = document.querySelector('[data-slip-kind="proposal"]') as HTMLElement;
    fireEvent.click(within(slip2).getByRole('button', { name: '先不改' }));
    expect(reject).toHaveBeenCalledWith('msg_prop_card', 'pp_1', 'reject');
  });
});

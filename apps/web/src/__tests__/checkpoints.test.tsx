import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckpointCard } from '../components/CheckpointCard.js';
import { ChatStream } from '../components/ChatStream.js';
import { RequestDetailDialog } from '../components/RequestDetailDialog.js';
import { FootprintDetailDialog } from '../components/FootprintDetailDialog.js';
import { ActiveRunsBoard } from '../components/ActiveRunsBoard.js';
import { CompanionPanel } from '../components/CompanionPanel.js';
import { ApiRequestError } from '../lib/api.js';
import { getCopy } from '../lib/i18n.js';
import { buildWaitQueue } from '../lib/request-queue.js';
import { selectActiveRuns } from '../lib/active-runs.js';
import { buildReminderEntries } from '../lib/attention-reminders.js';
import type {
  CapsuleItemRecord,
  EphemeralSlipPayload,
  MessageRecord,
  RequestDetailPayload,
  RequestEntry,
  RunDetailPayload,
  RunRecord,
} from '../lib/types.js';

afterEach(() => cleanup());

const NOW = Date.parse('2026-12-17T12:00:00.000Z');

function message(
  id: string,
  payload: Record<string, unknown>,
  createdAt = '2026-12-17T10:00:00.000Z',
): MessageRecord {
  return {
    id,
    thread_id: 'thread_main',
    role: 'card',
    content_json: JSON.stringify({ id, ...payload }),
    client_mutation_id: null,
    run_id: 'run_1',
    unread: 0,
    created_at: createdAt,
  };
}

function chatProps(overrides: Record<string, unknown> = {}) {
  return {
    threadId: 'thread_main',
    messages: [] as MessageRecord[],
    streamingText: null,
    copy: getCopy('zh-CN'),
    locale: 'zh-CN' as const,
    timezone: 'Asia/Shanghai',
    chapterDate: '十二月十七日',
    onResolveChoice: () => undefined,
    onApproveSlip: vi.fn(),
    onSelectThemeFromSlip: () => undefined,
    ...overrides,
  };
}

function requestEntry(overrides: Partial<RequestEntry>): RequestEntry {
  return {
    id: 'apr_1',
    source_kind: 'approval',
    title: '需要确认',
    subtitle: 'browser · shop.example.com',
    status: 'pending',
    thread_id: 'thread_main',
    message_id: 'msg_1',
    expires_at: null,
    created_at: '2026-12-17T10:00:00.000Z',
    ...overrides,
  };
}

function runRecord(overrides: Partial<RunRecord>): RunRecord {
  return {
    id: 'run_1',
    thread_id: 'thread_main',
    title: '任务',
    mode: 'react',
    status: 'running',
    current_round: 1,
    max_rounds: 6,
    created_at: '2026-12-17T10:00:00.000Z',
    updated_at: '2026-12-17T11:55:00.000Z',
    completed_at: null,
    ...overrides,
  };
}

describe('ADR-0050 checkpoint card and evidence rendering', () => {
  it('labels a delivery checkpoint without duplicating the confirmation prefix', () => {
    const slip: EphemeralSlipPayload = {
      id: 'msg_cp_delivery',
      kind: 'checkpoint',
      checkpoint_id: 'chk_delivery',
      checkpoint_kind: 'delivery',
      title: '三篇文章',
      prompt: '确认交付这三篇文章吗？',
      allow_comment: true,
      status: 'pending',
      created_at: '2026-12-17T10:00:00.000Z',
    };
    const view = render(
      <CheckpointCard
        slip={slip}
        locale="zh-CN"
        nowMs={NOW}
        busy={false}
        error={null}
        onDecide={() => undefined}
      />,
    );
    const eyebrow = view.container.querySelector('.slip-card-eyebrow');
    expect(eyebrow?.textContent).toBe('请你确认交付');
    expect(eyebrow?.textContent).not.toContain('·');
    const english = render(
      <CheckpointCard
        slip={slip}
        locale="en-US"
        nowMs={NOW}
        busy={false}
        error={null}
        onDecide={() => undefined}
      />,
    );
    const enEyebrow = english.container.querySelector('.slip-card-eyebrow');
    expect(enEyebrow?.textContent).toBe('Delivery checkpoint');
    expect(enEyebrow?.textContent).not.toContain('·');
  });

  it('marks a merged browser payment amount as copied from page text when no balance note is present', () => {
    const slip: EphemeralSlipPayload = {
      id: 'msg_cp_amount',
      kind: 'checkpoint',
      checkpoint_id: 'chk_amount',
      checkpoint_kind: 'spend',
      title: '确认支付',
      allow_comment: true,
      status: 'pending',
      spend: { amount: 12.5, currency: 'USD', target: 'Bookshop' },
      merged_payment: true,
      payment_approval: {
        connector: 'browser',
        destination: 'https://shop.example.com',
        use_case: 'browser_purchase',
        impact_summary: '确认支付 $12.5 给 Bookshop',
        risk_tier: 'high',
        scope: 'once',
        ttl_minutes: 15,
      },
      created_at: '2026-10-17T10:00:00.000Z',
    };
    render(
      <CheckpointCard
        slip={slip}
        locale="zh-CN"
        nowMs={NOW}
        busy={false}
        error={null}
        onDecide={() => undefined}
      />,
    );
    expect(screen.getByText(/来自页面文本，仅供参考/)).toBeTruthy();
  });

  it('renders spend/evidence sections, invalid evidence, and all decision flows', () => {
    const onDecide = vi.fn();
    const slip: EphemeralSlipPayload = {
      id: 'msg_cp',
      kind: 'checkpoint',
      checkpoint_id: 'chk_1',
      checkpoint_kind: 'spend',
      title: '确认支付方案',
      prompt: '确认购买这本书吗？',
      evidence: [
        { kind: 'image', title: '封面', library_item_id: 'lib_img', mime_type: 'image/png' },
        { kind: 'video', title: '演示', library_item_id: 'lib_video', mime_type: 'video/mp4' },
        { kind: 'audio', title: '语音', library_item_id: 'lib_audio', mime_type: 'audio/mpeg' },
        {
          kind: 'pdf',
          title: '订单.pdf',
          library_item_id: 'lib_pdf',
          mime_type: 'application/pdf',
        },
        { kind: 'text', title: '备注', text: '这是纯文本证据' },
        { kind: 'link', title: '商品页', path_ref: 'https://shop.example.com/item' },
        { kind: 'image', title: '失效图片' },
      ],
      allow_comment: true,
      status: 'pending',
      spend: { amount: 12.5, currency: 'USD', target: 'Bookshop', balance_text: '余额 $80' },
      merged_payment: true,
      payment_approval: {
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        impact_summary: '确认支付 $12.5 给 Bookshop',
        risk_tier: 'high',
        scope: 'once',
        ttl_minutes: 15,
      },
      created_at: '2026-12-17T10:00:00.000Z',
    };
    const view = render(
      <CheckpointCard
        slip={slip}
        locale="zh-CN"
        nowMs={NOW}
        busy={false}
        error={null}
        onDecide={onDecide}
      />,
    );
    const card = view.container.querySelector('[data-slip-kind="checkpoint"]') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.dataset['mergedPayment']).toBe('true');
    expect(within(card).getByText('花费确认')).toBeTruthy();
    expect(within(card).getByText('确认支付方案')).toBeTruthy();
    expect(within(card).getByText('确认购买这本书吗？')).toBeTruthy();
    expect(within(card).getByText(/USD 12.5/)).toBeTruthy();
    expect(within(card).getByText(/余额 \$80/)).toBeTruthy();
    expect(within(card).getByText(/来自页面文本，仅供参考/)).toBeTruthy();
    expect(within(card).getByText('同时需要确认支付')).toBeTruthy();
    expect(within(card).getByText('这是纯文本证据')).toBeTruthy();
    expect(card.querySelector('img')?.getAttribute('src')).toBe('/api/library/lib_img/raw');
    expect(card.querySelector('video')?.getAttribute('preload')).toBe('metadata');
    expect(card.querySelector('video')?.hasAttribute('autoplay')).toBe(false);
    expect(card.querySelector('audio')?.getAttribute('preload')).toBe('none');
    expect(within(card).getByText('订单.pdf')).toBeTruthy();
    expect(within(card).getByText('证据已失效，无法预览')).toBeTruthy();
    expect(card.querySelector('a')?.getAttribute('href')).toBe('https://shop.example.com/item');

    fireEvent.click(within(card).getByRole('button', { name: '确认并支付' }));
    expect(onDecide).toHaveBeenLastCalledWith('approved');

    fireEvent.click(within(card).getByRole('button', { name: '改一下' }));
    const textarea = within(card).getByLabelText('修改意见') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '换成精装版' } });
    fireEvent.click(within(card).getByRole('button', { name: '按这个改' }));
    expect(onDecide).toHaveBeenLastCalledWith('changes_requested', '换成精装版');

    // Comment can be submitted blank too (server falls back to the default instruction).
    fireEvent.change(textarea, { target: { value: '' } });
    fireEvent.click(within(card).getByRole('button', { name: '按这个改' }));
    expect(onDecide).toHaveBeenLastCalledWith('changes_requested', undefined);

    // Stop requires a second confirmation and never fires on the first click.
    fireEvent.click(within(card).getByRole('button', { name: '收起' }));
    fireEvent.click(within(card).getByRole('button', { name: '先停下' }));
    expect(onDecide).toHaveBeenCalledTimes(3);
    expect(within(card).getByText(/确定先停下吗/)).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '确定停下' }));
    expect(onDecide).toHaveBeenLastCalledWith('rejected');

    view.unmount();
    const busyView = render(
      <CheckpointCard
        slip={slip}
        locale="zh-CN"
        nowMs={NOW}
        busy
        error="没有保存成功"
        onDecide={onDecide}
      />,
    );
    const busyCard = busyView.container.querySelector(
      '[data-slip-kind="checkpoint"]',
    ) as HTMLElement;
    expect(
      (within(busyCard).getByRole('button', { name: '正在回应…' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(within(busyCard).getByRole('alert').textContent).toContain('没有保存成功');
  });

  it('shows the weak long-pending hint only after 24 hours', () => {
    const base: EphemeralSlipPayload = {
      id: 'msg_long',
      kind: 'checkpoint',
      checkpoint_id: 'chk_long',
      checkpoint_kind: 'plan',
      title: '长期等待',
      prompt: '等你决定',
      evidence: [],
      allow_comment: true,
      status: 'pending',
      created_at: new Date(NOW - 23 * 60 * 60 * 1000).toISOString(),
    };
    const view = render(
      <CheckpointCard
        slip={base}
        locale="zh-CN"
        nowMs={NOW}
        busy={false}
        error={null}
        onDecide={() => undefined}
      />,
    );
    expect(view.container.textContent).not.toContain('已等待');
    view.rerender(
      <CheckpointCard
        slip={{ ...base, created_at: new Date(NOW - 25 * 60 * 60 * 1000).toISOString() }}
        locale="zh-CN"
        nowMs={NOW}
        busy={false}
        error={null}
        onDecide={() => undefined}
      />,
    );
    expect(view.container.textContent).toContain('已等待 1 天');
  });
});

describe('ADR-0050 approval card upgrade, expiry UX, and wait queue', () => {
  it('renders server-generated action summary/risk reason with legacy fallback and busy/error recovery', async () => {
    const copy = getCopy('zh-CN');
    const onApproveSlip = vi.fn(() => new Promise<void>(() => undefined));
    const pendingMessage = message('msg_approval', {
      kind: 'approval',
      approval_id: 'apr_approval',
      title: '读取页面',
      prompt: '读取页面',
      action_summary: '服务端生成的动作摘要：读取 example.com 首页',
      risk_reason: '服务端风险说明：只读取公开内容。',
      connector: 'http',
      destination: 'example.com',
      use_case: 'worker_web_fetch',
      risk_tier: 'low',
      expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      status: 'pending',
      created_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    });
    const view = render(
      <ChatStream {...chatProps({ messages: [pendingMessage], onApproveSlip })} />,
    );
    expect(screen.getByTestId('approval-action-summary').textContent).toContain(
      '服务端生成的动作摘要',
    );
    expect(screen.getByText(/服务端风险说明/)).toBeTruthy();
    expect(screen.getByText('已等待 1 天')).toBeTruthy();
    const approveBtn = screen.getByRole('button', { name: copy.approveOnce }) as HTMLButtonElement;
    fireEvent.click(approveBtn);
    expect(onApproveSlip).toHaveBeenCalledWith(
      'msg_approval',
      'apr_approval',
      'approved',
      'once',
      undefined,
    );
    await waitFor(() => {
      expect(
        (screen.getByRole('button', { name: '正在回应…' }) as HTMLButtonElement).disabled,
      ).toBe(true);
    });
    // Optimistic hide only happens after the promise resolves, never on failure.
    expect(view.container.textContent).toContain('服务端生成的动作摘要');

    cleanup();
    const failingApprove = vi.fn(async () => {
      throw new ApiRequestError('ERR_CONFLICT', 'failed', 409);
    });
    render(
      <ChatStream
        {...chatProps({
          messages: [pendingMessage],
          onApproveSlip: failingApprove,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: copy.approveOnce }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBeTruthy();
    });
    expect(screen.getByTestId('approval-action-summary').textContent).toContain(
      '服务端生成的动作摘要',
    );

    cleanup();
    const legacy = message('msg_legacy', {
      kind: 'approval',
      approval_id: 'apr_legacy',
      title: '搜索资料',
      prompt: '搜索资料',
      connector: 'search',
      destination: 'web',
      use_case: 'worker_web_search',
      status: 'pending',
    });
    render(<ChatStream {...chatProps({ messages: [legacy] })} />);
    expect(screen.getByText('网页搜索')).toBeTruthy();
  });

  it('renders expired approvals quietly with reissue/ignore and marks ended runs', async () => {
    const onReissueApproval = vi.fn(async () => undefined);
    const onDismissApproval = vi.fn(async () => undefined);
    const expired = message('msg_expired', {
      kind: 'approval',
      approval_id: 'apr_expired',
      title: '过期确认',
      prompt: '过期确认',
      action_summary: '向 shop.example.com 支付款项（仅本次）',
      connector: 'browser',
      destination: 'shop.example.com',
      use_case: 'browser_purchase',
      risk_tier: 'high',
      status: 'pending',
      expires_at: new Date(NOW - 5 * 60 * 1000).toISOString(),
      created_at: new Date(NOW - 60 * 60 * 1000).toISOString(),
    });
    render(
      <ChatStream
        {...chatProps({
          messages: [expired],
          onReissueApproval,
          onDismissApproval,
        })}
      />,
    );
    expect(screen.getByText(/已过期/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新发起' }));
    expect(onReissueApproval).toHaveBeenCalledWith('msg_expired', 'apr_expired');
    await waitFor(() => {
      expect(screen.queryByText('过期确认 · 已过期')).toBeNull();
    });

    cleanup();
    const rejecting = vi.fn(async () => {
      throw new ApiRequestError('ERR_CONFLICT', 'run ended', 409, false, { run_ended: true });
    });
    render(
      <ChatStream
        {...chatProps({
          messages: [expired],
          onReissueApproval: rejecting,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '重新发起' }));
    await waitFor(() => {
      expect(screen.getByText(/这件事已经结束/)).toBeTruthy();
    });
    expect(screen.queryByRole('button', { name: '重新发起' })).toBeNull();
  });

  it('orders the queue by earliest expiry and keeps the current checkpoint until the user switches', async () => {
    const later = message('msg_later', {
      kind: 'approval',
      approval_id: 'apr_later',
      title: '较晚过期',
      prompt: '较晚过期',
      action_summary: '较晚过期的动作',
      status: 'pending',
      expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const urgent = message('msg_urgent', {
      kind: 'approval',
      approval_id: 'apr_urgent',
      title: '即将过期',
      prompt: '即将过期',
      action_summary: '即将过期的动作',
      status: 'pending',
      expires_at: new Date(Date.now() + 90_000).toISOString(),
      created_at: new Date(Date.now() - 30_000).toISOString(),
    });
    const checkpoint = message('msg_cp_wait', {
      kind: 'checkpoint',
      checkpoint_id: 'chk_wait',
      checkpoint_kind: 'plan',
      title: '当前检查点',
      prompt: '正在填写意见',
      evidence: [],
      allow_comment: true,
      status: 'pending',
      created_at: new Date(Date.now() - 120_000).toISOString(),
    });
    // Sorting helper assertion.
    const queue = buildWaitQueue([checkpoint, later, urgent], Date.now());
    expect(queue.map((item) => item.messageId)).toEqual(['msg_urgent', 'msg_later', 'msg_cp_wait']);

    // Start with the checkpoint visible so it becomes the pinned current card.
    const view = render(<ChatStream {...chatProps({ messages: [checkpoint] })} />);
    expect(await screen.findByText('当前检查点')).toBeTruthy();
    view.rerender(<ChatStream {...chatProps({ messages: [checkpoint, later, urgent] })} />);
    // The checkpoint is not ripped away; the urgent approval is offered on the queue bar.
    expect(screen.getByText('当前检查点')).toBeTruthy();
    expect(screen.queryByText('即将过期的动作')).toBeNull();
    const urgentBtn = screen.getByRole('button', { name: /一个确认即将过期/ });
    expect(screen.getByText(/还有 2 个等你确认/)).toBeTruthy();
    fireEvent.click(urgentBtn);
    expect(await screen.findByText('即将过期的动作')).toBeTruthy();
    expect(screen.queryByText('当前检查点')).toBeNull();
    expect(screen.getByText(/还有 2 个等你确认/)).toBeTruthy();
  });

  it('keeps an expired head blocking until reissued or ignored', async () => {
    const copy = getCopy('zh-CN');
    const expiredHead = message('msg_exp_head', {
      kind: 'approval',
      approval_id: 'apr_exp_head',
      title: '过期的审批',
      prompt: '过期的审批',
      action_summary: '过期的动作摘要',
      status: 'expired',
      expires_at: new Date(Date.now() - 120_000).toISOString(),
      created_at: new Date(Date.now() - 300_000).toISOString(),
    });
    const next = message('msg_next', {
      kind: 'checkpoint',
      checkpoint_id: 'chk_next',
      checkpoint_kind: 'plan',
      title: '下一张检查点',
      prompt: '处理完上一张再出现',
      evidence: [],
      allow_comment: true,
      status: 'pending',
      created_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const onDismissApproval = vi.fn(async () => undefined);
    render(
      <ChatStream
        {...chatProps({
          messages: [expiredHead, next],
          onDismissApproval,
        })}
      />,
    );
    expect(screen.getByText('过期的审批 · 已过期')).toBeTruthy();
    expect(screen.queryByText('下一张检查点')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '忽略' }));
    expect(onDismissApproval).toHaveBeenCalledWith('msg_exp_head', 'apr_exp_head');
    expect(await screen.findByText('下一张检查点')).toBeTruthy();
    void copy;
  });
});

describe('ADR-0050 request detail and footprint checkpoint decisions', () => {
  const baseDetail: RequestDetailPayload = {
    id: 'chk_detail',
    source_kind: 'checkpoint',
    title: '确认方案',
    subtitle: '按这个方案继续吗？',
    status: 'pending',
    thread_id: 'thread_main',
    message_id: 'msg_cp',
    expires_at: null,
    created_at: '2026-12-16T10:00:00.000Z',
    decided_at: null,
    questions: [],
    answers: null,
    approval: null,
    proposal: null,
    run: { id: 'run_1', title: '任务', status: 'awaiting_user' },
    thread: { id: 'thread_main', title: '主线' },
    checkpoint: {
      id: 'chk_detail',
      run_id: 'run_1',
      thread_id: 'thread_main',
      checkpoint_key: null,
      kind: 'plan',
      title: '确认方案',
      prompt: '按这个方案继续吗？',
      evidence: [{ kind: 'text', title: '方案', text: '先写提纲' }],
      allow_comment: true,
      status: 'pending',
      created_at: '2026-12-16T10:00:00.000Z',
      updated_at: '2026-12-16T10:00:00.000Z',
    },
  };

  it('supports direct checkpoint decisions in the request ledger detail', async () => {
    const onDecideCheckpoint = vi.fn(async () => undefined);
    render(
      <RequestDetailDialog
        open
        detail={baseDetail}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={getCopy('zh-CN')}
        onClose={() => undefined}
        onDecideCheckpoint={onDecideCheckpoint}
        nowMs={NOW}
      />,
    );
    expect(screen.getByTestId('checkpoint-detail-section')).toBeTruthy();
    expect(screen.getByText('先写提纲')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '可以，继续' }));
    await waitFor(() => {
      expect(onDecideCheckpoint).toHaveBeenCalledWith('chk_detail', 'approved', undefined);
    });
    fireEvent.click(screen.getByRole('button', { name: '改一下' }));
    fireEvent.change(screen.getByLabelText('修改意见'), { target: { value: '加个时间表' } });
    fireEvent.click(screen.getByRole('button', { name: '按这个改' }));
    await waitFor(() => {
      expect(onDecideCheckpoint).toHaveBeenLastCalledWith(
        'chk_detail',
        'changes_requested',
        '加个时间表',
      );
    });
  });

  it('shows expired approval reissue/dismiss actions in request detail and footprint', async () => {
    const onReissueApproval = vi.fn(async () => undefined);
    const onDismissApproval = vi.fn(async () => undefined);
    const expiredApprovalDetail: RequestDetailPayload = {
      ...baseDetail,
      id: 'apr_expired',
      source_kind: 'approval',
      title: '支付确认已过期',
      subtitle: 'browser · shop.example.com',
      status: 'expired',
      action_summary: '向 shop.example.com 支付款项（仅本次）',
      risk_reason: '支付会实际扣款',
      questions: [],
      checkpoint: undefined,
      approval: {
        id: 'apr_expired',
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        impact_summary: '支付确认已过期',
        action_summary: '向 shop.example.com 支付款项（仅本次）',
        risk_reason: '支付会实际扣款',
        script_preview: null,
        scope: 'once',
        risk_tier: 'high',
        status: 'expired',
        expires_at: '2026-12-17T11:55:00.000Z',
        decided_at: '2026-12-17T11:55:00.000Z',
        consumed_at: null,
        granted_by_device_id: null,
      },
    };
    render(
      <RequestDetailDialog
        open
        detail={expiredApprovalDetail}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={getCopy('zh-CN')}
        onClose={() => undefined}
        onReissueApproval={onReissueApproval}
        onDismissApproval={onDismissApproval}
        nowMs={NOW}
      />,
    );
    expect(screen.getByTestId('request-action-summary').textContent).toContain('支付款项');
    fireEvent.click(screen.getByRole('button', { name: '重新发起' }));
    await waitFor(() => expect(onReissueApproval).toHaveBeenCalledWith('apr_expired'));
    fireEvent.click(screen.getByRole('button', { name: '忽略' }));
    await waitFor(() => expect(onDismissApproval).toHaveBeenCalledWith('apr_expired'));

    cleanup();
    const onReissueDismissed = vi.fn(async () => undefined);
    const dismissedDetail: RequestDetailPayload = {
      ...expiredApprovalDetail,
      dismissed_at: '2026-12-17T11:56:00.000Z',
      approval: {
        id: 'apr_expired',
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        impact_summary: '支付确认已过期',
        action_summary: '向 shop.example.com 支付款项（仅本次）',
        risk_reason: '支付会实际扣款',
        script_preview: null,
        scope: 'once',
        risk_tier: 'high',
        status: 'expired',
        expires_at: '2026-12-17T11:55:00.000Z',
        decided_at: '2026-12-17T11:55:00.000Z',
        consumed_at: null,
        granted_by_device_id: null,
        dismissed_at: '2026-12-17T11:56:00.000Z',
      },
    };
    render(
      <RequestDetailDialog
        open
        detail={dismissedDetail}
        loading={false}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        copy={getCopy('zh-CN')}
        onClose={() => undefined}
        onReissueApproval={onReissueDismissed}
        onDismissApproval={onDismissApproval}
        nowMs={NOW}
      />,
    );
    expect(screen.getByText('已忽略，没有授权或消耗任何额度。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '忽略' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重新发起' }));
    await waitFor(() => expect(onReissueDismissed).toHaveBeenCalledWith('apr_expired'));

    cleanup();
    const onDecideCheckpoint = vi.fn(async () => undefined);
    const runDetail: RunDetailPayload = {
      run: runRecord({ id: 'run_fp', status: 'awaiting_user' }),
      steps: [],
      checkpoints: [
        {
          ...baseDetail.checkpoint!,
          id: 'chk_fp_pending',
          run_id: 'run_fp',
          status: 'pending',
          title: '待确认方案',
        },
        {
          ...baseDetail.checkpoint!,
          id: 'chk_fp_done',
          run_id: 'run_fp',
          status: 'approved',
          title: '已确认方案',
          decision_comment: '按你说的来',
        },
      ],
      pending_checkpoint: {
        ...baseDetail.checkpoint!,
        id: 'chk_fp_pending',
        run_id: 'run_fp',
        status: 'pending',
        title: '待确认方案',
      },
      approvals: [
        {
          id: 'apr_fp_expired',
          run_id: 'run_fp',
          status: 'expired',
          scope: 'once',
          risk_tier: 'high',
          connector: 'browser',
          destination: 'shop.example.com',
          use_case: 'browser_purchase',
          impact_summary: '过期支付',
          action_summary: '过期的支付摘要',
          expires_at: '2026-12-17T11:50:00.000Z',
          dismissed_at: '2026-12-17T11:51:00.000Z',
          created_at: '2026-12-17T11:35:00.000Z',
        },
      ],
    };
    render(
      <FootprintDetailDialog
        open
        detail={runDetail}
        displayName="清和"
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onStopRun={() => undefined}
        onDecideCheckpoint={onDecideCheckpoint}
        onReissueApproval={onReissueApproval}
        onDismissApproval={onDismissApproval}
        nowMs={NOW}
      />,
    );
    expect(screen.getByTestId('footprint-pending-checkpoint')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '可以，继续' }));
    await waitFor(() => {
      expect(onDecideCheckpoint).toHaveBeenCalledWith('chk_fp_pending', 'approved', undefined);
    });
    expect(screen.getByText('已确认方案')).toBeTruthy();
    expect(screen.getByText('过期的支付摘要')).toBeTruthy();
    expect(screen.getByText('已忽略')).toBeTruthy();
  });
});

describe('ADR-0050 merged spend+payment footprint detail', () => {
  it('renders payment disclosure and the payment-labelled action from run detail checkpoints', async () => {
    const onDecideCheckpoint = vi.fn(async () => undefined);
    const mergedCheckpoint = {
      id: 'chk_fp_merged',
      run_id: 'run_fp_merged',
      thread_id: 'thread_main',
      card_message_id: 'msg_fp_merged',
      checkpoint_key: null,
      kind: 'spend' as const,
      title: '确认支付方案',
      prompt: '确认购买这本书吗？',
      evidence: [],
      allow_comment: true,
      status: 'pending' as const,
      spend: { amount: 12.5, currency: 'USD', target: 'Bookshop' },
      merged_payment: true,
      payment_request: {
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        impact_summary: '确认支付 $12.5 给 Bookshop',
        risk_tier: 'high',
        allowed_scopes: ['once'],
      },
      payment_approval: {
        connector: 'browser',
        destination: 'shop.example.com',
        use_case: 'browser_purchase',
        impact_summary: '确认支付 $12.5 给 Bookshop',
        risk_tier: 'high' as const,
        scope: 'once' as const,
        ttl_minutes: 15,
      },
      created_at: '2026-12-17T10:00:00.000Z',
      updated_at: '2026-12-17T10:00:00.000Z',
    };
    const detail: RunDetailPayload = {
      run: runRecord({ id: 'run_fp_merged', status: 'awaiting_user', title: '并购任务' }),
      steps: [],
      checkpoints: [mergedCheckpoint],
      pending_checkpoint: mergedCheckpoint,
      approvals: [],
    };
    render(
      <FootprintDetailDialog
        open
        detail={detail}
        displayName="清和"
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={() => undefined}
        onStopRun={() => undefined}
        onDecideCheckpoint={onDecideCheckpoint}
        nowMs={NOW}
      />,
    );
    expect(screen.getByTestId('footprint-pending-checkpoint')).toBeTruthy();
    expect(screen.getByTestId('checkpoint-merged-payment')).toBeTruthy();
    expect(screen.getByText('同时需要确认支付')).toBeTruthy();
    expect(screen.getByText('高 · 仅本次 · 15 分钟内有效')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认并支付' }));
    await waitFor(() => {
      expect(onDecideCheckpoint).toHaveBeenCalledWith('chk_fp_merged', 'approved', undefined);
    });
  });
});

describe('ADR-0049 active runs board', () => {
  it('sorts waiting > stuck > running > queued, dedupes runs, and surfaces wait duration', () => {
    const runs: RunRecord[] = [
      runRecord({
        id: 'run_run',
        status: 'running',
        title: '运行中',
        updated_at: '2026-12-17T11:50:00.000Z',
      }),
      runRecord({
        id: 'run_wait',
        status: 'awaiting_approval',
        title: '等待确认',
        updated_at: '2026-12-17T11:40:00.000Z',
      }),
      runRecord({
        id: 'run_paused',
        status: 'paused',
        title: '暂停中',
        updated_at: '2026-12-17T11:45:00.000Z',
      }),
      runRecord({
        id: 'run_queued',
        status: 'queued',
        title: '排队中',
        updated_at: '2026-12-17T11:55:00.000Z',
      }),
      runRecord({
        id: 'run_done',
        status: 'completed',
        title: '已完成',
        updated_at: '2026-12-17T11:58:00.000Z',
      }),
      runRecord({
        id: 'run_failed_old',
        status: 'failed',
        title: '很久前失败',
        updated_at: '2026-12-10T11:58:00.000Z',
      }),
      runRecord({
        id: 'run_failed_recent_env',
        status: 'failed',
        acceptance_status: 'env_unavailable',
        title: '刚结束但未完成自动检查',
        created_at: '2026-12-17T11:50:00.000Z',
        updated_at: '2026-12-17T11:59:00.000Z',
      }),
    ];
    const requests: RequestEntry[] = [
      requestEntry({
        id: 'chk_wait',
        source_kind: 'checkpoint',
        checkpoint_id: 'chk_wait',
        run_id: 'run_wait',
        status: 'pending',
        expires_at: null,
        created_at: new Date(NOW - 25 * 60 * 60 * 1000).toISOString(),
        title: '等待确认',
      }),
    ];
    const ordered = selectActiveRuns(runs, requests);
    expect(ordered.map((entry) => entry.run.id)).toEqual([
      'run_wait',
      'run_paused',
      'run_run',
      'run_queued',
    ]);
    const onInspectRun = vi.fn();
    render(
      <ActiveRunsBoard
        runs={runs}
        requests={requests}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onInspectRun={onInspectRun}
        nowMs={NOW}
      />,
    );
    const board = document.querySelector('[data-section="active"]') as HTMLElement;
    expect(board).toBeTruthy();
    const mixedHubImg = board.querySelector(
      '[data-slot="agent-relay"] img',
    ) as HTMLImageElement | null;
    expect(mixedHubImg?.getAttribute('src')).toContain('/assets/companion/chibi-thinking.webp');
    expect(mixedHubImg?.getAttribute('alt')).toBe('');
    expect(mixedHubImg?.getAttribute('aria-hidden')).toBe('true');
    expect(within(board).getAllByRole('button').length).toBe(4);
    const waitingBtn = within(board).getByText('等待确认').closest('button') as HTMLButtonElement;
    expect(waitingBtn.dataset['status']).toBe('awaiting_approval');
    expect(waitingBtn.dataset['progress']).toBe('awaiting_user');
    expect(within(board).getByText('等你确认')).toBeTruthy();
    expect(within(board).getByText('已等待 1 天')).toBeTruthy();
    expect(within(board).getByTestId('active-run-long-pending').textContent).toContain(
      '已等待 1 天',
    );
    fireEvent.click(waitingBtn);
    expect(onInspectRun).toHaveBeenCalledWith('run_wait');

    cleanup();
    const empty = render(
      <ActiveRunsBoard
        runs={[runRecord({ status: 'completed', title: '已完成' })]}
        requests={[]}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onInspectRun={onInspectRun}
        nowMs={NOW}
      />,
    );
    expect(empty.container.querySelector('[data-section="active"]')).toBeNull();

    cleanup();
    const allWaiting = render(
      <ActiveRunsBoard
        runs={[runRecord({ id: 'run_wait_only', status: 'awaiting_user', title: '等你确认' })]}
        requests={[]}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onInspectRun={onInspectRun}
        nowMs={NOW}
      />,
    );
    const waitingHubImg = allWaiting.container.querySelector(
      '[data-slot="agent-relay"] img',
    ) as HTMLImageElement | null;
    expect(waitingHubImg?.getAttribute('src')).toContain('/assets/companion/chibi-tea.webp');
  });

  it('places the board between commitments and footprint history and badges waiting history runs', async () => {
    const copy = getCopy('zh-CN');
    const run = runRecord({
      id: 'run_companion_wait',
      status: 'awaiting_user',
      title: '等确认的任务',
      created_at: '2026-12-17T09:00:00.000Z',
    });
    const requests: RequestEntry[] = [
      requestEntry({
        id: 'chk_c',
        source_kind: 'checkpoint',
        checkpoint_id: 'chk_c',
        run_id: run.id,
        status: 'pending',
        title: '等确认的任务',
        created_at: '2026-12-17T09:30:00.000Z',
      }),
    ];
    render(
      <CompanionPanel
        open
        activeTab="tracks"
        displayName="清和"
        presence="wait"
        progress="awaiting_user"
        liveVideoEnabled={false}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[
          {
            id: 'rtn_1',
            title: '每天早上七点早安',
            kind: 'routine',
            cron_expr: '0 7 * * *',
            enabled: 1,
            next_run_at: '2026-12-18T07:00:00.000Z',
            created_at: '2026-12-16T00:00:00.000Z',
            updated_at: '2026-12-16T00:00:00.000Z',
            goal_id: null,
          } as never,
        ]}
        runs={[run]}
        requests={requests}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={() => undefined}
        onInspectRequest={() => undefined}
        onOpenIdentityDoc={() => undefined}
      />,
    );
    const board = (await screen.findByText('进行中')).closest('section') as HTMLElement;
    expect(board.dataset['section']).toBe('active');
    const commitments = screen.getByText('约定');
    const history = document.querySelector('[data-section="footprint-dates"]') as HTMLElement;
    expect(
      commitments.compareDocumentPosition(board) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(board.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(history).getByText('等确认')).toBeTruthy();
  });

  it('keeps terminal env_unavailable failures out of the in-progress board and in history', async () => {
    const copy = getCopy('zh-CN');
    const live = runRecord({
      id: 'run_live',
      status: 'running',
      title: '正在修改应用',
      created_at: '2026-12-17T11:00:00.000Z',
    });
    const failedEnv = runRecord({
      id: 'run_failed_env',
      status: 'failed',
      acceptance_status: 'env_unavailable',
      title: '已结束的待检应用',
      created_at: '2026-12-17T09:00:00.000Z',
      updated_at: '2026-12-17T09:01:00.000Z',
    });
    render(
      <CompanionPanel
        open
        activeTab="tracks"
        displayName="清和"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[live, failedEnv]}
        requests={[]}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={() => undefined}
        onInspectRequest={() => undefined}
        onOpenIdentityDoc={() => undefined}
      />,
    );
    const board = (await screen.findByText('进行中')).closest('section') as HTMLElement;
    expect(within(board).getByText('正在修改应用')).toBeTruthy();
    expect(within(board).queryByText('已结束的待检应用')).toBeNull();
    const history = document.querySelector('[data-section="footprint-dates"]') as HTMLElement;
    expect(within(history).getByText('已结束的待检应用')).toBeTruthy();
  });

  it('displays all 4 built-in subagent templates, custom templates, lane badges, and error_summary in ActiveRunsBoard', () => {
    const copy = getCopy('zh-CN');
    const runs: RunRecord[] = [
      runRecord({
        id: 'run_tpl_research',
        status: 'running',
        title: '资料调研',
        template: 'research',
        lane: 'interactive',
      }),
      runRecord({
        id: 'run_tpl_worker',
        status: 'running',
        title: '工程构建',
        template: 'worker',
        lane: 'interactive',
      }),
      runRecord({
        id: 'run_tpl_browser',
        status: 'running',
        title: '网页操作',
        template: 'browser',
        lane: 'interactive',
      }),
      runRecord({
        id: 'run_tpl_email',
        status: 'running',
        title: '邮件草拟',
        template: 'email',
        lane: 'cron',
      }),
      runRecord({
        id: 'run_tpl_custom',
        status: 'paused',
        title: '自定义复盘',
        template: 'weekly-reviewer',
        lane: 'cron',
        error_summary: 'Source API timed out',
      }),
    ];
    render(
      <ActiveRunsBoard
        runs={runs}
        requests={[]}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onInspectRun={vi.fn()}
        nowMs={NOW}
      />,
    );
    const templates = screen.getAllByTestId('active-run-template').map((el) => el.textContent);
    expect(templates).toEqual(
      expect.arrayContaining([
        copy.footprint.templateLabels.research,
        copy.footprint.templateLabels.worker,
        copy.footprint.templateLabels.browser,
        copy.footprint.templateLabels.email,
        copy.footprint.templateCustomLabel('weekly-reviewer'),
      ]),
    );
    const lanes = screen.getAllByTestId('active-run-lane').map((el) => el.textContent);
    expect(lanes).toContain(copy.footprint.laneLabels.interactive);
    expect(lanes).toContain(copy.footprint.laneLabels.cron);
    expect(screen.getByTestId('active-run-error-summary').textContent).toBe('Source API timed out');
  });

  it('lets the user dismiss a settled needs_attention prompt from the companion header', async () => {
    const onDismissAttention = vi.fn().mockRejectedValueOnce(new Error('network down'));
    render(
      <CompanionPanel
        open
        activeTab="tracks"
        displayName="清和"
        presence="wait"
        progress="needs_attention"
        liveVideoEnabled={false}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[]}
        requests={[]}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onDismissAttention={onDismissAttention}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={() => undefined}
        onInspectRequest={() => undefined}
        onOpenIdentityDoc={() => undefined}
      />,
    );
    const dismissBtn = screen.getByRole('button', { name: '知道了：消掉「需要你看一下」提示' });
    expect(dismissBtn.textContent).toBe('知道了');
    fireEvent.click(dismissBtn);
    await waitFor(() => expect(onDismissAttention).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((dismissBtn as HTMLButtonElement).disabled).toBe(false));
  });
});

function capsuleItem(overrides: Partial<CapsuleItemRecord>): CapsuleItemRecord {
  return {
    id: 'att_1',
    kind: 'run_alert',
    ref_id: 'run_1',
    title: '任务提醒',
    surface_target: 'capsule',
    expires_at: null,
    ...overrides,
  };
}

describe('请示 reminders: merged, deduplicated, dismissible, and opt-in visible', () => {
  it('merges capsule and digest reminders, dedupes by (kind, ref_id) and normalized title, and filters cards/pending requests', () => {
    const merged = buildReminderEntries(
      [
        capsuleItem({ id: 'att_a', title: '任务「整理」已完成' }),
        capsuleItem({
          id: 'att_a_dup',
          title: '同一条任务的重复告警',
        }),
        capsuleItem({
          id: 'att_card',
          kind: 'digest',
          ref_id: 'trash:item:1',
          title: '回收站提醒',
          dedupe_key: 'trash_reminder:item:1',
        }),
        capsuleItem({
          id: 'att_pending_dup',
          ref_id: 'run_other',
          title: '外发本周书单邮件',
        }),
        capsuleItem({
          id: 'att_approval_wait',
          kind: 'approval',
          ref_id: 'apr_wait',
          title: '等待你确认：外发本周书单邮件',
        }),
        capsuleItem({
          id: 'att_pending_ref',
          kind: 'digest',
          ref_id: 'apr_pending_ref',
          title: '不同标题但同一请求',
          surface_target: 'digest',
        }),
      ],
      [
        capsuleItem({
          id: 'att_digest_title_dup',
          kind: 'digest',
          ref_id: 'digest_dup',
          title: '  任务「整理」已完成  ',
          surface_target: 'digest',
        }),
        capsuleItem({
          id: 'att_digest_1',
          kind: 'digest',
          ref_id: 'digest_1',
          title: '稍后再读的资料',
          surface_target: 'digest',
        }),
      ],
      [
        requestEntry({
          id: 'req_pending',
          status: 'pending',
          title: '外发本周书单邮件',
          approval_id: 'apr_pending_ref',
        }),
        requestEntry({ id: 'req_done', status: 'approved', title: '已办完的请示' }),
      ],
    );
    expect(merged.map((item) => item.id)).toEqual(['att_a', 'att_digest_1']);
  });

  it('renders one quiet 提醒 section with icon dismissal, compact mark-all, and 44px hit-area hooks', async () => {
    const onInspectRun = vi.fn();
    const onDismissReminder = vi.fn().mockResolvedValue(undefined);
    const onDismissAllReminders = vi.fn().mockResolvedValue(undefined);
    render(
      <CompanionPanel
        open
        activeTab="requests"
        displayName="清和"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[runRecord({ id: 'run_a', title: '整理任务', status: 'completed' })]}
        requests={[
          requestEntry({
            id: 'req_pending',
            status: 'pending',
            title: '外发本周书单邮件',
          }),
        ]}
        capsuleItems={[
          capsuleItem({ id: 'att_run', ref_id: 'run_a', title: '任务「整理」已完成' }),
          capsuleItem({ id: 'att_run_dup', ref_id: 'run_a', title: '重复的任务告警' }),
          capsuleItem({
            id: 'att_pending_dup',
            ref_id: 'run_other',
            title: '外发本周书单邮件',
          }),
          capsuleItem({
            id: 'att_card',
            kind: 'digest',
            ref_id: 'trash:item:1',
            title: '回收站提醒',
            dedupe_key: 'trash_reminder:item:1',
          }),
          capsuleItem({
            id: 'att_approval_wait',
            kind: 'approval',
            ref_id: 'apr_wait',
            title: '等待你确认：外发本周书单邮件',
          }),
        ]}
        digestItems={[
          capsuleItem({
            id: 'att_digest',
            kind: 'digest',
            ref_id: 'digest_1',
            title: '稍后再读的资料',
            surface_target: 'digest',
          }),
        ]}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onDismissReminder={onDismissReminder}
        onDismissAllReminders={onDismissAllReminders}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={onInspectRun}
        onInspectRequest={() => undefined}
        onOpenIdentityDoc={() => undefined}
      />,
    );
    expect(screen.queryByText('轻声提醒')).toBeNull();
    expect(screen.queryByText('稍后回顾')).toBeNull();
    const section = screen.getByTestId('companion-reminders');
    expect(within(section).getByText('提醒')).toBeTruthy();
    expect(within(section).getAllByRole('listitem')).toHaveLength(2);
    expect(within(section).queryByText('重复的任务告警')).toBeNull();
    expect(within(section).queryByText('回收站提醒')).toBeNull();
    expect(within(section).queryByText('等待你确认：外发本周书单邮件')).toBeNull();
    // Pending-request duplicates stay in the ledger below, not in reminders.
    expect(screen.getAllByText('外发本周书单邮件')).toHaveLength(1);
    // The requests section separates leading reminders from request rows with both layout
    // spacing and a subtle divider instead of stacking them flush.
    expect(section.parentElement?.className).toContain('space-y-4');
    const requestList = screen.getByText('外发本周书单邮件').closest('ul');
    expect(requestList?.className).toContain('pt-4');
    expect(requestList?.className).toContain('border-t');

    const runRow = within(section).getByText('任务「整理」已完成').closest('li') as HTMLElement;
    fireEvent.click(within(runRow).getByRole('button', { name: '任务「整理」已完成' }));
    expect(onInspectRun).toHaveBeenCalledWith('run_a');
    const dismissBtn = within(runRow).getByRole('button', {
      name: '知道了：划掉提醒「任务「整理」已完成」',
    });
    expect(dismissBtn.className).toContain('reminder-dismiss-icon-btn');
    expect(dismissBtn.querySelector('svg')).toBeTruthy();
    expect(dismissBtn.getAttribute('aria-label')).toBe('知道了：划掉提醒「任务「整理」已完成」');
    fireEvent.click(dismissBtn);
    expect(
      (within(section).getByText('任务「整理」已完成').closest('li') as HTMLElement).getAttribute(
        'data-leaving',
      ),
    ).toBe('true');
    await waitFor(() => expect(onDismissReminder).toHaveBeenCalledTimes(1));
    expect(onDismissReminder).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'att_run', kind: 'run_alert', ref_id: 'run_a' }),
    );
    const markAll = within(section).getByRole('button', { name: '全部已读' });
    expect(markAll.className).toContain('reminder-mark-all-btn');
    fireEvent.click(markAll);
    await waitFor(() => expect(onDismissAllReminders).toHaveBeenCalledTimes(1));
  });

  it('keeps departing reminders in their original row order during optimistic removal', async () => {
    const itemA = capsuleItem({ id: 'att_a', ref_id: 'run_a', title: '提醒甲' });
    const itemB = capsuleItem({ id: 'att_b', ref_id: 'run_b', title: '提醒乙' });
    const itemC = capsuleItem({ id: 'att_c', ref_id: 'run_c', title: '提醒丙' });
    const onDismissReminder = vi.fn().mockResolvedValue(undefined);
    const renderPanel = (capsuleItems: readonly CapsuleItemRecord[]) => (
      <CompanionPanel
        open
        activeTab="requests"
        displayName="清和"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[]}
        requests={[]}
        capsuleItems={capsuleItems}
        digestItems={[]}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onDismissReminder={onDismissReminder}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={() => undefined}
        onInspectRequest={() => undefined}
        onOpenIdentityDoc={() => undefined}
      />
    );
    const view = render(renderPanel([itemA, itemB, itemC]));
    const rowIds = () =>
      Array.from(screen.getByTestId('companion-reminders').querySelectorAll('li')).map((li) =>
        li.getAttribute('data-reminder-id'),
      );
    expect(rowIds()).toEqual(['att_a', 'att_b', 'att_c']);
    fireEvent.click(screen.getByRole('button', { name: '知道了：划掉提醒「提醒甲」' }));
    expect(rowIds()).toEqual(['att_a', 'att_b', 'att_c']);
    expect(screen.getByText('提醒甲').closest('li')?.getAttribute('data-leaving')).toBe('true');
    // App optimistic removal drops item A from capsuleItems while it is still leaving.
    view.rerender(renderPanel([itemB, itemC]));
    expect(rowIds()).toEqual(['att_a', 'att_b', 'att_c']);
    expect(screen.getByText('提醒甲').closest('li')?.getAttribute('data-leaving')).toBe('true');
    await waitFor(() => expect(rowIds()).toEqual(['att_b', 'att_c']), { timeout: 1000 });
  });

  it('restores a reminder to its original slot after a delayed rollback past the exit timer', async () => {
    const itemA = capsuleItem({ id: 'att_a', ref_id: 'run_a', title: '提醒甲' });
    const itemB = capsuleItem({ id: 'att_b', ref_id: 'run_b', title: '提醒乙' });
    const itemC = capsuleItem({ id: 'att_c', ref_id: 'run_c', title: '提醒丙' });
    const onDismissReminder = vi.fn().mockResolvedValue(undefined);
    const renderPanel = (capsuleItems: readonly CapsuleItemRecord[]) => (
      <CompanionPanel
        open
        activeTab="requests"
        displayName="清和"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[]}
        requests={[]}
        capsuleItems={capsuleItems}
        digestItems={[]}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onDismissReminder={onDismissReminder}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={() => undefined}
        onInspectRequest={() => undefined}
        onOpenIdentityDoc={() => undefined}
      />
    );
    const view = render(renderPanel([itemA, itemB, itemC]));
    const rowIds = () =>
      Array.from(screen.getByTestId('companion-reminders').querySelectorAll('li')).map((li) =>
        li.getAttribute('data-reminder-id'),
      );
    fireEvent.click(screen.getByRole('button', { name: '知道了：划掉提醒「提醒甲」' }));
    // Optimistic removal drops A while it exits in place.
    view.rerender(renderPanel([itemB, itemC]));
    expect(rowIds()).toEqual(['att_a', 'att_b', 'att_c']);
    // Wait until the exit timer has dropped A from the leaving list.
    await waitFor(() => expect(rowIds()).toEqual(['att_b', 'att_c']), { timeout: 1000 });
    // A delayed failure rollback / protected no-op reconciliation restores the original list.
    view.rerender(renderPanel([itemA, itemB, itemC]));
    expect(rowIds()).toEqual(['att_a', 'att_b', 'att_c']);
    expect(screen.getByText('提醒甲').closest('li')?.getAttribute('data-leaving')).toBe('false');
  });

  it('keeps in-flight reminder FLIP animations alive across re-renders without layout shift', async () => {
    const animateDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
    const offsetTopDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');
    const animations: Array<{ readonly id: string; readonly cancel: ReturnType<typeof vi.fn> }> =
      [];
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: vi.fn((_keyframes: unknown, options?: { id?: string }) => {
        const cancel = vi.fn();
        const record = { id: options?.id ?? '', cancel };
        animations.push(record);
        return record as unknown as Animation;
      }),
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
      configurable: true,
      get(this: HTMLElement) {
        const list = this.parentElement;
        if (!list) return 0;
        const rows = Array.from(list.children).filter((child) => child.tagName === 'LI');
        return Math.max(0, rows.indexOf(this)) * 56;
      },
    });
    const itemA = capsuleItem({ id: 'att_a', ref_id: 'run_a', title: '提醒甲' });
    const itemB = capsuleItem({ id: 'att_b', ref_id: 'run_b', title: '提醒乙' });
    const itemC = capsuleItem({ id: 'att_c', ref_id: 'run_c', title: '提醒丙' });
    const onDismissReminder = vi.fn().mockResolvedValue(undefined);
    const renderPanel = (capsuleItems: readonly CapsuleItemRecord[]) => (
      <CompanionPanel
        open
        activeTab="requests"
        displayName="清和"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[]}
        requests={[]}
        capsuleItems={capsuleItems}
        digestItems={[]}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onDismissReminder={onDismissReminder}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={() => undefined}
        onInspectRequest={() => undefined}
        onOpenIdentityDoc={() => undefined}
      />
    );
    try {
      const view = render(renderPanel([itemA, itemB, itemC]));
      fireEvent.click(screen.getByRole('button', { name: '知道了：划掉提醒「提醒甲」' }));
      expect(animations).toHaveLength(0);
      view.rerender(renderPanel([itemB, itemC]));
      // Leaving row stays in flow for 190ms, then removal shifts B/C up and starts two FLIPs.
      await waitFor(() => expect(animations).toHaveLength(2), { timeout: 1000 });
      expect(animations.every((animation) => animation.id === 'reminder-flip')).toBe(true);
      expect(animations.every((animation) => animation.cancel.mock.calls.length === 0)).toBe(true);
      // Reconciliation renders must not cancel or restart those animations when layout is stable.
      view.rerender(renderPanel([{ ...itemB }, { ...itemC }]));
      view.rerender(renderPanel([{ ...itemB, title: '提醒乙' }, { ...itemC }]));
      expect(animations).toHaveLength(2);
      expect(animations.every((animation) => animation.cancel.mock.calls.length === 0)).toBe(true);
    } finally {
      if (animateDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'animate', animateDescriptor);
      } else {
        delete (HTMLElement.prototype as { animate?: unknown }).animate;
      }
      if (offsetTopDescriptor) {
        Object.defineProperty(HTMLElement.prototype, 'offsetTop', offsetTopDescriptor);
      }
    }
  });

  it('renders no reminder area or old section headings when there are no visible reminders', () => {
    render(
      <CompanionPanel
        open
        activeTab="requests"
        displayName="清和"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[]}
        requests={[]}
        capsuleItems={[
          capsuleItem({
            id: 'att_card_only',
            kind: 'digest',
            title: '回收站提醒',
            dedupe_key: 'trash_reminder:item:1',
          }),
        ]}
        digestItems={[capsuleItem({ id: 'att_worker_only', dedupe_key: 'worker_card:run:title' })]}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={() => undefined}
        onInspectRequest={() => undefined}
        onOpenIdentityDoc={() => undefined}
      />,
    );
    expect(screen.queryByTestId('companion-reminders')).toBeNull();
    expect(screen.queryByText('提醒')).toBeNull();
    expect(screen.queryByText('轻声提醒')).toBeNull();
    expect(screen.queryByText('稍后回顾')).toBeNull();
    expect(screen.getByText('案头清净，没有待你过目的请示')).toBeTruthy();
  });
});

describe('ADR-0083 stopped-here badge priority', () => {
  it('shows 上次停在这里 instead of 变更待确认 for interrupted/stuck runs with brief_pending_ack', () => {
    const copy = getCopy('zh-CN');
    const view = render(
      <ActiveRunsBoard
        runs={[
          runRecord({
            id: 'run_interrupted',
            status: 'interrupted',
            title: '中断任务',
            brief_pending_ack: true,
          }),
          runRecord({
            id: 'run_paused',
            status: 'paused',
            title: '暂停任务',
            brief_pending_ack: true,
          }),
          runRecord({
            id: 'run_running',
            status: 'running',
            title: '运行任务',
            brief_pending_ack: true,
          }),
        ]}
        requests={[]}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onInspectRun={() => undefined}
        nowMs={NOW}
      />,
    );
    const board = view.container.querySelector('[data-section="active"]') as HTMLElement;
    expect(board).toBeTruthy();
    const stoppedBadges = within(board).getAllByTestId('active-run-stopped-here');
    expect(stoppedBadges).toHaveLength(2);
    expect(stoppedBadges.every((badge) => badge.textContent === '上次停在这里')).toBe(true);
    expect(within(board).getAllByTestId('active-run-brief-pending')).toHaveLength(1);
    const pendingBadge = within(board).getByTestId('active-run-brief-pending');
    expect(pendingBadge.textContent).toBe('变更待确认');
    expect(pendingBadge.closest('button')?.textContent).toContain('运行任务');
    expect(within(board).queryByText('变更待确认')).toBeTruthy();

    cleanup();
    const en = render(
      <ActiveRunsBoard
        runs={[
          runRecord({
            id: 'run_interrupted_en',
            status: 'interrupted',
            title: 'Stopped task',
            brief_pending_ack: true,
          }),
        ]}
        requests={[]}
        copy={getCopy('en-US')}
        locale="en-US"
        timezone="UTC"
        onInspectRun={() => undefined}
        nowMs={NOW}
      />,
    );
    expect(within(en.container).getByTestId('active-run-stopped-here').textContent).toBe(
      'Last stopped here',
    );
    expect(within(en.container).queryByText('Change pending')).toBeNull();
  });
});

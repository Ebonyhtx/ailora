import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { App } from '../App.js';
import { ActiveRunsBoard } from '../components/ActiveRunsBoard.js';
import { ChatStream } from '../components/ChatStream.js';
import { CompanionPanel } from '../components/CompanionPanel.js';
import { ComposerDock } from '../components/ComposerDock.js';
import { FootprintDetailDialog } from '../components/FootprintDetailDialog.js';
import { DeviceDataSection } from '../components/settings/DeviceDataSection.js';
import { ailoraApi, ApiRequestError } from '../lib/api.js';
import { getCopy } from '../lib/i18n.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { AiloraWsMultiplexer } from '../lib/ws-multiplexer.js';
import type {
  BrowserSessionRecord,
  MessageRecord,
  RunDetailPayload,
  RunRecord,
} from '../lib/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run_p1b_1',
    thread_id: 'thread_main',
    title: '准备年度总结',
    mode: 'react',
    status: 'running',
    current_round: 1,
    max_rounds: 15,
    created_at: '2026-12-26T00:00:00.000Z',
    updated_at: '2026-12-26T00:05:00.000Z',
    completed_at: null,
    ...overrides,
  };
}

function makeRunDetail(overrides: Partial<RunRecord> = {}): RunDetailPayload {
  return {
    run: makeRun(overrides),
    steps: [],
    deliverables: [],
    latest_checkpoint: null,
    checkpoints: [],
    pending_checkpoint: null,
    approvals: [],
  };
}

describe('Phase 1B Chat Recovery, Run Controls, Approval Revision & Backup UX (ADR-0090)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders clickable Retry on retryable turnError, Edit & resend on user bubble, and failed outbox recovery controls', () => {
    const copy = getCopy('zh-CN');
    const onRetryLastTurn = vi.fn();
    const onEditUserMessage = vi.fn();
    const onRetryOutboxMessage = vi.fn();
    const onEditOutboxMessage = vi.fn();
    const onDiscardOutboxMessage = vi.fn();

    const messages: MessageRecord[] = [
      {
        id: 'msg_u1',
        thread_id: 'thread_main',
        role: 'user',
        content_json: JSON.stringify({
          text: '帮我写一份季度复盘',
          attachments: [
            {
              library_item_id: 'lib_att_1',
              title: '数据表.csv',
              mime_type: 'text/csv',
              artifact_kind: 'csv_data',
              bytes: 1024,
            },
          ],
        }),
        client_mutation_id: 'mut_u1',
        run_id: null,
        unread: 0,
        created_at: '2026-12-26T01:00:00.000Z',
      },
      {
        id: 'local_mut_fail',
        thread_id: 'thread_main',
        role: 'user',
        content_json: JSON.stringify({ text: '离线排队但 4xx 失败的消息' }),
        client_mutation_id: 'mut_fail_1',
        run_id: null,
        unread: 0,
        created_at: '2026-12-26T01:01:00.000Z',
        pending_sync: false,
        sync_status: 'failed',
        sync_error: 'ERR_VALIDATION',
      },
    ];

    render(
      <ChatStream
        threadId="thread_main"
        messages={messages}
        streamingText={null}
        turnError={{ code: 'model_timeout', retryable: true }}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="2026-12-26"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
        onRetryLastTurn={onRetryLastTurn}
        onEditUserMessage={onEditUserMessage}
        onRetryOutboxMessage={onRetryOutboxMessage}
        onEditOutboxMessage={onEditOutboxMessage}
        onDiscardOutboxMessage={onDiscardOutboxMessage}
      />,
    );

    const retryBtn = screen.getByTestId('turn-error-retry-btn');
    fireEvent.click(retryBtn);
    expect(onRetryLastTurn).toHaveBeenCalledTimes(1);

    const editBtns = screen.getAllByRole('button', { name: copy.messageMenuEditResend });
    fireEvent.click(editBtns[0]!);
    expect(onEditUserMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '帮我写一份季度复盘',
        attachments: [expect.objectContaining({ library_item_id: 'lib_att_1' })],
      }),
    );

    const failedRow = screen.getByTestId('outbox-failed-row');
    expect(failedRow.textContent).toContain(copy.messageSendFailed);
    expect(failedRow.textContent).not.toMatch(/Outbox/i);
    fireEvent.click(within(failedRow).getByRole('button', { name: copy.messageRetryBtn }));
    fireEvent.click(within(failedRow).getByRole('button', { name: copy.messageEditDraftBtn }));
    fireEvent.click(within(failedRow).getByRole('button', { name: copy.messageDiscardBtn }));
    expect(onRetryOutboxMessage).toHaveBeenCalledWith('mut_fail_1');
    expect(onEditOutboxMessage).toHaveBeenCalledWith('mut_fail_1');
    expect(onDiscardOutboxMessage).toHaveBeenCalledWith('mut_fail_1');
  });

  it('forwards attachments, refs, and quote when dispatching an offline outbox message', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => jsonResponse({ ok: true }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await ailoraApi.dispatchOutboxMutation({
      client_mutation_id: 'mut_full_payload_1',
      entity_type: 'message',
      op: 'create',
      payload: {
        thread_id: 'thread_main',
        text: '离线发送带附件和引用',
        attachments: [{ library_item_id: 'lib_img_1' }],
        refs: [{ id: 'board:brd_1', kind: 'board', title: '日程板', board_id: 'brd_1' }],
        quote: { message_id: 'msg_prev', role: 'ailora', excerpt: '上次提到的方案' },
      },
      created_at: '2026-12-26T01:02:00.000Z',
    });

    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0];
    expect(call).toBeTruthy();
    const init = call?.[1];
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    expect(body['attachments']).toEqual([{ library_item_id: 'lib_img_1' }]);
    expect(body['refs']).toEqual([
      { id: 'board:brd_1', kind: 'board', title: '日程板', board_id: 'brd_1' },
    ]);
    expect(body['quote']).toEqual({
      message_id: 'msg_prev',
      role: 'ailora',
      excerpt: '上次提到的方案',
    });
  });

  it('submits changes_requested (never denied) for payment reconfirm "改一下" and requires confirmation before stopping', async () => {
    const copy = getCopy('zh-CN');
    const onApproveSlip = vi.fn(async () => undefined);
    const paymentSlipMsg: MessageRecord = {
      id: 'msg_pay_reconfirm',
      thread_id: 'thread_main',
      role: 'card',
      content_json: JSON.stringify({
        id: 'card_pay_reconfirm_1',
        kind: 'approval',
        status: 'pending',
        approval_id: 'apr_pay_1',
        checkpoint_id: 'cp_pay_1',
        payment_reconfirm: true,
        title: '重新确认支付 $120',
        prompt: '支付确认已过期，请重新确认。',
        risk_tier: 'high',
        connector: 'browser',
        destination: 'tickets.example',
      }),
      client_mutation_id: null,
      run_id: 'run_pay_1',
      unread: 0,
      created_at: '2026-12-26T01:03:00.000Z',
    };

    render(
      <ChatStream
        threadId="thread_main"
        messages={[paymentSlipMsg]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="2026-12-26"
        onResolveChoice={vi.fn()}
        onApproveSlip={onApproveSlip}
        onSelectThemeFromSlip={vi.fn()}
      />,
    );

    // Click "改一下" -> opens inline comment form, does NOT call onApproveSlip yet
    fireEvent.click(screen.getByRole('button', { name: copy.chat.changeSomething }));
    expect(onApproveSlip).not.toHaveBeenCalled();
    const changeBox = screen.getByTestId('payment-reconfirm-change-box');
    const textarea = within(changeBox).getByLabelText(copy.chat.changeRequestLabel);
    fireEvent.change(textarea, { target: { value: '改订早班车' } });
    fireEvent.click(screen.getByTestId('payment-reconfirm-apply-change'));
    expect(onApproveSlip).toHaveBeenCalledWith(
      'msg_pay_reconfirm',
      'apr_pay_1',
      'changes_requested',
      'once',
      { comment: '改订早班车' },
    );

    // Fresh payment reconfirm card: "先停下" requires confirmation before calling onApproveSlip(..., 'denied', 'once')
    cleanup();
    onApproveSlip.mockClear();
    render(
      <ChatStream
        threadId="thread_main"
        messages={[paymentSlipMsg]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="2026-12-26"
        onResolveChoice={vi.fn()}
        onApproveSlip={onApproveSlip}
        onSelectThemeFromSlip={vi.fn()}
      />,
    );
    const stopBtn = screen.getByRole('button', { name: copy.chat.stopHere });
    expect(stopBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(stopBtn);
    expect(stopBtn.getAttribute('aria-expanded')).toBe('true');
    expect(onApproveSlip).not.toHaveBeenCalled();
    const confirmRegion = screen.getByRole('region', { name: copy.chat.stopConfirmAria });
    fireEvent.click(within(confirmRegion).getByRole('button', { name: copy.chat.keepGoing }));
    expect(screen.queryByRole('region', { name: copy.chat.stopConfirmAria })).toBeNull();
    fireEvent.click(stopBtn);
    const confirmRegionAgain = screen.getByRole('region', { name: copy.chat.stopConfirmAria });
    fireEvent.click(
      within(confirmRegionAgain).getByRole('button', { name: copy.chat.stopConfirmBtn }),
    );
    expect(onApproveSlip).toHaveBeenCalledWith(
      'msg_pay_reconfirm',
      'apr_pay_1',
      'denied',
      'once',
      undefined,
    );
  });

  it('keeps active desktop browser sessions reachable after minimizing slip and inside CompanionPanel 足迹', () => {
    const copy = getCopy('zh-CN');
    const onInspectBrowserSession = vi.fn();
    const browserSlipMsg: MessageRecord = {
      id: 'msg_browser_1',
      thread_id: 'thread_main',
      role: 'card',
      content_json: JSON.stringify({
        id: 'card_browser_1',
        kind: 'browser_session',
        status: 'active',
        session_id: 'bs_desktop_1',
        title: '机票比价页面',
        site: 'flights.example',
        url: 'https://flights.example/search',
        card_state: 'browsing',
      }),
      client_mutation_id: null,
      run_id: 'run_b_1',
      unread: 0,
      created_at: '2026-12-26T01:04:00.000Z',
    };
    const activeSession: BrowserSessionRecord = {
      id: 'bs_desktop_1',
      run_id: 'run_b_1',
      thread_id: 'thread_main',
      provider: 'server-headless',
      state: 'agent_control',
      pause_reason: null,
      url: 'https://flights.example/search',
      title: '机票比价页面',
      site: 'flights.example',
      allowed_domains: ['flights.example'],
      profile_key: null,
      control_actor: 'agent',
      tab_id: null,
      card_id: null,
      card_message_id: 'msg_browser_1',
      last_screenshot_path: null,
      created_at: '2026-12-26T01:04:00.000Z',
      last_activity_at: '2026-12-26T01:04:00.000Z',
      ended_at: null,
      end_reason: null,
      updated_at: '2026-12-26T01:04:00.000Z',
    };

    render(
      <>
        <ChatStream
          threadId="thread_main"
          messages={[browserSlipMsg]}
          streamingText={null}
          copy={copy}
          locale="zh-CN"
          timezone="Asia/Shanghai"
          chapterDate="2026-12-26"
          onResolveChoice={vi.fn()}
          onApproveSlip={vi.fn()}
          onSelectThemeFromSlip={vi.fn()}
          onInspectBrowserSession={onInspectBrowserSession}
        />
        <CompanionPanel
          open
          activeTab="tracks"
          displayName="Ailora"
          presence="idle"
          liveVideoEnabled={false}
          copy={copy}
          locale="zh-CN"
          timezone="Asia/Shanghai"
          routines={[]}
          runs={[]}
          requests={[]}
          identityDocs={[]}
          showBrowserTab={false}
          browserSessions={[activeSession]}
          onChangeTab={vi.fn()}
          onClose={vi.fn()}
          onWhisperEditPortrait={vi.fn()}
          onInspectRun={vi.fn()}
          onInspectRequest={vi.fn()}
          onInspectBrowserSession={onInspectBrowserSession}
          onOpenIdentityDoc={vi.fn()}
        />
      </>,
    );

    // Click 收起 on browser slip -> turns into recoverable minimized chip, NOT hidden
    fireEvent.click(screen.getByRole('button', { name: copy.browserDismiss }));
    const minimizedChip = screen.getByTestId('browser-session-minimized');
    fireEvent.click(within(minimizedChip).getByRole('button', { name: copy.browserView }));
    expect(onInspectBrowserSession).toHaveBeenCalledWith('bs_desktop_1');

    // Desktop CompanionPanel 足迹 tab ALSO exposes the active browser session strip
    const desktopBrowserStrip = document.querySelector('[data-section="desktop-active-browsers"]');
    expect(desktopBrowserStrip).toBeTruthy();
    fireEvent.click(within(desktopBrowserStrip as HTMLElement).getByRole('button'));
    expect(onInspectBrowserSession).toHaveBeenCalledTimes(2);
  });

  it('wires Pause, Steer, Budget Extension, Resume/Redo in FootprintDetailDialog and distinguishes paused runs in ActiveRunsBoard', async () => {
    const copy = getCopy('zh-CN');
    const onPauseRun = vi.fn(async () => undefined);
    const onSteerRun = vi.fn(async () => undefined);
    const onResumeRun = vi.fn(async () => undefined);

    // 1. Running run -> Pause + Steer
    const { rerender } = render(
      <FootprintDetailDialog
        open
        detail={makeRunDetail({ id: 'run_ctrl_1', status: 'running' })}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
        onPauseRun={onPauseRun}
        onResumeRun={onResumeRun}
        onSteerRun={onSteerRun}
      />,
    );

    fireEvent.click(screen.getByTestId('footprint-pause-btn'));
    await waitFor(() => expect(onPauseRun).toHaveBeenCalledWith('run_ctrl_1'));

    fireEvent.click(screen.getByTestId('footprint-steer-toggle'));
    const steerInput = screen.getByLabelText(copy.footprint.steerLabel);
    fireEvent.change(steerInput, { target: { value: '优先对比 Q4 营收' } });
    fireEvent.click(screen.getByRole('button', { name: copy.footprint.steerSendBtn }));
    await waitFor(() => expect(onSteerRun).toHaveBeenCalledWith('run_ctrl_1', '优先对比 Q4 营收'));

    // 2. Historical paused run (even with legacy paused_reason) -> calm standard Resume without retired budget panel
    rerender(
      <FootprintDetailDialog
        open
        detail={makeRunDetail({
          id: 'run_ctrl_paused',
          status: 'paused',
          paused_reason: 'budget_checkpoint',
          template: 'research',
          lane: 'cron',
          subagent_name: 'nightly-digest',
          error_summary: 'Upstream source temporarily unavailable',
        })}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
        onPauseRun={onPauseRun}
        onResumeRun={onResumeRun}
        onSteerRun={onSteerRun}
      />,
    );

    expect(screen.queryByTestId('footprint-budget-panel')).toBeNull();
    expect(screen.getByTestId('footprint-template-badge').textContent).toBe(
      copy.footprint.templateLabels.research,
    );
    expect(screen.getByTestId('footprint-lane-badge').textContent).toBe(
      copy.footprint.laneLabels.cron,
    );
    expect(screen.getByTestId('footprint-error-summary').textContent).toContain(
      'Upstream source temporarily unavailable',
    );
    const resumeInput = screen.getByLabelText(copy.footprint.resumeInstructionLabel);
    fireEvent.change(resumeInput, { target: { value: '先整理第一部分' } });
    fireEvent.click(screen.getByTestId('footprint-resume-btn'));
    await waitFor(() =>
      expect(onResumeRun).toHaveBeenCalledWith('run_ctrl_paused', {
        mode: 'resume',
        instruction: '先整理第一部分',
      }),
    );

    // 3. ActiveRunsBoard renders calm paused badge + template/lane tags without retired budget copy
    cleanup();
    render(
      <ActiveRunsBoard
        runs={[
          makeRun({
            id: 'run_paused_badge',
            status: 'paused',
            paused_reason: 'budget_checkpoint',
            template: 'email',
            lane: 'interactive',
          }),
        ]}
        requests={[]}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onInspectRun={vi.fn()}
      />,
    );
    expect(screen.getByTestId('active-run-stopped-here').textContent).toBe(
      copy.common.activeStoppedHere,
    );
    expect(screen.queryByTestId('active-run-paused')).toBeNull();
    expect(screen.getByTestId('active-run-template').textContent).toBe(
      copy.footprint.templateLabels.email,
    );
    expect(screen.getByTestId('active-run-lane').textContent).toBe(
      copy.footprint.laneLabels.interactive,
    );
    // Paused run without summary must NOT show misleading "还在准备第一步。" copy
    expect(document.body.textContent).not.toContain(copy.common.activeNoStepSummary);
    expect(document.body.textContent).toContain(copy.footprint.pausedSummary);

    // 4. Hides Redo when pending checkpoint exists, renders custom template + agent_messages trace
    cleanup();
    const onFailingPause = vi.fn(async () => {
      throw new ApiRequestError('ERR_CONFLICT', 'Raw English server conflict', 409);
    });
    const { rerender: rerenderEdge } = render(
      <FootprintDetailDialog
        open
        detail={{
          ...makeRunDetail({
            id: 'run_custom_agent',
            status: 'paused',
            template: 'custom-analyst',
            lane: 'interactive',
            subagent_name: 'analyst-1',
          }),
          agent_messages: [
            {
              id: 'amsg_1',
              thread_id: 'thread_main',
              run_id: 'run_custom_agent',
              from_role: 'main',
              from_agent_id: 'main',
              to_role: 'subagent',
              to_agent_id: 'analyst-1',
              kind: 'instruction',
              content: '请核对 Q4 销售数据',
              created_at: '2026-12-26T00:01:00.000Z',
            },
            {
              id: 'amsg_2',
              thread_id: 'thread_main',
              run_id: 'run_custom_agent',
              from_role: 'subagent',
              from_agent_id: 'analyst-1',
              to_role: 'main',
              to_agent_id: 'main',
              kind: 'done',
              content: '已整理完成并写入报告',
              deliverables: [{ kind: 'file', title: 'q4-summary.md', path: 'files/q4-summary.md' }],
              created_at: '2026-12-26T00:02:00.000Z',
            },
          ],
        }}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
        onPauseRun={onFailingPause}
        onResumeRun={onResumeRun}
      />,
    );
    // Summary fallback must NOT say "这件事已经按约定收尾妥当。"
    expect(document.body.textContent).not.toContain(copy.footprint.finishedSummary);
    expect(screen.getByTestId('footprint-template-badge').textContent).toBe(
      copy.footprint.templateCustomLabel('custom-analyst'),
    );
    const traceSection = screen.getByTestId('footprint-agent-messages');
    expect(traceSection.textContent).toContain('请核对 Q4 销售数据');
    expect(traceSection.textContent).toContain('已整理完成并写入报告');
    expect(traceSection.textContent).toContain('q4-summary.md');

    // Interrupted run WITH pending checkpoint hides both Resume and Redo
    rerenderEdge(
      <FootprintDetailDialog
        open
        detail={{
          ...makeRunDetail({ id: 'run_interrupted_cp', status: 'interrupted' }),
          pending_checkpoint: {
            id: 'cp_block_redo',
            run_id: 'run_interrupted_cp',
            thread_id: 'thread_main',
            checkpoint_key: null,
            kind: 'direction',
            title: '请先确认这一步',
            prompt: '等待你决定',
            allow_comment: true,
            status: 'pending',
            evidence: [],
            created_at: '2026-12-26T00:00:00.000Z',
            updated_at: '2026-12-26T00:00:00.000Z',
          },
        }}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
        onResumeRun={onResumeRun}
      />,
    );
    expect(screen.queryByTestId('footprint-resume-btn')).toBeNull();
    expect(screen.queryByTestId('footprint-redo-btn')).toBeNull();

    // Failing run control formats error via formatLocalizedError (zero raw English leakage)
    rerenderEdge(
      <FootprintDetailDialog
        open
        detail={makeRunDetail({ id: 'run_fail_ctrl', status: 'running' })}
        displayName="Ailora"
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
        onPauseRun={onFailingPause}
      />,
    );
    fireEvent.click(screen.getByTestId('footprint-pause-btn'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBeTruthy());
    expect(screen.getByRole('alert').textContent).not.toContain('Raw English server conflict');
  });

  it('renders connection status strip and run-control slash commands in ComposerDock without technical jargon', () => {
    const copy = getCopy('zh-CN');
    const onReconnect = vi.fn();
    render(
      <ComposerDock
        composerRef={createRef<HTMLTextAreaElement>()}
        uploadInputRef={createRef<HTMLInputElement>()}
        copy={copy}
        locale="zh-CN"
        value="/p"
        stagedRefs={[]}
        stagedAttachments={[]}
        transientNote={null}
        connectionNotice={{
          message: copy.connectionReconnecting,
          actionLabel: copy.connectionReconnectBtn,
          onAction: onReconnect,
        }}
        recording={false}
        onChangeText={vi.fn()}
        onTypingChange={vi.fn()}
        onRemoveRef={vi.fn()}
        onUpdateSnippetRef={vi.fn()}
        onAddSnippetRef={vi.fn()}
        onClearReplyQuote={vi.fn()}
        onStageFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onToggleVoice={vi.fn()}
        onSend={vi.fn()}
        onKeyDown={vi.fn()}
      />,
    );

    const bar = screen.getByTestId('composer-connection-bar');
    expect(bar.textContent).toContain(copy.connectionReconnecting);
    expect(bar.textContent).not.toMatch(/WebSocket|Outbox/i);
    fireEvent.click(within(bar).getByRole('button', { name: copy.connectionReconnectBtn }));
    expect(onReconnect).toHaveBeenCalledTimes(1);
    expect(screen.getByText(copy.chat.slashPauseTitle)).toBeTruthy();
  });

  it('localizes all backup restore counts (zero raw table names) and supports encrypted backup export & passphrase restore', async () => {
    const settingsCopy = getSettingsCopy('zh-CN');
    const onExportBackupEncrypted = vi.fn(async () => undefined);
    const onRestoreBackupArchive = vi.fn(
      async (input: {
        readonly fileBytes: ArrayBuffer;
        readonly isZip: boolean;
        readonly passphrase?: string | undefined;
        readonly dryRun?: boolean | undefined;
      }) => {
        if (input.passphrase && input.passphrase !== 'correct-horse-battery') {
          throw new ApiRequestError(
            'ERR_VAULT_DECRYPT_FAILED',
            'Failed to decrypt encrypted backup envelope',
            403,
          );
        }
        return {
          ok: true,
          dry_run: Boolean(input.dryRun),
          scopes: ['conversations', 'library_files'] as const,
          counts: {
            threads: 2,
            library_items: 5,
            thread_episodes: 3,
            autonomy_grants: 1,
            app_kv_board: 4,
            unknown_future_table: 2,
          },
          warnings: [],
        };
      },
    );

    const { rerender: rerenderDevices } = render(
      <DeviceDataSection
        active
        copy={settingsCopy}
        locale="zh-CN"
        devices={[]}
        latestInvite={null}
        onCreateInvite={vi.fn(async () => undefined)}
        onRevokeDevice={vi.fn(async () => undefined)}
        onExportBackup={vi.fn(async () => undefined)}
        onExportBackupZip={vi.fn(async () => undefined)}
        onExportBackupEncrypted={onExportBackupEncrypted}
        onRestoreBackup={vi.fn(async () => undefined)}
        onRestoreBackupArchive={onRestoreBackupArchive}
        onNotify={vi.fn()}
      />,
    );

    // 1. Encrypted backup export validation + submit
    fireEvent.click(
      screen.getByRole('checkbox', { name: settingsCopy.settings.devices.backupEncryptToggle }),
    );
    const passInput = screen.getByLabelText(settingsCopy.settings.devices.backupPassphraseLabel);
    const confirmInput = screen.getByLabelText(
      settingsCopy.settings.devices.backupPassphraseConfirmLabel,
    );
    fireEvent.change(passInput, { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: settingsCopy.backupExportBtn }));
    expect(screen.getByRole('alert').textContent).toBe(
      settingsCopy.settings.devices.backupPassphraseMinError,
    );
    expect(onExportBackupEncrypted).not.toHaveBeenCalled();

    fireEvent.change(passInput, { target: { value: 'correct-horse-battery' } });
    fireEvent.change(confirmInput, { target: { value: 'correct-horse-battery' } });
    fireEvent.click(screen.getByRole('button', { name: settingsCopy.backupExportBtn }));
    await waitFor(() =>
      expect(onExportBackupEncrypted).toHaveBeenCalledWith(
        expect.arrayContaining(['conversations', 'memories']),
        'correct-horse-battery',
      ),
    );

    // 2. Encrypted restore prompts for passphrase, handles wrong passphrase, then shows localized counts
    const encPayload = JSON.stringify({
      schema_version: '2.0',
      format: 'ailora-enc-v1',
      envelope: { cipher: 'aes-256-gcm', ciphertext_b64: 'abc' },
    });
    const encFile = new File([encPayload], 'demo.enc.json', { type: 'application/json' });
    Object.defineProperty(encFile, 'arrayBuffer', {
      value: async () => new TextEncoder().encode(encPayload).buffer,
    });
    const fileInput = screen.getByLabelText(settingsCopy.fieldBackupFileLabel);
    fireEvent.change(fileInput, { target: { files: [encFile] } });

    const restorePassInput = await screen.findByLabelText(
      settingsCopy.settings.devices.restorePassphraseLabel,
    );
    fireEvent.change(restorePassInput, { target: { value: 'wrong-pass' } });
    fireEvent.click(
      screen.getByRole('button', { name: settingsCopy.settings.devices.restoreVerifyBtn }),
    );
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    // Real ERR_VAULT_DECRYPT_FAILED maps to localized Chinese copy, never raw English
    expect(screen.getByRole('alert').textContent).toBe(
      '口令不正确，或备份文件已损坏，请核对后再试',
    );

    fireEvent.change(restorePassInput, { target: { value: 'correct-horse-battery' } });
    fireEvent.click(
      screen.getByRole('button', { name: settingsCopy.settings.devices.restoreVerifyBtn }),
    );

    const precheck = await screen.findByTestId('backup-restore-precheck');
    expect(precheck.textContent).toContain('对话主题 2');
    expect(precheck.textContent).toContain('收藏条目 5');
    expect(precheck.textContent).toContain('上下文片段 3');
    expect(precheck.textContent).toContain('长期托付权限 1');
    expect(precheck.textContent).toContain('其他数据项 2');
    // Must NEVER expose raw SQLite table names
    expect(precheck.textContent).not.toMatch(
      /library_items|thread_episodes|autonomy_grants|app_kv_board|unknown_future_table/,
    );

    // Switching away from Settings tab (active=false) clears sensitive passphrase inputs from memory
    fireEvent.change(passInput, { target: { value: 'sensitive-passphrase-123' } });
    rerenderDevices(
      <DeviceDataSection
        active={false}
        copy={settingsCopy}
        locale="zh-CN"
        devices={[]}
        latestInvite={null}
        onCreateInvite={vi.fn(async () => undefined)}
        onRevokeDevice={vi.fn(async () => undefined)}
        onExportBackup={vi.fn(async () => undefined)}
        onExportBackupZip={vi.fn(async () => undefined)}
        onExportBackupEncrypted={onExportBackupEncrypted}
        onRestoreBackup={vi.fn(async () => undefined)}
        onRestoreBackupArchive={onRestoreBackupArchive}
        onNotify={vi.fn()}
      />,
    );
    expect((passInput as HTMLInputElement).value).toBe('');
  });

  it('App integration: recovers failed drafts cleanly, dispatches /pause /steer /resume /redo, guards retry double-click, and removes discarded offline outbox bubbles immediately', async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'zh-CN' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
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
    HTMLDialogElement.prototype.showModal = function showModalStub(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function closeStub(this: HTMLDialogElement) {
      this.removeAttribute('open');
    };
    Element.prototype.scrollIntoView = vi.fn();

    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);

    const nowIso = '2026-12-26T08:00:00.000Z';
    const runsFixture: RunRecord[] = [
      makeRun({
        id: 'run_live_1',
        status: 'running',
        title: '正在整理的资料',
        updated_at: '2026-12-26T08:02:00.000Z',
      }),
      makeRun({
        id: 'run_fail_old',
        status: 'failed',
        title: '旧失败任务',
        updated_at: '2026-12-26T07:00:00.000Z',
      }),
      makeRun({
        id: 'run_fail_new',
        status: 'failed',
        title: '最近失败任务',
        updated_at: '2026-12-26T08:01:00.000Z',
      }),
    ];
    let postMode: 'fail500' | 'turn_error' | 'offline' | 'ok' = 'fail500';
    let postCallCount = 0;
    let postGate: Promise<void> | null = null;
    let offlineMessagesFail = false;
    const controlCalls: Array<{ url: string; body?: unknown }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url === '/api/auth/session') {
        return jsonResponse({
          paired: true,
          can_bootstrap: false,
          device_id: 'dev_1',
          platform: 'web',
        });
      }
      if (url === '/api/settings') {
        return jsonResponse({
          user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
          theme_id: 'cotton-paper',
          runtime: { sandbox_ready: false },
          ui_prefs: {
            font_scale: 'comfortable',
            motion_intensity: 'full',
            quiet_hours_enabled: false,
            quiet_hours_start: '00:00',
            quiet_hours_end: '00:00',
            proactive_reminders_enabled: false,
            max_proactive_per_day: 3,
            heartbeat_enabled: false,
            heartbeat_checks_per_day: 3,
            auto_approve_personality_edits: true,
            show_receipt_entry: false,
          },
        });
      }
      if (url === '/api/character') {
        return jsonResponse({
          character: {
            display_name: '清和',
            avatar: { kind: 'preset', preset_id: 'companion', video_companion_enabled: false },
          },
          style_note: '',
        });
      }
      if (url.startsWith('/api/threads?')) {
        return jsonResponse({
          items: [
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
          ],
        });
      }
      if (url.includes('/messages') && method === 'GET') {
        if (offlineMessagesFail) {
          throw new TypeError('Failed to fetch');
        }
        return jsonResponse({
          items: [
            {
              id: 'msg_seed_user',
              thread_id: 'thread_main',
              role: 'user',
              content_json: JSON.stringify({ text: '上次问的问题' }),
              client_mutation_id: null,
              run_id: null,
              unread: 0,
              created_at: nowIso,
            },
          ],
          next_cursor: null,
        });
      }
      if (url.includes('/messages') && method === 'POST') {
        postCallCount += 1;
        if (postGate) {
          await postGate;
        }
        if (postMode === 'fail500') {
          return jsonResponse({ error: { code: 'ERR_INTERNAL', message: 'boom' } }, 500);
        }
        if (postMode === 'offline') {
          throw new TypeError('Failed to fetch');
        }
        if (postMode === 'turn_error') {
          return jsonResponse(
            {
              deduplicated: false,
              kind: 'error',
              error: { code: 'model_timeout', retryable: true },
            },
            201,
          );
        }
        return jsonResponse({ deduplicated: false, kind: 'direct_reply' }, 201);
      }
      if (url === '/api/runs') return jsonResponse({ items: runsFixture });
      if (url.startsWith('/api/runs/') && url.endsWith('/pause') && method === 'POST') {
        controlCalls.push({ url });
        runsFixture[0] = {
          ...runsFixture[0]!,
          status: 'paused',
          paused_reason: 'budget_checkpoint',
        };
        return jsonResponse({ ok: true, run: runsFixture[0] });
      }
      if (url.startsWith('/api/runs/') && url.endsWith('/steer') && method === 'POST') {
        controlCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse({ ok: true, run_id: 'run_live_1', signal_id: 'sig_1' });
      }
      if (url.startsWith('/api/runs/') && url.endsWith('/resume') && method === 'POST') {
        controlCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse({ ok: true, mode: 'redo', run: runsFixture[2] });
      }
      if (url.startsWith('/api/runs/')) {
        const rid = url.split('/api/runs/')[1] ?? 'run_live_1';
        const match = runsFixture.find((r) => r.id === rid) ?? runsFixture[0]!;
        return jsonResponse(makeRunDetail(match));
      }
      if (url.startsWith('/api/routines')) return jsonResponse({ routines: [] });
      if (url.startsWith('/api/requests')) return jsonResponse({ items: [] });
      if (url.startsWith('/api/goals')) return jsonResponse({ items: [] });
      if (url.startsWith('/api/boards')) return jsonResponse({ items: [] });
      if (url.startsWith('/api/library')) return jsonResponse({ items: [] });
      if (url.startsWith('/api/identity')) return jsonResponse({ docs: [] });
      if (url.startsWith('/api/attention'))
        return jsonResponse({ capsule_items: [], digest_items: [] });
      if (url.startsWith('/api/browser-sessions')) return jsonResponse({ items: [] });
      if (url.startsWith('/api/progress')) return jsonResponse({ state: 'idle' });
      return jsonResponse({ items: [] });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    const copy = getCopy('zh-CN');
    const composer = (await screen.findByPlaceholderText(
      copy.composerPlaceholder,
    )) as HTMLTextAreaElement;

    // 1. HTTP 500 auto-restores draft when composer is empty
    fireEvent.change(composer, { target: { value: '千万别丢的草稿内容' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(composer.value).toBe('千万别丢的草稿内容'));

    // 2. Slash commands: /steer, /redo (picks most recent failed run without deadlock), /pause, /resume <arg> on budget-paused
    fireEvent.change(composer, { target: { value: '/steer 先看重点' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() =>
      expect(controlCalls).toContainEqual({
        url: '/api/runs/run_live_1/steer',
        body: { instruction: '先看重点' },
      }),
    );

    fireEvent.change(composer, { target: { value: '/redo 重跑一遍' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() =>
      expect(controlCalls).toContainEqual({
        url: '/api/runs/run_fail_new/resume',
        body: { mode: 'redo', instruction: '重跑一遍' },
      }),
    );

    fireEvent.change(composer, { target: { value: '/pause' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(controlCalls).toContainEqual({ url: '/api/runs/run_live_1/pause' }));

    // Now run_live_1 is paused -> /resume <arg> directly resumes with the provided instruction
    fireEvent.change(composer, { target: { value: '/resume 只看前两条' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() =>
      expect(controlCalls).toContainEqual({
        url: '/api/runs/run_live_1/resume',
        body: { mode: 'resume', instruction: '只看前两条' },
      }),
    );

    // 3. Offline enqueue + discard removes bubble immediately even when GET /messages rejects offline
    postMode = 'offline';
    offlineMessagesFail = true;
    fireEvent.change(composer, { target: { value: '离线发出的消息' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('离线发出的消息')).toBeTruthy());

    // Wait for pending status bar and click 放回输入框 -> removes bubble & populates composer immediately
    const editOutboxBtn = await screen.findByRole('button', { name: copy.messageEditDraftBtn });
    fireEvent.click(editOutboxBtn);
    await waitFor(() => expect(screen.queryByTestId('outbox-pending-row')).toBeNull());
    expect(composer.value).toBe('离线发出的消息');

    // Enqueue again and discard -> immediately disappears offline
    fireEvent.keyDown(composer, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('离线发出的消息')).toBeTruthy());
    const discardBtn = await screen.findByRole('button', { name: copy.messageDiscardBtn });
    fireEvent.click(discardBtn);
    await waitFor(() => expect(screen.queryByText('离线发出的消息')).toBeNull());

    // 4. Retryable turnError -> synchronous back-to-back double-click inside one act() sends only ONE POST, and HTTP 500 preserves turnError banner!
    offlineMessagesFail = false;
    postMode = 'turn_error';
    fireEvent.change(composer, { target: { value: '触发超时' } });
    fireEvent.keyDown(composer, { key: 'Enter' });
    const retryTurnBtn = await screen.findByTestId('turn-error-retry-btn');
    postCallCount = 0;
    postMode = 'fail500';
    let releaseRetryPost!: () => void;
    postGate = new Promise<void>((resolve) => {
      releaseRetryPost = resolve;
    });
    act(() => {
      retryTurnBtn.click();
      retryTurnBtn.click();
    });
    expect(postCallCount).toBe(1);
    releaseRetryPost();
    postGate = null;
    await waitFor(() => expect(screen.getByTestId('turn-error-retry-btn')).toBeTruthy());
    expect(postCallCount).toBe(1);

    // 5. restoreBackupArchive rejects null or malformed JSON with localized ApiRequestError('ERR_VALIDATION')
    await expect(
      ailoraApi.restoreBackupArchive({
        fileBytes: new TextEncoder().encode('null').buffer,
        isZip: false,
        dryRun: true,
      }),
    ).rejects.toMatchObject({ code: 'ERR_VALIDATION', status: 400 });
    await expect(
      ailoraApi.restoreBackupArchive({
        fileBytes: new TextEncoder().encode('{broken-json').buffer,
        isZip: false,
        dryRun: true,
      }),
    ).rejects.toMatchObject({ code: 'ERR_VALIDATION', status: 400 });
  });
});

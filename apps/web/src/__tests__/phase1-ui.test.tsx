import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { ChatStream } from '../components/ChatStream.js';
import { CompanionPanel } from '../components/CompanionPanel.js';
import { FootprintDetailDialog } from '../components/FootprintDetailDialog.js';
import { ReceiptDrawer } from '../components/ReceiptDrawer.js';
import { DecisionPortSection } from '../components/settings/DecisionPortSection.js';
import { MemoryRhythmSection } from '../components/settings/MemoryRhythmSection.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { getCopy } from '../lib/i18n.js';
import type {
  MessageRecord,
  RunDetailPayload,
  ThreadContextStatus,
  UiPrefs,
} from '../lib/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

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
    show_receipt_entry: false,
    ...overrides,
  };
}

const NOW = '2026-12-19T10:00:00.000Z';

const receiptFixture = {
  message_id: 'msg_a',
  thread_id: 'thread_main',
  role: 'ailora',
  created_at: NOW,
  text: '记得你喜欢清墨主题，我把配色说明放在这里。',
  cited_claim_ids: ['clm_1'],
  cited_claims: [
    {
      claim_id: 'clm_1',
      topic: 'preference',
      text: '用户偏好清墨主题',
      source_quote: '我喜欢清墨主题，晚上看着舒服',
      source_uri: 'https://example.com/theme-note',
      source_message_id: 'msg_0',
      status: 'active',
      version: 2,
    },
  ],
  provenance: {
    run_id: 'run_1',
    run_status: 'completed',
    steps_total: 3,
    sources: ['https://example.com/theme-note'],
    attachments: [{ title: '配色报告.pdf' }],
    approval_ids: ['apr_1'],
  },
  note: 'server note should not leak into English UI',
};

const contextStatusFixture: ThreadContextStatus = {
  thread_id: 'thread_main',
  last_compacted_at: NOW,
  level: 'crowded',
  episode_count: 3,
  pinned_count: 2,
  latest_episode: {
    id: 'eps_1',
    seq: 2,
    source: 'model',
    created_at: NOW,
    summary_preview: '摘要预览',
  },
  recent_episodes: [
    {
      id: 'eps_1',
      seq: 2,
      source: 'model',
      created_at: NOW,
      summary_md: '## 约束\n- 保留清墨主题',
    },
  ],
  budget: {
    totalTokens: 1000,
    contextWindowTokens: 128000,
    highWaterTokens: 96000,
    lowWaterTokens: 51200,
    hardLimitTokens: 115200,
    pressureRatio: 0.01,
    level: 'crowded',
    shouldCompactSoft: false,
    shouldCompactHard: false,
    frozenPrefixTokens: 10,
    directContractTokens: 10,
    toolSchemaTokens: 10,
    episodeTokens: 10,
    pinnedFactTokens: 10,
    historyMessageTokens: 10,
    recalledClaimTokens: 10,
    memoryUpdateTokens: 10,
    attachmentTokens: 10,
    currentUserTokens: 10,
  },
};

describe('Phase 1 web UI (ADR-0070)', () => {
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

  it('opens ReceiptDrawer, shows cited claims/provenance with a localized privacy note, and closes', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/messages/msg_a/receipt') return jsonResponse(receiptFixture);
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const onClose = vi.fn();
    const copy = getCopy('zh-CN');
    const view = render(
      <ReceiptDrawer
        open
        messageId="msg_a"
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        onClose={onClose}
      />,
    );
    await waitFor(() => {
      expect(view.container.textContent).toContain('用户偏好清墨主题');
    });
    expect(view.container.textContent).toContain('我喜欢清墨主题，晚上看着舒服');
    expect(view.container.textContent).toContain('偏好');
    expect(view.container.textContent).toContain('已完成');
    expect(view.container.textContent).toContain('example.com/theme-note');
    expect(view.container.textContent).toContain('配色报告.pdf');
    expect(view.container.textContent).toContain(copy.receiptSourceConversation);
    expect(view.container.textContent).toContain(copy.receiptPrivacyNote);
    const sourceLink = view.container.querySelector('a') as HTMLAnchorElement;
    expect(sourceLink.textContent).toContain('example.com/theme-note');
    expect(sourceLink.getAttribute('title')).toBe('https://example.com/theme-note');
    const details = Array.from(view.container.querySelectorAll('details.receipt-details'));
    expect(details.length).toBe(2);
    expect(details.every((item) => !item.hasAttribute('open'))).toBe(true);
    expect(details.some((item) => item.textContent?.includes('run_1'))).toBe(true);
    expect(details.some((item) => item.textContent?.includes('apr_1'))).toBe(true);
    expect(details.some((item) => item.textContent?.includes('msg_0'))).toBe(true);
    expect(details.every((item) => item.querySelector('summary')?.textContent?.trim().length)).toBe(
      true,
    );
    expect(view.container.textContent).not.toMatch(/\[\d+\]/);
    const privacyNote = view.container.querySelector('.receipt-privacy-note') as HTMLElement;
    const fontSize = window.getComputedStyle(privacyNote).fontSize;
    const pxValues = [...fontSize.matchAll(/(\d+(?:\.\d+)?)px/g)].map((match) => Number(match[1]));
    expect(pxValues.length).toBeGreaterThan(0);
    expect(Math.max(...pxValues)).toBeGreaterThanOrEqual(12.5);
    fireEvent.click(screen.getByRole('button', { name: copy.closeLabel }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders only http(s) source_uri links and keeps internal/unsafe schemes as plain text', async () => {
    const baseClaim = receiptFixture.cited_claims[0]!;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/messages/msg_a/receipt') {
        return jsonResponse({
          ...receiptFixture,
          cited_claims: [
            baseClaim,
            { ...baseClaim, claim_id: 'clm_js', source_uri: 'javascript:alert(1)' },
            { ...baseClaim, claim_id: 'clm_data', source_uri: 'data:text/html,<script>x</script>' },
            { ...baseClaim, claim_id: 'clm_file', source_uri: 'identity_docs/MEMORY.md' },
            { ...baseClaim, claim_id: 'clm_lib', source_uri: 'library://lib_1' },
            { ...baseClaim, claim_id: 'clm_http', source_uri: 'http://example.org/source' },
          ],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const copy = getCopy('zh-CN');
    const view = render(
      <ReceiptDrawer
        open
        messageId="msg_a"
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(view.container.textContent).toContain('identity_docs/MEMORY.md');
    });
    const anchors = Array.from(view.container.querySelectorAll('a'));
    expect(anchors.map((anchor) => anchor.getAttribute('href'))).toEqual([
      'https://example.com/theme-note',
      'http://example.org/source',
    ]);
    expect(view.container.querySelector('a[href^="javascript"]')).toBeNull();
    expect(view.container.querySelector('a[href^="data:"]')).toBeNull();
    expect(view.container.textContent).toContain('javascript:alert(1)');
    expect(view.container.textContent).toContain('library://lib_1');
  });

  it('renders the receipt drawer in English without Chinese server note leakage', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/messages/msg_a/receipt') {
        return jsonResponse({
          ...receiptFixture,
          message_id: 'msg_a',
          text: 'Remembered your ink-slate theme.',
          cited_claims: [
            {
              ...receiptFixture.cited_claims[0],
              topic: 'preference',
              text: 'Prefers the ink-slate theme',
              source_quote: 'I prefer the ink-slate theme at night',
            },
          ],
          provenance: {
            ...receiptFixture.provenance,
            run_status: 'completed',
            attachments: [{ title: 'palette-report.pdf' }],
          },
          note: '中文备注不应泄漏',
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const copy = getCopy('en-US');
    const view = render(
      <ReceiptDrawer
        open
        messageId="msg_a"
        copy={copy}
        locale="en-US"
        timezone="UTC"
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(view.container.textContent).toContain('Prefers the ink-slate theme');
    });
    expect(view.container.textContent).toContain('Reply receipt');
    expect(view.container.textContent).toContain(copy.receiptPrivacyNote);
    expect(view.container.textContent).not.toContain('中文备注不应泄漏');
    expect(view.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  });

  it('adds lightweight receipt entries to ChatStream (hover + touch menu) and CompanionPanel', async () => {
    const copy = getCopy('zh-CN');
    const message: MessageRecord = {
      id: 'msg_a',
      thread_id: 'thread_main',
      role: 'ailora',
      content_json: JSON.stringify({ text: '这是带出处的回复。' }),
      client_mutation_id: null,
      run_id: 'run_1',
      unread: 0,
      created_at: NOW,
    };
    const onOpenReceipt = vi.fn();
    const chatView = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        chapterDate="十二月十九日"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
        onOpenReceipt={onOpenReceipt}
      />,
    );
    const row = chatView.container.querySelector('[data-message-id="msg_a"]') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: copy.messageMenuReceipt }));
    expect(onOpenReceipt).toHaveBeenCalledWith('msg_a');
    onOpenReceipt.mockClear();

    // Touch long-press menu offers the same receipt entry.
    const bubble = row.querySelector('.bubble-paper') as HTMLElement;
    const touchDown = createEvent.pointerDown(bubble, { clientX: 16, clientY: 16 });
    Object.defineProperty(touchDown, 'pointerType', { value: 'touch' });
    fireEvent(bubble, touchDown);
    await waitFor(() => {
      expect(screen.getByRole('menu')).toBeTruthy();
    });
    fireEvent.click(
      within(screen.getByRole('menu')).getByRole('menuitem', { name: copy.messageMenuReceipt }),
    );
    expect(onOpenReceipt).toHaveBeenCalledWith('msg_a');
    cleanup();

    const onCompanionReceipt = vi.fn();
    render(
      <CompanionPanel
        open
        activeTab="personality"
        displayName="Ailora"
        presence="idle"
        liveVideoEnabled={false}
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        routines={[]}
        runs={[]}
        requests={[]}
        identityDocs={[]}
        receiptEntry={{ messageId: 'msg_a', excerpt: '回复摘录' }}
        onOpenReceipt={onCompanionReceipt}
        onChangeTab={vi.fn()}
        onClose={vi.fn()}
        onWhisperEditPortrait={vi.fn()}
        onInspectRun={vi.fn()}
        onInspectRequest={vi.fn()}
        onOpenIdentityDoc={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: new RegExp(copy.receiptEntryTitle) }));
    expect(onCompanionReceipt).toHaveBeenCalledWith('msg_a');
  });

  it('keeps DecisionPort off by default and auto-saves only valid HTTPS + cred:// configs', async () => {
    const putBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/settings/decision-port') {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          putBodies.push(body);
          return jsonResponse({ config: body, vault_unlocked: true });
        }
        return jsonResponse({
          config: { mode: 'off', timeout_ms: 5000 },
          vault_unlocked: true,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<DecisionPortSection locale="zh-CN" onNotify={vi.fn()} />);
    const toggle = await screen.findByRole('switch', { name: '启用外部快速选择' });
    await waitFor(() => {
      expect(toggle.getAttribute('aria-disabled')).not.toBe('true');
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText('HTTPS 地址')).toBeNull();

    fireEvent.click(toggle);
    // Behavior switch requires a second confirmation before revealing/activating fields.
    expect(screen.queryByLabelText('HTTPS 地址')).toBeNull();
    expect(screen.getByText('开启外部快速选择？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
    expect(screen.getByLabelText('HTTPS 地址')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('https://');

    const urlInput = screen.getByLabelText('HTTPS 地址');
    fireEvent.change(urlInput, { target: { value: 'http://insecure.example.com/select' } });
    fireEvent.change(screen.getByLabelText('模型名'), { target: { value: 'dom-mini' } });
    expect(screen.getByRole('alert').textContent).toContain('https://');
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(putBodies).toHaveLength(0);

    fireEvent.change(urlInput, { target: { value: 'https://decision.example.com/v1/select' } });
    fireEvent.change(screen.getByLabelText('凭据句柄（可选）'), {
      target: { value: 'sk-raw-secret' },
    });
    expect(screen.getByRole('alert').textContent).toContain('cred://');
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(putBodies).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('凭据句柄（可选）'), {
      target: { value: 'cred://decision' },
    });
    await waitFor(() => {
      expect(putBodies).toHaveLength(1);
    });
    expect(putBodies[0]).toEqual({
      mode: 'compatible_http',
      base_url: 'https://decision.example.com/v1/select',
      model: 'dom-mini',
      api_key_ref: 'cred://decision',
      timeout_ms: 5000,
    });
    await waitFor(() => {
      expect(screen.getByText('已自动保存')).toBeTruthy();
      expect(
        screen.getByRole('switch', { name: '启用外部快速选择' }).getAttribute('aria-disabled'),
      ).not.toBe('true');
    });

    fireEvent.click(screen.getByRole('switch', { name: '启用外部快速选择' }));
    expect(putBodies).toHaveLength(1);
    expect(screen.getByText('关闭外部快速选择？')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }));
    await waitFor(() => {
      expect(putBodies).toHaveLength(2);
    });
    expect(putBodies[1]).toEqual({ mode: 'off', timeout_ms: 5000 });
    expect(screen.queryByLabelText('HTTPS 地址')).toBeNull();
  });

  it('rolls the DecisionPort switch back when turning it off fails to save', async () => {
    let putCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/settings/decision-port') {
        if ((init?.method ?? 'GET').toUpperCase() === 'PUT') {
          putCalls += 1;
          return jsonResponse({ error: { code: 'ERR_INTERNAL', message: 'save failed' } }, 500);
        }
        return jsonResponse({
          config: {
            mode: 'compatible_http',
            base_url: 'https://decision.example.com/v1/select',
            model: 'dom-mini',
            api_key_ref: 'cred://decision',
            timeout_ms: 5000,
          },
          vault_unlocked: true,
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<DecisionPortSection locale="zh-CN" onNotify={vi.fn()} />);
    const toggle = await screen.findByRole('switch', { name: '启用外部快速选择' });
    await waitFor(() => {
      expect(toggle.getAttribute('aria-disabled')).not.toBe('true');
      expect(toggle.getAttribute('aria-checked')).toBe('true');
    });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: '确认关闭' }));
    await waitFor(() => {
      expect(putCalls).toBe(1);
      expect(screen.getByRole('alert')).toBeTruthy();
    });
    await waitFor(() => {
      const current = screen.getByRole('switch', { name: '启用外部快速选择' });
      expect(current.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByLabelText('HTTPS 地址')).toBeTruthy();
    });
  });

  it('shows read-only context status in the memory settings tab', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/threads/thread_main/context-status')
        return jsonResponse(contextStatusFixture);
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const copy = getSettingsCopy('zh-CN');
    render(
      <MemoryRhythmSection
        copy={copy}
        locale="zh-CN"
        memoryPaused={false}
        onToggleMemoryPaused={vi.fn()}
        uiPrefs={makePrefs()}
        onPatchUiPrefs={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('memory-context-status').textContent).toContain('拥挤');
    });
    const text = screen.getByTestId('memory-context-status').textContent ?? '';
    expect(text).toContain('已整理片段 3');
    expect(text).toContain('置顶引用 2');
    expect(text).toContain(copy.models.contextStatusLastCompacted);
  });

  it('lazily loads context episodes inside FootprintDetailDialog only when expanded', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/threads/thread_main/context-status')
        return jsonResponse(contextStatusFixture);
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const copy = getCopy('zh-CN');
    const detail: RunDetailPayload = {
      run: {
        id: 'run_1',
        thread_id: 'thread_main',
        title: '整理晨报',
        mode: 'react',
        status: 'completed',
        summary_md: '晨报已经整理好了。',
        current_round: 1,
        max_rounds: 12,
        created_at: NOW,
        updated_at: NOW,
        completed_at: NOW,
      },
      steps: [],
      child_runs: [],
      deliverables: [],
      checkpoints: [],
      approvals: [],
    };
    const view = render(
      <FootprintDetailDialog
        open
        detail={detail}
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        displayName="Ailora"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
      />,
    );
    const expandButton = view.container.querySelector(
      '[data-testid="footprint-context-episodes"] button',
    ) as HTMLButtonElement;
    expect(expandButton.getAttribute('aria-expanded')).toBe('false');
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('context-status'))).toBe(
      false,
    );
    fireEvent.click(expandButton);
    await waitFor(() => {
      expect(view.container.textContent).toContain('保留清墨主题');
    });
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('context-status'))).toBe(
      true,
    );
    expect(view.container.textContent).toContain('模型整理');
    expect(view.container.textContent).toContain('已整理 3 段');
    expect(expandButton.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(expandButton);
    expect(view.container.textContent).not.toContain('保留清墨主题');
  });

  it('ignores a stale context-status response after switching footprint runs', async () => {
    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/threads/thread_old/context-status') return firstResponse;
      if (url === '/api/threads/thread_new/context-status') {
        return Promise.resolve(
          jsonResponse({
            ...contextStatusFixture,
            thread_id: 'thread_new',
            recent_episodes: [
              {
                id: 'eps_new',
                seq: 0,
                source: 'model',
                created_at: NOW,
                summary_md: '新线程的摘要内容',
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);
    const copy = getCopy('zh-CN');
    const makeDetail = (runId: string, threadId: string): RunDetailPayload => ({
      run: {
        id: runId,
        thread_id: threadId,
        title: `任务 ${runId}`,
        mode: 'react',
        status: 'completed',
        summary_md: '已经完成。',
        current_round: 1,
        max_rounds: 12,
        created_at: NOW,
        updated_at: NOW,
        completed_at: NOW,
      },
      steps: [],
      child_runs: [],
      deliverables: [],
      checkpoints: [],
      approvals: [],
    });
    const view = render(
      <FootprintDetailDialog
        open
        detail={makeDetail('run_old', 'thread_old')}
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        displayName="Ailora"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
      />,
    );
    fireEvent.click(
      view.container.querySelector(
        '[data-testid="footprint-context-episodes"] button',
      ) as HTMLElement,
    );
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threads/thread_old/context-status',
        expect.anything(),
      );
    });
    view.rerender(
      <FootprintDetailDialog
        open
        detail={makeDetail('run_new', 'thread_new')}
        copy={copy}
        locale="zh-CN"
        timezone="UTC"
        displayName="Ailora"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
      />,
    );
    fireEvent.click(
      view.container.querySelector(
        '[data-testid="footprint-context-episodes"] button',
      ) as HTMLElement,
    );
    await waitFor(() => {
      expect(view.container.textContent).toContain('新线程的摘要内容');
    });
    resolveFirst(
      jsonResponse({
        ...contextStatusFixture,
        thread_id: 'thread_old',
        recent_episodes: [
          {
            id: 'eps_old',
            seq: 0,
            source: 'model',
            created_at: NOW,
            summary_md: '旧线程迟到的摘要',
          },
        ],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(view.container.textContent).toContain('新线程的摘要内容');
    expect(view.container.textContent).not.toContain('旧线程迟到的摘要');
  });
});

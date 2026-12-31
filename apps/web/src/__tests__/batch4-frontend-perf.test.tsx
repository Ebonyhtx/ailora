import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { EventLogEntry } from '@ailora/protocol';
import { ChatStream, CHAT_STREAM_VIRTUALIZE_THRESHOLD } from '../components/ChatStream.js';
import {
  useWsSyncBridge,
  WS_CONNECTED_QUIET_SAFETY_INTERVAL_MS,
  WS_CONNECTED_QUIET_THRESHOLD_MS,
  WS_DISCONNECTED_POLL_INTERVAL_MS,
} from '../hooks/useWsSyncBridge.js';
import { getCopy } from '../lib/i18n.js';
import { createAiloraQueryClient } from '../lib/query-client.js';
import * as markdownModule from '../lib/markdown.js';
import { REMARK_PLUGINS, renderLiteraryMarkdown } from '../lib/markdown.js';
import type { MessageRecord } from '../lib/types.js';
import {
  AiloraWsMultiplexer,
  type WsConnectionStatus,
  type WsMuxCallbacks,
} from '../lib/ws-multiplexer.js';
import { createCoalescedInvalidator, queryKeys } from '../queries/index.js';

const NOW_ISO = '2026-12-31T10:00:00.000Z';

function makeMessage(id: string, text: string, role: 'user' | 'ailora' = 'ailora'): MessageRecord {
  return {
    id,
    thread_id: 'thread_main',
    role,
    content_json: JSON.stringify({ text }),
    client_mutation_id: null,
    run_id: null,
    unread: 0,
    created_at: NOW_ISO,
  };
}

function makeApprovalCardMessage(
  id: string,
  expiresAtIso: string | null,
  status: 'pending' | 'expired' | 'approved' = 'pending',
): MessageRecord {
  return {
    id,
    thread_id: 'thread_main',
    role: 'card',
    content_json: JSON.stringify({
      id: `crd_${id}`,
      kind: 'approval',
      approval_id: `apr_${id}`,
      title: '发送一封邮件',
      prompt: '确认发送邮件给示例收件人',
      connector: 'email',
      destination: 'friend@example.com',
      use_case: 'send_email',
      risk_tier: 'medium',
      status,
      ...(expiresAtIso ? { expires_at: expiresAtIso } : {}),
      created_at: NOW_ISO,
    }),
    client_mutation_id: null,
    run_id: 'run_1',
    unread: 1,
    created_at: NOW_ISO,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Batch-4 Task 4B: Frontend anti-jitter, memoization, virtualization & WS sync optimizations', () => {
  describe('markdown.tsx module-level remarkPlugins', () => {
    it('exports a stable module-level REMARK_PLUGINS array and renders GFM markdown cleanly', () => {
      expect(Array.isArray(REMARK_PLUGINS)).toBe(true);
      expect(REMARK_PLUGINS.length).toBe(1);
      const { container } = render(
        <div>{renderLiteraryMarkdown('| A | B |\n| - | - |\n| 1 | 2 |')}</div>,
      );
      expect(container.querySelector('table.ailora-md-table')).toBeTruthy();
      expect(container.textContent).toContain('1');
      expect(container.textContent).toContain('2');
    });
  });

  describe('ChatStream conditional 5s timer', () => {
    it('does not mount a 5s setInterval for idle chat or already-expired cards, mounts only for unexpired cards, and cleans up after expiry', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse(NOW_ISO));

      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
      const copy = getCopy('zh-CN');
      const noop = vi.fn();

      const countFiveSecIntervals = () =>
        setIntervalSpy.mock.calls.filter((call) => call[1] === 5_000).length;

      // 1. Plain dialogue messages: zero 5s timers mounted.
      const plainMsgs = [makeMessage('m1', '你好', 'user'), makeMessage('m2', '你好呀', 'ailora')];
      const { rerender, container } = render(
        <ChatStream
          threadId="thread_main"
          messages={plainMsgs}
          copy={copy}
          locale="zh-CN"
          timezone="UTC"
          chapterDate={NOW_ISO}
          onResolveChoice={noop}
          onApproveSlip={noop}
          onSelectThemeFromSlip={noop}
        />,
      );
      expect(countFiveSecIntervals()).toBe(0);

      // 2. Already-expired approval card: still zero 5s timers mounted.
      const expiredCard = makeApprovalCardMessage(
        'card_expired',
        new Date(Date.parse(NOW_ISO) - 60_000).toISOString(),
        'pending',
      );
      rerender(
        <ChatStream
          threadId="thread_main"
          messages={[...plainMsgs, expiredCard]}
          copy={copy}
          locale="zh-CN"
          timezone="UTC"
          chapterDate={NOW_ISO}
          onResolveChoice={noop}
          onApproveSlip={noop}
          onSelectThemeFromSlip={noop}
        />,
      );
      expect(countFiveSecIntervals()).toBe(0);
      expect(container.querySelector('[data-approval-expired="true"]')).toBeTruthy();

      // 3. Unexpired approval card (expires in 12s): mounts exactly one 5s timer.
      const activeCard = makeApprovalCardMessage(
        'card_live',
        new Date(Date.parse(NOW_ISO) + 12_000).toISOString(),
        'pending',
      );
      rerender(
        <ChatStream
          threadId="thread_main"
          messages={[...plainMsgs, activeCard]}
          copy={copy}
          locale="zh-CN"
          timezone="UTC"
          chapterDate={NOW_ISO}
          onResolveChoice={noop}
          onApproveSlip={noop}
          onSelectThemeFromSlip={noop}
        />,
      );
      expect(countFiveSecIntervals()).toBe(1);
      expect(container.querySelector('[data-approval-pending="true"]')).toBeTruthy();

      const clearCountBeforeExpiry = clearIntervalSpy.mock.calls.length;

      // Advance 15s -> crosses 12s expiry, transitions to expired card, and tears down the 5s timer.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(container.querySelector('[data-approval-expired="true"]')).toBeTruthy();
      expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearCountBeforeExpiry);
      // No new 5s timer was created after expiry.
      expect(countFiveSecIntervals()).toBe(1);
    });
  });

  describe('ChatStream row memoization & >50 virtualization', () => {
    it('does not re-render unchanged historical dialogue rows when appending a new message or toggling unrelated props', () => {
      const copy = getCopy('zh-CN');
      const noop = vi.fn();
      const mdSpy = vi.spyOn(markdownModule, 'renderLiteraryMarkdown');

      const m1 = makeMessage('m1', '第一条消息', 'user');
      const m2 = makeMessage('m2', '第二条回复', 'ailora');
      const m3 = makeMessage('m3', '第三条消息', 'user');

      const { rerender } = render(
        <ChatStream
          threadId="thread_main"
          messages={[m1, m2, m3]}
          copy={copy}
          locale="zh-CN"
          timezone="UTC"
          chapterDate={NOW_ISO}
          onResolveChoice={noop}
          onApproveSlip={noop}
          onSelectThemeFromSlip={noop}
        />,
      );
      expect(mdSpy).toHaveBeenCalledTimes(3);
      mdSpy.mockClear();

      // Unrelated prop update (turnError appears): zero historical rows re-render.
      rerender(
        <ChatStream
          threadId="thread_main"
          messages={[m1, m2, m3]}
          turnError={{ code: 'model_timeout', retryable: true }}
          copy={copy}
          locale="zh-CN"
          timezone="UTC"
          chapterDate={NOW_ISO}
          onResolveChoice={noop}
          onApproveSlip={noop}
          onSelectThemeFromSlip={noop}
        />,
      );
      expect(mdSpy).toHaveBeenCalledTimes(0);

      // Appending a 4th message only renders the new 4th row (m1..m3 skipped by React.memo).
      const m4 = makeMessage('m4', '第四条回复', 'ailora');
      rerender(
        <ChatStream
          threadId="thread_main"
          messages={[m1, m2, m3, m4]}
          turnError={null}
          copy={copy}
          locale="zh-CN"
          timezone="UTC"
          chapterDate={NOW_ISO}
          onResolveChoice={noop}
          onApproveSlip={noop}
          onSelectThemeFromSlip={noop}
        />,
      );
      expect(mdSpy).toHaveBeenCalledTimes(1);
      expect(mdSpy).toHaveBeenCalledWith('第四条回复');
      mdSpy.mockClear();

      // Highlighting only m2 re-renders only m2 (1 row, not m1/m3/m4).
      rerender(
        <ChatStream
          threadId="thread_main"
          messages={[m1, m2, m3, m4]}
          highlightedMessageId="m2"
          copy={copy}
          locale="zh-CN"
          timezone="UTC"
          chapterDate={NOW_ISO}
          onResolveChoice={noop}
          onApproveSlip={noop}
          onSelectThemeFromSlip={noop}
        />,
      );
      expect(mdSpy).toHaveBeenCalledTimes(1);
      expect(mdSpy).toHaveBeenCalledWith('第二条回复');
    });

    it('activates virtualization at > 50 messages while keeping <= 50 plain and supporting scrollTarget', async () => {
      expect(CHAT_STREAM_VIRTUALIZE_THRESHOLD).toBe(50);

      // Provide a realistic viewport height so @tanstack/react-virtual windows rows in jsdom.
      const origClientHeight = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'clientHeight',
      );
      const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get() {
          return (this as HTMLElement).id === 'chatScroll' ? 600 : 100;
        },
      });
      HTMLElement.prototype.getBoundingClientRect = function getRect(): DOMRect {
        const isScroll = (this as HTMLElement).id === 'chatScroll';
        const height = isScroll ? 600 : 100;
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 720,
          bottom: height,
          width: 720,
          height,
          toJSON: () => ({}),
        } as DOMRect;
      };

      try {
        vi.useFakeTimers();
        const copy = getCopy('zh-CN');
        const noop = vi.fn();

        const fiftyMessages = Array.from({ length: 50 }, (_, i) =>
          makeMessage(`msg_${i}`, `消息内容 ${i}`, i % 2 === 0 ? 'user' : 'ailora'),
        );

        const { container, rerender } = render(
          <ChatStream
            threadId="thread_main"
            messages={fiftyMessages}
            copy={copy}
            locale="zh-CN"
            timezone="UTC"
            chapterDate={NOW_ISO}
            onResolveChoice={noop}
            onApproveSlip={noop}
            onSelectThemeFromSlip={noop}
          />,
        );
        // Exactly 50 messages stays in plain list mode.
        expect(container.querySelector('.chat-flow-list')).toBeTruthy();
        expect(container.querySelector('.chat-flow-virtual')).toBeNull();
        expect(container.querySelectorAll('.bubble-row').length).toBe(50);

        // 75 messages (> 50) activates virtualizer and renders only a windowed subset.
        const seventyFiveMessages = Array.from({ length: 75 }, (_, i) =>
          makeMessage(`msg_${i}`, `消息内容 ${i}`, i % 2 === 0 ? 'user' : 'ailora'),
        );
        const onHandled = vi.fn();
        rerender(
          <ChatStream
            threadId="thread_main"
            messages={seventyFiveMessages}
            copy={copy}
            locale="zh-CN"
            timezone="UTC"
            chapterDate={NOW_ISO}
            onResolveChoice={noop}
            onApproveSlip={noop}
            onSelectThemeFromSlip={noop}
          />,
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(container.querySelector('.chat-flow-virtual')).toBeTruthy();
        const renderedCount = container.querySelectorAll('.bubble-row').length;
        expect(renderedCount).toBeGreaterThan(0);
        expect(renderedCount).toBeLessThan(75);

        // Jumping to a specific target message (msg_5) resolves the target and invokes onScrollTargetHandled.
        rerender(
          <ChatStream
            threadId="thread_main"
            messages={seventyFiveMessages}
            scrollTarget={{ id: 'msg_5', seq: 1 }}
            onScrollTargetHandled={onHandled}
            copy={copy}
            locale="zh-CN"
            timezone="UTC"
            chapterDate={NOW_ISO}
            onResolveChoice={noop}
            onApproveSlip={noop}
            onSelectThemeFromSlip={noop}
          />,
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(400);
        });
        expect(onHandled).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[data-message-id="msg_5"]')).toBeTruthy();
      } finally {
        if (origClientHeight) {
          Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
        } else {
          delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
        }
        HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
      }
    });
  });

  describe('useWsSyncBridge thread filter & WS-connected polling elimination', () => {
    it('skips active-thread message refetch on off-thread message.created while refetching same-thread and unscoped events', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse(NOW_ISO));

      let capturedCallbacks: WsMuxCallbacks | null = null;
      vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(function (
        this: AiloraWsMultiplexer,
      ) {
        capturedCallbacks = (this as unknown as { callbacks: WsMuxCallbacks }).callbacks;
        capturedCallbacks.onStatus('connected');
      });
      vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);

      const queryClient = createAiloraQueryClient();
      const invalidator = createCoalescedInvalidator(queryClient);
      const invalidateSpy = vi.spyOn(invalidator, 'scheduleInvalidate');
      const loadMessagesForThread = vi.fn(async () => undefined);
      const stableCopy = getCopy('zh-CN');
      const stableNoop = vi.fn();
      const stableNoopAsync = vi.fn(async () => undefined);
      const sinceSeqRef = { current: 1 };
      let latestAlerts: Record<string, { threadId: string; excerpt: string }> = {};

      function Harness() {
        const wsMuxRef = useRef<AiloraWsMultiplexer | null>(null);
        const activeThreadIdRef = useRef('thread_main');
        const showDialoguePaneRef = useRef(true);
        const result = useWsSyncBridge({
          authStatus: 'paired',
          deskHydrated: true,
          copy: stableCopy,
          invalidator,
          sinceSeqRef,
          wsMuxRef,
          activeThreadIdRef,
          showDialoguePaneRef,
          hasActiveRun: false,
          isStreamingActiveThread: false,
          inspectingActiveRun: false,
          setActiveThreadId: stableNoop,
          setTurnErrorByThread: stableNoop,
          setLiveActivityByRunId: stableNoop,
          setPresence: stableNoop,
          setProgress: stableNoop,
          setUserState: stableNoop,
          setUiPrefs: stableNoop,
          setDisplayName: stableNoop,
          setAvatarConfig: stableNoop,
          setLiveVideoEnabled: stableNoop,
          setPresetId: stableNoop,
          onAuthRevoked: stableNoop,
          loadMessagesForThread,
          flushOutbox: stableNoopAsync,
          hydrateDeskData: stableNoopAsync,
          refreshMailbox: stableNoopAsync,
          refreshBrowserBridgeStatus: stableNoopAsync,
          showTransientNote: stableNoop,
        });
        latestAlerts = result.threadAlertsById;
        return null;
      }

      render(
        <QueryClientProvider client={queryClient}>
          <Harness />
        </QueryClientProvider>,
      );

      expect(capturedCallbacks).not.toBeNull();

      // 1. Off-thread background email/branch message.created MUST NOT reload active thread messages,
      //    but still invalidates sidebar threads + requests and records off-thread alert.
      act(() => {
        capturedCallbacks!.onEvent({
          seq: 2,
          event_type: 'message.created',
          entity_type: 'message',
          entity_id: 'msg_bg_email',
          payload: {
            thread_id: 'thr_mail_bg_1',
            role: 'ailora',
            content: { text: '已处理来自外部邮箱的来信' },
          },
          is_tombstone: false,
          created_at: NOW_ISO,
        } satisfies EventLogEntry);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(loadMessagesForThread).not.toHaveBeenCalled();
      expect(invalidateSpy).toHaveBeenCalledWith('threads', queryKeys.threads.list(true));
      expect(invalidateSpy).toHaveBeenCalledWith('requests', queryKeys.requests.list());
      expect(latestAlerts['thr_mail_bg_1']?.excerpt).toContain('已处理来自外部邮箱');

      // 2. Same-thread message.created DOES reload active thread messages.
      act(() => {
        capturedCallbacks!.onEvent({
          seq: 3,
          event_type: 'message.created',
          entity_type: 'message',
          entity_id: 'msg_active',
          payload: {
            thread_id: 'thread_main',
            role: 'ailora',
            content: { text: '当前对话回复' },
          },
          is_tombstone: false,
          created_at: NOW_ISO,
        } satisfies EventLogEntry);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(loadMessagesForThread).toHaveBeenCalledTimes(1);
      expect(loadMessagesForThread).toHaveBeenCalledWith('thread_main');

      // 3. Unscoped message.created (no thread_id) also reloads active thread messages defensively.
      act(() => {
        capturedCallbacks!.onEvent({
          seq: 4,
          event_type: 'message.created',
          entity_type: 'message',
          entity_id: 'msg_unscoped',
          payload: { role: 'user' },
          is_tombstone: false,
          created_at: NOW_ISO,
        } satisfies EventLogEntry);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(loadMessagesForThread).toHaveBeenCalledTimes(2);
      invalidator.cancelAll();
    });

    it('stops 2s HTTP polling when WS is connected, keeps >=20s quiet-socket safety net for active runs, and restores 2s polling on disconnect', async () => {
      expect(WS_DISCONNECTED_POLL_INTERVAL_MS).toBe(2_000);
      expect(WS_CONNECTED_QUIET_SAFETY_INTERVAL_MS).toBeGreaterThanOrEqual(20_000);
      expect(WS_CONNECTED_QUIET_THRESHOLD_MS).toBeGreaterThanOrEqual(20_000);

      vi.useFakeTimers();
      vi.setSystemTime(Date.parse(NOW_ISO));

      let capturedCallbacks: WsMuxCallbacks | null = null;
      vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(function (
        this: AiloraWsMultiplexer,
      ) {
        capturedCallbacks = (this as unknown as { callbacks: WsMuxCallbacks }).callbacks;
        capturedCallbacks.onStatus('connected');
      });
      vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);

      let syncEventCalls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.startsWith('/api/sync/events')) {
            syncEventCalls += 1;
            return jsonResponse({ items: [], next_seq: 10 + syncEventCalls });
          }
          return jsonResponse({});
        }),
      );

      const queryClient = createAiloraQueryClient();
      const invalidator = createCoalescedInvalidator(queryClient);
      const invalidateQueriesSpy = vi.spyOn(queryClient, 'invalidateQueries');
      const stableCopy = getCopy('zh-CN');
      const stableNoop = vi.fn();
      const stableNoopAsync = vi.fn(async () => undefined);
      const sinceSeqRef = { current: 10 };

      function Harness({ hasActiveRun }: { readonly hasActiveRun: boolean }) {
        const wsMuxRef = useRef<AiloraWsMultiplexer | null>(null);
        const activeThreadIdRef = useRef('thread_main');
        const showDialoguePaneRef = useRef(true);
        useWsSyncBridge({
          authStatus: 'paired',
          deskHydrated: true,
          copy: stableCopy,
          invalidator,
          sinceSeqRef,
          wsMuxRef,
          activeThreadIdRef,
          showDialoguePaneRef,
          hasActiveRun,
          isStreamingActiveThread: false,
          inspectingActiveRun: hasActiveRun,
          setActiveThreadId: stableNoop,
          setTurnErrorByThread: stableNoop,
          setLiveActivityByRunId: stableNoop,
          setPresence: stableNoop,
          setProgress: stableNoop,
          setUserState: stableNoop,
          setUiPrefs: stableNoop,
          setDisplayName: stableNoop,
          setAvatarConfig: stableNoop,
          setLiveVideoEnabled: stableNoop,
          setPresetId: stableNoop,
          onAuthRevoked: stableNoop,
          loadMessagesForThread: stableNoopAsync,
          flushOutbox: stableNoopAsync,
          hydrateDeskData: stableNoopAsync,
          refreshMailbox: stableNoopAsync,
          refreshBrowserBridgeStatus: stableNoopAsync,
          showTransientNote: stableNoop,
        });
        return null;
      }

      render(
        <QueryClientProvider client={queryClient}>
          <Harness hasActiveRun={true} />
        </QueryClientProvider>,
      );

      expect(capturedCallbacks).not.toBeNull();

      // 1. Connected with active run: advancing 18s (9x old 2s interval) triggers ZERO HTTP polls!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(18_000);
      });
      expect(syncEventCalls).toBe(0);
      expect(invalidateQueriesSpy).not.toHaveBeenCalled();

      // 2. Receiving a live WS frame resets the quiet timer -> passing 25s still sends ZERO HTTP polls!
      act(() => {
        capturedCallbacks!.onPresence('working');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(syncEventCalls).toBe(0);

      // 3. Going completely silent for >= 25s while connected + active run fires the safety net once.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WS_CONNECTED_QUIET_SAFETY_INTERVAL_MS);
      });
      expect(syncEventCalls).toBe(1);
      expect(invalidateQueriesSpy).toHaveBeenCalledWith({
        queryKey: queryKeys.runs.list(),
        exact: true,
        refetchType: 'active',
      });

      // 4. Disconnecting WS immediately restores the 2s degraded fallback poller.
      syncEventCalls = 0;
      act(() => {
        capturedCallbacks!.onStatus('reconnecting' as WsConnectionStatus);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(syncEventCalls).toBe(2);

      // 5. Reconnecting WS immediately stops the 2s poller again.
      syncEventCalls = 0;
      act(() => {
        capturedCallbacks!.onStatus('connected');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(syncEventCalls).toBe(0);

      invalidator.cancelAll();
    });
  });
});

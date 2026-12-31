import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useEffect, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  EventLogEntry,
  PresenceState,
  ProgressState,
  RunLiveActivity,
  TurnErrorState,
} from '@ailora/protocol';
import { ComposerDock } from '../components/ComposerDock.js';
import { InlineStreamFileCard } from '../components/chat/InlineStreamFileCard.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';
import { useChatTurnActions, useThreadMessages } from '../hooks/useChatTurnActions.js';
import { useWsSyncBridge } from '../hooks/useWsSyncBridge.js';
import { ailoraApi } from '../lib/api.js';
import { getCopy } from '../lib/i18n.js';
import type {
  CharacterAvatarConfig,
  MessageRecord,
  PresetAvatarId,
  UiPrefs,
  UserStateRecord,
} from '../lib/types.js';
import type { AiloraWsMultiplexer } from '../lib/ws-multiplexer.js';
import { createCoalescedInvalidator } from '../queries/index.js';
import { useStreamStore } from '../stores/stream-store.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

class FakeMobileWs {
  static instances: FakeMobileWs[] = [];
  readonly url: string;
  readonly sent: string[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: ((evt: { code: number; reason?: string }) => void) | null = null;
  onerror: ((evt: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeMobileWs.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: '' });
  }

  emitFrame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  FakeMobileWs.instances = [];
  useStreamStore.getState().resetAllStreams();
  window.localStorage.clear();
});

describe('ADR-0122 Workstream D: mobile transport, streaming composer, supersede & InlineStreamFileCard resilience', () => {
  it('omits misused keepalive:true on POST /api/threads/:id/messages (Deletion Ledger #6)', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () =>
        jsonResponse(
          {
            deduplicated: false,
            kind: 'direct_reply',
            userMessage: {
              id: 'msg_u1',
              thread_id: 'thread_main',
              role: 'user',
              content_json: JSON.stringify({ text: 'hello' }),
              client_mutation_id: 'mut_no_keepalive_1',
              run_id: null,
              unread: 0,
              created_at: '2026-12-31T00:00:00.000Z',
            },
          },
          201,
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await ailoraApi.postMessage('thread_main', {
      text: 'hello',
      client_mutation_id: 'mut_no_keepalive_1',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.method).toBe('POST');
    expect((init as RequestInit & { keepalive?: unknown })?.keepalive).toBeUndefined();
  });

  it('keeps Stop and Send/Interrupt coexisting (>=44px controls) when user types while streaming, and Stop-only when empty', () => {
    const copy = getCopy('zh-CN');
    const onSend = vi.fn();
    const onStop = vi.fn();

    function Harness({
      value,
      streaming,
    }: {
      readonly value: string;
      readonly streaming: boolean;
    }) {
      const composerRef = useRef<HTMLTextAreaElement | null>(null);
      const uploadRef = useRef<HTMLInputElement | null>(null);
      return (
        <AiloraMotionProvider intensity="off">
          <ComposerDock
            composerRef={composerRef}
            uploadInputRef={uploadRef}
            copy={copy}
            value={value}
            stagedRefs={[]}
            stagedAttachments={[]}
            transientNote={null}
            recording={false}
            voiceState="idle"
            streaming={streaming}
            onChangeText={vi.fn()}
            onTypingChange={vi.fn()}
            onRemoveRef={vi.fn()}
            onUpdateSnippetRef={vi.fn()}
            onAddSnippetRef={vi.fn()}
            onClearReplyQuote={vi.fn()}
            onStageFiles={vi.fn()}
            onRemoveAttachment={vi.fn()}
            onToggleVoice={vi.fn()}
            onSend={onSend}
            onStop={onStop}
            onKeyDown={vi.fn()}
          />
        </AiloraMotionProvider>
      );
    }

    // Empty while streaming: discreet secondary Stop visible (>=44px icon-btn), Send hidden until typed
    const view = render(<Harness value="" streaming={true} />);
    const soloStop = screen.getByRole('button', { name: copy.composerStop });
    expect(soloStop.getAttribute('data-streaming-stop')).toBe('true');
    expect(soloStop.className).toContain('icon-btn');
    expect(soloStop.className).toContain('composer-stop-btn');
    expect(soloStop.className).not.toContain('icon-btn-seal');
    expect(screen.queryByRole('button', { name: copy.composerSend })).toBeNull();

    // Non-empty text while streaming: textarea stays enabled, BOTH discreet Stop and primary Send/Queue visible
    view.rerender(<Harness value="请直接给三条结论" streaming={true} />);
    const textarea = view.container.querySelector('#ailoraComposer') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
    const stopBtn = screen.getByRole('button', { name: copy.composerStop });
    const sendBtn = screen.getByRole('button', { name: copy.composerSend });
    expect(stopBtn.getAttribute('data-streaming-stop')).toBe('true');
    expect(stopBtn.className).toContain('icon-btn');
    expect(stopBtn.className).toContain('composer-stop-btn');
    expect(sendBtn.getAttribute('data-streaming-queue')).toBe('true');
    expect(sendBtn.getAttribute('data-streaming-interrupt')).toBeNull();
    expect(sendBtn.className).toContain('icon-btn');
    expect(sendBtn.className).toContain('composer-send-btn');

    fireEvent.click(sendBtn);
    expect(onSend).toHaveBeenCalledTimes(1);
    fireEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('constrains long unspaced filenames in InlineStreamFileCard across video, audio, doc, and file pill variants without horizontal overflow', () => {
    const longVideoName = '20261231_douyin_very_long_unspaced_recording_final_export_v2_1080p.mp4';
    const longAudioName = '20261231_podcast_unspaced_interview_recording_master_export_48khz.mp3';
    const longDocName = '20261231_unspaced_architecture_research_summary_final_version_v9.md';
    const longArchiveName = '20261231_unspaced_deliverables_bundle_export_archive_final_v3.zip';

    const view = render(
      <div className="w-[320px] max-w-full min-w-0 overflow-hidden">
        <InlineStreamFileCard
          title={longVideoName}
          mimeType="video/mp4"
          libraryItemId="lib_vid_1"
          locale="zh-CN"
          onOpenAttachment={vi.fn()}
          onOpenImageLightbox={vi.fn()}
        />
        <InlineStreamFileCard
          title={longAudioName}
          mimeType="audio/mpeg"
          libraryItemId="lib_aud_1"
          locale="zh-CN"
          onOpenAttachment={vi.fn()}
          onOpenImageLightbox={vi.fn()}
        />
        <InlineStreamFileCard
          title={longDocName}
          mimeType="text/markdown"
          libraryItemId="lib_doc_1"
          summary="VeryLongUnspacedSummaryTokenWithoutSpacesForOverflowTesting1234567890"
          locale="zh-CN"
          onOpenAttachment={vi.fn()}
          onOpenImageLightbox={vi.fn()}
        />
        <InlineStreamFileCard
          title={longArchiveName}
          mimeType="application/zip"
          libraryItemId="lib_zip_1"
          locale="zh-CN"
          onOpenAttachment={vi.fn()}
          onOpenImageLightbox={vi.fn()}
        />
      </div>,
    );

    const videoFigure = view.container.querySelector('figure.content-block-figure') as HTMLElement;
    expect(videoFigure.className).toContain('min-w-0');
    expect(videoFigure.className).toContain('overflow-hidden');
    const videoTitle = screen.getByText(longVideoName);
    expect(videoTitle.className).toContain('truncate');
    expect(videoTitle.className).toContain('min-w-0');
    expect(videoTitle.getAttribute('title')).toBe(longVideoName);

    const audioCard = view.container.querySelector('.content-block-card') as HTMLElement;
    expect(audioCard.className).toContain('min-w-0');
    expect(audioCard.className).toContain('overflow-hidden');
    const audioTitle = screen.getByText(longAudioName);
    expect(audioTitle.className).toContain('truncate');
    expect(audioTitle.className).toContain('min-w-0');

    const docCard = view.container.querySelector('.deliverable-doc-card') as HTMLElement;
    expect(docCard).toBeTruthy();
    const docName = view.container.querySelector('.deliverable-doc-name') as HTMLElement;
    expect(docName.textContent).toBe(longDocName);
    expect(docName.getAttribute('title')).toBe(longDocName);

    const filePillTitle = screen.getByText(longArchiveName);
    expect(filePillTitle.className).toContain('truncate');
    expect(filePillTitle.className).toContain('min-w-0');
    expect(filePillTitle.getAttribute('title')).toBe(longArchiveName);

    // Verify CSS containment rules in desk-controls.css and desk-shell.css
    const controlsCss = readFileSync(
      resolve(process.cwd(), 'src/styles/desk-controls.css'),
      'utf8',
    );
    const shellCss = readFileSync(resolve(process.cwd(), 'src/styles/desk-shell.css'), 'utf8');
    expect(controlsCss).toMatch(
      /\.content-block-figure\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s,
    );
    expect(controlsCss).toMatch(
      /\.content-block-card\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s,
    );
    expect(controlsCss).toMatch(
      /\.content-block-file-pill\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s,
    );
    expect(shellCss).toMatch(/\.delivery-group-grid\s*\{[^}]*align-items:\s*start;/s);
    expect(shellCss).toMatch(/\.delivery-group-grid\s*>\s*\*\s*\{[^}]*flex-direction:\s*column;/s);
    expect(shellCss).toMatch(
      /\.deliverable-doc-card\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*min\(420px,\s*100%\);/s,
    );
    expect(shellCss).toMatch(/\.deliverable-doc-title\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
    expect(shellCss).toMatch(
      /\.deliverable-doc-foot\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s,
    );
  });

  it('retains both optimistic user bubbles during lawful concurrent supersede and surfaces retryable turn_response_invalid cleanly', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const persisted: MessageRecord[] = [];
    let releaseFirstPost!: (res: Response) => void;
    let postCall = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.startsWith('/api/threads/thread_main/messages') && method === 'GET') {
        return jsonResponse({ items: [...persisted], next_cursor: null, active_stream: null });
      }
      if (url === '/api/threads/thread_main/messages' && method === 'POST') {
        postCall += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          text: string;
          client_mutation_id: string;
        };
        const userRow: MessageRecord = {
          id: `msg_srv_${postCall}`,
          thread_id: 'thread_main',
          role: 'user',
          content_json: JSON.stringify({ text: body.text }),
          client_mutation_id: body.client_mutation_id,
          run_id: null,
          unread: 0,
          created_at: new Date().toISOString(),
        };
        persisted.push(userRow);
        if (postCall === 1) {
          return await new Promise<Response>((resolve) => {
            releaseFirstPost = resolve;
          });
        }
        if (postCall === 2) {
          const replyRow: MessageRecord = {
            id: 'msg_srv_reply_2',
            thread_id: 'thread_main',
            role: 'ailora',
            content_json: JSON.stringify({ text: '收到两条消息，已为你整理。' }),
            client_mutation_id: null,
            run_id: null,
            unread: 0,
            created_at: new Date().toISOString(),
          };
          persisted.push(replyRow);
          return jsonResponse(
            {
              deduplicated: false,
              kind: 'direct_reply',
              userMessage: userRow,
              replyMessage: replyRow,
              streamId: 'str_2',
            },
            201,
          );
        }
        return jsonResponse(
          {
            deduplicated: false,
            kind: 'turn_error',
            userMessage: userRow,
            streamId: 'str_3',
            error: { code: 'turn_response_invalid', retryable: true },
          },
          201,
        );
      }
      return jsonResponse({ items: [] });
    });
    vi.stubGlobal('fetch', fetchMock);

    const transientNotes: string[] = [];
    let submitFn!: (text: string) => Promise<void>;

    function TurnHarness() {
      const [, setPresence] = useState<PresenceState>('idle');
      const threadMsgs = useThreadMessages(setPresence);
      const invalidator = useRef(createCoalescedInvalidator(queryClient)).current;
      const composerIslandRef = useRef(null);
      const composerDraftRef = useRef({ text: '', attachments: [], refs: [], quote: null });
      const actions = useChatTurnActions({
        authStatus: 'paired',
        deskHydrated: true,
        copy: getCopy('zh-CN'),
        locale: 'zh-CN',
        threads: [],
        runs: [],
        requests: [],
        workspaceView: 'dialogue',
        splitDocked: false,
        invalidator,
        ...threadMsgs,
        setPresence,
        setWorkspaceView: vi.fn(),
        setSplitDocked: vi.fn(),
        setCompanionPanelOpen: vi.fn(),
        setCompanionTab: vi.fn(),
        setActiveBoardId: vi.fn(),
        setSelectedLibraryItemId: vi.fn(),
        setReceiptMessageId: vi.fn(),
        composerIslandRef,
        composerDraftRef,
        runComposerOp: vi.fn(),
        seedComposerIdempotent: vi.fn(),
        handleSelectThread: vi.fn(),
        openInspectRun: vi.fn(),
        handlePauseRun: vi.fn(async () => undefined),
        handleResumeRun: vi.fn(async () => undefined),
        handleSteerRun: vi.fn(async () => undefined),
        refreshOpenDetailSurfaces: vi.fn(async () => undefined),
        getActiveRequestId: () => null,
        switchOpenRequestIfMatching: vi.fn(),
        handleSelectTheme: vi.fn(),
        handleBrowserSessionAction: vi.fn(async () => undefined),
        refreshMailbox: vi.fn(async () => undefined),
        handleRefreshHostAgents: vi.fn(async () => undefined),
        showTransientNote: (text) => transientNotes.push(text),
        clearTransientNote: vi.fn(),
      });

      submitFn = (text: string) =>
        actions.handleSubmitComposerDraft(
          { text, attachments: [], refs: [], quote: null },
          {
            isComposerEmpty: () => true,
            clearDraft: vi.fn(),
            clearTextOnly: vi.fn(),
            restoreDraft: vi.fn(),
            restoreTextOnly: vi.fn(),
            focus: vi.fn(),
          },
        );

      const err = threadMsgs.turnErrorByThread['thread_main'];
      return (
        <div>
          <ul data-testid="msg-list">
            {threadMsgs.messages.map((m) => (
              <li key={m.id}>{(JSON.parse(m.content_json) as { text?: string }).text}</li>
            ))}
          </ul>
          {err ? (
            <div
              data-testid="turn-err"
              data-code={err.code}
              data-retryable={String(err.retryable)}
            />
          ) : null}
        </div>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <TurnHarness />
      </QueryClientProvider>,
    );

    // Fire Turn 1 (stays in flight), then immediately fire Turn 2 to supersede Turn 1.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = submitFn('第一条并发消息');
    });
    await waitFor(() => expect(screen.getByText('第一条并发消息')).toBeTruthy());

    act(() => {
      p2 = submitFn('第二条追问消息');
    });
    await waitFor(() => expect(screen.getByText('第二条追问消息')).toBeTruthy());

    // Turn 1 settles as lawfully superseded while Turn 2 completes cleanly.
    releaseFirstPost(
      jsonResponse(
        {
          deduplicated: false,
          kind: 'direct_reply',
          userMessage: persisted[0],
          streamId: 'str_1',
          superseded: true,
        },
        201,
      ),
    );
    await act(async () => {
      await Promise.all([p1, p2]);
    });

    // Both user bubbles + Turn 2's reply stay visible; zero error toast emitted.
    expect(screen.getByText('第一条并发消息')).toBeTruthy();
    expect(screen.getByText('第二条追问消息')).toBeTruthy();
    expect(screen.getByText('收到两条消息，已为你整理。')).toBeTruthy();
    expect(transientNotes).toEqual([]);

    // Turn 3 returns honest retryable turn_response_invalid: user bubble stays + error banner shown.
    await act(async () => {
      await submitFn('触发异常回复的消息');
    });
    expect(screen.getByText('触发异常回复的消息')).toBeTruthy();
    const errEl = await screen.findByTestId('turn-err');
    expect(errEl.getAttribute('data-code')).toBe('turn_response_invalid');
    expect(errEl.getAttribute('data-retryable')).toBe('true');
  });

  it('triggers WS liveness probe, incremental event catch-up, and active-thread reload on visibilitychange, pageshow, and online', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let syncCallCount = 0;
    const missedEvt: EventLogEntry = {
      seq: 5,
      event_type: 'message.created',
      entity_type: 'message',
      entity_id: 'msg_bg_1',
      payload: {
        message_id: 'msg_bg_1',
        thread_id: 'thread_main',
        role: 'ailora',
        content: { text: '锁屏期间完成的回复' },
      },
      is_tombstone: false,
      created_at: new Date().toISOString(),
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/ws-ticket') {
        return jsonResponse({ ticket: `ticket-resume-${FakeMobileWs.instances.length + 1}` });
      }
      if (url.startsWith('/api/sync/events?since_seq=')) {
        syncCallCount += 1;
        return jsonResponse({
          items: syncCallCount === 1 ? [missedEvt] : [],
          next_seq: 5,
        });
      }
      return jsonResponse({ items: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', FakeMobileWs);
    vi.stubGlobal('SharedWorker', undefined);

    const loadMessages = vi.fn(async () => undefined);
    const flushOutbox = vi.fn(async () => undefined);
    const onAuthRevoked = vi.fn();
    const hydrateDeskData = vi.fn(async () => undefined);
    const refreshMailbox = vi.fn(async () => undefined);
    const refreshBrowserBridgeStatus = vi.fn(async () => undefined);
    const showTransientNote = vi.fn();
    const copy = getCopy('zh-CN');

    function BridgeHarness() {
      const invalidator = useRef(createCoalescedInvalidator(queryClient)).current;
      const sinceSeqRef = useRef(4);
      const wsMuxRef = useRef<AiloraWsMultiplexer | null>(null);
      const activeThreadIdRef = useRef('thread_main');
      const showDialoguePaneRef = useRef(true);
      const [, setActiveThreadId] = useState('thread_main');
      const [, setTurnErrorByThread] = useState<Record<string, TurnErrorState>>({});
      const [, setLiveActivityByRunId] = useState<Record<string, RunLiveActivity>>({});
      const [, setPresence] = useState<PresenceState>('idle');
      const [, setProgress] = useState<ProgressState>('idle');
      const [, setUserState] = useState<UserStateRecord>({
        timezone: 'Asia/Shanghai',
        locale: 'zh-CN',
        memory_paused: 0,
      });
      const [, setUiPrefs] = useState<UiPrefs>({
        font_scale: 'comfortable',
        motion_intensity: 'full',
        quiet_hours_enabled: false,
        quiet_hours_start: '23:00',
        quiet_hours_end: '08:00',
        proactive_reminders_enabled: true,
        max_proactive_per_day: 3,
        heartbeat_enabled: true,
        heartbeat_checks_per_day: 3,
        auto_approve_personality_edits: true,
        show_receipt_entry: false,
      });
      const [, setDisplayName] = useState('Ailora');
      const [, setAvatarConfig] = useState<CharacterAvatarConfig | undefined>(undefined);
      const [, setLiveVideoEnabled] = useState(false);
      const [, setPresetId] = useState<PresetAvatarId>('companion');

      const res = useWsSyncBridge({
        authStatus: 'paired',
        deskHydrated: true,
        copy,
        invalidator,
        sinceSeqRef,
        wsMuxRef,
        activeThreadIdRef,
        showDialoguePaneRef,
        hasActiveRun: false,
        isStreamingActiveThread: false,
        inspectingActiveRun: false,
        setActiveThreadId,
        setTurnErrorByThread,
        setLiveActivityByRunId,
        setPresence,
        setProgress,
        setUserState,
        setUiPrefs,
        setDisplayName,
        setAvatarConfig,
        setLiveVideoEnabled,
        setPresetId,
        onAuthRevoked,
        loadMessagesForThread: loadMessages,
        flushOutbox,
        hydrateDeskData,
        refreshMailbox,
        refreshBrowserBridgeStatus,
        showTransientNote,
      });

      useEffect(() => {
        return () => invalidator.cancelAll();
      }, [invalidator]);

      return <div data-testid="ws-st">{res.wsStatus}</div>;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <BridgeHarness />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(FakeMobileWs.instances.length).toBe(1));
    const ws1 = FakeMobileWs.instances[0]!;
    act(() => {
      ws1.onopen?.();
    });
    await waitFor(() => expect(screen.getByTestId('ws-st').textContent).toBe('connected'));

    // 1. Mobile tab resumes to foreground (visibilitychange -> visible)
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(syncCallCount).toBeGreaterThanOrEqual(1));
    expect(ws1.sent.some((raw) => JSON.parse(raw).type === 'ping')).toBe(true);
    expect(loadMessages).toHaveBeenCalledWith('thread_main');
    expect(flushOutbox).toHaveBeenCalled();

    // 2. BFCache / PWA restore (`pageshow` after throttle window) triggers catch-up again
    await new Promise((resolve) => setTimeout(resolve, 350));
    const syncBeforePageShow = syncCallCount;
    act(() => {
      window.dispatchEvent(new Event('pageshow'));
    });
    await waitFor(() => expect(syncCallCount).toBeGreaterThan(syncBeforePageShow));

    // 3. Network reconnects (`online` event) -> forces fresh WS connection immediately
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(FakeMobileWs.instances.length).toBeGreaterThanOrEqual(2));

    // 4. ADR-0123 WS frames: inbox.updated, subagent.status (with lane & error_summary), subagent.message
    const ws2 = FakeMobileWs.instances[1]!;
    act(() => {
      ws2.onopen?.();
      ws2.emitFrame({
        kind: 'inbox.updated',
        thread_id: 'thread_main',
        inbox_item_id: 'inb_1',
        inbox_kind: 'user_message',
        status: 'pending',
        pending_count: 2,
        updated_at: '2026-12-31T10:00:00.000Z',
      });
      ws2.emitFrame({
        kind: 'subagent.status',
        thread_id: 'thread_main',
        run_id: 'run_sub_1',
        subagent_name: 'research-bot',
        template: 'research',
        lane: 'cron',
        status: 'failed',
        active_count: 0,
        error_summary: 'Rate limit hit',
        updated_at: '2026-12-31T10:00:01.000Z',
      });
      ws2.emitFrame({
        kind: 'subagent.message',
        thread_id: 'thread_main',
        run_id: 'run_sub_1',
        message_id: 'amsg_1',
        subagent_name: 'research-bot',
        from_role: 'subagent',
        to_role: 'main',
        message_kind: 'error',
        summary_preview: 'Rate limit hit',
        created_at: '2026-12-31T10:00:01.000Z',
      });
    });
  });

  it('handles HTTP 202 Accepted and 200 dedupe cleanly for rapid consecutive messages without clearing active stream text', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const persisted: MessageRecord[] = [];
    let callNum = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.startsWith('/api/threads/thread_main/messages') && method === 'GET') {
        return jsonResponse({
          items: [...persisted],
          next_cursor: null,
          active_stream: {
            stream_id: 'str_live_async',
            text: '正在为你整理第一段…',
            started_at: '2026-12-31T10:00:00.000Z',
          },
        });
      }
      if (url === '/api/threads/thread_main/messages' && method === 'POST') {
        callNum += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          text: string;
          client_mutation_id: string;
        };
        const msgId = `msg_202_${callNum}`;
        persisted.push({
          id: msgId,
          thread_id: 'thread_main',
          role: 'user',
          content_json: JSON.stringify({ text: body.text }),
          client_mutation_id: body.client_mutation_id,
          run_id: null,
          unread: 0,
          created_at: '2026-12-31T10:00:01.000Z',
        });
        return jsonResponse(
          {
            accepted: true,
            deduplicated: false,
            thread_id: 'thread_main',
            message_id: msgId,
            inbox_item_id: `inb_202_${callNum}`,
            inbox_status: 'pending',
            queued_ahead: callNum - 1,
            active_turn: true,
            created_at: '2026-12-31T10:00:01.000Z',
          },
          202,
        );
      }
      return jsonResponse({ items: [] });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Pre-seed live stream text on thread_main to prove 202 follow-ups NEVER clear active stream!
    useStreamStore.getState().setThreadStream('thread_main', '正在为你整理第一段…');

    let submitFn!: (text: string) => Promise<void>;
    function Async202Harness() {
      const [, setPresence] = useState<PresenceState>('working');
      const threadMsgs = useThreadMessages(setPresence);
      const invalidator = useRef(createCoalescedInvalidator(queryClient)).current;
      const composerIslandRef = useRef(null);
      const composerDraftRef = useRef({ text: '', attachments: [], refs: [], quote: null });
      const actions = useChatTurnActions({
        authStatus: 'paired',
        deskHydrated: true,
        copy: getCopy('zh-CN'),
        locale: 'zh-CN',
        threads: [],
        runs: [],
        requests: [],
        workspaceView: 'dialogue',
        splitDocked: false,
        invalidator,
        ...threadMsgs,
        setPresence,
        setWorkspaceView: vi.fn(),
        setSplitDocked: vi.fn(),
        setCompanionPanelOpen: vi.fn(),
        setCompanionTab: vi.fn(),
        setActiveBoardId: vi.fn(),
        setSelectedLibraryItemId: vi.fn(),
        setReceiptMessageId: vi.fn(),
        composerIslandRef,
        composerDraftRef,
        runComposerOp: vi.fn(),
        seedComposerIdempotent: vi.fn(),
        handleSelectThread: vi.fn(),
        openInspectRun: vi.fn(),
        handlePauseRun: vi.fn(async () => undefined),
        handleResumeRun: vi.fn(async () => undefined),
        handleSteerRun: vi.fn(async () => undefined),
        refreshOpenDetailSurfaces: vi.fn(async () => undefined),
        getActiveRequestId: () => null,
        switchOpenRequestIfMatching: vi.fn(),
        handleSelectTheme: vi.fn(),
        handleBrowserSessionAction: vi.fn(async () => undefined),
        refreshMailbox: vi.fn(async () => undefined),
        handleRefreshHostAgents: vi.fn(async () => undefined),
        showTransientNote: vi.fn(),
        clearTransientNote: vi.fn(),
      });

      submitFn = (text: string) =>
        actions.handleSubmitComposerDraft(
          { text, attachments: [], refs: [], quote: null },
          {
            isComposerEmpty: () => true,
            clearDraft: vi.fn(),
            clearTextOnly: vi.fn(),
            restoreDraft: vi.fn(),
            restoreTextOnly: vi.fn(),
            focus: vi.fn(),
          },
        );

      return (
        <ul>
          {threadMsgs.messages.map((m) => (
            <li key={m.id} data-id={m.id}>
              {(JSON.parse(m.content_json) as { text?: string }).text}
            </li>
          ))}
        </ul>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <Async202Harness />
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.all([submitFn('急事补充一'), submitFn('急事补充二')]);
    });

    expect(screen.getAllByText('急事补充一')).toHaveLength(1);
    expect(screen.getAllByText('急事补充二')).toHaveLength(1);
    // Active stream text MUST still be preserved after 202 Accepted responses!
    expect(useStreamStore.getState().byThread['thread_main']).toBe('正在为你整理第一段…');
  });
});

import { StrictMode, memo, useCallback, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ComposerIsland,
  EMPTY_COMPOSER_DRAFT,
  type ComposerDraft,
  type ComposerHandle,
} from '../components/composer/ComposerIsland.js';
import { isSafeHttpOrRelativeUrl } from '../components/chat/stream-parsing.js';
import { applyAnchoredDraftSegment } from '../hooks/useVoiceDictation.js';
import { ailoraApi } from '../lib/api.js';
import { getCopy } from '../lib/i18n.js';
import type { LibraryItemRecord } from '../lib/types.js';

describe('ADR-0094 ComposerIsland zero-lag render isolation & anchored voice dictation', () => {
  afterEach(() => {
    cleanup();
  });

  it('triggers 0 ChatStream re-renders across 20 rapid keystrokes and 20 rapid interim ASR updates', () => {
    const copy = getCopy('zh-CN');
    let chatStreamRenders = 0;
    let parentRenders = 0;
    const onSubmitDraft = vi.fn(async () => undefined);
    const onNotifyError = vi.fn();

    const SpyChatStream = memo(function SpyChatStream({
      messageCount,
    }: {
      readonly messageCount: number;
    }) {
      chatStreamRenders += 1;
      return <div data-testid="spy-chat-stream">messages:{messageCount}</div>;
    });

    const handleRef = { current: null as ComposerHandle | null };
    const draftSnapshotRef = { current: EMPTY_COMPOSER_DRAFT as ComposerDraft };

    function Harness() {
      parentRenders += 1;
      const [listening, setListening] = useState(false);
      const [showDialogue, setShowDialogue] = useState(true);
      const localDraftRef = useRef<ComposerDraft>(EMPTY_COMPOSER_DRAFT);
      const handleDraftSync = useCallback((h: ComposerHandle | null) => {
        handleRef.current = h;
        draftSnapshotRef.current = localDraftRef.current;
      }, []);
      return (
        <div>
          <span data-testid="listening-flag">{listening ? 'yes' : 'no'}</span>
          <button type="button" onClick={() => setShowDialogue((v) => !v)}>
            toggle-view
          </button>
          <SpyChatStream messageCount={42} />
          {showDialogue ? (
            <ComposerIsland
              ref={handleDraftSync}
              copy={copy}
              locale="zh-CN"
              transientNote={null}
              draftSnapshotRef={localDraftRef}
              onListeningChange={setListening}
              onNotifyError={onNotifyError}
              onSubmitDraft={onSubmitDraft}
            />
          ) : null}
        </div>
      );
    }

    render(<Harness />);
    expect(chatStreamRenders).toBe(1);
    const initialParentRenders = parentRenders;

    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    // 1. Fire 20 rapid keystrokes: ChatStream MUST render 0 additional times,
    //    and parent may re-render at most ONCE (for the single false->true listening toggle).
    let text = '';
    for (let i = 1; i <= 20; i += 1) {
      text += String.fromCharCode(96 + i);
      fireEvent.change(textarea, { target: { value: text } });
    }
    expect(textarea.value).toBe('abcdefghijklmnopqrst');
    expect(chatStreamRenders).toBe(1);
    expect(parentRenders - initialParentRenders).toBeLessThanOrEqual(1);

    // 2. Fire 20 rapid interim ASR dictation updates at 10-30Hz: 0 ChatStream re-renders, 0 parent re-renders!
    act(() => {
      handleRef.current?.clearDraft();
    });
    const parentRendersBeforeAsr = parentRenders;
    for (let i = 1; i <= 20; i += 1) {
      act(() => {
        handleRef.current?.applyDictationSegment(`正在说第${i}个字`, false);
      });
    }
    expect(textarea.value).toBe('正在说第20个字');
    expect(chatStreamRenders).toBe(1);
    expect(parentRenders).toBe(parentRendersBeforeAsr);

    // 3. Manual user edit immediately freezes automatic interim replacement!
    fireEvent.change(textarea, { target: { value: '用户手动改写了这句' } });
    act(() => {
      handleRef.current?.applyDictationSegment('不应该覆盖用户手动改写', false);
    });
    expect(textarea.value).toBe('用户手动改写了这句');
    expect(chatStreamRenders).toBe(1);

    // 4. Switching away from Dialogue and back preserves the half-typed draft with 0 lost characters.
    fireEvent.click(screen.getByRole('button', { name: 'toggle-view' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'toggle-view' }));
    const remountedTextarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(remountedTextarea.value).toBe('用户手动改写了这句');
  });

  it('splices anchored draft ranges accurately in the middle of existing text without disturbing surrounding words', () => {
    const step1 = applyAnchoredDraftSegment('开头结尾', { start: 2, end: 2 }, '中间');
    expect(step1.text).toBe('开头中间结尾');
    expect(step1.range).toEqual({ start: 2, end: 4 });

    const step2 = applyAnchoredDraftSegment(step1.text, step1.range, '更长的中间内容');
    expect(step2.text).toBe('开头更长的中间内容结尾');
    expect(step2.range).toEqual({ start: 2, end: 9 });

    // Latin/numeric separation adds a single space cleanly.
    const latin = applyAnchoredDraftSegment('hello', { start: 5, end: 5 }, 'world');
    expect(latin.text).toBe('hello world');
    expect(latin.range).toEqual({ start: 6, end: 11 });

    // Protocol-relative and backslash scheme-relative URLs must be rejected while safe relative & http(s) URLs pass.
    expect(isSafeHttpOrRelativeUrl('//evil.example/x.png')).toBeNull();
    expect(isSafeHttpOrRelativeUrl('/\\evil.example/x.png')).toBeNull();
    expect(isSafeHttpOrRelativeUrl('/api/library/item_1/raw')).toBe('/api/library/item_1/raw');
    expect(isSafeHttpOrRelativeUrl('https://example.com/a.png')).toBe('https://example.com/a.png');
  });

  it('preserves mid-text dictation under StrictMode, recovers after manual-edit freeze, isolates stale SpeechRecognition handlers, and survives unmount during failed sends/uploads', async () => {
    const copy = getCopy('zh-CN');
    const handleRef = { current: null as ComposerHandle | null };
    const sharedDraftRef = { current: EMPTY_COMPOSER_DRAFT as ComposerDraft };
    const onNotifyError = vi.fn();

    let rejectSend: ((err: Error) => void) | null = null;
    const onSubmitDraft = vi.fn(
      async (draft: ComposerDraft, actions: { clearDraft: () => void }) => {
        actions.clearDraft();
        await new Promise<void>((_, reject) => {
          rejectSend = reject;
        }).catch(() => {
          // Live-ref recovery pattern used by App.tsx after await when ComposerIsland may have unmounted.
          sharedDraftRef.current = draft;
          handleRef.current?.setDraft(draft);
        });
      },
    );

    const createdSockets: Array<{
      url: string;
      binaryType: string;
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((evt: { data: unknown }) => void) | null;
      onerror: (() => void) | null;
      onclose: (() => void) | null;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];

    class MockWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly url: string;
      binaryType = 'blob';
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((evt: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      constructor(url: string) {
        this.url = url;
        createdSockets.push(this);
      }
    }

    const prevWs = globalThis.WebSocket;
    const prevFetch = globalThis.fetch;
    const prevAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
    const prevMediaDevices = navigator.mediaDevices;
    const prevSecureCtxDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: true,
    });
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
    (globalThis as unknown as { fetch: unknown }).fetch = vi.fn(async (input: unknown) => {
      if (String(input).includes('/api/ws-ticket')) {
        return { ok: true, json: async () => ({ ticket: 'voice-tkt-1' }) };
      }
      return { ok: false, json: async () => ({}) };
    });
    class MockAudioContext {
      state = 'running';
      sampleRate = 16_000;
      destination = {};
      resume = vi.fn(async () => undefined);
      close = vi.fn(async () => {
        this.state = 'closed';
      });
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createGain = vi.fn(() => ({
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
      createScriptProcessor = vi.fn(() => ({
        onaudioprocess: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = MockAudioContext;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn() }],
        })),
      },
    });

    try {
      function StrictHarness() {
        const [showDialogue, setShowDialogue] = useState(true);
        const [mentionItems, setMentionItems] = useState<LibraryItemRecord[]>([]);
        const handleAttachmentStaged = useCallback(
          (entry: ComposerDraft['attachments'][number]) => {
            if (handleRef.current) {
              handleRef.current.appendAttachment(entry);
              return;
            }
            sharedDraftRef.current = {
              ...sharedDraftRef.current,
              attachments: [
                ...sharedDraftRef.current.attachments.filter(
                  (a) => a.library_item_id !== entry.library_item_id,
                ),
                entry,
              ],
            };
          },
          [],
        );
        return (
          <div>
            <button type="button" onClick={() => setShowDialogue((v) => !v)}>
              toggle-strict-view
            </button>
            {showDialogue ? (
              <ComposerIsland
                ref={(h) => {
                  handleRef.current = h;
                }}
                copy={copy}
                locale="zh-CN"
                transientNote={null}
                mentionItems={mentionItems}
                draftSnapshotRef={sharedDraftRef}
                onLibraryItemUploaded={(item) =>
                  setMentionItems((prev) => [item, ...prev.filter((x) => x.id !== item.id)])
                }
                onAttachmentStaged={handleAttachmentStaged}
                onNotifyError={onNotifyError}
                onSubmitDraft={onSubmitDraft}
              />
            ) : null}
          </div>
        );
      }

      render(
        <StrictMode>
          <StrictHarness />
        </StrictMode>,
      );

      const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

      // 1. StrictMode double-invoked updaters MUST NOT corrupt mid-text interim or final splicing.
      fireEvent.change(textarea, { target: { value: '开头结尾' } });
      textarea.setSelectionRange(2, 2);
      act(() => {
        handleRef.current?.applyDictationSegment('中间', false);
      });
      expect(textarea.value).toBe('开头中间结尾');
      act(() => {
        handleRef.current?.applyDictationSegment('完成', true);
      });
      expect(textarea.value).toBe('开头完成结尾');

      // 2. Manual-edit freeze ignores current utterance's remaining frames, then resets on isFinal
      //    so subsequent dictation utterances are NEVER deadlocked.
      act(() => {
        handleRef.current?.clearDraft();
      });
      act(() => {
        handleRef.current?.applyDictationSegment('第一句草稿', false);
      });
      fireEvent.change(textarea, { target: { value: '手动改完第一句。' } });
      act(() => {
        handleRef.current?.applyDictationSegment('被丢弃的最终帧', true);
      });
      expect(textarea.value).toBe('手动改完第一句。');
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      act(() => {
        handleRef.current?.applyDictationSegment('第二句正常追加', true);
      });
      expect(textarea.value).toBe('手动改完第一句。第二句正常追加');

      // 3. Stale /ws/voice socket handler from cancelled ws1 MUST NOT clobber restarted ws2.
      const voiceBtn = screen.getByRole('button', { name: copy.composerVoice });
      fireEvent.click(voiceBtn); // start ws1
      await waitFor(() => expect(createdSockets).toHaveLength(1));
      // Composer stays minimal during listening: no redundant visible cancel banner inside the pill.
      expect(screen.queryByRole('button', { name: /取消听写|Cancel dictation/ })).toBeNull();
      const ws1 = createdSockets[0]!;
      expect(ws1.url).toContain('ticket=voice-tkt-1');
      const savedWs1Close = ws1.onclose;
      fireEvent.keyDown(window, { key: 'Escape' }); // cancel ws1 via Escape
      expect(ws1.onclose).toBeNull();
      fireEvent.click(voiceBtn); // start ws2 immediately
      await waitFor(() => expect(createdSockets).toHaveLength(2));
      const ws2 = createdSockets[1]!;
      // Late onclose from ws1 MUST NOT wipe ws2's listening state.
      act(() => {
        savedWs1Close?.();
      });
      expect(voiceBtn.getAttribute('aria-pressed')).toBe('true');
      let ws2SessionId = '';
      act(() => {
        ws2.onopen?.();
        const startPayload = JSON.parse(String(ws2.send.mock.calls[0]?.[0] ?? '{}')) as {
          session_id: string;
        };
        ws2SessionId = startPayload.session_id;
        ws2.onmessage?.({
          data: JSON.stringify({
            kind: 'voice.final',
            session_id: ws2SessionId,
            utterance_id: 'u2',
            text: '新会话语音',
            polishing: false,
          }),
        });
      });
      expect(textarea.value).toContain('新会话语音');
      // Mismatched session_id frame MUST be ignored; matching session_id cleanly ends session.
      act(() => {
        ws2.onmessage?.({
          data: JSON.stringify({
            kind: 'voice.ended',
            session_id: 'wrong-session-id',
            reason: 'stopped',
          }),
        });
      });
      expect(voiceBtn.getAttribute('aria-pressed')).toBe('true');
      act(() => {
        ws2.onmessage?.({
          data: JSON.stringify({
            kind: 'voice.ended',
            session_id: ws2SessionId,
            reason: 'stopped',
          }),
        });
      });
      expect(voiceBtn.getAttribute('aria-pressed')).toBe('false');

      // Pressing Escape while focus is on the voice button (not textarea) cancels dictation cleanly.
      voiceBtn.focus();
      fireEvent.click(voiceBtn);
      expect(voiceBtn.getAttribute('aria-pressed')).toBe('true');
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(voiceBtn.getAttribute('aria-pressed')).toBe('false');

      // 4. Switching away during an in-flight failed send restores the draft cleanly on remount.
      act(() => {
        handleRef.current?.setDraft({
          text: '待发送草稿',
          attachments: [],
          refs: [],
          quote: { message_id: 'm1', role: 'ailora', excerpt: '引用内容' },
        });
      });
      fireEvent.keyDown(textarea, { key: 'Enter' });
      // clearDraft updated sharedDraftRef synchronously before unmount.
      expect(sharedDraftRef.current.text).toBe('');
      fireEvent.click(screen.getByRole('button', { name: 'toggle-strict-view' }));
      expect(screen.queryByRole('textbox')).toBeNull();

      await act(async () => {
        rejectSend?.(new Error('HTTP 500'));
        await Promise.resolve();
      });
      expect(sharedDraftRef.current.text).toBe('待发送草稿');
      expect(sharedDraftRef.current.quote?.message_id).toBe('m1');

      // 5. In-flight upload finishing after unmount -> remount (Instance B) preserves the staged
      //    attachment on both the newly mounted UI and draftSnapshotRef (even after mentionItems re-render).
      let resolveUpload: ((val: LibraryItemRecord) => void) | null = null;
      const uploadSpy = vi.spyOn(ailoraApi, 'uploadLibraryFile').mockImplementation(
        () =>
          new Promise<LibraryItemRecord>((resolve) => {
            resolveUpload = resolve;
          }),
      );
      try {
        fireEvent.click(screen.getByRole('button', { name: 'toggle-strict-view' }));
        const remounted = screen.getByRole('textbox') as HTMLTextAreaElement;
        expect(remounted.value).toBe('待发送草稿');
        const uploadPromise = handleRef.current?.stageFiles([
          new File(['hello'], 'notes.txt', { type: 'text/plain' }),
        ]);
        // Unmount Instance A, then remount fresh Instance B BEFORE upload completes!
        fireEvent.click(screen.getByRole('button', { name: 'toggle-strict-view' }));
        expect(screen.queryByRole('textbox')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'toggle-strict-view' }));
        expect(screen.getByRole('textbox')).toBeTruthy();

        await act(async () => {
          resolveUpload?.({
            id: 'lib_unmounted_1',
            title: 'notes.txt',
            mime_type: 'text/plain',
            artifact_kind: 'file',
            bytes: 5,
            source_run_id: null,
            created_at: new Date().toISOString(),
          });
          await uploadPromise;
        });
        expect(sharedDraftRef.current.attachments.map((a) => a.library_item_id)).toEqual([
          'lib_unmounted_1',
        ]);
        expect(handleRef.current?.getDraft().attachments.map((a) => a.library_item_id)).toEqual([
          'lib_unmounted_1',
        ]);
        expect(screen.getByText('notes.txt')).toBeTruthy();
      } finally {
        uploadSpy.mockRestore();
      }
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs;
      (globalThis as unknown as { fetch: unknown }).fetch = prevFetch;
      (window as unknown as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
      if (prevSecureCtxDesc) {
        Object.defineProperty(window, 'isSecureContext', prevSecureCtxDesc);
      } else {
        delete (window as unknown as { isSecureContext?: unknown }).isSecureContext;
      }
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: prevMediaDevices,
      });
    }
  });
});

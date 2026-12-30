import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { memo } from 'react';
import { getCopy } from '../lib/i18n.js';
import { renderLiteraryMarkdown } from '../lib/markdown.js';
import { useVisualViewport } from '../lib/use-visual-viewport.js';
import { useStreamStore } from '../stores/stream-store.js';
import { ChatStream } from '../components/ChatStream.js';
import { MobileBottomNav } from '../components/MobileBottomNav.js';
import { ErrorBoundary } from '../components/ErrorBoundary.js';
import { EditorialDocView } from '../components/EditorialDocView.js';
import { ComposerIsland } from '../components/composer/ComposerIsland.js';
import { ComposerDock } from '../components/ComposerDock.js';
import { TopCompanionBar } from '../components/TopCompanionBar.js';
import { CoolMode } from '../components/magicui/cool-mode.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';

const copy = getCopy('zh-CN');

afterEach(() => {
  cleanup();
  useStreamStore.getState().resetAllStreams();
  vi.restoreAllMocks();
});

describe('ADR-0114 Batch 3: Mobile-First PWA, Stream De-Storm & Safe Markdown', () => {
  it('isolates 20 streaming deltas inside useStreamStore with zero re-renders of parent/sibling shells', () => {
    let parentRenders = 0;
    const SiblingProbe = memo(function SiblingProbe() {
      parentRenders += 1;
      return <div data-testid="sibling-probe">steady</div>;
    });

    function Harness() {
      return (
        <AiloraMotionProvider intensity="off">
          <SiblingProbe />
          <ChatStream
            threadId="thread_main"
            messages={[
              {
                id: 'msg_1',
                thread_id: 'thread_main',
                role: 'user',
                content_json: JSON.stringify({ text: '你好' }),
                client_mutation_id: null,
                run_id: null,
                unread: 0,
                created_at: '2026-12-29T00:00:00.000Z',
              },
            ]}
            copy={copy}
            locale="zh-CN"
            timezone="Asia/Shanghai"
            chapterDate="2026-12-29"
            onResolveChoice={vi.fn()}
            onApproveSlip={vi.fn()}
            onSelectThemeFromSlip={vi.fn()}
          />
        </AiloraMotionProvider>
      );
    }

    render(<Harness />);
    expect(parentRenders).toBe(1);

    act(() => {
      for (let i = 1; i <= 20; i += 1) {
        useStreamStore.getState().appendThreadDelta('thread_main', `字${i} `);
      }
    });

    expect(parentRenders).toBe(1);
    expect(screen.getByText(/字1 .*字20/)).toBeTruthy();
  });

  it('renders pure-icon MobileBottomNav only on Compact viewports (<= 639px) with all 5 workspaces', () => {
    const onSelect = vi.fn();
    const originalMatchMedia = window.matchMedia;

    try {
      // Desktop viewport -> renders null.
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      }));
      const { container } = render(
        <AiloraMotionProvider intensity="off">
          <MobileBottomNav activeWorkspace="chat" copy={copy} onSelectWorkspace={onSelect} />
        </AiloraMotionProvider>,
      );
      expect(container.querySelector('.mobile-bottom-nav')).toBeNull();

      // Compact viewport -> renders 5 pure-icon workspace buttons with aria-label/title,
      // active aria-current, badge dots, and selection dispatch.
      cleanup();
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.replace(/\s+/g, '') === '(max-width:639px)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      }));
      const view = render(
        <AiloraMotionProvider intensity="off">
          <MobileBottomNav
            activeWorkspace="chat"
            copy={copy}
            unreadMailCount={2}
            watchBadgeCount={1}
            activeCloudBrowserCount={1}
            onSelectWorkspace={onSelect}
          />
        </AiloraMotionProvider>,
      );
      expect(view.container.querySelector('.mobile-bottom-nav-label')).toBeNull();
      const buttons = Array.from(
        view.container.querySelectorAll<HTMLButtonElement>('.mobile-bottom-nav-item'),
      );
      expect(buttons).toHaveLength(5);

      const expectedItems: ReadonlyArray<{
        id: string;
        label: string;
        hasBadge: boolean;
      }> = [
        { id: 'chat', label: copy.ribbonDialogue, hasBadge: false },
        { id: 'watch', label: copy.ribbonWatch, hasBadge: true },
        { id: 'collection', label: copy.ribbonCollection, hasBadge: false },
        { id: 'mailbox', label: copy.ribbonMailbox, hasBadge: true },
        { id: 'browser', label: copy.ribbonBrowser, hasBadge: true },
      ];
      for (const [index, expected] of expectedItems.entries()) {
        const btn = buttons[index]!;
        expect(btn.getAttribute('data-nav')).toBe(expected.id);
        expect(btn.textContent).toBe('');
        expect(btn.getAttribute('aria-label')).toBe(expected.label);
        expect(btn.getAttribute('title')).toBe(expected.label);
        expect(btn.getAttribute('aria-current')).toBe(expected.id === 'chat' ? 'page' : null);
        expect(btn.getAttribute('data-active')).toBe(expected.id === 'chat' ? 'true' : 'false');
        expect(btn.querySelector('.mobile-bottom-nav-dot') !== null).toBe(expected.hasBadge);
      }

      fireEvent.click(screen.getByRole('button', { name: copy.ribbonCollection }));
      expect(onSelect).toHaveBeenCalledWith('collection');
      fireEvent.click(screen.getByRole('button', { name: copy.ribbonMailbox }));
      expect(onSelect).toHaveBeenCalledWith('mailbox');

      // Zero badge counts omit dots and active workspace updates aria-current cleanly.
      view.rerender(
        <AiloraMotionProvider intensity="off">
          <MobileBottomNav
            activeWorkspace="collection"
            copy={copy}
            unreadMailCount={0}
            watchBadgeCount={0}
            activeCloudBrowserCount={0}
            onSelectWorkspace={onSelect}
          />
        </AiloraMotionProvider>,
      );
      expect(view.container.querySelector('.mobile-bottom-nav-dot')).toBeNull();
      expect(
        view.container
          .querySelector('.mobile-bottom-nav-item[data-nav="collection"]')
          ?.getAttribute('aria-current'),
      ).toBe('page');

      // Hidden prop suppresses bar cleanly (e.g. when dialog or ribbon is open).
      view.rerender(
        <AiloraMotionProvider intensity="off">
          <MobileBottomNav activeWorkspace="chat" copy={copy} hidden onSelectWorkspace={onSelect} />
        </AiloraMotionProvider>,
      );
      expect(view.container.querySelector('.mobile-bottom-nav')).toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('catches uncaught render exceptions in ErrorBoundary without leaking raw stack traces', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    function CrashComponent(): never {
      throw new Error('SyntheticSecretTokenCrash at /internal/secret.ts:99');
    }
    render(
      <ErrorBoundary>
        <CrashComponent />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText(/SyntheticSecretTokenCrash/)).toBeNull();
    expect(screen.getByRole('button')).toBeTruthy();
    consoleSpy.mockRestore();
  });

  it('renders GFM tables, CJK bare URLs, blocks live <img> & XSS, and preserves HTML comments inside fenced code blocks', () => {
    const md = [
      '| 项目 | 分数 |',
      '| :--- | ---: |',
      '| Ailora | ~~90~~ **99** |',
      '',
      '参考https://example.com/guide，以及 [恶意](javascript:alert(1)) 和 ![探测](http://127.0.0.1:8080/api/settings) 与 <script>alert(2)</script><img src=x onerror=alert(3)>',
      '',
      '```html',
      '<!-- keep-code-comment -->',
      '<div>ok</div>',
      '```',
    ].join('\n');

    const { container } = render(<div>{renderLiteraryMarkdown(md)}</div>);
    expect(container.querySelector('table')).toBeTruthy();
    expect(container.querySelector('del')?.textContent).toBe('90');
    const links = Array.from(container.querySelectorAll('a'));
    expect(links.some((a) => a.getAttribute('href') === 'https://example.com/guide')).toBe(true);
    expect(links.some((a) => (a.getAttribute('href') ?? '').includes('javascript:'))).toBe(false);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('pre code')?.textContent).toContain(
      '<!-- keep-code-comment -->',
    );
  });

  it('detects virtual keyboard opening under Android portrait resizes-content (innerHeight < innerWidth) and iOS Safari without double-subtracting kbInset', () => {
    const resizeHandlers: Array<() => void> = [];
    const fakeVv = {
      height: 740,
      offsetTop: 0,
      addEventListener: (name: string, fn: () => void) => {
        if (name === 'resize') resizeHandlers.push(fn);
      },
      removeEventListener: vi.fn(),
    };
    const origInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    const origVv = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 412,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 740,
    });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: fakeVv });

    function VvHarness() {
      useVisualViewport();
      return <textarea data-testid="vv-input" />;
    }

    try {
      render(<VvHarness />);
      expect(document.documentElement.dataset.keyboardOpen).toBe('false');

      // Android portrait phone (412x740 -> 412x390 where innerHeight < innerWidth!).
      const input = screen.getByTestId('vv-input');
      input.focus();
      Object.defineProperty(window, 'innerHeight', {
        configurable: true,
        writable: true,
        value: 390,
      });
      fakeVv.height = 390;
      act(() => {
        for (const fn of resizeHandlers) fn();
      });
      expect(document.documentElement.dataset.keyboardOpen).toBe('true');
      expect(document.documentElement.style.getPropertyValue('--ailora-vvh')).toBe('390px');

      // iOS Safari (layoutHeight stays 852, visualViewport shrinks to 516 -> kbInset = 336).
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: 390,
      });
      Object.defineProperty(window, 'innerHeight', {
        configurable: true,
        writable: true,
        value: 852,
      });
      fakeVv.height = 516;
      act(() => {
        for (const fn of resizeHandlers) fn();
      });
      expect(document.documentElement.dataset.keyboardOpen).toBe('true');
      expect(document.documentElement.style.getPropertyValue('--ailora-vvh')).toBe('516px');
      expect(document.documentElement.style.getPropertyValue('--ailora-kb-inset')).toBe('336px');

      // Ensure desk-shell.css never double-subtracts --ailora-kb-inset on .composer-dock while .desk-stage uses --ailora-vvh.
      const shellCss = readFileSync(resolve(process.cwd(), 'src/styles/desk-shell.css'), 'utf8');
      const kbDockRule = /:root\[data-keyboard-open='true'\]\s*\.composer-dock\s*\{[^}]*\}/.exec(
        shellCss,
      )?.[0];
      expect(kbDockRule).toBeTruthy();
      expect(kbDockRule).not.toContain('--ailora-kb-inset');
    } finally {
      if (origInnerWidth) Object.defineProperty(window, 'innerWidth', origInnerWidth);
      if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
      if (origVv) Object.defineProperty(window, 'visualViewport', origVv);
      else Reflect.deleteProperty(window, 'visualViewport');
    }
  });

  it('respects IME keyCode 229 and coarse-pointer Enter newline, omits composer-voice-cancel button, and cancels voice via Escape', () => {
    const onSubmitDraft = vi.fn(async () => undefined);
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));

    try {
      render(
        <AiloraMotionProvider intensity="off">
          <ComposerIsland
            copy={copy}
            locale="zh-CN"
            transientNote={null}
            onNotifyError={vi.fn()}
            onSubmitDraft={onSubmitDraft}
          />
        </AiloraMotionProvider>,
      );
      const textarea = document.querySelector('#ailoraComposer') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: '第一行' } });
      // Coarse pointer Enter must NOT submit (inserts newline instead).
      fireEvent.keyDown(textarea, { key: 'Enter' });
      // IME Safari keyCode 229 must NOT submit either.
      fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });
      expect(onSubmitDraft).not.toHaveBeenCalled();

      // Listening state omits the standalone cancel button and cancels via Escape on the textarea.
      cleanup();
      const onCancelVoice = vi.fn();
      const voiceView = render(
        <AiloraMotionProvider intensity="off">
          <ComposerDock
            composerRef={{ current: null }}
            uploadInputRef={{ current: null }}
            value="正在说话"
            stagedRefs={[]}
            stagedAttachments={[]}
            transientNote={null}
            recording
            copy={copy}
            voiceState="listening"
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
            onCancelVoice={onCancelVoice}
          />
        </AiloraMotionProvider>,
      );
      expect(screen.queryByTestId('composer-voice-cancel')).toBeNull();
      const voiceTextarea = voiceView.container.querySelector(
        '#ailoraComposer',
      ) as HTMLTextAreaElement;
      fireEvent.keyDown(voiceTextarea, { key: 'Escape' });
      expect(onCancelVoice).toHaveBeenCalledTimes(1);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('allows selecting EditorialDocView prose without hijacking click into edit mode', () => {
    render(
      <AiloraMotionProvider intensity="off">
        <EditorialDocView
          open
          docKey="SOUL.md"
          doc={{
            doc_key: 'SOUL.md',
            content_md: '这是一段可以直接选中复制的正文。',
            version: 1,
            last_edited_by: 'user',
            updated_at: '2026-12-29T00:00:00.000Z',
          }}
          copy={copy}
          onClose={vi.fn()}
          onSave={vi.fn(async () => undefined)}
        />
      </AiloraMotionProvider>,
    );
    const prose = screen.getByText('这是一段可以直接选中复制的正文。');
    fireEvent.click(prose);
    // Still reading mode (no textarea hijack).
    expect(document.querySelector('textarea')).toBeNull();
    // Clicking explicit Edit button opens the editor cleanly.
    fireEvent.click(screen.getByRole('button', { name: copy.editAction }));
    expect(document.querySelector('textarea')).toBeTruthy();
  });

  it('preserves composer BorderBeam colorful glow when focused/streaming and renders mobile bottom sheet on <= 639px', () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.replace(/\s+/g, '') === '(max-width:639px)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));

    const composerRef = { current: null as HTMLTextAreaElement | null };
    const { container: composerBox } = render(
      <AiloraMotionProvider intensity="full">
        <ComposerDock
          composerRef={composerRef}
          uploadInputRef={{ current: null }}
          value=""
          streaming={true}
          stagedRefs={[]}
          stagedAttachments={[]}
          transientNote={null}
          recording={false}
          copy={copy}
          voiceState="idle"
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
        />
      </AiloraMotionProvider>,
    );
    expect(composerBox.querySelector('.ailora-border-beam-fill')).not.toBeNull();
    cleanup();

    // Compact mobile TopCompanionBar hides desktop ribbon, shows thread pill, and uses bottom sheet.
    const onSheetChange = vi.fn();
    const { container: navBox, rerender } = render(
      <AiloraMotionProvider intensity="off">
        <TopCompanionBar
          copy={copy}
          displayName="Ailora"
          presence="idle"
          progress="idle"
          liveVideoEnabled={false}
          ribbonOpen={true}
          mobileBranchSheetOpen={false}
          onMobileBranchSheetOpenChange={onSheetChange}
          companionPanelOpen={false}
          workspaceView="dialogue"
          activeBoardId={null}
          threads={[
            {
              id: 'thread_main',
              kind: 'main',
              title: '主线',
              parent_thread_id: null,
              parent_message_id: null,
              pinned: 0,
              archived_at: null,
              created_at: '2026-12-29T00:00:00.000Z',
              updated_at: '2026-12-29T00:00:00.000Z',
            },
          ]}
          activeThreadId="thread_main"
          pinnedBoards={[]}
          onClickCompanion={vi.fn()}
          onFoldRibbon={vi.fn()}
          onClickDialogueIcon={vi.fn()}
          onOpenWatch={vi.fn()}
          onOpenCollection={vi.fn()}
          onOpenBoard={vi.fn()}
          onWhisperCreateApp={vi.fn()}
          onOpenSearch={vi.fn()}
          onOpenSettings={vi.fn()}
          onSelectThread={vi.fn()}
          onCreateBranch={vi.fn(async () => undefined)}
          onRenameBranch={vi.fn(async () => undefined)}
          onTogglePinBranch={vi.fn(async () => undefined)}
          onToggleArchiveBranch={vi.fn(async () => undefined)}
          onDeleteBranch={vi.fn(async () => undefined)}
        />
      </AiloraMotionProvider>,
    );
    expect(navBox.querySelector('nav.bookmark-ribbon')?.getAttribute('data-open')).toBe('false');
    fireEvent.click(screen.getByTestId('mobile-thread-pill'));
    expect(onSheetChange).toHaveBeenCalledWith(true);

    rerender(
      <AiloraMotionProvider intensity="off">
        <TopCompanionBar
          copy={copy}
          displayName="Ailora"
          presence="idle"
          progress="idle"
          liveVideoEnabled={false}
          ribbonOpen={false}
          mobileBranchSheetOpen={true}
          onMobileBranchSheetOpenChange={onSheetChange}
          companionPanelOpen={false}
          workspaceView="dialogue"
          activeBoardId={null}
          threads={[
            {
              id: 'thread_main',
              kind: 'main',
              title: '主线',
              parent_thread_id: null,
              parent_message_id: null,
              pinned: 0,
              archived_at: null,
              created_at: '2026-12-29T00:00:00.000Z',
              updated_at: '2026-12-29T00:00:00.000Z',
            },
          ]}
          activeThreadId="thread_main"
          pinnedBoards={[]}
          onClickCompanion={vi.fn()}
          onFoldRibbon={vi.fn()}
          onClickDialogueIcon={vi.fn()}
          onOpenWatch={vi.fn()}
          onOpenCollection={vi.fn()}
          onOpenBoard={vi.fn()}
          onWhisperCreateApp={vi.fn()}
          onOpenSearch={vi.fn()}
          onOpenSettings={vi.fn()}
          onSelectThread={vi.fn()}
          onCreateBranch={vi.fn(async () => undefined)}
          onRenameBranch={vi.fn(async () => undefined)}
          onTogglePinBranch={vi.fn(async () => undefined)}
          onToggleArchiveBranch={vi.fn(async () => undefined)}
          onDeleteBranch={vi.fn(async () => undefined)}
        />
      </AiloraMotionProvider>,
    );
    expect(screen.getByTestId('mobile-branch-sheet')).toBeTruthy();
    expect(navBox.querySelector('.anchored-popover')).toBeNull();

    // Pressing Escape closes the mobile bottom sheet unless a top-level <dialog open> is active.
    const openDialog = document.createElement('dialog');
    openDialog.setAttribute('open', '');
    document.body.appendChild(openDialog);
    onSheetChange.mockClear();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onSheetChange).not.toHaveBeenCalled();
    openDialog.remove();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onSheetChange).toHaveBeenCalledWith(false);

    // Closing sheet restores focus cleanly to the mobile thread pill even when original trigger unmounted.
    const rafCb: FrameRequestCallback[] = [];
    const restoreRafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCb.push(cb);
      return rafCb.length;
    });
    rerender(
      <AiloraMotionProvider intensity="off">
        <TopCompanionBar
          copy={copy}
          displayName="Ailora"
          presence="idle"
          progress="idle"
          liveVideoEnabled={false}
          ribbonOpen={false}
          mobileBranchSheetOpen={false}
          onMobileBranchSheetOpenChange={onSheetChange}
          companionPanelOpen={false}
          workspaceView="dialogue"
          activeBoardId={null}
          threads={[
            {
              id: 'thread_main',
              kind: 'main',
              title: '主线',
              parent_thread_id: null,
              parent_message_id: null,
              pinned: 0,
              archived_at: null,
              created_at: '2026-12-29T00:00:00.000Z',
              updated_at: '2026-12-29T00:00:00.000Z',
            },
          ]}
          activeThreadId="thread_main"
          pinnedBoards={[]}
          onClickCompanion={vi.fn()}
          onFoldRibbon={vi.fn()}
          onClickDialogueIcon={vi.fn()}
          onOpenWatch={vi.fn()}
          onOpenCollection={vi.fn()}
          onOpenBoard={vi.fn()}
          onWhisperCreateApp={vi.fn()}
          onOpenSearch={vi.fn()}
          onOpenSettings={vi.fn()}
          onSelectThread={vi.fn()}
          onCreateBranch={vi.fn(async () => undefined)}
          onRenameBranch={vi.fn(async () => undefined)}
          onTogglePinBranch={vi.fn(async () => undefined)}
          onToggleArchiveBranch={vi.fn(async () => undefined)}
          onDeleteBranch={vi.fn(async () => undefined)}
        />
      </AiloraMotionProvider>,
    );
    while (rafCb.length > 0) rafCb.shift()?.(16);
    expect(document.activeElement).toBe(screen.getByTestId('mobile-thread-pill'));

    // Tapping "+ 新建应用" inside mobile-branch-sheet hands focus to #ailoraComposer without rAF focus theft.
    const composer = document.createElement('textarea');
    composer.id = 'ailoraComposer';
    document.body.appendChild(composer);
    const onWhisperCreateApp = vi.fn(() => {
      window.requestAnimationFrame(() => composer.focus());
    });
    const sheetProps = {
      copy,
      displayName: 'Ailora',
      presence: 'idle' as const,
      progress: 'idle' as const,
      liveVideoEnabled: false,
      ribbonOpen: false,
      onMobileBranchSheetOpenChange: onSheetChange,
      companionPanelOpen: false,
      workspaceView: 'dialogue' as const,
      activeBoardId: null,
      threads: [
        {
          id: 'thread_main',
          kind: 'main' as const,
          title: '主线',
          parent_thread_id: null,
          parent_message_id: null,
          pinned: 0,
          archived_at: null,
          created_at: '2026-12-29T00:00:00.000Z',
          updated_at: '2026-12-29T00:00:00.000Z',
        },
      ],
      activeThreadId: 'thread_main',
      pinnedBoards: [],
      onClickCompanion: vi.fn(),
      onFoldRibbon: vi.fn(),
      onClickDialogueIcon: vi.fn(),
      onOpenWatch: vi.fn(),
      onOpenCollection: vi.fn(),
      onOpenBoard: vi.fn(),
      onWhisperCreateApp,
      onOpenSearch: vi.fn(),
      onOpenSettings: vi.fn(),
      onSelectThread: vi.fn(),
      onCreateBranch: vi.fn(async () => undefined),
      onRenameBranch: vi.fn(async () => undefined),
      onTogglePinBranch: vi.fn(async () => undefined),
      onToggleArchiveBranch: vi.fn(async () => undefined),
      onDeleteBranch: vi.fn(async () => undefined),
    };
    document.body.focus();
    rerender(
      <AiloraMotionProvider intensity="off">
        <TopCompanionBar {...sheetProps} mobileBranchSheetOpen={true} />
      </AiloraMotionProvider>,
    );
    while (rafCb.length > 0) rafCb.shift()?.(16);
    fireEvent.click(screen.getByRole('button', { name: copy.ribbonAddApp }));
    expect(onWhisperCreateApp).toHaveBeenCalledTimes(1);
    rerender(
      <AiloraMotionProvider intensity="off">
        <TopCompanionBar {...sheetProps} mobileBranchSheetOpen={false} />
      </AiloraMotionProvider>,
    );
    while (rafCb.length > 0) rafCb.shift()?.(16);
    expect(document.activeElement).toBe(composer);
    composer.remove();

    restoreRafSpy.mockRestore();
    window.matchMedia = originalMatchMedia;
  });

  it('launches CoolMode particles immediately at button origin (no 0,0 flash), merges refs/classes, and cleans up empty container', () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 800,
    });
    const childRef = { current: null as HTMLButtonElement | null };
    const outerRef = { current: null as HTMLElement | null };

    try {
      const { rerender } = render(
        <AiloraMotionProvider intensity="full">
          <CoolMode ref={outerRef} className="outer-cls" count={4}>
            <button ref={childRef} type="button" className="inner-cls" data-testid="cool-btn">
              +
            </button>
          </CoolMode>
        </AiloraMotionProvider>,
      );

      const btn = screen.getByTestId('cool-btn');
      expect(childRef.current).toBe(btn);
      expect(outerRef.current).toBe(btn);
      expect(btn.className).toContain('outer-cls');
      expect(btn.className).toContain('inner-cls');

      // 1. Top ribbon position (bottom = 48 <= 800 * 0.72) -> immediate origin transform (no 0,0 flash) + downward launch.
      vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue({
        left: 100,
        top: 12,
        right: 144,
        bottom: 48,
        width: 44,
        height: 36,
        x: 100,
        y: 12,
        toJSON: () => ({}),
      });
      fireEvent.click(btn);
      const container = document.getElementById('_ailora_cool_mode');
      expect(container?.getAttribute('aria-hidden')).toBe('true');
      expect(container?.children.length).toBe(4);
      const initialTransform = (container?.firstElementChild as HTMLElement | null)?.style
        .transform;
      expect(initialTransform).toMatch(/translate3d\(11\d/);
      rafCallbacks.shift()?.(16);
      const downTransform = (container?.firstElementChild as HTMLElement | null)?.style.transform;
      const downY = Number(/translate3d\([^,]+,\s*([^p]+)px/.exec(downTransform ?? '')?.[1]);
      expect(downY).toBeGreaterThan(40);
      // Drain animation to verify container auto-removes when idle.
      let ts = 32;
      for (let guard = 0; guard < 120 && rafCallbacks.length > 0; guard += 1) {
        ts += 16;
        rafCallbacks.shift()?.(ts);
      }
      expect(document.getElementById('_ailora_cool_mode')).toBeNull();

      // 2. Bottom sheet position (bottom = 760 > 800 * 0.72) -> upward launch (y decreases).
      rerender(
        <AiloraMotionProvider intensity="full">
          <CoolMode count={4}>
            <button type="button" data-testid="cool-btn">
              +
            </button>
          </CoolMode>
        </AiloraMotionProvider>,
      );
      vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue({
        left: 100,
        top: 716,
        right: 144,
        bottom: 760,
        width: 44,
        height: 44,
        x: 100,
        y: 716,
        toJSON: () => ({}),
      });
      fireEvent.click(btn);
      const container2 = document.getElementById('_ailora_cool_mode');
      expect(container2?.children.length).toBe(4);
      rafCallbacks.shift()?.(16);
      const upTransform = (container2?.firstElementChild as HTMLElement | null)?.style.transform;
      const upY = Number(/translate3d\([^,]+,\s*([^p]+)px/.exec(upTransform ?? '')?.[1]);
      expect(upY).toBeLessThan(718);
      for (let guard = 0; guard < 120 && rafCallbacks.length > 0; guard += 1) {
        ts += 16;
        rafCallbacks.shift()?.(ts);
      }
      expect(document.getElementById('_ailora_cool_mode')).toBeNull();
    } finally {
      rafSpy.mockRestore();
      if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
    }
  });
});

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

  it('renders MobileBottomNav only on Compact viewports (<= 639px) with all 5 workspaces', () => {
    const onSelect = vi.fn();
    const originalMatchMedia = window.matchMedia;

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

    // Compact viewport -> renders 5 workspace buttons and dispatches selection.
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
        <MobileBottomNav activeWorkspace="chat" copy={copy} onSelectWorkspace={onSelect} />
      </AiloraMotionProvider>,
    );
    expect(view.container.querySelectorAll('.mobile-bottom-nav-item')).toHaveLength(5);
    fireEvent.click(screen.getByRole('button', { name: copy.ribbonCollection }));
    expect(onSelect).toHaveBeenCalledWith('collection');

    // Hidden prop suppresses bar cleanly (e.g. when dialog or ribbon is open).
    view.rerender(
      <AiloraMotionProvider intensity="off">
        <MobileBottomNav activeWorkspace="chat" copy={copy} hidden onSelectWorkspace={onSelect} />
      </AiloraMotionProvider>,
    );
    expect(view.container.querySelector('.mobile-bottom-nav')).toBeNull();
    window.matchMedia = originalMatchMedia;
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

  it('respects IME keyCode 229 and coarse-pointer Enter newline, and exposes touch voice cancel button', () => {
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

    // Touch voice cancel button renders during listening state.
    const onCancelVoice = vi.fn();
    render(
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
    const cancelBtn = screen.getByTestId('composer-voice-cancel');
    fireEvent.click(cancelBtn);
    expect(onCancelVoice).toHaveBeenCalledTimes(1);

    window.matchMedia = originalMatchMedia;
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
});

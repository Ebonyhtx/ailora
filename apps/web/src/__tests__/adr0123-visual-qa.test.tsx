import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatStream } from '../components/ChatStream.js';
import { FootprintDetailDialog } from '../components/FootprintDetailDialog.js';
import { TopCompanionBar } from '../components/TopCompanionBar.js';
import { getCopy } from '../lib/i18n.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';
import type { MessageRecord, RunDetailPayload } from '../lib/types.js';

const readWebCss = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');

function extractMediaBlocks(css: string, condition: string): string {
  const escaped = condition.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`@media\\s*${escaped}\\s*\\{`, 'g');
  const chunks: string[] = [];
  for (const match of css.matchAll(re)) {
    let depth = 1;
    let i = (match.index ?? 0) + match[0].length;
    const start = i;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    chunks.push(css.slice(start, i - 1));
  }
  return chunks.join('\n');
}

const NOW = '2027-01-01T02:00:00.000Z';

describe('ADR-0123 Visual QA-1 & QA-2 regressions', () => {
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

  it('QA-1: gives FootprintDetailDialog flex containment, taller desktop height, and bottom scroll clearance for context disclosure', () => {
    const panelsCss = readWebCss('src/styles/desk-panels.css');
    expect(panelsCss).toMatch(
      /\.ailora-dialog\.ailora-dialog-footprint\s*\{[^}]*height:\s*min\(760px,\s*88dvh\);[^}]*max-height:\s*min\(760px,\s*88dvh\);/s,
    );
    expect(panelsCss).toMatch(
      /dialog\.ailora-dialog\.ailora-dialog-footprint\[open\]\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/s,
    );
    expect(panelsCss).toMatch(
      /\.footprint-detail-pane\s*\{[^}]*padding:\s*var\(--ailora-space-20\)\s+var\(--ailora-space-24\)\s+var\(--ailora-space-32\);[^}]*scroll-padding-bottom:\s*var\(--ailora-space-24\);[^}]*overscroll-behavior:\s*contain;/s,
    );
    expect(panelsCss).toMatch(
      /\.footprint-context-disclosure\s*\{[^}]*margin-top:\s*var\(--ailora-space-12\);[^}]*padding-top:\s*var\(--ailora-space-8\);[^}]*padding-bottom:\s*var\(--ailora-space-4\);/s,
    );

    const mobilePanels = extractMediaBlocks(panelsCss, '(max-width: 767px)');
    expect(mobilePanels).toMatch(
      /\.ailora-dialog\.ailora-dialog-footprint\s*\{[^}]*height:\s*86dvh;[^}]*max-height:\s*86dvh;/s,
    );
    expect(mobilePanels).toMatch(
      /\.footprint-detail-pane\s*\{[^}]*padding:\s*var\(--ailora-space-16\)\s+var\(--ailora-space-16\)\s+var\(--ailora-space-32\);/s,
    );

    const detail: RunDetailPayload = {
      run: {
        id: 'run_qa1',
        thread_id: 'thread_main',
        title: 'S23 调研与汇总',
        mode: 'react',
        status: 'completed',
        template: 'research',
        lane: 'interactive',
        subagent_name: 'research-1',
        summary_md: '已完成全部资料检索与对比分析。\n\n结果已整理至右侧摘要。',
        current_round: 2,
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
      agent_messages: [
        {
          id: 'amsg_qa1',
          run_id: 'run_qa1',
          thread_id: 'thread_main',
          from_role: 'subagent',
          from_agent_id: 'research-1',
          to_role: 'main',
          to_agent_id: 'main',
          kind: 'done',
          content: '已汇总关键结论。',
          created_at: NOW,
        },
      ],
    };

    const view = render(
      <FootprintDetailDialog
        open
        detail={detail}
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        displayName="Ailora"
        onClose={vi.fn()}
        onStopRun={vi.fn()}
      />,
    );

    const dialog = view.container.querySelector(
      'dialog.ailora-dialog.ailora-dialog-footprint',
    ) as HTMLElement;
    expect(dialog).toBeTruthy();

    const detailPane = dialog.querySelector('section.footprint-detail-pane') as HTMLElement;
    expect(detailPane).toBeTruthy();
    expect(detailPane.className).toContain('flex-1');
    expect(detailPane.className).toContain('min-w-0');
    expect(detailPane.className).toContain('min-h-0');
    expect(detailPane.className).toContain('overflow-y-auto');
    expect(detailPane.className).toContain('overflow-x-hidden');
    expect(detailPane.className).not.toContain('py-5');

    const disclosure = within(detailPane).getByTestId('footprint-context-episodes');
    expect(disclosure.className).toContain('footprint-context-disclosure');
    const toggleBtn = within(disclosure).getByRole('button', { name: '展开对话上下文片段' });
    expect(toggleBtn.className).toContain('ailora-hit');
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('QA-2: enforces >=44px mobile touch targets on bubble actions and mobile-thread-pill while keeping desktop compact layout intact', () => {
    const shellCss = readWebCss('src/styles/desk-shell.css');
    const materialCss = readWebCss('src/styles/desk-material.css');

    // Desktop base bubble action styles stay compact & side-anchored (1360x900 intact).
    expect(shellCss).toMatch(/\.bubble-action-btn\s*\{[^}]*width:\s*26px;[^}]*height:\s*26px;/s);
    expect(shellCss).toMatch(
      /\.bubble-row\[data-role='user'\]\s+\.bubble-actions\s*\{[^}]*right:\s*calc\(100%\s*\+\s*7px\);/s,
    );

    // Canonical <=767px mobile media query enlarges both bubble-action-btn and mobile-thread-pill
    // to >=44x44px with clean spacing and zero overlap/overflow.
    const mobileShell = extractMediaBlocks(shellCss, '(max-width: 767px)');
    expect(mobileShell).toMatch(
      /\.bubble-action-btn\s*\{[^}]*width:\s*var\(--ailora-touch-target-min,\s*44px\);[^}]*height:\s*var\(--ailora-touch-target-min,\s*44px\);[^}]*min-width:\s*var\(--ailora-touch-target-min,\s*44px\);[^}]*min-height:\s*var\(--ailora-touch-target-min,\s*44px\);/s,
    );
    expect(mobileShell).toMatch(/\.bubble-action-btn::after\s*\{[^}]*inset:\s*0;/s);
    expect(mobileShell).toMatch(
      /\.bubble-actions,\s*\.bubble-row\[data-role='user'\]\s+\.bubble-actions\s*\{[^}]*flex-wrap:\s*wrap;[^}]*gap:\s*var\(--ailora-space-4\);/s,
    );
    expect(mobileShell).toMatch(
      /\.bubble-row\[data-role='user'\]\s+\.bubble-wrap:focus-within\s+\.bubble-actions[\s\S]*?position:\s*static;[^}]*padding-top:\s*var\(--ailora-space-4\);/s,
    );
    expect(mobileShell).toMatch(
      /\.mobile-thread-pill\s*\{[^}]*min-height:\s*var\(--ailora-touch-target-min,\s*44px\);[^}]*min-width:\s*var\(--ailora-touch-target-min,\s*44px\);[^}]*padding:\s*0\s+var\(--ailora-space-8\);/s,
    );
    expect(shellCss).not.toMatch(/\.mobile-thread-pill\s*\{[^}]*min-height:\s*24px;/s);

    const compactMaterial = extractMediaBlocks(materialCss, '(max-width: 639px)');
    expect(compactMaterial).toMatch(
      /\.top-companion-caption:has\(\.mobile-thread-pill\)\s*\{[^}]*padding:\s*0\s+var\(--ailora-space-4\)\s+0\s+var\(--ailora-space-12\);/s,
    );

    // Rendered DOM: user bubble inline action buttons (copy / reply / edit) keep semantic classes.
    const copy = getCopy('zh-CN');
    const userMessage: MessageRecord = {
      id: 'msg_user_qa2',
      thread_id: 'thread_main',
      role: 'user',
      content_json: JSON.stringify({ text: '帮我查一下今天的日程安排' }),
      client_mutation_id: null,
      run_id: null,
      unread: 0,
      created_at: NOW,
    };
    const streamView = render(
      <ChatStream
        threadId="thread_main"
        messages={[userMessage]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="一月一日"
        onResolveChoice={vi.fn()}
        onApproveSlip={vi.fn()}
        onSelectThemeFromSlip={vi.fn()}
        onReplyToMessage={vi.fn()}
        onEditUserMessage={vi.fn()}
      />,
    );
    const userActions = streamView.container.querySelector(
      '.bubble-row[data-role="user"] .bubble-actions',
    ) as HTMLElement;
    expect(userActions).toBeTruthy();
    const actionButtons = within(userActions).getAllByRole('button');
    expect(actionButtons.map((btn) => btn.getAttribute('aria-label'))).toEqual([
      copy.messageMenuCopy,
      copy.messageMenuReply,
      copy.messageMenuEditResend,
    ]);
    for (const btn of actionButtons) {
      expect(btn.className).toContain('bubble-action-btn');
    }
    cleanup();

    // Rendered DOM: TopCompanionBar shows mobile-thread-pill on compact mobile and hides on desktop.
    const originalMatchMedia = window.matchMedia;
    const stubMatchMedia = (matches: boolean) => {
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('max-width:639px') ? matches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
    };

    try {
      stubMatchMedia(true);
      const onSheetChange = vi.fn();
      const topBarProps = {
        copy,
        displayName: 'Ailora',
        presence: 'idle' as const,
        progress: 'idle' as const,
        liveVideoEnabled: false,
        ribbonOpen: false,
        mobileBranchSheetOpen: false,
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
            created_at: NOW,
            updated_at: NOW,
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
        onWhisperCreateApp: vi.fn(),
        onOpenSearch: vi.fn(),
        onOpenSettings: vi.fn(),
        onSelectThread: vi.fn(),
        onCreateBranch: vi.fn(async () => undefined),
        onRenameBranch: vi.fn(async () => undefined),
        onTogglePinBranch: vi.fn(async () => undefined),
        onToggleArchiveBranch: vi.fn(async () => undefined),
        onDeleteBranch: vi.fn(async () => undefined),
      };

      const mobileBar = render(
        <AiloraMotionProvider intensity="off">
          <TopCompanionBar {...topBarProps} />
        </AiloraMotionProvider>,
      );
      const pill = screen.getByTestId('mobile-thread-pill');
      expect(pill.className).toContain('mobile-thread-pill');
      expect(pill.textContent).toContain('主线');
      expect(pill.closest('.top-companion-caption')).toBeTruthy();
      fireEvent.click(pill);
      expect(onSheetChange).toHaveBeenCalledWith(true);
      mobileBar.unmount();

      stubMatchMedia(false);
      render(
        <AiloraMotionProvider intensity="off">
          <TopCompanionBar {...topBarProps} />
        </AiloraMotionProvider>,
      );
      expect(screen.queryByTestId('mobile-thread-pill')).toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

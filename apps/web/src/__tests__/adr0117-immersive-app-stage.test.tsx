import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../App.js';
import { AiloraWsMultiplexer } from '../lib/ws-multiplexer.js';
import { buildSandboxedBoardDocument } from '../lib/board-bridge.js';
import { runCalmViewTransition } from '../lib/motion.js';
import { CollectionWorkspace } from '../components/CollectionWorkspace.js';
import { useImmersiveStageTransition } from '../components/collection/useImmersiveStageTransition.js';
import { CompanionPanel } from '../components/CompanionPanel.js';
import { getCopy } from '../lib/i18n.js';
import { ailoraApi } from '../lib/api.js';
import type { BoardRecord, CapsuleItemRecord, LibraryItemRecord, RunRecord } from '../lib/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, '../..');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeBoard(overrides: Partial<BoardRecord> = {}): BoardRecord {
  return {
    id: 'brd_dark_app',
    slug: 'dark-dashboard',
    title: '夜色终端仪表盘',
    icon: 'layout-grid',
    kind: 'html_app',
    pinned_to_rail: 0,
    sort_order: 1,
    config_json: JSON.stringify({
      html: '<!doctype html><html><head><style>body { background: #0c0d10; color: #f4f4f2; }</style></head><body><main>Dark App</main></body></html>',
      app_mode: 'interactive',
      state: {},
    }),
    archived_to_home_at: null,
    updated_at: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

function makeLibraryItem(overrides: Partial<LibraryItemRecord> = {}): LibraryItemRecord {
  return {
    id: 'lib_html_app',
    source_run_id: null,
    title: '交互式画布.html',
    artifact_kind: 'html_preview',
    mime_type: 'text/html',
    bytes: 512,
    created_at: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

function makeCapsuleItem(overrides: Partial<CapsuleItemRecord> = {}): CapsuleItemRecord {
  return {
    id: 'att_1',
    kind: 'digest',
    ref_id: 'run_42',
    title: '后台调研已完成',
    surface_target: 'digest',
    expires_at: null,
    dedupe_key: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run_42',
    thread_id: 'thread_main',
    title: '后台调研',
    mode: 'react',
    status: 'completed',
    current_round: 2,
    max_rounds: 8,
    summary_md: '调研完成',
    active_step_name: null,
    created_at: '2026-12-30T00:00:00.000Z',
    updated_at: '2026-12-30T00:01:00.000Z',
    completed_at: '2026-12-30T00:01:00.000Z',
    ...overrides,
  };
}

describe('ADR-0117 — Sandbox bridge theme independence, Immersive App Stage & reminder deep-links', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('decouples full dark HTML docs from host paper/serif/color-scheme overrides while keeping fragment defaults', () => {
    const darkFullDoc = [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head>',
      '<meta name="color-scheme" content="dark" />',
      '<style>body { background: #0b0c10; color: #f5f5f5; font-family: monospace; } h1 { font-family: system-ui; }</style>',
      '</head>',
      '<body><h1>Dark Studio</h1><button>Launch</button></body>',
      '</html>',
    ].join('\n');

    const fullHtml = buildSandboxedBoardDocument(
      'brd_dark_studio',
      'Dark Studio',
      darkFullDoc,
      'cotton-paper',
    );

    // Full docs expose opt-in --ailora-host-* tokens and legacy vars on :root without forcing body/heading/color-scheme rules.
    expect(fullHtml).toContain('--ailora-host-bg:');
    expect(fullHtml).toContain('--ailora-host-panel:');
    expect(fullHtml).toContain('--ailora-host-ink:');
    expect(fullHtml).toContain('--ailora-host-muted:');
    expect(fullHtml).toContain('--ailora-host-accent:');
    expect(fullHtml).toContain('--ailora-host-seal:');
    expect(fullHtml).toContain('--ailora-host-border:');
    expect(fullHtml).toContain('--surface-paper:');
    expect(fullHtml).toContain('* { box-sizing: border-box; }');
    expect(fullHtml).toContain('html, body { margin: 0; }');

    // Host light theme MUST NOT inject body background/serif overrides or light color-scheme onto full docs.
    expect(fullHtml).not.toContain('background: var(--surface-paper);');
    expect(fullHtml).not.toContain("font-family: 'Newsreader Variable'");
    expect(fullHtml).not.toContain('<meta name="color-scheme" content="light" />');
    expect(fullHtml).not.toContain('color-scheme: light;');
    expect(fullHtml).not.toContain('padding: 18px;');

    // Minimal reset must precede user head fragments so app styles win cleanly.
    const resetIdx = fullHtml.indexOf('html, body { margin: 0; }');
    const userStyleIdx = fullHtml.indexOf('background: #0b0c10;');
    expect(resetIdx).toBeGreaterThan(-1);
    expect(userStyleIdx).toBeGreaterThan(resetIdx);

    // HTML fragment keeps comfortable host Cotton Paper default styling & color-scheme.
    const fragmentHtml = buildSandboxedBoardDocument(
      'brd_snippet',
      '小纸条',
      '<h1>今日备忘</h1><p>喝茶看书</p>',
      'cotton-paper',
    );
    expect(fragmentHtml).toContain('<meta name="color-scheme" content="light" />');
    expect(fragmentHtml).toContain('color-scheme: light;');
    expect(fragmentHtml).toContain('padding: 18px;');
    expect(fragmentHtml).toContain('background: var(--surface-paper);');
    expect(fragmentHtml).toContain("font-family: 'Newsreader Variable'");
    expect(fragmentHtml).toContain('--ailora-host-bg:');
  });

  it('renders full-bleed immersive app stage with floating capsules, split toggle & overflow menu while keeping Markdown reading header intact', async () => {
    const copy = getCopy('zh-CN');
    const board = makeBoard();
    const htmlItem = makeLibraryItem();
    const mdItem = makeLibraryItem({
      id: 'lib_md_doc',
      title: '散文手记.md',
      artifact_kind: 'markdown',
      mime_type: 'text/markdown',
    });

    vi.spyOn(ailoraApi, 'getLibraryRawText').mockImplementation(async (id) => {
      if (id === htmlItem.id) {
        return '<!doctype html><html><body style="background:#111;color:#fff"><main>Canvas</main></body></html>';
      }
      return '# 散文手记\n\n窗外有风。';
    });

    const onSelectBoard = vi.fn();
    const onSelectItem = vi.fn();
    const onToggleDock = vi.fn();
    const onEditAppInChat = vi.fn();
    const onCiteToChat = vi.fn();
    const onUpdateLibraryItem = vi.fn(async () => undefined);
    const onPatchBoard = vi.fn(async () => undefined);
    const onDeleteBoard = vi.fn(async () => undefined);
    const onPromoteLibraryToBoard = vi.fn(async () => undefined);
    const onImmersiveStageChange = vi.fn();

    const commonProps = {
      copy,
      locale: 'zh-CN' as const,
      timezone: 'Asia/Shanghai',
      resolvedTheme: 'cotton-paper' as const,
      docked: false,
      allowDockSplit: true,
      boards: [board],
      libraryItems: [htmlItem, mdItem],
      onSelectBoard,
      onSelectItem,
      onToggleDock,
      onEditAppInChat,
      onCiteToChat,
      onUploadFile: vi.fn(async () => undefined),
      onUpdateLibraryItem,
      onDeleteLibraryItem: vi.fn(async () => undefined),
      onPatchBoard,
      onReorderBoards: vi.fn(async () => undefined),
      onDeleteBoard,
      onPromoteLibraryToBoard,
      onImmersiveStageChange,
    };

    // 1. Interactive Board enters full-bleed immersive stage with zero .collection-detail-header.
    const view = render(<CollectionWorkspace {...commonProps} selectedBoardId={board.id} />);
    const surface = view.container.querySelector('section.workspace-surface') as HTMLElement;
    expect(surface.getAttribute('data-stage')).toBe('immersive-app');
    expect(surface.getAttribute('data-docked')).toBe('false');
    expect(view.container.querySelector('.collection-detail-header')).toBeNull();
    expect(onImmersiveStageChange).toHaveBeenCalledWith(true);

    // Top-left capsule is a pure circular Back button with title={board.title} and NO title text bar.
    const leftCapsule = view.container.querySelector('.immersive-app-capsule-left') as HTMLElement;
    expect(leftCapsule).toBeTruthy();
    expect(within(leftCapsule).queryByRole('heading')).toBeNull();
    expect(view.container.querySelector('.immersive-capsule-title-btn')).toBeNull();
    const backBtn = within(leftCapsule).getByRole('button', { name: copy.backLabel });
    expect(backBtn.getAttribute('title')).toBe(board.title);
    expect(backBtn.className).toContain('immersive-capsule-icon-btn');

    // Top-right capsule reuses existing onToggleDock directly.
    fireEvent.click(within(view.container).getByRole('button', { name: copy.navDockSplit }));
    expect(onToggleDock).toHaveBeenCalledTimes(1);

    // Top-right overflow menu houses rename, refine, cite, pin, and delete actions cleanly.
    const openOverflow = () =>
      fireEvent.click(
        within(view.container).getByRole('button', { name: copy.collection.manageCollectionAria }),
      );

    // Board rename via `···` -> `重命名`: Escape cancels cleanly without saving.
    openOverflow();
    fireEvent.click(
      within(within(view.container).getByRole('menu')).getByRole('menuitem', {
        name: copy.branchRename,
      }),
    );
    const boardRenamePopover = within(view.container).getByTestId('immersive-rename-popover');
    const boardSaveBtn = within(boardRenamePopover).getByRole('button', { name: copy.docSaveBtn });
    expect(boardSaveBtn.querySelector('[data-motion-icon]')).toBeNull();
    expect(boardSaveBtn.textContent?.trim()).toBe(copy.docSaveBtn);
    const boardRenameInput = within(boardRenamePopover).getByRole('textbox', {
      name: copy.fieldTitleLabel,
    }) as HTMLInputElement;
    expect(boardRenameInput.value).toBe(board.title);
    fireEvent.change(boardRenameInput, { target: { value: '取消不保存' } });
    fireEvent.keyDown(boardRenameInput, { key: 'Escape' });
    expect(within(view.container).queryByTestId('immersive-rename-popover')).toBeNull();
    expect(onPatchBoard).not.toHaveBeenCalled();

    // Board rename via `···` -> `重命名`: Enter/submit saves via onPatchBoard.
    openOverflow();
    fireEvent.click(
      within(within(view.container).getByRole('menu')).getByRole('menuitem', {
        name: copy.branchRename,
      }),
    );
    const boardRenamePopover2 = within(view.container).getByTestId('immersive-rename-popover');
    const boardRenameInput2 = within(boardRenamePopover2).getByRole('textbox', {
      name: copy.fieldTitleLabel,
    });
    fireEvent.change(boardRenameInput2, { target: { value: '星夜终端' } });
    fireEvent.submit(boardRenameInput2.closest('form')!);
    await waitFor(() => {
      expect(onPatchBoard).toHaveBeenCalledWith(board.id, { title: '星夜终端' });
      expect(within(view.container).queryByTestId('immersive-rename-popover')).toBeNull();
    });

    openOverflow();
    const boardMenu = within(view.container).getByRole('menu');
    fireEvent.click(within(boardMenu).getByRole('menuitem', { name: copy.editAppBtn }));
    expect(onEditAppInChat).toHaveBeenCalledWith(board.title);

    openOverflow();
    fireEvent.click(
      within(within(view.container).getByRole('menu')).getByRole('menuitem', {
        name: copy.citeToChat,
      }),
    );
    expect(onCiteToChat).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'board', board_id: board.id }),
    );

    openOverflow();
    fireEvent.click(
      within(within(view.container).getByRole('menu')).getByRole('menuitem', {
        name: copy.pinToRibbon,
      }),
    );
    await waitFor(() => {
      expect(onPatchBoard).toHaveBeenCalledWith(
        board.id,
        expect.objectContaining({ pinned_to_rail: true }),
      );
    });

    openOverflow();
    fireEvent.click(
      within(within(view.container).getByRole('menu')).getByRole('menuitem', {
        name: copy.branchDelete,
      }),
    );
    expect(within(view.container).getByText(copy.confirmTrashTitle)).toBeTruthy();
    fireEvent.click(within(view.container).getByRole('button', { name: copy.cancelAction }));

    // 2. Single-file HTML item opens in immersive preview, has NO duplicate standalone source
    // button in the top-right capsule, reflects open state on `···`, closes on iframe window blur,
    // and keeps rename, revision history & source switch inside the overflow menu.
    view.rerender(
      <CollectionWorkspace {...commonProps} selectedBoardId={null} selectedItemId={htmlItem.id} />,
    );
    await waitFor(() => {
      const s = view.container.querySelector('section.workspace-surface') as HTMLElement;
      expect(s.getAttribute('data-stage')).toBe('immersive-app');
    });
    expect(view.container.querySelector('.collection-detail-header')).toBeNull();
    expect(
      within(view.container).queryByRole('button', { name: copy.collection.sourceTab }),
    ).toBeNull();

    const overflowTrigger = () =>
      within(view.container).getByRole('button', { name: copy.collection.manageCollectionAria });
    expect(overflowTrigger().getAttribute('data-open')).toBeNull();

    openOverflow();
    expect(overflowTrigger().getAttribute('data-open')).toBe('true');
    expect(within(view.container).getByRole('menu')).toBeTruthy();

    // Clicking inside the sandboxed app iframe blurs the host window and closes the overflow menu.
    fireEvent.blur(window);
    await waitFor(() => {
      expect(within(view.container).queryByRole('menu')).toBeNull();
      expect(overflowTrigger().getAttribute('data-open')).toBeNull();
    });

    // HTML item rename via `···` -> `重命名`: Escape cancels cleanly, then Enter/submit saves.
    openOverflow();
    fireEvent.click(
      within(within(view.container).getByRole('menu')).getByRole('menuitem', {
        name: copy.branchRename,
      }),
    );
    const htmlRenamePopover = within(view.container).getByTestId('immersive-rename-popover');
    const htmlRenameInput = within(htmlRenamePopover).getByRole('textbox', {
      name: copy.fieldTitleLabel,
    }) as HTMLInputElement;
    expect(htmlRenameInput.value).toBe(htmlItem.title);
    fireEvent.keyDown(htmlRenameInput, { key: 'Escape' });
    expect(within(view.container).queryByTestId('immersive-rename-popover')).toBeNull();
    expect(onUpdateLibraryItem).not.toHaveBeenCalled();

    openOverflow();
    fireEvent.click(
      within(within(view.container).getByRole('menu')).getByRole('menuitem', {
        name: copy.branchRename,
      }),
    );
    const htmlRenamePopover2 = within(view.container).getByTestId('immersive-rename-popover');
    const htmlRenameInput2 = within(htmlRenamePopover2).getByRole('textbox', {
      name: copy.fieldTitleLabel,
    });
    fireEvent.change(htmlRenameInput2, { target: { value: '星幕画布.html' } });
    fireEvent.submit(htmlRenameInput2.closest('form')!);
    await waitFor(() => {
      expect(onUpdateLibraryItem).toHaveBeenCalledWith(htmlItem.id, { title: '星幕画布.html' });
      expect(within(view.container).queryByTestId('immersive-rename-popover')).toBeNull();
    });

    openOverflow();
    const htmlMenu = within(view.container).getByRole('menu');
    expect(
      within(htmlMenu).getByRole('menuitem', { name: copy.collection.revisionHistoryBtn }),
    ).toBeTruthy();
    expect(within(htmlMenu).getByRole('menuitem', { name: copy.pinToRibbon })).toBeTruthy();
    fireEvent.click(within(htmlMenu).getByRole('menuitem', { name: copy.collection.sourceTab }));

    // Switching to source view exits immersive stage and restores normal detail header.
    await waitFor(() => {
      const s = view.container.querySelector('section.workspace-surface') as HTMLElement;
      expect(s.getAttribute('data-stage')).toBeNull();
      expect(view.container.querySelector('.collection-detail-header')).toBeTruthy();
    });
    expect(onImmersiveStageChange).toHaveBeenLastCalledWith(false);

    // 3. Markdown document keeps normal reading header (never immersive stage).
    view.rerender(
      <CollectionWorkspace {...commonProps} selectedBoardId={null} selectedItemId={mdItem.id} />,
    );
    await waitFor(() => {
      expect(view.container.querySelector('.collection-detail-header')).toBeTruthy();
    });
    expect(
      view.container.querySelector('section.workspace-surface')?.getAttribute('data-stage'),
    ).toBeNull();

    // Unmounting resets immersive stage callback to false cleanly.
    view.rerender(<CollectionWorkspace {...commonProps} selectedBoardId={board.id} />);
    expect(onImmersiveStageChange).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(onImmersiveStageChange).toHaveBeenLastCalledWith(false);
  });

  it('keeps full-bleed floating overlay bar, strict chrome hiding without focus-within reveal, circular back hit target, and split chrome rules in CSS', () => {
    const panelsCss = readFileSync(resolve(WEB_ROOT, 'src/styles/desk-panels.css'), 'utf8');
    const shellCss = readFileSync(resolve(WEB_ROOT, 'src/styles/desk-shell.css'), 'utf8');
    const systemCss = readFileSync(resolve(WEB_ROOT, 'src/styles/desk-system.css'), 'utf8');
    expect(systemCss).toMatch(/::view-transition-group\(root\)\s*\{\s*animation:\s*none;\s*\}/);
    expect(panelsCss).toContain(".workspace-surface[data-stage='immersive-app']");
    expect(panelsCss).toContain('height: 100dvh;');
    expect(panelsCss).toContain(
      ".desk-stage[data-immersive-chrome-hidden='true'] .top-companion-anchor,",
    );
    expect(panelsCss).toContain(
      ".desk-stage[data-immersive-chrome-hidden='true'] .top-companion-anchor > *,",
    );
    expect(panelsCss).toContain(
      ".desk-stage[data-immersive-chrome-hidden='true'] .top-right-corner,",
    );
    expect(panelsCss).toContain(
      ".desk-stage[data-immersive-chrome-hidden='true'] .mobile-mini-portrait-corner,",
    );
    expect(panelsCss).toContain(
      ".desk-stage[data-immersive-chrome-hidden='true'] .mobile-bottom-nav",
    );
    expect(panelsCss).toContain('display: none !important;');
    expect(panelsCss).toContain('pointer-events: none !important;');
    // Zero :focus-within auto-pop-back rules or dead Escape-reveal padding overrides.
    expect(panelsCss).not.toMatch(/\[data-immersive-chrome-hidden='true'\][^{]*:focus-within/);
    expect(panelsCss).not.toContain("[data-immersive-chrome-hidden='false']");
    const barRuleMatch = panelsCss.match(/\.immersive-app-stage-bar\s*\{[^}]*\}/);
    expect(barRuleMatch).toBeTruthy();
    expect(barRuleMatch![0]).toContain('position: absolute;');
    expect(barRuleMatch![0]).toContain('background: transparent;');
    expect(barRuleMatch![0]).toContain('pointer-events: none;');
    expect(panelsCss).not.toContain("[data-docked='true'] .immersive-app-stage-bar");
    expect(panelsCss).toContain('.source-filter-item.immersive-overflow-item-danger');
    // Top-left capsule is pure circular (no right title padding) and keeps >= 44x44px hit apron.
    const leftCapsuleMatch = panelsCss.match(/\.immersive-app-capsule-left\s*\{[^}]*\}/);
    expect(leftCapsuleMatch).toBeTruthy();
    expect(leftCapsuleMatch![0]).not.toContain('padding-right');
    expect(panelsCss).toMatch(/\.immersive-capsule-icon-btn::before\s*\{[^}]*inset:\s*-6px;/);
    expect(panelsCss).not.toContain('.immersive-capsule-title-btn');
    // Floating rename popover uses >= 44x44px touch targets, disabled styling, and inline error style.
    expect(panelsCss).toContain('.immersive-rename-popover');
    expect(panelsCss).toContain('.immersive-rename-error');
    expect(panelsCss).toMatch(
      /\.immersive-rename-input:disabled\s*\{[^}]*opacity:\s*0\.48;[^}]*cursor:\s*not-allowed;/,
    );
    expect(panelsCss).toMatch(
      /\.immersive-rename-btn:disabled\s*\{[^}]*opacity:\s*0\.48;[^}]*cursor:\s*not-allowed;/,
    );
    expect(panelsCss).toMatch(
      /\.immersive-rename-btn\s*\{[^}]*min-height:\s*var\(--ailora-touch-target-min,\s*44px\);/,
    );
    // Right capsule icon buttons keep non-overlapping touch aprons.
    expect(panelsCss).toMatch(
      /\.immersive-app-capsule-right\s*\{[^}]*gap:\s*var\(--ailora-space-4\);/,
    );
    expect(panelsCss).toMatch(
      /\.immersive-app-capsule-right\s+\.immersive-capsule-icon-btn::before\s*\{[^}]*inset:\s*-6px -2px;/,
    );
    const capsuleRuleMatch = panelsCss.match(/\.immersive-app-capsule\s*\{[^}]*\}/);
    expect(capsuleRuleMatch).toBeTruthy();
    expect(capsuleRuleMatch![0]).toContain('pointer-events: auto;');
    expect(capsuleRuleMatch![0]).toContain('background: rgba(20, 20, 22, 0.68);');
    expect(capsuleRuleMatch![0]).toContain('opacity: 0.86;');
    expect(capsuleRuleMatch![0]).not.toContain('position: absolute');
    expect(panelsCss).not.toContain('calc(100dvh - 176px)');
    expect(panelsCss).not.toContain('calc(100dvh - 156px)');
    expect(panelsCss).not.toContain('calc(100dvh - 210px)');
    // Split chrome uses vw-based --ailora-split-left-vw so bookmark-ribbon max-width never resolves
    // against .top-companion-anchor, and .top-right-corner aligns cleanly without an extra + 10px shift.
    expect(shellCss).toContain('var(--ailora-split-left-vw, 54vw)');
    expect(shellCss).toContain(
      'left: min(calc(var(--ailora-split-left-col) / 2), calc(var(--ailora-split-left-col) - 218px));',
    );
    expect(shellCss).toContain(
      'max-width: max(180px, calc(var(--ailora-split-left-col) - 256px));',
    );
    expect(shellCss).toContain(
      'right: calc(100vw - var(--ailora-split-left-col) + var(--ailora-space-12));',
    );
    expect(shellCss).not.toContain(
      'right: calc(100vw - var(--ailora-split-left-col) + 10px + var(--ailora-space-12));',
    );
    expect(shellCss).toContain(".desk-stage[data-split='true'] .top-companion-anchor");
    expect(shellCss).toContain(".desk-stage[data-split='true'] .top-right-corner");
  });

  it('renders clickable buttons calling onInspectRun for run_alert, run_-prefixed, and run-matched reminders', () => {
    const copy = getCopy('zh-CN');
    const onInspectRun = vi.fn();
    const onInspectRequest = vi.fn();
    const onDismissReminder = vi.fn(async () => undefined);

    const matchedRun = makeRun({ id: 'custom_exec_9', title: '自定义执行任务' });

    render(
      <CompanionPanel
        open
        activeTab="requests"
        displayName="Ailora"
        presence="idle"
        progress="idle"
        liveVideoEnabled={false}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        routines={[]}
        runs={[matchedRun]}
        requests={[]}
        capsuleItems={[
          makeCapsuleItem({
            id: 'att_alert',
            kind: 'run_alert',
            ref_id: 'run_alert_1',
            title: '提醒一：任务已完成',
          }),
          makeCapsuleItem({
            id: 'att_digest_run_prefix',
            kind: 'digest',
            ref_id: 'run_digest_77',
            title: '提醒二：摘要对应后台运行',
          }),
        ]}
        digestItems={[
          makeCapsuleItem({
            id: 'att_digest_run_match',
            kind: 'digest',
            ref_id: 'custom_exec_9',
            title: '提醒三：匹配运行记录',
          }),
          makeCapsuleItem({
            id: 'att_plain_digest',
            kind: 'digest',
            ref_id: 'note_plain_1',
            title: '提醒四：纯文字提示',
          }),
        ]}
        identityDocs={[]}
        onChangeTab={() => undefined}
        onClose={() => undefined}
        onDismissReminder={onDismissReminder}
        onWhisperEditPortrait={() => undefined}
        onInspectRun={onInspectRun}
        onInspectRequest={onInspectRequest}
        onOpenIdentityDoc={() => undefined}
      />,
    );

    const reminders = screen.getByTestId('companion-reminders');

    // 1. kind === 'run_alert' -> clickable button
    const alertBtn = within(reminders).getByRole('button', { name: '提醒一：任务已完成' });
    fireEvent.click(alertBtn);
    expect(onInspectRun).toHaveBeenCalledWith('run_alert_1');

    // 2. kind === 'digest' with ref_id starting with 'run_' -> clickable button (never inert span)
    const prefixBtn = within(reminders).getByRole('button', { name: '提醒二：摘要对应后台运行' });
    expect(prefixBtn.tagName).toBe('BUTTON');
    fireEvent.click(prefixBtn);
    expect(onInspectRun).toHaveBeenCalledWith('run_digest_77');

    // 3. kind === 'digest' matching runs[] entry -> clickable button
    const matchBtn = within(reminders).getByRole('button', { name: '提醒三：匹配运行记录' });
    expect(matchBtn.tagName).toBe('BUTTON');
    fireEvent.click(matchBtn);
    expect(onInspectRun).toHaveBeenCalledWith('custom_exec_9');

    // 4. Plain non-run digest without linked request remains an inert span, with dismiss button intact.
    expect(within(reminders).queryByRole('button', { name: '提醒四：纯文字提示' })).toBeNull();
    expect(within(reminders).getByText('提醒四：纯文字提示')).toBeTruthy();
    expect(
      within(reminders).getByRole('button', {
        name: '知道了：划掉提醒「提醒二：摘要对应后台运行」',
      }),
    ).toBeTruthy();
  });

  it('unmounts top and bottom chrome in App immersive app stage on desktop and mobile, ignores Escape chrome reveal, restores on Split/Back, and prevents stale-closure overwrite on concurrent reminder dismissals', async () => {
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const nowIso = '2026-12-30T00:00:00.000Z';
    const board = makeBoard({ pinned_to_rail: 1 });
    const deferredDismiss: Array<{ id: string; resolve: (res: Response) => void }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
              motion_intensity: 'off',
              quiet_hours_enabled: true,
              quiet_hours_start: '00:00',
              quiet_hours_end: '00:00',
              proactive_reminders_enabled: true,
              max_proactive_per_day: 3,
              heartbeat_enabled: true,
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
        if (url.includes('/messages')) return jsonResponse({ items: [], next_cursor: null });
        if (url === '/api/boards') return jsonResponse({ items: [board] });
        if (url === '/api/attention/capsule') {
          return jsonResponse({
            user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
            capsule_items: [
              makeCapsuleItem({
                id: 'att_a',
                kind: 'run_alert',
                ref_id: 'run_a',
                title: '并发提醒甲',
              }),
              makeCapsuleItem({
                id: 'att_b',
                kind: 'run_alert',
                ref_id: 'run_b',
                title: '并发提醒乙',
              }),
            ],
            digest_items: [],
            pending_approvals: [],
          });
        }
        if (url === '/api/attention/dismiss' && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string };
          return new Promise<Response>((resolve) => {
            deferredDismiss.push({ id: body.id ?? '', resolve });
          });
        }
        if (url === '/api/routines') return jsonResponse({ built_in_sops: [], routines: [] });
        if (url === '/api/identity') return jsonResponse({ items: [] });
        if (
          url === '/api/runs' ||
          url === '/api/requests' ||
          url === '/api/goals' ||
          url === '/api/library' ||
          url === '/api/browser/sessions'
        ) {
          return jsonResponse({ items: [] });
        }
        if (url === '/api/mailbox') {
          return jsonResponse({
            configured: false,
            inbox: [],
            sent: [],
            summary: { unhandled_count: 0, inbox_count: 0, sent_count: 0 },
          });
        }
        return jsonResponse({});
      }),
    );

    const { container } = render(<App />);

    // Wait for desk hydration and open pinned board directly from bookmark ribbon.
    await waitFor(() => {
      expect(document.getElementById('topCompanionTrigger')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
    const ribbon = container.querySelector('.bookmark-ribbon') as HTMLElement;
    await waitFor(() => {
      expect(within(ribbon).getByRole('button', { name: board.title })).toBeTruthy();
    });
    fireEvent.click(within(ribbon).getByRole('button', { name: board.title }));

    const stage = container.querySelector('.desk-stage') as HTMLElement;
    expect(container.querySelector('.ailora-grain')).toBeNull();
    await waitFor(() => {
      expect(stage.getAttribute('data-immersive-app')).toBe('true');
      expect(stage.getAttribute('data-immersive-chrome-hidden')).toBe('true');
      expect(stage.getAttribute('data-split')).toBe('false');
      expect(container.querySelector('.top-companion-anchor')).toBeNull();
      expect(container.querySelector('.top-right-corner')).toBeNull();
      expect(container.querySelector('nav.mobile-bottom-nav')).toBeNull();
    });

    // Pressing Escape in full-screen app mode NEVER pops top chrome back.
    fireEvent.keyDown(window, { key: 'Escape' });
    await new Promise((r) => setTimeout(r, 30));
    expect(stage.getAttribute('data-immersive-chrome-hidden')).toBe('true');
    expect(container.querySelector('.top-companion-anchor')).toBeNull();
    expect(container.querySelector('.top-right-corner')).toBeNull();

    // Clicking Split (onToggleDock) restores top chrome, sets docked="true", and marks
    // data-split="true" + --ailora-split-left directly on .desk-stage so fixed top chrome aligns.
    fireEvent.click(screen.getByRole('button', { name: '并排对照' }));
    await waitFor(() => {
      expect(
        container.querySelector('section.workspace-surface')?.getAttribute('data-docked'),
      ).toBe('true');
      expect(stage.getAttribute('data-immersive-chrome-hidden')).toBe('false');
      expect(stage.getAttribute('data-split')).toBe('true');
      expect(container.querySelector('.top-companion-anchor')).toBeTruthy();
      expect(stage.style.getPropertyValue('--ailora-split-left')).toMatch(/%$/);
      expect(stage.style.getPropertyValue('--ailora-split-left-vw')).toMatch(/vw$/);
    });

    // Clicking Back exits immersive stage cleanly and keeps top chrome visible.
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await waitFor(() => {
      expect(stage.getAttribute('data-immersive-app')).toBeNull();
      expect(document.getElementById('topCompanionTrigger')).toBeTruthy();
    });

    // Open CompanionPanel -> Requests tab and fire two concurrent reminder dismissals.
    fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
    const panel = container.querySelector('aside.companion-panel') as HTMLElement;
    await waitFor(() => {
      expect(panel.getAttribute('data-open')).toBe('true');
    });
    fireEvent.click(within(panel).getByRole('tab', { name: '请示' }));

    const reminders = () => within(panel).getByTestId('companion-reminders');
    expect(within(reminders()).getByText('并发提醒甲')).toBeTruthy();
    expect(within(reminders()).getByText('并发提醒乙')).toBeTruthy();

    fireEvent.click(
      within(reminders()).getByRole('button', { name: '知道了：划掉提醒「并发提醒甲」' }),
    );
    fireEvent.click(
      within(reminders()).getByRole('button', { name: '知道了：划掉提醒「并发提醒乙」' }),
    );
    await waitFor(() => expect(deferredDismiss).toHaveLength(2));

    // Resolve the FIRST dismissal while the second is still in flight — att_b must NOT reappear!
    deferredDismiss[0]!.resolve(jsonResponse({ ok: true, dismissed: 1, dismissed_ids: ['att_a'] }));
    await waitFor(() => {
      expect(within(panel).queryByText('并发提醒甲')).toBeNull();
    });
    expect(within(panel).queryByText('并发提醒乙')).toBeNull();

    // Resolve the second dismissal cleanly.
    deferredDismiss[1]!.resolve(jsonResponse({ ok: true, dismissed: 1, dismissed_ids: ['att_b'] }));
    await waitFor(() => {
      expect(within(panel).queryByTestId('companion-reminders')).toBeNull();
    });
  });

  it('unmounts TopCompanionBar and MobileBottomNav on compact mobile (<= 639px) in immersive app stage and ignores Escape reveal', async () => {
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const prevInnerWidth = window.innerWidth;
    const prevMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.replace(/\s+/g, '').includes('max-width:639px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      })),
    });

    const nowIso = '2026-12-30T00:00:00.000Z';
    const board = makeBoard({ pinned_to_rail: 0 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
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
              motion_intensity: 'off',
              quiet_hours_enabled: true,
              quiet_hours_start: '00:00',
              quiet_hours_end: '00:00',
              proactive_reminders_enabled: true,
              max_proactive_per_day: 3,
              heartbeat_enabled: true,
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
        if (url.includes('/messages')) return jsonResponse({ items: [], next_cursor: null });
        if (url === '/api/boards') return jsonResponse({ items: [board] });
        if (url === '/api/attention/capsule') {
          return jsonResponse({
            user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
            capsule_items: [],
            digest_items: [],
            pending_approvals: [],
          });
        }
        if (url === '/api/routines') return jsonResponse({ built_in_sops: [], routines: [] });
        if (url === '/api/identity') return jsonResponse({ items: [] });
        if (
          url === '/api/runs' ||
          url === '/api/requests' ||
          url === '/api/goals' ||
          url === '/api/library' ||
          url === '/api/browser/sessions'
        ) {
          return jsonResponse({ items: [] });
        }
        if (url === '/api/mailbox') {
          return jsonResponse({
            configured: false,
            inbox: [],
            sent: [],
            summary: { unhandled_count: 0, inbox_count: 0, sent_count: 0 },
          });
        }
        return jsonResponse({});
      }),
    );

    try {
      const { container } = render(<App />);
      await waitFor(() => {
        expect(container.querySelector('nav.mobile-bottom-nav')).toBeTruthy();
      });
      const bottomNav = container.querySelector('nav.mobile-bottom-nav') as HTMLElement;
      fireEvent.click(within(bottomNav).getByRole('button', { name: '收藏' }));

      await waitFor(() => {
        const ws = container.querySelector('section.workspace-surface') as HTMLElement | null;
        expect(ws).toBeTruthy();
        expect(within(ws!).getAllByRole('button', { name: board.title }).length).toBeGreaterThan(0);
      });
      const collectionSurface = container.querySelector('section.workspace-surface') as HTMLElement;
      fireEvent.click(within(collectionSurface).getAllByRole('button', { name: board.title })[0]!);

      const stage = container.querySelector('.desk-stage') as HTMLElement;
      await waitFor(() => {
        expect(stage.getAttribute('data-immersive-app')).toBe('true');
        expect(stage.getAttribute('data-immersive-chrome-hidden')).toBe('true');
        expect(container.querySelector('nav.mobile-bottom-nav')).toBeNull();
        expect(container.querySelector('.top-companion-anchor')).toBeNull();
        expect(container.querySelector('.top-right-corner')).toBeNull();
        expect(container.querySelector('.mobile-mini-portrait-corner')).toBeNull();
      });

      // Escape never resurrects mobile chrome.
      fireEvent.keyDown(window, { key: 'Escape' });
      await new Promise((r) => setTimeout(r, 30));
      expect(stage.getAttribute('data-immersive-chrome-hidden')).toBe('true');
      expect(container.querySelector('nav.mobile-bottom-nav')).toBeNull();
      expect(container.querySelector('.top-right-corner')).toBeNull();

      // Back button is a pure circular icon button with title={board.title}.
      const backBtn = within(
        container.querySelector('.immersive-app-capsule-left') as HTMLElement,
      ).getByRole('button', { name: '返回' });
      expect(backBtn.getAttribute('title')).toBe(board.title);

      // Clicking Back restores Collection and remounts MobileBottomNav + top chrome.
      fireEvent.click(backBtn);
      await waitFor(() => {
        expect(stage.getAttribute('data-immersive-app')).toBeNull();
        expect(container.querySelector('nav.mobile-bottom-nav')).toBeTruthy();
        expect(container.querySelector('.top-right-corner')).toBeTruthy();
      });
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevInnerWidth });
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: prevMatchMedia,
      });
    }
  });

  it('restores protected reminders on partial dismiss-all and never emits unhandled rejections or nested ViewTransitions on docked Back', async () => {
    // 1. runCalmViewTransition swallows AbortError rejections on ready/updateCallbackDone/finished.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const origStartVT = (document as unknown as { startViewTransition?: unknown })
      .startViewTransition;
    const startVtSpy = vi.fn((cb: () => void) => {
      cb();
      return {
        ready: Promise.reject(new DOMException('Transition was skipped.', 'AbortError')),
        updateCallbackDone: Promise.resolve(),
        finished: Promise.reject(new DOMException('Transition was skipped.', 'AbortError')),
        skipTransition: () => undefined,
      };
    });
    Object.defineProperty(document, 'startViewTransition', {
      configurable: true,
      writable: true,
      value: startVtSpy,
    });
    const prevMotion = document.documentElement.dataset.motion;
    document.documentElement.dataset.motion = 'full';
    try {
      let ran = false;
      let finishedCalled = false;
      runCalmViewTransition(
        () => {
          ran = true;
        },
        () => {
          finishedCalled = true;
        },
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(ran).toBe(true);
      expect(finishedCalled).toBe(true);
      expect(unhandled).toHaveLength(0);

      // 2. Clicking Back while docked in CollectionWorkspace invokes startViewTransition at most once (no nesting).
      startVtSpy.mockClear();
      const copy = getCopy('zh-CN');
      const board = makeBoard();
      const onSelectBoard = vi.fn();
      const onToggleDock = vi.fn(() => {
        runCalmViewTransition(() => undefined);
      });
      const dockedView = render(
        <CollectionWorkspace
          copy={copy}
          locale="zh-CN"
          timezone="Asia/Shanghai"
          resolvedTheme="cotton-paper"
          docked
          allowDockSplit
          boards={[board]}
          libraryItems={[]}
          selectedBoardId={board.id}
          onSelectBoard={onSelectBoard}
          onSelectItem={vi.fn()}
          onToggleDock={onToggleDock}
          onCiteToChat={vi.fn()}
          onUploadFile={vi.fn(async () => undefined)}
          onUpdateLibraryItem={vi.fn(async () => undefined)}
          onDeleteLibraryItem={vi.fn(async () => undefined)}
          onPatchBoard={vi.fn(async () => undefined)}
          onReorderBoards={vi.fn(async () => undefined)}
          onDeleteBoard={vi.fn(async () => undefined)}
        />,
      );
      fireEvent.click(within(dockedView.container).getByRole('button', { name: copy.backLabel }));
      expect(onSelectBoard).toHaveBeenCalledWith(null);
      expect(onToggleDock).toHaveBeenCalledTimes(1);
      expect(startVtSpy).toHaveBeenCalledTimes(1);
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toHaveLength(0);
      dockedView.unmount();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      if (origStartVT === undefined) {
        delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
      } else {
        Object.defineProperty(document, 'startViewTransition', {
          configurable: true,
          writable: true,
          value: origStartVT,
        });
      }
      if (prevMotion === undefined) delete document.documentElement.dataset.motion;
      else document.documentElement.dataset.motion = prevMotion;
    }

    // 3. Partial dismiss-all (all: true) restores protected reminders not in server dismissed_ids.
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const nowIso = '2026-12-30T00:00:00.000Z';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
              motion_intensity: 'off',
              quiet_hours_enabled: true,
              quiet_hours_start: '00:00',
              quiet_hours_end: '00:00',
              proactive_reminders_enabled: true,
              max_proactive_per_day: 3,
              heartbeat_enabled: true,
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
        if (url.includes('/messages')) return jsonResponse({ items: [], next_cursor: null });
        if (url === '/api/attention/capsule') {
          return jsonResponse({
            user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
            capsule_items: [
              makeCapsuleItem({
                id: 'att_normal',
                kind: 'run_alert',
                ref_id: 'run_norm',
                title: '普通可划掉提醒',
              }),
              makeCapsuleItem({
                id: 'att_protected',
                kind: 'digest',
                ref_id: 'trash_reminder:1',
                title: '受保护提醒不可丢失',
              }),
            ],
            digest_items: [],
            pending_approvals: [],
          });
        }
        if (url === '/api/attention/dismiss' && method === 'POST') {
          return jsonResponse({ ok: true, dismissed: 1, dismissed_ids: ['att_normal'] });
        }
        if (url === '/api/routines') return jsonResponse({ built_in_sops: [], routines: [] });
        if (url === '/api/identity') return jsonResponse({ items: [] });
        if (
          url === '/api/boards' ||
          url === '/api/runs' ||
          url === '/api/requests' ||
          url === '/api/goals' ||
          url === '/api/library' ||
          url === '/api/browser/sessions'
        ) {
          return jsonResponse({ items: [] });
        }
        if (url === '/api/mailbox') {
          return jsonResponse({
            configured: false,
            inbox: [],
            sent: [],
            summary: { unhandled_count: 0, inbox_count: 0, sent_count: 0 },
          });
        }
        return jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    await waitFor(() => {
      expect(document.getElementById('topCompanionTrigger')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
    fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
    const panel = container.querySelector('aside.companion-panel') as HTMLElement;
    await waitFor(() => {
      expect(panel.getAttribute('data-open')).toBe('true');
    });
    fireEvent.click(within(panel).getByRole('tab', { name: '请示' }));

    const reminders = () => within(panel).getByTestId('companion-reminders');
    expect(within(reminders()).getByText('普通可划掉提醒')).toBeTruthy();
    expect(within(reminders()).getByText('受保护提醒不可丢失')).toBeTruthy();

    fireEvent.click(within(reminders()).getByRole('button', { name: '全部已读' }));

    // att_normal is dismissed, while att_protected (absent from dismissed_ids) is restored immediately!
    await waitFor(() => {
      expect(within(panel).queryByText('普通可划掉提醒')).toBeNull();
      expect(within(panel).getByText('受保护提醒不可丢失')).toBeTruthy();
    });
  });

  it('tracks server-confirmed dismissed reminder ids across overlapping single and dismiss-all requests', async () => {
    vi.spyOn(AiloraWsMultiplexer.prototype, 'connect').mockImplementation(() => undefined);
    vi.spyOn(AiloraWsMultiplexer.prototype, 'disconnect').mockImplementation(() => undefined);
    const nowIso = '2026-12-30T00:00:00.000Z';
    const pendingRequests: Array<{
      body: { id?: string; all?: boolean };
      resolve: (res: Response) => void;
    }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
              motion_intensity: 'off',
              quiet_hours_enabled: true,
              quiet_hours_start: '00:00',
              quiet_hours_end: '00:00',
              proactive_reminders_enabled: true,
              max_proactive_per_day: 3,
              heartbeat_enabled: true,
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
        if (url.includes('/messages')) return jsonResponse({ items: [], next_cursor: null });
        if (url === '/api/attention/capsule') {
          return jsonResponse({
            user_state: { timezone: 'Asia/Shanghai', locale: 'zh-CN', memory_paused: 0 },
            capsule_items: [
              makeCapsuleItem({
                id: 'att_overlap_1',
                kind: 'run_alert',
                ref_id: 'run_o1',
                title: '重叠提醒甲',
              }),
              makeCapsuleItem({
                id: 'att_overlap_2',
                kind: 'run_alert',
                ref_id: 'run_o2',
                title: '重叠提醒乙',
              }),
              makeCapsuleItem({
                id: 'att_overlap_protected',
                kind: 'digest',
                ref_id: 'trash_reminder:overlap',
                title: '重叠受保护提醒',
              }),
            ],
            digest_items: [],
            pending_approvals: [],
          });
        }
        if (url === '/api/attention/dismiss' && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string; all?: boolean };
          return new Promise<Response>((resolve) => {
            pendingRequests.push({ body, resolve });
          });
        }
        if (url === '/api/routines') return jsonResponse({ built_in_sops: [], routines: [] });
        if (url === '/api/identity') return jsonResponse({ items: [] });
        if (
          url === '/api/boards' ||
          url === '/api/runs' ||
          url === '/api/requests' ||
          url === '/api/goals' ||
          url === '/api/library' ||
          url === '/api/browser/sessions'
        ) {
          return jsonResponse({ items: [] });
        }
        if (url === '/api/mailbox') {
          return jsonResponse({
            configured: false,
            inbox: [],
            sent: [],
            summary: { unhandled_count: 0, inbox_count: 0, sent_count: 0 },
          });
        }
        return jsonResponse({});
      }),
    );

    const { container } = render(<App />);
    await waitFor(() => {
      expect(document.getElementById('topCompanionTrigger')).toBeTruthy();
    });
    fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
    fireEvent.click(document.getElementById('topCompanionTrigger') as HTMLButtonElement);
    const panel = container.querySelector('aside.companion-panel') as HTMLElement;
    await waitFor(() => {
      expect(panel.getAttribute('data-open')).toBe('true');
    });
    fireEvent.click(within(panel).getByRole('tab', { name: '请示' }));

    const reminders = () => within(panel).getByTestId('companion-reminders');
    fireEvent.click(
      within(reminders()).getByRole('button', { name: '知道了：划掉提醒「重叠提醒甲」' }),
    );
    fireEvent.click(within(reminders()).getByRole('button', { name: '全部已读' }));
    await waitFor(() => expect(pendingRequests).toHaveLength(2));

    // Dismiss-all finishes FIRST and confirms att_overlap_1 + att_overlap_2 (leaving protected).
    pendingRequests[1]!.resolve(
      jsonResponse({ ok: true, dismissed: 2, dismissed_ids: ['att_overlap_1', 'att_overlap_2'] }),
    );
    await waitFor(() => {
      expect(within(panel).getByText('重叠受保护提醒')).toBeTruthy();
      expect(within(panel).queryByText('重叠提醒甲')).toBeNull();
      expect(within(panel).queryByText('重叠提醒乙')).toBeNull();
    });

    // Single dismiss for att_overlap_1 finishes SECOND with empty dismissed_ids because dismiss-all
    // already cleared it on the server; att_overlap_1 must NOT be restored!
    pendingRequests[0]!.resolve(jsonResponse({ ok: true, dismissed: 0, dismissed_ids: [] }));
    await waitFor(() => {
      expect(within(panel).queryByText('重叠提醒甲')).toBeNull();
      expect(within(panel).queryByText('重叠提醒乙')).toBeNull();
      expect(within(panel).getByText('重叠受保护提醒')).toBeTruthy();
    });
  });

  it('waits for cold uncached single-file HTML item raw text before mounting SandboxedHtmlFrame and ignores stale fetches', async () => {
    const copy = getCopy('zh-CN');
    const htmlItemA = makeLibraryItem({ id: 'lib_cold_a', title: '冷启动单页甲.html' });
    const htmlItemB = makeLibraryItem({ id: 'lib_cold_b', title: '冷启动单页乙.html' });

    const deferredById = new Map<string, (html: string) => void>();
    vi.spyOn(ailoraApi, 'getLibraryRawText').mockImplementation(
      (id) =>
        new Promise<string>((resolve) => {
          deferredById.set(id, resolve);
        }),
    );
    vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1200,
      bottom: 800,
      width: 1200,
      height: 800,
      toJSON: () => ({}),
    });

    const commonProps = {
      copy,
      locale: 'zh-CN' as const,
      timezone: 'Asia/Shanghai',
      resolvedTheme: 'cotton-paper' as const,
      docked: false,
      allowDockSplit: true,
      boards: [],
      libraryItems: [htmlItemA, htmlItemB],
      onSelectBoard: vi.fn(),
      onSelectItem: vi.fn(),
      onToggleDock: vi.fn(),
      onCiteToChat: vi.fn(),
      onUploadFile: vi.fn(async () => undefined),
      onUpdateLibraryItem: vi.fn(async () => undefined),
      onDeleteLibraryItem: vi.fn(async () => undefined),
      onPatchBoard: vi.fn(async () => undefined),
      onReorderBoards: vi.fn(async () => undefined),
      onDeleteBoard: vi.fn(async () => undefined),
    };

    // 1. Cold open of htmlItemA: while raw text is still loading, NO iframe mounts with placeholder "…".
    const view = render(
      <CollectionWorkspace {...commonProps} selectedBoardId={null} selectedItemId={htmlItemA.id} />,
    );
    expect(view.container.querySelector('iframe.collection-preview-frame')).toBeNull();
    const loadingBox = view.container.querySelector('.bundle-preview-loading');
    expect(loadingBox?.getAttribute('aria-busy')).toBe('true');

    // 2. Switch quickly to htmlItemB before htmlItemA resolves; stale htmlItemA response must be ignored.
    view.rerender(
      <CollectionWorkspace {...commonProps} selectedBoardId={null} selectedItemId={htmlItemB.id} />,
    );
    expect(view.container.querySelector('iframe.collection-preview-frame')).toBeNull();
    deferredById.get(htmlItemA.id)?.('<!doctype html><html><body>STALE_A</body></html>');
    await new Promise((r) => setTimeout(r, 15));
    expect(view.container.querySelector('iframe.collection-preview-frame')).toBeNull();

    // 3. Resolving htmlItemB mounts the iframe cleanly ONCE with the real HTML (zero placeholder "…").
    deferredById.get(htmlItemB.id)?.(
      '<!doctype html><html><body style="background:#0b1020"><main>READY_B</main></body></html>',
    );
    await waitFor(() => {
      const iframe = view.container.querySelector(
        'iframe.collection-preview-frame',
      ) as HTMLIFrameElement | null;
      expect(iframe).not.toBeNull();
      const srcDoc = iframe!.getAttribute('srcdoc') ?? '';
      expect(srcDoc).toContain('READY_B');
      expect(srcDoc).not.toContain('STALE_A');
      expect(srcDoc).not.toContain('<p style="opacity:0.6">…</p>');
    });
  });

  it('hardens immersive rename popover: empty/in-flight guards, inline role="alert" error, capture Escape isolation, and focus restore to overflow trigger', async () => {
    const copy = getCopy('zh-CN');
    const board = makeBoard();
    let rejectSave!: (err: Error) => void;
    let patchMode: 'pending' | 'resolve' = 'pending';
    const onPatchBoard = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          if (patchMode === 'resolve') {
            resolve();
            return;
          }
          rejectSave = reject;
        }),
    );

    const view = render(
      <CollectionWorkspace
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        resolvedTheme="cotton-paper"
        docked={false}
        allowDockSplit
        boards={[board]}
        libraryItems={[]}
        selectedBoardId={board.id}
        onSelectBoard={vi.fn()}
        onSelectItem={vi.fn()}
        onToggleDock={vi.fn()}
        onCiteToChat={vi.fn()}
        onUploadFile={vi.fn(async () => undefined)}
        onUpdateLibraryItem={vi.fn(async () => undefined)}
        onDeleteLibraryItem={vi.fn(async () => undefined)}
        onPatchBoard={onPatchBoard}
        onReorderBoards={vi.fn(async () => undefined)}
        onDeleteBoard={vi.fn(async () => undefined)}
      />,
    );

    const overflowBtn = within(view.container).getByRole('button', {
      name: copy.collection.manageCollectionAria,
    }) as HTMLButtonElement;
    const openRenamePopover = () => {
      fireEvent.click(overflowBtn);
      fireEvent.click(
        within(within(view.container).getByRole('menu')).getByRole('menuitem', {
          name: copy.branchRename,
        }),
      );
      const popover = within(view.container).getByTestId('immersive-rename-popover');
      const input = within(popover).getByRole('textbox', {
        name: copy.fieldTitleLabel,
      }) as HTMLInputElement;
      const cancelBtn = within(popover).getByRole('button', {
        name: copy.cancelAction,
      }) as HTMLButtonElement;
      const saveBtn = within(popover).getByRole('button', {
        name: copy.docSaveBtn,
      }) as HTMLButtonElement;
      return { popover, input, cancelBtn, saveBtn };
    };

    const outerEscapeSpy = vi.fn();
    const onOuterKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') outerEscapeSpy(e.target);
    };
    window.addEventListener('keydown', onOuterKeyDown);

    try {
      // 1. Disabled on empty/whitespace + in-flight double-submit guard
      const first = openRenamePopover();
      fireEvent.change(first.input, { target: { value: '   ' } });
      expect(first.saveBtn.disabled).toBe(true);
      fireEvent.submit(first.input.closest('form')!);
      expect(onPatchBoard).not.toHaveBeenCalled();
      expect(within(view.container).getByTestId('immersive-rename-popover')).toBeTruthy();

      fireEvent.change(first.input, { target: { value: '双提交保护标题' } });
      expect(first.saveBtn.disabled).toBe(false);
      fireEvent.submit(first.input.closest('form')!);
      fireEvent.submit(first.input.closest('form')!);
      expect(onPatchBoard).toHaveBeenCalledTimes(1);

      await waitFor(() => {
        expect(first.input.disabled).toBe(true);
        expect(first.cancelBtn.disabled).toBe(true);
        expect(first.saveBtn.disabled).toBe(true);
      });

      // Escape while saving neither closes the popover nor leaks to outer window Escape listeners
      fireEvent.keyDown(first.input, { key: 'Escape' });
      expect(within(view.container).getByTestId('immersive-rename-popover')).toBeTruthy();
      expect(outerEscapeSpy).not.toHaveBeenCalled();

      // 2. API failure renders inline role="alert" inside popover without .immersive-app-error-banner
      rejectSave(new Error('network error'));
      await waitFor(() => {
        const inlineAlert = within(first.popover).getByRole('alert');
        expect(inlineAlert.tagName).toBe('P');
        expect(inlineAlert.className).toContain('immersive-rename-error');
        expect(inlineAlert.textContent).toBe(copy.collectionActionFailed);
      });
      expect(view.container.querySelector('.immersive-app-error-banner')).toBeNull();
      expect(first.input.disabled).toBe(false);
      expect(first.cancelBtn.disabled).toBe(false);
      expect(first.saveBtn.disabled).toBe(false);

      // Editing clears inline error
      fireEvent.change(first.input, { target: { value: '重新输入标题' } });
      expect(within(first.popover).queryByRole('alert')).toBeNull();

      // 3 & 4. Escape on Cancel button stops propagation, does not trigger outer listener, restores focus to `···`
      first.cancelBtn.focus();
      expect(document.activeElement).toBe(first.cancelBtn);
      fireEvent.keyDown(first.cancelBtn, { key: 'Escape' });
      expect(within(view.container).queryByTestId('immersive-rename-popover')).toBeNull();
      expect(outerEscapeSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(overflowBtn);

      // Escape on Save button also stops propagation and restores focus to `···`
      const second = openRenamePopover();
      second.saveBtn.focus();
      expect(document.activeElement).toBe(second.saveBtn);
      fireEvent.keyDown(second.saveBtn, { key: 'Escape' });
      expect(within(view.container).queryByTestId('immersive-rename-popover')).toBeNull();
      expect(outerEscapeSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(overflowBtn);

      // Clicking Cancel restores focus to `···`
      const third = openRenamePopover();
      fireEvent.click(third.cancelBtn);
      expect(within(view.container).queryByTestId('immersive-rename-popover')).toBeNull();
      expect(document.activeElement).toBe(overflowBtn);

      // Successful Save closes popover and restores focus to `···`
      patchMode = 'resolve';
      const fourth = openRenamePopover();
      fireEvent.change(fourth.input, { target: { value: '保存成功标题' } });
      fireEvent.submit(fourth.input.closest('form')!);
      await waitFor(() => {
        expect(onPatchBoard).toHaveBeenCalledWith(board.id, { title: '保存成功标题' });
        expect(within(view.container).queryByTestId('immersive-rename-popover')).toBeNull();
      });
      expect(document.activeElement).toBe(overflowBtn);
    } finally {
      window.removeEventListener('keydown', onOuterKeyDown);
    }
  });

  it('scopes ::view-transition-group(root) suppression to fullscreen immersive stage and isolates hidden container pointer-events', () => {
    const systemCss = readFileSync(resolve(WEB_ROOT, 'src/styles/desk-system.css'), 'utf8');
    const shellCss = readFileSync(resolve(WEB_ROOT, 'src/styles/desk-shell.css'), 'utf8');
    const panelsCss = readFileSync(resolve(WEB_ROOT, 'src/styles/desk-panels.css'), 'utf8');

    // View-transition suppression is scoped to :root[data-immersive-stage='true'] (not global root),
    // keeping AnimatedThemeToggler's 520ms reveal intact while ensuring 0 fullscreen pointer interception.
    expect(systemCss).toMatch(
      /:root\[data-immersive-stage='true'\]::view-transition-group\(root\)\s*\{\s*animation:\s*none;\s*\}/,
    );
    expect(systemCss).not.toMatch(/^\s*::view-transition-group\(root\)\s*\{/m);
    expect(systemCss).toContain(":root[data-immersive-stage='true']::view-transition,");
    expect(systemCss).toContain('pointer-events: none;');

    // Hidden containers explicitly neutralize descendant pointer-events so no child can pierce through.
    expect(shellCss).toContain('.top-companion-anchor > :not(.bookmark-ribbon-shell)');
    expect(shellCss).toContain(".bookmark-ribbon[data-open='false'] *");
    expect(shellCss).toContain(".bookmark-ribbon[aria-hidden='true'] *");
    expect(shellCss).toContain(".chat-scroll[data-selection-active='true'] .bubble-actions *");
    expect(panelsCss).toContain(".companion-panel[data-open='false'] *");
    expect(panelsCss).toContain(".companion-panel[aria-hidden='true'] *");
    expect(panelsCss).toContain(
      ".desk-stage[data-immersive-chrome-hidden='true'] .top-companion-anchor *",
    );

    // Runtime toggling: fullscreen immersive board sets data-immersive-stage="true",
    // split/docked clears it, gallery clears it, and unmount cleans up cleanly.
    const copy = getCopy('zh-CN');
    const board = makeBoard();
    const commonProps = {
      copy,
      locale: 'zh-CN' as const,
      timezone: 'Asia/Shanghai',
      resolvedTheme: 'cotton-paper' as const,
      allowDockSplit: true,
      boards: [board],
      libraryItems: [],
      onSelectBoard: vi.fn(),
      onSelectItem: vi.fn(),
      onToggleDock: vi.fn(),
      onCiteToChat: vi.fn(),
      onUploadFile: vi.fn(async () => undefined),
      onUpdateLibraryItem: vi.fn(async () => undefined),
      onDeleteLibraryItem: vi.fn(async () => undefined),
      onPatchBoard: vi.fn(async () => undefined),
      onReorderBoards: vi.fn(async () => undefined),
      onDeleteBoard: vi.fn(async () => undefined),
    };

    const view = render(
      <CollectionWorkspace {...commonProps} docked={false} selectedBoardId={null} />,
    );
    expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

    view.rerender(
      <CollectionWorkspace {...commonProps} docked={false} selectedBoardId={board.id} />,
    );
    expect(document.documentElement.dataset.immersiveStage).toBe('true');

    view.rerender(<CollectionWorkspace {...commonProps} docked selectedBoardId={board.id} />);
    expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

    view.rerender(
      <CollectionWorkspace {...commonProps} docked={false} selectedBoardId={board.id} />,
    );
    expect(document.documentElement.dataset.immersiveStage).toBe('true');

    view.unmount();
    expect(document.documentElement.dataset.immersiveStage).toBeUndefined();
  });

  it('never leaks data-immersive-stage on throwing update/onToggleDock, overlapping transitions, or dock toggle no-op', async () => {
    const origStartViewTransition = (
      document as Document & {
        startViewTransition?: (cb: () => void) => {
          ready?: Promise<void>;
          updateCallbackDone?: Promise<void>;
          finished?: Promise<void>;
        };
      }
    ).startViewTransition;
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    const origMotion = document.documentElement.dataset.motion;
    document.documentElement.dataset.motion = 'full';

    try {
      // 1. runCalmViewTransition fallback branch calls afterFinish once even when update() throws
      (document as unknown as Record<string, unknown>).startViewTransition = undefined;
      const fallbackFinish = vi.fn();
      expect(() =>
        runCalmViewTransition(() => {
          throw new Error('sync fallback boom');
        }, fallbackFinish),
      ).toThrow('sync fallback boom');
      expect(fallbackFinish).toHaveBeenCalledTimes(1);

      // 2. startViewTransition throwing before invoking callback falls back once and calls afterFinish once
      const catchFinish = vi.fn();
      const catchUpdate = vi.fn(() => {
        throw new Error('catch fallback boom');
      });
      (document as unknown as Record<string, unknown>).startViewTransition = () => {
        throw new Error('unsupported view transition');
      };
      expect(() => runCalmViewTransition(catchUpdate, catchFinish)).toThrow('catch fallback boom');
      expect(catchUpdate).toHaveBeenCalledTimes(1);
      expect(catchFinish).toHaveBeenCalledTimes(1);

      // 3. startViewTransition invoking callback synchronously which throws does NOT double-invoke update()
      const syncCallbackFinish = vi.fn();
      const syncCallbackUpdate = vi.fn(() => {
        throw new Error('callback sync boom');
      });
      (document as unknown as Record<string, unknown>).startViewTransition = (cb: () => void) => {
        cb();
        return { finished: Promise.resolve() };
      };
      expect(() => runCalmViewTransition(syncCallbackUpdate, syncCallbackFinish)).toThrow(
        'callback sync boom',
      );
      expect(syncCallbackUpdate).toHaveBeenCalledTimes(1);
      expect(syncCallbackFinish).toHaveBeenCalledTimes(1);

      // 4. Overlapping runScopedImmersiveTransition calls: #1 abort settling must NOT strip #2's attribute
      type DeferredTransition = { resolve: () => void; reject: (err: unknown) => void };
      const transitions: DeferredTransition[] = [];
      (document as unknown as Record<string, unknown>).startViewTransition = (cb: () => void) => {
        cb();
        let resolve!: () => void;
        let reject!: (err: unknown) => void;
        const finished = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        transitions.push({ resolve, reject });
        return { ready: Promise.resolve(), updateCallbackDone: Promise.resolve(), finished };
      };

      const rafQueue = new Map<number, FrameRequestCallback>();
      let rafSeq = 0;
      const cancelSpy = vi.fn((id: number) => {
        rafQueue.delete(id);
      });
      window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        const id = ++rafSeq;
        rafQueue.set(id, cb);
        return id;
      }) as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = cancelSpy as typeof window.cancelAnimationFrame;

      let hookApi!: ReturnType<typeof useImmersiveStageTransition>;
      function TransitionHarness(props: {
        isImmersiveAppStage: boolean;
        docked: boolean;
        onToggleDock: () => void;
      }) {
        hookApi = useImmersiveStageTransition(props);
        return null;
      }

      const toggleNoop = vi.fn();
      const view = render(
        <TransitionHarness isImmersiveAppStage={false} docked={false} onToggleDock={toggleNoop} />,
      );
      expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

      // Throwing update inside runScopedImmersiveTransition must release lock & attribute immediately
      (document as unknown as Record<string, unknown>).startViewTransition = undefined;
      expect(() =>
        act(() => {
          hookApi.runScopedImmersiveTransition(() => {
            throw new Error('scoped boom');
          });
        }),
      ).toThrow('scoped boom');
      expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

      // Overlapping view transitions
      (document as unknown as Record<string, unknown>).startViewTransition = (cb: () => void) => {
        cb();
        let resolve!: () => void;
        let reject!: (err: unknown) => void;
        const finished = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        transitions.push({ resolve, reject });
        return { ready: Promise.resolve(), updateCallbackDone: Promise.resolve(), finished };
      };
      act(() => {
        hookApi.runScopedImmersiveTransition(() => undefined);
      });
      expect(document.documentElement.dataset.immersiveStage).toBe('true');

      act(() => {
        hookApi.runScopedImmersiveTransition(() => undefined);
      });
      expect(transitions.length).toBe(2);
      expect(document.documentElement.dataset.immersiveStage).toBe('true');

      // Transition #1 aborts while #2 is still active -> attribute must remain 'true'
      await act(async () => {
        transitions[0]!.reject(new DOMException('Aborted', 'AbortError'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.documentElement.dataset.immersiveStage).toBe('true');

      // Transition #2 settles -> attribute cleans up cleanly
      await act(async () => {
        transitions[1]!.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

      // 5. handleImmersiveToggleDock with docked=true: throwing onToggleDock cleans up immediately
      const throwingToggle = vi.fn(() => {
        throw new Error('dock toggle failed');
      });
      view.rerender(<TransitionHarness isImmersiveAppStage docked onToggleDock={throwingToggle} />);
      expect(document.documentElement.dataset.immersiveStage).toBeUndefined();
      expect(() =>
        act(() => {
          hookApi.handleImmersiveToggleDock();
        }),
      ).toThrow('dock toggle failed');
      expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

      // 6. handleImmersiveToggleDock with docked=true: no-op toggle cleans up on next animation frame
      view.rerender(<TransitionHarness isImmersiveAppStage docked onToggleDock={toggleNoop} />);
      act(() => {
        hookApi.handleImmersiveToggleDock();
      });
      expect(document.documentElement.dataset.immersiveStage).toBe('true');
      act(() => {
        for (const [id, cb] of [...rafQueue.entries()]) {
          rafQueue.delete(id);
          cb(16);
        }
      });
      expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

      // 7. handleImmersiveToggleDock with docked=false: throwing releases lock; rapid double click cancels prior RAF;
      // normal docked=false -> docked=true keeps attribute until RAF then cleans up cleanly.
      view.rerender(
        <TransitionHarness isImmersiveAppStage docked={false} onToggleDock={throwingToggle} />,
      );
      expect(document.documentElement.dataset.immersiveStage).toBe('true');
      expect(() =>
        act(() => {
          hookApi.handleImmersiveToggleDock();
        }),
      ).toThrow('dock toggle failed');
      // Still fullscreen, so attribute stays 'true', and lock is released so docking clears immediately:
      expect(document.documentElement.dataset.immersiveStage).toBe('true');
      view.rerender(<TransitionHarness isImmersiveAppStage docked onToggleDock={toggleNoop} />);
      expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

      // Fullscreen -> split transition: rapid double-click cancels prior RAF and cleans up once RAF runs
      const toggleToSplit = vi.fn(() => {
        view.rerender(<TransitionHarness isImmersiveAppStage docked onToggleDock={toggleNoop} />);
      });
      view.rerender(
        <TransitionHarness isImmersiveAppStage docked={false} onToggleDock={toggleNoop} />,
      );
      act(() => {
        hookApi.handleImmersiveToggleDock();
        hookApi.handleImmersiveToggleDock();
      });
      expect(cancelSpy).toHaveBeenCalled();

      view.rerender(
        <TransitionHarness isImmersiveAppStage docked={false} onToggleDock={toggleToSplit} />,
      );
      act(() => {
        hookApi.handleImmersiveToggleDock();
      });
      // Transition frame preserves attribute until RAF runs, then deletes it cleanly
      expect(document.documentElement.dataset.immersiveStage).toBe('true');
      expect(rafQueue.size).toBe(1);
      act(() => {
        for (const [id, cb] of [...rafQueue.entries()]) {
          rafQueue.delete(id);
          cb(32);
        }
      });
      expect(document.documentElement.dataset.immersiveStage).toBeUndefined();

      view.unmount();
    } finally {
      (document as unknown as Record<string, unknown>).startViewTransition =
        origStartViewTransition;
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      if (origMotion === undefined) {
        delete document.documentElement.dataset.motion;
      } else {
        document.documentElement.dataset.motion = origMotion;
      }
      delete document.documentElement.dataset.immersiveStage;
    }
  });
});

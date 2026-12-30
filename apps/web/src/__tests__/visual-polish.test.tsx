import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatStream } from '../components/ChatStream.js';
import { CollectionWorkspace } from '../components/CollectionWorkspace.js';
import {
  extractBoardCardPreview,
  formatCollectionDate,
  formatLibraryBytes,
  resolveBoardAccentTone,
  resolveItemFormatBadge,
} from '../components/collection-helpers.js';
import { ailoraApi } from '../lib/api.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import { getCopy } from '../lib/i18n.js';
import type { BoardRecord, LibraryItemRecord } from '../lib/types.js';

const readWebFile = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Batch 2.1 visual polish contracts', () => {
  it('keeps the chat scroll fade entirely above --chat-scroll-top and mobile ribbon clear of the corner', () => {
    const css = readWebFile('src/styles/desk-shell.css').replace(/\s+/g, ' ');
    // Base desktop mask reaches full ink 54px above --chat-scroll-top; mobile mask stays
    // fully transparent down to y=148px (below the live voice pill) and reaches full ink at --chat-scroll-top (172px).
    expect(css).toContain('var(--ailora-mask-ink) calc(var(--chat-scroll-top) - 54px)');
    expect(css).toContain('--chat-scroll-top: 172px;');
    expect(css).toContain('transparent calc(var(--chat-scroll-top) - 24px)');
    expect(css).toContain('var(--ailora-mask-ink) var(--chat-scroll-top)');
    expect(css).not.toContain('var(--ailora-mask-ink) calc(var(--chat-scroll-top) +');
    // Open desktop ribbon raises the shared top variable so content clears the ribbon; the mask
    // derives from that same variable (browser-level layout assertion lives in audit-ui).
    const ribbonOpenRules = [
      ...css.matchAll(
        /\.desk-dialogue-pane\[data-ribbon-open='true'\]\[data-compact-top='false'\] \.chat-scroll\s*\{([^}]*)\}/g,
      ),
    ];
    expect(ribbonOpenRules.length).toBeGreaterThanOrEqual(1);
    const desktopRibbonRule = ribbonOpenRules.find((match) =>
      match[1]?.includes('--chat-scroll-top: 256px;'),
    );
    expect(desktopRibbonRule?.[1]).toContain('transparent calc(var(--chat-scroll-top) - 12px)');
    expect(desktopRibbonRule?.[1]).toContain('var(--ailora-mask-ink) var(--chat-scroll-top)');
    // Scrolled content behind the open ribbon must be fully masked while the ribbon stays usable.
    expect(desktopRibbonRule?.[1]).toContain('mask-image: linear-gradient');
    // Closed/suppressed ribbon shell must not swallow pointer taps beneath the header.
    expect(css).toMatch(/\.bookmark-ribbon-shell \{[^}]*pointer-events: none;/);

    // 390px: left inset 12 + ribbon 252 = 264; corner (102px wide, 12px right inset) starts at 276.
    expect(css).toMatch(
      /\.top-companion-anchor\[data-compact='true'\] \{[^}]*max-width: calc\(100vw - 138px\);/,
    );
    expect(css).toMatch(
      /\.top-companion-anchor\[data-compact='true'\] \.bookmark-ribbon \{[^}]*max-width: calc\(100vw - 138px\);/,
    );
    expect(390 - 138 + 12 + 8).toBeLessThanOrEqual(390 - 12 - 102);
  });

  it('anchors reading progress to the non-scrolling shell top and shows a top scrim only when scrolled', () => {
    const panels = readWebFile('src/styles/desk-panels.css');
    const material = readWebFile('src/styles/desk-material.css');
    expect(panels).toMatch(/\.workspace-shell\s*\{[^}]*position: relative;/);
    expect(material).toMatch(
      /\.reading-progress\s*\{[^}]*position: absolute;[^}]*top: 0;[^}]*left: 0;[^}]*right: 0;/,
    );
    expect(material).not.toMatch(/\.reading-progress\s*\{[^}]*position: sticky;/);
    expect(material).toContain(".workspace-surface[data-scrolled='true'] ~ .workspace-top-scrim");
    expect(material).toContain('var(--ailora-surface-canvas) 0%');
    expect(material).toContain('var(--ailora-surface-paper) 0%');
  });

  it('gates dark-theme highlights, portrait blending, solo delivery cards and editor polish in CSS', () => {
    const material = readWebFile('src/styles/desk-material.css');
    const shell = readWebFile('src/styles/desk-shell.css');
    const panels = readWebFile('src/styles/desk-panels.css');
    expect(material).toContain(".bubble-row[data-solo-card='true'] .bubble-paper");
    expect(material).toMatch(
      /\.bubble-row\[data-solo-card='true'\] \.bubble-paper\s*\{[^}]*background: transparent;[^}]*box-shadow: none;/,
    );
    expect(material).toContain(
      ":root[data-theme='midnight-study'] .top-companion-media-wrap::after",
    );
    expect(material).toContain(":root[data-theme='ink-slate'] .top-companion-media-wrap::after");
    // Dark portrait blending is applied once on the media elements, never compounded on the stack.
    expect(shell).toMatch(
      /:root\[data-theme='midnight-study'\] \.companion-portrait-media,\s*:root\[data-theme='ink-slate'\] \.companion-portrait-media \{[^}]*filter: brightness\(0\.93\) saturate\(0\.92\) sepia\(0\.06\);/,
    );
    expect(material).not.toContain('.top-companion-media-wrap .portrait-layer-stack');
    expect(material).not.toContain('.top-companion-media-wrap > img');
    expect(material).toMatch(/\.composer-voice-inline\s*\{[^}]*display: flex;/);
    expect(material).not.toContain('.composer-ribbon-slot');
    expect(material).toContain('resize: none !important;');
    expect(material).toContain('.collection-code-reader > .ailora-md-pre');
    expect(material).toContain(".collection-code-reader[data-overflow='true']");
    expect(material).toContain('.collection-editor-split > .collection-split-preview');
    expect(material).toContain('.collection-app-cover');
    expect(material).toContain('.collection-pin-badge');
    expect(material).toMatch(/\.collection-format-toolbar\s*\{[^}]*flex-wrap: wrap;/);
    expect(material).not.toMatch(/\.collection-format-toolbar\s*\{[^}]*overflow-x: auto;/);
    // Card actions are legible at rest so the app card footer is not an empty reserved row.
    expect(panels).toMatch(/\.collection-card-actions\s*\{[^}]*opacity: 0\.62;/);
    const settings = readWebFile('src/styles/desk-settings.css');
    expect(settings).toContain('.settings-search-input:focus-visible');
    expect(settings).not.toMatch(/\.settings-search-input:focus\s*\{/);
    const composerSource = readWebFile('src/components/ComposerDock.tsx');
    expect(composerSource).not.toContain('MicrophoneSlash');
    expect(composerSource).not.toContain('composer-voice-cancel');
    expect(composerSource).toContain('data-recording=');
    const chatSource = readWebFile('src/components/ChatStream.tsx');
    expect(chatSource).toContain('const contentResized');
    expect(chatSource).toContain('const viewportResized');
  });

  it('extracts lightweight board previews and item metadata without new queries', () => {
    expect(
      extractBoardCardPreview({
        html: '<style>.x{color:red}</style><h2>山居 &amp; 四时</h2><p>把一日的山色收进一页纸里。</p><script>evil()</script>',
      }),
    ).toEqual({
      heading: '山居 & 四时',
      body: '把一日的山色收进一页纸里。',
    });
    expect(extractBoardCardPreview({ summary: '安静素净的六篇短随笔书册。' })).toEqual({
      heading: '',
      body: '安静素净的六篇短随笔书册。',
    });
    expect(resolveBoardAccentTone('计算小工具')).toBe('indigo');
    expect(resolveBoardAccentTone('素笺三篇')).toBe('seal');
    expect(resolveBoardAccentTone('待办清单')).toBe('sage');
    expect(formatLibraryBytes(128)).toBe('128 B');
    expect(formatLibraryBytes(2048)).toBe('2.0 KB');
    expect(formatLibraryBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatCollectionDate('2026-12-21T08:00:00.000Z', 'zh-CN', 'Asia/Shanghai')).toMatch(
      /12.*21/,
    );
    expect(
      resolveItemFormatBadge({
        id: 'x',
        source_run_id: null,
        title: '山居长卷.md',
        artifact_kind: 'markdown',
        mime_type: 'text/markdown',
        bytes: 10,
        created_at: '2026-12-21T08:00:00.000Z',
      }),
    ).toBe('MD');
    expect(
      resolveItemFormatBadge({
        id: 'x',
        source_run_id: null,
        title: '报告 2026.12.21',
        artifact_kind: 'markdown',
        mime_type: 'text/markdown',
        bytes: 10,
        created_at: '2026-12-21T08:00:00.000Z',
      }),
    ).toBe('MD');
    expect(
      resolveItemFormatBadge({
        id: 'x',
        source_run_id: null,
        title: 'notes v1.2',
        artifact_kind: 'markdown',
        mime_type: 'text/markdown',
        bytes: 10,
        created_at: '2026-12-21T08:00:00.000Z',
      }),
    ).toBe('MD');
    expect(
      resolveItemFormatBadge({
        id: 'x',
        source_run_id: null,
        title: 'records.csv',
        artifact_kind: 'file',
        mime_type: 'text/csv',
        bytes: 10,
        created_at: '2026-12-21T08:00:00.000Z',
      }),
    ).toBe('CSV');
  });

  it('renders dense Collection cards, readable source filter and workspace shell overlays', async () => {
    const now = '2026-12-21T08:00:00.000Z';
    const board: BoardRecord = {
      id: 'brd_cover',
      slug: 'shanju',
      title: '长卷 · 山居四时',
      icon: 'book',
      kind: 'html_app',
      pinned_to_rail: 1,
      sort_order: 0,
      entry_library_item_id: null,
      config_json: JSON.stringify({
        app_mode: 'interactive',
        html: '<style>.x{display:none}</style><h1>长卷 · 山居四时</h1><p>把一日的山色收进一页纸里。</p>',
      }),
      archived_to_home_at: null,
      updated_at: now,
    };
    const item: LibraryItemRecord = {
      id: 'lib_doc',
      source_run_id: null,
      title: '山居长卷.md',
      artifact_kind: 'markdown',
      mime_type: 'text/markdown',
      bytes: 2048,
      tags_json: JSON.stringify(['chat_attachment']),
      created_at: now,
    };
    const view = render(
      <CollectionWorkspace
        copy={getCopy('zh-CN')}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        resolvedTheme="cotton-paper"
        docked={false}
        boards={[board]}
        libraryItems={[item]}
        selectedBoardId={null}
        onSelectBoard={() => undefined}
        onToggleDock={() => undefined}
        onCiteToChat={() => undefined}
        onUploadFile={async () => undefined}
        onUpdateLibraryItem={async () => undefined}
        onDeleteLibraryItem={async () => undefined}
        onPatchBoard={async () => undefined}
        onReorderBoards={async () => undefined}
        onDeleteBoard={async () => undefined}
      />,
    );
    const shell = view.container.querySelector('.workspace-shell') as HTMLElement;
    expect(shell).toBeTruthy();
    expect(shell.querySelector(':scope > .reading-progress')).toBeTruthy();
    expect(shell.querySelector(':scope > .workspace-top-scrim')).toBeTruthy();
    expect(shell.querySelector('.workspace-surface')).toBeTruthy();

    const liveFrame = await waitFor(
      () => {
        const el = view.container.querySelector(
          'iframe.collection-app-cover-live-frame',
        ) as HTMLIFrameElement | null;
        expect(el).toBeTruthy();
        return el!;
      },
      { timeout: 1000 },
    );
    expect(liveFrame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(liveFrame.getAttribute('srcdoc')).toContain('把一日的山色收进一页纸里。');
    const sourceTrigger = within(view.container).getByRole('button', { name: /按来源筛选/ });
    expect(sourceTrigger.textContent).toContain('全部');
    fireEvent.click(sourceTrigger);
    fireEvent.click(within(view.container).getByRole('button', { name: '列表视图' }));
    expect(within(view.container).getByText('置顶')).toBeTruthy();
    expect(view.container.querySelector('.collection-pin-badge svg')).toBeTruthy();
    expect(view.container.querySelector('.collection-item-meta')?.textContent).toContain('MD');
    expect(view.container.querySelector('.collection-item-meta')?.textContent).toContain('2.0 KB');
    expect(view.container.querySelector('.collection-item-meta')?.textContent).toContain(
      '来自对话',
    );
  });

  it('marks a single-card delivery message as a solo card without the outer bubble frame', async () => {
    vi.spyOn(ailoraApi, 'getLibraryPreview').mockRejectedValue(new Error('offline'));
    const copy = getCopy('zh-CN');
    const message = {
      id: 'msg_solo_delivery',
      thread_id: 'thread_main',
      role: 'ailora' as const,
      content_json: JSON.stringify({
        text: '',
        blocks: [
          {
            type: 'delivery_group',
            group_id: 'dg_solo',
            run_id: 'run_solo',
            items: [
              {
                library_item_id: 'lib_solo',
                title: '山居长卷.md',
                kind: 'markdown',
                mime_type: 'text/markdown',
                bytes: 2048,
              },
            ],
          },
        ],
      }),
      client_mutation_id: null,
      run_id: 'run_solo',
      unread: 0,
      created_at: '2026-12-21T08:00:00.000Z',
    };
    const view = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月二十一日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    const row = view.container.querySelector('.bubble-row') as HTMLElement;
    expect(row.getAttribute('data-solo-card')).toBe('true');
    expect(row.querySelectorAll('.deliverable-doc-card')).toHaveLength(1);
  });

  it('keeps the motion-intensity copy free of the orphaned final word', () => {
    expect(getSettingsCopy('zh-CN').settings.appearance.motionDesc).toBe(
      '调整声波丝带、卡片与转场的动势；系统开启「减少动态效果」时自动收敛。',
    );
  });
});

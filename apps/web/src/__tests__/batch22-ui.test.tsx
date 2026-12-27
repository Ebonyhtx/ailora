import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppIconPicker } from '../components/AppIconPicker.js';
import {
  AppSquircleIcon,
  deriveAppIconSpec,
  parseStoredAppIcon,
  resolveAppIconSpec,
  safeAppIconAssetId,
} from '../components/AppSquircleIcon.js';
import {
  CollectionWorkspace,
  resetCollectionPreviewCaches,
} from '../components/CollectionWorkspace.js';
import { ChatStream, resetBoardPreviewCache } from '../components/ChatStream.js';
import { ailoraApi } from '../lib/api.js';
import { useTiltSpotlight } from '../lib/use-tilt-spotlight.js';
import { TextMorph } from '../components/motion/TextMorph.js';
import { SlidingNumber } from '../components/motion/SlidingNumber.js';
import {
  AnimatedArrowUp,
  AnimatedBookmark,
  AnimatedChatCircle,
  AnimatedCheck,
  AnimatedCompass,
  AnimatedEye,
  AnimatedGearSix,
  AnimatedLock,
  AnimatedMagnifyingGlass,
  AnimatedMicrophone,
  AnimatedPlus,
  AnimatedSparkle,
  AnimatedTrash,
  AnimatedX,
} from '../components/motion/icons/index.js';
import { DeskSkeleton } from '../components/ui/DeskSkeleton.js';
import { Spinner } from '../components/ui/Spinner.js';
import { getCopy } from '../lib/i18n.js';
import { AiloraMotionProvider } from '../lib/motion-runtime.js';
import type { BoardRecord, LibraryItemRecord } from '../lib/types.js';

const readWebFile = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');

afterEach(() => {
  cleanup();
  resetBoardPreviewCache();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-motion');
});

function board(input: Partial<BoardRecord> & Pick<BoardRecord, 'id' | 'title'>): BoardRecord {
  return {
    slug: input.id.replace(/_/g, '-'),
    icon: 'check',
    kind: 'html_app',
    pinned_to_rail: 0,
    sort_order: 0,
    entry_library_item_id: null,
    workspace_thread_id: null,
    config_json: '{"html":"<p>app</p>"}',
    archived_to_home_at: null,
    updated_at: '2026-12-22T08:00:00.000Z',
    ...input,
  };
}

function item(
  input: Partial<LibraryItemRecord> & Pick<LibraryItemRecord, 'id' | 'title'>,
): LibraryItemRecord {
  return {
    source_run_id: null,
    artifact_kind: 'file',
    mime_type: 'text/markdown',
    bytes: 2048,
    created_at: '2026-12-22T08:00:00.000Z',
    ...input,
  };
}

describe('Batch 2.2 app squircle icons and picker', () => {
  it('derives distinct identities for existing apps and respects explicit stored specs', () => {
    const book = deriveAppIconSpec('素笺三篇');
    const scroll = deriveAppIconSpec('长卷 · 山居四时');
    expect(book).toEqual({ glyph: 'book', tone: 'celadon', finish: 'paper' });
    expect(scroll).toEqual({ glyph: 'scroll', tone: 'ochre', finish: 'paper' });
    expect(book.glyph).not.toBe(scroll.glyph);
    expect(deriveAppIconSpec('素笺三篇')).toEqual(book);

    const explicit = resolveAppIconSpec(
      board({
        id: 'brd_explicit',
        title: '素笺三篇',
        config_json: JSON.stringify({
          html: '<p>x</p>',
          app_icon: { glyph: 'leaf', tone: 'forest', finish: 'matte' },
        }),
      }),
    );
    expect(explicit).toEqual({ glyph: 'leaf', tone: 'forest', finish: 'matte' });
    const invalid = resolveAppIconSpec(
      board({
        id: 'brd_invalid',
        title: '素笺三篇',
        config_json: '{"app_icon":{"glyph":"rocket","tone":"neon","finish":"paper"}}',
      }),
    );
    expect(invalid).toEqual(book);
    expect(parseStoredAppIcon({ glyph: 'book', tone: 'celadon', finish: 'paper' })).toEqual(book);
    expect(
      parseStoredAppIcon({ glyph: 'book', tone: 'celadon', finish: 'paper', extra: 1 }),
    ).toBeNull();
  });

  it('renders squircle tones/finishes, safe library assets and falls back on image/unsafe asset errors', () => {
    const view = render(
      <AppSquircleIcon
        spec={{ glyph: 'scroll', tone: 'ochre', finish: 'paper', asset_id: 'lib_icon_asset' }}
        size={48}
        label="长卷图标"
      />,
    );
    const root = view.container.querySelector('[data-app-squircle="true"]') as HTMLElement;
    expect(root.getAttribute('role')).toBe('img');
    expect(root.getAttribute('aria-label')).toBe('长卷图标');
    expect(root.getAttribute('data-finish')).toBe('paper');
    expect(root.className).toContain('app-sq-tone-ochre');
    const img = root.querySelector('img.app-sq-asset') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/api/library/lib_icon_asset/raw');
    expect(
      safeAppIconAssetId({
        glyph: 'scroll',
        tone: 'ochre',
        finish: 'paper',
        asset_id: 'lib_icon_asset',
      }),
    ).toBe('lib_icon_asset');
    expect(
      safeAppIconAssetId({
        glyph: 'scroll',
        tone: 'ochre',
        finish: 'paper',
        asset_id: 'https://evil.test/x.png',
      }),
    ).toBeNull();
    fireEvent.error(img);
    expect(root.getAttribute('data-asset')).toBe('false');
    expect(root.getAttribute('data-clay')).toBe('true');
    const clayImg = root.querySelector('img.app-sq-clay-img') as HTMLImageElement;
    expect(clayImg.getAttribute('src')).toBe('/assets/app-icons/scroll.webp');
    fireEvent.error(clayImg);
    expect(root.getAttribute('data-clay')).toBe('false');
    expect(root.querySelector('svg.app-sq-glyph')).toBeTruthy();

    view.rerender(
      <AppSquircleIcon
        spec={{ glyph: 'book', tone: 'celadon', finish: 'gloss', asset_id: '../bad' } as never}
        size={28}
      />,
    );
    const fallback = view.container.querySelector('[data-app-squircle="true"]') as HTMLElement;
    expect(fallback.getAttribute('data-asset')).toBe('false');
    expect(fallback.getAttribute('data-glyph')).toBe('star');
    expect(fallback.querySelector('img.app-sq-clay-img')?.getAttribute('src')).toBe(
      '/assets/app-icons/star.webp',
    );
  });

  it('opens the icon picker, saves optimistically and rolls back with an error on failure', async () => {
    const copy = getCopy('zh-CN').collection;
    let rejectSave!: (reason?: unknown) => void;
    const onSave = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectSave = reject;
        }),
    );
    const view = render(
      <AiloraMotionProvider intensity="full">
        <AppIconPicker
          boardId="brd_pick"
          spec={{ glyph: 'book', tone: 'celadon', finish: 'paper' }}
          copy={copy}
          errorLabel="保存失败"
          onSave={onSave}
        />
      </AiloraMotionProvider>,
    );
    const trigger = view.getByRole('button', { name: copy.changeAppIcon });
    expect(trigger.className).toContain('icon-btn');
    await act(async () => {
      fireEvent.click(trigger);
    });
    const popup = document.querySelector('.app-icon-picker-popup') as HTMLElement;
    expect(popup).toBeTruthy();
    expect(within(popup).getByText(copy.iconPickerTitle)).toBeTruthy();
    const scrollButton = within(popup).getByRole('button', { name: copy.iconGlyphLabels.scroll });
    expect(scrollButton.className).toContain('app-icon-glyph-btn');
    await act(async () => {
      fireEvent.click(scrollButton);
    });
    expect(onSave).toHaveBeenCalledWith('brd_pick', {
      glyph: 'scroll',
      tone: 'celadon',
      finish: 'paper',
    });
    const preview = popup.querySelector('[data-app-squircle="true"]') as HTMLElement;
    expect(preview.getAttribute('data-glyph')).toBe('scroll');
    await act(async () => {
      rejectSave(new Error('network'));
    });
    await waitFor(() => {
      expect(
        (popup.querySelector('[data-app-squircle="true"]') as HTMLElement).getAttribute(
          'data-glyph',
        ),
      ).toBe('book');
      expect(within(popup).getByRole('alert').textContent).toBe('保存失败');
    });

    const toneButton = within(popup).getByRole('button', { name: copy.iconToneLabels.forest });
    const finishButton = within(popup).getByRole('button', { name: copy.iconFinishLabels.matte });
    expect(toneButton.className).toContain('app-icon-tone-btn');
    expect(finishButton.className).toContain('app-icon-finish-btn');
  });

  it('clears a stored asset_id when choosing a curated tone/glyph so preview and save switch to the glyph', async () => {
    const copy = getCopy('zh-CN').collection;
    const onSave = vi.fn(async () => undefined);
    const view = render(
      <AiloraMotionProvider intensity="full">
        <AppIconPicker
          boardId="brd_asset"
          spec={{
            glyph: 'scroll',
            tone: 'ochre',
            finish: 'paper',
            asset_id: 'lib_asset_1',
          }}
          copy={copy}
          errorLabel="保存失败"
          onSave={onSave}
        />
      </AiloraMotionProvider>,
    );
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: copy.changeAppIcon }));
    });
    const popup = document.querySelector('.app-icon-picker-popup') as HTMLElement;
    expect(popup.querySelector('img.app-sq-asset')).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(popup).getByRole('button', { name: copy.iconToneLabels.forest }));
    });
    expect(onSave).toHaveBeenCalledWith('brd_asset', {
      glyph: 'scroll',
      tone: 'forest',
      finish: 'paper',
    });
    const preview = popup.querySelector('[data-app-squircle="true"]') as HTMLElement;
    expect(preview.getAttribute('data-asset')).toBe('false');
    expect(preview.getAttribute('data-clay')).toBe('true');
    expect(preview.getAttribute('data-tone')).toBe('forest');
    expect(preview.querySelector('img.app-sq-clay-img')?.getAttribute('src')).toBe(
      '/assets/app-icons/scroll.webp',
    );
  });
});

describe('Batch 2.2 icon motion, text morph and loading states', () => {
  const icons = [
    ['trash', AnimatedTrash],
    ['bookmark', AnimatedBookmark],
    ['gear-six', AnimatedGearSix],
    ['magnifying-glass', AnimatedMagnifyingGlass],
    ['compass', AnimatedCompass],
    ['chat-circle', AnimatedChatCircle],
    ['arrow-up', AnimatedArrowUp],
    ['microphone', AnimatedMicrophone],
    ['lock', AnimatedLock],
    ['eye', AnimatedEye],
    ['plus', AnimatedPlus],
    ['x', AnimatedX],
    ['sparkle', AnimatedSparkle],
    ['check', AnimatedCheck],
  ] as const;

  it('renders all motion icons from lucide-animated on the 24 grid and stays still in off mode', () => {
    const view = render(
      <AiloraMotionProvider intensity="off">
        <div>
          {icons.map(([name, Icon]) => (
            <span key={name} data-host={name}>
              <Icon size={18} weight="regular" />
            </span>
          ))}
        </div>
      </AiloraMotionProvider>,
    );
    for (const [name] of icons) {
      const host = view.container.querySelector(`[data-host="${name}"]`) as HTMLElement;
      const icon = host.querySelector('.motion-icon') as HTMLElement;
      expect(icon.getAttribute('data-motion-state')).toBe('off');
      expect(icon.getAttribute('data-source')).toBe('lucide-animated');
      expect(icon.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 24 24');
    }
    expect(document.documentElement.dataset['motion']).toBe('off');

    view.rerender(
      <AiloraMotionProvider intensity="full">
        <AnimatedTrash size={18} weight="regular" />
      </AiloraMotionProvider>,
    );
    const liveIcon = view.container.querySelector('.motion-icon') as HTMLElement;
    expect(liveIcon.getAttribute('data-motion-state')).toBe('on');
    expect(liveIcon.getAttribute('data-source')).toBe('lucide-animated');

    const css = readWebFile('src/styles/desk-batch22.css');
    expect(css).toContain('button:active svg');
    expect(css).not.toMatch(/\.motion-icon\s*\{[^}]*animation:/);
  });

  it('never stops pointerdown propagation on bridged lucide-animated icons', () => {
    const view = render(
      <div>
        <AnimatedCompass size={20} weight="fill" />
        <AnimatedChatCircle size={20} weight="fill" />
        <AnimatedEye size={20} weight="fill" />
        <AnimatedLock size={20} weight="fill" />
        <button type="button">
          <AnimatedTrash size={18} weight="regular" />
        </button>
      </div>,
    );
    expect(view.container.querySelector('.motion-icon-compass svg')).toBeTruthy();
    expect(view.container.querySelector('.motion-icon-chat-circle svg')).toBeTruthy();
    expect(view.container.querySelector('.motion-icon-eye svg')).toBeTruthy();
    expect(view.container.querySelector('.motion-icon-lock svg')).toBeTruthy();

    const outside = vi.fn();
    window.addEventListener('pointerdown', outside, { once: true });
    fireEvent.pointerDown(view.container.querySelector('.motion-icon-trash') as HTMLElement);
    expect(outside).toHaveBeenCalledTimes(1);
  });

  it('clamps tilt in soft mode and translates the static spotlight layer instead of repainting it', () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query === '(hover:hover)' || query === '(pointer:fine)',
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }),
    });
    const Probe = () => {
      const tilt = useTiltSpotlight<HTMLDivElement>();
      return (
        <div
          ref={tilt.ref}
          data-testid="tilt-probe"
          onPointerMove={tilt.onPointerMove}
          onPointerLeave={tilt.onPointerLeave}
        />
      );
    };
    try {
      const full = render(
        <AiloraMotionProvider intensity="full">
          <Probe />
        </AiloraMotionProvider>,
      );
      const fullEl = full.getByTestId('tilt-probe');
      fullEl.getBoundingClientRect = () =>
        ({
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 200,
          bottom: 100,
          width: 200,
          height: 100,
          toJSON: () => ({}),
        }) as DOMRect;
      fireEvent.pointerMove(fullEl, { clientX: 200, clientY: 0, pointerType: 'mouse' });
      expect(fullEl.style.getPropertyValue('--tilt-rx')).toBe('2.50deg');
      expect(fullEl.style.getPropertyValue('--tilt-ry')).toBe('2.50deg');
      expect(fullEl.style.getPropertyValue('--spot-x')).toBe('100.0px');
      expect(fullEl.style.getPropertyValue('--spot-y')).toBe('-50.0px');
      expect(fullEl.style.getPropertyValue('--spot-o')).toBe('1');

      const soft = render(
        <AiloraMotionProvider intensity="soft">
          <Probe />
        </AiloraMotionProvider>,
      );
      const softEl = soft.getAllByTestId('tilt-probe')[1] as HTMLElement;
      softEl.getBoundingClientRect = fullEl.getBoundingClientRect;
      fireEvent.pointerMove(softEl, { clientX: 200, clientY: 0, pointerType: 'mouse' });
      expect(softEl.style.getPropertyValue('--tilt-rx')).toBe('1.25deg');
      expect(softEl.style.getPropertyValue('--tilt-ry')).toBe('1.25deg');
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
    const css = readWebFile('src/styles/desk-batch22.css').replace(/\s+/g, ' ');
    expect(css).toContain('transform: translate3d(var(--spot-x, 0px), var(--spot-y, 0px), 0);');
    expect(css).not.toContain('190px circle at var(--spot-x)');
    expect(css).toContain(":root[data-motion='soft'] .motion-icon[data-pulse='true'] .mi-part");
    expect(css).toContain(":root[data-motion='off'] button:active svg");
    expect(css).toContain(":root[data-motion='off'] .app-icon-glyph-btn:hover");
    expect(css).toContain(":root[data-motion='off'] .app-icon-glyph-btn:active");
    expect(css).toContain(":root[data-motion='off'] .app-icon-tone-btn:hover");
    expect(css).toContain(":root[data-motion='off'] .app-icon-tone-btn:active");
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.app-icon-glyph-btn:hover[\s\S]*?\.app-icon-glyph-btn:active[\s\S]*?\.app-icon-tone-btn:hover[\s\S]*?\.app-icon-tone-btn:active/,
    );
    expect(css).toMatch(/@keyframes mi-gear-turn[\s\S]*?100% \{ transform: rotate\(0deg\)/);
  });

  it('keeps text morph single-node, sliding numbers tabular and off-mode direct', () => {
    const view = render(
      <AiloraMotionProvider intensity="off">
        <TextMorph text="正在静心处理" className="top-companion-caption-text" />
        <SlidingNumber value={12345} format={(value) => value.toLocaleString('en-US')} />
      </AiloraMotionProvider>,
    );
    expect(view.container.querySelector('.top-companion-caption-text')?.textContent).toBe(
      '正在静心处理',
    );
    expect(view.container.querySelector('.sliding-number')?.textContent).toBe('12,345');
    expect(view.container.querySelector('.sliding-number')?.className).toContain('tabular-nums');
    view.rerender(
      <AiloraMotionProvider intensity="full">
        <TextMorph text="正在核对结果" className="top-companion-caption-text" />
      </AiloraMotionProvider>,
    );
    expect(view.container.querySelector('.top-companion-caption-text')?.textContent).toBe(
      '正在核对结果',
    );
    expect(view.container.querySelector('.text-morph-item')).toBeTruthy();
  });

  it('upgrades Spinner and DeskSkeleton to inline SVG + GPU-only warm-paper shimmer', () => {
    const view = render(
      <div>
        <Spinner size={32} label="加载中" />
        <DeskSkeleton variant="collection" rows={3} label="收藏加载中" />
        <DeskSkeleton variant="watch" rows={2} />
        <DeskSkeleton variant="usage" rows={4} />
      </div>,
    );
    const spinner = view.container.querySelector('[data-slot="spinner"]') as SVGElement;
    expect(spinner.tagName.toLowerCase()).toBe('svg');
    expect(Number(spinner.getAttribute('width'))).toBeLessThanOrEqual(20);
    expect(Number(spinner.getAttribute('height'))).toBeLessThanOrEqual(20);
    expect(spinner.getAttribute('class')).toContain('spinner-svg');
    expect(spinner.getAttribute('class')).not.toContain('animate-spin');
    const skeletons = view.container.querySelectorAll('[data-desk-skeleton]');
    expect(skeletons).toHaveLength(3);
    expect(skeletons[0]?.getAttribute('aria-busy')).toBe('true');
    expect(view.getByRole('status', { name: '收藏加载中' })).toBeTruthy();

    const css = readWebFile('src/styles/desk-batch22.css');
    expect(css).toContain('.spinner-svg');
    expect(css).toContain('@keyframes desk-skeleton-sweep');
    expect(css).toContain('transform: translate3d(-115%, 0, 0)');
    expect(css).not.toContain('background-position');
    expect(css).toContain(":root[data-motion='soft'] .spinner-svg");
    expect(css).toContain(":root[data-motion='soft'] .desk-skeleton-card::after");

    cleanup();
    const offView = render(
      <AiloraMotionProvider intensity="off">
        <Spinner label="静默加载" />
        <DeskSkeleton variant="usage" label="用量加载中" />
      </AiloraMotionProvider>,
    );
    expect(document.documentElement.dataset['motion']).toBe('off');
    expect(offView.container.querySelector('[data-slot="spinner"]')).toBeTruthy();
    expect(offView.container.querySelector('[data-desk-skeleton="usage"]')).toBeTruthy();
    const materialCss = readWebFile('src/styles/desk-material.css');
    expect(materialCss).toContain(":root[data-motion='off'] *");
    expect(materialCss).toContain('@media (prefers-reduced-motion: reduce)');
  });
});

describe('Batch 2.2 collection mobile + polish contracts', () => {
  it('renders distinct app squircles, cover wordmarks, change-icon triggers and loading skeleton', async () => {
    const copy = getCopy('zh-CN');
    const boards = [
      board({
        id: 'brd_sujian',
        title: '素笺三篇',
        pinned_to_rail: 1,
        config_json: JSON.stringify({ html: '' }),
      }),
      board({
        id: 'brd_scroll',
        title: '长卷 · 山居四时',
        pinned_to_rail: 1,
        sort_order: 1,
        config_json: JSON.stringify({ html: '' }),
      }),
    ];
    const items = [
      item({ id: 'lib_doc', title: '山居长卷.md', bytes: 29_000, artifact_kind: 'markdown' }),
      item({
        id: 'lib_code',
        title: 'long-module.ts',
        mime_type: 'text/typescript',
        artifact_kind: 'file',
        bytes: 38_000,
      }),
      item({ id: 'lib_img', title: '山景.png', artifact_kind: 'media', mime_type: 'image/png' }),
      item({ id: 'lib_vid', title: '短片.mp4', artifact_kind: 'media', mime_type: 'video/mp4' }),
    ];
    const common = {
      copy,
      locale: 'zh-CN' as const,
      timezone: 'Asia/Shanghai',
      resolvedTheme: 'cotton-paper' as const,
      docked: false,
      boards,
      libraryItems: items,
      selectedBoardId: null,
      onSelectBoard: vi.fn(),
      onToggleDock: vi.fn(),
      onCiteToChat: vi.fn(),
      onUploadFile: vi.fn(async () => undefined),
      onUpdateLibraryItem: vi.fn(async () => undefined),
      onDeleteLibraryItem: vi.fn(async () => undefined),
      onPatchBoard: vi.fn(async () => undefined),
      onReorderBoards: vi.fn(async () => undefined),
      onDeleteBoard: vi.fn(async () => undefined),
    };
    const view = render(<CollectionWorkspace {...common} />);
    // App squircle icons live strictly on the top bookmark ribbon, never duplicated inside cards.
    expect(view.container.querySelectorAll('.collection-card .app-sq-icon')).toHaveLength(0);
    expect(view.queryByRole('button', { name: copy.collection.changeAppIcon })).toBeNull();
    expect(view.container.querySelectorAll('[data-slot="flip-card"]')).toHaveLength(6);
    const itemCards = Array.from(view.container.querySelectorAll('.collection-item-card'));
    expect(itemCards).toHaveLength(0);
    expect(view.container.querySelectorAll('[data-library-kind="image"]')).toHaveLength(1);
    expect(view.container.querySelectorAll('[data-library-kind="video"]')).toHaveLength(1);

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: /按来源筛选/ }));
    });
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: copy.collection.listViewLabel }));
    });
    const listCards = Array.from(
      view.container.querySelectorAll('.collection-app-card.collection-card-list'),
    );
    expect(listCards).toHaveLength(2);
    expect(listCards.every((card) => card.querySelector('.collection-app-main'))).toBe(true);
    expect(
      listCards.every(
        (card) => card.querySelectorAll('.collection-card-actions button').length >= 2,
      ),
    ).toBe(true);

    cleanup();
    const loadingView = render(
      <CollectionWorkspace {...common} loading boards={[]} libraryItems={[]} />,
    );
    expect(loadingView.container.querySelector('[data-desk-skeleton="collection"]')).toBeTruthy();
    expect(loadingView.getByRole('status', { name: copy.surfaceLoadingLabel })).toBeTruthy();
  });

  it('avoids duplicate placeholder icons and shares one board lookup across delivery preview cards', async () => {
    resetBoardPreviewCache();
    const copy = getCopy('zh-CN');
    const listSpy = vi.spyOn(ailoraApi, 'listBoards').mockResolvedValue({
      items: [
        board({
          id: 'brd_preview_a',
          title: '素笺三篇',
          config_json: JSON.stringify({
            html: '',
            app_icon: { glyph: 'book', tone: 'celadon', finish: 'paper' },
          }),
        }),
        board({
          id: 'brd_preview_b',
          title: '长卷 · 山居四时',
          config_json: JSON.stringify({
            html: '',
            app_icon: { glyph: 'scroll', tone: 'ochre', finish: 'paper' },
          }),
        }),
      ],
    });
    vi.spyOn(ailoraApi, 'getLibraryRawText').mockResolvedValue('');
    const message = {
      id: 'msg_preview_pair',
      thread_id: 'thread_main',
      role: 'ailora' as const,
      content_json: JSON.stringify({
        text: '两份应用都放好了。',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_preview_a',
            slug: 'preview-a',
            title: '素笺三篇',
            library_item_id: 'lib_preview_a',
            summary: '第一份应用。',
          },
          {
            type: 'board_preview',
            board_id: 'brd_preview_b',
            slug: 'preview-b',
            title: '长卷 · 山居四时',
            library_item_id: 'lib_preview_b',
            summary: '第二份应用。',
          },
        ],
      }),
      client_mutation_id: null,
      run_id: 'run_preview_pair',
      unread: 0,
      created_at: '2026-12-22T08:00:00.000Z',
    };
    const view = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月二十二日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
      />,
    );
    await waitFor(() => {
      expect(view.container.querySelectorAll('.board-preview-card')).toHaveLength(2);
      expect(listSpy).toHaveBeenCalledTimes(1);
    });
    // App icons live strictly on the top bookmark ribbon — zero icons overlaid on chat previews.
    expect(view.container.querySelectorAll('.board-preview-title-row .app-sq-icon')).toHaveLength(
      0,
    );
    expect(view.container.querySelectorAll('.board-preview-thumb .app-sq-icon')).toHaveLength(0);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('locks the Batch 2.1/2.2 mobile layout, fade mask, cover wordmark and micro-repairs in CSS', () => {
    const css = readWebFile('src/styles/desk-batch22.css').replace(/\s+/g, ' ');
    expect(css).toContain(
      ".collection-item-card.collection-card-grid:not([data-library-kind='image']):not( [data-library-kind='video'] ) { flex-direction: row;",
    );
    expect(css).toContain('.collection-app-card.collection-card-list { flex-wrap: wrap;');
    expect(css).toContain('.collection-app-card.collection-card-list > .collection-app-main');
    expect(css).toContain('.collection-app-card.collection-card-list > .collection-card-actions');
    expect(css).toContain('margin-left: auto;');
    expect(css).toContain('calc(100% - 36px)');
    expect(css).toContain('.collection-app-cover-wordmark::before { content: attr(data-wordmark);');
    expect(css).toContain(
      '.collection-editor-split > .collection-split-preview { position: sticky;',
    );
    expect(css).toContain('max-height: calc(100dvh - 176px);');
    expect(css).toContain('overflow-y: auto;');
    expect(css).toContain('brightness(0.86) saturate(0.88) sepia(0.07)');
    expect(css).toContain('0 0 0 2.5px var(--ailora-surface-canvas)');
    expect(css).toContain('.ailora-dialog.ailora-dialog-spring');
    expect(css).toContain('.board-preview-title-row');
    expect(css).toContain('.app-icon-picker-popup[data-starting-style]');
    const watchSource = readWebFile('src/components/WatchWorkspace.tsx');
    expect(watchSource).toContain('stripTerminalPeriod');
    expect(watchSource).toContain('joinWatchMeta');
    expect(watchSource).not.toContain('run。 · ');
    const collectionSource = readWebFile('src/components/CollectionWorkspace.tsx');
    expect(collectionSource).toContain('splitPreviewRef');
    expect(collectionSource).toContain("surface.addEventListener('scroll', sync");
    const topBarSource = readWebFile('src/components/TopCompanionBar.tsx');
    expect(topBarSource).not.toContain('ailora-sig sig-gear');
    expect(topBarSource).not.toContain('ailora-sig sig-search');
    const settingsShellSource = readWebFile('src/components/settings/SettingsShell.tsx');
    expect(settingsShellSource).not.toContain('sig-search');
    expect(collectionSource).not.toContain('ailora-sig sig-trash');
    expect(collectionSource).not.toContain('ailora-sig sig-eye');
    expect(collectionSource).not.toContain('ailora-sig sig-sparkle');
  });

  it('guards opaque dark-mode switch parity, 44px hit targets, and reduced motion', () => {
    const css = readWebFile('src/styles/desk-batch22.css').replace(/\s+/g, ' ');
    const systemCss = readWebFile('src/styles/desk-system.css').replace(/\s+/g, ' ');
    expect(systemCss).toContain(
      ":root[data-theme='midnight-study'] .ailora-switch:not([aria-checked='true']):not([data-checked])::before",
    );
    expect(systemCss).toContain(
      ":root[data-theme='midnight-study'] .ailora-switch[aria-checked='true']::before",
    );
    expect(systemCss).toContain('background: var(--ailora-accent-seal);');
    expect(systemCss).toContain('background: var(--ailora-text-secondary);');
    expect(css).toContain(
      '.collection-primary-btn { position: relative; z-index: 0; min-height: 44px; min-width: 44px;',
    );
    expect(css).toContain(
      '.collection-ghost-btn { position: relative; z-index: 0; min-height: 44px; min-width: 44px;',
    );
    expect(css).toContain(
      '.collection-filter-pill { position: relative; z-index: 0; min-height: 44px; min-width: 44px;',
    );
    expect(css).toContain(":root[data-motion='off'] .collection-primary-btn:hover");
    expect(css).toContain(".collection-ghost-btn:active, .tilt-spotlight[data-tilt-active='true']");
    const appIconSrc = readWebFile('src/components/AppSquircleIcon.tsx');
    expect(appIconSrc).toContain('/assets/app-icons/');
    const collectionSrc = readWebFile('src/components/CollectionWorkspace.tsx');
    expect(collectionSrc).toContain('aria-pressed={active}');
  });

  it('uses /preview instead of /raw for .docx Collection card covers, refreshes on content updates, and clears on binary fallback', async () => {
    resetCollectionPreviewCaches();
    const copy = getCopy('zh-CN');
    const rawSpy = vi
      .spyOn(ailoraApi, 'getLibraryRawText')
      .mockResolvedValue('PK\x03\x04[Content_Types].xml');
    let docxRevision = 1;
    const previewSpy = vi.spyOn(ailoraApi, 'getLibraryPreview').mockImplementation(async (id) => {
      if (id === 'lib_docx_story') {
        if (docxRevision === 1) {
          return {
            kind: 'document',
            paragraphs: ['深夜的面馆', '“还吃吗？”', '问话的是老陶，问的是门外那个人。'],
          };
        }
        return {
          kind: 'binary',
          mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        };
      }
      return {
        kind: 'binary',
        mime_type: 'application/msword',
      };
    });

    const baseProps = {
      copy,
      locale: 'zh-CN' as const,
      timezone: 'Asia/Shanghai',
      resolvedTheme: 'cotton-paper' as const,
      docked: false,
      boards: [] as BoardRecord[],
      selectedBoardId: null,
      onSelectBoard: vi.fn(),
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
      <CollectionWorkspace
        {...baseProps}
        libraryItems={[
          item({
            id: 'lib_docx_story',
            title: '深夜的面馆.docx',
            artifact_kind: 'file',
            mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            bytes: 39_120,
            content_hash: 'hash_v1',
          }),
          item({
            id: 'lib_legacy_doc',
            title: 'legacy-memo.doc',
            artifact_kind: 'file',
            mime_type: 'application/msword',
            bytes: 24_000,
            content_hash: 'hash_doc_1',
          }),
        ]}
      />,
    );

    await waitFor(() => {
      expect(view.container.textContent).toContain('问话的是老陶');
      expect(previewSpy).toHaveBeenCalledWith('lib_docx_story');
      expect(previewSpy).toHaveBeenCalledWith('lib_legacy_doc');
    });
    expect(rawSpy).not.toHaveBeenCalled();
    expect(view.container.textContent).not.toContain('[Content_Types].xml');
    expect(view.container.textContent).not.toContain('PK\x03\x04');
    // Guard against Flexbox collapsing the line-clamp-2 title to 0px height on multi-paragraph docs.
    const docSheet = view.container.querySelector('.collection-doc-preview-sheet');
    expect(docSheet).toBeTruthy();
    const docTitle = docSheet?.querySelector('.line-clamp-2');
    const docExcerpt = docSheet?.querySelector('p');
    expect(docTitle?.className).toContain('shrink-0');
    expect(docExcerpt?.className).toContain('min-h-0');
    expect(docExcerpt?.className).toContain('flex-1');
    expect(docExcerpt?.className).toContain('overflow-hidden');

    // External content update (new content_hash) bypasses stale cache and clears previous text when binary.
    docxRevision = 2;
    view.rerender(
      <CollectionWorkspace
        {...baseProps}
        libraryItems={[
          item({
            id: 'lib_docx_story',
            title: '深夜的面馆.docx',
            artifact_kind: 'file',
            mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            bytes: 39_120,
            content_hash: 'hash_v2',
          }),
        ]}
      />,
    );
    await waitFor(() => {
      expect(view.container.textContent).not.toContain('问话的是老陶');
    });

    rawSpy.mockRestore();
    previewSpy.mockRestore();
  });

  it('guards settings tab stacking, checkpoint auto-height, and mobile ribbon overflow fade in CSS', () => {
    const material = readWebFile('src/styles/desk-material.css');
    const shell = readWebFile('src/styles/desk-shell.css');
    expect(material).toMatch(/\.settings-tab\s*\{[^}]*z-index:\s*2;/);
    expect(material).toMatch(/\.settings-tab\[aria-selected='true'\]\s*\{[^}]*z-index:\s*1;/);
    expect(shell).toMatch(
      /\.ephemeral-slip\[data-slip-kind='checkpoint'\]\s*\{[^}]*height:\s*auto;/,
    );
    expect(shell).toContain('calc(100% - 26px)');
  });
});

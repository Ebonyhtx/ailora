import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BundlePreviewFrame } from '../components/BundlePreviewFrame.js';
import { ChatStream } from '../components/ChatStream.js';
import { CollectionWorkspace } from '../components/CollectionWorkspace.js';
import { ailoraApi } from '../lib/api.js';
import {
  probeBundleOrigin,
  resetBundleProbeCacheForTests,
  resolveBundlePreviewTarget,
} from '../lib/bundle-preview.js';
import { getCopy } from '../lib/i18n.js';
import type { BundlePreviewDescriptorRecord } from '../lib/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const perBundleDescriptor: BundlePreviewDescriptorRecord = {
  library_item_id: 'lib_bundle_1',
  presentation_surface: 'app_bundle',
  bundle_id: 'bnd-0123456789abcdef01234567',
  entry_path: 'index.html',
  mode: 'per_bundle',
  primary: {
    entry_url: 'http://bnd-0123456789abcdef01234567.bundle.localhost:8080/index.html',
    sandbox: 'allow-scripts allow-same-origin',
  },
};

const autoDescriptor: BundlePreviewDescriptorRecord = {
  library_item_id: 'lib_bundle_1',
  presentation_surface: 'app_bundle',
  bundle_id: 'bnd-0123456789abcdef01234567',
  entry_path: 'index.html',
  mode: 'auto',
  primary: {
    entry_url: 'http://bnd-0123456789abcdef01234567.bundle.localhost:8080/index.html',
    sandbox: 'allow-scripts allow-same-origin',
    probe_url: 'http://bnd-0123456789abcdef01234567.bundle.localhost:8080/__ailora_bundle_probe__',
  },
  fallback: {
    entry_url: 'http://localhost:8080/bundle-preview/token-abc/index.html',
    sandbox: 'allow-scripts',
  },
};

function stubBundleFetch(
  descriptor: BundlePreviewDescriptorRecord | ((url: string) => Response),
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.endsWith('/bundle-preview')) {
      return jsonResponse(descriptor);
    }
    if (url.includes('/__ailora_bundle_probe__')) {
      expect(init?.mode).toBe('cors');
      expect(init?.credentials).toBe('omit');
      expect(init?.cache).toBe('no-store');
      return new Response(null, {
        status: 204,
        headers: { 'x-ailora-bundle-probe': '1' },
      });
    }
    if (typeof descriptor === 'function') return descriptor(url);
    throw new Error(`Unexpected fetch: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('bundle preview resolution', () => {
  beforeEach(() => {
    resetBundleProbeCacheForTests();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves per_bundle, opaque_fallback and auto descriptors with probe fallback', async () => {
    expect(await resolveBundlePreviewTarget(perBundleDescriptor)).toEqual(
      perBundleDescriptor.primary,
    );
    const opaque: BundlePreviewDescriptorRecord = {
      library_item_id: 'lib_bundle_1',
      presentation_surface: 'app_bundle',
      entry_path: 'index.html',
      mode: 'opaque_fallback',
      fallback: autoDescriptor.fallback,
    };
    expect(await resolveBundlePreviewTarget(opaque)).toEqual(autoDescriptor.fallback);
    expect(await resolveBundlePreviewTarget(autoDescriptor, { probe: async () => true })).toEqual(
      autoDescriptor.primary,
    );
    expect(await resolveBundlePreviewTarget(autoDescriptor, { probe: async () => false })).toEqual(
      autoDescriptor.fallback,
    );
  });

  it('caches probe results and fails closed on timeout/error', async () => {
    const hangingFetch = vi.fn(() => new Promise<Response>(() => undefined));
    const started = Date.now();
    const timedOut = await probeBundleOrigin('http://bundle.test/probe', {
      timeoutMs: 15,
      fetchImpl: hangingFetch as unknown as typeof fetch,
    });
    expect(timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
    const cached = await probeBundleOrigin('http://bundle.test/probe', {
      timeoutMs: 15,
      fetchImpl: hangingFetch as unknown as typeof fetch,
    });
    expect(cached).toBe(false);
    expect(hangingFetch).toHaveBeenCalledTimes(1);

    resetBundleProbeCacheForTests();
    const failingFetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(
      await probeBundleOrigin('http://bundle2.test/probe', {
        fetchImpl: failingFetch as unknown as typeof fetch,
      }),
    ).toBe(false);

    resetBundleProbeCacheForTests();
    const misroutedFetch = vi.fn(async () => new Response('Not Found', { status: 404 }));
    expect(
      await probeBundleOrigin('http://bundle3.test/probe', {
        fetchImpl: misroutedFetch as unknown as typeof fetch,
      }),
    ).toBe(false);
    resetBundleProbeCacheForTests();
    const markerlessFetch = vi.fn(async () => new Response(null, { status: 204 }));
    expect(
      await probeBundleOrigin('http://bundle4.test/probe', {
        fetchImpl: markerlessFetch as unknown as typeof fetch,
      }),
    ).toBe(false);
  });
});

describe('BundlePreviewFrame', () => {
  beforeEach(() => {
    resetBundleProbeCacheForTests();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders primary per-bundle iframe with allow-same-origin and no fallback notice', async () => {
    stubBundleFetch(perBundleDescriptor);
    const { container } = render(
      <BundlePreviewFrame
        libraryItemId="lib_bundle_1"
        title="多文件应用"
        copy={getCopy('zh-CN')}
      />,
    );
    const iframe = await waitFor(() => {
      const el = container.querySelector('iframe');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(iframe.getAttribute('src')).toBe(perBundleDescriptor.primary!.entry_url);
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.getAttribute('data-preview-mode')).toBe('per_bundle');
    expect(container.querySelector('.bundle-preview-notice')).toBeNull();
  });

  it('falls back honestly to opaque iframe with notice when probe fails', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/bundle-preview')) return jsonResponse(autoDescriptor);
      if (url.includes('/__ailora_bundle_probe__')) throw new TypeError('Failed to fetch');
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const copy = getCopy('zh-CN');
    const { container } = render(
      <BundlePreviewFrame libraryItemId="lib_bundle_1" title="多文件应用" copy={copy} />,
    );
    const iframe = await waitFor(() => {
      const el = container.querySelector('iframe');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('src')).toBe(autoDescriptor.fallback!.entry_url);
    expect(iframe.getAttribute('data-preview-mode')).toBe('opaque_fallback');
    expect(container.querySelector('.bundle-preview-notice')?.textContent).toContain(
      copy.chat.bundleFallbackNotice,
    );
  });

  it('shows an honest unavailable state when the descriptor cannot be loaded', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: { code: 'ERR_NOT_FOUND' } }, 404)),
    );
    const copy = getCopy('zh-CN');
    render(<BundlePreviewFrame libraryItemId="lib_missing" title="缺失应用" copy={copy} />);
    await waitFor(() => {
      expect(screen.getByText(copy.chat.bundlePreviewUnavailable)).toBeTruthy();
    });
  });
});

describe('app_bundle integration in chat and collection', () => {
  beforeEach(() => {
    resetBundleProbeCacheForTests();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders chat board_preview app_bundle through BundlePreviewFrame without fetching raw HTML', async () => {
    const getRawSpy = vi.spyOn(ailoraApi, 'getLibraryRawText');
    stubBundleFetch(perBundleDescriptor);
    const copy = getCopy('zh-CN');
    const message = {
      id: 'msg_bundle_preview',
      thread_id: 'thread_main',
      role: 'ailora' as const,
      content_json: JSON.stringify({
        text: '多文件应用已经做好了。',
        blocks: [
          {
            type: 'board_preview',
            board_id: 'brd_bundle',
            slug: 'bundle',
            title: '多文件应用',
            library_item_id: 'lib_bundle_1',
            presentation_surface: 'app_bundle',
            summary: '可交互应用，点击卡片即可打开使用。',
          },
        ],
      }),
      client_mutation_id: null,
      run_id: 'run_bundle',
      unread: 0,
      created_at: '2026-12-20T00:00:00.000Z',
    };
    const { container } = render(
      <ChatStream
        threadId="thread_main"
        messages={[message]}
        streamingText={null}
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        chapterDate="十二月二十日"
        onResolveChoice={() => undefined}
        onApproveSlip={() => undefined}
        onSelectThemeFromSlip={() => undefined}
        onOpenBoard={() => undefined}
      />,
    );
    const iframe = await waitFor(() => {
      const el = container.querySelector('iframe.board-preview-frame');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(iframe.getAttribute('srcdoc')).toBeNull();
    expect(iframe.getAttribute('src')).toBe(perBundleDescriptor.primary!.entry_url);
    expect(getRawSpy).not.toHaveBeenCalled();
  });

  it('renders bundle collection items through isolated preview without source/edit/download controls', async () => {
    const getRawSpy = vi.spyOn(ailoraApi, 'getLibraryRawText');
    stubBundleFetch(perBundleDescriptor);
    const copy = getCopy('zh-CN');
    render(
      <CollectionWorkspace
        copy={copy}
        locale="zh-CN"
        timezone="Asia/Shanghai"
        resolvedTheme="cotton-paper"
        docked={false}
        boards={[]}
        libraryItems={[
          {
            id: 'lib_bundle_1',
            source_run_id: null,
            title: '多文件应用',
            artifact_kind: 'html_preview',
            mime_type: 'text/html',
            bytes: 4096,
            presentation_surface: 'app_bundle',
            created_at: '2026-12-20T00:00:00.000Z',
          },
        ]}
        selectedBoardId={null}
        onSelectBoard={vi.fn()}
        onToggleDock={vi.fn()}
        onCiteToChat={vi.fn()}
        onUploadFile={vi.fn(async () => undefined)}
        onUpdateLibraryItem={vi.fn(async () => undefined)}
        onDeleteLibraryItem={vi.fn(async () => undefined)}
        onPatchBoard={vi.fn(async () => undefined)}
        onReorderBoards={vi.fn(async () => undefined)}
        onDeleteBoard={vi.fn(async () => undefined)}
        onPromoteLibraryToBoard={vi.fn(async () => undefined)}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '多文件应用' }));
    const iframe = await waitFor(() => {
      const el = document.querySelector('iframe[data-preview-mode="per_bundle"]');
      expect(el).toBeTruthy();
      return el as HTMLIFrameElement;
    });
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(getRawSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '源码' })).toBeNull();
    expect(screen.queryByRole('button', { name: '放到书签栏' })).toBeNull();
    expect(document.querySelector('a[href*="/api/library/lib_bundle_1/raw"]')).toBeNull();
  });
});

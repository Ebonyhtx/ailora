import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OnboardingHero } from '../components/OnboardingHero.js';
import { PaperShimmer } from '../components/PaperShimmer.js';
import { UsageSection } from '../components/settings/UsageSection.js';
import { getSettingsCopy } from '../lib/copy/settings-bundle.js';
import type { UsageBreakdownPayload, UsageDailyItem } from '../lib/types.js';

const zhCopy = getSettingsCopy('zh-CN');
const enCopy = getSettingsCopy('en-US');

const paperTextureProbe = vi.hoisted(() => ({
  renders: 0,
  mounts: 0,
  unmounts: 0,
  failRender: false,
  lastProps: null as Record<string, unknown> | null,
}));

vi.mock('@paper-design/shaders-react', async () => {
  const React = await import('react');
  return {
    PaperTexture: (props: Record<string, unknown>) => {
      paperTextureProbe.renders += 1;
      paperTextureProbe.lastProps = props;
      if (paperTextureProbe.failRender) {
        throw new Error('mock shader render failure');
      }
      React.useEffect(() => {
        paperTextureProbe.mounts += 1;
        return () => {
          paperTextureProbe.unmounts += 1;
        };
      }, []);
      return React.createElement('canvas', {
        'data-testid': 'paper-texture',
        'aria-hidden': 'true',
        'data-speed': String(props.speed ?? ''),
      });
    },
  };
});

interface IoRecord {
  readonly callback: IntersectionObserverCallback;
  readonly targets: Element[];
  readonly instance: IntersectionObserver;
  disconnected: boolean;
}

const ioRecords: IoRecord[] = [];

class MockIntersectionObserver {
  readonly root = null;
  readonly rootMargin = '0px';
  readonly thresholds = [0.01];
  private readonly record: IoRecord;

  constructor(callback: IntersectionObserverCallback) {
    this.record = {
      callback,
      targets: [],
      instance: this as unknown as IntersectionObserver,
      disconnected: false,
    };
    ioRecords.push(this.record);
  }

  observe(target: Element): void {
    this.record.targets.push(target);
  }

  unobserve(): void {}

  disconnect(): void {
    this.record.disconnected = true;
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

const originalMatchMedia = window.matchMedia;
const originalGetContext = HTMLCanvasElement.prototype.getContext;
const originalIntersectionObserver = globalThis.IntersectionObserver;
const originalWebGl2RenderingContext = globalThis.WebGL2RenderingContext;
const originalMotionAttr = document.documentElement.dataset.motion;
const originalHiddenOwn = Object.getOwnPropertyDescriptor(document, 'hidden');

function setDocumentMotion(value: 'full' | 'soft' | 'off' | null): void {
  if (value === null) {
    delete document.documentElement.dataset.motion;
  } else {
    document.documentElement.dataset.motion = value;
  }
}

let reducedMotionMatches = false;
const reducedMotionListeners = new Set<() => void>();

function setReducedMotion(reduced: boolean): void {
  reducedMotionMatches = reduced;
  for (const listener of [...reducedMotionListeners]) listener();
}

function installReducedMotionMedia(): void {
  reducedMotionListeners.clear();
  reducedMotionMatches = false;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    get matches() {
      return reducedMotionMatches && query.includes('prefers-reduced-motion');
    },
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn((event: string, listener: () => void) => {
      if (event === 'change') reducedMotionListeners.add(listener);
    }),
    removeEventListener: vi.fn((event: string, listener: () => void) => {
      if (event === 'change') reducedMotionListeners.delete(listener);
    }),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

function installWebGl2(available: boolean) {
  const getContext = vi.fn((contextId: string) => {
    if (contextId !== 'webgl2' || !available) return null;
    return { getExtension: () => ({ loseContext: () => undefined }) };
  });
  HTMLCanvasElement.prototype.getContext =
    getContext as unknown as typeof HTMLCanvasElement.prototype.getContext;
  if (typeof globalThis.WebGL2RenderingContext === 'undefined') {
    (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext = class {};
    (window as unknown as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext =
      globalThis.WebGL2RenderingContext;
  }
  return getContext;
}

function installIntersectionObserver(): void {
  ioRecords.length = 0;
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver =
    MockIntersectionObserver;
  (window as unknown as { IntersectionObserver?: unknown }).IntersectionObserver =
    MockIntersectionObserver;
}

function emitIntersection(record: IoRecord, isIntersecting: boolean): void {
  const target = record.targets[0];
  if (!target) throw new Error('IntersectionObserver observed no target');
  act(() => {
    record.callback(
      [
        {
          isIntersecting,
          target,
          intersectionRatio: isIntersecting ? 1 : 0,
        } as IntersectionObserverEntry,
      ],
      record.instance,
    );
  });
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });
}

function makeUsagePayload(
  daily: readonly UsageDailyItem[],
  totals: UsageBreakdownPayload['totals'],
): UsageBreakdownPayload {
  return {
    range: '30d',
    items: [],
    totals,
    by_plane: [],
    by_layer: [],
    daily,
    by_model: [],
  };
}

function makeZeroTotals(overrides: Partial<UsageBreakdownPayload['totals']> = {}) {
  return {
    calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_hit_rate: 0,
    cost_usd: 0,
    priced_tokens: 0,
    unpriced_tokens: 0,
    unpriced_calls: 0,
    pricing_catalog_updated_at: '2026-12-15',
    ...overrides,
  };
}

function cssBlock(css: string, selector: string): string {
  const index = css.indexOf(selector);
  expect(index).toBeGreaterThanOrEqual(0);
  const start = css.indexOf('{', index);
  expect(start).toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = start; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(start + 1, i);
    }
  }
  throw new Error(`Unclosed CSS block for ${selector}`);
}

beforeEach(() => {
  installReducedMotionMedia();
  setDocumentMotion('full');
  document.documentElement.dataset.theme = 'cotton-paper';
  installWebGl2(true);
  installIntersectionObserver();
  paperTextureProbe.renders = 0;
  paperTextureProbe.mounts = 0;
  paperTextureProbe.unmounts = 0;
  paperTextureProbe.failRender = false;
  paperTextureProbe.lastProps = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  paperTextureProbe.renders = 0;
  paperTextureProbe.mounts = 0;
  paperTextureProbe.unmounts = 0;
  paperTextureProbe.failRender = false;
  paperTextureProbe.lastProps = null;
  reducedMotionListeners.clear();
  window.matchMedia = originalMatchMedia;
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  if (originalIntersectionObserver === undefined) {
    delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    delete (window as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
  } else {
    globalThis.IntersectionObserver = originalIntersectionObserver;
    window.IntersectionObserver = originalIntersectionObserver;
  }
  if (originalWebGl2RenderingContext === undefined) {
    delete (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext;
    delete (window as unknown as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext;
  } else {
    globalThis.WebGL2RenderingContext = originalWebGl2RenderingContext;
    window.WebGL2RenderingContext = originalWebGl2RenderingContext;
  }
  if (originalMotionAttr === undefined) {
    setDocumentMotion(null);
  } else {
    document.documentElement.dataset.motion = originalMotionAttr;
  }
  delete document.documentElement.dataset.theme;
  if (originalHiddenOwn) {
    Object.defineProperty(document, 'hidden', originalHiddenOwn);
  } else {
    delete (document as unknown as { hidden?: boolean }).hidden;
  }
});

function OnboardingProbe() {
  return (
    <OnboardingHero
      locale="zh-CN"
      canBootstrap
      errorText={null}
      onBootstrapComplete={async () => true}
      onRedeemInvite={async () => false}
      onQuickModelSetup={async () => undefined}
      onEnterDeskAfterModel={() => undefined}
    />
  );
}

describe('PaperShimmer (Paper Shaders, ADR-0081)', () => {
  it('renders no shader, no WebGL probe, and no rAF/timers under motion off or prefers-reduced-motion', async () => {
    setDocumentMotion('off');
    const getContext = installWebGl2(true);
    const rafSpy = vi.fn();
    const originalRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = rafSpy as unknown as typeof window.requestAnimationFrame;
    const timeoutSpy = vi.spyOn(window, 'setTimeout');
    const intervalSpy = vi.spyOn(window, 'setInterval');
    try {
      const off = render(<PaperShimmer variant="startup" />);
      const wrapper = off.container.querySelector('.paper-shimmer') as HTMLElement;
      expect(wrapper.getAttribute('aria-hidden')).toBe('true');
      expect(wrapper.getAttribute('data-motion-state')).toBe('off');
      expect(wrapper.getAttribute('data-paused')).toBe('true');
      expect(wrapper.querySelector('canvas')).toBeNull();
      expect(wrapper.querySelector('.paper-shimmer-motion')).toBeNull();
      expect(paperTextureProbe.mounts).toBe(0);
      expect(getContext).not.toHaveBeenCalled();
      expect(ioRecords).toHaveLength(0);
      expect(rafSpy).not.toHaveBeenCalled();
      expect(timeoutSpy).not.toHaveBeenCalled();
      expect(intervalSpy).not.toHaveBeenCalled();
      off.unmount();

      setDocumentMotion('full');
      act(() => setReducedMotion(true));
      const reduced = render(<PaperShimmer variant="empty" />);
      const reducedWrapper = reduced.container.querySelector('.paper-shimmer') as HTMLElement;
      expect(reducedWrapper.getAttribute('data-motion-state')).toBe('off');
      expect(reducedWrapper.getAttribute('data-paused')).toBe('true');
      expect(reducedWrapper.querySelector('canvas')).toBeNull();
      expect(paperTextureProbe.mounts).toBe(0);
      expect(getContext).not.toHaveBeenCalled();
      expect(ioRecords).toHaveLength(0);
      expect(rafSpy).not.toHaveBeenCalled();
      expect(timeoutSpy).not.toHaveBeenCalled();
      expect(intervalSpy).not.toHaveBeenCalled();
      expect(await Promise.resolve()).toBeUndefined();
    } finally {
      window.requestAnimationFrame = originalRaf;
    }
  });

  it('mounts the lazy texture only after WebGL2, intersection, and motion checks, then switches full/soft', async () => {
    installWebGl2(true);
    setDocumentMotion('full');
    const view = render(<PaperShimmer variant="startup" />);
    const wrapper = view.container.querySelector('.paper-shimmer') as HTMLElement;
    expect(wrapper.getAttribute('data-variant')).toBe('startup');
    expect(wrapper.getAttribute('data-paused')).toBe('true');
    expect(wrapper.querySelector('canvas')).toBeNull();
    expect(ioRecords).toHaveLength(1);
    expect(ioRecords[0]?.targets[0]).toBe(wrapper);

    emitIntersection(ioRecords[0]!, true);
    await waitFor(() => expect(screen.getByTestId('paper-texture')).toBeTruthy());
    expect(wrapper.getAttribute('data-paused')).toBe('false');
    expect(
      wrapper.querySelector('.paper-shimmer-motion')?.getAttribute('data-shimmer-motion'),
    ).toBe('full');
    expect(paperTextureProbe.mounts).toBe(1);
    expect(paperTextureProbe.renders).toBe(1);
    expect(paperTextureProbe.lastProps).toMatchObject({
      fit: 'cover',
      scale: 1,
      speed: 0,
      colorBack: '#00000000',
      colorPaper: '#00000000',
      colorShadow: '#000000ff',
      blending: 1,
      distortion: 0,
      clip: false,
      angle: 0,
      seed: 455,
      roughness: 1,
      roughnessSize: 0.5,
      roughnessRows: 0.6,
      fiber: 0.7,
      fiberSize: 1,
      folds: 0,
      wrinkles: 0,
      crumples: 0,
      drops: 0.2,
    });
    expect(paperTextureProbe.lastProps?.['aria-hidden']).toBe('true');

    act(() => setDocumentMotion('soft'));
    await waitFor(() => {
      expect(wrapper.getAttribute('data-motion-state')).toBe('soft');
      expect(
        wrapper.querySelector('.paper-shimmer-motion')?.getAttribute('data-shimmer-motion'),
      ).toBe('soft');
    });
    expect(ioRecords).toHaveLength(1);
    expect(paperTextureProbe.mounts).toBe(1);
    expect(paperTextureProbe.unmounts).toBe(0);
    expect(paperTextureProbe.renders).toBeGreaterThanOrEqual(2);

    act(() => setDocumentMotion('off'));
    await waitFor(() => {
      expect(wrapper.getAttribute('data-motion-state')).toBe('off');
      expect(wrapper.querySelector('canvas')).toBeNull();
    });
    expect(wrapper.getAttribute('data-paused')).toBe('true');
    expect(ioRecords[0]?.disconnected).toBe(true);
    expect(paperTextureProbe.unmounts).toBe(1);

    act(() => setDocumentMotion('full'));
    await waitFor(() => expect(ioRecords).toHaveLength(2));
    emitIntersection(ioRecords[1]!, true);
    await waitFor(() => expect(screen.getByTestId('paper-texture')).toBeTruthy());
    expect(paperTextureProbe.mounts).toBe(2);

    act(() => setReducedMotion(true));
    await waitFor(() => {
      expect(wrapper.getAttribute('data-motion-state')).toBe('off');
      expect(wrapper.querySelector('canvas')).toBeNull();
    });
    expect(wrapper.getAttribute('data-paused')).toBe('true');
    expect(paperTextureProbe.unmounts).toBe(2);
  });

  it('skips WebGL when unsupported and falls back to direct visibility when IntersectionObserver is absent', async () => {
    const getContext = installWebGl2(false);
    const unsupported = render(<PaperShimmer variant="empty" />);
    const wrapper = unsupported.container.querySelector('.paper-shimmer') as HTMLElement;
    expect(getContext).toHaveBeenCalledWith('webgl2');
    expect(wrapper.querySelector('canvas')).toBeNull();
    expect(wrapper.getAttribute('data-paused')).toBe('true');
    expect(ioRecords).toHaveLength(0);
    unsupported.unmount();

    installWebGl2(true);
    delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    delete (window as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
    render(<PaperShimmer variant="empty" />);
    await waitFor(() => expect(screen.getByTestId('paper-texture')).toBeTruthy());
  });

  it('pauses and unmounts while hidden, unmounts offscreen, and cleans up observers/listeners on unmount', async () => {
    installWebGl2(true);
    const addSpy = vi.spyOn(document, 'addEventListener');
    const removeSpy = vi.spyOn(document, 'removeEventListener');
    const mutationDisconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const view = render(<PaperShimmer variant="empty" />);
    const wrapper = view.container.querySelector('.paper-shimmer') as HTMLElement;
    const visibilityAdd = addSpy.mock.calls.find(([type]) => type === 'visibilitychange');
    expect(visibilityAdd).toBeTruthy();
    const visibilityHandler = visibilityAdd?.[1];

    emitIntersection(ioRecords[0]!, true);
    await waitFor(() => expect(screen.getByTestId('paper-texture')).toBeTruthy());
    expect(paperTextureProbe.mounts).toBe(1);
    expect(paperTextureProbe.unmounts).toBe(0);

    setDocumentHidden(true);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(wrapper.querySelector('canvas')).toBeNull());
    expect(wrapper.getAttribute('data-paused')).toBe('true');
    expect(paperTextureProbe.unmounts).toBe(1);

    setDocumentHidden(false);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(screen.getByTestId('paper-texture')).toBeTruthy());
    expect(wrapper.getAttribute('data-paused')).toBe('false');
    expect(paperTextureProbe.mounts).toBe(2);

    emitIntersection(ioRecords[0]!, false);
    await waitFor(() => expect(wrapper.querySelector('canvas')).toBeNull());
    expect(wrapper.getAttribute('data-paused')).toBe('true');
    expect(paperTextureProbe.unmounts).toBe(2);

    emitIntersection(ioRecords[0]!, true);
    await waitFor(() => expect(screen.getByTestId('paper-texture')).toBeTruthy());
    expect(paperTextureProbe.mounts).toBe(3);

    view.unmount();
    expect(paperTextureProbe.unmounts).toBe(3);
    expect(ioRecords[0]?.disconnected).toBe(true);
    expect(removeSpy).toHaveBeenCalledWith('visibilitychange', visibilityHandler);
    expect(mutationDisconnect).toHaveBeenCalled();
    expect(reducedMotionListeners.size).toBe(0);
  });

  it('keeps onboarding startup copy, inputs, and controls while the shimmer stays decorative', async () => {
    setDocumentMotion('off');
    const view = render(<OnboardingProbe />);
    const wrappers = view.container.querySelectorAll('.paper-shimmer--startup');
    expect(wrappers).toHaveLength(1);
    expect(wrappers[0]?.getAttribute('aria-hidden')).toBe('true');
    expect(wrappers[0]?.getAttribute('data-paused')).toBe('true');
    expect(view.container.querySelector('canvas')).toBeNull();
    expect(screen.getByDisplayValue('Ailora')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '开始同桌' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '稍后再配，先看看' })).toBeTruthy(),
    );
    expect(view.container.querySelectorAll('.paper-shimmer--startup')).toHaveLength(1);
    expect(view.container.querySelector('canvas')).toBeNull();
  });

  it('keeps usage empty states, copy, and ZH/EN rendering while attaching the decorative layer', () => {
    setDocumentMotion('off');
    const emptyDaily = render(
      <UsageSection
        locale="zh-CN"
        usageRange="30d"
        usageBreakdown={makeUsagePayload([], makeZeroTotals())}
      />,
    );
    const dailyEmpty = emptyDaily.container.querySelector('.usage-empty') as HTMLElement;
    expect(dailyEmpty).toBeTruthy();
    expect(dailyEmpty.textContent).toContain(zhCopy.usageEmptyTitle);
    expect(dailyEmpty.querySelector('.paper-shimmer')).toBeTruthy();
    expect(dailyEmpty.querySelector('.paper-shimmer')?.getAttribute('aria-hidden')).toBe('true');
    expect(dailyEmpty.querySelector('.paper-shimmer')?.getAttribute('data-paused')).toBe('true');
    expect(dailyEmpty.querySelector('canvas')).toBeNull();
    emptyDaily.unmount();

    const zeroTokens = render(
      <UsageSection
        locale="zh-CN"
        usageRange="30d"
        usageBreakdown={makeUsagePayload([], makeZeroTotals({ calls: 1 }))}
      />,
    );
    const empties = [...zeroTokens.container.querySelectorAll('.usage-empty')];
    expect(empties).toHaveLength(2);
    expect(zeroTokens.container.textContent).toContain(zhCopy.usageEmptyTitle);
    expect(zeroTokens.container.textContent).toContain(zhCopy.usageNoTokenTitle);
    for (const empty of empties) {
      expect(empty.querySelector('.paper-shimmer[aria-hidden="true"]')).toBeTruthy();
      expect(empty.querySelector('canvas')).toBeNull();
    }
    zeroTokens.unmount();

    const english = render(
      <UsageSection
        locale="en-US"
        usageRange="30d"
        usageBreakdown={makeUsagePayload([], makeZeroTotals())}
      />,
    );
    expect(english.container.textContent).toContain(enCopy.usageEmptyTitle);
    expect(english.container.textContent).not.toMatch(/[\u3400-\u9fff]/);
    expect(english.container.querySelector('.usage-empty .paper-shimmer')).toBeTruthy();
  });

  it('fails closed when the shader render throws, keeping surrounding UI intact', async () => {
    paperTextureProbe.failRender = true;
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const view = render(
      <div>
        <PaperShimmer variant="empty" />
        <span>surrounding content</span>
      </div>,
    );
    emitIntersection(ioRecords[0]!, true);
    await waitFor(() => expect(paperTextureProbe.renders).toBeGreaterThanOrEqual(1));
    await waitFor(() => expect(view.container.querySelector('canvas')).toBeNull());
    expect(screen.getByText('surrounding content')).toBeTruthy();
    const wrapper = view.container.querySelector('.paper-shimmer') as HTMLElement;
    expect(wrapper.getAttribute('aria-hidden')).toBe('true');
    expect(wrapper.getAttribute('data-paused')).toBe('false');
    expect(consoleError).toHaveBeenCalled();
  });

  it('keeps CSS/source motion, theme, layering, and surface contracts intact', () => {
    const materialCss = readFileSync(
      resolve(process.cwd(), 'src/styles/desk-material.css'),
      'utf8',
    );
    const onboardingCss = readFileSync(
      resolve(process.cwd(), 'src/styles/desk-onboarding.css'),
      'utf8',
    );
    const settingsCss = readFileSync(
      resolve(process.cwd(), 'src/styles/desk-settings.css'),
      'utf8',
    );
    const source = readFileSync(resolve(process.cwd(), 'src/components/PaperShimmer.tsx'), 'utf8');
    const canvasSource = readFileSync(
      resolve(process.cwd(), 'src/components/PaperShimmerCanvas.tsx'),
      'utf8',
    );
    const notices = readFileSync(resolve(process.cwd(), '../../THIRD-PARTY-NOTICES.md'), 'utf8');
    const webPackage = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };

    const baseBlock = cssBlock(materialCss, '.paper-shimmer {');
    expect(baseBlock).toContain('position: absolute');
    expect(baseBlock).toContain('inset: 0');
    expect(baseBlock).toContain('z-index: -1');
    expect(baseBlock).toContain('pointer-events: none');
    expect(baseBlock).toContain('mask-image: radial-gradient');
    expect(baseBlock).not.toContain('transition');
    expect(cssBlock(materialCss, '.paper-shimmer--startup {')).toContain(
      '--paper-shimmer-base: 0.12',
    );
    expect(cssBlock(materialCss, '.paper-shimmer--empty {')).toContain('--paper-shimmer-base: 0.1');
    expect(materialCss).toContain(":root[data-theme='midnight-study'] .paper-shimmer,");
    expect(materialCss).toContain(":root[data-theme='ink-slate'] .paper-shimmer {");
    const darkBlock = cssBlock(materialCss, ":root[data-theme='midnight-study'] .paper-shimmer,");
    expect(darkBlock).toContain('--paper-shimmer-base: 0.078');
    expect(darkBlock).toContain('filter: invert(1)');
    expect(cssBlock(materialCss, ":root[data-motion='soft'] .paper-shimmer {")).toContain(
      'calc(var(--paper-shimmer-base) * 0.75)',
    );
    const motionBlock = cssBlock(materialCss, '.paper-shimmer-motion {');
    expect(motionBlock).toContain('animation: paper-shimmer-drift');
    expect(motionBlock).toContain('18s');
    expect(motionBlock).not.toContain('transition');
    expect(cssBlock(materialCss, ":root[data-motion='soft'] .paper-shimmer-motion {")).toContain(
      'animation-duration: 34s',
    );
    expect(
      cssBlock(materialCss, ".paper-shimmer[data-paused='true'] .paper-shimmer-motion {"),
    ).toContain('animation-play-state: paused');

    const keyframes = cssBlock(materialCss, '@keyframes paper-shimmer-drift {');
    expect(keyframes).toContain('0%');
    expect(keyframes).toContain('100%');
    expect(keyframes).toContain('opacity');
    expect(keyframes).toContain('transform');
    expect(keyframes).not.toMatch(
      /\b(width|height|top|left|right|bottom|margin|padding|filter|background)\s*:/,
    );
    expect(materialCss).toContain(":root[data-motion='off'] *,");
    expect(materialCss).toContain('animation: none !important;');
    expect(materialCss).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.paper-shimmer-motion\s*\{[^}]*animation:\s*none\s*!important/,
    );
    expect(cssBlock(onboardingCss, '.onboarding-card {')).toContain('position: relative');
    expect(cssBlock(onboardingCss, '.onboarding-card {')).toContain('isolation: isolate');
    expect(cssBlock(onboardingCss, '.onboarding-card {')).toContain('overflow: hidden');
    expect(cssBlock(onboardingCss, '.onboarding-primary-btn {')).toContain('min-height: 48px');
    expect(cssBlock(onboardingCss, '.onboarding-secondary-link {')).toContain('min-height: 44px');
    expect(cssBlock(onboardingCss, '.onboarding-field .ailora-field {')).toContain(
      'min-height: 44px',
    );
    expect(cssBlock(settingsCss, '.usage-empty {')).toContain('position: relative');
    expect(cssBlock(settingsCss, '.usage-empty {')).toContain('isolation: isolate');
    expect(cssBlock(settingsCss, '.usage-empty {')).toContain('overflow: hidden');

    expect(source).toContain("lazy(() => import('./PaperShimmerCanvas.js'))");
    expect(source).toContain('aria-hidden="true"');
    expect(source).toContain('motionActive && webGlReady && inView && !documentHidden');
    expect(source).toContain('useSyncExternalStore');
    expect(source).toContain('ShaderErrorBoundary');
    expect(source).toContain('MutationObserver');
    expect(source).toContain('observer.disconnect()');
    expect(source).toContain('intersectionObserver?.disconnect()');
    expect(source).toContain(
      "document.removeEventListener('visibilitychange', onVisibilityChange)",
    );
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(canvasSource).toContain("from '@paper-design/shaders-react'");
    expect(canvasSource).toContain('speed={0}');
    expect(canvasSource).toContain('colorBack="#00000000"');
    expect(canvasSource).toContain('colorPaper="#00000000"');
    expect(canvasSource).toContain('colorShadow="#000000ff"');
    expect(canvasSource).toContain('fiber={0.7}');
    expect(canvasSource).toContain('seed={455}');
    expect(canvasSource).not.toMatch(/\bfetch\s*\(/);
    expect(webPackage.dependencies?.['@paper-design/shaders-react']).toBe('0.0.84');
    expect(notices).toContain('@paper-design/shaders-react@0.0.84');
    expect(notices).toContain('Apache-2.0');
    expect(notices).toContain('Paper Shaders');
    expect(notices).toContain('Copyright 2026 Paper');
    expect(notices).toContain('https://shaders.paper.design');

    const surfaces: ReadonlyArray<readonly [string, string, number]> = [
      ['src/components/OnboardingHero.tsx', 'variant="startup"', 2],
      ['src/components/ChatStream.tsx', 'variant="empty"', 1],
      ['src/components/WatchWorkspace.tsx', 'variant="empty"', 1],
      ['src/components/CollectionTrashGrid.tsx', 'variant="empty"', 1],
      ['src/components/DeviceFileTree.tsx', 'variant="empty"', 1],
      ['src/components/settings/UsageSection.tsx', 'variant="empty"', 2],
    ];
    for (const [file, marker, count] of surfaces) {
      const fileSource = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(fileSource.match(new RegExp(`<PaperShimmer ${marker} />`, 'g'))).toHaveLength(count);
    }
  });
});

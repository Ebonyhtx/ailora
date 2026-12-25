import { createRef, type RefCallback } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SandboxedHtmlFrame } from '../components/SandboxedHtmlFrame.js';

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  disconnected = false;
  constructor(private readonly callback: ResizeObserverCallback) {
    MockResizeObserver.instances.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    this.disconnected = true;
  }
  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

function rect(width: number, height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    width,
    height,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    toJSON: () => ({}),
  } as DOMRect;
}

afterEach(() => {
  cleanup();
  MockResizeObserver.instances = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SandboxedHtmlFrame', () => {
  it('waits for a non-zero layout box before committing srcDoc', () => {
    let frameRect = rect(0, 0);
    vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => frameRect,
    );
    const originalObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    try {
      const ref = createRef<HTMLIFrameElement>();
      render(
        <SandboxedHtmlFrame
          ref={ref}
          title="preview"
          html="<p>hello</p>"
          sandbox="allow-scripts"
          className="preview-frame"
        />,
      );
      const iframe = ref.current;
      expect(iframe).toBeTruthy();
      expect(iframe?.getAttribute('srcdoc')).toBeNull();
      expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');
      expect(MockResizeObserver.instances).toHaveLength(1);

      frameRect = rect(960, 684);
      act(() => {
        MockResizeObserver.instances[0]?.trigger();
      });
      expect(iframe?.getAttribute('srcdoc')).toContain('hello');
      expect(MockResizeObserver.instances[0]?.disconnected).toBe(true);
    } finally {
      globalThis.ResizeObserver = originalObserver;
    }
  });

  it('commits immediately when the mount already has a non-zero box', () => {
    const ref = createRef<HTMLIFrameElement>();
    render(
      <SandboxedHtmlFrame
        ref={ref}
        title="preview"
        html="<p>hello</p>"
        sandbox="allow-scripts"
        className="preview-frame"
      />,
    );
    expect(ref.current?.getAttribute('srcdoc')).toContain('hello');
    expect(ref.current?.className).toContain('preview-frame');
  });

  it('commits the latest html when props change while waiting for layout', () => {
    let frameRect = rect(0, 0);
    vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => frameRect,
    );
    const originalObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    try {
      const view = render(
        <SandboxedHtmlFrame title="preview" html="<p>first</p>" sandbox="allow-scripts" />,
      );
      expect(view.container.querySelector('iframe')?.getAttribute('srcdoc')).toBeNull();
      view.rerender(
        <SandboxedHtmlFrame title="preview" html="<p>second</p>" sandbox="allow-scripts" />,
      );
      frameRect = rect(960, 684);
      act(() => {
        MockResizeObserver.instances[0]?.trigger();
      });
      const iframe = view.container.querySelector('iframe');
      expect(iframe?.getAttribute('srcdoc')).toContain('second');
      expect(iframe?.getAttribute('srcdoc')).not.toContain('first');
    } finally {
      globalThis.ResizeObserver = originalObserver;
    }
  });

  it('disconnects a pending observer on unmount', () => {
    vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockImplementation(() =>
      rect(0, 0),
    );
    const originalObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    try {
      const view = render(
        <SandboxedHtmlFrame title="preview" html="<p>hello</p>" sandbox="allow-scripts" />,
      );
      expect(MockResizeObserver.instances).toHaveLength(1);
      view.unmount();
      expect(MockResizeObserver.instances[0]?.disconnected).toBe(true);
    } finally {
      globalThis.ResizeObserver = originalObserver;
    }
  });

  it('honors forwarded callback ref cleanup functions', () => {
    const cleanupFn = vi.fn();
    const refCallback: RefCallback<HTMLIFrameElement> = vi.fn((node) =>
      node ? cleanupFn : undefined,
    );
    const view = render(
      <SandboxedHtmlFrame
        ref={refCallback}
        title="preview"
        html="<p>hello</p>"
        sandbox="allow-scripts"
      />,
    );
    expect(refCallback).toHaveBeenCalledWith(view.container.querySelector('iframe'));
    view.unmount();
    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it('falls back to polling when ResizeObserver is unavailable', () => {
    vi.useFakeTimers();
    let frameRect = rect(0, 0);
    vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => frameRect,
    );
    const originalObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = undefined as unknown as typeof ResizeObserver;
    try {
      const view = render(
        <SandboxedHtmlFrame title="preview" html="<p>polled</p>" sandbox="allow-scripts" />,
      );
      const iframe = view.container.querySelector('iframe');
      expect(iframe?.getAttribute('srcdoc')).toBeNull();
      frameRect = rect(960, 684);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(iframe?.getAttribute('srcdoc')).toContain('polled');
      act(() => {
        vi.advanceTimersByTime(200);
      });
    } finally {
      globalThis.ResizeObserver = originalObserver;
    }
  });
});

import { configure } from '@testing-library/react';

// Lazy Settings/Models chunks can exceed the 1s Testing Library default on cold, CPU-bound
// CI workers shared with the server/protocol test suites; keep awaits aligned with testTimeout.
configure({ asyncUtilTimeout: 5000 });

// jsdom lacks Web Animations API used by Base UI presence/ScrollArea.
if (typeof Element !== 'undefined') {
  const proto = Element.prototype as Element & {
    getAnimations?: () => Animation[];
  };
  if (typeof proto.getAnimations !== 'function') {
    Object.defineProperty(proto, 'getAnimations', {
      configurable: true,
      value: () => [],
    });
  }
}

// jsdom has no layout engine. Sandboxed preview iframes intentionally defer srcDoc until
// they have a non-zero layout box; give iframes a stable box for component tests while
// layout-gating tests override this getter locally.
if (typeof HTMLIFrameElement !== 'undefined') {
  const original = HTMLIFrameElement.prototype.getBoundingClientRect;
  HTMLIFrameElement.prototype.getBoundingClientRect = function patchedIframeRect(
    this: HTMLIFrameElement,
  ): DOMRect {
    const measured = original.call(this);
    if (measured.width > 0 || measured.height > 0) return measured;
    return {
      x: 0,
      y: 0,
      width: 960,
      height: 684,
      top: 0,
      left: 0,
      right: 960,
      bottom: 684,
      toJSON: () => ({}),
    } as DOMRect;
  };
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
}

// jsdom's Blob predates the standard arrayBuffer()/text() helpers used by real-browser
// download/export flows. Fill the gap in tests via FileReader so the real code path runs.
if (typeof Blob !== 'undefined') {
  if (typeof Blob.prototype.arrayBuffer !== 'function') {
    Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error ?? new Error());
        reader.readAsArrayBuffer(this);
      });
    };
  }
  if (typeof Blob.prototype.text !== 'function') {
    Blob.prototype.text = function text(this: Blob): Promise<string> {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error ?? new Error());
        reader.readAsText(this);
      });
    };
  }
}

// jsdom lacks PointerEvent constructor used by Base UI click dispatch with modifiers.
if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 0;
      this.pointerType = params.pointerType ?? 'mouse';
    }
  }
  window.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
  globalThis.PointerEvent = window.PointerEvent;
}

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

if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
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

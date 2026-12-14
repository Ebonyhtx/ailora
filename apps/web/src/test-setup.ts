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

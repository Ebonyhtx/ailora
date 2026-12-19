import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

describe('service worker capability path bypass', () => {
  it('never intercepts or caches /bundle-preview responses', () => {
    const source = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
    const listeners = new Map<string, (event: unknown) => void>();
    let cacheOpened = 0;
    const context = {
      URL,
      Response: { error: () => ({}) },
      self: {
        addEventListener(type: string, handler: (event: unknown) => void) {
          listeners.set(type, handler);
        },
        location: { origin: 'https://app.ailora.test' },
        skipWaiting: async () => undefined,
        clients: { claim: async () => undefined },
      },
      caches: {
        open: async () => {
          cacheOpened += 1;
          return { match: async () => undefined, put: async () => undefined };
        },
        keys: async () => [],
        delete: async () => true,
      },
      fetch: async () => ({ ok: true, type: 'basic', clone: () => ({}) }),
    };
    runInNewContext(source, context);
    const fetchHandler = listeners.get('fetch');
    expect(fetchHandler).toBeTypeOf('function');
    if (!fetchHandler) throw new Error('service worker fetch listener missing');
    for (const url of [
      'https://app.ailora.test/bundle-preview',
      'https://app.ailora.test/bundle-preview/abc123/index.html',
      'https://app.ailora.test/bundle-preview/abc123/assets/app.js',
    ]) {
      const event = {
        request: {
          method: 'GET',
          url,
          mode: 'navigate',
          headers: { has: () => false },
        },
        respondWith: () => {
          throw new Error(`service worker must not intercept ${url}`);
        },
      };
      expect(() => fetchHandler(event), url).not.toThrow();
    }
    expect(cacheOpened).toBe(0);
  });
});

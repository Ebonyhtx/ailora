import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

export interface LazyRetryOptions {
  /** Number of automatic retries after the initial dynamic import failure (default 1). */
  readonly maxRetries?: number | undefined;
  /** Backoff delay in ms before retrying (default 350). */
  readonly baseDelayMs?: number | undefined;
}

export type SurfaceLoadErrorKind = 'chunk_or_auth' | 'generic';

interface NavigatorConnectionLike {
  readonly saveData?: boolean | undefined;
  readonly effectiveType?: string | undefined;
}

interface IdleWindowLike {
  readonly requestIdleCallback?: (
    callback: (deadline: { readonly didTimeout: boolean; timeRemaining: () => number }) => void,
    options?: { readonly timeout?: number },
  ) => number;
  readonly cancelIdleCallback?: (handle: number) => void;
}

const CHUNK_OR_AUTH_PATTERNS = [
  /chunkloaderror/i,
  /loading chunk/i,
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /unable to preload css/i,
  /unexpected token ['"`]?<['"`]?/i,
  /mime type/i,
  /not a valid javascript mime type/i,
  /\b(?:401|403)\b/,
  /session expired/i,
];

function waitMs(delayMs: number): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, delayMs);
  });
}

/**
 * Classifies lazy-surface errors so stale-deploy chunks and expired reverse-proxy auth sessions
 * guide the user toward a clean one-click reload.
 */
export function classifySurfaceLoadError(error: unknown): SurfaceLoadErrorKind {
  const parts: string[] = [];
  if (error instanceof Error) {
    if (error.name) parts.push(error.name);
    if (error.message) parts.push(error.message);
  } else if (typeof error === 'string') {
    parts.push(error);
  } else if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec['name'] === 'string') parts.push(rec['name']);
    if (typeof rec['message'] === 'string') parts.push(rec['message']);
  }
  const combined = parts.join(' ').trim();
  if (!combined) return 'generic';
  return CHUNK_OR_AUTH_PATTERNS.some((re) => re.test(combined)) ? 'chunk_or_auth' : 'generic';
}

/**
 * Executes a dynamic module loader with bounded retry + backoff (default 1 retry, 350ms).
 */
export async function importWithRetry<T>(
  importer: () => Promise<T>,
  options?: LazyRetryOptions,
): Promise<T> {
  const maxRetries = Math.max(0, options?.maxRetries ?? 1);
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? 350);
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await importer();
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries) {
        await waitMs(baseDelayMs * (attempt + 1));
      }
    }
  }
  throw lastError;
}

/**
 * Wraps `React.lazy` with bounded 1-retry + backoff so transient WAN hiccups recover
 * seamlessly before hitting `SurfaceBoundary`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- matches React.lazy's ComponentType<any> constraint
export function lazyWithRetry<T extends ComponentType<any>>(
  importer: () => Promise<{ readonly default: T }>,
  options?: LazyRetryOptions,
): LazyExoticComponent<T> {
  return lazy(() => importWithRetry(importer, options));
}

export function isDataSaverEnabled(): boolean {
  if (typeof navigator === 'undefined') return false;
  const conn = (navigator as Navigator & { readonly connection?: NavigatorConnectionLike })
    .connection;
  if (!conn) return false;
  if (conn.saveData === true) return true;
  return conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g';
}

export interface IdlePrefetchOptions {
  readonly initialDelayMs?: number | undefined;
  readonly stepDelayMs?: number | undefined;
  readonly idleTimeoutMs?: number | undefined;
}

/**
 * Low-priority idle prefetcher for high-frequency lazy surface chunks after first paint.
 * Strictly honors `navigator.connection?.saveData` and cleans up cleanly on unmount.
 */
export function scheduleIdleSurfacePrefetch(
  loaders: ReadonlyArray<() => Promise<unknown>>,
  options?: IdlePrefetchOptions,
): () => void {
  if (typeof window === 'undefined' || loaders.length === 0 || isDataSaverEnabled()) {
    return () => undefined;
  }

  const win = window as unknown as IdleWindowLike;
  const initialDelayMs = options?.initialDelayMs ?? 1200;
  const stepDelayMs = options?.stepDelayMs ?? 160;
  const idleTimeoutMs = options?.idleTimeoutMs ?? 4000;

  let cancelled = false;
  let nextIndex = 0;
  let idleHandle: number | null = null;
  let timerHandle: number | null = null;

  const scheduleNext = (useInitialDelay: boolean) => {
    if (cancelled || nextIndex >= loaders.length || isDataSaverEnabled()) return;
    if (!useInitialDelay && typeof win.requestIdleCallback === 'function') {
      idleHandle = win.requestIdleCallback(
        () => {
          idleHandle = null;
          runStep();
        },
        { timeout: idleTimeoutMs },
      );
      return;
    }
    timerHandle = window.setTimeout(
      () => {
        timerHandle = null;
        if (typeof win.requestIdleCallback === 'function') {
          idleHandle = win.requestIdleCallback(
            () => {
              idleHandle = null;
              runStep();
            },
            { timeout: idleTimeoutMs },
          );
        } else {
          runStep();
        }
      },
      useInitialDelay ? initialDelayMs : stepDelayMs,
    );
  };

  const runStep = () => {
    if (cancelled || nextIndex >= loaders.length || isDataSaverEnabled()) return;
    const loader = loaders[nextIndex];
    nextIndex += 1;
    if (!loader) return;
    void Promise.resolve()
      .then(() => loader())
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled && nextIndex < loaders.length) {
          scheduleNext(false);
        }
      });
  };

  scheduleNext(true);

  return () => {
    cancelled = true;
    if (timerHandle !== null) {
      window.clearTimeout(timerHandle);
      timerHandle = null;
    }
    if (idleHandle !== null && typeof win.cancelIdleCallback === 'function') {
      win.cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
  };
}

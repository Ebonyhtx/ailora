import type { QueryClient, QueryKey } from '@tanstack/react-query';

export interface CoalescedInvalidator {
  schedule: (key: string, fn: () => void, delayMs?: number) => void;
  scheduleInvalidate: (
    key: string,
    queryKey: QueryKey,
    options?: {
      readonly exact?: boolean | undefined;
      readonly delayMs?: number | undefined;
    },
  ) => void;
  cancel: (key: string) => void;
  cancelPrefix: (prefix: string) => void;
  cancelAll: () => void;
}

/**
 * Coalesces bursty WebSocket domain events into targeted entity-keyed TanStack Query
 * invalidations (`refetchType: 'active'`), and supports immediate cancellation on dialog close
 * or thread switch.
 */
export function createCoalescedInvalidator(queryClient: QueryClient): CoalescedInvalidator {
  const timers = new Map<string, number>();

  const cancel = (key: string) => {
    const existing = timers.get(key);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      timers.delete(key);
    }
  };

  const cancelPrefix = (prefix: string) => {
    for (const [key, timer] of timers.entries()) {
      if (key.startsWith(prefix)) {
        window.clearTimeout(timer);
        timers.delete(key);
      }
    }
  };

  const schedule = (key: string, fn: () => void, delayMs = 80) => {
    cancel(key);
    const timer = window.setTimeout(() => {
      timers.delete(key);
      fn();
    }, delayMs);
    timers.set(key, timer);
  };

  const scheduleInvalidate = (
    key: string,
    queryKey: QueryKey,
    options?: {
      readonly exact?: boolean | undefined;
      readonly delayMs?: number | undefined;
    },
  ) => {
    const exact = options?.exact ?? true;
    const delayMs = options?.delayMs ?? 80;
    schedule(
      key,
      () => {
        void queryClient.invalidateQueries({
          queryKey,
          exact,
          refetchType: 'active',
        });
      },
      delayMs,
    );
  };

  const cancelAll = () => {
    for (const timer of timers.values()) {
      window.clearTimeout(timer);
    }
    timers.clear();
  };

  return { schedule, scheduleInvalidate, cancel, cancelPrefix, cancelAll };
}

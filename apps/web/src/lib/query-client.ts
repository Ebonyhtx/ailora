import { QueryClient } from '@tanstack/react-query';

export const AILORA_DEFAULT_STALE_TIME_MS = 15_000;

/**
 * Root TanStack Query client factory for the Ailora Web client (ADR-0118).
 * Keeps `retry: false` so failures surface deterministically in production and tests,
 * and disables window-focus refetches in favor of WebSocket incremental cache sync.
 */
export function createAiloraQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        staleTime: AILORA_DEFAULT_STALE_TIME_MS,
      },
    },
  });
}

import { queryOptions, type QueryClient } from '@tanstack/react-query';
import type { RunLiveActivity } from '@ailora/protocol';
import { ailoraApi } from '../lib/api.js';
import type {
  BrowserSessionEventRecord,
  BrowserSessionRecord,
  RunDetailPayload,
  RunRecord,
  TrashListPayload,
} from '../lib/types.js';
import { queryKeys } from './query-keys.js';

export function threadsListQueryOptions(includeArchived = true) {
  return queryOptions({
    queryKey: queryKeys.threads.list(includeArchived),
    queryFn: ({ signal }) => ailoraApi.listThreads(includeArchived, { signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function runsListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.runs.list(),
    queryFn: ({ signal }) => ailoraApi.listRuns({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function routinesListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.routines.list(),
    queryFn: ({ signal }) => ailoraApi.listRoutines({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function requestsListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.requests.list(),
    queryFn: ({ signal }) => ailoraApi.listRequests({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function attentionCapsuleQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.attention.capsule(),
    queryFn: ({ signal }) => ailoraApi.getAttentionCapsule({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function goalsListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.goals.list(),
    queryFn: ({ signal }) => ailoraApi.listGoals({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function boardsListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.boards.list(),
    queryFn: ({ signal }) => ailoraApi.listBoards({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function libraryListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.library.list(),
    queryFn: ({ signal }) => ailoraApi.listLibrary({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function libraryTrashQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.library.trash(),
    queryFn: async ({ signal }): Promise<TrashListPayload | null> => {
      const payload = await ailoraApi.listLibraryTrash({ signal });
      return Array.isArray(payload?.boards) ? payload : null;
    },
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function identityDocsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.identity.docs(),
    queryFn: ({ signal }) => ailoraApi.listIdentityDocs({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function browserSessionsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.browser.sessions(),
    queryFn: async ({ signal }) => {
      const res = await ailoraApi.listBrowserSessions(false, { signal });
      return { items: Array.isArray(res?.items) ? res.items : [] };
    },
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function browserSiteStatesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.browser.siteStates(),
    queryFn: async ({ signal }) => {
      const res = await ailoraApi.listBrowserSiteStates({ signal });
      return { items: Array.isArray(res?.items) ? res.items : [] };
    },
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function browserBridgeStatusQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.browser.bridgeStatus(),
    queryFn: ({ signal }) => ailoraApi.getBrowserBridgeStatus({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function mailboxQueryOptions(limit = 40) {
  return queryOptions({
    queryKey: queryKeys.mailbox.summary(limit),
    queryFn: async ({ signal }) => {
      const payload = await ailoraApi.getMailbox({ limit, signal });
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return payload;
    },
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function emailAccountsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.security.emailAccounts(),
    queryFn: async ({ signal }) => {
      const payload = await ailoraApi.listEmailAccounts({ signal });
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      return payload;
    },
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function devicesListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.devices.list(),
    queryFn: ({ signal }) => ailoraApi.listDevices({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function runnerDevicesQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.devices.runners(),
    queryFn: ({ signal }) => ailoraApi.listRunnerDevices({ signal }),
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function pluginsListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.plugins.list(),
    queryFn: async ({ signal }) => {
      const res = await ailoraApi.listPlugins({ signal });
      return { items: Array.isArray(res?.items) ? res.items : [] };
    },
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function mcpServersListQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.plugins.mcpServers(),
    queryFn: async ({ signal }) => {
      const res = await ailoraApi.listMcpServers({ signal });
      return { items: Array.isArray(res?.items) ? res.items : [] };
    },
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function authorizationsQueryOptions() {
  return queryOptions({
    queryKey: queryKeys.security.authorizations(),
    queryFn: async ({ signal }) => {
      const res = await ailoraApi.listAuthorizations({ signal });
      return { items: Array.isArray(res?.items) ? res.items : [] };
    },
    staleTime: Infinity,
    refetchOnMount: false,
  });
}

export function searchQueryOptions(q: string) {
  return queryOptions({
    queryKey: queryKeys.search(q),
    queryFn: ({ signal }) => ailoraApi.search(q, { signal }),
    staleTime: 5_000,
  });
}

function isNewerActivity(
  existing: RunLiveActivity | null | undefined,
  incoming: RunLiveActivity,
): boolean {
  if (!existing) return true;
  const existingMs = Date.parse(existing.updated_at);
  const incomingMs = Date.parse(incoming.updated_at);
  if (Number.isFinite(existingMs) && Number.isFinite(incomingMs) && existingMs > incomingMs) {
    return false;
  }
  return true;
}

/**
 * Incrementally patches a run's transient `live_activity` directly into active TanStack Query
 * cache entries (`runs.list()` and `runs.detail(runId)`) without triggering a network round-trip.
 */
export function patchRunLiveActivityInCache(
  queryClient: QueryClient,
  activity: RunLiveActivity,
): void {
  queryClient.setQueryData<{ items: RunRecord[] }>(queryKeys.runs.list(), (prev) => {
    if (!prev) return prev;
    let changed = false;
    const nextItems = prev.items.map((run) => {
      if (run.id !== activity.run_id || run.status !== 'running') return run;
      if (!isNewerActivity(run.live_activity, activity)) return run;
      changed = true;
      return { ...run, live_activity: activity };
    });
    return changed ? { items: nextItems } : prev;
  });

  queryClient.setQueryData<RunDetailPayload>(queryKeys.runs.detail(activity.run_id), (prev) => {
    if (!prev || prev.run.status !== 'running') return prev;
    if (!isNewerActivity(prev.live_activity, activity)) return prev;
    return { ...prev, live_activity: activity };
  });
}

export function patchBrowserSessionInCache(
  queryClient: QueryClient,
  session: BrowserSessionRecord,
): void {
  queryClient.setQueryData<{ items: BrowserSessionRecord[] }>(
    queryKeys.browser.sessions(),
    (prev) => {
      if (!prev) return { items: [session] };
      const exists = prev.items.some((item) => item.id === session.id);
      return {
        items: exists
          ? prev.items.map((item) => (item.id === session.id ? session : item))
          : [session, ...prev.items],
      };
    },
  );
  queryClient.setQueryData<{
    session: BrowserSessionRecord;
    events: BrowserSessionEventRecord[];
  }>(queryKeys.browser.session(session.id), (prev) => (prev ? { ...prev, session } : prev));
}

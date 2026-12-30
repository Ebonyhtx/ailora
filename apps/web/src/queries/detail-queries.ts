import { queryOptions } from '@tanstack/react-query';
import { ailoraApi } from '../lib/api.js';
import type { RunDetailPayload, RunRecord } from '../lib/types.js';
import { queryKeys } from './query-keys.js';

export const ACTIVE_RUN_POLL_INTERVAL_MS = 2_000;

export function isRunStatusActive(status: RunRecord['status']): boolean {
  return status === 'running' || status === 'queued';
}

export function isRunDetailActive(detail: RunDetailPayload | undefined | null): boolean {
  if (!detail) return false;
  if (isRunStatusActive(detail.run.status)) return true;
  return (detail.child_runs ?? []).some((child) => isRunStatusActive(child.run.status));
}

export function runDetailQueryOptions(runId: string) {
  return queryOptions({
    queryKey: queryKeys.runs.detail(runId),
    queryFn: ({ signal }) => ailoraApi.getRunDetails(runId, { signal }),
    staleTime: 0,
  });
}

export function routineDetailQueryOptions(routineId: string) {
  return queryOptions({
    queryKey: queryKeys.routines.detail(routineId),
    queryFn: ({ signal }) => ailoraApi.getRoutineDetail(routineId, { signal }),
    staleTime: 0,
  });
}

export function requestDetailQueryOptions(requestId: string) {
  return queryOptions({
    queryKey: queryKeys.requests.detail(requestId),
    queryFn: ({ signal }) => ailoraApi.getRequestDetail(requestId, { signal }),
    staleTime: 0,
  });
}

export function browserSessionDetailQueryOptions(sessionId: string) {
  return queryOptions({
    queryKey: queryKeys.browser.session(sessionId),
    queryFn: ({ signal }) => ailoraApi.getBrowserSession(sessionId, { signal }),
    staleTime: 0,
  });
}

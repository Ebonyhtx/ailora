import type { RequestEntry, RunRecord } from './types.js';
import { comparePendingRequests } from './request-queue.js';

export interface ActiveRunEntry {
  readonly run: RunRecord;
  readonly pendingRequests: readonly RequestEntry[];
  readonly expiredWaitingRequests: readonly RequestEntry[];
  readonly priority: 0 | 1 | 2 | 3;
  readonly headExpiresAtMs: number;
  readonly headCreatedAtMs: number;
}

const RECENT_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;

function isWaitingRunStatus(status: RunRecord['status']): boolean {
  return status === 'awaiting_user' || status === 'awaiting_approval';
}

function priorityForRun(run: RunRecord): 0 | 1 | 2 | 3 {
  if (isWaitingRunStatus(run.status)) return 0;
  if (run.status === 'paused' || run.status === 'interrupted' || run.status === 'failed') {
    return 1;
  }
  if (run.status === 'running') return 2;
  return 3;
}

function isActiveRun(run: RunRecord, nowMs: number): boolean {
  if (run.parent_run_id) return false;
  if (
    run.status === 'running' ||
    run.status === 'queued' ||
    run.status === 'awaiting_approval' ||
    run.status === 'awaiting_user' ||
    run.status === 'paused' ||
    run.status === 'interrupted'
  ) {
    return true;
  }
  if (run.status === 'failed') {
    const updatedMs = Date.parse(run.updated_at);
    return Number.isFinite(updatedMs) && nowMs - updatedMs <= RECENT_FAILURE_WINDOW_MS;
  }
  return false;
}

function requestBelongsToRun(request: RequestEntry, runId: string): boolean {
  return request.run_id === runId;
}

export function selectActiveRuns(
  runs: readonly RunRecord[],
  requests: readonly RequestEntry[],
  nowMs: number,
): ActiveRunEntry[] {
  const entries: ActiveRunEntry[] = [];
  for (const run of runs) {
    if (!isActiveRun(run, nowMs)) continue;
    const runRequests = requests.filter((request) => requestBelongsToRun(request, run.id));
    const pendingRequests = runRequests
      .filter(
        (request) =>
          request.status === 'pending' &&
          !request.dismissed_at &&
          (request.source_kind === 'approval' || request.source_kind === 'checkpoint'),
      )
      .sort(comparePendingRequests);
    const expiredWaitingRequests = runRequests.filter(
      (request) =>
        request.source_kind === 'approval' &&
        request.status === 'expired' &&
        (request.dismissed_at || request.status === 'expired'),
    );
    const headRequest = pendingRequests[0] ?? null;
    const headExpiresAtMs = headRequest?.expires_at
      ? Date.parse(headRequest.expires_at)
      : Number.POSITIVE_INFINITY;
    const headCreatedAtMs = headRequest
      ? Date.parse(headRequest.created_at)
      : Date.parse(run.created_at);
    entries.push({
      run,
      pendingRequests,
      expiredWaitingRequests,
      priority: priorityForRun(run),
      headExpiresAtMs: Number.isFinite(headExpiresAtMs)
        ? headExpiresAtMs
        : Number.POSITIVE_INFINITY,
      headCreatedAtMs: Number.isFinite(headCreatedAtMs) ? headCreatedAtMs : 0,
    });
  }
  return entries.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.headExpiresAtMs !== b.headExpiresAtMs) return a.headExpiresAtMs - b.headExpiresAtMs;
    if (a.headCreatedAtMs !== b.headCreatedAtMs) return a.headCreatedAtMs - b.headCreatedAtMs;
    const updatedDiff = Date.parse(b.run.updated_at) - Date.parse(a.run.updated_at);
    if (Number.isFinite(updatedDiff) && updatedDiff !== 0) return updatedDiff;
    return a.run.id.localeCompare(b.run.id);
  });
}

export function isActiveRunWaitingForUser(entry: ActiveRunEntry): boolean {
  return entry.priority === 0;
}

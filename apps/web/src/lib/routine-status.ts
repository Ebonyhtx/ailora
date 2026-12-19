import type { RoutineRecord } from './types.js';

type RoutineVisibilityFields = Pick<
  RoutineRecord,
  'cron_expr' | 'enabled' | 'last_status' | 'last_run_at' | 'next_run_at'
>;

/**
 * A one-shot commitment leaves the 约定 list only after it actually fired or
 * was skipped as a misfire. Manually pausing it must keep it visible and
 * re-enableable, exactly like a paused recurring commitment.
 */
export function isFinishedOneShot(routine: RoutineVisibilityFields): boolean {
  if (routine.cron_expr.trim() !== '@once' || routine.enabled === 1) return false;
  const status = routine.last_status?.trim() ?? '';
  if (status) return status === 'completed' || status === 'skipped_misfire';
  // Legacy fired rows predate last_status; the scheduler stamped both timestamps together.
  return Boolean(routine.last_run_at && routine.last_run_at === routine.next_run_at);
}

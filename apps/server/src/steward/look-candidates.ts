import type { DatabaseSync } from 'node:sqlite';
import { appendAuditLog, withImmediateTx } from '../db/index.js';

export type LookSlot = 'morning' | 'noon' | 'evening';

export interface LookCandidate {
  readonly goal_id: string;
  readonly title: string;
  readonly hint: 'needs_action' | 'new_information' | 'quiet';
  readonly latest_run_id: string | null;
  readonly latest_run_status: string | null;
  readonly updated_at: string;
}

export interface LookPreparation {
  readonly slot: LookSlot;
  readonly date_key: string;
  readonly prepared_at: string;
  readonly readonly_note: string;
  readonly candidates: readonly LookCandidate[];
}

const LOOK_LATEST_META_KEY = 'steward_look_latest_v1';

function zonedClock(
  nowIso: string,
  timeZone: string | undefined,
): {
  readonly hour: number;
  readonly dateKey: string;
} {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(new Date(nowIso));
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? '';
    const raw = Number.parseInt(get('hour'), 10);
    return {
      hour: raw === 24 ? 0 : Number.isFinite(raw) ? raw : 0,
      dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    };
  } catch {
    const d = new Date(nowIso);
    return { hour: d.getUTCHours(), dateKey: d.toISOString().slice(0, 10) };
  }
}

/** Morning / noon / evening slots for system-managed "look" candidate preparation. */
export function lookSlotForHour(
  nowIso: string,
  timeZone?: string,
): { readonly slot: LookSlot; readonly dateKey: string } | null {
  const { hour, dateKey } = zonedClock(nowIso, timeZone);
  if (hour >= 6 && hour < 11) return { slot: 'morning', dateKey };
  if (hour >= 11 && hour < 16) return { slot: 'noon', dateKey };
  if (hour >= 17 && hour < 22) return { slot: 'evening', dateKey };
  return null;
}

/**
 * Read-only preparation of "what to look at" candidates three times a day. It only computes
 * and stores candidate hints for the main agent / goal UI; it never creates runs, messages or
 * attention-queue entries, and never interrupts the user.
 */
export function prepareLookCandidates(input: {
  readonly db: DatabaseSync;
  readonly nowIso?: string | undefined;
  readonly timeZone?: string | undefined;
}): LookPreparation {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso) || Date.now();
  const clock = zonedClock(nowIso, input.timeZone);
  const slot = (lookSlotForHour(nowIso, input.timeZone)?.slot ?? 'morning') as LookSlot;
  const goals = input.db
    .prepare(
      `SELECT id, title, updated_at FROM goals
       WHERE status = 'active' AND parent_id IS NULL
       ORDER BY updated_at DESC LIMIT 12`,
    )
    .all() as Array<{ id: string; title: string; updated_at: string }>;
  const latestRunStmt = input.db.prepare(
    `SELECT id, status, updated_at, recovery_state_json FROM runs
     WHERE goal_id = ? AND agent_role <> 'verifier'
     ORDER BY created_at DESC LIMIT 1`,
  );
  const candidates: LookCandidate[] = [];
  for (const goal of goals) {
    const run = latestRunStmt.get(goal.id) as
      | {
          id: string;
          status: string;
          updated_at: string;
          recovery_state_json: string | null;
        }
      | undefined;
    let isCheckpointOrStagnationPaused = false;
    if (run?.status === 'paused' && run.recovery_state_json) {
      try {
        const rec = JSON.parse(run.recovery_state_json) as { paused_reason?: unknown };
        isCheckpointOrStagnationPaused =
          rec.paused_reason === 'step_checkpoint' || rec.paused_reason === 'stagnation';
      } catch {
        isCheckpointOrStagnationPaused = false;
      }
    }
    let hint: LookCandidate['hint'] = 'quiet';
    if (
      run &&
      (run.status === 'awaiting_approval' ||
        run.status === 'awaiting_user' ||
        run.status === 'failed' ||
        isCheckpointOrStagnationPaused)
    ) {
      hint = 'needs_action';
    } else if (
      run &&
      run.status === 'completed' &&
      Number.isFinite(Date.parse(run.updated_at)) &&
      nowMs - Date.parse(run.updated_at) <= 24 * 60 * 60 * 1000
    ) {
      hint = 'new_information';
    }
    candidates.push({
      goal_id: goal.id,
      title: goal.title,
      hint,
      latest_run_id: run?.id ?? null,
      latest_run_status: run?.status ?? null,
      updated_at: (run?.updated_at ?? goal.updated_at) || goal.updated_at,
    });
  }
  candidates.sort((a, b) => {
    const weight = (h: LookCandidate['hint']) =>
      h === 'needs_action' ? 2 : h === 'new_information' ? 1 : 0;
    return weight(b.hint) - weight(a.hint) || b.updated_at.localeCompare(a.updated_at);
  });
  const preparation: LookPreparation = {
    slot,
    date_key: clock.dateKey,
    prepared_at: nowIso,
    readonly_note: 'Prepared silently for review; nothing is sent or pushed.',
    candidates: candidates.slice(0, 8),
  };
  withImmediateTx(input.db, () => {
    input.db
      .prepare(
        `INSERT INTO system_meta (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(LOOK_LATEST_META_KEY, JSON.stringify(preparation), nowIso);
    appendAuditLog(input.db, {
      actor: 'system:steward',
      plane: 'steward',
      action: 'steward.look_candidates.prepared',
      targetRef: `${preparation.date_key}:${preparation.slot}`,
      metadata: {
        slot: preparation.slot,
        date_key: preparation.date_key,
        candidate_count: preparation.candidates.length,
      },
      timestamp: nowIso,
    });
  });
  return preparation;
}

export function getLatestLookCandidates(db: DatabaseSync): LookPreparation | null {
  const row = db
    .prepare('SELECT value FROM system_meta WHERE key = ?')
    .get(LOOK_LATEST_META_KEY) as { value: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.value) as LookPreparation;
  } catch {
    return null;
  }
}

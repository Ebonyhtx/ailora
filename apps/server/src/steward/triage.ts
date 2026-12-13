import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, shouldSurfaceAttention, type FocusMode } from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../db/index.js';

export type AttentionKind = 'approval' | 'digest' | 'spark_review' | 'run_alert';
export type SurfaceTarget = 'capsule' | 'digest' | 'goals' | 'archive';

export interface AttentionQueueRow {
  readonly id: string;
  readonly kind: AttentionKind;
  readonly ref_id: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly surface_target: SurfaceTarget;
  readonly min_focus_mode: FocusMode;
  readonly expires_at: string | null;
  readonly resolved_at: string | null;
  readonly created_at: string;
}

export interface TriageCandidateInput {
  readonly kind: AttentionKind;
  readonly refId: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly requiresExplicitApproval?: boolean | undefined;
  readonly isGoalTrackerUpdate?: boolean | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly nowIso?: string | undefined;
}

/**
 * Attention Triage Engine (`docs/02` Plane 4): enforces active Focus Mode and daily interruption
 * budgets so Ailora remains un-nagging by default.
 */
export class AttentionTriageEngine {
  constructor(private readonly db: DatabaseSync) {}

  evaluateAndEnqueue(input: TriageCandidateInput): AttentionQueueRow {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const todayDate = nowIso.slice(0, 10);

    return withImmediateTx(this.db, () => {
      const state = this.db
        .prepare(
          `SELECT focus_mode, timezone, interruption_budget_daily, interrupts_today, budget_reset_date
           FROM user_state WHERE id = 1`,
        )
        .get() as
        | {
            focus_mode: FocusMode;
            timezone: string;
            interruption_budget_daily: number;
            interrupts_today: number;
            budget_reset_date: string;
          }
        | undefined;

      if (!state) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Singleton user_state row missing');
      }

      const prefs = this.loadUiPrefs();

      let interruptsToday = state.interrupts_today;
      if (state.budget_reset_date !== todayDate) {
        interruptsToday = 0;
        this.db
          .prepare(
            'UPDATE user_state SET interrupts_today = 0, budget_reset_date = ?, updated_at = ? WHERE id = 1',
          )
          .run(todayDate, nowIso);
      }

      const effectiveDailyLimit = prefs.proactive_reminders_enabled
        ? Math.max(0, Math.min(999, prefs.max_proactive_per_day ?? state.interruption_budget_daily))
        : 0;
      const inQuietHours =
        prefs.quiet_hours_enabled &&
        isIsoInQuietHours(nowIso, prefs.quiet_hours_start, prefs.quiet_hours_end, state.timezone);

      const requiresApproval = input.requiresExplicitApproval === true;
      const surfaceNow = shouldSurfaceAttention(state.focus_mode, input.urgency, requiresApproval);
      const budgetRemaining = interruptsToday < effectiveDailyLimit;

      let surfaceTarget: SurfaceTarget = 'archive';
      let minFocusMode: FocusMode = 'life';

      if (inQuietHours && !requiresApproval && input.urgency < 0.95) {
        // Quiet-hours NO_REPLY suppression: silently archive non-emergency nudges
        surfaceTarget = 'archive';
        minFocusMode = 'life';
      } else if (requiresApproval && (surfaceNow || input.urgency >= 0.85)) {
        surfaceTarget = 'capsule';
        minFocusMode = 'deep_focus';
      } else if (input.isGoalTrackerUpdate) {
        surfaceTarget = 'goals';
        minFocusMode = 'work';
      } else if (surfaceNow && budgetRemaining && input.actionability >= 0.6) {
        surfaceTarget = 'capsule';
        minFocusMode = state.focus_mode;
      } else if (input.urgency >= 0.45 || input.actionability >= 0.5) {
        surfaceTarget = 'digest';
        minFocusMode = 'life';
      }

      const id = `att_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO attention_queue (
             id, kind, ref_id, title, urgency, actionability,
             surface_target, min_focus_mode, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.refId,
          input.title,
          input.urgency,
          input.actionability,
          surfaceTarget,
          minFocusMode,
          input.expiresAt ?? null,
          nowIso,
        );

      if (surfaceTarget === 'capsule') {
        this.db
          .prepare(
            'UPDATE user_state SET interrupts_today = interrupts_today + 1, updated_at = ? WHERE id = 1',
          )
          .run(nowIso);
      }

      appendEventLog(this.db, {
        eventType: 'capsule.updated',
        entityType: 'attention',
        entityId: id,
        payload: {
          attention_id: id,
          kind: input.kind,
          surface_target: surfaceTarget,
          title: input.title,
        },
        createdAt: nowIso,
      });

      const created = this.db.prepare('SELECT * FROM attention_queue WHERE id = ?').get(id) as
        AttentionQueueRow | undefined;
      if (!created)
        throw new AiloraError('ERR_TX_INVARIANT', 'Missing attention_queue row after insert');
      return created;
    });
  }

  getCapsuleItems(limit = 20): readonly AttentionQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM attention_queue
         WHERE resolved_at IS NULL AND surface_target = 'capsule'
         ORDER BY urgency DESC, created_at DESC LIMIT ?`,
      )
      .all(limit) as unknown as AttentionQueueRow[];
  }

  /**
   * Consumes background `attention.run_completed` signals produced by `ConcurrentRunPool`,
   * routing non-intrusive triage updates without directly messaging clients.
   */
  reconcileRunCompletion(
    runId?: string,
    nowIso = new Date().toISOString(),
  ): readonly AttentionQueueRow[] {
    const signals = (
      runId
        ? this.db
            .prepare(
              `SELECT id, run_id, payload_json FROM router_signals
               WHERE signal_type = 'attention.run_completed' AND status = 'pending' AND run_id = ?`,
            )
            .all(runId)
        : this.db
            .prepare(
              `SELECT id, run_id, payload_json FROM router_signals
               WHERE signal_type = 'attention.run_completed' AND status = 'pending'
               ORDER BY created_at ASC LIMIT 20`,
            )
            .all()
    ) as Array<{ id: string; run_id: string | null; payload_json: string }>;

    const triaged: AttentionQueueRow[] = [];
    for (const sig of signals) {
      let title = '任务有新进展';
      let urgency = 0.52;
      try {
        const payload = JSON.parse(sig.payload_json) as { title?: string; status?: string };
        if (payload.title) title = payload.title;
        if (payload.status === 'failed') urgency = 0.82;
      } catch {
        // Use defaults
      }

      const row = this.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: sig.run_id ?? sig.id,
        title,
        urgency,
        actionability: 0.65,
        nowIso,
      });
      triaged.push(row);

      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            "UPDATE router_signals SET status = 'done', processed_at = ?, updated_at = ? WHERE id = ?",
          )
          .run(nowIso, nowIso, sig.id);
      });
    }
    return triaged;
  }

  private loadUiPrefs(): {
    readonly quiet_hours_enabled: boolean;
    readonly quiet_hours_start: string;
    readonly quiet_hours_end: string;
    readonly proactive_reminders_enabled: boolean;
    readonly max_proactive_per_day?: number | undefined;
  } {
    const row = this.db.prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'").get() as
      { value: string } | undefined;
    if (!row) {
      return {
        quiet_hours_enabled: false,
        quiet_hours_start: '23:00',
        quiet_hours_end: '07:30',
        proactive_reminders_enabled: true,
      };
    }
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      return {
        quiet_hours_enabled: Boolean(parsed['quiet_hours_enabled']),
        quiet_hours_start:
          typeof parsed['quiet_hours_start'] === 'string' ? parsed['quiet_hours_start'] : '23:00',
        quiet_hours_end:
          typeof parsed['quiet_hours_end'] === 'string' ? parsed['quiet_hours_end'] : '07:30',
        proactive_reminders_enabled:
          parsed['proactive_reminders_enabled'] === undefined
            ? true
            : Boolean(parsed['proactive_reminders_enabled']),
        max_proactive_per_day:
          typeof parsed['max_proactive_per_day'] === 'number'
            ? parsed['max_proactive_per_day']
            : undefined,
      };
    } catch {
      return {
        quiet_hours_enabled: false,
        quiet_hours_start: '23:00',
        quiet_hours_end: '07:30',
        proactive_reminders_enabled: true,
      };
    }
  }
}

function parseMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  const h = Number.parseInt(hStr ?? '0', 10);
  const m = Number.parseInt(mStr ?? '0', 10);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return ((h % 24) * 60 + (m % 60) + 1440) % 1440;
}

export function isIsoInQuietHours(
  iso: string,
  startHHMM: string,
  endHHMM: string,
  timeZone?: string,
): boolean {
  let curMinutes = 0;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(iso));
    const h = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10) % 24;
    const m = Number.parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10) % 60;
    curMinutes = h * 60 + m;
  } catch {
    const d = new Date(iso);
    curMinutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  const start = parseMinutes(startHHMM);
  const end = parseMinutes(endHHMM);
  if (start === end) return false;
  if (start < end) {
    return curMinutes >= start && curMinutes < end;
  }
  return curMinutes >= start || curMinutes < end;
}

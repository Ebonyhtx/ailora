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
          `SELECT focus_mode, interruption_budget_daily, interrupts_today, budget_reset_date
           FROM user_state WHERE id = 1`,
        )
        .get() as
        | {
            focus_mode: FocusMode;
            interruption_budget_daily: number;
            interrupts_today: number;
            budget_reset_date: string;
          }
        | undefined;

      if (!state) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Singleton user_state row missing');
      }

      let interruptsToday = state.interrupts_today;
      if (state.budget_reset_date !== todayDate) {
        interruptsToday = 0;
        this.db
          .prepare(
            'UPDATE user_state SET interrupts_today = 0, budget_reset_date = ?, updated_at = ? WHERE id = 1',
          )
          .run(todayDate, nowIso);
      }

      const requiresApproval = input.requiresExplicitApproval === true;
      const surfaceNow = shouldSurfaceAttention(state.focus_mode, input.urgency, requiresApproval);
      const budgetRemaining = interruptsToday < state.interruption_budget_daily;

      let surfaceTarget: SurfaceTarget = 'archive';
      let minFocusMode: FocusMode = 'life';

      if (requiresApproval && (surfaceNow || input.urgency >= 0.85)) {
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
}

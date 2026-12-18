import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { SYSTEM_META_KEYS, readSystemMeta } from '../config/system-meta.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

export type AttentionKind = 'approval' | 'digest' | 'run_alert';
export type SurfaceTarget = 'capsule' | 'digest' | 'goals' | 'archive';

export interface AttentionQueueRow {
  readonly id: string;
  readonly kind: AttentionKind;
  readonly ref_id: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly surface_target: SurfaceTarget;
  readonly expires_at: string | null;
  readonly resolved_at: string | null;
  readonly created_at: string;
  readonly dedupe_key?: string | null;
  readonly suppressed_reason?: string | null;
}

export interface AttentionCandidateInput {
  readonly kind: AttentionKind;
  readonly refId: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly requiresExplicitApproval?: boolean | undefined;
  readonly preferredSurface?: 'capsule' | 'digest' | undefined;
  readonly userRequested?: boolean | undefined;
  readonly isGoalTrackerUpdate?: boolean | undefined;
  readonly dedupeKey?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly cooldownHours?: number | undefined;
  readonly nowIso?: string | undefined;
}

/**
 * Standalone Attention Gate (ADR-0022, amended by ADR-0060): keeps only coarse user switches,
 * expiry, dedupe/cooldown and the approval/checkpoint explicit-delivery exemption. Delivery
 * choice is model-led; the focus_mode/feedback/score columns were removed by migration 0036
 * (ADR-0067 Phase 2 cleanup). It never composes or rewrites user-facing prose.
 */
export class AttentionGate {
  constructor(
    private readonly db: DatabaseSync,
    private readonly options: { readonly dataDir?: string | undefined } = {},
  ) {}

  evaluateAndEnqueue(input: AttentionCandidateInput): AttentionQueueRow {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    return withImmediateTx(this.db, () => {
      // Expire unresolved items whose shelf-life has passed before dedupe.
      this.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, 'expired')
           WHERE resolved_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .run(nowIso, nowIso);

      let cooldownRecent: AttentionQueueRow | undefined;
      if (input.dedupeKey) {
        const existing = this.db
          .prepare(
            `SELECT * FROM attention_queue
             WHERE dedupe_key = ? AND resolved_at IS NULL
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(input.dedupeKey) as AttentionQueueRow | undefined;
        if (existing) {
          appendAuditLog(this.db, {
            actor: 'system:attention-gate',
            plane: 'steward',
            action: 'attention.deduplicated',
            targetRef: existing.id,
            metadata: {
              kind: input.kind,
              ref_id: input.refId,
              dedupe_key: input.dedupeKey,
              reused_attention_id: existing.id,
              surface_target: existing.surface_target,
            },
            timestamp: nowIso,
          });
          return existing;
        }

        if (input.cooldownHours && input.cooldownHours > 0) {
          const cutoff = new Date(nowMs - input.cooldownHours * 60 * 60 * 1000).toISOString();
          // Cooldown suppresses a fresh alert in the window; it never returns/reuses a
          // resolved or expired row (which would resurface stale content).
          cooldownRecent = this.db
            .prepare(
              `SELECT * FROM attention_queue
               WHERE dedupe_key = ? AND created_at >= ?
               ORDER BY created_at DESC LIMIT 1`,
            )
            .get(input.dedupeKey, cutoff) as AttentionQueueRow | undefined;
        }
      }

      const prefs = loadUiPrefs(this.db);
      const proactiveAllowed = prefs.proactive_reminders_enabled;
      const requiresApproval = input.requiresExplicitApproval === true;
      const userRequested = input.userRequested === true;

      let surfaceTarget: SurfaceTarget = 'archive';
      let suppressedReason: string | null = null;

      if (input.expiresAt && Date.parse(input.expiresAt) <= nowMs) {
        // Expiry is checked before every exemption: an expired candidate must never surface
        // as a capsule (including explicit reminders and approval-required cards).
        surfaceTarget = 'archive';
        suppressedReason = 'expired';
      } else if (cooldownRecent) {
        surfaceTarget = 'archive';
        suppressedReason = 'cooldown';
      } else if (userRequested) {
        // Explicit user-requested reminders are exempt from proactive switches.
        surfaceTarget = 'capsule';
      } else if (requiresApproval) {
        // Approval/checkpoint candidates are never suppressed by proactive switches.
        surfaceTarget = 'capsule';
      } else if (input.isGoalTrackerUpdate) {
        surfaceTarget = 'goals';
      } else if (!proactiveAllowed) {
        surfaceTarget = 'archive';
        suppressedReason = 'proactive_preferences';
      } else if (input.preferredSurface === 'digest') {
        surfaceTarget = 'digest';
        suppressedReason = 'model_digest';
      } else {
        surfaceTarget = 'capsule';
      }

      const id = `att_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO attention_queue (
             id, kind, ref_id, title, urgency, actionability,
             surface_target, expires_at, created_at,
             dedupe_key, suppressed_reason, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.refId,
          input.title,
          input.urgency,
          input.actionability,
          surfaceTarget,
          input.expiresAt ?? null,
          nowIso,
          input.dedupeKey ?? null,
          suppressedReason,
          suppressedReason === 'cooldown' ? nowIso : null,
        );

      appendEventLog(this.db, {
        eventType: 'capsule.updated',
        entityType: 'attention',
        entityId: id,
        payload: {
          attention_id: id,
          kind: input.kind,
          surface_target: surfaceTarget,
          suppressed_reason: suppressedReason,
          title: input.title,
        },
        createdAt: nowIso,
      });
      appendAuditLog(this.db, {
        actor: 'system:attention-gate',
        plane: 'steward',
        action: 'attention.enqueued',
        targetRef: id,
        metadata: {
          kind: input.kind,
          ref_id: input.refId,
          surface_target: surfaceTarget,
          suppressed_reason: suppressedReason,
          user_requested: userRequested,
          requires_explicit_approval: requiresApproval,
          preferred_surface: input.preferredSurface ?? null,
        },
        timestamp: nowIso,
      });

      if (cooldownRecent) {
        appendAuditLog(this.db, {
          actor: 'system:attention-gate',
          plane: 'steward',
          action: 'attention.cooldown_suppressed',
          targetRef: cooldownRecent.id,
          metadata: {
            kind: input.kind,
            ref_id: input.refId,
            dedupe_key: input.dedupeKey ?? null,
            cooldown_hours: input.cooldownHours ?? null,
            new_attention_id: id,
            surface_target: surfaceTarget,
            suppressed_reason: suppressedReason,
          },
          timestamp: nowIso,
        });
      }

      const created = this.db.prepare('SELECT * FROM attention_queue WHERE id = ?').get(id) as
        AttentionQueueRow | undefined;
      if (!created) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Missing attention_queue row after insert');
      }
      return created;
    });
  }

  getCapsuleItems(limit = 20, nowIso = new Date().toISOString()): readonly AttentionQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM attention_queue
         WHERE resolved_at IS NULL AND surface_target = 'capsule'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY urgency DESC, created_at DESC LIMIT ?`,
      )
      .all(nowIso, limit) as unknown as AttentionQueueRow[];
  }

  /** Non-intrusive digest items the user can revisit when they open the panel. */
  getDigestItems(limit = 30, nowIso = new Date().toISOString()): readonly AttentionQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM attention_queue
         WHERE resolved_at IS NULL AND surface_target = 'digest'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(nowIso, limit) as unknown as AttentionQueueRow[];
  }

  /**
   * Resolves the attention row(s) tied to a request card/message once the user decides,
   * dismisses, or deletes it, so capsule/digest never keeps showing a handled request.
   */
  resolveAttention(
    filter: {
      readonly attentionId?: string | undefined;
      readonly refId?: string | undefined;
      readonly kind?: AttentionKind | undefined;
      readonly dedupeKey?: string | undefined;
    },
    nowIso = new Date().toISOString(),
    reason = 'resolved',
  ): number {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.attentionId) {
      clauses.push('id = ?');
      params.push(filter.attentionId);
    }
    if (filter.dedupeKey) {
      clauses.push('dedupe_key = ?');
      params.push(filter.dedupeKey);
    }
    if (filter.refId) {
      clauses.push('ref_id = ?');
      params.push(filter.refId);
      if (filter.kind) {
        clauses.push('kind = ?');
        params.push(filter.kind);
      }
    }
    if (clauses.length === 0) return 0;
    return withImmediateTx(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
           WHERE resolved_at IS NULL AND (${clauses.join(' OR ')})`,
        )
        .run(nowIso, reason, ...params);
      return Number(res.changes);
    });
  }

  /** Marks expired unread items resolved so they cannot surface late. */
  expireStale(nowIso = new Date().toISOString()): number {
    return withImmediateTx(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, 'expired')
           WHERE resolved_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
        )
        .run(nowIso, nowIso);
      return Number(res.changes);
    });
  }
}

export const DEFAULT_DAILY_PROACTIVE_BUDGET = 3;

export interface UiPrefs {
  readonly quiet_hours_enabled: boolean;
  readonly quiet_hours_start: string;
  readonly quiet_hours_end: string;
  readonly proactive_reminders_enabled: boolean;
  readonly max_proactive_per_day: number;
  readonly heartbeat_enabled: boolean;
  readonly heartbeat_checks_per_day: number;
}

export function loadUiPrefs(db: DatabaseSync): UiPrefs {
  const raw = readSystemMeta(db, SYSTEM_META_KEYS.uiPrefs);
  const defaults: UiPrefs = {
    quiet_hours_enabled: true,
    quiet_hours_start: '23:00',
    quiet_hours_end: '07:30',
    proactive_reminders_enabled: true,
    max_proactive_per_day: DEFAULT_DAILY_PROACTIVE_BUDGET,
    heartbeat_enabled: true,
    heartbeat_checks_per_day: 3,
  };
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      quiet_hours_enabled:
        parsed['quiet_hours_enabled'] === undefined ? true : Boolean(parsed['quiet_hours_enabled']),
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
          : DEFAULT_DAILY_PROACTIVE_BUDGET,
      heartbeat_enabled:
        parsed['heartbeat_enabled'] === undefined ? true : Boolean(parsed['heartbeat_enabled']),
      heartbeat_checks_per_day:
        typeof parsed['heartbeat_checks_per_day'] === 'number' &&
        Number.isFinite(parsed['heartbeat_checks_per_day'])
          ? Math.max(1, Math.min(4, Math.round(parsed['heartbeat_checks_per_day'])))
          : 3,
    };
  } catch {
    return defaults;
  }
}

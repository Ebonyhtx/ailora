import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { SYSTEM_META_KEYS, readSystemMeta } from '../config/system-meta.js';
import {
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  withImmediateTx,
  withImmediateTxIfNeeded,
} from '../db/index.js';

export type AttentionKind = 'approval' | 'digest' | 'run_alert';
export type SurfaceTarget = 'capsule' | 'digest' | 'goals' | 'archive';

/**
 * Marks a heartbeat-to-inbox attention row that is holding dedupe/cooldown state while waiting
 * for the real Main Agent to decide whether to reach out or emit `[NO_REPLY]` (ADR-0124).
 * Rows in this state never surface in live capsules, never emit pre-decision `capsule.updated`,
 * and never trigger Web Push.
 */
export const ATTENTION_PENDING_MAIN_DECISION_REASON = 'pending_main_decision';

export type HeartbeatMainResolutionOutcome =
  'main_no_reply' | 'delivered_in_chat' | 'main_turn_failed' | 'main_turn_aborted';

/**
 * Atomically resolves heartbeat-linked `attention_queue` rows once Main Agent finishes a
 * heartbeat turn (`[NO_REPLY]`, genuine warm reply, or turn error/abort). Must be called inside
 * a SQLite write tx.
 * - `'delivered_in_chat'`: always resolves rows and emits `capsule.updated` so clients never
 *   keep a lingering capsule alongside the chat bubble.
 * - `'main_no_reply'`: resolves rows silently when they were `pending_main_decision` (zero
 *   pre-decision capsule/push, zero spurious broadcast), or emits `capsule.updated` if a row
 *   had previously been surfaced as a visible capsule.
 * - `'main_turn_failed'` / `'main_turn_aborted'`: silently resolves only `pending_main_decision`
 *   rows with ZERO `capsule.updated` so failed/aborted heartbeat turns never permanently blackhole
 *   a `dedupe_key` with `resolved_at IS NULL`.
 */
export function resolveHeartbeatAttentionRowsInTx(
  db: DatabaseSync,
  input: {
    readonly attentionIds: readonly string[];
    readonly outcome: HeartbeatMainResolutionOutcome;
    readonly nowIso: string;
  },
): number {
  const uniqueIds = Array.from(
    new Set(input.attentionIds.map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  if (uniqueIds.length === 0) return 0;

  let resolvedCount = 0;
  const selectRow = db.prepare(
    'SELECT id, suppressed_reason, resolved_at FROM attention_queue WHERE id = ?',
  );
  const updateRow = db.prepare(
    `UPDATE attention_queue
     SET resolved_at = ?,
         suppressed_reason = ?
     WHERE id = ? AND resolved_at IS NULL`,
  );

  for (const attId of uniqueIds) {
    const existing = selectRow.get(attId) as
      { id: string; suppressed_reason: string | null; resolved_at: string | null } | undefined;
    if (!existing || existing.resolved_at !== null) continue;
    const isPendingMainDecision =
      existing.suppressed_reason === ATTENTION_PENDING_MAIN_DECISION_REASON;
    if (
      (input.outcome === 'main_turn_failed' || input.outcome === 'main_turn_aborted') &&
      !isPendingMainDecision
    ) {
      continue;
    }
    const res = updateRow.run(input.nowIso, input.outcome, attId);
    if (Number(res.changes) === 0) continue;
    resolvedCount += 1;

    const wasVisibleCapsule = !isPendingMainDecision;
    if (input.outcome === 'delivered_in_chat' || wasVisibleCapsule) {
      appendEventLog(db, {
        eventType: 'capsule.updated',
        entityType: 'attention',
        entityId: attId,
        payload: {
          attention_id: attId,
          resolved: 1,
          reason: input.outcome,
        },
        createdAt: input.nowIso,
      });
    }
  }
  return resolvedCount;
}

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

export interface DismissAttentionInput {
  readonly id?: string | undefined;
  readonly all?: boolean | undefined;
}

export interface DismissAttentionResult {
  readonly dismissed: number;
  readonly dismissed_ids: readonly string[];
}

export function normalizeAttentionTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

export interface AttentionCandidateInput {
  readonly kind: AttentionKind;
  readonly refId: string;
  readonly title: string;
  readonly urgency: number;
  readonly actionability: number;
  readonly requiresExplicitApproval?: boolean | undefined;
  readonly preferredSurface?: 'capsule' | 'digest' | undefined;
  /**
   * When true (ADR-0124 Heartbeat-to-Inbox), records dedupe/cooldown state in `attention_queue`
   * under `pending_main_decision` without emitting live `capsule.updated` or triggering Web Push
   * until the Main Agent decides whether to reply or stay silent (`[NO_REPLY]`).
   */
  readonly pendingMainDecision?: boolean | undefined;
  readonly userRequested?: boolean | undefined;
  readonly isGoalTrackerUpdate?: boolean | undefined;
  readonly dedupeKey?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly cooldownHours?: number | undefined;
  readonly nowIso?: string | undefined;
}

export interface AttentionCapsulePushEvent {
  readonly kind: AttentionKind;
  readonly requiresExplicitApproval: boolean;
  readonly userRequested: boolean;
  readonly proactiveRemindersEnabled: boolean;
}

export interface AttentionGateOptions {
  readonly dataDir?: string | undefined;
  /**
   * Optional post-commit hook invoked outside SQLite write transactions whenever a new or
   * coalesced `capsule` item is committed (ADR-0120). Receives strictly redacted kind/policy
   * flags (never titles, message bodies, or internal IDs).
   */
  readonly onCapsuleEnqueued?: ((event: AttentionCapsulePushEvent) => void) | undefined;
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
    private readonly options: AttentionGateOptions = {},
  ) {}

  evaluateAndEnqueue(input: AttentionCandidateInput): AttentionQueueRow {
    return withImmediateTxIfNeeded(this.db, () => this.evaluateAndEnqueueInTx(input));
  }

  private emitCapsulePushEvent(event: AttentionCapsulePushEvent): void {
    try {
      this.options.onCapsuleEnqueued?.(event);
    } catch {
      // Post-commit push notification is best-effort and must never fail attention enqueue.
    }
  }

  private evaluateAndEnqueueInTx(input: AttentionCandidateInput): AttentionQueueRow {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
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

    const isPendingMainDecision =
      input.pendingMainDecision === true &&
      !requiresApproval &&
      !userRequested &&
      surfaceTarget === 'capsule';
    if (isPendingMainDecision) {
      suppressedReason = ATTENTION_PENDING_MAIN_DECISION_REASON;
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

    if (!isPendingMainDecision) {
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
    }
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
        pending_main_decision: isPendingMainDecision,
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
    if (!isPendingMainDecision && surfaceTarget === 'capsule' && created.resolved_at === null) {
      const pushEvent: AttentionCapsulePushEvent = {
        kind: input.kind,
        requiresExplicitApproval: requiresApproval,
        userRequested,
        proactiveRemindersEnabled: proactiveAllowed,
      };
      onImmediateTxCommit(this.db, () => {
        this.emitCapsulePushEvent(pushEvent);
      });
    }
    return created;
  }

  getCapsuleItems(limit = 20, nowIso = new Date().toISOString()): readonly AttentionQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM attention_queue
         WHERE resolved_at IS NULL
           AND surface_target = 'capsule'
           AND COALESCE(suppressed_reason, '') <> ?
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY urgency DESC, created_at DESC
         LIMIT ?`,
      )
      .all(ATTENTION_PENDING_MAIN_DECISION_REASON, nowIso, limit) as unknown as AttentionQueueRow[];
  }

  /** Non-intrusive digest items the user can revisit when they open the panel. */
  getDigestItems(limit = 30, nowIso = new Date().toISOString()): readonly AttentionQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM attention_queue
         WHERE resolved_at IS NULL
           AND surface_target = 'digest'
           AND COALESCE(suppressed_reason, '') <> ?
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(ATTENTION_PENDING_MAIN_DECISION_REASON, nowIso, limit) as unknown as AttentionQueueRow[];
  }

  /**
   * Deterministic zero-model outbox coalescing for routine/worker completion alerts (ADR-0115):
   * when multiple non-approval `run_alert` completions arrive within `windowMs` (default 2 min),
   * folds them into the single open capsule row instead of flooding competing notification capsules.
   */
  coalesceCompletionAlert(
    input: AttentionCandidateInput & { readonly windowMs?: number | undefined },
  ): { readonly row: AttentionQueueRow; readonly coalesced: boolean } {
    if (
      input.kind !== 'run_alert' ||
      input.requiresExplicitApproval === true ||
      input.userRequested === true ||
      input.preferredSurface === 'digest' ||
      input.isGoalTrackerUpdate === true
    ) {
      return { row: this.evaluateAndEnqueue(input), coalesced: false };
    }
    const nowIso = input.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    if (input.expiresAt && Date.parse(input.expiresAt) <= nowMs) {
      return { row: this.evaluateAndEnqueue(input), coalesced: false };
    }
    if (!loadUiPrefs(this.db).proactive_reminders_enabled) {
      return { row: this.evaluateAndEnqueue(input), coalesced: false };
    }
    const windowMs = Math.max(1_000, input.windowMs ?? 120_000);
    const cutoffIso = new Date(nowMs - windowMs).toISOString();

    return withImmediateTxIfNeeded(this.db, () => {
      if (input.dedupeKey) {
        const sameKey = this.db
          .prepare(
            `SELECT id FROM attention_queue
             WHERE dedupe_key = ? AND resolved_at IS NULL
             LIMIT 1`,
          )
          .get(input.dedupeKey) as { id: string } | undefined;
        if (sameKey) {
          return { row: this.evaluateAndEnqueueInTx(input), coalesced: false };
        }
        if (input.cooldownHours && input.cooldownHours > 0) {
          const cooldownCutoff = new Date(
            nowMs - input.cooldownHours * 60 * 60 * 1000,
          ).toISOString();
          const cooldownHit = this.db
            .prepare(
              `SELECT id FROM attention_queue
               WHERE dedupe_key = ? AND created_at >= ?
               LIMIT 1`,
            )
            .get(input.dedupeKey, cooldownCutoff) as { id: string } | undefined;
          if (cooldownHit) {
            return { row: this.evaluateAndEnqueueInTx(input), coalesced: false };
          }
        }
      }
      const protectedIds = this.loadProtectedAttentionIds();
      const recentOpen = this.db
        .prepare(
          `SELECT * FROM attention_queue
           WHERE resolved_at IS NULL
             AND kind = 'run_alert'
             AND surface_target = 'capsule'
             AND COALESCE(suppressed_reason, '') <> ?
             AND created_at >= ?
             AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY created_at DESC
           LIMIT 5`,
        )
        .all(
          ATTENTION_PENDING_MAIN_DECISION_REASON,
          cutoffIso,
          nowIso,
        ) as unknown as AttentionQueueRow[];

      const existing = recentOpen.find((row) => !protectedIds.has(row.id));
      if (!existing) {
        return { row: this.evaluateAndEnqueueInTx(input), coalesced: false };
      }

      const incomingNorm = normalizeAttentionTitle(input.title);
      const existingSegments = existing.title.split(' · ').map(normalizeAttentionTitle);
      const combinedTitle =
        incomingNorm.length === 0 || existingSegments.some((seg) => seg === incomingNorm)
          ? existing.title
          : `${existing.title} · ${input.title}`.slice(0, 180);
      const nextUrgency = Math.max(existing.urgency, input.urgency);
      const nextActionability = Math.max(existing.actionability, input.actionability);

      this.db
        .prepare(
          `UPDATE attention_queue
           SET title = ?, urgency = ?, actionability = ?
           WHERE id = ?`,
        )
        .run(combinedTitle, nextUrgency, nextActionability, existing.id);

      appendEventLog(this.db, {
        eventType: 'capsule.updated',
        entityType: 'attention',
        entityId: existing.id,
        payload: {
          attention_id: existing.id,
          kind: existing.kind,
          surface_target: existing.surface_target,
          title: combinedTitle,
          coalesced: true,
        },
        createdAt: nowIso,
      });
      appendAuditLog(this.db, {
        actor: 'system:attention-gate',
        plane: 'steward',
        action: 'attention.coalesced',
        targetRef: existing.id,
        metadata: {
          incoming_ref_id: input.refId,
          incoming_title: input.title,
          combined_title: combinedTitle,
          window_ms: windowMs,
        },
        timestamp: nowIso,
      });

      const updated = this.db
        .prepare('SELECT * FROM attention_queue WHERE id = ?')
        .get(existing.id) as AttentionQueueRow | undefined;
      if (!updated) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Missing attention_queue row after coalesce');
      }
      // Coalescing folds into an already-open capsule from the same window; do not re-push.
      return { row: updated, coalesced: true };
    });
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
      if (filter.kind) {
        clauses.push('(ref_id = ? AND kind = ?)');
        params.push(filter.refId, filter.kind);
      } else {
        clauses.push('ref_id = ?');
        params.push(filter.refId);
      }
    }
    if (clauses.length === 0) return 0;
    return withImmediateTxIfNeeded(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
           WHERE resolved_at IS NULL AND (${clauses.join(' OR ')})`,
        )
        .run(nowIso, reason, ...params);
      const changed = Number(res.changes);
      if (changed > 0) {
        appendEventLog(this.db, {
          eventType: 'capsule.updated',
          entityType: 'attention',
          entityId: filter.attentionId ?? filter.dedupeKey ?? filter.refId ?? 'attention',
          payload: { resolved: changed, reason },
          createdAt: nowIso,
        });
      }
      return changed;
    });
  }

  /** Batch-resolves open attention rows matching any dedupe key inside a single SQLite write. */
  resolveAttentionByDedupeKeys(
    dedupeKeys: readonly string[],
    nowIso = new Date().toISOString(),
    reason = 'resolved',
  ): number {
    const keys = Array.from(new Set(dedupeKeys.map((k) => k.trim()).filter(Boolean))).slice(0, 250);
    if (keys.length === 0) return 0;
    const placeholders = keys.map(() => '?').join(', ');
    return withImmediateTxIfNeeded(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
           WHERE resolved_at IS NULL AND dedupe_key IN (${placeholders})`,
        )
        .run(nowIso, reason, ...keys);
      const changed = Number(res.changes);
      if (changed > 0) {
        appendEventLog(this.db, {
          eventType: 'capsule.updated',
          entityType: 'attention',
          entityId: keys[0] ?? 'attention',
          payload: { resolved: changed, reason },
          createdAt: nowIso,
        });
      }
      return changed;
    });
  }

  /**
   * Resolves unread capsule/digest reminders when the user acknowledges them. Rows tied to
   * pending approvals/checkpoints, pending request cards, or legacy card-backed reminders are
   * always protected: dismissing reminds the user, it never dismisses a pending request or
   * weakens an approval boundary. A single-item dismissal also resolves duplicate copies that
   * share `(kind, ref_id)` or the normalized title so the same alert cannot reappear.
   */
  dismissUnread(
    input: DismissAttentionInput,
    nowIso = new Date().toISOString(),
    reason = 'user_read',
  ): DismissAttentionResult {
    return withImmediateTx(this.db, () => {
      const protectedIds = this.loadProtectedAttentionIds();
      const unresolved = this.db
        .prepare(
          `SELECT id, kind, ref_id, title, dedupe_key FROM attention_queue
           WHERE resolved_at IS NULL
             AND surface_target IN ('capsule', 'digest')
             AND COALESCE(suppressed_reason, '') <> ?
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(ATTENTION_PENDING_MAIN_DECISION_REASON) as unknown as Array<{
        id: string;
        kind: AttentionKind;
        ref_id: string;
        title: string;
        dedupe_key: string | null;
      }>;
      let candidates: typeof unresolved;
      if (input.all === true) {
        candidates = unresolved;
      } else if (input.id) {
        const target = unresolved.find((row) => row.id === input.id);
        if (!target || protectedIds.has(target.id)) return { dismissed: 0, dismissed_ids: [] };
        const targetTitle = normalizeAttentionTitle(target.title);
        candidates = unresolved.filter(
          (row) =>
            (row.kind === target.kind && row.ref_id === target.ref_id) ||
            normalizeAttentionTitle(row.title) === targetTitle,
        );
      } else {
        return { dismissed: 0, dismissed_ids: [] };
      }
      const dismissableRows = candidates.filter((row) => !protectedIds.has(row.id));
      if (dismissableRows.length === 0) return { dismissed: 0, dismissed_ids: [] };
      const dismissedIds: string[] = [];
      const update = this.db.prepare(
        `UPDATE attention_queue
         SET resolved_at = ?, suppressed_reason = ?
         WHERE id = ? AND resolved_at IS NULL`,
      );
      const retirePendingHandoff = this.db.prepare(
        `UPDATE subagent_handoffs
         SET decision = 'skip', delivery_status = 'archive',
             decided_at = COALESCE(decided_at, ?), updated_at = ?
         WHERE decision = 'pending' AND delivery_status = 'pending'
           AND (handoff_id = ? OR ('heartbeat:handoff:' || handoff_id) = ? OR ('handoff:' || handoff_id) = ?)`,
      );
      for (const row of dismissableRows) {
        const res = update.run(nowIso, reason, row.id);
        if (Number(res.changes) === 0) continue;
        dismissedIds.push(row.id);
        if (
          row.ref_id.startsWith('hnd_') ||
          Boolean(row.dedupe_key?.startsWith('heartbeat:handoff:')) ||
          Boolean(row.dedupe_key?.startsWith('handoff:'))
        ) {
          const dedupeKey = row.dedupe_key ?? '';
          retirePendingHandoff.run(nowIso, nowIso, row.ref_id, dedupeKey, dedupeKey);
        }
        appendEventLog(this.db, {
          eventType: 'capsule.updated',
          entityType: 'attention',
          entityId: row.id,
          payload: { attention_id: row.id, dismissed: true, reason },
          createdAt: nowIso,
        });
        appendAuditLog(this.db, {
          actor: 'user',
          plane: 'steward',
          action: 'attention.dismissed',
          targetRef: row.id,
          metadata: { reason },
          timestamp: nowIso,
        });
      }
      return { dismissed: dismissedIds.length, dismissed_ids: dismissedIds };
    });
  }

  private loadProtectedAttentionIds(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT aq.id FROM attention_queue aq
           JOIN approvals a ON a.status = 'pending'
            AND (
              aq.ref_id = a.id
              OR aq.ref_id = a.run_id
              OR aq.ref_id = a.card_message_id
              OR (a.checkpoint_id IS NOT NULL AND aq.ref_id = a.checkpoint_id)
              OR aq.dedupe_key = ('heartbeat:approval:' || a.id)
            )
         UNION
         SELECT aq.id FROM attention_queue aq
           JOIN human_checkpoints h ON h.status = 'pending'
            AND (
              aq.ref_id = h.id
              OR aq.ref_id = h.run_id
              OR aq.ref_id = h.card_message_id
              OR (h.linked_approval_id IS NOT NULL AND aq.ref_id = h.linked_approval_id)
              OR aq.dedupe_key = ('heartbeat:checkpoint:' || h.id)
            )
         UNION
         SELECT aq.id FROM attention_queue aq
           JOIN interaction_cards ic ON ic.status = 'pending'
            AND (aq.ref_id = ic.id OR aq.ref_id = ic.message_id)
         UNION
         SELECT aq.id FROM attention_queue aq
           JOIN messages m ON m.id IN (
             SELECT card_message_id FROM approvals WHERE status = 'pending'
             UNION
             SELECT card_message_id FROM human_checkpoints WHERE status = 'pending'
             UNION
             SELECT message_id FROM interaction_cards WHERE status = 'pending'
           )
           AND CASE WHEN json_valid(m.content_json) = 1
                    THEN json_extract(m.content_json, '$.attention_id') END = aq.id
         UNION
         SELECT id FROM attention_queue
           WHERE dedupe_key LIKE 'worker_card:%' OR dedupe_key LIKE 'trash_reminder:%'`,
      )
      .all() as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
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
    // ADR-0124 WS3: `proactive_reminders_enabled` and `heartbeat_enabled` are retired from
    // Settings UI and always enabled at runtime, ignoring legacy `false` in old DBs/backups.
    return {
      quiet_hours_enabled:
        parsed['quiet_hours_enabled'] === undefined ? true : Boolean(parsed['quiet_hours_enabled']),
      quiet_hours_start:
        typeof parsed['quiet_hours_start'] === 'string' ? parsed['quiet_hours_start'] : '23:00',
      quiet_hours_end:
        typeof parsed['quiet_hours_end'] === 'string' ? parsed['quiet_hours_end'] : '07:30',
      proactive_reminders_enabled: true,
      max_proactive_per_day:
        typeof parsed['max_proactive_per_day'] === 'number'
          ? parsed['max_proactive_per_day']
          : DEFAULT_DAILY_PROACTIVE_BUDGET,
      heartbeat_enabled: true,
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

import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_ACTIVE_CRON_SUBAGENTS,
  REMINDER_INBOX_PRIORITY,
  type ThreadInboxItem,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';
import { enqueueInboxItem } from '../db/thread-inbox-store.js';
import { projectModelText } from '../llm/index.js';

export type RoutinePresetId =
  'sop.digest.daily' | 'sop.review.weekly' | 'sop.library.triage' | 'sop.reminder.deliver';

export interface RoutinePresetCatalogItem {
  readonly id: RoutinePresetId;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly description: string;
  readonly constraints: {
    readonly maxCostUsd: number;
    readonly timeoutMs: number;
  };
}

/**
 * Lightweight metadata catalog for scheduled routine presets (replaces hardcoded SOP step
 * execution shells from `builtin-sops.ts`). Explicit reminders deliver directly to `thread_inbox`
 * at `REMINDER_INBOX_PRIORITY = 100`; scheduled routines execute in Lane 3 (`lane: 'cron'`).
 */
export const ROUTINE_PRESETS: readonly RoutinePresetCatalogItem[] = [
  {
    id: 'sop.digest.daily',
    titleZh: '每日案头晨报',
    titleEn: 'Daily Desk Digest',
    description: 'Gather recent notes and memories into a calm desk digest.',
    constraints: { maxCostUsd: 0.25, timeoutMs: 180_000 },
  },
  {
    id: 'sop.review.weekly',
    titleZh: '每周回顾手记',
    titleEn: 'Weekly Reflection Review',
    description: 'Compile weekly reflection letter grounded in stored memories and goals.',
    constraints: { maxCostUsd: 0.4, timeoutMs: 240_000 },
  },
  {
    id: 'sop.library.triage',
    titleZh: '整理案头纪要',
    titleEn: 'Desk Triage',
    description: 'Summarize active memories and goals into a saved desk note.',
    constraints: { maxCostUsd: 0.25, timeoutMs: 180_000 },
  },
  {
    id: 'sop.reminder.deliver',
    titleZh: '轻声提醒',
    titleEn: 'Gentle Reminder',
    description:
      'Deliver a timely, warm reminder directly in dialogue without creating extraneous files.',
    constraints: { maxCostUsd: 0.1, timeoutMs: 60_000 },
  },
];

export interface RoutineAttentionGatePort {
  evaluateAndEnqueue(input: {
    readonly kind: 'approval' | 'digest' | 'run_alert';
    readonly refId: string;
    readonly title: string;
    readonly urgency: number;
    readonly actionability: number;
    readonly requiresExplicitApproval?: boolean | undefined;
    readonly userRequested?: boolean | undefined;
    readonly dedupeKey?: string | null | undefined;
    readonly nowIso?: string | undefined;
  }): {
    readonly id: string;
    readonly suppressed_reason?: string | null | undefined;
    readonly surface_target?: string | null | undefined;
  };
}

export interface RoutineWebPushPayload {
  readonly threadId: string;
  readonly routineId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly title: string;
  readonly body: string;
  readonly isReminder: boolean;
  readonly inboxItem: ThreadInboxItem;
}

export interface RoutineInboxEmitterOptions {
  readonly attentionGate?: RoutineAttentionGatePort | undefined;
  /** Immediate Lane 1 wakeup callback (e.g. `ThreadInboxCoordinator.wakeThread`). */
  readonly onInboxEnqueued?:
    ((threadId: string, item: ThreadInboxItem) => void | Promise<void>) | undefined;
  /** Optional Web Push / capsule notification callback fired immediately on reminder/delivery. */
  readonly onWebPush?: ((payload: RoutineWebPushPayload) => void | Promise<void>) | undefined;
}

export interface EmitReminderInput {
  readonly threadId: string;
  readonly routineId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly scheduledAt?: string | undefined;
  readonly dedupeKey?: string | undefined;
  readonly nowIso?: string | undefined;
}

export interface EmitReminderResult {
  readonly item: ThreadInboxItem;
  readonly deduplicated: boolean;
  readonly attentionId?: string | undefined;
}

export interface EmitRoutineOutcomeInput {
  readonly threadId: string;
  readonly routineId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly title: string;
  readonly summary: string;
  readonly isReminder?: boolean | undefined;
  readonly userRequested?: boolean | undefined;
  readonly dedupeKey?: string | undefined;
  readonly payloadExtra?: Record<string, unknown> | undefined;
  readonly nowIso?: string | undefined;
}

export interface EmitRoutineOutcomeResult {
  readonly delivered: boolean;
  readonly suppressedReason?: string | undefined;
  readonly item?: ThreadInboxItem | undefined;
  readonly deduplicated?: boolean | undefined;
  readonly attentionId?: string | undefined;
}

const NO_REPLY_TOKEN_RE = /^(?:\s*\[NO_REPLY\]\s*)$/i;

/**
 * Recognizes the explicit `[NO_REPLY]` sentinel emitted by background cron routines when there
 * is nothing noteworthy to report to the user.
 */
export function isSilentNoReply(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  const projected = projectModelText(text).trim();
  if (!projected) return true;
  if (NO_REPLY_TOKEN_RE.test(projected)) return true;
  const lines = projected
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length === 1 && NO_REPLY_TOKEN_RE.test(lines[0]!);
}

/**
 * Counts currently active (`queued` / `running`) Lane 3 Cron subagents using `idx_runs_lane_active`.
 * Dedicated Cron capacity (`MAX_ACTIVE_CRON_SUBAGENTS = 2`) is strictly isolated from Lane 2
 * interactive subagents (`MAX_ACTIVE_SUBAGENTS = 6`).
 */
export function countActiveCronSubagents(db: DatabaseSync): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM runs
       WHERE lane = 'cron' AND status IN ('queued', 'running')`,
    )
    .get() as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function hasCronLaneCapacity(
  db: DatabaseSync,
  maxCronSubagents = MAX_ACTIVE_CRON_SUBAGENTS,
): boolean {
  return countActiveCronSubagents(db) < maxCronSubagents;
}

function resolveDeliveryThreadId(db: DatabaseSync, preferredThreadId: string): string {
  const clean = preferredThreadId.trim();
  if (clean) {
    const row = db
      .prepare("SELECT id FROM threads WHERE id = ? AND kind IN ('main', 'branch')")
      .get(clean) as { id: string } | undefined;
    if (row) return row.id;
  }
  const mainRow = db.prepare("SELECT id FROM threads WHERE id = 'thread_main'").get() as
    { id: string } | undefined;
  if (mainRow) return mainRow.id;
  const fallback = db
    .prepare(
      "SELECT id FROM threads WHERE kind IN ('main', 'branch') ORDER BY created_at ASC LIMIT 1",
    )
    .get() as { id: string } | undefined;
  return fallback?.id ?? (clean || 'thread_main');
}

/**
 * ADR-0123 Lane 3 Routine Inbox Emitter (replaces `orchestrator/run-worker/builtin-sops.ts`):
 * - Explicit user reminders enqueue directly into `thread_inbox` with
 *   `priority = REMINDER_INBOX_PRIORITY` (`100`) and immediately fire `onInboxEnqueued` +
 *   `AttentionGate` / Web Push with ZERO deferral even during active chat or subagents.
 * - Scheduled Cron routines & App Scheduled Actions preserve `[NO_REPLY]` silent suppression
 *   and `AttentionGate` preference gating before waking the real Main Agent via `thread_inbox`.
 */
export class RoutineInboxEmitter {
  constructor(
    private readonly db: DatabaseSync,
    private readonly options: RoutineInboxEmitterOptions = {},
  ) {}

  /**
   * Lane 3 zero-deferral explicit reminder delivery: atomically enqueues into `thread_inbox`
   * with `priority = REMINDER_INBOX_PRIORITY` (`100`), deduplicates by `dedupeKey`, audits,
   * exempts from silence gates in `AttentionGate`, and immediately wakes the thread + Web Push.
   */
  emitReminderToInbox(input: EmitReminderInput): EmitReminderResult {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const deliveryThreadId = resolveDeliveryThreadId(this.db, input.threadId);
    const cleanTitle = projectModelText(input.title).trim().slice(0, 240) || '提醒';
    const cleanDetail =
      projectModelText(input.detail ?? input.title)
        .trim()
        .slice(0, 2000) || cleanTitle;
    const dedupeKey =
      input.dedupeKey ??
      (input.routineId
        ? `reminder:${input.routineId}:${input.scheduledAt ?? nowIso}`
        : input.runId
          ? `reminder:run:${input.runId}`
          : null);

    let attentionId: string | undefined;
    const enqueued = withImmediateTxIfNeeded(this.db, () => {
      const result = enqueueInboxItem(this.db, {
        threadId: deliveryThreadId,
        kind: 'routine_event',
        senderRole: 'routine',
        senderId: input.routineId ?? input.runId ?? 'reminder',
        sourceRunId: input.runId ?? null,
        dedupeKey,
        priority: REMINDER_INBOX_PRIORITY,
        payload: {
          routine_kind: 'reminder',
          routine_id: input.routineId ?? null,
          run_id: input.runId ?? null,
          title: cleanTitle,
          detail: cleanDetail,
          scheduled_at: input.scheduledAt ?? nowIso,
          exempt_from_silence_gates: true,
        },
        nowIso,
      });

      if (!result.deduplicated) {
        appendEventLog(this.db, {
          eventType: 'inbox.enqueued',
          entityType: 'thread_inbox',
          entityId: result.item.id,
          payload: {
            inbox_id: result.item.id,
            thread_id: deliveryThreadId,
            kind: 'routine_event',
            routine_kind: 'reminder',
            priority: REMINDER_INBOX_PRIORITY,
            routine_id: input.routineId ?? null,
            run_id: input.runId ?? null,
          },
          createdAt: nowIso,
        });
        appendAuditLog(this.db, {
          actor: 'system:routine_inbox_emitter',
          plane: 'orchestrator',
          action: 'routine.reminder_enqueued',
          targetRef: input.routineId ?? input.runId ?? result.item.id,
          metadata: {
            inbox_id: result.item.id,
            thread_id: deliveryThreadId,
            priority: REMINDER_INBOX_PRIORITY,
            dedupe_key: dedupeKey,
          },
          timestamp: nowIso,
        });
        if (this.options.attentionGate) {
          try {
            const att = this.options.attentionGate.evaluateAndEnqueue({
              kind: 'run_alert',
              refId: input.routineId ?? input.runId ?? result.item.id,
              title: cleanTitle,
              urgency: 0.95,
              actionability: 0.9,
              requiresExplicitApproval: false,
              userRequested: true,
              dedupeKey: dedupeKey ? `attention:${dedupeKey}` : null,
              nowIso,
            });
            attentionId = att.id;
          } catch {
            // Attention capsule failure must never block high-priority inbox reminder delivery.
          }
        }
      }
      return result;
    });

    if (!enqueued.deduplicated) {
      // Zero deferral: wake the inbox coordinator and Web Push immediately regardless of active chat.
      try {
        void Promise.resolve(this.options.onInboxEnqueued?.(deliveryThreadId, enqueued.item)).catch(
          () => undefined,
        );
      } catch {
        // Non-fatal wakeup error; durable inbox row remains persisted for drain.
      }
      try {
        void Promise.resolve(
          this.options.onWebPush?.({
            threadId: deliveryThreadId,
            routineId: input.routineId ?? null,
            runId: input.runId ?? null,
            title: cleanTitle,
            body: cleanDetail,
            isReminder: true,
            inboxItem: enqueued.item,
          }),
        ).catch(() => undefined);
      } catch {
        // Best-effort Web Push notification.
      }
    }

    return {
      item: enqueued.item,
      deduplicated: enqueued.deduplicated,
      ...(attentionId ? { attentionId } : {}),
    };
  }

  /**
   * Emits a scheduled Cron routine or App Scheduled Action completion into `thread_inbox`,
   * preserving `[NO_REPLY]` silent suppression and `AttentionGate` preference gating.
   */
  emitRoutineOutcomeToInbox(input: EmitRoutineOutcomeInput): EmitRoutineOutcomeResult {
    const nowIso = input.nowIso ?? new Date().toISOString();
    if (input.isReminder) {
      const rem = this.emitReminderToInbox({
        threadId: input.threadId,
        routineId: input.routineId,
        runId: input.runId,
        title: input.title,
        detail: input.summary,
        dedupeKey: input.dedupeKey,
        nowIso,
      });
      return {
        delivered: true,
        item: rem.item,
        deduplicated: rem.deduplicated,
        ...(rem.attentionId ? { attentionId: rem.attentionId } : {}),
      };
    }

    if (isSilentNoReply(input.summary)) {
      withImmediateTxIfNeeded(this.db, () => {
        appendAuditLog(this.db, {
          actor: 'system:routine_inbox_emitter',
          plane: 'orchestrator',
          action: 'routine.silent_no_reply',
          targetRef: input.routineId ?? input.runId ?? input.threadId,
          metadata: {
            thread_id: input.threadId,
            routine_id: input.routineId ?? null,
            run_id: input.runId ?? null,
          },
          timestamp: nowIso,
        });
      });
      return { delivered: false, suppressedReason: 'no_reply' };
    }

    const deliveryThreadId = resolveDeliveryThreadId(this.db, input.threadId);
    const cleanTitle = projectModelText(input.title).trim().slice(0, 240) || '定时事项';
    const cleanSummary = projectModelText(input.summary).trim().slice(0, 4000);
    const dedupeKey =
      input.dedupeKey ??
      (input.runId
        ? `routine_outcome:${input.runId}`
        : input.routineId
          ? `routine_outcome:${input.routineId}:${nowIso}`
          : null);

    let attentionId: string | undefined;
    if (this.options.attentionGate && !input.userRequested) {
      try {
        const decision = this.options.attentionGate.evaluateAndEnqueue({
          kind: 'digest',
          refId: input.runId ?? input.routineId ?? deliveryThreadId,
          title: cleanTitle,
          urgency: 0.45,
          actionability: 0.55,
          userRequested: false,
          dedupeKey: dedupeKey ? `attention:${dedupeKey}` : null,
          nowIso,
        });
        attentionId = decision.id;
        if (decision.suppressed_reason) {
          return {
            delivered: false,
            suppressedReason: decision.suppressed_reason,
            attentionId,
          };
        }
      } catch {
        // Proceed fail-open for explicit completed routine summaries if AttentionGate throws.
      }
    }

    const enqueued = withImmediateTxIfNeeded(this.db, () => {
      const result = enqueueInboxItem(this.db, {
        threadId: deliveryThreadId,
        kind: 'routine_event',
        senderRole: 'routine',
        senderId: input.routineId ?? input.runId ?? 'cron',
        sourceRunId: input.runId ?? null,
        dedupeKey,
        priority: 0,
        payload: {
          routine_kind: 'cron',
          routine_id: input.routineId ?? null,
          run_id: input.runId ?? null,
          title: cleanTitle,
          summary: cleanSummary,
          ...(input.payloadExtra ?? {}),
        },
        nowIso,
      });
      if (!result.deduplicated) {
        appendEventLog(this.db, {
          eventType: 'inbox.enqueued',
          entityType: 'thread_inbox',
          entityId: result.item.id,
          payload: {
            inbox_id: result.item.id,
            thread_id: deliveryThreadId,
            kind: 'routine_event',
            routine_kind: 'cron',
            priority: 0,
            routine_id: input.routineId ?? null,
            run_id: input.runId ?? null,
          },
          createdAt: nowIso,
        });
      }
      return result;
    });

    if (!enqueued.deduplicated) {
      try {
        void Promise.resolve(this.options.onInboxEnqueued?.(deliveryThreadId, enqueued.item)).catch(
          () => undefined,
        );
      } catch {
        // Non-fatal wakeup error.
      }
      try {
        void Promise.resolve(
          this.options.onWebPush?.({
            threadId: deliveryThreadId,
            routineId: input.routineId ?? null,
            runId: input.runId ?? null,
            title: cleanTitle,
            body: cleanSummary.slice(0, 240),
            isReminder: false,
            inboxItem: enqueued.item,
          }),
        ).catch(() => undefined);
      } catch {
        // Best-effort Web Push.
      }
    }

    return {
      delivered: true,
      item: enqueued.item,
      deduplicated: enqueued.deduplicated,
      ...(attentionId ? { attentionId } : {}),
    };
  }
}

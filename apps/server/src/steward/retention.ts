import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  appendAuditLog,
  appendEventLog,
  restoreBoardLifecycle,
  withImmediateTx,
} from '../db/index.js';
import type { AttentionGate } from './attention-gate.js';

export const TRASH_RETENTION_DAYS = 30;
export const TRASH_REMIND_BEFORE_DAYS = 3;

export interface TrashReminderTarget {
  readonly kind: 'item' | 'board';
  readonly id: string;
  readonly title: string;
  readonly deleted_at: string;
  readonly expires_at: string;
  readonly days_left: number;
}

export interface TrashReminderCreation {
  readonly target: TrashReminderTarget;
  readonly created: boolean;
  readonly card_id?: string | undefined;
  readonly message_id?: string | undefined;
  readonly attention_id?: string | undefined;
  readonly surface_target?: string | undefined;
}

/**
 * Plans and creates proactive recycle-bin expiry reminders (3 days before permanent deletion).
 * The reminder is also recorded as a `reminder` card so it is inspectable in 请示 with
 * restore / let-expire / mute options. Muting is stored locally and skips future nudges.
 */
export function createTrashExpiryReminders(input: {
  readonly db: DatabaseSync;
  readonly gate: AttentionGate;
  readonly nowMs?: number | undefined;
  readonly remindBeforeDays?: number | undefined;
  readonly threadId?: string | undefined;
}): readonly TrashReminderCreation[] {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const remindBeforeDays = input.remindBeforeDays ?? TRASH_REMIND_BEFORE_DAYS;
  const retentionMs = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const remindWindowEnd = nowMs + remindBeforeDays * 24 * 60 * 60 * 1000;

  const muted = input.db
    .prepare("SELECT value FROM system_meta WHERE key = 'trash_reminder_muted'")
    .get() as { value: string } | undefined;
  if (muted?.value === '1') return [];

  const items = input.db
    .prepare(
      `SELECT id, title, deleted_at FROM library_items
       WHERE deleted_at IS NOT NULL ORDER BY deleted_at ASC LIMIT 100`,
    )
    .all() as Array<{ id: string; title: string; deleted_at: string }>;
  const boards = input.db
    .prepare(
      `SELECT id, title, deleted_at FROM boards
       WHERE deleted_at IS NOT NULL ORDER BY deleted_at ASC LIMIT 100`,
    )
    .all() as Array<{ id: string; title: string; deleted_at: string }>;

  const candidates: TrashReminderTarget[] = [];
  for (const row of items) {
    const deletedMs = Date.parse(row.deleted_at);
    if (!Number.isFinite(deletedMs)) continue;
    const expiryMs = deletedMs + retentionMs;
    if (expiryMs <= nowMs || expiryMs > remindWindowEnd) continue;
    candidates.push({
      kind: 'item',
      id: row.id,
      title: row.title,
      deleted_at: row.deleted_at,
      expires_at: new Date(expiryMs).toISOString(),
      days_left: Math.max(1, Math.ceil((expiryMs - nowMs) / (24 * 60 * 60 * 1000))),
    });
  }
  for (const row of boards) {
    const deletedMs = Date.parse(row.deleted_at);
    if (!Number.isFinite(deletedMs)) continue;
    const expiryMs = deletedMs + retentionMs;
    if (expiryMs <= nowMs || expiryMs > remindWindowEnd) continue;
    candidates.push({
      kind: 'board',
      id: row.id,
      title: row.title,
      deleted_at: row.deleted_at,
      expires_at: new Date(expiryMs).toISOString(),
      days_left: Math.max(1, Math.ceil((expiryMs - nowMs) / (24 * 60 * 60 * 1000))),
    });
  }

  const results: TrashReminderCreation[] = [];
  for (const target of candidates) {
    const dedupeKey = `trash_reminder:${target.kind}:${target.id}:${target.expires_at.slice(0, 10)}`;
    const existingCard = input.db
      .prepare(
        `SELECT id, message_id FROM interaction_cards
         WHERE card_kind = 'reminder' AND questions_json LIKE ? LIMIT 1`,
      )
      .get(`%${target.kind}:${target.id}%`) as { id: string; message_id: string } | undefined;
    if (existingCard) {
      results.push({
        target,
        created: false,
        card_id: existingCard.id,
        message_id: existingCard.message_id,
      });
      continue;
    }

    const attention = input.gate.evaluateAndEnqueue({
      kind: 'digest',
      refId: `${target.kind}:${target.id}`,
      title: `回收站里的「${target.title}」还有 ${target.days_left} 天将被永久清除`,
      urgency: 0.62,
      actionability: 0.75,
      dedupeKey,
      expiresAt: target.expires_at,
      nowIso,
    });
    if (attention.surface_target !== 'capsule') {
      results.push({
        target,
        created: false,
        attention_id: attention.id,
        surface_target: attention.surface_target,
      });
      continue;
    }

    const cardId = `crd_${randomUUID().slice(0, 12)}`;
    const messageId = `msg_${randomUUID()}`;
    const threadId = input.threadId ?? 'thread_main';
    const prompt = `「${target.title}」在回收站里还有 ${target.days_left} 天就会被永久清除。要现在恢复它，还是让它到期？也可以以后都不再提醒这类事。`;
    const questions = [
      {
        id: 'trash_action',
        prompt,
        kind: 'single_select',
        options: [
          { label: '拿回来', value: 'restore' },
          { label: '让它到期', value: 'let_expire' },
          { label: '以后不再提醒', value: 'mute' },
        ],
      },
    ];
    const contentPayload = {
      id: messageId,
      card_id: cardId,
      kind: 'card',
      card_kind: 'reminder',
      title: `回收站提醒 · ${target.title}`,
      status: 'pending',
      questions,
      reminder: {
        target_kind: target.kind,
        target_id: target.id,
        expires_at: target.expires_at,
      },
      expires_at: target.expires_at,
      attention_id: attention.id,
    };

    withImmediateTx(input.db, () => {
      input.db
        .prepare(
          `INSERT INTO interaction_cards (
             id, thread_id, message_id, run_id, approval_id, card_kind, title,
             questions_json, status, blocks_presence, expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, NULL, 'reminder', ?, ?, 'pending', 0, ?, ?, ?)`,
        )
        .run(
          cardId,
          threadId,
          messageId,
          contentPayload.title,
          JSON.stringify(questions),
          target.expires_at,
          nowIso,
          nowIso,
        );
      input.db
        .prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, 'card', ?, NULL, NULL, 1, ?)`,
        )
        .run(messageId, threadId, JSON.stringify(contentPayload), nowIso);
      appendEventLog(input.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: cardId,
        payload: {
          card_id: cardId,
          message_id: messageId,
          thread_id: threadId,
          status: 'pending',
          card_kind: 'reminder',
          attention_id: attention.id,
        },
        createdAt: nowIso,
      });
      appendAuditLog(input.db, {
        actor: 'system:steward',
        plane: 'steward',
        action: 'trash_reminder.surfaced',
        targetRef: attention.id,
        metadata: {
          attention_id: attention.id,
          card_id: cardId,
          target_kind: target.kind,
          target_id: target.id,
          surface_target: attention.surface_target,
        },
        timestamp: nowIso,
      });
    });

    results.push({
      target,
      created: true,
      card_id: cardId,
      message_id: messageId,
      attention_id: attention.id,
      surface_target: attention.surface_target,
    });
  }
  return results;
}

/**
 * Applies a decision from a recycle-bin reminder card in 请示. Returns true when the
 * target was restored (callers flush events/desk state).
 */
export function applyTrashReminderDecision(params: {
  readonly db: DatabaseSync;
  readonly targetKind: 'item' | 'board';
  readonly targetId: string;
  readonly action: string;
  readonly attentionId?: string | undefined;
  readonly nowIso?: string | undefined;
}): { readonly ok: boolean; readonly restored: boolean; readonly muted: boolean } {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const resolveReminderAttention = (reason: string): void => {
    withImmediateTx(params.db, () => {
      params.db
        .prepare(
          `UPDATE attention_queue
           SET resolved_at = COALESCE(resolved_at, ?),
               suppressed_reason = COALESCE(suppressed_reason, ?)
           WHERE resolved_at IS NULL
             AND ((? IS NOT NULL AND id = ?) OR (kind = 'digest' AND ref_id = ?))`,
        )
        .run(
          nowIso,
          reason,
          params.attentionId ?? null,
          params.attentionId ?? null,
          `${params.targetKind}:${params.targetId}`,
        );
    });
  };
  if (params.action === 'mute') {
    withImmediateTx(params.db, () => {
      params.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at)
           VALUES ('trash_reminder_muted', '1', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(nowIso);
    });
    resolveReminderAttention('answered');
    return { ok: true, restored: false, muted: true };
  }
  if (params.action !== 'restore') {
    resolveReminderAttention('answered');
    return { ok: true, restored: false, muted: false };
  }
  let restored = false;
  withImmediateTx(params.db, () => {
    if (params.targetKind === 'item') {
      restored =
        Number(
          params.db
            .prepare(
              'UPDATE library_items SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL',
            )
            .run(params.targetId).changes,
        ) > 0;
      if (restored) {
        const linkedBoardIds = (
          params.db
            .prepare(
              'SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
            )
            .all(params.targetId) as Array<{ id: string }>
        ).map((row) => row.id);
        params.db
          .prepare(
            'UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
          )
          .run(nowIso, params.targetId);
        for (const boardId of linkedBoardIds) {
          restoreBoardLifecycle(params.db, { boardId, nowIso });
        }
        appendEventLog(params.db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: params.targetId,
          payload: { id: params.targetId, restored: true },
          createdAt: nowIso,
        });
      }
    } else {
      const board = params.db
        .prepare(
          'SELECT id, entry_library_item_id FROM boards WHERE id = ? AND deleted_at IS NOT NULL',
        )
        .get(params.targetId) as { id: string; entry_library_item_id: string | null } | undefined;
      if (board) {
        params.db
          .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
          .run(nowIso, board.id);
        restoreBoardLifecycle(params.db, { boardId: board.id, nowIso });
        if (board.entry_library_item_id) {
          params.db
            .prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?')
            .run(board.entry_library_item_id);
        }
        restored = true;
        appendEventLog(params.db, {
          eventType: 'board.updated',
          entityType: 'board',
          entityId: board.id,
          payload: { board_id: board.id, restored: true },
          createdAt: nowIso,
        });
      }
    }
  });
  resolveReminderAttention('answered');
  return { ok: true, restored, muted: false };
}

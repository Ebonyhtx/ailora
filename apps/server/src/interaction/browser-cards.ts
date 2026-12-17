import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BrowserSessionRecord } from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../db/index.js';
import type { BrowserLiveCardCallbacks } from '../orchestrator/browser-session-manager.js';

function cardState(session: BrowserSessionRecord): string {
  if (session.state === 'closed') return 'ended';
  if (session.state === 'user_takeover') return 'waiting_for_you';
  if (session.state === 'paused') {
    return session.pause_reason === 'rate_limited' ? 'paused' : 'waiting_for_you';
  }
  return 'browsing';
}

function buildCardPayload(
  session: BrowserSessionRecord,
  messageId: string,
  cardId: string,
): Record<string, unknown> {
  return {
    id: messageId,
    kind: 'browser_session',
    card_id: cardId,
    card_kind: 'browser_session',
    session_id: session.id,
    run_id: session.run_id,
    provider: session.provider,
    title: session.title || session.site || '浏览网页',
    site: session.site,
    url: session.url,
    state: session.state,
    card_state: cardState(session),
    pause_reason: session.pause_reason,
    status: session.state === 'closed' ? 'ended' : 'live',
    updated_at: session.updated_at,
  };
}

/**
 * Projects durable browser sessions into live message-stream cards. Dismissing a card only
 * hides the slip; the session continues until an explicit stop. When the session ends the
 * card collapses (`status=ended`) and its evidence remains in Footprint `run_steps`.
 */
export function createBrowserCardCallbacks(
  db: DatabaseSync,
  flushEvents: () => void,
): BrowserLiveCardCallbacks {
  return {
    create({ session, threadId }) {
      const messageId = `msg_${randomUUID()}`;
      const cardId = `crd_${randomUUID().slice(0, 12)}`;
      const nowIso = new Date().toISOString();
      const payload = buildCardPayload(session, messageId, cardId);
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO interaction_cards (
             id, thread_id, message_id, run_id, approval_id, card_kind, title,
             questions_json, status, blocks_presence, expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, NULL, 'browser_session', ?, '[]', 'pending', 0, NULL, ?, ?)`,
        ).run(
          cardId,
          threadId,
          messageId,
          session.run_id,
          String(payload['title'] ?? '浏览网页'),
          nowIso,
          nowIso,
        );
        db.prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, 'card', ?, NULL, ?, 1, ?)`,
        ).run(messageId, threadId, JSON.stringify(payload), session.run_id, nowIso);
        appendEventLog(db, {
          eventType: 'card.updated',
          entityType: 'card',
          entityId: cardId,
          payload: {
            card_id: cardId,
            message_id: messageId,
            thread_id: threadId,
            session_id: session.id,
            card_kind: 'browser_session',
          },
          createdAt: nowIso,
        });
        appendEventLog(db, {
          eventType: 'message.created',
          entityType: 'message',
          entityId: messageId,
          payload: {
            message_id: messageId,
            thread_id: threadId,
            role: 'card',
            content: payload,
          },
          createdAt: nowIso,
        });
      });
      return { cardId, messageId };
    },

    update({ session, cardId, messageId }) {
      if (!cardId || !messageId) return;
      const row = db
        .prepare('SELECT thread_id, content_json FROM messages WHERE id = ?')
        .get(messageId) as { thread_id: string; content_json: string } | undefined;
      if (!row) return;
      let previous: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(row.content_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          previous = parsed as Record<string, unknown>;
        }
      } catch {
        previous = {};
      }
      const nowIso = new Date().toISOString();
      const payload: Record<string, unknown> = {
        ...previous,
        ...buildCardPayload(session, messageId, cardId),
        created_at: previous['created_at'] ?? session.created_at,
        updated_at: nowIso,
      };
      const ended = session.state === 'closed';
      withImmediateTx(db, () => {
        db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
          JSON.stringify(payload),
          messageId,
        );
        db.prepare(
          `UPDATE interaction_cards
           SET title = ?, status = CASE WHEN ? THEN 'answered' ELSE status END,
               resolved_at = CASE WHEN ? THEN COALESCE(resolved_at, ?) ELSE resolved_at END,
               updated_at = ?
           WHERE id = ?`,
        ).run(
          String(payload['title'] ?? '浏览网页'),
          ended ? 1 : 0,
          ended ? 1 : 0,
          nowIso,
          nowIso,
          cardId,
        );
        appendEventLog(db, {
          eventType: 'card.updated',
          entityType: 'card',
          entityId: cardId,
          payload: {
            card_id: cardId,
            message_id: messageId,
            thread_id: row.thread_id,
            session_id: session.id,
            state: session.state,
            card_state: cardState(session),
            status: ended ? 'ended' : 'live',
          },
          createdAt: nowIso,
        });
      });
      flushEvents();
    },
  };
}

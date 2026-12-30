import type { DatabaseSync } from 'node:sqlite';
import { extractContextVoiceHotwords } from '@ailora/protocol';
import { loadCharacterState } from './character.js';

const EMAIL_TAINT_THREAD_FILTER = `
  id NOT LIKE 'thr_mail_%'
  AND NOT EXISTS (
    SELECT 1 FROM inbound_emails ie WHERE ie.routed_thread_id = threads.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM messages m
    WHERE m.thread_id = threads.id
      AND json_extract(m.content_json, '$.email_source') IS NOT NULL
  )
`;

function isEmailTaintedThread(db: DatabaseSync, threadId: string): boolean {
  if (threadId.startsWith('thr_mail_')) return true;
  const linked = db
    .prepare('SELECT 1 FROM inbound_emails WHERE routed_thread_id = ? LIMIT 1')
    .get(threadId);
  if (linked) return true;
  const emailMsg = db
    .prepare(
      `SELECT 1 FROM messages
       WHERE thread_id = ? AND json_extract(content_json, '$.email_source') IS NOT NULL
       LIMIT 1`,
    )
    .get(threadId);
  return Boolean(emailMsg);
}

/**
 * Read-only privacy-filtered dynamic voice hotword resolver (ADR-0098 / ADR-0117).
 * Reads only:
 * - companion `display_name`
 * - non-workspace, non-archived, non-email-tainted active thread title + recent `user`/`ailora` text
 * - active/pinned user app titles from `boards` (`deleted_at IS NULL`)
 * - installed host CLI display names passed by the host runtime (never from email-tainted threads)
 * - `status = 'active' AND sensitivity = 'normal' AND tier IN ('core', 'archival')` memory claims
 * Never reads hidden `workspace` threads, archived threads, email-tainted branches, `card` messages,
 * or sensitive/inactive claims.
 */
export function resolveVoiceContextHotwords(
  db: DatabaseSync,
  input: {
    readonly threadId?: string | undefined;
    readonly installedCliNames?: readonly string[] | undefined;
  } = {},
): string[] {
  const companionName = loadCharacterState(db).character.display_name;
  const explicitEmailThread = Boolean(input.threadId && isEmailTaintedThread(db, input.threadId));
  const requestedThread =
    input.threadId && !explicitEmailThread
      ? (db
          .prepare(
            `SELECT id, title FROM threads
             WHERE id = ? AND kind != 'workspace' AND archived_at IS NULL
               AND ${EMAIL_TAINT_THREAD_FILTER}`,
          )
          .get(input.threadId) as { id: string; title: string } | undefined)
      : undefined;
  const resolvedThread = explicitEmailThread
    ? undefined
    : (requestedThread ??
      (db
        .prepare(
          `SELECT id, title FROM threads
           WHERE kind != 'workspace' AND archived_at IS NULL
             AND ${EMAIL_TAINT_THREAD_FILTER}
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get() as { id: string; title: string } | undefined));

  const recentTexts: string[] = [];
  if (resolvedThread) {
    const msgRows = db
      .prepare(
        `SELECT content_json FROM messages
         WHERE thread_id = ? AND role IN ('user', 'ailora')
           AND json_extract(content_json, '$.email_source') IS NULL
         ORDER BY created_at DESC LIMIT 12`,
      )
      .all(resolvedThread.id) as Array<{ content_json: string }>;
    for (const row of msgRows) {
      try {
        const parsed = JSON.parse(row.content_json) as { text?: unknown; email_source?: unknown };
        if (parsed.email_source && typeof parsed.email_source === 'object') continue;
        if (typeof parsed.text === 'string' && parsed.text.trim()) {
          recentTexts.push(parsed.text);
        }
      } catch {
        // ignore malformed message JSON
      }
    }
  }

  let appTitles: string[] = [];
  try {
    const boardRows = db
      .prepare(
        `SELECT title FROM boards
         WHERE deleted_at IS NULL
         ORDER BY pinned_to_rail DESC, updated_at DESC
         LIMIT 12`,
      )
      .all() as Array<{ title: string }>;
    appTitles = boardRows
      .map((row) => (typeof row.title === 'string' ? row.title.trim() : ''))
      .filter(Boolean);
  } catch {
    appTitles = [];
  }

  const claimRows = db
    .prepare(
      `SELECT text FROM claims
       WHERE status = 'active' AND sensitivity = 'normal' AND tier IN ('core', 'archival')
       ORDER BY CASE WHEN topic IN ('person', 'project', 'group') THEN 0 ELSE 1 END,
                salience DESC,
                updated_at DESC
       LIMIT 16`,
    )
    .all() as Array<{ text: string }>;

  return extractContextVoiceHotwords({
    companionName,
    threadTitle: resolvedThread?.title,
    installedCliNames: input.installedCliNames,
    appTitles,
    recentTexts,
    memoryTexts: claimRows.map((row) => row.text),
  });
}

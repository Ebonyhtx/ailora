import { randomUUID } from 'node:crypto';
import type { BrowserSessionRecord } from '@ailora/protocol';
import { appendAuditLog } from '../../db/index.js';
import { projectModelText } from '../../llm/index.js';
import { rowToSession } from './helpers.js';
import {
  emitUpdate,
  listSessions,
  recordEvent,
  requireSessionRow,
  updateSessionRow,
} from './store.js';
import type { BrowserManagerContext, BrowserSessionRow } from './types.js';

function recordFootprint(
  ctx: BrowserManagerContext,
  session: BrowserSessionRow,
  reason: string,
  nowIso: string,
): void {
  if (!session.run_id) return;
  const runRow = ctx.options.db.prepare('SELECT id FROM runs WHERE id = ?').get(session.run_id) as
    { id: string } | undefined;
  if (!runRow) return;
  const maxRow = ctx.options.db
    .prepare('SELECT COALESCE(MAX(step_index), -1) AS max_idx FROM run_steps WHERE run_id = ?')
    .get(session.run_id) as { max_idx: number };
  const events = ctx.options.db
    .prepare('SELECT COUNT(*) AS cnt FROM browser_session_events WHERE session_id = ?')
    .get(session.id) as { cnt: number };
  const detail = projectModelText(
    [
      `结束了网页会话 **${session.title || session.url}**（${session.site || session.url}）。`,
      session.last_screenshot_path ? `最近截图：\`${session.last_screenshot_path}\`` : '',
      `操作记录 ${events.cnt} 条 · 结束原因：${reason}`,
    ]
      .filter(Boolean)
      .join('\n'),
    { stripXmlTags: true },
  );
  try {
    ctx.options.db
      .prepare(
        `INSERT OR IGNORE INTO run_steps (
           id, run_id, step_index, name, capability, status, idempotency_key,
           started_at, finished_at, detail_md, meta_json, tool_name
         ) VALUES (?, ?, ?, ?, 'worker.browser', 'succeeded', ?, ?, ?, ?, ?, 'browser')`,
      )
      .run(
        `rstep_${randomUUID().slice(0, 12)}`,
        session.run_id,
        maxRow.max_idx + 1,
        projectModelText(`浏览结束：${session.title || session.site || '网页会话'}`, {
          stripXmlTags: true,
        }).slice(0, 120),
        `browser_close:${session.id}`,
        session.created_at,
        nowIso,
        detail,
        JSON.stringify({
          session_id: session.id,
          url: session.url,
          site: session.site,
          end_reason: reason,
        }),
      );
  } catch {
    // Footprint projection is best-effort; session close must still succeed.
  }
}

export async function closeSession(
  ctx: BrowserManagerContext,
  sessionId: string,
  reason = 'user_stopped',
  actor: 'agent' | 'user' | 'system' = 'user',
): Promise<BrowserSessionRecord> {
  const row = requireSessionRow(ctx, sessionId);
  if (row.state === 'closed') {
    ctx.sessionSecrets.delete(sessionId);
    ctx.authenticatedSessions.delete(sessionId);
    return rowToSession(row);
  }
  const nowIso = new Date(ctx.nowMs()).toISOString();
  if (row.provider !== 'extension-tab') {
    try {
      await ctx.engine.close(sessionId);
    } catch {
      // Still mark session closed and release the broker lease idempotently.
    } finally {
      const useLocalDriver = !ctx.options.cdpUrl?.trim() && ctx.engine.supportsLocalLaunch === true;
      if (!useLocalDriver && ctx.options.sandboxClient) {
        await ctx.options.sandboxClient
          .releaseBrowser(`browser:${sessionId}`)
          .catch(() => undefined);
      }
    }
  } else if (row.tab_id) {
    // Best-effort indicator cleanup on the granted Chrome extension tab.
    const boundTokenId = ctx.sessionBridgeTokens.get(sessionId);
    await ctx.bridge
      .dispatchAction({
        ...(boundTokenId ? { tokenId: boundTokenId } : {}),
        tabId: row.tab_id,
        action: 'close',
      })
      .catch(() => undefined);
  }
  const closed = updateSessionRow(
    ctx,
    sessionId,
    {
      state: 'closed',
      pause_reason: null,
      control_actor: 'agent',
      lease_owner: null,
      ended_at: nowIso,
      end_reason: reason,
    },
    nowIso,
  );
  recordEvent(ctx, sessionId, actor, 'close', closed.url, true, { reason }, nowIso);
  ctx.authenticatedSessions.delete(sessionId);
  ctx.sessionBridgeTokens.delete(sessionId);
  recordFootprint(ctx, closed, reason, nowIso);
  appendAuditLog(ctx.options.db, {
    actor: `browser:${actor}`,
    plane: 'orchestrator',
    action: 'browser.session.closed',
    targetRef: sessionId,
    metadata: { run_id: closed.run_id, reason, site: closed.site },
    timestamp: nowIso,
  });
  const session = emitUpdate(ctx, closed, 'close', { reason }, nowIso);
  ctx.sessionSecrets.delete(sessionId);
  ctx.liveStateListeners.delete(sessionId);
  return session;
}

/** Closes all active non-user-takeover browser sessions owned by a completed/terminal run (ADR-0109). */
export async function closeSessionsForRun(
  ctx: BrowserManagerContext,
  runId: string,
  reason = 'run_finished',
): Promise<number> {
  if (!runId) return 0;
  const rows = ctx.options.db
    .prepare(
      `SELECT id FROM browser_sessions
       WHERE run_id = ? AND state != 'closed' AND state != 'user_takeover'`,
    )
    .all(runId) as Array<{ id: string }>;
  let closedCount = 0;
  for (const row of rows) {
    try {
      await closeSession(ctx, row.id, reason, 'system');
      closedCount += 1;
    } catch {
      // Best-effort cleanup; never mask run finalization.
    }
  }
  return closedCount;
}

/**
 * Closes all active `extension-tab` sessions bound to a thread or a specific extension bridge
 * token (including cross-thread routine/branch sessions operating tabs granted by that token)
 * when invoked from Side Panel emergency stop (ADR-0111).
 */
export async function closeExtensionSessionsForThread(
  ctx: BrowserManagerContext,
  threadId?: string | undefined,
  reason = 'user_stopped',
  tokenId?: string | undefined,
): Promise<number> {
  const clauses: string[] = [];
  const params: string[] = [];
  if (threadId) {
    clauses.push('(bs.thread_id = ? OR r.thread_id = ?)');
    params.push(threadId, threadId);
  }
  if (tokenId) {
    clauses.push(
      'bs.tab_id IN (SELECT tab_id FROM browser_tab_grants WHERE token_id = ? AND revoked_at IS NULL)',
    );
    params.push(tokenId);
  }
  const sql =
    clauses.length > 0
      ? `SELECT DISTINCT bs.id, bs.thread_id, r.thread_id AS run_thread_id FROM browser_sessions bs
         LEFT JOIN runs r ON r.id = bs.run_id
         WHERE bs.provider = 'extension-tab'
           AND bs.state != 'closed'
           AND (${clauses.join(' OR ')})`
      : `SELECT id, thread_id, NULL AS run_thread_id FROM browser_sessions
         WHERE provider = 'extension-tab' AND state != 'closed'`;
  const rows = ctx.options.db.prepare(sql).all(...params) as Array<{
    id: string;
    thread_id: string | null;
    run_thread_id: string | null;
  }>;
  let closedCount = 0;
  for (const row of rows) {
    if (tokenId) {
      const boundToken = ctx.sessionBridgeTokens.get(row.id);
      const matchesThread =
        Boolean(threadId) && (row.thread_id === threadId || row.run_thread_id === threadId);
      // Never close a same-numbered tab owned by another paired Chrome browser.
      if (boundToken && boundToken !== tokenId && !matchesThread) {
        continue;
      }
    }
    try {
      await closeSession(ctx, row.id, reason, 'user');
      closedCount += 1;
    } catch {
      // Best-effort emergency stop cleanup.
    }
  }
  return closedCount;
}

/** Closes all active sessions and disposes the underlying browser engine / local driver. */
export async function shutdownManager(ctx: BrowserManagerContext): Promise<void> {
  await Promise.all(
    listSessions(ctx, true).map((session) =>
      closeSession(ctx, session.id, 'shutdown', 'system').catch(() => undefined),
    ),
  );
  ctx.liveStateListeners.clear();
  await ctx.engine.dispose?.().catch(() => undefined);
}

/** Closes active sessions and revokes active extension bridge connections for Day-0 reset. */
export async function resetForDayZero(ctx: BrowserManagerContext): Promise<void> {
  await Promise.all(
    listSessions(ctx, true).map((session) =>
      closeSession(ctx, session.id, 'system_reset', 'system').catch(() => undefined),
    ),
  );
  ctx.liveStateListeners.clear();
  for (const token of ctx.bridge.listActiveTokens()) {
    try {
      ctx.bridge.revokeToken(token.id, 'system_reset');
    } catch {
      // Best-effort disconnect during Day-0 reset.
    }
  }
}

import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AiloraError,
  originFromUrl,
  redactBrowserSnapshotSecret,
  type BrowserActionRequest,
  type BrowserActionResult,
  type BrowserSessionRecord,
  type BrowserSnapshot,
} from '@ailora/protocol';
import { validateBrowserRequestUrl } from '../../capabilities/index.js';
import { normalizeBrowserLocale, normalizeBrowserTimezone } from '../../config/env.js';
import { appendEventLog, withImmediateTx } from '../../db/index.js';
import {
  ensureUntrustedText,
  isPrivateOrLocalUrl,
  originMatchesAllowedDomains,
  parseStringArray,
  rowToSession,
  siteFromUrl,
} from './helpers.js';
import type {
  BrowserManagerContext,
  BrowserSessionRow,
  BrowserSessionUpdateFields,
} from './types.js';

export function redactSessionSnapshot(
  ctx: BrowserManagerContext,
  sessionId: string,
  snapshot: BrowserSnapshot,
): BrowserSnapshot {
  const secrets = ctx.sessionSecrets.get(sessionId);
  if (!secrets || secrets.size === 0) return snapshot;
  let safe = snapshot;
  for (const secret of [...secrets].sort((left, right) => right.length - left.length)) {
    safe = redactBrowserSnapshotSecret(safe, secret);
  }
  return safe;
}

export function getSessionRow(
  ctx: BrowserManagerContext,
  sessionId: string,
): BrowserSessionRow | null {
  const row = ctx.options.db
    .prepare('SELECT * FROM browser_sessions WHERE id = ?')
    .get(sessionId) as BrowserSessionRow | undefined;
  return row ?? null;
}

export function requireSessionRow(
  ctx: BrowserManagerContext,
  sessionId: string,
): BrowserSessionRow {
  const row = getSessionRow(ctx, sessionId);
  if (!row) throw new AiloraError('ERR_NOT_FOUND', `Browser session "${sessionId}" not found`);
  return row;
}

export function getSession(
  ctx: BrowserManagerContext,
  sessionId: string,
): BrowserSessionRecord | null {
  const row = getSessionRow(ctx, sessionId);
  return row ? rowToSession(row) : null;
}

export function listSessions(
  ctx: BrowserManagerContext,
  activeOnly = false,
): readonly BrowserSessionRecord[] {
  const rows = (activeOnly
    ? ctx.options.db
        .prepare("SELECT * FROM browser_sessions WHERE state != 'closed' ORDER BY updated_at DESC")
        .all()
    : ctx.options.db
        .prepare('SELECT * FROM browser_sessions ORDER BY updated_at DESC LIMIT 200')
        .all()) as unknown as BrowserSessionRow[];
  return rows.map(rowToSession);
}

export function listEvents(
  ctx: BrowserManagerContext,
  sessionId: string,
  limit = 100,
): readonly Record<string, unknown>[] {
  requireSessionRow(ctx, sessionId);
  return ctx.options.db
    .prepare(
      `SELECT * FROM browser_session_events WHERE session_id = ?
       ORDER BY rowid DESC LIMIT ?`,
    )
    .all(sessionId, Math.min(Math.max(limit, 1), 500)) as unknown as Record<string, unknown>[];
}

export function recordEvent(
  ctx: BrowserManagerContext,
  sessionId: string,
  actor: 'agent' | 'user' | 'system',
  action: string,
  url: string | null,
  ok: boolean,
  detail: Record<string, unknown>,
  nowIso: string,
): void {
  ctx.options.db
    .prepare(
      `INSERT INTO browser_session_events (id, session_id, actor, action, url, ok, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `bev_${randomUUID().slice(0, 12)}`,
      sessionId,
      actor,
      action,
      url,
      ok ? 1 : 0,
      JSON.stringify(detail),
      nowIso,
    );
}

export function emitUpdate(
  ctx: BrowserManagerContext,
  row: BrowserSessionRow,
  action: string,
  detail: Record<string, unknown> = {},
  nowIso = new Date(ctx.nowMs()).toISOString(),
): BrowserSessionRecord {
  const session = rowToSession(row);
  appendEventLog(ctx.options.db, {
    eventType: 'browser.session.updated',
    entityType: 'browser_session',
    entityId: session.id,
    payload: {
      session_id: session.id,
      run_id: session.run_id,
      thread_id: session.thread_id,
      provider: session.provider,
      state: session.state,
      pause_reason: session.pause_reason,
      url: session.url,
      title: session.title,
      site: session.site,
      card_id: session.card_id,
      card_message_id: session.card_message_id,
      action,
      ...detail,
    },
    createdAt: nowIso,
  });
  ctx.options.liveCards?.update({
    session,
    cardId: session.card_id,
    messageId: session.card_message_id,
  });
  return session;
}

export function updateSessionRow(
  ctx: BrowserManagerContext,
  sessionId: string,
  fields: BrowserSessionUpdateFields,
  nowIso: string,
): BrowserSessionRow {
  const sets: string[] = ['last_activity_at = ?', 'updated_at = ?'];
  const values: Array<string | number | null> = [nowIso, nowIso];
  for (const [key, value] of Object.entries(fields)) {
    sets.push(`${key} = ?`);
    values.push(value ?? null);
  }
  values.push(sessionId);
  withImmediateTx(ctx.options.db, () => {
    ctx.options.db
      .prepare(`UPDATE browser_sessions SET ${sets.join(', ')} WHERE id = ?`)
      .run(...values);
  });
  return requireSessionRow(ctx, sessionId);
}

/**
 * ADR-0040 Phase 1: only a root worker Run may project a user-visible live browser card.
 * Legacy child runs and verifier runs keep sessions internal; direct user sessions
 * without a Run id remain card-eligible.
 */
export function liveCardAllowedForRun(
  ctx: BrowserManagerContext,
  runId: string | null | undefined,
): boolean {
  if (!runId) return true;
  const row = ctx.options.db
    .prepare('SELECT parent_run_id, agent_role FROM runs WHERE id = ?')
    .get(runId) as { parent_run_id: string | null; agent_role: string | null } | undefined;
  if (!row) return false;
  return row.parent_run_id === null && (row.agent_role ?? 'worker') === 'worker';
}

export function resolveEffectiveOriginChannel(
  ctx: BrowserManagerContext,
  callerOriginChannel: string | undefined,
  ...runIds: ReadonlyArray<string | null | undefined>
): string | undefined {
  if (callerOriginChannel === 'inbound_email') return 'inbound_email';
  let dbOriginChannel: string | undefined;
  for (const runId of runIds) {
    if (!runId) continue;
    try {
      const metaRow = ctx.options.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(runId) as { value_json?: string } | undefined;
      if (!metaRow?.value_json) continue;
      const parsed = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      if (parsed['origin_channel'] === 'inbound_email') return 'inbound_email';
      if (
        !dbOriginChannel &&
        typeof parsed['origin_channel'] === 'string' &&
        parsed['origin_channel']
      ) {
        dbOriginChannel = parsed['origin_channel'];
      }
    } catch {
      // Ignore malformed/missing task_meta.
    }
  }
  return callerOriginChannel ?? dbOriginChannel;
}

export function isOriginGrantedInExtensionGroup(
  ctx: BrowserManagerContext,
  sessionId: string,
  origin: string,
  excludeTabId?: string | null | undefined,
): boolean {
  const boundTokenId = ctx.sessionBridgeTokens.get(sessionId);
  return ctx.bridge
    .listConnectedGrants()
    .some(
      (grant) =>
        grant.connected &&
        (!boundTokenId || grant.token_id === boundTokenId) &&
        (!excludeTabId || grant.tab_id !== excludeTabId) &&
        grant.origin === origin,
    );
}

export async function validatePublicUrlWithoutDomainCheck(
  ctx: BrowserManagerContext,
  rawUrl: string,
): Promise<string> {
  if (isPrivateOrLocalUrl(rawUrl)) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      'Browser navigation to private/local URLs is blocked',
    );
  }
  const url = new URL(rawUrl);
  const dnsValidator = ctx.options.validateRequestUrl ?? validateBrowserRequestUrl;
  if (dnsValidator) {
    await dnsValidator(url.toString());
  }
  return url.toString();
}

export async function assertUrlAllowed(
  ctx: BrowserManagerContext,
  session: BrowserSessionRow,
  rawUrl: string,
  actor: 'agent' | 'user' = 'agent',
  options?: { readonly excludeTabId?: string | null | undefined },
): Promise<string> {
  if (isPrivateOrLocalUrl(rawUrl)) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      'Browser navigation to private/local URLs is blocked',
    );
  }
  const url = new URL(rawUrl);
  const origin = originFromUrl(url.toString());
  const allowed = parseStringArray(session.allowed_domains_json);
  const userUnrestricted =
    actor === 'user' && (session.state === 'user_takeover' || allowed.length === 0);
  // ADR-0112 (S3, BLOCK-2): extension-tab sessions stay confined to explicitly allowed origins
  // or origins already granted on a *distinct* user-opened tab inside the `Ailora` Tab Group.
  // Excluding `session.tab_id` for same-tab agent actions prevents a cross-origin link click or
  // redirect on the current tab from self-approving its new origin and expanding
  // `allowed_domains_json`, while explicit `tabs(switch)` passes the *previous* tab id so the
  // distinct target tab's grant is honored.
  const excludeTabId =
    options && 'excludeTabId' in options
      ? options.excludeTabId
      : actor === 'agent'
        ? session.tab_id
        : undefined;
  const grantedInAiloraGroup =
    session.provider === 'extension-tab' &&
    Boolean(origin) &&
    isOriginGrantedInExtensionGroup(ctx, session.id, origin!, excludeTabId);
  if (
    !userUnrestricted &&
    !grantedInAiloraGroup &&
    (!origin || !originMatchesAllowedDomains(url.toString(), allowed))
  ) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      `Browser navigation to "${origin ?? url.hostname.toLowerCase()}" is outside allowed_domains`,
      { details: { origin, allowed_domains: allowed } },
    );
  }
  const dnsValidator = ctx.options.validateRequestUrl ?? validateBrowserRequestUrl;
  if (dnsValidator) {
    await dnsValidator(url.toString());
  }
  if ((userUnrestricted || grantedInAiloraGroup) && origin && !allowed.includes(origin)) {
    const nextAllowed = [...allowed, origin].slice(0, 24);
    updateSessionRow(
      ctx,
      session.id,
      { allowed_domains_json: JSON.stringify(nextAllowed) },
      new Date(ctx.nowMs()).toISOString(),
    );
  }
  return url.toString();
}

export function applySnapshot(
  ctx: BrowserManagerContext,
  sessionId: string,
  snapshot: BrowserSnapshot,
  nowIso: string,
  options?: {
    readonly pauseOnLogin?: boolean | undefined;
    readonly clearLoginPause?: boolean | undefined;
  },
): { row: BrowserSessionRow; pausedReason: string | null } {
  const redactedSnapshot = redactSessionSnapshot(ctx, sessionId, snapshot);
  if (
    redactedSnapshot.url &&
    redactedSnapshot.url !== 'about:blank' &&
    isPrivateOrLocalUrl(redactedSnapshot.url)
  ) {
    throw new AiloraError(
      'ERR_SSRF_BLOCKED',
      'Browser snapshot URL resolved to a private/local address',
      { details: { url: redactedSnapshot.url } },
    );
  }
  const safeSnapshot = ensureUntrustedText(redactedSnapshot);
  const row = requireSessionRow(ctx, sessionId);
  let pauseReason: string | null = null;
  let state = row.state;
  if (row.state === 'user_takeover') {
    state = 'user_takeover';
    pauseReason = null;
  } else if (safeSnapshot.has_captcha) {
    state = 'paused';
    pauseReason = 'captcha';
  } else if (safeSnapshot.is_login_page && options?.pauseOnLogin !== false) {
    state = 'paused';
    pauseReason = 'login';
  } else if (options?.clearLoginPause && row.state === 'paused' && row.pause_reason === 'login') {
    state = 'agent_control';
    pauseReason = null;
  }
  const updated = updateSessionRow(
    ctx,
    sessionId,
    {
      state,
      pause_reason: pauseReason,
      url: safeSnapshot.url,
      title: safeSnapshot.title,
      site: siteFromUrl(safeSnapshot.url) || row.site,
      last_snapshot_json: JSON.stringify(safeSnapshot),
    },
    nowIso,
  );
  return { row: updated, pausedReason: pauseReason };
}

export function saveScreenshot(
  ctx: BrowserManagerContext,
  session: BrowserSessionRow,
  data: Buffer,
  nowIso: string,
): string {
  const runSegment = (session.run_id ?? 'browser').replace(/[^a-zA-Z0-9_-]/g, '');
  const relPath = `tasks/${runSegment}/browser/${session.id}.png`;
  const fullPath = join(ctx.options.dataDir, 'tasks', runSegment, 'browser', `${session.id}.png`);
  mkdirSync(join(ctx.options.dataDir, 'tasks', runSegment, 'browser'), { recursive: true });
  writeFileSync(fullPath, data);
  updateSessionRow(ctx, session.id, { last_screenshot_path: relPath }, nowIso);
  return relPath;
}

export function recordActionResult(
  ctx: BrowserManagerContext,
  sessionId: string,
  actor: 'agent' | 'user',
  action: BrowserActionRequest['action'],
  result: BrowserActionResult,
  nowIso: string,
): void {
  recordEvent(
    ctx,
    sessionId,
    actor,
    action,
    result.session.url,
    result.ok,
    result.error ? { error: result.error } : {},
    nowIso,
  );
}

/**
 * Resolves validated locale & IANA timezone for managed Chrome contexts (ADR-0107).
 * Explicit browser-scoped env overrides (`AILORA_BROWSER_LOCALE` / `AILORA_BROWSER_TIMEZONE`)
 * take precedence over `user_state` so proxied regional exits stay coherent without altering
 * Ailora's UI language or user profile settings.
 */
export function resolveBrowserUserContext(ctx: BrowserManagerContext): {
  readonly locale?: string | undefined;
  readonly timezoneId?: string | undefined;
} {
  let rawLocale: string | undefined;
  let rawTimezone: string | undefined;
  try {
    const row = ctx.options.db
      .prepare('SELECT locale, timezone FROM user_state WHERE id = 1')
      .get() as { locale?: unknown; timezone?: unknown } | undefined;
    if (typeof row?.locale === 'string') rawLocale = row.locale.trim();
    if (typeof row?.timezone === 'string') rawTimezone = row.timezone.trim();
  } catch {
    // Lightweight fixtures without user_state fall back cleanly.
  }
  const explicitLocale =
    typeof ctx.options.browserLocale === 'string' && ctx.options.browserLocale.trim().length > 0
      ? ctx.options.browserLocale.trim()
      : undefined;
  const locale = explicitLocale
    ? normalizeBrowserLocale(explicitLocale)
    : rawLocale
      ? normalizeBrowserLocale(rawLocale)
      : undefined;
  const explicitTz =
    typeof ctx.options.browserTimezone === 'string' && ctx.options.browserTimezone.trim().length > 0
      ? ctx.options.browserTimezone.trim()
      : undefined;
  const candidateTz =
    explicitTz ??
    (rawTimezone && rawTimezone.toLowerCase() !== 'local'
      ? rawTimezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone || undefined);
  const timezoneId = candidateTz ? normalizeBrowserTimezone(candidateTz) : undefined;
  return {
    ...(locale ? { locale } : {}),
    ...(timezoneId ? { timezoneId } : {}),
  };
}

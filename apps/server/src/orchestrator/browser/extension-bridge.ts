import {
  AiloraError,
  type BrowserActionRequest,
  type BrowserActionResult,
  type BrowserSnapshot,
  type BrowserStructuredEffect,
} from '@ailora/protocol';
import { parseSnapshot, rowToSession } from './helpers.js';
import {
  applySnapshot,
  assertUrlAllowed,
  emitUpdate,
  recordEvent,
  redactSessionSnapshot,
  saveScreenshot,
  updateSessionRow,
} from './store.js';
import type { BrowserManagerContext, BrowserSessionRow } from './types.js';

export function listExtensionTabs(ctx: BrowserManagerContext): ReadonlyArray<{
  readonly tab_id: string;
  readonly origin: string;
  readonly title: string;
  readonly token_id: string;
  readonly connected: boolean;
}> {
  return ctx.bridge.listConnectedGrants().map((grant) => ({
    tab_id: grant.tab_id,
    origin: grant.origin,
    title: grant.title,
    token_id: grant.token_id,
    connected: grant.connected,
  }));
}

/**
 * Lists active run IDs currently owning `extension-tab` sessions bound to a given extension
 * bridge token so Side Panel emergency stop cancels cross-thread/routine runs too.
 */
export function listActiveExtensionRunIdsForToken(
  ctx: BrowserManagerContext,
  tokenId: string,
): string[] {
  const rows = ctx.options.db
    .prepare(
      `SELECT id, run_id, tab_id FROM browser_sessions
       WHERE provider = 'extension-tab' AND state != 'closed' AND run_id IS NOT NULL`,
    )
    .all() as Array<{ id: string; run_id: string | null; tab_id: string | null }>;
  const tokenTabIds = new Set(ctx.bridge.listActiveGrants(tokenId).map((g) => g.tab_id));
  const runIds = new Set<string>();
  for (const row of rows) {
    if (!row.run_id) continue;
    const boundToken = ctx.sessionBridgeTokens.get(row.id);
    if (boundToken === tokenId || (!boundToken && row.tab_id && tokenTabIds.has(row.tab_id))) {
      runIds.add(row.run_id);
    }
  }
  return [...runIds];
}

export function snapshotFromBridgeResult(
  session: BrowserSessionRow,
  raw: Record<string, unknown>,
): BrowserSnapshot {
  const rawTabs = Array.isArray(raw['tabs']) ? raw['tabs'] : undefined;
  const tabs = rawTabs
    ?.filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === 'object'),
    )
    .map((entry, idx) => ({
      index: typeof entry['index'] === 'number' ? entry['index'] : idx,
      url: typeof entry['url'] === 'string' ? entry['url'] : '',
      title: typeof entry['title'] === 'string' ? entry['title'] : '',
      active: entry['active'] === true,
    }))
    .slice(0, 64);
  const resolvedUrl = typeof raw['url'] === 'string' && raw['url'] ? raw['url'] : session.url;
  const inferredPaymentUrl = (() => {
    try {
      return /(?:^|\/)(?:checkout|payment|pay|billing|order\/confirm|cart)(?:\/|$|\?)/i.test(
        new URL(resolvedUrl).pathname,
      );
    } catch {
      return false;
    }
  })();
  const looksLikePayment =
    raw['looks_like_payment'] === true ||
    (raw['looks_like_payment'] === undefined && inferredPaymentUrl);
  return {
    url: resolvedUrl,
    title: typeof raw['title'] === 'string' ? raw['title'] : session.title,
    text: typeof raw['text'] === 'string' ? raw['text'] : '',
    ...(typeof raw['aria_snapshot'] === 'string' && raw['aria_snapshot'].trim()
      ? { aria_snapshot: raw['aria_snapshot'] }
      : {}),
    ...(tabs && tabs.length > 0 ? { tabs } : {}),
    is_login_page: raw['is_login_page'] === true,
    has_captcha: raw['has_captcha'] === true,
    looks_like_payment: looksLikePayment,
    ...(typeof raw['payment_merchant'] === 'string'
      ? { payment_merchant: raw['payment_merchant'] }
      : {}),
    ...(typeof raw['payment_amount_usd'] === 'number'
      ? { payment_amount_usd: raw['payment_amount_usd'] }
      : {}),
  };
}

/**
 * ADR-0109 BLOCK-1: inspect live extension tab state BEFORE authorization or DOM mutation
 * so fresh sessions without prior snapshots or live tab navigations to checkout/login/CAPTCHA
 * can never bypass payment confirmation or human takeover pauses.
 */
export async function preflightExtensionSnapshot(
  ctx: BrowserManagerContext,
  row: BrowserSessionRow,
  action: BrowserActionRequest['action'],
  nowIso: string,
): Promise<
  | { readonly stopped: true; readonly result: BrowserActionResult }
  | { readonly stopped: false; readonly row: BrowserSessionRow; readonly snapshot: BrowserSnapshot }
> {
  let preflightRaw: Record<string, unknown>;
  try {
    const boundTokenId = ctx.sessionBridgeTokens.get(row.id);
    preflightRaw = await ctx.bridge.dispatchAction({
      ...(boundTokenId ? { tokenId: boundTokenId } : {}),
      tabId: row.tab_id ?? '',
      action: 'snapshot',
    });
  } catch (err) {
    if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
      const stopped = updateSessionRow(
        ctx,
        row.id,
        { state: 'paused', pause_reason: 'rate_limited' },
        nowIso,
      );
      recordEvent(ctx, row.id, 'agent', action, row.url, false, { hard_stop: true }, nowIso);
      const updated = emitUpdate(ctx, stopped, 'rate_limited', { hard_stop: true }, nowIso);
      return {
        stopped: true,
        result: {
          ok: false,
          session: updated,
          hard_stop: true,
          reason: 'rate_limited',
          error: err.message,
        },
      };
    }
    throw err;
  }
  const preflightSnap = snapshotFromBridgeResult(row, preflightRaw);
  if (preflightSnap.url && preflightSnap.url !== 'about:blank') {
    await assertUrlAllowed(ctx, row, preflightSnap.url, 'agent');
  }
  const applied = applySnapshot(ctx, row.id, preflightSnap, nowIso);
  const nextRow = applied.row;
  const snapshot = parseSnapshot(nextRow.last_snapshot_json) ?? preflightSnap;
  if (applied.pausedReason) {
    const updated = emitUpdate(
      ctx,
      nextRow,
      'snapshot',
      { pause_reason: applied.pausedReason },
      nowIso,
    );
    recordEvent(
      ctx,
      nextRow.id,
      'agent',
      action,
      snapshot.url,
      false,
      { preflight_paused: applied.pausedReason },
      nowIso,
    );
    return {
      stopped: true,
      result: {
        ok: false,
        session: updated,
        url: snapshot.url,
        title: snapshot.title,
        text: snapshot.text,
        ...(snapshot.aria_snapshot ? { aria_snapshot: snapshot.aria_snapshot } : {}),
        ...(snapshot.tabs ? { tabs: snapshot.tabs } : {}),
        needs_takeover: true,
        reason: applied.pausedReason,
      },
    };
  }
  return { stopped: false, row: nextRow, snapshot };
}

export async function runExtensionAction(
  ctx: BrowserManagerContext,
  session: BrowserSessionRow,
  input: BrowserActionRequest,
  nowIso: string,
  options?: {
    readonly allowRedLine?: boolean | undefined;
    readonly preflightOnly?: boolean | undefined;
  },
): Promise<{
  readonly result: BrowserActionResult;
  readonly blocked?: boolean | undefined;
  readonly effects?: readonly BrowserStructuredEffect[] | undefined;
}> {
  const boundTokenId = ctx.sessionBridgeTokens.get(session.id);
  const initialGrant = (
    boundTokenId ? ctx.bridge.listActiveGrants(boundTokenId) : ctx.bridge.listActiveGrants()
  ).find((g) => g.tab_id === session.tab_id);
  let raw: Record<string, unknown>;
  try {
    raw = await ctx.bridge.dispatchAction({
      ...(boundTokenId ? { tokenId: boundTokenId } : {}),
      tabId: session.tab_id ?? '',
      action: input.action,
      ...(input.url ? { url: input.url } : {}),
      ...(input.action !== 'press_key' && input.ref ? { ref: input.ref } : {}),
      ...(input.action !== 'press_key' && input.selector ? { selector: input.selector } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.key ? { key: input.key } : {}),
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.submit !== undefined ? { submit: input.submit } : {}),
      ...(input.wait_ms !== undefined ? { wait_ms: input.wait_ms } : {}),
      ...(input.tab_action ? { tab_action: input.tab_action } : {}),
      ...(input.tab_index !== undefined ? { tab_index: input.tab_index } : {}),
      ...(input.direction ? { direction: input.direction } : {}),
      ...(options?.allowRedLine === true ? { allow_red_line: true } : {}),
      ...(options?.preflightOnly === true ? { preflight_only: true } : {}),
    });
  } catch (err) {
    if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
      const stopped = updateSessionRow(
        ctx,
        session.id,
        { state: 'paused', pause_reason: 'rate_limited' },
        nowIso,
      );
      recordEvent(
        ctx,
        session.id,
        'agent',
        input.action,
        session.url,
        false,
        { hard_stop: true },
        nowIso,
      );
      const updated = emitUpdate(ctx, stopped, 'rate_limited', { hard_stop: true }, nowIso);
      return {
        result: {
          ok: false,
          session: updated,
          hard_stop: true,
          reason: 'rate_limited',
          error: err.message,
        },
      };
    }
    throw err;
  }
  if (raw['blocked'] === true) {
    const allowedEffectSet = new Set<BrowserStructuredEffect>([
      'read_only',
      'form_submit',
      'upload',
      'download',
      'unsafe_http_method',
      'delete',
      'external_send',
      'password_field',
      'unknown',
    ]);
    const rawEffects = Array.isArray(raw['effects']) ? raw['effects'] : [];
    const parsedEffects = rawEffects.filter(
      (e): e is BrowserStructuredEffect =>
        typeof e === 'string' && allowedEffectSet.has(e as BrowserStructuredEffect),
    );
    const effects: readonly BrowserStructuredEffect[] =
      parsedEffects.length > 0 ? parsedEffects : ['unknown'];
    return {
      result: {
        ok: false,
        session: rowToSession(session),
        reason: typeof raw['reason'] === 'string' ? raw['reason'] : 'red_line_blocked',
        error: 'Extension action paused for red-line confirmation',
      },
      blocked: true,
      effects,
    };
  }
  if (input.action === 'screenshot' && typeof raw['screenshot_b64'] === 'string') {
    const liveUrl = typeof raw['url'] === 'string' ? raw['url'].trim() : '';
    if (!liveUrl || liveUrl === 'about:blank') {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Extension screenshot response omitted a verifiable live tab URL',
      );
    }
    await assertUrlAllowed(ctx, session, liveUrl, 'agent');
    const data = Buffer.from(raw['screenshot_b64'], 'base64');
    const relPath = saveScreenshot(ctx, session, data, nowIso);
    const current = updateSessionRow(ctx, session.id, { url: liveUrl }, nowIso);
    const updated = emitUpdate(ctx, current, 'screenshot', { screenshot_path: relPath }, nowIso);
    recordEvent(ctx, session.id, 'agent', 'screenshot', liveUrl, true, {}, nowIso);
    return {
      result: {
        ok: true,
        session: updated,
        screenshot_path: relPath,
        screenshot_b64: raw['screenshot_b64'],
      },
    };
  }
  let pendingTabId: string | undefined;
  if (input.action === 'tabs' && typeof raw['active_tab_id'] === 'string') {
    const nextTabId = raw['active_tab_id'].trim();
    if (nextTabId && nextTabId !== session.tab_id) {
      const nextGrant = ctx.bridge
        .listConnectedGrants()
        .find(
          (g) =>
            g.connected &&
            g.tab_id === nextTabId &&
            (!boundTokenId || g.token_id === boundTokenId) &&
            (!initialGrant || g.token_id === initialGrant.token_id),
        );
      if (!nextGrant) {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          `Extension tab switch target "${nextTabId}" is not an active companion grant`,
        );
      }
      pendingTabId = nextTabId;
    }
  }
  const candidateSession: BrowserSessionRow = pendingTabId
    ? { ...session, tab_id: pendingTabId }
    : session;
  // ADR-0112 (BLOCK-NEW-1, MAJOR-3): Only explicit `tabs(switch)` / `tabs(close)` to an
  // existing user-opened group tab may rely on that target tab's grant; `tabs(new)` MUST
  // exclude `candidateSession.tab_id` so an agent-opened tab redirecting cross-origin cannot
  // self-grant. Validate `assertUrlAllowed` BEFORE persisting `tab_id` to SQLite so rejected
  // tab switches never leave `browser_sessions.tab_id` pointing at an unallowed tab.
  const switchedToDistinctTab =
    input.action === 'tabs' &&
    (input.tab_action === 'switch' || input.tab_action === 'close') &&
    Boolean(pendingTabId);
  const snapshot = snapshotFromBridgeResult(candidateSession, raw);
  if (snapshot.url && snapshot.url !== 'about:blank') {
    await assertUrlAllowed(ctx, candidateSession, snapshot.url, 'agent', {
      excludeTabId: switchedToDistinctTab ? session.tab_id : candidateSession.tab_id,
    });
  }
  const currentSession = pendingTabId
    ? updateSessionRow(ctx, session.id, { tab_id: pendingTabId }, nowIso)
    : session;
  const applied = applySnapshot(ctx, currentSession.id, snapshot, nowIso);
  const safeSnapshot =
    parseSnapshot(applied.row.last_snapshot_json) ??
    redactSessionSnapshot(ctx, session.id, snapshot);
  const updated = emitUpdate(
    ctx,
    applied.row,
    input.action,
    applied.pausedReason ? { pause_reason: applied.pausedReason } : {},
    nowIso,
  );
  recordEvent(ctx, session.id, 'agent', input.action, safeSnapshot.url, true, {}, nowIso);
  const safe = parseSnapshot(applied.row.last_snapshot_json) ?? safeSnapshot;
  return {
    result: {
      ok: true,
      session: updated,
      url: safe.url,
      title: safe.title,
      text: safe.text,
      ...(safe.aria_snapshot ? { aria_snapshot: safe.aria_snapshot } : {}),
      ...(safe.tabs ? { tabs: safe.tabs } : {}),
      ...(applied.pausedReason ? { needs_takeover: true, reason: applied.pausedReason } : {}),
    },
  };
}

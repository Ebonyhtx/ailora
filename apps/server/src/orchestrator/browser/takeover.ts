import {
  AiloraError,
  originFromUrl,
  type BrowserActionRequest,
  type BrowserActionResult,
  type BrowserLiveClientFrame,
  type BrowserSessionRecord,
  type BrowserTabInfo,
} from '@ailora/protocol';
import type { BrowserLiveFrameListener } from '../../capabilities/index.js';
import { snapshotFromBridgeResult } from './extension-bridge.js';
import {
  isPrivateOrLocalUrl,
  isSameBaseDomainOrigin,
  parseSnapshot,
  parseStringArray,
  rowToSession,
  siteFromUrl,
} from './helpers.js';
import { hasSavedSiteState, saveSiteLoginState } from './site-state.js';
import {
  applySnapshot,
  assertUrlAllowed,
  emitUpdate,
  getSessionRow,
  recordEvent,
  redactSessionSnapshot,
  requireSessionRow,
  updateSessionRow,
} from './store.js';
import type { BrowserManagerContext, BrowserSessionRow } from './types.js';

export async function handleTakeoverAction(
  ctx: BrowserManagerContext,
  row: BrowserSessionRow,
  actor: 'agent' | 'user',
  nowIso: string,
): Promise<BrowserActionResult> {
  if (row.provider === 'extension-tab' && row.tab_id) {
    const boundTokenId = ctx.sessionBridgeTokens.get(row.id);
    await ctx.bridge
      .dispatchAction({
        ...(boundTokenId ? { tokenId: boundTokenId } : {}),
        tabId: row.tab_id,
        action: 'takeover',
      })
      .catch(() => undefined);
  } else {
    ctx.authenticatedSessions.add(row.id);
  }
  const updated = updateSessionRow(
    ctx,
    row.id,
    { state: 'user_takeover', control_actor: 'user' },
    nowIso,
  );
  await ctx.engine.setGuardMode?.(updated.id, 'unguarded');
  recordEvent(ctx, row.id, actor, 'takeover', updated.url, true, {}, nowIso);
  const session = emitUpdate(ctx, updated, 'takeover', {}, nowIso);
  return { ok: true, session, needs_takeover: true };
}

export async function handleHandbackAction(
  ctx: BrowserManagerContext,
  initialRow: BrowserSessionRow,
  input: BrowserActionRequest,
  actor: 'agent' | 'user',
  nowIso: string,
): Promise<BrowserActionResult> {
  let row = initialRow;
  if (actor !== 'user') {
    throw new AiloraError(
      'ERR_AUTH_FORBIDDEN',
      'Only explicit user action can hand back control of a browser session',
    );
  }
  if (row.pause_reason === 'rate_limited') {
    throw new AiloraError(
      'ERR_CONNECTOR_RATE_LIMITED',
      'Browser session is hard-stopped after rate limiting; close it instead of bypassing',
      { retryable: false, httpStatus: 429 },
    );
  }
  if (row.run_id === null) {
    throw new AiloraError(
      'ERR_CONFLICT',
      'Standalone user browser sessions have no agent run to hand back to',
    );
  }
  if (row.provider === 'extension-tab') {
    const boundTokenId = ctx.sessionBridgeTokens.get(row.id);
    const result = await ctx.bridge.dispatchAction({
      ...(boundTokenId ? { tokenId: boundTokenId } : {}),
      tabId: row.tab_id ?? '',
      action: 'handback',
    });
    if (typeof result['url'] !== 'string' || !result['url'].trim()) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'Extension handback did not return a verified tab URL',
      );
    }
    const snapshot = snapshotFromBridgeResult(row, result);
    if (snapshot.url && snapshot.url !== 'about:blank') {
      // ADR-0112 (B5, MAJOR-1): sync public same-base-domain origins (e.g. HTTPS SSO
      // subdomains like app.example.com <-> auth.example.com) or unrestricted user sessions
      // into allowed_domains before verifying agent handback, while failing closed on
      // unrelated/public-suffix/scheme-downgraded origins.
      const currentAllowed = parseStringArray(row.allowed_domains_json);
      const snapOrigin = originFromUrl(snapshot.url);
      if (
        snapOrigin &&
        (currentAllowed.length === 0 ||
          currentAllowed.some((entry) => isSameBaseDomainOrigin(entry, snapOrigin)))
      ) {
        await assertUrlAllowed(ctx, row, snapshot.url, 'user');
        row = requireSessionRow(ctx, row.id);
      }
      await assertUrlAllowed(ctx, row, snapshot.url, 'agent');
    }
    updateSessionRow(
      ctx,
      row.id,
      { state: 'agent_control', control_actor: 'agent', pause_reason: null },
      nowIso,
    );
    const applied = applySnapshot(ctx, row.id, snapshot, nowIso);
    const safeSnapshot =
      parseSnapshot(applied.row.last_snapshot_json) ?? redactSessionSnapshot(ctx, row.id, snapshot);
    if (applied.pausedReason) {
      recordEvent(
        ctx,
        row.id,
        'user',
        'handback',
        safeSnapshot.url,
        false,
        { reason: applied.pausedReason },
        nowIso,
      );
      const session = emitUpdate(
        ctx,
        applied.row,
        'handback',
        { pause_reason: applied.pausedReason },
        nowIso,
      );
      return {
        ok: false,
        session,
        needs_takeover: true,
        reason: applied.pausedReason,
        error: 'Page still needs user takeover after handback',
      };
    }
    const ready = updateSessionRow(
      ctx,
      row.id,
      { state: 'agent_control', control_actor: 'agent', pause_reason: null },
      nowIso,
    );
    recordEvent(ctx, row.id, 'user', 'handback', safeSnapshot.url, true, {}, nowIso);
    const session = emitUpdate(ctx, ready, 'handback', {}, nowIso);
    const safe = parseSnapshot(ready.last_snapshot_json) ?? safeSnapshot;
    return {
      ok: true,
      session,
      url: safe.url,
      title: safe.title,
      text: safe.text,
      ...(safe.aria_snapshot ? { aria_snapshot: safe.aria_snapshot } : {}),
    };
  }
  const snapshot = await ctx.engine.handback(row.id);
  if (snapshot.url && snapshot.url !== 'about:blank') {
    // ADR-0112 (B5): sync public non-SSRF same-base-domain origins (e.g. SSO subdomain
    // redirects like app.example.com <-> auth.example.com) or unrestricted user sessions
    // into allowed_domains before verifying agent handback, while still failing closed on
    // unrelated disallowed domains.
    const currentAllowed = parseStringArray(row.allowed_domains_json);
    const snapOrigin = originFromUrl(snapshot.url);
    if (
      snapOrigin &&
      (currentAllowed.length === 0 ||
        currentAllowed.some((entry) => isSameBaseDomainOrigin(entry, snapOrigin)))
    ) {
      await assertUrlAllowed(ctx, row, snapshot.url, 'user');
      row = requireSessionRow(ctx, row.id);
    }
    await assertUrlAllowed(ctx, row, snapshot.url, 'agent');
  }
  await ctx.engine.setGuardMode?.(row.id, 'guarded');
  updateSessionRow(
    ctx,
    row.id,
    { state: 'agent_control', control_actor: 'agent', pause_reason: null },
    nowIso,
  );
  const applied = applySnapshot(ctx, row.id, snapshot, nowIso);
  const safeSnapshot =
    parseSnapshot(applied.row.last_snapshot_json) ?? redactSessionSnapshot(ctx, row.id, snapshot);
  if (applied.pausedReason) {
    recordEvent(
      ctx,
      row.id,
      'user',
      'handback',
      safeSnapshot.url,
      false,
      { reason: applied.pausedReason },
      nowIso,
    );
    const session = emitUpdate(
      ctx,
      applied.row,
      'handback',
      { pause_reason: applied.pausedReason },
      nowIso,
    );
    return {
      ok: false,
      session,
      needs_takeover: true,
      reason: applied.pausedReason,
      error: 'Page still needs user takeover after handback',
    };
  }
  let savedLoginOrigin: string | undefined;
  let saveLoginError: string | undefined;
  if (input.remember_login === true) {
    try {
      const saved = await saveSiteLoginState(ctx, row.id, 'user');
      savedLoginOrigin = saved.origin;
    } catch (err) {
      saveLoginError = err instanceof Error ? err.message : 'Unable to save site login state';
    }
  }
  const ready = updateSessionRow(
    ctx,
    row.id,
    { state: 'agent_control', control_actor: 'agent', pause_reason: null },
    nowIso,
  );
  await ctx.engine.setGuardMode?.(ready.id, 'guarded');
  recordEvent(ctx, row.id, 'user', 'handback', safeSnapshot.url, true, {}, nowIso);
  const session = emitUpdate(ctx, ready, 'handback', {}, nowIso);
  const safe = parseSnapshot(ready.last_snapshot_json) ?? safeSnapshot;
  return {
    ok: true,
    session,
    url: safe.url,
    title: safe.title,
    text: safe.text,
    ...(safe.aria_snapshot ? { aria_snapshot: safe.aria_snapshot } : {}),
    ...(safe.tabs ? { tabs: safe.tabs } : {}),
    ...(savedLoginOrigin ? { saved_login_origin: savedLoginOrigin } : {}),
    ...(saveLoginError ? { save_login_error: saveLoginError } : {}),
  };
}

/** Returns live state payload (session, tabs, viewport, saved-login indicator) for `/ws/browser/:id`. */
export async function getLiveState(
  ctx: BrowserManagerContext,
  sessionId: string,
): Promise<{
  readonly session: BrowserSessionRecord;
  readonly tabs: readonly BrowserTabInfo[];
  readonly viewport: { readonly width: number; readonly height: number };
  readonly has_saved_login: boolean;
}> {
  const row = requireSessionRow(ctx, sessionId);
  const rawTabs =
    row.provider !== 'extension-tab' &&
    row.state !== 'closed' &&
    typeof ctx.engine.listTabs === 'function'
      ? await ctx.engine.listTabs(sessionId).catch(() => [])
      : [];
  const secrets = ctx.sessionSecrets.get(sessionId);
  const tabs =
    secrets && secrets.size > 0
      ? (redactSessionSnapshot(ctx, sessionId, {
          url: row.url,
          title: row.title,
          text: '',
          is_login_page: false,
          has_captcha: false,
          looks_like_payment: false,
          tabs: [...rawTabs],
        }).tabs ?? rawTabs)
      : rawTabs;
  const viewport =
    typeof ctx.engine.getViewportSize === 'function'
      ? ctx.engine.getViewportSize(sessionId)
      : { width: 1280, height: 800 };
  const currentOrigin = originFromUrl(row.url);
  return {
    session: rowToSession(row),
    tabs,
    viewport,
    has_saved_login: currentOrigin ? hasSavedSiteState(ctx, currentOrigin) : false,
  };
}

export function subscribeLiveState(
  ctx: BrowserManagerContext,
  sessionId: string,
  listener: () => void,
): () => void {
  let set = ctx.liveStateListeners.get(sessionId);
  if (!set) {
    set = new Set();
    ctx.liveStateListeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    const current = ctx.liveStateListeners.get(sessionId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      ctx.liveStateListeners.delete(sessionId);
    }
  };
}

function notifyLiveState(ctx: BrowserManagerContext, sessionId: string): void {
  const listeners = ctx.liveStateListeners.get(sessionId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

export function handleEngineLiveNavigation(
  ctx: BrowserManagerContext,
  sessionId: string,
  rawUrl: string,
  rawTitle: string,
): void {
  const row = getSessionRow(ctx, sessionId);
  if (!row || row.state === 'closed') return;
  const redacted = redactSessionSnapshot(ctx, sessionId, {
    url: rawUrl,
    title: rawTitle,
    text: '',
    is_login_page: false,
    has_captcha: false,
    looks_like_payment: false,
  });
  const nextUrl = redacted.url.trim();
  const nextTitle = redacted.title.trim();
  const isAllowedPublicHttpUrl = Boolean(
    nextUrl &&
    nextUrl !== 'about:blank' &&
    /^https?:\/\//i.test(nextUrl) &&
    !isPrivateOrLocalUrl(nextUrl),
  );
  const isInternalOrErrorUrl = Boolean(
    nextUrl && nextUrl !== 'about:blank' && !isAllowedPublicHttpUrl,
  );
  const urlChanged = isAllowedPublicHttpUrl && nextUrl !== row.url;
  const titleChanged = Boolean(nextTitle && !isInternalOrErrorUrl && nextTitle !== row.title);
  if (urlChanged || titleChanged) {
    const nowIso = new Date(ctx.nowMs()).toISOString();
    const nextSite = urlChanged ? siteFromUrl(nextUrl) || row.site : row.site;
    // ADR-0112 (B5): while the human is driving in user_takeover, synchronize validated
    // public origins on the same base domain (e.g. SSO subdomain redirects) or unrestricted
    // sessions into allowed_domains_json so handback never fails with ERR_SSRF_BLOCKED.
    let nextAllowedDomainsJson: string | undefined;
    if (urlChanged && row.state === 'user_takeover') {
      const navOrigin = originFromUrl(nextUrl);
      if (navOrigin) {
        const allowed = parseStringArray(row.allowed_domains_json);
        const sameBase =
          allowed.length === 0 || allowed.some((entry) => isSameBaseDomainOrigin(entry, navOrigin));
        if (sameBase && !allowed.includes(navOrigin)) {
          nextAllowedDomainsJson = JSON.stringify([...allowed, navOrigin].slice(0, 24));
        }
      }
    }
    const updated = updateSessionRow(
      ctx,
      sessionId,
      {
        ...(urlChanged ? { url: nextUrl, site: nextSite } : {}),
        ...(titleChanged ? { title: nextTitle } : {}),
        ...(nextAllowedDomainsJson ? { allowed_domains_json: nextAllowedDomainsJson } : {}),
      },
      nowIso,
    );
    emitUpdate(ctx, updated, 'navigate', {}, nowIso);
  }
  notifyLiveState(ctx, sessionId);
}

/** Releases any mouse buttons held during an interrupted live takeover WebSocket session (ADR-0106). */
export async function releaseHeldLiveInputs(
  ctx: BrowserManagerContext,
  sessionId: string,
): Promise<void> {
  const row = getSessionRow(ctx, sessionId);
  if (!row || row.state !== 'user_takeover' || row.provider === 'extension-tab') return;
  await ctx.engine.releaseHeldLiveInputs?.(sessionId);
}

export async function subscribeLiveFrames(
  ctx: BrowserManagerContext,
  sessionId: string,
  listener: BrowserLiveFrameListener,
): Promise<() => void> {
  const row = requireSessionRow(ctx, sessionId);
  if (row.state === 'closed') {
    throw new AiloraError('ERR_CONFLICT', `Browser session "${sessionId}" is already closed`);
  }
  if (row.provider === 'extension-tab') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Live screencast is available for managed browser sessions only',
    );
  }
  if (typeof ctx.engine.subscribeLiveFrames !== 'function') {
    return () => undefined;
  }
  return await ctx.engine.subscribeLiveFrames(sessionId, listener);
}

/**
 * Handles authenticated user live-view input over `/ws/browser/:id`.
 * Strictly refuses any control input unless `state === 'user_takeover'`.
 * Typed text/keys are forwarded directly to the page in memory—never persisted or logged.
 */
export async function handleLiveClientFrame(
  ctx: BrowserManagerContext,
  sessionId: string,
  frame: BrowserLiveClientFrame,
  runAction: (
    input: BrowserActionRequest & { readonly actor?: 'agent' | 'user' | undefined },
  ) => Promise<BrowserActionResult>,
): Promise<{ readonly stateChanged: boolean }> {
  const row = requireSessionRow(ctx, sessionId);
  if (row.state === 'closed') {
    throw new AiloraError('ERR_CONFLICT', `Browser session "${sessionId}" is already closed`);
  }
  if (row.state !== 'user_takeover') {
    throw new AiloraError(
      'ERR_BROWSER_TAKEOVER_REQUIRED',
      'Switch to takeover mode before interacting with the remote browser',
    );
  }
  if (row.provider === 'extension-tab') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Direct live input is available for managed browser sessions only',
    );
  }
  const nowIso = new Date(ctx.nowMs()).toISOString();
  if (frame.type === 'nav') {
    if (frame.action === 'goto') {
      const raw = frame.url?.trim() ?? '';
      if (!raw) throw new AiloraError('ERR_VALIDATION', 'URL is required');
      const normalizedUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      await runAction({
        session_id: sessionId,
        action: 'navigate',
        url: normalizedUrl,
        actor: 'user',
      });
      return { stateChanged: true };
    }
    if (frame.action === 'back') {
      await runAction({ session_id: sessionId, action: 'back', actor: 'user' });
      return { stateChanged: true };
    }
    if (frame.action === 'forward' && typeof ctx.engine.goForward === 'function') {
      try {
        const snap = await ctx.engine.goForward(sessionId);
        const applied = applySnapshot(ctx, sessionId, snap, nowIso);
        emitUpdate(ctx, applied.row, 'forward', {}, nowIso);
        return { stateChanged: true };
      } catch (err) {
        if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
          const stopped = updateSessionRow(
            ctx,
            sessionId,
            { state: 'paused', pause_reason: 'rate_limited' },
            nowIso,
          );
          recordEvent(
            ctx,
            sessionId,
            'user',
            'forward',
            row.url,
            false,
            { hard_stop: true, reason: 'rate_limited' },
            nowIso,
          );
          emitUpdate(ctx, stopped, 'rate_limited', { hard_stop: true }, nowIso);
          return { stateChanged: true };
        }
        throw err;
      }
    }
    if (frame.action === 'reload' && typeof ctx.engine.reload === 'function') {
      try {
        const snap = await ctx.engine.reload(sessionId);
        const applied = applySnapshot(ctx, sessionId, snap, nowIso);
        emitUpdate(ctx, applied.row, 'reload', {}, nowIso);
        return { stateChanged: true };
      } catch (err) {
        if (err instanceof AiloraError && err.code === 'ERR_CONNECTOR_RATE_LIMITED') {
          const stopped = updateSessionRow(
            ctx,
            sessionId,
            { state: 'paused', pause_reason: 'rate_limited' },
            nowIso,
          );
          recordEvent(
            ctx,
            sessionId,
            'user',
            'reload',
            row.url,
            false,
            { hard_stop: true, reason: 'rate_limited' },
            nowIso,
          );
          emitUpdate(ctx, stopped, 'rate_limited', { hard_stop: true }, nowIso);
          return { stateChanged: true };
        }
        throw err;
      }
    }
    return { stateChanged: false };
  }
  if (frame.type === 'tab') {
    if (frame.action === 'switch' && frame.index !== undefined) {
      await runAction({
        session_id: sessionId,
        action: 'tabs',
        tab_action: 'switch',
        tab_index: frame.index,
        actor: 'user',
      });
      return { stateChanged: true };
    }
    if (frame.action === 'close' && frame.index !== undefined) {
      await runAction({
        session_id: sessionId,
        action: 'tabs',
        tab_action: 'close',
        tab_index: frame.index,
        actor: 'user',
      });
      return { stateChanged: true };
    }
    if (frame.action === 'new') {
      const raw = frame.url?.trim();
      const normalizedUrl = raw ? (/^https?:\/\//i.test(raw) ? raw : `https://${raw}`) : undefined;
      await runAction({
        session_id: sessionId,
        action: 'tabs',
        tab_action: 'new',
        ...(normalizedUrl ? { url: normalizedUrl } : {}),
        actor: 'user',
      });
      return { stateChanged: true };
    }
    return { stateChanged: false };
  }
  if (frame.type === 'ping' || frame.type === 'frame_ack') return { stateChanged: false };
  if (frame.type === 'resize') {
    if (typeof ctx.engine.resizeViewport === 'function') {
      await ctx.engine.resizeViewport(sessionId, frame.width, frame.height);
      return { stateChanged: true };
    }
    return { stateChanged: false };
  }
  await ctx.engine.dispatchLiveInput?.(sessionId, frame);
  return { stateChanged: false };
}

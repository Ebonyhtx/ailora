import { randomUUID } from 'node:crypto';
import {
  AiloraError,
  originFromUrl,
  type BrowserProvider,
  type BrowserRuntimeStatus,
  type BrowserSessionOpenInput,
  type BrowserSessionRecord,
} from '@ailora/protocol';
import { validateBrowserRequestUrl } from '../../capabilities/index.js';
import { performAction } from './actions.js';
import { listExtensionTabs } from './extension-bridge.js';
import { normalizeAllowedOrigin, rowToSession, siteFromUrl } from './helpers.js';
import {
  listSiteStates,
  loadSiteStorageStateForOrigin,
  touchSiteStateLastUsed,
} from './site-state.js';
import {
  emitUpdate,
  getSessionRow,
  listSessions,
  liveCardAllowedForRun,
  recordEvent,
  resolveBrowserUserContext,
  resolveEffectiveOriginChannel,
  updateSessionRow,
} from './store.js';
import { handleEngineLiveNavigation } from './takeover.js';
import type { BrowserManagerContext, BrowserSessionRow } from './types.js';

export async function openSession(
  ctx: BrowserManagerContext,
  input: BrowserSessionOpenInput,
): Promise<BrowserSessionRecord> {
  const policy = ctx.options.connectorPolicy.assertNotDenied('browser');
  if (ctx.options.browserEnabled === false) {
    throw new AiloraError(
      'ERR_SANDBOX_BROKER_UNAVAILABLE',
      'Managed browser is disabled (AILORA_BROWSER_ENABLED=false)',
    );
  }
  const provider: BrowserProvider =
    input.provider ?? ctx.options.defaultProvider ?? 'server-headless';
  const nowMs = ctx.nowMs();
  const nowIso = new Date(nowMs).toISOString();
  const tabId = input.tabId ?? null;
  const runIdOrNull = input.runId?.trim() ? input.runId.trim() : null;
  const effectiveOriginChannel = resolveEffectiveOriginChannel(
    ctx,
    input.originChannel,
    runIdOrNull ?? undefined,
  );
  let origin = '';
  let extensionTokenId: string | undefined;
  if (provider === 'extension-tab') {
    if (effectiveOriginChannel === 'inbound_email') {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Inbound email runs cannot operate granted local Chrome extension tabs',
        {
          details: {
            reason_code: 'inbound_email_extension_tab_disabled',
            agent_feedback:
              'Local Chrome extension tabs are disabled on inbound-email runs. Use a clean isolated managed browser session instead, or stop honestly if local login is required.',
            user_summary: '来自邮件的任务不能操作本地已授权的 Chrome 标签页。',
          },
        },
      );
    }
    if (!tabId) {
      throw new AiloraError('ERR_VALIDATION', 'extension-tab sessions require a granted tab_id');
    }
    // ADR-0112 (B6): bind extension-tab sessions by (token_id, tab_id) when tokenId is supplied,
    // and prefer connected grants so identical numeric tab IDs across browsers never collide.
    const connectedGrants = ctx.bridge.listConnectedGrants();
    const grant =
      (input.tokenId
        ? connectedGrants.find((g) => g.token_id === input.tokenId && g.tab_id === tabId)
        : connectedGrants.find((g) => g.connected && g.tab_id === tabId)) ??
      (input.tokenId
        ? ctx.bridge.listActiveGrants(input.tokenId).find((g) => g.tab_id === tabId)
        : ctx.bridge.listActiveGrants().find((g) => g.tab_id === tabId));
    if (!grant) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        `Tab "${tabId}" has not been granted by the browser extension`,
      );
    }
    origin = grant.origin;
    extensionTokenId = grant.token_id;
    // ADR-0109: reuse an existing open agent session for the same (run_id, extension-tab, tab_id)
    // instead of spawning duplicate browser_sessions rows on repeated worker tool calls.
    if (runIdOrNull && input.actor !== 'user') {
      const existingRows = ctx.options.db
        .prepare(
          `SELECT * FROM browser_sessions
           WHERE run_id = ? AND provider = 'extension-tab' AND tab_id = ? AND state != 'closed'
           ORDER BY updated_at DESC`,
        )
        .all(runIdOrNull, tabId) as unknown as BrowserSessionRow[];
      const existing = existingRows.find((candidate) => {
        const boundToken = ctx.sessionBridgeTokens.get(candidate.id);
        return !boundToken || boundToken === extensionTokenId;
      });
      if (existing) {
        if (extensionTokenId && !ctx.sessionBridgeTokens.has(existing.id)) {
          ctx.sessionBridgeTokens.set(existing.id, extensionTokenId);
        }
        if (input.url) {
          const navResult = await performAction(ctx, {
            session_id: existing.id,
            action: 'navigate',
            url: input.url,
            caller_run_id: runIdOrNull,
            ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
            ...(input.routineId ? { routine_id: input.routineId } : {}),
            ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
            ...(input.actor ? { actor: input.actor } : {}),
          });
          return navResult.session;
        }
        return rowToSession(existing);
      }
    }
  }
  const standaloneUserSession = input.actor === 'user' && !input.runId;
  const allowedDomains = (input.allowedDomains ?? [])
    .map((entry) => normalizeAllowedOrigin(entry))
    .filter((entry): entry is string => entry !== null);
  if (
    provider !== 'extension-tab' &&
    !standaloneUserSession &&
    allowedDomains.length === 0 &&
    input.url
  ) {
    const initialOrigin = originFromUrl(input.url);
    if (initialOrigin) allowedDomains.push(initialOrigin);
  }
  if (provider === 'extension-tab' && origin) {
    const normalizedOrigin = normalizeAllowedOrigin(origin);
    if (normalizedOrigin && !allowedDomains.includes(normalizedOrigin)) {
      allowedDomains.push(normalizedOrigin);
    }
  }
  const sessionId = `brs_${randomUUID().slice(0, 12)}`;
  const leaseOwner = `browser:${sessionId}`;
  const initialControlActor: 'agent' | 'user' = standaloneUserSession ? 'user' : 'agent';
  ctx.options.db
    .prepare(
      `INSERT INTO browser_sessions (
         id, run_id, thread_id, provider, state, pause_reason, url, title, site,
         allowed_domains_json, profile_key, control_actor, tab_id, lease_owner, card_id, card_message_id,
         last_screenshot_path, last_snapshot_json, last_action_json,
         created_at, last_activity_at, ended_at, end_reason, updated_at
       ) VALUES (?, ?, ?, ?, 'starting', NULL, 'about:blank', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, '{}', '{}', ?, ?, NULL, NULL, ?)`,
    )
    .run(
      sessionId,
      runIdOrNull,
      input.threadId ?? null,
      provider,
      provider === 'extension-tab' ? origin : '',
      provider === 'extension-tab' ? siteFromUrl(origin) : '',
      JSON.stringify(allowedDomains),
      input.profileKey ?? null,
      initialControlActor,
      tabId,
      leaseOwner,
      nowIso,
      nowIso,
      nowIso,
    );
  if (extensionTokenId) {
    ctx.sessionBridgeTokens.set(sessionId, extensionTokenId);
  }
  recordEvent(
    ctx,
    sessionId,
    standaloneUserSession ? 'user' : 'system',
    'open',
    null,
    true,
    { provider },
    nowIso,
  );

  const useLocalDriver = !ctx.options.cdpUrl?.trim() && ctx.engine.supportsLocalLaunch === true;
  let restoredSiteStateId: string | undefined;
  try {
    if (provider !== 'extension-tab') {
      if (!useLocalDriver && ctx.options.sandboxClient) {
        await ctx.options.sandboxClient.acquireBrowser(leaseOwner);
      }
      // ADR-0065 / ADR-0104: inject Vault-encrypted site login state when available,
      // NEVER for untrusted inbound_email tainted runs.
      const seedOrigin =
        (input.url ? originFromUrl(input.url) : null) ??
        (input.profileKey ? normalizeAllowedOrigin(input.profileKey) : null);
      const loadedState =
        seedOrigin && effectiveOriginChannel !== 'inbound_email'
          ? loadSiteStorageStateForOrigin(ctx, seedOrigin, nowMs)
          : undefined;
      restoredSiteStateId = loadedState?.id;
      if (restoredSiteStateId) {
        ctx.authenticatedSessions.add(sessionId);
      }
      const restoredStorageState = loadedState?.state;
      const browserUserContext = resolveBrowserUserContext(ctx);
      await ctx.engine.open({
        sessionId,
        runId: runIdOrNull ?? `user_${sessionId}`,
        dataDir: ctx.options.dataDir,
        cdpUrl: ctx.options.cdpUrl ?? '',
        ...(ctx.options.cdpToken ? { cdpToken: ctx.options.cdpToken } : {}),
        ...(input.profileKey ? { profileKey: input.profileKey } : {}),
        ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
        ...(restoredStorageState ? { storageState: restoredStorageState } : {}),
        ...(browserUserContext.locale ? { locale: browserUserContext.locale } : {}),
        ...(browserUserContext.timezoneId ? { timezoneId: browserUserContext.timezoneId } : {}),
        validateRequestUrl: ctx.options.validateRequestUrl ?? validateBrowserRequestUrl,
        initialGuardMode: standaloneUserSession ? 'unguarded' : 'guarded',
        onNavigation: (info) => {
          handleEngineLiveNavigation(ctx, sessionId, info.url, info.title);
        },
        onDownload: (download) => {
          const dlIso = new Date(ctx.nowMs()).toISOString();
          recordEvent(
            ctx,
            sessionId,
            standaloneUserSession ? 'user' : 'agent',
            'download',
            getSessionRow(ctx, sessionId)?.url ?? null,
            true,
            { ...download },
            dlIso,
          );
        },
      });
      if (standaloneUserSession) {
        await ctx.engine.setGuardMode?.(sessionId, 'unguarded');
      }
    }
    let row = updateSessionRow(
      ctx,
      sessionId,
      {
        state: standaloneUserSession ? 'user_takeover' : 'agent_control',
        control_actor: initialControlActor,
        ...(provider === 'extension-tab'
          ? { url: origin, title: origin, site: siteFromUrl(origin) }
          : {}),
      },
      nowIso,
    );
    if (
      provider !== 'extension-tab' &&
      input.threadId &&
      runIdOrNull &&
      ctx.options.liveCards &&
      liveCardAllowedForRun(ctx, runIdOrNull)
    ) {
      const created = ctx.options.liveCards.create({
        session: rowToSession(row),
        threadId: input.threadId,
      });
      row = updateSessionRow(
        ctx,
        sessionId,
        { card_id: created.cardId, card_message_id: created.messageId },
        nowIso,
      );
    }
    const session = emitUpdate(ctx, row, 'open', { provider, policy }, nowIso);
    if (input.url) {
      const navResult = await performAction(ctx, {
        session_id: sessionId,
        action: 'navigate',
        url: input.url,
        ...(runIdOrNull ? { caller_run_id: runIdOrNull } : {}),
        ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
        ...(input.routineId ? { routine_id: input.routineId } : {}),
        ...(input.permissionMode ? { permission_mode: input.permissionMode } : {}),
        ...(input.actor ? { actor: input.actor } : {}),
      });
      if (restoredSiteStateId && navResult.ok) {
        touchSiteStateLastUsed(ctx, restoredSiteStateId, nowIso);
      }
      return navResult.session;
    }
    if (restoredSiteStateId) {
      touchSiteStateLastUsed(ctx, restoredSiteStateId, nowIso);
    }
    return session;
  } catch (err) {
    const failIso = new Date(ctx.nowMs()).toISOString();
    const reason = err instanceof Error ? err.message.slice(0, 240) : 'open failed';
    updateSessionRow(
      ctx,
      sessionId,
      {
        state: 'closed',
        lease_owner: null,
        ended_at: failIso,
        end_reason: 'open_failed',
        last_action_json: JSON.stringify({ error: reason }),
      },
      failIso,
    );
    recordEvent(ctx, sessionId, 'system', 'open_failed', null, false, { error: reason }, failIso);
    ctx.authenticatedSessions.delete(sessionId);
    if (provider !== 'extension-tab') {
      await ctx.engine.close(sessionId).catch(() => undefined);
      if (!useLocalDriver && ctx.options.sandboxClient) {
        await ctx.options.sandboxClient.releaseBrowser(leaseOwner).catch(() => undefined);
      }
    }
    throw err;
  }
}

/**
 * Returns a secret-free live capability snapshot of the browser runtime for main-turn
 * and worker prompt discovery (no cookies, tokens, or vault handles are ever exposed).
 */
export function getRuntimeStatus(
  ctx: BrowserManagerContext,
  nowMs = ctx.nowMs(),
): BrowserRuntimeStatus {
  const policyMode = ctx.options.connectorPolicy.get('browser');
  const cdpUrl = ctx.options.cdpUrl?.trim() ?? '';
  const localAvailable =
    ctx.engine.supportsLocalLaunch === true && (ctx.engine.isLocalBrowserAvailable?.() ?? true);
  const managedMode: BrowserRuntimeStatus['managed_mode'] =
    ctx.options.browserEnabled === false
      ? 'disabled'
      : cdpUrl
        ? 'remote_cdp'
        : localAvailable
          ? 'local_native'
          : 'unconfigured';
  const managedAvailable = managedMode === 'local_native' || managedMode === 'remote_cdp';
  const canRestoreSiteLogins =
    managedAvailable &&
    Boolean(ctx.options.loadBrowserSiteSecret) &&
    (ctx.options.canLoadBrowserSiteSecrets?.() ?? true);
  let savedLoginOrigins: string[] = [];
  if (canRestoreSiteLogins) {
    try {
      savedLoginOrigins = listSiteStates(ctx, nowMs)
        .map((item) => item.origin)
        .slice(0, 16);
    } catch {
      savedLoginOrigins = [];
    }
  }
  const grantedExtensionTabs = listExtensionTabs(ctx)
    .filter((tab) => tab.connected)
    .slice(0, 12)
    .map((tab) => ({
      tab_id: tab.tab_id,
      origin: tab.origin,
      title: tab.title,
    }));
  let activeSessions: BrowserRuntimeStatus['active_sessions'] = [];
  try {
    activeSessions = listSessions(ctx, true)
      .slice(0, 64)
      .map((session) => ({
        id: session.id,
        run_id: session.run_id,
        state: session.state,
        site: session.site,
        provider: session.provider,
      }));
  } catch {
    activeSessions = [];
  }
  return {
    managed_available: managedAvailable,
    managed_mode: managedMode,
    policy_mode: policyMode,
    saved_login_origins: savedLoginOrigins,
    granted_extension_tabs: grantedExtensionTabs,
    active_sessions: activeSessions,
  };
}

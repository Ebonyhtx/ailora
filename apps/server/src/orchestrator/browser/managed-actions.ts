import {
  AiloraError,
  originFromUrl,
  type BrowserActionRequest,
  type BrowserActionResult,
  type BrowserSnapshot,
  type BrowserStructuredEffect,
} from '@ailora/protocol';
import type { BrowserTargetSpec } from '../../capabilities/index.js';
import { buildSiteBrowserAuthorizationRequest, requireAuthorizer } from './approvals.js';
import { parseSnapshot } from './helpers.js';
import {
  applySnapshot,
  assertUrlAllowed,
  emitUpdate,
  recordEvent,
  redactSessionSnapshot,
  requireSessionRow,
  saveScreenshot,
  updateSessionRow,
} from './store.js';
import type { BrowserManagerContext, BrowserSessionRow } from './types.js';

export async function performManagedAction(
  ctx: BrowserManagerContext,
  session: BrowserSessionRow,
  input: BrowserActionRequest,
  nowIso: string,
  options?: {
    readonly allowedEffects?: readonly BrowserStructuredEffect[] | undefined;
    readonly unguarded?: boolean | undefined;
    readonly actor?: 'agent' | 'user' | undefined;
    readonly originChannel?: string | undefined;
  },
): Promise<{
  result: BrowserActionResult;
  pauseReason?: string | null;
  effects?: readonly BrowserStructuredEffect[];
  blocked?: boolean;
}> {
  const sessionId = session.id;
  const actor = options?.actor ?? 'agent';
  let snapshot: BrowserSnapshot | null = null;
  let extra: Partial<BrowserActionResult> = {};
  let effects: readonly BrowserStructuredEffect[] | undefined;
  let blocked = false;
  const guardOpts = options?.unguarded
    ? { unguarded: true }
    : options?.allowedEffects
      ? { allowed_effects: options.allowedEffects }
      : undefined;
  const targetSpec: BrowserTargetSpec | undefined =
    input.ref || input.selector
      ? {
          ...(input.ref ? { ref: input.ref } : {}),
          ...(input.selector ? { selector: input.selector } : {}),
        }
      : undefined;
  switch (input.action) {
    case 'navigate': {
      if (!input.url) throw new AiloraError('ERR_VALIDATION', 'navigate requires url');
      const safeUrl = await assertUrlAllowed(ctx, session, input.url, actor);
      try {
        const nav = await ctx.engine.navigate(sessionId, safeUrl);
        if (nav.url && nav.url !== 'about:blank') {
          await assertUrlAllowed(ctx, session, nav.url, actor);
        }
        snapshot = nav.snapshot;
        extra = { url: nav.url, title: nav.title };
      } catch (err) {
        if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
          const blockedRow = updateSessionRow(
            ctx,
            sessionId,
            { state: 'paused', pause_reason: 'navigation_blocked' },
            nowIso,
          );
          recordEvent(
            ctx,
            sessionId,
            actor,
            'navigate',
            safeUrl,
            false,
            { blocked: true, error: err.message },
            nowIso,
          );
          const updated = emitUpdate(
            ctx,
            blockedRow,
            'navigation_blocked',
            { pause_reason: 'navigation_blocked' },
            nowIso,
          );
          return {
            result: {
              ok: false,
              session: updated,
              needs_takeover: true,
              reason: 'navigation_blocked',
              error: err.message,
            },
            pauseReason: 'navigation_blocked',
          };
        }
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
            actor,
            'navigate',
            safeUrl,
            false,
            { hard_stop: true, reason: 'rate_limited' },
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
            pauseReason: 'rate_limited',
          };
        }
        throw err;
      }
      break;
    }
    case 'snapshot':
      snapshot = await ctx.engine.snapshot(sessionId);
      break;
    case 'click': {
      if (!targetSpec) {
        throw new AiloraError('ERR_VALIDATION', 'click requires ref or selector');
      }
      const clickArg = input.ref ? targetSpec : input.selector!;
      snapshot = await ctx.engine.click(sessionId, clickArg, guardOpts);
      const report = ctx.engine.consumeActionEffects?.(sessionId);
      effects = report?.effects ?? ['unknown'];
      blocked = report ? report.blocked : true;
      break;
    }
    case 'type': {
      const typeTarget = input.ref ? targetSpec : input.selector;
      snapshot = await ctx.engine.type(sessionId, input.text ?? '', typeTarget, {
        ...guardOpts,
        ...(input.submit !== undefined ? { submit: input.submit } : {}),
      });
      const report = ctx.engine.consumeActionEffects?.(sessionId);
      effects = report?.effects ?? ['unknown'];
      blocked = report ? report.blocked : true;
      break;
    }
    case 'press_key': {
      if (!input.key) throw new AiloraError('ERR_VALIDATION', 'press_key requires key');
      if (typeof ctx.engine.pressKey !== 'function') {
        throw new AiloraError('ERR_VALIDATION', 'press_key is not supported by this engine');
      }
      snapshot = await ctx.engine.pressKey(sessionId, input.key, guardOpts);
      const report = ctx.engine.consumeActionEffects?.(sessionId);
      effects = report?.effects ?? ['unknown'];
      blocked = report ? report.blocked : true;
      break;
    }
    case 'select_option': {
      if (!targetSpec || input.value === undefined) {
        throw new AiloraError('ERR_VALIDATION', 'select_option requires ref/selector and value');
      }
      if (typeof ctx.engine.selectOption !== 'function') {
        throw new AiloraError('ERR_VALIDATION', 'select_option is not supported by this engine');
      }
      snapshot = await ctx.engine.selectOption(sessionId, targetSpec, input.value, guardOpts);
      const report = ctx.engine.consumeActionEffects?.(sessionId);
      effects = report?.effects ?? ['unknown'];
      blocked = report ? report.blocked : true;
      break;
    }
    case 'hover': {
      if (!targetSpec) throw new AiloraError('ERR_VALIDATION', 'hover requires ref or selector');
      if (typeof ctx.engine.hover !== 'function') {
        throw new AiloraError('ERR_VALIDATION', 'hover is not supported by this engine');
      }
      snapshot = await ctx.engine.hover(sessionId, targetSpec);
      break;
    }
    case 'scroll':
      snapshot = await ctx.engine.scroll(sessionId, input.direction ?? 'down');
      break;
    case 'back': {
      if (typeof ctx.engine.goBack !== 'function') {
        throw new AiloraError('ERR_VALIDATION', 'back is not supported by this engine');
      }
      try {
        snapshot = await ctx.engine.goBack(sessionId);
      } catch (err) {
        if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
          const blockedRow = updateSessionRow(
            ctx,
            sessionId,
            { state: 'paused', pause_reason: 'navigation_blocked' },
            nowIso,
          );
          recordEvent(
            ctx,
            sessionId,
            actor,
            'back',
            session.url,
            false,
            { blocked: true, error: err.message },
            nowIso,
          );
          const updated = emitUpdate(
            ctx,
            blockedRow,
            'navigation_blocked',
            { pause_reason: 'navigation_blocked' },
            nowIso,
          );
          return {
            result: {
              ok: false,
              session: updated,
              needs_takeover: true,
              reason: 'navigation_blocked',
              error: err.message,
            },
            pauseReason: 'navigation_blocked',
          };
        }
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
            actor,
            'back',
            session.url,
            false,
            { hard_stop: true, reason: 'rate_limited' },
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
            pauseReason: 'rate_limited',
          };
        }
        throw err;
      }
      if (actor === 'agent' && snapshot.url && snapshot.url !== 'about:blank') {
        try {
          await assertUrlAllowed(ctx, session, snapshot.url, actor);
          const destOrigin = originFromUrl(snapshot.url);
          if (destOrigin) {
            const backAuthReq = buildSiteBrowserAuthorizationRequest(ctx, {
              session,
              request: input,
              useCase: 'browser_navigate',
              origin: destOrigin,
              effects: ['read_only'],
              impactSummary: `查看 ${destOrigin.replace(/^https?:\/\//, '')} 的页面`,
              ...(options?.originChannel ? { originChannel: options.originChannel } : {}),
            });
            if (backAuthReq) {
              await requireAuthorizer(ctx).authorize(backAuthReq);
            }
          }
        } catch (destErr) {
          await ctx.engine.goForward?.(sessionId).catch(() => undefined);
          throw destErr;
        }
      }
      break;
    }
    case 'wait': {
      const waitMs = input.wait_ms ?? 1000;
      if (typeof ctx.engine.wait === 'function') {
        snapshot = await ctx.engine.wait(sessionId, waitMs);
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(waitMs, 10_000)));
        snapshot = await ctx.engine.snapshot(sessionId);
      }
      break;
    }
    case 'tabs': {
      const tabAction = input.tab_action ?? 'list';
      if (tabAction === 'list') {
        snapshot = await ctx.engine.snapshot(sessionId);
      } else if (tabAction === 'switch') {
        if (input.tab_index === undefined) {
          throw new AiloraError('ERR_VALIDATION', 'tabs(switch) requires tab_index');
        }
        if (typeof ctx.engine.switchTab !== 'function') {
          throw new AiloraError('ERR_VALIDATION', 'Multi-tab switching is not supported');
        }
        snapshot = await ctx.engine.switchTab(sessionId, input.tab_index);
      } else if (tabAction === 'close') {
        if (input.tab_index === undefined) {
          throw new AiloraError('ERR_VALIDATION', 'tabs(close) requires tab_index');
        }
        if (typeof ctx.engine.closeTab !== 'function') {
          throw new AiloraError('ERR_VALIDATION', 'Multi-tab closing is not supported');
        }
        snapshot = await ctx.engine.closeTab(sessionId, input.tab_index);
      } else if (tabAction === 'new') {
        if (typeof ctx.engine.openTab !== 'function') {
          throw new AiloraError('ERR_VALIDATION', 'Opening new tabs is not supported');
        }
        const safeUrl = input.url
          ? await assertUrlAllowed(ctx, session, input.url, actor)
          : undefined;
        try {
          snapshot = await ctx.engine.openTab(sessionId, safeUrl);
          if (snapshot.url && snapshot.url !== 'about:blank') {
            await assertUrlAllowed(ctx, session, snapshot.url, actor);
          }
        } catch (err) {
          if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
            // Close the offending redirected tab if another tab remains open so subsequent
            // snapshots cannot read the unallowed origin.
            if (
              typeof ctx.engine.listTabs === 'function' &&
              typeof ctx.engine.closeTab === 'function'
            ) {
              const openTabs = await ctx.engine.listTabs(sessionId).catch(() => []);
              const activeIdx = openTabs.findIndex((t) => t.active);
              if (openTabs.length > 1 && activeIdx >= 0) {
                await ctx.engine.closeTab(sessionId, activeIdx).catch(() => undefined);
              }
            }
            const blockedRow = updateSessionRow(
              ctx,
              sessionId,
              { state: 'paused', pause_reason: 'navigation_blocked' },
              nowIso,
            );
            recordEvent(
              ctx,
              sessionId,
              actor,
              'tabs',
              safeUrl ?? session.url,
              false,
              { blocked: true, error: err.message },
              nowIso,
            );
            const updated = emitUpdate(
              ctx,
              blockedRow,
              'navigation_blocked',
              { pause_reason: 'navigation_blocked' },
              nowIso,
            );
            return {
              result: {
                ok: false,
                session: updated,
                needs_takeover: true,
                reason: 'navigation_blocked',
                error: err.message,
              },
              pauseReason: 'navigation_blocked',
            };
          }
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
              actor,
              'tabs',
              safeUrl ?? session.url,
              false,
              { hard_stop: true, reason: 'rate_limited' },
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
              pauseReason: 'rate_limited',
            };
          }
          throw err;
        }
      } else {
        throw new AiloraError('ERR_VALIDATION', `Unsupported tab_action "${tabAction}"`);
      }
      break;
    }
    case 'screenshot': {
      const shot = await ctx.engine.screenshot(sessionId);
      const relPath = saveScreenshot(ctx, session, shot.data, nowIso);
      const current = requireSessionRow(ctx, sessionId);
      const updated = emitUpdate(ctx, current, 'screenshot', { screenshot_path: relPath }, nowIso);
      return {
        result: {
          ok: true,
          session: updated,
          screenshot_path: relPath,
          screenshot_b64: shot.data.toString('base64'),
        },
      };
    }
    default:
      throw new AiloraError('ERR_VALIDATION', `Unsupported browser action "${input.action}"`);
  }

  const applied = applySnapshot(ctx, sessionId, snapshot, nowIso);
  const safeSnapshot =
    parseSnapshot(applied.row.last_snapshot_json) ??
    redactSessionSnapshot(ctx, sessionId, snapshot);
  const updated = emitUpdate(
    ctx,
    applied.row,
    input.action,
    {
      ...(extra.url ? { url: safeSnapshot.url } : {}),
      ...(applied.pausedReason ? { pause_reason: applied.pausedReason } : {}),
    },
    nowIso,
  );
  return {
    result: {
      ok: true,
      session: updated,
      url: safeSnapshot.url,
      title: safeSnapshot.title,
      text: safeSnapshot.text,
      ...(safeSnapshot.aria_snapshot ? { aria_snapshot: safeSnapshot.aria_snapshot } : {}),
      ...(safeSnapshot.tabs ? { tabs: safeSnapshot.tabs } : {}),
      ...(applied.pausedReason ? { needs_takeover: true, reason: applied.pausedReason } : {}),
    },
    pauseReason: applied.pausedReason,
    ...(effects ? { effects } : {}),
    ...(blocked ? { blocked: true } : {}),
  };
}

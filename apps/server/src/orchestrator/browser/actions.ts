import {
  AiloraError,
  BrowserActionRequestSchema,
  normalizeOrigin,
  originFromUrl,
  type BrowserActionRequest,
  type BrowserActionResult,
} from '@ailora/protocol';
import type { AuthorizedActionRequest, AuthorizedActionSource } from '../../approval/index.js';
import {
  buildSiteBrowserAuthorizationRequest,
  finalizeDeferredSiteAuthorization,
  requireAuthorizer,
  verifyPaymentApproval,
} from './approvals.js';
import { preflightExtensionSnapshot, runExtensionAction } from './extension-bridge.js';
import {
  currentSiteOrigin,
  describeSiteImpact,
  originMatchesAllowedDomains,
  parseSnapshot,
  parseStringArray,
  siteFromUrl,
} from './helpers.js';
import { performManagedAction } from './managed-actions.js';
import {
  assertUrlAllowed,
  emitUpdate,
  isOriginGrantedInExtensionGroup,
  recordActionResult,
  recordEvent,
  requireSessionRow,
  resolveEffectiveOriginChannel,
  updateSessionRow,
  validatePublicUrlWithoutDomainCheck,
} from './store.js';
import { handleHandbackAction, handleTakeoverAction } from './takeover.js';
import { closeSession } from './teardown.js';
import {
  SITE_ATTEMPT_EFFECTS,
  SITE_GRANT_INTERACTION_EFFECTS,
  type BrowserManagerContext,
  type BrowserSessionRow,
} from './types.js';

/**
 * ADR-0112 (S3, BLOCK-4): Non-red-line companion interactions inside the `Ailora` Tab
 * Group run via Step 4 (`extension_tab_companion`) with host-guarded DOM effect inspection.
 * Password/card/OTP fields pause immediately for human takeover; structural delete,
 * external-send, or POST form-submit effects block BEFORE dispatch and require fresh
 * out-of-band confirmation before retrying with `allow_red_line: true`.
 */
async function runAgentExtensionDomInteraction(
  ctx: BrowserManagerContext,
  row: BrowserSessionRow,
  input: BrowserActionRequest,
  effectOrigin: string,
  action: 'click' | 'type',
  useCase: 'browser_click' | 'browser_type',
  effectiveOriginChannel: string | undefined,
  nowIso: string,
): Promise<BrowserActionResult> {
  // When `input.approval_id` is supplied (resumed after red-line approval), run a read-only
  // preflight inspection FIRST so `observedRequest` validates & consumes `input.approval_id`
  // strictly against the live observed `redLineUseCase` (`browser_delete` / `browser_send` /
  // `browser_click` / `browser_type`) and `redLineRisk`, preventing both `ERR_APPROVAL_MISMATCH`
  // on approved red-line resumes and approval-downgrade attacks.
  let extensionRequest: AuthorizedActionRequest | undefined;
  let extensionAuthorization: AuthorizedActionSource | null = null;
  let execution: Awaited<ReturnType<typeof runExtensionAction>>;
  const suppliedApproval = input.approval_id
    ? ctx.options.approvalGate.getById(input.approval_id)
    : undefined;
  const suppliedRedLineUseCase: 'browser_delete' | 'browser_send' | null =
    suppliedApproval?.use_case === 'browser_delete'
      ? 'browser_delete'
      : suppliedApproval?.use_case === 'browser_send'
        ? 'browser_send'
        : null;
  if (suppliedApproval && suppliedRedLineUseCase) {
    const preCheckRequest = buildSiteBrowserAuthorizationRequest(ctx, {
      session: row,
      request: input,
      useCase: suppliedRedLineUseCase,
      origin: effectOrigin,
      effects: [suppliedRedLineUseCase === 'browser_delete' ? 'delete' : 'external_send'],
      action,
      riskTier: 'high',
      impactSummary: suppliedApproval.impact_summary,
      preferActiveApproval: true,
      deferConsumption: true,
      ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
    });
    if (!preCheckRequest) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Browser interaction origin could not be determined safely',
      );
    }
    // Fail closed before touching Chrome if the supplied red-line approval is invalid/consumed.
    await requireAuthorizer(ctx).authorize(preCheckRequest);
    execution = await runExtensionAction(ctx, row, input, nowIso, {
      allowRedLine: false,
      preflightOnly: true,
    });
    if (!execution.blocked) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Extension did not complete required red-line preflight inspection',
      );
    }
  } else {
    extensionRequest = buildSiteBrowserAuthorizationRequest(ctx, {
      session: row,
      request: input,
      useCase,
      origin: effectOrigin,
      effects: ['read_only'],
      action,
      impactSummary: describeSiteImpact(effectOrigin, action, ['read_only']),
      deferConsumption: true,
      ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
    });
    if (!extensionRequest) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Browser interaction origin could not be determined safely',
      );
    }
    extensionAuthorization = await requireAuthorizer(ctx).authorize(extensionRequest);
    execution = await runExtensionAction(ctx, row, input, nowIso, {
      allowRedLine: false,
    });
  }
  if (execution.blocked) {
    const observed = execution.effects ?? ['unknown'];
    if (observed.includes('password_field')) {
      const paused = updateSessionRow(
        ctx,
        row.id,
        { state: 'paused', pause_reason: 'login' },
        nowIso,
      );
      recordEvent(
        ctx,
        row.id,
        'agent',
        input.action,
        row.url,
        false,
        { blocked: true, reason: 'password_field' },
        nowIso,
      );
      const updated = emitUpdate(ctx, paused, input.action, { pause_reason: 'login' }, nowIso);
      return {
        ok: false,
        session: updated,
        needs_takeover: true,
        reason: 'password_field',
        error: 'Password or sensitive credential fields must be entered by the user directly',
      };
    }
    const redLineUseCase: 'browser_delete' | 'browser_send' | 'browser_click' | 'browser_type' =
      observed.includes('delete')
        ? 'browser_delete'
        : observed.includes('external_send')
          ? 'browser_send'
          : useCase;
    const redLineRisk: 'high' | 'medium' =
      redLineUseCase === 'browser_delete' || redLineUseCase === 'browser_send' ? 'high' : 'medium';
    const redLineSummary =
      redLineUseCase === 'browser_delete'
        ? `在 ${effectOrigin.replace(/^https?:\/\//, '')} 执行删除操作，需要你本次确认`
        : redLineUseCase === 'browser_send'
          ? `在 ${effectOrigin.replace(/^https?:\/\//, '')} 对外发送信息，需要你本次确认`
          : describeSiteImpact(effectOrigin, action, observed);
    const observedRequest = buildSiteBrowserAuthorizationRequest(ctx, {
      session: row,
      request: input,
      useCase: redLineUseCase,
      origin: effectOrigin,
      effects: observed,
      action,
      riskTier: redLineRisk,
      impactSummary: redLineSummary,
      preferActiveApproval: true,
      deferConsumption: true,
      ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
    });
    if (!observedRequest) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Browser interaction origin could not be determined safely',
      );
    }
    const retryAuth = await requireAuthorizer(ctx).authorize(observedRequest);
    const retry = await runExtensionAction(ctx, row, input, nowIso, { allowRedLine: true });
    if (retry.blocked) {
      if (retry.effects?.includes('password_field')) {
        const paused = updateSessionRow(
          ctx,
          row.id,
          { state: 'paused', pause_reason: 'login' },
          nowIso,
        );
        const updated = emitUpdate(ctx, paused, input.action, { pause_reason: 'login' }, nowIso);
        return {
          ok: false,
          session: updated,
          needs_takeover: true,
          reason: 'password_field',
          error: 'Password or sensitive credential fields must be entered by the user directly',
        };
      }
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Browser extension action was blocked by the red-line host guard',
      );
    }
    if (retry.result.ok) {
      finalizeDeferredSiteAuthorization(ctx, retryAuth, observedRequest, row);
    }
    return retry.result;
  }
  if (execution.result.ok && extensionAuthorization && extensionRequest) {
    finalizeDeferredSiteAuthorization(ctx, extensionAuthorization, extensionRequest, row);
  }
  return execution.result;
}

async function runAgentManagedDomInteraction(
  ctx: BrowserManagerContext,
  row: BrowserSessionRow,
  input: BrowserActionRequest,
  effectOrigin: string,
  action: 'click' | 'type',
  useCase: 'browser_click' | 'browser_type',
  effectiveOriginChannel: string | undefined,
  nowIso: string,
): Promise<BrowserActionResult> {
  // Interaction capabilities are authorized BEFORE any click/type is dispatched. A
  // fresh once approval or an explicit task/run/routine site grant with
  // allow_external_change covers non-payment interaction effects. Payment-capable
  // effects (form submits / unsafe HTTP methods) never match a site grant: the host
  // guard blocks them under a grant, reports the observed effect, and the flow below
  // escalates to a fresh once confirmation. Read-only site grants cover
  // navigation/snapshot/scroll/screenshot, not arbitrary DOM actions.
  const requestedEffects = SITE_GRANT_INTERACTION_EFFECTS;
  const interactionAuthorizationInput = {
    session: row,
    request: input,
    useCase,
    origin: effectOrigin,
    action,
    preferActiveApproval: true,
    deferConsumption: true,
    ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
  };
  const authorizationRequest = buildSiteBrowserAuthorizationRequest(ctx, {
    ...interactionAuthorizationInput,
    effects: requestedEffects,
    impactSummary: describeSiteImpact(effectOrigin, action, SITE_ATTEMPT_EFFECTS),
  });
  if (!authorizationRequest) {
    throw new AiloraError(
      'ERR_POLICY_DENIED',
      'Browser interaction origin could not be determined safely',
    );
  }
  // Defer grant/approval consumption until the guarded action actually succeeds. A
  // blocked payment-capable attempt must never burn a reusable scope or a once approval.
  const authorization = await requireAuthorizer(ctx).authorize(authorizationRequest);
  const allowAllObserved = authorization.mode === 'approval';
  const execution = await performManagedAction(ctx, row, input, nowIso, {
    allowedEffects: allowAllObserved ? ['unknown'] : requestedEffects,
  });
  if (execution.blocked) {
    const observed = execution.effects ?? ['unknown'];
    // An unexpected/unknown effect (including popups and WebSockets) was blocked at the
    // host boundary. Never report the blocked attempt as success; authorize the observed
    // capability (normally a fresh once confirmation) before any retry.
    const observedRequest = buildSiteBrowserAuthorizationRequest(ctx, {
      ...interactionAuthorizationInput,
      effects: observed,
      impactSummary: describeSiteImpact(effectOrigin, action, observed),
    });
    if (!observedRequest) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Browser interaction origin could not be determined safely',
      );
    }
    const retryAuthorization = await requireAuthorizer(ctx).authorize(observedRequest);
    const retry = await performManagedAction(ctx, row, input, nowIso, {
      allowedEffects: observed,
    });
    if (retry.blocked) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Browser action was blocked by the structured-effect host guard',
        {
          details: {
            reason_code: 'browser_action_blocked',
            agent_feedback:
              'The browser action was blocked by the capabilities host guard because it produced an unexpected or unauthorized effect. Do not retry the same action; report it back to the user.',
            user_summary: '浏览器操作触发了未获授权的外部效果，已经拦下。',
          },
        },
      );
    }
    finalizeDeferredSiteAuthorization(ctx, retryAuthorization, observedRequest, row);
    recordActionResult(ctx, row.id, 'agent', input.action, retry.result, nowIso);
    return retry.result;
  }
  finalizeDeferredSiteAuthorization(ctx, authorization, authorizationRequest, row);
  recordActionResult(ctx, row.id, 'agent', input.action, execution.result, nowIso);
  return execution.result;
}

export async function performAction(
  ctx: BrowserManagerContext,
  rawInput: BrowserActionRequest & {
    readonly actor?: 'agent' | 'user' | undefined;
    readonly caller_run_id?: string | undefined;
    readonly origin_channel?: string | undefined;
  },
): Promise<BrowserActionResult> {
  const {
    actor: rawActor,
    caller_run_id: callerRunId,
    origin_channel: originChannel,
    ...actionInput
  } = rawInput;
  const parsed = BrowserActionRequestSchema.safeParse(actionInput);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid browser action payload', {
      details: { issues: parsed.error.issues },
    });
  }
  const input = parsed.data;
  const actor = rawActor ?? 'agent';
  let row = requireSessionRow(ctx, input.session_id);
  const effectiveOriginChannel = resolveEffectiveOriginChannel(
    ctx,
    originChannel,
    callerRunId,
    row.run_id,
  );
  // ADR-0112 (B3): enforce strict cross-run ownership on ALL agent browser actions (not only
  // inbound_email), preventing one run from hijacking or closing another run's or user's session.
  if (
    actor === 'agent' &&
    ((effectiveOriginChannel === 'inbound_email' && (!callerRunId || row.run_id !== callerRunId)) ||
      (callerRunId && row.run_id !== callerRunId))
  ) {
    throw new AiloraError(
      'ERR_POLICY_DENIED',
      effectiveOriginChannel === 'inbound_email'
        ? 'Inbound email runs cannot operate on browser sessions owned by another run'
        : 'Agent runs cannot operate on browser sessions owned by another run',
      {
        details: {
          reason_code:
            effectiveOriginChannel === 'inbound_email'
              ? 'inbound_email_cross_run_browser_session'
              : 'cross_run_browser_session',
          agent_feedback:
            'Do not operate on or close a browser session owned by another task or standalone user browser tab; open a fresh session for your run instead.',
          user_summary: '任务不能接管或关闭其他任务或用户的浏览器会话。',
        },
      },
    );
  }
  if (
    actor === 'agent' &&
    row.provider === 'extension-tab' &&
    effectiveOriginChannel === 'inbound_email'
  ) {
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
  const nowMs = ctx.nowMs();
  const nowIso = new Date(nowMs).toISOString();
  if (input.action === 'close') {
    const session = await closeSession(ctx, input.session_id, 'closed_by_action', actor);
    return { ok: true, session };
  }
  if (row.state === 'closed') {
    throw new AiloraError('ERR_CONFLICT', `Browser session "${row.id}" is already closed`);
  }
  if (row.pause_reason === 'rate_limited') {
    throw new AiloraError(
      'ERR_CONNECTOR_RATE_LIMITED',
      'Browser session is hard-stopped after rate limiting; close it instead of bypassing',
      { retryable: false, httpStatus: 429 },
    );
  }
  if (input.action === 'takeover') {
    return handleTakeoverAction(ctx, row, actor, nowIso);
  }
  if (input.action === 'handback') {
    return handleHandbackAction(ctx, row, input, actor, nowIso);
  }

  ctx.options.connectorPolicy.assertNotDenied('browser');
  if (actor === 'agent' && row.state === 'user_takeover') {
    throw new AiloraError(
      'ERR_BROWSER_TAKEOVER_REQUIRED',
      'The user currently controls this browser session; wait for handback',
    );
  }
  if (row.state === 'paused') {
    if (row.pause_reason === 'rate_limited') {
      throw new AiloraError(
        'ERR_CONNECTOR_RATE_LIMITED',
        'Browser session is hard-stopped after rate limiting; no retry/bypass is permitted',
        { retryable: false, httpStatus: 429 },
      );
    }
    throw new AiloraError(
      'ERR_BROWSER_TAKEOVER_REQUIRED',
      `Browser session is waiting for user takeover (${row.pause_reason ?? 'intervention'})`,
    );
  }
  if (input.action === 'press_key' && (typeof input.key !== 'string' || input.key.length === 0)) {
    throw new AiloraError('ERR_VALIDATION', 'press_key requires key');
  }
  let validatedNavigateUrl: string | undefined;
  let extensionCrossOriginJump = false;
  if (input.action === 'navigate') {
    if (!input.url) throw new AiloraError('ERR_VALIDATION', 'navigate requires url');
    if (row.provider === 'extension-tab' && actor === 'agent') {
      validatedNavigateUrl = await validatePublicUrlWithoutDomainCheck(ctx, input.url);
      const navOrigin = originFromUrl(validatedNavigateUrl);
      const allowed = parseStringArray(row.allowed_domains_json);
      const alreadyAllowed =
        Boolean(navOrigin) &&
        (originMatchesAllowedDomains(validatedNavigateUrl, allowed) ||
          isOriginGrantedInExtensionGroup(ctx, row.id, navOrigin!, row.tab_id));
      extensionCrossOriginJump = !alreadyAllowed;
    } else {
      validatedNavigateUrl = await assertUrlAllowed(ctx, row, input.url, actor);
    }
  } else if (input.action === 'tabs' && input.tab_action === 'new' && input.url) {
    if (row.provider === 'extension-tab' && actor === 'agent') {
      validatedNavigateUrl = await validatePublicUrlWithoutDomainCheck(ctx, input.url);
      const navOrigin = originFromUrl(validatedNavigateUrl);
      const allowed = parseStringArray(row.allowed_domains_json);
      const alreadyAllowed =
        Boolean(navOrigin) &&
        (originMatchesAllowedDomains(validatedNavigateUrl, allowed) ||
          isOriginGrantedInExtensionGroup(ctx, row.id, navOrigin!, row.tab_id));
      extensionCrossOriginJump = !alreadyAllowed;
    } else {
      validatedNavigateUrl = await assertUrlAllowed(ctx, row, input.url, actor);
    }
  } else if (
    actor === 'agent' &&
    row.provider !== 'extension-tab' &&
    input.action === 'tabs' &&
    (input.tab_action === 'switch' || input.tab_action === 'close') &&
    input.tab_index !== undefined &&
    typeof ctx.engine.listTabs === 'function'
  ) {
    const currentTabs = await ctx.engine.listTabs(row.id);
    let destUrl: string | undefined;
    if (input.tab_action === 'switch') {
      destUrl = currentTabs[input.tab_index]?.url;
    } else {
      const closing = currentTabs[input.tab_index];
      if (closing?.active) {
        const remaining = currentTabs.filter((_, idx) => idx !== input.tab_index);
        const nextTab = remaining[Math.min(input.tab_index, Math.max(0, remaining.length - 1))];
        destUrl = nextTab?.url;
      }
    }
    if (destUrl && destUrl !== 'about:blank') {
      validatedNavigateUrl = await assertUrlAllowed(ctx, row, destUrl, actor);
    }
  }
  const isDomInteraction =
    input.action === 'click' ||
    input.action === 'type' ||
    input.action === 'press_key' ||
    input.action === 'select_option' ||
    (input.action === 'hover' && row.provider === 'extension-tab');
  let snapshot = parseSnapshot(row.last_snapshot_json);
  if (isDomInteraction && actor === 'agent' && row.provider === 'extension-tab') {
    const preflight = await preflightExtensionSnapshot(ctx, row, input.action, nowIso);
    if (preflight.stopped) {
      return preflight.result;
    }
    row = preflight.row;
    snapshot = preflight.snapshot;
  }
  const destination = siteFromUrl(row.url) || row.site || 'browser';
  const isPaymentInteraction = isDomInteraction && snapshot?.looks_like_payment === true;
  let readOnlyDeferred:
    | {
        readonly source: AuthorizedActionSource | undefined;
        readonly request: AuthorizedActionRequest;
      }
    | undefined;
  if (isPaymentInteraction) {
    await verifyPaymentApproval(ctx, row, input, destination, actor);
  } else if (actor === 'agent' && !isDomInteraction) {
    // For managed `back`, destination origin is only known after history navigation and is
    // authorized inside `performManagedAction` (with automatic `goForward` rollback on denial).
    // For `extension-tab` `back`, the tab is origin-confined so authorize its granted origin up front.
    const readOnlyUseCase =
      input.action === 'navigate' ||
      (input.action === 'back' && row.provider === 'extension-tab') ||
      (input.action === 'tabs' &&
        (input.tab_action === 'new' ||
          input.tab_action === 'switch' ||
          input.tab_action === 'close'))
        ? 'browser_navigate'
        : input.action === 'snapshot' || input.action === 'wait' || input.action === 'tabs'
          ? 'browser_snapshot'
          : input.action === 'scroll' || input.action === 'hover'
            ? 'browser_scroll'
            : input.action === 'screenshot'
              ? 'browser_screenshot'
              : null;
    if (readOnlyUseCase) {
      const origin = validatedNavigateUrl
        ? originFromUrl(validatedNavigateUrl)
        : currentSiteOrigin(row);
      if (row.provider === 'extension-tab' && (!origin || origin === 'about:blank')) {
        throw new AiloraError(
          'ERR_POLICY_DENIED',
          'Extension tab origin could not be determined safely',
        );
      }
      if (origin && origin !== 'about:blank') {
        const request = buildSiteBrowserAuthorizationRequest(ctx, {
          session: row,
          request: input,
          useCase: readOnlyUseCase,
          origin,
          effects: ['read_only'],
          impactSummary: extensionCrossOriginJump
            ? `将当前标签页跳转到新站点 ${origin.replace(/^https?:\/\//, '')}`
            : `查看 ${origin.replace(/^https?:\/\//, '')} 的页面`,
          deferConsumption: true,
          ...(extensionCrossOriginJump ? { crossOriginJump: true } : {}),
          ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
        });
        if (request) {
          const source = await requireAuthorizer(ctx).authorize(request);
          readOnlyDeferred = { source, request };
          if (extensionCrossOriginJump) {
            const allowed = parseStringArray(row.allowed_domains_json);
            if (!allowed.includes(origin)) {
              row = updateSessionRow(
                ctx,
                row.id,
                { allowed_domains_json: JSON.stringify([...allowed, origin].slice(0, 24)) },
                nowIso,
              );
            }
          }
        }
      }
    }
  }
  if (isDomInteraction && !isPaymentInteraction && actor === 'agent') {
    const origin = currentSiteOrigin(row) || destination;
    const effectOrigin = normalizeOrigin(origin, { assumeHttps: true }) ?? origin;
    const action: 'click' | 'type' =
      input.action === 'click' || input.action === 'select_option' ? 'click' : 'type';
    const useCase: 'browser_click' | 'browser_type' =
      action === 'click' ? 'browser_click' : 'browser_type';
    if (row.provider === 'extension-tab') {
      return runAgentExtensionDomInteraction(
        ctx,
        row,
        input,
        effectOrigin,
        action,
        useCase,
        effectiveOriginChannel,
        nowIso,
      );
    }
    return runAgentManagedDomInteraction(
      ctx,
      row,
      input,
      effectOrigin,
      action,
      useCase,
      effectiveOriginChannel,
      nowIso,
    );
  }
  if (row.provider === 'extension-tab') {
    const { result } = await runExtensionAction(ctx, row, input, nowIso);
    if (result.ok && readOnlyDeferred) {
      finalizeDeferredSiteAuthorization(
        ctx,
        readOnlyDeferred.source,
        readOnlyDeferred.request,
        row,
      );
    }
    return result;
  }
  const unguarded = isPaymentInteraction || actor === 'user';
  const { result } = await performManagedAction(ctx, row, input, nowIso, {
    ...(unguarded ? { unguarded: true } : {}),
    actor,
    ...(effectiveOriginChannel ? { originChannel: effectiveOriginChannel } : {}),
  });
  if (result.ok && readOnlyDeferred) {
    finalizeDeferredSiteAuthorization(ctx, readOnlyDeferred.source, readOnlyDeferred.request, row);
  }
  recordActionResult(ctx, row.id, actor, input.action, result, nowIso);
  return result;
}

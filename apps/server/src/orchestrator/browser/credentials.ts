import {
  AiloraError,
  BrowserFillCredentialRequestSchema,
  normalizeOrigin,
  originFromUrl,
  redactBrowserSnapshotSecret,
  type BrowserActionResult,
  type BrowserFillCredentialRequest,
  type BrowserSnapshot,
} from '@ailora/protocol';
import { ActionAuthorizer } from '../../approval/index.js';
import { appendAuditLog } from '../../db/index.js';
import { parseSnapshot } from './helpers.js';
import {
  applySnapshot,
  assertUrlAllowed,
  emitUpdate,
  recordEvent,
  requireSessionRow,
  resolveEffectiveOriginChannel,
  updateSessionRow,
} from './store.js';
import type { BrowserManagerContext } from './types.js';

/**
 * Managed-CDP-only personal vault autofill (ADR-0064). Requires an exact origin match
 * between the request, the stored vault item, and the current top-level page origin;
 * resolves the secret host-side, requires a fresh high-risk once approval, fills through
 * the managed engine and returns no secret material. Extension tabs are rejected here.
 */
export async function fillCredential(
  ctx: BrowserManagerContext,
  rawInput: BrowserFillCredentialRequest & {
    readonly caller_run_id?: string | undefined;
    readonly origin_channel?: string | undefined;
  },
): Promise<BrowserActionResult> {
  const { caller_run_id: callerRunId, origin_channel: originChannel, ...fillInput } = rawInput;
  const parsed = BrowserFillCredentialRequestSchema.safeParse(fillInput);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid credential fill request', {
      details: { issues: parsed.error.issues },
    });
  }
  const input = parsed.data;
  const row = requireSessionRow(ctx, input.session_id);
  const effectiveOriginChannel = resolveEffectiveOriginChannel(
    ctx,
    originChannel,
    callerRunId,
    row.run_id,
  );
  // ADR-0112 (B3): enforce strict run ownership on credential fill across ALL agent runs.
  if (
    (effectiveOriginChannel === 'inbound_email' && (!callerRunId || row.run_id !== callerRunId)) ||
    (callerRunId && row.run_id !== callerRunId)
  ) {
    throw new AiloraError(
      'ERR_POLICY_DENIED',
      effectiveOriginChannel === 'inbound_email'
        ? 'Inbound email runs cannot fill credentials in browser sessions owned by another run'
        : 'Agent runs cannot fill credentials in browser sessions owned by another run',
      {
        details: {
          reason_code:
            effectiveOriginChannel === 'inbound_email'
              ? 'inbound_email_cross_run_browser_session'
              : 'cross_run_browser_session',
          agent_feedback:
            'Do not operate on a browser session owned by another task or standalone user browser tab; open your own session instead.',
          user_summary: '任务不能接管其他任务或用户的浏览器会话。',
        },
      },
    );
  }
  if (row.provider === 'extension-tab') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Credential autofill is only available in managed browser sessions',
    );
  }
  if (row.state === 'closed') {
    throw new AiloraError('ERR_CONFLICT', `Browser session "${row.id}" is already closed`);
  }
  if (row.pause_reason === 'rate_limited') {
    throw new AiloraError(
      'ERR_CONNECTOR_RATE_LIMITED',
      'Browser session is hard-stopped after rate limiting; close it instead',
      { retryable: false, httpStatus: 429 },
    );
  }
  ctx.options.connectorPolicy.assertNotDenied('browser');
  if (row.state === 'user_takeover') {
    throw new AiloraError(
      'ERR_BROWSER_TAKEOVER_REQUIRED',
      'The user currently controls this browser session; wait for handback',
    );
  }
  const loginPaused = row.state === 'paused' && row.pause_reason === 'login';
  if (row.state === 'paused' && !loginPaused) {
    throw new AiloraError(
      'ERR_BROWSER_TAKEOVER_REQUIRED',
      `Browser session is waiting for user takeover (${row.pause_reason ?? 'intervention'})`,
    );
  }

  const requestedOrigin = originFromUrl(input.origin);
  if (!requestedOrigin) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Credential autofill origin must be an absolute http(s) origin',
    );
  }
  const item = ctx.options.db
    .prepare(
      `SELECT id, name, site_url, origin, username, credential_handle
       FROM personal_vault_items WHERE id = ?`,
    )
    .get(input.credential_item_id) as
    | {
        id: string;
        name: string;
        site_url: string;
        origin: string | null;
        username: string;
        credential_handle: string;
      }
    | undefined;
  if (!item) {
    throw new AiloraError(
      'ERR_NOT_FOUND',
      `Personal vault item "${input.credential_item_id}" not found`,
    );
  }
  const itemOrigin = item.origin
    ? normalizeOrigin(item.origin)
    : normalizeOrigin(item.site_url, { assumeHttps: true });
  if (!itemOrigin) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'This personal vault item has no valid site origin to match',
    );
  }
  if (requestedOrigin !== itemOrigin) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Requested credential origin does not match the saved vault item origin',
    );
  }
  const currentOrigin = originFromUrl(row.url);
  if (!currentOrigin || currentOrigin !== itemOrigin) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Current browser page origin does not exactly match the saved credential origin',
    );
  }
  await assertUrlAllowed(ctx, row, row.url);
  if (!ctx.options.resolveCredentialSecret) {
    throw new AiloraError(
      'ERR_VAULT_LOCKED',
      'Credential autofill requires an unlocked vault credential resolver',
    );
  }
  if (
    typeof ctx.engine.fillCredential !== 'function' ||
    typeof ctx.engine.preflightFillCredential !== 'function'
  ) {
    throw new AiloraError(
      'ERR_SANDBOX_BROKER_UNAVAILABLE',
      'Managed browser engine does not support credential autofill preflight',
    );
  }

  const nowMs = ctx.nowMs();
  const nowIso = new Date(nowMs).toISOString();
  const markOriginBlocked = (eventUrl: string | null): BrowserActionResult => {
    const failed = updateSessionRow(
      ctx,
      row.id,
      { state: 'paused', pause_reason: 'navigation_blocked' },
      nowIso,
    );
    recordEvent(
      ctx,
      row.id,
      'agent',
      'fill_credential',
      eventUrl || row.url,
      false,
      { blocked: true, origin_mismatch: true, credential_id: item.id },
      nowIso,
    );
    const session = emitUpdate(
      ctx,
      failed,
      'credential_origin_mismatch',
      { pause_reason: 'navigation_blocked', credential_id: item.id, origin: itemOrigin },
      nowIso,
    );
    return {
      ok: false,
      session,
      needs_takeover: true,
      reason: 'navigation_blocked',
      error: 'Credential autofill stopped because the page origin changed',
    };
  };

  // Preflight (engine session, exact current origin, password field) and host-side vault
  // resolution happen BEFORE consuming the single-use approval so a missing field, locked
  // vault or unavailable engine never burns the user's confirmation.
  try {
    await ctx.engine.preflightFillCredential(row.id, itemOrigin);
  } catch (err) {
    if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
      return markOriginBlocked(null);
    }
    if (err instanceof AiloraError) throw err;
    throw new AiloraError(
      'ERR_SANDBOX_BROKER_UNAVAILABLE',
      'Managed browser credential autofill failed',
    );
  }
  let secret: string;
  try {
    secret = ctx.options.resolveCredentialSecret(item.credential_handle);
  } catch (err) {
    if (err instanceof AiloraError) throw err;
    throw new AiloraError(
      'ERR_VAULT_LOCKED',
      'The personal vault is locked or the credential is unavailable',
    );
  }
  if (!secret) {
    throw new AiloraError('ERR_VAULT_HANDLE_MISSING', 'Stored credential value is empty');
  }
  ctx.options.registerSecret?.(secret);

  const authorizer = new ActionAuthorizer({
    approvalGate: ctx.options.approvalGate,
    preapprovalStore: ctx.preapprovalStore,
  });
  authorizer.authorize({
    connector: 'browser',
    destination: itemOrigin,
    use_case: 'browser_fill_credential',
    run_id: row.run_id ?? 'browser',
    ...(input.approval_id ? { approval_id: input.approval_id } : {}),
    ...(input.routine_id ? { routine_id: input.routine_id } : {}),
    ...(input.permission_mode ? { permission_mode: input.permission_mode } : {}),
    ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
    risk_tier: 'high',
    impact_summary: `在 ${item.name}（${itemOrigin}）填充个人凭据，需要你本次确认`,
    actor: 'orchestrator:browser-session-manager',
    nowMs,
  });

  const activeSecrets = ctx.sessionSecrets.get(row.id) ?? new Set<string>();
  activeSecrets.add(secret);
  ctx.sessionSecrets.set(row.id, activeSecrets);
  ctx.authenticatedSessions.add(row.id);

  let snapshot: BrowserSnapshot;
  try {
    snapshot = await ctx.engine.fillCredential(row.id, {
      origin: itemOrigin,
      username: item.username,
      secret,
    });
  } catch (err) {
    if (err instanceof AiloraError && err.code === 'ERR_SSRF_BLOCKED') {
      return markOriginBlocked(null);
    }
    if (err instanceof AiloraError) throw err;
    throw new AiloraError(
      'ERR_SANDBOX_BROKER_UNAVAILABLE',
      'Managed browser credential autofill failed',
    );
  }
  const finalOrigin = originFromUrl(snapshot.url);
  snapshot = redactBrowserSnapshotSecret(snapshot, secret);
  if (!finalOrigin || finalOrigin !== itemOrigin) {
    return markOriginBlocked(snapshot.url || null);
  }
  const applied = applySnapshot(ctx, row.id, snapshot, nowIso, { clearLoginPause: true });
  const updated = emitUpdate(
    ctx,
    applied.row,
    'fill_credential',
    {
      credential_id: item.id,
      origin: itemOrigin,
      ...(applied.pausedReason ? { pause_reason: applied.pausedReason } : {}),
    },
    nowIso,
  );
  recordEvent(
    ctx,
    row.id,
    'agent',
    'fill_credential',
    snapshot.url || row.url,
    true,
    { credential_id: item.id, origin: itemOrigin },
    nowIso,
  );
  appendAuditLog(ctx.options.db, {
    actor: 'browser:agent',
    plane: 'vault',
    action: 'personal_vault.used',
    targetRef: item.id,
    metadata: {
      name: item.name,
      origin: itemOrigin,
      session_id: row.id,
      run_id: row.run_id,
    },
    timestamp: nowIso,
  });
  const safe = parseSnapshot(applied.row.last_snapshot_json) ?? snapshot;
  return {
    ok: true,
    session: updated,
    url: safe.url,
    title: safe.title,
    ...(applied.pausedReason ? { needs_takeover: true, reason: applied.pausedReason } : {}),
  };
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AiloraError,
  type BrowserActionEffectReport,
  type BrowserSnapshot,
  type BrowserStructuredEffect,
} from '@ailora/protocol';
import {
  ApprovalGate,
  AutonomyGrantStore,
  ConnectorPolicyStore,
  PermissionEngine,
  buildApprovalAutonomyOffers,
} from '../approval/index.js';
import type { ManagedBrowserEngine } from '../capabilities/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { BrowserSessionManager } from '../orchestrator/index.js';

const T0 = Date.parse('2026-12-24T12:00:00.000Z');

function snapshotForUrl(url: string, overrides: Partial<BrowserSnapshot> = {}): BrowserSnapshot {
  return {
    url,
    title: overrides.title ?? 'Example Page',
    text: overrides.text ?? `Page content for ${url}`,
    is_login_page: overrides.is_login_page ?? false,
    has_captcha: overrides.has_captcha ?? false,
    looks_like_payment: overrides.looks_like_payment ?? false,
    ...(overrides.payment_merchant !== undefined
      ? { payment_merchant: overrides.payment_merchant }
      : {}),
    ...(overrides.payment_amount_usd !== undefined
      ? { payment_amount_usd: overrides.payment_amount_usd }
      : {}),
  };
}

class StructuredEffectBrowserEngine implements ManagedBrowserEngine {
  readonly clicked: string[] = [];
  readonly plannedEffects: Record<string, readonly BrowserStructuredEffect[]> = {};
  readonly state = new Map<string, BrowserSnapshot>();
  lastEffects: BrowserActionEffectReport | null = null;

  consumeActionEffects(): BrowserActionEffectReport | null {
    const report = this.lastEffects;
    this.lastEffects = null;
    return report;
  }

  guardMode: 'guarded' | 'unguarded' = 'guarded';

  setGuardMode(_sessionId: string, mode: 'guarded' | 'unguarded'): void {
    this.guardMode = mode;
  }

  private guard(
    selector: string | undefined,
    options?: {
      readonly allowed_effects?: readonly BrowserStructuredEffect[] | undefined;
      readonly unguarded?: boolean | undefined;
    },
  ): BrowserActionEffectReport {
    const effects: BrowserStructuredEffect[] = selector
      ? [...(this.plannedEffects[selector] ?? ['read_only'])]
      : ['read_only'];
    if (
      this.guardMode === 'unguarded' ||
      options?.unguarded === true ||
      options?.allowed_effects?.includes('unknown')
    ) {
      this.lastEffects = { effects, blocked: false };
      return this.lastEffects;
    }
    // Production semantics: an omitted allow-set is a fail-closed probe, not a bypass.
    const allowed = options?.allowed_effects ?? [];
    const blocked = effects.some((effect) => effect !== 'read_only' && !allowed.includes(effect));
    this.lastEffects = { effects, blocked };
    return this.lastEffects;
  }

  async open(): Promise<void> {
    // no-op
  }

  async navigate(
    sessionId: string,
    url: string,
  ): Promise<{
    readonly url: string;
    readonly title: string;
    readonly status: number;
    readonly snapshot: BrowserSnapshot;
  }> {
    const snapshot = snapshotForUrl(url);
    this.state.set(sessionId, snapshot);
    return { url, title: snapshot.title, status: 200, snapshot };
  }

  async snapshot(sessionId: string): Promise<BrowserSnapshot> {
    return this.state.get(sessionId) ?? snapshotForUrl('about:blank');
  }

  async click(
    sessionId: string,
    selector: string,
    options?: {
      readonly allowed_effects?: readonly BrowserStructuredEffect[] | undefined;
      readonly unguarded?: boolean | undefined;
    },
  ): Promise<BrowserSnapshot> {
    this.guard(selector, options);
    // Production dispatches the click under the host guard even when an external effect is
    // blocked; the host guard blocks the effect, not the DOM click event itself.
    this.clicked.push(selector);
    return this.snapshot(sessionId);
  }

  async type(
    sessionId: string,
    text: string,
    selector?: string,
    options?: {
      readonly allowed_effects?: readonly BrowserStructuredEffect[] | undefined;
      readonly unguarded?: boolean | undefined;
    },
  ): Promise<BrowserSnapshot> {
    this.guard(selector, options);
    const current = await this.snapshot(sessionId);
    // Production fills the field under the guard even when the resulting effect is blocked.
    return { ...current, text: `${current.text} [typed:${text}]` };
  }

  async scroll(sessionId: string): Promise<BrowserSnapshot> {
    return this.snapshot(sessionId);
  }

  async screenshot(): Promise<{ readonly data: Buffer; readonly mimeType: string }> {
    return { data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' };
  }

  async handback(sessionId: string): Promise<BrowserSnapshot> {
    return this.snapshot(sessionId);
  }

  async close(sessionId: string): Promise<void> {
    this.state.delete(sessionId);
  }
}

function createSiteHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase2-site-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const nowIso = new Date(T0).toISOString();
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_site', 'Site Desk', 'web', 'pub-site', 'hash-site', ?, ?)`,
  ).run(nowIso, nowIso);
  for (const runId of ['run_site_a', 'run_site_b']) {
    db.prepare(
      `INSERT INTO runs (
         id, thread_id, mode, title, status, durability, max_rounds, max_cost_usd,
         timeout_ms, idempotency_key, trace_id, created_at, updated_at
       ) VALUES (?, 'thread_main', 'react', 'Site Task', 'running', 'async',
                 12, 2.0, 60000, ?, ?, ?, ?)`,
    ).run(runId, `idem-${runId}`, `tr-${runId}`, nowIso, nowIso);
  }
  const gate = new ApprovalGate(db);
  const engine = new StructuredEffectBrowserEngine();
  const manager = new BrowserSessionManager({
    db,
    dataDir: dir,
    approvalGate: gate,
    connectorPolicy: new ConnectorPolicyStore(db),
    managedEngine: engine,
    now: () => T0,
  });
  return {
    dir,
    db,
    gate,
    engine,
    manager,
    cleanup() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function grantSite(
  h: ReturnType<typeof createSiteHarness>,
  origin: string,
  constraints: Record<string, unknown>,
): string {
  return new AutonomyGrantStore(h.db).createGrant({
    spec: {
      kind: 'site',
      scope: { connector: 'browser', origin },
      constraints,
    },
    sourceKind: 'approval_remember',
    actorDeviceId: 'dev_site',
    nowMs: T0,
  }).grant.id;
}

describe('Phase 2 structured browser effects and site scopes', () => {
  it('auto-allows non-payment interactions only inside a task-scoped explicit site grant and consumes scope', async () => {
    const h = createSiteHarness();
    try {
      const grantId = grantSite(h, 'https://example.com', {
        task_id: 'run_site_a',
        allow_external_change: true,
      });
      h.engine.plannedEffects['#submit-order'] = ['form_submit'];
      h.engine.plannedEffects['#upload-file'] = ['upload'];
      h.engine.plannedEffects['#delete-account'] = ['read_only'];
      h.engine.plannedEffects['#mystery'] = ['unknown'];
      const session = await h.manager.openSession({
        runId: 'run_site_a',
        provider: 'server-headless',
        url: 'https://example.com/app',
        allowedDomains: ['example.com'],
      });
      expect(session.state).toBe('agent_control');

      // Payment-capable effects never auto-execute under a site grant even when the page has
      // no payment hint (the URL/text hint is only an auxiliary stricter spend-gate trigger).
      const paymentLike = await h.manager
        .performAction({
          session_id: session.id,
          action: 'click',
          selector: '#submit-order',
        })
        .catch((error: unknown) => error);
      expect(paymentLike).toBeInstanceOf(AiloraError);
      expect((paymentLike as AiloraError).code).toBe('ERR_APPROVAL_REQUIRED');
      const grants = new AutonomyGrantStore(h.db);
      // The blocked payment-capable attempt was pre-authorized under a deferred site grant;
      // because the host guard blocked it, the scope must not be consumed.
      expect(grants.getById(grantId)?.used_count).toBe(1);
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'permission.auto_allowed'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(1);
      const paymentLikeRequest = (paymentLike as AiloraError).details?.['approval_request'] as
        { detail?: { effects?: BrowserStructuredEffect[] }; impact_summary?: string } | undefined;
      expect(paymentLikeRequest?.detail?.effects).toEqual(['form_submit']);
      expect(paymentLikeRequest?.impact_summary).toContain('提交表单');
      // The exact approval request asks once with no long-lived site offer.
      expect(
        buildApprovalAutonomyOffers(h.db, {
          connector: 'browser',
          destination: 'https://example.com',
          use_case: 'browser_click',
          risk_tier: 'medium',
          run_id: 'run_site_a',
          nowMs: T0,
          detail: {
            origin: 'https://example.com',
            ...paymentLikeRequest?.detail,
            action: 'click',
          },
        }),
      ).toEqual([]);

      // A fresh once confirmation for this exact action can still execute the submitted
      // effect (the user explicitly approved this click once, without creating a scope).
      const once = h.gate.createPendingApproval({
        runId: 'run_site_a',
        cardMessageId: 'msg_site_once',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_click',
        impactSummary: '在 example.com 操作网页（提交表单）',
        scope: 'once',
        riskTier: 'medium',
        nowMs: T0,
      });
      h.gate.decideApproval(
        once.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_site' },
        { nowMs: T0 },
      );
      const approvedSubmit = await h.manager.performAction({
        session_id: session.id,
        action: 'click',
        selector: '#submit-order',
        approval_id: once.id,
      });
      expect(approvedSubmit.ok).toBe(true);
      expect(h.gate.getById(once.id)?.consumed_at).not.toBeNull();

      // Non-payment external effects (upload/download) and read-only interactions still
      // auto-run inside the explicit task scope.
      const uploaded = await h.manager.performAction({
        session_id: session.id,
        action: 'click',
        selector: '#upload-file',
      });
      expect(uploaded.ok).toBe(true);
      expect(h.engine.clicked).toContain('#upload-file');
      // Opening the session navigates (read-only) and the successful upload each consumed
      // the task scope; the blocked payment-like attempt consumed nothing.
      expect(grants.getById(grantId)?.used_count).toBe(2);

      // Selector text/button labels are never classified by keyword: a read-only click on a
      // scary-sounding selector is authorized purely by the explicit task scope.
      const harmless = await h.manager.performAction({
        session_id: session.id,
        action: 'click',
        selector: '#delete-account',
      });
      expect(harmless.ok).toBe(true);
      expect(h.engine.clicked).toContain('#delete-account');
      expect(grants.getById(grantId)?.used_count).toBe(3);
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'permission.auto_allowed'",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(3);

      // Unknown effects fail closed at the host guard: the task grant authorizes the
      // interaction attempt, the host blocks the unknown effect, and the manager never records
      // it as success; it surfaces a fresh confirmation with no long-lived offer.
      const unknown = await h.manager
        .performAction({
          session_id: session.id,
          action: 'click',
          selector: '#mystery',
        })
        .catch((error: unknown) => error);
      expect(unknown).toBeInstanceOf(AiloraError);
      expect((unknown as AiloraError).code).toBe('ERR_APPROVAL_REQUIRED');
      const request = (unknown as AiloraError).details?.['approval_request'] as
        { use_case?: string; detail?: { effects?: string[] }; reason_code?: string } | undefined;
      expect(request?.detail?.effects).toEqual(['unknown']);
      expect(
        buildApprovalAutonomyOffers(h.db, {
          connector: 'browser',
          destination: 'https://example.com',
          use_case: 'browser_click',
          risk_tier: 'medium',
          run_id: 'run_site_a',
          nowMs: T0,
          detail: { origin: 'https://example.com', effects: ['unknown'], action: 'click' },
        }),
      ).toEqual([]);
      await h.manager.closeSession(session.id);
    } finally {
      h.cleanup();
    }
  });

  it('requires explicit interaction scope or fresh confirmation; browse grants cover read-only browsing only', async () => {
    const h = createSiteHarness();
    try {
      const browseGrantId = grantSite(h, 'https://example.com', {});
      h.engine.plannedEffects['#next'] = ['read_only'];
      h.engine.plannedEffects['#form'] = ['unsafe_http_method'];
      const session = await h.manager.openSession({
        runId: 'run_site_b',
        provider: 'server-headless',
        url: 'https://example.com/app',
        allowedDomains: ['example.com'],
      });
      const snap = await h.manager.performAction({ session_id: session.id, action: 'snapshot' });
      expect(snap.ok).toBe(true);
      const grants = new AutonomyGrantStore(h.db);
      expect(grants.getById(browseGrantId)?.used_count).toBe(2);

      // A browse-only grant covers navigation/snapshot/scroll/screenshot, never arbitrary
      // DOM click/type interactions: authorization happens before any click dispatch.
      const clickAsk = await h.manager
        .performAction({ session_id: session.id, action: 'click', selector: '#next' })
        .catch((error: unknown) => error);
      expect(clickAsk).toBeInstanceOf(AiloraError);
      expect((clickAsk as AiloraError).code).toBe('ERR_APPROVAL_REQUIRED');
      expect(h.engine.clicked).not.toContain('#next');
      const clickRequest = (clickAsk as AiloraError).details?.['approval_request'] as
        { detail?: { effects?: BrowserStructuredEffect[] }; destination?: string } | undefined;
      expect(clickRequest?.detail?.effects).toEqual(['upload', 'download']);
      const offers = buildApprovalAutonomyOffers(h.db, {
        connector: 'browser',
        destination: 'https://example.com',
        use_case: 'browser_click',
        risk_tier: 'medium',
        run_id: 'run_site_b',
        nowMs: T0,
        detail: clickRequest?.detail
          ? { origin: 'https://example.com', ...clickRequest.detail, action: 'click' }
          : undefined,
      });
      expect(offers).toHaveLength(1);
      expect(offers[0]!.kind).toBe('site');
      expect(offers[0]!.grant).toMatchObject({
        kind: 'site',
        scope: { connector: 'browser', origin: 'https://example.com' },
        constraints: { task_id: 'run_site_b', allow_external_change: true },
      });

      // A task-scoped explicit grant for another run must not authorize this run's click.
      grantSite(h, 'https://example.com', {
        task_id: 'run_site_a',
        allow_external_change: true,
      });
      await expect(
        h.manager.performAction({ session_id: session.id, action: 'click', selector: '#form' }),
      ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      expect(h.engine.clicked).not.toContain('#form');

      // Even this run's own explicit scope never auto-approves payment-capable submitted
      // effects; it covers non-payment structured changes such as uploads/downloads.
      const taskGrantId = grantSite(h, 'https://example.com', {
        task_id: 'run_site_b',
        allow_external_change: true,
      });
      await expect(
        h.manager.performAction({ session_id: session.id, action: 'click', selector: '#form' }),
      ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      expect(grants.getById(taskGrantId)?.used_count).toBe(0);
      h.engine.plannedEffects['#upload'] = ['upload'];
      const uploaded = await h.manager.performAction({
        session_id: session.id,
        action: 'click',
        selector: '#upload',
      });
      expect(uploaded.ok).toBe(true);
      expect(h.engine.clicked).toContain('#upload');
      // The blocked payment-like attempt consumed nothing; only the successful upload did.
      expect(grants.getById(taskGrantId)?.used_count).toBe(1);
      await h.manager.closeSession(session.id);
    } finally {
      h.cleanup();
    }
  });

  it('never auto-submits through type or legacy action grants when payment-capable effects occur', async () => {
    const h = createSiteHarness();
    try {
      grantSite(h, 'https://example.com', { task_id: 'run_site_a' });
      const session = await h.manager.openSession({
        runId: 'run_site_a',
        provider: 'server-headless',
        url: 'https://example.com/app',
        allowedDomains: ['example.com'],
      });
      const grantId = new AutonomyGrantStore(h.db).createGrant({
        spec: {
          kind: 'site',
          scope: { connector: 'browser', origin: 'https://example.com' },
          constraints: { run_id: 'run_site_a', legacy_action_class: 'type' },
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_site',
        nowMs: T0,
      }).grant.id;
      h.engine.plannedEffects['#type-submit'] = ['form_submit'];
      h.engine.plannedEffects['#type-upload'] = ['upload'];
      await expect(
        h.manager.performAction({
          session_id: session.id,
          action: 'type',
          selector: '#type-submit',
          text: 'submit',
        }),
      ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      expect(new AutonomyGrantStore(h.db).getById(grantId)?.used_count).toBe(0);
      const uploaded = await h.manager.performAction({
        session_id: session.id,
        action: 'type',
        selector: '#type-upload',
        text: 'hello',
      });
      expect(uploaded.ok).toBe(true);
      expect(new AutonomyGrantStore(h.db).getById(grantId)?.used_count).toBe(1);
      await h.manager.closeSession(session.id);
    } finally {
      h.cleanup();
    }
  });

  it('never lets a site grant bypass the payment red line and offers read-only browse scopes for navigation', async () => {
    const h = createSiteHarness();
    try {
      grantSite(h, 'https://example.com', {
        task_id: 'run_site_a',
        allow_external_change: true,
      });
      const session = await h.manager.openSession({
        runId: 'run_site_a',
        provider: 'server-headless',
        url: 'https://example.com/checkout',
        allowedDomains: ['example.com'],
      });
      h.engine.state.set(
        session.id,
        snapshotForUrl('https://example.com/checkout', {
          looks_like_payment: true,
          payment_merchant: 'Bookshop',
          payment_amount_usd: 12.5,
        }),
      );
      await h.manager.performAction({ session_id: session.id, action: 'snapshot' });
      await expect(
        h.manager.performAction({ session_id: session.id, action: 'click', selector: '#pay' }),
      ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      expect(h.engine.clicked).not.toContain('#pay');

      const browseOffers = buildApprovalAutonomyOffers(h.db, {
        connector: 'browser',
        destination: 'https://example.com',
        use_case: 'browser_navigate',
        risk_tier: 'medium',
        run_id: 'run_site_a',
        nowMs: T0,
        detail: { origin: 'https://example.com', effects: ['read_only'] },
      });
      expect(browseOffers).toHaveLength(1);
      expect(browseOffers[0]!.grant).toMatchObject({
        kind: 'site',
        scope: { connector: 'browser', origin: 'https://example.com' },
        constraints: { run_id: 'run_site_a' },
      });
      // Payment-capable submitted effects never produce a long-lived site offer.
      const routineSubmitted = buildApprovalAutonomyOffers(h.db, {
        connector: 'browser',
        destination: 'https://example.com',
        use_case: 'browser_click',
        risk_tier: 'medium',
        run_id: 'run_site_a',
        routine_id: 'rtn_site',
        nowMs: T0,
        detail: { origin: 'https://example.com', effects: ['form_submit'], action: 'click' },
      });
      expect(routineSubmitted).toEqual([]);
      const routineExternal = buildApprovalAutonomyOffers(h.db, {
        connector: 'browser',
        destination: 'https://example.com',
        use_case: 'browser_click',
        risk_tier: 'medium',
        run_id: 'run_site_a',
        routine_id: 'rtn_site',
        nowMs: T0,
        detail: { origin: 'https://example.com', effects: ['upload'], action: 'click' },
      });
      expect(routineExternal).toHaveLength(1);
      expect(routineExternal[0]!.grant).toMatchObject({
        constraints: { routine_id: 'rtn_site', allow_external_change: true },
      });
      await h.manager.closeSession(session.id);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed when browser effects are omitted or explicitly unknown', () => {
    const h = createSiteHarness();
    try {
      grantSite(h, 'https://example.com', {
        task_id: 'run_site_a',
        allow_external_change: true,
      });
      const engine = new PermissionEngine({ approvalGate: h.gate });
      const base = {
        connector: 'browser',
        destination: 'https://example.com',
        run_id: 'run_site_a',
        risk_tier: 'medium' as const,
      };
      const missing = engine.evaluate({
        ...base,
        use_case: 'browser_click',
        detail: { origin: 'https://example.com', action: 'click' },
      });
      expect(missing.outcome).toBe('ask_user');
      expect(missing.reason_code).toBe('browser_effect_unclassified');
      const explicitUnknown = engine.evaluate({
        ...base,
        use_case: 'browser_action_unknown',
        detail: { origin: 'https://example.com', effects: ['read_only'], action: 'click' },
      });
      expect(explicitUnknown.outcome).toBe('ask_user');
      expect(explicitUnknown.reason_code).toBe('browser_effect_unknown');
      expect(
        buildApprovalAutonomyOffers(h.db, {
          connector: 'browser',
          destination: 'https://example.com',
          use_case: 'browser_click',
          risk_tier: 'medium',
          run_id: 'run_site_a',
          nowMs: T0,
          detail: { origin: 'https://example.com', action: 'click' },
        }),
      ).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('keeps deferred explicit approval validation, expiry side effects, and grant finalization aligned with gate consumption', async () => {
    const h = createSiteHarness();
    try {
      const engine = new PermissionEngine({ approvalGate: h.gate });
      const baseRequest = {
        connector: 'browser',
        destination: 'https://example.com',
        use_case: 'browser_click',
        run_id: 'run_site_a',
        risk_tier: 'medium' as const,
        detail: {
          origin: 'https://example.com',
          effects: ['upload'] as BrowserStructuredEffect[],
          action: 'click' as const,
        },
        defer_consumption: true,
        nowMs: T0,
      };
      const missing = engine.evaluate({ ...baseRequest, approval_id: 'apr_missing' });
      expect(missing.outcome).toBe('ask_user');
      expect(missing.error?.code).toBe('ERR_APPROVAL_REQUIRED');

      const pending = h.gate.createPendingApproval({
        runId: 'run_site_a',
        cardMessageId: 'msg_deferred_pending',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_click',
        impactSummary: 'click',
        scope: 'once',
        riskTier: 'medium',
        nowMs: T0,
        expiresAt: new Date(T0 + 60_000).toISOString(),
      });
      const stillPending = engine.evaluate({ ...baseRequest, approval_id: pending.id });
      expect(stillPending.error?.code).toBe('ERR_APPROVAL_REQUIRED');
      h.gate.decideApproval(
        pending.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_site' },
        { nowMs: T0 },
      );
      const mismatch = engine.evaluate({
        ...baseRequest,
        use_case: 'browser_type',
        detail: { origin: 'https://example.com', effects: ['upload'], action: 'type' },
        approval_id: pending.id,
      });
      expect(mismatch.error?.code).toBe('ERR_APPROVAL_MISMATCH');
      const allowed = engine.evaluate({ ...baseRequest, approval_id: pending.id });
      expect(allowed.outcome).toBe('allow');
      expect(allowed.source).toMatchObject({ mode: 'approval', deferred: true });
      expect(h.gate.getById(pending.id)?.consumed_at).toBeNull();
      const finalized = engine.finalizeDeferredAuthorization({
        source: allowed.source!,
        request: { ...baseRequest, approval_id: pending.id },
        nowMs: T0,
      });
      expect(finalized.consumed).toBe(true);
      expect(h.gate.getById(pending.id)?.consumed_at).not.toBeNull();

      // Expired pending/approved approval in a deferred pre-check is marked expired, audited,
      // and returns ERR_APPROVAL_EXPIRED just like eager consumption.
      const expiring = h.gate.createPendingApproval({
        runId: 'run_site_a',
        cardMessageId: 'msg_deferred_expire',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_click',
        impactSummary: 'click',
        scope: 'once',
        riskTier: 'medium',
        nowMs: T0,
        expiresAt: new Date(T0 + 1_000).toISOString(),
      });
      h.gate.decideApproval(
        expiring.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_site' },
        { nowMs: T0 },
      );
      const expiredDecision = engine.evaluate({
        ...baseRequest,
        approval_id: expiring.id,
        nowMs: T0 + 2_000,
      });
      expect(expiredDecision.outcome).toBe('ask_user');
      expect(expiredDecision.error?.code).toBe('ERR_APPROVAL_EXPIRED');
      const expiredRow = h.db
        .prepare('SELECT status, consumed_at FROM approvals WHERE id = ?')
        .get(expiring.id) as { status: string; consumed_at: string | null };
      expect(expiredRow.status).toBe('expired');
      expect(expiredRow.consumed_at).toBeNull();
      expect(
        (
          h.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'approval.expired' AND target_ref = ?",
            )
            .get(expiring.id) as { cnt: number }
        ).cnt,
      ).toBe(1);

      // A denied approval reports ERR_APPROVAL_DENIED even when the tuple also differs, and a
      // mismatched runner-permission binding is rejected by the shared validator.
      const denied = h.gate.createPendingApproval({
        runId: 'run_site_a',
        cardMessageId: 'msg_deferred_denied',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_click',
        impactSummary: 'click',
        scope: 'once',
        riskTier: 'medium',
        nowMs: T0,
      });
      h.gate.decideApproval(
        denied.id,
        { decision: 'deny', decided_by_device_id: 'dev_site' },
        { nowMs: T0 },
      );
      const deniedDecision = engine.evaluate({
        ...baseRequest,
        use_case: 'browser_type',
        approval_id: denied.id,
      });
      expect(deniedDecision.error?.code).toBe('ERR_APPROVAL_DENIED');

      const runnerBound = h.gate.createPendingApproval({
        runId: 'run_site_a',
        cardMessageId: 'msg_deferred_runner',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_click',
        impactSummary: 'click',
        scope: 'once',
        riskTier: 'medium',
        nowMs: T0,
        actionContext: { runner_permission_request_id: 'rnr_bound' },
      });
      h.gate.decideApproval(
        runnerBound.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_site' },
        { nowMs: T0 },
      );
      const runnerMismatch = engine.evaluate({
        ...baseRequest,
        detail: {
          origin: 'https://example.com',
          effects: ['upload'],
          action: 'click',
          runner_permission_request_id: 'rnr_other',
        },
        approval_id: runnerBound.id,
      });
      expect(runnerMismatch.error?.code).toBe('ERR_APPROVAL_MISMATCH');

      // A deferred grant finalization must retire a matching active once approval so it cannot
      // be reused after the grant is revoked.
      const retireRequest = { ...baseRequest, run_id: 'run_site_b' };
      const grantId = grantSite(h, 'https://example.com', {
        task_id: 'run_site_b',
        allow_external_change: true,
      });
      const matchingApproval = h.gate.createPendingApproval({
        runId: 'run_site_b',
        cardMessageId: 'msg_deferred_retire',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_click',
        impactSummary: 'click',
        scope: 'once',
        riskTier: 'medium',
        nowMs: T0,
      });
      h.gate.decideApproval(
        matchingApproval.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_site' },
        { nowMs: T0 },
      );
      const deferredGrant = engine.evaluate({ ...retireRequest, nowMs: T0 });
      expect(deferredGrant.reason_code).toBe('autonomy_grant');
      expect(deferredGrant.source).toMatchObject({ mode: 'autonomy_grant', deferred: true });
      expect(h.gate.getById(matchingApproval.id)?.consumed_at).toBeNull();
      const grantFinalized = engine.finalizeDeferredAuthorization({
        source: deferredGrant.source!,
        request: retireRequest,
        nowMs: T0,
      });
      expect(grantFinalized.consumed).toBe(true);
      expect(new AutonomyGrantStore(h.db).getById(grantId)?.used_count).toBe(1);
      expect(h.gate.getById(matchingApproval.id)?.consumed_at).not.toBeNull();
    } finally {
      h.cleanup();
    }
  });

  it('defers read-only site grant consumption until navigation or capture succeeds', async () => {
    const h = createSiteHarness();
    try {
      const grantId = grantSite(h, 'https://example.com', { task_id: 'run_site_a' });
      const grants = new AutonomyGrantStore(h.db);
      const session = await h.manager.openSession({
        runId: 'run_site_a',
        provider: 'server-headless',
        url: 'https://example.com/start',
        allowedDomains: ['example.com'],
      });
      expect(grants.getById(grantId)?.used_count).toBe(1);

      const navSpy = vi
        .spyOn(h.engine, 'navigate')
        .mockRejectedValueOnce(new Error('engine navigate failed'));
      await expect(
        h.manager.performAction({
          session_id: session.id,
          action: 'navigate',
          url: 'https://example.com/next',
        }),
      ).rejects.toThrow('engine navigate failed');
      navSpy.mockRestore();
      expect(grants.getById(grantId)?.used_count).toBe(1);

      const snap = await h.manager.performAction({
        session_id: session.id,
        action: 'snapshot',
      });
      expect(snap.ok).toBe(true);
      expect(grants.getById(grantId)?.used_count).toBe(2);

      const redirectSpy = vi.spyOn(h.engine, 'navigate').mockResolvedValueOnce({
        url: 'https://evil.example/escape',
        title: 'Evil',
        status: 200,
        snapshot: snapshotForUrl('https://evil.example/escape'),
      });
      const blocked = await h.manager.performAction({
        session_id: session.id,
        action: 'navigate',
        url: 'https://example.com/redirect',
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.reason).toBe('navigation_blocked');
      redirectSpy.mockRestore();
      expect(grants.getById(grantId)?.used_count).toBe(2);

      // A once approval validated before an engine exception must remain available for retry.
      const session2 = await h.manager.openSession({
        runId: 'run_site_a',
        provider: 'server-headless',
        url: 'https://example.com/start',
        allowedDomains: ['example.com'],
      });
      const once = h.gate.createPendingApproval({
        runId: 'run_site_a',
        cardMessageId: 'msg_engine_failure',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_click',
        impactSummary: 'click',
        scope: 'once',
        riskTier: 'medium',
        nowMs: T0,
      });
      h.gate.decideApproval(
        once.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_site' },
        { nowMs: T0 },
      );
      h.engine.plannedEffects['#crash'] = ['upload'];
      const clickSpy = vi
        .spyOn(h.engine, 'click')
        .mockRejectedValueOnce(new Error('engine click failed'));
      await expect(
        h.manager.performAction({
          session_id: session2.id,
          action: 'click',
          selector: '#crash',
          approval_id: once.id,
        }),
      ).rejects.toThrow('engine click failed');
      clickSpy.mockRestore();
      expect(h.gate.getById(once.id)?.consumed_at).toBeNull();
      const retried = await h.manager.performAction({
        session_id: session2.id,
        action: 'click',
        selector: '#crash',
        approval_id: once.id,
      });
      expect(retried.ok).toBe(true);
      expect(h.gate.getById(once.id)?.consumed_at).not.toBeNull();
      await h.manager.closeSession(session2.id);
    } finally {
      h.cleanup();
    }
  });

  it('runs human/user form submissions unblocked by the agent guarded-effect boundary', async () => {
    const h = createSiteHarness();
    try {
      grantSite(h, 'https://example.com', { task_id: 'run_site_b' });
      const session = await h.manager.openSession({
        runId: 'run_site_b',
        provider: 'server-headless',
        url: 'https://example.com/app',
        allowedDomains: ['example.com'],
      });
      h.engine.plannedEffects['#human-submit'] = ['form_submit', 'unsafe_http_method'];
      const submitted = await h.manager.performAction({
        session_id: session.id,
        action: 'click',
        selector: '#human-submit',
        actor: 'user',
      });
      expect(submitted.ok).toBe(true);
      expect(h.engine.clicked).toContain('#human-submit');

      // The same submitted effect from the agent still requires explicit authorization.
      await expect(
        h.manager.performAction({
          session_id: session.id,
          action: 'click',
          selector: '#human-submit',
        }),
      ).rejects.toMatchObject({ code: 'ERR_APPROVAL_REQUIRED' });
      expect(h.engine.clicked.filter((selector) => selector === '#human-submit')).toHaveLength(1);
      await h.manager.closeSession(session.id);
    } finally {
      h.cleanup();
    }
  });
});

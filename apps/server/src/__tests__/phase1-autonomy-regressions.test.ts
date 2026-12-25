import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ActionAuthorizer,
  AutonomyGrantStore,
  ApprovalGate,
  PermissionEngine,
  authorizeGoalWorkspaceCommit,
  buildApprovalAutonomyOffers,
  buildLegacyRememberGrant,
  buildProjectOffer,
  getRunPermissionSummary,
  listActiveAuthorizations,
} from '../approval/index.js';
import { createZipArchive, readZipArchive } from '../config/zip.js';
import {
  ensureGoalWorkspace,
  getGoalWorkspaceSnapshot,
  openAiloraDatabase,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import { exportBackupZip, planAndRestoreBackup } from '../interaction/backup.js';
import { RunStore } from '../orchestrator/index.js';
import { updateRunBrief } from '../orchestrator/brief-revisions.js';

function createGoalWorkspaceForTest(
  db: ReturnType<typeof openAiloraDatabase>,
  goalId: string,
  title = '项目',
  nowIso = new Date().toISOString(),
): void {
  db.prepare(
    `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
     VALUES (?, 'goal', NULL, ?, 'active', 'thread_main', ?, ?)`,
  ).run(goalId, title, nowIso, nowIso);
  withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId, nowIso }));
}

function insertTestRun(
  db: ReturnType<typeof openAiloraDatabase>,
  input: { readonly id: string; readonly status?: string; readonly goalId?: string | null },
): void {
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title, mode, status,
       goal_id, routine_id, created_at, updated_at
     ) VALUES (?, 'thread_main', ?, ?, ?, 'react', ?, ?, NULL, ?, ?)`,
  ).run(
    input.id,
    `idem_${input.id}`,
    `tr_${input.id}`,
    input.id,
    input.status ?? 'running',
    input.goalId ?? null,
    nowIso,
    nowIso,
  );
}

function setupDb() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_matrix', 'Matrix Device', 'web', 'pub', 'hash_matrix', ?, ?)`,
  ).run(nowIso, nowIso);
  const gate = new ApprovalGate(db);
  const store = new AutonomyGrantStore(db);
  const engine = new PermissionEngine({ approvalGate: gate });
  const authorizer = new ActionAuthorizer({ approvalGate: gate });
  return { db, gate, store, engine, authorizer };
}

describe('ADR-0083 unified autonomy grant permission matrix', () => {
  it('enforces read_source exact destinations, ask mode, max_actions, expiry, revoke and red lines', () => {
    const { db, store, engine } = setupDb();
    try {
      const now = Date.now();
      const grant = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['example.com'] },
          constraints: {},
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
        maxActions: 1,
      }).grant;
      const request = {
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        risk_tier: 'low' as const,
        run_id: 'run_rs',
        detail: { destinations: ['example.com'] },
        nowMs: now,
      };
      expect(engine.evaluate(request).outcome).toBe('allow');
      expect(store.getById(grant.id)?.used_count).toBe(1);
      expect(engine.evaluate(request).outcome).toBe('ask_user');
      const wrong = engine.evaluate({
        ...request,
        destination: 'other.example.com',
        detail: { destinations: ['other.example.com'] },
      });
      expect(wrong.outcome).toBe('ask_user');
      expect(store.getById(grant.id)?.used_count).toBe(1);

      const fresh = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['ask.example'] },
          constraints: {},
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      }).grant;
      const asked = engine.evaluate({
        ...request,
        destination: 'ask.example',
        detail: { destinations: ['ask.example'] },
        permission_mode: 'ask',
      });
      expect(asked.outcome).toBe('ask_user');
      expect(store.getById(fresh.id)?.used_count).toBe(0);
      const highRisk = engine.evaluate({
        ...request,
        destination: 'ask.example',
        detail: { destinations: ['ask.example'] },
        risk_tier: 'high',
      });
      expect(highRisk.outcome).toBe('ask_user');
      expect(store.getById(fresh.id)?.used_count).toBe(0);

      const shortLived = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['expire.example'] },
          constraints: {},
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: 1_000,
        expiresAt: new Date(2_000).toISOString(),
      }).grant;
      expect(shortLived.kind).toBe('read_source');
      expect(
        engine.evaluate({
          ...request,
          destination: 'expire.example',
          detail: { destinations: ['expire.example'] },
          nowMs: 3_000,
        }).outcome,
      ).toBe('ask_user');

      store.revoke(fresh.id, 'dev_matrix', now + 10);
      expect(
        engine.evaluate({
          ...request,
          destination: 'ask.example',
          detail: { destinations: ['ask.example'] },
        }).outcome,
      ).toBe('ask_user');
    } finally {
      db.close();
    }
  });

  it('enforces site, project, package_set, email scopes and protected boundaries', () => {
    const { db, store, engine } = setupDb();
    try {
      const now = Date.now();
      insertTestRun(db, { id: 'run_site', status: 'running' });
      store.createGrant({
        spec: {
          kind: 'site',
          scope: { connector: 'browser', origin: 'https://example.com' },
          constraints: { run_id: 'run_site', legacy_action_class: 'click' },
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      });
      const siteBase = {
        connector: 'browser',
        destination: 'https://example.com',
        risk_tier: 'medium' as const,
        run_id: 'run_site',
        nowMs: now,
      };
      expect(
        engine.evaluate({
          ...siteBase,
          use_case: 'browser_click',
          detail: { origin: 'https://example.com', action_class: 'click', effects: ['read_only'] },
        }).outcome,
      ).toBe('allow');
      expect(
        engine.evaluate({
          ...siteBase,
          use_case: 'browser_type',
          detail: { origin: 'https://example.com', action_class: 'type' },
        }).outcome,
      ).toBe('ask_user');
      expect(
        engine.evaluate({
          ...siteBase,
          run_id: 'run_other',
          use_case: 'browser_click',
          detail: { origin: 'https://example.com', action_class: 'click' },
        }).outcome,
      ).toBe('ask_user');
      expect(
        engine.evaluate({
          ...siteBase,
          destination: 'https://evil.example',
          use_case: 'browser_click',
          detail: { origin: 'https://evil.example', action_class: 'click' },
        }).outcome,
      ).toBe('ask_user');
      for (const useCase of [
        'browser_send',
        'browser_delete',
        'browser_fill_credential',
        'browser_purchase',
      ]) {
        expect(
          engine.evaluate({
            ...siteBase,
            use_case: useCase,
            risk_tier: useCase === 'browser_purchase' ? 'high' : 'medium',
            detail: { origin: 'https://example.com', action_class: 'click' },
          }).outcome,
          useCase,
        ).toBe('ask_user');
      }
      const taskSiteGrant = store.createGrant({
        spec: {
          kind: 'site',
          scope: { connector: 'browser', origin: 'https://task.example' },
          constraints: { task_id: 'run_site', legacy_action_class: 'click' },
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      }).grant;
      const taskSiteRequest = {
        ...siteBase,
        destination: 'https://task.example',
        use_case: 'browser_click',
        detail: {
          origin: 'https://task.example',
          action_class: 'click' as const,
          effects: ['read_only' as const],
        },
      };
      expect(engine.evaluate(taskSiteRequest).outcome).toBe('allow');
      db.prepare("UPDATE runs SET status = 'completed' WHERE id = 'run_site'").run();
      expect(engine.evaluate(taskSiteRequest).outcome).toBe('ask_user');
      expect(
        listActiveAuthorizations(db, { nowMs: now }).some((row) => row.id === taskSiteGrant.id),
      ).toBe(false);

      const projectGrant = store.createGrant({
        spec: {
          kind: 'project',
          scope: { target_kind: 'goal_workspace', goal_id: 'gol_1' },
          constraints: { allowed_subpaths: ['src'] },
        },
        sourceKind: 'routine_setup',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      }).grant;
      const projectBase = {
        connector: 'sandbox',
        risk_tier: 'medium' as const,
        run_id: 'run_proj',
        nowMs: now,
      };
      expect(
        engine.evaluate({
          ...projectBase,
          destination: 'goal:gol_1:src/a.ts',
          use_case: 'worker_shell_exec',
          capability_hint: 'project' as const,
          detail: { goal_id: 'gol_1', relative_path: 'src/a.ts' },
        }).outcome,
      ).toBe('allow');
      const outOfSubpath = engine.evaluate({
        ...projectBase,
        destination: 'goal:gol_1:docs/a.md',
        use_case: 'worker_shell_exec',
        capability_hint: 'project' as const,
        detail: { goal_id: 'gol_1', relative_path: 'docs/a.md' },
      });
      expect(outOfSubpath.outcome).toBe('deny');
      expect(outOfSubpath.reason_code).toBe('project_path_out_of_scope');
      expect(outOfSubpath.agent_feedback).toContain('outside the handed-over project scope');
      expect(
        engine.evaluate({
          ...projectBase,
          destination: 'goal:gol_2:src/a.ts',
          use_case: 'worker_shell_exec',
          capability_hint: 'project' as const,
          detail: { goal_id: 'gol_2', relative_path: 'src/a.ts' },
        }).outcome,
      ).toBe('ask_user');

      const identityA = `package:pnpm:demo@${'a'.repeat(16)}`;
      const identityB = `package:pnpm:demo@${'b'.repeat(16)}`;
      // ADR-0086: package_set grants are retired; creating one is rejected, historical rows
      // never participate in matching, and validated task-workspace package installs auto-allow
      // as own_workspace reversible build actions while invalid/unresolved requests fail closed.
      expect(() =>
        store.createGrant({
          spec: {
            kind: 'package_set',
            scope: { project_key: '', package_identity: identityA },
            constraints: {},
          },
          sourceKind: 'legacy_migration',
          actorDeviceId: 'dev_matrix',
          nowMs: now,
        }),
      ).toThrowError(/retired|package_set/i);
      const nowIso = new Date(now).toISOString();
      db.prepare(
        `INSERT INTO autonomy_grants (
           id, kind, scope_json, constraints_json, source_kind, source_ref,
           created_by_device_id, created_at, expires_at, max_actions, used_count
         ) VALUES ('ag_legacy_pkg', 'package_set', ?, '{}', 'legacy_migration', NULL, 'dev_matrix', ?, NULL, NULL, 0)`,
      ).run(JSON.stringify({ project_key: '', package_identity: identityA }), nowIso);
      const pkgBase = {
        connector: 'sandbox',
        destination: 'tasks/run_pkg',
        use_case: 'worker_package_install',
        risk_tier: 'low' as const,
        run_id: 'run_pkg',
        nowMs: now,
        detail: {
          package_identity: identityA,
          package_resolved: true,
        },
      };
      const pkgRetired = engine.evaluate(pkgBase);
      expect(pkgRetired.outcome).toBe('ask_user');
      expect(pkgRetired.grant_id).toBeUndefined();
      // Changed manifest or historical package_set never auto-allows retired worker_package_install;
      // build-time installs execute via worker_shell_exec / worker_build_run under own_workspace_reversible.
      const pkgChanged = engine.evaluate({
        ...pkgBase,
        detail: { package_identity: identityB, package_resolved: true },
      });
      expect(pkgChanged.outcome).toBe('ask_user');
      const ownShell = engine.evaluate({
        connector: 'sandbox',
        destination: 'tasks/run_pkg',
        use_case: 'worker_shell_exec',
        risk_tier: 'medium',
        run_id: 'run_pkg',
        nowMs: now,
      });
      expect(ownShell.outcome).toBe('allow');
      expect(ownShell.reason_code).toBe('own_workspace_reversible');
      // Unresolved manifest or cross-workspace target fails closed (never matched by historical package_set).
      expect(
        engine.evaluate({
          ...pkgBase,
          detail: { package_identity: identityA, package_resolved: false },
        }).outcome,
      ).toBe('ask_user');
      expect(
        engine.evaluate({
          ...pkgBase,
          destination: 'tasks/other_run',
          detail: { package_identity: identityA, package_resolved: true },
        }).outcome,
      ).toBe('ask_user');
      expect(
        engine.evaluate({
          ...pkgBase,
          destination: identityA,
          detail: { package_identity: identityA, package_resolved: true },
        }).outcome,
      ).toBe('ask_user');
      expect(
        engine.evaluate({
          ...pkgBase,
          detail: { package_identity: 'package:pnpm:demo@notdigest', package_resolved: true },
        }).outcome,
      ).toBe('ask_user');
      const historicalPkgRow = db
        .prepare('SELECT used_count FROM autonomy_grants WHERE id = ?')
        .get('ag_legacy_pkg') as { used_count: number };
      expect(historicalPkgRow.used_count).toBe(0);

      const baselineProject = store.createGrant({
        spec: buildProjectOffer({ goalId: 'gol_1' }).grant,
        sourceKind: 'routine_setup',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      }).grant;
      expect(baselineProject.kind).toBe('project');

      store.createGrant({
        spec: {
          kind: 'email_recipient',
          scope: { connector: 'email', account_id: 'acct_1', recipients: ['ok@example.com'] },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      });
      const emailBase = {
        connector: 'email',
        destination: 'ok@example.com',
        use_case: 'send_email',
        capability_hint: 'email_recipient' as const,
        risk_tier: 'medium' as const,
        run_id: 'run_email',
        nowMs: now,
        detail: {
          account_id: 'acct_1',
          recipients: ['ok@example.com'],
          attachments: false,
        },
      };
      expect(engine.evaluate(emailBase).outcome).toBe('allow');
      // ADR-0083 Phase 2: widening recipients or attachments beyond an existing email scope
      // is a deterministic scope denial (never auto-sent and never silently re-asked).
      expect(
        engine.evaluate({
          ...emailBase,
          destination: 'new@example.com',
          detail: { account_id: 'acct_1', recipients: ['new@example.com'], attachments: false },
        }).outcome,
      ).toBe('deny');
      expect(
        engine.evaluate({
          ...emailBase,
          detail: { account_id: 'acct_1', recipients: ['ok@example.com'], attachments: true },
        }).outcome,
      ).toBe('deny');
      const { capability_hint: _omitted, ...rawEmail } = emailBase;
      void _omitted;
      expect(engine.evaluate(rawEmail).outcome).toBe('allow');
      expect(
        engine.evaluate({
          ...pkgBase,
          use_case: 'worker_web_fetch',
          connector: 'http',
          destination: 'example.com',
          detail: { destinations: ['example.com'] },
        }).outcome,
      ).toBe('ask_user');
      expect(projectGrant.kind).toBe('project');
    } finally {
      db.close();
    }
  });

  it('generates offers server-side only, validates offer ownership, and rejects forged or widened decisions', () => {
    const { db, gate, store } = setupDb();
    try {
      const now = Date.now();
      const runId = new RunStore(db).spawnRun({
        schema_version: '1.0',
        idempotency_key: 'offer-run',
        trace_id: 'tr_offer_run',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: 'Offer run',
        intent: 'Offer run',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run.id;
      const readRequest = {
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        risk_tier: 'low' as const,
        run_id: runId,
      };
      const otherRequest = { ...readRequest, destination: 'other.example' };
      const highRequest = {
        connector: 'browser',
        destination: 'https://shop.example.com',
        use_case: 'browser_purchase',
        risk_tier: 'high' as const,
        run_id: runId,
      };
      const offers0 = buildApprovalAutonomyOffers(db, { ...readRequest, nowMs: now });
      expect(offers0.map((offer) => offer.kind)).toEqual(['read_source', 'read_source']);
      expect(
        offers0.some(
          (offer) =>
            offer.grant.kind === 'read_source' &&
            offer.grant.constraints.routine_id === undefined &&
            offer.grant.constraints.task_id === undefined,
        ),
      ).toBe(true);
      expect(
        offers0.some(
          (offer) =>
            offer.grant.kind === 'read_source' && offer.grant.constraints.task_id === runId,
        ),
      ).toBe(true);
      expect(buildApprovalAutonomyOffers(db, { ...highRequest, nowMs: now })).toEqual([]);
      expect(
        buildApprovalAutonomyOffers(db, { ...readRequest, risk_tier: 'high', nowMs: now }),
      ).toEqual([]);

      const pending = gate.createPendingApproval({
        runId,
        cardMessageId: 'msg_offer_1',
        connector: 'http',
        destination: 'example.com',
        useCase: 'worker_web_fetch',
        impactSummary: 'Read example.com',
        riskTier: 'low',
        nowMs: now,
        autonomyOffers: offers0,
      });
      expect(pending.autonomy_offers?.length).toBe(2);

      expect(() =>
        gate.decideApproval(
          pending.id,
          {
            decision: 'approve',
            remember_offer_id: 'off_does_not_exist',
            decided_by_device_id: 'dev_matrix',
          },
          { nowMs: now + 1 },
        ),
      ).toThrowError(/does not belong/);
      const otherPending = gate.createPendingApproval({
        runId,
        cardMessageId: 'msg_offer_2',
        connector: 'http',
        destination: 'other.example',
        useCase: 'worker_web_fetch',
        impactSummary: 'Read other.example',
        riskTier: 'low',
        nowMs: now,
        autonomyOffers: buildApprovalAutonomyOffers(db, { ...otherRequest, nowMs: now }),
      });
      expect(() =>
        gate.decideApproval(
          pending.id,
          {
            decision: 'approve',
            remember_offer_id: otherPending.autonomy_offers![0]!.offer_id,
            decided_by_device_id: 'dev_matrix',
          },
          { nowMs: now + 2 },
        ),
      ).toThrowError(/does not belong/);
      expect(gate.getById(pending.id)?.status).toBe('pending');
      expect(store.listAll().length).toBe(0);

      expect(() =>
        gate.decideApproval(
          pending.id,
          { decision: 'approve', scope: 'run', decided_by_device_id: 'dev_matrix' },
          { nowMs: now + 3 },
        ),
      ).toThrowError(/single-use/);
      expect(gate.getById(pending.id)?.status).toBe('pending');

      const longOffer = offers0.find(
        (offer) =>
          offer.grant.kind === 'read_source' &&
          offer.grant.constraints.routine_id === undefined &&
          offer.grant.constraints.task_id === undefined,
      )!;
      const decided = gate.decideApproval(
        pending.id,
        {
          decision: 'approve',
          remember_offer_id: longOffer.offer_id,
          decided_by_device_id: 'dev_matrix',
        },
        { nowMs: now + 4 },
      );
      expect(decided.status).toBe('approved');
      expect(decided.scope).toBe('once');
      const grants = store.listAll();
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({
        kind: 'read_source',
        source_kind: 'approval_remember',
        source_ref: pending.id,
      });
      expect(listActiveAuthorizations(db, { nowMs: now + 5 })).toHaveLength(1);

      const highApproval = gate.createPendingApproval({
        runId,
        cardMessageId: 'msg_offer_high',
        connector: 'browser',
        destination: 'https://shop.example.com',
        useCase: 'browser_purchase',
        impactSummary: 'Pay',
        riskTier: 'high',
        nowMs: now,
      });
      expect(highApproval.autonomy_offers).toBeUndefined();
      expect(() => buildLegacyRememberGrant(db, highApproval, 'scope', now)).toThrowError(
        /High-risk/,
      );

      const browserPending = gate.createPendingApproval({
        runId,
        cardMessageId: 'msg_offer_browser',
        connector: 'browser',
        destination: 'https://example.com',
        useCase: 'browser_click',
        impactSummary: 'Click',
        riskTier: 'medium',
        nowMs: now,
      });
      const legacy = buildLegacyRememberGrant(db, browserPending, 'browser_session', now);
      expect(legacy.spec).toMatchObject({
        kind: 'site',
        scope: { connector: 'browser', origin: 'https://example.com' },
        constraints: { run_id: runId, legacy_action_class: 'click' },
      });
    } finally {
      db.close();
    }
  });

  it('preserves human judgment criteria and declared checkpoints across brief steer revisions', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = new Date().toISOString();
      db.prepare(
        `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_brief', 'Brief Device', 'web', 'pub', 'hash_brief', ?, ?)`,
      ).run(nowIso, nowIso);
      const runStore = new RunStore(db);
      const runId = runStore.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'brief-merge-v1',
        trace_id: 'tr_brief_merge',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '写一篇随笔',
        intent: '写一篇随笔',
        acceptance_criteria: ['短文存在'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 1.0, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          human_judgment_criteria: ['文风温柔'],
          human_checkpoints: [{ id: 'tone-review', kind: 'aesthetic', title: '确认文风' }],
        },
      }).run.id;

      updateRunBrief({
        db,
        runId,
        createdBy: 'user',
        verificationBrief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          artifact_kinds: ['markdown_document'],
          flags: { user_intent_alignment: true },
        },
        instruction: '语气更克制',
        nowIso: '2026-12-24T01:00:00.000Z',
      });
      updateRunBrief({
        db,
        runId,
        createdBy: 'user',
        acceptanceCriteria: ['短文存在', '标题温柔'],
        verificationBrief: { flags: { dynamic_content: false } },
        instruction: '标题也改温柔些',
        nowIso: '2026-12-24T01:01:00.000Z',
      });

      const revisions = db
        .prepare(
          `SELECT version, brief_json, acceptance_criteria_json,
                  route_human_checkpoint_required, route_human_checkpoint_reasons_json
           FROM run_brief_revisions WHERE run_id = ? ORDER BY version ASC`,
        )
        .all(runId) as Array<{
        version: number;
        brief_json: string;
        acceptance_criteria_json: string;
        route_human_checkpoint_required: number;
        route_human_checkpoint_reasons_json: string;
      }>;
      expect(revisions.length).toBeGreaterThanOrEqual(3);
      const latest = revisions[revisions.length - 1]!;
      const latestBrief = JSON.parse(latest.brief_json) as Record<string, unknown>;
      expect(latestBrief['human_judgment_criteria']).toEqual(['文风温柔']);
      expect(latestBrief['human_checkpoints']).toEqual([
        { id: 'tone-review', kind: 'aesthetic', title: '确认文风' },
      ]);
      expect(latestBrief['flags']).toEqual({ dynamic_content: false });
      expect(latestBrief['deliverable_count']).toBe(1);
      expect(latestBrief['artifact_kind']).toBe('markdown_document');
      expect(latestBrief['artifact_kinds']).toEqual(['markdown_document']);
      expect(JSON.parse(latest.acceptance_criteria_json)).toEqual(['短文存在', '标题温柔']);
      expect(latest.route_human_checkpoint_required).toBe(1);
      expect(JSON.parse(latest.route_human_checkpoint_reasons_json)).toEqual(
        expect.arrayContaining(['declared_human_criteria', 'declared_checkpoint']),
      );
      const runRow = db
        .prepare('SELECT verification_brief_json, brief_version FROM runs WHERE id = ?')
        .get(runId) as { verification_brief_json: string; brief_version: number };
      const storedBrief = JSON.parse(runRow.verification_brief_json) as Record<string, unknown>;
      expect(storedBrief['human_judgment_criteria']).toEqual(['文风温柔']);
      expect(storedBrief['human_checkpoints']).toEqual([
        { id: 'tone-review', kind: 'aesthetic', title: '确认文风' },
      ]);
      expect(runRow.brief_version).toBe(latest.version);
    } finally {
      db.close();
    }
  });

  it('keeps legacy Goal remember_scope bound to the exact approved relative path', () => {
    const { db, gate, store, engine } = setupDb();
    try {
      const now = Date.now();
      createGoalWorkspaceForTest(db, 'gol_rem', '书稿');
      createGoalWorkspaceForTest(db, 'gol_other', '别的项目');
      insertTestRun(db, { id: 'run_rem', goalId: 'gol_rem' });
      const approval = gate.createPendingApproval({
        runId: 'run_rem',
        cardMessageId: 'msg_goal_rem',
        connector: 'sandbox',
        destination: 'goal:gol_rem:src/a.ts',
        useCase: 'worker_shell_exec',
        impactSummary: '写入项目文件',
        riskTier: 'medium',
        nowMs: now,
      });
      const legacy = buildLegacyRememberGrant(db, approval, 'scope', now);
      expect(legacy.spec.kind).toBe('project');
      if (legacy.spec.kind === 'project' && legacy.spec.scope.target_kind === 'goal_workspace') {
        expect(legacy.spec.scope.base_rel_path).toBe('src/a.ts');
      } else {
        throw new Error('expected goal_workspace project spec');
      }
      store.createGrant({
        spec: legacy.spec,
        sourceKind: 'approval_remember',
        sourceRef: approval.id,
        actorDeviceId: 'dev_matrix',
        nowMs: now + 1,
      });
      const base = {
        connector: 'sandbox',
        use_case: 'worker_shell_exec',
        risk_tier: 'medium' as const,
        run_id: 'run_rem',
        capability_hint: 'project' as const,
        nowMs: now + 2,
      };
      expect(
        engine.evaluate({
          ...base,
          destination: 'goal:gol_rem:src/a.ts',
          detail: { goal_id: 'gol_rem', relative_path: 'src/a.ts' },
        }).outcome,
      ).toBe('allow');
      const legacyOutOfPath = engine.evaluate({
        ...base,
        destination: 'goal:gol_rem:src/b.ts',
        detail: { goal_id: 'gol_rem', relative_path: 'src/b.ts' },
      });
      expect(legacyOutOfPath.outcome).toBe('deny');
      expect(legacyOutOfPath.reason_code).toBe('project_path_out_of_scope');
      const crossGoal = engine.evaluate({
        ...base,
        destination: 'goal:gol_other:src/a.ts',
        detail: { goal_id: 'gol_other', relative_path: 'src/a.ts' },
      });
      expect(crossGoal.outcome).toBe('deny');
      expect(crossGoal.reason_code).toBe('project_scope_mismatch');
    } finally {
      db.close();
    }
  });

  it('bounds routine read_source offers and expires terminal run-scoped read grants', () => {
    const { db, store, engine } = setupDb();
    try {
      const now = Date.now();
      insertTestRun(db, { id: 'run_read_active', status: 'running' });
      insertTestRun(db, { id: 'run_read_done', status: 'completed' });
      const routineOffers = buildApprovalAutonomyOffers(db, {
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        risk_tier: 'low',
        run_id: 'run_read_active',
        routine_id: 'rtn_read_1',
        nowMs: now,
      });
      const routineOffer = routineOffers.find(
        (offer) =>
          offer.grant.kind === 'read_source' && offer.grant.constraints.routine_id === 'rtn_read_1',
      );
      expect(routineOffer).toBeDefined();
      expect(routineOffer?.expires_at).toBe(new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString());
      expect(routineOffer?.max_actions).toBe(200);
      expect(routineOffer?.title_zh).toContain('例行');
      store.createGrantFromOffer({
        offer: routineOffer!,
        sourceKind: 'approval_remember',
        sourceRef: 'apr_routine_read',
        actorDeviceId: 'dev_matrix',
        nowMs: now + 1,
      });
      const routineViews = listActiveAuthorizations(db, { nowMs: now + 2 });
      const routineView = routineViews.find((view) => view.routine_id === 'rtn_read_1');
      expect(routineView).toBeDefined();
      expect(routineView?.max_actions).toBe(200);
      expect(routineView?.expires_at).toBe(routineOffer?.expires_at);

      const taskGrant = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['task.example'] },
          constraints: { task_id: 'run_read_active' },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_task_read',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      }).grant;
      expect(
        listActiveAuthorizations(db, { nowMs: now + 2 }).find((view) => view.id === taskGrant.id)
          ?.detail_zh,
      ).toContain('只在这次任务里有效');
      const taskRequest = {
        connector: 'http',
        destination: 'task.example',
        use_case: 'worker_web_fetch',
        risk_tier: 'low' as const,
        run_id: 'run_read_active',
        detail: { destinations: ['task.example'] },
        nowMs: now + 3,
      };
      expect(engine.evaluate(taskRequest).outcome).toBe('allow');
      db.prepare("UPDATE runs SET status = 'completed' WHERE id = 'run_read_active'").run();
      expect(engine.evaluate({ ...taskRequest, nowMs: now + 4 }).outcome).toBe('ask_user');
      expect(
        listActiveAuthorizations(db, { nowMs: now + 5 }).some((view) => view.id === taskGrant.id),
      ).toBe(false);

      insertTestRun(db, { id: 'run_read_done2', status: 'completed' });
      const doneGrant = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['done.example'] },
          constraints: { task_id: 'run_read_done2' },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_done_read',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      }).grant;
      expect(
        engine.evaluate({
          ...taskRequest,
          destination: 'done.example',
          run_id: 'run_read_done2',
          detail: { destinations: ['done.example'] },
        }).outcome,
      ).toBe('ask_user');
      expect(
        listActiveAuthorizations(db, { nowMs: now + 5 }).some((view) => view.id === doneGrant.id),
      ).toBe(false);
      const missingRunGrant = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['missing.example'] },
          constraints: { task_id: 'run_missing' },
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_missing_read',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      }).grant;
      expect(
        listActiveAuthorizations(db, { nowMs: now + 5 }).some(
          (view) => view.id === missingRunGrant.id,
        ),
      ).toBe(false);
    } finally {
      db.close();
    }
  });

  it('validates every path of a multi-file Goal commit before consuming approval or grant', () => {
    const { db, gate, store, authorizer } = setupDb();
    try {
      const now = Date.now();
      createGoalWorkspaceForTest(db, 'gol_mc', '多文件项目');
      insertTestRun(db, { id: 'run_mc', goalId: 'gol_mc', status: 'running' });
      const approval = gate.createPendingApproval({
        runId: 'run_mc',
        cardMessageId: 'msg_mc_approval',
        connector: 'sandbox',
        destination: 'goal:gol_mc:src/a.ts',
        useCase: 'worker_shell_exec',
        impactSummary: '写入项目文件 src/a.ts',
        riskTier: 'medium',
        nowMs: now,
      });
      gate.decideApproval(
        approval.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_matrix' },
        { nowMs: now + 1 },
      );
      const changes = [
        { path: 'src/a.ts', op: 'write' as const, content: 'a' },
        { path: 'src/b.ts', op: 'write' as const, content: 'b' },
      ];
      expect(() =>
        authorizeGoalWorkspaceCommit({
          db,
          authorizer,
          goalId: 'gol_mc',
          changes,
          useCase: 'worker_shell_exec',
          runId: 'run_mc',
          actor: 'worker:builtin',
          nowMs: now + 2,
        }),
      ).toThrowError(/single approval can only cover/);
      const approvalRow = db
        .prepare('SELECT status, consumed_at FROM approvals WHERE id = ?')
        .get(approval.id) as { status: string; consumed_at: string | null };
      expect(approvalRow).toEqual({ status: 'approved', consumed_at: null });
      expect(getGoalWorkspaceSnapshot(db, 'gol_mc').head_rev).toBe(0);
      // Retire the single-path approval so the next assertion isolates the partial-grant path.
      db.prepare('UPDATE approvals SET consumed_at = ? WHERE id = ?').run(
        new Date(now + 3).toISOString(),
        approval.id,
      );

      const pathGrant = store.createGrant({
        spec: {
          kind: 'project',
          scope: {
            target_kind: 'goal_workspace',
            goal_id: 'gol_mc',
            base_rel_path: 'src/a.ts',
          },
          constraints: {},
        },
        sourceKind: 'routine_setup',
        actorDeviceId: 'dev_matrix',
        nowMs: now + 3,
      }).grant;
      expect(() =>
        authorizeGoalWorkspaceCommit({
          db,
          authorizer,
          goalId: 'gol_mc',
          changes,
          useCase: 'worker_shell_exec',
          runId: 'run_mc',
          actor: 'worker:builtin',
          nowMs: now + 4,
        }),
      ).toThrowError(/outside the handed-over project scope/);
      expect(store.getById(pathGrant.id)?.used_count).toBe(0);

      const wholeGrant = store.createGrant({
        spec: {
          kind: 'project',
          scope: { target_kind: 'goal_workspace', goal_id: 'gol_mc' },
          constraints: {},
        },
        sourceKind: 'routine_setup',
        actorDeviceId: 'dev_matrix',
        nowMs: now + 6,
      }).grant;
      const authorized = authorizeGoalWorkspaceCommit({
        db,
        authorizer,
        goalId: 'gol_mc',
        changes,
        useCase: 'worker_shell_exec',
        runId: 'run_mc',
        actor: 'worker:builtin',
        nowMs: now + 7,
      });
      expect(authorized.source.mode).toBe('autonomy_grant');
      expect(authorized.relativePaths).toEqual(['src/a.ts', 'src/b.ts']);
      expect(store.getById(wholeGrant.id)?.used_count).toBe(1);
      expect(store.getById(pathGrant.id)?.used_count).toBe(0);
      expect(getGoalWorkspaceSnapshot(db, 'gol_mc').head_rev).toBe(0);
    } finally {
      db.close();
    }
  });

  it('localizes footprint approval summaries without internal Goal ids or Chinese labels in English', () => {
    const { db, gate } = setupDb();
    try {
      const now = Date.now();
      createGoalWorkspaceForTest(db, 'gol_fp', '我的书稿');
      insertTestRun(db, { id: 'run_fp', goalId: 'gol_fp', status: 'completed' });
      const approval = gate.createPendingApproval({
        runId: 'run_fp',
        cardMessageId: 'msg_fp_approval',
        connector: 'sandbox',
        destination: 'goal:gol_fp:docs/ch1.md',
        useCase: 'worker_shell_exec',
        impactSummary: '写入书稿章节',
        riskTier: 'medium',
        nowMs: now,
      });
      gate.decideApproval(
        approval.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_matrix' },
        { nowMs: now + 1 },
      );
      const summary = getRunPermissionSummary(db, 'run_fp');
      const event = summary.events.find((entry) => entry.summary_zh.includes('docs/ch1.md'));
      expect(event).toBeDefined();
      expect(event?.summary_zh).toContain('我的书稿');
      expect(event?.summary_zh).not.toContain('gol_fp');
      expect(event?.summary_en).toContain('a project file docs/ch1.md');
      expect(event?.summary_en).not.toContain('gol_fp');
      expect(event?.summary_en).not.toMatch(/[\u4e00-\u9fff]/);
      expect(summary.granted).toBe(1);
      expect(summary.asked).toBe(1);
    } finally {
      db.close();
    }
  });

  it('keeps long grants visible for revocation and ignores corrupted kind/scope rows', () => {
    const { db, store, engine } = setupDb();
    try {
      const now = Date.now();
      const recipients = Array.from(
        { length: 50 },
        (_, index) => `user${String(index).padStart(2, '0')}${'x'.repeat(180)}@example.com`,
      );
      store.createGrant({
        spec: {
          kind: 'email_recipient',
          scope: { connector: 'email', account_id: 'acct_long', recipients },
          constraints: {},
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      });
      const destinations = Array.from(
        { length: 50 },
        (_, index) => `${String(index).padStart(2, '0')}${'a'.repeat(200)}.example`,
      );
      store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations },
          constraints: {},
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      });
      const longOrigin = `https://${'sub.'.repeat(40)}example.com`;
      store.createGrant({
        spec: {
          kind: 'site',
          scope: { connector: 'browser', origin: longOrigin },
          constraints: {},
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      });
      const views = listActiveAuthorizations(db, { nowMs: now + 1 });
      expect(views).toHaveLength(3);
      for (const view of views) {
        expect(view.title_zh.length).toBeLessThanOrEqual(240);
        expect(view.title_en.length).toBeLessThanOrEqual(280);
        expect(view.detail_zh.length).toBeLessThanOrEqual(600);
        expect(view.detail_en.length).toBeLessThanOrEqual(700);
      }
      expect(views.find((view) => view.kind === 'email_recipient')?.title_zh).toContain('等 50 个');
      expect(views.find((view) => view.kind === 'read_source')?.title_zh).toContain('等 50 个');

      db.prepare(
        `INSERT INTO autonomy_grants (
           id, kind, scope_json, constraints_json, source_kind, created_at, used_count
         ) VALUES ('ag_bad_kind_scope', 'project', ?, '{}', 'legacy_migration', ?, 0)`,
      ).run(
        JSON.stringify({ connector: 'http', destinations: ['bad.example'] }),
        new Date(now).toISOString(),
      );
      expect(store.getById('ag_bad_kind_scope')).toBeNull();
      expect(() =>
        engine.evaluate({
          connector: 'sandbox',
          destination: 'goal:gol_bad:src/a.ts',
          use_case: 'worker_shell_exec',
          risk_tier: 'medium',
          run_id: 'run_bad',
          capability_hint: 'project',
          detail: { goal_id: 'gol_bad', relative_path: 'src/a.ts' },
          nowMs: now + 2,
        }),
      ).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('round-trips autonomy grants in backups, clears missing device FKs, and tolerates old backups', async () => {
    const srcDir = mkdtempSync(join(tmpdir(), 'ailora-aut-bak-src-'));
    const tgtDir = mkdtempSync(join(tmpdir(), 'ailora-aut-bak-tgt-'));
    const src = setupDb();
    const target = openAiloraDatabase({ dbPath: ':memory:' });
    const targetOld = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(target);
      runMigrations(targetOld);
      const now = Date.now();
      const created = src.store.createGrant({
        spec: {
          kind: 'email_recipient',
          scope: {
            connector: 'email',
            account_id: 'acct_bak',
            recipients: ['friend@example.com'],
          },
          constraints: { routine_id: 'rtn_bak' },
        },
        sourceKind: 'routine_setup',
        sourceRef: 'crd_bak',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
      }).grant;
      const backup = exportBackupZip(src.db, srcDir, ['settings']);
      const restored = await planAndRestoreBackup(
        target,
        tgtDir,
        { format: 'zip', zipBuffer: backup.buffer },
        false,
      );
      expect(restored.ok).toBe(true);
      const row = target
        .prepare(
          `SELECT kind, scope_json, constraints_json, source_kind, source_ref,
                  created_by_device_id, expires_at, max_actions, used_count
           FROM autonomy_grants WHERE id = ?`,
        )
        .get(created.id) as
        | {
            kind: string;
            scope_json: string;
            constraints_json: string;
            source_kind: string;
            source_ref: string | null;
            created_by_device_id: string | null;
            expires_at: string | null;
            max_actions: number | null;
            used_count: number;
          }
        | undefined;
      expect(row).toBeDefined();
      expect(row?.kind).toBe('email_recipient');
      expect(row?.source_kind).toBe('routine_setup');
      expect(row?.source_ref).toBe('crd_bak');
      expect(row?.created_by_device_id).toBeNull();
      expect(JSON.parse(row!.scope_json)).toMatchObject({
        connector: 'email',
        account_id: 'acct_bak',
        recipients: ['friend@example.com'],
      });
      expect(JSON.parse(row!.constraints_json)).toEqual({ routine_id: 'rtn_bak' });

      const entries = readZipArchive(backup.buffer).map((entry) => ({
        path: entry.path,
        data: Buffer.from(entry.data),
      }));
      const snapshotEntry = entries.find((entry) => entry.path === 'snapshot.json')!;
      const snapshot = JSON.parse(snapshotEntry.data.toString('utf8')) as {
        settings: Record<string, unknown>;
      };
      snapshot.settings['ui_prefs'] = {
        font_scale: 'compact',
        auto_approve_local_checkpoints: true,
      };
      delete snapshot.settings['autonomy_grants'];
      const nextSnapshot = JSON.stringify(snapshot);
      snapshotEntry.data = Buffer.from(nextSnapshot, 'utf8');
      const manifestEntry = entries.find((entry) => entry.path === 'manifest.json')!;
      const manifest = JSON.parse(manifestEntry.data.toString('utf8')) as Record<string, unknown>;
      manifest['snapshot_sha256'] = createHash('sha256').update(nextSnapshot, 'utf8').digest('hex');
      manifestEntry.data = Buffer.from(JSON.stringify(manifest), 'utf8');
      const oldBackup = createZipArchive(entries);
      const restoredOld = await planAndRestoreBackup(
        targetOld,
        tgtDir,
        { format: 'zip', zipBuffer: oldBackup },
        false,
      );
      expect(restoredOld.ok).toBe(true);
      const prefsRow = targetOld
        .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
        .get() as { value: string };
      const prefs = JSON.parse(prefsRow.value) as Record<string, unknown>;
      expect(prefs['font_scale']).toBe('compact');
      expect(prefs['auto_approve_local_checkpoints']).toBeUndefined();
      expect(
        (targetOld.prepare('SELECT COUNT(*) AS cnt FROM autonomy_grants').get() as { cnt: number })
          .cnt,
      ).toBe(0);
    } finally {
      src.db.close();
      target.close();
      targetOld.close();
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(tgtDir, { recursive: true, force: true });
    }
  });

  it('rejects legacy run/always approvals for every explicit approval_id path and dry-run', () => {
    const { db, gate, engine, authorizer } = setupDb();
    try {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const futureIso = new Date(now + 60 * 60 * 1000).toISOString();
      insertTestRun(db, { id: 'run_legacy', status: 'running' });
      const insert = db.prepare(
        `INSERT INTO approvals (
           id, run_id, card_message_id, connector, destination, use_case, impact_summary,
           scope, risk_tier, status, expires_at, created_at, decided_at
         ) VALUES (?, 'run_legacy', ?, ?, ?, ?, 'Legacy approval', ?, 'medium', 'approved', ?, ?, ?)`,
      );
      insert.run(
        'apr_legacy_always',
        'msg_legacy_always',
        'http',
        'legacy.example',
        'worker_web_fetch',
        'always',
        null,
        nowIso,
        nowIso,
      );
      insert.run(
        'apr_legacy_run',
        'msg_legacy_run',
        'browser',
        'https://legacy.example',
        'browser_click',
        'run',
        futureIso,
        nowIso,
        nowIso,
      );
      insert.run(
        'apr_legacy_pkg',
        'msg_legacy_pkg',
        'sandbox',
        `package:pnpm:legacy@${'c'.repeat(16)}`,
        'worker_package_install',
        'run',
        futureIso,
        nowIso,
        nowIso,
      );
      const cases = [
        {
          id: 'apr_legacy_always',
          request: {
            connector: 'http',
            destination: 'legacy.example',
            use_case: 'worker_web_fetch',
            risk_tier: 'medium' as const,
            run_id: 'run_legacy',
            nowMs: now,
          },
        },
        {
          id: 'apr_legacy_run',
          request: {
            connector: 'browser',
            destination: 'https://legacy.example',
            use_case: 'browser_click',
            risk_tier: 'medium' as const,
            run_id: 'run_legacy',
            detail: { origin: 'https://legacy.example', action_class: 'click' as const },
            nowMs: now,
          },
        },
        {
          id: 'apr_legacy_pkg',
          request: {
            connector: 'sandbox',
            destination: `package:pnpm:legacy@${'c'.repeat(16)}`,
            use_case: 'worker_package_install',
            risk_tier: 'medium' as const,
            run_id: 'run_legacy',
            detail: {
              package_identity: `package:pnpm:legacy@${'c'.repeat(16)}`,
              package_resolved: true,
            },
            nowMs: now,
          },
        },
      ];
      for (const item of cases) {
        expect(
          engine.evaluate({ ...item.request, approval_id: item.id, dry_run: true }).outcome,
          `${item.id} dry`,
        ).toBe('ask_user');
        expect(
          engine.evaluate({ ...item.request, approval_id: item.id }).outcome,
          `${item.id} live`,
        ).toBe('ask_user');
        expect(() => authorizer.authorize({ ...item.request, approval_id: item.id })).toThrowError(
          /Legacy run\/always approvals/,
        );
        expect(gate.getById(item.id)).toMatchObject({
          status: 'approved',
          scope: item.id === 'apr_legacy_always' ? 'always' : 'run',
          consumed_at: null,
        });
      }
      const consumed = db
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'approval.consumed'")
        .get() as { cnt: number };
      expect(consumed.cnt).toBe(0);
    } finally {
      db.close();
    }
  });

  it('does not merge exhausted grants and validates explicit approvals before read-policy fallback', () => {
    const { db, gate, store, engine } = setupDb();
    try {
      const now = Date.now();
      const first = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['exhaust.example'] },
          constraints: {},
        },
        sourceKind: 'legacy_migration',
        actorDeviceId: 'dev_matrix',
        nowMs: now,
        maxActions: 1,
      }).grant;
      expect(
        store.consumeMatch(
          {
            capability: 'read_source',
            connector: 'http',
            use_case: 'worker_web_fetch',
            destination: 'exhaust.example',
            run_id: 'run_exhaust',
            detail: { destinations: ['exhaust.example'] },
            nowMs: now + 1,
          },
          'test',
        )?.used_count,
      ).toBe(1);
      const refreshed = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['exhaust.example'] },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_new',
        actorDeviceId: 'dev_matrix',
        nowMs: now + 2,
      });
      expect(refreshed.merged).toBe(false);
      expect(refreshed.grant.id).not.toBe(first.id);

      insertTestRun(db, { id: 'run_policy', status: 'running' });
      const requestBase = {
        connector: 'http',
        destination: 'policy.example',
        use_case: 'worker_web_fetch',
        risk_tier: 'low' as const,
        run_id: 'run_policy',
        detail: { destinations: ['policy.example'], allow_default_read: true },
        nowMs: now + 3,
      };
      const invalid = engine.evaluate({ ...requestBase, approval_id: 'apr_missing' });
      expect(invalid.outcome).toBe('ask_user');
      expect(invalid.reason_code).toBe('approval_invalid');

      const approval = gate.createPendingApproval({
        runId: 'run_policy',
        cardMessageId: 'msg_policy',
        connector: 'http',
        destination: 'policy.example',
        useCase: 'worker_web_fetch',
        impactSummary: 'Read policy.example',
        riskTier: 'low',
        nowMs: now,
      });
      gate.decideApproval(
        approval.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_matrix' },
        { nowMs: now + 1 },
      );
      const explicit = engine.evaluate({
        ...requestBase,
        approval_id: approval.id,
        nowMs: now + 4,
      });
      expect(explicit.outcome).toBe('allow');
      expect(explicit.reason_code).toBe('approval_once');
      expect(
        (
          db.prepare('SELECT consumed_at FROM approvals WHERE id = ?').get(approval.id) as {
            consumed_at: string | null;
          }
        ).consumed_at,
      ).not.toBeNull();

      const policyApproval = gate.createPendingApproval({
        runId: 'run_policy',
        cardMessageId: 'msg_policy_2',
        connector: 'http',
        destination: 'policy2.example',
        useCase: 'worker_web_fetch',
        impactSummary: 'Read policy2.example',
        riskTier: 'low',
        nowMs: now,
      });
      gate.decideApproval(
        policyApproval.id,
        { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_matrix' },
        { nowMs: now + 1 },
      );
      const policy = engine.evaluate({
        ...requestBase,
        destination: 'policy2.example',
        detail: { destinations: ['policy2.example'], allow_default_read: true },
        nowMs: now + 5,
      });
      expect(policy.outcome).toBe('allow');
      expect(policy.reason_code).toBe('web_fetch_policy_auto');
      expect(
        (
          db.prepare('SELECT consumed_at FROM approvals WHERE id = ?').get(policyApproval.id) as {
            consumed_at: string | null;
          }
        ).consumed_at,
      ).not.toBeNull();
    } finally {
      db.close();
    }
  });
});

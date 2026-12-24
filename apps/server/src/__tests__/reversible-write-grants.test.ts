import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  formatApprovalDestinationLabel,
  isReversibleWriteGrantUseCase,
  parseReversibleWriteGrantDestination,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  ApprovalGate,
  AutonomyGrantStore,
  buildApprovalAutonomyOffers,
  buildApprovalCardPayload,
  listActiveAuthorizations,
  revokeAuthorization,
} from '../approval/index.js';
import {
  ensureGoalWorkspace,
  openAiloraDatabase,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';

const T0 = Date.parse('2026-12-18T10:00:00.000Z');
const NOW_ISO = new Date(T0).toISOString();

function setup() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
  ).run(NOW_ISO, NOW_ISO);
  db.prepare(
    `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
     VALUES ('gol_1', 'goal', NULL, '目标一', 'active', 'thread_main', ?, ?)`,
  ).run(NOW_ISO, NOW_ISO);
  return db;
}

describe('ADR-0067 / ADR-0083 Goal workspace exact target and project handover', () => {
  it('parses only exact goal-workspace destination bindings and rejects wildcards/traversal', () => {
    expect(parseReversibleWriteGrantDestination('goal:gol_1:docs/site')).toEqual({
      goal_id: 'gol_1',
      relative_path: 'docs/site',
    });
    for (const invalid of [
      'tasks/run_1',
      'goal:gol_1:',
      'goal::docs',
      'goal:gol 1:docs',
      'goal:gol_1:/etc',
      'goal:gol_1:../secret',
      'goal:gol_1:docs/../secret',
      'goal:gol_1:*',
      'goal:gol_1:docs/**',
      'goal:gol_1:docs?x=1',
      'goal:gol_1:docs#frag',
      'goal:gol_1:docs\\site',
      'goal:gol_1:docs//site',
      'goal:gol_1:docs:%2e%2e',
      'goal:gol_1:C:/docs',
    ]) {
      expect(parseReversibleWriteGrantDestination(invalid), invalid).toBeNull();
    }
    expect(isReversibleWriteGrantUseCase('worker_shell_exec')).toBe(true);
    expect(isReversibleWriteGrantUseCase('worker_package_install')).toBe(false);
    expect(formatApprovalDestinationLabel('worker_shell_exec', 'goal:gol_1:docs', 'zh')).toBe(
      '关注目标工作区 gol_1 · docs',
    );
    expect(formatApprovalDestinationLabel('worker_shell_exec', 'goal:gol_1:docs', 'en')).toBe(
      'Goal workspace gol_1 · docs',
    );
  });

  it('fails closed before any authorization when the Goal workspace target is not active/canonical', () => {
    const db = setup();
    try {
      const authorizer = new ActionAuthorizer({ approvalGate: new ApprovalGate(db) });
      const request = {
        connector: 'sandbox',
        destination: 'goal:gol_1:docs',
        use_case: 'worker_shell_exec',
        run_id: 'run_1',
        risk_tier: 'medium' as const,
        capability_hint: 'project' as const,
        detail: { goal_id: 'gol_1', relative_path: 'docs' },
      };
      expect(() => authorizer.authorize(request)).toThrowError(AiloraError);
      expect(() => authorizer.authorize(request)).toThrowError(/Approval is required/i);

      // Without a matching grant/approval, the Goal commit path asks rather than allowing.
      withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId: 'gol_1', nowIso: NOW_ISO }));
      expect(() => authorizer.authorize(request)).toThrowError(/Approval is required/i);

      // Red-line actions never match a project/site/read grant even if rows exist.
      const grants = new AutonomyGrantStore(db);
      grants.createGrant({
        spec: {
          kind: 'project',
          scope: { target_kind: 'goal_workspace', goal_id: 'gol_1' },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        actorDeviceId: 'dev_test',
        nowMs: T0,
      });
      const engine = authorizer.getEngine();
      for (const useCase of ['browser_payment', 'worker_payment', 'browser_delete', 'email_send']) {
        const decision = engine.evaluate({
          connector: useCase.startsWith('browser_') ? 'browser' : 'sandbox',
          destination: useCase.startsWith('browser_')
            ? 'https://shop.example.com'
            : 'goal:gol_1:docs',
          use_case: useCase,
          run_id: 'run_red',
          risk_tier: 'high',
          capability_hint: 'project',
          detail: { goal_id: 'gol_1', relative_path: 'docs' },
          nowMs: T0,
        });
        expect(decision.outcome, useCase).toBe('ask_user');
        expect(decision.source, useCase).toBeUndefined();
      }
      expect(
        buildApprovalAutonomyOffers(db, {
          connector: 'browser',
          destination: 'https://shop.example.com',
          use_case: 'browser_purchase',
          risk_tier: 'high',
          run_id: 'run_red',
          nowMs: T0,
        }),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('creates, audits, projects, authorizes and revokes a Goal project handover', () => {
    const db = setup();
    try {
      withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId: 'gol_1', nowIso: NOW_ISO }));
      const store = new AutonomyGrantStore(db);
      const created = store.createGrant({
        spec: {
          kind: 'project',
          scope: { target_kind: 'goal_workspace', goal_id: 'gol_1' },
          constraints: {},
        },
        sourceKind: 'approval_remember',
        sourceRef: 'apr_write',
        actorDeviceId: 'dev_test',
        nowMs: T0,
      });
      expect(created.merged).toBe(false);
      expect(created.grant.kind).toBe('project');

      const createdAudit = db
        .prepare(
          `SELECT metadata_json FROM audit_logs
           WHERE action = 'autonomy_grant.created' AND target_ref = ?`,
        )
        .get(created.grant.id) as { metadata_json: string };
      expect(JSON.parse(createdAudit.metadata_json)).toMatchObject({
        kind: 'project',
        scope: { target_kind: 'goal_workspace', goal_id: 'gol_1' },
        source_kind: 'approval_remember',
      });

      const card = buildApprovalCardPayload({
        cardId: 'card_write',
        cardMessageId: 'msg_write',
        approvalId: 'apr_write',
        threadId: 'thread_main',
        runId: 'run_1',
        title: 'Write goal workspace',
        prompt: 'Write goal workspace',
        connector: 'sandbox',
        destination: 'goal:gol_1:docs',
        riskTier: 'medium',
        expiresAt: NOW_ISO,
        useCase: 'worker_shell_exec',
        autonomyOffers: buildApprovalAutonomyOffers(db, {
          connector: 'sandbox',
          destination: 'goal:gol_1:docs',
          use_case: 'worker_shell_exec',
          risk_tier: 'medium',
          run_id: 'run_1',
          nowMs: T0,
        }),
      });
      expect(card['allow_reversible_write_grant']).toBeUndefined();
      expect(card['autonomy_offers']).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'project',
            grant: expect.objectContaining({ kind: 'project' }),
          }),
        ]),
      );

      const listed = listActiveAuthorizations(db, { nowMs: T0 }).find(
        (entry) => entry.id === created.grant.id,
      );
      expect(listed).toBeDefined();
      expect(listed?.kind).toBe('project');
      expect(listed?.title_zh).toContain('项目 · 目标一');
      expect(listed?.detail_zh).toContain('项目：目标一');

      const authorizer = new ActionAuthorizer({ approvalGate: new ApprovalGate(db) });
      const source = authorizer.authorize({
        connector: 'sandbox',
        destination: 'goal:gol_1:docs',
        use_case: 'worker_shell_exec',
        run_id: 'run_1',
        risk_tier: 'medium',
        capability_hint: 'project',
        detail: { goal_id: 'gol_1', relative_path: 'docs' },
        nowMs: T0,
      });
      expect(source.mode).toBe('autonomy_grant');
      if (source.mode === 'autonomy_grant') {
        expect(source.grant.kind).toBe('project');
        expect(source.grant.id).toBe(created.grant.id);
      }
      const usedAudit = db
        .prepare(
          `SELECT metadata_json FROM audit_logs
           WHERE action = 'permission.auto_allowed' AND target_ref = ?`,
        )
        .get(created.grant.id) as { metadata_json: string };
      expect(JSON.parse(usedAudit.metadata_json)).toMatchObject({
        reason_code: 'autonomy_grant',
        grant_id: created.grant.id,
        kind: 'project',
        run_id: 'run_1',
      });
      const afterUse = store.getById(created.grant.id);
      expect(afterUse?.used_count).toBe(1);

      const revoked = revokeAuthorization({
        db,
        id: created.grant.id,
        actor: 'dev_test',
        nowMs: T0 + 1,
      });
      expect(revoked.kind).toBe('autonomy_grant');
      expect(() =>
        authorizer.authorize({
          connector: 'sandbox',
          destination: 'goal:gol_1:docs',
          use_case: 'worker_shell_exec',
          run_id: 'run_2',
          risk_tier: 'medium',
          capability_hint: 'project',
          detail: { goal_id: 'gol_1', relative_path: 'docs' },
          nowMs: T0 + 2,
        }),
      ).toThrowError(/Approval is required/i);
    } finally {
      db.close();
    }
  });
});

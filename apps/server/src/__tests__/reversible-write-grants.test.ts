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
  PreapprovalStore,
  buildApprovalCardPayload,
  listActiveAuthorizations,
  revokeAuthorization,
  type BoundReversibleWriteGrantTarget,
  type ReversibleWriteTargetResolver,
} from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';

const T0 = Date.parse('2026-12-18T10:00:00.000Z');
const NOW_ISO = new Date(T0).toISOString();

function setup() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
  ).run(NOW_ISO, NOW_ISO);
  return db;
}

const exactTarget: BoundReversibleWriteGrantTarget = {
  connector: 'sandbox',
  destination: 'goal:gol_1:docs',
  use_case: 'worker_shell_exec',
  goal_id: 'gol_1',
  relative_path: 'docs',
};

const exactResolver: ReversibleWriteTargetResolver = {
  resolve: (input) =>
    input.connector === exactTarget.connector &&
    input.destination === exactTarget.destination &&
    input.use_case === exactTarget.use_case
      ? exactTarget
      : null,
};

describe('ADR-0067 E2-1 reversible-write grant framework', () => {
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
    expect(formatApprovalDestinationLabel('worker_shell_exec', exactTarget.destination, 'zh')).toBe(
      '关注目标工作区 gol_1 · docs',
    );
    expect(formatApprovalDestinationLabel('worker_shell_exec', exactTarget.destination, 'en')).toBe(
      'Goal workspace gol_1 · docs',
    );
  });

  it('denies reversible-write grants when no active exact Goal workspace target exists', () => {
    const db = setup();
    try {
      const store = new PreapprovalStore(db);
      const gate = new ApprovalGate(db);
      const authorizer = new ActionAuthorizer({ approvalGate: gate, preapprovalStore: store });
      const request = {
        connector: 'sandbox',
        destination: 'goal:gol_1:docs',
        use_case: 'worker_shell_exec',
        run_id: 'run_1',
        risk_tier: 'medium' as const,
      };
      expect(PreapprovalStore.isReversibleWriteGrantCandidate('worker_shell_exec')).toBe(true);
      expect(PreapprovalStore.isGrantableCapabilityUseCase('worker_shell_exec')).toBe(false);
      expect(store.isGrantableCapabilityAction(request)).toBe(false);
      expect(() => store.createCapabilityGrant(request)).toThrowError(
        /require an active Goal workspace target matching the exact destination/i,
      );
      expect(() => PreapprovalStore.validateCapabilityGrantTarget(request)).toThrowError(
        /require an active Goal workspace target matching the exact destination/i,
      );
      expect(() =>
        PreapprovalStore.validateCapabilityGrantTarget({
          ...request,
          destination: 'goal:gol_1:../escape',
        }),
      ).toThrowError(/exact goal workspace destination binding/i);
      expect(store.consumeCapabilityGrant({ ...request, runId: 'run_1' })).toBeNull();

      // Even a pre-existing/seeded row never authorizes while the production resolver finds no
      // matching active Goal workspace target.
      db.prepare(
        `INSERT INTO capability_grants (
           id, connector, destination, use_case, source_approval_id,
           granted_by_device_id, created_at, updated_at, revoked_at, use_count, last_used_at
         ) VALUES ('cap_seeded_write', 'sandbox', 'goal:gol_1:docs', 'worker_shell_exec',
           NULL, NULL, ?, ?, NULL, 0, NULL)`,
      ).run(NOW_ISO, NOW_ISO);
      expect(store.consumeCapabilityGrant({ ...request, runId: 'run_1' })).toBeNull();
      expect(() => authorizer.authorize(request)).toThrowError(AiloraError);
      expect(() => authorizer.authorize(request)).toThrowError(/Approval is required/i);

      // Existing red lines are unchanged.
      expect(PreapprovalStore.isGrantableCapabilityUseCase('browser_payment')).toBe(false);
      expect(PreapprovalStore.isReversibleWriteGrantCandidate('browser_payment')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('binds, audits, projects, authorizes and revokes a future target when a resolver is injected', () => {
    const db = setup();
    try {
      const store = new PreapprovalStore(db, exactResolver);
      expect(store.isGrantableCapabilityAction(exactTarget)).toBe(true);
      expect(
        store.isGrantableCapabilityAction({ ...exactTarget, destination: 'goal:gol_1:other' }),
      ).toBe(false);
      expect(store.isGrantableCapabilityAction({ ...exactTarget, connector: 'http' })).toBe(false);

      const created = store.createCapabilityGrant({
        connector: exactTarget.connector,
        destination: exactTarget.destination,
        use_case: exactTarget.use_case,
        actorDeviceId: 'dev_test',
        nowMs: T0,
      });
      expect(created.merged).toBe(false);
      expect(created.reversibleWriteTarget?.goal_id).toBe('gol_1');
      expect(created.grant.use_case).toBe('worker_shell_exec');

      const createdAudit = db
        .prepare(
          `SELECT metadata_json FROM audit_logs
           WHERE action = 'capability_grant.created' AND target_ref = ?`,
        )
        .get(created.grant.id) as { metadata_json: string };
      expect(JSON.parse(createdAudit.metadata_json)).toMatchObject({
        connector: 'sandbox',
        destination: 'goal:gol_1:docs',
        use_case: 'worker_shell_exec',
        target_binding: { goal_id: 'gol_1', relative_path: 'docs' },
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
        destination: exactTarget.destination,
        riskTier: 'medium',
        expiresAt: NOW_ISO,
        useCase: 'worker_shell_exec',
        allowReversibleWriteGrant: true,
      });
      expect(card['allow_reversible_write_grant']).toBe(true);
      expect(card['allow_scope_grant']).toBeUndefined();

      const listed = listActiveAuthorizations(db).find((entry) => entry.id === created.grant.id);
      expect(listed).toBeDefined();
      expect(listed?.kind).toBe('capability_grant');
      expect(listed?.destination_label_zh).toBe('关注目标工作区 gol_1 · docs');
      expect(listed?.destination_label_en).toBe('Goal workspace gol_1 · docs');

      const authorizer = new ActionAuthorizer({
        approvalGate: new ApprovalGate(db),
        preapprovalStore: store,
      });
      const source = authorizer.authorize({
        connector: exactTarget.connector,
        destination: exactTarget.destination,
        use_case: exactTarget.use_case,
        run_id: 'run_1',
        risk_tier: 'medium',
        nowMs: T0,
      });
      expect(source.mode).toBe('capability_grant');
      if (source.mode === 'capability_grant') {
        expect(source.reversible_write_target).toEqual(exactTarget);
      }
      const usedAudit = db
        .prepare(
          `SELECT metadata_json FROM audit_logs
           WHERE action = 'capability_grant.used' AND target_ref = ?`,
        )
        .get(created.grant.id) as { metadata_json: string };
      expect(JSON.parse(usedAudit.metadata_json)).toMatchObject({
        run_id: 'run_1',
        use_count: 1,
        target_binding: { goal_id: 'gol_1', relative_path: 'docs' },
      });

      const revoked = revokeAuthorization({
        db,
        id: created.grant.id,
        actor: 'dev_test',
        nowMs: T0 + 1,
      });
      expect(revoked.kind).toBe('capability_grant');
      expect(
        store.consumeCapabilityGrant({
          connector: exactTarget.connector,
          destination: exactTarget.destination,
          use_case: exactTarget.use_case,
          runId: 'run_2',
        }),
      ).toBeNull();
    } finally {
      db.close();
    }
  });
});

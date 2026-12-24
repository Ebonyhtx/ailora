import { describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import { ApprovalGate, createPolicyGatedLinkChecker } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';

function seedRunAndDevice(
  db: ReturnType<typeof openAiloraDatabase>,
  ids: { runId: string; deviceId: string },
) {
  const now = '2026-12-12T10:00:00.000Z';
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
       VALUES (?, 'Desk Browser', 'web', 'pk-1', ?, ?, ?)`,
    ).run(ids.deviceId, `hash-${ids.deviceId}`, now, now);

    db.prepare(
      `INSERT INTO runs (
         id, thread_id, mode, title, status, durability,
         max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
       ) VALUES (?, 'thread_main', 'react', 'Test Run', 'awaiting_approval', 'async', 12, 1.0, 60000, ?, 'tr-1', ?, ?)`,
    ).run(ids.runId, `idem-${ids.runId}`, now, now);
  });
}

describe('apps/server ApprovalGate', () => {
  it('enforces 4-tuple exact verification, single-use once consumption, and high-risk restrictions', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      seedRunAndDevice(db, { runId: 'run-1', deviceId: 'dev-1' });
      const gate = new ApprovalGate(db);
      const t0 = Date.parse('2026-12-12T10:00:00.000Z');

      expect(() =>
        gate.createPendingApproval({
          runId: 'run-1',
          cardMessageId: 'msg-1',
          connector: 'stripe',
          destination: 'api.stripe.com',
          useCase: 'payment',
          impactSummary: 'Charge $5',
          scope: 'always',
          riskTier: 'high',
          nowMs: t0,
        }),
      ).toThrowError(AiloraError);

      expect(() =>
        gate.createPendingApproval({
          runId: 'run-1',
          cardMessageId: 'msg-1',
          connector: 'email',
          destination: '*@example.com',
          useCase: 'send',
          impactSummary: 'Wildcard email',
          riskTier: 'medium',
          nowMs: t0,
        }),
      ).toThrowError(AiloraError);

      const pending = gate.createPendingApproval({
        runId: 'run-1',
        cardMessageId: 'msg-2',
        idempotencyKey: 'apr-idem-1',
        connector: 'email',
        destination: 'alice@example.com',
        useCase: 'send_reply',
        impactSummary: 'Send reply to Alice',
        scope: 'once',
        riskTier: 'high',
        nowMs: t0,
      });

      // ADR-0069: client-supplied biometric booleans are untrusted input and rejected by the
      // strict decision schema; high-risk approval no longer depends on the flag.
      const clientBiometricInput = {
        decision: 'approve',
        decided_by_device_id: 'dev-1',
        biometric_verified: true,
      };
      expect(() =>
        gate.decideApproval(pending.id, clientBiometricInput as never, { nowMs: t0 + 1000 }),
      ).toThrowError(AiloraError);
      expect(gate.getById(pending.id)?.status).toBe('pending');

      // Simulate a legacy pending row that still stores 1; the new decision resets it to 0.
      db.prepare('UPDATE approvals SET biometric_verified = 1 WHERE id = ?').run(pending.id);
      const approved = gate.decideApproval(
        pending.id,
        { decision: 'approve', decided_by_device_id: 'dev-1' },
        { nowMs: t0 + 2000 },
      );
      expect(approved.status).toBe('approved');
      const decidedRow = db
        .prepare('SELECT status, biometric_verified FROM approvals WHERE id = ?')
        .get(pending.id) as { status: string; biometric_verified: number };
      expect(decidedRow).toEqual({ status: 'approved', biometric_verified: 0 });

      // Mismatched destination fails closed without consuming
      expect(() =>
        gate.verifyAndConsumeGrant(pending.id, {
          connector: 'email',
          destination: 'bob@example.com',
          use_case: 'send_reply',
          run_id: 'run-1',
          nowMs: t0 + 3000,
        }),
      ).toThrowError(AiloraError);

      // Matching 4-tuple succeeds once, then replay is rejected
      const consumed = gate.verifyAndConsumeGrant(pending.id, {
        connector: 'email',
        destination: 'alice@example.com',
        use_case: 'send_reply',
        run_id: 'run-1',
        nowMs: t0 + 4000,
      });
      expect(consumed.consumed_at).not.toBeNull();

      let replayedError: unknown = null;
      try {
        gate.verifyAndConsumeGrant(pending.id, {
          connector: 'email',
          destination: 'alice@example.com',
          use_case: 'send_reply',
          run_id: 'run-1',
          nowMs: t0 + 5000,
        });
      } catch (err) {
        replayedError = err;
      }
      expect(replayedError).toBeInstanceOf(AiloraError);
      expect((replayedError as AiloraError).code).toBe('ERR_APPROVAL_DENIED');
      expect((replayedError as AiloraError).details).toMatchObject({
        reason_code: 'approval_invalid',
        approval_id: pending.id,
      });

      const events = db.prepare('SELECT event_type FROM event_log ORDER BY seq').all() as Array<{
        event_type: string;
      }>;
      expect(events.some((e) => e.event_type === 'card.updated')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('expires stale pending approvals fail-closed', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      seedRunAndDevice(db, { runId: 'run-2', deviceId: 'dev-2' });
      const gate = new ApprovalGate(db);
      const t0 = Date.parse('2026-12-12T10:00:00.000Z');

      const pending = gate.createPendingApproval({
        runId: 'run-2',
        cardMessageId: 'msg-exp',
        connector: 'github',
        destination: 'Ebonyhtx/ailora',
        useCase: 'open_issue',
        impactSummary: 'Open issue',
        scope: 'once',
        riskTier: 'medium',
        expiresAt: '2026-12-12T10:05:00.000Z',
        nowMs: t0,
      });

      expect(() =>
        gate.decideApproval(
          pending.id,
          { decision: 'approve', decided_by_device_id: 'dev-2' },
          { nowMs: Date.parse('2026-12-12T10:06:00.000Z') },
        ),
      ).toThrowError(AiloraError);

      expect(gate.getById(pending.id)?.status).toBe('expired');
    } finally {
      db.close();
    }
  });

  it('gates Watch link checks behind the web_fetch approval policy and classifies timeouts', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      withImmediateTx(db, () => {
        db.prepare(
          "INSERT OR REPLACE INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)",
        ).run(
          JSON.stringify({
            web_fetch: 'ask',
            external_message: 'always_ask',
            payment_and_delete: 'always_once',
          }),
          new Date().toISOString(),
        );
      });
      let requests = 0;
      const blockedChecker = createPolicyGatedLinkChecker(db, async () => {
        requests += 1;
        return { status: 200 };
      });
      expect(await blockedChecker('https://example.com')).toMatchObject({
        ok: false,
        unavailable: true,
        error: 'web_fetch_policy_requires_approval',
      });
      expect(requests).toBe(0);

      withImmediateTx(db, () => {
        db.prepare(
          "INSERT OR REPLACE INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)",
        ).run(
          JSON.stringify({
            web_fetch: 'auto',
            external_message: 'always_ask',
            payment_and_delete: 'always_once',
          }),
          new Date().toISOString(),
        );
      });
      const timeoutChecker = createPolicyGatedLinkChecker(db, async () => {
        const err = new Error('upstream timed out');
        err.name = 'Error';
        throw err;
      });
      expect(await timeoutChecker('https://example.com')).toMatchObject({
        ok: false,
        unavailable: true,
      });
      const okChecker = createPolicyGatedLinkChecker(db, async () => ({ status: 200 }));
      expect(await okChecker('https://example.com')).toMatchObject({ ok: true, status: 200 });
      const notFoundChecker = createPolicyGatedLinkChecker(db, async () => ({ status: 404 }));
      expect(await notFoundChecker('https://example.com/missing')).toMatchObject({
        ok: false,
        status: 404,
      });
    } finally {
      db.close();
    }
  });
});

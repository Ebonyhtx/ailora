import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  ActionAuthorizer,
  ApprovalGate,
  AutonomyGrantStore,
  PreapprovalStore,
  buildApprovalAutonomyOffers,
} from '../approval/index.js';
import type { EmailConnector, HostHttpConnector } from '../capabilities/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  RunWorker,
  RoutineScheduler,
  RunStore,
  createSqliteFallbackDeskBridge,
} from '../orchestrator/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { BuiltinGeneralWorkerAdapter, WorkerRegistry } from '../worker/index.js';

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const USAGE = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function textResponse(text: string): MockResponse {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: USAGE,
    warnings: [],
  };
}

function toolResponse(toolName: string, input: unknown, id = `tc_${toolName}`): MockResponse {
  return {
    content: [
      {
        type: 'tool-call',
        toolCallId: id,
        toolName,
        input: JSON.stringify(input),
      },
    ],
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage: USAGE,
    warnings: [],
  };
}

describe('ADR-0031 scoped routine pre-approvals', () => {
  it('consumes routine-bound read-source grants atomically, caps actions, and respects ask/revoke', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      db.prepare(
        `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO routines (id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at)
         VALUES ('rtn_scope', 'Daily read', '@daily', NULL, '{}', 'run_once', 1, ?, ?)`,
      ).run(nowIso, nowIso);
      const store = new AutonomyGrantStore(db);
      const gate = new ApprovalGate(db);
      const authorizer = new ActionAuthorizer({ approvalGate: gate });
      const expires = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
      const pre = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['example.com'] },
          constraints: { routine_id: 'rtn_scope' },
        },
        sourceKind: 'routine_setup',
        sourceRef: 'rtn_scope',
        actorDeviceId: 'dev_test',
        nowMs,
        expiresAt: expires,
        maxActions: 2,
      }).grant;
      expect(pre.kind).toBe('read_source');
      expect(pre.constraints).toMatchObject({ routine_id: 'rtn_scope' });
      expect(pre.max_actions).toBe(2);
      expect(pre.used_count).toBe(0);

      const first = authorizer.authorize({
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        run_id: 'run_1',
        routine_id: 'rtn_scope',
        permission_mode: 'auto',
        nowMs,
      });
      expect(first.mode).toBe('autonomy_grant');
      const second = authorizer.authorize({
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        run_id: 'run_2',
        routine_id: 'rtn_scope',
        permission_mode: 'auto',
        nowMs: nowMs + 1000,
      });
      expect(second.mode).toBe('autonomy_grant');
      expect(store.getById(pre.id)?.used_count).toBe(2);

      // Action cap reached -> fails closed with a structured approval request.
      expect(() =>
        authorizer.authorize({
          connector: 'http',
          destination: 'example.com',
          use_case: 'worker_web_fetch',
          run_id: 'run_3',
          routine_id: 'rtn_scope',
          permission_mode: 'auto',
          nowMs: nowMs + 2000,
        }),
      ).toThrowError(/Approval is required/);

      // Permission mode "ask" never auto-consumes even when a grant exists.
      const fresh = store.createGrant({
        spec: {
          kind: 'read_source',
          scope: { connector: 'http', destinations: ['example.org'] },
          constraints: { routine_id: 'rtn_scope' },
        },
        sourceKind: 'routine_setup',
        sourceRef: 'rtn_scope',
        actorDeviceId: 'dev_test',
        nowMs,
        expiresAt: expires,
      }).grant;
      expect(() =>
        authorizer.authorize({
          connector: 'http',
          destination: 'example.org',
          use_case: 'worker_web_fetch',
          run_id: 'run_ask',
          routine_id: 'rtn_scope',
          permission_mode: 'ask',
          nowMs: nowMs + 3000,
        }),
      ).toThrowError(/Approval is required/);
      expect(store.getById(fresh.id)?.used_count).toBe(0);

      // Revocation stops future use immediately.
      store.revoke(fresh.id, 'dev_test', nowMs + 4000);
      expect(() =>
        authorizer.authorize({
          connector: 'http',
          destination: 'example.org',
          use_case: 'worker_web_fetch',
          run_id: 'run_revoked',
          routine_id: 'rtn_scope',
          permission_mode: 'auto',
          nowMs: nowMs + 5000,
        }),
      ).toThrowError(/Approval is required/);

      // Safety red lines and payments never match grants or produce offers; they always ask.
      const engine = authorizer.getEngine();
      for (const request of [
        {
          connector: 'browser',
          destination: 'https://shop.example.com',
          use_case: 'browser_purchase',
          risk_tier: 'high' as const,
        },
        {
          connector: 'email',
          destination: 'friend@example.com',
          use_case: 'send_email',
          risk_tier: 'high' as const,
        },
        {
          connector: 'browser',
          destination: 'https://example.com',
          use_case: 'browser_delete',
          risk_tier: 'high' as const,
        },
      ]) {
        const decision = engine.evaluate({
          ...request,
          run_id: 'run_red',
          routine_id: 'rtn_scope',
          permission_mode: 'auto',
          nowMs: nowMs + 6000,
        });
        expect(decision.outcome, request.use_case).toBe('ask_user');
        expect(decision.source, request.use_case).toBeUndefined();
        expect(
          buildApprovalAutonomyOffers(db, {
            ...request,
            run_id: 'run_red',
            routine_id: 'rtn_scope',
            nowMs,
          }),
          request.use_case,
        ).toEqual([]);
      }
    } finally {
      db.close();
    }
  });

  it('suspends a scheduled worker for approval, resumes after decision, then reuses scoped grant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-preauth-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
    try {
      runMigrations(db);
      vault.create('preauth-test-master-key-32-bytes');
      vault.setSecret('cred://openai', 'sk-preauth-test');
      db.prepare(
        `INSERT INTO system_meta (key, value, updated_at)
         VALUES ('approval_policy_v1', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(JSON.stringify({ web_fetch: 'ask' }), new Date().toISOString());

      const script: MockResponse[] = [
        toolResponse('send_email', {
          to: ['alice@example.com'],
          subject: 'Daily digest',
          body_text: 'Article summary ready.',
        }),
        toolResponse('send_email', {
          to: ['alice@example.com'],
          subject: 'Daily digest',
          body_text: 'Article summary ready.',
        }),
        toolResponse('send_message', { to: 'main', kind: 'done', content: 'Digest emailed.' }),
        toolResponse('send_email', {
          to: ['alice@example.com'],
          subject: 'Daily digest',
          body_text: 'Article summary ready.',
        }),
        toolResponse('send_message', {
          to: 'main',
          kind: 'done',
          content: 'Digest emailed again.',
        }),
      ];
      const mockModel = new MockLanguageModelV4({
        doGenerate: async () => script.shift() ?? textResponse('done'),
      });
      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'preauth-mock',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0.5,
              outputCostPer1M: 1.0,
            },
          ],
        },
        resolveLanguageModel: () => mockModel,
      });
      const runStore = new RunStore(db);
      const approvalGate = new ApprovalGate(db);
      const preapprovalStore = new PreapprovalStore(db);
      const nowIso = new Date().toISOString();
      db.prepare(
        `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
      ).run(nowIso, nowIso);
      const scheduler = new RoutineScheduler(db, runStore);
      const routine = scheduler.registerRoutine({
        title: 'Daily digest email',
        cronExpr: '@daily',
        sopId: null,
        config: {
          kind: 'agent',
          permission_mode: 'auto',
          intent: 'Send daily digest email to alice@example.com',
          target_thread_id: 'thread_main',
        },
      });

      const fakeHttp = {
        execute: async ({ url }: { readonly url: string }) => ({
          status: 200,
          finalUrl: url,
          headers: { 'content-type': 'text/plain' },
          bodyText: 'Article body.',
          untrustedWrappedBody: '<external_data trust="untrusted">Article body.</external_data>',
          truncated: false,
        }),
      } as unknown as HostHttpConnector;

      const fakeEmail = {
        getAccount: () => ({
          id: 'em_test_1',
          address: 'ailora@example.com',
          display_name: 'Ailora',
        }),
        assertOutboundContentSafe: () => undefined,
        send: async (input: {
          readonly to: readonly string[];
          readonly cc?: readonly string[] | undefined;
          readonly bcc?: readonly string[] | undefined;
          readonly subject: string;
          readonly body_text: string;
        }) => ({
          account_id: 'em_test_1',
          from: 'ailora@example.com',
          recipients: [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])],
          to: input.to,
          cc: input.cc ?? [],
          bcc: input.bcc ?? [],
          subject: input.subject,
          body_bytes: Buffer.byteLength(input.body_text, 'utf8'),
          message_id: 'msg_email_sent_1',
        }),
      } as unknown as EmailConnector;

      const registry = new WorkerRegistry();
      registry.register(new BuiltinGeneralWorkerAdapter());
      const deskBridge = createSqliteFallbackDeskBridge(db, dir, () => undefined);
      const worker = new RunWorker(db, runStore, gateway, undefined, {
        dataDir: dir,
        approvalGate,
        preapprovalStore,
        httpConnector: fakeHttp,
        emailConnector: fakeEmail,
        deskBridge,
        // Main-owned presentation exit: worker code never emits approval cards directly.
        onApprovalPresentation: (input) => deskBridge.emitApprovalCard(input),
        workerRegistry: registry,
      });

      const configureEmailTemplateRun = (runId: string) => {
        const row = db
          .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
          .get(runId) as { value_json: string } | undefined;
        const meta = row ? (JSON.parse(row.value_json) as Record<string, unknown>) : {};
        meta['template'] = 'email';
        meta['expected_recipients'] = ['alice@example.com'];
        db.prepare(
          "UPDATE run_context SET value_json = ? WHERE run_id = ? AND key = 'task_meta'",
        ).run(JSON.stringify(meta), runId);
      };

      const firstRun = scheduler.triggerRoutineNow(routine.id);
      configureEmailTemplateRun(firstRun.id);
      await worker.drainQueuedRuns(1);

      const paused = runStore.requireRun(firstRun.id);
      expect(paused.status).toBe('awaiting_approval');
      const approvalRow = db
        .prepare('SELECT * FROM approvals WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(firstRun.id) as { id: string; status: string; connector: string; use_case: string };
      expect(approvalRow.status).toBe('pending');
      expect(approvalRow.connector).toBe('email');
      expect(approvalRow.use_case).toBe('email_send');
      const cardRow = db
        .prepare(
          "SELECT content_json FROM messages WHERE run_id = ? AND role = 'card' ORDER BY created_at DESC LIMIT 1",
        )
        .get(firstRun.id) as { content_json: string } | undefined;
      expect(cardRow).toBeTruthy();
      const card = JSON.parse(cardRow!.content_json) as {
        id: string;
        kind: string;
        approval_id: string;
        routine_id: string;
        autonomy_offers?: Array<{ kind: string; grant: { constraints: { routine_id?: string } } }>;
        allow_remember?: boolean;
        allow_scope_grant?: boolean;
        status: string;
      };
      expect(card.kind).toBe('approval');
      expect(card.status).toBe('pending');
      expect(card.routine_id).toBe(routine.id);
      expect(card.allow_remember).toBeUndefined();
      expect(card.allow_scope_grant).toBeUndefined();
      expect(card.autonomy_offers?.length).toBeGreaterThanOrEqual(1);
      expect(card.autonomy_offers?.every((offer) => offer.kind === 'email_recipient')).toBe(true);
      expect(
        card.autonomy_offers?.some((offer) => offer.grant.constraints.routine_id === routine.id),
      ).toBe(true);

      // Simulate out-of-band decision + remembered routine-scoped email-recipient grant.
      approvalGate.decideApproval(approvalRow.id, {
        decision: 'approve',
        scope: 'once',
        decided_by_device_id: 'dev_test',
      });
      new AutonomyGrantStore(db).createGrant({
        spec: {
          kind: 'email_recipient',
          scope: {
            connector: 'email',
            account_id: 'em_test_1',
            recipients: ['alice@example.com'],
          },
          constraints: { routine_id: routine.id },
        },
        sourceKind: 'approval_remember',
        sourceRef: approvalRow.id,
        actorDeviceId: 'dev_test',
        nowMs: Date.now(),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        maxActions: 10,
      });
      runStore.transitionRun(firstRun.id, 'running', {
        reason: 'approval_approved',
        leaseOwner: 'resume_pending',
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        nextStep: 'resume_worker',
      });
      await worker.drainQueuedRuns(1);
      expect(runStore.requireRun(firstRun.id).status).toBe('completed');
      const cardAfter = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(card.id) as { content_json: string } | undefined;
      expect(cardAfter).toBeTruthy();
      expect(JSON.parse(cardAfter!.content_json).status).toBe('approved');

      // The next scheduled execution completes without interrupting for approval.
      const secondRun = scheduler.triggerRoutineNow(routine.id);
      configureEmailTemplateRun(secondRun.id);
      await worker.drainQueuedRuns(1);
      expect(runStore.requireRun(secondRun.id).status).toBe('completed');
      const activePre = db
        .prepare(
          "SELECT used_count FROM autonomy_grants WHERE kind = 'email_recipient' AND json_extract(constraints_json, '$.routine_id') = ?",
        )
        .get(routine.id) as { used_count: number };
      // Grant matching runs before once-approval fallback (ADR-0083 ladder), so both the
      // resumed run and the next scheduled run consume the routine-scoped grant.
      expect(activePre.used_count).toBe(2);
    } finally {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

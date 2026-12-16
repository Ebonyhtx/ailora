import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { ActionAuthorizer, ApprovalGate, PreapprovalStore } from '../approval/index.js';
import type { HostHttpConnector } from '../capabilities/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  BuiltInRunWorker,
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
  it('consumes routine-bound pre-approvals atomically, caps actions, and respects ask/revoke', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const nowIso = new Date().toISOString();
      db.prepare(
        `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
         VALUES ('dev_test', 'Test Device', 'web', 'pub', 'hash_dev_test', ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO routines (id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at)
         VALUES ('rtn_scope', 'Daily read', '@daily', 'sop.agent.task', '{}', 'run_once', 1, ?, ?)`,
      ).run(nowIso, nowIso);
      const store = new PreapprovalStore(db);
      const gate = new ApprovalGate(db);
      const authorizer = new ActionAuthorizer({ approvalGate: gate, preapprovalStore: store });
      const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const pre = store.create(
        {
          connector: 'http',
          destination: 'example.com',
          use_case: 'worker_web_fetch',
          expires_at: expires,
          currency: 'USD',
          constraints: {},
          routine_id: 'rtn_scope',
          max_actions: 2,
        },
        'dev_test',
      );
      expect(pre.routine_id).toBe('rtn_scope');
      expect(pre.max_actions).toBe(2);
      expect(pre.used_count).toBe(0);

      const first = authorizer.authorize({
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        run_id: 'run_1',
        routine_id: 'rtn_scope',
        permission_mode: 'auto',
      });
      expect(first.mode).toBe('preapproval');
      const second = authorizer.authorize({
        connector: 'http',
        destination: 'example.com',
        use_case: 'worker_web_fetch',
        run_id: 'run_2',
        routine_id: 'rtn_scope',
        permission_mode: 'auto',
      });
      expect(second.mode).toBe('preapproval');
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
        }),
      ).toThrowError(/Approval is required/);

      // Permission mode "ask" never auto-consumes even when a grant exists.
      const fresh = store.create(
        {
          connector: 'http',
          destination: 'example.org',
          use_case: 'worker_web_fetch',
          expires_at: expires,
          currency: 'USD',
          constraints: {},
          routine_id: 'rtn_scope',
        },
        'dev_test',
      );
      expect(() =>
        authorizer.authorize({
          connector: 'http',
          destination: 'example.org',
          use_case: 'worker_web_fetch',
          run_id: 'run_ask',
          routine_id: 'rtn_scope',
          permission_mode: 'ask',
        }),
      ).toThrowError(/Approval is required/);
      expect(store.getById(fresh.id)?.used_count).toBe(0);

      // Revocation stops future use immediately.
      store.revoke(fresh.id, 'dev_test');
      expect(() =>
        authorizer.authorize({
          connector: 'http',
          destination: 'example.org',
          use_case: 'worker_web_fetch',
          run_id: 'run_revoked',
          routine_id: 'rtn_scope',
          permission_mode: 'auto',
        }),
      ).toThrowError(/Approval is required/);

      // Safety red lines and payments are never grantable to unattended routines.
      expect(() =>
        store.create(
          {
            connector: 'browser',
            destination: 'shop.example',
            use_case: 'browser_purchase',
            merchant: 'Shop',
            max_amount_usd: 20,
            expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
            currency: 'USD',
            constraints: {},
            routine_id: 'rtn_scope',
          },
          'dev_test',
        ),
      ).toThrowError();
      expect(() =>
        store.create(
          {
            connector: 'email',
            destination: 'friend@example.com',
            use_case: 'send_email',
            expires_at: expires,
            currency: 'USD',
            constraints: {},
            routine_id: 'rtn_scope',
          },
          'dev_test',
        ),
      ).toThrowError();
      expect(() =>
        store.create(
          {
            connector: 'http',
            destination: 'example.com',
            use_case: 'delete_account',
            expires_at: expires,
            currency: 'USD',
            constraints: {},
            routine_id: 'rtn_scope',
          },
          'dev_test',
        ),
      ).toThrowError();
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
        toolResponse('web_fetch', { url: 'https://example.com/article', max_chars: 500 }),
        textResponse('Waiting for confirmation.'),
        toolResponse('web_fetch', { url: 'https://example.com/article', max_chars: 500 }),
        toolResponse('finish', { summary: 'Article read.' }),
        textResponse('Article read.'),
        toolResponse('web_fetch', { url: 'https://example.com/article', max_chars: 500 }),
        toolResponse('finish', { summary: 'Article read again.' }),
        textResponse('Article read again.'),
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
        title: 'Daily article read',
        cronExpr: '@daily',
        sopId: 'sop.agent.task',
        config: {
          kind: 'agent',
          permission_mode: 'auto',
          intent: 'Read https://example.com/article and summarize',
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

      const registry = new WorkerRegistry();
      registry.register(new BuiltinGeneralWorkerAdapter());
      const deskBridge = createSqliteFallbackDeskBridge(db, dir, () => undefined);
      const worker = new BuiltInRunWorker(db, runStore, gateway, undefined, {
        dataDir: dir,
        approvalGate,
        preapprovalStore,
        httpConnector: fakeHttp,
        deskBridge,
        // Main-owned presentation exit: worker code never emits approval cards directly.
        onApprovalPresentation: (input) => deskBridge.emitApprovalCard(input),
        workerRegistry: registry,
      });

      const firstRun = scheduler.triggerRoutineNow(routine.id);
      await worker.drainQueuedRuns(1);

      const paused = runStore.requireRun(firstRun.id);
      expect(paused.status).toBe('awaiting_approval');
      const approvalRow = db
        .prepare('SELECT * FROM approvals WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(firstRun.id) as { id: string; status: string; connector: string; use_case: string };
      expect(approvalRow.status).toBe('pending');
      expect(approvalRow.connector).toBe('http');
      expect(approvalRow.use_case).toBe('worker_web_fetch');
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
        allow_remember: boolean;
        allow_scope_grant?: boolean;
        status: string;
      };
      expect(card.kind).toBe('approval');
      expect(card.status).toBe('pending');
      expect(card.routine_id).toBe(routine.id);
      expect(card.allow_remember).toBe(true);
      expect(card.allow_scope_grant).toBeUndefined();

      // Simulate out-of-band decision + remembered scoped pre-approval.
      approvalGate.decideApproval(approvalRow.id, {
        decision: 'approve',
        scope: 'run',
        decided_by_device_id: 'dev_test',
      });
      preapprovalStore.create(
        {
          connector: 'http',
          destination: 'example.com',
          use_case: 'worker_web_fetch',
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          currency: 'USD',
          constraints: {},
          routine_id: routine.id,
          max_actions: 10,
        },
        'dev_test',
      );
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
      await worker.drainQueuedRuns(1);
      expect(runStore.requireRun(secondRun.id).status).toBe('completed');
      const activePre = db
        .prepare(
          "SELECT used_count FROM approval_preapprovals WHERE routine_id = ? AND use_case = 'worker_web_fetch'",
        )
        .get(routine.id) as { used_count: number };
      expect(activePre.used_count).toBe(1);
    } finally {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

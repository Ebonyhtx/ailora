import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { AiloraError, type SpawnRunCommand } from '@ailora/protocol';
import { ensureGoalWorkspace, openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import {
  RunStore,
  RunWorker,
  enforceWatchdogFindings,
  inspectActiveRunsReadOnly,
  redoInterruptedRun,
  runStartupRecovery,
} from '../orchestrator/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import { WorkerRegistry, type WorkerAdapter } from '../worker/index.js';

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

function createHarness(
  handler: (options: unknown) => MockResponse | Promise<MockResponse> = () =>
    textResponse('unexpected'),
) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-batch3-orch-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  const store = new RunStore(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('batch3-test-master-key-32-bytes!');
  vault.setSecret('cred://openai', 'sk-test-batch3');
  const mockModel = new MockLanguageModelV4({
    doGenerate: async (options) => handler(options),
    doStream: async () => {
      throw new Error('unused stream');
    },
  });
  const gateway = new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId: 'batch3-mock',
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0.5,
          outputCostPer1M: 1.0,
        },
      ],
    },
    resolveLanguageModel: () => mockModel,
  });
  return {
    dir,
    db,
    store,
    gateway,
    cleanup: () => {
      vault.lock();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function baseCommand(
  overrides: Partial<SpawnRunCommand> & { idempotency_key: string },
): SpawnRunCommand {
  return {
    schema_version: '1.0',
    trace_id: `tr_${overrides.idempotency_key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: 'Batch 3 任务',
    intent: '整理测试材料',
    acceptance_criteria: ['完成输出'],
    mode: 'react',
    credential_scope: [],
    constraints: {
      max_rounds: 6,
      max_cost_usd: 1.0,
      timeout_ms: 120_000,
      durability: 'async',
    },
    input_refs: [],
    verification_brief: { deliverable_count: 1, artifact_kind: 'markdown_document' },
    ...overrides,
  };
}

describe('Batch-3 Cluster 1: Orchestrator 3A/3B/3C/3D regression fixes', () => {
  it('3A: marks blocked unfinished failures (billing_quota, env_unavailable, transient_provider) as failed honestly and allows redo with workspace seeding', async () => {
    const h = createHarness();
    try {
      const cases = [
        {
          key: '3a-billing',
          errorCode: 'ERR_BILLING_QUOTA',
          errorMessage: 'Insufficient balance / 余额不足，请充值',
          expectedPausedReason: 'billing_quota',
          expectedAcceptance: 'failed',
        },
        {
          key: '3a-env',
          errorCode: 'ERR_SANDBOX_UNAVAILABLE',
          errorMessage: 'sandbox broker unavailable',
          expectedPausedReason: 'env_unavailable',
          expectedAcceptance: 'env_unavailable',
        },
        {
          key: '3a-transient',
          errorCode: 'ERR_LLM_TIMEOUT',
          errorMessage: 'upstream gateway timeout',
          expectedPausedReason: 'env_unavailable',
          expectedAcceptance: 'env_unavailable',
        },
      ] as const;

      for (const tc of cases) {
        const registry = new WorkerRegistry();
        registry.register({
          kind: 'builtin',
          label: `Blocked Worker ${tc.key}`,
          isAvailable: () => true,
          execute: async (spec) => {
            const ws = join(h.dir, 'tasks', spec.runId);
            mkdirSync(ws, { recursive: true });
            writeFileSync(join(ws, 'draft.md'), `# Draft for ${tc.key}\n`, 'utf8');
            return {
              status: 'failed',
              summary: tc.errorMessage,
              artifacts: [],
              acceptancePassed: false,
              errorCode: tc.errorCode,
              errorMessage: tc.errorMessage,
            };
          },
        });
        const worker = new RunWorker(h.db, h.store, h.gateway, undefined, {
          dataDir: h.dir,
          workerRegistry: registry,
        });
        const run = h.store.spawnRun(
          baseCommand({ idempotency_key: tc.key, title: `任务 ${tc.key}` }),
        ).run;
        await worker.drainQueuedRuns(1);

        const after = h.store.requireRun(run.id);
        expect(after.status, tc.key).toBe('failed');
        expect(after.acceptance_status, tc.key).toBe('failed');

        // Redoing the blocked-failed run must succeed without ERR_CONFLICT and inherit workspace files
        const redone = await redoInterruptedRun({
          db: h.db,
          store: h.store,
          runId: run.id,
          dataDir: h.dir,
          instruction: '问题已解决，继续完成',
        });
        expect(redone.newRun.status).toBe('queued');
        expect(redone.workspaceSeed?.seeded).toBe(true);
        expect(readFileSync(join(h.dir, 'tasks', redone.newRun.id, 'draft.md'), 'utf8')).toContain(
          `Draft for ${tc.key}`,
        );
        // Cancel the newly queued redo run so the next loop iteration drains its own run cleanly.
        h.store.transitionRun(redone.newRun.id, 'cancelled', { reason: 'test_cleanup' });
      }

      // A completed run cannot be redone via redoInterruptedRun (throws ERR_CONFLICT).
      const trulyDone = h.store.spawnRun(
        baseCommand({ idempotency_key: '3a-truly-completed' }),
      ).run;
      h.store.transitionRun(trulyDone.id, 'running');
      h.store.transitionRun(trulyDone.id, 'completed', { acceptanceStatus: 'passed' });
      await expect(
        redoInterruptedRun({ db: h.db, store: h.store, runId: trulyDone.id, dataDir: h.dir }),
      ).rejects.toThrowError(AiloraError);
    } finally {
      h.cleanup();
    }
  });

  it('3B Target 2: exempts max_cost_usd<=0 in watchdog while keeping positive caps strict', () => {
    const h = createHarness();
    try {
      const unlimitedRun = h.store.spawnRun(
        baseCommand({
          idempotency_key: '3b-unlimited',
          constraints: {
            max_rounds: 6,
            max_cost_usd: 1.0,
            timeout_ms: 120_000,
            durability: 'async',
          },
        }),
      ).run;
      h.db.prepare('UPDATE runs SET max_cost_usd = 0 WHERE id = ?').run(unlimitedRun.id);
      h.store.transitionRun(unlimitedRun.id, 'running');

      const cappedRun = h.store.spawnRun(
        baseCommand({
          idempotency_key: '3b-capped',
          constraints: {
            max_rounds: 6,
            max_cost_usd: 0.5,
            timeout_ms: 120_000,
            durability: 'async',
          },
        }),
      ).run;
      h.store.transitionRun(cappedRun.id, 'running');
      h.db
        .prepare(
          `INSERT INTO model_usage (id, run_id, plane, provider, model, input_tokens, output_tokens, latency_ms, cost_usd, created_at)
           VALUES ('mu_cap_1', ?, 'orchestrator', 'openai', 'gpt-4o-mini', 100, 50, 100, 0.55, ?)`,
        )
        .run(cappedRun.id, new Date().toISOString());

      // Watchdog: max_cost_usd = 0 never triggers cost_budget_exceeded, while max_cost_usd > 0 still does
      h.db
        .prepare(
          `INSERT INTO model_usage (id, run_id, plane, provider, model, input_tokens, output_tokens, latency_ms, cost_usd, created_at)
           VALUES ('mu_unlim_1', ?, 'orchestrator', 'openai', 'gpt-4o-mini', 1000, 500, 100, 3.25, ?)`,
        )
        .run(unlimitedRun.id, new Date().toISOString());
      const findings = inspectActiveRunsReadOnly(h.db, Date.now());
      expect(
        findings.some((f) => f.runId === unlimitedRun.id && f.reason === 'cost_budget_exceeded'),
      ).toBe(false);
      expect(
        findings.some(
          (f) =>
            f.runId === cappedRun.id &&
            f.reason === 'cost_budget_exceeded' &&
            f.recommendedStatus === 'escalated',
        ),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  it('3C Target 1: commits Goal workspace revisions for legitimate Layer-1 surface_only_unverified document fast-lane runs', async () => {
    const h = createHarness();
    try {
      const nowIso = new Date().toISOString();
      h.db
        .prepare(
          `INSERT INTO goals (id, kind, title, status, created_at, updated_at)
           VALUES ('goal_fastlane', 'goal', '文档快车道目标', 'active', ?, ?)`,
        )
        .run(nowIso, nowIso);
      ensureGoalWorkspace(h.db, { goalId: 'goal_fastlane', nowIso });

      const docAdapter: WorkerAdapter = {
        kind: 'builtin',
        label: 'Doc Fast-Lane Worker',
        isAvailable: () => true,
        execute: async (spec, ctx) => {
          const ws = join(h.dir, 'tasks', spec.runId);
          mkdirSync(ws, { recursive: true });
          const content = '# 季度复盘\n\n核心结论与行动计划。\n';
          writeFileSync(join(ws, 'review.md'), content, 'utf8');
          const pub = ctx.deskBridge?.publishLibraryItem({
            runId: spec.runId,
            title: 'review.md',
            artifactKind: 'markdown',
            mimeType: 'text/markdown',
            bytes: Buffer.from(content, 'utf8'),
            tags: ['worker_deliverable', 'worker_source_path:review.md'],
            sourcePath: 'review.md',
          });
          ctx.deskBridge?.flushEvents();
          return {
            status: 'completed',
            summary: '已整理季度复盘文档。',
            artifacts: [
              {
                path: 'review.md',
                title: 'review.md',
                artifactKind: 'markdown',
                mimeType: 'text/markdown',
                bytes: Buffer.byteLength(content, 'utf8'),
                ...(pub ? { libraryItemId: pub.libraryItemId } : {}),
              },
            ],
            acceptancePassed: true,
          };
        },
      };
      const registry = new WorkerRegistry();
      registry.register(docAdapter);

      const worker = new RunWorker(h.db, h.store, h.gateway, undefined, {
        dataDir: h.dir,
        workerRegistry: registry,
      });

      const run = h.store.spawnRun(
        baseCommand({
          idempotency_key: '3c-goal-fastlane',
          title: '季度复盘文档',
          verification_brief: {
            deliverable_count: 1,
            artifact_kind: 'markdown_document',
            artifact_kinds: ['markdown_document'],
          },
        }),
      ).run;
      h.db.prepare("UPDATE runs SET goal_id = 'goal_fastlane' WHERE id = ?").run(run.id);

      await worker.drainQueuedRuns(1);

      const settled = h.store.requireRun(run.id);
      expect(settled.status).toBe('completed');
      expect(settled.acceptance_status).toBe('passed');

      const revRow = h.db
        .prepare(
          `SELECT rev, created_by_run_id FROM goal_workspace_revisions
           WHERE goal_id = 'goal_fastlane' ORDER BY rev DESC LIMIT 1`,
        )
        .get() as { rev: number; created_by_run_id: string | null } | undefined;
      expect(revRow).toEqual({ rev: 1, created_by_run_id: run.id });
      const fileRow = h.db
        .prepare(
          "SELECT path FROM goal_files WHERE goal_id = 'goal_fastlane' AND path = 'review.md'",
        )
        .get() as { path: string } | undefined;
      expect(fileRow?.path).toBe('review.md');

      // A failed / env_unavailable Goal-bound run must NOT auto-commit into the Goal workspace
      const failedRegistry = new WorkerRegistry();
      failedRegistry.register({
        kind: 'builtin',
        label: 'Failing Goal Worker',
        isAvailable: () => true,
        execute: async (spec) => {
          const ws = join(h.dir, 'tasks', spec.runId);
          mkdirSync(ws, { recursive: true });
          writeFileSync(join(ws, 'bad.md'), '# Unfinished\n', 'utf8');
          return {
            status: 'failed',
            summary: 'crashed mid-draft',
            artifacts: [
              {
                path: 'bad.md',
                title: 'bad.md',
                artifactKind: 'markdown',
                mimeType: 'text/markdown',
                bytes: 13,
              },
            ],
            acceptancePassed: false,
            errorCode: 'ERR_LLM_TIMEOUT',
            errorMessage: 'provider timeout',
          };
        },
      });
      const failedWorker = new RunWorker(h.db, h.store, h.gateway, undefined, {
        dataDir: h.dir,
        workerRegistry: failedRegistry,
      });
      const failedGoalRun = h.store.spawnRun(
        baseCommand({
          idempotency_key: '3c-goal-failed',
          title: '失败的目标任务',
          verification_brief: {
            deliverable_count: 1,
            artifact_kind: 'markdown_document',
            artifact_kinds: ['markdown_document'],
          },
        }),
      ).run;
      h.db.prepare("UPDATE runs SET goal_id = 'goal_fastlane' WHERE id = ?").run(failedGoalRun.id);
      await failedWorker.drainQueuedRuns(1);
      expect(h.store.requireRun(failedGoalRun.id).status).toBe('failed');
      const revAfterFail = h.db
        .prepare(
          `SELECT rev FROM goal_workspace_revisions WHERE goal_id = 'goal_fastlane' ORDER BY rev DESC LIMIT 1`,
        )
        .get() as { rev: number } | undefined;
      expect(revAfterFail?.rev).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('3C Target 2: exempts awaiting_approval and queued runs from execution timeout_ms and times running runs from entering running', () => {
    const h = createHarness();
    try {
      const t0 = '2026-12-30T10:00:00.000Z';

      // 1. awaiting_approval sits 2 hours past timeout_ms=60s -> NO timeout_exceeded
      const awaitingApproval = h.store.spawnRun(
        baseCommand({
          idempotency_key: '3c-wd-approval',
          constraints: {
            max_rounds: 6,
            max_cost_usd: 1.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
        }),
        t0,
      ).run;
      h.store.transitionRun(awaitingApproval.id, 'running', {
        leaseOwner: 'worker-pool',
        leaseExpiresAt: '2026-12-30T10:05:00.000Z',
        nowIso: '2026-12-30T10:00:05.000Z',
      });
      h.store.transitionRun(awaitingApproval.id, 'awaiting_approval', {
        reason: 'approval_required',
        nowIso: '2026-12-30T10:00:10.000Z',
      });

      // 2. queued run waits 2 hours past timeout_ms=60s -> NO timeout_exceeded
      const queuedRun = h.store.spawnRun(
        baseCommand({
          idempotency_key: '3c-wd-queued',
          constraints: {
            max_rounds: 6,
            max_cost_usd: 1.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
        }),
        t0,
      ).run;

      // 3. run queued for 10m before entering running at 10:10:00 (timeout_ms=60s)
      const delayedStart = h.store.spawnRun(
        baseCommand({
          idempotency_key: '3c-wd-delayed-start',
          constraints: {
            max_rounds: 6,
            max_cost_usd: 1.0,
            timeout_ms: 60_000,
            durability: 'async',
          },
        }),
        t0,
      ).run;
      h.store.transitionRun(delayedStart.id, 'running', {
        leaseOwner: 'worker-pool',
        leaseExpiresAt: '2026-12-30T10:20:00.000Z',
        nowIso: '2026-12-30T10:10:00.000Z',
      });

      // At 10:10:30: delayedStart has only run for 30s (despite 10m30s since created_at) -> zero findings
      const at101030 = inspectActiveRunsReadOnly(h.db, Date.parse('2026-12-30T10:10:30.000Z'));
      expect(at101030.some((f) => f.runId === awaitingApproval.id)).toBe(false);
      expect(at101030.some((f) => f.runId === queuedRun.id)).toBe(false);
      expect(at101030.some((f) => f.runId === delayedStart.id)).toBe(false);

      // At 10:11:05: delayedStart has run 65s > 60s -> timeout_exceeded; awaiting_approval & queued still untouched
      const at101105 = inspectActiveRunsReadOnly(h.db, Date.parse('2026-12-30T10:11:05.000Z'));
      expect(
        at101105.some((f) => f.runId === delayedStart.id && f.reason === 'timeout_exceeded'),
      ).toBe(true);
      expect(at101105.some((f) => f.runId === awaitingApproval.id)).toBe(false);
      expect(at101105.some((f) => f.runId === queuedRun.id)).toBe(false);

      // At 12:00:00 (2 hours later): awaiting_approval and queued still never get killed by execution timeout_ms
      const at120000 = inspectActiveRunsReadOnly(h.db, Date.parse('2026-12-30T12:00:00.000Z'));
      expect(at120000.some((f) => f.runId === awaitingApproval.id)).toBe(false);
      expect(at120000.some((f) => f.runId === queuedRun.id)).toBe(false);

      // Once awaiting_approval resumes to running at 12:00:00, its execution clock starts cleanly from 12:00:00
      h.store.transitionRun(awaitingApproval.id, 'running', {
        leaseOwner: 'worker-pool',
        leaseExpiresAt: '2026-12-30T12:10:00.000Z',
        nowIso: '2026-12-30T12:00:00.000Z',
      });
      const at120040 = inspectActiveRunsReadOnly(h.db, Date.parse('2026-12-30T12:00:40.000Z'));
      expect(at120040.some((f) => f.runId === awaitingApproval.id)).toBe(false);
      const at120105 = inspectActiveRunsReadOnly(h.db, Date.parse('2026-12-30T12:01:05.000Z'));
      expect(
        at120105.some((f) => f.runId === awaitingApproval.id && f.reason === 'timeout_exceeded'),
      ).toBe(true);
      expect(
        enforceWatchdogFindings(
          h.store,
          at120105.filter((f) => f.runId === awaitingApproval.id),
        ),
      ).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('3D Target 5: inherits a2a worker_adapter on redo and completes workspace seeding atomically before exposing queued run (rolling back cleanly on failure)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-batch3-3d-'));
    const dbPath = join(dir, 'test.sqlite');
    const db = openAiloraDatabase({ dbPath });
    const readerDb = openAiloraDatabase({ dbPath });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-30T09:00:00.000Z';

      // 1. a2a adapter preservation + atomic seeding before queued visibility
      const a2aSource = store.spawnRun(
        baseCommand({ idempotency_key: '3d-a2a-source', title: 'A2A 外部任务' }),
        nowIso,
      ).run;
      db.prepare("UPDATE runs SET worker_adapter = 'a2a' WHERE id = ?").run(a2aSource.id);
      runStartupRecovery({ db, nowIso: '2026-12-30T09:01:00.000Z' });

      const srcWs = join(dir, 'tasks', a2aSource.id);
      mkdirSync(join(srcWs, 'nested'), { recursive: true });
      writeFileSync(join(srcWs, 'nested', 'state.json'), '{"step":3}\n', 'utf8');

      // Verify during `workspace_seed` insert inside the redo transaction:
      // - the workspace file is ALREADY copied on disk before commit
      // - a separate WAL reader connection STILL sees 0 queued runs until commit!
      let queuedVisibleToReaderBeforeCommit = -1;
      const origPrepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.includes("'workspace_seed'")) {
          const origRun = stmt.run.bind(stmt);
          stmt.run = ((...args: unknown[]) => {
            const targetRunId = String(args[0]);
            expect(existsSync(join(dir, 'tasks', targetRunId, 'nested', 'state.json'))).toBe(true);
            const row = readerDb
              .prepare("SELECT COUNT(*) AS cnt FROM runs WHERE status = 'queued'")
              .get() as { cnt: number };
            queuedVisibleToReaderBeforeCommit = row.cnt;
            return origRun(...(args as Parameters<typeof origRun>));
          }) as typeof stmt.run;
        }
        return stmt;
      }) as typeof db.prepare;

      const redone = await redoInterruptedRun({
        db,
        store,
        runId: a2aSource.id,
        dataDir: dir,
        nowIso: '2026-12-30T09:02:00.000Z',
      });
      db.prepare = origPrepare;

      expect(queuedVisibleToReaderBeforeCommit).toBe(0);
      expect(redone.newRun.worker_adapter).toBe('a2a');
      expect(redone.newRun.status).toBe('queued');
      expect(redone.workspaceSeed?.seeded).toBe(true);
      expect(
        readFileSync(join(dir, 'tasks', redone.newRun.id, 'nested', 'state.json'), 'utf8'),
      ).toBe('{"step":3}\n');
      const queuedAfterCommit = readerDb
        .prepare("SELECT COUNT(*) AS cnt FROM runs WHERE id = ? AND status = 'queued'")
        .get(redone.newRun.id) as { cnt: number };
      expect(queuedAfterCommit.cnt).toBe(1);

      // 2. Rollback safety: if workspace_seed persistence fails inside redo, DB rolls back AND
      // partial target workspace directory is cleaned up with zero orphan queued run or files.
      const rollbackSource = store.spawnRun(
        baseCommand({ idempotency_key: '3d-rollback-source', title: '回滚验证任务' }),
        nowIso,
      ).run;
      store.transitionRun(rollbackSource.id, 'running', { nowIso });
      store.transitionRun(rollbackSource.id, 'failed', { reason: 'ERR_TEST', nowIso });
      const rbSrcWs = join(dir, 'tasks', rollbackSource.id);
      mkdirSync(rbSrcWs, { recursive: true });
      writeFileSync(join(rbSrcWs, 'seed.txt'), 'seed-content', 'utf8');

      const runsBeforeFail = (
        db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }
      ).cnt;
      let capturedNewRunId = '';
      db.exec(
        `CREATE TRIGGER fail_workspace_seed BEFORE INSERT ON run_context
         WHEN NEW.key = 'workspace_seed'
         BEGIN SELECT RAISE(ABORT, 'boom_workspace_seed'); END;`,
      );
      const origPrepare2 = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        const stmt = origPrepare2(sql);
        if (sql.includes("'workspace_seed'")) {
          const origRun = stmt.run.bind(stmt);
          stmt.run = ((...args: unknown[]) => {
            capturedNewRunId = String(args[0]);
            return origRun(...(args as Parameters<typeof origRun>));
          }) as typeof stmt.run;
        }
        return stmt;
      }) as typeof db.prepare;

      await expect(
        redoInterruptedRun({
          db,
          store,
          runId: rollbackSource.id,
          dataDir: dir,
          nowIso: '2026-12-30T09:05:00.000Z',
        }),
      ).rejects.toThrow(/boom_workspace_seed/);
      db.prepare = origPrepare2;
      db.exec('DROP TRIGGER fail_workspace_seed');

      expect(capturedNewRunId).toMatch(/^run_/);
      expect((db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt).toBe(
        runsBeforeFail,
      );
      expect(existsSync(join(dir, 'tasks', capturedNewRunId))).toBe(false);
    } finally {
      readerDb.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

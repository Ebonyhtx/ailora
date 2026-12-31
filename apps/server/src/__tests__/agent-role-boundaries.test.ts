import { mkdtempSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  SANDBOX_DEPENDENT_WORKER_TOOLS,
  toolsForProfileNames,
} from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import { RunWorker, RunStore } from '../orchestrator/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const MOCK_USAGE = {
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

function toolCallResponse(toolName: string, input: unknown, id: string): MockResponse {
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
    usage: MOCK_USAGE,
    warnings: [],
  };
}

function textResponse(text: string): MockResponse {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: MOCK_USAGE,
    warnings: [],
  };
}

function callToolNames(options: unknown): string[] {
  const tools = (options as { tools?: unknown }).tools;
  if (Array.isArray(tools)) {
    return tools
      .map((entry) =>
        typeof entry === 'object' && entry !== null
          ? String((entry as { name?: unknown }).name ?? '')
          : '',
      )
      .filter(Boolean)
      .sort();
  }
  if (tools && typeof tools === 'object') {
    return Object.keys(tools as Record<string, unknown>).sort();
  }
  return [];
}

function callPromptText(options: unknown): string {
  return JSON.stringify(
    (options as { prompt?: unknown; system?: unknown }).prompt ??
      (options as { system?: unknown }).system ??
      '',
  );
}

function createGateway(
  db: DatabaseSync,
  vault: SealedVault,
  doGenerate: (options: unknown) => Promise<MockResponse>,
  modelId: string,
): ModelGateway {
  return new ModelGateway({
    db,
    vault,
    catalog: {
      balanced: [
        {
          provider: 'openai',
          modelId,
          credentialHandle: 'cred://openai',
          inputCostPer1M: 0,
          outputCostPer1M: 0,
        },
      ],
    },
    resolveLanguageModel: () =>
      new MockLanguageModelV4({
        doGenerate: (opts) => doGenerate(opts as unknown),
      }),
  });
}

/**
 * Deterministic runtime E2E harness for ADR-0040/0047/0123 role boundaries:
 * main → worker (depth 1), retired verifier/coordinator rows staying read-only/fail-closed,
 * and zero direct user bubbles/cards from subagents.
 */
describe('ADR-0040/0047/0123 role boundaries — worker isolation and retired legacy roles', () => {
  it('runs main→worker end-to-end with role-filtered worker tools, no verifier spawn, and zero subagent bubbles/cards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-role-e2e-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
      vault.create('role-e2e-master-key-1234');
      vault.setSecret('cred://openai', 'sk-role-e2e');

      const captured: Array<{ role: 'worker'; options: unknown }> = [];
      let workerCalls = 0;
      const gateway = createGateway(
        db,
        vault,
        async (rawOptions) => {
          const options = rawOptions as Parameters<typeof callPromptText>[0];
          const promptText = callPromptText(options);
          if (promptText.includes('Ailora Built-in General Worker')) {
            captured.push({ role: 'worker', options });
            workerCalls += 1;
            if (workerCalls === 1) {
              return toolCallResponse(
                'write',
                { path: 'report.md', content: '# 报告\n\n这是一份完成的报告。' },
                'tc_worker_write',
              );
            }
            return toolCallResponse(
              'finish',
              { summary: '报告已准备好。', deliverable_paths: ['report.md'] },
              'tc_worker_finish',
            );
          }
          return textResponse('unexpected role');
        },
        'role-scripted-model',
      );

      const store = new RunStore(db);
      const workerRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'role_e2e_worker',
        trace_id: 'tr_role_e2e',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '写一份报告',
        intent: '整理一份报告',
        acceptance_criteria: ['内容完整'],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 8, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
        input_refs: [],
        agent_role: 'worker',
      }).run;
      expect(workerRun.agent_role).toBe('worker');

      const worker = new RunWorker(db, store, gateway, undefined, {
        dataDir: dir,
      });
      await worker.drainQueuedRuns(3);

      const workerAfter = store.getRunById(workerRun.id);
      expect(workerAfter?.status).toBe('completed');
      const verifierRuns = db
        .prepare("SELECT id FROM runs WHERE agent_role = 'verifier'")
        .all() as Array<{ id: string }>;
      expect(verifierRuns).toHaveLength(0);

      const workerMessages = db
        .prepare('SELECT id FROM messages WHERE run_id = ?')
        .all(workerRun.id) as Array<{ id: string }>;
      expect(workerMessages).toHaveLength(0);
      const workerCards = db
        .prepare('SELECT id FROM interaction_cards WHERE run_id = ?')
        .all(workerRun.id) as Array<{ id: string }>;
      expect(workerCards).toHaveLength(0);

      const handoff = db
        .prepare('SELECT id, structured_json FROM subagent_handoffs WHERE run_id = ?')
        .get(workerRun.id) as { id: string; structured_json: string } | undefined;
      expect(handoff).toBeDefined();

      // Role-filtered tool schemas sent to the provider.
      const workerCapture = captured.find((c) => c.role === 'worker');
      expect(workerCapture).toBeTruthy();
      const workerTools = callToolNames(workerCapture!.options);
      const expectedWorkerTools = toolsForProfileNames('worker')
        .filter((name) => name !== 'commit_goal_changes')
        .filter((name) => !(SANDBOX_DEPENDENT_WORKER_TOOLS as readonly string[]).includes(name))
        .sort();
      expect(workerTools).toEqual(expectedWorkerTools);
      expect(workerTools).not.toContain('shell');
      expect(workerTools).not.toContain('package_install');
      expect(workerTools).not.toContain('spawn_subagent');
      expect(workerTools).not.toContain('present_media');
      expect(workerTools).not.toContain('present_question');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retires historical verifier/coordinator rows read-only without posting user bubbles or cards and fails legacy child SOP rows closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-role-root-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
      vault.create('role-root-master-key-1234');
      vault.setSecret('cred://openai', 'sk-role-root');
      const gateway = createGateway(
        db,
        vault,
        async () => textResponse('should not execute retired role'),
        'role-root-scripted',
      );
      const store = new RunStore(db);
      const progressEvents: Array<{
        runId: string;
        state: string;
        reason: string;
        isRoot?: boolean | undefined;
        terminal?: boolean | undefined;
      }> = [];
      const worker = new RunWorker(db, store, gateway, undefined, {
        dataDir: dir,
        onProgress: (event) => {
          progressEvents.push({
            runId: event.runId,
            state: event.state,
            reason: event.reason,
            ...(event.isRoot !== undefined ? { isRoot: event.isRoot } : {}),
            ...(event.terminal !== undefined ? { terminal: event.terminal } : {}),
          });
        },
      });

      // Historical queued verifier and coordinator rows are retired read-only (`interrupted`)
      // and never post bubbles/cards or execute models.
      for (const legacy of [
        { id: 'root-verifier-legacy', role: 'verifier', mode: 'react', sopId: null },
        { id: 'root-verifier-sop', role: 'verifier', mode: 'sop', sopId: 'sop.reminder.deliver' },
        {
          id: 'root-coordinator-sop',
          role: 'coordinator',
          mode: 'sop',
          sopId: 'sop.reminder.deliver',
        },
      ]) {
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO runs (
               id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
               agent_role, created_at, updated_at
             ) VALUES (?, 'thread_main', ?, 'tr_legacy', ?, ?, ?, 'queued', ?,
               '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
          ).run(legacy.id, `k_${legacy.id}`, legacy.id, legacy.mode, legacy.sopId, legacy.role);
        });
        await worker.drainQueuedRuns(1);
        expect(store.getRunById(legacy.id)?.status).toBe('interrupted');
        expect(
          (
            db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ?').get(legacy.id) as {
              cnt: number;
            }
          ).cnt,
        ).toBe(0);
        expect(
          (
            db
              .prepare('SELECT COUNT(*) AS cnt FROM interaction_cards WHERE run_id = ?')
              .get(legacy.id) as { cnt: number }
          ).cnt,
        ).toBe(0);
      }

      // A malformed legacy child worker SOP row fails closed without surfacing output.
      const parentRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'k_child_sop_parent',
        trace_id: 'tr_child_sop_parent',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: 'parent',
        intent: 'parent',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 4, max_cost_usd: 0.5, timeout_ms: 60_000, durability: 'async' },
        input_refs: [],
      }).run;
      store.transitionRun(parentRun.id, 'running');
      store.transitionRun(parentRun.id, 'completed');

      const childSopId = 'child-worker-sop';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, parent_run_id, idempotency_key, trace_id, title, mode, sop_id, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', ?, 'k_child_worker_sop', 'tr_child_sop', 'Child SOP',
             'sop', 'sop.reminder.deliver', 'queued', 'worker',
             '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(childSopId, parentRun.id);
      });
      await worker.drainQueuedRuns(1);
      expect(store.getRunById(childSopId)?.status).toBe('failed');
      expect(
        (
          db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ?').get(childSopId) as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM library_items').get() as { cnt: number }).cnt,
      ).toBe(0);
      const childSopProgress = progressEvents.filter((event) => event.runId === childSopId);
      expect(childSopProgress).toContainEqual(
        expect.objectContaining({
          state: 'idle',
          reason: 'child_failed',
          isRoot: false,
          terminal: true,
        }),
      );
      expect(childSopProgress.some((event) => event.state === 'needs_attention')).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on legacy child worker approval interruption without cards, bubbles, or approval rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-child-approval-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      withImmediateTx(db, () => {
        const nowIso = new Date().toISOString();
        db.prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).run(
          JSON.stringify({
            web_fetch: 'ask',
            external_message: 'always_ask',
            payment_and_delete: 'always_once',
          }),
          nowIso,
        );
      });
      const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
      vault.create('child-approval-master-key-1234');
      vault.setSecret('cred://openai', 'sk-child-approval');
      let workerCalls = 0;
      const gateway = createGateway(
        db,
        vault,
        async (rawOptions) => {
          const options = rawOptions as Parameters<typeof callPromptText>[0];
          const promptText = callPromptText(options);
          if (!promptText.includes('Ailora Built-in General Worker')) {
            return textResponse('unexpected role');
          }
          workerCalls += 1;
          if (workerCalls === 1) {
            return toolCallResponse(
              'web_fetch',
              { url: 'https://example.com/approval-child', max_chars: 500 },
              'tc_child_web_fetch',
            );
          }
          return textResponse('读取请求已挂起，等待确认。');
        },
        'child-approval-scripted',
      );
      const store = new RunStore(db);
      const progressEvents: Array<{
        runId: string;
        state: string;
        reason: string;
        isRoot?: boolean | undefined;
        terminal?: boolean | undefined;
      }> = [];
      const worker = new RunWorker(db, store, gateway, undefined, {
        dataDir: dir,
        approvalGate: new ApprovalGate(db),
        onProgress: (event) => {
          progressEvents.push({
            runId: event.runId,
            state: event.state,
            reason: event.reason,
            ...(event.isRoot !== undefined ? { isRoot: event.isRoot } : {}),
            ...(event.terminal !== undefined ? { terminal: event.terminal } : {}),
          });
        },
      });
      const base = (key: string) => ({
        schema_version: '1.0' as const,
        idempotency_key: key,
        trace_id: `tr_${key}`,
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: key,
        intent: 'Child approval boundary check',
        acceptance_criteria: [],
        mode: 'react' as const,
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 0.5,
          timeout_ms: 60_000,
          durability: 'async' as const,
        },
        input_refs: [],
      });
      const parent = store.spawnRun({
        ...base('child-approval-parent'),
        agent_role: 'worker',
      }).run;
      store.transitionRun(parent.id, 'running');
      store.transitionRun(parent.id, 'completed');
      const child = store.spawnRun({
        ...base('child-approval-worker'),
        agent_role: 'worker',
      }).run;
      // Simulate a legacy child row (new two-layer dispatches cannot create children).
      db.prepare("UPDATE runs SET parent_run_id = ?, worker_role = 'subagent' WHERE id = ?").run(
        parent.id,
        child.id,
      );
      expect(store.getRunById(child.id)?.worker_role).toBe('subagent');

      await worker.drainQueuedRuns(1);
      expect(workerCalls).toBeGreaterThanOrEqual(1);
      const after = store.getRunById(child.id);
      expect(after?.status).toBe('failed');
      expect(after?.summary_md ?? '').toContain('等你确认');
      const countFor = (table: 'messages' | 'interaction_cards' | 'approvals') =>
        (
          db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE run_id = ?`).get(child.id) as {
            cnt: number;
          }
        ).cnt;
      expect(countFor('messages')).toBe(0);
      expect(countFor('interaction_cards')).toBe(0);
      expect(countFor('approvals')).toBe(0);
      const childProgress = progressEvents.filter((event) => event.runId === child.id);
      expect(childProgress).toContainEqual(
        expect.objectContaining({
          state: 'idle',
          reason: 'child_failed',
          isRoot: false,
        }),
      );
      expect(childProgress.some((event) => event.state === 'needs_attention')).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects nested worker dispatch, retired coordinator creation and depth >1 through the real RunStore', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const base = (key: string) => ({
        schema_version: '1.0' as const,
        idempotency_key: key,
        trace_id: `tr_${key}`,
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: key,
        intent: 'Role depth check',
        acceptance_criteria: [],
        mode: 'react' as const,
        credential_scope: [],
        constraints: {
          max_rounds: 4,
          max_cost_usd: 0.5,
          timeout_ms: 60_000,
          durability: 'async' as const,
        },
        input_refs: [],
      });
      const workerRoot = store.spawnRun(base('e2e_worker_root')).run;
      let workerDispatchError: AiloraError | null = null;
      try {
        store.spawnRun({
          ...base('e2e_worker_child'),
          parent_run_id: workerRoot.id,
          agent_role: 'worker',
        });
      } catch (err) {
        if (err instanceof AiloraError) workerDispatchError = err;
      }
      expect(workerDispatchError?.code).toBe('ERR_AUTH_FORBIDDEN');

      const verifierRoot = store.spawnRun({
        ...base('e2e_verifier_root'),
        agent_role: 'verifier',
      }).run;
      let verifierDispatchError: AiloraError | null = null;
      try {
        store.spawnRun({
          ...base('e2e_verifier_child'),
          parent_run_id: verifierRoot.id,
          agent_role: 'worker',
        });
      } catch (err) {
        if (err instanceof AiloraError) verifierDispatchError = err;
      }
      expect(verifierDispatchError?.code).toBe('ERR_AUTH_FORBIDDEN');

      let retiredCoordinatorError: AiloraError | null = null;
      try {
        store.spawnRun({
          ...base('e2e_coord_rejected'),
          agent_role: 'coordinator',
        } as never);
      } catch (err) {
        if (err instanceof AiloraError) retiredCoordinatorError = err;
      }
      expect(retiredCoordinatorError?.code).toBe('ERR_VALIDATION');

      // A legacy coordinator parent row plus a nested legacy chain: no child dispatch is allowed.
      const legacyCoordinatorId = 'e2e_legacy_coord_root';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, parent_run_id, idempotency_key, trace_id, title, mode, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', NULL, 'k_e2e_legacy_coord_root', 'tr_legacy', 'Legacy coord', 'react', 'interrupted', 'coordinator', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(legacyCoordinatorId);
      });
      let legacyChildError: AiloraError | null = null;
      try {
        store.spawnRun({
          ...base('e2e_legacy_coord_child'),
          parent_run_id: legacyCoordinatorId,
          agent_role: 'worker',
        });
      } catch (err) {
        if (err instanceof AiloraError) legacyChildError = err;
      }
      expect(legacyChildError?.code).toBe('ERR_AUTH_FORBIDDEN');
    } finally {
      db.close();
    }
  });
});

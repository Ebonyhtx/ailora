import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { AiloraError, toolsForProfileNames } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import { BuiltInRunWorker, RunStore } from '../orchestrator/index.js';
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

/**
 * Deterministic runtime E2E harness for ADR-0040 Phase 1:
 * main → coordinator (depth 1) → verifier (depth 2), real BuiltInRunWorker + pool +
 * RunStore + role-filtered built-in tools, with a scripted model provider.
 */
describe('ADR-0040 Phase 1 E2E — coordinator-dispatched verifier and single presentation exit', () => {
  it('runs main→coordinator→verifier end-to-end with read-only verifier tools and zero child bubbles/cards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-role-e2e-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
      vault.create('role-e2e-master-key-1234');
      vault.setSecret('cred://openai', 'sk-role-e2e');

      const captured: Array<{ role: 'coordinator' | 'verifier' | 'worker'; options: unknown }> = [];
      let coordinatorCalls = 0;
      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'role-scripted-model',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async (options) => {
              const promptText = callPromptText(options);
              if (promptText.includes('Ailora Verifier')) {
                captured.push({ role: 'verifier', options });
                return textResponse(
                  '{"verdict":"pass","reasons":["已核对交付物，符合约定"],"required_changes":[]}',
                );
              }
              if (promptText.includes('Ailora Coordinator')) {
                captured.push({ role: 'coordinator', options });
                coordinatorCalls += 1;
                if (coordinatorCalls === 1) {
                  return toolCallResponse(
                    'spawn_subagent',
                    {
                      title: '核实交付物',
                      intent: '只读核验产物是否满足约定',
                      agent_role: 'verifier',
                    },
                    'tc_coord_spawn',
                  );
                }
                if (coordinatorCalls === 2) {
                  return toolCallResponse('wait_subagent', { timeout_ms: 5000 }, 'tc_coord_wait');
                }
                return toolCallResponse(
                  'finish',
                  { summary: '已完成协调与核验。', wait_for_children: true },
                  'tc_coord_finish',
                );
              }
              captured.push({ role: 'worker', options });
              return textResponse('unused worker response');
            },
          }),
      });

      const store = new RunStore(db);
      const coordinatorRun = store.spawnRun({
        schema_version: '1.0',
        idempotency_key: 'role_e2e_coordinator',
        trace_id: 'tr_role_e2e',
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: '协调大任务',
        intent: '拆分并核验交付物',
        acceptance_criteria: [],
        mode: 'react',
        credential_scope: [],
        constraints: { max_rounds: 8, max_cost_usd: 1.0, timeout_ms: 120_000, durability: 'async' },
        input_refs: [],
        agent_role: 'coordinator',
      }).run;
      expect(coordinatorRun.agent_role).toBe('coordinator');

      const worker = new BuiltInRunWorker(db, store, gateway, undefined, { dataDir: dir });
      await worker.drainQueuedRuns(3);
      // Allow any microtask-dispatched child drain to settle, then drain once more if needed.
      await worker.drainQueuedRuns(3);

      const coordinatorAfter = store.getRunById(coordinatorRun.id);
      expect(coordinatorAfter?.status).toBe('completed');
      const children = db
        .prepare(
          `SELECT id, title, status, agent_role, parent_run_id, worker_role, summary_md
           FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC`,
        )
        .all(coordinatorRun.id) as Array<{
        id: string;
        title: string;
        status: string;
        agent_role: string;
        parent_run_id: string;
        worker_role: string;
        summary_md: string | null;
      }>;
      expect(children).toHaveLength(1);
      const child = children[0]!;
      expect(child.agent_role).toBe('verifier');
      expect(child.parent_run_id).toBe(coordinatorRun.id);
      expect(child.worker_role).toBe('subagent');
      expect(child.status).toBe('completed');
      expect(child.summary_md).toContain('pass');

      // Verifier is strictly read-only: no RESULT.md write and no user bubbles/cards.
      expect(existsSync(join(dir, `tasks/${child.id}/RESULT.md`))).toBe(false);
      const childMessages = db
        .prepare('SELECT id, role, run_id FROM messages WHERE run_id = ?')
        .all(child.id) as Array<{ id: string; role: string; run_id: string }>;
      expect(childMessages).toHaveLength(0);
      const childCards = db
        .prepare('SELECT id FROM interaction_cards WHERE run_id = ?')
        .all(child.id) as Array<{ id: string }>;
      expect(childCards).toHaveLength(0);
      const allMsgs = db
        .prepare(
          `SELECT m.id, m.role, m.run_id, r.agent_role, r.parent_run_id
           FROM messages m JOIN runs r ON r.id = m.run_id
           WHERE r.parent_run_id IS NOT NULL`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(allMsgs).toHaveLength(0);

      // Role-filtered tool schemas sent to the provider.
      expect(captured.filter((c) => c.role === 'coordinator').length).toBeGreaterThanOrEqual(3);
      const coordinatorTools = callToolNames(
        captured.find((c) => c.role === 'coordinator')!.options,
      );
      expect(coordinatorTools).toEqual(toolsForProfileNames('coordinator').sort());
      expect(coordinatorTools).toContain('spawn_subagent');
      expect(coordinatorTools).not.toContain('present_media');
      expect(coordinatorTools).not.toContain('write');
      expect(coordinatorTools).not.toContain('shell');
      expect(coordinatorTools).not.toContain('web_fetch');

      const verifierCapture = captured.find((c) => c.role === 'verifier');
      expect(verifierCapture).toBeTruthy();
      const verifierTools = callToolNames(verifierCapture!.options);
      expect(verifierTools).toEqual(['glob', 'grep', 'read', 'read_library']);
      for (const denied of [
        'write',
        'edit',
        'apply_patch',
        'shell',
        'web_fetch',
        'browser',
        'mcp_call',
        'github',
        'spawn_subagent',
        'present_media',
        'ask_user',
        'finish',
      ]) {
        expect(verifierTools).not.toContain(denied);
      }
      // No worker-role execution happened in this flow.
      expect(captured.some((c) => c.role === 'worker')).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never lets main-dispatched root coordinator/verifier post user bubbles/cards and fails SOP roles closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-role-root-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
      vault.create('role-root-master-key-1234');
      vault.setSecret('cred://openai', 'sk-role-root');
      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'role-root-scripted',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async (options) => {
              const promptText = callPromptText(options);
              const isCoordinator = promptText.includes('Ailora Coordinator');
              const isVerifier = promptText.includes('Ailora Verifier');
              if (!isCoordinator && !isVerifier) return textResponse('unexpected role');
              // The failure cases return empty text so the loop fails without producing work.
              if (promptText.includes('root-verifier-empty')) return textResponse('');
              if (isVerifier)
                return textResponse(
                  '{"verdict":"pass","reasons":["只读核验未发现问题"],"required_changes":[]}',
                );
              if (promptText.includes('root-coordinator-empty')) return textResponse('');
              return toolCallResponse(
                'finish',
                { summary: '协调完成：已汇总子任务摘要。', wait_for_children: true },
                'tc_root_coord_finish',
              );
            },
          }),
      });
      const store = new RunStore(db);
      const progressEvents: Array<{
        runId: string;
        state: string;
        reason: string;
        isRoot?: boolean | undefined;
        terminal?: boolean | undefined;
      }> = [];
      const worker = new BuiltInRunWorker(db, store, gateway, undefined, {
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
      const base = (key: string) => ({
        schema_version: '1.0' as const,
        idempotency_key: key,
        trace_id: `tr_${key}`,
        thread_id: 'thread_main',
        session_key: 'ailora:web:thread_main',
        title: key,
        intent: 'Main-dispatched root role presentation check',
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

      const rootRuns: Array<{ id: string; role: 'coordinator' | 'verifier'; expect: string }> = [
        { id: 'root-verifier-ok', role: 'verifier', expect: 'completed' },
        { id: 'root-verifier-empty', role: 'verifier', expect: 'failed' },
        { id: 'root-coordinator-ok', role: 'coordinator', expect: 'completed' },
        { id: 'root-coordinator-empty', role: 'coordinator', expect: 'failed' },
      ];
      const createdRootIds: string[] = [];
      for (const entry of rootRuns) {
        const spawned = store.spawnRun({
          ...base(entry.id),
          title: entry.id,
          agent_role: entry.role,
        }).run;
        createdRootIds.push(spawned.id);
        expect(spawned.parent_run_id).toBeNull();
        await worker.drainQueuedRuns(1);
        const after = store.getRunById(spawned.id);
        expect(after?.status).toBe(entry.expect);
        const msgs = db
          .prepare('SELECT id FROM messages WHERE run_id = ?')
          .all(spawned.id) as Array<{ id: string }>;
        expect(msgs, `${entry.id} must not post user bubbles`).toHaveLength(0);
        const cards = db
          .prepare('SELECT id FROM interaction_cards WHERE run_id = ?')
          .all(spawned.id) as Array<{ id: string }>;
        expect(cards, `${entry.id} must not emit cards`).toHaveLength(0);
      }

      // Defense-in-depth: a malformed/manual verifier SOP row must fail closed at execution,
      // even though RunStore.spawnRun also rejects SOP + non-worker roles at creation.
      const sopId = 'root-verifier-sop';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', ?, 'tr_root_sop', 'SOP verifier', 'sop',
             'sop.reminder.deliver', 'queued', 'verifier',
             '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(sopId, 'k_root_verifier_sop');
      });
      await worker.drainQueuedRuns(1);
      expect(store.getRunById(sopId)?.status).toBe('failed');
      expect(
        (
          db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ?').get(sopId) as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM library_items').get() as { cnt: number }).cnt,
      ).toBe(0);

      // A malformed root non-verifier SOP row (verifier runs stay hidden from progress) must
      // surface root-only needs_attention/run_failed without posting anything to the user.
      const coordinatorSopId = 'root-coordinator-sop';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', ?, 'tr_root_coord_sop', 'SOP coordinator', 'sop',
             'sop.reminder.deliver', 'queued', 'coordinator',
             '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(coordinatorSopId, 'k_root_coordinator_sop');
      });
      await worker.drainQueuedRuns(1);
      expect(store.getRunById(coordinatorSopId)?.status).toBe('failed');
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ?')
            .get(coordinatorSopId) as {
            cnt: number;
          }
        ).cnt,
      ).toBe(0);
      expect(progressEvents.filter((event) => event.runId === coordinatorSopId)).toContainEqual(
        expect.objectContaining({
          state: 'needs_attention',
          reason: 'run_failed',
          isRoot: true,
          terminal: true,
        }),
      );

      // Defense-in-depth: even a malformed child worker SOP row must fail closed without
      // putting reminder/library output in front of the user.
      const childSopId = 'child-worker-sop';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, parent_run_id, idempotency_key, trace_id, title, mode, sop_id, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', ?, 'k_child_worker_sop', 'tr_child_sop', 'Child SOP',
             'sop', 'sop.reminder.deliver', 'queued', 'worker',
             '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(childSopId, createdRootIds[0]!);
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

  it('fails closed on child worker approval interruption without cards, bubbles, or approval rows', async () => {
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
      const gateway = new ModelGateway({
        db,
        vault,
        catalog: {
          balanced: [
            {
              provider: 'openai',
              modelId: 'child-approval-scripted',
              credentialHandle: 'cred://openai',
              inputCostPer1M: 0,
              outputCostPer1M: 0,
            },
          ],
        },
        resolveLanguageModel: () =>
          new MockLanguageModelV4({
            doGenerate: async (options) => {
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
          }),
      });
      const store = new RunStore(db);
      const progressEvents: Array<{
        runId: string;
        state: string;
        reason: string;
        isRoot?: boolean | undefined;
        terminal?: boolean | undefined;
      }> = [];
      const worker = new BuiltInRunWorker(db, store, gateway, undefined, {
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
        agent_role: 'coordinator',
      }).run;
      store.transitionRun(parent.id, 'running');
      store.transitionRun(parent.id, 'completed');
      const child = store.spawnRun({
        ...base('child-approval-worker'),
        parent_run_id: parent.id,
        agent_role: 'worker',
      }).run;
      expect(child.worker_role).toBe('subagent');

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

  it('rejects worker dispatch and depth-3 run creation through the real RunStore', () => {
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

      const coordinatorRoot = store.spawnRun({
        ...base('e2e_coord_root'),
        agent_role: 'coordinator',
      }).run;
      // Malformed depth-2 coordinator (bypassing validation) must not be able to spawn depth 3.
      const depth2CoordinatorId = 'e2e_malformed_depth2_coord';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, parent_run_id, idempotency_key, trace_id, title, mode, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', ?, 'k_e2e_depth2_coord', 'tr_depth2', 'Depth2 coord', 'react', 'running', 'coordinator', '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(depth2CoordinatorId, coordinatorRoot.id);
      });
      let depth3Error: AiloraError | null = null;
      try {
        store.spawnRun({
          ...base('e2e_depth3_worker'),
          parent_run_id: depth2CoordinatorId,
          agent_role: 'worker',
        });
      } catch (err) {
        if (err instanceof AiloraError) depth3Error = err;
      }
      expect(depth3Error?.code).toBe('ERR_AUTH_FORBIDDEN');
      expect(depth3Error?.message).toMatch(/depth/i);
    } finally {
      db.close();
    }
  });
});

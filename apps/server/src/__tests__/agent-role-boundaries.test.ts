import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
import type { AcceptancePresentationRequest } from '../orchestrator/acceptance/index.js';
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
 * Deterministic runtime E2E harness for ADR-0040/0047 two-layer roles:
 * main → worker (depth 1) and pipeline-dispatched read-only verifier root, real
 * RunWorker + RunStore + role-filtered built-in tools, with a scripted model provider.
 */
describe('ADR-0040/0047 two-layer roles — pipeline verifier and single presentation exit', () => {
  it('runs main→worker→pipeline verifier end-to-end with read-only verifier tools and zero subagent bubbles/cards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-role-e2e-'));
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
      vault.create('role-e2e-master-key-1234');
      vault.setSecret('cred://openai', 'sk-role-e2e');

      const captured: Array<{ role: 'verifier' | 'worker'; options: unknown }> = [];
      let workerCalls = 0;
      const gateway = createGateway(
        db,
        vault,
        async (rawOptions) => {
          const options = rawOptions as Parameters<typeof callPromptText>[0];
          const promptText = callPromptText(options);
          if (promptText.includes('Ailora Clean-Room Evaluator')) {
            captured.push({ role: 'verifier', options });
            const refs = [
              ...promptText
                .replace(
                  /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
                  '',
                )
                .matchAll(/ev_[0-9a-f]{24}/g),
            ].map((match) => match[0]);
            if (refs.length === 0) {
              return toolCallResponse('artifact_glob', { pattern: '*' }, 'tc_eval_glob');
            }
            const ref = refs[refs.length - 1]!;
            return toolCallResponse(
              'submit_verdict',
              {
                verdict: 'pass',
                summary: '已核对交付物，符合约定。',
                evidence_refs: [ref],
                criteria: [{ criterion: '内容完整', status: 'satisfied', evidence_refs: [ref] }],
              },
              'tc_eval_verdict',
            );
          }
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
        verification_brief: {
          deliverable_count: 1,
          artifact_kind: 'markdown_document',
          verify_depth: 'deep',
        },
      }).run;
      expect(workerRun.agent_role).toBe('worker');

      const presentations: AcceptancePresentationRequest[] = [];
      const worker = new RunWorker(db, store, gateway, undefined, {
        dataDir: dir,
        onPresentation: async (request) => {
          presentations.push(request);
          return {
            deliverToChat: true,
            action: request.runtimeAction,
            safeSummaryKey: request.runtimeSafeSummaryKey,
            includeDeliverables: request.includeDeliverables,
            presentationText: '报告已经准备好。',
          };
        },
      });
      await worker.drainQueuedRuns(3);
      await worker.drainQueuedRuns(3);

      const workerAfter = store.getRunById(workerRun.id);
      expect(workerAfter?.status).toBe('completed');
      const verifierRuns = db
        .prepare(
          `SELECT id, title, status, agent_role, parent_run_id, summary_md
           FROM runs WHERE agent_role = 'verifier' ORDER BY created_at ASC`,
        )
        .all() as Array<{
        id: string;
        title: string;
        status: string;
        agent_role: string;
        parent_run_id: string | null;
        summary_md: string | null;
      }>;
      expect(verifierRuns).toHaveLength(1);
      const verifierRun = verifierRuns[0]!;
      expect(verifierRun.parent_run_id).toBeNull();
      expect(verifierRun.status).toBe('completed');
      expect(verifierRun.summary_md).toContain('pass');

      // Verifier is strictly read-only: no internal RESULT.md artifact and no user bubbles/cards.
      expect(existsSync(join(dir, `tasks/${verifierRun.id}/RESULT.md`))).toBe(false);
      const subagentMessages = db
        .prepare(
          `SELECT m.id, m.role, m.run_id FROM messages m JOIN runs r ON r.id = m.run_id
           WHERE r.agent_role <> 'worker'`,
        )
        .all() as Array<{ id: string; role: string; run_id: string }>;
      expect(subagentMessages).toHaveLength(0);
      const subagentCards = db
        .prepare(
          `SELECT c.id FROM interaction_cards c JOIN runs r ON r.id = c.run_id
           WHERE r.agent_role <> 'worker'`,
        )
        .all() as Array<{ id: string }>;
      expect(subagentCards).toHaveLength(0);

      // Single main presentation exit for the worker run; verifier prose never reaches it.
      expect(presentations).toHaveLength(1);
      expect(presentations[0]?.handoff.role).toBe('worker');
      expect(presentations[0]?.handoff.run_id).toBe(workerRun.id);

      // Role-filtered tool schemas sent to the provider.
      const workerCapture = captured.find((c) => c.role === 'worker');
      expect(workerCapture).toBeTruthy();
      const workerTools = callToolNames(workerCapture!.options);
      const expectedWorkerTools = toolsForProfileNames('worker')
        .filter((name) => name !== 'commit_goal_changes')
        .filter((name) => !(SANDBOX_DEPENDENT_WORKER_TOOLS as readonly string[]).includes(name))
        .sort();
      expect(workerTools).toEqual(expectedWorkerTools);
      // No broker is attached in this harness, so sandbox-dependent tools are hidden (ADR-0066).
      expect(workerTools).not.toContain('shell');
      expect(workerTools).not.toContain('package_install');
      expect(workerTools).not.toContain('spawn_subagent');
      expect(workerTools).not.toContain('present_media');
      expect(workerTools).not.toContain('present_question');

      const verifierCapture = captured.find((c) => c.role === 'verifier');
      expect(verifierCapture).toBeTruthy();
      const verifierTools = callToolNames(verifierCapture!.options);
      expect(verifierTools).toEqual([...toolsForProfileNames('verifier')].sort());
      expect(verifierTools).toHaveLength(11);
      expect(verifierTools).toContain('submit_verdict');
      expect(verifierTools).toContain('verify_exec');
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
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never lets root verifier or retired coordinator runs post user bubbles/cards and fails SOP roles closed', async () => {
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
        async (rawOptions) => {
          const options = rawOptions as Parameters<typeof callPromptText>[0];
          const promptText = callPromptText(options);
          const isVerifier = promptText.includes('Ailora Clean-Room Evaluator');
          if (!isVerifier) return textResponse('unexpected role');
          // The failure case returns empty text so the loop fails without producing work.
          if (promptText.includes('root-verifier-empty')) return textResponse('');
          const refs = [
            ...promptText
              .replace(
                /<evaluator_artifact_preview_index[^>]*>[\s\S]*?<\/evaluator_artifact_preview_index>/g,
                '',
              )
              .matchAll(/ev_[0-9a-f]{24}/g),
          ].map((match) => match[0]);
          if (refs.length === 0) {
            return toolCallResponse('artifact_glob', { pattern: '*' }, 'tc_eval_glob_root');
          }
          const ref = refs[refs.length - 1]!;
          return toolCallResponse(
            'submit_verdict',
            {
              verdict: 'pass',
              summary: '只读核验未发现问题。',
              evidence_refs: [ref],
              criteria: [],
            },
            'tc_eval_verdict_root',
          );
        },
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

      const rootRuns: Array<{ id: string; role: 'verifier'; expect: string }> = [
        { id: 'root-verifier-ok', role: 'verifier', expect: 'completed' },
        { id: 'root-verifier-empty', role: 'verifier', expect: 'failed' },
      ];
      const createdRootIds: string[] = [];
      for (const entry of rootRuns) {
        const spawned = store.spawnRun({
          ...base(entry.id),
          title: entry.id,
          intent: entry.id,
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

      // A historical coordinator row is read-only: the execution entry marks an unfinished one
      // interrupted with legacy_role_retired and never posts anything or drains it again.
      const legacyCoordinatorSopId = 'root-coordinator-sop';
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, idempotency_key, trace_id, title, mode, sop_id, status,
             agent_role, created_at, updated_at
           ) VALUES (?, 'thread_main', ?, 'tr_root_coord_sop', 'SOP coordinator', 'sop',
             'sop.reminder.deliver', 'queued', 'coordinator',
             '2026-12-12T00:00:00Z', '2026-12-12T00:00:00Z')`,
        ).run(legacyCoordinatorSopId, 'k_root_coordinator_sop');
      });
      await worker.drainQueuedRuns(1);
      const legacyAfter = store.getRunById(legacyCoordinatorSopId);
      expect(legacyAfter?.status).toBe('interrupted');
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE run_id = ?')
            .get(legacyCoordinatorSopId) as { cnt: number }
        ).cnt,
      ).toBe(0);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM library_items').get() as { cnt: number }).cnt,
      ).toBe(0);
      // A second drain never picks the retired run up again.
      await worker.drainQueuedRuns(1);
      expect(store.getRunById(legacyCoordinatorSopId)?.status).toBe('interrupted');

      // Defense-in-depth: even a malformed legacy child worker SOP row must fail closed without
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

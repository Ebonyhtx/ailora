import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import {
  AiloraError,
  SUBAGENT_FORBIDDEN_TOOL_NAMES,
  assertToolAllowedForRole,
  toolsForMainAgent,
  toolsForSubagentTemplate,
} from '@ailora/protocol';
import { listAgentMessagesByRun } from '../db/agent-messages-store.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import { listThreadInbox } from '../db/thread-inbox-store.js';
import { ModelGateway } from '../llm/index.js';
import { MainAgentLoopFacade, SubagentRuntime } from '../orchestrator/agent-loop-runtime.js';
import { RunStore, RunWorker } from '../orchestrator/index.js';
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
 * Deterministic runtime E2E harness for ADR-0040/0047/0123 two-layer roles:
 * `main` (depth 0, Sole Presentation Exit) -> async subagents (depth 1) sharing one unified
 * `AgentLoop` engine with strict role/template toolsets and historical `verifier`/`coordinator`
 * read-only compatibility.
 */
describe('ADR-0123 two-layer roles — unified AgentLoop, template boundaries & Sole Presentation Exit', () => {
  it('runs main -> async subagent end-to-end with template-filtered tools and zero direct subagent bubbles/cards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-role-e2e-'));
    const workspaceRoot = join(dir, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
      vault.create('role-e2e-master-key-1234');
      vault.setSecret('cred://openai', 'sk-role-e2e');

      const capturedToolsByCall: string[][] = [];
      const wokeThreads: string[] = [];
      let callCount = 0;

      const gateway = createGateway(
        db,
        vault,
        async (rawOptions) => {
          callCount += 1;
          capturedToolsByCall.push(callToolNames(rawOptions));
          if (callCount === 1) {
            return toolCallResponse(
              'send_message',
              {
                to: 'main',
                kind: 'done',
                content: '调研已完成，关键发现已整理完毕。',
              },
              'tc_sub_done',
            );
          }
          return textResponse('Done.');
        },
        'role-scripted-model',
      );

      const store = new RunStore(db);
      const runtime = new SubagentRuntime({
        db,
        runStore: store,
        gateway,
        dataDir: dir,
        workspaceRoot,
        sandboxAvailable: true,
        onWakeThreadInbox: (threadId) => wokeThreads.push(threadId),
      });

      const spawned = await runtime.spawnSubagent(
        {
          goal: '只读核查仓库目录并汇报发现',
          template: 'research',
          name: 'scout-1',
          context_mode: 'fresh',
          isolation: 'shared',
        },
        {
          threadId: 'thread_main',
          traceId: 'tr_role_e2e',
          lane: 'interactive',
        },
      );
      expect(spawned.ok).toBe(true);
      expect(spawned.run_id).toBeTruthy();

      await runtime.waitForSubagent(spawned.run_id!);

      const after = store.getRunById(spawned.run_id!);
      expect(after?.status).toBe('completed');
      expect(after?.template).toBe('research');
      expect(after?.lane).toBe('interactive');

      // Sole Presentation Exit: subagent NEVER writes user-visible bubbles or interaction cards directly.
      const subagentMessages = db
        .prepare('SELECT id FROM messages WHERE run_id = ?')
        .all(spawned.run_id!) as Array<{ id: string }>;
      expect(subagentMessages).toHaveLength(0);
      const subagentCards = db
        .prepare('SELECT id FROM interaction_cards WHERE run_id = ?')
        .all(spawned.run_id!) as Array<{ id: string }>;
      expect(subagentCards).toHaveLength(0);

      // Instead, findings land privately in `agent_messages` + `thread_inbox` to wake `main`.
      const agentMsgs = listAgentMessagesByRun(db, spawned.run_id!);
      expect(agentMsgs.some((m) => m.from_role === 'subagent' && m.kind === 'done')).toBe(true);
      const inboxItems = listThreadInbox(db, 'thread_main', { statuses: ['pending'] });
      expect(inboxItems.some((item) => item.kind === 'subagent_message')).toBe(true);
      expect(wokeThreads).toContain('thread_main');

      // Exact template-filtered toolset sent to provider (7 tools for `research` without MCP).
      expect(capturedToolsByCall.length).toBeGreaterThanOrEqual(1);
      const researchTools = capturedToolsByCall[0]!;
      expect(researchTools).toEqual(
        toolsForSubagentTemplate('research', {
          hasEnabledMcpServers: false,
          sandboxAvailable: true,
        }).sort(),
      );
      expect(researchTools).toHaveLength(7);
      for (const forbidden of SUBAGENT_FORBIDDEN_TOOL_NAMES) {
        expect(researchTools).not.toContain(forbidden);
      }
      expect(researchTools).not.toContain('write');
      expect(researchTools).not.toContain('edit');
      expect(researchTools).not.toContain('shell');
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
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces exact main (19/20) vs specialist subagent tool boundaries and forbids subagent -> subagent messaging', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ailora-role-tools-'));
    const workspaceRoot = join(dir, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
      vault.create('role-tools-master-key-1234');
      vault.setSecret('cred://openai', 'sk-role-tools');

      const gateway = createGateway(db, vault, async () => textResponse('ok'), 'role-tools-model');
      const store = new RunStore(db);
      const facade = new MainAgentLoopFacade({
        db,
        runStore: store,
        gateway,
        dataDir: dir,
        workspaceRoot,
        sandboxAvailable: true,
      });

      const mainToolSet = facade.assembleMainToolSet({
        threadId: 'thread_main',
        traceId: 'tr_main_tools',
        companionTools: {},
        hasEnabledMcpServers: false,
        sandboxAvailable: true,
      });
      expect(Object.keys(mainToolSet).sort()).toEqual(
        toolsForMainAgent({ hasEnabledMcpServers: false, sandboxAvailable: true }).sort(),
      );
      expect(Object.keys(mainToolSet)).toHaveLength(19);
      expect(mainToolSet['browser']).toBeUndefined();
      expect(mainToolSet['send_email']).toBeUndefined();
      expect(mainToolSet['request_human_checkpoint']).toBeUndefined();

      // Role assertions reject cross-role escalation.
      expect(() => assertToolAllowedForRole('worker', 'spawn_subagent')).toThrowError(AiloraError);
      expect(() => assertToolAllowedForRole('worker', 'present')).toThrowError(AiloraError);
      expect(() => assertToolAllowedForRole('worker', 'memory')).toThrowError(AiloraError);
      expect(() => assertToolAllowedForRole('main', 'browser')).toThrowError(AiloraError);
      expect(() => assertToolAllowedForRole('main', 'send_email')).toThrowError(AiloraError);

      // Subagent sending to another subagent (instead of 'main') fails closed.
      const subTools = facade.subagentRuntime.assembleSubagentTools({
        runId: 'run_sub_1',
        threadId: 'thread_main',
        subagentName: 'worker-1',
        template: 'worker',
        baseTemplate: 'worker',
        allowedToolNames: toolsForSubagentTemplate('worker', {
          hasEnabledMcpServers: false,
          sandboxAvailable: true,
        }),
        workspaceCwd: '.',
        sandboxAvailable: true,
        inboundEmail: false,
        apiProtocol: 'openai_chat',
        modelCapabilities: { vision: false, pdf: false, audio: false, video: false },
        traceId: 'tr_cross',
        abortSignal: new AbortController().signal,
        onPendingVisualObservation: () => undefined,
      });
      const crossSend = (await subTools['send_message']!.execute!(
        { to: 'worker-2', kind: 'progress', content: 'ping peer' },
        { toolCallId: 'tc_cross', messages: [] } as never,
      )) as { ok: boolean; error_code?: string };
      expect(crossSend.ok).toBe(false);
      expect(crossSend.error_code).toBe('ERR_AUTH_FORBIDDEN');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects nested worker dispatch, retired coordinator creation, depth >1, and resuming legacy verifier/coordinator rows through RunStore', () => {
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

      // Historical `verifier` rows remain read-only and cannot be resumed as subagents.
      let resumeVerifierError: AiloraError | null = null;
      try {
        store.reopenSubagentRunForResume(verifierRoot.id);
      } catch (err) {
        if (err instanceof AiloraError) resumeVerifierError = err;
      }
      expect(resumeVerifierError?.code).toBe('ERR_AUTH_FORBIDDEN');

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

      // Historical `coordinator` rows remain read-only: no child dispatch and no resume.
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

      let resumeCoordError: AiloraError | null = null;
      try {
        store.reopenSubagentRunForResume(legacyCoordinatorId);
      } catch (err) {
        if (err instanceof AiloraError) resumeCoordError = err;
      }
      expect(resumeCoordError?.code).toBe('ERR_AUTH_FORBIDDEN');
    } finally {
      db.close();
    }
  });
});

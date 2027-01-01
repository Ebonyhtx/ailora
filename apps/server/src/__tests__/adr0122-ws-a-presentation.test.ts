import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it } from 'vitest';
import { deriveRouteDecision } from '@ailora/protocol';
import { ApprovalGate } from '../approval/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { ModelGateway } from '../llm/index.js';
import type { TierCatalog } from '../llm/catalog.js';
import { RunStore, createSqliteFallbackDeskBridge } from '../orchestrator/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  buildBuiltinWorkerSystemPrefix,
  createBuiltinWorkerTools,
} from '../worker/index.js';

type MockResponse = Awaited<ReturnType<MockLanguageModelV4['doGenerate']>>;

const USAGE = {
  inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 24, text: 24, reasoning: 0 },
};

function toolResponse(toolName: string, input: Record<string, unknown>, id = 'tc_1'): MockResponse {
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

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function createHarness(
  onGenerate: (options: unknown, modelId: string) => MockResponse,
  catalogOverride?: TierCatalog,
) {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-adr0122-wsa-'));
  const db = openAiloraDatabase({ dbPath: join(dir, 'ailora.db') });
  runMigrations(db);
  const vault = new SealedVault(join(dir, 'vault.enc'), new SecretRedactor());
  vault.create('test-vault-master-key-1234');
  const catalog: TierCatalog = catalogOverride ?? {
    fast_cheap: [
      {
        provider: 'openai',
        modelId: 'fast-model',
        credentialHandle: 'cred://openai',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
      },
    ],
    balanced: [
      {
        provider: 'openai',
        modelId: 'balanced-main-model',
        credentialHandle: 'cred://openai',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
      },
    ],
    deep: [
      {
        provider: 'openai',
        modelId: 'deep-worker-model',
        credentialHandle: 'cred://openai',
        inputCostPer1M: 0,
        outputCostPer1M: 0,
      },
    ],
  };
  const gateway = new ModelGateway({
    db,
    vault,
    catalog,
    resolveLanguageModel: (route) =>
      new MockLanguageModelV4({
        doGenerate: async (options) => onGenerate(options, route.modelId),
      }),
  });
  const store = new RunStore(db);
  const approvalGate = new ApprovalGate(db);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, vault, gateway, store, approvalGate };
}

describe('ADR-0122 Workstream A — Explicit-Only Publishing & Draft/Deliverable Separation', () => {
  it('enforces explicit-only Collection publishing: scratch files never auto-publish even with Chinese document intent, while explicit publish_to_collection / deliverable_paths still work', async () => {
    let step = 0;
    const h = createHarness(() => {
      step += 1;
      if (step === 1) {
        return toolResponse('write', {
          path: 'report.md',
          content: '# 草稿\n\n未声明 publish_to_collection。',
        });
      }
      if (step === 2) {
        return toolResponse('write', {
          path: 'helper.py',
          content: 'print(1)\n',
        });
      }
      return toolResponse('send_message', {
        to: 'main',
        kind: 'done',
        content: '已完成调研并整理结论。',
      });
    });

    const run = h.store.spawnRun({
      schema_version: '1.0',
      idempotency_key: 'ik_no_heuristic_publish',
      trace_id: 'tr_no_heuristic',
      thread_id: 'thread_main',
      session_key: 'ailora:web:thread_main',
      title: '写一篇报告并保存到收藏',
      intent: '写一篇报告并保存到收藏',
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 4, max_cost_usd: 1, timeout_ms: 60_000, durability: 'async' },
      input_refs: [],
    }).run;

    const bridge = createSqliteFallbackDeskBridge(h.db, h.dir, () => undefined);
    const adapter = new BuiltinGeneralWorkerAdapter();
    const res = await adapter.execute(
      {
        runId: run.id,
        threadId: 'thread_main',
        traceId: 'tr_no_heuristic',
        title: '写一篇报告并保存到收藏',
        intent: '写一篇报告并保存到收藏',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        workspaceSubdir: `tasks/${run.id}`,
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 60_000,
        inputRefs: [],
        metadata: { task_kind: 'document' },
      },
      {
        db: h.db,
        dataDir: h.dir,
        gateway: h.gateway,
        approvalGate: h.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        deskBridge: bridge,
      },
    );
    expect(res.status).toBe('completed');
    expect(res.artifacts).toHaveLength(0);
    const zeroCount = (
      h.db
        .prepare('SELECT COUNT(*) AS cnt FROM library_items WHERE source_run_id = ?')
        .get(run.id) as { cnt: number }
    ).cnt;
    expect(zeroCount).toBe(0);

    // Now test explicit nomination via unified publish(kind='file'): ONLY nominated file enters Collection.
    const workspace = join(h.dir, `tasks/${run.id}`);
    writeFileSync(join(workspace, 'final-summary.md'), '# 正式报告\n\n最终成品。', 'utf8');
    writeFileSync(join(workspace, 'raw_video.mp4'), Buffer.from('mp4-data'));
    const session = createBuiltinWorkerTools(
      {
        runId: run.id,
        threadId: 'thread_main',
        traceId: 'tr_explicit',
        title: '显式交付测试',
        intent: '导出最终报告',
        mode: 'react',
        adapter: 'builtin',
        acceptanceCriteria: [],
        workspaceSubdir: `tasks/${run.id}`,
        maxRounds: 4,
        maxCostUsd: 1,
        timeoutMs: 60_000,
        inputRefs: [],
      },
      {
        db: h.db,
        dataDir: h.dir,
        gateway: h.gateway,
        approvalGate: h.approvalGate,
        abortSignal: new AbortController().signal,
        drainSteers: () => [],
        deskBridge: bridge,
      },
    );
    const publishOut = (await (
      session.tools.publish!.execute as unknown as (input: unknown) => Promise<{ ok: boolean }>
    )({
      kind: 'file',
      path: 'final-summary.md',
    })) as { ok: boolean };
    expect(publishOut.ok).toBe(true);
    const publishedRows = h.db
      .prepare('SELECT title FROM library_items WHERE source_run_id = ?')
      .all(run.id) as Array<{ title: string }>;
    expect(publishedRows).toHaveLength(1);
    expect(publishedRows[0]?.title).toContain('正式报告');
  });

  it('keeps conclusion_only with 0 deliverables free of bogus HUMAN_ONLY_ARTIFACT_KINDS gates even when brief mentions a media kind', () => {
    const decision = deriveRouteDecision({
      delivery_mode: 'conclusion_only',
      deliverable_count: 0,
      artifact_kind: 'video_file',
    });
    expect(decision.route).toBe('none');
    expect(decision.matched_rule_id).toBe('R-NONE-01');
    expect(decision.human_checkpoint_required).toBe(false);
  });

  it('updates worker system prompt to reframe send_message as private findings, allow tool-outputs reads, and document unified adaptive read', () => {
    const prefix = buildBuiltinWorkerSystemPrefix(true, true, 'local_process');
    expect(prefix).not.toContain('1-2 warm');
    expect(prefix).not.toContain('Never read `tool-outputs/*`');
    expect(prefix).toContain('PRIVATE internal input');
    expect(prefix).toContain('adaptive 5-modality');
    expect(prefix).toContain('local-first ASR with zero cloud fallback');
    expect(prefix).not.toContain('inspect_image');
    expect(prefix).not.toContain('transcribe_audio');
    expect(prefix).toContain('tool-outputs/*');
    expect(prefix).toContain('NEVER call `publish` on scratch artifacts');
  });
});

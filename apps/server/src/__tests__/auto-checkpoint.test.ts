import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SYSTEM_META_KEYS,
  resolveLocalHumanGatePolicy,
  runHasExternalCommitment,
  writeSystemMeta,
} from '../config/system-meta.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { RunStore } from '../orchestrator/index.js';
import { createBuiltinWorkerTools } from '../worker/builtin-tools.js';

type MutableBrief = NonNullable<Parameters<RunStore['spawnRun']>[0]['verification_brief']>;

function spawnAppRun(db: ReturnType<typeof openAiloraDatabase>, key: string, brief: MutableBrief) {
  const store = new RunStore(db);
  return store.spawnRun({
    schema_version: '1.0',
    idempotency_key: key,
    trace_id: `tr_${key}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: '阅读应用',
    intent: '把文章做成阅读应用',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: {
      max_rounds: 4,
      max_cost_usd: 1.0,
      timeout_ms: 60_000,
      durability: 'async',
    },
    input_refs: [],
    verification_brief: brief,
  }).run;
}

function workerCheckpointTool(
  db: ReturnType<typeof openAiloraDatabase>,
  dataDir: string,
  runId: string,
  traceId = 'tr_auto_tool',
) {
  const built = createBuiltinWorkerTools(
    {
      runId,
      traceId,
      threadId: 'thread_main',
      mode: 'react',
      adapter: 'builtin',
      title: '本地应用',
      intent: '制作应用',
      workspaceSubdir: `tasks/${runId}`,
      acceptanceCriteria: [],
      maxRounds: 4,
      maxCostUsd: 1.0,
      timeoutMs: 60_000,
      inputRefs: [],
      metadata: {},
    },
    {
      db,
      dataDir,
      approvalGate: {} as never,
      preapprovalStore: {} as never,
      gateway: {} as never,
      abortSignal: new AbortController().signal,
      drainSteers: () => [],
    },
  );
  return built.tools['request_human_checkpoint'] as unknown as {
    execute: (
      input: Record<string, unknown>,
      opts: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  };
}

const executeOpts = (id: string) => ({ toolCallId: id, messages: [], context: {} });

describe('ADR-0083 local delivery policy and human judgment gate', () => {
  it('separates local convenience from human judgment in the pure policy helper', () => {
    expect(
      resolveLocalHumanGatePolicy({
        hasExternalCommitment: false,
        hasSpend: false,
        declaredCheckpointCount: 0,
        humanJudgmentCriteriaCount: 0,
        hasHumanOnlyArtifactKind: false,
        routeNeedsHuman: false,
      }),
    ).toEqual({
      human_required: false,
      auto_deliver_allowed: true,
      reason: 'local_no_human_judgment',
    });
    expect(
      resolveLocalHumanGatePolicy({
        hasExternalCommitment: false,
        hasSpend: false,
        declaredCheckpointCount: 0,
        humanJudgmentCriteriaCount: 1,
        hasHumanOnlyArtifactKind: false,
        routeNeedsHuman: false,
      }),
    ).toEqual({
      human_required: false,
      auto_deliver_allowed: true,
      reason: 'local_no_human_judgment',
    });
    for (const signal of [
      { hasExternalCommitment: true },
      { hasSpend: true },
      { declaredCheckpointCount: 1 },
      { hasHumanOnlyArtifactKind: true },
      { routeNeedsHuman: true },
    ]) {
      const policy = resolveLocalHumanGatePolicy({
        hasExternalCommitment: false,
        hasSpend: false,
        declaredCheckpointCount: 0,
        humanJudgmentCriteriaCount: 0,
        hasHumanOnlyArtifactKind: false,
        routeNeedsHuman: false,
        ...signal,
      });
      expect(policy.human_required, JSON.stringify(signal)).toBe(true);
      expect(policy.auto_deliver_allowed).toBe(false);
      expect(policy.reason).toBe('human_judgment_required');
    }
  });

  it('worker request_human_checkpoint always suspends and never fakes local auto approval', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dir = mkdtempSync(join(tmpdir(), 'ailora-human-cp-'));
    try {
      runMigrations(db);
      writeSystemMeta(
        db,
        SYSTEM_META_KEYS.uiPrefs,
        JSON.stringify({ auto_approve_local_checkpoints: true }),
      );
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
      };
      const run = spawnAppRun(db, 'worker-always-suspend', brief);
      const tool = workerCheckpointTool(db, dir, run.id);
      for (const input of [
        {
          checkpoint_key: 'aesthetic_read',
          kind: 'aesthetic',
          title: '整体观感',
          prompt: '看看好不好看',
        },
        {
          checkpoint_key: 'pick_style',
          kind: 'direction',
          title: '挑个方向',
          prompt: 'A 还是 B',
        },
        {
          checkpoint_key: 'custom_check',
          kind: 'custom',
          title: '自定义确认',
          prompt: '请确认',
        },
        {
          checkpoint_key: 'pay_check',
          kind: 'spend',
          title: '确认花费',
          prompt: '这一步会产生花费',
          spend: { amount: 1, currency: 'USD', target: 'Bookshop', quote_ref: 'quote-1' },
        },
      ]) {
        const result = await tool.execute(
          input,
          executeOpts(`tc_${String(input['checkpoint_key'])}`),
        );
        expect(result['awaiting_checkpoint']).toBe(true);
        expect(result['auto_approved']).toBeUndefined();
      }
      const audits = (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'checkpoint.auto_passed' AND target_ref = ?",
          )
          .get(run.id) as { n: number }
      ).n;
      expect(audits).toBe(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on legacy, partial, or malformed persisted external-commitment markers', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const brief: MutableBrief = {
        deliverable_count: 1,
        artifact_kind: 'static_html',
        artifact_kinds: ['static_html'],
        human_judgment_criteria: ['确认'],
      };
      const run = spawnAppRun(db, 'external-markers', brief);
      expect(runHasExternalCommitment(db, run.id)).toBe(false);

      const setRunFields = (fields: Record<string, string | null>) => {
        const keys = Object.keys(fields);
        db.prepare(
          `UPDATE runs SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`,
        ).run(...keys.map((key) => fields[key] ?? null), run.id);
      };

      for (const fields of [
        {
          route_rule_id: 'R-EXT-01',
          verification_route: 'external_commitment',
          route_reason_codes_json: '[]',
          verification_brief_json: JSON.stringify({ external_commitment: false }),
        },
        {
          route_rule_id: 'R-EVAL-01',
          verification_route: 'independent_eval',
          route_human_checkpoint_reasons_json: '[]',
          route_reason_codes_json: JSON.stringify(['external_commitment']),
          verification_brief_json: JSON.stringify({ external_commitment: false }),
        },
        {
          route_rule_id: 'R-EVAL-01',
          verification_route: 'independent_eval',
          route_human_checkpoint_reasons_json: '{}',
          route_reason_codes_json: '[]',
          verification_brief_json: JSON.stringify({ external_commitment: false }),
        },
        {
          route_rule_id: 'R-EVAL-01',
          verification_route: 'independent_eval',
          route_human_checkpoint_reasons_json: '[]',
          route_reason_codes_json: '[]',
          verification_brief_json: JSON.stringify({ external_commitment: 'yes' }),
        },
      ]) {
        setRunFields(fields);
        expect(runHasExternalCommitment(db, run.id)).toBe(true);
      }
    } finally {
      db.close();
    }
  });
});

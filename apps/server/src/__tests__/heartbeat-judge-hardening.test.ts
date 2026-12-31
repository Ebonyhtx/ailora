import { describe, expect, it, vi } from 'vitest';
import { openAiloraDatabase, runMigrations } from '../db/index.js';
import { RunStore } from '../orchestrator/index.js';
import { AttentionGate } from '../steward/attention-gate.js';
import {
  HEARTBEAT_JUDGE_TIMEOUT_MS,
  parseJudgeOutput,
  runHeartbeatWake,
  type HeartbeatGateway,
} from '../steward/heartbeat.js';

const SHANGHAI_0900_UTC = '2026-12-18T01:00:00.000Z';

function setupDb() {
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  db.prepare(
    "UPDATE user_state SET timezone = 'Asia/Shanghai', locale = 'zh-CN' WHERE id = 1",
  ).run();
  return db;
}

function seedFailedRun(db: ReturnType<typeof setupDb>, nowIso: string, suffix = '1') {
  const store = new RunStore(db);
  const run = store.spawnRun({
    schema_version: '1.0',
    idempotency_key: `hb:judge:${suffix}`,
    trace_id: `tr_hb_judge_${suffix}`,
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: `季度同步任务 ${suffix}`,
    intent: '季度同步任务',
    acceptance_criteria: [],
    mode: 'react',
    credential_scope: [],
    constraints: { max_rounds: 4, max_cost_usd: 0.25, timeout_ms: 60_000, durability: 'async' },
    input_refs: [],
  }).run;
  db.prepare("UPDATE runs SET status = 'failed', updated_at = ? WHERE id = ?").run(nowIso, run.id);
  return run;
}

function resetHeartbeatState(db: ReturnType<typeof setupDb>) {
  db.prepare("DELETE FROM system_meta WHERE key = 'heartbeat_state_v1'").run();
}

function stubGateway(
  impl: (req: {
    abortSignal?: AbortSignal | undefined;
  }) => Promise<{ text: string; costUsd: number }>,
): { gateway: HeartbeatGateway; calls: Array<{ abortSignal?: AbortSignal | undefined }> } {
  const calls: Array<{ abortSignal?: AbortSignal | undefined }> = [];
  const gateway = {
    isTierReady: () => true,
    generateText: async (req: { abortSignal?: AbortSignal | undefined }) => {
      calls.push(req);
      const out = await impl(req);
      return {
        text: out.text,
        costUsd: out.costUsd,
        provider: 'fake',
        model: 'fake-model',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        latencyMs: 5,
      };
    },
  } as unknown as HeartbeatGateway;
  return { gateway, calls };
}

describe('Heartbeat judge timeout & Markdown JSON fence hardening (Task 2E)', () => {
  it('sets HEARTBEAT_JUDGE_TIMEOUT_MS to 15_000 and passes a 15s AbortSignal timeout to the judge call', async () => {
    expect(HEARTBEAT_JUDGE_TIMEOUT_MS).toBe(15_000);

    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const db = setupDb();
    try {
      const nowMs = Date.parse(SHANGHAI_0900_UTC);
      const nowIso = new Date(nowMs).toISOString();
      seedFailedRun(db, nowIso, 'timeout_check');
      const gate = new AttentionGate(db);

      // 1. Verify AbortSignal.timeout(15_000) is passed to gateway.generateText
      const okStub = stubGateway(async () => ({
        text: '{"decision":"silent","reason":"checked"}',
        costUsd: 0.0001,
      }));
      const okRes = await runHeartbeatWake({ db, gateway: okStub.gateway, gate, nowMs });
      expect(okRes.decision).toBe('silent');
      expect(timeoutSpy).toHaveBeenCalledWith(15_000);
      expect(okStub.calls[0]?.abortSignal).toBeInstanceOf(AbortSignal);

      // 2. Verify TimeoutError / abort fails closed as silent with reason 'model_timeout'
      resetHeartbeatState(db);
      const timeoutStub = stubGateway(async () => {
        const err = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        throw err;
      });
      const timeoutRes = await runHeartbeatWake({ db, gateway: timeoutStub.gateway, gate, nowMs });
      expect(timeoutRes.decision).toBe('silent');
      expect(timeoutRes.reason).toBe('model_timeout');
      expect(timeoutRes.attention_id).toBeNull();
    } finally {
      timeoutSpy.mockRestore();
      db.close();
    }
  });

  it('parses plain JSON, ```json fenced JSON, and bare ``` fenced JSON cleanly in parseJudgeOutput', () => {
    expect(parseJudgeOutput('{"decision":"notify","reason":"task failed"}')).toEqual({
      decision: 'notify',
      reason: 'task_failed',
    });

    expect(parseJudgeOutput('```json\n{"decision":"digest","reason":"worth noting"}\n```')).toEqual(
      {
        decision: 'digest',
        reason: 'worth_noting',
      },
    );

    expect(parseJudgeOutput('  ```JSON\r\n{"decision":"notify"}\r\n```  ')).toEqual({
      decision: 'notify',
      reason: 'notify',
    });

    expect(parseJudgeOutput('```\n{"decision":"silent","reason":"nothing_new"}\n```')).toEqual({
      decision: 'silent',
      reason: 'nothing_new',
    });

    expect(parseJudgeOutput('```json {"decision":"digest","reason":"inline_fence"} ```')).toEqual({
      decision: 'digest',
      reason: 'inline_fence',
    });
  });

  it('fails closed (returns null -> silent) on malformed fenced/unfenced JSON, invalid schema, or extra prose', async () => {
    // Unit-level fail-closed checks on parseJudgeOutput
    expect(parseJudgeOutput('')).toBeNull();
    expect(parseJudgeOutput('   ')).toBeNull();
    expect(parseJudgeOutput('```json\n```')).toBeNull();
    expect(parseJudgeOutput('```json\n{not valid json}\n```')).toBeNull();
    expect(parseJudgeOutput('{not valid json}')).toBeNull();
    expect(parseJudgeOutput('```json\n{"decision":"notify"}')).toBeNull(); // unclosed fence
    expect(parseJudgeOutput('```json\n{"reason":"missing_decision"}\n```')).toBeNull();
    expect(
      parseJudgeOutput('```json\n{"decision":"interrupt","reason":"bad_enum"}\n```'),
    ).toBeNull();
    expect(parseJudgeOutput('```json\n[{"decision":"notify"}]\n```')).toBeNull();
    expect(
      parseJudgeOutput('Here is my answer:\n```json\n{"decision":"notify","reason":"x"}\n```'),
    ).toBeNull();
    expect(
      parseJudgeOutput('```json\n{"decision":"notify","reason":"x"}\n```\nExtra trailing prose.'),
    ).toBeNull();
    expect(parseJudgeOutput('Sure! {"decision":"notify","reason":"x"}')).toBeNull();

    // End-to-end runHeartbeatWake checks: valid fenced JSON works; malformed/prose fails closed to silent
    const db = setupDb();
    try {
      const nowMs = Date.parse(SHANGHAI_0900_UTC);
      const nowIso = new Date(nowMs).toISOString();
      seedFailedRun(db, nowIso, 'fence_e2e');
      const gate = new AttentionGate(db);

      const fencedDigestStub = stubGateway(async () => ({
        text: '```json\n{"decision":"digest","reason":"fenced_ok"}\n```',
        costUsd: 0.0001,
      }));
      const digestRes = await runHeartbeatWake({
        db,
        gateway: fencedDigestStub.gateway,
        gate,
        nowMs,
      });
      expect(digestRes.decision).toBe('digest');
      expect(digestRes.reason).toBe('model_digest:fenced_ok');
      expect(digestRes.surface_target).toBe('digest');

      // Malformed prose-wrapped output on a new candidate fails closed as silent ('model_invalid_output')
      resetHeartbeatState(db);
      seedFailedRun(db, nowIso, 'fence_invalid');
      const invalidStub = stubGateway(async () => ({
        text: 'Let me think:\n```json\n{"decision":"notify","reason":"prose_leak"}\n```',
        costUsd: 0.0001,
      }));
      const invalidRes = await runHeartbeatWake({
        db,
        gateway: invalidStub.gateway,
        gate,
        nowMs,
      });
      expect(invalidRes.decision).toBe('silent');
      expect(invalidRes.reason).toBe('model_invalid_output');
      expect(invalidRes.attention_id).toBeNull();
    } finally {
      db.close();
    }
  });
});

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AiloraError, type SpawnRunCommand } from '@ailora/protocol';
import { CheckpointStore } from '../approval/index.js';
import { openAiloraDatabase, runMigrations, withImmediateTx } from '../db/index.js';
import {
  claimNextPendingBatch,
  enqueueInboxItem,
  getInboxItemById,
} from '../db/thread-inbox-store.js';
import {
  RunStore,
  parseRunRecoveryState,
  redoInterruptedRun,
  resumeInterruptedRun,
  resumePausedRun,
  runStartupRecovery,
} from '../orchestrator/index.js';

function baseCommand(
  overrides: Partial<SpawnRunCommand> & { idempotency_key: string },
): SpawnRunCommand {
  return {
    schema_version: '1.0',
    trace_id: 'tr_recovery',
    thread_id: 'thread_main',
    session_key: 'ailora:web:thread_main',
    title: '恢复测试任务',
    intent: '整理一份测试清单',
    acceptance_criteria: ['清单包含三条'],
    mode: 'react',
    credential_scope: [],
    constraints: {
      max_rounds: 6,
      max_cost_usd: 0.75,
      timeout_ms: 120_000,
      durability: 'async',
    },
    input_refs: ['lib_seed'],
    verification_brief: { deliverable_count: 1, artifact_kind: 'markdown_document' },
    ...overrides,
  };
}

describe('apps/server Phase 5 startup recovery, resume and redo', () => {
  it('marks unfinished new/legacy runs interrupted, preserves state/artifacts/handoffs, sweeps streams/browser sessions, and is idempotent', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-17T08:00:00.000Z';

      const running = store.spawnRun(
        baseCommand({ idempotency_key: 'k_running', title: '运行中任务' }),
        nowIso,
      ).run;
      store.transitionRun(running.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      const step = store.reserveStep({
        runId: running.id,
        stepIndex: 1,
        name: '写文件',
        capability: 'worker.write',
        idempotencyKey: `${running.id}:step1`,
        nowIso,
      }).step;
      db.prepare(
        `INSERT INTO subagent_handoffs (
           handoff_id, run_id, thread_id, structured_json, presentation_title, presentation_text,
           content_hash, created_at, updated_at
         ) VALUES ('hof_running', ?, 'thread_main', ?, '运行中任务', '已完成', 'hash1', ?, ?)`,
      ).run(running.id, JSON.stringify({ status: 'completed', summary: '已完成' }), nowIso, nowIso);
      db.prepare(
        `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, source_run_id, created_at)
         VALUES ('lib_running_out', '清单', 'markdown', 'text/markdown', 'tasks/${running.id}/out.md', 'h_out', 12, ?, ?)`,
      ).run(running.id, nowIso);

      const legacy = store.spawnRun(
        baseCommand({
          idempotency_key: 'k_legacy',
          title: '旧协议任务',
          mode: 'sop',
          sop_id: 'sop.reminder.deliver',
        }),
        nowIso,
      ).run;
      // Simulate a pre-ADR-0041 legacy-protocol row: no route mapping version/rule.
      db.prepare(
        "UPDATE runs SET status = 'awaiting_approval', route_mapping_version = NULL, route_rule_id = NULL WHERE id = ?",
      ).run(legacy.id);
      const legacyStep = store.reserveStep({
        runId: legacy.id,
        stepIndex: 1,
        name: '旧步骤',
        capability: 'worker.start',
        idempotencyKey: `${legacy.id}:legacy1`,
        nowIso,
      }).step;

      const queued = store.spawnRun(
        baseCommand({ idempotency_key: 'k_queued', title: '排队任务' }),
        nowIso,
      ).run;
      const paused = store.spawnRun(
        baseCommand({ idempotency_key: 'k_paused', title: '暂停任务' }),
        nowIso,
      ).run;
      store.transitionRun(paused.id, 'paused', { reason: 'user_paused', nowIso });
      const done = store.spawnRun(
        baseCommand({ idempotency_key: 'k_done', title: '完成任务' }),
        nowIso,
      ).run;
      store.transitionRun(done.id, 'running', { nowIso });
      store.transitionRun(done.id, 'completed', { nowIso });

      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO active_streams (stream_id, thread_id, run_id, status, last_seq, created_at, updated_at)
           VALUES ('str_1', 'thread_main', ?, 'streaming', 3, ?, ?)`,
        ).run(running.id, nowIso, nowIso);
        db.prepare(
          `INSERT INTO browser_sessions (id, run_id, thread_id, provider, state, url, created_at, last_activity_at, updated_at)
           VALUES ('bs_1', ?, 'thread_main', 'server-headless', 'agent_control', 'https://example.test', ?, ?, ?)`,
        ).run(running.id, nowIso, nowIso, nowIso);
      });

      const report = runStartupRecovery({ db, nowIso });
      expect(report.interruptedRuns).toBe(4);
      expect(report.legacyRuns).toBe(1);
      expect(report.interruptedSteps).toBe(2);
      expect(report.failedStreams).toBe(1);
      expect(report.closedBrowserSessions).toBe(1);
      expect(report.runs.map((r) => r.runId).sort()).toEqual(
        [running.id, legacy.id, queued.id, paused.id].sort(),
      );

      const runningRow = store.requireRun(running.id);
      expect(runningRow.status).toBe('interrupted');
      expect(runningRow.lease_owner).toBeNull();
      expect(runningRow.completed_at).toBeNull();
      const runningRecovery = parseRunRecoveryState(runningRow.recovery_state_json);
      expect(runningRecovery).toMatchObject({
        previous_status: 'running',
        reason: 'startup_restart',
        legacy_protocol: false,
        interrupted_at: nowIso,
      });
      const legacyRow = store.requireRun(legacy.id);
      expect(legacyRow.status).toBe('interrupted');
      expect(parseRunRecoveryState(legacyRow.recovery_state_json)).toMatchObject({
        previous_status: 'awaiting_approval',
        reason: 'legacy_upgrade',
        legacy_protocol: true,
      });
      expect(
        parseRunRecoveryState(store.requireRun(queued.id).recovery_state_json).previous_status,
      ).toBe('queued');
      expect(
        parseRunRecoveryState(store.requireRun(paused.id).recovery_state_json).previous_status,
      ).toBe('paused');
      expect(store.requireRun(done.id).status).toBe('completed');

      const runningStep = db
        .prepare('SELECT status, error_code, finished_at FROM run_steps WHERE id = ?')
        .get(step.id) as {
        status: string;
        error_code: string | null;
        finished_at: string | null;
      };
      expect(runningStep).toEqual({
        status: 'interrupted',
        error_code: 'ERR_RUN_INTERRUPTED',
        finished_at: nowIso,
      });
      const legacyStepRow = db
        .prepare('SELECT status, error_code FROM run_steps WHERE id = ?')
        .get(legacyStep.id) as { status: string; error_code: string | null };
      expect(legacyStepRow).toEqual({ status: 'interrupted', error_code: 'ERR_RUN_INTERRUPTED' });

      // State, handoff and artifacts stay intact read-only.
      expect(store.getLatestCheckpoint(running.id)).not.toBeNull();
      expect(
        db
          .prepare('SELECT COUNT(*) AS cnt FROM subagent_handoffs WHERE run_id = ?')
          .get(running.id),
      ).toEqual({
        cnt: 1,
      });
      expect(
        db.prepare("SELECT source_run_id FROM library_items WHERE id = 'lib_running_out'").get(),
      ).toEqual({ source_run_id: running.id });
      expect(
        db.prepare("SELECT status, error_code FROM active_streams WHERE stream_id = 'str_1'").get(),
      ).toEqual({ status: 'failed', error_code: 'ERR_SERVER_RESTART' });
      expect(
        db.prepare("SELECT state, end_reason FROM browser_sessions WHERE id = 'bs_1'").get(),
      ).toEqual({ state: 'closed', end_reason: 'restart' });

      const events = db
        .prepare(
          "SELECT payload_json FROM event_log WHERE event_type = 'run.updated' AND entity_id = ?",
        )
        .all(running.id) as Array<{ payload_json: string }>;
      expect(
        events.some((row) => {
          const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
          return payload['status'] === 'interrupted' && payload['reason'] === 'startup_restart';
        }),
      ).toBe(true);
      const audits = db
        .prepare(
          "SELECT metadata_json FROM audit_logs WHERE action = 'run.interrupted' AND target_ref = ?",
        )
        .all(legacy.id) as Array<{ metadata_json: string }>;
      expect(audits).toHaveLength(1);
      expect(JSON.parse(audits[0]!.metadata_json)).toMatchObject({
        previous_status: 'awaiting_approval',
        legacy_protocol: true,
      });

      // No model/auto-resume happened; second sweep is a no-op.
      const second = runStartupRecovery({ db, nowIso: '2026-12-17T08:05:00.000Z' });
      expect(second.interruptedRuns).toBe(0);
      expect(second.interruptedSteps).toBe(0);
      expect(second.failedStreams).toBe(0);
      expect(second.closedBrowserSessions).toBe(0);
    } finally {
      db.close();
    }
  });

  it('resumes an interrupted run in place with state/metadata preserved and cascades to descendants', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-17T09:00:00.000Z';
      const parent = store.spawnRun(
        baseCommand({
          idempotency_key: 'k_parent',
          title: '父任务',
          acceptance_criteria: ['完成子任务'],
          agent_role: 'worker',
          verification_brief: { deliverable_count: 1, artifact_kind: 'markdown_document' },
        }),
        nowIso,
      ).run;
      store.transitionRun(parent.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      const child = store.spawnRun(
        baseCommand({
          idempotency_key: 'k_child',
          title: '子任务',
          worker_role: 'subagent',
        }),
        nowIso,
      ).run;
      // Simulate a legacy parent-linked descendant directly (new dispatches cannot create children).
      db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(parent.id, child.id);
      store.transitionRun(child.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      const checkpointsBefore = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM run_checkpoints WHERE run_id = ?')
          .get(parent.id) as {
          cnt: number;
        }
      ).cnt;

      runStartupRecovery({ db, nowIso });
      expect(store.requireRun(parent.id).status).toBe('interrupted');
      expect(store.requireRun(child.id).status).toBe('interrupted');

      const resumedIso = '2026-12-17T09:05:00.000Z';
      const resumed = resumeInterruptedRun({
        db,
        store,
        runId: parent.id,
        instruction: '优先整理成表格',
        nowIso: resumedIso,
      });
      expect(resumed.status).toBe('running');
      expect(resumed.lease_owner).toBe('resume_pending');
      const state = parseRunRecoveryState(resumed.recovery_state_json);
      expect(state).toMatchObject({
        previous_status: 'running',
        reason: 'startup_restart',
        legacy_protocol: false,
        interrupted_at: nowIso,
        resumed_at: resumedIso,
        resume_instruction: '优先整理成表格',
      });
      const childAfter = store.requireRun(child.id);
      expect(childAfter.status).toBe('running');
      expect(childAfter.lease_owner).toBe('resume_pending');
      expect(parseRunRecoveryState(childAfter.recovery_state_json).resumed_at).toBe(resumedIso);

      const checkpointsAfter = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM run_checkpoints WHERE run_id = ?')
          .get(parent.id) as {
          cnt: number;
        }
      ).cnt;
      expect(checkpointsAfter).toBe(checkpointsBefore + 1);
      const latestCheckpoint = store.getLatestCheckpoint<Record<string, unknown>>(parent.id);
      expect(latestCheckpoint?.state).toMatchObject({
        intent: '整理一份测试清单',
        acceptance_criteria: ['完成子任务'],
        input_refs: ['lib_seed'],
        session_key: 'ailora:web:thread_main',
        resumed_from_interrupted: true,
        resume_instruction: '优先整理成表格',
      });
      expect(store.getLatestCheckpoint<Record<string, unknown>>(child.id)?.state).toMatchObject({
        intent: '整理一份测试清单',
        resumed_from_interrupted: true,
      });
      const steer = db
        .prepare(
          "SELECT signal_type, status, payload_json FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer'",
        )
        .get(parent.id) as
        { signal_type: string; status: string; payload_json: string } | undefined;
      expect(steer?.status).toBe('pending');
      expect(JSON.parse(steer!.payload_json)).toMatchObject({ instruction: '优先整理成表格' });

      expect(() => resumeInterruptedRun({ db, store, runId: parent.id })).toThrowError(AiloraError);
    } finally {
      db.close();
    }
  });

  it('refuses direct resume while a recovered awaiting_user run still has a pending checkpoint', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-17T10:00:00.000Z';
      const run = store.spawnRun(
        baseCommand({ idempotency_key: 'k_pending_checkpoint_resume' }),
        nowIso,
      ).run;
      store.transitionRun(run.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      store.transitionRun(run.id, 'awaiting_user', { reason: 'checkpoint', nowIso });
      const checkpoints = new CheckpointStore(db);
      const created = checkpoints.createPendingWithCard({
        runId: run.id,
        threadId: 'thread_main',
        cardMessageId: 'msg_recovery_pending_cp',
        request: {
          kind: 'plan',
          title: '确认方案',
          prompt: '按这个方案继续吗？',
          evidence: [],
          allow_comment: true,
        },
        nowMs: Date.parse(nowIso),
      });
      runStartupRecovery({ db, nowIso: '2026-12-17T10:05:00.000Z' });
      expect(store.requireRun(run.id).status).toBe('interrupted');
      expect(checkpoints.getRowById(created.checkpoint.id)?.status).toBe('pending');

      let caught: AiloraError | null = null;
      try {
        resumeInterruptedRun({
          db,
          store,
          runId: run.id,
          nowIso: '2026-12-17T10:06:00.000Z',
        });
      } catch (error) {
        caught = error as AiloraError;
      }
      expect(caught?.code).toBe('ERR_CONFLICT');
      expect(caught?.details?.['reason']).toBe('pending_checkpoint');
      expect(store.requireRun(run.id).status).toBe('interrupted');
      expect(checkpoints.getRowById(created.checkpoint.id)?.status).toBe('pending');
    } finally {
      db.close();
    }
  });

  it('redoes an interrupted legacy run as a fresh protocol run keeping the original brief and lineage, and cancels the source read-only', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-17T10:00:00.000Z';
      const source = store.spawnRun(
        baseCommand({
          idempotency_key: 'k_redo_source',
          title: '旧协议文档任务',
          intent: '写一份活动方案',
          acceptance_criteria: ['方案包含预算', '方案包含时间表'],
          input_refs: ['lib_seed', 'lib_extra'],
          agent_role: 'worker',
          verification_brief: { deliverable_count: 1, artifact_kind: 'markdown_document' },
        }),
        nowIso,
      ).run;
      db.prepare(
        "UPDATE runs SET route_mapping_version = NULL, route_rule_id = NULL, verification_route = 'none' WHERE id = ?",
      ).run(source.id);
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, 'task_meta', ?, ?)`,
        ).run(
          source.id,
          JSON.stringify({
            task_kind: 'document',
            adapter: 'builtin',
            intent: '写一份活动方案',
            input_refs: ['lib_seed', 'lib_extra'],
            delegate: { goal: '写一份活动方案', agent_role: 'worker', parent_run_id: null },
          }),
          nowIso,
        );
        db.prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, 'active_skill_slug', ?, ?)`,
        ).run(source.id, JSON.stringify({ slug: 'interactive-app' }), nowIso);
      });
      const child = store.spawnRun(
        baseCommand({
          idempotency_key: 'k_redo_child',
          title: '旧子任务',
          worker_role: 'subagent',
        }),
        nowIso,
      ).run;
      db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(source.id, child.id);
      store.transitionRun(child.id, 'running', { nowIso });
      runStartupRecovery({ db, nowIso });

      const redoIso = '2026-12-17T10:10:00.000Z';
      const result = await redoInterruptedRun({
        db,
        store,
        runId: source.id,
        instruction: '这一版更精简一些',
        nowIso: redoIso,
      });
      expect(result.newRun.id).not.toBe(source.id);
      expect(result.newRun.status).toBe('queued');
      expect(result.newRun.title).toBe('旧协议文档任务');
      expect(result.newRun.mode).toBe('react');
      expect(result.newRun.route_mapping_version).toBe('2026-12-20.v1');
      expect(result.newRun.route_rule_id).not.toBeNull();
      expect(JSON.parse(result.newRun.acceptance_criteria_json ?? '[]')).toEqual([]);
      const recovery = parseRunRecoveryState(result.newRun.recovery_state_json);
      expect(recovery).toMatchObject({ redo_of_run_id: source.id, reason: 'redo_requested' });

      const newCheckpoint = store.getLatestCheckpoint(result.newRun.id);
      expect(newCheckpoint?.state).toMatchObject({
        intent: '写一份活动方案\n\n补充要求：\n这一版更精简一些',
        acceptance_criteria: [],
        input_refs: ['lib_seed', 'lib_extra'],
        session_key: 'ailora:web:thread_main',
      });
      const newMeta = db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(result.newRun.id) as { value_json: string };
      expect(JSON.parse(newMeta.value_json)).toMatchObject({
        intent: '写一份活动方案\n\n补充要求：\n这一版更精简一些',
        input_refs: ['lib_seed', 'lib_extra'],
        delegate: { goal: '写一份活动方案\n\n补充要求：\n这一版更精简一些' },
      });
      const copiedSkill = db
        .prepare(
          "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'active_skill_slug'",
        )
        .get(result.newRun.id) as { value_json: string } | undefined;
      expect(copiedSkill?.value_json).toContain('interactive-app');

      const sourceAfter = store.requireRun(source.id);
      expect(sourceAfter.status).toBe('cancelled');
      expect(parseRunRecoveryState(sourceAfter.recovery_state_json)).toMatchObject({
        reason: 'redo_requested',
        redone_as_run_id: result.newRun.id,
        legacy_protocol: true,
      });
      const childAfter = store.requireRun(child.id);
      expect(childAfter.status).toBe('cancelled');
      expect(parseRunRecoveryState(childAfter.recovery_state_json)).toMatchObject({
        reason: 'redo_requested',
        redone_as_run_id: result.newRun.id,
      });
      expect(parseRunRecoveryState(childAfter.recovery_state_json).redone_as_run_id).toBe(
        result.newRun.id,
      );

      await expect(redoInterruptedRun({ db, store, runId: source.id })).rejects.toThrowError(
        AiloraError,
      );
    } finally {
      db.close();
    }
  });

  it('rolls back resume and redo atomically when a late write fails', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-17T11:00:00.000Z';

      const resumeTarget = store.spawnRun(
        baseCommand({ idempotency_key: 'k_atomic_resume', title: '原子恢复任务' }),
        nowIso,
      ).run;
      runStartupRecovery({ db, nowIso });
      const resumeCheckpointsBefore = (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM run_checkpoints WHERE run_id = ?')
          .get(resumeTarget.id) as { cnt: number }
      ).cnt;
      db.exec(
        `CREATE TRIGGER fail_resume_steer BEFORE INSERT ON router_signals
         BEGIN SELECT RAISE(ABORT, 'boom_resume_steer'); END;`,
      );
      expect(() =>
        resumeInterruptedRun({
          db,
          store,
          runId: resumeTarget.id,
          instruction: '补充说明',
          nowIso,
        }),
      ).toThrow();
      expect(store.requireRun(resumeTarget.id).status).toBe('interrupted');
      expect(
        (
          db
            .prepare('SELECT COUNT(*) AS cnt FROM run_checkpoints WHERE run_id = ?')
            .get(resumeTarget.id) as { cnt: number }
        ).cnt,
      ).toBe(resumeCheckpointsBefore);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM router_signals').get() as { cnt: number }).cnt,
      ).toBe(0);
      db.exec('DROP TRIGGER fail_resume_steer');

      const redoSource = store.spawnRun(
        baseCommand({ idempotency_key: 'k_atomic_redo', title: '原子重做任务' }),
        nowIso,
      ).run;
      runStartupRecovery({ db, nowIso });
      const runsBefore = (db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number })
        .cnt;
      const auditBefore = (
        db
          .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'run.redo_requested'")
          .get() as { cnt: number }
      ).cnt;
      db.exec(
        `CREATE TRIGGER fail_redo_cancel BEFORE UPDATE OF status ON runs
         WHEN NEW.id = '${redoSource.id}' AND NEW.status = 'cancelled'
         BEGIN SELECT RAISE(ABORT, 'boom_redo_cancel'); END;`,
      );
      await expect(
        redoInterruptedRun({ db, store, runId: redoSource.id, nowIso }),
      ).rejects.toThrow();
      expect(store.requireRun(redoSource.id).status).toBe('interrupted');
      expect((db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }).cnt).toBe(
        runsBefore,
      );
      expect(
        (
          db
            .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'run.redo_requested'")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(auditBefore);
      expect(
        parseRunRecoveryState(store.requireRun(redoSource.id).recovery_state_json),
      ).not.toHaveProperty('redone_as_run_id');
    } finally {
      db.close();
    }
  });

  it('redo preserves worker adapter, routine/goal lineage and dispatch mode, and caps long intents', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-17T12:00:00.000Z';
      db.prepare(
        `INSERT INTO routines (id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at)
         VALUES ('rtn_redo', '每日整理', '0 9 * * *', NULL, '{}', 'run_once', 1, ?, ?)`,
      ).run(nowIso, nowIso);
      db.prepare(
        `INSERT INTO goals (id, kind, title, status, created_at, updated_at)
         VALUES ('goal_redo', 'goal', '整理目标', 'active', ?, ?)`,
      ).run(nowIso, nowIso);

      const longIntent = '甲'.repeat(3990);
      const source = store.spawnRun(
        baseCommand({
          idempotency_key: 'k_redo_lineage',
          title: '长意图任务',
          intent: longIntent,
          acceptance_criteria: [],
          input_refs: [],
        }),
        nowIso,
      ).run;
      db.prepare(
        `UPDATE runs
         SET worker_adapter = 'codex', routine_id = 'rtn_redo', goal_id = 'goal_redo',
             dispatch_mode = 'steer'
         WHERE id = ?`,
      ).run(source.id);
      runStartupRecovery({ db, nowIso });

      const instruction = '乙'.repeat(2000);
      const result = await redoInterruptedRun({
        db,
        store,
        runId: source.id,
        instruction,
        nowIso,
      });
      expect(result.newRun.worker_adapter).toBe('codex');
      expect(result.newRun.dispatch_mode).toBe('steer');
      const lineage = db
        .prepare('SELECT routine_id, goal_id FROM runs WHERE id = ?')
        .get(result.newRun.id) as { routine_id: string | null; goal_id: string | null };
      expect(lineage).toEqual({ routine_id: 'rtn_redo', goal_id: 'goal_redo' });

      const checkpointIntent = String(
        store.getLatestCheckpoint<Record<string, unknown>>(result.newRun.id)?.state?.['intent'] ??
          '',
      );
      expect(checkpointIntent.length).toBeLessThanOrEqual(4000);
      expect(checkpointIntent).toContain('补充要求：');
      expect(checkpointIntent.endsWith('乙')).toBe(true);
      const meta = db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(result.newRun.id) as { value_json: string };
      const metaIntent = String(
        (JSON.parse(meta.value_json) as Record<string, unknown>)['intent'] ?? '',
      );
      expect(metaIntent).toBe(checkpointIntent);
    } finally {
      db.close();
    }
  });

  it('resumes a paused run with the supplied instruction and enqueues a durable steer signal', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-17T11:00:00.000Z';
      const paused = store.spawnRun(
        baseCommand({ idempotency_key: 'k_paused_resume', title: '暂停任务' }),
        nowIso,
      ).run;
      store.transitionRun(paused.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      store.transitionRun(paused.id, 'paused', {
        reason: 'user_paused',
        checkpointState: { paused_reason: 'user_paused', paused_at: nowIso },
        nextStep: 'resume_worker',
        nowIso,
      });
      const resumedIso = '2026-12-17T11:05:00.000Z';
      const resumed = resumePausedRun({
        db,
        store,
        runId: paused.id,
        instruction: '按市场部分补充数据',
        nowIso: resumedIso,
      });
      expect(resumed.status).toBe('running');
      expect(resumed.lease_owner).toBe('resume_pending');
      expect(parseRunRecoveryState(resumed.recovery_state_json)).toMatchObject({
        resumed_at: resumedIso,
        resume_instruction: '按市场部分补充数据',
      });
      expect(store.getLatestCheckpoint<Record<string, unknown>>(paused.id)?.state).toMatchObject({
        paused_reason: 'user_paused',
        resumed_from_paused: true,
        resume_instruction: '按市场部分补充数据',
      });
      const steer = db
        .prepare(
          "SELECT status, payload_json FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer'",
        )
        .get(paused.id) as { status: string; payload_json: string } | undefined;
      expect(steer?.status).toBe('pending');
      expect(JSON.parse(steer!.payload_json)).toMatchObject({
        instruction: '按市场部分补充数据',
        via: 'paused_resume',
      });

      // No instruction: resume still works and creates no steer row.
      const paused2 = store.spawnRun(
        baseCommand({ idempotency_key: 'k_paused_resume_plain', title: '无指令暂停' }),
        nowIso,
      ).run;
      store.transitionRun(paused2.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      store.transitionRun(paused2.id, 'paused', { reason: 'user_paused', nowIso });
      const resumed2 = resumePausedRun({ db, store, runId: paused2.id, nowIso: resumedIso });
      expect(resumed2.status).toBe('running');
      const steer2 = db
        .prepare("SELECT id FROM router_signals WHERE run_id = ? AND signal_type = 'worker.steer'")
        .get(paused2.id);
      expect(steer2).toBeUndefined();
      expect(() => resumePausedRun({ db, store, runId: paused2.id })).toThrowError(AiloraError);
    } finally {
      db.close();
    }
  });

  it('keeps historical coordinator runs read-only by rejecting resume, paused resume and redo', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-17T11:00:00.000Z';
      const legacy = store.spawnRun(
        baseCommand({ idempotency_key: 'k_legacy_coord', title: '历史协调任务' }),
        nowIso,
      ).run;
      db.prepare(
        "UPDATE runs SET status = 'interrupted', agent_role = 'coordinator' WHERE id = ?",
      ).run(legacy.id);
      let resumeError: unknown;
      try {
        resumeInterruptedRun({ db, store, runId: legacy.id });
      } catch (err) {
        resumeError = err;
      }
      expect(resumeError).toBeInstanceOf(AiloraError);
      expect((resumeError as AiloraError).code).toBe('ERR_CONFLICT');
      expect((resumeError as AiloraError).details?.['reason']).toBe('legacy_role_retired');
      let redoError: unknown;
      try {
        await redoInterruptedRun({ db, store, runId: legacy.id });
      } catch (err) {
        redoError = err;
      }
      expect(redoError).toBeInstanceOf(AiloraError);
      expect((redoError as AiloraError).code).toBe('ERR_CONFLICT');
      expect((redoError as AiloraError).details?.['reason']).toBe('legacy_role_retired');
      db.prepare("UPDATE runs SET status = 'paused' WHERE id = ?").run(legacy.id);
      expect(() => resumePausedRun({ db, store, runId: legacy.id })).toThrowError(AiloraError);
    } finally {
      db.close();
    }
  });

  it('allows redoInterruptedRun on failed worker runs while preserving failed source status and seeding workspace files (ADR-0088)', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-recovery-failed-redo-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-25T08:00:00.000Z';
      const failedSource = store.spawnRun(
        baseCommand({
          idempotency_key: 'k_failed_redo',
          title: '三维应用构建',
          intent: '用 Three.js 构建太阳系演示',
        }),
        nowIso,
      ).run;
      store.transitionRun(failedSource.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      store.transitionRun(failedSource.id, 'failed', {
        reason: 'ERR_LLM_TIMEOUT',
        nowIso: '2026-12-25T08:02:00.000Z',
      });

      const srcWs = join(dataDir, 'tasks', failedSource.id);
      mkdirSync(join(srcWs, 'node_modules', 'three'), { recursive: true });
      writeFileSync(join(srcWs, 'package.json'), '{"dependencies":{"three":"0.170.0"}}');
      writeFileSync(join(srcWs, 'node_modules', 'three', 'index.js'), 'export default {};\n');

      const redone = await redoInterruptedRun({
        db,
        store,
        runId: failedSource.id,
        dataDir,
        instruction: '复用已装好的依赖直接完成打包',
        nowIso: '2026-12-25T08:03:00.000Z',
      });
      expect(redone.newRun.id).not.toBe(failedSource.id);
      expect(redone.newRun.status).toBe('queued');
      expect(redone.workspaceSeed?.seeded).toBe(true);
      // Failed source run stays honestly 'failed' while recording redone_as_run_id
      const sourceAfter = store.requireRun(failedSource.id);
      expect(sourceAfter.status).toBe('failed');
      expect(parseRunRecoveryState(sourceAfter.recovery_state_json)).toMatchObject({
        reason: 'redo_requested',
        redone_as_run_id: redone.newRun.id,
      });
      expect(
        existsSync(join(dataDir, 'tasks', redone.newRun.id, 'node_modules', 'three', 'index.js')),
      ).toBe(true);

      // A source run with an active persistent sandbox job must fail closed (no copy) so a live
      // container cannot race host-side seeding.
      const activeSource = store.spawnRun(
        baseCommand({ idempotency_key: 'k_active_job_redo', title: '运行中作业重试' }),
        nowIso,
      ).run;
      store.transitionRun(activeSource.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      store.transitionRun(activeSource.id, 'failed', {
        reason: 'ERR_LLM_TIMEOUT',
        nowIso: '2026-12-25T08:02:30.000Z',
      });
      const activeSrcWs = join(dataDir, 'tasks', activeSource.id);
      mkdirSync(activeSrcWs, { recursive: true });
      writeFileSync(join(activeSrcWs, 'partial.txt'), 'still writing');
      db.prepare(
        `INSERT INTO sandbox_jobs (
           id, run_id, thread_id, broker_job_id, container_name, command_json, workspace_subdir,
           approval_id, status, exit_code, output, output_bytes, output_truncated, ports_json,
           started_at, last_polled_at, ended_at, expires_at
         ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'running', NULL, '', 0, 0, '[]', ?, ?, NULL, ?)`,
      ).run(
        'sbj_active_seed_guard',
        activeSource.id,
        'thread_main',
        'sj_active_seed_guard',
        JSON.stringify(['sh']),
        `tasks/${activeSource.id}`,
        'apr_active_seed_guard',
        nowIso,
        nowIso,
        '2026-12-25T08:20:00.000Z',
      );
      const blockedRedo = await redoInterruptedRun({
        db,
        store,
        runId: activeSource.id,
        dataDir,
        nowIso: '2026-12-25T08:03:30.000Z',
      });
      expect(blockedRedo.workspaceSeed?.seeded).toBe(false);
      expect(blockedRedo.workspaceSeed?.skippedActiveJobs).toBe(true);
      expect(existsSync(join(dataDir, 'tasks', blockedRedo.newRun.id, 'partial.txt'))).toBe(false);

      // Interrupted, paused, and failed verifier runs are all rejected across resume/redo.
      const verifierInterrupted = store.spawnRun(
        {
          ...baseCommand({
            idempotency_key: 'k_verifier_interrupted',
            title: '核验任务',
          }),
          agent_role: 'verifier',
        },
        nowIso,
      ).run;
      runStartupRecovery({ db, nowIso: '2026-12-25T08:04:00.000Z' });
      expect(store.requireRun(verifierInterrupted.id).status).toBe('interrupted');
      await expect(
        redoInterruptedRun({ db, store, runId: verifierInterrupted.id }),
      ).rejects.toThrowError(AiloraError);
      expect(() => resumeInterruptedRun({ db, store, runId: verifierInterrupted.id })).toThrowError(
        AiloraError,
      );

      const verifierPaused = store.spawnRun(
        {
          ...baseCommand({
            idempotency_key: 'k_verifier_paused',
            title: '暂停核验任务',
          }),
          agent_role: 'verifier',
        },
        nowIso,
      ).run;
      store.transitionRun(verifierPaused.id, 'paused', { nowIso: '2026-12-25T08:05:00.000Z' });
      expect(() => resumePausedRun({ db, store, runId: verifierPaused.id })).toThrowError(
        AiloraError,
      );
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('quiesces source and interrupted descendants before redo workspace seeding', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    const dataDir = mkdtempSync(join(tmpdir(), 'ailora-recovery-quiesce-redo-'));
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-25T09:00:00.000Z';
      const source = store.spawnRun(
        baseCommand({ idempotency_key: 'k_quiesce_redo_source', title: '待重做源任务' }),
        nowIso,
      ).run;
      store.transitionRun(source.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      const child = store.spawnRun(
        baseCommand({
          idempotency_key: 'k_quiesce_redo_child',
          title: '待取消子任务',
          worker_role: 'subagent',
        }),
        nowIso,
      ).run;
      db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(source.id, child.id);
      store.transitionRun(child.id, 'running', { leaseOwner: 'worker-pool', nowIso });
      runStartupRecovery({ db, nowIso: '2026-12-25T09:01:00.000Z' });

      const srcWs = join(dataDir, 'tasks', source.id);
      mkdirSync(srcWs, { recursive: true });
      writeFileSync(join(srcWs, 'index.js'), 'console.log("seed");\n');
      for (const [id, runId] of [
        ['sbj_quiesce_source', source.id],
        ['sbj_quiesce_child', child.id],
      ] as const) {
        db.prepare(
          `INSERT INTO sandbox_jobs (
             id, run_id, thread_id, broker_job_id, container_name, command_json, workspace_subdir,
             approval_id, status, exit_code, output, output_bytes, output_truncated, ports_json,
             started_at, last_polled_at, ended_at, expires_at
           ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'running', NULL, '', 0, 0, '[]', ?, ?, NULL, ?)`,
        ).run(
          id,
          runId,
          'thread_main',
          `sj_${id}`,
          JSON.stringify(['sh']),
          `tasks/${runId}`,
          `apr_${id}`,
          nowIso,
          nowIso,
          '2026-12-25T09:30:00.000Z',
        );
      }

      const seen: string[] = [];
      const redone = await redoInterruptedRun({
        db,
        store,
        runId: source.id,
        dataDir,
        nowIso: '2026-12-25T09:02:00.000Z',
        quiesceRunSandboxJobs: async (runIds) => {
          seen.push(...runIds);
          await new Promise((resolve) => setTimeout(resolve, 5));
          for (const runId of runIds) {
            db.prepare(
              `UPDATE sandbox_jobs SET status = 'killed', ended_at = ? WHERE run_id = ?`,
            ).run('2026-12-25T09:02:00.000Z', runId);
          }
        },
      });
      expect(seen).toEqual([source.id, child.id]);
      expect(redone.workspaceSeed?.seeded).toBe(true);
      expect(existsSync(join(dataDir, 'tasks', redone.newRun.id, 'index.js'))).toBe(true);
      const activeRows = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM sandbox_jobs
           WHERE run_id IN (?, ?) AND status IN ('starting', 'running')`,
        )
        .get(source.id, child.id) as { cnt: number };
      expect(activeRows.cnt).toBe(0);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not create a drainable redo run until quiescing completes and blocks concurrent resume', async () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const nowIso = '2026-12-25T09:30:00.000Z';
      const source = store.spawnRun(
        baseCommand({ idempotency_key: 'k_redo_drain_race', title: '并发重做任务' }),
        nowIso,
      ).run;
      runStartupRecovery({ db, nowIso: '2026-12-25T09:31:00.000Z' });
      let releaseQuiesce!: () => void;
      let quiesceStartedResolve!: () => void;
      const quiesceStarted = new Promise<void>((resolve) => {
        quiesceStartedResolve = resolve;
      });
      const redoPromise = redoInterruptedRun({
        db,
        store,
        runId: source.id,
        nowIso: '2026-12-25T09:32:00.000Z',
        quiesceRunSandboxJobs: async () => {
          quiesceStartedResolve();
          await new Promise<void>((resolve) => {
            releaseQuiesce = resolve;
          });
        },
      });
      try {
        await quiesceStarted;
        const runsWhileQuiescing = (
          db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number }
        ).cnt;
        expect(runsWhileQuiescing).toBe(1);
        expect(() => resumeInterruptedRun({ db, store, runId: source.id })).toThrowError(
          /being redone/,
        );
        releaseQuiesce();
        const redone = await redoPromise;
        expect(redone.newRun.status).toBe('queued');
        const runsAfter = (db.prepare('SELECT COUNT(*) AS cnt FROM runs').get() as { cnt: number })
          .cnt;
        expect(runsAfter).toBe(2);
      } finally {
        releaseQuiesce?.();
        await redoPromise.catch(() => undefined);
      }
    } finally {
      db.close();
    }
  });

  it('marks unfinished subagents interrupted and transitions stale processing thread_inbox rows atomically without auto-rerunning', () => {
    const db = openAiloraDatabase({ dbPath: ':memory:' });
    try {
      runMigrations(db);
      const store = new RunStore(db);
      const t0 = '2026-12-31T08:00:00.000Z';
      const subagentRun = store.spawnRun(
        baseCommand({ idempotency_key: 'k_subagent_restart', title: '子代理任务' }),
        t0,
      ).run;
      store.transitionRun(subagentRun.id, 'running', { leaseOwner: 'subagent-pool', nowIso: t0 });

      const enqueued = enqueueInboxItem(db, {
        threadId: 'thread_main',
        kind: 'user_message',
        senderRole: 'user',
        payload: { text: '正在处理中的消息' },
        nowIso: t0,
      });
      const claimed = claimNextPendingBatch(db, 'thread_main', 'claimer_pre_restart', 5, t0);
      expect(claimed).toHaveLength(1);
      expect(getInboxItemById(db, enqueued.item.id)?.status).toBe('processing');

      const report = runStartupRecovery({ db, nowIso: '2026-12-31T08:05:00.000Z' });
      expect(report.interruptedRuns).toBe(1);
      expect(store.requireRun(subagentRun.id).status).toBe('interrupted');
      expect(store.requireRun(subagentRun.id).lease_owner).toBeNull();
      const inboxAfter = getInboxItemById(db, enqueued.item.id);
      expect(inboxAfter?.status).toBe('failed');
      expect(inboxAfter?.error).toBe('interrupted_on_restart');
    } finally {
      db.close();
    }
  });
});

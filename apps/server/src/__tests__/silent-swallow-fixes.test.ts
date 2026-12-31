import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiloraError, type EmailAccountView, type ProgressState } from '@ailora/protocol';
import {
  ApprovalGate,
  EmailAccountStore,
  InboundEmailStore,
  writeApprovalCardInTx,
} from '../approval/index.js';
import { EmailConnector } from '../capabilities/index.js';
import {
  ensureWorkspaceThread,
  openAiloraDatabase,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import {
  AuthAndPairingService,
  MainTurnRouter,
  RealtimeWsHub,
  ThreadProgressCoordinator,
  createInteractionApp,
  reissueExpiredApproval,
} from '../interaction/index.js';
import { ModelGateway } from '../llm/index.js';
import { RoutineScheduler, RunStore, RunWorker } from '../orchestrator/index.js';
import { AttentionGate, IdentityAndMarkdownProjector, MemorySteward } from '../steward/index.js';
import { SealedVault, SecretRedactor } from '../vault/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Batch-2 Task 2D: silent-swallow interface-mismatch fixes', () => {
  describe('Target 1: sop.reminder.deliver presentation failure', () => {
    it('records failed step/run state and preserves needs_attention when onPresentation returns errorState', async () => {
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      const dir = makeTempDir('ailora-reminder-fail-');
      try {
        runMigrations(db);
        const vault = new SealedVault(join(dir, 'vault.enc'));
        vault.create('reminder-fail-test-key');
        const gateway = new ModelGateway({ db, vault, catalog: {} });
        const store = new RunStore(db);

        const spawned = store.spawnRun({
          schema_version: '1.0',
          idempotency_key: 'reminder:fail:1',
          trace_id: 'tr-reminder-fail-1',
          thread_id: 'thread_main',
          session_key: 'ailora:scheduler:rtn_rem_1',
          title: '吃药提醒',
          intent: '九点记得吃药',
          acceptance_criteria: [],
          mode: 'sop',
          sop_id: 'sop.reminder.deliver',
          credential_scope: [],
          constraints: {
            max_rounds: 2,
            max_cost_usd: 0.1,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        }).run;

        const progressEvents: Array<{
          readonly state: ProgressState;
          readonly reason: string;
          readonly terminal?: boolean | undefined;
        }> = [];
        const coordinator = new ThreadProgressCoordinator({
          minDwellMs: 0,
          onEmit: () => undefined,
        });

        const worker = new RunWorker(db, store, gateway, undefined, {
          dataDir: dir,
          onProgress: (ev) => {
            progressEvents.push({
              state: ev.state,
              reason: ev.reason,
              ...(ev.terminal !== undefined ? { terminal: ev.terminal } : {}),
            });
            coordinator.note(ev);
          },
          onPresentation: async (request) => ({
            deliverToChat: false,
            action: request.runtimeAction,
            safeSummaryKey: request.runtimeSafeSummaryKey,
            presentationText: '',
            includeDeliverables: false,
            errorState: { code: 'presentation_unavailable', retryable: true },
          }),
        });

        expect(await worker.drainQueuedRuns(1)).toBe(1);

        // Run MUST be failed (not completed) and summary_md cleared.
        const finalRun = store.requireRun(spawned.id);
        expect(finalRun.status).toBe('failed');
        expect(finalRun.acceptance_status).toBe('failed');
        expect(finalRun.summary_md).toBe('');

        // Step MUST record status='failed' and error_code, never status='succeeded'.
        const stepRow = db
          .prepare('SELECT status, error_code FROM run_steps WHERE run_id = ?')
          .get(spawned.id) as { status: string; error_code: string | null };
        expect(stepRow).toEqual({
          status: 'failed',
          error_code: 'presentation_unavailable',
        });

        // Step context outputs MUST record delivered: false (never delivered: true).
        const ctxRow = db
          .prepare(
            "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'step.deliver_reminder'",
          )
          .get(spawned.id) as { value_json: string };
        const parsedCtx = JSON.parse(ctxRow.value_json) as {
          outputs: Record<string, unknown>;
        };
        expect(parsedCtx.outputs['delivered']).toBe(false);
        expect(parsedCtx.outputs['error_code']).toBe('presentation_unavailable');

        // Zero user-facing assistant bubbles posted.
        const chatMsgs = db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'ailora' AND run_id = ?")
          .get(spawned.id) as { cnt: number };
        expect(chatMsgs.cnt).toBe(0);

        // Progress MUST stay at needs_attention and MUST NOT be overwritten with idle/reminder_complete.
        expect(progressEvents.at(-1)).toEqual({
          state: 'needs_attention',
          reason: 'presentation_unavailable',
        });
        expect(
          progressEvents.some((ev) => ev.state === 'idle' || ev.reason === 'reminder_complete'),
        ).toBe(false);
        expect(coordinator.getDisplayedState()).toBe('needs_attention');

        // Pending handoff for the failed reminder run must be retired so it does not linger.
        const pendingHandoffs = db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM subagent_handoffs WHERE run_id = ? AND decision = 'pending'",
          )
          .get(spawned.id) as { cnt: number };
        expect(pendingHandoffs.cnt).toBe(0);
      } finally {
        db.close();
      }
    });

    it('records failed state when onPresentation throws and succeeds normally on happy path', async () => {
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      const dir = makeTempDir('ailora-reminder-throw-');
      try {
        runMigrations(db);
        const vault = new SealedVault(join(dir, 'vault.enc'));
        vault.create('reminder-throw-test-key');
        const gateway = new ModelGateway({ db, vault, catalog: {} });
        const store = new RunStore(db);

        const throwingRun = store.spawnRun({
          schema_version: '1.0',
          idempotency_key: 'reminder:throw:1',
          trace_id: 'tr-reminder-throw-1',
          thread_id: 'thread_main',
          session_key: 'ailora:scheduler:rtn_rem_throw',
          title: '拉伸提醒',
          intent: '站起来活动两分钟',
          acceptance_criteria: [],
          mode: 'sop',
          sop_id: 'sop.reminder.deliver',
          credential_scope: [],
          constraints: {
            max_rounds: 2,
            max_cost_usd: 0.1,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        }).run;

        const throwProgress: Array<{ state: ProgressState; reason: string }> = [];
        const failingWorker = new RunWorker(db, store, gateway, undefined, {
          dataDir: dir,
          onProgress: (ev) => throwProgress.push({ state: ev.state, reason: ev.reason }),
          onPresentation: async () => {
            throw new Error('upstream provider 503');
          },
        });
        expect(await failingWorker.drainQueuedRuns(1)).toBe(1);
        expect(store.requireRun(throwingRun.id).status).toBe('failed');
        expect(throwProgress.at(-1)).toEqual({
          state: 'needs_attention',
          reason: 'presentation_unavailable',
        });

        // Happy path contrast: delivers reminder, sets delivered: true, completes, emits idle/reminder_complete.
        const okRun = store.spawnRun({
          schema_version: '1.0',
          idempotency_key: 'reminder:ok:1',
          trace_id: 'tr-reminder-ok-1',
          thread_id: 'thread_main',
          session_key: 'ailora:scheduler:rtn_rem_ok',
          title: '喝水提醒',
          intent: '喝口温水',
          acceptance_criteria: [],
          mode: 'sop',
          sop_id: 'sop.reminder.deliver',
          credential_scope: [],
          constraints: {
            max_rounds: 2,
            max_cost_usd: 0.1,
            timeout_ms: 60_000,
            durability: 'async',
          },
          input_refs: [],
        }).run;

        const okProgress: Array<{ state: ProgressState; reason: string }> = [];
        const okWorker = new RunWorker(db, store, gateway, undefined, {
          dataDir: dir,
          onProgress: (ev) => okProgress.push({ state: ev.state, reason: ev.reason }),
          onPresentation: async (request) => ({
            deliverToChat: true,
            action: request.runtimeAction,
            safeSummaryKey: request.runtimeSafeSummaryKey,
            includeDeliverables: false,
            presentationText: '到点啦，喝口温水吧。',
          }),
        });
        expect(await okWorker.drainQueuedRuns(1)).toBe(1);
        expect(store.requireRun(okRun.id).status).toBe('completed');
        const okStep = db
          .prepare('SELECT status FROM run_steps WHERE run_id = ?')
          .get(okRun.id) as { status: string };
        expect(okStep.status).toBe('succeeded');
        const okCtx = JSON.parse(
          (
            db
              .prepare(
                "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'step.deliver_reminder'",
              )
              .get(okRun.id) as { value_json: string }
          ).value_json,
        ) as { outputs: Record<string, unknown> };
        expect(okCtx.outputs['delivered']).toBe(true);
        expect(okProgress.at(-1)).toEqual({ state: 'idle', reason: 'reminder_complete' });
      } finally {
        db.close();
      }
    });
  });

  describe('Target 2: one-shot scheduler spawnRunForRoutine error logging & observable failure', () => {
    it('logs structured error, records audit/event_log/attention alert, and avoids false completed status', () => {
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(db);
        const store = new RunStore(db);
        const loggedErrors: Array<{ fields: Record<string, unknown>; msg: string }> = [];
        const scheduler = new RoutineScheduler(db, store, {
          logger: {
            warn: (fields, msg) => loggedErrors.push({ fields, msg }),
            error: (fields, msg) => loggedErrors.push({ fields, msg }),
          },
        });

        const tDue = Date.now() - 10_000;
        const rtn = scheduler.registerRoutine({
          title: '一次性会议提醒',
          cronExpr: '@once',
          sopId: 'sop.reminder.deliver',
          nextRunAtIso: new Date(tDue).toISOString(),
          nowMs: tDue - 60_000,
          config: {
            kind: 'reminder',
            one_shot: true,
            target_thread_id: 'thread_main',
            intent: '三点开产品评审会',
            remind_at: new Date(tDue).toISOString(),
          },
        });

        vi.spyOn(store, 'spawnRun').mockImplementationOnce(() => {
          throw new AiloraError('ERR_INTERNAL', 'simulated spawnRun failure');
        });

        const ticks = scheduler.tickDueRoutines({ threadId: 'thread_main', nowMs: tDue + 1_000 });
        expect(ticks).toHaveLength(1);
        expect(ticks[0]).toMatchObject({
          routineId: rtn.id,
          spawnedRun: null,
          skippedMisfire: false,
          errorCode: 'dispatch_failed',
          errorMessage: 'simulated spawnRun failure',
        });

        // 1. Structured error logging called with full metadata.
        expect(loggedErrors).toHaveLength(1);
        expect(loggedErrors[0]?.msg).toBe('scheduler.routine_dispatch_failed');
        expect(loggedErrors[0]?.fields).toMatchObject({
          event: 'scheduler.routine_dispatch_failed',
          routine_id: rtn.id,
          is_one_shot: true,
          error_code: 'ERR_INTERNAL',
          err_message: 'simulated spawnRun failure',
        });

        // 2. Routine status updated to dispatch_failed without falsely emitting completed.
        const routineRow = db
          .prepare('SELECT enabled, last_status FROM routines WHERE id = ?')
          .get(rtn.id) as { enabled: number; last_status: string };
        expect(routineRow).toEqual({ enabled: 0, last_status: 'dispatch_failed' });

        const routineEvents = db
          .prepare(
            "SELECT payload_json FROM event_log WHERE event_type = 'routine.updated' AND entity_id = ? ORDER BY seq ASC",
          )
          .all(rtn.id) as Array<{ payload_json: string }>;
        const payloads = routineEvents.map(
          (e) => JSON.parse(e.payload_json) as Record<string, unknown>,
        );
        expect(payloads.some((p) => p['status'] === 'completed')).toBe(false);
        expect(payloads.at(-1)).toMatchObject({
          routine_id: rtn.id,
          status: 'dispatch_failed',
          is_one_shot: true,
          error_code: 'ERR_INTERNAL',
          error_message: 'simulated spawnRun failure',
        });

        // 3. Durable audit_logs record exists.
        const auditRow = db
          .prepare(
            "SELECT actor, plane, action, target_ref, metadata_json FROM audit_logs WHERE action = 'routine.dispatch_failed' AND target_ref = ?",
          )
          .get(rtn.id) as
          | {
              actor: string;
              plane: string;
              action: string;
              target_ref: string;
              metadata_json: string;
            }
          | undefined;
        expect(auditRow).toBeTruthy();
        expect(auditRow?.actor).toBe('system:scheduler');
        expect(auditRow?.plane).toBe('orchestrator');
        expect(JSON.parse(auditRow!.metadata_json)).toMatchObject({
          routine_id: rtn.id,
          is_one_shot: true,
          error_code: 'ERR_INTERNAL',
          error_message: 'simulated spawnRun failure',
        });

        // 4. Observable run_alert capsule surfaced in attention_queue + capsule.updated event_log.
        const alertRow = db
          .prepare(
            "SELECT id, kind, ref_id, title, surface_target, resolved_at FROM attention_queue WHERE ref_id = ? AND kind = 'run_alert'",
          )
          .get(rtn.id) as
          | {
              id: string;
              kind: string;
              ref_id: string;
              title: string;
              surface_target: string;
              resolved_at: string | null;
            }
          | undefined;
        expect(alertRow).toBeTruthy();
        expect(alertRow?.surface_target).toBe('capsule');
        expect(alertRow?.resolved_at).toBeNull();
        expect(alertRow?.title).toContain('一次性会议提醒');

        const capsuleEvent = db
          .prepare(
            "SELECT payload_json FROM event_log WHERE event_type = 'capsule.updated' AND entity_id = ?",
          )
          .get(alertRow!.id) as { payload_json: string } | undefined;
        expect(capsuleEvent).toBeTruthy();

        // 5. ADR-0041: scheduler NEVER sends raw chat messages directly.
        const directBubbles = db
          .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE role = 'ailora'")
          .get() as { cnt: number };
        expect(directBubbles.cnt).toBe(0);
      } finally {
        db.close();
      }
    });

    it('falls back to structured stderr JSON logging and uses injected attentionGate when provided', () => {
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(db);
        const store = new RunStore(db);
        const attentionGate = new AttentionGate(db);
        const scheduler = new RoutineScheduler(db, store, { attentionGate });

        const stderrLines: string[] = [];
        vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
          stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
          return true;
        }) as typeof process.stderr.write);

        const tDue = Date.now() - 5_000;
        const rtn = scheduler.registerRoutine({
          title: '提交周报',
          cronExpr: '@once',
          sopId: null,
          nextRunAtIso: new Date(tDue).toISOString(),
          nowMs: tDue - 60_000,
          config: {
            kind: 'agent',
            one_shot: true,
            target_thread_id: 'thread_main',
            intent: '整理本周进度并生成草稿',
          },
        });

        vi.spyOn(store, 'spawnRun').mockImplementationOnce(() => {
          throw new Error('disk full');
        });

        const ticks = scheduler.tickDueRoutines({ threadId: 'thread_main', nowMs: tDue + 1_000 });
        expect(ticks[0]?.errorCode).toBe('dispatch_failed');

        expect(stderrLines.length).toBeGreaterThanOrEqual(1);
        const parsedLog = JSON.parse(stderrLines[0]!.trim()) as Record<string, unknown>;
        expect(parsedLog).toMatchObject({
          level: 'error',
          event: 'scheduler.routine_dispatch_failed',
          routine_id: rtn.id,
          is_one_shot: true,
          error_code: 'ERR_ROUTINE_DISPATCH_FAILED',
          err_message: 'disk full',
        });

        const alert = db
          .prepare('SELECT kind, ref_id, surface_target FROM attention_queue WHERE ref_id = ?')
          .get(rtn.id) as { kind: string; ref_id: string; surface_target: string } | undefined;
        expect(alert).toEqual({
          kind: 'run_alert',
          ref_id: rtn.id,
          surface_target: 'capsule',
        });
      } finally {
        db.close();
      }
    });
  });

  describe('Target 3: expired approval reissue resolves workspace thread to user-visible delivery thread', () => {
    function seedWorkspaceApprovalScenario(
      db: ReturnType<typeof openAiloraDatabase>,
      input: {
        readonly runId: string;
        readonly wsThreadId: string;
        readonly cardThreadId: string;
        readonly routineId?: string | undefined;
        readonly goalId?: string | undefined;
        readonly taskMeta?: Record<string, unknown> | undefined;
        readonly nowMs: number;
      },
    ): { readonly approvalId: string } {
      const nowIso = new Date(input.nowMs).toISOString();
      const gate = new ApprovalGate(db);
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT OR IGNORE INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
           VALUES ('dev_reissue', 'Desk', 'web', 'pk-reissue', 'hash-reissue-device-123456789012', ?, ?)`,
        ).run(nowIso, nowIso);
        db.prepare(
          `INSERT INTO runs (
             id, thread_id, mode, title, status, durability,
             max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id,
             routine_id, goal_id, created_at, updated_at
           ) VALUES (?, ?, 'react', 'Workspace Run', 'awaiting_approval', 'async', 8, 1.0, 60000, ?, ?, ?, ?, ?, ?)`,
        ).run(
          input.runId,
          input.wsThreadId,
          `idem_${input.runId}`,
          `tr_${input.runId}`,
          input.routineId ?? null,
          input.goalId ?? null,
          nowIso,
          nowIso,
        );
        if (input.taskMeta) {
          db.prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES (?, 'task_meta', ?, ?)`,
          ).run(input.runId, JSON.stringify(input.taskMeta), nowIso);
        }
      });

      const oldCardMsgId = `msg_old_${input.runId}`;
      const approval = gate.createPendingApproval({
        runId: input.runId,
        cardMessageId: oldCardMsgId,
        connector: 'http',
        destination: 'api.example.com',
        useCase: 'worker_web_fetch',
        impactSummary: 'Fetch api.example.com',
        scope: 'once',
        riskTier: 'low',
        nowMs: input.nowMs,
      });
      writeApprovalCardInTx(db, {
        threadId: input.cardThreadId,
        runId: input.runId,
        cardMessageId: oldCardMsgId,
        approvalId: approval.id,
        title: 'Fetch api.example.com',
        prompt: 'Fetch api.example.com',
        connector: 'http',
        destination: 'api.example.com',
        riskTier: 'low',
        expiresAt: approval.expires_at,
        useCase: 'worker_web_fetch',
      });
      withImmediateTx(db, () => {
        db.prepare(
          `INSERT INTO run_checkpoints (
             checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
           ) VALUES (?, ?, NULL, 1, 'async', ?, 'awaiting_approval', ?)`,
        ).run(
          `chk_${input.runId}`,
          input.runId,
          JSON.stringify({ awaiting: 'approval', approval_id: approval.id }),
          nowIso,
        );
      });

      const expiredAt = input.nowMs + 16 * 60 * 1000;
      expect(gate.expireStaleApprovals(expiredAt)).toBe(1);
      return { approvalId: approval.id };
    }

    function cardThreadsForApproval(
      db: ReturnType<typeof openAiloraDatabase>,
      approvalId: string,
    ): { readonly messageThreadId: string; readonly cardThreadId: string } {
      const apr = db
        .prepare('SELECT card_message_id FROM approvals WHERE id = ?')
        .get(approvalId) as { card_message_id: string };
      const msg = db
        .prepare('SELECT thread_id FROM messages WHERE id = ?')
        .get(apr.card_message_id) as { thread_id: string };
      const card = db
        .prepare('SELECT thread_id FROM interaction_cards WHERE approval_id = ?')
        .get(approvalId) as { thread_id: string };
      return { messageThreadId: msg.thread_id, cardThreadId: card.thread_id };
    }

    it('resolves task_meta.delivery_thread_id, routine thread_id, goal thread_id, board source thread, and main fallback for workspace runs', () => {
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      try {
        runMigrations(db);
        const runStore = new RunStore(db);
        const approvalGate = new ApprovalGate(db);
        const deps = { db, runStore, approvalGate };
        const T0 = Date.parse('2026-12-31T01:00:00.000Z');
        const nowIso = new Date(T0).toISOString();
        const reissueNowMs = T0 + 17 * 60 * 1000;

        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO threads (id, kind, title, parent_thread_id, pinned, created_at, updated_at)
             VALUES ('thr_branch_meta', 'branch', 'Delivery Branch', 'thread_main', 0, ?, ?),
                    ('thr_branch_rtn', 'branch', 'Routine Branch', 'thread_main', 0, ?, ?),
                    ('thr_branch_goal', 'branch', 'Goal Branch', 'thread_main', 0, ?, ?),
                    ('thr_branch_board', 'branch', 'Board Origin Branch', 'thread_main', 0, ?, ?),
                    ('thr_branch_archived', 'branch', 'Archived Branch', 'thread_main', 0, ?, ?),
                    ('thr_ws_orphan', 'workspace', 'Orphan WS', NULL, 0, ?, ?)`,
          ).run(
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
            nowIso,
          );
          db.prepare('UPDATE threads SET archived_at = ? WHERE id = ?').run(
            nowIso,
            'thr_branch_archived',
          );
        });

        // Case A: task_meta.delivery_thread_id takes top priority.
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO goals (id, kind, title, status, thread_id, created_at, updated_at)
             VALUES ('gol_meta', 'goal', 'Meta Goal', 'active', 'thread_main', ?, ?)`,
          ).run(nowIso, nowIso);
        });
        const wsMeta = ensureWorkspaceThread(db, {
          ownerKind: 'goal',
          ownerId: 'gol_meta',
          nowIso,
        });
        const caseA = seedWorkspaceApprovalScenario(db, {
          runId: 'run_ws_meta',
          wsThreadId: wsMeta.threadId,
          cardThreadId: wsMeta.threadId,
          goalId: 'gol_meta',
          taskMeta: { delivery_thread_id: 'thr_branch_meta' },
          nowMs: T0,
        });
        const reissuedA = reissueExpiredApproval(deps, {
          approvalId: caseA.approvalId,
          actorDeviceId: 'dev_reissue',
          nowMs: reissueNowMs,
        });
        expect(cardThreadsForApproval(db, reissuedA.approval.id)).toEqual({
          messageThreadId: 'thr_branch_meta',
          cardThreadId: 'thr_branch_meta',
        });
        expect(runStore.requireRun('run_ws_meta').thread_id).toBe(wsMeta.threadId);

        // Case B: routine thread_id fallback when task_meta has no delivery_thread_id.
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO goals (id, kind, title, status, thread_id, created_at, updated_at)
             VALUES ('gol_rtn', 'goal', 'Routine Goal', 'active', 'thread_main', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO routines (
               id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
               next_run_at, thread_id, goal_id, created_at
             ) VALUES ('rtn_ws_b', 'Rtn B', '@hourly', NULL, '{"kind":"agent"}', 'run_once', 1, ?, 'thr_branch_rtn', 'gol_rtn', ?)`,
          ).run(nowIso, nowIso);
        });
        const wsRtn = ensureWorkspaceThread(db, { ownerKind: 'goal', ownerId: 'gol_rtn', nowIso });
        const caseB = seedWorkspaceApprovalScenario(db, {
          runId: 'run_ws_rtn',
          wsThreadId: wsRtn.threadId,
          cardThreadId: wsRtn.threadId,
          routineId: 'rtn_ws_b',
          goalId: 'gol_rtn',
          nowMs: T0,
        });
        const reissuedB = reissueExpiredApproval(deps, {
          approvalId: caseB.approvalId,
          actorDeviceId: 'dev_reissue',
          nowMs: reissueNowMs,
        });
        expect(cardThreadsForApproval(db, reissuedB.approval.id)).toEqual({
          messageThreadId: 'thr_branch_rtn',
          cardThreadId: 'thr_branch_rtn',
        });

        // Case C: goal workspace_thread_id lookup -> goals.thread_id.
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO goals (id, kind, title, status, thread_id, created_at, updated_at)
             VALUES ('gol_direct', 'goal', 'Direct Goal', 'active', 'thr_branch_goal', ?, ?)`,
          ).run(nowIso, nowIso);
        });
        const wsGoal = ensureWorkspaceThread(db, {
          ownerKind: 'goal',
          ownerId: 'gol_direct',
          nowIso,
        });
        const caseC = seedWorkspaceApprovalScenario(db, {
          runId: 'run_ws_goal',
          wsThreadId: wsGoal.threadId,
          cardThreadId: wsGoal.threadId,
          nowMs: T0,
        });
        const reissuedC = reissueExpiredApproval(deps, {
          approvalId: caseC.approvalId,
          actorDeviceId: 'dev_reissue',
          nowMs: reissueNowMs,
        });
        expect(cardThreadsForApproval(db, reissuedC.approval.id)).toEqual({
          messageThreadId: 'thr_branch_goal',
          cardThreadId: 'thr_branch_goal',
        });

        // Case D: board workspace_thread_id -> boards.source_run_id -> origin branch thread.
        withImmediateTx(db, () => {
          db.prepare(
            `INSERT INTO runs (
               id, thread_id, mode, title, status, durability,
               max_rounds, max_cost_usd, timeout_ms, idempotency_key, trace_id, created_at, updated_at
             ) VALUES ('run_board_src', 'thr_branch_board', 'react', 'Build App', 'completed', 'async', 8, 1.0, 60000, 'idem_brd_src', 'tr_brd_src', ?, ?)`,
          ).run(nowIso, nowIso);
          db.prepare(
            `INSERT INTO boards (
               id, slug, title, icon, kind, config_json, source_run_id, created_at, updated_at
             ) VALUES ('brd_ws_d', 'app-d', 'App D', 'sparkles', 'html_app', '{}', 'run_board_src', ?, ?)`,
          ).run(nowIso, nowIso);
        });
        const wsBoard = ensureWorkspaceThread(db, {
          ownerKind: 'board',
          ownerId: 'brd_ws_d',
          nowIso,
        });
        const caseD = seedWorkspaceApprovalScenario(db, {
          runId: 'run_ws_board',
          wsThreadId: wsBoard.threadId,
          cardThreadId: wsBoard.threadId,
          nowMs: T0,
        });
        const reissuedD = reissueExpiredApproval(deps, {
          approvalId: caseD.approvalId,
          actorDeviceId: 'dev_reissue',
          nowMs: reissueNowMs,
        });
        expect(cardThreadsForApproval(db, reissuedD.approval.id)).toEqual({
          messageThreadId: 'thr_branch_board',
          cardThreadId: 'thr_branch_board',
        });

        // Case E: orphan workspace thread (or archived delivery_thread_id) falls back to thread_main.
        const caseE = seedWorkspaceApprovalScenario(db, {
          runId: 'run_ws_orphan',
          wsThreadId: 'thr_ws_orphan',
          cardThreadId: 'thr_ws_orphan',
          taskMeta: { delivery_thread_id: 'thr_branch_archived' },
          nowMs: T0,
        });
        const reissuedE = reissueExpiredApproval(deps, {
          approvalId: caseE.approvalId,
          actorDeviceId: 'dev_reissue',
          nowMs: reissueNowMs,
        });
        expect(cardThreadsForApproval(db, reissuedE.approval.id)).toEqual({
          messageThreadId: 'thread_main',
          cardThreadId: 'thread_main',
        });

        // Case F: non-workspace visible branch run stays on run.thread_id.
        const caseF = seedWorkspaceApprovalScenario(db, {
          runId: 'run_visible_branch',
          wsThreadId: 'thr_branch_meta',
          cardThreadId: 'thr_branch_meta',
          nowMs: T0,
        });
        const reissuedF = reissueExpiredApproval(deps, {
          approvalId: caseF.approvalId,
          actorDeviceId: 'dev_reissue',
          nowMs: reissueNowMs,
        });
        expect(cardThreadsForApproval(db, reissuedF.approval.id)).toEqual({
          messageThreadId: 'thr_branch_meta',
          cardThreadId: 'thr_branch_meta',
        });
      } finally {
        db.close();
      }
    });
  });

  describe('Target 4: inbound email route rollback on resolved turn_error (ADR-0089)', () => {
    const MASTER_KEY = 'silent-swallow-email-master-key-9999';
    const RESEND_API_KEY = 're_silent_swallow_key_123456';
    const WEBHOOK_RAW_KEY = Buffer.from('fedcba9876543210fedcba9876543210', 'utf8');
    const WEBHOOK_SECRET = `whsec_${WEBHOOK_RAW_KEY.toString('base64')}`;

    function signSvix(input: {
      readonly id: string;
      readonly timestampSec: number;
      readonly rawBody: string;
    }): Record<string, string> {
      const rawSecret = WEBHOOK_SECRET.replace(/^whsec_/, '');
      const key = Buffer.from(rawSecret, 'base64');
      const sig = createHmac('sha256', key)
        .update(`${input.id}.${input.timestampSec}.${input.rawBody}`, 'utf8')
        .digest('base64');
      return {
        'content-type': 'application/json',
        'svix-id': input.id,
        'svix-timestamp': String(input.timestampSec),
        'svix-signature': `v1,${sig}`,
      };
    }

    function createEmailRouteHarness(options: { readonly configureModel?: boolean } = {}) {
      const dir = makeTempDir('ailora-email-turn-error-');
      const db = openAiloraDatabase({ dbPath: ':memory:' });
      runMigrations(db);
      const redactor = new SecretRedactor();
      const vault = new SealedVault(join(dir, 'vault.enc'), redactor);
      vault.create(MASTER_KEY);
      if (options.configureModel) {
        vault.setSecret('cred://llm_mock', 'sk-mock-secret', { namespace: 'model' });
      }
      const gateway = new ModelGateway({
        db,
        vault,
        catalog: options.configureModel
          ? {
              balanced: [
                {
                  provider: 'openai',
                  modelId: 'mock-model',
                  credentialHandle: 'cred://llm_mock',
                  inputCostPer1M: 0,
                  outputCostPer1M: 0,
                },
              ],
            }
          : {},
      });
      const auth = new AuthAndPairingService(db);
      const booted = auth.issueDeviceCredentials({ name: 'Test Desk', platform: 'web' });
      const wsHub = new RealtimeWsHub(db);
      const runStore = new RunStore(db);
      const approvalGate = new ApprovalGate(db);
      const steward = new MemorySteward(db, gateway);
      const projector = new IdentityAndMarkdownProjector(db, steward);
      projector.syncIdentityDocs({ displayName: 'Ailora' });
      const attentionGate = new AttentionGate(db, { dataDir: dir });
      const router = new MainTurnRouter(db, runStore, steward, gateway, wsHub, undefined, {
        dataDir: dir,
        projector,
      });

      const resendDetails = new Map<string, Record<string, unknown>>();
      const accounts = new EmailAccountStore(db);
      const emailConnector = new EmailConnector({
        accounts,
        resolveSecret: (handle) => (vault.isUnlocked ? vault.getSecret(handle) : null),
        redactor,
        dnsLookup: async () => [{ address: '203.0.113.10', family: 4 }],
        apiTransport: async ({ url }) => {
          const match = /\/emails\/receiving\/([^/?#]+)$/.exec(url.pathname);
          if (match) {
            const found = resendDetails.get(match[1]!);
            if (found) {
              return { status: 200, headers: {}, body: JSON.stringify(found) };
            }
          }
          return { status: 404, headers: {}, body: '{}' };
        },
      });

      const routingPromises: Promise<void>[] = [];
      const { app } = createInteractionApp({
        db,
        auth,
        wsHub,
        router,
        runStore,
        approvalGate,
        steward,
        projector,
        attentionGate,
        gateway,
        dataDir: dir,
        publicOrigin: 'https://ailora.example',
        ensureVaultMasterKey: () => MASTER_KEY,
        emailConnector,
        onInboundEmailRouted: (p) => {
          routingPromises.push(p);
        },
      });

      const authHeaders = {
        authorization: `Bearer ${booted.deviceToken}`,
        'content-type': 'application/json',
      };

      const flushRoutings = async () => {
        while (routingPromises.length > 0) {
          const pending = routingPromises.splice(0, routingPromises.length);
          await Promise.allSettled(pending);
        }
      };

      return {
        db,
        app,
        router,
        attentionGate,
        resendDetails,
        authHeaders,
        flushRoutings,
      };
    }

    async function createResendAccount(h: ReturnType<typeof createEmailRouteHarness>) {
      const res = await h.app.request('/api/email-accounts', {
        method: 'POST',
        headers: h.authHeaders,
        body: JSON.stringify({
          provider: 'resend',
          address: 'ailora@mail.example.com',
          display_name: 'Ailora',
          auth_code: RESEND_API_KEY,
          inbound_enabled: true,
          webhook_secret: WEBHOOK_SECRET,
          bound_owner_emails: ['owner@example.com'],
          owner_auto_route: true,
        }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { item: EmailAccountView }).item;
    }

    it('preserves persisted owner email branch for reply threading and audits email.inbound.turn_failed when real MainTurnRouter resolves turn_error', async () => {
      // No configured balanced model -> real MainTurnRouter.handleUserTurn persists userMsg then
      // resolves { kind: 'turn_error', error: { code: 'model_unconfigured', retryable: false } }.
      const h = createEmailRouteHarness({ configureModel: false });
      try {
        const account = await createResendAccount(h);
        const inboundStore = new InboundEmailStore(h.db);
        h.resendDetails.set('email_turn_err_real_1', {
          id: 'email_turn_err_real_1',
          from: 'Owner <owner@example.com>',
          to: ['ailora@mail.example.com'],
          subject: '紧急行程变更',
          text: '请帮我记录明天上午的航班变更。',
          headers: {
            'message-id': '<msg-turn-err-real-1@example.com>',
            'authentication-results': 'mail.resend.com; spf=pass; dkim=pass; dmarc=pass',
          },
          authentication: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
          attachments: [],
          created_at: new Date().toISOString(),
        });

        const nowSec = Math.floor(Date.now() / 1000);
        const body = JSON.stringify({
          type: 'email.received',
          data: { email_id: 'email_turn_err_real_1' },
        });
        const res = await h.app.request(`/api/webhooks/email/${account.id}`, {
          method: 'POST',
          headers: signSvix({ id: 'svix_turn_err_real_1', timestampSec: nowSec, rawBody: body }),
          body,
        });
        expect(res.status).toBe(200);
        const payload = (await res.json()) as {
          id: string;
          disposition: string;
          routed_thread_id?: string;
        };
        expect(payload.disposition).toBe('routed_branch');
        const createdBranchId = payload.routed_thread_id!;
        expect(createdBranchId).toMatch(/^thr_mail_/);

        await h.flushRoutings();

        // Owner's email message WAS validly persisted in messages -> branch stays linked so
        // Email #2 threads into the exact same branch (S15 smoke invariant).
        const afterRow = inboundStore.getRow(payload.id)!;
        expect(afterRow.disposition).toBe('routed_branch');
        expect(afterRow.routed_thread_id).toBe(createdBranchId);
        expect(afterRow.routed_message_id).toBeTruthy();

        expect(
          h.db.prepare('SELECT id FROM threads WHERE id = ?').get(createdBranchId),
        ).toBeTruthy();
        const branchMsgs1 = h.db
          .prepare('SELECT id, role FROM messages WHERE thread_id = ?')
          .all(createdBranchId) as Array<{ id: string; role: string }>;
        expect(branchMsgs1).toHaveLength(1);
        expect(branchMsgs1[0]?.id).toBe(afterRow.routed_message_id);
        expect(branchMsgs1[0]?.role).toBe('user');

        // Model turn error is truthfully audited as email.inbound.turn_failed (not silently swallowed).
        const turnAuditRow = h.db
          .prepare(
            "SELECT metadata_json FROM audit_logs WHERE action = 'email.inbound.turn_failed' AND target_ref = ?",
          )
          .get(payload.id) as { metadata_json: string } | undefined;
        expect(turnAuditRow).toBeTruthy();
        expect(JSON.parse(turnAuditRow!.metadata_json)).toMatchObject({
          account_id: account.id,
          thread_id: createdBranchId,
          message_id: afterRow.routed_message_id,
          error_code: 'model_unconfigured',
        });

        // Email #2 replying to Email #1 MUST reuse the exact same branch without creating a duplicate.
        h.resendDetails.set('email_turn_err_real_2', {
          id: 'email_turn_err_real_2',
          from: 'Owner <owner@example.com>',
          to: ['ailora@mail.example.com'],
          subject: 'Re: 紧急行程变更',
          text: '补充一下航班号 MU5101。',
          headers: {
            'message-id': '<msg-turn-err-real-2@example.com>',
            'in-reply-to': '<msg-turn-err-real-1@example.com>',
            'authentication-results': 'mail.resend.com; spf=pass; dkim=pass; dmarc=pass',
          },
          authentication: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
          attachments: [],
          created_at: new Date().toISOString(),
        });
        const body2 = JSON.stringify({
          type: 'email.received',
          data: { email_id: 'email_turn_err_real_2' },
        });
        const res2 = await h.app.request(`/api/webhooks/email/${account.id}`, {
          method: 'POST',
          headers: signSvix({ id: 'svix_turn_err_real_2', timestampSec: nowSec, rawBody: body2 }),
          body: body2,
        });
        expect(res2.status).toBe(200);
        const payload2 = (await res2.json()) as { id: string; routed_thread_id?: string };
        expect(payload2.routed_thread_id).toBe(createdBranchId);
        await h.flushRoutings();

        const afterRow2 = inboundStore.getRow(payload2.id)!;
        expect(afterRow2.disposition).toBe('routed_branch');
        expect(afterRow2.routed_thread_id).toBe(createdBranchId);
        expect(afterRow2.routed_message_id).toBeTruthy();
        const branchMsgs2 = h.db
          .prepare('SELECT id FROM messages WHERE thread_id = ?')
          .all(createdBranchId) as Array<{ id: string }>;
        expect(branchMsgs2).toHaveLength(2);
      } finally {
        h.db.close();
      }
    });

    it('rolls back webhook and open-branch routes identically to .catch() on resolved turn_error with no persisted message, and preserves open-branch when message persisted', async () => {
      const h = createEmailRouteHarness({ configureModel: true });
      try {
        const account = await createResendAccount(h);
        const inboundStore = new InboundEmailStore(h.db);
        const nowSec = Math.floor(Date.now() / 1000);

        // 1. Webhook resolved turn_error with NO persisted message -> rolls back identically to .catch().
        h.resendDetails.set('email_turn_err_mock_1', {
          id: 'email_turn_err_mock_1',
          from: 'Owner <owner@example.com>',
          to: ['ailora@mail.example.com'],
          subject: '超时测试邮件',
          text: '请处理这份请求。',
          headers: {
            'message-id': '<msg-turn-err-mock-1@example.com>',
            'authentication-results': 'mail.resend.com; spf=pass; dkim=pass; dmarc=pass',
          },
          authentication: { spf: 'pass', dkim: 'pass', dmarc: 'pass' },
          attachments: [],
          created_at: new Date().toISOString(),
        });
        const turnErrorSpy = vi.spyOn(h.router, 'handleUserTurn').mockResolvedValueOnce({
          deduplicated: false,
          kind: 'turn_error',
          userMessage: {
            id: 'msg_unpersisted_err',
            thread_id: 'thr_mail_placeholder',
            role: 'user',
            content_json: '{"text":"test"}',
            client_mutation_id: null,
            run_id: null,
            unread: 0,
            created_at: new Date().toISOString(),
          },
          error: { code: 'model_timeout', retryable: true },
        });

        const body1 = JSON.stringify({
          type: 'email.received',
          data: { email_id: 'email_turn_err_mock_1' },
        });
        const res1 = await h.app.request(`/api/webhooks/email/${account.id}`, {
          method: 'POST',
          headers: signSvix({ id: 'svix_turn_err_mock_1', timestampSec: nowSec, rawBody: body1 }),
          body: body1,
        });
        expect(res1.status).toBe(200);
        const payload1 = (await res1.json()) as { id: string; routed_thread_id: string };
        await h.flushRoutings();
        turnErrorSpy.mockRestore();

        const row1 = inboundStore.getRow(payload1.id)!;
        expect(row1.disposition).toBe('digest_only');
        expect(row1.routed_thread_id).toBeNull();
        expect(row1.routed_message_id).toBeNull();
        expect(
          h.db.prepare('SELECT id FROM threads WHERE id = ?').get(payload1.routed_thread_id),
        ).toBeUndefined();
        const audit1 = h.db
          .prepare(
            "SELECT metadata_json FROM audit_logs WHERE action = 'email.inbound.route_failed' AND target_ref = ?",
          )
          .get(payload1.id) as { metadata_json: string } | undefined;
        expect(JSON.parse(audit1!.metadata_json)).toMatchObject({
          account_id: account.id,
          error_code: 'model_timeout',
        });
        expect(h.attentionGate.getDigestItems().some((item) => item.ref_id === payload1.id)).toBe(
          true,
        );

        // 2. POST /api/mailbox/inbound/:id/open-branch rolls back on resolved turn_error with NO persisted message.
        const openBranchSpy = vi.spyOn(h.router, 'handleUserTurn').mockResolvedValueOnce({
          deduplicated: false,
          kind: 'turn_error',
          userMessage: {
            id: 'msg_open_branch_err',
            thread_id: 'thr_mail_open_err',
            role: 'user',
            content_json: '{"text":"test"}',
            client_mutation_id: null,
            run_id: null,
            unread: 0,
            created_at: new Date().toISOString(),
          },
          error: { code: 'internal_error', retryable: true },
        });
        const openRes = await h.app.request(`/api/mailbox/inbound/${payload1.id}/open-branch`, {
          method: 'POST',
          headers: h.authHeaders,
        });
        expect(openRes.status).toBe(201);
        const opened = (await openRes.json()) as { thread_id: string };
        await h.flushRoutings();
        openBranchSpy.mockRestore();

        const afterOpenRow = inboundStore.getRow(payload1.id)!;
        expect(afterOpenRow.disposition).toBe('digest_only');
        expect(afterOpenRow.routed_thread_id).toBeNull();
        expect(
          h.db.prepare('SELECT id FROM threads WHERE id = ?').get(opened.thread_id),
        ).toBeUndefined();
        const openAudit = h.db
          .prepare(
            "SELECT metadata_json FROM audit_logs WHERE action = 'email.inbound.branch_turn_failed' AND target_ref = ?",
          )
          .get(payload1.id) as { metadata_json: string } | undefined;
        expect(JSON.parse(openAudit!.metadata_json)).toMatchObject({
          thread_id: opened.thread_id,
          error_code: 'internal_error',
        });

        // 3. open-branch resolved turn_error AFTER user message persisted preserves branch & audits turn_failed.
        const persistedOpenSpy = vi
          .spyOn(h.router, 'handleUserTurn')
          .mockImplementationOnce(async (input) => {
            const createdAt = new Date().toISOString();
            withImmediateTx(h.db, () => {
              h.db
                .prepare(
                  `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, unread, created_at)
                   VALUES ('msg_open_persisted_1', ?, 'user', ?, ?, 0, ?)`,
                )
                .run(
                  input.threadId,
                  JSON.stringify({ text: input.text, email_source: input.emailSource }),
                  input.clientMutationId ?? null,
                  createdAt,
                );
            });
            return {
              deduplicated: false,
              kind: 'turn_error',
              userMessage: {
                id: 'msg_open_persisted_1',
                thread_id: input.threadId,
                role: 'user',
                content_json: JSON.stringify({ text: input.text }),
                client_mutation_id: input.clientMutationId ?? null,
                run_id: null,
                unread: 0,
                created_at: createdAt,
              },
              error: { code: 'model_unconfigured', retryable: false },
            };
          });
        const openRes2 = await h.app.request(`/api/mailbox/inbound/${payload1.id}/open-branch`, {
          method: 'POST',
          headers: h.authHeaders,
        });
        expect(openRes2.status).toBe(201);
        const opened2 = (await openRes2.json()) as { thread_id: string };
        await h.flushRoutings();
        persistedOpenSpy.mockRestore();

        const afterOpen2 = inboundStore.getRow(payload1.id)!;
        expect(afterOpen2.disposition).toBe('routed_branch');
        expect(afterOpen2.routed_thread_id).toBe(opened2.thread_id);
        expect(afterOpen2.routed_message_id).toBe('msg_open_persisted_1');
        const turnFailedAudit2 = h.db
          .prepare(
            "SELECT metadata_json FROM audit_logs WHERE action = 'email.inbound.turn_failed' AND target_ref = ?",
          )
          .get(payload1.id) as { metadata_json: string } | undefined;
        expect(JSON.parse(turnFailedAudit2!.metadata_json)).toMatchObject({
          thread_id: opened2.thread_id,
          message_id: 'msg_open_persisted_1',
          error_code: 'model_unconfigured',
        });
      } finally {
        h.db.close();
      }
    });
  });
});

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  archiveBoardLifecycle,
  commitGoalChanges,
  deleteBoardWorkspaceResources,
  ensureGoalWorkspace,
  ensureWorkspaceThread,
  openAiloraDatabase,
  putAppKv,
  restoreBoardLifecycle,
  rollbackGoalWorkspace,
  runMigrations,
  withImmediateTx,
} from '../db/index.js';
import {
  ActionAuthorizer,
  ApprovalGate,
  AutonomyGrantStore,
  buildApprovalCardPayload,
  createGoalReversibleWriteTargetResolver as exportedResolver,
  listActiveAuthorizations,
  revokeAuthorization,
} from '../approval/index.js';
import {
  RoutineScheduler,
  RunStore,
  boardSourceTagsForRun,
  deleteGoalTree,
  setGoalLifecycleStatus,
  syncBoardActionRoutines,
  prepareBoardActionTrigger,
  parseBoardDeclaredActions,
} from '../orchestrator/index.js';
import { AppDeclaredActionsSchema } from '@ailora/protocol';
import { runNightlyHousekeeping } from '../steward/housekeeping.js';

const NOW = '2026-12-20T09:00:00.000Z';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase4-life-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare(
    `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
     VALUES ('thread_branch', 'branch', '临时对话', 0, ?, ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
     VALUES ('gol_root', 'goal', NULL, '根目标', 'active', 'thread_main', ?, ?),
            ('gol_child', 'goal', 'gol_root', '子目标', 'active', 'thread_main', ?, ?)`,
  ).run(NOW, NOW, NOW, NOW);
  db.prepare(
    `INSERT INTO boards (
       id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json,
       created_at, updated_at, source_run_id
     ) VALUES ('brd_life', 'life-app', '生命周期应用', 'check', 'html_app', 1, 0, ?, ?, ?, NULL)`,
  ).run(JSON.stringify({ html: '<p>app</p>' }), NOW, NOW);
  return { dir, db };
}

function insertRun(
  db: ReturnType<typeof openAiloraDatabase>,
  input: {
    id: string;
    threadId: string;
    status?: string;
    goalId?: string | null;
    routineId?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title, mode, status,
       goal_id, routine_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'react', ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.threadId,
    `idem_${input.id}`,
    `tr_${input.id}`,
    input.id,
    input.status ?? 'completed',
    input.goalId ?? null,
    input.routineId ?? null,
    NOW,
    NOW,
  );
}

describe('ADR-0072 zero-scatter routines, workspace-thread execution, and lifecycle matrix', () => {
  it('keeps zero-scatter routines unchanged and moves Goal-linked runs into workspace threads while delivery stays on routines.thread_id', () => {
    const { db } = setup();
    const store = new RunStore(db);
    const scheduler = new RoutineScheduler(db, store);

    const zero = scheduler.registerRoutine({
      threadId: 'thread_main',
      title: '零散提醒',
      cronExpr: '0 8 * * *',
      nextRunAtIso: '2026-12-20T08:30:00.000Z',
      config: { kind: 'agent', intent: '提醒我喝水', target_thread_id: 'thread_main' },
      goalId: null,
      nowMs: Date.parse(NOW),
    });
    expect(zero.goal_id).toBeNull();
    expect(zero.thread_id).toBe('thread_main');
    const zeroTick = scheduler.tickDueRoutines({
      threadId: 'thread_main',
      nowMs: Date.parse('2026-12-20T09:00:00.000Z'),
    });
    expect(zeroTick).toHaveLength(1);
    const zeroRun = zeroTick[0]!.spawnedRun!;
    expect(zeroRun.thread_id).toBe('thread_main');
    expect(
      db.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE kind = 'workspace'").get(),
    ).toEqual({ cnt: 0 });
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM app_kv').get()).toEqual({ cnt: 0 });
    expect(existsSync(join(join(tmpdir(), 'nonexistent')))).toBe(false);
    expect(
      (
        db.prepare('SELECT thread_id FROM routines WHERE id = ?').get(zero.id) as {
          thread_id: string;
        }
      ).thread_id,
    ).toBe('thread_main');

    const goalRoutine = scheduler.registerRoutine({
      threadId: 'thread_main',
      title: '目标刷新',
      cronExpr: '0 9 * * *',
      nextRunAtIso: '2026-12-20T08:30:00.000Z',
      config: { kind: 'agent', intent: '整理目标资料', target_thread_id: 'thread_main' },
      goalId: 'gol_root',
      nowMs: Date.parse(NOW),
    });
    expect(goalRoutine.thread_id).toBe('thread_main');
    const goalTick = scheduler.tickDueRoutines({
      threadId: 'thread_main',
      nowMs: Date.parse('2026-12-20T09:05:00.000Z'),
    });
    expect(goalTick).toHaveLength(1);
    const goalRun = goalTick[0]!.spawnedRun!;
    expect(goalRun.thread_id).toMatch(/^thr_ws_/);
    expect(db.prepare('SELECT kind FROM threads WHERE id = ?').get(goalRun.thread_id)).toEqual({
      kind: 'workspace',
    });
    expect(
      (
        db.prepare('SELECT thread_id FROM routines WHERE id = ?').get(goalRoutine.id) as {
          thread_id: string;
        }
      ).thread_id,
    ).toBe('thread_main');
    const meta = db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(goalRun.id) as { value_json: string };
    expect(JSON.parse(meta.value_json)).toMatchObject({
      routine_id: goalRoutine.id,
      goal_id: 'gol_root',
      delivery_thread_id: 'thread_main',
      workspace_thread_id: goalRun.thread_id,
    });

    // Manual trigger also executes in workspace while routines.thread_id stays untouched.
    const manual = scheduler.triggerRoutineNow(goalRoutine.id, {
      threadId: 'thread_main',
      nowMs: Date.parse('2026-12-20T09:10:00.000Z'),
    });
    expect(manual.thread_id).toBe(goalRun.thread_id);
  });

  it('applies Goal done/archived/reopen lifecycle to routines and workspace threads, and rejects active-run permanent deletion', () => {
    const { db } = setup();
    const store = new RunStore(db);
    const scheduler = new RoutineScheduler(db, store);
    const routine = scheduler.registerRoutine({
      threadId: 'thread_main',
      title: '生命周期约定',
      cronExpr: '0 9 * * *',
      nextRunAtIso: '2026-12-21T09:00:00.000Z',
      config: { kind: 'agent', intent: '工作' },
      goalId: 'gol_root',
      nowMs: Date.parse(NOW),
    });
    const workspace = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_root', nowIso: NOW }),
    );
    const wsThread = workspace.workspace_thread_id!;

    const done = setGoalLifecycleStatus(db, { goalId: 'gol_root', status: 'done', nowIso: NOW });
    expect(done.closedRoutineIds).toContain(routine.id);
    expect(
      db
        .prepare('SELECT enabled, paused_by, resume_enabled FROM routines WHERE id = ?')
        .get(routine.id),
    ).toEqual({ enabled: 0, paused_by: 'goal_lifecycle', resume_enabled: 1 });
    expect(
      (
        db.prepare('SELECT archived_at FROM threads WHERE id = ?').get(wsThread) as {
          archived_at: string | null;
        }
      ).archived_at,
    ).toBe(NOW);

    const reopened = setGoalLifecycleStatus(db, {
      goalId: 'gol_root',
      status: 'active',
      nowIso: '2026-12-20T09:01:00.000Z',
    });
    expect(reopened.reopenedRoutineIds).toContain(routine.id);
    expect(
      db
        .prepare('SELECT enabled, paused_by, resume_enabled FROM routines WHERE id = ?')
        .get(routine.id),
    ).toEqual({ enabled: 1, paused_by: null, resume_enabled: null });
    expect(
      (
        db.prepare('SELECT archived_at FROM threads WHERE id = ?').get(wsThread) as {
          archived_at: string | null;
        }
      ).archived_at,
    ).toBeNull();

    setGoalLifecycleStatus(db, { goalId: 'gol_root', status: 'archived', nowIso: NOW });
    expect(
      (
        db.prepare('SELECT archived_at FROM threads WHERE id = ?').get(wsThread) as {
          archived_at: string | null;
        }
      ).archived_at,
    ).toBe(NOW);
    setGoalLifecycleStatus(db, { goalId: 'gol_root', status: 'active', nowIso: NOW });

    const childWorkspace = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_child', nowIso: NOW }),
    );
    const childWs = childWorkspace.workspace_thread_id!;
    insertRun(db, { id: 'run_active', threadId: wsThread, status: 'running', goalId: 'gol_root' });
    expect(() => deleteGoalTree(db, { goalId: 'gol_root', nowIso: NOW })).toThrowError(
      /active or paused runs/i,
    );
    expect(db.prepare("SELECT COUNT(*) AS cnt FROM goals WHERE id = 'gol_root'").get()).toEqual({
      cnt: 1,
    });

    db.prepare("UPDATE runs SET status = 'completed' WHERE id = 'run_active'").run();
    insertRun(db, {
      id: 'run_child_hist',
      threadId: childWs,
      status: 'completed',
      goalId: 'gol_child',
    });
    db.prepare(
      `INSERT INTO messages (id, thread_id, role, content_json, created_at)
       VALUES ('msg_ws_hist', ?, 'user', '{"text":"process"}', ?)`,
    ).run(wsThread, NOW);
    db.prepare(
      `INSERT INTO library_items (
         id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path,
         bytes, created_at
       ) VALUES ('lib_keep', 'run_active', '成品', 'file', 'text/plain', 'h', 'library/keep.txt', 1, ?)`,
    ).run(NOW);
  });

  it('keeps closed child workspace threads archived when reopening a parent Goal', () => {
    const { db } = setup();
    const root = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_root', nowIso: NOW }),
    );
    const child = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_child', nowIso: NOW }),
    );
    const archivedAtOf = (threadId: string) =>
      (
        db.prepare('SELECT archived_at FROM threads WHERE id = ?').get(threadId) as {
          archived_at: string | null;
        }
      ).archived_at;
    setGoalLifecycleStatus(db, { goalId: 'gol_child', status: 'done', nowIso: NOW });
    expect(archivedAtOf(child.workspace_thread_id!)).not.toBeNull();
    setGoalLifecycleStatus(db, { goalId: 'gol_root', status: 'done', nowIso: NOW });
    expect(archivedAtOf(root.workspace_thread_id!)).not.toBeNull();
    expect(archivedAtOf(child.workspace_thread_id!)).not.toBeNull();
    setGoalLifecycleStatus(db, {
      goalId: 'gol_root',
      status: 'active',
      nowIso: '2026-12-20T09:05:00.000Z',
    });
    expect(archivedAtOf(root.workspace_thread_id!)).toBeNull();
    expect(archivedAtOf(child.workspace_thread_id!)).not.toBeNull();
    expect(db.prepare('SELECT status FROM goals WHERE id = ?').get('gol_child')).toEqual({
      status: 'done',
    });
  });

  it('rejects writes and C9 grants for active child Goals whose workspace thread is archived with a closed parent', () => {
    const { dir, db } = setup();
    const child = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_child', nowIso: NOW }),
    );
    setGoalLifecycleStatus(db, { goalId: 'gol_root', status: 'done', nowIso: NOW });
    expect(db.prepare('SELECT status FROM goals WHERE id = ?').get('gol_child')).toEqual({
      status: 'active',
    });
    expect(
      (
        db
          .prepare('SELECT archived_at FROM threads WHERE id = ?')
          .get(child.workspace_thread_id!) as {
          archived_at: string | null;
        }
      ).archived_at,
    ).not.toBeNull();
    expect(() =>
      putAppKv(db, dir, {
        ownerKind: 'goal',
        ownerId: 'gol_child',
        key: 'kv',
        value: { blocked: true },
        updatedAt: NOW,
      }),
    ).toThrowError(/read-only/i);
    expect(() =>
      commitGoalChanges(db, dir, {
        goalId: 'gol_child',
        baseRev: 0,
        changes: [{ path: 'docs/a.md', content: 'blocked' }],
      }),
    ).toThrowError(/read-only/i);
    expect(
      exportedResolver(db).resolve({
        connector: 'sandbox',
        destination: 'goal:gol_child:docs/a.md',
        use_case: 'worker_shell_exec',
      }),
    ).toBeNull();

    setGoalLifecycleStatus(db, {
      goalId: 'gol_root',
      status: 'active',
      nowIso: '2026-12-20T09:01:00.000Z',
    });
    expect(
      (
        db
          .prepare('SELECT archived_at FROM threads WHERE id = ?')
          .get(child.workspace_thread_id!) as {
          archived_at: string | null;
        }
      ).archived_at,
    ).toBeNull();
    expect(
      putAppKv(db, dir, {
        ownerKind: 'goal',
        ownerId: 'gol_child',
        key: 'kv',
        value: { allowed: true },
        updatedAt: NOW,
      }).ok,
    ).toBe(true);
  });

  it('blocks lazy Goal workspace creation writes, commits and rollbacks when an ancestor is closed', () => {
    const { dir, db } = setup();
    setGoalLifecycleStatus(db, { goalId: 'gol_root', status: 'done', nowIso: NOW });
    const child = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_child', nowIso: NOW }),
    );
    expect(child.workspace_thread_id).toBeTruthy();
    expect(
      (
        db
          .prepare('SELECT archived_at FROM threads WHERE id = ?')
          .get(child.workspace_thread_id!) as { archived_at: string | null }
      ).archived_at,
    ).not.toBeNull();
    expect(() =>
      putAppKv(db, dir, {
        ownerKind: 'goal',
        ownerId: 'gol_child',
        key: 'kv',
        value: { blocked: true },
        updatedAt: NOW,
      }),
    ).toThrowError(/read-only/i);
    expect(() =>
      commitGoalChanges(db, dir, {
        goalId: 'gol_child',
        baseRev: 0,
        changes: [{ path: 'docs/a.md', content: 'blocked' }],
      }),
    ).toThrowError(/read-only/i);
    expect(() =>
      rollbackGoalWorkspace(db, {
        goalId: 'gol_child',
        rev: 0,
        nowIso: NOW,
      }),
    ).toThrowError(/read-only/i);
    expect(
      exportedResolver(db).resolve({
        connector: 'sandbox',
        destination: 'goal:gol_child:docs/a.md',
        use_case: 'worker_shell_exec',
      }),
    ).toBeNull();

    setGoalLifecycleStatus(db, {
      goalId: 'gol_root',
      status: 'active',
      nowIso: '2026-12-20T09:02:00.000Z',
    });
    expect(
      (
        db
          .prepare('SELECT archived_at FROM threads WHERE id = ?')
          .get(child.workspace_thread_id!) as { archived_at: string | null }
      ).archived_at,
    ).toBeNull();
    expect(
      putAppKv(db, dir, {
        ownerKind: 'goal',
        ownerId: 'gol_child',
        key: 'kv',
        value: { allowed: true },
        updatedAt: NOW,
      }).ok,
    ).toBe(true);
    expect(
      commitGoalChanges(db, dir, {
        goalId: 'gol_child',
        baseRev: 0,
        changes: [{ path: 'docs/a.md', content: 'allowed' }],
      }).ok,
    ).toBe(true);
    expect(
      rollbackGoalWorkspace(db, {
        goalId: 'gol_child',
        rev: 0,
        nowIso: NOW,
      }).head_rev,
    ).toBe(0);
  });

  it('permanently deletes a Goal subtree transactionally: reparents runs, deletes workspace threads/CAS/app_kv/blobs, preserves collection items', () => {
    const { dir, db } = setup();
    const root = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_root', nowIso: NOW }),
    );
    const child = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_child', nowIso: NOW }),
    );
    const rootCommit = commitGoalChanges(db, dir, {
      goalId: 'gol_root',
      baseRev: 0,
      changes: [{ path: 'docs/a.md', content: 'hello' }],
    });
    expect(rootCommit.ok).toBe(true);
    db.prepare("UPDATE goals SET thread_id = 'thread_branch' WHERE id = 'gol_root'").run();
    const putRoot = putAppKv(db, dir, {
      ownerKind: 'goal',
      ownerId: 'gol_root',
      key: 'big',
      valueJson: JSON.stringify({ data: 'q'.repeat(140 * 1024) }),
      updatedAt: NOW,
    });
    expect(putRoot.ok).toBe(true);
    const putChild = putAppKv(db, dir, {
      ownerKind: 'goal',
      ownerId: 'gol_child',
      key: 'small',
      value: 1,
      updatedAt: NOW,
    });
    expect(putChild.ok).toBe(true);
    insertRun(db, { id: 'run_root_hist', threadId: root.workspace_thread_id!, goalId: 'gol_root' });
    insertRun(db, {
      id: 'run_child_hist',
      threadId: child.workspace_thread_id!,
      goalId: 'gol_child',
    });
    db.prepare(
      `INSERT INTO library_items (
         id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path,
         bytes, created_at
       ) VALUES ('lib_keep', 'run_root_hist', '成品', 'file', 'text/plain', 'h', 'library/keep.txt', 1, ?)`,
    ).run(NOW);
    db.prepare(
      `INSERT INTO routines (
         id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
         next_run_at, thread_id, goal_id, created_at
       ) VALUES ('rtn_root', '目标约定', '0 9 * * *', NULL, '{"kind":"agent"}', 'run_once', 1, ?, 'thread_main', 'gol_root', ?)`,
    ).run(NOW, NOW);
    db.prepare(
      `INSERT INTO autonomy_grants (
         id, kind, scope_json, constraints_json, source_kind, created_at, used_count
       ) VALUES ('ag_root', 'read_source', ?, ?, 'routine_setup', ?, 0)`,
    ).run(
      JSON.stringify({ connector: 'http', destinations: ['example.com'] }),
      JSON.stringify({ routine_id: 'rtn_root' }),
      NOW,
    );
    const rootBlobDir = join(dir, 'data', 'goals', 'gol_root', 'blobs');
    expect(existsSync(rootBlobDir)).toBe(true);

    const deleted = deleteGoalTree(db, { goalId: 'gol_root', dataDir: dir, nowIso: NOW });
    expect(deleted.goalIds.sort()).toEqual(['gol_child', 'gol_root']);
    expect(deleted.workspaceThreadIds.sort()).toEqual(
      [root.workspace_thread_id!, child.workspace_thread_id!].sort(),
    );
    expect(deleted.reparentedRunCount).toBe(2);
    expect(deleted.clearedAppKvRows).toBe(2);
    expect(
      db.prepare("SELECT thread_id, goal_id FROM runs WHERE id = 'run_root_hist'").get(),
    ).toEqual({ thread_id: 'thread_branch', goal_id: null });
    expect(
      db.prepare("SELECT thread_id, goal_id FROM runs WHERE id = 'run_child_hist'").get(),
    ).toEqual({ thread_id: 'thread_main', goal_id: null });
    expect(
      db.prepare("SELECT source_run_id FROM library_items WHERE id = 'lib_keep'").get(),
    ).toEqual({ source_run_id: 'run_root_hist' });
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM goals').get()).toEqual({ cnt: 0 });
    expect(db.prepare("SELECT COUNT(*) AS cnt FROM routines WHERE id = 'rtn_root'").get()).toEqual({
      cnt: 0,
    });
    expect(db.prepare("SELECT revoked_at FROM autonomy_grants WHERE id = 'ag_root'").get()).toEqual(
      { revoked_at: NOW },
    );
    expect(
      db.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE kind = 'workspace'").get(),
    ).toEqual({ cnt: 0 });
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM app_kv').get()).toEqual({ cnt: 0 });
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM goal_workspaces').get()).toEqual({ cnt: 0 });
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM goal_files').get()).toEqual({ cnt: 0 });
    expect(
      db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE id = 'msg_ws_hist'").get(),
    ).toEqual({ cnt: 0 });
    expect(existsSync(rootBlobDir)).toBe(false);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'workspace.runs_reparented'",
        )
        .get(),
    ).toEqual({ cnt: 2 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('handles App workspace lifecycle, declared actions, source-origin reparenting, and permanent deletion cleanup', () => {
    const { dir, db } = setup();
    insertRun(db, { id: 'run_board_origin', threadId: 'thread_branch' });
    db.prepare("UPDATE boards SET source_run_id = 'run_board_origin' WHERE id = 'brd_life'").run();
    const workspace = ensureWorkspaceThread(db, {
      ownerKind: 'board',
      ownerId: 'brd_life',
      nowIso: NOW,
    });
    const wsThread = workspace.threadId;

    const actions = AppDeclaredActionsSchema.parse([
      {
        id: 'refresh',
        label: '刷新数据',
        kind: 'task',
        trigger: 'schedule',
        required_approval_class: 'none',
        routine: {
          cron_expr: '0 9 * * *',
          intent: '刷新应用数据',
          title: '应用刷新',
          permission_mode: 'auto',
          max_cost_usd: 0.4,
        },
      },
      {
        id: 'run_now',
        label: '立即整理',
        kind: 'task',
        trigger: 'click',
        required_approval_class: 'confirm',
        routine: { intent: '立即整理数据', max_cost_usd: 0.2 },
      },
      {
        id: 'post_webhook',
        label: '发送通知',
        kind: 'external',
        trigger: 'click',
        required_approval_class: 'approval_required',
      },
    ]);
    db.prepare('UPDATE boards SET config_json = ? WHERE id = ?').run(
      JSON.stringify({ html: '<p>app</p>', actions }),
      'brd_life',
    );
    expect(
      parseBoardDeclaredActions(
        String(
          (
            db.prepare('SELECT config_json FROM boards WHERE id = ?').get('brd_life') as {
              config_json: string;
            }
          ).config_json,
        ),
      ),
    ).toHaveLength(3);
    expect(parseBoardDeclaredActions('{"actions":[{"id":"Bad ID"}]}')).toEqual([]);
    expect(
      AppDeclaredActionsSchema.safeParse([
        {
          id: 'ext_auto',
          label: '外部自动',
          kind: 'external',
          trigger: 'click',
          required_approval_class: 'none',
        },
      ]).success,
    ).toBe(false);

    const synced = syncBoardActionRoutines(db, {
      boardId: 'brd_life',
      boardTitle: '生命周期应用',
      actions,
      nowMs: Date.parse(NOW),
    });
    expect(synced.syncedRoutineIds).toHaveLength(1);
    const scheduleRoutine = db
      .prepare(
        `SELECT * FROM routines WHERE json_valid(config_json) = 1
           AND json_extract(config_json, '$.board_id') = 'brd_life'
           AND json_extract(config_json, '$.app_action_id') = 'refresh'`,
      )
      .get() as { id: string; enabled: number; thread_id: string; config_json: string };
    expect(scheduleRoutine.enabled).toBe(1);
    expect(scheduleRoutine.thread_id).toBe('thread_branch');
    expect(JSON.parse(scheduleRoutine.config_json)).toMatchObject({
      board_id: 'brd_life',
      app_action_id: 'refresh',
      target_thread_id: 'thread_branch',
      permission_mode: 'auto',
    });
    // Switching schedule <-> click updates the same routine and its schedule state in place.
    const clickRefresh = actions.map((action) =>
      action.id === 'refresh' ? { ...action, trigger: 'click' as const } : action,
    );
    expect(
      syncBoardActionRoutines(db, {
        boardId: 'brd_life',
        boardTitle: '生命周期应用',
        actions: clickRefresh,
        nowMs: Date.parse(NOW),
      }).syncedRoutineIds,
    ).toEqual([]);
    const switchedToClick = db
      .prepare('SELECT enabled, cron_expr, config_json FROM routines WHERE id = ?')
      .get(scheduleRoutine.id) as { enabled: number; cron_expr: string; config_json: string };
    expect(switchedToClick).toMatchObject({ enabled: 0, cron_expr: '@once' });
    expect(JSON.parse(switchedToClick.config_json)).toMatchObject({ one_shot: true });
    expect(
      syncBoardActionRoutines(db, {
        boardId: 'brd_life',
        boardTitle: '生命周期应用',
        actions,
        nowMs: Date.parse(NOW),
      }).syncedRoutineIds,
    ).toEqual([scheduleRoutine.id]);
    const switchedBack = db
      .prepare('SELECT enabled, cron_expr, config_json FROM routines WHERE id = ?')
      .get(scheduleRoutine.id) as { enabled: number; cron_expr: string; config_json: string };
    expect(switchedBack).toMatchObject({ enabled: 1, cron_expr: '0 9 * * *' });
    expect(JSON.parse(switchedBack.config_json)).toMatchObject({ one_shot: false });
    // Click actions materialize only on trigger; external declarations never grant auto approval.
    const clickPrepared = prepareBoardActionTrigger(db, {
      boardId: 'brd_life',
      actionId: 'run_now',
      nowMs: Date.parse(NOW),
    });
    expect(clickPrepared.routine.enabled).toBe(0);
    expect(JSON.parse(clickPrepared.routine.config_json)).toMatchObject({ permission_mode: 'ask' });
    const externalPrepared = prepareBoardActionTrigger(db, {
      boardId: 'brd_life',
      actionId: 'post_webhook',
      nowMs: Date.parse(NOW),
    });
    expect(JSON.parse(externalPrepared.routine.config_json)).toMatchObject({
      permission_mode: 'ask',
    });
    expect(() =>
      prepareBoardActionTrigger(db, { boardId: 'brd_life', actionId: 'undeclared' }),
    ).toThrowError(/Declared action/i);

    const store = new RunStore(db);
    const scheduler = new RoutineScheduler(db, store);
    const triggered = scheduler.triggerRoutineNow(clickPrepared.routine.id, {
      threadId: clickPrepared.routine.thread_id,
      nowMs: Date.parse('2026-12-20T09:10:00.000Z'),
    });
    expect(triggered.thread_id).toBe(wsThread);
    const meta = JSON.parse(
      (
        db
          .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
          .get(triggered.id) as {
          value_json: string;
        }
      ).value_json,
    ) as Record<string, unknown>;
    expect(meta).toMatchObject({
      board_id: 'brd_life',
      app_action_id: 'run_now',
      delivery_thread_id: 'thread_branch',
      workspace_thread_id: wsThread,
    });
    expect(boardSourceTagsForRun(db, triggered.id)).toEqual(['board:brd_life']);
    insertRun(db, { id: 'run_plain_chat', threadId: 'thread_branch' });
    expect(boardSourceTagsForRun(db, 'run_plain_chat')).toEqual([]);

    archiveBoardLifecycle(db, { boardId: 'brd_life', nowIso: NOW });
    expect(
      (
        db.prepare('SELECT archived_at FROM threads WHERE id = ?').get(wsThread) as {
          archived_at: string | null;
        }
      ).archived_at,
    ).toBe(NOW);
    expect(
      db
        .prepare('SELECT enabled, paused_by, resume_enabled FROM routines WHERE id = ?')
        .get(scheduleRoutine.id),
    ).toEqual({ enabled: 0, paused_by: 'goal_lifecycle', resume_enabled: 1 });
    db.prepare("UPDATE boards SET deleted_at = ? WHERE id = 'brd_life'").run(NOW);
    db.prepare("UPDATE boards SET deleted_at = NULL WHERE id = 'brd_life'").run();
    restoreBoardLifecycle(db, { boardId: 'brd_life', nowIso: '2026-12-20T09:20:00.000Z' });
    expect(
      db
        .prepare('SELECT enabled, paused_by, resume_enabled FROM routines WHERE id = ?')
        .get(scheduleRoutine.id),
    ).toEqual({ enabled: 1, paused_by: null, resume_enabled: null });
    expect(
      (
        db.prepare('SELECT archived_at FROM threads WHERE id = ?').get(wsThread) as {
          archived_at: string | null;
        }
      ).archived_at,
    ).toBeNull();

    const put = putAppKv(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_life',
      key: 'state',
      value: { ok: true },
      updatedAt: NOW,
    });
    expect(put.ok).toBe(true);
    insertRun(db, { id: 'run_board_active', threadId: wsThread, status: 'running' });
    expect(() =>
      deleteBoardWorkspaceResources(db, { boardId: 'brd_life', dataDir: dir, nowIso: NOW }),
    ).toThrowError(/active or paused runs/i);
    db.prepare("UPDATE runs SET status = 'completed' WHERE thread_id = ?").run(wsThread);
    const cleanup = withImmediateTx(db, () =>
      deleteBoardWorkspaceResources(db, { boardId: 'brd_life', dataDir: dir, nowIso: NOW }),
    );
    expect(cleanup.workspaceThreadId).toBe(wsThread);
    expect(cleanup.reparentedRunCount).toBe(2);
    expect(cleanup.clearedAppKvRows).toBe(1);
    expect(cleanup.deletedRoutineIds).toHaveLength(3);
    expect(db.prepare("SELECT thread_id FROM runs WHERE id = 'run_board_active'").get()).toEqual({
      thread_id: 'thread_branch',
    });
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM app_kv').get()).toEqual({ cnt: 0 });
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM threads WHERE id = ?').get(wsThread)).toEqual({
      cnt: 0,
    });
    db.prepare("DELETE FROM boards WHERE id = 'brd_life'").run();
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});

it('housekeeping skips expired trash Apps with active workspace runs, then cleans workspace thread/app_kv/spill blob', () => {
  const { dir, db } = setup();
  const oldIso = new Date(Date.now() - 32 * 24 * 60 * 60 * 1000).toISOString();
  const ws = ensureWorkspaceThread(db, {
    ownerKind: 'board',
    ownerId: 'brd_life',
    nowIso: NOW,
  }).threadId;
  const put = putAppKv(db, dir, {
    ownerKind: 'board',
    ownerId: 'brd_life',
    key: 'big',
    valueJson: JSON.stringify({ blob: 'x'.repeat(140 * 1024) }),
    updatedAt: NOW,
  });
  expect(put.ok).toBe(true);
  const blobDir = join(dir, 'data', 'workspaces', 'board', 'brd_life', 'blobs');
  expect(existsSync(blobDir)).toBe(true);
  mkdirSync(join(dir, 'library'), { recursive: true });
  const boardEntryFile = join(dir, 'library', 'brd_life.html');
  const freeFile = join(dir, 'library', 'free.txt');
  writeFileSync(boardEntryFile, '<p>entry</p>');
  writeFileSync(freeFile, 'free');
  db.prepare(
    `INSERT INTO library_items (
       id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, created_at, deleted_at
     ) VALUES
       ('lib_board_entry', '入口', 'file', 'text/html', 'h', 'library/brd_life.html', 12, ?, ?),
       ('lib_free', '独立', 'file', 'text/plain', 'h2', 'library/free.txt', 4, ?, ?)`,
  ).run(NOW, oldIso, NOW, oldIso);
  db.prepare(
    "UPDATE boards SET deleted_at = ?, entry_library_item_id = 'lib_board_entry' WHERE id = 'brd_life'",
  ).run(oldIso);
  insertRun(db, { id: 'run_ws_active', threadId: ws, status: 'running' });

  const first = runNightlyHousekeeping({
    db,
    dataDir: dir,
    diskUsedRatioFn: () => 0.1,
  });
  expect(first.purgedTrashItems).toBe(1);
  expect(db.prepare('SELECT id FROM boards WHERE id = ?').get('brd_life')).toEqual({
    id: 'brd_life',
  });
  expect(db.prepare("SELECT id FROM library_items WHERE id = 'lib_board_entry'").get()).toEqual({
    id: 'lib_board_entry',
  });
  expect(db.prepare("SELECT id FROM library_items WHERE id = 'lib_free'").get()).toBeUndefined();
  expect(existsSync(boardEntryFile)).toBe(true);
  expect(existsSync(freeFile)).toBe(false);
  expect(db.prepare('SELECT COUNT(*) AS cnt FROM app_kv').get()).toEqual({ cnt: 1 });

  db.prepare("UPDATE runs SET status = 'completed' WHERE id = 'run_ws_active'").run();
  const second = runNightlyHousekeeping({
    db,
    dataDir: dir,
    diskUsedRatioFn: () => 0.1,
  });
  expect(second.purgedTrashItems).toBeGreaterThanOrEqual(2);
  expect(db.prepare('SELECT id FROM boards WHERE id = ?').get('brd_life')).toBeUndefined();
  expect(
    db.prepare("SELECT id FROM library_items WHERE id = 'lib_board_entry'").get(),
  ).toBeUndefined();
  expect(existsSync(boardEntryFile)).toBe(false);
  expect(db.prepare('SELECT COUNT(*) AS cnt FROM app_kv').get()).toEqual({ cnt: 0 });
  expect(db.prepare('SELECT COUNT(*) AS cnt FROM threads WHERE id = ?').get(ws)).toEqual({
    cnt: 0,
  });
  expect(db.prepare('SELECT thread_id FROM runs WHERE id = ?').get('run_ws_active')).toEqual({
    thread_id: 'thread_main',
  });
  expect(existsSync(blobDir)).toBe(false);
});

it('rolls back housekeeping when expired trash cleanup fails unexpectedly instead of swallowing', () => {
  const { dir, db } = setup();
  const oldIso = new Date(Date.now() - 32 * 24 * 60 * 60 * 1000).toISOString();
  const ws = ensureWorkspaceThread(db, {
    ownerKind: 'board',
    ownerId: 'brd_life',
    nowIso: NOW,
  }).threadId;
  expect(
    putAppKv(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_life',
      key: 'keep',
      value: { keep: true },
      updatedAt: NOW,
    }).ok,
  ).toBe(true);
  db.prepare('UPDATE boards SET deleted_at = ? WHERE id = ?').run(oldIso, 'brd_life');
  db.exec(
    `CREATE TRIGGER fail_board_delete BEFORE DELETE ON boards
     WHEN OLD.id = 'brd_life'
     BEGIN SELECT RAISE(ABORT, 'forced board delete failure'); END;`,
  );
  expect(() =>
    runNightlyHousekeeping({
      db,
      dataDir: dir,
      diskUsedRatioFn: () => 0.1,
    }),
  ).toThrowError(/forced board delete failure/);
  expect(db.prepare('SELECT id FROM boards WHERE id = ?').get('brd_life')).toEqual({
    id: 'brd_life',
  });
  expect(db.prepare('SELECT id FROM threads WHERE id = ?').get(ws)).toEqual({ id: ws });
  expect(db.prepare('SELECT COUNT(*) AS cnt FROM app_kv').get()).toEqual({ cnt: 1 });
});

describe('ADR-0072 C9 reversible-write exact Goal workspace resolver', () => {
  it('allows only exact active Goal workspace targets and rejects traversal/unbound/closed/red-line actions', () => {
    const { db } = setup();
    const resolver = exportedResolver(db);
    const exact = {
      connector: 'sandbox',
      destination: 'goal:gol_root:docs/site',
      use_case: 'worker_shell_exec',
    };
    expect(resolver.resolve(exact)).toBeNull(); // no workspace yet

    const workspace = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_root', nowIso: NOW }),
    );
    expect(workspace.workspace_thread_id).toMatch(/^thr_ws_/);
    expect(resolver.resolve(exact)).toEqual({
      ...exact,
      goal_id: 'gol_root',
      relative_path: 'docs/site',
    });
    for (const invalid of [
      'goal:gol_root:../escape',
      'goal:gol_root:docs/../escape',
      'goal:gol_root:docs/*',
      'goal:gol_root:/abs',
      'goal:gol_root:',
      'goal:gol_child:docs/site',
      'goal:gol_root:docs/site\\x',
    ]) {
      expect(resolver.resolve({ ...exact, destination: invalid }), invalid).toBeNull();
    }
    for (const useCase of [
      'worker_payment',
      'payment_charge',
      'browser_payment',
      'worker_hard_delete',
      'email_send',
      'worker_external_send',
      'worker_package_install',
    ]) {
      expect(resolver.resolve({ ...exact, use_case: useCase }), useCase).toBeNull();
    }
    expect(resolver.resolve({ ...exact, connector: 'http' })).toBeNull();

    db.prepare(
      `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
       VALUES ('dev', 'Test Device', 'web', 'pub', 'hash_dev', ?, ?)`,
    ).run(NOW, NOW);
    const store = new AutonomyGrantStore(db);
    const gate = new ApprovalGate(db);
    const authorizer = new ActionAuthorizer({ approvalGate: gate });
    const created = store.createGrant({
      spec: {
        kind: 'project',
        scope: { target_kind: 'goal_workspace', goal_id: 'gol_root', base_rel_path: 'docs/site' },
        constraints: { allowed_subpaths: ['docs/site'] },
      },
      sourceKind: 'approval_remember',
      sourceRef: 'apr_c9',
      actorDeviceId: 'dev',
      nowMs: Date.parse(NOW),
    });
    const auth = authorizer.authorize({
      ...exact,
      run_id: 'run_1',
      nowMs: Date.parse(NOW),
      capability_hint: 'project',
      detail: { goal_id: 'gol_root', relative_path: 'docs/site' },
    });
    expect(auth.mode).toBe('autonomy_grant');
    if (auth.mode === 'autonomy_grant') {
      expect(auth.grant.kind).toBe('project');
      expect(auth.grant.id).toBe(created.grant.id);
    }
    expect(listActiveAuthorizations(db).some((entry) => entry.id === created.grant.id)).toBe(true);
    const card = buildApprovalCardPayload({
      cardId: 'card_c9',
      cardMessageId: 'msg_c9',
      approvalId: 'apr_c9',
      threadId: 'thread_main',
      runId: 'run_1',
      title: 'Write goal',
      prompt: 'Write goal',
      connector: 'sandbox',
      destination: exact.destination,
      riskTier: 'medium',
      expiresAt: NOW,
      useCase: 'worker_shell_exec',
      autonomyOffers: [
        {
          offer_id: 'off_c9',
          kind: 'project',
          title_zh: '在这个项目里自己来',
          title_en: 'Take care of this project',
          description_zh: '在这个项目里读写、运行测试或提交改动时，不再问我。',
          description_en: 'Read, edit, test, or commit inside this project without asking.',
          details_zh: ['项目：根目标'],
          details_en: ['Project: root goal'],
          grant: {
            kind: 'project',
            scope: { target_kind: 'goal_workspace', goal_id: 'gol_root' },
            constraints: {},
          },
          expires_at: null,
          max_actions: null,
        },
      ],
    });
    expect(card['autonomy_offers']).toEqual(
      expect.arrayContaining([expect.objectContaining({ offer_id: 'off_c9' })]),
    );
    expect(card['allow_reversible_write_grant']).toBeUndefined();
    expect(
      revokeAuthorization({ db, id: created.grant.id, actor: 'dev', nowMs: Date.parse(NOW) + 1 })
        .kind,
    ).toBe('autonomy_grant');

    // Closed Goals are rejected even if metadata rows remain.
    db.prepare("UPDATE goals SET status = 'done' WHERE id = 'gol_root'").run();
    expect(resolver.resolve(exact)).toBeNull();
    db.prepare("UPDATE goals SET status = 'active' WHERE id = 'gol_root'").run();
    // Removing the goal_workspaces row (or workspace binding) revokes resolvability.
    db.prepare("DELETE FROM goal_workspaces WHERE goal_id = 'gol_root'").run();
    expect(resolver.resolve(exact)).toBeNull();
  });
});

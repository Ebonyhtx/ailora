import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AiloraError, AppDeclaredActionsSchema, type AppDeclaredAction } from '@ailora/protocol';
import {
  ActionAuthorizer,
  ApprovalGate,
  PreapprovalStore,
  authorizeGoalReversibleWrite,
  commitGoalReversibleWrite,
} from '../approval/index.js';
import {
  archiveBoardLifecycle,
  commitGoalChanges,
  deleteBoardWorkspaceResources,
  ensureGoalWorkspace,
  ensureWorkspaceThread,
  getGoalWorkspaceSnapshot,
  openAiloraDatabase,
  parseJsonPreservingOverflow,
  putAppKv,
  replaceAppKvState,
  readGoalWorkspaceFile,
  runMigrations,
  stringifyJsonPreservingOverflow,
  withImmediateTx,
  writeCasBlob,
} from '../db/index.js';
import {
  RunStore,
  RunWorker,
  commitGoalRunArtifacts,
  createSqliteFallbackDeskBridge,
  deleteGoalTree,
  syncBoardActionRoutines,
} from '../orchestrator/index.js';
import { AttentionGate, applyTrashReminderDecision } from '../steward/index.js';
import { createInteractionAgentTools } from '../interaction/tools.js';
import {
  WorkerRegistry,
  createBuiltinWorkerTools,
  type WorkerAdapter,
  type WorkerApprovalRequest,
} from '../worker/index.js';
import type { ModelGateway } from '../llm/index.js';

const NOW = '2026-12-20T12:00:00.000Z';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase4-reg-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

function insertRun(
  db: ReturnType<typeof openAiloraDatabase>,
  input: {
    id: string;
    threadId: string;
    status?: string;
    goalId?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO runs (
       id, thread_id, idempotency_key, trace_id, title, mode, status,
       goal_id, routine_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'react', ?, ?, NULL, ?, ?)`,
  ).run(
    input.id,
    input.threadId,
    `idem_${input.id}`,
    `tr_${input.id}`,
    input.id,
    input.status ?? 'completed',
    input.goalId ?? null,
    NOW,
    NOW,
  );
}

function insertDevice(db: ReturnType<typeof openAiloraDatabase>, id = 'dev_reg'): void {
  db.prepare(
    `INSERT INTO devices (id, name, platform, public_key, token_hash, last_seen_at, created_at)
     VALUES (?, 'Regression Device', 'web', 'pub', ?, ?, ?)`,
  ).run(id, `hash_${id}`, NOW, NOW);
}

describe('ADR-0072 Phase 4 review regressions', () => {
  it('enforces the real C9 exact Goal reversible-write boundary through approval and CAS', async () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_a', 'goal', NULL, '绑定目标', 'active', 'thread_main', ?, ?),
              ('gol_b', 'goal', NULL, '目标 B', 'active', 'thread_main', ?, ?),
              ('gol_c', 'goal', NULL, '未初始化目标', 'active', 'thread_main', ?, ?)`,
    ).run(NOW, NOW, NOW, NOW, NOW, NOW);
    withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId: 'gol_a', nowIso: NOW }));
    withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId: 'gol_b', nowIso: NOW }));
    insertDevice(db);
    insertRun(db, { id: 'run_c9', threadId: 'thread_main', goalId: 'gol_a' });
    const gate = new ApprovalGate(db);
    const store = new PreapprovalStore(db);
    const authorizer = new ActionAuthorizer({ approvalGate: gate, preapprovalStore: store });

    // Production resolver is wired by default: uninitialized Goals fail closed.
    expect(
      store.isGrantableCapabilityAction({
        connector: 'sandbox',
        destination: 'goal:gol_c:docs/a.md',
        use_case: 'worker_shell_exec',
      }),
    ).toBe(false);
    expect(() =>
      store.createCapabilityGrant({
        connector: 'sandbox',
        destination: 'goal:gol_c:docs/a.md',
        use_case: 'worker_shell_exec',
        actorDeviceId: 'dev_reg',
      }),
    ).toThrowError(AiloraError);

    // Red lines never enter reversible-write authorization.
    for (const useCase of [
      'worker_payment',
      'browser_payment',
      'worker_hard_delete',
      'email_send',
      'worker_external_send',
    ]) {
      expect(() =>
        authorizeGoalReversibleWrite({
          db,
          authorizer,
          goalId: 'gol_b',
          relativePath: 'docs/b.md',
          useCase,
          runId: 'run_c9',
        }),
      ).toThrowError(/Payments, hard deletes, and external sends/i);
    }

    // A Goal-bound worker writing to another Goal through commit_goal_changes suspends for an
    // exact approval carrying goal:<goal-id>:<relative-path>.
    type Exec = (input: unknown) => Promise<unknown>;
    let capturedRequest: WorkerApprovalRequest | undefined;
    const createTools = () =>
      createBuiltinWorkerTools(
        {
          runId: 'run_c9',
          threadId: 'thread_main',
          traceId: 'tr_c9',
          title: 'C9 Worker',
          intent: 'Write another Goal workspace',
          mode: 'react',
          adapter: 'builtin',
          agentRole: 'worker',
          acceptanceCriteria: [],
          workspaceSubdir: 'tasks/run_c9',
          maxRounds: 4,
          maxCostUsd: 1,
          timeoutMs: 60_000,
          inputRefs: [],
          metadata: { goal_id: 'gol_a', goal_base_rev: 0 },
        },
        {
          db,
          dataDir: dir,
          gateway: {} as ModelGateway,
          approvalGate: gate,
          preapprovalStore: store,
          abortSignal: new AbortController().signal,
          drainSteers: () => [],
          onApprovalRequired: (request) => {
            capturedRequest = request;
          },
        },
      ).tools;

    const tools = createTools();
    const commitTool = tools['commit_goal_changes']!;
    const suspended = (await (commitTool.execute as Exec)({
      goal_id: 'gol_b',
      base_rev: 0,
      changes: [{ path: 'docs/b.md', op: 'write', content: 'hello b' }],
    })) as { ok: boolean; needs_approval?: boolean; error?: string };
    expect(suspended.ok).toBe(false);
    expect(suspended.needs_approval).toBe(true);
    expect(capturedRequest).toMatchObject({
      connector: 'sandbox',
      destination: 'goal:gol_b:docs/b.md',
      use_case: 'worker_shell_exec',
      risk_tier: 'medium',
    });
    expect(getGoalWorkspaceSnapshot(db, 'gol_b').head_rev).toBe(0);

    const pending = gate.createPendingApproval({
      runId: 'run_c9',
      cardMessageId: 'msg_c9_approval',
      connector: capturedRequest!.connector,
      destination: capturedRequest!.destination,
      useCase: capturedRequest!.use_case,
      impactSummary: capturedRequest!.impact_summary,
      scriptPreview: capturedRequest!.script_preview ?? null,
      riskTier: capturedRequest!.risk_tier,
      scope: 'once',
      nowMs: Date.now(),
    });
    gate.decideApproval(
      pending.id,
      { decision: 'approve', scope: 'once', decided_by_device_id: 'dev_reg' },
      { nowMs: Date.now() + 10 },
    );

    const resumedTools = createTools();
    const approvedCommit = (await (resumedTools['commit_goal_changes']!.execute as Exec)({
      goal_id: 'gol_b',
      base_rev: 0,
      message_md: 'approved C9 write',
      changes: [{ path: 'docs/b.md', op: 'write', content: 'hello b' }],
    })) as { ok: boolean; head_rev?: number };
    expect(approvedCommit).toMatchObject({ ok: true, head_rev: 1 });
    expect(
      readGoalWorkspaceFile(db, dir, { goalId: 'gol_b', path: 'docs/b.md' }).data.toString(),
    ).toBe('hello b');

    // A multi-file or delete commit from the bound worker to a non-bound Goal is rejected even
    // before authorization, preserving the single-write exact-target invariant.
    const multi = (await (resumedTools['commit_goal_changes']!.execute as Exec)({
      goal_id: 'gol_b',
      base_rev: 1,
      changes: [
        { path: 'docs/b.md', op: 'write', content: 'x' },
        { path: 'docs/c.md', op: 'write', content: 'y' },
      ],
    })) as { ok: boolean; error?: string };
    expect(multi.ok).toBe(false);
    expect(multi.error).toContain('exactly one write');
  });

  it('commits exact remembered Goal grants with CAS conflicts and rejects target drift', () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_b', 'goal', NULL, '目标 B', 'active', 'thread_main', ?, ?)`,
    ).run(NOW, NOW);
    withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId: 'gol_b', nowIso: NOW }));
    insertDevice(db);
    insertRun(db, { id: 'run_g', threadId: 'thread_main' });
    const gate = new ApprovalGate(db);
    const store = new PreapprovalStore(db);
    const authorizer = new ActionAuthorizer({ approvalGate: gate, preapprovalStore: store });

    const created = store.createCapabilityGrant({
      connector: 'sandbox',
      destination: 'goal:gol_b:docs/b.md',
      use_case: 'worker_shell_exec',
      actorDeviceId: 'dev_reg',
      nowMs: Date.parse(NOW),
    });
    expect(created.reversibleWriteTarget).toMatchObject({
      goal_id: 'gol_b',
      relative_path: 'docs/b.md',
    });
    const authorized = authorizeGoalReversibleWrite({
      db,
      authorizer,
      goalId: 'gol_b',
      relativePath: 'docs/b.md',
      useCase: 'worker_shell_exec',
      runId: 'run_g',
      actor: 'worker:builtin',
    });
    expect(authorized.source.mode).toBe('capability_grant');

    const first = commitGoalReversibleWrite({
      db,
      dataDir: dir,
      authorized,
      baseRev: 0,
      content: 'v1',
      runId: 'run_g',
      actor: 'worker:builtin',
    });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.head_rev).toBe(1);

    // Stale base returns a structured conflict diff and performs no write.
    const stale = commitGoalReversibleWrite({
      db,
      dataDir: dir,
      authorized,
      baseRev: 0,
      content: 'stale overwrite',
      runId: 'run_g',
      actor: 'worker:builtin',
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.code).toBe('goal_commit_conflict');
      expect(stale.diff.non_empty).toBe(true);
    }
    expect(
      readGoalWorkspaceFile(db, dir, { goalId: 'gol_b', path: 'docs/b.md' }).data.toString(),
    ).toBe('v1');
    expect(getGoalWorkspaceSnapshot(db, 'gol_b').head_rev).toBe(1);

    const next = commitGoalReversibleWrite({
      db,
      dataDir: dir,
      authorized,
      baseRev: 1,
      content: 'v2',
      runId: 'run_g',
      actor: 'worker:builtin',
    });
    expect(next.ok).toBe(true);
    if (next.ok) expect(next.head_rev).toBe(2);

    // Non-existent base revision fails closed before touching CAS.
    expect(() =>
      commitGoalReversibleWrite({
        db,
        dataDir: dir,
        authorized,
        baseRev: 99,
        content: 'bad base',
        runId: 'run_g',
      }),
    ).toThrowError(/does not exist for CAS validation/i);

    // Exact-source mismatch is rejected even if an authorizer returns a mismatched binding.
    const mismatchedAuthorizer = {
      authorize: () => ({
        mode: 'capability_grant' as const,
        grant: created.grant,
        reversible_write_target: {
          connector: 'sandbox',
          destination: 'goal:gol_b:docs/other.md',
          use_case: 'worker_shell_exec',
          goal_id: 'gol_b',
          relative_path: 'docs/other.md',
        },
      }),
    } as unknown as ActionAuthorizer;
    expect(() =>
      authorizeGoalReversibleWrite({
        db,
        authorizer: mismatchedAuthorizer,
        goalId: 'gol_b',
        relativePath: 'docs/b.md',
        useCase: 'worker_shell_exec',
        runId: 'run_g',
      }),
    ).toThrowError(/does not match the exact Goal target/i);

    // Goal closing before commit is caught at the CAS boundary (re-resolve).
    const activeAuth = authorizeGoalReversibleWrite({
      db,
      authorizer,
      goalId: 'gol_b',
      relativePath: 'docs/b.md',
      useCase: 'worker_shell_exec',
      runId: 'run_g',
      actor: 'worker:builtin',
    });
    db.prepare("UPDATE goals SET status = 'done' WHERE id = 'gol_b'").run();
    expect(() =>
      commitGoalReversibleWrite({
        db,
        dataDir: dir,
        authorized: activeAuth,
        baseRev: 2,
        content: 'after close',
        runId: 'run_g',
      }),
    ).toThrowError(/not an active, canonical Goal workspace path/i);
    expect(getGoalWorkspaceSnapshot(db, 'gol_b').head_rev).toBe(2);
  });

  it('surfaces auto-commit conflicts and protected-write failures as user-visible attention', () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_auto', 'goal', NULL, '自动提交目标', 'active', 'thread_main', ?, ?)`,
    ).run(NOW, NOW);
    const attentionGate = new AttentionGate(db);
    const putArtifact = (runId: string, rel: string, content: string) => {
      const abs = join(dir, 'tasks', runId, rel);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, content);
      return [{ path: rel }];
    };
    const aArtifacts = putArtifact('run_A', 'notes/a.md', 'alpha');
    const a = commitGoalRunArtifacts({
      db,
      dataDir: dir,
      goalId: 'gol_auto',
      baseRev: 0,
      runId: 'run_A',
      artifacts: aArtifacts,
      summary: 'A',
      attentionGate,
    });
    expect(a.attempted).toBe(true);
    expect(a.result?.ok).toBe(true);
    expect(a.conflict_attention_id).toBeUndefined();
    expect(getGoalWorkspaceSnapshot(db, 'gol_auto').head_rev).toBe(1);

    const bArtifacts = putArtifact('run_B', 'docs/b.md', 'beta');
    const b = commitGoalRunArtifacts({
      db,
      dataDir: dir,
      goalId: 'gol_auto',
      baseRev: 0,
      runId: 'run_B',
      artifacts: bArtifacts,
      summary: 'B',
      attentionGate,
    });
    expect(b.attempted).toBe(true);
    expect(b.result?.ok).toBe(false);
    expect(b.conflict_attention_id).toMatch(/^att_/);
    const conflictAttention = db
      .prepare(
        'SELECT kind, ref_id, title, surface_target, dedupe_key, resolved_at FROM attention_queue WHERE id = ?',
      )
      .get(b.conflict_attention_id!) as {
      kind: string;
      ref_id: string;
      title: string;
      surface_target: string;
      dedupe_key: string;
      resolved_at: string | null;
    };
    expect(conflictAttention).toMatchObject({
      kind: 'run_alert',
      ref_id: 'run_B',
      surface_target: 'capsule',
      dedupe_key: 'goal_commit_conflict:gol_auto:run_B',
      resolved_at: null,
    });
    expect(conflictAttention.title).toContain('冲突');
    expect(getGoalWorkspaceSnapshot(db, 'gol_auto').head_rev).toBe(1);
    expect(() =>
      readGoalWorkspaceFile(db, dir, { goalId: 'gol_auto', path: 'docs/b.md' }),
    ).toThrowError(/not found/i);

    // Retry on a fresh base succeeds without raising another conflict attention.
    const retried = commitGoalRunArtifacts({
      db,
      dataDir: dir,
      goalId: 'gol_auto',
      baseRev: 1,
      runId: 'run_B',
      artifacts: bArtifacts,
      summary: 'B',
      attentionGate,
    });
    expect(retried.result?.ok).toBe(true);
    expect(getGoalWorkspaceSnapshot(db, 'gol_auto').head_rev).toBe(2);

    // A protected/read-only goal failure also surfaces attention and never throws out of the hook.
    const cArtifacts = putArtifact('run_C', 'docs/c.md', 'gamma');
    db.prepare("UPDATE goals SET status = 'done' WHERE id = 'gol_auto'").run();
    const c = commitGoalRunArtifacts({
      db,
      dataDir: dir,
      goalId: 'gol_auto',
      baseRev: 2,
      runId: 'run_C',
      artifacts: cArtifacts,
      summary: 'C',
      attentionGate,
    });
    expect(c.attempted).toBe(true);
    expect(c.result).toBeNull();
    expect(c.error_code).toBe('ERR_CONFLICT');
    expect(c.conflict_attention_id).toMatch(/^att_/);
    const errorAttention = db
      .prepare('SELECT title, dedupe_key, surface_target FROM attention_queue WHERE id = ?')
      .get(c.conflict_attention_id!) as {
      title: string;
      dedupe_key: string;
      surface_target: string;
    };
    expect(errorAttention).toMatchObject({
      dedupe_key: 'goal_commit_error:gol_auto:run_C',
      surface_target: 'capsule',
    });
    expect(errorAttention.title).toContain('没有自动保存');
    expect(getGoalWorkspaceSnapshot(db, 'gol_auto').head_rev).toBe(2);

    // A raw filesystem failure (non-AiloraError) must also become attention and never throw.
    db.prepare("UPDATE goals SET status = 'active' WHERE id = 'gol_auto'").run();
    const dArtifacts = putArtifact('run_E', 'docs/d.md', 'delta');
    const dSha = createHash('sha256').update('delta').digest('hex');
    mkdirSync(join(dir, 'data', 'goals', 'gol_auto', 'blobs', dSha), { recursive: true });
    const d = commitGoalRunArtifacts({
      db,
      dataDir: dir,
      goalId: 'gol_auto',
      baseRev: 2,
      runId: 'run_E',
      artifacts: dArtifacts,
      summary: 'D',
      attentionGate,
    });
    expect(d.attempted).toBe(true);
    expect(d.result).toBeNull();
    expect(d.error_code).toBe('ERR_INTERNAL');
    expect(d.conflict_attention_id).toMatch(/^att_/);
    expect(
      db
        .prepare('SELECT dedupe_key, title FROM attention_queue WHERE id = ?')
        .get(d.conflict_attention_id!),
    ).toMatchObject({
      dedupe_key: 'goal_commit_error:gol_auto:run_E',
      title: expect.stringContaining('没有自动保存'),
    });
    expect(getGoalWorkspaceSnapshot(db, 'gol_auto').head_rev).toBe(2);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM goal_workspace_revisions WHERE goal_id = ?')
          .get('gol_auto') as { cnt: number }
      ).cnt,
    ).toBe(2);

    // No artifacts means the hook is a no-op.
    expect(
      commitGoalRunArtifacts({
        db,
        dataDir: dir,
        goalId: 'gol_auto',
        baseRev: 2,
        runId: 'run_D',
        artifacts: [],
        summary: null,
        attentionGate,
      }).attempted,
    ).toBe(false);
  });

  it('validates declared action schemas and forces ask mode for confirmation/approval actions', () => {
    expect(
      AppDeclaredActionsSchema.safeParse([
        {
          id: 'dup',
          label: '一',
          kind: 'task',
          trigger: 'click',
          required_approval_class: 'none',
        },
        {
          id: 'dup',
          label: '二',
          kind: 'task',
          trigger: 'click',
          required_approval_class: 'none',
        },
      ]).success,
    ).toBe(false);
    for (const approvalClass of ['confirm', 'approval_required'] as const) {
      expect(
        AppDeclaredActionsSchema.safeParse([
          {
            id: 'ask_only',
            label: '需要确认',
            kind: 'task',
            trigger: 'schedule',
            required_approval_class: approvalClass,
            routine: { cron_expr: '0 9 * * *', intent: '整理', permission_mode: 'auto' },
          },
        ]).success,
      ).toBe(false);
    }
    expect(
      AppDeclaredActionsSchema.safeParse([
        {
          id: 'auto_ok',
          label: '自动',
          kind: 'task',
          trigger: 'schedule',
          required_approval_class: 'none',
          routine: { cron_expr: '0 9 * * *', intent: '整理', permission_mode: 'auto' },
        },
      ]).success,
    ).toBe(true);

    const { db } = makeDb();
    db.prepare(
      `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
       ) VALUES ('brd_mode', 'mode-app', '模式应用', 'check', 'html_app', 1, 0, '{}', ?, ?)`,
    ).run(NOW, NOW);
    const forcedAsk = {
      id: 'sched_ask',
      label: '定时确认',
      kind: 'task',
      trigger: 'schedule',
      required_approval_class: 'confirm',
      routine: {
        cron_expr: '0 9 * * *',
        intent: '定时确认任务',
        permission_mode: 'auto',
        max_cost_usd: 0.2,
      },
    } as unknown as AppDeclaredAction;
    const autoAction = {
      id: 'sched_auto',
      label: '定时自动',
      kind: 'task',
      trigger: 'schedule',
      required_approval_class: 'none',
      routine: {
        cron_expr: '0 10 * * *',
        intent: '定时自动任务',
        permission_mode: 'auto',
        max_cost_usd: 0.2,
      },
    } as AppDeclaredAction;
    syncBoardActionRoutines(db, {
      boardId: 'brd_mode',
      boardTitle: '模式应用',
      actions: [forcedAsk, autoAction],
      nowMs: Date.parse(NOW),
    });
    const routineConfig = (actionId: string): Record<string, unknown> => {
      const row = db
        .prepare(
          `SELECT config_json FROM routines
           WHERE json_valid(config_json) = 1
             AND json_extract(config_json, '$.board_id') = 'brd_mode'
             AND json_extract(config_json, '$.app_action_id') = ?`,
        )
        .get(actionId) as { config_json: string };
      return JSON.parse(row.config_json) as Record<string, unknown>;
    };
    expect(routineConfig('sched_ask')['permission_mode']).toBe('ask');
    expect(routineConfig('sched_auto')['permission_mode']).toBe('auto');
  });

  it('preserves existing board config/actions/overflow state on republish and omits state for new boards', () => {
    const { dir, db } = makeDb();
    const actions = [
      {
        id: 'nightly',
        label: '夜间整理',
        kind: 'task',
        trigger: 'schedule',
        required_approval_class: 'none',
        routine: {
          cron_expr: '0 2 * * *',
          intent: '夜间整理',
          permission_mode: 'auto',
          max_cost_usd: 0.3,
        },
      },
    ];
    const legacyConfig =
      '{"html":"<p>old</p>","state":{"big":9.0e+999,"counter":2},' +
      '"custom_field":{"keep":true},"actions":' +
      JSON.stringify(actions) +
      '}';
    insertRun(db, { id: 'run_pub', threadId: 'thread_main' });
    insertRun(db, { id: 'run_fresh', threadId: 'thread_main' });
    db.prepare(
      `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
       ) VALUES ('brd_pub', 'pub-app', '保留应用', 'layout-grid', 'html_app', 1, 0, ?, ?, ?)`,
    ).run(legacyConfig, NOW, NOW);
    const bridge = createSqliteFallbackDeskBridge(db, dir, () => undefined);
    const published = bridge.publishBoard({
      runId: 'run_pub',
      boardId: 'brd_pub',
      title: '保留应用',
      summary: '新版摘要',
      html: '<p>new</p>',
    });
    expect(published.boardId).toBe('brd_pub');
    const row = db
      .prepare('SELECT config_json, entry_library_item_id FROM boards WHERE id = ?')
      .get('brd_pub') as { config_json: string; entry_library_item_id: string | null };
    expect(row.entry_library_item_id).toBe(published.libraryItemId);
    expect(row.config_json).toContain('"big":9.0e+999');
    expect(row.config_json).toContain('"custom_field":{"keep":true}');
    expect(row.config_json).toContain('"html":"<p>new</p>"');
    expect(row.config_json).toContain('"summary":"新版摘要"');
    const parsed = parseJsonPreservingOverflow(row.config_json);
    expect(parsed.ok).toBe(true);
    const cfg = parsed.value as Record<string, unknown>;
    expect(cfg['state']).toBeDefined();
    expect(stringifyJsonPreservingOverflow(cfg['state'])).toBe('{"big":9.0e+999,"counter":2}');
    expect(cfg['actions']).toEqual(actions);
    // Actions in the merged config keep their synchronized routine.
    const routine = db
      .prepare(
        `SELECT id FROM routines
         WHERE json_valid(config_json) = 1
           AND json_extract(config_json, '$.board_id') = 'brd_pub'
           AND json_extract(config_json, '$.app_action_id') = 'nightly'`,
      )
      .get() as { id: string } | undefined;
    expect(routine).toBeTruthy();

    // A brand-new board starts clean without writing an empty legacy-state archive.
    const fresh = bridge.publishBoard({
      runId: 'run_fresh',
      deliverableKey: 'fresh',
      title: '全新应用',
      summary: '干净开始',
      html: '<p>fresh</p>',
    });
    const freshRow = db
      .prepare('SELECT config_json FROM boards WHERE id = ?')
      .get(fresh.boardId) as { config_json: string };
    const freshCfg = JSON.parse(freshRow.config_json) as Record<string, unknown>;
    expect(freshCfg).not.toHaveProperty('state');
    expect(freshCfg).toMatchObject({
      html: '<p>fresh</p>',
      summary: '干净开始',
      app_mode: 'interactive',
    });
  });

  it('cleans pending approvals/cards/attention/checkpoints and idempotency keys on permanent deletion', () => {
    const seedSideRows = (
      db: ReturnType<typeof openAiloraDatabase>,
      gate: ApprovalGate,
      input: {
        runId: string;
        threadId: string;
        mainThreadCardId: string;
        wsCardId: string;
        checkpointId: string;
      },
    ) => {
      const approval = gate.createPendingApproval({
        runId: input.runId,
        cardMessageId: `msg_card_${input.runId}`,
        connector: 'sandbox',
        destination: `tasks/${input.runId}`,
        useCase: 'worker_shell_exec',
        impactSummary: '等待写入确认',
        riskTier: 'medium',
        scope: 'once',
        nowMs: Date.parse(NOW),
      });
      db.prepare(
        `INSERT INTO interaction_cards (
           id, thread_id, message_id, run_id, approval_id, card_kind, title,
           questions_json, status, blocks_presence, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'approval', '等待确认', '[]', 'pending', 0, ?, ?),
                  (?, 'thread_main', ?, ?, ?, 'approval', '主线程等待确认', '[]', 'pending', 0, ?, ?)`,
      ).run(
        input.wsCardId,
        input.threadId,
        `msg_ws_${input.runId}`,
        input.runId,
        approval.id,
        NOW,
        NOW,
        input.mainThreadCardId,
        `msg_main_${input.runId}`,
        input.runId,
        approval.id,
        NOW,
        NOW,
      );
      const attentionGate = new AttentionGate(db);
      const runAttention = attentionGate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: input.runId,
        title: '运行需要处理',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: `side_run_${input.runId}`,
        nowIso: NOW,
      });
      const approvalAttention = attentionGate.evaluateAndEnqueue({
        kind: 'approval',
        refId: approval.id,
        title: '待确认动作',
        urgency: 0.9,
        actionability: 0.9,
        requiresExplicitApproval: true,
        dedupeKey: `side_approval_${approval.id}`,
        nowIso: NOW,
      });
      db.prepare(
        `INSERT INTO human_checkpoints (
           id, run_id, thread_id, card_message_id, kind, title, prompt, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'plan', '检查点', '请确认', 'pending', ?, ?)`,
      ).run(input.checkpointId, input.runId, 'thread_main', `msg_cp_${input.runId}`, NOW, NOW);
      return {
        approvalId: approval.id,
        runAttentionId: runAttention.id,
        approvalAttentionId: approvalAttention.id,
      };
    };
    const assertCleaned = (
      db: ReturnType<typeof openAiloraDatabase>,
      input: {
        approvalId: string;
        runAttentionId: string;
        approvalAttentionId: string;
        mainThreadCardId: string;
        wsCardId: string;
        checkpointId: string;
        nowIso: string;
      },
    ) => {
      expect(
        db.prepare('SELECT status, decided_at FROM approvals WHERE id = ?').get(input.approvalId),
      ).toEqual({ status: 'expired', decided_at: input.nowIso });
      // Cards hosted by the removed workspace thread are cascade-deleted on thread removal.
      expect(
        db.prepare('SELECT status FROM interaction_cards WHERE id = ?').get(input.wsCardId),
      ).toBeUndefined();
      expect(
        db
          .prepare('SELECT status, resolved_at FROM interaction_cards WHERE id = ?')
          .get(input.mainThreadCardId),
      ).toEqual({ status: 'dismissed', resolved_at: input.nowIso });
      for (const attentionId of [input.runAttentionId, input.approvalAttentionId]) {
        expect(
          db
            .prepare('SELECT resolved_at, suppressed_reason FROM attention_queue WHERE id = ?')
            .get(attentionId),
        ).toEqual({ resolved_at: input.nowIso, suppressed_reason: 'workspace_deleted' });
      }
      expect(
        db
          .prepare('SELECT status, updated_at FROM human_checkpoints WHERE id = ?')
          .get(input.checkpointId),
      ).toEqual({ status: 'cancelled', updated_at: input.nowIso });
    };

    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_del', 'goal', NULL, '待删目标', 'active', 'thread_main', ?, ?),
              ('gol_other', 'goal', NULL, '保留目标', 'active', 'thread_main', ?, ?)`,
    ).run(NOW, NOW, NOW, NOW);
    const gate = new ApprovalGate(db);
    const ws = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_del', nowIso: NOW }),
    ).workspace_thread_id!;
    insertRun(db, {
      id: 'run_del',
      threadId: ws,
      status: 'completed',
      goalId: 'gol_del',
    });
    const sideIds = {
      runId: 'run_del',
      threadId: ws,
      mainThreadCardId: 'card_main_del',
      wsCardId: 'card_ws_del',
      checkpointId: 'chk_del',
    };
    const side = seedSideRows(db, gate, sideIds);
    db.prepare(
      'INSERT INTO system_meta (key, value, updated_at) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)',
    ).run(
      'goal_ws_idem:gol_del:abc',
      '1',
      NOW,
      'goal_ws_idem:gol_other:abc',
      '1',
      NOW,
      'unrelated_meta',
      'keep',
      NOW,
    );
    const deletedGoal = deleteGoalTree(db, {
      goalId: 'gol_del',
      dataDir: dir,
      nowIso: NOW,
    });
    expect(deletedGoal.goalIds).toEqual(['gol_del']);
    assertCleaned(db, {
      ...side,
      mainThreadCardId: sideIds.mainThreadCardId,
      wsCardId: sideIds.wsCardId,
      checkpointId: sideIds.checkpointId,
      nowIso: NOW,
    });
    expect(
      db.prepare("SELECT key FROM system_meta WHERE key LIKE 'goal_ws_idem:%' ORDER BY key").all(),
    ).toEqual([{ key: 'goal_ws_idem:gol_other:abc' }]);
    expect(db.prepare("SELECT value FROM system_meta WHERE key = 'unrelated_meta'").get()).toEqual({
      value: 'keep',
    });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

    const boardCase = makeDb();
    boardCase.db
      .prepare(
        `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
       ) VALUES ('brd_del', 'del-app', '待删应用', 'check', 'html_app', 1, 0, '{}', ?, ?)`,
      )
      .run(NOW, NOW);
    const boardGate = new ApprovalGate(boardCase.db);
    const boardWs = ensureWorkspaceThread(boardCase.db, {
      ownerKind: 'board',
      ownerId: 'brd_del',
      nowIso: NOW,
    }).threadId;
    insertRun(boardCase.db, { id: 'run_bdel', threadId: boardWs, status: 'completed' });
    const boardSideIds = {
      runId: 'run_bdel',
      threadId: boardWs,
      mainThreadCardId: 'card_main_bdel',
      wsCardId: 'card_ws_bdel',
      checkpointId: 'chk_bdel',
    };
    const boardSide = seedSideRows(boardCase.db, boardGate, boardSideIds);
    let boardDeleted: ReturnType<typeof deleteBoardWorkspaceResources> | undefined;
    withImmediateTx(boardCase.db, () => {
      boardDeleted = deleteBoardWorkspaceResources(boardCase.db, {
        boardId: 'brd_del',
        dataDir: boardCase.dir,
        nowIso: NOW,
      });
    });
    expect(boardDeleted?.workspaceThreadId).toBe(boardWs);
    assertCleaned(boardCase.db, {
      ...boardSide,
      mainThreadCardId: boardSideIds.mainThreadCardId,
      wsCardId: boardSideIds.wsCardId,
      checkpointId: boardSideIds.checkpointId,
      nowIso: NOW,
    });
    expect(
      boardCase.db.prepare('SELECT COUNT(*) AS cnt FROM threads WHERE id = ?').get(boardWs),
    ).toEqual({ cnt: 0 });
    expect(boardCase.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(() =>
      deleteBoardWorkspaceResources(boardCase.db, {
        boardId: '../../workspaces',
        dataDir: boardCase.dir,
        nowIso: NOW,
      }),
    ).toThrowError(/Invalid workspace owner id/);
    expect(() => writeCasBlob(boardCase.dir, '.', 'escape')).toThrowError(/escapes the data root/);
    expect(() => writeCasBlob(boardCase.dir, 'data/..', 'escape')).toThrowError(
      /escapes the data root/,
    );
  });

  it('persists the Goal base revision and materializes the Goal workspace when RunWorker starts a bound run', async () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_bind', 'goal', NULL, '绑定目标', 'active', 'thread_main', ?, ?)`,
    ).run(NOW, NOW);
    withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId: 'gol_bind', nowIso: NOW }));
    const committed = commitGoalChanges(db, dir, {
      goalId: 'gol_bind',
      baseRev: 0,
      changes: [{ path: 'docs/a.md', content: 'goal v1' }],
      nowIso: NOW,
    });
    expect(committed.ok).toBe(true);

    let adapterCalls = 0;
    let seenMetadata: Record<string, unknown> | undefined;
    let materialized: string | undefined;
    const adapter: WorkerAdapter = {
      kind: 'builtin',
      label: 'Goal Binding Worker',
      isAvailable: () => true,
      execute: async (spec, ctx) => {
        adapterCalls += 1;
        seenMetadata = spec.metadata;
        const snapshotPath = join(dir, 'tasks', spec.runId, 'goal-workspace', 'docs', 'a.md');
        materialized = existsSync(snapshotPath) ? readFileSync(snapshotPath, 'utf8') : 'MISSING';
        const bytes = Buffer.from('# 完成\n\n已更新目标文件。\n', 'utf8');
        const pub = ctx.deskBridge?.publishLibraryItem({
          runId: spec.runId,
          title: '完成.md',
          artifactKind: 'markdown',
          mimeType: 'text/markdown',
          bytes,
          tags: ['worker_deliverable'],
          sourcePath: '完成.md',
        });
        ctx.deskBridge?.flushEvents();
        return {
          status: 'completed',
          summary: 'ok',
          artifacts: pub
            ? [
                {
                  path: pub.storagePath,
                  title: '完成.md',
                  artifactKind: 'markdown',
                  mimeType: 'text/markdown',
                  bytes: bytes.byteLength,
                  libraryItemId: pub.libraryItemId,
                },
              ]
            : [],
          acceptancePassed: true,
        };
      },
    };
    const registry = new WorkerRegistry();
    registry.register(adapter);
    const gateway = {
      isTierReady: () => true,
      generateText: async () => ({ text: '' }),
    } as unknown as ModelGateway;
    const store = new RunStore(db);
    const worker = new RunWorker(db, store, gateway, undefined, {
      dataDir: dir,
      workerRegistry: registry,
      onPresentation: async (request) => ({
        deliverToChat: true,
        action: request.runtimeAction,
        safeSummaryKey: request.runtimeSafeSummaryKey,
        includeDeliverables: false,
        presentationText: '已完成。',
      }),
    });
    const run = store.spawnRun({
      schema_version: '1.0',
      idempotency_key: 'goal_bind_run',
      trace_id: 'tr_goal_bind_run',
      thread_id: 'thread_main',
      session_key: 'ailora:web:thread_main',
      title: '绑定目标工作区',
      intent: '更新目标文件',
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: { max_rounds: 8, max_cost_usd: 1, timeout_ms: 120_000, durability: 'async' },
      input_refs: [],
      agent_role: 'worker',
      verification_brief: {
        deliverable_count: 1,
        artifact_kind: 'markdown_document',
        artifact_kinds: ['markdown_document'],
      },
    }).run;
    db.prepare('UPDATE runs SET goal_id = ? WHERE id = ?').run('gol_bind', run.id);

    await worker.drainQueuedRuns(3);
    expect(adapterCalls).toBe(1);
    expect(seenMetadata).toMatchObject({
      goal_id: 'gol_bind',
      goal_base_rev: 1,
      goal_workspace_snapshot_dir: `tasks/${run.id}/goal-workspace`,
    });
    expect(materialized).toBe('goal v1');
    const stored = db
      .prepare('SELECT goal_base_rev, status FROM runs WHERE id = ?')
      .get(run.id) as { goal_base_rev: number | null; status: string };
    expect(stored.goal_base_rev).toBe(1);
    expect(stored.status).toBe('completed');
  });

  it('applies the shared Goal byte limits and disk headroom guard on commits', () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_lim', 'goal', NULL, '限额目标', 'active', 'thread_main', ?, ?)`,
    ).run(NOW, NOW);
    const capture = (fn: () => unknown): AiloraError => {
      try {
        fn();
      } catch (err) {
        expect(err).toBeInstanceOf(AiloraError);
        return err as AiloraError;
      }
      throw new Error('expected AiloraError');
    };
    const fileTooLarge = capture(() =>
      commitGoalChanges(db, dir, {
        goalId: 'gol_lim',
        baseRev: 0,
        changes: [{ path: 'docs/a.md', content: '12345678901' }],
        maxFileBytes: 10,
        nowIso: NOW,
      }),
    );
    expect(fileTooLarge.code).toBe('ERR_VALIDATION');
    expect(fileTooLarge.details).toMatchObject({
      reason: 'goal_workspace_file_too_large',
      path: 'docs/a.md',
      bytes: 11,
      max_file_bytes: 10,
    });
    const commitTooLarge = capture(() =>
      commitGoalChanges(db, dir, {
        goalId: 'gol_lim',
        baseRev: 0,
        changes: [
          { path: 'docs/a.md', content: '12345678' },
          { path: 'docs/b.md', content: '12345678' },
        ],
        maxCommitBytes: 15,
        nowIso: NOW,
      }),
    );
    expect(commitTooLarge.code).toBe('ERR_VALIDATION');
    expect(commitTooLarge.details).toMatchObject({
      reason: 'goal_workspace_commit_too_large',
      bytes: 16,
      max_commit_bytes: 15,
    });
    expect(getGoalWorkspaceSnapshot(db, 'gol_lim').head_rev).toBe(0);

    // 85% disk warns once and still commits; 95% pauses writes with a single notice.
    const warned = commitGoalChanges(db, dir, {
      goalId: 'gol_lim',
      baseRev: 0,
      changes: [{ path: 'docs/a.md', content: 'ok' }],
      diskUsedRatioFn: () => 0.85,
      nowIso: NOW,
    });
    expect(warned.ok).toBe(true);
    const mainMessages = () =>
      db
        .prepare("SELECT content_json FROM messages WHERE thread_id = 'thread_main' ORDER BY rowid")
        .all() as Array<{ content_json: string }>;
    expect(mainMessages().some((row) => row.content_json.includes('预警'))).toBe(true);
    for (let i = 0; i < 2; i += 1) {
      const crit = capture(() =>
        commitGoalChanges(db, dir, {
          goalId: 'gol_lim',
          baseRev: 1,
          changes: [{ path: 'docs/b.md', content: `blocked-${i}` }],
          diskUsedRatioFn: () => 0.95,
          nowIso: NOW,
        }),
      );
      expect(crit.code).toBe('ERR_CONFLICT');
      expect(crit.details).toMatchObject({ reason: 'disk_crit', disk_used_pct: 95 });
    }
    const afterCrit = mainMessages();
    expect(afterCrit.filter((row) => row.content_json.includes('暂停')).length).toBe(1);
    expect(
      db
        .prepare("SELECT value_json FROM app_kv WHERE owner_kind = 'goal' AND owner_id = 'gol_lim'")
        .all(),
    ).toEqual([]);
    expect(getGoalWorkspaceSnapshot(db, 'gol_lim').head_rev).toBe(1);
    expect(existsSync(join(dir, 'data', 'goals', 'gol_lim', 'blobs'))).toBe(true);
  });

  it('persists disk guard notices after an outer app_kv transaction rolls back', () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
       ) VALUES ('brd_guard', 'guard-app', '保护应用', 'check', 'html_app', 1, 0, '{}', ?, ?)`,
    ).run(NOW, NOW);
    const attempt = () =>
      withImmediateTx(db, () => {
        putAppKv(db, dir, {
          ownerKind: 'board',
          ownerId: 'brd_guard',
          key: 'blocked',
          value: { ok: true },
          diskUsedRatioFn: () => 0.96,
          updatedAt: NOW,
        });
      });
    expect(attempt).toThrowError(/disk usage/i);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_guard'",
        )
        .get(),
    ).toEqual({ cnt: 0 });
    const notices = () =>
      (
        db
          .prepare("SELECT content_json FROM messages WHERE thread_id = 'thread_main'")
          .all() as Array<{ content_json: string }>
      ).filter((row) => row.content_json.includes('暂停'));
    expect(notices()).toHaveLength(1);
    expect(
      db.prepare("SELECT value FROM system_meta WHERE key = 'workspace.notice.disk_crit_v1'").get(),
    ).toBeTruthy();
    // The persisted marker preserves the one-time guarantee for a retry after rollback.
    expect(attempt).toThrowError(/disk usage/i);
    expect(notices()).toHaveLength(1);
  });

  it('restores App lifecycle from trash tool, reminder decisions, and stale sync pauses', async () => {
    const { dir, db } = makeDb();
    const insertLibrary = (id: string, title: string) => {
      db.prepare(
        `INSERT INTO library_items (id, title, artifact_kind, mime_type, storage_path, content_hash, bytes, created_at)
         VALUES (?, ?, 'html_preview', 'text/html', ?, 'hash', 10, ?)`,
      ).run(id, title, `library/${id}.html`, NOW);
    };
    const actions = AppDeclaredActionsSchema.parse([
      {
        id: 'daily',
        label: '每日整理',
        kind: 'task',
        trigger: 'schedule',
        required_approval_class: 'none',
        routine: {
          cron_expr: '0 9 * * *',
          intent: '整理应用数据',
          title: '应用每日整理',
          permission_mode: 'auto',
          max_cost_usd: 0.2,
        },
      },
    ]);
    const insertApp = (boardId: string, libId: string, title: string) => {
      insertLibrary(libId, title);
      db.prepare(
        `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id,
           config_json, created_at, updated_at
         ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 1, 0, ?, ?, ?, ?)`,
      ).run(
        boardId,
        boardId,
        title,
        libId,
        JSON.stringify({ html: '<p>x</p>', actions }),
        NOW,
        NOW,
      );
      const ws = ensureWorkspaceThread(db, {
        ownerKind: 'board',
        ownerId: boardId,
        nowIso: NOW,
      }).threadId;
      syncBoardActionRoutines(db, {
        boardId,
        boardTitle: title,
        actions,
        nowMs: Date.parse(NOW),
      });
      return ws;
    };
    const routineState = (boardId: string) =>
      db
        .prepare(
          `SELECT enabled, paused_by, resume_enabled FROM routines
           WHERE json_valid(config_json) = 1
             AND json_extract(config_json, '$.board_id') = ?
             AND json_extract(config_json, '$.app_action_id') = 'daily'`,
        )
        .get(boardId) as {
        enabled: number;
        paused_by: string | null;
        resume_enabled: number | null;
      };
    const threadArchived = (threadId: string) =>
      (
        db.prepare('SELECT archived_at FROM threads WHERE id = ?').get(threadId) as {
          archived_at: string | null;
        }
      ).archived_at;
    const softDelete = (boardId: string, libId: string, ws: string) => {
      db.prepare('UPDATE boards SET deleted_at = ?, updated_at = ? WHERE id = ?').run(
        NOW,
        NOW,
        boardId,
      );
      db.prepare('UPDATE library_items SET deleted_at = ? WHERE id = ?').run(NOW, libId);
      archiveBoardLifecycle(db, { boardId, nowIso: NOW });
      expect(threadArchived(ws)).toBe(NOW);
      expect(routineState(boardId)).toEqual({
        enabled: 0,
        paused_by: 'goal_lifecycle',
        resume_enabled: 1,
      });
    };

    const wsA = insertApp('brd_restore_a', 'lib_restore_a', '应用 A');
    softDelete('brd_restore_a', 'lib_restore_a', wsA);
    const tools = createInteractionAgentTools({
      db,
      runStore: new RunStore(db),
      threadId: 'thread_main',
      traceId: 'tr_trash_reg',
      dataDir: dir,
      flushEvents: () => undefined,
    });
    type Exec = { execute?: (args: Record<string, unknown>, opts: unknown) => Promise<unknown> };
    const restoredBoard = (await (tools.manage_collection_trash as Exec).execute!(
      { action: 'restore', board_id: 'brd_restore_a' },
      {},
    )) as { ok: boolean; restored_kind: string };
    expect(restoredBoard).toMatchObject({ ok: true, restored_kind: 'app' });
    expect(db.prepare("SELECT deleted_at FROM boards WHERE id = 'brd_restore_a'").get()).toEqual({
      deleted_at: null,
    });
    expect(threadArchived(wsA)).toBeNull();
    expect(routineState('brd_restore_a')).toEqual({
      enabled: 1,
      paused_by: null,
      resume_enabled: null,
    });

    // Restoring a Collection item also restores its linked App lifecycle.
    const wsB = insertApp('brd_restore_b', 'lib_restore_b', '应用 B');
    softDelete('brd_restore_b', 'lib_restore_b', wsB);
    const restoredItem = (await (tools.manage_collection_trash as Exec).execute!(
      { action: 'restore', item_id: 'lib_restore_b' },
      {},
    )) as { ok: boolean; restored_kind: string };
    expect(restoredItem).toMatchObject({ ok: true, restored_kind: 'item' });
    expect(db.prepare("SELECT deleted_at FROM boards WHERE id = 'brd_restore_b'").get()).toEqual({
      deleted_at: null,
    });
    expect(threadArchived(wsB)).toBeNull();
    expect(routineState('brd_restore_b')).toEqual({
      enabled: 1,
      paused_by: null,
      resume_enabled: null,
    });

    // Reminder decisions restore both board and linked item targets through the same lifecycle.
    const wsC = insertApp('brd_restore_c', 'lib_restore_c', '应用 C');
    softDelete('brd_restore_c', 'lib_restore_c', wsC);
    expect(
      applyTrashReminderDecision({
        db,
        targetKind: 'board',
        targetId: 'brd_restore_c',
        action: 'restore',
        nowIso: '2026-12-20T12:30:00.000Z',
      }),
    ).toEqual({ ok: true, restored: true, muted: false });
    expect(db.prepare("SELECT deleted_at FROM boards WHERE id = 'brd_restore_c'").get()).toEqual({
      deleted_at: null,
    });
    expect(threadArchived(wsC)).toBeNull();
    expect(routineState('brd_restore_c')).toEqual({
      enabled: 1,
      paused_by: null,
      resume_enabled: null,
    });

    const wsD = insertApp('brd_restore_d', 'lib_restore_d', '应用 D');
    softDelete('brd_restore_d', 'lib_restore_d', wsD);
    expect(
      applyTrashReminderDecision({
        db,
        targetKind: 'item',
        targetId: 'lib_restore_d',
        action: 'restore',
        nowIso: '2026-12-20T12:31:00.000Z',
      }),
    ).toEqual({ ok: true, restored: true, muted: false });
    expect(db.prepare("SELECT deleted_at FROM boards WHERE id = 'brd_restore_d'").get()).toEqual({
      deleted_at: null,
    });
    expect(threadArchived(wsD)).toBeNull();
    expect(routineState('brd_restore_d')).toEqual({
      enabled: 1,
      paused_by: null,
      resume_enabled: null,
    });

    // Sync clears stale lifecycle pause state while the board is live.
    const wsE = insertApp('brd_restore_e', 'lib_restore_e', '应用 E');
    softDelete('brd_restore_e', 'lib_restore_e', wsE);
    db.prepare("UPDATE boards SET deleted_at = NULL WHERE id = 'brd_restore_e'").run();
    syncBoardActionRoutines(db, {
      boardId: 'brd_restore_e',
      boardTitle: '应用 E',
      actions,
      nowMs: Date.parse('2026-12-20T12:32:00.000Z'),
    });
    expect(routineState('brd_restore_e')).toEqual({
      enabled: 1,
      paused_by: null,
      resume_enabled: null,
    });
  });
});

describe('ADR-0072 fifth-review hardening', () => {
  it('rejects closed-Goal spill writes before touching CAS and counts rejected attempts toward the burst fuse', () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_closed', 'goal', NULL, '已结束目标', 'done', 'thread_main', ?, ?)`,
    ).run(NOW, NOW);
    const blobDir = join(dir, 'data', 'workspaces', 'goal', 'gol_closed', 'blobs');
    const big = (ch: string) => JSON.stringify({ payload: ch.repeat(140 * 1024) });
    const base = {
      ownerKind: 'goal' as const,
      ownerId: 'gol_closed',
      key: 'kv',
      nowMs: Date.parse(NOW),
      updatedAt: NOW,
      burstMaxBytes: 150 * 1024,
      burstWindowMs: 60_000,
      diskUsedRatioFn: () => 0.1,
    };
    expect(() => putAppKv(db, dir, { ...base, valueJson: big('a') })).toThrowError(/read-only/i);
    expect(existsSync(blobDir) ? readdirSync(blobDir) : []).toEqual([]);
    expect(() => putAppKv(db, dir, { ...base, valueJson: big('b') })).toThrowError(/burst fuse/i);
    expect(existsSync(blobDir) ? readdirSync(blobDir) : []).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM app_kv').get()).toEqual({ cnt: 0 });
  });

  it('cleans spill blobs on transaction failure and verifies pre-existing CAS paths', () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
       ) VALUES ('brd_fail', 'fail-app', '失败应用', 'check', 'html_app', 1, 0, '{}', ?, ?)`,
    ).run(NOW, NOW);
    const big = JSON.stringify({ payload: 'f'.repeat(140 * 1024) });
    db.exec(
      `CREATE TRIGGER fail_app_kv_insert BEFORE INSERT ON app_kv
       WHEN NEW.owner_id = 'brd_fail' AND NEW.key = 'bomb'
       BEGIN SELECT RAISE(ABORT, 'forced app_kv failure'); END;`,
    );
    expect(() =>
      putAppKv(db, dir, {
        ownerKind: 'board',
        ownerId: 'brd_fail',
        key: 'bomb',
        valueJson: big,
        nowMs: Date.parse(NOW),
        updatedAt: NOW,
        diskUsedRatioFn: () => 0.1,
      }),
    ).toThrowError(/forced app_kv failure/);
    const blobDir = join(dir, 'data', 'workspaces', 'board', 'brd_fail', 'blobs');
    expect(existsSync(blobDir) ? readdirSync(blobDir) : []).toEqual([]);
    db.exec('DROP TRIGGER fail_app_kv_insert');

    // A pre-existing corrupted CAS path must fail collision verification instead of being trusted.
    const sha = createHash('sha256').update(big, 'utf8').digest('hex');
    mkdirSync(blobDir, { recursive: true });
    writeFileSync(join(blobDir, sha), 'corrupted');
    expect(() =>
      putAppKv(db, dir, {
        ownerKind: 'board',
        ownerId: 'brd_fail',
        key: 'bomb',
        valueJson: big,
        nowMs: Date.parse(NOW) + 1,
        updatedAt: NOW,
        diskUsedRatioFn: () => 0.1,
      }),
    ).toThrowError(/collision/i);
    expect(
      db.prepare("SELECT COUNT(*) AS cnt FROM app_kv WHERE owner_id = 'brd_fail'").get(),
    ).toEqual({ cnt: 0 });
  });

  it('prevalidates replaceAppKvState keys and removes newly spilled blobs when the transaction rolls back', () => {
    const { dir, db } = makeDb();
    db.prepare(
      `INSERT INTO boards (
         id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
       ) VALUES ('brd_replace', 'replace-app', '替换应用', 'check', 'html_app', 1, 0, '{}', ?, ?)`,
    ).run(NOW, NOW);
    replaceAppKvState(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_replace',
      state: { seed: 1 },
      replace: true,
      nowIso: NOW,
      nowMs: Date.parse(NOW),
    });
    const big = JSON.stringify({ payload: 'r'.repeat(140 * 1024) });
    const blobDir = join(dir, 'data', 'workspaces', 'board', 'brd_replace', 'blobs');
    expect(() =>
      replaceAppKvState(db, dir, {
        ownerKind: 'board',
        ownerId: 'brd_replace',
        state: { big, 'bad\u0000key': 2 },
        replace: true,
        nowIso: NOW,
        nowMs: Date.parse(NOW),
      }),
    ).toThrowError(/key/i);
    expect(existsSync(blobDir) ? readdirSync(blobDir) : []).toEqual([]);
    expect(
      db.prepare("SELECT key FROM app_kv WHERE owner_id = 'brd_replace' ORDER BY key").all(),
    ).toEqual([{ key: 'seed' }]);

    db.exec(
      `CREATE TRIGGER fail_replace_second BEFORE INSERT ON app_kv
       WHEN NEW.owner_id = 'brd_replace' AND NEW.key = 'second'
       BEGIN SELECT RAISE(ABORT, 'forced replace failure'); END;`,
    );
    expect(() =>
      replaceAppKvState(db, dir, {
        ownerKind: 'board',
        ownerId: 'brd_replace',
        state: { big, second: 2 },
        replace: true,
        nowIso: NOW,
        nowMs: Date.parse(NOW) + 1,
      }),
    ).toThrowError(/forced replace failure/);
    expect(existsSync(blobDir) ? readdirSync(blobDir) : []).toEqual([]);
    expect(
      db.prepare("SELECT key FROM app_kv WHERE owner_id = 'brd_replace' ORDER BY key").all(),
    ).toEqual([{ key: 'seed' }]);
  });

  it('validates and preserves app_icon across worker publishBoard create/republish', () => {
    const { dir, db } = makeDb();
    insertRun(db, { id: 'run_icon_create', threadId: 'thread_main' });
    insertRun(db, { id: 'run_icon_update', threadId: 'thread_main' });
    const bridge = createSqliteFallbackDeskBridge(db, dir, () => undefined);
    const created = bridge.publishBoard({
      runId: 'run_icon_create',
      deliverableKey: 'icon-app',
      title: '图标应用',
      summary: '首次发布',
      html: '<p>icon</p>',
      appIcon: { glyph: 'book', tone: 'celadon', finish: 'paper' },
    });
    const row1 = db.prepare('SELECT config_json FROM boards WHERE id = ?').get(created.boardId) as {
      config_json: string;
    };
    expect(JSON.parse(row1.config_json).app_icon).toEqual({
      glyph: 'book',
      tone: 'celadon',
      finish: 'paper',
    });
    bridge.publishBoard({
      runId: 'run_icon_update',
      boardId: created.boardId,
      title: '图标应用',
      summary: '再次发布',
      html: '<p>icon v2</p>',
    });
    const row2 = db.prepare('SELECT config_json FROM boards WHERE id = ?').get(created.boardId) as {
      config_json: string;
    };
    expect(JSON.parse(row2.config_json).app_icon).toEqual({
      glyph: 'book',
      tone: 'celadon',
      finish: 'paper',
    });
    expect(() =>
      bridge.publishBoard({
        runId: 'run_icon_update',
        boardId: created.boardId,
        title: '图标应用',
        summary: '非法图标',
        html: '<p>bad</p>',
        appIcon: { glyph: 'invalid_glyph', tone: 'celadon', finish: 'paper' } as never,
      }),
    ).toThrow();
  });
});

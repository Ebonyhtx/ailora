import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AiloraError } from '@ailora/protocol';
import {
  commitGoalChanges,
  deleteAppKv,
  diffGoalWorkspace,
  ensureGoalWorkspace,
  getAppKv,
  getGoalWorkspaceSnapshot,
  goalBlobRelPath,
  hydrateBoardConfigJson,
  listAppKv,
  listGoalWorkspaceRevisions,
  makeAppKvSpillPointer,
  materializeGoalWorkspace,
  parseJsonPreservingOverflow,
  putAppKv,
  readGoalWorkspaceFile,
  rollbackGoalWorkspace,
  runWorkspaceMaintenance,
  stringifyJsonPreservingOverflow,
  validateGoalWorkspacePath,
  withImmediateTx,
} from '../db/index.js';
import { openAiloraDatabase, runMigrations } from '../db/index.js';

const NOW = '2026-12-20T08:00:00.000Z';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ailora-phase4-ws-'));
  const db = openAiloraDatabase({ dbPath: ':memory:' });
  runMigrations(db);
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare(
    `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
     VALUES ('gol_cas', 'goal', NULL, 'CAS 目标', 'active', 'thread_main', ?, ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO boards (
       id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
     ) VALUES ('brd_kv', 'kv-app', 'KV 应用', 'check', 'html_app', 1, 0, '{"html":"<p>x</p>"}', ?, ?)`,
  ).run(NOW, NOW);
  return { dir, db };
}

describe('ADR-0072 Goal workspace CAS', () => {
  it('does not create a lazy workspace thread or metadata when a commit conflicts', () => {
    const { dir, db } = setup();
    const conflict = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 1,
      changes: [{ path: 'docs/a.md', content: 'stale' }],
      nowIso: NOW,
    });
    expect(conflict).toMatchObject({
      ok: false,
      conflict: true,
      code: 'goal_commit_conflict',
      base_rev: 1,
      head_rev: 0,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS cnt FROM threads WHERE kind = 'workspace'").get(),
    ).toEqual({ cnt: 0 });
    expect(
      db.prepare("SELECT COUNT(*) AS cnt FROM goal_workspaces WHERE goal_id = 'gol_cas'").get(),
    ).toEqual({ cnt: 0 });
    expect(db.prepare("SELECT workspace_thread_id FROM goals WHERE id = 'gol_cas'").get()).toEqual({
      workspace_thread_id: null,
    });
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM goal_workspace_revisions').get()).toEqual({
      cnt: 0,
    });
    expect(existsSync(join(dir, 'data', 'goals', 'gol_cas'))).toBe(false);
  });

  it('hydrates every board user_data key beyond app_kv list page limits', () => {
    const { dir, db } = setup();
    const total = 5005;
    const insert = db.prepare(
      `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
       VALUES ('board', 'brd_kv', ?, ?, 'user_data', ?, 1, ?)`,
    );
    withImmediateTx(db, () => {
      for (let i = 0; i < total; i += 1) {
        const key = `k_${String(i).padStart(4, '0')}`;
        const valueJson = String(i);
        insert.run(key, valueJson, valueJson.length, NOW);
      }
    });
    const hydrated = hydrateBoardConfigJson(db, dir, {
      id: 'brd_kv',
      config_json: '{"html":"<p>x</p>"}',
    });
    const parsed = JSON.parse(hydrated) as { state: Record<string, number> };
    expect(Object.keys(parsed.state)).toHaveLength(total);
    expect(parsed.state['k_0000']).toBe(0);
    expect(parsed.state['k_5004']).toBe(5004);
  });

  it('lazily creates an exclusive workspace thread and commits/conflicts/rolls back atomically', () => {
    const { dir, db } = setup();
    const workspace = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_cas', nowIso: NOW }),
    );
    expect(workspace.head_rev).toBe(0);
    expect(workspace.workspace_thread_id).toMatch(/^thr_ws_/);
    expect(
      db.prepare('SELECT kind FROM threads WHERE id = ?').get(workspace.workspace_thread_id!),
    ).toEqual({ kind: 'workspace' });
    expect(ensureGoalWorkspace(db, { goalId: 'gol_cas', nowIso: NOW }).workspace_thread_id).toBe(
      workspace.workspace_thread_id,
    );

    const commit1 = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 0,
      messageMd: 'first',
      runId: 'run_a',
      idempotencyKey: 'idem-1',
      changes: [
        { path: 'notes/a.md', content: 'alpha' },
        { path: 'site/index.html', content: '<h1>v1</h1>' },
      ],
      nowIso: NOW,
    });
    expect(commit1.ok).toBe(true);
    if (!commit1.ok) return;
    expect(commit1.head_rev).toBe(1);
    expect(commit1.files.map((file) => file.path)).toEqual(['notes/a.md', 'site/index.html']);
    for (const file of commit1.files) {
      const rel = goalBlobRelPath('gol_cas', file.sha256);
      expect(rel).toBe(`data/goals/gol_cas/blobs/${file.sha256}`);
      expect(existsSync(join(dir, rel))).toBe(true);
    }
    expect(
      db.prepare('SELECT COUNT(*) AS cnt FROM goal_files WHERE goal_id = ?').get('gol_cas'),
    ).toEqual({ cnt: 2 });

    // Idempotent replay does not advance head or create a duplicate revision.
    const replay = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 0,
      idempotencyKey: 'idem-1',
      changes: [{ path: 'notes/a.md', content: 'ignored' }],
      nowIso: NOW,
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.idempotent_replay).toBe(true);
    expect(getGoalWorkspaceSnapshot(db, 'gol_cas').head_rev).toBe(1);

    // Two runs read rev 1: A commits rev 2, B's stale base gets a structured conflict + diff.
    const commitA = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 1,
      runId: 'run_a',
      changes: [
        { path: 'notes/a.md', content: 'alpha-v2' },
        { path: 'site/index.html', op: 'delete' },
        { path: 'site/extra.txt', content: 'extra' },
      ],
      nowIso: '2026-12-20T08:01:00.000Z',
    });
    expect(commitA.ok).toBe(true);
    const conflict = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 1,
      runId: 'run_b',
      changes: [{ path: 'notes/a.md', content: 'stale-overwrite' }],
      nowIso: '2026-12-20T08:02:00.000Z',
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.code).toBe('goal_commit_conflict');
    expect(conflict.conflict).toBe(true);
    expect(conflict.base_rev).toBe(1);
    expect(conflict.head_rev).toBe(2);
    expect(conflict.diff.non_empty).toBe(true);
    expect(conflict.diff.entries.map((entry) => entry.path)).toEqual([
      'notes/a.md',
      'site/extra.txt',
      'site/index.html',
    ]);
    expect(conflict.attempted_paths).toEqual(['notes/a.md']);
    expect(
      readGoalWorkspaceFile(db, dir, { goalId: 'gol_cas', path: 'notes/a.md' }).data.toString(),
    ).toBe('alpha-v2');
    expect(
      db
        .prepare("SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'goal.workspace.conflict'")
        .get(),
    ).toEqual({ cnt: 1 });

    // Retry on rev 2 succeeds.
    const retry = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 2,
      runId: 'run_b',
      changes: [{ path: 'notes/b.md', content: 'beta' }],
      nowIso: '2026-12-20T08:03:00.000Z',
    });
    expect(retry.ok).toBe(true);
    expect(getGoalWorkspaceSnapshot(db, 'gol_cas').head_rev).toBe(3);
    expect(listGoalWorkspaceRevisions(db, 'gol_cas').map((rev) => rev.rev)).toEqual([3, 2, 1]);
    expect(diffGoalWorkspace(db, 'gol_cas', 1, 3).non_empty).toBe(true);

    // Rollback moves head only; history and blobs remain readable at old revisions.
    const rolled = withImmediateTx(db, () =>
      rollbackGoalWorkspace(db, { goalId: 'gol_cas', rev: 1, nowIso: '2026-12-20T08:04:00.000Z' }),
    );
    expect(rolled.head_rev).toBe(1);
    expect(listGoalWorkspaceRevisions(db, 'gol_cas')).toHaveLength(3);
    expect(
      readGoalWorkspaceFile(db, dir, {
        goalId: 'gol_cas',
        path: 'site/index.html',
        rev: 1,
      }).data.toString(),
    ).toBe('<h1>v1</h1>');
    expect(
      readGoalWorkspaceFile(db, dir, {
        goalId: 'gol_cas',
        path: 'notes/a.md',
        rev: 2,
      }).data.toString(),
    ).toBe('alpha-v2');
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'goal.workspace.rolled_back'",
        )
        .get(),
    ).toEqual({ cnt: 1 });

    // Tampered blob fails SHA-256 verification and never yields bytes.
    const fileAt2 = listGoalWorkspaceRevisions(db, 'gol_cas')
      .find((rev) => rev.rev === 2)!
      .files.find((file) => file.path === 'notes/a.md')!;
    const blobAbs = join(dir, goalBlobRelPath('gol_cas', fileAt2.sha256));
    writeFileSync(blobAbs, 'tampered');
    expect(() =>
      readGoalWorkspaceFile(db, dir, { goalId: 'gol_cas', path: 'notes/a.md', rev: 2 }),
    ).toThrowError(/SHA-256/i);

    // Materialization writes the selected snapshot into the fresh run workspace.
    const materializeDir = join(dir, 'tasks', 'run_mat', 'goal-workspace');
    const materialized = materializeGoalWorkspace(db, dir, {
      goalId: 'gol_cas',
      rev: 1,
      destinationDir: materializeDir,
    });
    expect(materialized.files.map((file) => file.path)).toEqual(['notes/a.md', 'site/index.html']);
    expect(readFileSync(join(materializeDir, 'notes/a.md'), 'utf8')).toBe('alpha');
    expect(readFileSync(join(materializeDir, 'site/index.html'), 'utf8')).toBe('<h1>v1</h1>');
  });

  it('allocates fresh monotonic revisions after rollback and keeps parent links accurate', () => {
    const { dir, db } = setup();
    withImmediateTx(db, () => ensureGoalWorkspace(db, { goalId: 'gol_cas', nowIso: NOW }));
    const c1 = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 0,
      changes: [{ path: 'notes/a.md', content: 'v1' }],
      nowIso: NOW,
    });
    expect(c1.ok).toBe(true);
    const c2 = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 1,
      changes: [{ path: 'notes/a.md', content: 'v2' }],
      nowIso: NOW,
    });
    expect(c2.ok).toBe(true);
    const c3 = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 2,
      changes: [{ path: 'notes/a.md', content: 'v3' }],
      nowIso: NOW,
    });
    expect(c3.ok).toBe(true);

    // Roll back 3 -> 1, then commit from rev 1: new revision must be max(rev)+1 (4), not head+1.
    const rolled1 = withImmediateTx(db, () =>
      rollbackGoalWorkspace(db, { goalId: 'gol_cas', rev: 1, nowIso: NOW }),
    );
    expect(rolled1.head_rev).toBe(1);
    const c4 = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 1,
      changes: [{ path: 'notes/a.md', content: 'v4' }],
      nowIso: NOW,
    });
    expect(c4.ok).toBe(true);
    if (c4.ok) {
      expect(c4.head_rev).toBe(4);
      expect(c4.revision.rev).toBe(4);
      expect(c4.revision.parent_rev).toBe(1);
    }

    // Roll back to empty rev 0, then commit: new revision is 5 with parent_rev null.
    const rolled0 = withImmediateTx(db, () =>
      rollbackGoalWorkspace(db, { goalId: 'gol_cas', rev: 0, nowIso: NOW }),
    );
    expect(rolled0.head_rev).toBe(0);
    const staleBase = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 1,
      changes: [{ path: 'notes/a.md', content: 'stale' }],
      nowIso: NOW,
    });
    expect(staleBase.ok).toBe(false);
    const c5 = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 0,
      changes: [{ path: 'notes/a.md', content: 'v5' }],
      nowIso: NOW,
    });
    expect(c5.ok).toBe(true);
    if (c5.ok) {
      expect(c5.head_rev).toBe(5);
      expect(c5.revision.rev).toBe(5);
      expect(c5.revision.parent_rev).toBeNull();
    }
    expect(listGoalWorkspaceRevisions(db, 'gol_cas').map((rev) => rev.rev)).toEqual([
      5, 4, 3, 2, 1,
    ]);
    expect(
      readGoalWorkspaceFile(db, dir, {
        goalId: 'gol_cas',
        path: 'notes/a.md',
        rev: 1,
      }).data.toString(),
    ).toBe('v1');
  });

  it('refuses to materialize through destination or nested symlinks escaping the run workspace', () => {
    const { dir, db } = setup();
    const committed = commitGoalChanges(db, dir, {
      goalId: 'gol_cas',
      baseRev: 0,
      changes: [{ path: 'docs/a.md', content: 'secret' }],
      nowIso: NOW,
    });
    expect(committed.ok).toBe(true);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const outside = mkdtempSync(join(tmpdir(), 'ailora-phase4-outside-'));
    cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
    const outsideFile = join(outside, 'a.md');
    writeFileSync(outsideFile, 'untouched');

    // Destination root itself is a symlink/junction escaping dataDir.
    const rootLinkParent = join(dir, 'tasks', 'run_rootlink');
    mkdirSync(rootLinkParent, { recursive: true });
    const rootLink = join(rootLinkParent, 'goal-workspace');
    symlinkSync(outside, rootLink, linkType);
    expect(() =>
      materializeGoalWorkspace(db, dir, {
        goalId: 'gol_cas',
        rev: 1,
        destinationDir: rootLink,
      }),
    ).toThrowError(/symlink|escapes|safe directory/i);

    // Existing safe root, but the `docs` subdirectory is a junction to outside.
    const midRoot = join(dir, 'tasks', 'run_midlink', 'goal-workspace');
    mkdirSync(midRoot, { recursive: true });
    symlinkSync(outside, join(midRoot, 'docs'), linkType);
    expect(() =>
      materializeGoalWorkspace(db, dir, {
        goalId: 'gol_cas',
        rev: 1,
        destinationDir: midRoot,
      }),
    ).toThrowError(/symlink|safe/i);

    // Existing safe root + docs directory, but the leaf target is a junction to outside.
    const leafRoot = join(dir, 'tasks', 'run_leaf', 'goal-workspace');
    mkdirSync(join(leafRoot, 'docs'), { recursive: true });
    symlinkSync(outside, join(leafRoot, 'docs', 'a.md'), linkType);
    expect(() =>
      materializeGoalWorkspace(db, dir, {
        goalId: 'gol_cas',
        rev: 1,
        destinationDir: leafRoot,
      }),
    ).toThrowError(/symlink|safe/i);

    // Destination outside dataDir is rejected before any filesystem write.
    expect(() =>
      materializeGoalWorkspace(db, dir, {
        goalId: 'gol_cas',
        rev: 1,
        destinationDir: outside,
      }),
    ).toThrowError(/escapes/i);
    expect(readFileSync(outsideFile, 'utf8')).toBe('untouched');
    expect(existsSync(join(outside, 'docs', 'a.md'))).toBe(false);
  });

  it('creates or updates hidden Goal workspace threads as archived for non-active Goals', () => {
    const { db } = setup();
    db.prepare(
      `INSERT INTO goals (id, kind, parent_id, title, status, thread_id, created_at, updated_at)
       VALUES ('gol_done', 'goal', NULL, '已结束目标', 'done', 'thread_main', ?, ?)`,
    ).run(NOW, NOW);
    const doneWs = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_done', nowIso: NOW }),
    );
    expect(doneWs.workspace_thread_id).toMatch(/^thr_ws_/);
    expect(
      (
        db
          .prepare('SELECT archived_at FROM threads WHERE id = ?')
          .get(doneWs.workspace_thread_id) as { archived_at: string | null }
      ).archived_at,
    ).toBe(NOW);

    const activeWs = withImmediateTx(db, () =>
      ensureGoalWorkspace(db, { goalId: 'gol_cas', nowIso: NOW }),
    );
    expect(
      (
        db
          .prepare('SELECT archived_at FROM threads WHERE id = ?')
          .get(activeWs.workspace_thread_id) as { archived_at: string | null }
      ).archived_at,
    ).toBeNull();
    db.prepare("UPDATE goals SET status = 'archived' WHERE id = 'gol_cas'").run();
    const later = '2026-12-20T08:05:00.000Z';
    ensureGoalWorkspace(db, { goalId: 'gol_cas', nowIso: later });
    expect(
      (
        db
          .prepare('SELECT archived_at FROM threads WHERE id = ?')
          .get(activeWs.workspace_thread_id) as { archived_at: string | null }
      ).archived_at,
    ).toBe(later);
  });

  it('rejects non-canonical paths/keys, closed Goal writes, and preserves overflow JSON lexemes', () => {
    const { dir, db } = setup();
    for (const bad of [
      '',
      '/abs',
      '../escape',
      'a/../b',
      'a//b',
      'a\\b',
      'C:/x',
      'a\u0000b',
      'a/./b',
      'trailing/',
    ]) {
      expect(() => validateGoalWorkspacePath(bad), bad).toThrow();
    }
    expect(() => validateGoalWorkspacePath('k'.repeat(401))).toThrow();
    expect(() =>
      commitGoalChanges(db, dir, {
        goalId: 'gol_cas',
        baseRev: 0,
        changes: [{ path: 'ok.txt' }],
      }),
    ).toThrowError(/Missing content/i);

    db.prepare("UPDATE goals SET status = 'done' WHERE id = 'gol_cas'").run();
    expect(() =>
      commitGoalChanges(db, dir, {
        goalId: 'gol_cas',
        baseRev: 0,
        changes: [{ path: 'ok.txt', content: 'x' }],
      }),
    ).toThrowError(/read-only/i);
    expect(() => rollbackGoalWorkspace(db, { goalId: 'gol_cas', rev: 0 })).toThrowError(
      /read-only/i,
    );
    db.prepare("UPDATE goals SET status = 'active' WHERE id = 'gol_cas'").run();

    const parsed = parseJsonPreservingOverflow(
      '{"big":9.0e+999,"nested":[1e999,-2e308],"tiny":1.5,"str":"__ailora_overflow_json_0__"}',
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.overflowNumbers).toEqual(['9.0e+999', '1e999', '-2e308']);
    const serialized = stringifyJsonPreservingOverflow(parsed.value!);
    expect(serialized).toBe(
      '{"big":9.0e+999,"nested":[1e999,-2e308],"tiny":1.5,"str":"__ailora_overflow_json_0__"}',
    );
    expect(parseJsonPreservingOverflow('{"bad":1e}').ok).toBe(false);
  });
});

describe('ADR-0072 app_kv elastic waterlines + spill/GC', () => {
  it('isolates owners, versions conflicts, spills >128KB, and preserves legacy overflow reads', () => {
    const { dir, db } = setup();
    const put = putAppKv(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_kv',
      key: 'counter',
      value: { n: 1 },
      updatedAt: NOW,
    });
    expect(put.ok).toBe(true);
    if (!put.ok) return;
    expect(put.record.version).toBe(1);
    expect(put.record.data_class).toBe('user_data');

    const conflict = putAppKv(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_kv',
      key: 'counter',
      value: { n: 2 },
      expectedVersion: 0,
      updatedAt: NOW,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.current?.version).toBe(1);
    }
    const updated = putAppKv(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_kv',
      key: 'counter',
      value: { n: 2 },
      expectedVersion: 1,
      updatedAt: NOW,
    });
    expect(updated.ok && updated.record.version).toBe(2);
    expect(getAppKv(db, dir, 'goal', 'gol_cas', 'counter')).toBeNull();
    expect(getAppKv(db, dir, 'board', 'brd_kv', 'counter')?.value).toEqual({ n: 2 });
    expect(
      deleteAppKv(db, { ownerKind: 'board', ownerId: 'brd_kv', key: 'counter', expectedVersion: 1 })
        .conflict,
    ).toBe(true);

    const large = JSON.stringify({ text: 'z'.repeat(200 * 1024) });
    const spill = putAppKv(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_kv',
      key: 'telemetry',
      valueJson: large,
      dataClass: 'telemetry_snapshot',
      updatedAt: NOW,
    });
    expect(spill.ok).toBe(true);
    if (!spill.ok) return;
    expect(spill.record.spilled).toBe(true);
    expect(spill.record.data_class).toBe('telemetry_snapshot');
    expect(spill.record.bytes).toBe(Buffer.byteLength(large, 'utf8'));
    const storedSpill = db
      .prepare(
        "SELECT value_json FROM app_kv WHERE owner_kind = 'board' AND owner_id = 'brd_kv' AND key = 'telemetry'",
      )
      .get() as { value_json: string };
    const pointer = JSON.parse(storedSpill.value_json) as {
      __ailora_app_kv_spill__: number;
      sha256: string;
      bytes: number;
    };
    expect(pointer.__ailora_app_kv_spill__).toBe(1);
    expect(pointer.sha256).toBe(createHash('sha256').update(large, 'utf8').digest('hex'));
    const blobPath = join(dir, 'data', 'workspaces', 'board', 'brd_kv', 'blobs', pointer.sha256);
    expect(existsSync(blobPath)).toBe(true);
    const hydrated = getAppKv(db, dir, 'board', 'brd_kv', 'telemetry');
    expect(hydrated?.spilled).toBe(true);
    expect(hydrated?.value_json).toBe(large);
    expect((hydrated?.value as { text: string }).text.length).toBe(200 * 1024);

    // Legacy-like numeric overflow read never becomes Infinity/null in JSON responses.
    const overflow = putAppKv(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_kv',
      key: 'big',
      valueJson: '{"amount":9.0e+999,"label":"keep"}',
      updatedAt: NOW,
    });
    expect(overflow.ok).toBe(true);
    const overflowRead = getAppKv(db, dir, 'board', 'brd_kv', 'big')!;
    expect(overflowRead.value_overflow).toBe(true);
    expect(overflowRead.overflow_numbers).toEqual(['9.0e+999']);
    expect(overflowRead.value_json).toBe('{"amount":9.0e+999,"label":"keep"}');
    expect(JSON.stringify(overflowRead)).not.toContain('null');
    const boardRow = db.prepare("SELECT config_json FROM boards WHERE id = 'brd_kv'").get() as {
      config_json: string;
    };
    const hydratedBoardRaw = hydrateBoardConfigJson(db, dir, {
      id: 'brd_kv',
      config_json: boardRow.config_json,
    });
    expect(hydratedBoardRaw).toContain('"amount":9.0e+999');
    const hydratedBoardParsed = parseJsonPreservingOverflow(hydratedBoardRaw);
    expect(hydratedBoardParsed.ok).toBe(true);
    const hydratedBoard = hydratedBoardParsed.value as {
      state: Record<string, unknown>;
    };
    expect(stringifyJsonPreservingOverflow(hydratedBoard.state['big'])).toBe(
      '{"amount":9.0e+999,"label":"keep"}',
    );
    expect(hydratedBoard.state['counter']).toEqual({ n: 2 });
    expect(listAppKv(db, dir, 'board', 'brd_kv').length).toBeGreaterThanOrEqual(3);

    // Plain INSERT overflow rows are preserved exactly via JS parser too.
    db.prepare(
      `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
       VALUES ('goal', 'gol_cas', 'legacy_overflow', '9.0e+999', 'user_data', 8, 1, ?)`,
    ).run(NOW);
    const legacyOverflow = getAppKv(db, dir, 'goal', 'gol_cas', 'legacy_overflow')!;
    expect(legacyOverflow.value_overflow).toBe(true);
    expect(legacyOverflow.overflow_numbers).toEqual(['9.0e+999']);
    expect(() =>
      putAppKv(db, dir, {
        ownerKind: 'goal',
        ownerId: 'gol_cas',
        key: 'bad_json',
        valueJson: '{bad',
      }),
    ).toThrowError(/Invalid JSON/i);
  });

  it('maintains cache/telemetry tiers silently, never deletes user_data, and protects referenced spill blobs in GC', () => {
    const { dir, db } = setup();
    const nowMs = Date.parse('2026-12-20T00:00:00.000Z');
    const old = (days: number) => new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
    const insert = (key: string, cls: string, updatedAt: string, value = '1') => {
      db.prepare(
        `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
         VALUES ('board', 'brd_kv', ?, ?, ?, ?, 1, ?)`,
      ).run(key, value, cls, Buffer.byteLength(value, 'utf8'), updatedAt);
    };
    insert('cache:temp', 'cache', old(1));
    insert('snap@1', 'telemetry_snapshot', old(1), '{"v":1}');
    insert('snap@2', 'telemetry_snapshot', old(10), '{"v":2}');
    insert('snap@3', 'telemetry_snapshot', old(10), '{"v":3}');
    insert('snap@4', 'telemetry_snapshot', old(100), '{"v":4}');
    insert('snap@5', 'telemetry_snapshot', old(40), '{"v":5}');
    insert('user:keep', 'user_data', old(400), '{"important":true}');

    const keepBig = putAppKv(db, dir, {
      ownerKind: 'goal',
      ownerId: 'gol_cas',
      key: 'user_big',
      valueJson: JSON.stringify({ blob: 'y'.repeat(140 * 1024) }),
      updatedAt: old(200),
    });
    expect(keepBig.ok).toBe(true);
    const keepStored = db
      .prepare(
        "SELECT value_json FROM app_kv WHERE owner_kind = 'goal' AND owner_id = 'gol_cas' AND key = 'user_big'",
      )
      .get() as { value_json: string };
    const keepPointer = JSON.parse(keepStored.value_json) as { sha256: string };
    const keepBlobAbs = join(
      dir,
      'data',
      'workspaces',
      'goal',
      'gol_cas',
      'blobs',
      keepPointer.sha256,
    );
    expect(existsSync(keepBlobAbs)).toBe(true);

    mkdirSync(join(dir, 'data', 'workspaces', 'board', 'brd_kv', 'blobs'), { recursive: true });
    const staleBlob = join(dir, 'data', 'workspaces', 'board', 'brd_kv', 'blobs', 'f'.repeat(64));
    writeFileSync(staleBlob, 'unreferenced');
    const staleGoalBlob = join(dir, 'data', 'goals', 'gol_cas', 'blobs', 'e'.repeat(64));
    mkdirSync(join(dir, 'data', 'goals', 'gol_cas', 'blobs'), { recursive: true });
    writeFileSync(staleGoalBlob, 'unreferenced-goal');

    const dry = runWorkspaceMaintenance({
      db,
      dataDir: dir,
      nowMs,
      dryRun: true,
      diskUsedRatioFn: () => 0.4,
    });
    expect(dry.clearedCacheRows).toBe(1);
    expect(dry.removedWorkspaceBlobs).toBe(1);
    expect(existsSync(staleBlob)).toBe(true);

    const report = runWorkspaceMaintenance({
      db,
      dataDir: dir,
      nowMs,
      diskUsedRatioFn: () => 0.4,
    });
    expect(report.clearedCacheRows).toBe(1);
    expect(report.compactedTelemetryRows).toBeGreaterThanOrEqual(3);
    expect(report.removedWorkspaceBlobs).toBe(1);
    expect(report.removedGoalBlobs).toBe(1);
    expect(existsSync(staleBlob)).toBe(false);
    expect(existsSync(staleGoalBlob)).toBe(false);
    expect(existsSync(keepBlobAbs)).toBe(true);
    expect(getAppKv(db, dir, 'goal', 'gol_cas', 'user_big')).not.toBeNull();
    expect(getAppKv(db, dir, 'board', 'brd_kv', 'user:keep')?.value).toEqual({ important: true });
    expect(getAppKv(db, dir, 'board', 'brd_kv', 'cache:temp')).toBeNull();
    expect(getAppKv(db, dir, 'board', 'brd_kv', 'snap@1')).not.toBeNull();
    const remainingTelemetry = listAppKv(db, dir, 'board', 'brd_kv', {
      dataClass: 'telemetry_snapshot',
    });
    const keys = remainingTelemetry.map((row) => row.key);
    expect(keys.some((key) => key.includes('@day:'))).toBe(true);
    expect(keys.some((key) => key.includes('@week:'))).toBe(true);
    expect(keys.some((key) => key.includes('@month:'))).toBe(true);

    // Even at 95% disk pressure, maintenance only clears cache; user_data stays intact.
    insert('cache:again', 'cache', old(0));
    const pressure = runWorkspaceMaintenance({
      db,
      dataDir: dir,
      nowMs,
      diskUsedRatioFn: () => 0.95,
    });
    expect(pressure.writeProtected).toBe(true);
    expect(pressure.clearedCacheRows).toBeGreaterThanOrEqual(1);
    expect(getAppKv(db, dir, 'board', 'brd_kv', 'user:keep')?.value).toEqual({ important: true });
    expect(getAppKv(db, dir, 'goal', 'gol_cas', 'user_big')).not.toBeNull();
  });

  it('skips telemetry compaction when its summary key collides with user_data or recent telemetry', () => {
    const { dir, db } = setup();
    const nowMs = Date.parse('2026-12-20T00:00:00.000Z');
    const old = (days: number) => new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
    const insert = (
      key: string,
      dataClass: string,
      updatedAt: string,
      value: string,
      version = 1,
    ) =>
      db
        .prepare(
          `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
           VALUES ('board', 'brd_kv', ?, ?, ?, ?, ?, ?)`,
        )
        .run(key, value, dataClass, Buffer.byteLength(value, 'utf8'), version, updatedAt);
    const old10 = old(10);
    const bucket = old10.slice(0, 10);
    const userKey = `snap@day:${bucket}`;
    const userValue = JSON.stringify({ important: true });
    insert(userKey, 'user_data', old(120), userValue, 7);
    insert('snap', 'telemetry_snapshot', old10, '{"v":1}');
    const recentKey = `recent@day:${bucket}`;
    insert(recentKey, 'telemetry_snapshot', old(1), '{"fresh":true}');
    insert('recent', 'telemetry_snapshot', old10, '{"old":true}');
    insert('free', 'telemetry_snapshot', old10, '{"v":2}');

    const dry = runWorkspaceMaintenance({
      db,
      dataDir: dir,
      nowMs,
      dryRun: true,
      diskUsedRatioFn: () => 0.1,
    });
    expect(dry.compactedTelemetryRows).toBe(1);
    const report = runWorkspaceMaintenance({
      db,
      dataDir: dir,
      nowMs,
      diskUsedRatioFn: () => 0.1,
    });
    expect(report.compactedTelemetryRows).toBe(1);
    expect(
      db.prepare('SELECT data_class, value_json, version FROM app_kv WHERE key = ?').get(userKey),
    ).toEqual({ data_class: 'user_data', value_json: userValue, version: 7 });
    expect(getAppKv(db, dir, 'board', 'brd_kv', userKey)?.value).toEqual({ important: true });
    expect(
      db.prepare('SELECT value_json, updated_at FROM app_kv WHERE key = ?').get(recentKey),
    ).toEqual({ value_json: '{"fresh":true}', updated_at: old(1) });
    expect(db.prepare("SELECT COUNT(*) AS cnt FROM app_kv WHERE key = 'snap'").get()).toEqual({
      cnt: 1,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS cnt FROM app_kv WHERE key LIKE 'free@day:%'").get(),
    ).toEqual({ cnt: 1 });
  });

  it('treats small pointer-shaped JSON as inline literals and rejects malformed spill pointers', () => {
    const { dir, db } = setup();
    const literal = makeAppKvSpillPointer('a'.repeat(64), 123);
    const literalBytes = Buffer.byteLength(literal, 'utf8');
    db.prepare(
      `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
       VALUES ('board', 'brd_kv', 'literal_shape', ?, 'user_data', ?, 1, ?)`,
    ).run(literal, literalBytes, NOW);
    const hydratedLiteral = getAppKv(db, dir, 'board', 'brd_kv', 'literal_shape');
    expect(hydratedLiteral?.spilled).toBe(false);
    expect(hydratedLiteral?.value).toEqual({
      __ailora_app_kv_spill__: 1,
      sha256: 'a'.repeat(64),
      bytes: 123,
    });
    const updated = putAppKv(db, dir, {
      ownerKind: 'board',
      ownerId: 'brd_kv',
      key: 'literal_shape',
      value: { replaced: true },
      expectedVersion: 1,
      updatedAt: NOW,
    });
    expect(updated.ok).toBe(true);
    expect(getAppKv(db, dir, 'board', 'brd_kv', 'literal_shape')?.value).toEqual({
      replaced: true,
    });

    const bigValueJson = JSON.stringify({ payload: 'm'.repeat(130 * 1024) });
    const bigBytes = Buffer.byteLength(bigValueJson, 'utf8');
    const bigPointer = makeAppKvSpillPointer(
      createHash('sha256').update(bigValueJson).digest('hex'),
      bigBytes,
    );
    db.prepare(
      `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
       VALUES ('board', 'brd_kv', 'bad_pointer_bytes', ?, 'user_data', ?, 1, ?)`,
    ).run(bigPointer, bigBytes + 1, NOW);
    expect(() => getAppKv(db, dir, 'board', 'brd_kv', 'bad_pointer_bytes')).toThrowError(
      /byte count mismatch/i,
    );

    const nonCanonicalPointer = bigPointer.replace('{', '{ ');
    db.prepare(
      `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
       VALUES ('board', 'brd_kv', 'bad_pointer_canonical', ?, 'user_data', ?, 1, ?)`,
    ).run(nonCanonicalPointer, bigBytes, NOW);
    expect(() => getAppKv(db, dir, 'board', 'brd_kv', 'bad_pointer_canonical')).toThrowError(
      /not canonical/i,
    );
  });

  it('protects blobs referenced by JSON-escaped spill pointers during maintenance GC', () => {
    const { dir, db } = setup();
    const valueJson = JSON.stringify({ escaped: true, payload: 'e'.repeat(130 * 1024) });
    const sha = createHash('sha256').update(valueJson).digest('hex');
    const bytes = Buffer.byteLength(valueJson, 'utf8');
    expect(bytes).toBeGreaterThan(128 * 1024);
    const blobDir = join(dir, 'data', 'workspaces', 'board', 'brd_kv', 'blobs');
    mkdirSync(blobDir, { recursive: true });
    const blobPath = join(blobDir, sha);
    writeFileSync(blobPath, valueJson);
    // The stored JSON uses Unicode escapes for every marker underscore, so a SQL LIKE match on
    // the literal marker misses this pointer even though JSON.parse recognizes it.
    const escapedPointer = makeAppKvSpillPointer(sha, bytes).replace(/_/g, '\\u005f');
    db.prepare(
      `INSERT INTO app_kv (owner_kind, owner_id, key, value_json, data_class, bytes, version, updated_at)
       VALUES ('board', 'brd_kv', 'escaped', ?, 'user_data', ?, 1, ?)`,
    ).run(escapedPointer, bytes, NOW);
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM app_kv WHERE value_json LIKE '%__ailora_app_kv_spill__%'",
        )
        .get(),
    ).toEqual({ cnt: 0 });

    const report = runWorkspaceMaintenance({
      db,
      dataDir: dir,
      nowMs: Date.parse(NOW),
      diskUsedRatioFn: () => 0.1,
    });
    expect(report.removedWorkspaceBlobs).toBe(0);
    expect(existsSync(blobPath)).toBe(true);
    // Hydration requires canonical pointers, while GC still protects blobs for any parseable
    // pointer shape so a hand-edited/escaped marker cannot cause data loss.
    expect(() => getAppKv(db, dir, 'board', 'brd_kv', 'escaped')).toThrowError(/not canonical/i);
  });

  it('pauses writes on disk >=90% or abnormal burst with a single main-thread notice', () => {
    const { dir, db } = setup();
    const put = (overrides: Partial<Parameters<typeof putAppKv>[2]> = {}) =>
      putAppKv(db, dir, {
        ownerKind: 'board',
        ownerId: 'brd_kv',
        key: 'k',
        value: 'x',
        nowMs: Date.parse('2026-12-20T00:00:00.000Z'),
        ...overrides,
      });

    expect(put({ value: 'a', nowMs: 1000, diskUsedRatioFn: () => 0.85 }).ok).toBe(true);
    let mainMessages = db
      .prepare("SELECT content_json FROM messages WHERE thread_id = 'thread_main' ORDER BY rowid")
      .all() as Array<{ content_json: string }>;
    expect(mainMessages.length).toBe(1);
    expect(mainMessages[0]!.content_json).toContain('预警');

    expect(() =>
      put({ value: 'b', key: 'k2', nowMs: 2000, diskUsedRatioFn: () => 0.95 }),
    ).toThrowError(/disk usage/i);
    expect(() =>
      put({ value: 'c', key: 'k3', nowMs: 3000, diskUsedRatioFn: () => 0.96 }),
    ).toThrowError(/disk usage/i);
    mainMessages = db
      .prepare("SELECT content_json FROM messages WHERE thread_id = 'thread_main' ORDER BY rowid")
      .all() as Array<{ content_json: string }>;
    expect(mainMessages.length).toBe(2);
    expect(mainMessages[1]!.content_json).toContain('暂停');
    expect(getAppKv(db, dir, 'board', 'brd_kv', 'k2')).toBeNull();

    // Abnormal burst fuse: small window/limit, fuse until window expires, notice once.
    expect(
      put({
        value: 'a'.repeat(40),
        key: 'burst1',
        nowMs: 10_000,
        burstMaxBytes: 60,
        burstWindowMs: 1000,
        diskUsedRatioFn: () => 0.1,
      }).ok,
    ).toBe(true);
    expect(() =>
      put({
        value: 'b'.repeat(40),
        key: 'burst2',
        nowMs: 10_500,
        burstMaxBytes: 60,
        burstWindowMs: 1000,
        diskUsedRatioFn: () => 0.1,
      }),
    ).toThrowError(/burst fuse/i);
    expect(() =>
      put({
        value: 'c'.repeat(10),
        key: 'burst3',
        nowMs: 10_900,
        burstMaxBytes: 60,
        burstWindowMs: 1000,
        diskUsedRatioFn: () => 0.1,
      }),
    ).toThrowError(/burst fuse/i);
    const burstNotices = db
      .prepare("SELECT COUNT(*) AS cnt FROM messages WHERE content_json LIKE '%异常增长%'")
      .get() as { cnt: number };
    expect(burstNotices.cnt).toBe(1);
    // After the window resets writes succeed again.
    expect(
      put({
        value: 'ok',
        key: 'burst4',
        nowMs: 12_000,
        burstMaxBytes: 60,
        burstWindowMs: 1000,
        diskUsedRatioFn: () => 0.1,
      }).ok,
    ).toBe(true);
    expect(new AiloraError('ERR_CONFLICT', 'x').code).toBe('ERR_CONFLICT');
  });
});
